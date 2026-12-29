import { graphemeSegmenter } from "./graphemes.ts";

import type {
  ChatAttachment,
  CollaborationArtifacts,
  CollaborationFailure,
  EnvironmentId,
  EventId,
  MessageId,
  ModelSelection,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2Actor,
  OrchestrationV2ConversationMessage,
  OrchestrationV2CreationSource,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderRef,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";
import { derive } from "./IdAllocator.ts";
import { historicalArtifacts } from "./handoffBudget.ts";
import {
  isOrchestrationV2WorkActive,
  latestProviderTurnForAttempt,
  mergeCollaborationArtifacts,
  providerFailureReasonCode,
} from "@t3tools/contracts";

function trimmed(value: string | null | undefined): string | undefined {
  const result = value?.trim();
  return result && result.length > 0 ? result : undefined;
}

export function subagentThreadTitle(input: {
  readonly parentTitle: string;
  readonly title?: string | null;
  readonly prompt: string;
  readonly ordinal: number;
}): string {
  const detail = trimmed(input.title) ?? trimmed(input.prompt);
  if (detail === undefined) {
    return `${input.parentTitle} subagent ${input.ordinal}`;
  }
  if (detail.length <= 72) return detail;
  let prefix = "";
  for (const { segment } of graphemeSegmenter().segment(detail)) {
    if (prefix.length + segment.length > 69) break;
    prefix += segment;
  }
  return `${prefix}...`;
}

export function makeSubagentChildThread(input: {
  readonly parentThread: OrchestrationV2AppThread;
  readonly childThreadId: ThreadId;
  readonly parentNodeId: NodeId;
  readonly activeProviderThreadId: ProviderThreadId | null;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelSelection: ModelSelection;
  readonly title: string;
  readonly now: DateTime.Utc;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}): OrchestrationV2AppThread {
  // The remote parent delegated the parent thread, not its subagents.
  // Nor does a subagent take part in its parent's move, join its group, or inherit its attached parent.
  const {
    delegatedFrom: _delegatedFrom,
    handoff: _handoff,
    group: _group,
    attachedParentThreadId: _attachedParentThreadId,
    ...inherited
  } = input.parentThread;
  return {
    ...inherited,
    createdBy: input.createdBy,
    creationSource: input.creationSource,
    id: input.childThreadId,
    title: input.title,
    titleRegeneration: null,
    titleRenamed: false,
    linkedPullRequest: null,
    pullRequests: [],
    issues: [],
    historyOrigin: undefined,
    providerInstanceId: input.providerInstanceId,
    modelSelection: input.modelSelection,
    activeProviderThreadId: input.activeProviderThreadId,
    lineage: {
      parentThreadId: input.parentThread.id,
      relationshipToParent: "subagent",
      rootThreadId: input.parentThread.lineage.rootThreadId,
    },
    forkedFrom: {
      type: "node",
      nodeId: input.parentNodeId,
    },
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    autoSettleDisabledAt: null,
    // A guest link belongs to the thread it was made for.
    guestShare: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

export function makeSubagentConversationArtifacts(input: {
  readonly messageId: MessageId;
  readonly senderThreadId?: ThreadId;
  readonly turnItemId: TurnItemId;
  readonly threadId: ThreadId;
  readonly rootNodeId: NodeId;
  readonly providerThreadId: ProviderThreadId | null;
  readonly providerTurnId: ProviderTurnId | null;
  readonly nativeItemRef: OrchestrationV2ProviderRef | null;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly artifacts?: CollaborationArtifacts;
  readonly workflowScript?: boolean;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
}): {
  readonly message: OrchestrationV2ConversationMessage;
  readonly turnItem: OrchestrationV2TurnItem;
} {
  const message: OrchestrationV2ConversationMessage = {
    createdBy: "agent",
    creationSource: "provider",
    id: input.messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: input.rootNodeId,
    role: input.role,
    ...(input.role === "user" && input.senderThreadId !== undefined
      ? { senderThreadId: input.senderThreadId }
      : {}),
    ...(input.role === "user" && input.workflowScript !== undefined
      ? { workflowScript: input.workflowScript }
      : {}),
    text: input.text,
    attachments: input.attachments ?? [],
    ...(input.artifacts === undefined ? {} : { artifacts: input.artifacts }),
    streaming: false,
    createdAt: input.now,
    updatedAt: input.now,
  };
  const base = {
    id: input.turnItemId,
    threadId: input.threadId,
    runId: null,
    nodeId: input.rootNodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: input.nativeItemRef,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: input.now,
    completedAt: input.now,
    updatedAt: input.now,
    messageId: input.messageId,
    text: input.text,
    ...(input.artifacts === undefined ? {} : { artifacts: input.artifacts }),
  };
  const turnItem: OrchestrationV2TurnItem =
    input.role === "user"
      ? {
          ...base,
          createdBy: "agent",
          creationSource: "provider",
          type: "user_message",
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          ...(input.workflowScript === undefined ? {} : { workflowScript: input.workflowScript }),
          inputIntent: "turn_start",
          attachments: message.attachments,
        }
      : {
          ...base,
          type: "assistant_message",
          ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
          streaming: false,
        };
  return { message, turnItem };
}

const THINKING_LEVEL_SUFFIXES = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

/** Some agents (e.g. Antigravity) report the model ID with its thinking level appended. */
function reportsRequestedModel(requestedModel: string, executedModel: string): boolean {
  if (executedModel === requestedModel) return true;
  const prefix = `${requestedModel}-`;
  return (
    executedModel.startsWith(prefix) &&
    THINKING_LEVEL_SUFFIXES.has(executedModel.slice(prefix.length))
  );
}

/** A delegated result, led by a note when the provider reported running another model than requested. */
export function withExecutedModelNote(
  result: string,
  requestedModel: string,
  executedModel: string | null | undefined,
): string {
  return executedModel == null || reportsRequestedModel(requestedModel, executedModel)
    ? result
    : `Requested model ${requestedModel}; the provider reported running ${executedModel}.\n\n${result}`;
}

/** Run signal of the notice that carries a provider's stop reason on a completed run. */
export const PROVIDER_STOP_REASON_SIGNAL = "provider-stop-reason";

/** Turn item types `subagentResultForRun` reads; load at least these for its projection. */
export const SUBAGENT_RESULT_TURN_ITEM_TYPES = [
  "assistant_message",
  "dynamic_tool",
  "error",
  "system_notice",
  "run_interrupt_result",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

/** The item carrying a provider's stop reason for a run, which its delegated result ends with. */
export function subagentStopNotice(
  projection: Pick<OrchestrationV2ThreadProjection, "turnItems">,
  run: OrchestrationV2Run,
) {
  // Codex ends a hook-stopped turn as completed or interrupted, depending on its version.
  const ids = [
    derive.runSignalTurnItem({ runId: run.id, signal: PROVIDER_STOP_REASON_SIGNAL }),
    derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-result" }),
  ];
  return projection.turnItems.find(
    (
      item,
    ): item is Extract<
      OrchestrationV2TurnItem,
      { readonly type: "system_notice" | "run_interrupt_result" }
    > =>
      ids.includes(item.id) &&
      item.status !== "cancelled" &&
      (item.type === "system_notice" || item.type === "run_interrupt_result"),
  );
}

function withStopNotice(
  projection: Pick<OrchestrationV2ThreadProjection, "turnItems">,
  run: OrchestrationV2Run,
  text: string,
): string {
  const notice = subagentStopNotice(projection, run);
  return notice === undefined ? text : `${text}\n\n${notice.message}`;
}

type MonitorNotice = Pick<OrchestrationV2ConversationMessage, "runId" | "notification">;

/**
 * Monitor-update runs that are never a task's work: queued ones, which can wait on a usage limit
 * without a hold, and completed ones, which only acknowledged the update. One executing, or one
 * that ended without completing, may have stopped or lost the work the task waits on.
 */
export function monitorUpdateRunIds(
  messages: ReadonlyArray<MonitorNotice>,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>,
) {
  const updateRunIds = new Set(
    messages
      .filter(
        (message) =>
          message.notification?.source.kind === "monitor" &&
          message.notification.outcome === "updated",
      )
      .map((message) => message.runId),
  );
  return new Set(
    runs.flatMap((run) =>
      (run.status === "completed" || run.status === "queued") && updateRunIds.has(run.id)
        ? [run.id]
        : [],
    ),
  );
}

/**
 * The same task's completed runs before `run`, latest first: where its report is when `run`
 * completed without saying anything. Ends at another task's run or at any other outcome.
 */
export function delegatedTaskReportRuns(
  projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly messages: ReadonlyArray<MonitorNotice>;
  },
  run: OrchestrationV2Run,
): ReadonlyArray<OrchestrationV2Run> {
  if (run.status !== "completed") return [];
  const monitorRuns = monitorUpdateRunIds(projection.messages, projection.runs);
  const earlier = projection.runs
    .filter(
      (candidate) =>
        candidate.id !== run.id &&
        candidate.threadId === run.threadId &&
        candidate.startedAt !== null &&
        candidate.status !== "rolled_back" &&
        !monitorRuns.has(candidate.id) &&
        runRanAfter(run, candidate),
    )
    .toSorted((a, b) => (runRanAfter(a, b) ? -1 : 1));
  const end = earlier.findIndex(
    (candidate) =>
      candidate.status !== "completed" || candidate.delegatedTaskId !== run.delegatedTaskId,
  );
  return end === -1 ? earlier : earlier.slice(0, end);
}

type SubagentResultProjection = Pick<
  OrchestrationV2ThreadProjection,
  "messages" | "turnItems" | "providerTurns"
> & {
  readonly runs?: ReadonlyArray<OrchestrationV2Run>;
  readonly thread?: Pick<OrchestrationV2AppThread, "id" | "limitRecovery">;
  readonly environmentId?: EnvironmentId;
  readonly taskId?: NodeId;
};

/** `runs` scopes where a silent completion can find an earlier report for the same task. */
export function subagentResultForRun(
  projection: SubagentResultProjection,
  run: OrchestrationV2Run,
) {
  const result = resultOfRun(projection, run);
  if (
    run.status !== "completed" ||
    result.messageId !== null ||
    result.turnItemId !== null ||
    subagentStopNotice(projection, run) !== undefined
  )
    return result;
  for (const earlier of delegatedTaskReportRuns(
    { runs: projection.runs ?? [], messages: projection.messages },
    run,
  )) {
    const report = resultOfRun(projection, earlier);
    if (report.messageId !== null || report.turnItemId !== null) return report;
  }
  return result;
}

type ErrorItem = Extract<OrchestrationV2TurnItem, { type: "error" }>;

function incompleteResult(
  status: OrchestrationV2Run["status"],
  partialResultAvailable: boolean,
  message?: string | null,
): CollaborationFailure {
  return {
    reasonCode: "RESULT_INCOMPLETE",
    message: trimmed(message) ?? `Child task ended with status ${status}.`,
    stage: "execution",
    commitState: "accepted",
    retryable: false,
    partialResultAvailable,
  };
}

function resultFailure(
  run: OrchestrationV2Run,
  error: ErrorItem | undefined,
  partialResultAvailable: boolean,
  thread: SubagentResultProjection["thread"],
): CollaborationFailure | undefined {
  const { status } = run;
  if (status !== "failed" && status !== "cancelled" && status !== "interrupted") return undefined;
  const recoveryReset =
    thread?.id === run.threadId && thread.limitRecovery?.runId === run.id
      ? thread.limitRecovery.resetAt
      : undefined;
  if (error === undefined) {
    const incomplete = incompleteResult(status, partialResultAvailable);
    return recoveryReset === undefined
      ? incomplete
      : {
          ...incomplete,
          reasonCode: "QUOTA_EXHAUSTED",
          resetAt: recoveryReset,
          retryable: true,
        };
  }
  const failure = error.failure;
  const reasonCode = providerFailureReasonCode(failure);
  const resetAt =
    failure.resetAt ??
    (reasonCode === "QUOTA_EXHAUSTED" || reasonCode === "RATE_LIMITED" ? recoveryReset : undefined);
  const retryAfterMs = failure.retryAfterMs ?? error.retry?.retryDelayMs;
  return {
    reasonCode,
    message: failure.message,
    stage: failure.stage ?? "execution",
    commitState: failure.commitState ?? "accepted",
    retryable: failure.retryable === true,
    partialResultAvailable,
    ...(resetAt === undefined ? {} : { resetAt }),
    ...(retryAfterMs == null ? {} : { retryAfterMs }),
    ...(failure.nextActions === undefined ? {} : { nextActions: failure.nextActions }),
    ...(failure.requestedMode === undefined ? {} : { requestedMode: failure.requestedMode }),
    ...(failure.effectiveCeiling === undefined
      ? {}
      : { effectiveCeiling: failure.effectiveCeiling }),
    ...(failure.supportedRuntimeModes === undefined
      ? {}
      : { supportedRuntimeModes: failure.supportedRuntimeModes }),
  };
}

function artifactSummary(artifacts: CollaborationArtifacts): string | undefined {
  if (artifacts.length === 0) return undefined;
  const names = artifacts.slice(0, 8).map((file) => file.name);
  const label = artifacts.length === 1 ? "artifact" : "artifacts";
  return `Produced ${artifacts.length} ${label}: ${names.join(", ")}${artifacts.length > names.length ? "…" : ""}`;
}

interface ReportSource {
  readonly messageId: MessageId | null;
  readonly turnItemId: TurnItemId | null;
}

function resultOfRun(projection: SubagentResultProjection, run: OrchestrationV2Run) {
  const origin = {
    environmentId: projection.environmentId,
    taskId: run.delegatedTaskId ?? projection.taskId,
  };
  const messages = projection.messages
    .filter(
      (message) =>
        message.threadId === run.threadId &&
        message.runId === run.id &&
        message.role === "assistant",
    )
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.updatedAt) - DateTime.toEpochMillis(right.updatedAt) ||
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
    );
  const items = projection.turnItems
    .filter((item) => item.threadId === run.threadId && item.runId === run.id)
    .toSorted((left, right) => left.ordinal - right.ordinal);
  const reports = new Map<MessageId, ReportSource & { text: string }>();
  const references: CollaborationArtifacts[number][] = [];
  let mediaSource: ReportSource | undefined;
  let error: ErrorItem | undefined;

  for (const message of messages) {
    const source = { messageId: message.id, turnItemId: null };
    if (message.text.trim()) reports.set(message.id, { ...source, text: message.text });
    const artifacts = historicalArtifacts(message, origin);
    if (artifacts.length > 0) {
      references.push(...artifacts);
      mediaSource = source;
    }
  }
  for (const item of items) {
    if (item.type === "error") error = item;
    if (item.type !== "assistant_message" && item.type !== "dynamic_tool") continue;
    const source = {
      messageId: item.type === "assistant_message" ? item.messageId : null,
      turnItemId: item.id,
    };
    if (item.type === "assistant_message") {
      // Item ordinals break ties when a provider finalizes multiple replies at the same instant.
      const text = reports.get(item.messageId)?.text ?? item.text;
      if (text.trim()) {
        reports.delete(item.messageId);
        reports.set(item.messageId, { ...source, text });
      }
    }
    const artifacts = historicalArtifacts(item, origin);
    if (artifacts.length > 0) {
      references.push(...artifacts);
      mediaSource = source;
    }
  }

  const artifacts = mergeCollaborationArtifacts(references);
  const parts = [...reports.values()];
  const report = parts.at(-1);
  const hasOutput = report !== undefined || artifacts.length > 0;
  const failure = resultFailure(run, error, hasOutput, projection.thread);
  const partial = (failure !== undefined && hasOutput) || artifacts.some((file) => file.partial);
  const source = report ?? mediaSource;
  const reportText = failure && report ? parts.map((part) => part.text).join("\n\n") : report?.text;
  const text = withStopNotice(
    projection,
    run,
    reportText ??
      artifactSummary(artifacts) ??
      failure?.message ??
      (run.status === "completed"
        ? "Child task completed without an assistant result."
        : `Child task ended with status ${run.status}.`),
  );
  const executedModel = latestProviderTurnForAttempt(
    projection.providerTurns,
    run.activeAttemptId,
  )?.model;
  return {
    text:
      executedModel === undefined
        ? text
        : withExecutedModelNote(text, run.modelSelection.model, executedModel),
    messageId: source?.messageId ?? null,
    turnItemId:
      source?.turnItemId ?? (source === undefined && failure ? (error?.id ?? null) : null),
    artifacts,
    partial,
    ...(failure === undefined ? {} : { failure }),
  };
}

export function subagentHoldsCompletion(
  task: Pick<OrchestrationV2ThreadProjection["subagents"][number], "status" | "completionDelivery">,
): boolean {
  return (
    isOrchestrationV2WorkActive(task.status) ||
    // Publishing a child's result precedes scheduling its parent's wake.
    // The parent still owes that follow-up even between those transactions.
    (task.status !== "idle" &&
      (task.completionDelivery?.state === "pending" ||
        task.completionDelivery?.state === "claimed"))
  );
}

/**
 * `unsettled`: the task has no result and no cancel, so a Monitor-woken run that completed
 * continued its wait and is its work, not an acknowledgement after its report. A cancel keeps
 * the run it stopped as the result.
 */
export function delegatedTaskProgress(
  projection: {
    readonly runs: OrchestrationV2ThreadProjection["runs"];
    readonly messages: ReadonlyArray<
      Pick<OrchestrationV2ConversationMessage, "runId" | "notification" | "createdBy">
    >;
    readonly subagents: ReadonlyArray<
      Pick<OrchestrationV2ThreadProjection["subagents"][number], "status" | "completionDelivery">
    >;
    readonly providerThreads: ReadonlyArray<
      Pick<OrchestrationV2ThreadProjection["providerThreads"][number], "pendingBackgroundTasks">
    >;
  },
  options?: { readonly unsettled?: boolean },
) {
  const terminal = (status: string) =>
    ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(status);
  const monitorRuns = monitorUpdateRunIds(
    projection.messages,
    options?.unsettled === true
      ? projection.runs.filter((run) => run.status === "queued")
      : projection.runs,
  );
  const workRuns = projection.runs.filter(
    (run) => !monitorRuns.has(run.id) && run.status !== "rolled_back",
  );
  const held = (run: OrchestrationV2Run) => run.status === "queued" && run.queueHeld === true;
  const active = workRuns.some((run) => !terminal(run.status) && !held(run));
  // Held wakes wait on nobody, but a held message the user wrote is the child's next work.
  const userRunIds = new Set(
    projection.messages.flatMap((message) =>
      message.createdBy === "user" && message.notification === undefined && message.runId !== null
        ? [message.runId]
        : [],
    ),
  );
  const awaitsUserRun = workRuns.some((run) => held(run) && userRunIds.has(run.id));
  const children =
    projection.subagents.some(subagentHoldsCompletion) ||
    projection.providerThreads.some((thread) =>
      backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []),
    );
  const resultRun = workRuns
    .filter((run) => terminal(run.status) && (run.startedAt !== null || run.ordinal === 1))
    .toSorted((a, b) => (runRanAfter(a, b) ? -1 : runRanAfter(b, a) ? 1 : 0))[0];
  return {
    state:
      active || awaitsUserRun || resultRun === undefined
        ? ("working" as const)
        : children
          ? ("waiting_for_children" as const)
          : ("result_available" as const),
    resultRun,
    /** Working only because of a held message the user wrote, which a cancel does not wait for. */
    onlyAwaitsUserRun: awaitsUserRun && !active && resultRun !== undefined,
  };
}

