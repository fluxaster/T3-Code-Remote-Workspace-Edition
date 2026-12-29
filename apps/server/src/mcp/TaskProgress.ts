import {
  type EnvironmentId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type PendingRequestSummary,
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
} from "@t3tools/contracts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import * as Effect from "effect/Effect";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import { isApprovalKind } from "../orchestration-v2/TaskOwnershipPolicy.ts";
import {
  isTerminalRunStatus,
  type ThreadManagementService,
} from "../orchestration-v2/ThreadManagementService.ts";
import type { RemoteTaskState } from "../peer/RemoteObservation.ts";
import { threadManagementFailure } from "./CollaborationErrorMapper.ts";
import type { TaskResult } from "./TaskResultDelivery.ts";

type Task = OrchestrationV2Subagent;

// On successful turns the peer fetches messages only. Tool media and typed errors live in activity.
export const peerOutcome = Effect.fn("TaskProgress.peerOutcome")(function* (
  threads: Pick<ThreadManagementService["Service"], "getProjectThreadRecords">,
  environmentId: EnvironmentId,
  target: OrchestrationV2ThreadProjection["thread"],
  run: OrchestrationV2Run | null,
) {
  if (!run || !isTerminalRunStatus(run.status)) return {};
  const records = yield* threads
    .getProjectThreadRecords(
      { threadId: target.id, projectId: target.projectId },
      ["messages", "turnItems"],
      {
        messageRoles: ["assistant"],
        messageRunIds: [run.id],
        turnItemRunIds: [run.id],
        turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
      },
    )
    .pipe(Effect.mapError(threadManagementFailure));
  const report = subagentResultForRun({ ...records, environmentId, providerTurns: [] }, run);
  const hasFailure =
    records.turnItems.some((item) => item.type === "error" && item.runId === run.id) ||
    target.limitRecovery?.runId === run.id;
  return {
    ...(report.artifacts.length ? { artifacts: report.artifacts } : {}),
    ...(hasFailure && report.failure ? { failure: report.failure } : {}),
  };
});

export function taskFields(task: Task) {
  return {
    artifacts: task.artifacts,
    partial: task.partial,
    failure: task.failure,
    remoteStopState: task.remoteStopState,
    ownership: task.ownership,
    deliveryState: task.completionDelivery?.state ?? task.deliveryState,
    pendingRequests: task.pendingRequests,
    resultId: task.resultId,
    nextCursor: task.nextCursor,
  };
}

export function pendingRequests(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "nodes" | "runtimeRequests" | "thread">,
  environmentId: EnvironmentId,
  taskRuns?: ReadonlySet<OrchestrationV2Run["id"]>,
) {
  const active = child.runs.filter(
    (run) =>
      !isTerminalRunStatus(run.status) &&
      run.status !== "queued" &&
      (taskRuns === undefined || taskRuns.has(run.id)),
  );
  const ids = new Set(active.map((run) => run.id));
  const byNode = new Map(child.nodes.map((node) => [node.id, node.runId]));
  for (const run of active) if (run.rootNodeId !== null) byNode.set(run.rootNodeId, run.id);
  const pending: PendingRequestSummary[] = [];
  for (const request of child.runtimeRequests) {
    if (request.status !== "pending" || request.responseCapability.type !== "live") continue;
    const runId = byNode.get(request.nodeId);
    if (runId == null || !ids.has(runId)) continue;
    if (request.kind !== "user_input" && !isApprovalKind(request.kind)) continue;
    pending.push({
      environmentId,
      threadId: child.thread.id,
      requestId: request.id,
      status: "pending",
      runId,
      ...(request.kind === "user_input"
        ? { kind: "question" as const }
        : { kind: "approval" as const, requestKind: request.kind }),
      createdAt: DateTime.formatIso(request.createdAt),
    });
  }
  return pending.toSorted((left, right) => left.createdAt!.localeCompare(right.createdAt!));
}

