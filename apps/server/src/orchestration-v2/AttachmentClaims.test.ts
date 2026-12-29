// oxlint-disable effecttsgo/node-builtin-import -- seeds and lists attachment files synchronously to assert what a claim keeps
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  type ChatAttachment,
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { extractedTextPath } from "../attachmentPaths.ts";
import {
  createAttachmentId,
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { extractDocumentText } from "../provider/documentTextWorker.ts";
import {
  attachmentIsPendingUpload,
  claimPendingAttachments,
  makeDelegationIntake,
  regrantAttachments,
  releaseClaimedAttachments,
} from "./AttachmentClaims.ts";
import * as EventSink from "./EventSink.ts";
import { checkDelegation } from "./TaskOwnershipPolicy.ts";
import {
  makeMessage,
  makePersistenceLayers,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";

const layerTest = Layer.mergeAll(NodeServices.layer).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-attachment-claims-" })),
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
);

const stagePendingUpload = Effect.fn("test.stagePendingUpload")(function* (input: {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const pendingId = createPendingAttachmentId();
  const attachment: ChatAttachment = {
    type: "image",
    id: ChatAttachmentId.make(pendingId!),
    name: input.name,
    mimeType: input.mimeType,
    sizeBytes: input.bytes.byteLength,
  };
  yield* Effect.sync(() => {
    NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`), input.bytes);
  });
  return attachment;
});

describe("AttachmentClaims", () => {
  it.effect("claims a pending upload into the thread store and rewrites the id", () =>
    Effect.gen(function* () {
      const pending = yield* stagePendingUpload({
        name: "screenshot.png",
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "image/png",
      });
      const config = yield* ServerConfig.ServerConfig;

      const claimed = yield* claimPendingAttachments({
        threadId: "thread-claims-1",
        attachments: [pending],
      });

      expect(claimed.attachments).toHaveLength(1);
      const attachment = claimed.attachments[0]!;
      expect(attachmentIsPendingUpload(attachment)).toBe(false);
      expect(parseThreadSegmentFromAttachmentId(attachment.id)).toBe("thread-claims-1");
      expect(claimed.claimedPaths).toHaveLength(1);
      expect(NodeFS.existsSync(claimed.claimedPaths[0]!)).toBe(true);
      const pendingFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("pending-"),
      );
      expect(pendingFiles).toHaveLength(1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "refreshes extracted RTF text when claiming a pending upload from before the update",
    () =>
      Effect.gen(function* () {
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const id = ChatAttachmentId.make(createPendingAttachmentId("rtf"));
        const path = NodePath.join(attachmentsDir, `${id}.rtf`);
        const source = String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg21866 KOI8;}{\f1\cpg28605 Arial;}}\f0 \'a6\'a7 \f1 49 \'a4 {\field{\*\fldinst MACROBUTTON None n\u228\'e4me}}}`;
        NodeFS.mkdirSync(attachmentsDir, { recursive: true });
        NodeFS.writeFileSync(path, source);
        NodeFS.writeFileSync(`${path}.txt`, "¦§ 49 ¤");
        NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${id}.rtf-v2.txt`), "ії 49 ¤");
        NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${id}.rtf-v3.txt`), "ії 49 € ");
        NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${id}.rtf-v4.txt`), "ії 49 € ");
        NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${id}.rtf-v5.txt`), "stale\tcolumn");

        const claimed = yield* claimPendingAttachments({
          threadId: "thread-claims-rtf",
          attachments: [
            {
              type: "file",
              id,
              name: "legacy.rtf",
              mimeType: "application/rtf",
              sizeBytes: source.length,
            },
          ],
        });

        expect(claimed.claimedPaths).toHaveLength(2);
        expect(NodeFS.readFileSync(claimed.claimedPaths[1]!, "utf8")).toBe("ії 49 € näme");
      }).pipe(
        Effect.provideService(DocumentText.DocumentText, {
          ensure: (path) =>
            Effect.promise(async () => {
              const text = await extractDocumentText(path, ".rtf");
              const sidecar = extractedTextPath(path);
              NodeFS.writeFileSync(sidecar, text, "utf8");
              return sidecar;
            }),
        }),
        Effect.provide(layerTest),
      ),
  );

  it.effect("rejects a size mismatch and cleans up earlier claims from the batch", () =>
    Effect.gen(function* () {
      const good = yield* stagePendingUpload({
        name: "one.png",
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "image/png",
      });
      const staged = yield* stagePendingUpload({
        name: "two.png",
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "image/png",
      });
      const mismatched = { ...staged, sizeBytes: 999 };
      const config = yield* ServerConfig.ServerConfig;

      const result = yield* Effect.exit(
        claimPendingAttachments({
          threadId: "thread-claims-4",
          attachments: [good, mismatched],
        }),
      );

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        const error = result.cause;
        expect(String(error)).toContain("stored size does not match");
      }
      const claimedFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-claims-4-"),
      );
      expect(claimedFiles).toHaveLength(0);
    }).pipe(Effect.provide(layerTest)),
  );
});

