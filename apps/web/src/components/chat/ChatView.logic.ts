import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

export function snapshotSendWorkspace(
  thread: Pick<EnvironmentThreadShell, "projectId" | "worktreePath">,
) {
  return { expectedProjectId: thread.projectId, expectedWorktreePath: thread.worktreePath };
}
