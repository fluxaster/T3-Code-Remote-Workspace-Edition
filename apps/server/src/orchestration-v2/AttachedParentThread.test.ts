import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShellPatch,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { formatAttachedSessionContext } from "./ProviderTurnStartService.ts";
import { diffThreadShell } from "./ShellStream.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:attached-parent");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };

const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for attached-parent tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

function makeTestLayer(name: string) {
  const layerDatabase = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
}

const createThread = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  id: string,
  options?: {
    readonly commandId?: string;
    readonly attachedParentThreadId?: ThreadId;
    readonly workflowRun?: {
      readonly environmentId: EnvironmentId;
      readonly runId: string;
      readonly workflow: string;
      readonly step: string;
    };
  },
) =>
  orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(options?.commandId ?? `create:${id}`),
    threadId: ThreadId.make(id),
    projectId,
    title: `Thread ${id}`,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
    ...(options?.attachedParentThreadId === undefined
      ? {}
      : { attachedParentThreadId: options.attachedParentThreadId }),
    ...(options?.workflowRun === undefined ? {} : { workflowRun: options.workflowRun }),
  });

const setAttachedParent = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  commandId: string,
  threadId: ThreadId,
  parentThreadId: ThreadId | null,
) =>
  orchestrator.dispatch({
    type: "thread.attached-parent.set",
    commandId: CommandId.make(commandId),
    threadId,
    parentThreadId,
  });

const encodeAppThread = Schema.encodeEffect(OrchestrationV2AppThreadJson);
const decodeAppThread = Schema.decodeUnknownEffect(OrchestrationV2AppThreadJson);
const encodeHttpSnapshot = Schema.encodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot),
);
const decodeHttpSnapshot = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot),
);
const encodeStreamItem = Schema.encodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ShellStreamItem),
);
const decodeStreamItem = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ShellStreamItem),
);
const encodeShellPatch = Schema.encodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadShellPatch),
);
const decodeShellPatch = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadShellPatch),
);

