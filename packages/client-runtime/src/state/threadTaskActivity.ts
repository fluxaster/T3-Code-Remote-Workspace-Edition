import {
  isOrchestrationV2WorkActive,
  orchestrationV2SubagentDisplayStatus,
  type OrchestrationV2Subagent,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { scopedThreadKey } from "../environment/scoped.ts";
import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./models.ts";

export type SubagentWork = Pick<OrchestrationV2Subagent, "origin" | "status" | "ownership"> &
  Partial<Pick<OrchestrationV2Subagent, "completedAt" | "result" | "resultOmitted">>;

export function parentTaskIsActive(task: SubagentWork, status = task.status): boolean {
  return (
    task.ownership?.owner !== "user" &&
    task.completedAt == null &&
    (task.origin !== "app_owned" || (task.result == null && !task.resultOmitted)) &&
    isOrchestrationV2WorkActive(status)
  );
}

export function stillOwnsSubagentTask(
  previous: OrchestrationV2Subagent,
  current: OrchestrationV2Subagent | undefined,
): boolean {
  if (!current || !parentTaskIsActive(current)) return false;
  if (
    current.id !== previous.id ||
    current.threadId !== previous.threadId ||
    current.runId !== previous.runId
  )
    return false;
  if (
    current.origin !== previous.origin ||
    current.childThreadId !== previous.childThreadId ||
    current.ownership?.generation !== previous.ownership?.generation
  )
    return false;
  const peer = current.remoteChild;
  if (!peer) return !previous.remoteChild;
  if (peer.stoppedThere || current.remoteStopState === "confirmed") return false;
  return (
    peer.environmentId === previous.remoteChild?.environmentId &&
    peer.threadId === previous.remoteChild.threadId &&
    peer.runId === previous.remoteChild.runId
  );
}

type Task = SubagentWork &
  Pick<
    OrchestrationV2Subagent,
    "id" | "threadId" | "childThreadId" | "remoteChild" | "remoteStopState" | "parked"
  >;

export function threadTaskActivity(
  owner: ScopedThreadRef,
  tasks: readonly Task[],
  shells: readonly EnvironmentThreadShell[],
) {
  const root = scopedThreadKey(owner);
  const byParent = new Map<string, EnvironmentThreadShell[]>();
  const active = new Map<string, "local" | "peer">();
  const projectedChildren = new Set<string>();
  const taskIds = new Set<string>();
  let hasPeerRecord = false;
  for (const task of tasks) {
    if (task.threadId !== owner.threadId) continue;
    const remote = task.remoteChild;
    if (remote) hasPeerRecord = true;
    taskIds.add(task.id);
    const target =
      remote ??
      (task.childThreadId
        ? { environmentId: owner.environmentId, threadId: task.childThreadId }
        : null);
    if (target) projectedChildren.add(scopedThreadKey(target));
    if (
      task.ownership?.owner === "user" ||
      task.remoteStopState === "confirmed" ||
      (task.remoteStopState === undefined && remote?.stoppedThere === true)
    )
      continue;
    const stopping =
      remote &&
      (task.remoteStopState === undefined
        ? remote.stoppedThere === false ||
          task.status === "cancelled" ||
          task.status === "interrupted"
        : task.remoteStopState !== "not_requested");
    if (!parentTaskIsActive(task, orchestrationV2SubagentDisplayStatus(task)) && !stopping)
      continue;
    active.set(`task:${task.id}`, remote ? "peer" : "local");
  }
  for (const shell of shells) {
    const parent =
      shell.delegatedFrom ??
      (shell.lineage.parentThreadId &&
      (shell.lineage.relationshipToParent === "subagent" || shell.lineage.sideChat)
        ? { environmentId: shell.environmentId, threadId: shell.lineage.parentThreadId }
        : null);
    if (!parent || shell.deletedAt) continue;
    const key = scopedThreadKey(parent);
    const group = byParent.get(key);
    if (group) group.push(shell);
    else byParent.set(key, [shell]);
  }
  const pending = new Set([root]);
  for (const key of pending) {
    for (const child of byParent.get(key) ?? []) {
      const ref = scopedThreadKey({ environmentId: child.environmentId, threadId: child.id });
      if (pending.has(ref)) continue;
      pending.add(ref);
      // A finished task's child may already be on a manual turn. The record
      // takes precedence over the shell; still follow the child's descendants.
      if (projectedChildren.has(ref)) continue;
      if (
        threadRuntimeIsActive(child.runtime) ||
        child.hasPendingApprovals ||
        child.hasPendingUserInput ||
        child.remoteWorking ||
        (child.runningSubagentCount ?? 0) > 0
      ) {
        active.set(ref, child.environmentId === owner.environmentId ? "local" : "peer");
      }
    }
  }
  const shell = shells.find(
    (row) => row.environmentId === owner.environmentId && row.id === owner.threadId,
  );
  const roster = shell?.pendingBackgroundTasks?.filter((task) => task.kind === "subagent") ?? [];
  for (const task of roster) {
    if (taskIds.has(task.taskId)) continue;
    const key = task.childThreadId
      ? scopedThreadKey({ environmentId: owner.environmentId, threadId: task.childThreadId })
      : `task:${task.taskId}`;
    if (!projectedChildren.has(key)) active.set(key, "local");
  }
  const peer = [...active.values()].filter((location) => location === "peer").length;
  const remote = Math.max(peer, !hasPeerRecord && shell?.remoteWorking ? 1 : 0);
  const local = Math.max(active.size - peer, (shell?.runningSubagentCount ?? 0) - remote);
  return { local, remote };
}
