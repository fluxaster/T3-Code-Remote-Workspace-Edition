import * as FileSystem from "effect/FileSystem";
import {
  ChatAttachmentId,
  canonicalJsonDigest,
  CollaborationAttachmentInput,
  CollaborationReasonCode,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  getProviderAttachmentLimitError,
  type ChatAttachment,
  type CollaborationArtifacts,
  type EnvironmentId,
  type OrchestrationV2Command,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { isSvgAttachment } from "@t3tools/shared/image";

import { attachmentStoragePaths, extractedTextPath } from "../attachmentPaths.ts";
import { mediaFileRevision, openMediaFile, streamMediaFile } from "../assets/MediaFile.ts";
import {
  createAttachmentId,
  parseAttachmentFileExtension,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  planAttachmentClaim,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { CommandReceiptStoreV2 } from "./CommandReceiptStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isTerminalTask, TaskPolicyError } from "./TaskOwnershipPolicy.ts";

const isAttachmentId = Schema.is(ChatAttachmentId);
const decodeReference = Schema.decodeEffect(CollaborationAttachmentInput);
const decodeAttachments = Schema.decodeUnknownEffect(Schema.Array(CollaborationAttachmentInput));

export class AttachmentClaimError extends Schema.TaggedError<AttachmentClaimError>()(
  "AttachmentClaimError",
  {
    message: Schema.String,
    reasonCode: Schema.optional(CollaborationReasonCode),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const validateAttachmentLimits = Effect.fn("AttachmentClaims.validateAttachmentLimits")(
  function* (attachments: ReadonlyArray<ChatAttachment>) {
    const error = getProviderAttachmentLimitError(attachments);
    if (error)
      return yield* new AttachmentClaimError({ message: error, reasonCode: "MEDIA_TOO_LARGE" });
  },
);

export interface ClaimedAttachments {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly claimedPaths: ReadonlyArray<string>;
}

export function attachmentIsPendingUpload(attachment: ChatAttachment): boolean {
  return parseThreadSegmentFromAttachmentId(attachment.id) === PENDING_ATTACHMENT_THREAD_SEGMENT;
}

/** Remove partial claims only before dispatch, or after proving they were not accepted. */
export const releaseClaimedAttachments = Effect.fn("AttachmentClaims.releaseClaimedAttachments")(
  function* (claimedPaths: ReadonlyArray<string>) {
    if (claimedPaths.length === 0) return;
    const fileSystem = yield* FileSystem.FileSystem;
    yield* Effect.forEach(
      claimedPaths.flatMap(attachmentStoragePaths),
      (path) =>
        fileSystem.remove(path, { force: true }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Failed to release attachment claim", {
              reason: error.reason._tag,
            }),
          ),
        ),
      {
        concurrency: 1,
        discard: true,
      },
    ).pipe(Effect.uninterruptible);
  },
);

function missing(cause?: unknown) {
  return new AttachmentClaimError({
    reasonCode: "ARTIFACT_NOT_FOUND",
    message: "ARTIFACT_NOT_FOUND. The attachment is missing or has expired.",
    cause,
  });
}

function denied(cause?: unknown) {
  return new AttachmentClaimError({
    reasonCode: "ARTIFACT_ACCESS_DENIED",
    message: "ARTIFACT_ACCESS_DENIED. The source thread cannot grant this attachment.",
    cause,
  });
}

function changed(cause?: unknown) {
  return new AttachmentClaimError({
    reasonCode: "ARTIFACT_CHANGED",
    message:
      "ARTIFACT_CHANGED. The stored size does not match or the attachment changed during transfer.",
    cause,
  });
}

// Read through the checked descriptor. Reopening a pathname after validation could copy a replacement.
const checkOrCopy = Effect.fn("AttachmentClaims.checkOrCopy")(function* (
  source: string,
  expectedBytes: number | undefined,
  destination: string | undefined,
  claimedPaths: string[],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const file = yield* openMediaFile(source).pipe(
    Effect.mapError(({ cause }) =>
      Predicate.isObject(cause) && cause.code === "ENOENT" ? missing(cause) : denied(cause),
    ),
  );
  if (file === null) return yield* denied();
  if (expectedBytes !== undefined && file.info.size !== BigInt(expectedBytes))
    return yield* changed();
  if (destination === undefined) return;
  const stream = file.info.size === 0n ? Stream.empty : streamMediaFile(file, 0n, file.info.size);
  if (stream === null) return yield* changed();
  const writeFailed = (cause: unknown) =>
    new AttachmentClaimError({
      reasonCode: "ARTIFACT_ACCESS_DENIED",
      message: "Failed to store the attachment in the target thread.",
      cause,
    });
  const output = yield* fileSystem.open(destination, { flag: "wx", mode: 0o600 }).pipe(
    Effect.mapError(writeFailed),
    Effect.tap(() => Effect.sync(() => claimedPaths.push(destination))),
    Effect.uninterruptible,
  );
  yield* Stream.runForEach(stream, (chunk) => output.writeAll(chunk)).pipe(
    Effect.mapError(writeFailed),
  );
  const after = yield* openMediaFile(source, {
    device: String(file.info.dev),
    inode: String(file.info.ino),
  }).pipe(Effect.mapError(changed));
  const stored = yield* fileSystem.stat(destination).pipe(Effect.mapError(missing));
  if (
    after === null ||
    mediaFileRevision(after.info) !== mediaFileRevision(file.info) ||
    Number(stored.size) !== Number(file.info.size)
  )
    return yield* changed();
}, Effect.scoped);

type ClaimBatch = {
  readonly threadId: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
};

const claimBatch = Effect.fn("AttachmentClaims.claimBatch")(function* (
  input: ClaimBatch,
  attachmentsDir: string,
  documents: DocumentText.DocumentText["Service"] | undefined,
  sources?: ReadonlyMap<string, ThreadId>,
) {
  yield* validateAttachmentLimits(input.attachments);
  if (
    new Set(input.attachments.map((attachment) => attachment.id)).size !== input.attachments.length
  )
    return yield* new AttachmentClaimError({
      reasonCode: "MEDIA_UNSUPPORTED",
      message: "Duplicate attachment ids are not allowed.",
    });
  const fileSystem = yield* FileSystem.FileSystem;
  const claimedPaths: string[] = [];
  const claim = Effect.fnUntraced(function* (attachment: ChatAttachment) {
    if (
      !isAttachmentId(attachment.id) ||
      !Number.isSafeInteger(attachment.sizeBytes) ||
      attachment.sizeBytes < 0
    )
      return yield* denied();
    const pending = attachmentIsPendingUpload(attachment);
    if (sources && (pending || !sources.has(attachment.id))) return yield* denied();
    if (
      !pending &&
      parseThreadSegmentFromAttachmentId(attachment.id) !==
        toSafeThreadAttachmentSegment(sources?.get(attachment.id) ?? input.threadId)
    )
      return yield* denied();

    const normalized = {
      ...attachment,
      name:
        attachment.type === "file" &&
        isSvgAttachment(attachment) &&
        !/\.svg$/i.test(attachment.name)
          ? `${attachment.name}.svg`
          : attachment.name,
      mimeType: attachment.mimeType.toLowerCase(),
    };
    const currentPath = resolveAttachmentPath({ attachmentsDir, attachment: normalized });
    if (!currentPath) return yield* missing();
    if (!sources && !pending) {
      yield* checkOrCopy(currentPath, attachment.sizeBytes, undefined, claimedPaths);
      return attachment;
    }
    const upload = pending
      ? planAttachmentClaim({
          attachmentsDir,
          threadId: input.threadId,
          attachmentId: attachment.id,
        })
      : undefined;
    if (upload && !upload.ok)
      return yield* upload.reason.includes("not found") ? missing() : denied();
    const id =
      upload?.finalId ??
      createAttachmentId(input.threadId, parseAttachmentFileExtension(attachment.id) ?? undefined);
    if (!id) return yield* denied();
    const target: ChatAttachment = { ...normalized, id: ChatAttachmentId.make(id) };
    const finalPath = resolveAttachmentPath({ attachmentsDir, attachment: target });
    if (
      !finalPath ||
      (upload && (upload.currentPath !== currentPath || upload.finalPath !== finalPath))
    )
      return yield* new AttachmentClaimError({
        reasonCode: "ARTIFACT_CHANGED",
        message: `Attachment '${attachment.name}' cannot be sent: attachment type does not match the upload.`,
      });
    yield* checkOrCopy(currentPath, attachment.sizeBytes, finalPath, claimedPaths);
    const sidecar = extractedTextPath(currentPath);
    if (yield* fileSystem.exists(sidecar).pipe(Effect.mapError(denied))) {
      yield* checkOrCopy(sidecar, undefined, extractedTextPath(finalPath), claimedPaths);
    } else if (documents) {
      const extracted = yield* documents.ensure(finalPath);
      if (extracted) claimedPaths.push(extracted);
    }
    return target;
  });
  const attachments = yield* Effect.forEach(input.attachments, claim, { concurrency: 1 }).pipe(
    Effect.onError(() => releaseClaimedAttachments(claimedPaths)),
  );
  return { attachments, claimedPaths } satisfies ClaimedAttachments;
});

/** Copies preserve the pending retry source after failed bootstrap; the pending sweep reclaims it. */
export const claimPendingAttachments = Effect.fn("AttachmentClaims.claimPendingAttachments")(
  function* (input: ClaimBatch) {
    const config = yield* ServerConfig.ServerConfig;
    return yield* claimBatch(input, config.attachmentsDir, yield* DocumentText.DocumentText);
  },
);

interface RegrantInput {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly artifactRefs?: CollaborationArtifacts | undefined;
}

const referenceAttachment = Effect.fn("AttachmentClaims.referenceAttachment")(function* (
  ref: CollaborationArtifacts[number],
  attachmentsDir: string,
  environmentId: EnvironmentId | undefined,
  sourceThreadId: ThreadId,
  ids: ReadonlySet<string>,
) {
  if (
    ref.sourceThreadId !== sourceThreadId ||
    (ref.environmentId !== environmentId && ref.environmentId !== PRIMARY_LOCAL_ENVIRONMENT_ID) ||
    !ids.has(ref.artifactId) ||
    ref.availability === "access_denied"
  )
    return yield* denied();
  if (
    ref.availability === "missing" ||
    ref.availability === "expired" ||
    ref.availability === "pending" ||
    ref.availability === "unavailable"
  )
    return yield* missing();
  const attachment = {
    type: ref.kind === "image" ? ("image" as const) : ("file" as const),
    id: ref.artifactId,
    name: ref.name,
    mimeType: ref.mimeType,
  };
  let sizeBytes = ref.sizeBytes;
  if (sizeBytes === undefined) {
    const path = resolveAttachmentPath({
      attachmentsDir,
      attachment: { ...attachment, sizeBytes: 0 },
    });
    if (!path) return yield* missing();
    const fs = yield* FileSystem.FileSystem;
    sizeBytes = Number((yield* fs.stat(path).pipe(Effect.mapError(missing))).size);
  }
  return yield* decodeReference({
    ...attachment,
    sizeBytes,
  }).pipe(Effect.mapError(changed));
});

const verifyTaskArtifact = Effect.fn("AttachmentClaims.verifyTaskArtifact")(function* (
  parent: ThreadId,
  ref: CollaborationArtifacts[number],
) {
  if (ref.taskId === undefined) return yield* denied();
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const { subagents } = yield* store
    .getThreadRecords(parent, ["subagents"], {
      subagentIds: [ref.taskId],
    })
    .pipe(Effect.mapError(denied));
  const task = subagents.find((entry) => entry.id === ref.taskId);
  if (
    !task ||
    task.origin !== "app_owned" ||
    task.threadId !== parent ||
    task.childThreadId !== ref.sourceThreadId ||
    !isTerminalTask(task.status) ||
    (task.status !== "completed" && !task.partial)
  )
    return yield* denied();
  const files = task.artifacts?.filter(
    (file) =>
      file.artifactId === ref.artifactId &&
      file.sourceThreadId === ref.sourceThreadId &&
      file.taskId === task.id,
  );
  if (!files?.length) return yield* denied();
  const digest = canonicalJsonDigest(ref);
  if (!files.some((file) => canonicalJsonDigest(file) === digest)) return yield* changed();
});

/** Membership comes from the source projection. Thread ID prefixes alone are not unique. */
export const regrantAttachments = Effect.fn("AttachmentClaims.regrantAttachments")(function* (
  input: RegrantInput,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const config = yield* ServerConfig.ServerConfig;
  const identity = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
  const documents = yield* Effect.serviceOption(DocumentText.DocumentText);
  const membership = new Map<ThreadId, ReadonlySet<string>>();
  const load = Effect.fnUntraced(function* (threadId: ThreadId) {
    const cached = membership.get(threadId);
    if (cached) return cached;
    const source = yield* store.getThread(threadId).pipe(Effect.mapError(denied));
    if (source.deletedAt !== null || source.archivedAt !== null) return yield* denied();
    const ids = new Set(
      yield* store
        .getThreadAttachmentIds(source.id, { includeShownByLiveFork: true })
        .pipe(Effect.mapError(denied)),
    );
    membership.set(threadId, ids);
    return ids;
  });
  const own = yield* load(input.sourceThreadId);
  const sources = new Map<string, ThreadId>();
  for (const file of input.attachments) {
    if (!own.has(file.id)) return yield* denied();
    sources.set(file.id, input.sourceThreadId);
  }
  const environmentId = Option.isSome(identity)
    ? yield* identity.value.getEnvironmentId
    : undefined;
  const refs = yield* Effect.forEach(
    input.artifactRefs ?? [],
    Effect.fnUntraced(function* (ref) {
      if (ref.sourceThreadId !== input.sourceThreadId)
        yield* verifyTaskArtifact(input.sourceThreadId, ref);
      const ids = yield* load(ref.sourceThreadId);
      const file = yield* referenceAttachment(
        ref,
        config.attachmentsDir,
        environmentId,
        ref.sourceThreadId,
        ids,
      );
      sources.set(file.id, ref.sourceThreadId);
      return file;
    }),
  );
  const attachments = [...input.attachments, ...refs];
  return yield* claimBatch(
    { threadId: input.targetThreadId, attachments },
    config.attachmentsDir,
    Option.getOrUndefined(documents),
    sources,
  );
});

type Delegate = Extract<OrchestrationV2Command, { type: "delegated_task.request" }>;

export const makeDelegationIntake = Effect.gen(function* () {
  const receipts = yield* CommandReceiptStoreV2;
  const storage = yield* Effect.context<
    FileSystem.FileSystem | ProjectionStore.ProjectionStoreV2
  >();
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  return Effect.fn("AttachmentClaims.withDelegationClaims")(function* <
    A extends { readonly replayed?: true },
    E extends { readonly _tag: string },
  >(
    command: Delegate,
    targetThreadId: ThreadId,
    submit: (prepared: Delegate) => Effect.Effect<A, E>,
  ) {
    const grant = Option.isNone(config)
      ? Effect.fail(missing())
      : regrantAttachments({
          sourceThreadId: command.parentThreadId,
          targetThreadId,
          attachments: command.attachments ?? [],
          artifactRefs: command.artifactRefs,
        }).pipe(
          Effect.provideService(ServerConfig.ServerConfig, config.value),
          Effect.provide(storage),
        );
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const claim = yield* restore(grant).pipe(
          Effect.mapError(
            (cause) =>
              new TaskPolicyError({
                reasonCode: cause.reasonCode ?? "ARTIFACT_CHANGED",
                stage: "delegation.attachments",
                commitState: "not_submitted",
                retryable: false,
                message: cause.message,
                cause,
              }),
          ),
        );
        const release = releaseClaimedAttachments(claim.claimedPaths).pipe(Effect.provide(storage));
        const attachments = yield* decodeAttachments(claim.attachments).pipe(
          Effect.onError(() => release),
          Effect.mapError(
            (cause) =>
              new TaskPolicyError({
                reasonCode: "ARTIFACT_CHANGED",
                stage: "delegation.attachments",
                commitState: "not_submitted",
                retryable: false,
                message: changed().message,
                cause,
              }),
          ),
        );
        return yield* submit({ ...command, attachments, artifactRefs: undefined }).pipe(
          Effect.tap((result) => (result.replayed ? release : Effect.void)),
          Effect.tapError((error) => {
            if (error._tag !== "OrchestratorDispatchError") return release;
            // An interrupted reply is ambiguous. The durable receipt owns committed copies.
            return receipts.getByCommandId(command.commandId).pipe(
              Effect.mapError(
                (cause) =>
                  new TaskPolicyError({
                    reasonCode: "HISTORY_PERSISTENCE_DEGRADED",
                    stage: "delegation.attachments",
                    commitState: "unknown",
                    retryable: true,
                    message: "Could not confirm the attachment transfer.",
                    cause,
                  }),
              ),
              Effect.flatMap((receipt) =>
                Option.isSome(receipt) && receipt.value.status === "accepted"
                  ? Effect.void
                  : release,
              ),
            );
          }),
        );
      }),
    );
  });
});