function writtenIds(
  emitted: ReadonlyArray<OrchestrationV2DomainEvent>,
  type: "subagent.updated" | "node.updated" | "turn-item.updated" | "provider-turn.updated",
): ReadonlySet<string> {
  return new Set(emitted.flatMap((event) => (event.type === type ? [event.payload.id] : [])));
}

export const endOrphanedNativeSubagent = Effect.fn("subagentProjection.endOrphanedNativeSubagent")(
  function* <E>(input: {
    readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "subagents" | "turnItems">;
    readonly subagentId: NodeId;
    readonly status: "completed" | "failed" | "interrupted" | "cancelled";
    readonly completedAt?: DateTime.Utc;
    readonly result?: string | null;
    readonly artifacts?: CollaborationArtifacts;
    readonly failure?: CollaborationFailure;
    readonly now: DateTime.Utc;
    readonly emitted: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly allocateEventId: () => Effect.Effect<EventId, E>;
  }) {
    const { now, status, subagentId, completedAt = now } = input;
    const subagent = input.projection.subagents.find((entry) => entry.id === subagentId);
    if (subagent?.origin !== "provider_native") return [];
    const node = input.projection.nodes.find((entry) => entry.id === subagentId);
    const item = input.projection.turnItems.find(
      (entry): entry is Extract<OrchestrationV2TurnItem, { type: "subagent" }> =>
        entry.type === "subagent" && entry.subagentId === subagentId,
    );
    const scope = {
      threadId: subagent.threadId,
      ...(subagent.runId === null ? {} : { runId: subagent.runId }),
      nodeId: subagentId,
      providerInstanceId: subagent.providerInstanceId,
      occurredAt: now,
    };
    const events: Array<OrchestrationV2DomainEvent> = [];
    // An idle worker is already settled. Only the live session could still attest it was waiting.
    if (subagent.parked === true && subagent.status === "idle") {
      if (writtenIds(input.emitted, "subagent.updated").has(subagentId)) return events;
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "subagent.updated",
        driver: subagent.driver,
        payload: { ...Struct.omit(subagent, ["parked"]), updatedAt: now },
      });
      return events;
    }
    // Background settlement can carry a stop reason or null after the native child reported work.
    const artifacts = mergeCollaborationArtifacts([
      ...(item?.artifacts ?? []),
      ...(subagent.artifacts ?? []),
      ...(input.artifacts ?? []),
    ]);
    const failure = input.failure ?? subagent.failure ?? item?.failure;
    const report = [
      subagent.result,
      item?.result,
      input.failure && input.result !== input.failure.message ? input.result : undefined,
    ].find((value) => value?.trim());
    const partial = status !== "completed" && (report != null || artifacts.length > 0);
    const result = partial ? (report ?? artifactSummary(artifacts)) : input.result;
    const resultError = partial
      ? {
          ...(failure ?? incompleteResult(status, true, input.result)),
          partialResultAvailable: true,
        }
      : input.failure;
    const outcome = {
      ...(result === undefined ? {} : { result }),
      ...(artifacts.length === 0 ? {} : { artifacts }),
      ...(partial ? { partial: true } : {}),
      ...(resultError === undefined ? {} : { failure: resultError }),
    };
    if (
      isOrchestrationV2WorkActive(subagent.status) &&
      !writtenIds(input.emitted, "subagent.updated").has(subagentId)
    ) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "subagent.updated",
        driver: subagent.driver,
        payload: {
          ...subagent,
          status,
          completedAt,
          updatedAt: now,
          ...outcome,
        },
      });
    }
    if (
      node !== undefined &&
      isOrchestrationV2WorkActive(node.status) &&
      !writtenIds(input.emitted, "node.updated").has(subagentId)
    ) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "node.updated",
        payload: { ...node, status, completedAt },
      });
    }
    if (
      item !== undefined &&
      isOrchestrationV2WorkActive(item.status) &&
      !writtenIds(input.emitted, "turn-item.updated").has(item.id)
    ) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        payload: {
          ...item,
          status,
          completedAt,
          updatedAt: now,
          ...outcome,
        },
      });
    }
    return events;
  },
);

