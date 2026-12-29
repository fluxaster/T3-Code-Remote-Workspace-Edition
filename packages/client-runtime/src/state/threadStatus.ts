import {
  isApprovalRequestKind,
  resolveThreadConnectionStatus,
  type EnvironmentThreadShell,
} from "./models.ts";
import type { OrchestrationV2Subagent, OrchestrationV2ThreadShell } from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { hasUnseenRunFailure } from "./threadSettled.ts";

export type ThreadListStatus =
  | "connecting"
  | "reconnecting"
  | "offline"
  | "approval"
  | "input"
  | "action"
  | "request"
  | "preparing"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

export type ThreadListStatusInput = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "runtime"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
> & {
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "pendingRuntimeRequest"> | undefined;
};

export type ThreadUnseenCompletionInput = Pick<EnvironmentThreadShell, "latestRun"> & {
  readonly lastVisitedAt?: string | null | undefined;
  readonly source?: Pick<EnvironmentThreadShell["source"], "latestRunQuiet"> | undefined;
};

export type ThreadListRowStatusInput = ThreadListStatusInput & ThreadUnseenCompletionInput;

export function hasUnseenCompletion(thread: ThreadUnseenCompletionInput): boolean {
  const completedAt = thread.latestRun?.completedAt;
  if (!completedAt) return false;
  if (thread.latestRun?.status === "interrupted" || thread.latestRun?.status === "cancelled") {
    return false;
  }
  // A scheduled check that said nothing has no result to mark Done.
  if (thread.source?.latestRunQuiet === true) return false;
  const completedAtMs = Date.parse(completedAt);
  if (Number.isNaN(completedAtMs)) return false;
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

/** Input with no question to answer: the agent waits on work only the user can finish. */
export function waitsOnlyOnUserAction(
  thread: Pick<
    ThreadListStatusInput,
    "pendingSubagentRequest" | "source" | "pendingBackgroundTasks"
  >,
): boolean {
  return (
    thread.pendingSubagentRequest !== "user_input" &&
    thread.source?.pendingRuntimeRequest?.kind !== "user_input" &&
    (thread.pendingBackgroundTasks ?? []).some((task) => task.needsUserAction === true)
  );
}

export type ThreadActivityStatus =
  | "waiting_approval"
  | "waiting_input"
  | "waiting_child"
  | "queued"
  | "working"
  | "completed"
  | "failed"
  | "stopped"
  | "offline"
  | "idle";

type ThreadActivityInput = {
  readonly [Key in keyof ThreadListStatusInput]?: ThreadListStatusInput[Key] | undefined;
} & {
  readonly latestRun?: EnvironmentThreadShell["latestRun"];
  readonly status?: string | null | undefined;
  readonly activityRunStatus?: string | null | undefined;
  readonly pendingRuntimeRequest?: OrchestrationV2ThreadShell["pendingRuntimeRequest"] | undefined;
  readonly pendingRequests?: OrchestrationV2Subagent["pendingRequests"];
};

export function resolveThreadRequest(thread: ThreadActivityInput) {
  const kind = (thread.pendingRuntimeRequest ?? thread.source?.pendingRuntimeRequest)?.kind;
  let question = false;
  for (const request of thread.pendingRequests ?? []) {
    if (request.status && request.status !== "pending") continue;
    if (request.kind === "approval") return "approval";
    question = true;
  }
  if (
    isApprovalRequestKind(kind) ||
    thread.hasPendingApprovals ||
    thread.pendingSubagentRequest === "approval"
  )
    return "approval";
  if (question || kind === "user_input" || thread.pendingSubagentRequest === "user_input")
    return "input";
  if (backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? [])) return "action";
  if (thread.hasPendingUserInput) return "input";
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return "request";
  return null;
}

export function subagentActivityStatus(
  task: Pick<OrchestrationV2Subagent, "status" | "pendingRequests">,
  shell: ThreadActivityInput | null,
  connected: boolean,
) {
  return resolveThreadActivityStatus({
    ...shell,
    status: task.status,
    pendingRequests: task.pendingRequests,
    connectionPhase: connected ? shell?.connectionPhase : "offline",
  });
}

export function resolveThreadActivityStatus(thread: ThreadActivityInput): ThreadActivityStatus {
  const request = resolveThreadRequest(thread);
  if (request) return request === "approval" ? "waiting_approval" : "waiting_input";
  const status =
    thread.activityRunStatus ?? thread.runtime?.status ?? thread.status ?? thread.latestRun?.status;
  if (status === "failed" || status === "error") return "failed";
  const waitingForChild =
    thread.blockedOnThreadWait ||
    thread.pendingBackgroundTasks?.some((task) => task.kind === "subagent");
  const queued = status === "queued" || status === "pending";
  const working =
    thread.remoteWorking ||
    status === "preparing" ||
    status === "starting" ||
    status === "running" ||
    status === "in_progress" ||
    status === "waiting" ||
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []);
  if (
    thread.connectionPhase &&
    thread.connectionPhase !== "connected" &&
    (working || queued || waitingForChild || status == null)
  )
    return "offline";
  if (waitingForChild) return "waiting_child";
  if (queued) return "queued";
  if (working) return "working";
  if (status === "cancelled" || status === "interrupted" || status === "rolled_back")
    return "stopped";
  if (status === "completed" || (status === "idle" && thread.latestRun?.status === "completed"))
    return "completed";
  return "idle";
}

export function resolveThreadListStatus(thread: ThreadListStatusInput): ThreadListStatus {
  const request = resolveThreadRequest(thread);
  if (request) return request;
  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (connectionStatus !== null) return connectionStatus;
  if (thread.runtime?.status === "preparing") return "preparing";
  if (thread.runtime?.status === "idle") return "waiting";
  switch (resolveThreadActivityStatus(thread)) {
    case "waiting_child":
      return "waiting";
    case "working":
    case "queued":
      return "working";
    case "offline":
      return "offline";
    case "failed":
      return thread.runtime?.lastErrorClass === "usage_limit" ? "limited" : "failed";
    default:
      return "ready";
  }
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListRowStatus(thread: ThreadListRowStatusInput): ThreadListStatus {
  const status = resolveThreadListStatus(thread);
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

/** Whether a row steps back visually: it is busy, or it is read and has nothing new. */
export function shouldRecedeThreadListRow(input: {
  readonly status: ThreadListStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  readonly isActive: boolean;
  readonly isSelected: boolean;
}): boolean {
  if (
    input.isActive ||
    input.isSelected ||
    input.status === "input" ||
    input.status === "action" ||
    input.status === "request"
  ) {
    return false;
  }
  if (input.status === "preparing" || input.status === "working" || input.status === "waiting") {
    return true;
  }
  if (input.status === "ready" || input.status === "approval") {
    return !input.isUnread && !input.isWoke;
  }
  return false;
}
