import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { optionalFields } from "../optionalFields.ts";
import {
  appendTaskLog,
  closeTaskLog,
  degrade,
  logPaths,
  projectedGrowth,
  type SegmentLimits,
} from "./taskLog.ts";
import { LOG_NAME, MANIFEST_NAME, measureLogDirectory, withLogBudget } from "./taskLogBudget.ts";
import { recoverTail, slotHeaderPath } from "./taskLogSlot.ts";
import { isPidAliveLocal, processIdentities } from "./taskProcess.ts";
import { isActiveTaskStatus, type ManagedTaskRecord } from "./taskStatus.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FINISHED = 512;
const DEFAULT_DISK_BYTES = 512 * 1024 * 1024;
const TEMP_NAME = /^(task_[a-f0-9]{12})\.meta\.json\.[a-f0-9]{12}\.tmp$/;

export interface TaskLogOptions {
  headLimitBytes?: number;
  tailSegmentBytes?: number;
  maxDiskBytes?: number;
  retentionMs?: number;
}

type StoredTask = Pick<
  ManagedTaskRecord,
  | "taskId"
  | "leaseId"
  | "workspaceId"
  | "workspaceRootKey"
  | "trustDomainKey"
  | "threadId"
  | "subagentThreadId"
  | "shell"
  | "cwdVirtual"
  | "cwdNative"
  | "pid"
  | "processIdentity"
  | "startedAtMs"
  | "finishedAtMs"
  | "status"
  | "exitCode"
  | "activeTailSlot"
  | "timedOut"
  | "spawnError"
  | "exitCodeUnknown"
  | "logDegraded"
  | "pipeError"
  | "tailGeneration"
> & { writerPid?: number } & Partial<
    Pick<
      ManagedTaskRecord,
      | "command"
      | "background"
      | "headBytes"
      | "tailPrevBytes"
      | "tailCurBytes"
      | "tailCurStart"
      | "totalOutputBytes"
      | "droppedPrefixBytes"
      | "diskLogCapped"
    >
  >;

function checkpoint(task: ManagedTaskRecord): StoredTask {
  return {
    taskId: task.taskId,
    leaseId: task.leaseId,
    threadId: task.threadId,
    workspaceId: task.workspaceId,
    workspaceRootKey: task.workspaceRootKey,
    background: task.background,
    shell: task.shell,
    cwdVirtual: task.cwdVirtual,
    cwdNative: task.cwdNative,
    status: task.status,
    exitCode: task.exitCode,
    startedAtMs: task.startedAtMs,
    activeTailSlot: task.activeTailSlot,
    headBytes: task.headBytes,
    tailPrevBytes: task.tailPrevBytes,
    tailCurBytes: task.tailCurBytes,
    totalOutputBytes: task.totalOutputBytes,
    droppedPrefixBytes: task.droppedPrefixBytes,
    ...(task.child ? { writerPid: process.pid } : {}),
    ...optionalFields({
      // Do not turn foreground command lines into permanent shell history.
      command: task.background ? task.command : undefined,
      trustDomainKey: task.trustDomainKey,
      subagentThreadId: task.subagentThreadId,
      pid: task.pid,
      processIdentity: task.processIdentity,
      finishedAtMs: task.finishedAtMs,
      timedOut: task.timedOut,
      spawnError: task.spawnError,
      exitCodeUnknown: task.exitCodeUnknown,
      tailGeneration: task.tailGeneration,
      tailCurStart: task.tailCurStart,
      logDegraded: task.logDegraded,
      pipeError: task.pipeError,
    }),
  };
}

// A foreground child may have exited while its parent still drains the pipes.
// A live writer protects slots from reclamation. It never authorizes a kill.
function writerActive(entry: StoredTask): boolean {
  return entry.writerPid !== undefined && isPidAliveLocal(entry.writerPid);
}

function sizeOf(file: string): number {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return 0;
  if (!stat.isFile()) throw new Error("Unexpected task log file type");
  return stat.size;
}

function latestLogWrite(task: ManagedTaskRecord): number {
  return Math.max(
    task.startedAtMs,
    ...[task.headFilePath, ...task.tailSlotPaths].map(
      (file) => fs.lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0,
    ),
  );
}