it.effect(
  "grants only source-owned files, makes independent copies and rolls back a failed batch",
  () =>
    Effect.gen(function* () {
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const sink = yield* EventSink.EventSinkV2;
      const sourceThreadId = ThreadId.make("source:one");
      const targetThreadId = ThreadId.make("target:two");
      // These two source names have the same on-disk prefix.
      const otherThreadId = ThreadId.make("source-one");
      const now = yield* DateTime.now;
      const run = makeRun(sourceThreadId, RunId.make("run:source"), now);
      const file = (id: string) => ({
        id: ChatAttachmentId.make(id),
        type: "file" as const,
        name: "owned.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
      });
      const first = file(createAttachmentId(sourceThreadId, "txt")!);
      const second = file(createAttachmentId(sourceThreadId, "txt")!);
      const path = (attachment: ChatAttachment) =>
        resolveAttachmentPath({ attachmentsDir, attachment })!;
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      NodeFS.writeFileSync(path(first), "data", "utf8");
      yield* sink.write({
        events: [
          threadCreatedEvent("source", makeThread(sourceThreadId, now), now),
          threadCreatedEvent("other", makeThread(otherThreadId, now), now),
          runEvent("run", "run.created", run),
          messageUpdatedEvent(
            "message",
            makeMessage(sourceThreadId, MessageId.make("file"), now, {
              attachments: [first, second],
              runId: run.id,
            }),
          ),
        ],
      });
      const grant = { sourceThreadId, targetThreadId, attachments: [first] };
      expect(
        yield* Effect.flip(regrantAttachments({ ...grant, sourceThreadId: otherThreadId })),
      ).toMatchObject({ reasonCode: "ARTIFACT_ACCESS_DENIED" });
      expect(
        yield* Effect.flip(regrantAttachments({ ...grant, attachments: [first, second] })),
      ).toMatchObject({ reasonCode: "ARTIFACT_NOT_FOUND" });
      expect(
        NodeFS.readdirSync(attachmentsDir).filter((entry) => entry.startsWith("target-two-")),
      ).toEqual([]);
      expect(
        yield* Effect.flip(
          regrantAttachments({ ...grant, attachments: [{ ...first, sizeBytes: 8 }] }),
        ),
      ).toMatchObject({ reasonCode: "ARTIFACT_CHANGED" });
      expect(
        yield* Effect.flip(
          claimPendingAttachments({ threadId: sourceThreadId, attachments: [second] }),
        ),
      ).toMatchObject({ reasonCode: "ARTIFACT_NOT_FOUND" });
      const copy = yield* regrantAttachments(grant);
      expect(copy.attachments[0]?.id).not.toBe(first.id);
      expect(parseThreadSegmentFromAttachmentId(copy.attachments[0]!.id)).toBe("target-two");
      NodeFS.writeFileSync(path(first), "edit", "utf8");
      expect(NodeFS.readFileSync(path(copy.attachments[0]!), "utf8")).toBe("data");
      yield* releaseClaimedAttachments(copy.claimedPaths);
      expect(NodeFS.readFileSync(path(first), "utf8")).toBe("edit");
    }).pipe(Effect.provide(Layer.merge(layerTest, makePersistenceLayers().layerAll))),
);