describe("AttachedParentThread (attachedParentThreadId)", () => {
  it.effect(
    "creates attached child threads as normal listed threads and enforces depth/validation on thread.create",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const rootId = ThreadId.make("thread:root");
        const level1Id = ThreadId.make("thread:level-1");
        const level2Id = ThreadId.make("thread:level-2");
        const level3Id = ThreadId.make("thread:level-3");
        const level4Id = ThreadId.make("thread:level-4");

        yield* createThread(orchestrator, rootId);
        yield* createThread(orchestrator, level1Id, { attachedParentThreadId: rootId });
        yield* createThread(orchestrator, level2Id, { attachedParentThreadId: level1Id });
        yield* createThread(orchestrator, level3Id, { attachedParentThreadId: level2Id });

        // Depth 4 on create must be rejected (max depth 3: nested / nested-twice / nested-thrice).
        const tooDeep = yield* createThread(orchestrator, level4Id, {
          attachedParentThreadId: level3Id,
        }).pipe(Effect.flip);
        assert.instanceOf(tooDeep, Orchestrator.OrchestratorDispatchError);

        // Self-attachment on create must be rejected.
        const selfCreate = yield* createThread(orchestrator, "thread:self-create", {
          attachedParentThreadId: ThreadId.make("thread:self-create"),
        }).pipe(Effect.flip);
        assert.instanceOf(selfCreate, Orchestrator.OrchestratorDispatchError);

        // Missing parent on create must be rejected.
        const missingParent = yield* createThread(orchestrator, "thread:missing-parent", {
          attachedParentThreadId: ThreadId.make("thread:does-not-exist"),
        }).pipe(Effect.flip);
        assert.instanceOf(missingParent, Orchestrator.OrchestratorDispatchError);

        // Verify lineage stays orthogonal (normal listed top-level lineage) and shells carry attachedParentThreadId.
        const level1Thread = yield* projections.getThread(level1Id);
        assert.equal(level1Thread.attachedParentThreadId, rootId);
        assert.isNull(level1Thread.lineage.parentThreadId);
        assert.isNull(level1Thread.lineage.relationshipToParent);
        assert.equal(level1Thread.lineage.rootThreadId, level1Id);
        assert.isTrue(isListedThreadLineage(level1Thread.lineage));

        const snapshot = yield* projections.getShellSnapshot();
        const byId = new Map(snapshot.threads.map((shell) => [shell.id, shell]));
        assert.isUndefined(byId.get(rootId)?.attachedParentThreadId);
        assert.equal(byId.get(level1Id)?.attachedParentThreadId, rootId);
        assert.equal(byId.get(level2Id)?.attachedParentThreadId, level1Id);
        assert.equal(byId.get(level3Id)?.attachedParentThreadId, level2Id);

        // defaultAttachedParentFromThreadId resolves atomically under lock:
        // depth-3 caller clamps to its depth-2 parent; cross-project stays standalone; promoting updates target.
        const clampedChildId = ThreadId.make("thread:default-clamped");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:default-clamped"),
          threadId: clampedChildId,
          projectId,
          title: "Clamped Child",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          defaultAttachedParentFromThreadId: level3Id,
          createdBy: "agent",
          creationSource: "mcp",
        });
        assert.equal(
          (yield* projections.getThread(clampedChildId)).attachedParentThreadId,
          level2Id,
        );

        const crossProjectChildId = ThreadId.make("thread:default-cross-project");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:default-cross-project"),
          threadId: crossProjectChildId,
          projectId: ProjectId.make("project:other"),
          title: "Cross-Project Child",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          defaultAttachedParentFromThreadId: rootId,
          createdBy: "agent",
          creationSource: "mcp",
        });
        assert.isUndefined(
          (yield* projections.getThread(crossProjectChildId)).attachedParentThreadId,
        );

        // Promote level3Id to top-level, then default-attach from it -> attaches directly under level3Id.
        yield* orchestrator.dispatch({
          type: "thread.attached-parent.set",
          commandId: CommandId.make("cmd:promote-level3"),
          threadId: level3Id,
          parentThreadId: null,
        });
        const afterPromoteChildId = ThreadId.make("thread:default-after-promote");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:default-after-promote"),
          threadId: afterPromoteChildId,
          projectId,
          title: "After Promote Child",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          defaultAttachedParentFromThreadId: level3Id,
          createdBy: "agent",
          creationSource: "mcp",
        });
        assert.equal(
          (yield* projections.getThread(afterPromoteChildId)).attachedParentThreadId,
          level3Id,
        );
        assert.isUndefined(byId.get(level4Id));
      }).pipe(Effect.provide(makeTestLayer("attached-create"))),
  );

  it.effect(
    "attaches, reparents, detaches idempotently, and rejects self-loops, cycles, and depth > 3 (including subtrees)",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const a = ThreadId.make("thread:a");
        const b = ThreadId.make("thread:b");
        const c = ThreadId.make("thread:c");
        const d = ThreadId.make("thread:d");
        const x = ThreadId.make("thread:x");
        const y = ThreadId.make("thread:y");

        for (const id of [a, b, c, d, x, y]) {
          yield* createThread(orchestrator, id);
        }

        const initialShellB = yield* projections.getThreadShell(b);
        assert.isNotNull(initialShellB);

        // Attach b -> a, c -> b, d -> c (depths 0, 1, 2, 3).
        yield* setAttachedParent(orchestrator, "attach-b-to-a", b, a);
        yield* setAttachedParent(orchestrator, "attach-c-to-b", c, b);
        yield* setAttachedParent(orchestrator, "attach-d-to-c", d, c);

        const updatedShellB = yield* projections.getThreadShell(b);
        assert.equal(updatedShellB?.attachedParentThreadId, a);
        // Organizational attachment does not bump activity updatedAt.
        assert.equal(
          DateTime.toEpochMillis(updatedShellB!.updatedAt),
          DateTime.toEpochMillis(initialShellB!.updatedAt),
        );

        // Idempotent no-op succeeds without advancing snapshotSequence.
        const seqBefore = (yield* projections.getShellSnapshot()).snapshotSequence;
        yield* setAttachedParent(orchestrator, "attach-b-to-a-noop", b, a);
        assert.equal((yield* projections.getShellSnapshot()).snapshotSequence, seqBefore);

        // Reject self-loop.
        const selfLoop = yield* setAttachedParent(orchestrator, "self-loop", a, a).pipe(
          Effect.flip,
        );
        assert.instanceOf(selfLoop, Orchestrator.OrchestratorDispatchError);

        // Reject direct 2-node cycle (a -> b when b -> a).
        const twoCycle = yield* setAttachedParent(orchestrator, "two-cycle", a, b).pipe(
          Effect.flip,
        );
        assert.instanceOf(twoCycle, Orchestrator.OrchestratorDispatchError);

        // Reject deeper cycle (a -> c when a -> b -> c).
        const deepCycle = yield* setAttachedParent(orchestrator, "deep-cycle", a, c).pipe(
          Effect.flip,
        );
        assert.instanceOf(deepCycle, Orchestrator.OrchestratorDispatchError);

        // Reject attaching leaf x under depth-3 thread d.
        const leafTooDeep = yield* setAttachedParent(orchestrator, "leaf-too-deep", x, d).pipe(
          Effect.flip,
        );
        assert.instanceOf(leafTooDeep, Orchestrator.OrchestratorDispatchError);

        // Build subtree x -> y (height 1).
        yield* setAttachedParent(orchestrator, "attach-y-to-x", y, x);

        // Reparenting x (height 1) under c (depth 2) would put y at depth 4 -> reject!
        const subtreeTooDeep = yield* setAttachedParent(
          orchestrator,
          "subtree-too-deep",
          x,
          c,
        ).pipe(Effect.flip);
        assert.instanceOf(subtreeTooDeep, Orchestrator.OrchestratorDispatchError);

        // Reparenting x (height 1) under b (depth 1) puts x at depth 2 and y at depth 3 -> allowed!
        yield* setAttachedParent(orchestrator, "subtree-fits", x, b);
        assert.equal((yield* projections.getThread(x)).attachedParentThreadId, b);
        assert.equal((yield* projections.getThread(y)).attachedParentThreadId, x);

        // Reparenting and detaching to null works cleanly.
        yield* setAttachedParent(orchestrator, "reparent-x-to-a", x, a);
        assert.equal((yield* projections.getThread(x)).attachedParentThreadId, a);
        yield* setAttachedParent(orchestrator, "detach-x", x, null);
        assert.isNull((yield* projections.getThread(x)).attachedParentThreadId);
        assert.isNull((yield* projections.getThreadShell(x))?.attachedParentThreadId);
      }).pipe(Effect.provide(makeTestLayer("attached-mutate-invariants"))),
  );

  it.effect(
    "rejects attaching under subagent, sideChat, or workflowStep threads and rejects attaching non-listed threads",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const parentId = ThreadId.make("thread:normal-parent");
        const candidateId = ThreadId.make("thread:candidate");
        const subagentId = ThreadId.make("thread:subagent-child");
        const sideChatId = ThreadId.make("thread:side-chat");
        const workflowStepId = ThreadId.make("thread:workflow-step");

        yield* createThread(orchestrator, parentId);
        yield* createThread(orchestrator, candidateId);
        yield* createThread(orchestrator, workflowStepId, {
          workflowRun: {
            environmentId: EnvironmentId.make("env:local"),
            runId: "wf-run-1",
            workflow: "review",
            step: "step-1",
          },
        });

        // Create a real sideChat via thread.fork with sideChat: true.
        yield* orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("fork-side-chat"),
          sourceThreadId: parentId,
          targetThreadId: sideChatId,
          sourcePoint: { type: "latest_stable" },
          sideChat: true,
          createdBy: "user",
          creationSource: "web",
        });

        // Create a real subagent thread via projection event (mirroring provider/app subagent creation).
        const now = yield* DateTime.now;
        const parentThread = yield* projections.getThread(parentId);
        yield* projections.apply({
          id: "evt:subagent-created" as never,
          type: "thread.created",
          threadId: subagentId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...parentThread,
            id: subagentId,
            title: "Subagent",
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "subagent",
              rootThreadId: parentId,
            },
          },
        });

        for (const [label, forbiddenParent] of [
          ["subagent", subagentId],
          ["sideChat", sideChatId],
          ["workflowStep", workflowStepId],
        ] as const) {
          const onSet = yield* setAttachedParent(
            orchestrator,
            `set-under-${label}`,
            candidateId,
            forbiddenParent,
          ).pipe(Effect.flip);
          assert.instanceOf(onSet, Orchestrator.OrchestratorDispatchError);

          const onCreate = yield* createThread(orchestrator, `thread:create-under-${label}`, {
            attachedParentThreadId: forbiddenParent,
          }).pipe(Effect.flip);
          assert.instanceOf(onCreate, Orchestrator.OrchestratorDispatchError);
        }

        // A non-listed thread (subagent / sideChat / workflowStep) also cannot be attached under a normal parent.
        const attachSubagent = yield* setAttachedParent(
          orchestrator,
          "attach-subagent",
          subagentId,
          parentId,
        ).pipe(Effect.flip);
        assert.instanceOf(attachSubagent, Orchestrator.OrchestratorDispatchError);

        const attachWorkflowStep = yield* setAttachedParent(
          orchestrator,
          "attach-workflow-step",
          workflowStepId,
          parentId,
        ).pipe(Effect.flip);
        assert.instanceOf(attachWorkflowStep, Orchestrator.OrchestratorDispatchError);
      }).pipe(Effect.provide(makeTestLayer("attached-non-listed-rejected"))),
  );

  it.effect(
    "preserves attached children when parent is archived, and promotes/detaches them without cascade deletion when parent is deleted",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const rootId = ThreadId.make("thread:del-root");
        const midId = ThreadId.make("thread:del-mid");
        const childId = ThreadId.make("thread:del-child");
        const grandchildId = ThreadId.make("thread:del-grandchild");
        const archivedParentId = ThreadId.make("thread:arch-parent");
        const archivedParentChildId = ThreadId.make("thread:arch-child");

        yield* createThread(orchestrator, rootId);
        yield* createThread(orchestrator, midId, { attachedParentThreadId: rootId });
        yield* createThread(orchestrator, childId, { attachedParentThreadId: midId });
        yield* createThread(orchestrator, grandchildId, { attachedParentThreadId: childId });
        yield* createThread(orchestrator, archivedParentId);
        yield* createThread(orchestrator, archivedParentChildId, {
          attachedParentThreadId: archivedParentId,
        });

        // 1. Archiving parent leaves attached child active and unarchived.
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("archive-parent"),
          threadId: archivedParentId,
        });
        const childOfArchived = yield* projections.getThread(archivedParentChildId);
        assert.isNull(childOfArchived.archivedAt);
        assert.isNull(childOfArchived.deletedAt);
        assert.equal(childOfArchived.attachedParentThreadId, archivedParentId);

        // 2. Hard-deleting middle parent promotes its direct child to rootId, leaving grandchild untouched.
        const childUpdatedAtBefore = (yield* projections.getThread(childId)).updatedAt;
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete-mid"),
          threadId: midId,
        });

        const deletedMid = yield* projections.getThread(midId);
        assert.isNotNull(deletedMid.deletedAt);

        const promotedChild = yield* projections.getThread(childId);
        assert.isNull(promotedChild.deletedAt);
        assert.equal(promotedChild.attachedParentThreadId, rootId);
        assert.equal(
          DateTime.toEpochMillis(promotedChild.updatedAt),
          DateTime.toEpochMillis(childUpdatedAtBefore),
        );

        const grandchild = yield* projections.getThread(grandchildId);
        assert.isNull(grandchild.deletedAt);
        assert.equal(grandchild.attachedParentThreadId, childId);

        // 3. Hard-deleting root promotes childId to null (top-level), leaving no dangling reference.
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete-root"),
          threadId: rootId,
        });

        const topLevelChild = yield* projections.getThread(childId);
        assert.isNull(topLevelChild.deletedAt);
        assert.isNull(topLevelChild.attachedParentThreadId);
        assert.isNull((yield* projections.getThreadShell(childId))?.attachedParentThreadId);

        // Attaching under a deleted parent is rejected.
        const attachToDeleted = yield* setAttachedParent(
          orchestrator,
          "attach-to-deleted",
          childId,
          rootId,
        ).pipe(Effect.flip);
        assert.instanceOf(attachToDeleted, Orchestrator.OrchestratorDispatchError);

        // 4. Child remains fully usable after parent deletion (can update metadata / reparent).
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("rename-surviving-child"),
          threadId: childId,
          title: "Still Alive",
        });
        assert.equal((yield* projections.getThread(childId)).title, "Still Alive");

        // 5. onlyIfUnused: true with existing message does not delete parent or promote children.
        const keepParentId = ThreadId.make("thread:keep-parent");
        const keepChildId = ThreadId.make("thread:keep-child");
        yield* createThread(orchestrator, keepParentId);
        yield* createThread(orchestrator, keepChildId, { attachedParentThreadId: keepParentId });
        const now = yield* DateTime.now;
        yield* projections.apply({
          id: "evt:keep-msg" as never,
          type: "message.updated",
          threadId: keepParentId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: MessageId.make("msg:keep-1"),
            threadId: keepParentId,
            runId: null,
            nodeId: null,
            role: "user",
            text: "keep me",
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete-keep-if-unused"),
          threadId: keepParentId,
          onlyIfUnused: true,
        });
        assert.isNull((yield* projections.getThread(keepParentId)).deletedAt);
        assert.equal(
          (yield* projections.getThread(keepChildId)).attachedParentThreadId,
          keepParentId,
        );
      }).pipe(Effect.provide(makeTestLayer("attached-archive-and-delete"))),
  );

  it.effect(
    "round-trips attachedParentThreadId losslessly through shell wire codec, patches, and legacy JSON",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const parentId = ThreadId.make("thread:wire-parent");
        const childId = ThreadId.make("thread:wire-child");
        const detachedId = ThreadId.make("thread:wire-detached");

        yield* createThread(orchestrator, parentId);
        yield* createThread(orchestrator, childId, { attachedParentThreadId: parentId });
        yield* createThread(orchestrator, detachedId, { attachedParentThreadId: parentId });
        yield* setAttachedParent(orchestrator, "wire-detach", detachedId, null);

        const snapshot = yield* projections.getShellSnapshot();
        const httpSnapshot = {
          schemaVersion: snapshot.schemaVersion,
          snapshotSequence: snapshot.snapshotSequence,
          projects: [],
          threads: snapshot.threads,
          archivedThreads: snapshot.archivedThreads,
        };

        // Compact + idTable wire round-trip preserves undefined, ThreadId, and null accurately.
        const wireJson = JSON.parse(
          JSON.stringify(
            encodeHttpSnapshot({
              ...httpSnapshot,
              compactShell: true,
              idTable: true,
            }),
          ),
        );
        const decodedSnapshot = decodeHttpSnapshot(wireJson);
        const decodedById = new Map(decodedSnapshot.threads.map((shell) => [shell.id, shell]));
        assert.isUndefined(decodedById.get(parentId)?.attachedParentThreadId);
        assert.equal(decodedById.get(childId)?.attachedParentThreadId, parentId);
        assert.isNull(decodedById.get(detachedId)?.attachedParentThreadId);

        // Stream thread.updated with compactShell preserves attachedParentThreadId.
        const childShell = decodedById.get(childId)!;
        const streamUpdatedWire = JSON.parse(
          JSON.stringify(
            encodeStreamItem({
              kind: "thread.updated",
              sequence: snapshot.snapshotSequence,
              location: "active",
              thread: childShell,
              compactShell: true,
            }),
          ),
        );
        const decodedStreamUpdated = decodeStreamItem(streamUpdatedWire);
        assert.equal(decodedStreamUpdated.kind, "thread.updated");
        if (decodedStreamUpdated.kind === "thread.updated") {
          assert.equal(decodedStreamUpdated.thread.attachedParentThreadId, parentId);
        }

        // Shell diff & patch round-trip for attach and detach transitions.
        const beforeDetach: OrchestrationV2ThreadShell = childShell;
        const afterDetach: OrchestrationV2ThreadShell = {
          ...childShell,
          attachedParentThreadId: null,
        };
        const detachPatch = diffThreadShell(beforeDetach, afterDetach);
        assert.deepEqual(detachPatch, { attachedParentThreadId: null });
        const decodedDetachPatch = decodeShellPatch(
          JSON.parse(JSON.stringify(encodeShellPatch(detachPatch!))),
        );
        assert.deepEqual(decodedDetachPatch, { attachedParentThreadId: null });

        // Shell diff for attach (undefined -> ThreadId) and reparent (parentA -> parentB).
        const parentShell = decodedById.get(parentId)!;
        const attachPatch = diffThreadShell(parentShell, {
          ...parentShell,
          attachedParentThreadId: childId,
        });
        assert.deepEqual(attachPatch, { attachedParentThreadId: childId });
        const decodedAttachPatch = decodeShellPatch(
          JSON.parse(JSON.stringify(encodeShellPatch(attachPatch!))),
        );
        assert.deepEqual(decodedAttachPatch, { attachedParentThreadId: childId });

        // Backward compatibility: legacy SQLite JSON payload without attachedParentThreadId decodes cleanly.
        const parentThread = yield* projections.getThread(parentId);
        const encodedLegacy = JSON.parse(
          JSON.stringify(yield* encodeAppThread(parentThread)),
        ) as Record<string, unknown>;
        delete encodedLegacy.attachedParentThreadId;
        const decodedLegacy = yield* decodeAppThread(encodedLegacy);
        assert.isUndefined(decodedLegacy.attachedParentThreadId);
      }).pipe(Effect.provide(makeTestLayer("attached-wire-and-compat"))),
  );

  it.effect(
    "does not inherit attachedParentThreadId on fork, sideChat, or subagent and strips legacy non-listed rows",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const parentId = ThreadId.make("thread:p109-parent");
        const attachedChildId = ThreadId.make("thread:p109-attached");
        const normalForkId = ThreadId.make("thread:p109-fork");
        const sideChatId = ThreadId.make("thread:p109-sidechat");
        const subagentId = ThreadId.make("thread:p109-subagent");

        yield* createThread(orchestrator, parentId);
        yield* createThread(orchestrator, attachedChildId, { attachedParentThreadId: parentId });

        // Seed a completed run on the attached child so a regular fork can be created from it.
        const now = yield* DateTime.now;
        const runId = RunId.make("run:p109-1");
        yield* projections.apply({
          id: "evt:p109-run" as never,
          type: "run.created",
          threadId: attachedChildId,
          runId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId: attachedChildId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("msg:p109-1"),
            rootNodeId: NodeId.make("node:p109-root"),
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });

        // 1. Regular fork from attachedChildId must NOT inherit attachedParentThreadId.
        yield* orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("p109-fork"),
          sourceThreadId: attachedChildId,
          targetThreadId: normalForkId,
          sourcePoint: { type: "run", runId },
          createdBy: "user",
          creationSource: "web",
        });

        // 2. Side chat from attachedChildId must NOT inherit attachedParentThreadId.
        yield* orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("p109-sidechat"),
          sourceThreadId: attachedChildId,
          targetThreadId: sideChatId,
          sourcePoint: { type: "latest_stable" },
          sideChat: true,
          createdBy: "user",
          creationSource: "web",
        });

        // 3. Subagent constructed via makeSubagentChildThread must NOT inherit attachedParentThreadId.
        const attachedThread = yield* projections.getThread(attachedChildId);
        const subagentThread = makeSubagentChildThread({
          parentThread: attachedThread,
          childThreadId: subagentId,
          parentNodeId: NodeId.make("node:p109-sub"),
          activeProviderThreadId: null,
          providerInstanceId: instanceId,
          modelSelection,
          title: "Subagent",
          now,
          createdBy: "agent",
          creationSource: "mcp",
        });
        assert.isUndefined(subagentThread.attachedParentThreadId);
        yield* projections.apply({
          id: "evt:p109-subagent" as never,
          type: "thread.created",
          threadId: subagentId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: subagentThread,
        });

        assert.isUndefined((yield* projections.getThread(normalForkId)).attachedParentThreadId);
        assert.isUndefined((yield* projections.getThread(sideChatId)).attachedParentThreadId);
        assert.isUndefined((yield* projections.getThread(subagentId)).attachedParentThreadId);
        assert.deepEqual(yield* projections.listLiveAttachedChildThreadIds(parentId), [
          attachedChildId,
        ]);

        // 4. Legacy dirty non-listed rows carrying attachedParentThreadId are filtered out by ProjectionStore.
        const dirtySubagentId = ThreadId.make("thread:p109-dirty-subagent");
        const dirtySideChatId = ThreadId.make("thread:p109-dirty-sidechat");
        const dirtyWorkflowStepId = ThreadId.make("thread:p109-dirty-workflow");
        const dirtyRows = [
          {
            id: dirtySubagentId,
            lineage: {
              parentThreadId: attachedChildId,
              relationshipToParent: "subagent" as const,
              rootThreadId: attachedChildId,
            },
          },
          {
            id: dirtySideChatId,
            lineage: {
              parentThreadId: attachedChildId,
              relationshipToParent: "fork" as const,
              rootThreadId: attachedChildId,
              sideChat: true,
            },
          },
          {
            id: dirtyWorkflowStepId,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: dirtyWorkflowStepId,
              workflowStep: true,
            },
          },
        ] as const;
        for (const dirty of dirtyRows) {
          yield* projections.apply({
            id: `evt:${dirty.id}` as never,
            type: "thread.created",
            threadId: dirty.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...attachedThread,
              id: dirty.id,
              title: dirty.id,
              lineage: dirty.lineage,
              attachedParentThreadId: parentId,
            },
          });
        }

        // Neither listLiveAttachedChildThreadIds nor shell projections expose attachedParentThreadId for non-listed rows.
        assert.deepEqual(yield* projections.listLiveAttachedChildThreadIds(parentId), [
          attachedChildId,
        ]);
        const snapshot = yield* projections.getShellSnapshot();
        const byId = new Map(snapshot.threads.map((shell) => [shell.id, shell]));
        for (const dirty of dirtyRows) {
          assert.isUndefined((yield* projections.getThreadShell(dirty.id))?.attachedParentThreadId);
          assert.isUndefined(byId.get(dirty.id)?.attachedParentThreadId);
        }
        const activeEntries = yield* projections.listActiveThreads(projectId);
        for (const dirty of dirtyRows) {
          assert.isUndefined(
            activeEntries.find((entry) => entry.id === dirty.id)?.attachedParentThreadId,
          );
        }
      }).pipe(Effect.provide(makeTestLayer("attached-p109-no-pollution"))),
  );

  it("formats <attached_session_context> compactly and injects zero bytes for standalone sessions", () => {
    // Standalone thread -> zero bytes.
    assert.equal(formatAttachedSessionContext({ parent: null, children: [] }), "");

    // Attached child -> compact block with parent metadata and read/send hints.
    const childContext = formatAttachedSessionContext({
      parent: {
        id: ThreadId.make("thread:main"),
        title: "Main Architecture",
        modelSelection: { instanceId, model: "claude-opus-4-6" },
      },
      children: [],
    });
    assert.include(childContext, "<attached_session_context>");
    assert.include(childContext, 'role="attached_child"');
    assert.include(childContext, 'parentThreadId="thread:main"');
    assert.include(childContext, 'parentTitle="Main Architecture"');
    assert.include(childContext, 'parentModel="claude-opus-4-6"');
    assert.include(childContext, "t3_thread_read");
    assert.include(childContext, "t3_notify_parent");
    assert.include(childContext, "t3_thread_send");
    assert.isBelow(Buffer.byteLength(childContext, "utf8"), 400);

    // Even with a full 36-char UUID parentThreadId and an 80-char CJK title, context stays < 400 UTF-8 bytes.
    const uuidChildContext = formatAttachedSessionContext({
      parent: {
        id: ThreadId.make("36cd1799-2747-456b-a975-4ae3ae8758ca"),
        title: "论文图表多面板切图与共享坐标轴修复验收".repeat(5),
        modelSelection: { instanceId, model: "claude-opus-4-6" },
      },
      children: [],
    });
    assert.isBelow(Buffer.byteLength(uuidChildContext, "utf8"), 400);

    // Parent with >8 attached children -> capped at 8 entries with threadId, title, model, status.
    const children = Array.from({ length: 10 }, (_, idx) => ({
      id: ThreadId.make(`thread:child-${idx}`),
      title: `Child ${idx}`,
      modelSelection: { instanceId, model: idx % 2 === 0 ? "gpt-5.4" : "gemini-3.1-pro" },
      status: idx === 0 ? ("running" as const) : ("idle" as const),
    }));
    const parentContext = formatAttachedSessionContext({ parent: null, children });
    assert.include(parentContext, "<attached_session_context>");
    assert.notInclude(parentContext, 'role="attached_child"');
    assert.include(parentContext, 'threadId="thread:child-0"');
    assert.include(parentContext, 'threadId="thread:child-7"');
    assert.notInclude(parentContext, 'threadId="thread:child-8"');
    assert.include(parentContext, 'status="running"');
  });

  it.effect(
    "injects <attached_session_context> in ProviderTurnStartService only for threads with attached relations (zero bytes for standalone)",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("attached-turn-start-e2e");
        const captured = new Map<ThreadId, string>();
        const driver = ProviderDriverKind.make("codex");
        const captureAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
          instanceId,
          driver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: (input) =>
            Effect.gen(function* () {
              const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
              const now = yield* DateTime.now;
              return {
                instanceId,
                driver,
                providerSessionId: input.providerSessionId,
                providerSession: {
                  id: input.providerSessionId,
                  driver,
                  providerInstanceId: instanceId,
                  status: "ready" as const,
                  cwd,
                  model: modelSelection.model,
                  capabilities: CodexProviderCapabilities,
                  createdAt: now,
                  updatedAt: now,
                  lastError: null,
                },
                events: Stream.fromQueue(events),
                ensureThread: ({ threadId: appThreadId }) =>
                  Effect.succeed({
                    id: ProviderThreadId.make(`pt:${appThreadId}`),
                    driver,
                    providerInstanceId: instanceId,
                    providerSessionId: input.providerSessionId,
                    appThreadId,
                    ownerNodeId: null,
                    nativeThreadRef: {
                      driver,
                      nativeId: `native:${appThreadId}`,
                      strength: "strong" as const,
                    },
                    nativeConversationHeadRef: null,
                    status: "idle" as const,
                    firstRunOrdinal: null,
                    lastRunOrdinal: null,
                    handoffIds: [],
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                  }),
                resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
                startTurn: (turn) =>
                  Effect.gen(function* () {
                    captured.set(turn.threadId, turn.message.text);
                    const turnId = ProviderTurnId.make(`pturn:${turn.attemptId}`);
                    yield* Queue.offer(events, {
                      type: "provider_turn.updated",
                      driver,
                      providerTurn: {
                        id: turnId,
                        providerThreadId: turn.providerThread.id,
                        nodeId: turn.rootNodeId,
                        runAttemptId: turn.attemptId,
                        nativeTurnRef: null,
                        ordinal: turn.providerTurnOrdinal,
                        status: "completed",
                        startedAt: now,
                        completedAt: now,
                      },
                    });
                    yield* Queue.offer(events, {
                      type: "turn.terminal",
                      driver,
                      providerThreadId: turn.providerThread.id,
                      providerTurnId: turnId,
                      runOrdinal: turn.runOrdinal,
                      status: "completed",
                      failure: null,
                      threadDisposition: "reusable",
                    });
                  }),
                steerTurn: () => Effect.die("unused"),
                interruptTurn: () => Effect.void,
                respondToRuntimeRequest: () => Effect.die("unused"),
                readThreadSnapshot: () => Effect.die("unused"),
                rollbackThread: () => Effect.die("unused"),
                forkThread: () => Effect.die("unused"),
              };
            }),
        };

        const layerDatabase = SqlitePersistence.layerMemory;
        const testLayer = Layer.mergeAll(
          layerDatabase,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(layerDatabase),
          ),
          ProviderReplayHarness.layerWithRegistry(
            { name: "attached-turn-start-e2e", runtimePolicyOverride: { cwd } },
            ProviderAdapterRegistry.layerFromAdapters([captureAdapter]),
            { databaseLayer: layerDatabase, runEffectWorker: false },
          ),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

          const standaloneId = ThreadId.make("thread:e2e-standalone");
          const parentId = ThreadId.make("thread:e2e-parent");
          const childId = ThreadId.make("thread:e2e-child");
          const archivedChildId = ThreadId.make("thread:e2e-archived-child");

          yield* createThread(orchestrator, standaloneId);
          yield* createThread(orchestrator, parentId);
          yield* createThread(orchestrator, childId, { attachedParentThreadId: parentId });
          yield* createThread(orchestrator, archivedChildId, {
            attachedParentThreadId: parentId,
          });
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("e2e-archive-child"),
            threadId: archivedChildId,
          });

          const dispatchAndDrain = (threadId: ThreadId, text: string) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`send:${threadId}`),
                threadId,
                messageId: MessageId.make(`msg:${threadId}`),
                text,
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "web",
              });
              yield* worker.drain();
            });

          yield* dispatchAndDrain(standaloneId, "Standalone prompt");
          yield* dispatchAndDrain(childId, "Child prompt");
          yield* dispatchAndDrain(parentId, "Parent prompt");

          // 1. Standalone session receives exact original prompt (0 injected bytes).
          assert.equal(captured.get(standaloneId), "Standalone prompt");

          // 2. Attached child session receives compact parent context block.
          const childDelivered = captured.get(childId) ?? "";
          assert.include(childDelivered, "<attached_session_context>");
          assert.include(childDelivered, 'role="attached_child"');
          assert.include(childDelivered, `parentThreadId="${parentId}"`);
          assert.include(childDelivered, "t3_thread_read");
          assert.include(childDelivered, "t3_notify_parent");
          assert.include(childDelivered, "t3_thread_send");
          assert.isTrue(childDelivered.endsWith("Child prompt"));

          // 3. Parent session receives active attached children list (archived child excluded).
          const parentDelivered = captured.get(parentId) ?? "";
          assert.include(parentDelivered, "<attached_session_context>");
          assert.include(parentDelivered, `threadId="${childId}"`);
          assert.notInclude(parentDelivered, archivedChildId);
          assert.isTrue(parentDelivered.endsWith("Parent prompt"));
        }).pipe(Effect.provide(testLayer));
      }),
  );
});