function reconcile(directory: string, stored: StoredTask): ManagedTaskRecord {
  const paths = logPaths(directory, stored.taskId);
  const { mismatch, ...tail } = recoverTail(stored, paths.tailSlotPaths, [
    sizeOf(paths.tailSlotPaths[0]),
    sizeOf(paths.tailSlotPaths[1]),
  ]);
  const active = tail.activeTailSlot;
  const tailPrevPath = paths.tailSlotPaths[active === 0 ? 1 : 0];
  const tailCurPath = paths.tailSlotPaths[active];
  const headBytes = sizeOf(paths.headFilePath);
  const tailEnd = tail.tailCurStart + tail.tailCurBytes;
  const totalOutputBytes = Math.max(stored.totalOutputBytes ?? 0, headBytes, tailEnd);
  const task: ManagedTaskRecord = {
    ...stored,
    ...paths,
    command: stored.command ?? "",
    background: stored.background ?? true,
    ...tail,
    headBytes,
    tailPrevPath,
    tailCurPath,
    totalOutputBytes,
    diskLogCapped: tail.droppedPrefixBytes > 0,
    headFd: null,
    tailCurFd: null,
    child: null,
    donePromise: Promise.resolve(),
  };
  delete task.memory;
  if (!isActiveTaskStatus(task.status) && task.exitCode === null) task.exitCodeUnknown = true;
  if (mismatch && stored.tailGeneration !== undefined) {
    degrade(task, "recover", new Error("log slot generation or length mismatch; output gap"));
  } else if (mismatch || headBytes < (stored.headBytes ?? 0) || tailEnd < totalOutputBytes) {
    degrade(task, "recover", new Error("incomplete log segments"));
  }
  return task;
}

/** Recheck only adopted processes. A new PID owner must never inherit a running task. */
function recheck(
  task: ManagedTaskRecord,
  identities: ReadonlyMap<number, string>,
  now: number,
): boolean {
  if (task.child || !isActiveTaskStatus(task.status)) return false;
  if (task.pid && task.processIdentity && identities.get(task.pid) === task.processIdentity)
    return false;
  const stillAlive = task.pid !== undefined && isPidAliveLocal(task.pid);
  task.status = stillAlive ? "orphaned" : task.pipeError ? "failed" : "completed";
  task.finishedAtMs = now;
  task.exitCode = null;
  task.exitCodeUnknown = true;
  return true;
}

function validEntry(value: unknown): value is StoredTask {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Partial<StoredTask>;
  const strings = [
    entry.taskId,
    entry.workspaceRootKey,
    entry.leaseId,
    entry.workspaceId,
    entry.threadId,
    entry.cwdNative,
    entry.cwdVirtual,
  ];
  if (strings.some((field) => typeof field !== "string" || !field)) return false;
  if (!/^task_[a-zA-Z0-9_-]{1,96}$/.test(entry.taskId!)) return false;
  if (!entry.shell || !["direct", "bash", "cmd", "powershell", "pwsh"].includes(entry.shell))
    return false;
  if (
    !entry.status ||
    !(
      isActiveTaskStatus(entry.status) ||
      ["completed", "failed", "cancelled", "timed_out", "orphaned"].includes(entry.status)
    )
  )
    return false;
  if (entry.activeTailSlot !== 0 && entry.activeTailSlot !== 1) return false;
  if (entry.tailGeneration !== undefined) {
    if (entry.tailGeneration % 2 !== entry.activeTailSlot || entry.tailCurStart === undefined)
      return false;
    if ((entry.tailGeneration === 0) !== (entry.tailCurStart === 0)) return false;
    if (entry.tailGeneration > 0 && entry.tailCurStart % entry.tailGeneration !== 0) return false;
  }
  if (entry.tailCurStart !== undefined && entry.tailCurStart < (entry.droppedPrefixBytes ?? 0))
    return false;
  if (
    !Number.isFinite(entry.startedAtMs) ||
    (entry.finishedAtMs !== undefined && !Number.isFinite(entry.finishedAtMs))
  )
    return false;
  if (entry.exitCode !== null && !Number.isSafeInteger(entry.exitCode)) return false;
  if (entry.pid !== undefined && (!Number.isSafeInteger(entry.pid) || entry.pid < 1)) return false;
  if (
    entry.writerPid !== undefined &&
    (!Number.isSafeInteger(entry.writerPid) || entry.writerPid < 1)
  )
    return false;
  if (
    [
      entry.command,
      entry.processIdentity,
      entry.trustDomainKey,
      entry.subagentThreadId,
      entry.logDegraded,
      entry.pipeError,
    ].some((field) => field !== undefined && typeof field !== "string")
  )
    return false;
  if (
    [entry.background, entry.spawnError, entry.timedOut, entry.exitCodeUnknown].some(
      (field) => field !== undefined && typeof field !== "boolean",
    )
  )
    return false;
  return [
    entry.droppedPrefixBytes,
    entry.totalOutputBytes,
    entry.headBytes,
    entry.tailCurStart,
    entry.tailGeneration,
    entry.tailPrevBytes,
    entry.tailCurBytes,
  ].every((field) => field === undefined || (Number.isSafeInteger(field) && field >= 0));
}

