import type { WorkspaceRpcResponse } from "../protocol/types.ts";
import type {
  McpTaskErrorPayload,
  McpTaskStatus,
  McpToolCallResult,
  LeaseMcpTaskSummaryLike,
} from "../protocol/mcpResult.ts";

export interface LeaseMcpTaskRecord {
  readonly taskId: string;
  readonly opId: string;
  readonly leaseId: string;
  readonly nativeThreadId?: string;
  readonly commandSummary: string;
  readonly maxOutputBytes: number;
  readonly createdAtMs: number;
  readonly ttlMs: number;
  status: McpTaskStatus;
  statusMessage?: string;
  lastUpdatedAtMs: number;
  finishedAtMs?: number;
  consecutiveTransientErrors: number;
  firstTransientErrorAtMs?: number;
  pollPausedAtMs?: number;
  logicalCancelled: boolean;
  processStopConfirmed?: boolean;
  result: McpToolCallResult | null;
  errorPayload: McpTaskErrorPayload | null;
}

/** Lightweight task summary for list queries (omits large `result` payloads, P2-R3-04). */
export type LeaseMcpTaskSummary = LeaseMcpTaskSummaryLike;

export interface LeaseMcpSpawnMeta {
  readonly nativeThreadId?: string;
  readonly commandSummary: string;
  readonly maxOutputBytes: number;
  readonly createdAtMs: number;
  readonly ttlMs: number;
}

export interface LeaseExecSpawnRecord {
  readonly rpcId: string;
  readonly opId: string;
  readonly leaseId: string;
  readonly deviceId: string;
  readonly argsHash: string;
  readonly mcpTaskMeta?: LeaseMcpSpawnMeta;
  readonly ts: number;
}

export interface LeaseCommittedExecSpawn {
  readonly opId: string;
  readonly argsHash: string;
  readonly response: WorkspaceRpcResponse;
  readonly taskId?: string;
  readonly ts: number;
}

export type LeaseMcpCancelOutcome =
  | { readonly ok: true; readonly task: LeaseMcpTaskRecord }
  | {
      readonly ok: false;
      readonly errorCode: "NOT_FOUND" | "ALREADY_TERMINAL";
      readonly errorMessage: string;
      readonly task?: LeaseMcpTaskRecord;
    };

const MIN_POST_COMPLETION_RETENTION_MS = 3_600_000;
const EXEC_SPAWN_OUTCOME_TTL_MS = 10 * 60_000;
const EXEC_SPAWN_OUTCOME_MAX = 256;
const DEFAULT_MAX_ACTIVE_TASKS = 32;
const DEFAULT_MAX_RETAINED_TERMINAL_TASKS = 256;
const MAX_TRANSIENT_POLL_ERRORS = 15;
const MAX_TRANSIENT_POLL_WINDOW_MS = 5 * 60_000;

function isTerminalStatus(status: McpTaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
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

function toTaskSummary(rec: LeaseMcpTaskRecord): LeaseMcpTaskSummary {
  return {
    taskId: rec.taskId,
    opId: rec.opId,
    leaseId: rec.leaseId,
    ...(rec.nativeThreadId ? { nativeThreadId: rec.nativeThreadId } : {}),
    commandSummary: rec.commandSummary,
    maxOutputBytes: rec.maxOutputBytes,
    createdAtMs: rec.createdAtMs,
    ttlMs: rec.ttlMs,
    status: rec.status,
    ...(rec.statusMessage ? { statusMessage: rec.statusMessage } : {}),
    lastUpdatedAtMs: rec.lastUpdatedAtMs,
    ...(rec.finishedAtMs !== undefined ? { finishedAtMs: rec.finishedAtMs } : {}),
    logicalCancelled: rec.logicalCancelled,
    ...(rec.processStopConfirmed !== undefined
      ? { processStopConfirmed: rec.processStopConfirmed }
      : {}),
  };
}

function cancellationDetails(rec: LeaseMcpTaskRecord, confirmed: boolean, detail: string) {
  const statusMessage = confirmed
    ? `Task cancelled and client process stopped (${rec.commandSummary})`
    : `Task cancelled logically; client process stop was NOT confirmed (${detail || "unknown error"})`;
  const result: McpToolCallResult = {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          errorCode: "EXEC_CANCELLED",
          errorMessage: statusMessage,
          taskId: rec.taskId,
          processStopConfirmed: confirmed,
        }),
      },
    ],
  };
  return { statusMessage, processStopConfirmed: confirmed, result };
}

