import { expect, it } from "@effect/vitest";
import {
  canonicalJsonDigest,
  ChatAttachmentId,
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderRequestKind,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makeMessage, messageUpdatedEvent } from "../../testkit/PersistenceFixtures.ts";
import { createAttachmentId } from "../attachmentStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import { ownedRunIds } from "./TaskOwnershipPolicy.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
const parentId = ThreadId.make("thread:owner");
const projectId = ProjectId.make("project:owner");
const peer = EnvironmentId.make("peer");
const origin = {
  environmentId: peer,
  threadId: ThreadId.make("thread:peer-parent"),
  title: "Remote",
};
const layerTest = ProviderReplayHarness.layerWithRegistry(
  { name: "task-ownership" },
  ProviderAdapterRegistry.layerFromAdapters([
    {
      driver,
      instanceId,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("This test never starts a provider process."),
    },
  ]),
  { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
);

const message = (threadId: ThreadId, key: string) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`message:${key}`),
    threadId,
    messageId: MessageId.make(`message:${key}`),
    text: key,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  }) as const;

const create = Effect.fn("test.create")(function* (
  id = parentId,
  delegatedFrom?: OrchestrationV2AppThread["delegatedFrom"],
) {
  const service = yield* Orchestrator.OrchestratorV2;
  yield* service.dispatch({
    type: "thread.create",
    threadId: id,
    projectId,
    commandId: CommandId.make(`create:${id}`),
    title: "Thread",
    modelSelection,
    ...modes,
    branch: null,
    worktreePath: null,
    ...(delegatedFrom === undefined
      ? { createdBy: "user" as const, creationSource: "web" as const }
      : {
          delegatedFrom,
          linkOrigin: { sessionId: "test-peer", label: "Peer", access: "full-access" as const },
          createdBy: "agent" as const,
          creationSource: "mcp" as const,
        }),
  });
  yield* service.dispatch(
    delegatedFrom
      ? {
          ...message(id, id),
          createdBy: "agent",
          creationSource: "mcp",
          linkedSender: delegatedFrom,
        }
      : message(id, id),
  );
  return (yield* service.getThreadRecords(id, ["runs"])).runs[0]!;
});

const delegate = (parent: OrchestrationV2Run, key: string) =>
  ({
    type: "delegated_task.request",
    commandId: CommandId.make(key),
    parentThreadId: parent.threadId,
    parentRunId: parent.id,
    parentNodeId: parent.rootNodeId!,
    task: key,
    modelSelection,
    ...modes,
    createdBy: "agent",
    creationSource: "mcp",
  }) as const;

const remote = (parent: OrchestrationV2Run, key: string) =>
  ({
    type: "delegated_task.remote.request",
    commandId: CommandId.make(key),
    parentThreadId: parent.threadId,
    parentRunId: parent.id,
    parentNodeId: parent.rootNodeId!,
    task: key,
    modelSelection,
    driver,
    remoteChild: {
      environmentId: peer,
      threadId: ThreadId.make("peer:child"),
      label: "Peer",
      runId: RunId.make("peer:run"),
    },
  }) as const;

const family = Effect.fn("test.family")(function* () {
  const service = yield* Orchestrator.OrchestratorV2;
  const parent = yield* create();
  yield* service.dispatch(delegate(parent, "original"));
  const task = (yield* service.getThreadRecords(parentId, ["subagents"])).subagents[0]!;
  const childId = task.childThreadId!;
  const run = (yield* service.getThreadRecords(childId, ["runs"])).runs[0]!;
  return { service, parent, task, childId, run };
});

const finish = Effect.fn("test.finish")(function* (run: OrchestrationV2Run, text?: string) {
  const now = yield* DateTime.now;
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.write({
    commandId: CommandId.make(`command:runtime-reconcile:${run.id}`),
    events: [
      ...(text === undefined
        ? []
        : [
            messageUpdatedEvent(
              `report:${run.id}`,
              makeMessage(run.threadId, MessageId.make(`report:${run.id}`), now, {
                runId: run.id,
                nodeId: run.rootNodeId,
                text,
              }),
            ),
          ]),
      {
        id: EventId.make(`end:${run.id}`),
        type: "run.updated",
        threadId: run.threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      },
    ],
  });
});

function cancelInput(task: OrchestrationV2Subagent, key: string) {
  return {
    taskId: task.id,
    parentThreadId: task.threadId,
    command: {
      type: "thread.stop",
      threadId: task.childThreadId!,
      stopDelegatedTasks: false,
      commandId: CommandId.make(key),
    },
    stopDescendants: () => Effect.die("Stale requests cannot reach descendants"),
  } as const;
}

const runParentStop = Effect.fn("test.runParentStop")(function* (commandId: CommandId) {
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const stop = outbox.get(`effect:${commandId}:delegated-tasks.stop`);
  expect(Option.getOrThrow(yield* stop).status).toBe("pending");
  expect(yield* outbox.hasUnsettledCheckpointCapture(parentId)).toBe(true);
  expect(yield* worker.runOnce({ lane: "control" })).toBe(false);
  expect(yield* worker.runOnce({ lane: "housekeeping" })).toBe(true);
  expect(yield* worker.runOnce({ lane: "control" })).toBe(true);
  expect(Option.getOrThrow(yield* stop).status).toBe("succeeded");
});

