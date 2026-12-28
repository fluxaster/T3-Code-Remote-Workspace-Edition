import type { ChildProcess } from "node:child_process";
import type { ShellKind } from "../protocol/types.ts";
import type { TaskLog } from "./taskLog.ts";

export { isActiveTaskStatus } from "../shared/taskStatus.ts";

export interface ManagedTaskRecord extends TaskLog {
  taskId: string;
  leaseId: string;
  workspaceId: string;
  /** Stable canonical key of primary workspace root so background training tasks survive session/lease restarts! (Fixes P0-R5!) */
  workspaceRootKey: string;
  /** Trust domain scoping (deviceId + serverUrl hash) prevents cross-provider/cross-host task hijacking (Fixes P0-08!) */
  trustDomainKey?: string;
  threadId: string;
  subagentThreadId?: string;
  command: string;
  shell: Exclude<ShellKind, "auto"> | "direct";
  cwdVirtual: string;
  cwdNative: string;
  background: boolean;
  pid?: number;
  /** Exact OS process creation fingerprint (Windows 100ns FileTimeUtc / Linux boot_id+starttime ticks) — eliminates 15s PID-reuse window! (Fixes P0-04!) */
  processIdentity?: string;
  status:
    | "running"
    | "orphaned"
    | "cancelling"
    | "completed"
    | "failed"
    | "cancelled"
    | "cancellation-failed"
    | "timed_out";
  exitCode: number | null;
  spawnError?: boolean;
  pipeError?: string;
  timedOut?: boolean;
  startedAtMs: number;
  finishedAtMs?: number;
  exitCodeUnknown?: boolean;
  killDiagnostic?: string;
  child: ChildProcess | null;
  donePromise: Promise<void>;
}

export interface TaskScope {
  leaseId: string;
  workspaceId: string;
  workspaceRootKey?: string;
  trustDomainKey?: string;
  threadId: string;
}

export function belongsToScope(task: ManagedTaskRecord, input: TaskScope): boolean {
  const sameLease =
    task.threadId === input.threadId &&
    task.workspaceId === input.workspaceId &&
    task.leaseId === input.leaseId;
  return (
    sameLease ||
    (task.background &&
      Boolean(input.workspaceRootKey) &&
      task.workspaceRootKey === input.workspaceRootKey &&
      (task.trustDomainKey ?? "") === (input.trustDomainKey ?? ""))
  );
}
