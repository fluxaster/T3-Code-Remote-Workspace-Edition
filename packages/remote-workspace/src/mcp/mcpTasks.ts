import * as crypto from "node:crypto";
import { APPROVAL_ERRORS } from "../protocol/approval.ts";
import { pageBytes } from "../outputBudget.ts";
import { isActiveTaskStatus, stopFailureMessage } from "../shared/taskStatus.ts";
import { executionFailure, taskTail, taskOutputFields, type TaskTail } from "./taskOutput.ts";
import type { WorkspaceRpcResponse } from "../protocol/types.ts";

import type {
  McpTaskStatus,
  McpTaskErrorPayload,
  McpToolCallResult,
  LeaseMcpTaskSummaryLike,
  LeaseMcpTaskRecordLike,
} from "../protocol/mcpResult.ts";
export type {
  McpTaskStatus,
  McpTaskErrorPayload,
  McpToolCallResult,
  LeaseMcpTaskSummaryLike,
  LeaseMcpTaskRecordLike,
};

export interface McpTaskSnapshot {
  processStopConfirmed?: boolean;
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttl: number | null;
  pollInterval?: number;
}

export interface McpV2026TaskHandle {
  resultType: "task";
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
}

export interface McpV2026GetTaskResult {
  processStopConfirmed?: boolean;
  resultType: "complete";
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  result?: McpToolCallResult;
  error?: McpTaskErrorPayload;
}

export type LeaseStoreMutationResult =
  | { readonly ok: true; readonly task: LeaseMcpTaskRecordLike }
  | {
      readonly ok: false;
      readonly errorCode?: string;
      readonly errorMessage?: string;
      readonly task?: LeaseMcpTaskRecordLike | null;
    };

export interface McpTaskLeaseStoreClient {
  register: (input: {
    taskId: string;
    opId: string;
    nativeThreadId?: string;
    commandSummary: string;
    maxOutputBytes: number;
    createdAtMs: number;
    ttlMs: number;
    statusMessage?: string;
  }) => Promise<LeaseStoreMutationResult>;
  update: (
    taskId: string,
    patch: {
      status?: McpTaskStatus;
      statusMessage?: string;
      lastUpdatedAtMs?: number;
      finishedAtMs?: number;
      logicalCancelled?: boolean;
      processStopConfirmed?: boolean;
      result?: McpToolCallResult | null;
      errorPayload?: McpTaskErrorPayload | null;
    },
  ) => Promise<LeaseStoreMutationResult>;
  cancel?: (taskId: string, signal?: AbortSignal) => Promise<LeaseStoreMutationResult>;
  get: (taskId: string, signal?: AbortSignal) => Promise<LeaseMcpTaskRecordLike | null>;
  list: (signal?: AbortSignal) => Promise<LeaseMcpTaskSummaryLike[]>;
}

export class McpTaskProtocolError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "McpTaskProtocolError";
    this.code = code;
  }
}

export interface McpTaskManagerDeps {
  /** Dispatches a workspace RPC to Host S (supports `silentIfApprovalRequired`, `requireSilentTaskTracking`, and `mcpTaskMeta`). */
  invokeRpc: (
    tool: "workspace_exec" | "workspace_task_control",
    args: Record<string, unknown>,
    opId: string,
    meta: {
      nativeThreadId?: string;
      silentIfApprovalRequired?: boolean;
      requireSilentTaskTracking?: boolean;
      mcpTaskMeta?: {
        commandSummary: string;
        maxOutputBytes: number;
        ttlMs: number;
        createdAtMs: number;
      };
    },
    signal: AbortSignal,
  ) => Promise<WorkspaceRpcResponse>;
  /** Optional Host `/rpc/op-status` lookup for recovering lost spawn ACKs (P1-06 / P1-R2-01). */
  lookupOpStatus?: (opId: string, signal: AbortSignal) => Promise<Record<string, unknown>>;
  /** Optional Host `/rpc/cancel` notifier for cleaning up in-flight read-only poll RPCs on close (P2-03). */
  notifyCancelOp?: (opId: string, reason: string) => void;
  /** Optional lease-scoped authoritative task store on Host S (survives stdio bridge restarts & coordinates multiple bridges!). */
  leaseTaskStore?: McpTaskLeaseStoreClient;
  /** Current lease ID used to enforce strict ownership isolation during fallback rehydration (P1-R2-02). */
  leaseId?: string;
  /** Formats a workspace RPC response identically to synchronous tools/call. */
  formatToolResponse: (res: WorkspaceRpcResponse, maxOutputBytes?: number) => McpToolCallResult;
  /** Emits a JSON-RPC `notifications/tasks/status` notification (used by 2025-11-25 clients). */
  emitStatusNotification: (task: McpTaskSnapshot) => void;
  /** Poll interval in milliseconds (defaults to 2000ms). */
  pollIntervalMs?: number;
  /** Clock provider for deterministic unit tests. */
  nowMs?: () => number;
  /** Max concurrent working tasks (defaults to 32, P1-07). */
  maxActiveTasks?: number;
  /** Max retained unexpired terminal tasks (defaults to 256, P1-R2-04). */
  maxRetainedTerminalTasks?: number;
}

interface TrackedMcpTask {
  readonly taskId: string;
  readonly clientTaskId: string;
  readonly opId: string;
  nativeThreadId: string | undefined;
  readonly commandSummary: string;
  readonly maxOutputBytes: number;
  readonly createdAtMs: number;
  readonly ttlMs: number;
  emitNotifications: boolean;
  status: McpTaskStatus;
  statusMessage?: string;
  lastUpdatedAtMs: number;
  finishedAtMs: number | undefined;
  lastPolledAtMs: number;
  consecutiveTransientErrors: number;
  firstTransientErrorAtMs: number | undefined;
  pollPausedAtMs?: number;
  logicalCancelled: boolean;
  processStopConfirmed: boolean | undefined;
  result: McpToolCallResult | null;
  errorPayload: McpTaskErrorPayload | null;
  terminalPublished: boolean;
  pollTimer: NodeJS.Timeout | null;
  pollInFlight: SharedQuery<McpTaskProtocolError | null> | null;
  cancelInFlight: Promise<McpTaskSnapshot> | null;
  cancelling: boolean;
  /** Deferred fast-completion payload so initial response is always `working` (P1-05). */
  pendingFastResult: {
    status: McpTaskStatus;
    statusMessage: string;
    result: McpToolCallResult | null;
    errorPayload: McpTaskErrorPayload | null;
  } | null;
  waiters: Set<{
    resolve: (res: McpToolCallResult) => void;
    reject: (err: Error) => void;
  }>;
}

const DEFAULT_TASK_TTL_MS = 5_400_000;
const MIN_TASK_TTL_MS = 10_000;
const MAX_TASK_TTL_MS = 10_800_000;
const MIN_POST_COMPLETION_RETENTION_MS = 3_600_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_MAX_ACTIVE_TASKS = 32;
const DEFAULT_MAX_RETAINED_TERMINAL_TASKS = 256;
const MAX_TRANSIENT_POLL_ERRORS = 15;
const MAX_TRANSIENT_POLL_WINDOW_MS = 5 * 60_000;
const CLIENT_TASK_ID_RE = /^task_[0-9a-f]{12}$/;

const PERMANENT_RPC_ERROR_CODES = new Set([
  "NOT_FOUND",
  "LEASE_STALE",
  "PERMISSION_DENIED",
  "APPROVAL_REQUIRED",
  ...APPROVAL_ERRORS,
  "PATH_DENIED",
  "PATH_INVALID",
]);