it.effect(
  "releases rejected and replayed grants and keeps a committed copy after the reply is lost",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("source-environment");
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const sourceId = ThreadId.make("source");
      const targetId = ThreadId.make("target");
      const source = makeThread(sourceId, now);
      const run = makeRun(sourceId, RunId.make("source-run"), now);
      const file = {
        type: "file" as const,
        id: ChatAttachmentId.make(createAttachmentId(sourceId, "txt")!),
        name: "source.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
      };
      const path = (attachment: ChatAttachment) =>
        resolveAttachmentPath({ attachmentsDir, attachment })!;
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      NodeFS.writeFileSync(path(file), "data", "utf8");
      yield* sink.write({
        events: [
          threadCreatedEvent("source-created", source, now),
          runEvent("source-run", "run.created", run),
          messageUpdatedEvent(
            "source-file",
            makeMessage(sourceId, MessageId.make("file"), now, {
              attachments: [file],
              runId: run.id,
            }),
          ),
        ],
      });
      const request = {
        type: "delegated_task.request",
        commandId: CommandId.make("grant"),
        task: "Review file",
        parentThreadId: sourceId,
        parentRunId: run.id,
        parentNodeId: NodeId.make("root"),
        createdBy: "agent",
        creationSource: "mcp",
        runtimeMode: "full-access",
        interactionMode: "default",
        modelSelection: run.modelSelection,
        artifactRefs: [
          {
            artifactId: file.id,
            sourceThreadId: sourceId,
            name: file.name,
            mimeType: file.mimeType,
            environmentId,
            kind: "document",
            availability: "available",
            sizeBytes: file.sizeBytes,
          },
        ],
      } as const;
      const intake = yield* makeDelegationIntake.pipe(
        Effect.provideService(ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      );
      const copies = () =>
        NodeFS.readdirSync(attachmentsDir).filter((name) => name.startsWith("target-"));
      const wrongEnvironment = {
        ...request,
        artifactRefs: [
          { ...request.artifactRefs[0], environmentId: EnvironmentId.make("elsewhere") },
        ],
      };
      expect(
        yield* Effect.flip(
          intake(wrongEnvironment, targetId, () =>
            Effect.die("A foreign artifact must not reach dispatch"),
          ),
        ),
      ).toMatchObject({ reasonCode: "ARTIFACT_ACCESS_DENIED" });
      expect(copies()).toEqual([]);
      const refused = yield* Effect.flip(
        intake(request, targetId, (prepared) =>
          Effect.gen(function* () {
            expect(copies()).toHaveLength(1);
            yield* checkDelegation(
              { thread: { ...source, runtimeMode: "approval-required" } },
              prepared,
              undefined,
              undefined,
            );
            return {};
          }),
        ),
      );
      expect(refused).toMatchObject({ reasonCode: "PERMISSION_ESCALATION_BLOCKED" });
      expect(copies()).toEqual([]);
      const lost = { _tag: "OrchestratorDispatchError" } as const;
      yield* Effect.flip(intake(request, targetId, () => Effect.fail(lost)));
      expect(copies()).toEqual([]);
      yield* Effect.flip(
        intake(request, targetId, (prepared) =>
          Effect.gen(function* () {
            const clone = prepared.attachments![0]!;
            expect(clone.id).not.toBe(file.id);
            expect(NodeFS.readFileSync(path(clone), "utf8")).toBe("data");
            yield* sink.commitCommand({
              commandId: request.commandId,
              commandType: request.type,
              threadId: sourceId,
              acceptedAt: now,
              effects: [],
              events: [
                threadCreatedEvent("target-created", makeThread(targetId, now), now),
                messageUpdatedEvent(
                  "target-file",
                  makeMessage(targetId, MessageId.make("clone"), now, { attachments: [clone] }),
                ),
              ],
            });
            return yield* Effect.fail(lost);
          }),
        ),
      );
      const committed = copies();
      expect(committed).toHaveLength(1);
      yield* intake(request, targetId, () => Effect.succeed({ replayed: true as const }));
      expect(copies()).toEqual(committed);
      expect(NodeFS.readFileSync(path(file), "utf8")).toBe("data");
    }).pipe(Effect.provide(Layer.merge(layerTest, makePersistenceLayers().layerAll))),
);
