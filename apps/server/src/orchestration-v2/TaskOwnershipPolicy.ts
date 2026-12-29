import {
  canonicalJsonDigest,
  type CollaborationArtifacts,
  CollaborationFailure,
  type CollaborationDeliveryState,
  classifyApprovalFailure,
  EnvironmentId,
  isCompactionCommandMessage,
  isDelegatedAppThread,
  isOrchestrationV2WorkActive,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ProviderRequestKind,
  type RemoteStopState,
  type RunId,
  type TaskOwnershipState,
  ThreadId,
} from "@t3tools/contracts";
import type { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { followUpOwnerRun, isActiveRun } from "./CommandPolicy.ts";
import type { OrchestrationEffectStatusV2 } from "./EffectOutbox.ts";
import type { ProjectionStoreV2 } from "./ProjectionStore.ts";
import type { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import {
  delegationPermission,
  type DispatchModes,
  type RuntimeModeCeiling,
} from "./DispatchModeLimit.ts";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
} from "./RestartBackgroundNote.ts";

export class TaskPolicyError extends Schema.TaggedError<TaskPolicyError>()("TaskPolicyError", {
  ...CollaborationFailure.fields,
  message: Schema.String,
  parentThreadId: Schema.optional(ThreadId),
  parentEnvironmentId: Schema.optional(EnvironmentId),
  taskId: Schema.optional(NodeId),
  cause: Schema.optional(Schema.Defect()),
}) {}

export const isTaskPolicyError = Schema.is(TaskPolicyError);

type LocalRequest = Extract<OrchestrationV2Command, { type: "delegated_task.request" }>;
type RemoteRequest = Extract<
  OrchestrationV2InternalCommand,
  { type: "delegated_task.remote.request" }
>;
type Message = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;
type Task = OrchestrationV2Subagent;

export interface ExpectedTask {
  readonly expectedRunId?: RunId;
  readonly expectedGeneration?: number;
}

export interface TaskStopTarget extends ExpectedTask {
  readonly parentThreadId: ThreadId;
  readonly taskId: NodeId;
  readonly siblings?: readonly { readonly taskId: NodeId; readonly expectedGeneration: number }[];
}

export type RemoteCompletion = Extract<
  OrchestrationV2InternalCommand,
  { type: "delegated_task.remote.complete" }
> &
  ExpectedTask & {
    readonly remoteStopState?: RemoteStopState;
    readonly failure?: CollaborationFailure;
  };

export type TaskCommand<Command> = Command extends RemoteRequest
  ? Command & Partial<DispatchModes>
  : Command extends RemoteCompletion
    ? RemoteCompletion
    : Command extends Message
      ? Command & { readonly takeOver?: boolean }
      : Command extends { readonly type: "thread.stop" }
        ? Command & { readonly delegatedTask?: TaskStopTarget }
        : Command;

export const identityUnavailable = (parentThreadId: ThreadId, cause?: unknown) =>
  new TaskPolicyError({
    parentThreadId,
    reasonCode: "THREAD_NOT_FOUND",
    stage: "delegation.identity",
    commitState: "not_submitted",
    retryable: true,
    message: `Cannot verify the delegating thread ${parentThreadId}. Retry once it is available.`,
    cause,
  });

export const checkDelegation = Effect.fn("TaskOwnershipPolicy.checkDelegation")(function* (
  projection: Pick<OrchestrationV2ThreadProjection, "thread"> &
    Partial<Pick<OrchestrationV2ThreadProjection, "nodes" | "runs" | "attempts">>,
  command: LocalRequest | TaskCommand<RemoteRequest>,
  limit: DispatchModes | undefined,
  ceiling: RuntimeModeCeiling | undefined,
) {
  const parent = projection.thread;
  if (parent?.id !== command.parentThreadId || parent.lineage?.relationshipToParent === undefined)
    return yield* identityUnavailable(command.parentThreadId);
  const node = projection.nodes?.find((candidate) => candidate.id === command.parentNodeId);
  if (isDelegatedAppThread(parent) || node?.kind === "subagent") {
    const parentThreadId =
      parent.delegatedFrom?.threadId ??
      (node?.kind === "subagent" ? parent.id : parent.lineage.parentThreadId);
    const reference =
      parentThreadId === null ? "the parent thread" : `parent thread ${parentThreadId}`;
    return yield* new TaskPolicyError({
      reasonCode: "NESTED_SUBAGENT_NOT_ALLOWED",
      stage: "delegation.identity",
      commitState: "not_submitted",
      retryable: false,
      ...(parentThreadId === null ? {} : { parentThreadId }),
      parentEnvironmentId: parent.delegatedFrom?.environmentId,
      message: `NESTED_SUBAGENT_NOT_ALLOWED. Ask ${reference} to delegate this work.`,
      nextActions: [`Send the request to ${reference}.`, "Continue the work in this thread."],
    });
  }
  if (projection.nodes && (!node || node.runId !== command.parentRunId))
    return yield* identityUnavailable(command.parentThreadId);
  if (parent.deletedAt !== null || parent.archivedAt !== null) {
    return yield* new TaskPolicyError({
      parentThreadId: parent.id,
      reasonCode: parent.deletedAt !== null ? "THREAD_DELETED" : "THREAD_ARCHIVED",
      stage: "delegation.identity",
      commitState: "not_submitted",
      retryable: false,
      message: `Thread ${parent.id} is archived or deleted.`,
    });
  }
  // A legacy remote request may have no explicit modes. Recheck the calling turn's
  // recorded modes in that case, as the live thread may have been lowered since launch.
  const run = projection.runs?.find((candidate) => candidate.id === command.parentRunId);
  const started = projection.attempts?.find(
    (attempt) => attempt.id === run?.activeAttemptId,
  )?.startedModes;
  const modes =
    command.type === "delegated_task.request"
      ? command
      : {
          runtimeMode: command.runtimeMode ?? limit?.runtimeMode ?? started?.runtimeMode,
          interactionMode:
            command.interactionMode ?? limit?.interactionMode ?? started?.interactionMode,
        };
  const decision = delegationPermission(parent, modes, limit, ceiling, started);
  if (!decision.ok) {
    return yield* new TaskPolicyError({
      ...decision,
      parentThreadId: parent.id,
      message: `${decision.reasonCode}. Use the current permissions of thread ${parent.id} or lower.`,
      nextActions: ["Refresh the parent thread and inherit its current modes."],
    });
  }
});

export const parentOwnership = (generation = 0): TaskOwnershipState => ({
  owner: "parent",
  generation,
});

export type OwnedRun = OrchestrationV2Run & { readonly ownership?: TaskOwnershipState };
export type ThreadWithOwnership = Omit<OrchestrationV2ThreadProjection, "runs"> & {
  readonly runs: readonly OwnedRun[];
};

// Keep the generation in the task row and the binding on the run. A read after
// restart must give the same owner without a separate mutable registry.
export const withRunOwnership = Effect.fnUntraced(function* <
  Records extends Pick<ChildControls, "thread"> & Partial<Pick<ChildControls, "runs">>,
>(store: Pick<ProjectionStoreV2["Service"], "getThreadRecords">, records: Records) {
  const { thread, runs } = records;
  if (!runs?.length || !isDelegatedAppThread(thread)) return records;
  const origin = thread.delegatedFrom;
  if (origin != null) {
    const { messages } = yield* store.getThreadRecords(thread.id, ["messages"], {
      messageRoles: ["user"],
      messageRunIds: runs.map((run) => run.id),
    });
    const byRun = Map.groupBy(messages, (message) => message.runId);
    return {
      ...records,
      runs: runs.map((run) => {
        const inputs = byRun.get(run.id) ?? [];
        const sender = inputs.find((message) => message.id === run.userMessageId);
        const linked = sender?.linkedSender;
        const startedByParent = linked
          ? linked.environmentId === origin.environmentId && linked.threadId === origin.threadId
          : run.ordinal === 1 &&
            sender?.createdBy === "agent" &&
            sender.senderThreadId === undefined;
        // A steer can hand the existing turn to the user without changing its first message.
        const takenOver = inputs.some(
          (message) =>
            message.notification === undefined &&
            !isCompactionCommandMessage(message) &&
            (message.createdBy === "user" ||
              message.scheduledTaskId !== undefined ||
              (message.senderThreadId !== undefined && message.senderThreadId !== thread.id) ||
              (message.linkedSender !== undefined &&
                (message.linkedSender.environmentId !== origin.environmentId ||
                  message.linkedSender.threadId !== origin.threadId))),
        );
        const ownership: TaskOwnershipState =
          startedByParent && !takenOver
            ? parentOwnership(run.ordinal - 1)
            : { owner: "user", generation: Math.max(1, run.ordinal - 1) };
        return { ...run, ownership };
      }),
    };
  }
  const parent = thread.lineage.parentThreadId;
  if (parent === null || thread.forkedFrom?.type !== "node") return records;
  const original = thread.forkedFrom.nodeId;
  const ids = new Set(runs.map((run) => run.delegatedTaskId ?? original));
  const { subagents } = yield* store.getThreadRecords(parent, ["subagents"], {
    subagentIds: [...ids],
  });
  const tasks = new Map(
    subagents
      .filter((task) => task.origin === "app_owned" && task.childThreadId === thread.id)
      .map((task) => [task.id, task]),
  );
  return {
    ...records,
    runs: runs.map((run) => {
      const task = tasks.get(run.delegatedTaskId ?? original);
      if (!task) return run;
      if (
        task.ownership?.owner === "user" &&
        ((run.delegatedTaskId === undefined && run.ordinal !== 1) ||
          task.failure?.reasonCode === "TASK_TAKEN_OVER")
      )
        return { ...run, ownership: task.ownership };
      if (run.delegatedTaskId === undefined && run.ordinal !== 1) return run;
      const generation = task.id === original ? 0 : (task.ownership?.generation ?? 0);
      return { ...run, ownership: parentOwnership(generation) };
    }),
  };
});

export const checkPeerStop = Effect.fn("TaskOwnershipPolicy.checkPeerStop")(function* (
  store: Pick<ProjectionStoreV2["Service"], "getThreadRecords">,
  threadId: ThreadId,
  runId?: RunId,
) {
  const controls = yield* store.getThreadRecords(
    threadId,
    ["runs"],
    runId === undefined
      ? {
          runStatuses: ["preparing", "starting", "running", "waiting", "queued"],
          includeLatestExecutedRun: true,
        }
      : { runIds: [runId] },
  );
  const records = yield* withRunOwnership(store, controls);
  const runs: readonly OwnedRun[] = records.runs;
  const live = runs.filter((run) => isActiveRun(run) || run.status === "queued");
  if (live.length > 0 && live.every((run) => run.ownership?.owner === "parent")) return;
  const finished = live.length === 0;
  const reasonCode = finished ? "TASK_ALREADY_FINISHED" : "TASK_OWNERSHIP_CHANGED";
  return yield* new TaskPolicyError({
    parentThreadId: controls.thread.delegatedFrom?.threadId,
    reasonCode,
    stage: "task.stop",
    commitState: "not_submitted",
    retryable: false,
    message: `${reasonCode}. The linked task no longer controls thread ${threadId}.`,
    nextActions: ["Read the current task status before requesting another stop."],
  });
});

export function remoteBinding(remote: OrchestrationV2RemoteTaskChild, tasks: readonly Task[]) {
  const { stoppedThere: _stopped, stopCount: _count, ...remoteChild } = remote;
  const previous = tasks.filter(
    (task) =>
      task.remoteChild?.environmentId === remote.environmentId &&
      task.remoteChild.threadId === remote.threadId,
  );
  const generation = previous.reduce(
    (next, task) => Math.max(next, (task.ownership?.generation ?? 0) + 1),
    0,
  );
  return {
    remoteChild,
    ownership: parentOwnership(generation),
    followsUp: previous.some((task) => task.result !== null),
  };
}

export const archiveFilter = Effect.fn("TaskOwnershipPolicy.archiveFilter")(function* (
  store: Pick<ProjectionStoreV2["Service"], "getOpenRemoteDelegatedTasks">,
  threadId: ThreadId,
) {
  const except = (yield* store.getOpenRemoteDelegatedTasks)
    .filter((entry) => entry.parentThreadId === threadId)
    .map((entry) => entry.taskId);
  return except.length === 0 ? (true as const) : { except };
});

export const isTerminalTask = (status: Task["status"]) =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted";

// The parent owns this version. Delivery transitions and cursor movement do not change it.
export function taskResultId(task: Task) {
  return `result:${canonicalJsonDigest([
    task.id,
    task.remoteResultRunId ?? task.remoteChild?.runId,
    task.remoteResultSource,
    task.result,
    task.artifacts,
    task.failure,
    task.partial,
  ])}`;
}

export function stopAllowsAcknowledgement(state: RemoteStopState | undefined) {
  return state === undefined || state === "not_requested" || state === "confirmed";
}

export function canAcknowledge(task: Task) {
  return (
    task.result !== null &&
    task.nextCursor == null &&
    isTerminalTask(task.status) &&
    stopAllowsAcknowledgement(task.remoteStopState)
  );
}

export function checkResultVersion(task: Task, expectedResultId: string | undefined) {
  if (expectedResultId === undefined ? !task.remoteChild : expectedResultId === taskResultId(task))
    return;
  return new TaskPolicyError({
    parentThreadId: task.threadId,
    taskId: task.id,
    reasonCode: "STALE_TASK_VERSION",
    stage: "result",
    commitState: "not_submitted",
    retryable: false,
    message: "The task result changed. Read it again from cursor 0.",
  });
}

export function resultFields(
  task: Task,
  report: {
    readonly text: string;
    readonly artifacts: CollaborationArtifacts;
    readonly partial: boolean;
    readonly failure?: CollaborationFailure;
  },
) {
  return {
    result: report.text,
    ...(report.artifacts.length ? { artifacts: report.artifacts } : {}),
    ...(report.partial ? { partial: true } : {}),
    ...(report.failure && task.failure?.reasonCode !== "APPROVAL_DELIVERY_UNCONFIRMED"
      ? { failure: report.failure }
      : {}),
  };
}

export const activeTaskStatuses = OrchestrationV2Subagent.fields.status.literals.filter(
  isOrchestrationV2WorkActive,
);

const unsettledParentTask = (task: Task) =>
  task.origin === "app_owned" &&
  task.ownership?.owner !== "user" &&
  task.result === null &&
  !isTerminalTask(task.status) &&
  (task.childThreadId !== null || task.remoteChild !== undefined);

export const parentOwnsActiveTask = (task: Task) =>
  unsettledParentTask(task) && isOrchestrationV2WorkActive(task.status);

export function parentStopGroups(tasks: readonly Task[], committedStop?: boolean) {
  const active = tasks.filter(
    (task) =>
      parentOwnsActiveTask(task) &&
      (!committedStop || task.completionDelivery?.state === "disposed"),
  );
  // Thread Stop holds the entire local queue. Remote followers each own a separate stop receipt.
  const groups = Map.groupBy(active, (task) => task.childThreadId ?? task);
  return Array.from(groups.values(), (group) => ({
    task: group[0]!,
    siblings: group.slice(1).map((task) => ({
      taskId: task.id,
      expectedGeneration: task.ownership?.generation ?? 0,
    })),
  }));
}

export const blocksParentRemoval = (task: Task) =>
  parentOwnsActiveTask(task) ||
  (task.origin === "app_owned" &&
    task.remoteChild !== undefined &&
    task.ownership?.owner !== "user" &&
    (task.remoteStopState === undefined
      ? task.remoteChild.stoppedThere === false ||
        (task.remoteChild.stoppedThere !== true &&
          (task.status === "interrupted" || task.status === "cancelled"))
      : task.remoteStopState !== "not_requested" && task.remoteStopState !== "confirmed"));

export function taskRefusal(taskId: NodeId, finished: boolean) {
  const reasonCode = finished ? "TASK_ALREADY_FINISHED" : "TASK_OWNERSHIP_CHANGED";
  return new TaskPolicyError({
    taskId,
    reasonCode,
    stage: "task.stop",
    commitState: "not_submitted",
    retryable: false,
    message: `${reasonCode}. Task ${taskId} no longer controls the active turn.`,
    nextActions: ["Read the current task status before requesting another stop."],
  });
}

type ChildControls = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "messages" | "subagents" | "providerThreads" | "contextTransfers"
>;

// The spawn transfer is the durable binding for children created before run tagging.
export function bindSpawnRun(
  child: Pick<ChildControls, "thread" | "runs">,
  transfers: readonly OrchestrationV2ContextTransfer[],
) {
  const source = child.thread.forkedFrom;
  if (source?.type !== "node" || child.thread.lineage.relationshipToParent !== "subagent")
    return child.runs;
  const spawn = transfers.find(
    (transfer) =>
      transfer.type === "subagent_spawn" &&
      transfer.sourceThreadId === child.thread.lineage.parentThreadId &&
      transfer.targetThreadId === child.thread.id,
  )?.targetRunId;
  if (spawn == null) return child.runs;
  return child.runs.map((run) =>
    run.id === spawn && run.delegatedTaskId === undefined
      ? { ...run, delegatedTaskId: source.nodeId }
      : run,
  );
}

export function ownedRunIds(
  task: Task,
  child: Pick<ChildControls, "thread" | "runs" | "messages" | "contextTransfers">,
) {
  const ids = new Set<RunId>();
  if (
    child.thread.id !== task.childThreadId ||
    child.thread.lineage.relationshipToParent !== "subagent" ||
    child.thread.lineage.parentThreadId !== task.threadId
  )
    return ids;
  const runs = bindSpawnRun(child, child.contextTransfers);
  for (const run of delegatedTaskRuns({ runs, messages: child.messages }, task.id)) ids.add(run.id);
  return ids;
}

function checkTaskStop(
  tasks: readonly Task[],
  child: ChildControls,
  input: ExpectedTask & { readonly taskId: NodeId },
) {
  const ids = new Set(tasks.flatMap((task) => [...ownedRunIds(task, child)]));
  const runs = child.runs.filter((run) => ids.has(run.id));
  const target = delegatedTaskResultRun(runs);
  if (
    target === undefined ||
    (input.expectedRunId !== undefined && input.expectedRunId !== target.id) ||
    child.runs.some(
      (run) =>
        !ids.has(run.id) && (isActiveRun(run) || (run.status === "queued" && !run.queueHeld)),
    )
  )
    return taskRefusal(input.taskId, false);
  if (!isActiveRun(target) && target.status !== "queued" && !delegatedTaskAwaitsWork(runs, child))
    return taskRefusal(input.taskId, true);
  return target;
}

// Both the parent lock and child lock are held for the read and the ensuing Stop commit.
export const readStopTarget = Effect.fn("TaskOwnershipPolicy.readStopTarget")(function* (
  store: Pick<ProjectionStoreV2["Service"], "getThreadRecords">,
  childThreadId: ThreadId,
  input: TaskStopTarget,
) {
  const expected = new Map([[input.taskId, input.expectedGeneration]]);
  for (const sibling of input.siblings ?? [])
    expected.set(sibling.taskId, sibling.expectedGeneration);
  const { subagents } = yield* store.getThreadRecords(input.parentThreadId, ["subagents"], {
    subagentIds: [...expected.keys()],
  });
  const registered = subagents.filter(
    (task) =>
      expected.has(task.id) && task.origin === "app_owned" && task.childThreadId === childThreadId,
  );
  const active = registered.filter(
    (task) =>
      parentOwnsActiveTask(task) &&
      (expected.get(task.id) === undefined ||
        expected.get(task.id) === (task.ownership?.generation ?? 0)),
  );
  const task = active[0];
  if (!task)
    return yield* taskRefusal(
      input.taskId,
      registered.some((entry) => entry.id === input.taskId && isTerminalTask(entry.status)),
    );
  const child = yield* store.getThreadRecords(
    childThreadId,
    ["runs", "messages", "subagents", "providerThreads", "contextTransfers"],
    { messageRoles: ["user"], delegatedTaskMessagesOnly: true },
  );
  const target = checkTaskStop(active, child, input);
  if (isTaskPolicyError(target)) return yield* target;
  return { task, target };
});

type Change<
  Event extends OrchestrationV2DomainEvent = Extract<
    OrchestrationV2DomainEvent,
    {
      type: "run.updated" | "subagent.updated" | "node.updated" | "turn-item.updated";
    }
  >,
> = Event extends OrchestrationV2DomainEvent ? Omit<Event, "id"> : never;

// Provider wakes can start follow-up work; monitor updates only report progress.
// Dispatch takes the parent's lock for follow-ups because intake writes the parent.
export function mayStartSubagentFollowup(command: TaskCommand<Message>): boolean {
  if (command.takeOver === true || command.scheduledTaskId !== undefined) return true;
  if (command.restartContinuationOfRunId !== undefined) return false;
  if (isCompactionCommandMessage({ role: "user", ...command })) return false;
  if (command.notification !== undefined)
    return (
      command.notification.source.kind !== "monitor" || command.notification.outcome !== "updated"
    );
  return (
    command.createdBy === "user" ||
    command.senderThreadId !== undefined ||
    command.linkedSender !== undefined ||
    command.creationSource === "mcp" ||
    command.usageLimitContinuationOfRunId !== undefined
  );
}

function takesOwnership(command: TaskCommand<Message>, parentId: ThreadId) {
  if (command.takeOver === true && command.createdBy === "user") return true;
  if (
    command.notification ||
    command.usageLimitContinuationOfRunId ||
    command.restartContinuationOfRunId ||
    command.steerFollowUpOfRunId
  )
    return false;
  if (command.createdBy === "user") return true;
  return (
    command.scheduledTaskId !== undefined ||
    command.linkedSender !== undefined ||
    (command.senderThreadId !== parentId && command.senderThreadId !== command.threadId)
  );
}

const handOver = Effect.fn("TaskOwnershipPolicy.handOver")(function* (
  projectionStore: Pick<ProjectionStoreV2["Service"], "getThreadRecords">,
  child: OrchestrationV2AppThread,
  parentId: ThreadId,
  now: DateTime.Utc,
) {
  const { subagents } = yield* projectionStore.getThreadRecords(parentId, ["subagents"], {
    subagentChildThreadIds: [child.id],
  });
  const originalId = child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined;
  const affected = subagents.filter(
    (task) =>
      task.origin === "app_owned" &&
      task.ownership?.owner !== "user" &&
      (task.id === originalId || unsettledParentTask(task)),
  );
  const changes: Change[] = [];
  if (!affected.length) return changes;
  const ids = affected.map((task) => task.id);
  const { nodes, turnItems } = yield* projectionStore.getThreadRecords(
    parentId,
    ["nodes", "turnItems"],
    { nodeIds: ids, turnItemNodeIds: ids, turnItemTypes: ["subagent"] },
  );
  const generation =
    subagents.reduce((max, task) => Math.max(max, task.ownership?.generation ?? 0), 0) + 1;
  const ownership: TaskOwnershipState = { owner: "user", generation };
  const records = affected.some(unsettledParentTask)
    ? yield* projectionStore.getThreadRecords(child.id, ["runs", "messages", "contextTransfers"], {
        messageRoles: ["user"],
        delegatedTaskMessagesOnly: true,
      })
    : undefined;
  for (const task of affected) {
    const ids = records && ownedRunIds(task, records);
    const binding =
      records && delegatedTaskResultRun(records.runs.filter((run) => ids?.has(run.id)));
    // A provider-finished run can be waiting on its result writer. Keep that run's report.
    const retire =
      unsettledParentTask(task) &&
      (binding === undefined || isActiveRun(binding) || binding.status === "queued");
    const state = retire
      ? {
          status: "interrupted" as const,
          completedAt: now,
          result: task.result ?? "",
          failure: {
            reasonCode: "TASK_TAKEN_OVER",
            stage: "ownership",
            commitState: "accepted",
            retryable: false,
          } as const,
          completionDelivery: { state: "disposed" as const, observedByRunId: null },
        }
      : {};
    const scope = {
      threadId: parentId,
      nodeId: task.id,
      occurredAt: now,
      ...(task.runId === null ? {} : { runId: task.runId }),
    };
    changes.push({
      ...scope,
      type: "subagent.updated",
      payload: { ...task, ...state, ownership, updatedAt: now },
    });
    const node = nodes.find((row) => row.id === task.id);
    if (retire && node)
      changes.push({
        ...scope,
        type: "node.updated",
        payload: { ...node, status: "interrupted", completedAt: now },
      });
    const item = turnItems.find((row) => row.type === "subagent" && row.subagentId === task.id);
    if (item?.type === "subagent")
      changes.push({
        ...scope,
        type: "turn-item.updated",
        payload: { ...item, ...state, ownership, updatedAt: now },
      });
  }
  return changes;
});

function remoteOutcome(command: RemoteCompletion): RemoteStopState {
  if (
    command.remoteStopState === "rejected" ||
    command.remoteStopState === "unreachable" ||
    command.remoteStopState === "unconfirmed"
  )
    return command.remoteStopState;
  if (command.failure?.reasonCode === "TARGET_UNREACHABLE") return "unreachable";
  if (
    command.failure?.reasonCode === "PERMISSION_ESCALATION_BLOCKED" ||
    command.failure?.reasonCode === "INTERACTION_MODE_BLOCKED"
  )
    return "rejected";
  if (command.failure?.reasonCode === "STOP_UNCONFIRMED") return "unconfirmed";
  if (command.failure && command.remoteStopState === "confirmed") return "unconfirmed";
  if (command.remoteStopState !== undefined) return command.remoteStopState;
  if (command.stoppedThere === "ran-out") return "not_requested";
  // A legacy follower also sent "stopped" when a link was gone or the stop was refused.
  if (command.stoppedThere === "stopped") return "unconfirmed";
  if (command.status === "cancelled") return "unconfirmed";
  return command.status === "interrupted" ? "requested" : "not_requested";
}

export function remoteStopUpdate(
  task: Task,
  remote: OrchestrationV2RemoteTaskChild,
  command: RemoteCompletion,
) {
  const state = remoteOutcome(command);
  if (
    task.ownership?.owner === "user" ||
    (command.expectedRunId !== undefined && command.expectedRunId !== remote.runId) ||
    (command.expectedGeneration !== undefined &&
      command.expectedGeneration !== (task.ownership?.generation ?? 0)) ||
    ((command.stopCount ?? 0) !== (remote.stopCount ?? 0) && state !== "not_requested")
  )
    return taskRefusal(task.id, false);
  if (
    (task.result !== null || isTerminalTask(task.status)) &&
    (state === "requested" || state === "not_requested" || !blocksParentRemoval(task))
  )
    return taskRefusal(task.id, true);
  const ended =
    state === "confirmed" || (state === "not_requested" && command.stoppedThere === "ran-out");
  const uncertain = state === "unconfirmed" || state === "unreachable" || state === "rejected";
  const failure: CollaborationFailure | undefined =
    command.failure ??
    (uncertain
      ? {
          reasonCode: "STOP_UNCONFIRMED",
          stage: "remote.stop",
          commitState: "unknown",
          retryable: state !== "rejected",
        }
      : undefined);
  return {
    remoteChild: state === "not_requested" && !ended ? remote : { ...remote, stoppedThere: ended },
    remoteStopState: state,
    ...(failure
      ? { failure }
      : task.failure?.stage === "remote.stop"
        ? { failure: undefined }
        : {}),
  };
}

export function parentRemovalFailure(task: Task, operation: "archive" | "delete") {
  return new TaskPolicyError({
    parentThreadId: task.threadId,
    taskId: task.id,
    reasonCode: "TARGET_BUSY",
    stage: `thread.${operation}`,
    commitState: "not_submitted",
    retryable: true,
    message:
      task.ownership?.owner === "user"
        ? `The user is working in child thread ${task.childThreadId}. Finish that work before deleting its parent.`
        : `Thread ${task.threadId} has running delegated tasks. Wait for them or cancel them before ${operation === "archive" ? "archiving" : "deleting"}.`,
  });
}

export const isApprovalKind = Schema.is(ProviderRequestKind);

export function approvalDeliveryState(
  status: OrchestrationEffectStatusV2 | undefined,
): CollaborationDeliveryState {
  switch (status) {
    case "succeeded":
      return "delivered";
    case "pending":
    case "running":
      return "accepted";
    case "failed":
    case "cancelled":
      return "unconfirmed";
    case undefined:
      return "unknown";
  }
}

export function deliveryFailure(kind: OrchestrationV2RuntimeRequest["kind"], message: string) {
  return {
    reasonCode: isApprovalKind(kind)
      ? classifyApprovalFailure({ outcome: "delivery_unconfirmed" })
      : "DELIVERY_UNCONFIRMED",
    stage: "provider.delivery",
    commitState: "accepted",
    retryable: false,
    message,
  } as const satisfies CollaborationFailure;
}

export const parentDeliveryFailure = Effect.fn("TaskOwnershipPolicy.parentDeliveryFailure")(
  function* (
    store: Pick<ProjectionStoreV2["Service"], "getThreadRecords" | "getRun">,
    child: OrchestrationV2AppThread,
    runId: RunId | null | undefined,
    failure: CollaborationFailure,
    now: DateTime.Utc,
  ) {
    const changes: Change[] = [];
    const parentId = child.lineage.parentThreadId;
    if (
      failure.reasonCode !== "APPROVAL_DELIVERY_UNCONFIRMED" ||
      child.lineage.relationshipToParent !== "subagent" ||
      parentId === null ||
      child.forkedFrom?.type !== "node" ||
      runId == null
    )
      return changes;
    const run = yield* store.getRun(child.id, runId);
    if (!run) return changes;
    const taskId = run.delegatedTaskId ?? (run.ordinal === 1 ? child.forkedFrom.nodeId : undefined);
    if (!taskId) return changes;
    const { subagents, turnItems } = yield* store.getThreadRecords(
      parentId,
      ["subagents", "turnItems"],
      {
        subagentIds: [taskId],
        turnItemNodeIds: [taskId],
        turnItemTypes: ["subagent"],
      },
    );
    const task = subagents.find((row) => row.id === taskId && row.childThreadId === child.id);
    if (!task || task.ownership?.owner === "user") return changes;
    const scope = {
      threadId: parentId,
      nodeId: taskId,
      occurredAt: now,
      ...(task.runId === null ? {} : { runId: task.runId }),
    };
    const delta = { deliveryState: "unconfirmed" as const, failure, updatedAt: now };
    changes.push({ ...scope, type: "subagent.updated", payload: { ...task, ...delta } });
    for (const item of turnItems) {
      if (item.type === "subagent" && item.subagentId === taskId)
        changes.push({ ...scope, type: "turn-item.updated", payload: { ...item, ...delta } });
    }
    return changes;
  },
);

export const planIntake = Effect.fn("TaskOwnershipPolicy.planIntake")(function* ({
  command,
  pending,
  projectionStore,
  idAllocator,
  providerAdapters,
  providerTurnForRun,
}: {
  readonly command: TaskCommand<Message>;
  readonly pending: readonly OrchestrationV2DomainEvent[];
  readonly projectionStore: Pick<
    ProjectionStoreV2["Service"],
    "getThreadRecords" | "getThread" | "getRunProviderRecords" | "getNextTurnItemOrdinal"
  >;
  readonly idAllocator: Pick<IdAllocatorV2["Service"], "derive">;
  readonly providerAdapters: Pick<ProviderAdapterRegistryV2["Service"], "get">;
  readonly providerTurnForRun: (
    projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts">,
    run: OrchestrationV2Run,
  ) => OrchestrationV2ProviderTurn | undefined;
}) {
  const changes: Change[] = [];
  if (!mayStartSubagentFollowup(command)) return changes;
  const incoming = pending.findLast(
    (event) => event.type === "message.updated" && event.payload.id === command.messageId,
  );
  if (incoming?.type !== "message.updated" || incoming.payload.runId === null) return changes;
  const message = incoming.payload;
  const started = pending.some(
    (event) =>
      (event.type === "run.created" && event.payload.id === message.runId) ||
      (event.type === "run-attempt.created" && event.payload.runId === message.runId),
  );
  if (!started && !command.takeOver) return changes;
  const child = yield* projectionStore.getThread(command.threadId);
  const parentThreadId = child.lineage.parentThreadId;
  if (
    child.lineage.relationshipToParent !== "subagent" ||
    parentThreadId === null ||
    child.forkedFrom?.type !== "node"
  )
    return changes;
  if (takesOwnership(command, parentThreadId))
    return yield* handOver(projectionStore, child, parentThreadId, message.createdAt);
  if (
    !started ||
    (command.notification === undefined &&
      command.senderThreadId === child.id &&
      command.usageLimitContinuationOfRunId === undefined)
  )
    return changes;
  const pendingRun = pending.findLast(
    (event) =>
      (event.type === "run.created" || event.type === "run.updated") &&
      event.payload.id === message.runId,
  );
  const run =
    pendingRun?.type === "run.created" || pendingRun?.type === "run.updated"
      ? pendingRun.payload
      : (yield* projectionStore.getThreadRecords(command.threadId, ["runs"])).runs.find(
          (row) => row.id === message.runId,
        );
  if (run === undefined || run.delegatedTaskId !== undefined) return changes;
  const originalId = child.forkedFrom.nodeId;
  let latestFollowupId: NodeId | undefined;
  if (command.notification !== undefined) {
    const records = yield* projectionStore.getThreadRecords(child.id, ["runs", "providerThreads"]);
    const workRunIds = new Set(
      records.providerThreads.flatMap((thread) =>
        (thread.pendingBackgroundTasks ?? []).flatMap((task) =>
          task.runId !== undefined && backgroundWorkHoldsCompletion([task]) ? [task.runId] : [],
        ),
      ),
    );
    const followups = records.runs
      .filter((row) => row.id !== run.id && row.delegatedTaskId !== undefined)
      .toSorted((a, b) => b.ordinal - a.ordinal);
    latestFollowupId = (followups.find((row) => workRunIds.has(row.id)) ?? followups[0])
      ?.delegatedTaskId;
  }
  const parent = yield* projectionStore.getThreadRecords(parentThreadId, ["runs", "subagents"], {
    runStatuses: ["preparing", "starting", "running", "waiting"],
    includeLatestExecutedRun: true,
    subagentIds: latestFollowupId === undefined ? [originalId] : [originalId, latestFollowupId],
  });
  const original = parent.subagents.find(
    (task) =>
      task.origin === "app_owned" && task.childThreadId === child.id && task.id === originalId,
  );
  if (!original || original.ownership?.owner === "user") return changes;
  const open = parent.subagents.find(
    (task) =>
      task.id === (latestFollowupId ?? originalId) &&
      task.childThreadId === child.id &&
      parentOwnsActiveTask(task) &&
      task.cancelledRunId === undefined,
  );
  if (open !== undefined) {
    changes.push({
      type: "run.updated",
      threadId: child.id,
      runId: run.id,
      occurredAt: message.createdAt,
      payload: { ...run, delegatedTaskId: open.id },
    });
    return changes;
  }
  if (original.result === null) return changes;
  const owner = followUpOwnerRun(parent.runs);
  if (owner === null || owner.rootNodeId === null) return changes;
  const ownerRecords = yield* projectionStore.getRunProviderRecords(
    parentThreadId,
    owner.id,
    owner.rootNodeId,
  );
  const now = message.createdAt;
  const adapter = yield* providerAdapters.get(run.providerInstanceId);
  const taskId = idAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
  const task: Task = {
    threadId: parentThreadId,
    childThreadId: child.id,
    origin: "app_owned",
    ownership: parentOwnership(run.ordinal - 1),
    nativeTaskRef: null,
    createdBy: command.createdBy,
    driver: adapter.driver,
    id: taskId,
    runId: owner.id,
    parentNodeId: owner.rootNodeId,
    providerInstanceId: run.providerInstanceId,
    providerThreadId: run.providerThreadId,
    model: run.modelSelection.model,
    modelSelection: run.modelSelection,
    prompt: command.text,
    title: child.title,
    completionWake: "always",
    completionDelivery: { state: "pending", observedByRunId: null },
    status: run.status === "queued" ? (run.queueHeld === true ? "idle" : "pending") : "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  };
  const node: OrchestrationV2ExecutionNode = {
    id: taskId,
    threadId: parentThreadId,
    runId: owner.id,
    parentNodeId: owner.rootNodeId,
    rootNodeId: owner.rootNodeId,
    kind: "subagent",
    status: task.status,
    countsForRun: false,
    providerThreadId: run.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: null,
  };
  const turnItem: OrchestrationV2TurnItem = {
    id: idAllocator.derive.delegatedTaskTurnItem({ commandId: command.commandId }),
    threadId: parentThreadId,
    runId: owner.id,
    nodeId: taskId,
    providerThreadId: owner.providerThreadId,
    providerTurnId: providerTurnForRun(ownerRecords, owner)?.id ?? null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: yield* projectionStore.getNextTurnItemOrdinal(parentThreadId),
    status: task.status,
    title: child.title,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    type: "subagent",
    subagentId: taskId,
    ownership: task.ownership,
    origin: "app_owned",
    driver: task.driver,
    providerInstanceId: task.providerInstanceId,
    childThreadId: child.id,
    prompt: command.text,
    result: null,
  };

  // Stop disposed the results owed at the time; a follow-up started after it is owed a wake again.
  // Re-read the owner so a terminal update since `parent` was read is kept.
  const currentOwner =
    owner.delegatedCompletion?.disposition === "stopped"
      ? (yield* projectionStore.getThreadRecords(parentThreadId, ["runs"], { runIds: [owner.id] }))
          .runs[0]
      : undefined;
  if (currentOwner?.delegatedCompletion?.disposition === "stopped") {
    changes.push({
      type: "run.updated",
      threadId: parentThreadId,
      runId: currentOwner.id,
      nodeId: owner.rootNodeId,
      providerInstanceId: currentOwner.providerInstanceId,
      occurredAt: now,
      payload: {
        ...currentOwner,
        delegatedCompletion: {
          ...currentOwner.delegatedCompletion,
          disposition: "open",
          reopenedAfterStop: true,
        },
      },
    });
  }
  changes.push({
    type: "run.updated",
    threadId: child.id,
    runId: run.id,
    occurredAt: now,
    payload: { ...run, delegatedTaskId: taskId },
  });
  changes.push({
    type: "node.updated",
    threadId: parentThreadId,
    runId: owner.id,
    nodeId: taskId,
    occurredAt: now,
    payload: node,
  });
  changes.push({
    type: "subagent.updated",
    threadId: parentThreadId,
    runId: owner.id,
    nodeId: taskId,
    occurredAt: now,
    payload: task,
  });
  changes.push({
    type: "turn-item.updated",
    threadId: parentThreadId,
    runId: owner.id,
    nodeId: taskId,
    occurredAt: now,
    payload: turnItem,
  });
  return changes;
});