const NON_RECOVERABLE_SPAWN_ERROR_CODES = new Set([
  "CAPACITY_EXCEEDED",
  "PERMISSION_DENIED",
  "APPROVAL_REQUIRED",
  ...APPROVAL_ERRORS,
  "PATH_DENIED",
  "PATH_INVALID",
  "IDEMPOTENCY_MISMATCH",
  "LEASE_STALE",
  "SHELL_UNAVAILABLE",
]);

function isTerminalTaskStatus(status: McpTaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function clampTaskTtl(raw: unknown, timeoutMs?: number): number {
  const base =
    typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : DEFAULT_TASK_TTL_MS;
  const minForRun =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
      ? Math.min(Math.max(Math.floor(timeoutMs), 1000), 7_200_000) +
        MIN_POST_COMPLETION_RETENTION_MS
      : MIN_TASK_TTL_MS;
  return Math.min(Math.max(base, minForRun), MAX_TASK_TTL_MS);
}

function summarizeCommand(args: Record<string, unknown>): string {
  const raw =
    typeof args.command === "string"
      ? args.command
      : Array.isArray(args.argv)
        ? args.argv.map(String).join(" ")
        : "";
  const compact = raw.replace(/\s+/g, " ").trim();
  return compact.length > 96 ? `${compact.slice(0, 93)}...` : compact || "workspace_exec";
}

function toV2025SnapshotFromFields(
  rec: {
    processStopConfirmed?: boolean | undefined;
    taskId: string;
    status: McpTaskStatus;
    statusMessage?: string;
    createdAtMs: number;
    lastUpdatedAtMs: number;
    ttlMs: number;
  },
  pollIntervalMs: number,
): McpTaskSnapshot {
  return {
    taskId: rec.taskId,
    status: rec.status,
    ...(rec.processStopConfirmed !== undefined
      ? { processStopConfirmed: rec.processStopConfirmed }
      : {}),
    ...(rec.statusMessage ? { statusMessage: rec.statusMessage } : {}),
    createdAt: new Date(rec.createdAtMs).toISOString(),
    lastUpdatedAt: new Date(rec.lastUpdatedAtMs).toISOString(),
    ttl: rec.ttlMs,
    ...(!isTerminalTaskStatus(rec.status) ? { pollInterval: pollIntervalMs } : {}),
  };
}

export function formatV2026TaskHandle(snap: McpTaskSnapshot): McpV2026TaskHandle {
  return {
    resultType: "task",
    taskId: snap.taskId,
    status: snap.status,
    ...(snap.statusMessage ? { statusMessage: snap.statusMessage } : {}),
    createdAt: snap.createdAt,
    lastUpdatedAt: snap.lastUpdatedAt,
    ttlMs: snap.ttl,
    ...(snap.pollInterval !== undefined ? { pollIntervalMs: snap.pollInterval } : {}),
  };
}

function attachRelatedTaskMeta(result: McpToolCallResult, taskId: string): McpToolCallResult {
  return {
    ...result,
    _meta: {
      ...(result._meta ?? {}),
      "io.modelcontextprotocol/related-task": { taskId },
    },
  };
}

function isRecoverableSpawnFailure(res: WorkspaceRpcResponse): boolean {
  if (res.ok) return false;
  if (!res.errorCode) return true;
  return !NON_RECOVERABLE_SPAWN_ERROR_CODES.has(res.errorCode);
}

interface SharedQuery<T> {
  promise: Promise<T>;
  ctrl: AbortController;
  waiters: number;
}

// A caller owns its wait, not the shared read. Release the underlying request
// synchronously when the sole remaining waiter cancels, even on immediate retry.
function joinQuery<T>(entry: SharedQuery<T>, signal?: AbortSignal): Promise<T | null> {
  entry.waiters++;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = () => {
      if (done) return false;
      done = true;
      signal?.removeEventListener("abort", cancel);
      entry.ctrl.signal.removeEventListener("abort", cancel);
      entry.waiters--;
      return true;
    };
    const cancel = () => {
      if (!finish()) return;
      if (!entry.waiters) entry.ctrl.abort();
      resolve(null);
    };
    entry.promise.then(
      (value) => {
        if (finish()) resolve(value);
      },
      (error) => {
        if (finish()) reject(error);
      },
    );
    if (signal?.aborted || entry.ctrl.signal.aborted) cancel();
    else {
      signal?.addEventListener("abort", cancel, { once: true });
      entry.ctrl.signal.addEventListener("abort", cancel, { once: true });
    }
  });
}

/**
 * Dual-protocol MCP Tasks controller supporting BOTH:
 * - Claude Code 2.1.323+ v2 runtime (`2026-07-28`, `io.modelcontextprotocol/tasks` extension), AND
 * - Standard `2025-11-25` MCP Tasks (`tasks/result`, `notifications/tasks/status`).
 *
 * When backed by `leaseTaskStore` (Host S), Host is the single source of truth for capacity reservation,
 * running-task advancement, cross-bridge cancel arbitration, and irreversible terminal commits.
 */
export class McpTaskManager {
  private readonly deps: McpTaskManagerDeps;
  private readonly tasks = new Map<string, TrackedMcpTask>();
  private readonly rehydrateInFlight = new Map<string, SharedQuery<TrackedMcpTask | null>>();
  private readonly activePollOps = new Map<string, AbortController>();
  private readonly pollIntervalMs: number;
  private readonly nowMs: () => number;
  private readonly maxActiveTasks: number;
  private readonly maxRetainedTerminalTasks: number;
  private readonly leaseId: string | undefined;
  private reservedSpawns = 0;
  private closed = false;
  private opSeq = 0;

  constructor(deps: McpTaskManagerDeps) {
    this.deps = deps;
    this.pollIntervalMs = Math.max(200, deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.maxActiveTasks = Math.max(1, deps.maxActiveTasks ?? DEFAULT_MAX_ACTIVE_TASKS);
    this.maxRetainedTerminalTasks = Math.max(
      1,
      deps.maxRetainedTerminalTasks ?? DEFAULT_MAX_RETAINED_TERMINAL_TASKS,
    );
    this.leaseId = deps.leaseId?.trim() || undefined;
  }

  private nextInternalOpId(prefix: string): string {
    this.opSeq += 1;
    return `${prefix}_${this.opSeq}_${crypto.randomBytes(4).toString("hex")}`;
  }

  private activeWorkingCount(): number {
    let count = this.reservedSpawns;
    for (const task of this.tasks.values()) {
      if (!isTerminalTaskStatus(task.status)) count += 1;
    }
    return count;
  }

  private retainedTerminalCount(): number {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (isTerminalTaskStatus(task.status)) count += 1;
    }
    return count;
  }

  private isTaskExpired(task: TrackedMcpTask, now: number): boolean {
    if (!isTerminalTaskStatus(task.status)) return false;
    const retainUntil = Math.max(
      task.createdAtMs + task.ttlMs,
      (task.finishedAtMs ?? task.lastUpdatedAtMs) + MIN_POST_COMPLETION_RETENTION_MS,
    );
    return now > retainUntil;
  }

  private pruneExpired(): void {
    const now = this.nowMs();
    for (const [id, task] of this.tasks) {
      if (this.isTaskExpired(task, now)) {
        this.clearPollTimer(task);
        this.tasks.delete(id);
      }
    }
  }

  private clearPollTimer(task: TrackedMcpTask): void {
    if (task.pollTimer !== null) {
      clearTimeout(task.pollTimer);
      task.pollTimer = null;
    }
  }