/** Lease-scoped MCP task coordination shared by all stdio bridges, including after a bridge restart. */
export class LeaseMcpTaskStore {
  readonly leaseId: string;
  private readonly maxActiveTasks: number;
  private readonly maxRetainedTerminalTasks: number;
  private readonly tasks = new Map<string, LeaseMcpTaskRecord>();
  private readonly reservedSpawns = new Map<
    string,
    { readonly opId: string; readonly meta: LeaseMcpSpawnMeta; readonly ts: number }
  >();
  private readonly dispatchedExecSpawns = new Map<string, LeaseExecSpawnRecord>();
  private readonly committedExecSpawns = new Map<string, LeaseCommittedExecSpawn>();
  private readonly cancelInFlight = new Map<string, Promise<LeaseMcpCancelOutcome>>();
  private readonly pendingProcessStops = new Map<
    string,
    {
      generation?: number;
      retryAtMs: number;
      delayMs: number;
    }
  >();
  private readonly taskPollInFlight = new Map<string, Promise<void>>();
  private pollTimer: NodeJS.Timeout | null = null;
  private pollInFlight: Promise<void> | null = null;
  private lastPollAtMs = 0;
  private closed = false;

  constructor(
    leaseId: string,
    opts?: { maxActiveTasks?: number; maxRetainedTerminalTasks?: number },
  ) {
    this.leaseId = leaseId;
    this.maxActiveTasks = Math.max(1, opts?.maxActiveTasks ?? DEFAULT_MAX_ACTIVE_TASKS);
    this.maxRetainedTerminalTasks = Math.max(
      1,
      opts?.maxRetainedTerminalTasks ?? DEFAULT_MAX_RETAINED_TERMINAL_TASKS,
    );
  }

  private isExpired(rec: LeaseMcpTaskRecord, nowMs: number): boolean {
    if (!isTerminalStatus(rec.status)) return false;
    const retainUntil = Math.max(
      rec.createdAtMs + rec.ttlMs,
      (rec.finishedAtMs ?? rec.lastUpdatedAtMs) + MIN_POST_COMPLETION_RETENTION_MS,
    );
    return nowMs > retainUntil;
  }

  pruneExpired(nowMs = Date.now()): void {
    for (const [id, rec] of this.tasks) {
      if (!this.pendingProcessStops.has(id) && this.isExpired(rec, nowMs)) {
        this.tasks.delete(id);
      }
    }
    const spawnCutoff = nowMs - EXEC_SPAWN_OUTCOME_TTL_MS;
    for (const [opId, rec] of this.reservedSpawns) {
      if (rec.ts < spawnCutoff) {
        this.reservedSpawns.delete(opId);
      }
    }
    for (const [rpcId, rec] of this.dispatchedExecSpawns) {
      if (rec.ts < spawnCutoff) {
        this.dispatchedExecSpawns.delete(rpcId);
      }
    }
    for (const [opId, rec] of this.committedExecSpawns) {
      if (rec.ts < spawnCutoff) {
        this.committedExecSpawns.delete(opId);
      }
    }
    while (this.committedExecSpawns.size > EXEC_SPAWN_OUTCOME_MAX) {
      const oldestKey = this.committedExecSpawns.keys().next().value;
      if (!oldestKey) break;
      this.committedExecSpawns.delete(oldestKey);
    }
    while (this.dispatchedExecSpawns.size > EXEC_SPAWN_OUTCOME_MAX) {
      const oldestKey = this.dispatchedExecSpawns.keys().next().value;
      if (!oldestKey) break;
      this.dispatchedExecSpawns.delete(oldestKey);
    }
  }