function warnRecovery(source: string, error: unknown): void {
  // Parser exceptions can contain snippets of commands. Report the location and category only.
  const reason =
    error instanceof SyntaxError
      ? "malformed JSON"
      : ((error as NodeJS.ErrnoException)?.code ?? "invalid task metadata");
  console.warn("[local-exec] Skipping task recovery", source, reason);
}

/**
 * Both execution modes use the same manifest, partitioned by task ID. An atomic
 * rename publishes one task's metadata, never an old snapshot of another job.
 * The legacy bg-tasks.json remains readable for in-place upgrades.
 */
export class TaskManifest {
  readonly directory: string;
  readonly limits: SegmentLimits;
  private readonly retentionMs: number;
  private readonly maxDiskBytes: number;
  private readonly tasks: Map<string, ManagedTaskRecord>;
  private readonly adopted = new Set<string>();
  private unavailable?: Error;
  private readonly checkpoints = new Map<string, { stamp: string; record: StoredTask }>();
  private readonly closedBytes = new Map<string, number>();
  private nextOrphanExpiry = Infinity;
  private sweepPending = true;
  private readonly recoveredExits = new Set<ManagedTaskRecord>();

  constructor(directory: string, tasks: Map<string, ManagedTaskRecord>, options: TaskLogOptions) {
    this.directory = path.resolve(directory);
    this.tasks = tasks;
    this.retentionMs = options.retentionMs ?? DAY_MS;
    this.maxDiskBytes = options.maxDiskBytes ?? DEFAULT_DISK_BYTES;
    const head = Math.min(options.headLimitBytes ?? 1024 * 1024, Math.floor(this.maxDiskBytes / 3));
    const tail = Math.min(
      options.tailSegmentBytes ?? 32 * 1024 * 1024,
      Math.floor((this.maxDiskBytes - head) / 2),
    );
    if (
      ![head, tail, this.retentionMs, this.maxDiskBytes].every(Number.isSafeInteger) ||
      head < 0 ||
      tail < 1 ||
      this.retentionMs < 0
    ) {
      throw new RangeError("Invalid task log limits");
    }
    this.limits = { headLimitBytes: head, tailSegmentBytes: tail };
    this.initialize();
  }

  private initialize(): void {
    try {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      delete this.unavailable;
      this.restore();
      this.sweepPending = true;
    } catch (error) {
      // A temporary storage failure must not disable commands or erase state.
      // Invalid manifests remain explicit errors rather than being overwritten.
      if (!(error as NodeJS.ErrnoException).code) throw error;
      this.unavailable = error instanceof Error ? error : new Error(String(error));
    }
  }

  prepare(): Error | undefined {
    if (this.unavailable || Date.now() >= this.nextOrphanExpiry || !fs.existsSync(this.directory))
      this.initialize();
    // Read the manifest on construction, but take the shared lock and
    // remeasure disk usage only when the client actually uses tasks.
    if (!this.unavailable && this.sweepPending) {
      try {
        withLogBudget(this.directory, () => {
          for (const task of this.recoveredExits) {
            if (Date.now() - latestLogWrite(task) >= this.retentionMs) this.evict(task);
          }
          this.recoveredExits.clear();
          this.pruneLocked(0, true);
        });
        this.sweepPending = false;
      } catch (error) {
        if (!(error as NodeJS.ErrnoException).code) throw error;
        this.unavailable = error instanceof Error ? error : new Error(String(error));
      }
    }
    return this.unavailable;
  }

  private manifestPath(id: string): string {
    return path.join(this.directory, id + ".meta.json");
  }