  private scheduleNextPoll(task: TrackedMcpTask): void {
    if (this.closed || isTerminalTaskStatus(task.status) || task.cancelling) return;
    if (this.tasks.get(task.taskId) !== task) return;
    // When backed by Host lease store, only schedule a lightweight bridge-side observer timer if this
    // bridge has active waiters or 2025-11-25 status notifications to emit (Host itself advances state!).
    if (
      this.deps.leaseTaskStore &&
      !task.emitNotifications &&
      task.waiters.size === 0 &&
      task.pendingFastResult === null
    ) {
      return;
    }
    this.clearPollTimer(task);
    task.pollTimer = setTimeout(() => {
      task.pollTimer = null;
      void this.refreshWorkingTask(task);
    }, this.pollIntervalMs);
    task.pollTimer.unref?.();
  }

  private async runTrackedPollRpc(
    args: Record<string, unknown>,
    nativeThreadId: string | undefined,
    prefix: string,
    signal: AbortSignal,
  ): Promise<WorkspaceRpcResponse> {
    const opId = this.nextInternalOpId(prefix);
    const ctrl = new AbortController();
    this.activePollOps.set(opId, ctrl);
    try {
      return await this.deps.invokeRpc(
        "workspace_task_control",
        args,
        opId,
        {
          ...(nativeThreadId ? { nativeThreadId } : {}),
          silentIfApprovalRequired: true,
        },
        AbortSignal.any([ctrl.signal, signal]),
      );
    } finally {
      this.activePollOps.delete(opId);
    }
  }