  private countBuckets(excludeOpId?: string): { active: number; terminal: number } {
    let active = 0;
    let terminal = 0;
    for (const rec of this.tasks.values()) {
      if (isTerminalStatus(rec.status)) terminal += 1;
      else active += 1;
    }
    for (const opId of this.reservedSpawns.keys()) {
      if (opId !== excludeOpId) active += 1;
    }
    return { active, terminal };
  }

  checkCapacity(
    nowMs = Date.now(),
    excludeOpId?: string,
  ): { ok: true } | { ok: false; reason: string } {
    this.pruneExpired(nowMs);
    const { active, terminal } = this.countBuckets(excludeOpId);
    if (active >= this.maxActiveTasks) {
      return {
        ok: false,
        reason: `Too many active MCP tasks (limit ${this.maxActiveTasks}); wait for or cancel an existing task first.`,
      };
    }
    if (terminal + active >= this.maxRetainedTerminalTasks) {
      return {
        ok: false,
        reason: `Retained terminal MCP task capacity reached (limit ${this.maxRetainedTerminalTasks}); wait for completed task TTL expiry before starting new tasks.`,
      };
    }
    return { ok: true };
  }

  /**
   * P1-R3-01: Atomically reserves a lease capacity slot BEFORE dispatching `workspace_exec` to client!
   */
  reserveSpawnSlot(
    opId: string,
    meta: LeaseMcpSpawnMeta,
    nowMs = Date.now(),
  ): { ok: true } | { ok: false; reason: string } {
    const cap = this.checkCapacity(nowMs, opId);
    if (!cap.ok) return cap;
    this.reservedSpawns.set(opId, { opId, meta, ts: nowMs });
    return { ok: true };
  }

  releaseSpawnSlot(opId: string): void {
    this.reservedSpawns.delete(opId);
  }

  isActiveCapacityFull(nowMs = Date.now()): boolean {
    this.pruneExpired(nowMs);
    const { active } = this.countBuckets();
    return active >= this.maxActiveTasks;
  }

  hasWorkingTasks(): boolean {
    for (const rec of this.tasks.values()) {
      if (!isTerminalStatus(rec.status)) return true;
    }
    return false;
  }

  hasReservedSpawns(nowMs = Date.now()): boolean {
    this.pruneExpired(nowMs);
    return this.reservedSpawns.size > 0;
  }

  hasWorkingOrReservedTasks(nowMs = Date.now()): boolean {
    return this.needsPoll() || this.hasReservedSpawns(nowMs);
  }

  private needsPoll(): boolean {
    return this.hasWorkingTasks() || this.hasPendingStops();
  }

  hasPendingStops(): boolean {
    return this.pendingProcessStops.size > 0;
  }

  async reconcileProcessStops(
    generation: number,
    runKill: (taskId: string) => Promise<{ confirmed: boolean; detail?: string }>,
  ): Promise<void> {
    await Promise.all(
      [...this.pendingProcessStops].map(([taskId, pending]) => {
        if (pending.generation === generation && Date.now() < pending.retryAtMs) return;
        return this.retryProcessStop(taskId, () => runKill(taskId), generation);
      }),
    );
  }

