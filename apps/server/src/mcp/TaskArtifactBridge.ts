import {
  AgentAttachmentCreateUploadUrlInput,
  ChatAttachmentId,
  collaborationArtifactKind,
  type ChatAttachment,
  type CollaborationArtifacts,
  CollaborationAttachmentInput,
  type EnvironmentId,
  type OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Claims from "../orchestration-v2/AttachmentClaims.ts";
import * as CommandReceipts from "../orchestration-v2/CommandReceiptStore.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { linkFailure } from "../peer/PeerErrorMapper.ts";
import type * as DocumentText from "../provider/DocumentText.ts";
import {
  collaborationError,
  failure,
  threadManagementFailure,
} from "./CollaborationErrorMapper.ts";
import { type McpInvocationScope, pendingUploadOwner } from "./McpInvocationContext.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";

export interface ArtifactInput {
  readonly attachments?: ReadonlyArray<CollaborationAttachmentInput> | undefined;
  readonly artifactRefs?: CollaborationArtifacts | undefined;
}

export const claimFailure = (error: Claims.AttachmentClaimError) =>
  failure("invalid_request", error.message, error.reasonCode ?? "MEDIA_UNSUPPORTED", {
    stage: "attachments",
  });

const missing = () =>
  failure("invalid_request", "The attachment is missing or expired.", "ARTIFACT_NOT_FOUND");
const denied = () =>
  failure(
    "invalid_request",
    "This caller cannot transfer the attachment.",
    "ARTIFACT_ACCESS_DENIED",
  );
const changed = () =>
  failure("invalid_request", "Attachment metadata changed.", "ARTIFACT_CHANGED");
const decodeAttachment = Schema.decodeUnknownEffect(CollaborationAttachmentInput);
const decodeUpload = Schema.decodeUnknownEffect(AgentAttachmentCreateUploadUrlInput);
const decodeId = Schema.decodeUnknownEffect(ChatAttachmentId);
export const hasArtifacts = (input: ArtifactInput) =>
  !!input.attachments?.length || !!input.artifactRefs?.length;

export function requireUploadOwner(
  owners: PendingUploadOwners.PendingUploadOwners["Service"],
  scope: McpInvocationScope,
  files: readonly ChatAttachment[],
) {
  const owner = pendingUploadOwner(scope);
  return files.some(
    (file) => Claims.attachmentIsPendingUpload(file) && !owners.owns(file.id, owner),
  )
    ? Effect.fail(denied())
    : Effect.void;
}

export function validateReferences(input: ArtifactInput) {
  const files = new Map(input.attachments?.map((file) => [file.id, file]));
  for (const ref of input.artifactRefs ?? []) {
    if (
      ref.availability === "missing" ||
      ref.availability === "unavailable" ||
      ref.availability === "expired"
    )
      return missing();
    if (ref.availability === "access_denied") return denied();
    const file = files.get(ref.artifactId);
    if (
      file &&
      (file.mimeType !== ref.mimeType ||
        (ref.sizeBytes !== undefined && ref.sizeBytes !== file.sizeBytes))
    )
      return changed();
  }
  return undefined;
}

// A file descriptor alone cannot convey a child task's grant. Keep the task reference
// when a client echoes both representations of the same result.
export function transferInputs(input: ArtifactInput) {
  const refs = input.artifactRefs ?? [];
  const attachments = (input.attachments ?? []).filter(
    (file) => !refs.some((ref) => ref.taskId !== undefined && ref.artifactId === file.id),
  );
  return {
    attachments,
    artifactRefs: refs.filter((ref) => !attachments.some((file) => file.id === ref.artifactId)),
  };
}

export const make = Effect.gen(function* () {
  const storage = yield* Effect.context<
    | FileSystem.FileSystem
    | ProjectionStore.ProjectionStoreV2
    | ServerConfig.ServerConfig
    | DocumentText.DocumentText
  >();
  const threads = yield* ThreadManagement.ThreadManagementService;
  const receipts = yield* CommandReceipts.CommandReceiptStoreV2;
  const owners = yield* PendingUploadOwners.PendingUploadOwners;
  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const http = yield* HttpClient.HttpClient;

  const claim = Effect.fn("TaskArtifactBridge.claim")(function* (
    scope: McpInvocationScope,
    targetThreadId: ThreadId,
    input: ArtifactInput,
  ) {
    const invalid = validateReferences(input);
    if (invalid) return yield* invalid;
    const { attachments: files, artifactRefs: refs } = transferInputs(input);
    const pending = files.filter(Claims.attachmentIsPendingUpload);
    const existing = files.filter((file) => !Claims.attachmentIsPendingUpload(file));
    const sourceThreadId = scope.thread?.threadId ?? targetThreadId;
    yield* requireUploadOwner(owners, scope, pending);
    const paths: string[] = [];
    const prepared = Effect.gen(function* () {
      const byId = new Map<string, ChatAttachment>();
      if (pending.length) {
        const uploaded = yield* Claims.claimPendingAttachments({
          threadId: targetThreadId,
          attachments: pending,
        });
        paths.push(...uploaded.claimedPaths);
        pending.forEach((file, index) => byId.set(file.id, uploaded.attachments[index]!));
      }
      if (existing.length || refs.length) {
        const granted = yield* Claims.regrantAttachments({
          sourceThreadId,
          targetThreadId,
          attachments: existing,
          artifactRefs: refs,
        });
        paths.push(...granted.claimedPaths);
        existing.forEach((file, index) => byId.set(file.id, granted.attachments[index]!));
        refs.forEach((ref, index) =>
          byId.set(ref.artifactId, granted.attachments[existing.length + index]!),
        );
      }
      const attachments = [
        ...files.map((file) => byId.get(file.id)!),
        ...refs.map((ref) => byId.get(ref.artifactId)!),
      ];
      yield* Claims.validateAttachmentLimits(attachments);
      return { attachments, claimedPaths: paths };
    });
    return yield* prepared.pipe(
      Effect.onError(() => Claims.releaseClaimedAttachments(paths)),
      Effect.mapError(claimFailure),
      Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(scope.environmentId),
      }),
      Effect.provide(storage),
    );
  });

  const release = (claimed: Claims.ClaimedAttachments) =>
    Claims.releaseClaimedAttachments(claimed.claimedPaths).pipe(Effect.provide(storage));

  const send = Effect.fn("TaskArtifactBridge.send")(function* (
    scope: McpInvocationScope,
    input: ArtifactInput,
    command: Omit<ThreadManagement.ThreadManagementSendInput, "attachments">,
  ) {
    const submit = (attachments: readonly ChatAttachment[]) =>
      threads
        .sendToThread({ ...command, attachments })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "OrchestratorSteerBlockedByQuestionError" ||
            error._tag === "OrchestratorSubagentThreadReadOnlyError"
              ? collaborationError(error, "thread_not_sendable", error.message)
              : threadManagementFailure(error),
          ),
        );
    if (!hasArtifacts(input) || (yield* threads.hasAcceptedReceipt(command.commandId)))
      return yield* submit([]);
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const granted = yield* restore(claim(scope, command.threadId, input));
        return yield* submit(granted.attachments).pipe(
          Effect.tap((result) => (result.dispatch.replayed ? release(granted) : Effect.void)),
          Effect.tapError(() =>
            receipts.getByCommandId(command.commandId).pipe(
              Effect.mapError(() =>
                failure(
                  "orchestration_error",
                  "Attachment delivery could not be confirmed.",
                  "DELIVERY_UNCONFIRMED",
                ),
              ),
              Effect.flatMap((row) =>
                Option.isSome(row) && row.value.status === "accepted"
                  ? Effect.void
                  : release(granted),
              ),
            ),
          ),
        );
      }),
    );
  });

  const upload = Effect.fn("TaskArtifactBridge.upload")(function* (
    scope: McpInvocationScope,
    environmentId: EnvironmentId,
    file: ChatAttachment,
    uploads: string[],
  ) {
    if (Option.isNone(links)) {
      return yield* failure(
        "orchestration_error",
        "The peer upload route is unavailable.",
        "TARGET_UNREACHABLE",
      );
    }
    const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment: file });
    if (!path) return yield* missing();
    const upload = yield* decodeUpload(file).pipe(
      Effect.mapError(() =>
        failure("invalid_request", "Unsupported media type or size.", "MEDIA_UNSUPPORTED"),
      ),
    );
    const prepared = yield* forwarding.call(
      scope,
      AttachmentToolkit.tools.t3_attachment_prepare_upload,
      environmentId,
      { upload },
    );
    uploads.push(prepared.attachmentId);
    const id = yield* decodeId(prepared.attachmentId).pipe(Effect.mapError(changed));
    const resolved = yield* links.value.resolve(environmentId).pipe(Effect.mapError(linkFailure));
    const bytes = yield* fs.readFile(path).pipe(Effect.mapError(missing));
    if (bytes.byteLength !== file.sizeBytes) return yield* changed();
    const response = yield* http
      .execute(
        HttpClientRequest.post(`${resolved.url}${prepared.relativeUrl}`).pipe(
          HttpClientRequest.setBody(HttpBody.uint8Array(bytes, file.mimeType)),
        ),
      )
      .pipe(
        Effect.mapError(() =>
          failure("orchestration_error", "The peer upload was interrupted.", "TARGET_UNREACHABLE"),
        ),
      );
    if (response.status !== 204) {
      const reason =
        response.status === 413
          ? "MEDIA_TOO_LARGE"
          : response.status === 404
            ? "ARTIFACT_NOT_FOUND"
            : response.status === 429
              ? "RATE_LIMITED"
              : response.status >= 500
                ? "HOST_BUSY"
                : "ARTIFACT_ACCESS_DENIED";
      return yield* failure(
        "orchestration_error",
        `Peer upload failed (HTTP ${response.status}).`,
        reason,
        { stage: "attachments" },
      );
    }
    return yield* decodeAttachment({ ...file, id }).pipe(Effect.mapError(changed));
  });

  const discard = (
    scope: McpInvocationScope,
    environmentId: EnvironmentId,
    uploads: readonly string[],
  ) =>
    Effect.forEach(
      uploads,
      (attachmentId) =>
        forwarding
          .call(scope, AttachmentToolkit.tools.t3_attachment_discard, environmentId, {
            attachmentId,
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("The peer will expire the staged file during its next sweep.", {
                code: error.code,
              }),
            ),
          ),
      { discard: true },
    );

  const stage = Effect.fn("TaskArtifactBridge.stage")(function* (
    scope: McpInvocationScope,
    environmentId: EnvironmentId,
    input: ArtifactInput,
  ): Effect.fn.Return<ArtifactInput, OrchestratorMcpFailure> {
    if (!hasArtifacts(input)) return {};
    if (!scope.thread) return yield* denied();
    const sourceThreadId = scope.thread.threadId;
    const uploads: string[] = [];
    return yield* Effect.acquireUseRelease(
      claim(scope, sourceThreadId, input),
      (granted) =>
        Effect.forEach(granted.attachments, (file) => upload(scope, environmentId, file, uploads), {
          concurrency: 1,
        }).pipe(
          Effect.map((attachments) => ({
            attachments,
            artifactRefs: attachments.map((file) => ({
              environmentId: scope.environmentId,
              sourceThreadId,
              artifactId: file.id,
              kind: collaborationArtifactKind(file.mimeType),
              mimeType: file.mimeType,
              name: file.name,
              sizeBytes: file.sizeBytes,
              availability: "available" as const,
              deliveryMode: "copy" as const,
            })),
          })),
          Effect.onError(() => discard(scope, environmentId, uploads)),
        ),
      release,
    );
  });
  return { send, stage, discard };
});