export function requestFields(pending: readonly PendingRequestSummary[]) {
  const approval = pending.find(
    (entry) => entry.kind === "approval" && entry.requestKind && entry.runId,
  );
  return {
    pendingRequests: pending,
    hasPendingQuestion: pending.some((entry) => entry.kind !== "approval"),
    pendingApproval:
      approval?.requestKind && approval.runId
        ? { requestId: approval.requestId, kind: approval.requestKind, runId: approval.runId }
        : null,
  };
}

export function endsTaskWait(result: TaskResult) {
  return (
    result.hasPendingQuestion ||
    result.pendingApproval !== null ||
    !!result.pendingRequests?.length ||
    (result.connectionState !== undefined && result.connectionState !== "online") ||
    result.workState === "result_available"
  );
}

export function withWake(result: TaskResult, task: Task): TaskResult {
  return endsTaskWait(result) ||
    task.completionDelivery?.state === "disposed" ||
    task.ownership?.owner === "user"
    ? result
    : { ...result, next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT };
}

function remoteStatus(
  task: Task,
  state: RemoteTaskState | undefined,
  legacy: OrchestrationV2Run["status"] | null,
): TaskResult["status"] {
  if (
    task.result !== null &&
    (task.status === "completed" ||
      task.status === "failed" ||
      task.status === "cancelled" ||
      task.status === "interrupted")
  )
    return task.status;
  const status = state === undefined ? legacy : state.status;
  if (status === "queued" || status === "starting" || status === "waiting" || status === "running")
    return status;
  if (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  )
    return status;
  const last = state?.lastKnownStatus;
  if (last === "queued" || last === "starting" || last === "waiting" || last === "running")
    return last;
  return "running";
}

export function remoteResult(
  task: Task,
  state: RemoteTaskState | undefined,
  legacy: OrchestrationV2Run["status"] | null,
  timedOut: boolean,
): TaskResult {
  const remote = task.remoteChild;
  const status = remoteStatus(task, state, legacy);
  const terminal =
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted";
  const settled = terminal || task.ownership?.owner === "user";
  const requests = settled ? [] : (state?.pendingRequests ?? task.pendingRequests ?? []);
  const pending = requestFields(requests);
  const childRunId = state?.activeRunIds.at(-1) ?? task.remoteResultRunId ?? remote?.runId ?? null;
  const hasPendingChildRuns = state?.hasPendingChildRuns ?? false;
  return withWake(
    {
      ...taskFields(task),
      ...(state === undefined
        ? {}
        : {
            connectionState: state.connectionState,
            lastKnownStatus: state.lastKnownStatus,
            lastSyncedAt: state.lastSyncedAt,
            activeRunIds: state.activeRunIds,
            requestedProviderInstanceId: state.requestedProviderInstanceId,
            requestedModel: state.requestedModel,
            resultState: state.resultState,
            remoteStopState: state.remoteStopState,
            partial: state.partial ?? task.partial,
            artifacts: state.artifacts ?? task.artifacts,
            failure: state.failure ?? task.failure,
            resultId: state.resultId ?? task.resultId,
            nextCursor: state.nextCursor ?? task.nextCursor,
          }),
      taskId: task.id,
      childThreadId: null,
      ...(remote ? { remoteChild: remote, link: formatThreadLink(remote, remote.title) } : {}),
      childRunId,
      childNodeId: task.id,
      status,
      workState: terminal
        ? "result_available"
        : hasPendingChildRuns
          ? "waiting_for_children"
          : "working",
      hasPendingChildRuns,
      providerInstanceId: state?.providerInstanceId ?? task.providerInstanceId,
      model: state?.model ?? task.model,
      executedModel: state?.executedModel ?? task.executedModel ?? null,
      options: task.modelSelection?.options ?? [],
      summary: task.result ?? state?.summary ?? null,
      resultContextTransferId: null,
      latestTerminalRunId: terminal ? childRunId : null,
      latestTerminalStatus: terminal ? status : null,
      latestTerminalSummary: null,
      latestTerminalResultContextTransferId: null,
      ...pending,
      hasPendingQuestion: !settled && (state?.hasPendingQuestion ?? pending.hasPendingQuestion),
      pendingApproval: settled ? null : (state?.pendingApproval ?? pending.pendingApproval),
      waitTimedOut: timedOut || state?.waitTimedOut === true,
    },
    task,
  );
}