  private retryProcessStop(
    taskId: string,
    kill: () => Promise<{ confirmed: boolean; detail?: string }>,
    generation?: number,
  ): Promise<void> {
    return this.runTaskPoll(taskId, async () => {
      const pending = this.pendingProcessStops.get(taskId);
      if (!pending) return;
      let outcome;
      try {
        outcome = await kill();
      } catch (error) {
        outcome = {
          confirmed: false,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
      if (this.closed || this.pendingProcessStops.get(taskId) !== pending) return;
      const { confirmed, detail } = outcome;
      if (confirmed) {
        this.pendingProcessStops.delete(taskId);
      } else {
        if (generation !== undefined && generation !== pending.generation) {
          pending.generation = generation;
          pending.delayMs = 0;
        }
        pending.delayMs = Math.min(30_000, Math.max(1000, pending.delayMs * 2));
        pending.retryAtMs = Date.now() + pending.delayMs;
      }
      const rec = this.tasks.get(taskId);
      if (rec?.status === "cancelled") {
        const details = cancellationDetails(rec, confirmed, detail ?? "");
        if (details.statusMessage !== rec.statusMessage || confirmed) {
          Object.assign(rec, details, {
            result: attachRelatedTaskMeta(details.result, taskId),
            lastUpdatedAtMs: Math.max(Date.now(), rec.lastUpdatedAtMs + 1),
          });
        }
      }
      if (!this.needsPoll()) this.stopPoller();
    });
  }

  /** P1-R4-01: Per-task single-flight poll guard shared across get, list, capacity checks, and background timer. */
  runTaskPoll(taskId: string, pollFn: () => Promise<void>): Promise<void> {
    if (this.closed) return Promise.resolve();
    const existing = this.taskPollInFlight.get(taskId);
    if (existing) return existing;
    // Install the guard before invoking any callback, including a synchronous
    // throw or a transport that immediately calls back into the store.
    const promise = Promise.resolve()
      .then(() => {
        if (!this.closed) return pollFn();
      })
      .finally(() => {
        if (this.taskPollInFlight.get(taskId) === promise) this.taskPollInFlight.delete(taskId);
      });
    this.taskPollInFlight.set(taskId, promise);
    return promise;
  }

  recordStatusPollSuccess(taskId: string, nowMs = Date.now()): void {
    const rec = this.tasks.get(taskId);
    if (!rec || isTerminalStatus(rec.status) || rec.logicalCancelled) return;
    rec.consecutiveTransientErrors = 0;
    delete rec.firstTransientErrorAtMs;
    delete rec.pollPausedAtMs;
    rec.lastUpdatedAtMs = nowMs;
  }

  /** P1-R4-02: Host-side transient status poll budget (15 consecutive errors or 5 minutes continuous outage). */
  recordStatusPollTransientError(
    taskId: string,
    code: string,
    message: string,
    nowMs = Date.now(),
  ): { exhausted: boolean; task: LeaseMcpTaskRecord | null } {
    const rec = this.tasks.get(taskId);
    if (!rec || isTerminalStatus(rec.status) || rec.logicalCancelled) {
      return { exhausted: false, task: rec ?? null };
    }
    // The lease lifecycle owns disconnect expiry. Neither retries nor elapsed
    // time while waiting for its live binding count as task failures.
    if (code === "CLIENT_DISCONNECTED") {
      rec.pollPausedAtMs ??= nowMs;
      return { exhausted: false, task: rec };
    }
    if (rec.pollPausedAtMs !== undefined) {
      if (rec.firstTransientErrorAtMs !== undefined) {
        rec.firstTransientErrorAtMs += Math.max(0, nowMs - rec.pollPausedAtMs);
      }
      delete rec.pollPausedAtMs;
    }
    rec.consecutiveTransientErrors += 1;
    if (rec.firstTransientErrorAtMs === undefined) {
      rec.firstTransientErrorAtMs = nowMs;
    }
    const elapsedMs = Math.max(0, nowMs - rec.firstTransientErrorAtMs);
    if (
      rec.consecutiveTransientErrors >= MAX_TRANSIENT_POLL_ERRORS ||
      elapsedMs >= MAX_TRANSIENT_POLL_WINDOW_MS
    ) {
      const errMsg = `Task tracking lost after ${rec.consecutiveTransientErrors} consecutive errors (${Math.round(elapsedMs / 1000)}s); client process state is unconfirmed (${rec.commandSummary}): ${message}`;
      const updated = this.updateTask(taskId, {
        status: "failed",
        statusMessage: errMsg,
        lastUpdatedAtMs: nowMs,
        finishedAtMs: nowMs,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                errorCode: "TASK_TRACKING_LOST",
                lastErrorCode: code,
                errorMessage: errMsg,
                taskId: rec.taskId,
                processStateUnconfirmed: true,
                consecutiveTransientErrors: rec.consecutiveTransientErrors,
                elapsedMs,
              }),
            },
          ],
        },
        errorPayload: { code: -32603, message: errMsg },
      });
      return { exhausted: true, task: updated };
    }
    rec.lastUpdatedAtMs = nowMs;
    return { exhausted: false, task: rec };
  }

  listWorkingTasks(): LeaseMcpTaskRecord[] {
    const out: LeaseMcpTaskRecord[] = [];
    for (const rec of this.tasks.values()) {
      if (!isTerminalStatus(rec.status) && !this.cancelInFlight.has(rec.taskId)) {
        out.push(rec);
      }
    }
    return out;
  }

  isCancelling(taskId: string): boolean {
    return this.cancelInFlight.has(taskId);
  }

  registerTask(input: {
    taskId: string;
    opId: string;
    nativeThreadId?: string;
    commandSummary: string;
    maxOutputBytes: number;
    createdAtMs: number;
    ttlMs: number;
    statusMessage?: string;
  }): LeaseMcpTaskRecord {
    this.pruneExpired(input.createdAtMs);
    this.reservedSpawns.delete(input.opId);
    const existing = this.tasks.get(input.taskId);
    if (existing) {
      return existing;
    }
    const rec: LeaseMcpTaskRecord = {
      taskId: input.taskId,
      opId: input.opId,
      leaseId: this.leaseId,
      ...(input.nativeThreadId ? { nativeThreadId: input.nativeThreadId } : {}),
      commandSummary: input.commandSummary,
      maxOutputBytes: input.maxOutputBytes,
      createdAtMs: input.createdAtMs,
      ttlMs: input.ttlMs,
      status: "working",
      ...(input.statusMessage ? { statusMessage: input.statusMessage } : {}),
      lastUpdatedAtMs: input.createdAtMs,
      consecutiveTransientErrors: 0,
      logicalCancelled: false,
      result: null,
      errorPayload: null,
    };
    this.tasks.set(input.taskId, rec);
    return rec;
  }

  updateTask(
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
  ): LeaseMcpTaskRecord | null {
    const rec = this.tasks.get(taskId);
    if (!rec) return null;
    // Enforce irreversible terminal state (MCP Tasks spec): once terminal or logically cancelled,
    // never transition back to working or overwrite terminal outcome — return the authoritative record!
    if (isTerminalStatus(rec.status) || rec.logicalCancelled) {
      return rec;
    }
    if (patch.status !== undefined) {
      rec.status = patch.status;
    }
    if (patch.statusMessage !== undefined) {
      rec.statusMessage = patch.statusMessage;
    }
    if (patch.lastUpdatedAtMs !== undefined) {
      rec.lastUpdatedAtMs = patch.lastUpdatedAtMs;
    }
    if (patch.finishedAtMs !== undefined) {
      rec.finishedAtMs = patch.finishedAtMs;
    }
    if (patch.logicalCancelled === true || rec.status === "cancelled") {
      rec.logicalCancelled = true;
    }
    if (patch.processStopConfirmed !== undefined) {
      rec.processStopConfirmed = patch.processStopConfirmed;
    }
    if (patch.result !== undefined) {
      rec.result = patch.result ? attachRelatedTaskMeta(patch.result, rec.taskId) : null;
    }
    if (patch.errorPayload !== undefined) {
      rec.errorPayload = patch.errorPayload;
    }
    if (!this.needsPoll()) {
      this.stopPoller();
    }
    return rec;
  }

  /**
   * P1-R3-03: Single-flight lease-wide cancellation arbitration.
   * Ensures concurrent bridges calling `tasks/cancel` on the same task issue ONE `kill` RPC
   * and converge onto one irreversible `cancelled` authoritative record!
   */
  cancelTask(
    taskId: string,
    runKill: (rec: LeaseMcpTaskRecord) => Promise<{ confirmed: boolean; detail: string }>,
  ): Promise<LeaseMcpCancelOutcome> {
    this.pruneExpired();
    const existingInFlight = this.cancelInFlight.get(taskId);
    if (existingInFlight) {
      return existingInFlight;
    }
    const rec = this.tasks.get(taskId);
    if (!rec) {
      return Promise.resolve({
        ok: false,
        errorCode: "NOT_FOUND",
        errorMessage: `Unknown taskId: ${taskId}`,
      });
    }
    if (this.pendingProcessStops.has(taskId)) {
      return this.retryProcessStop(taskId, () => runKill(rec)).then(() => ({
        ok: true,
        task: rec,
      }));
    }
    if (isTerminalStatus(rec.status) || rec.logicalCancelled) {
      return Promise.resolve({
        ok: false,
        errorCode: "ALREADY_TERMINAL",
        errorMessage: `Cannot cancel task ${taskId}: already in terminal status "${rec.status}"`,
        task: rec,
      });
    }

    const promise = (async (): Promise<LeaseMcpCancelOutcome> => {
      try {
        let confirmed = false;
        let detail = "";
        try {
          const outcome = await runKill(rec);
          confirmed = outcome.confirmed;
          detail = outcome.detail;
        } catch (err: unknown) {
          detail = err instanceof Error ? err.message : String(err);
        }

        // Re-check if already settled while waiting for kill
        if (isTerminalStatus(rec.status) && !rec.logicalCancelled) {
          return {
            ok: false,
            errorCode: "ALREADY_TERMINAL",
            errorMessage: `Cannot cancel task ${taskId}: already in terminal status "${rec.status}"`,
            task: rec,
          };
        }

        const now = Date.now();
        if (!confirmed && !this.closed)
          this.pendingProcessStops.set(taskId, { retryAtMs: 0, delayMs: 0 });
        const updated =
          this.updateTask(taskId, {
            ...cancellationDetails(rec, confirmed, detail),
            status: "cancelled",
            logicalCancelled: true,
            lastUpdatedAtMs: now,
            finishedAtMs: now,
            errorPayload: null,
          }) ?? rec;
        return { ok: true, task: updated };
      } finally {
        this.cancelInFlight.delete(taskId);
      }
    })();

    this.cancelInFlight.set(taskId, promise);
    return promise;
  }

  getTask(taskId: string, nowMs = Date.now()): LeaseMcpTaskRecord | null {
    this.pruneExpired(nowMs);
    return this.tasks.get(taskId) ?? null;
  }

  listTasks(nowMs = Date.now()): LeaseMcpTaskRecord[] {
    this.pruneExpired(nowMs);
    return [...this.tasks.values()];
  }

  listTaskSummaries(nowMs = Date.now()): LeaseMcpTaskSummary[] {
    this.pruneExpired(nowMs);
    return [...this.tasks.values()].map(toTaskSummary);
  }

  recordExecSpawnDispatched(input: {
    rpcId: string;
    opId: string;
    deviceId: string;
    argsHash: string;
    mcpTaskMeta?: LeaseMcpSpawnMeta;
    ts?: number;
  }): void {
    const nowMs = input.ts ?? Date.now();
    this.dispatchedExecSpawns.set(input.rpcId, {
      rpcId: input.rpcId,
      opId: input.opId,
      leaseId: this.leaseId,
      deviceId: input.deviceId,
      argsHash: input.argsHash,
      ...(input.mcpTaskMeta ? { mcpTaskMeta: input.mcpTaskMeta } : {}),
      ts: nowMs,
    });
    this.pruneExpired(nowMs);
  }

  clearExecSpawnDispatched(rpcId: string): void {
    const meta = this.dispatchedExecSpawns.get(rpcId);
    this.dispatchedExecSpawns.delete(rpcId);
    if (meta) {
      this.reservedSpawns.delete(meta.opId);
    }
  }

  handleExecSpawnResponse(
    rpcId: string,
    deviceId: string,
    msg: WorkspaceRpcResponse,
    nowMs = Date.now(),
  ): { matched: boolean; registeredTask?: LeaseMcpTaskRecord } {
    const meta = this.dispatchedExecSpawns.get(rpcId);
    if (!meta) return { matched: false };
    this.dispatchedExecSpawns.delete(rpcId);
    if (meta.deviceId !== deviceId || msg.opId !== meta.opId) {
      return { matched: false };
    }
    const reserved = this.reservedSpawns.get(meta.opId);
    if (msg.ok === true) {
      const resObj =
        msg.result && typeof msg.result === "object" && !Array.isArray(msg.result)
          ? (msg.result as Record<string, unknown>)
          : null;
      const taskId =
        typeof resObj?.taskId === "string" && resObj.taskId ? resObj.taskId : undefined;
      this.committedExecSpawns.set(meta.opId, {
        opId: meta.opId,
        argsHash: meta.argsHash,
        response: msg,
        ...(taskId ? { taskId } : {}),
        ts: nowMs,
      });
      // P1-R3-01 + P1-R3-02: Atomically promote reserved MCP task spawn into authoritative lease record on Host!
      const taskMeta = meta.mcpTaskMeta ?? reserved?.meta;
      let registeredTask: LeaseMcpTaskRecord | undefined;
      if (taskId && taskMeta) {
        registeredTask = this.registerTask({
          taskId,
          opId: meta.opId,
          ...(taskMeta.nativeThreadId ? { nativeThreadId: taskMeta.nativeThreadId } : {}),
          commandSummary: taskMeta.commandSummary,
          maxOutputBytes: taskMeta.maxOutputBytes,
          createdAtMs: taskMeta.createdAtMs,
          ttlMs: taskMeta.ttlMs,
          statusMessage: `Running: ${taskMeta.commandSummary}`,
        });
      } else {
        this.reservedSpawns.delete(meta.opId);
      }
      this.pruneExpired(nowMs);
      return { matched: true, ...(registeredTask ? { registeredTask } : {}) };
    }
    // Definite failure returned by client (no process started) -> release reserved capacity slot!
    this.reservedSpawns.delete(meta.opId);
    return { matched: true };
  }

  getCommittedExecSpawn(opId: string, nowMs = Date.now()): LeaseCommittedExecSpawn | null {
    const rec = this.committedExecSpawns.get(opId);
    if (!rec) return null;
    if (nowMs - rec.ts >= EXEC_SPAWN_OUTCOME_TTL_MS) {
      this.committedExecSpawns.delete(opId);
      return null;
    }
    return rec;
  }

  hasUnconfirmedExecSpawn(opId: string, nowMs = Date.now()): boolean {
    this.pruneExpired(nowMs);
    for (const rec of this.dispatchedExecSpawns.values()) {
      if (rec.opId === opId) return true;
    }
    return false;
  }

  /** P1-R3-04: Single-flight lease-wide background poller so working tasks converge even when bridges disconnect. */
  ensurePoller(pollOnce: () => Promise<void>, intervalMs = 2_000): void {
    if (this.closed || !this.needsPoll()) {
      this.stopPoller();
      return;
    }
    if (this.pollTimer !== null) return;
    this.pollTimer = setTimeout(
      () => {
        this.pollTimer = null;
        void this.runPollerOnce(pollOnce).finally(() => {
          if (!this.closed && this.needsPoll()) {
            this.ensurePoller(pollOnce, intervalMs);
          }
        });
      },
      Math.max(200, intervalMs),
    );
    this.pollTimer.unref?.();
  }

  async runPollerOnce(pollOnce: () => Promise<void>, minGapMs = 0): Promise<void> {
    if (this.closed || !this.needsPoll()) return;
    if (this.pollInFlight) {
      await this.pollInFlight;
      return;
    }
    if (minGapMs > 0 && Date.now() - this.lastPollAtMs < minGapMs) {
      return;
    }
    const run = (async () => {
      this.lastPollAtMs = Date.now();
      try {
        await pollOnce();
      } finally {
        this.pollInFlight = null;
        if (!this.needsPoll()) {
          this.stopPoller();
        }
      }
    })();
    this.pollInFlight = run;
    await run;
  }

  stopPoller(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  close(): void {
    this.closed = true;
    this.pendingProcessStops.clear();
    this.stopPoller();
  }
}