  /**
   * Synchronizes local task cache with an authoritative Host record while preserving irreversible
   * terminal state on the bridge (P1-R5-01), deduplicating status notifications, and always draining waiters.
   */
  private applyAuthoritativeRecord(task: TrackedMcpTask, auth: LeaseMcpTaskRecordLike): void {
    if (
      auth.taskId !== task.taskId ||
      auth.opId !== task.opId ||
      (this.leaseId && auth.leaseId !== this.leaseId)
    )
      return;
    // P1-R5-01: Never allow a late non-terminal snapshot (`working`) to overwrite an already-terminal local task!
    if (isTerminalTaskStatus(task.status) || task.logicalCancelled) {
      if (!isTerminalTaskStatus(auth.status)) {
        if (isTerminalTaskStatus(task.status)) {
          this.drainTerminalWaiters(task);
        }
        return;
      }
      if (isTerminalTaskStatus(task.status)) {
        // A late stop receipt enriches cancellation without changing its
        // original finish time or publishing another terminal notification.
        const refresh =
          task.status === "cancelled" &&
          auth.status === "cancelled" &&
          auth.lastUpdatedAtMs >= task.lastUpdatedAtMs &&
          (task.processStopConfirmed !== true || auth.processStopConfirmed === true);
        if (!refresh) {
          this.clearPollTimer(task);
          this.publishTerminalOnce(task);
          return;
        }
      }
    }

    task.status = auth.status;
    if (auth.statusMessage !== undefined) task.statusMessage = auth.statusMessage;
    else delete task.statusMessage;
    task.lastUpdatedAtMs = auth.lastUpdatedAtMs;
    task.finishedAtMs ??= auth.finishedAtMs;
    task.logicalCancelled = auth.logicalCancelled || auth.status === "cancelled";
    task.processStopConfirmed = auth.processStopConfirmed;
    task.errorPayload = auth.errorPayload;
    if (auth.result) {
      task.result = attachRelatedTaskMeta(auth.result, task.taskId);
    } else if (isTerminalTaskStatus(auth.status)) {
      task.result = attachRelatedTaskMeta(
        {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                errorCode: auth.status === "cancelled" ? "EXEC_CANCELLED" : "INTERNAL_ERROR",
                errorMessage: auth.errorPayload?.message ?? auth.statusMessage ?? "Task ended",
                taskId: task.taskId,
              }),
            },
          ],
        },
        task.taskId,
      );
    }
    if (isTerminalTaskStatus(task.status)) {
      this.clearPollTimer(task);
      this.publishTerminalOnce(task);
    }
  }

  private ensureTerminalResult(task: TrackedMcpTask): McpToolCallResult {
    const finalResult =
      task.result ??
      attachRelatedTaskMeta(
        {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                errorCode: task.status === "cancelled" ? "EXEC_CANCELLED" : "INTERNAL_ERROR",
                errorMessage: task.errorPayload?.message ?? task.statusMessage ?? "Task ended",
                taskId: task.taskId,
              }),
            },
          ],
        },
        task.taskId,
      );
    task.result = finalResult;
    return finalResult;
  }

  private drainTerminalWaiters(task: TrackedMcpTask): void {
    if (!isTerminalTaskStatus(task.status) || task.waiters.size === 0) return;
    const finalResult = this.ensureTerminalResult(task);
    const waiters = [...task.waiters];
    task.waiters.clear();
    for (const w of waiters) {
      w.resolve(finalResult);
    }
  }

  private publishTerminalOnce(task: TrackedMcpTask): void {
    if (!isTerminalTaskStatus(task.status)) return;
    this.ensureTerminalResult(task);

    // Separate one-time notification emission from waiter draining so late waiters NEVER hang (P1-R5-01)!
    if (!task.terminalPublished) {
      task.terminalPublished = true;
      if (task.emitNotifications && !this.closed) {
        this.deps.emitStatusNotification(toV2025SnapshotFromFields(task, this.pollIntervalMs));
      }
    }

    this.drainTerminalWaiters(task);
  }

  /** P1-R5-03: Evicts a task that Host explicitly declared missing/expired and rejects all waiters with -32602. */
  private evictMissingTask(task: TrackedMcpTask): void {
    if (this.tasks.get(task.taskId) === task) {
      this.tasks.delete(task.taskId);
    }
    this.clearPollTimer(task);
    if (task.waiters.size > 0) {
      const err = new McpTaskProtocolError(-32602, `Unknown taskId: ${task.taskId}`);
      const waiters = [...task.waiters];
      task.waiters.clear();
      for (const w of waiters) {
        w.reject(err);
      }
    }
  }

  /**
   * Commits a terminal state to the authoritative lease store (when configured) BEFORE publishing
   * notifications or resolving waiters, adopting any winning terminal state returned by Host (P1-R3-02 / P1-R3-03).
   */
  private async settleTask(
    task: TrackedMcpTask,
    status: McpTaskStatus,
    statusMessage: string,
    result: McpToolCallResult | null,
    errorPayload: McpTaskErrorPayload | null = null,
    extra?: { logicalCancelled?: boolean; processStopConfirmed?: boolean },
  ): Promise<boolean> {
    if (isTerminalTaskStatus(task.status) || task.logicalCancelled) {
      this.publishTerminalOnce(task);
      return true;
    }
    const now = this.nowMs();
    const effectiveResult = attachRelatedTaskMeta(
      result ?? {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              errorCode: status === "cancelled" ? "EXEC_CANCELLED" : "INTERNAL_ERROR",
              errorMessage: errorPayload?.message ?? statusMessage,
              taskId: task.taskId,
            }),
          },
        ],
      },
      task.taskId,
    );

    if (this.deps.leaseTaskStore) {
      const commitRes = await this.deps.leaseTaskStore.update(task.taskId, {
        status,
        statusMessage,
        lastUpdatedAtMs: now,
        finishedAtMs: now,
        logicalCancelled: extra?.logicalCancelled === true || status === "cancelled",
        ...(extra?.processStopConfirmed !== undefined
          ? { processStopConfirmed: extra.processStopConfirmed }
          : {}),
        result: effectiveResult,
        errorPayload,
      });
      if (!commitRes.ok) {
        // P1-R3-02: Never emit terminal notifications or resolve waiters when lease store commit failed!
        return false;
      }
      // P1-R3-03: Always adopt Host's authoritative record (e.g. if sibling bridge already logically cancelled it).
      this.applyAuthoritativeRecord(task, commitRes.task);
      return true;
    }

    this.clearPollTimer(task);
    task.status = status;
    task.statusMessage = statusMessage;
    task.lastUpdatedAtMs = now;
    task.finishedAtMs = now;
    task.errorPayload = errorPayload;
    if (extra?.logicalCancelled === true || status === "cancelled") {
      task.logicalCancelled = true;
    }
    if (extra?.processStopConfirmed !== undefined) {
      task.processStopConfirmed = extra.processStopConfirmed;
    }
    task.result = effectiveResult;
    this.publishTerminalOnce(task);
    return true;
  }

  private async handleTransientPollError(task: TrackedMcpTask, message: string): Promise<void> {
    const now = this.nowMs();
    if (task.pollPausedAtMs !== undefined) {
      if (task.firstTransientErrorAtMs !== undefined)
        task.firstTransientErrorAtMs += now - task.pollPausedAtMs;
      delete task.pollPausedAtMs;
    }
    task.consecutiveTransientErrors += 1;
    if (task.firstTransientErrorAtMs === undefined) {
      task.firstTransientErrorAtMs = now;
    }
    const exceededCount = task.consecutiveTransientErrors >= MAX_TRANSIENT_POLL_ERRORS;
    const exceededWindow = now - task.firstTransientErrorAtMs >= MAX_TRANSIENT_POLL_WINDOW_MS;
    if (exceededCount || exceededWindow) {
      const failMsg = `Lost contact with remote task after ${task.consecutiveTransientErrors} retries: ${message}`;
      const committed = await this.settleTask(task, "failed", failMsg, null, {
        code: -32603,
        message: failMsg,
      });
      if (!committed) {
        this.scheduleNextPoll(task);
      }
      return;
    }
    this.scheduleNextPoll(task);
  }

  private async fetchTailWithRetry(
    task: TrackedMcpTask,
    statusMeta: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<TaskTail | undefined> {
    const totalOutputBytes =
      typeof statusMeta.totalOutputBytes === "number" ? statusMeta.totalOutputBytes : 0;
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (signal.aborted || this.closed || task.cancelling) {
        return { outputText: "", outputTruncated: false, totalOutputBytes, outputIncomplete: true };
      }
      try {
        const tailRes = await this.runTrackedPollRpc(
          { action: "tail", taskId: task.clientTaskId, maxBytes: task.maxOutputBytes },
          task.nativeThreadId,
          "mcptask_tail",
          signal,
        );
        if (tailRes.errorCode === "CLIENT_DISCONNECTED") return;
        if (
          tailRes.ok &&
          tailRes.result &&
          typeof tailRes.result === "object" &&
          !Array.isArray(tailRes.result)
        ) {
          return taskTail(tailRes.result as Record<string, unknown>, totalOutputBytes);
        }
        if (tailRes.errorCode && PERMANENT_RPC_ERROR_CODES.has(tailRes.errorCode)) {
          return {
            outputText: `[output unavailable: ${tailRes.errorCode}: ${tailRes.errorMessage ?? "denied"}]`,
            outputTruncated: totalOutputBytes > 0,
            totalOutputBytes,
            outputIncomplete: true,
          };
        }
      } catch {
        if (signal.aborted) return;
        // retry transient error
      }
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, attempt * 300));
      }
    }
    return {
      outputText: "[output incomplete: transient disconnection while reading finished task log]",
      outputTruncated: totalOutputBytes > 0,
      totalOutputBytes,
      outputIncomplete: true,
    };
  }

  private async refreshWorkingTask(
    task: TrackedMcpTask,
    opts?: {
      throwOnTransportError?: boolean;
      signal?: AbortSignal | undefined;
      hydratedStatus?: WorkspaceRpcResponse;
      fromStore?: boolean;
    },
  ): Promise<void> {
    if (this.closed || isTerminalTaskStatus(task.status) || task.cancelling) return;
    if (this.tasks.get(task.taskId) !== task) return;
    if (task.pendingFastResult) {
      const fast = task.pendingFastResult;
      const committed = await this.settleTask(
        task,
        fast.status,
        fast.statusMessage,
        fast.result,
        fast.errorPayload,
      );
      if (committed) {
        task.pendingFastResult = null;
      } else {
        this.scheduleNextPoll(task);
      }
      return;
    }
    if (opts?.signal?.aborted) return;
    if (task.pollInFlight && !task.pollInFlight.ctrl.signal.aborted) {
      const sharedErr = await joinQuery(task.pollInFlight, opts?.signal);
      if (opts?.throwOnTransportError && sharedErr) {
        throw sharedErr;
      }
      return;
    }

    const ctrl = new AbortController();
    const run = (async (): Promise<McpTaskProtocolError | null> => {
      task.lastPolledAtMs = this.nowMs();
      try {
        // P1-R3-03 + P1-R3-04 + P1-R5-03: When backed by Host lease store, read Host's authoritative state FIRST!
        if (this.deps.leaseTaskStore && !opts?.fromStore) {
          const authRec = await this.deps.leaseTaskStore.get(task.taskId, ctrl.signal);
          if (ctrl.signal.aborted || this.closed || this.tasks.get(task.taskId) !== task)
            return null;
          if (!authRec) {
            if (this.deps.leaseTaskStore.cancel) {
              // Full Host mode: explicit null means Host pruned/evicted this task — terminate local observer immediately!
              this.evictMissingTask(task);
              return null;
            }
          } else {
            this.applyAuthoritativeRecord(task, authRec);
            if (isTerminalTaskStatus(task.status)) return null;
            // Full Host mode relies on Host's own poller to advance client status.
            if (this.deps.leaseTaskStore.cancel) {
              this.scheduleNextPoll(task);
              return null;
            }
          }
        }

        const statusRes =
          opts?.hydratedStatus ??
          (await this.runTrackedPollRpc(
            { action: "status", taskId: task.clientTaskId },
            task.nativeThreadId,
            "mcptask_status",
            ctrl.signal,
          ));
        if (
          ctrl.signal.aborted ||
          this.closed ||
          isTerminalTaskStatus(task.status) ||
          task.cancelling
        )
          return null;
        if (this.tasks.get(task.taskId) !== task) return null;

        if (!statusRes.ok) {
          const code = statusRes.errorCode ?? "INTERNAL_ERROR";
          const msg = statusRes.errorMessage ?? `Task status check failed (${code})`;
          if (code === "CLIENT_DISCONNECTED") {
            task.pollPausedAtMs ??= this.nowMs();
            this.scheduleNextPoll(task);
            return null;
          }
          if (PERMANENT_RPC_ERROR_CODES.has(code)) {
            const committed = await this.settleTask(
              task,
              "failed",
              msg,
              this.deps.formatToolResponse(statusRes),
              { code: -32603, message: msg },
            );
            if (!committed) this.scheduleNextPoll(task);
            return null;
          }
          await this.handleTransientPollError(task, msg);
          return null;
        }

        delete task.pollPausedAtMs;
        task.consecutiveTransientErrors = 0;
        task.firstTransientErrorAtMs = undefined;

        const r =
          statusRes.result &&
          typeof statusRes.result === "object" &&
          !Array.isArray(statusRes.result)
            ? (statusRes.result as Record<string, unknown>)
            : null;
        const execStatus = typeof r?.status === "string" ? r.status : "running";
        if (isActiveTaskStatus(execStatus)) {
          task.lastUpdatedAtMs = this.nowMs();
          if (execStatus === "cancellation-failed") {
            task.statusMessage = stopFailureMessage(r?.timedOut === true, task.commandSummary);
          }
          this.scheduleNextPoll(task);
          return null;
        }

        if (execStatus === "orphaned") {
          const orphanMsg = `Process identity could not be verified (orphaned): ${task.commandSummary}`;
          const orphanFormatted: McpToolCallResult = {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  errorCode: "PROCESS_IDENTITY_UNVERIFIED",
                  errorMessage: orphanMsg,
                  taskId: task.clientTaskId,
                  status: "orphaned",
                }),
              },
            ],
          };
          const committed = await this.settleTask(task, "failed", orphanMsg, orphanFormatted, {
            code: -32603,
            message: orphanMsg,
          });
          if (!committed) this.scheduleNextPoll(task);
          return null;
        }

        const tail = await this.fetchTailWithRetry(task, r ?? {}, ctrl.signal);
        if (ctrl.signal.aborted) return null;
        if (!tail) {
          this.scheduleNextPoll(task);
          return null;
        }
        if (this.closed || isTerminalTaskStatus(task.status) || task.cancelling) return null;
        if (this.tasks.get(task.taskId) !== task) return null;

        const exitCode = typeof r?.exitCode === "number" ? r.exitCode : null;
        const failure = executionFailure(r, tail.outputText, task.commandSummary);
        const synthesizedRpcRes: WorkspaceRpcResponse = {
          type: "ws.rpc.res",
          rpcId: statusRes.rpcId,
          opId: statusRes.opId,
          ok: !failure,
          ...(failure
            ? {
                errorCode: "INTERNAL_ERROR",
                errorMessage: failure,
              }
            : {
                result: {
                  ...(r ?? {}),
                  taskId: task.clientTaskId,
                  status: execStatus,
                  exitCode,
                  ...taskOutputFields(tail),
                },
              }),
        };
        const formatted = this.deps.formatToolResponse(synthesizedRpcRes, task.maxOutputBytes);

        if (failure) {
          const committed = await this.settleTask(task, "failed", failure, formatted, {
            code: -32603,
            message: failure,
          });
          if (!committed) this.scheduleNextPoll(task);
          return null;
        }
        if (execStatus === "cancelled") {
          const committed = await this.settleTask(
            task,
            "cancelled",
            `Task cancelled: ${task.commandSummary}`,
            formatted,
          );
          if (!committed) this.scheduleNextPoll(task);
          return null;
        }
        const msg =
          execStatus === "timed_out"
            ? `Timed out and stopped (exit ${exitCode ?? "unknown"}): ${task.commandSummary}`
            : exitCode === 0
              ? `Completed (exit 0): ${task.commandSummary}`
              : `Finished (${execStatus}, exit ${exitCode ?? "unknown"}): ${task.commandSummary}`;
        const committed = await this.settleTask(task, "completed", msg, formatted);
        if (!committed) this.scheduleNextPoll(task);
        return null;
      } catch (err: unknown) {
        if (
          !ctrl.signal.aborted &&
          !this.closed &&
          !isTerminalTaskStatus(task.status) &&
          !task.cancelling &&
          this.tasks.get(task.taskId) === task
        ) {
          if (this.deps.leaseTaskStore?.cancel) {
            // In authoritative Host mode, keep local cache intact & reschedule observer, while surfacing
            // diagnostic -32603 errors to explicit active queries (P2-R5-02).
            this.scheduleNextPoll(task);
            return err instanceof McpTaskProtocolError
              ? err
              : new McpTaskProtocolError(-32603, err instanceof Error ? err.message : String(err));
          } else {
            await this.handleTransientPollError(
              task,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
        return null;
      }
    })().finally(() => {
      if (task.pollInFlight?.ctrl === ctrl) {
        task.pollInFlight = null;
        if (ctrl.signal.aborted) this.scheduleNextPoll(task);
      }
    });

    task.pollInFlight = { promise: run, ctrl, waiters: 0 };
    const pollErr = await joinQuery(task.pollInFlight, opts?.signal);
    if (opts?.throwOnTransportError && pollErr) {
      throw pollErr;
    }
  }

  private hydrateFromLeaseRecord(rec: LeaseMcpTaskRecordLike): TrackedMcpTask {
    const terminal = isTerminalTaskStatus(rec.status);
    return {
      taskId: rec.taskId,
      clientTaskId: rec.taskId,
      opId: rec.opId,
      nativeThreadId: rec.nativeThreadId,
      commandSummary: rec.commandSummary,
      maxOutputBytes: rec.maxOutputBytes,
      createdAtMs: rec.createdAtMs,
      ttlMs: rec.ttlMs,
      emitNotifications: false,
      status: rec.status,
      ...(rec.statusMessage !== undefined ? { statusMessage: rec.statusMessage } : {}),
      lastUpdatedAtMs: rec.lastUpdatedAtMs,
      finishedAtMs: rec.finishedAtMs,
      lastPolledAtMs: 0,
      consecutiveTransientErrors: 0,
      firstTransientErrorAtMs: undefined,
      logicalCancelled: rec.logicalCancelled,
      processStopConfirmed: rec.processStopConfirmed,
      result: rec.result ? attachRelatedTaskMeta(rec.result, rec.taskId) : null,
      errorPayload: rec.errorPayload,
      terminalPublished: terminal,
      pollTimer: null,
      pollInFlight: null,
      cancelInFlight: null,
      cancelling: false,
      pendingFastResult: null,
      waiters: new Set(),
    };
  }

  private async getOrRehydrateTask(
    taskId: string,
    signal?: AbortSignal,
  ): Promise<TrackedMcpTask | null> {
    if (this.closed || signal?.aborted) return null;
    const existing = this.tasks.get(taskId);
    // Reuse the abortable, shared Host read for both tasks/get and tasks/result.
    const pendingStop = existing?.status === "cancelled" && existing.processStopConfirmed !== true;
    if (existing && (!pendingStop || !this.deps.leaseTaskStore)) return existing;
    if (!existing && !CLIENT_TASK_ID_RE.test(taskId)) return null;

    // P1-R4-04 + P2-R5-01: Decouple shared rehydration via ref-counted controller and skip aborted entries.
    let entry = this.rehydrateInFlight.get(taskId);
    if (entry?.ctrl.signal.aborted) {
      this.rehydrateInFlight.delete(taskId);
      entry = undefined;
    }
    if (!entry) {
      const ctrl = new AbortController();
      let promise!: Promise<TrackedMcpTask | null>;
      promise = (async (): Promise<TrackedMcpTask | null> => {
        try {
          if (this.closed || ctrl.signal.aborted) return null;

          if (this.deps.leaseTaskStore) {
            const leaseRec = await this.deps.leaseTaskStore.get(taskId, ctrl.signal);
            if (!leaseRec || leaseRec.taskId !== taskId || this.closed || ctrl.signal.aborted)
              return null;
            if (this.leaseId && leaseRec.leaseId !== this.leaseId) return null;
            const already = this.tasks.get(taskId);
            if (already) {
              this.applyAuthoritativeRecord(already, leaseRec);
              return already;
            }
            const hydrated = this.hydrateFromLeaseRecord(leaseRec);
            this.tasks.set(taskId, hydrated);
            if (!isTerminalTaskStatus(hydrated.status) && !hydrated.logicalCancelled) {
              if (!this.deps.leaseTaskStore.cancel) {
                await this.refreshWorkingTask(hydrated, { signal: ctrl.signal, fromStore: true });
              }
            }
            return this.closed ? null : (this.tasks.get(taskId) ?? null);
          }

          const statusRes = await this.runTrackedPollRpc(
            { action: "status", taskId },
            undefined,
            "mcptask_rehydrate",
            ctrl.signal,
          );
          if (
            this.closed ||
            ctrl.signal.aborted ||
            !statusRes.ok ||
            !statusRes.result ||
            typeof statusRes.result !== "object" ||
            Array.isArray(statusRes.result)
          ) {
            return null;
          }
          const r = statusRes.result as Record<string, unknown>;
          if (r.background !== true) return null;
          if (this.leaseId && r.leaseId !== this.leaseId) return null;

          const already = this.tasks.get(taskId);
          if (already) return already;
          const now = this.nowMs();
          const createdAtMs = typeof r.startedAtMs === "number" ? r.startedAtMs : now;
          const commandSummary = summarizeCommand({ command: r.command });
          const rehydrated: TrackedMcpTask = {
            taskId,
            clientTaskId: taskId,
            opId: `rehydrated_${taskId}`,
            nativeThreadId: undefined,
            commandSummary,
            maxOutputBytes: pageBytes("exec"),
            createdAtMs,
            ttlMs: DEFAULT_TASK_TTL_MS,
            emitNotifications: false,
            status: "working",
            statusMessage: `Reconnected: ${commandSummary}`,
            lastUpdatedAtMs: now,
            finishedAtMs: undefined,
            lastPolledAtMs: 0,
            consecutiveTransientErrors: 0,
            firstTransientErrorAtMs: undefined,
            logicalCancelled: false,
            processStopConfirmed: undefined,
            result: null,
            errorPayload: null,
            terminalPublished: false,
            pollTimer: null,
            pollInFlight: null,
            cancelInFlight: null,
            cancelling: false,
            pendingFastResult: null,
            waiters: new Set(),
          };
          this.tasks.set(taskId, rehydrated);
          await this.refreshWorkingTask(rehydrated, {
            signal: ctrl.signal,
            hydratedStatus: statusRes,
          });
          return this.closed ? null : (this.tasks.get(taskId) ?? null);
        } catch (err: unknown) {
          if (this.closed || ctrl.signal.aborted) return null;
          // P2-R4-01: Propagate diagnostic transport errors instead of masquerading as Unknown taskId (-32602)!
          if (err instanceof McpTaskProtocolError) throw err;
          return null;
        } finally {
          if (this.rehydrateInFlight.get(taskId)?.promise === promise) {
            this.rehydrateInFlight.delete(taskId);
          }
        }
      })();
      entry = { promise, ctrl, waiters: 0 };
      this.rehydrateInFlight.set(taskId, entry);
    }

    return joinQuery(entry, signal);
  }

  /**
   * Attempts to recover a lost spawn receipt via Host `/rpc/op-status` (P1-R2-01 / P1-R3-02).
   * If recovery lookup itself fails, STILL reports `UNCONFIRMED` with `opId` so caller never blind-retries!
   */
  private async recoverLostSpawn(
    opId: string,
    originalMessage: string,
  ): Promise<WorkspaceRpcResponse> {
    if (!this.deps.lookupOpStatus) {
      throw new McpTaskProtocolError(
        -32603,
        `${originalMessage}. Spawn outcome is UNCONFIRMED (opId=${opId}): verify via workspace_task_query(action="list") before retrying.`,
      );
    }
    try {
      const st = await this.deps.lookupOpStatus(opId, new AbortController().signal);
      if (st.ok === false) {
        throw new McpTaskProtocolError(
          -32603,
          `${originalMessage}. Spawn outcome is UNCONFIRMED (opId=${opId}): recovery status check failed (${String(st.errorMessage ?? st.errorCode ?? "error")}). Check workspace_op_status or workspace_task_query(action="list") before retrying.`,
        );
      }
      if (st.status === "committed" && st.response && typeof st.response === "object") {
        return st.response as WorkspaceRpcResponse;
      }
      if (st.status === "in_flight" || st.status === "unconfirmed") {
        throw new McpTaskProtocolError(
          -32603,
          `${originalMessage}. Spawn outcome is UNCONFIRMED (opId=${opId}, status=${st.status}): the background command may have already started on the client. Check workspace_op_status or workspace_task_query(action="list") before retrying.`,
        );
      }
      // Explicitly `not_found`: spawn was never dispatched/committed.
      throw new McpTaskProtocolError(-32603, originalMessage);
    } catch (err: unknown) {
      if (err instanceof McpTaskProtocolError) throw err;
      throw new McpTaskProtocolError(
        -32603,
        `${originalMessage}. Spawn outcome is UNCONFIRMED (opId=${opId}): recovery lookup error (${err instanceof Error ? err.message : String(err)}). Check workspace_op_status or workspace_task_query(action="list") before retrying.`,
      );
    }
  }

  async createExecTask(input: {
    args: Record<string, unknown>;
    opId: string;
    nativeThreadId?: string;
    taskMeta?: Record<string, unknown>;
    emitNotifications: boolean;
    signal: AbortSignal;
  }): Promise<McpTaskSnapshot> {
    this.pruneExpired();
    if (!this.deps.leaseTaskStore) {
      if (this.activeWorkingCount() >= this.maxActiveTasks) {
        throw new McpTaskProtocolError(
          -32000,
          `Too many active MCP tasks (limit ${this.maxActiveTasks}); wait for or cancel an existing task first.`,
        );
      }
      if (
        this.retainedTerminalCount() + this.activeWorkingCount() >=
        this.maxRetainedTerminalTasks
      ) {
        throw new McpTaskProtocolError(
          -32000,
          `Retained terminal MCP task capacity reached (limit ${this.maxRetainedTerminalTasks}); wait for completed task TTL expiry before starting new tasks.`,
        );
      }
    }

    this.reservedSpawns += 1;
    try {
      const now = this.nowMs();
      const rawTimeout =
        typeof input.args.timeoutMs === "number" ? input.args.timeoutMs : undefined;
      const ttlMs = clampTaskTtl(input.taskMeta?.ttl, rawTimeout);
      const maxOutputBytes = pageBytes("exec", input.args.maxOutputBytes);
      const commandSummary = summarizeCommand(input.args);

      let rpcRes: WorkspaceRpcResponse;
      try {
        rpcRes = await this.deps.invokeRpc(
          "workspace_exec",
          { ...input.args, background: true },
          input.opId,
          {
            ...(input.nativeThreadId ? { nativeThreadId: input.nativeThreadId } : {}),
            requireSilentTaskTracking: true,
            mcpTaskMeta: {
              commandSummary,
              maxOutputBytes,
              ttlMs,
              createdAtMs: now,
            },
          },
          input.signal,
        );
      } catch (spawnErr: unknown) {
        if (input.signal.aborted) {
          throw spawnErr;
        }
        rpcRes = await this.recoverLostSpawn(
          input.opId,
          spawnErr instanceof Error ? spawnErr.message : String(spawnErr),
        );
      }

      if (!rpcRes.ok && rpcRes.errorCode === "CAPACITY_EXCEEDED") {
        throw new McpTaskProtocolError(
          -32000,
          rpcRes.errorMessage ?? "Lease MCP task capacity exceeded",
        );
      }

      if (!rpcRes.ok && !input.signal.aborted && isRecoverableSpawnFailure(rpcRes)) {
        rpcRes = await this.recoverLostSpawn(
          input.opId,
          rpcRes.errorMessage ??
            `Failed to start remote command (${rpcRes.errorCode ?? "INTERNAL_ERROR"})`,
        );
      }

      const resObj =
        rpcRes.ok &&
        rpcRes.result &&
        typeof rpcRes.result === "object" &&
        !Array.isArray(rpcRes.result)
          ? (rpcRes.result as Record<string, unknown>)
          : null;
      const clientTaskId =
        typeof resObj?.taskId === "string" && resObj.taskId ? resObj.taskId : null;
      if (!rpcRes.ok || !clientTaskId) {
        throw new McpTaskProtocolError(
          -32603,
          rpcRes.errorMessage ??
            `Failed to start remote command (${rpcRes.errorCode ?? "INTERNAL_ERROR"})`,
        );
      }

      // Ensure registered on lease store (idempotent no-op when Host already auto-promoted the reserved spawn!).
      // P1-R3-02: Fail explicitly if registration fails — never silently treat transport error as `{ ok: true }`!
      let registeredAuthoritative: LeaseMcpTaskRecordLike | null = null;
      if (this.deps.leaseTaskStore) {
        const reg = await this.deps.leaseTaskStore.register({
          taskId: clientTaskId,
          opId: input.opId,
          ...(input.nativeThreadId ? { nativeThreadId: input.nativeThreadId } : {}),
          commandSummary,
          maxOutputBytes,
          createdAtMs: now,
          ttlMs,
          statusMessage: `Running: ${commandSummary}`,
        });
        if (!reg.ok) {
          if (reg.errorCode === "CAPACITY_EXCEEDED") {
            throw new McpTaskProtocolError(
              -32000,
              reg.errorMessage ?? "Lease MCP task capacity exceeded",
            );
          }
          throw new McpTaskProtocolError(
            -32603,
            `Background task ${clientTaskId} started on client (opId=${input.opId}) but lease registration failed: ${reg.errorMessage ?? "store unavailable"}`,
          );
        }
        registeredAuthoritative = reg.task;
      }

      const execStatus = typeof resObj?.status === "string" ? resObj.status : "running";
      const alreadyTerminal = !isActiveTaskStatus(execStatus);
      let pendingFastResult: TrackedMcpTask["pendingFastResult"] = null;
      if (alreadyTerminal) {
        const exitCode = typeof resObj?.exitCode === "number" ? resObj.exitCode : null;
        const rawOut = typeof resObj?.output === "string" ? resObj.output : "";
        const errMsg = executionFailure(resObj, rawOut, commandSummary);
        if (errMsg) {
          pendingFastResult = {
            status: "failed",
            statusMessage: errMsg,
            result: this.deps.formatToolResponse({
              ...rpcRes,
              ok: false,
              errorCode: "INTERNAL_ERROR",
              errorMessage: errMsg,
            }),
            errorPayload: { code: -32603, message: errMsg },
          };
        } else if (execStatus === "orphaned") {
          const errMsg = `Process identity could not be verified (orphaned): ${commandSummary}`;
          pendingFastResult = {
            status: "failed",
            statusMessage: errMsg,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    errorCode: "PROCESS_IDENTITY_UNVERIFIED",
                    errorMessage: errMsg,
                    taskId: clientTaskId,
                    status: "orphaned",
                  }),
                },
              ],
            },
            errorPayload: { code: -32603, message: errMsg },
          };
        } else if (execStatus === "cancelled") {
          pendingFastResult = {
            status: "cancelled",
            statusMessage: `Task cancelled: ${commandSummary}`,
            result: this.deps.formatToolResponse(rpcRes),
            errorPayload: null,
          };
        } else {
          pendingFastResult = {
            status: "completed",
            statusMessage:
              execStatus === "timed_out"
                ? `Timed out and stopped (exit ${exitCode ?? "unknown"}): ${commandSummary}`
                : exitCode === 0
                  ? `Completed (exit 0): ${commandSummary}`
                  : `Finished (${execStatus}, exit ${exitCode ?? "unknown"}): ${commandSummary}`,
            result: this.deps.formatToolResponse(rpcRes),
            errorPayload: null,
          };
        }
      }

      // P1-R5-02: Reuse any task object already hydrated concurrently on this bridge so waiters are never orphaned!
      let task = this.tasks.get(clientTaskId);
      if (task) {
        task.emitNotifications = task.emitNotifications || input.emitNotifications;
        if (!task.nativeThreadId && input.nativeThreadId) {
          task.nativeThreadId = input.nativeThreadId;
        }
        if (registeredAuthoritative) {
          this.applyAuthoritativeRecord(task, registeredAuthoritative);
        }
        if (
          pendingFastResult &&
          !isTerminalTaskStatus(task.status) &&
          !task.logicalCancelled &&
          !task.cancelling &&
          !task.pendingFastResult
        ) {
          task.pendingFastResult = pendingFastResult;
        }
      } else {
        task = {
          taskId: clientTaskId,
          clientTaskId,
          opId: input.opId,
          nativeThreadId: input.nativeThreadId,
          commandSummary,
          maxOutputBytes,
          createdAtMs: now,
          ttlMs,
          emitNotifications: input.emitNotifications,
          status: "working",
          statusMessage:
            execStatus === "cancellation-failed"
              ? stopFailureMessage(resObj?.timedOut === true, commandSummary)
              : `Running: ${commandSummary}`,
          lastUpdatedAtMs: now,
          finishedAtMs: undefined,
          lastPolledAtMs: now,
          consecutiveTransientErrors: 0,
          firstTransientErrorAtMs: undefined,
          logicalCancelled: false,
          processStopConfirmed: undefined,
          result: null,
          errorPayload: null,
          terminalPublished: false,
          pollTimer: null,
          pollInFlight: null,
          cancelInFlight: null,
          cancelling: false,
          pendingFastResult,
          waiters: new Set(),
        };
        if (registeredAuthoritative) {
          this.applyAuthoritativeRecord(task, registeredAuthoritative);
        }
        this.tasks.set(clientTaskId, task);
      }

      if (!isTerminalTaskStatus(task.status) && !task.logicalCancelled && !task.cancelling) {
        if (task.pendingFastResult) {
          this.clearPollTimer(task);
          const scheduledTask = task;
          scheduledTask.pollTimer = setTimeout(() => {
            scheduledTask.pollTimer = null;
            void this.refreshWorkingTask(scheduledTask);
          }, 0);
          scheduledTask.pollTimer.unref?.();
        } else {
          this.scheduleNextPoll(task);
        }
      }
      return toV2025SnapshotFromFields(task, this.pollIntervalMs);
    } finally {
      this.reservedSpawns -= 1;
    }
  }

  async getTask(
    taskId: string,
    signal?: AbortSignal,
  ): Promise<{
    snapshot: McpTaskSnapshot;
    v2026: McpV2026GetTaskResult;
  } | null> {
    this.pruneExpired();
    const cached = this.tasks.has(taskId);
    const task = await this.getOrRehydrateTask(taskId, signal);
    if (!task) return null;
    if (
      cached &&
      !isTerminalTaskStatus(task.status) &&
      !task.cancelling &&
      (task.pendingFastResult !== null ||
        this.deps.leaseTaskStore !== undefined ||
        this.nowMs() - task.lastPolledAtMs >= 400)
    ) {
      await this.refreshWorkingTask(task, { throwOnTransportError: true, signal });
      if (signal?.aborted || this.tasks.get(taskId) !== task) return null;
    }
    const snap = toV2025SnapshotFromFields(task, this.pollIntervalMs);
    const v2026: McpV2026GetTaskResult = {
      resultType: "complete",
      taskId: snap.taskId,
      status: snap.status,
      ...(snap.processStopConfirmed !== undefined
        ? { processStopConfirmed: snap.processStopConfirmed }
        : {}),
      ...(snap.statusMessage ? { statusMessage: snap.statusMessage } : {}),
      createdAt: snap.createdAt,
      lastUpdatedAt: snap.lastUpdatedAt,
      ttlMs: snap.ttl,
      ...(snap.pollInterval !== undefined ? { pollIntervalMs: snap.pollInterval } : {}),
      ...(snap.status === "completed" && task.result ? { result: task.result } : {}),
      ...(snap.status === "failed"
        ? {
            error: task.errorPayload ?? {
              code: -32603,
              message: snap.statusMessage ?? "Task failed",
            },
          }
        : {}),
    };
    return { snapshot: snap, v2026 };
  }

  listTasks(): { tasks: McpTaskSnapshot[] } {
    this.pruneExpired();
    return {
      tasks: [...this.tasks.values()].map((t) => toV2025SnapshotFromFields(t, this.pollIntervalMs)),
    };
  }

  /**
   * P2-R3-04 + P1-R3-04: Queries lightweight summaries from Host lease store without pulling 256 KiB results!
   */
  async listTasksAsync(signal?: AbortSignal): Promise<{ tasks: McpTaskSnapshot[] }> {
    this.pruneExpired();
    if (this.deps.leaseTaskStore && !this.closed) {
      const summaries = await this.deps.leaseTaskStore.list(signal);
      if (signal?.aborted || this.closed) {
        return { tasks: [] };
      }
      return {
        tasks: summaries.map((s) => toV2025SnapshotFromFields(s, this.pollIntervalMs)),
      };
    }
    return this.listTasks();
  }

  async getTaskResult(taskId: string, signal: AbortSignal): Promise<McpToolCallResult | null> {
    this.pruneExpired();
    const cached = this.tasks.has(taskId);
    const task = await this.getOrRehydrateTask(taskId, signal);
    if (!task) return null;
    if (task.result && isTerminalTaskStatus(task.status)) return task.result;

    if (signal.aborted || this.closed) {
      throw new Error("tasks/result request cancelled");
    }

    if (cached) await this.refreshWorkingTask(task, { throwOnTransportError: true, signal });
    if (this.tasks.get(taskId) !== task) return null;
    if (task.result && isTerminalTaskStatus(task.status)) return task.result;
    if (signal.aborted || this.closed) {
      throw new Error("tasks/result request cancelled");
    }

    return new Promise<McpToolCallResult>((resolve, reject) => {
      if (this.closed || this.tasks.get(taskId) !== task) {
        reject(new Error("MCP bridge closed"));
        return;
      }
      if (task.result && isTerminalTaskStatus(task.status)) {
        resolve(task.result);
        return;
      }
      const waiter = {
        resolve: (res: McpToolCallResult) => {
          signal.removeEventListener("abort", onAbort);
          resolve(res);
        },
        reject: (err: Error) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      };
      const onAbort = () => {
        task.waiters.delete(waiter);
        reject(new Error("tasks/result request cancelled"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      task.waiters.add(waiter);
      // Ensure observer poll loop is armed while a waiter is blocked!
      this.scheduleNextPoll(task);
    });
  }

  async cancelTask(taskId: string, signal: AbortSignal): Promise<McpTaskSnapshot | null> {
    this.pruneExpired();

    // P1-R3-03: Delegate cancellation to Host lease-wide single-flight arbitrator when available!
    if (this.deps.leaseTaskStore?.cancel) {
      const outcome = await this.deps.leaseTaskStore.cancel(taskId, signal);
      if (signal.aborted || this.closed) return null;
      if (!outcome.ok) {
        if (outcome.errorCode === "NOT_FOUND") return null;
        if (outcome.errorCode === "ALREADY_TERMINAL") {
          if (outcome.task) {
            const local = this.tasks.get(taskId);
            if (local) this.applyAuthoritativeRecord(local, outcome.task);
          }
          throw new McpTaskProtocolError(
            -32602,
            outcome.errorMessage ?? `Cannot cancel task ${taskId}: already in terminal status`,
          );
        }
        throw new McpTaskProtocolError(
          -32603,
          outcome.errorMessage ?? `Failed to cancel task ${taskId}`,
        );
      }
      const local = this.tasks.get(taskId);
      if (local) {
        this.applyAuthoritativeRecord(local, outcome.task);
      } else {
        this.tasks.set(taskId, this.hydrateFromLeaseRecord(outcome.task));
      }
      return toV2025SnapshotFromFields(outcome.task, this.pollIntervalMs);
    }

    const task = await this.getOrRehydrateTask(taskId, signal);
    if (!task) return null;
    if (task.cancelInFlight) {
      return task.cancelInFlight;
    }
    if (isTerminalTaskStatus(task.status)) {
      throw new McpTaskProtocolError(
        -32602,
        `Cannot cancel task ${taskId}: already in terminal status "${task.status}"`,
      );
    }

    task.cancelling = true;
    this.clearPollTimer(task);
    task.pendingFastResult = null;

    const cancelPromise = (async (): Promise<McpTaskSnapshot> => {
      try {
        if (task.pollInFlight) {
          await task.pollInFlight.promise.catch(() => undefined);
        }
        if (isTerminalTaskStatus(task.status)) {
          throw new McpTaskProtocolError(
            -32602,
            `Cannot cancel task ${taskId}: already in terminal status "${task.status}"`,
          );
        }

        let killConfirmed = false;
        let killDetail = "";
        try {
          const killRes = await this.deps.invokeRpc(
            "workspace_task_control",
            { action: "kill", taskId: task.clientTaskId },
            this.nextInternalOpId("mcptask_kill"),
            task.nativeThreadId ? { nativeThreadId: task.nativeThreadId } : {},
            signal,
          );
          const kr =
            killRes.ok &&
            killRes.result &&
            typeof killRes.result === "object" &&
            !Array.isArray(killRes.result)
              ? (killRes.result as Record<string, unknown>)
              : null;
          const clientStatus = typeof kr?.status === "string" ? kr.status : "";
          if (
            killRes.ok &&
            (clientStatus === "cancelled" ||
              clientStatus === "timed_out" ||
              clientStatus === "completed" ||
              clientStatus === "failed")
          ) {
            killConfirmed = true;
          } else {
            killDetail =
              killRes.errorMessage ??
              (clientStatus ? `client task status is "${clientStatus}"` : "kill not confirmed");
          }
        } catch (err: unknown) {
          killDetail = err instanceof Error ? err.message : String(err);
        }

        const statusMsg = killConfirmed
          ? `Task cancelled and client process stopped (${task.commandSummary})`
          : `Task cancelled logically; client process stop was NOT confirmed (${killDetail || "unknown error"})`;

        const committed = await this.settleTask(
          task,
          "cancelled",
          statusMsg,
          {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  errorCode: "EXEC_CANCELLED",
                  errorMessage: statusMsg,
                  taskId,
                  processStopConfirmed: killConfirmed,
                }),
              },
            ],
          },
          null,
          { logicalCancelled: true, processStopConfirmed: killConfirmed },
        );
        if (!committed) {
          task.cancelling = false;
          throw new McpTaskProtocolError(
            -32603,
            `Failed to persist cancellation for task ${taskId} to lease store`,
          );
        }
        return toV2025SnapshotFromFields(task, this.pollIntervalMs);
      } finally {
        task.cancelInFlight = null;
      }
    })();

    task.cancelInFlight = cancelPromise;
    return cancelPromise;
  }

  close(): void {
    this.closed = true;
    for (const [opId, ctrl] of this.activePollOps) {
      ctrl.abort(new Error("MCP bridge closed"));
      this.deps.notifyCancelOp?.(opId, "MCP bridge closed");
    }
    this.activePollOps.clear();
    for (const entry of this.rehydrateInFlight.values()) {
      entry.ctrl.abort(new Error("MCP bridge closed"));
    }
    this.rehydrateInFlight.clear();
    for (const task of this.tasks.values()) {
      task.pollInFlight?.ctrl.abort();
      this.clearPollTimer(task);
      const waiters = [...task.waiters];
      task.waiters.clear();
      for (const w of waiters) {
        w.reject(new Error("MCP bridge closed"));
      }
    }
  }
}