  private load(id: string, reuse = false): StoredTask | undefined {
    const file = this.manifestPath(id);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile()) throw new Error("Invalid log manifest type");
    const stamp = [stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join("/");
    const cached = this.checkpoints.get(id);
    if (reuse && cached?.stamp === stamp) return cached.record;
    const entry: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!validEntry(entry) || entry.taskId !== id)
      throw new Error("Invalid log ownership manifest");
    this.checkpoints.set(id, { stamp, record: entry });
    return entry;
  }

  private restore(): void {
    const files = fs.readdirSync(this.directory, { withFileTypes: true });
    const entries = new Map<string, StoredTask>();
    const isolated = new Set<string>();
    let unknownOwnership = false;
    const legacyFile = files.find((file) => file.name === "bg-tasks.json");
    if (legacyFile) {
      try {
        if (!legacyFile.isFile()) throw new Error("Invalid legacy index type");
        const legacy = JSON.parse(
          fs.readFileSync(path.join(this.directory, legacyFile.name), "utf8"),
        );
        if (!Array.isArray(legacy?.tasks)) throw new Error("Invalid legacy task list");
        for (const [index, item] of legacy.tasks.entries()) {
          if (validEntry(item)) {
            entries.set(item.taskId, item);
          } else {
            warnRecovery(legacyFile.name + " tasks[" + index + "]", new Error("Invalid entry"));
            if (
              typeof item?.taskId === "string" &&
              MANIFEST_NAME.test(item.taskId + ".meta.json")
            ) {
              isolated.add(item.taskId);
            } else unknownOwnership = true;
          }
        }
      } catch (error) {
        unknownOwnership = true;
        warnRecovery(legacyFile.name, error);
      }
    }
    for (const id of isolated) entries.delete(id);
    for (const file of files) {
      const id = MANIFEST_NAME.exec(file.name)?.[1];
      if (!id) continue;
      // Never adopt an older legacy owner when a newer per-task manifest is unreadable.
      entries.delete(id);
      try {
        const entry = this.load(id);
        if (entry) entries.set(id, entry);
      } catch (error) {
        isolated.add(id);
        warnRecovery(file.name, error);
      }
    }
    const identities = this.identities(entries.values());
    const now = Date.now();
    for (const entry of entries.values()) {
      if (this.tasks.has(entry.taskId)) continue;
      let task: ManagedTaskRecord;
      try {
        task = reconcile(this.directory, entry);
      } catch (error) {
        isolated.add(entry.taskId);
        entries.delete(entry.taskId);
        warnRecovery(entry.taskId, error);
        continue;
      }
      const changed = !writerActive(entry) && recheck(task, identities, now);
      this.tasks.set(task.taskId, task);
      this.adopted.add(task.taskId);
      if (changed) {
        this.save(task);
        if (task.status === "completed" && task.exitCodeUnknown) this.recoveredExits.add(task);
      }
    }
    // Group orphan slots. A quiet head does not make a recently written tail stale.
    const unknown = new Map<string, { files: string[]; latest: number }>();
    for (const file of files) {
      if (!file.isFile()) continue;
      const id = LOG_NAME.exec(file.name)?.[1];
      const temp = TEMP_NAME.test(file.name);
      if (!temp && (!id || entries.has(id) || this.tasks.has(id))) continue;
      const filename = path.join(this.directory, file.name);
      const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      const group = unknown.get(id ?? file.name) ?? { files: [], latest: 0 };
      group.files.push(filename);
      group.latest = Math.max(group.latest, stat.mtimeMs);
      unknown.set(id ?? file.name, group);
    }
    this.nextOrphanExpiry = Infinity;
    for (const [key, group] of unknown) {
      const expires = group.latest + this.retentionMs;
      if (
        unknownOwnership ||
        isolated.has(key) ||
        now < expires ||
        fs.existsSync(this.manifestPath(key))
      ) {
        if (now < expires) this.nextOrphanExpiry = Math.min(this.nextOrphanExpiry, expires);
        continue;
      }
      for (const file of group.files) this.removeFile(file);
    }
  }

  save(task: ManagedTaskRecord): void {
    if (this.unavailable) {
      degrade(task, "create log directory", this.unavailable);
      return;
    }
    if (this.tasks.get(task.taskId) !== task || !MANIFEST_NAME.test(task.taskId + ".meta.json"))
      return;
    const destination = this.manifestPath(task.taskId);
    const temp = destination + "." + crypto.randomBytes(6).toString("hex") + ".tmp";
    try {
      let next = checkpoint(task);
      if (this.adopted.has(task.taskId)) {
        const current = this.load(task.taskId);
        if (current) {
          if (
            current.startedAtMs !== task.startedAtMs ||
            current.pid !== task.pid ||
            current.processIdentity !== task.processIdentity
          )
            throw new Error("Task owner changed");
          if (!isActiveTaskStatus(current.status)) {
            this.refreshCheckpoint(task);
            return;
          }
          // An observer may update lifecycle fields. Only the writer advances slots.
          next = {
            ...current,
            status: task.status,
            exitCode: task.exitCode,
            ...optionalFields({
              finishedAtMs: task.finishedAtMs,
              exitCodeUnknown: task.exitCodeUnknown,
              timedOut: task.timedOut,
            }),
          };
        }
      }
      fs.writeFileSync(temp, JSON.stringify(next), { encoding: "utf8", flag: "wx", mode: 0o600 });
      fs.renameSync(temp, destination);
    } catch (error) {
      degrade(task, "save task", error);
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        try {
          this.removeFile(temp);
        } catch (cleanupError) {
          console.warn(
            "[local-exec] Task checkpoint cleanup failed",
            (cleanupError as NodeJS.ErrnoException).code,
          );
        }
      }
    }
  }

  private identities(entries: Iterable<StoredTask>) {
    const pids: number[] = [];
    for (const entry of entries) {
      if (
        entry.pid &&
        entry.processIdentity &&
        isActiveTaskStatus(entry.status) &&
        !writerActive(entry)
      )
        pids.push(entry.pid);
    }
    return processIdentities(pids);
  }

  refresh(candidates: ManagedTaskRecord[]): void {
    const adopted = candidates.filter(
      (task) => this.adopted.has(task.taskId) && isActiveTaskStatus(task.status),
    );
    if (!adopted.length) return;
    const identities = this.identities(adopted);
    const now = Date.now();
    for (const task of adopted) {
      try {
        if (this.refreshCheckpoint(task)) continue;
      } catch (error) {
        warnRecovery(task.taskId, error);
        degrade(task, "refresh task index", error);
        continue;
      }
      if (recheck(task, identities, now)) this.save(task);
    }
  }

  private refreshCheckpoint(task: ManagedTaskRecord): boolean {
    const entry = this.load(task.taskId) ?? checkpoint(task);
    if (
      entry.startedAtMs === task.startedAtMs &&
      entry.pid === task.pid &&
      entry.processIdentity === task.processIdentity
    ) {
      const latest = reconcile(this.directory, entry);
      // Keep the scope of this handle fixed. A subsequent file update can only
      // contribute log positions and the original process's terminal result.
      const {
        headBytes,
        tailCurBytes,
        tailPrevBytes,
        activeTailSlot,
        tailPrevPath,
        tailCurPath,
        droppedPrefixBytes,
        totalOutputBytes,
        diskLogCapped,
        status,
        exitCode,
      } = latest;
      Object.assign(task, {
        headBytes,
        tailCurBytes,
        tailPrevBytes,
        activeTailSlot,
        tailPrevPath,
        tailCurPath,
        droppedPrefixBytes,
        totalOutputBytes,
        diskLogCapped,
        status,
        exitCode,
        ...optionalFields({
          logDegraded: latest.logDegraded,
          tailCurStart: latest.tailCurStart,
          timedOut: latest.timedOut,
          tailGeneration: latest.tailGeneration,
          pipeError: latest.pipeError,
          finishedAtMs: latest.finishedAtMs,
          exitCodeUnknown: latest.exitCodeUnknown,
        }),
      });
      return writerActive(entry);
    }
    return false;
  }

  private removeFile(filename: string): void {
    try {
      if (fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(filename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private evict(task: StoredTask): boolean {
    const local = this.tasks.get(task.taskId);
    if (local?.child || isActiveTaskStatus(task.status)) return false;
    if (local && local.startedAtMs !== task.startedAtMs) return false;
    if (task.status === "orphaned" && task.pid && isPidAliveLocal(task.pid)) return false;
    if (MANIFEST_NAME.test(task.taskId + ".meta.json")) {
      let current: StoredTask | undefined;
      try {
        current = this.load(task.taskId);
      } catch (error) {
        warnRecovery(task.taskId, error);
        return false;
      }
      if (
        current &&
        (writerActive(current) ||
          current.startedAtMs !== task.startedAtMs ||
          current.pid !== task.pid ||
          current.processIdentity !== task.processIdentity ||
          isActiveTaskStatus(current.status))
      )
        return false;
      const paths = logPaths(this.directory, task.taskId);
      for (const file of [
        paths.headFilePath,
        ...paths.tailSlotPaths,
        ...paths.tailSlotPaths.map(slotHeaderPath),
      ]) {
        this.removeFile(file);
      }
      this.removeFile(this.manifestPath(task.taskId));
    }
    this.adopted.delete(task.taskId);
    this.checkpoints.delete(task.taskId);
    this.closedBytes.delete(task.taskId);
    this.tasks.delete(task.taskId);
    return true;
  }

  /** Discover writers that appeared after initialization, without adopting
   * their processes or granting access through this manager's task handles. */
  private finished(manifests: Set<string>): StoredTask[] {
    const rows: StoredTask[] = [];
    for (const id of this.checkpoints.keys()) if (!manifests.has(id)) this.checkpoints.delete(id);
    for (const id of manifests) {
      if (this.tasks.get(id)?.child) continue;
      try {
        const entry = this.load(id, true);
        if (entry && !isActiveTaskStatus(entry.status) && !writerActive(entry)) rows.push(entry);
      } catch (error) {
        warnRecovery(id, error);
      }
    }
    for (const task of this.tasks.values()) {
      if (!manifests.has(task.taskId) && !task.child && !isActiveTaskStatus(task.status))
        rows.push(task);
    }
    return rows;
  }

  private pruneLocked(reserve: number, sweep: boolean, reuse = false): boolean {
    // An ordinary append can reuse immutable lengths only. Always remeasure
    // active/unindexed files, first writes, rotations, and before any eviction.
    if (reuse && this.closedBytes.size) {
      const estimate = measureLogDirectory(this.directory, this.closedBytes);
      if (estimate.bytes + reserve <= this.maxDiskBytes) return true;
    }
    const measured = measureLogDirectory(this.directory);
    let total = measured.bytes + reserve;
    if (!sweep && total <= this.maxDiskBytes) {
      for (const id of this.closedBytes.keys()) {
        const actual = measured.byTask.get(id);
        if (actual === undefined) this.closedBytes.delete(id);
        else this.closedBytes.set(id, actual);
      }
      return true;
    }
    const now = Date.now();
    const age = (task: StoredTask) => task.finishedAtMs ?? task.startedAtMs;
    const finished = this.finished(measured.manifests).sort(
      (left, right) => age(left) - age(right),
    );
    this.closedBytes.clear();
    for (const task of finished) {
      if (task.exitCode === null || task.exitCodeUnknown || task.status === "orphaned") continue;
      const bytes = measured.byTask.get(task.taskId);
      if (bytes !== undefined) this.closedBytes.set(task.taskId, bytes);
    }
    let count = finished.length;
    for (const task of finished) {
      const bytes = measured.byTask.get(task.taskId) ?? 0;
      if (now - age(task) < this.retentionMs && count <= MAX_FINISHED) {
        if (total <= this.maxDiskBytes) break;
        if (!bytes) continue;
      }
      if (this.evict(task)) {
        total -= bytes;
        count--;
      }
    }
    return total <= this.maxDiskBytes;
  }

  prune(): boolean {
    return withLogBudget(this.directory, () => this.pruneLocked(0, true));
  }

  append(task: ManagedTaskRecord, chunk: Buffer): void {
    if (task.headFd === null && task.tailCurFd === null)
      return appendTaskLog(task, chunk, this.limits);
    let writing = false;
    try {
      withLogBudget(this.directory, () => {
        const extra = projectedGrowth(task, chunk.length, this.limits);
        const withinSlot =
          task.totalOutputBytes > 0 &&
          task.tailCurBytes + chunk.length <= this.limits.tailSegmentBytes;
        if (!this.pruneLocked(extra, false, withinSlot)) {
          degrade(task, "disk budget", new Error("all retained logs are active or protected"));
          closeTaskLog(task);
        }
        writing = true;
        appendTaskLog(task, chunk, this.limits);
      });
    } catch (error) {
      degrade(task, "disk budget", error);
      closeTaskLog(task);
      if (!writing) appendTaskLog(task, chunk, this.limits);
    }
  }
}