export const endRunlessRootTurns = Effect.fn("subagentProjection.endRunlessRootTurns")(function* <
  E,
>(input: {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "nodes" | "providerTurns" | "turnItems"
  >;
  readonly status: "completed" | "failed" | "interrupted" | "cancelled";
  readonly completedAt?: DateTime.Utc;
  readonly now: DateTime.Utc;
  readonly emitted: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly allocateEventId: () => Effect.Effect<EventId, E>;
}) {
  const { now, status, completedAt = now } = input;
  const endedNodeIds = writtenIds(input.emitted, "node.updated");
  const endedItemIds = writtenIds(input.emitted, "turn-item.updated");
  const endedProviderTurnIds = writtenIds(input.emitted, "provider-turn.updated");
  const scope = {
    threadId: input.threadId,
    providerInstanceId: input.providerInstanceId,
    occurredAt: now,
  };
  const events: Array<OrchestrationV2DomainEvent> = [];
  for (const node of input.projection.nodes) {
    if (
      node.kind !== "root_turn" ||
      node.runId !== null ||
      !isOrchestrationV2WorkActive(node.status)
    ) {
      continue;
    }
    if (!endedNodeIds.has(node.id)) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "node.updated",
        nodeId: node.id,
        payload: { ...node, status, completedAt },
      });
    }
    for (const item of input.projection.turnItems) {
      if (
        item.nodeId !== node.id ||
        item.runId !== null ||
        !isOrchestrationV2WorkActive(item.status) ||
        endedItemIds.has(item.id)
      ) {
        continue;
      }
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        nodeId: node.id,
        payload: {
          ...item,
          status:
            status === "completed" &&
            (item.type === "command_execution" || item.type === "dynamic_tool")
              ? "failed"
              : status,
          completedAt,
          updatedAt: now,
          ...(item.type === "reasoning" || item.type === "assistant_message"
            ? { streaming: false }
            : {}),
        },
      });
    }
    for (const providerTurn of input.projection.providerTurns) {
      if (
        providerTurn.nodeId !== node.id ||
        providerTurn.runAttemptId !== null ||
        !isOrchestrationV2WorkActive(providerTurn.status) ||
        endedProviderTurnIds.has(providerTurn.id)
      ) {
        continue;
      }
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "provider-turn.updated",
        nodeId: node.id,
        payload: { ...providerTurn, status, completedAt },
      });
    }
  }
  return events;
});