it.effect("rejects local and peer delegation under the command lock for both kinds of child", () =>
  Effect.gen(function* () {
    const { service, childId, run } = yield* family();
    const peerRun = yield* create(ThreadId.make("peer:landed"), origin);
    for (const [child, parentThreadId] of [
      [run, parentId],
      [peerRun, origin.threadId],
    ] as const) {
      for (const request of [
        delegate(child, `local:${child.id}`),
        remote(child, `peer:${child.id}`),
      ]) {
        const refused = yield* Effect.flip(service.dispatch(request));
        expect(refused).toMatchObject({
          reasonCode: "NESTED_SUBAGENT_NOT_ALLOWED",
          parentThreadId,
          retryable: false,
          commitState: "not_submitted",
          nextActions: expect.any(Array),
          ...(child === peerRun ? { parentEnvironmentId: peer } : {}),
        });
        const restricted = yield* Effect.flip(
          service.dispatch(request).pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: "approval-required",
              interactionMode: "plan",
            }),
          ),
        );
        expect(restricted).toMatchObject({
          reasonCode: "NESTED_SUBAGENT_NOT_ALLOWED",
          parentThreadId,
        });
        const after = yield* service.getThreadRecords(child.threadId, ["subagents", "runs"]);
        expect(after.subagents).toHaveLength(0);
        expect(after.runs).toHaveLength(1);
      }
    }
    expect(run.threadId).toBe(childId);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "does not trust preflight after the parent loses runtime or interaction permissions",
  () =>
    Effect.gen(function* () {
      const service = yield* Orchestrator.OrchestratorV2;
      const run = yield* create();
      const local = delegate(run, "raised-child");
      const linked = remote(run, "raised-peer");
      const sink = yield* EventSink.EventSinkV2;
      const attempt = (yield* service.getThreadRecords(parentId, ["attempts"])).attempts[0]!;
      yield* sink.write({
        events: [
          {
            type: "run-attempt.updated",
            id: EventId.make("started-modes"),
            threadId: parentId,
            runId: run.id,
            occurredAt: yield* DateTime.now,
            payload: { ...attempt, startedModes: modes },
          },
        ],
      });
      yield* service.dispatch({
        type: "thread.runtime-mode.set",
        threadId: parentId,
        commandId: CommandId.make("lower"),
        runtimeMode: "approval-required",
      });
      for (const command of [local, linked]) {
        const error = yield* Effect.flip(
          service.dispatch(command).pipe(Effect.provideService(DispatchModeLimit, modes)),
        );
        expect(error).toMatchObject({
          reasonCode: "PERMISSION_ESCALATION_BLOCKED",
          requestedMode: "full-access",
          effectiveCeiling: "approval-required",
        });
      }
      expect(yield* Effect.flip(service.dispatch(linked))).toMatchObject({
        reasonCode: "PERMISSION_ESCALATION_BLOCKED",
        effectiveCeiling: "approval-required",
      });
      yield* service.dispatch({
        type: "thread.interaction-mode.set",
        threadId: parentId,
        commandId: CommandId.make("plan"),
        interactionMode: "plan",
      });
      expect(
        yield* Effect.flip(service.dispatch({ ...local, runtimeMode: "approval-required" })),
      ).toMatchObject({ reasonCode: "INTERACTION_MODE_BLOCKED" });
      expect((yield* service.getThreadRecords(parentId, ["subagents"])).subagents).toHaveLength(0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "hands a completed child to the user atomically, preserving the original report across recovery and Stop",
  () =>
    Effect.gen(function* () {
      const { service, childId, task, run } = yield* family();
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* finish(run);
      yield* service.recoverDelegatedTasks;
      const original = (yield* service.getThreadRecords(parentId, ["subagents"])).subagents[0]!;
      expect(original.status).toBe("completed");
      expect(original.ownership).toEqual({ owner: "parent", generation: 0 });
      const receipt = yield* service.dispatch(message(childId, "user-owned"));
      const takeover = receipt.storedEvents.find(({ event }) => event.type === "subagent.updated");
      expect(takeover?.event.payload).toMatchObject({
        id: task.id,
        ownership: { owner: "user", generation: 1 },
      });
      expect(receipt.storedEvents.some(({ event }) => event.type === "run.created")).toBe(true);
      const child = yield* service.getThreadRecords(childId, [
        "runs",
        "messages",
        "contextTransfers",
      ]);
      const userRun = child.runs[1]!;
      expect(userRun.delegatedTaskId).toBeUndefined();
      expect(userRun.ownership).toEqual({ owner: "user", generation: 1 });
      expect(child.runs[0]?.ownership).toEqual({ owner: "parent", generation: 0 });
      expect([...ownedRunIds(original, child)]).toEqual([run.id]);
      const legacy = { ...child, runs: child.runs.map(({ delegatedTaskId: _id, ...row }) => row) };
      expect([...ownedRunIds(original, legacy)]).toEqual([run.id]);
      expect(ownedRunIds(original, { ...legacy, contextTransfers: [] }).size).toBe(0);
      expect(
        yield* Effect.flip(
          service.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("delete-with-takeover"),
            threadId: parentId,
          }),
        ),
      ).toMatchObject({ reasonCode: "TARGET_BUSY" });
      const failure = yield* Effect.flip(
        threads.cancelDelegatedTask(cancelInput(task, "late-cancel")),
      );
      expect(failure).toMatchObject({ reasonCode: "TASK_ALREADY_FINISHED" });
      const stopId = CommandId.make("parent-stop");
      yield* service.dispatch({ type: "thread.stop", threadId: parentId, commandId: stopId });
      yield* threads.stopDelegatedTasks({ threadId: parentId, commandId: stopId });
      const after = yield* service.getThreadRecords(childId, ["runs", "turnItems"]);
      expect(after.runs[1]).toEqual(userRun);
      expect(after.turnItems.some((item) => item.type === "run_interrupt_request")).toBe(false);
      yield* finish(userRun, "Private reply after takeover");
      yield* service.recoverDelegatedTasks;
      const records = yield* service.getThreadRecords(parentId, ["subagents", "turnItems"]);
      expect(records.subagents).toHaveLength(1);
      expect(records.subagents[0]).toMatchObject({
        result: original.result,
        status: original.status,
        ownership: { owner: "user", generation: 1 },
      });
      expect(records.turnItems.find((item) => item.type === "subagent")).toMatchObject({
        result: original.result,
        ownership: { owner: "user", generation: 1 },
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect("checks both expected generation and run before any descendant or Stop side effect", () =>
  Effect.gen(function* () {
    const { service, task, childId, run } = yield* family();
    for (const expected of [{ expectedGeneration: 1 }, { expectedRunId: RunId.make("other") }]) {
      const rejected = yield* Effect.flip(
        service.cancelDelegatedTask({
          ...cancelInput(task, "stale"),
          ...expected,
        }),
      );
      expect(rejected).toMatchObject({ reasonCode: "TASK_OWNERSHIP_CHANGED" });
    }
    expect((yield* service.getThreadRecords(childId, ["runs"])).runs[0]).toEqual(run);
    yield* service.cancelDelegatedTask({
      ...cancelInput(task, "current"),
      expectedGeneration: 0,
      expectedRunId: run.id,
      stopDescendants: () => Effect.void,
    });
    expect(
      (yield* service.getThreadRecords(parentId, ["subagents"])).subagents[0]?.cancelledRunId,
    ).toBe(run.id);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("blocks archive and deletion for active local tasks", () =>
  Effect.gen(function* () {
    const { service } = yield* family();
    for (const type of ["thread.archive", "thread.delete"] as const) {
      expect(
        yield* Effect.flip(
          service.dispatch({ type, threadId: parentId, commandId: CommandId.make(type) }),
        ),
      ).toMatchObject({ reasonCode: "TARGET_BUSY" });
    }
    expect((yield* service.getThreadRecords(parentId, [])).thread).toMatchObject({
      archivedAt: null,
      deletedAt: null,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "stops an owned child, but a delayed parent Stop cannot overtake an explicit takeover",
  () =>
    Effect.gen(function* () {
      const { service, childId, parent, task } = yield* family();
      yield* service.dispatch(delegate(parent, "second"));
      const sibling = (yield* service.getThreadRecords(parentId, ["subagents"])).subagents.find(
        (row) => row.id !== task.id,
      )!;
      const commandId = CommandId.make("stop-both");
      yield* service.dispatch({ type: "thread.stop", commandId, threadId: parentId });
      const before = yield* service.getThreadRecords(childId, ["runs"]);
      yield* service.dispatch({ ...message(childId, "take-over"), takeOver: true });
      const user = yield* service.getThreadRecords(childId, ["runs"]);
      expect(user.runs.length).toBeGreaterThan(before.runs.length);
      yield* runParentStop(commandId);
      expect((yield* service.getThreadRecords(childId, ["runs"])).runs).toEqual(user.runs);
      const other = yield* service.getThreadRecords(sibling.childThreadId!, ["runs", "turnItems"]);
      expect(
        other.turnItems.some((item) => item.type === "run_interrupt_request") ||
          other.runs[0]?.status === "interrupted",
      ).toBe(true);
      yield* finish(user.runs[0]!, "Report after takeover");
      yield* service.recoverDelegatedTasks;
      const after = yield* service.getThreadRecords(childId, ["runs"]);
      expect(after.runs[0]?.ownership).toEqual({ owner: "user", generation: 1 });
      const retired = (yield* service.getThreadRecords(parentId, ["subagents"])).subagents.find(
        (entry) => entry.id === task.id,
      );
      expect(retired).toMatchObject({
        status: "interrupted",
        failure: { reasonCode: "TASK_TAKEN_OVER" },
      });
      expect(retired?.result).not.toBe("Report after takeover");
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "keeps remote stops outstanding across refusal, loss of contact and stale confirmations",
  () =>
    Effect.gen(function* () {
      const service = yield* Orchestrator.OrchestratorV2;
      const run = yield* create();
      yield* service.dispatch(remote(run, "elsewhere"));
      const read = service.getThreadRecords(parentId, ["subagents", "turnItems"]);
      const task = (yield* read).subagents[0]!;
      expect(task.remoteStopState).toBe("not_requested");
      const archive = {
        type: "thread.archive",
        threadId: parentId,
        commandId: CommandId.make("archive"),
      } as const;
      const remove = {
        type: "thread.delete",
        threadId: parentId,
        commandId: CommandId.make("delete"),
      } as const;
      for (const command of [archive, remove]) {
        expect(yield* Effect.flip(service.dispatch(command))).toMatchObject({
          reasonCode: "TARGET_BUSY",
        });
      }
      const commandId = CommandId.make("stop");
      yield* service.dispatch({ type: "thread.stop", threadId: parentId, commandId });
      yield* runParentStop(commandId);
      const stopped = (yield* read).subagents[0]!;
      expect(stopped).toMatchObject({
        remoteStopState: "requested",
        remoteChild: { stoppedThere: false },
      });
      const report = {
        type: "delegated_task.remote.complete",
        parentThreadId: parentId,
        taskId: task.id,
        status: "interrupted",
        result: "Late result",
        stoppedThere: "stopped",
      } as const;
      for (const remoteStopState of ["rejected", "unreachable", "unconfirmed"] as const) {
        yield* service.dispatch({
          ...report,
          commandId: CommandId.make(remoteStopState),
          remoteStopState,
        });
        const { subagents, turnItems } = yield* read;
        expect(subagents[0]).toMatchObject({
          result: stopped.result,
          remoteStopState,
          remoteChild: { stoppedThere: false },
        });
        expect(turnItems.find((item) => item.type === "subagent")).toMatchObject({
          remoteStopState,
        });
        expect(yield* Effect.flip(service.dispatch(archive))).toMatchObject({
          reasonCode: "TARGET_BUSY",
        });
        expect(yield* Effect.flip(service.dispatch(remove))).toMatchObject({
          reasonCode: "TARGET_BUSY",
        });
      }
      yield* service.dispatch({
        type: "delegated_task.remote.stop",
        parentThreadId: parentId,
        commandId: CommandId.make("retry"),
        taskId: task.id,
      });
      expect(
        yield* Effect.flip(
          service.dispatch({
            ...report,
            commandId: CommandId.make("stale"),
            remoteStopState: "confirmed",
            stopCount: 0,
          }),
        ),
      ).toMatchObject({ reasonCode: "TASK_OWNERSHIP_CHANGED" });
      yield* service.dispatch({
        ...report,
        commandId: CommandId.make("confirmed"),
        stopCount: 1,
        remoteStopState: "confirmed",
      });
      expect((yield* read).subagents[0]).toMatchObject({
        result: stopped.result,
        remoteStopState: "confirmed",
        remoteChild: { stoppedThere: true },
      });
      yield* service.dispatch(archive);
      yield* service.dispatch(remove);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a legacy stop report without evidence never confirms a refused or unreachable stop",
  () =>
    Effect.gen(function* () {
      const service = yield* Orchestrator.OrchestratorV2;
      const run = yield* create();
      yield* service.dispatch(remote(run, "remote-legacy"));
      const read = service.getThreadRecords(parentId, ["subagents"]);
      const task = (yield* read).subagents[0]!;
      yield* service.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("link-gone"),
        taskId: task.id,
        parentThreadId: parentId,
        status: "failed",
        result: "Link unavailable.",
        stoppedThere: "stopped",
      });
      const result = (yield* read).subagents[0]!;
      expect(result.remoteChild?.stoppedThere).not.toBe(true);
      expect(result.remoteStopState).toBe("unconfirmed");
      yield* service.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("offline"),
        taskId: task.id,
        parentThreadId: parentId,
        status: "failed",
        result: "Unavailable.",
        remoteStopState: "confirmed",
        stoppedThere: "stopped",
        failure: {
          reasonCode: "TARGET_UNREACHABLE",
          stage: "remote.stop",
          commitState: "unknown",
          retryable: true,
        },
      });
      expect((yield* read).subagents[0]).toMatchObject({
        remoteStopState: "unreachable",
        remoteChild: { stoppedThere: false },
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect("includes questions and all live provider approvals in a run-scoped peer cursor", () =>
  Effect.gen(function* () {
    const { service, run, childId } = yield* family();
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const kinds = [
      "user_input",
      ...ProviderRequestKind.literals,
      "dynamic_tool_call",
      "auth_refresh",
    ] as const;
    yield* sink.write({
      events: kinds.map((kind) => ({
        id: EventId.make(`event:${kind}`),
        type: "runtime-request.updated" as const,
        threadId: childId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(kind),
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind,
          status: "pending" as const,
          createdAt: now,
          resolvedAt: null,
          responseCapability: {
            type: "live" as const,
            providerSessionId: ProviderSessionId.make("provider"),
          },
        },
      })),
    });
    const response = yield* threads.waitForThread({
      projectId,
      threadId: childId,
      runId: run.id,
      questionCursor: canonicalJsonDigest([]),
      timeoutMs: 3000,
    });
    const ids = ["user_input", ...ProviderRequestKind.literals].toSorted();
    expect(response.pendingQuestionRequestIds).toEqual(ids);
    expect(response.pendingRequests).toHaveLength(6);
    expect(response.pendingRequests?.map((request) => request.requestKind ?? request.kind)).toEqual(
      ids.map((id) => (id === "user_input" ? "question" : id)),
    );
    expect(
      response.pendingRequests?.every((item) => item.runId === run.id && item.threadId === childId),
    ).toBe(true);
    const { runtimeRequests } = yield* service.getThreadRecords(childId, ["runtimeRequests"]);
    const command = runtimeRequests.find((request) => request.kind === "command")!;
    yield* sink.write({
      events: [
        {
          id: EventId.make("approval-resolved"),
          type: "runtime-request.updated",
          threadId: childId,
          runId: run.id,
          nodeId: command.nodeId,
          occurredAt: now,
          payload: { ...command, status: "resolved", resolvedAt: now, decision: "accept" },
        },
      ],
    });
    const changed = yield* threads.waitForThread({
      projectId,
      threadId: childId,
      runId: run.id,
      questionCursor: canonicalJsonDigest(ids),
      timeoutMs: 3000,
    });
    expect(changed.timedOut).toBe(false);
    expect(changed.pendingQuestionRequestIds).toEqual(ids.filter((id) => id !== "command"));
    expect(changed.pendingRequests).toHaveLength(5);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "refuses merge-back until the target checkpoint commits, then starts the consuming turn",
  () =>
    Effect.gen(function* () {
      const service = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const target = yield* create();
      yield* finish(target);
      const sourceId = ThreadId.make("thread:fork");
      yield* service.dispatch({
        type: "thread.fork",
        sourceThreadId: parentId,
        sourcePoint: { type: "run", runId: target.id },
        targetThreadId: sourceId,
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("fork"),
      });
      yield* service.dispatch(message(sourceId, "work in fork"));
      const source = (yield* service.getThreadRecords(sourceId, ["runs"])).runs[0]!;
      yield* finish(source);
      const id = `effect:checkpoint.capture:${target.id}`;
      yield* outbox.enqueue([
        {
          id,
          threadId: parentId,
          commandId: CommandId.make("capture"),
          request: {
            type: "checkpoint.capture",
            runId: target.id,
            scopeId: CheckpointScopeId.make("scope"),
          },
        },
      ]);
      const merge = {
        type: "thread.merge_back",
        commandId: CommandId.make("merge"),
        sourceThreadId: sourceId,
        targetThreadId: parentId,
        sourcePoint: { type: "run", runId: source.id },
        createdBy: "user",
        creationSource: "web",
      } as const;
      expect(yield* Effect.flip(service.dispatch(merge))).toMatchObject({
        reasonCode: "MERGE_PENDING",
        retryable: true,
      });
      expect(
        (yield* service.getThreadRecords(parentId, ["contextTransfers"])).contextTransfers.some(
          (transfer) => transfer.type === "merge_back",
        ),
      ).toBe(false);
      expect(Option.isSome(yield* outbox.get(id))).toBe(true);
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("captured"),
            type: "run.updated",
            threadId: parentId,
            runId: target.id,
            occurredAt: now,
            payload: {
              ...target,
              status: "completed",
              completedAt: now,
              checkpointId: CheckpointId.make("captured"),
            },
          },
        ],
      });
      yield* service.dispatch(merge);
      const sent = yield* service.dispatch(message(parentId, "consume"));
      const started = sent.storedEvents.find(({ event }) => event.type === "run.created");
      expect(started?.event.payload).toMatchObject({ status: "starting" });
      expect(
        (yield* service.getThreadRecords(parentId, ["contextTransfers"])).contextTransfers.find(
          (transfer) => transfer.type === "merge_back",
        )?.status,
      ).not.toBe("pending");
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "replays the original fork across concurrent requests and rejects another payload for the same key",
  () =>
    Effect.gen(function* () {
      const service = yield* Orchestrator.OrchestratorV2;
      const source = yield* create(parentId, origin);
      yield* finish(source);
      const fork = {
        type: "thread.fork",
        commandId: CommandId.make("fork-a"),
        clientRequestId: "request",
        sourceThreadId: parentId,
        sourcePoint: { type: "run", runId: source.id },
        targetThreadId: ThreadId.make("fork:a"),
        title: "Independent",
        createdBy: "user",
        creationSource: "web",
      } as const;
      const [a, b] = yield* Effect.all(
        [
          service.dispatch(fork),
          service.dispatch({
            ...fork,
            commandId: CommandId.make("fork-b"),
            targetThreadId: ThreadId.make("fork:b"),
          }),
        ],
        { concurrency: 2 },
      );
      expect(a.targetThreadId).toBe(b.targetThreadId);
      expect(a.sequence).toBe(b.sequence);
      expect([a, b].filter((result) => result.replayed)).toHaveLength(1);
      const after = yield* service.getThreadRecords(parentId, ["contextTransfers"]);
      expect(after.contextTransfers.filter((transfer) => transfer.type === "fork")).toHaveLength(1);
      const conflict = yield* Effect.flip(service.dispatch({ ...fork, title: "Changed" }));
      expect(conflict).toMatchObject({ reasonCode: "IDEMPOTENCY_CONFLICT" });
      const childId = a.targetThreadId!;
      expect(
        yield* Effect.flip(service.dispatch({ ...fork, sourceThreadId: childId })),
      ).toMatchObject({ reasonCode: "IDEMPOTENCY_CONFLICT" });
      expect(
        yield* Effect.flip(service.dispatch({ ...fork, sourcePoint: { type: "latest_stable" } })),
      ).toMatchObject({ reasonCode: "IDEMPOTENCY_CONFLICT" });
      yield* service.dispatch(message(childId, "fork-work"));
      const child = yield* service.getThreadRecords(childId, ["runs"]);
      expect(child.thread.delegatedFrom).toBeUndefined();
      yield* service.dispatch(delegate(child.runs[0]!, "fork-delegates"));
      expect((yield* service.getThreadRecords(childId, ["subagents"])).subagents).toHaveLength(1);
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.stopDelegatedTasks({
        threadId: source.threadId,
        commandId: CommandId.make("stop-source"),
      });
      expect((yield* service.getThreadRecords(childId, ["runs"])).runs).toEqual(child.runs);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "keeps a submitted decision when the worker cannot deliver it, recording the failure on both threads",
  () =>
    Effect.gen(function* () {
      const { service, task, run, childId } = yield* family();
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const sessionId = ProviderSessionId.make("session:lost");
      const requestId = RuntimeRequestId.make("request:approval");
      yield* outbox.cancelUnsettled({
        threadId: childId,
        effectTypes: ["provider-turn.start"],
        reason: "Fake provider.",
      });
      yield* sink.write({
        events: [
          {
            id: EventId.make("session-attached"),
            type: "provider-session.attached",
            threadId: childId,
            occurredAt: now,
            payload: {
              id: sessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd: "/repo",
              model: modelSelection.model,
              capabilities: CodexProviderCapabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
          {
            id: EventId.make("approval"),
            type: "runtime-request.updated",
            threadId: childId,
            runId: run.id,
            nodeId: run.rootNodeId!,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId: run.rootNodeId!,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: { type: "live", providerSessionId: sessionId },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
      });
      const decision = {
        type: "runtime-request.respond",
        commandId: CommandId.make("answer"),
        decision: "accept",
        threadId: childId,
        requestId,
      } as const;
      expect((yield* service.dispatch(decision)).deliveryState).toBe("accepted");
      expect(yield* worker.runOnce({ lane: "control" })).toBe(true);
      expect((yield* service.dispatch(decision)).deliveryState).toBe("unconfirmed");
      const child = yield* service.getThreadRecords(childId, ["runtimeRequests", "turnItems"]);
      expect(child.runtimeRequests[0]).toMatchObject({ status: "resolved", decision: "accept" });
      const failure = { reasonCode: "APPROVAL_DELIVERY_UNCONFIRMED", commitState: "accepted" };
      expect(child.turnItems.find((item) => item.type === "error")).toMatchObject({ failure });
      const parent = yield* service.getThreadRecords(parentId, ["subagents", "turnItems"]);
      expect(parent.subagents[0]).toMatchObject({
        id: task.id,
        deliveryState: "unconfirmed",
        failure,
      });
      expect(parent.turnItems.find((item) => item.type === "subagent")).toMatchObject({
        deliveryState: "unconfirmed",
        failure,
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "denies delegation by a provider-native child and retries an unresolved caller identity",
  () =>
    Effect.gen(function* () {
      const { service, parent, task } = yield* family();
      const sink = yield* EventSink.EventSinkV2;
      const node = (yield* service.getThreadRecords(parentId, ["nodes"])).nodes.find(
        (entry) => entry.id === task.id,
      )!;
      const nodeId = NodeId.make("native");
      yield* sink.write({
        events: [
          {
            type: "node.updated",
            id: EventId.make("native"),
            threadId: parentId,
            nodeId,
            runId: parent.id,
            occurredAt: yield* DateTime.now,
            payload: { ...node, id: nodeId, kind: "subagent" },
          },
        ],
      });
      for (const request of [delegate(parent, "nested"), remote(parent, "nested-remote")]) {
        expect(
          yield* Effect.flip(service.dispatch({ ...request, parentNodeId: nodeId })),
        ).toMatchObject({ reasonCode: "NESTED_SUBAGENT_NOT_ALLOWED", parentThreadId: parentId });
        expect(
          yield* Effect.flip(
            service.dispatch({ ...request, parentNodeId: NodeId.make("unresolved") }),
          ),
        ).toMatchObject({ reasonCode: "THREAD_NOT_FOUND", retryable: true });
      }
      expect((yield* service.getThreadRecords(parentId, ["subagents"])).subagents).toHaveLength(1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "settles a late parent report from its own run while an independent sender is already active",
  () =>
    Effect.gen(function* () {
      const { service, run, task, childId } = yield* family();
      yield* finish(run, "Delegated report");
      yield* service.dispatch({
        ...message(childId, "third-party"),
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread:independent"),
      });
      const next = (yield* service.getThreadRecords(childId, ["runs"])).runs[1]!;
      expect(next.ownership).toEqual({ owner: "user", generation: 1 });
      expect(next.delegatedTaskId).toBeUndefined();
      yield* service.recoverDelegatedTasks;
      const read = service.getThreadRecords(parentId, ["subagents", "turnItems"]);
      const result = { status: "completed", result: "Delegated report", ownership: next.ownership };
      expect((yield* read).subagents).toMatchObject([result]);
      expect(
        yield* Effect.flip(service.cancelDelegatedTask(cancelInput(task, "stale-cancel"))),
      ).toMatchObject({ reasonCode: "TASK_ALREADY_FINISHED" });
      yield* finish(next, "Unrelated reply");
      yield* service.recoverDelegatedTasks;
      const after = yield* read;
      expect(after.subagents).toMatchObject([result]);
      expect(after.turnItems.find((item) => item.type === "subagent")).toMatchObject(result);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "prevents a linked Stop arriving on the destination after a user starts another turn",
  () =>
    Effect.gen(function* () {
      const service = yield* Orchestrator.OrchestratorV2;
      const run = yield* create(ThreadId.make("peer:stop"), origin);
      expect(run).toMatchObject({ ownership: { owner: "parent", generation: 0 } });
      yield* finish(run);
      yield* service.dispatch(message(run.threadId, "local user"));
      const before = yield* service.getThreadRecords(run.threadId, ["runs"]);
      expect(before.runs[1]?.ownership).toEqual({ owner: "user", generation: 1 });
      const stop = {
        type: "thread.stop",
        threadId: run.threadId,
        commandId: CommandId.make("stale-peer-stop"),
        stopDelegatedTasks: false,
      } as const;
      expect(
        yield* Effect.flip(
          service.dispatch(stop).pipe(Effect.provideService(DispatchModeLimit, modes)),
        ),
      ).toMatchObject({ reasonCode: "TASK_OWNERSHIP_CHANGED" });
      expect((yield* service.getThreadProjection(run.threadId)).runs).toEqual(before.runs);
      yield* service.dispatch({ ...stop, commandId: CommandId.make("user-stop") });
      const stopped = yield* service.getThreadRecords(run.threadId, ["turnItems", "runs"]);
      expect(
        stopped.runs[1]?.status === "interrupted" ||
          stopped.turnItems.some((item) => item.type === "run_interrupt_request"),
      ).toBe(true);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("does not commit a child or enqueue a run when a source attachment disappeared", () =>
  Effect.gen(function* () {
    const service = yield* Orchestrator.OrchestratorV2;
    const parent = yield* create();
    const sink = yield* EventSink.EventSinkV2;
    const attachment = {
      id: ChatAttachmentId.make(createAttachmentId(parentId, "txt")!),
      name: "file.txt",
      type: "file" as const,
      mimeType: "text/plain",
      sizeBytes: 4,
    };
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        messageUpdatedEvent(
          "missing",
          makeMessage(parentId, MessageId.make("source"), now, {
            runId: parent.id,
            attachments: [attachment],
          }),
        ),
      ],
    });
    expect(
      yield* Effect.flip(
        service.dispatch({ ...delegate(parent, "missing"), attachments: [attachment] }),
      ),
    ).toMatchObject({ reasonCode: "ARTIFACT_NOT_FOUND", commitState: "not_submitted" });
    expect(yield* service.listAppOwnedChildThreadIds(parentId)).toEqual([]);
    const projection = yield* service.getThreadRecords(parentId, ["subagents", "contextTransfers"]);
    expect(projection.subagents).toEqual([]);
    expect(projection.contextTransfers).toEqual([]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "keeps parallel top-level threads and a manually attached thread eligible for one delegation",
  () =>
    Effect.gen(function* () {
      const service = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const root = yield* create();
      const attached = yield* create(ThreadId.make("thread:attached"));
      const parallel = yield* create(ThreadId.make("thread:parallel"));
      yield* service.dispatch({
        type: "thread.attached-parent.set",
        commandId: CommandId.make("attach"),
        threadId: attached.threadId,
        parentThreadId: root.threadId,
      });
      yield* service.dispatch(delegate(attached, "attached-worker"));
      yield* service.dispatch(remote(parallel, "parallel-worker"));
      const stop = CommandId.make("stop-root");
      yield* service.dispatch({ type: "thread.stop", threadId: root.threadId, commandId: stop });
      yield* threads.stopDelegatedTasks({ threadId: root.threadId, commandId: stop });
      for (const source of [parallel, attached]) {
        const records = yield* service.getThreadRecords(source.threadId, ["runs", "subagents"]);
        expect(records.runs).toEqual([source]);
        expect(records.subagents).toMatchObject([
          { status: "running", ownership: { owner: "parent", generation: 0 } },
        ]);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("does not let a completed task cancel a later generation sent by the same parent", () =>
  Effect.gen(function* () {
    const { service, childId, task, run } = yield* family();
    yield* finish(run, "Original result");
    yield* service.recoverDelegatedTasks;
    yield* service.dispatch({
      ...message(childId, "parent-follow-up"),
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: parentId,
    });
    const current = (yield* service.getThreadRecords(childId, ["runs"])).runs[1]!;
    const followup = (yield* service.getThreadRecords(parentId, ["subagents"])).subagents.find(
      (row) => row.id !== task.id,
    )!;
    expect(current.delegatedTaskId).toBe(followup.id);
    expect(current.ownership).toEqual({ owner: "parent", generation: 1 });
    expect(
      yield* Effect.flip(
        service.cancelDelegatedTask({
          ...cancelInput(task, "old-id"),
          expectedRunId: run.id,
          expectedGeneration: 0,
        }),
      ),
    ).toMatchObject({ reasonCode: "TASK_ALREADY_FINISHED" });
    expect(
      yield* Effect.flip(
        service.cancelDelegatedTask({
          ...cancelInput(followup, "wrong-generation"),
          expectedRunId: current.id,
          expectedGeneration: 0,
        }),
      ),
    ).toMatchObject({ reasonCode: "TASK_OWNERSHIP_CHANGED" });
    expect((yield* service.getThreadRecords(childId, ["runs"])).runs[1]).toEqual(current);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a parent Stop covers running and queued siblings on one child, while task_cancel stays scoped",
  () =>
    Effect.gen(function* () {
      const { service, task, childId, run } = yield* family();
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* finish(run, "Done");
      yield* service.recoverDelegatedTasks;
      const send = (key: string) =>
        ({
          ...message(childId, key),
          senderThreadId: parentId,
          createdBy: "agent",
          creationSource: "mcp",
        }) as const;
      yield* service.dispatch(send("parent-active"));
      yield* service.dispatch({
        ...send("parent-queued"),
        dispatchMode: { type: "queue_after_active" },
      });
      const pending = (yield* service.getThreadRecords(parentId, ["subagents"])).subagents.filter(
        (entry) => entry.id !== task.id,
      );
      expect(pending).toHaveLength(2);
      const before = (yield* service.getThreadRecords(childId, ["runs"])).runs;
      expect(before.map((current) => current.status)).toEqual(["completed", "starting", "queued"]);
      const queued = pending.find((entry) => entry.id === before[2]?.delegatedTaskId)!;
      expect(
        yield* Effect.flip(service.cancelDelegatedTask(cancelInput(queued, "only-queued"))),
      ).toMatchObject({ reasonCode: "TASK_OWNERSHIP_CHANGED" });
      expect((yield* service.getThreadRecords(childId, ["runs"])).runs).toEqual(before);
      const commandId = CommandId.make("stop-batch");
      yield* service.dispatch({ type: "thread.stop", commandId, threadId: parentId });
      yield* threads.stopDelegatedTasks({ threadId: parentId, commandId, committedStop: true });
      const after = yield* service.getThreadRecords(childId, ["runs", "turnItems"]);
      expect(after.runs[2]?.queueHeld).toBe(true);
      expect(
        after.runs[1]?.status === "interrupted" ||
          after.turnItems.some(
            (item) => item.type === "run_interrupt_request" && item.runId === before[1]!.id,
          ),
      ).toBe(true);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a user steer on a linked turn revokes a late peer Stop even when the run id is unchanged",
  () =>
    Effect.gen(function* () {
      const service = yield* Orchestrator.OrchestratorV2;
      const run = yield* create(ThreadId.make("peer:steer"), origin);
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          messageUpdatedEvent(
            "steered",
            makeMessage(run.threadId, MessageId.make("user-steer"), now, {
              runId: run.id,
              nodeId: run.rootNodeId,
              role: "user",
              text: "I am taking over.",
            }),
          ),
        ],
      });
      const after = yield* service.getThreadRecords(run.threadId, ["runs"]);
      expect(after.runs).toMatchObject([
        { id: run.id, ownership: { owner: "user", generation: 1 } },
      ]);
      const rejected = yield* Effect.flip(
        service
          .dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop-steered"),
            threadId: run.threadId,
            stopDelegatedTasks: false,
          })
          .pipe(Effect.provideService(DispatchModeLimit, modes)),
      );
      expect(rejected).toMatchObject({ reasonCode: "TASK_OWNERSHIP_CHANGED" });
      expect((yield* service.getThreadRecords(run.threadId, ["runs"])).runs).toEqual(after.runs);
    }).pipe(Effect.provide(layerTest)),
);
