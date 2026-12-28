import { optionalFields } from "../optionalFields.ts";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  FilesystemScope,
  RuntimeMode,
  WorkspaceMediaAckMessage,
  WorkspaceMediaTransferMessage,
  WorkspaceRpcRequest,
  WorkspaceRpcResponse,
  WorkspaceToolName,
} from "../protocol/types.ts";
import {
  WorkspaceFileError,
  deleteOp,
  editFileOp,
  globFilesOp,
  grepFilesOp,
  listDirOp,
  mkdirOp,
  moveOp,
  readFileOp,
  statOp,
  viewImageOp,
  writeFileOp,
} from "./fileOps.ts";
import { LocalExecError, LocalExecManager, probeClientCapabilities } from "./localExec.ts";
import { WorkspacePathError, WorkspacePathMapper } from "./pathMapper.ts";
import { shouldTrackWorkspaceFileForRehydrate } from "../shared/rehydrateFiles.ts";

const FILE_EDIT_TOOLS = new Set<WorkspaceToolName>([
  "workspace_write_file",
  "workspace_edit_file",
  "workspace_save_media",
  "workspace_mkdir",
  "workspace_move",
  "workspace_delete",
]);

const MAX_MEDIA_TRANSFER_BYTES = 120 * 1024 * 1024;
const MAX_ACTIVE_MEDIA_TRANSFERS = 8;
const MEDIA_TRANSFER_IDLE_TIMEOUT_MS = 120_000;

interface ActiveMediaTransfer {
  transferId: string;
  opId?: string;
  opArgsHash?: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  state: "pending_approval" | "writing";
  aborted: boolean;
  abortController: AbortController;
  fd: number | null;
  tmpPath: string;
  finalPath: string;
  normalizedPath: string;
  expectedBytes: number;
  writtenBytes: number;
  nextSeq: number;
  overwrite: boolean;
  hash: crypto.Hash;
  timer: NodeJS.Timeout;
}

/** Writes an entire Buffer to fd in a loop, rejecting zero-progress short writes (Fixes P0-03). */
export function writeBufferFullySync(
  fd: number,
  buf: Buffer,
  writeSyncFn: typeof fs.writeSync = fs.writeSync,
): number {
  let offset = 0;
  while (offset < buf.length) {
    const n = writeSyncFn(fd, buf, offset, buf.length - offset);
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error(
        `Short or zero-byte write on media file (wrote ${offset}/${buf.length} bytes, last return=${String(n)})`,
      );
    }
    offset += n;
  }
  return offset;
}

/** Atomically publishes a staged media temp file without clobbering existing files when overwrite=false (Fixes P1-07). */
function publishMediaFileSync(tmpPath: string, finalPath: string, overwrite: boolean): void {
  if (!overwrite) {
    try {
      fs.linkSync(tmpPath, finalPath);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        throw err;
      }
      if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS") {
        console.warn(
          `[workspace-bridge] linkSync unsupported (${code}) for "${finalPath}"; falling back to COPYFILE_EXCL`,
        );
        fs.copyFileSync(tmpPath, finalPath, fs.constants.COPYFILE_EXCL);
      } else {
        throw err;
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort temp cleanup after atomic link/copy succeeded
    }
    return;
  }
  try {
    if (fs.lstatSync(finalPath).isDirectory()) {
      const dirErr = new Error(
        `Destination path is a directory: ${finalPath}`,
      ) as NodeJS.ErrnoException;
      dirErr.code = "EISDIR";
      throw dirErr;
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
  fs.renameSync(tmpPath, finalPath);
}

function isSideEffectTool(tool: WorkspaceToolName, args: Record<string, unknown>): boolean {
  if (FILE_EDIT_TOOLS.has(tool) || tool === "workspace_exec") return true;
  if (tool === "workspace_task_control" && args.action === "kill") return true;
  return false;
}

function requiresApprovalForMode(
  mode: RuntimeMode,
  tool: WorkspaceToolName,
  args: Record<string, unknown>,
  isOutsideWorkspace: boolean,
  filesystemScope: FilesystemScope,
): boolean {
  // P0-04: In strict workspace-only mode, local shell execution is NOT OS-sandboxed to the project dir,
  // so workspace_exec ALWAYS requires explicit per-call approval even in full-access!
  if (filesystemScope === "workspace-only" && tool === "workspace_exec") return true;
  // In full-access mode (follow-runtime-mode), match native T3 Code behavior: allow in-workspace AND full-disk operations without prompts.
  if (mode === "full-access") return false;
  // Outside the current workspace in non-full-access modes: ALWAYS prompt per operation (even for read-only tools!)
  if (isOutsideWorkspace) return true;
  if (!isSideEffectTool(tool, args)) return false;
  // `auto` and `auto-accept-edits` auto-approve non-destructive file edits inside workspace,
  // but STILL require approval for shell commands, deletes, task kills, and overwrite moves!
  if (
    (mode === "auto" || mode === "auto-accept-edits") &&
    (tool === "workspace_write_file" ||
      tool === "workspace_edit_file" ||
      tool === "workspace_mkdir")
  ) {
    return false;
  }
  return true;
}

interface InFlightLedgerEntry {
  argsHash: string;
  promise: Promise<WorkspaceRpcResponse>;
  recordedAtMs: number;
}

interface CompletedLedgerEntry {
  tool: WorkspaceToolName;
  argsHash: string;
  response: WorkspaceRpcResponse;
  recordedAtMs: number;
}

function hashArgs(tool: string, args: Record<string, unknown>): string {
  const canonical = JSON.stringify(args, Object.keys(args).sort());
  return crypto.createHash("sha256").update(`${tool}:${canonical}`).digest("hex");
}

export type ClientApprovalCallback = (req: {
  threadId: string;
  leaseId: string;
  leaseGeneration?: number;
  opId?: string;
  workspaceDir: string;
  tool: WorkspaceToolName;
  args: Record<string, unknown>;
  clientDisplayPath?: string;
  isOutsideWorkspace?: boolean;
  canAcceptForSession?: boolean;
  subagentThreadId?: string;
  signal: AbortSignal;
}) => Promise<"accept" | "acceptForSession" | "decline">;

export interface BoundWorkspaceContext {
  workspaceId: string;
  threadId: string;
  leaseId: string;
  leaseGeneration: number;
  runtimeMode: RuntimeMode;
  filesystemScope: FilesystemScope;
  mapper: WorkspacePathMapper;
  sessionApprovedTools: Set<string>;
  abortController: AbortController;
}

interface ValidatedToolPaths {
  readonly path?: string;
  readonly from?: string;
  readonly to?: string;
  readonly cwd?: string;
  readonly targets: ReadonlyArray<{ readonly raw: string; readonly entryMode: boolean }>;
}

/**
 * Single authoritative argument path validator shared by BOTH approval preflight AND tool execution!
 * Prevents type-coercion bypasses where non-string args skip preflight but get coerced via String(...)! (Fixes P0-02!)
 */
function validateAndExtractToolPaths(
  tool: WorkspaceToolName,
  args: Record<string, unknown>,
): ValidatedToolPaths {
  const requireStringPath = (field: string): string => {
    const val = args[field];
    if (typeof val !== "string" || val.trim().length === 0) {
      throw new WorkspacePathError(
        "PATH_INVALID",
        `Tool ${tool} requires a non-empty string "${field}"`,
      );
    }
    return val;
  };
  const optionalStringPath = (field: string, fallback: string): string => {
    const val = args[field];
    if (val === undefined || val === "") return fallback;
    if (typeof val !== "string") {
      throw new WorkspacePathError(
        "PATH_INVALID",
        `Tool ${tool} field "${field}" must be a string`,
      );
    }
    return val;
  };

  switch (tool) {
    case "workspace_info":
    case "workspace_task_control":
      return { targets: [] };
    case "workspace_list_dir":
    case "workspace_stat":
    case "workspace_glob":
    case "workspace_grep": {
      const p = optionalStringPath("path", ".");
      return { path: p, targets: [{ raw: p, entryMode: false }] };
    }
    case "workspace_mkdir":
    case "workspace_read_file":
    case "workspace_write_file":
    case "workspace_edit_file":
    case "workspace_view_image":
    case "workspace_save_media": {
      const p = requireStringPath("path");
      return { path: p, targets: [{ raw: p, entryMode: false }] };
    }
    case "workspace_delete": {
      const p = requireStringPath("path");
      return { path: p, targets: [{ raw: p, entryMode: true }] };
    }
    case "workspace_move": {
      const from = requireStringPath("from");
      const to = requireStringPath("to");
      return {
        from,
        to,
        targets: [
          { raw: from, entryMode: true },
          { raw: to, entryMode: true },
        ],
      };
    }
    case "workspace_exec": {
      const cwd = optionalStringPath("cwd", ".");
      return { cwd, targets: [{ raw: cwd, entryMode: false }] };
    }
  }
}

/**
 * Authoritative Client-side Workspace Bridge (runs on Computer A or B):
 *  - Strict lease & workspace ownership checks (including post-await revalidation!)
 *  - In-flight shared-Promise idempotency ledger (prevents concurrent duplicate side effects)
 *  - Fail-closed approval gate (NEVER silently runs commands in approval-required mode without a handler!)
 *  - Supports all 4 T3 runtimeModes and full cross-OS file/image/search/command toolset
 */
/**
 * Process-scoped persistent LocalExecManager so long-running local Python/CUDA background tasks
 * survive RemoteWorkspaceClient reconnects & proxy lease restarts on the SAME canonical project root! (Fixes P0-R5!)
 */
let sharedLocalExecManager: LocalExecManager | undefined;

function getSharedLocalExecManager(): LocalExecManager {
  return (sharedLocalExecManager ??= new LocalExecManager());
}

export class LocalWorkspaceBridge {
  private readonly contexts = new Map<string, BoundWorkspaceContext>();
  /** P1-03: Separate in-flight and completed ledgers so eviction NEVER drops an active operation! */
  private readonly inFlightLedger = new Map<string, InFlightLedgerEntry>();
  private readonly completedLedger = new Map<string, CompletedLedgerEntry>();
  private readonly inFlightOps = new Map<string, AbortController>();
  /** Bounded tombstone set so cancellation arriving BEFORE ws.rpc.req prevents execution (Fixes P0-08!) */
  private readonly cancelledOps = new Map<string, number>();
  private readonly activeMediaTransfers = new Map<string, ActiveMediaTransfer>();
  /** Short-lived commit ledger on client so lost commit ACKs replay cleanly without re-publishing (Fixes P1-R2-06) */
  private readonly completedMediaOps = new Map<
    string,
    { argsHash: string; ack: WorkspaceMediaAckMessage; ts: number }
  >();
  private readonly execManager: LocalExecManager;
  private readonly approvalCallback: ClientApprovalCallback | undefined;
  private readonly trustDomainKey: string | undefined;
  private readonly capabilities = probeClientCapabilities();

  constructor(opts?: {
    onApprovalRequired?: ClientApprovalCallback;
    execManager?: LocalExecManager;
    isolatedExecManager?: boolean;
    /** Scopes cross-lease background task adoption strictly to the same Host/Device trust domain (Fixes P0-08!) */
    trustDomainKey?: string;
  }) {
    this.approvalCallback = opts?.onApprovalRequired;
    this.trustDomainKey = opts?.trustDomainKey;
    this.execManager =
      opts?.execManager ??
      (opts?.isolatedExecManager ? new LocalExecManager() : getSharedLocalExecManager());
  }

  get clientCapabilities() {
    return this.capabilities;
  }

  bindThreadWorkspace(ctx: {
    workspaceId: string;
    threadId: string;
    leaseId: string;
    leaseGeneration: number;
    runtimeMode: RuntimeMode;
    filesystemScope?: FilesystemScope;
    primaryDir: string;
    extraRoots?: ReadonlyArray<{ id: string; dir: string; readOnly?: boolean }>;
  }): BoundWorkspaceContext {
    const previous = this.contexts.get(ctx.threadId);
    if (previous) {
      previous.abortController.abort(new Error("Superseded by new workspace binding"));
    }
    // Align default filesystemScope consistently across bridge, remoteClient, and T3 contracts (Fixes P2-10!)
    const filesystemScope: FilesystemScope = ctx.filesystemScope ?? "follow-runtime-mode";
    const mapper = new WorkspacePathMapper(ctx.primaryDir, ctx.extraRoots, {
      allowFullFilesystem: filesystemScope === "follow-runtime-mode",
    });
    const bound: BoundWorkspaceContext = {
      workspaceId: ctx.workspaceId,
      threadId: ctx.threadId,
      leaseId: ctx.leaseId,
      leaseGeneration: ctx.leaseGeneration,
      runtimeMode: ctx.runtimeMode,
      filesystemScope,
      mapper,
      sessionApprovedTools: new Set(),
      abortController: new AbortController(),
    };
    this.contexts.set(ctx.threadId, bound);
    return bound;
  }

  updateRuntimeMode(threadId: string, runtimeMode: RuntimeMode): boolean {
    const ctx = this.contexts.get(threadId);
    if (!ctx) return false;
    ctx.runtimeMode = runtimeMode;
    return true;
  }

  updateFilesystemScope(scope: FilesystemScope, threadId?: string): void {
    const allowFull = scope === "follow-runtime-mode";
    if (threadId) {
      const ctx = this.contexts.get(threadId);
      if (ctx) {
        const changed = ctx.filesystemScope !== scope;
        ctx.filesystemScope = scope;
        ctx.mapper.setAllowFullFilesystem(allowFull);
        if (changed) ctx.sessionApprovedTools.clear();
      }
      return;
    }
    for (const ctx of this.contexts.values()) {
      const changed = ctx.filesystemScope !== scope;
      ctx.filesystemScope = scope;
      ctx.mapper.setAllowFullFilesystem(allowFull);
      if (changed) ctx.sessionApprovedTools.clear();
    }
  }

  updateLeaseGeneration(threadId: string, leaseId: string, leaseGeneration: number): void {
    const ctx = this.contexts.get(threadId);
    if (!ctx) return;
    if (ctx.leaseId === leaseId && leaseGeneration > ctx.leaseGeneration) {
      // Fresh AbortController for the new active generation after reconnect!
      this.abortMediaTransfersForScope(
        { threadId, leaseId },
        "Superseded by newer lease generation",
      );
      ctx.abortController.abort(new Error("Superseded by newer lease generation"));
      ctx.leaseGeneration = leaseGeneration;
      ctx.abortController = new AbortController();
    }
  }

  /**
   * Immediately aborts pending approvals & queued writes when the socket drops (fixes P0-B!).
   * Preserves context metadata so a clean reconnect with bumped generation can resume.
   */
  freezeAllLeases(reason: string): void {
    this.abortAllMediaTransfers(reason);
    for (const ctx of this.contexts.values()) {
      ctx.abortController.abort(new Error(reason));
    }
  }

  /**
   * Permanently unbinds ALL threads on this device (used on 4003 device revoke / 4009 supersede).
   */
  unbindAll(killBackground = false): void {
    this.abortAllMediaTransfers("All threads unbound");
    for (const threadId of [...this.contexts.keys()]) {
      this.unbindThread(threadId, killBackground);
    }
  }

  unbindThread(threadId: string, killBackground = false, expectedLeaseId?: string): void {
    const existing = this.contexts.get(threadId);
    if (!existing) return;
    // P1-02: Guard against an old engine handle unbinding a newer lease that already superseded this threadId!
    if (expectedLeaseId !== undefined && existing.leaseId !== expectedLeaseId) {
      return;
    }
    this.abortMediaTransfersForScope({ threadId, leaseId: existing.leaseId }, "Thread unbound");
    existing.abortController.abort(new Error("Thread unbound"));
    if (killBackground) {
      void this.execManager.killAllForLease(threadId, existing.leaseId);
    } else {
      void this.execManager.cancelForegroundForScope({ threadId, leaseId: existing.leaseId });
    }
    this.contexts.delete(threadId);
  }

  async cancelThreadForegroundTasks(
    threadId: string,
    opts?: { subagentThreadId?: string; expectedLeaseId?: string },
  ): Promise<number> {
    const ctx = this.contexts.get(threadId);
    // P1-R1-02: Bind foreground cancellation to the original leaseId when provided so a delayed
    // interrupt ACK from an old session NEVER cancels tasks owned by a newer lease on the same threadId!
    const targetLeaseId = opts?.expectedLeaseId ?? ctx?.leaseId;
    if (opts?.expectedLeaseId !== undefined && ctx && ctx.leaseId !== opts.expectedLeaseId) {
      return this.execManager.cancelForegroundForScope({
        threadId,
        leaseId: opts.expectedLeaseId,
        ...(opts?.subagentThreadId !== undefined
          ? { subagentThreadId: opts.subagentThreadId }
          : {}),
      });
    }
    return this.execManager.cancelForegroundForScope({
      threadId,
      ...(targetLeaseId !== undefined ? { leaseId: targetLeaseId } : {}),
      ...(opts?.subagentThreadId !== undefined ? { subagentThreadId: opts.subagentThreadId } : {}),
    });
  }

  cancelOp(opId: string, leaseId: string, leaseGeneration: number, reason?: string): boolean {
    const key = `${leaseId}:${opId}`;
    // Always verify owning lease generation first
    let matchedCtx = false;
    for (const ctx of this.contexts.values()) {
      if (ctx.leaseId === leaseId && ctx.leaseGeneration === leaseGeneration) {
        matchedCtx = true;
        break;
      }
    }
    if (!matchedCtx) return false;

    // Record tombstone even if RPC hasn't arrived yet (P0-08: cancel-before-RPC race!)
    const now = Date.now();
    this.cancelledOps.set(key, now);
    if (this.cancelledOps.size > 2000) {
      const cutoff = now - 5 * 60 * 1000;
      for (const [k, ts] of this.cancelledOps.entries()) {
        if (ts < cutoff || this.cancelledOps.size > 1500) this.cancelledOps.delete(k);
        else break;
      }
    }

    const ctrl = this.inFlightOps.get(key);
    if (!ctrl) return true;
    ctrl.abort(new Error(reason ?? "Cancelled by upstream MCP client"));
    return true;
  }

  getContext(threadId: string): BoundWorkspaceContext | undefined {
    return this.contexts.get(threadId);
  }

  private assertStillBound(req: WorkspaceRpcRequest, expectedCtx: BoundWorkspaceContext): boolean {
    const current = this.contexts.get(req.threadId);
    return (
      current === expectedCtx &&
      !expectedCtx.abortController.signal.aborted &&
      current.leaseId === req.leaseId &&
      current.leaseGeneration === req.leaseGeneration &&
      current.workspaceId === req.workspaceId
    );
  }

  async handleRpc(req: WorkspaceRpcRequest): Promise<WorkspaceRpcResponse> {
    const started = Date.now();
    const ctx = this.contexts.get(req.threadId);
    if (!ctx || !this.assertStillBound(req, ctx)) {
      return {
        type: "ws.rpc.res",
        rpcId: req.rpcId,
        opId: req.opId,
        ok: false,
        errorCode: "LEASE_STALE",
        errorMessage: `Thread ${req.threadId} is not bound or lease is stale on this device`,
        durationMs: Date.now() - started,
      };
    }

    // Host-only read of the original ledger. Never run the write, create
    // an approval prompt, or register a cancellation under the original opId.
    if (req.tool === "workspace_stat" && typeof req.args.fileReceiptOpId === "string") {
      const key = `${req.leaseId}:${req.threadId}:${req.args.fileReceiptOpId}`;
      const receipt = this.completedLedger.get(key);
      const committed =
        receipt &&
        FILE_EDIT_TOOLS.has(receipt.tool) &&
        receipt.response.ok &&
        receipt.argsHash === req.args.argsHash;
      return {
        type: "ws.rpc.res",
        rpcId: req.rpcId,
        opId: req.opId,
        ok: true,
        result: committed
          ? { status: "committed", response: receipt.response }
          : { status: this.inFlightLedger.has(key) ? "in_flight" : "not_found" },
      };
    }

    const sideEffect = isSideEffectTool(req.tool, req.args);
    const argsHash = hashArgs(req.tool, req.args);
    const ledgerKey = `${req.leaseId}:${req.threadId}:${req.opId}`;

    // CONCURRENT IN-FLIGHT IDEMPOTENCY DEDUPLICATION (fixes P0-07 + P1-03!)
    if (sideEffect) {
      const existingInFlight = this.inFlightLedger.get(ledgerKey);
      if (existingInFlight) {
        if (existingInFlight.argsHash !== argsHash) {
          return {
            type: "ws.rpc.res",
            rpcId: req.rpcId,
            opId: req.opId,
            ok: false,
            errorCode: "IDEMPOTENCY_MISMATCH",
            errorMessage: `Operation ${req.opId} already registered with different arguments`,
            durationMs: Date.now() - started,
          };
        }
        const settled = await existingInFlight.promise;
        return { ...settled, rpcId: req.rpcId, replayed: true };
      }
      const existingCompleted = this.completedLedger.get(ledgerKey);
      if (existingCompleted) {
        if (existingCompleted.argsHash !== argsHash) {
          return {
            type: "ws.rpc.res",
            rpcId: req.rpcId,
            opId: req.opId,
            ok: false,
            errorCode: "IDEMPOTENCY_MISMATCH",
            errorMessage: `Operation ${req.opId} already registered with different arguments`,
            durationMs: Date.now() - started,
          };
        }
        return { ...existingCompleted.response, rpcId: req.rpcId, replayed: true };
      }
    }

    const opKey = `${req.leaseId}:${req.opId}`;
    const cancelledAt = this.cancelledOps.get(opKey);
    if (cancelledAt !== undefined && Date.now() - cancelledAt < 5 * 60 * 1000) {
      return {
        type: "ws.rpc.res",
        rpcId: req.rpcId,
        opId: req.opId,
        ok: false,
        errorCode: "EXEC_CANCELLED",
        errorMessage: `Operation ${req.opId} was cancelled prior to execution`,
        durationMs: Date.now() - started,
      };
    }

    const opCtrl = new AbortController();
    const combinedSignal = AbortSignal.any([ctx.abortController.signal, opCtrl.signal]);
    this.inFlightOps.set(opKey, opCtrl);

    const executeFlow = async (): Promise<WorkspaceRpcResponse> => {
      try {
        // 1) Strictly validate & extract ALL target paths once so approval preflight and execution use the EXACT same strings! (Fixes P0-02!)
        let validatedPaths: ValidatedToolPaths;
        try {
          validatedPaths = validateAndExtractToolPaths(req.tool, req.args);
        } catch (pathErr: unknown) {
          const code = pathErr instanceof WorkspacePathError ? pathErr.code : "PATH_INVALID";
          const message = pathErr instanceof Error ? pathErr.message : String(pathErr);
          return {
            type: "ws.rpc.res",
            rpcId: req.rpcId,
            opId: req.opId,
            ok: false,
            errorCode: code,
            errorMessage: message,
            durationMs: Date.now() - started,
          };
        }

        const targetsToCheck: Array<{ raw: string; entryMode: boolean }> = [
          ...validatedPaths.targets,
        ];
        // P1-02: For workspace_task_control targeting a specific task (non-kill), re-authorize against the task's original cwd!
        if (req.tool === "workspace_task_control") {
          const action = typeof req.args.action === "string" ? req.args.action : "list";
          const taskId = typeof req.args.taskId === "string" ? req.args.taskId : undefined;
          if (taskId && action !== "kill") {
            const taskCwd = this.execManager.getTaskCwdForScope({
              leaseId: ctx.leaseId,
              workspaceId: ctx.workspaceId,
              workspaceRootKey: ctx.mapper.resolve(".").canonicalKey,
              ...optionalFields({ trustDomainKey: this.trustDomainKey }),
              threadId: ctx.threadId,
              taskId,
            });
            if (taskCwd) {
              targetsToCheck.push({ raw: taskCwd, entryMode: false });
            }
          }
        }

        // 2) Pre-resolve ALL target paths fail-closed (ANY exception aborts!) and snapshot canonical identities for post-approval TOCTOU verification! (Fixes P0-02 & P0-03!)
        const preResolved: Array<{
          raw: string;
          entryMode: boolean;
          canonicalKey: string;
          nativePath: string;
          isInsideWorkspace: boolean;
        }> = [];
        let isOutsideWorkspace = false;
        let outsideDisplayPath: string | undefined;
        for (const target of targetsToCheck) {
          try {
            const resolvedP = target.entryMode
              ? ctx.mapper.resolveEntry(target.raw)
              : ctx.mapper.resolve(target.raw);
            preResolved.push({
              raw: target.raw,
              entryMode: target.entryMode,
              canonicalKey: resolvedP.canonicalKey,
              nativePath: resolvedP.nativePath,
              isInsideWorkspace: resolvedP.isInsideWorkspace,
            });
            if (!resolvedP.isInsideWorkspace) {
              isOutsideWorkspace = true;
              if (!outsideDisplayPath) {
                outsideDisplayPath = resolvedP.nativePath;
              }
            }
          } catch (pathErr: unknown) {
            const code = pathErr instanceof WorkspacePathError ? pathErr.code : "PATH_DENIED";
            const message = pathErr instanceof Error ? pathErr.message : String(pathErr);
            return {
              type: "ws.rpc.res",
              rpcId: req.rpcId,
              opId: req.opId,
              ok: false,
              errorCode: code,
              errorMessage: message,
              durationMs: Date.now() - started,
            };
          }
        }

        // P1-04 / Stage2 P0-02: For silent background rehydration reads and read-only task polling,
        // strictly permit ONLY `workspace_read_file` or read-only `workspace_task_control` (list/status/tail)!
        if (req.silentIfApprovalRequired) {
          const isSilentReadOnlyTask =
            req.tool === "workspace_task_control" &&
            (req.args.action === "list" ||
              req.args.action === "status" ||
              req.args.action === "tail");
          if (req.tool !== "workspace_read_file" && !isSilentReadOnlyTask) {
            return {
              type: "ws.rpc.res",
              rpcId: req.rpcId,
              opId: req.opId,
              ok: false,
              errorCode: "PERMISSION_DENIED",
              errorMessage:
                "silentIfApprovalRequired is only permitted for workspace_read_file or read-only workspace_task_control (list/status/tail)",
              durationMs: Date.now() - started,
            };
          }
          if (req.tool === "workspace_read_file") {
            for (const snap of preResolved) {
              if (!shouldTrackWorkspaceFileForRehydrate(snap.nativePath)) {
                return {
                  type: "ws.rpc.res",
                  rpcId: req.rpcId,
                  opId: req.opId,
                  ok: false,
                  errorCode: "PERMISSION_DENIED",
                  errorMessage: "Skipped silent rehydrate read for sensitive or non-text file",
                  durationMs: Date.now() - started,
                };
              }
            }
          }
        }

        const preRuntimeMode = ctx.runtimeMode;
        const preFilesystemScope = ctx.filesystemScope;

        // 3) AUTHORITATIVE FAIL-CLOSED CLIENT APPROVAL GATE
        // - Destructive actions (workspace_delete, overwrite move, task kill, workspace_exec) ALWAYS prompt individually!
        // - Outside-workspace accesses ALWAYS prompt per-operation (NEVER cached in sessionApprovedTools! Fixes P0-01!)
        // - workspace-only mode ALWAYS prompts workspace_exec individually (Fixes P0-04!)
        if (
          requiresApprovalForMode(
            ctx.runtimeMode,
            req.tool,
            req.args,
            isOutsideWorkspace,
            ctx.filesystemScope,
          )
        ) {
          const isUnscopedDangerous =
            req.tool === "workspace_exec" ||
            req.tool === "workspace_delete" ||
            (req.tool === "workspace_task_control" && req.args.action === "kill") ||
            (req.tool === "workspace_move" && Boolean(req.args.overwrite));
          const baseKey = isUnscopedDangerous
            ? null
            : req.tool === "workspace_move"
              ? "workspace_move:no_overwrite"
              : req.tool;
          const approvalKey = baseKey === null || isOutsideWorkspace ? null : `inside:${baseKey}`;
          const canAcceptForSession =
            !isOutsideWorkspace && approvalKey !== null && !req.subagentThreadId;
          const alreadyApproved = canAcceptForSession && ctx.sessionApprovedTools.has(approvalKey);

          if (!alreadyApproved) {
            if (req.silentIfApprovalRequired) {
              return {
                type: "ws.rpc.res",
                rpcId: req.rpcId,
                opId: req.opId,
                ok: false,
                errorCode: "PERMISSION_DENIED",
                errorMessage: "Skipped silent rehydrate read because user approval is required",
                durationMs: Date.now() - started,
              };
            }
            if (!this.approvalCallback) {
              return {
                type: "ws.rpc.res",
                rpcId: req.rpcId,
                opId: req.opId,
                ok: false,
                errorCode: "PERMISSION_DENIED",
                errorMessage: isOutsideWorkspace
                  ? `Accessing path outside the current workspace (${outsideDisplayPath ?? targetsToCheck[0]?.raw ?? ""}) in "${ctx.runtimeMode}" mode requires explicit approval, but no approval handler is attached.`
                  : ctx.filesystemScope === "workspace-only" && req.tool === "workspace_exec"
                    ? `Running shell commands in strict "workspace-only" mode requires explicit per-call approval, but no approval handler is attached.`
                    : `Runtime mode "${ctx.runtimeMode}" requires explicit approval for ${req.tool}, but no approval handler is attached on client.`,
                durationMs: Date.now() - started,
              };
            }

            const primaryDisplay =
              outsideDisplayPath ??
              (targetsToCheck[0]
                ? ctx.mapper.toClientDisplayPath(targetsToCheck[0].raw)
                : undefined);
            const decision = await this.approvalCallback({
              threadId: req.threadId,
              leaseId: req.leaseId,
              leaseGeneration: req.leaseGeneration,
              opId: req.opId,
              workspaceDir: ctx.mapper.getPrimaryRoot().displayPath,
              tool: req.tool,
              args: req.args,
              ...optionalFields({ clientDisplayPath: primaryDisplay }),
              isOutsideWorkspace,
              canAcceptForSession,
              ...optionalFields({ subagentThreadId: req.subagentThreadId }),
              signal: combinedSignal,
            });

            // CRITICAL POST-AWAIT REVALIDATION: if thread was closed/disconnected/revoked while awaiting approval, ABORT!
            if (!this.assertStillBound(req, ctx) || opCtrl.signal.aborted) {
              return {
                type: "ws.rpc.res",
                rpcId: req.rpcId,
                opId: req.opId,
                ok: false,
                errorCode: opCtrl.signal.aborted ? "EXEC_CANCELLED" : "LEASE_STALE",
                errorMessage: opCtrl.signal.aborted
                  ? "Operation cancelled while awaiting approval"
                  : "Lease was closed or superseded while awaiting approval; operation aborted.",
                durationMs: Date.now() - started,
              };
            }

            if (decision === "decline") {
              return {
                type: "ws.rpc.res",
                rpcId: req.rpcId,
                opId: req.opId,
                ok: false,
                errorCode: "PERMISSION_DENIED",
                errorMessage: `User declined ${req.tool} on client device`,
                durationMs: Date.now() - started,
              };
            }

            // P0-03: Re-verify ALL approved target identities & scope AFTER approval returned!
            if (ctx.filesystemScope !== preFilesystemScope || ctx.runtimeMode !== preRuntimeMode) {
              return {
                type: "ws.rpc.res",
                rpcId: req.rpcId,
                opId: req.opId,
                ok: false,
                errorCode: "PERMISSION_DENIED",
                errorMessage:
                  "Workspace permission mode or filesystem scope changed while awaiting approval; please retry.",
                durationMs: Date.now() - started,
              };
            }
            for (const snap of preResolved) {
              let fresh: { canonicalKey: string; isInsideWorkspace: boolean };
              try {
                fresh = snap.entryMode
                  ? ctx.mapper.resolveEntry(snap.raw)
                  : ctx.mapper.resolve(snap.raw);
              } catch (reErr: unknown) {
                return {
                  type: "ws.rpc.res",
                  rpcId: req.rpcId,
                  opId: req.opId,
                  ok: false,
                  errorCode: reErr instanceof WorkspacePathError ? reErr.code : "PATH_DENIED",
                  errorMessage: `Target path could not be re-verified after approval: ${reErr instanceof Error ? reErr.message : String(reErr)}`,
                  durationMs: Date.now() - started,
                };
              }
              if (
                fresh.canonicalKey !== snap.canonicalKey ||
                fresh.isInsideWorkspace !== snap.isInsideWorkspace
              ) {
                return {
                  type: "ws.rpc.res",
                  rpcId: req.rpcId,
                  opId: req.opId,
                  ok: false,
                  errorCode: "PERMISSION_DENIED",
                  errorMessage: `Target path identity changed while awaiting approval ("${snap.raw}"); operation aborted.`,
                  durationMs: Date.now() - started,
                };
              }
            }

            if (decision === "acceptForSession" && canAcceptForSession && approvalKey !== null) {
              ctx.sessionApprovedTools.add(approvalKey);
            }
          }
        }

        try {
          const execOut = await this.executeTool(ctx, req, validatedPaths, combinedSignal);
          // Discard late reads on cancellation without masking an already committed write or kill.
          if (
            (req.tool === "workspace_read_file" ||
              req.tool === "workspace_stat" ||
              (req.tool === "workspace_task_control" && req.args.action !== "kill")) &&
            (!this.assertStillBound(req, ctx) || combinedSignal.aborted)
          ) {
            return {
              type: "ws.rpc.res",
              rpcId: req.rpcId,
              opId: req.opId,
              ok: false,
              errorCode: "EXEC_CANCELLED",
              errorMessage: "Operation was cancelled before completion",
              durationMs: Date.now() - started,
            };
          }
          return {
            type: "ws.rpc.res",
            rpcId: req.rpcId,
            opId: req.opId,
            ok: true,
            result: execOut.result,
            ...(execOut.imageContent ? { imageContent: execOut.imageContent } : {}),
            durationMs: Date.now() - started,
          };
        } catch (err: unknown) {
          if (err instanceof WorkspacePathError) {
            return {
              type: "ws.rpc.res",
              rpcId: req.rpcId,
              opId: req.opId,
              ok: false,
              errorCode: err.code,
              errorMessage: err.message,
              durationMs: Date.now() - started,
            };
          }
          if (err instanceof WorkspaceFileError) {
            return {
              type: "ws.rpc.res",
              rpcId: req.rpcId,
              opId: req.opId,
              ok: false,
              errorCode: err.code,
              errorMessage: err.message,
              ...(err.conflict ? { conflict: err.conflict } : {}),
              durationMs: Date.now() - started,
            };
          }
          if (err instanceof LocalExecError) {
            return {
              type: "ws.rpc.res",
              rpcId: req.rpcId,
              opId: req.opId,
              ok: false,
              errorCode: err.code,
              errorMessage: err.message,
              durationMs: Date.now() - started,
            };
          }
          return {
            type: "ws.rpc.res",
            rpcId: req.rpcId,
            opId: req.opId,
            ok: false,
            errorCode: "INTERNAL_ERROR",
            errorMessage: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - started,
          };
        }
      } finally {
        if (this.inFlightOps.get(opKey) === opCtrl) {
          this.inFlightOps.delete(opKey);
        }
      }
    };

    if (!sideEffect) {
      return executeFlow();
    }

    // Register in-flight BEFORE awaiting so concurrent identical opIds share one execution!
    const promise = executeFlow();
    const inFlightEntry: InFlightLedgerEntry = {
      argsHash,
      promise,
      recordedAtMs: Date.now(),
    };
    this.inFlightLedger.set(ledgerKey, inFlightEntry);

    try {
      const response = await promise;
      this.completedLedger.set(ledgerKey, {
        tool: req.tool,
        argsHash,
        response,
        recordedAtMs: Date.now(),
      });
      if (this.completedLedger.size > 5000) {
        const oldestKey = this.completedLedger.keys().next().value;
        if (oldestKey) this.completedLedger.delete(oldestKey);
      }
      return response;
    } finally {
      if (this.inFlightLedger.get(ledgerKey) === inFlightEntry) {
        this.inFlightLedger.delete(ledgerKey);
      }
    }
  }

  private async executeTool(
    ctx: BoundWorkspaceContext,
    req: WorkspaceRpcRequest,
    validatedPaths: ValidatedToolPaths,
    signal: AbortSignal,
  ): Promise<{ result: unknown; imageContent?: { mimeType: string; base64Data: string } }> {
    const a = req.args;
    const rowOptions = () =>
      optionalFields({
        offset: typeof a.offset === "number" ? a.offset : undefined,
        maxBytes: typeof a.maxBytes === "number" ? a.maxBytes : undefined,
        includeIgnored: Boolean(a.includeIgnored),
      });
    switch (req.tool) {
      case "workspace_info":
        return {
          result: {
            platform: this.capabilities.platform,
            arch: this.capabilities.arch,
            defaultShell: this.capabilities.defaultShell,
            availableShells: this.capabilities.shells,
            hasGit: this.capabilities.hasGit,
            hasPython: this.capabilities.hasPython,
            hasRipgrep: this.capabilities.hasRipgrep,
            caseInsensitiveFs: this.capabilities.caseInsensitiveFs,
            runtimeMode: ctx.runtimeMode,
            filesystemScope: ctx.filesystemScope,
            allowFullFilesystem: ctx.mapper.isFullFilesystemAllowed(),
            primaryWorkspaceDir: ctx.mapper.getPrimaryRoot().displayPath,
            roots: ctx.mapper.listRoots().map((r) => ({
              id: r.id,
              displayPath: r.displayPath,
              readOnly: r.readOnly,
            })),
          },
        };

      case "workspace_list_dir":
        return {
          result: await listDirOp(ctx.mapper, {
            path: validatedPaths.path ?? ".",
            ...rowOptions(),
            ...optionalFields({
              maxEntries: typeof a.maxEntries === "number" ? a.maxEntries : undefined,
            }),
          }),
        };

      case "workspace_stat":
        return { result: await statOp(ctx.mapper, { path: validatedPaths.path ?? ".", signal }) };

      case "workspace_mkdir":
        return {
          result: await mkdirOp(ctx.mapper, {
            path: validatedPaths.path!,
            signal,
          }),
        };

      case "workspace_move":
        return {
          result: await moveOp(ctx.mapper, {
            from: validatedPaths.from!,
            to: validatedPaths.to!,
            overwrite: Boolean(a.overwrite),
            signal,
          }),
        };

      case "workspace_delete":
        return {
          result: await deleteOp(ctx.mapper, {
            path: validatedPaths.path!,
            signal,
          }),
        };

      case "workspace_read_file":
        return {
          result: await readFileOp(ctx.mapper, {
            path: validatedPaths.path!,
            ...optionalFields({
              startLine: typeof a.startLine === "number" ? a.startLine : undefined,
              endLine: typeof a.endLine === "number" ? a.endLine : undefined,
              maxBytes: typeof a.maxBytes === "number" ? a.maxBytes : undefined,
              offsetBytes: typeof a.offsetBytes === "number" ? a.offsetBytes : undefined,
            }),
            numbered: typeof a.numbered === "boolean" ? a.numbered : true,
            ...(a.encoding === "utf-8" ||
            a.encoding === "gb18030" ||
            a.encoding === "gbk" ||
            a.encoding === "utf-16le"
              ? { encoding: a.encoding }
              : {}),
            signal,
          }),
        };

      case "workspace_write_file":
        return {
          result: await writeFileOp(ctx.mapper, {
            path: validatedPaths.path!,
            content: typeof a.content === "string" ? a.content : String(a.content ?? ""),
            ...(typeof a.expectedVersion === "string"
              ? { expectedVersion: a.expectedVersion }
              : {}),
            eol: a.eol === "lf" || a.eol === "crlf" || a.eol === "preserve" ? a.eol : "preserve",
            signal,
          }),
        };

      case "workspace_edit_file":
        return {
          result: await editFileOp(ctx.mapper, {
            path: validatedPaths.path!,
            oldText: typeof a.oldText === "string" ? a.oldText : String(a.oldText ?? ""),
            newText: typeof a.newText === "string" ? a.newText : String(a.newText ?? ""),
            replaceAll: Boolean(a.replaceAll),
            ...(typeof a.expectedVersion === "string"
              ? { expectedVersion: a.expectedVersion }
              : {}),
            signal,
          }),
        };

      case "workspace_view_image": {
        const img = await viewImageOp(ctx.mapper, { path: validatedPaths.path! });
        return { result: img.meta, imageContent: img.imageContent };
      }

      case "workspace_glob":
        return {
          result: await globFilesOp(ctx.mapper, {
            pattern: typeof a.pattern === "string" ? a.pattern : "**/*",
            path: validatedPaths.path ?? ".",
            ...rowOptions(),
            ...optionalFields({
              maxResults: typeof a.maxResults === "number" ? a.maxResults : undefined,
            }),
          }),
        };

      case "workspace_grep":
        return {
          result: await grepFilesOp(
            ctx.mapper,
            {
              pattern: typeof a.pattern === "string" ? a.pattern : "",
              path: validatedPaths.path ?? ".",
              ...optionalFields({ glob: typeof a.glob === "string" ? a.glob : undefined }),
              caseInsensitive: Boolean(a.caseInsensitive),
              fixedString: Boolean(a.fixedString),
              filesOnly: a.filesOnly === true,
              ...rowOptions(),
              ...optionalFields({
                maxResults: typeof a.maxResults === "number" ? a.maxResults : undefined,
              }),
            },
            { rgPath: this.execManager.rgPath },
          ),
        };

      case "workspace_exec":
        return {
          result: await this.execManager.exec(ctx.mapper, {
            leaseId: ctx.leaseId,
            workspaceId: ctx.workspaceId,
            ...optionalFields({ trustDomainKey: this.trustDomainKey }),
            threadId: ctx.threadId,
            ...optionalFields({ subagentThreadId: req.subagentThreadId }),
            command: typeof a.command === "string" ? a.command : "",
            ...optionalFields({ argv: Array.isArray(a.argv) ? a.argv.map(String) : undefined }),
            cwd: validatedPaths.cwd ?? ".",
            shell:
              a.shell === "auto" ||
              a.shell === "pwsh" ||
              a.shell === "powershell" ||
              a.shell === "bash" ||
              a.shell === "cmd"
                ? a.shell
                : "auto",
            ...optionalFields({
              timeoutMs: typeof a.timeoutMs === "number" ? a.timeoutMs : undefined,
            }),
            background: Boolean(a.background),
            ...optionalFields({
              maxOutputBytes: typeof a.maxOutputBytes === "number" ? a.maxOutputBytes : undefined,
            }),
            signal,
          }),
        };

      case "workspace_task_control":
        return {
          result: await this.execManager.controlTask({
            signal,
            leaseId: ctx.leaseId,
            workspaceId: ctx.workspaceId,
            workspaceRootKey: ctx.mapper.resolve(".").canonicalKey,
            ...optionalFields({ trustDomainKey: this.trustDomainKey }),
            threadId: ctx.threadId,
            action:
              a.action === "list" ||
              a.action === "status" ||
              a.action === "output" ||
              a.action === "tail" ||
              a.action === "kill"
                ? a.action
                : "list",
            ...optionalFields({
              taskId: typeof a.taskId === "string" ? a.taskId : undefined,
              waitMs: typeof a.waitMs === "number" ? a.waitMs : undefined,
              offsetBytes: typeof a.offsetBytes === "number" ? a.offsetBytes : undefined,
              maxBytes: typeof a.maxBytes === "number" ? a.maxBytes : undefined,
              allowTaskCwd:
                ctx.filesystemScope === "workspace-only"
                  ? (cwdNative: string) => {
                      try {
                        return ctx.mapper.resolve(cwdNative).isInsideWorkspace;
                      } catch {
                        return false;
                      }
                    }
                  : undefined,
            }),
          }),
        };

      default:
        throw new Error(`Unsupported workspace tool: ${String(req.tool)}`);
    }
  }

  private cleanupMediaTransfer(transferId: string, reason = "aborted"): void {
    const tr = this.activeMediaTransfers.get(transferId);
    if (!tr) return;
    tr.aborted = true;
    this.activeMediaTransfers.delete(transferId);
    clearTimeout(tr.timer);
    if (!tr.abortController.signal.aborted) {
      tr.abortController.abort(new Error(reason));
    }
    if (tr.fd !== null) {
      try {
        fs.closeSync(tr.fd);
      } catch {
        // ignore
      }
      tr.fd = null;
    }
    if (tr.tmpPath) {
      try {
        if (fs.existsSync(tr.tmpPath)) fs.unlinkSync(tr.tmpPath);
      } catch {
        // ignore
      }
      tr.tmpPath = "";
    }
  }

  abortMediaTransfersForScope(
    scope: { threadId?: string; leaseId?: string },
    reason = "aborted",
  ): void {
    for (const [transferId, tr] of [...this.activeMediaTransfers.entries()]) {
      if (scope.threadId && tr.threadId !== scope.threadId) continue;
      if (scope.leaseId && tr.leaseId !== scope.leaseId) continue;
      this.cleanupMediaTransfer(transferId, reason);
    }
  }

  abortAllMediaTransfers(reason = "disconnected"): void {
    for (const transferId of [...this.activeMediaTransfers.keys()]) {
      this.cleanupMediaTransfer(transferId, reason);
    }
  }

  async handleMediaTransfer(msg: WorkspaceMediaTransferMessage): Promise<WorkspaceMediaAckMessage> {
    const { transferId, phase } = msg;
    if (phase === "abort") {
      this.cleanupMediaTransfer(transferId, msg.reason ?? "Aborted by host");
      return { type: "ws.media.ack", transferId, ok: true };
    }

    if (phase === "start") {
      if (this.activeMediaTransfers.has(transferId)) {
        return {
          type: "ws.media.ack",
          transferId,
          ok: false,
          errorCode: "IDEMPOTENCY_MISMATCH",
          errorMessage: "Duplicate media transferId",
        };
      }
      const ctx = msg.threadId ? this.contexts.get(msg.threadId) : undefined;
      if (
        !ctx ||
        ctx.abortController.signal.aborted ||
        ctx.leaseId !== msg.leaseId ||
        ctx.leaseGeneration !== msg.leaseGeneration ||
        ctx.workspaceId !== msg.workspaceId
      ) {
        return {
          type: "ws.media.ack",
          transferId,
          ok: false,
          errorCode: "LEASE_STALE",
          errorMessage: "Workspace binding does not match active lease for media transfer",
        };
      }
      const expectedBytes =
        typeof msg.expectedBytes === "number" && Number.isInteger(msg.expectedBytes)
          ? msg.expectedBytes
          : 0;
      if (expectedBytes <= 0) {
        return {
          type: "ws.media.ack",
          transferId,
          ok: false,
          errorCode: "INTERNAL_ERROR",
          errorMessage: "Media transfer start requires positive expectedBytes",
        };
      }
      if (expectedBytes > MAX_MEDIA_TRANSFER_BYTES) {
        return {
          type: "ws.media.ack",
          transferId,
          ok: false,
          errorCode: "FILE_TOO_LARGE",
          errorMessage: `Media file exceeds maximum limit (${MAX_MEDIA_TRANSFER_BYTES} bytes)`,
        };
      }
      let resolved: ReturnType<WorkspacePathMapper["resolve"]>;
      try {
        resolved = ctx.mapper.resolve(String(msg.path ?? ""));
      } catch (err: unknown) {
        return {
          type: "ws.media.ack",
          transferId,
          ok: false,
          errorCode: err instanceof WorkspacePathError ? err.code : "PATH_DENIED",
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
      // Fixes P0-R2-01: Reject non-boolean overwrite on client bridge as well!
      if (msg.overwrite !== undefined && typeof msg.overwrite !== "boolean") {
        return {
          type: "ws.media.ack",
          transferId,
          ok: false,
          errorCode: "PATH_INVALID",
          errorMessage: 'Media transfer field "overwrite" must be a boolean',
        };
      }
      const overwrite = msg.overwrite === true;

      // Fixes P1-R2-06 + P1-R3-01 + P1-R6-01B: Check completedMediaOps idempotency ledger BEFORE
      // concurrency caps or current filesystem state so an already-committed opId always replays cleanly!
      const mediaOpId =
        typeof msg.opId === "string" && msg.opId.trim() ? msg.opId.trim() : undefined;
      const resourceFingerprint =
        typeof msg.resourceFingerprint === "string" ? msg.resourceFingerprint.trim() : "";
      const mediaOpArgsHash = mediaOpId
        ? crypto
            .createHash("sha256")
            .update(
              JSON.stringify({
                resourceFingerprint,
                path: resolved.virtualPath,
                expectedBytes,
                overwrite,
              }),
            )
            .digest("hex")
        : undefined;
      if (mediaOpId && mediaOpArgsHash) {
        const nowMs = Date.now();
        const cutoff = nowMs - 10 * 60 * 1000;
        for (const [k, v] of this.completedMediaOps.entries()) {
          if (v.ts < cutoff || this.completedMediaOps.size > 256) this.completedMediaOps.delete(k);
          else break;
        }
        const opKey = `${ctx.leaseId}:${ctx.threadId}:${mediaOpId}`;
        const prev = this.completedMediaOps.get(opKey);
        if (prev) {
          if (prev.argsHash !== mediaOpArgsHash) {
            return {
              type: "ws.media.ack",
              transferId,
              ok: false,
              errorCode: "IDEMPOTENCY_MISMATCH",
              errorMessage: `Media operation ${mediaOpId} already committed with different arguments`,
            };
          }
          return {
            ...prev.ack,
            transferId,
            replayed: true,
          };
        }
      }

      if (this.activeMediaTransfers.size >= MAX_ACTIVE_MEDIA_TRANSFERS) {
        return {
          type: "ws.media.ack",
          transferId,
          ok: false,
          errorCode: "INTERNAL_ERROR",
          errorMessage: "Too many concurrent media transfers",
        };
      }
      // Reject existing directory up front before downloading bytes (Fixes P1-07)
      try {
        const existingStat = fs.lstatSync(resolved.nativePath);
        if (existingStat.isDirectory()) {
          return {
            type: "ws.media.ack",
            transferId,
            ok: false,
            errorCode: "PATH_INVALID",
            errorMessage: `Destination path is an existing directory (${resolved.virtualPath})`,
          };
        }
      } catch {
        // does not exist yet
      }

      if (!overwrite && fs.existsSync(resolved.nativePath)) {
        return {
          type: "ws.media.ack",
          transferId,
          ok: false,
          errorCode: "VERSION_CONFLICT",
          errorMessage: `Destination file already exists (${resolved.virtualPath}); pass overwrite=true to replace.`,
        };
      }

      // Reserve slot BEFORE async approval so concurrent approvals cannot bypass MAX_ACTIVE_MEDIA_TRANSFERS
      // and host aborts / lease unbinds cancel pending approvals cleanly (Fixes P1-05).
      const snapCtxAbort = ctx.abortController.signal;
      const snapLeaseGeneration = ctx.leaseGeneration;
      const transferAbort = new AbortController();
      const timer = setTimeout(() => {
        this.cleanupMediaTransfer(transferId, "Media transfer idle timeout");
      }, MEDIA_TRANSFER_IDLE_TIMEOUT_MS);
      timer.unref?.();
      const entry: ActiveMediaTransfer = {
        transferId,
        ...(mediaOpId
          ? { opId: mediaOpId, ...(mediaOpArgsHash ? { opArgsHash: mediaOpArgsHash } : {}) }
          : {}),
        threadId: ctx.threadId,
        leaseId: ctx.leaseId,
        leaseGeneration: snapLeaseGeneration,
        state: "pending_approval",
        aborted: false,
        abortController: transferAbort,
        fd: null,
        tmpPath: "",
        finalPath: resolved.nativePath,
        normalizedPath: resolved.virtualPath,
        expectedBytes,
        writtenBytes: 0,
        nextSeq: 0,
        overwrite,
        hash: crypto.createHash("sha256"),
        timer,
      };
      this.activeMediaTransfers.set(transferId, entry);

      const needsApproval = requiresApprovalForMode(
        ctx.runtimeMode,
        "workspace_save_media",
        { path: msg.path, overwrite },
        !resolved.isInsideWorkspace,
        ctx.filesystemScope,
      );
      if (needsApproval) {
        if (!this.approvalCallback) {
          this.cleanupMediaTransfer(transferId, "No approval handler");
          return {
            type: "ws.media.ack",
            transferId,
            ok: false,
            errorCode: "PERMISSION_DENIED",
            errorMessage:
              "Approval required to save media file, but no approval handler is registered.",
          };
        }
        const combinedSignal =
          typeof AbortSignal.any === "function"
            ? AbortSignal.any([snapCtxAbort, transferAbort.signal])
            : transferAbort.signal;
        const onCtxAbort = () => {
          if (!transferAbort.signal.aborted) transferAbort.abort(snapCtxAbort.reason);
        };
        if (snapCtxAbort.aborted) onCtxAbort();
        else snapCtxAbort.addEventListener("abort", onCtxAbort, { once: true });

        let decision: "accept" | "acceptForSession" | "decline";
        try {
          decision = await this.approvalCallback({
            threadId: ctx.threadId,
            leaseId: ctx.leaseId,
            leaseGeneration: snapLeaseGeneration,
            workspaceDir: ctx.mapper.getPrimaryRoot().displayPath,
            tool: "workspace_save_media",
            args: { path: msg.path, expectedBytes, mimeType: msg.mimeType, overwrite },
            clientDisplayPath: resolved.nativePath,
            isOutsideWorkspace: !resolved.isInsideWorkspace,
            canAcceptForSession: false,
            signal: combinedSignal,
          });
        } catch (err: unknown) {
          // Fixes P0-04: Never allow rejected approvalCallback promise to crash client process!
          const wasAborted = entry.aborted || snapCtxAbort.aborted || transferAbort.signal.aborted;
          this.cleanupMediaTransfer(transferId, "Approval callback failed");
          return {
            type: "ws.media.ack",
            transferId,
            ok: false,
            errorCode: wasAborted ? "EXEC_CANCELLED" : "PERMISSION_DENIED",
            errorMessage: err instanceof Error ? err.message : "Approval failed for media transfer",
          };
        } finally {
          snapCtxAbort.removeEventListener("abort", onCtxAbort);
        }

        const currentCtx = this.contexts.get(ctx.threadId);
        if (
          entry.aborted ||
          this.activeMediaTransfers.get(transferId) !== entry ||
          currentCtx !== ctx ||
          currentCtx.leaseGeneration !== snapLeaseGeneration ||
          snapCtxAbort.aborted ||
          transferAbort.signal.aborted
        ) {
          this.cleanupMediaTransfer(transferId, "Cancelled or lease stale during approval");
          return {
            type: "ws.media.ack",
            transferId,
            ok: false,
            errorCode:
              entry.aborted || transferAbort.signal.aborted ? "EXEC_CANCELLED" : "LEASE_STALE",
            errorMessage:
              "Workspace lease changed or media transfer cancelled while awaiting approval.",
          };
        }
        if (decision === "decline") {
          this.cleanupMediaTransfer(transferId, "User declined");
          return {
            type: "ws.media.ack",
            transferId,
            ok: false,
            errorCode: "PERMISSION_DENIED",
            errorMessage: "User declined saving media file to workspace.",
          };
        }
      }

      try {
        const parentDir = path.dirname(resolved.nativePath);
        fs.mkdirSync(parentDir, { recursive: true });
        const tmpPath = path.join(
          parentDir,
          `.t3rw-media-${crypto.randomBytes(6).toString("hex")}.tmp`,
        );
        const fd = fs.openSync(tmpPath, "wx", 0o600);
        entry.fd = fd;
        entry.tmpPath = tmpPath;
        entry.state = "writing";
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          this.cleanupMediaTransfer(transferId, "Media transfer idle timeout");
        }, MEDIA_TRANSFER_IDLE_TIMEOUT_MS);
        entry.timer.unref?.();
        return { type: "ws.media.ack", transferId, ok: true };
      } catch (err: unknown) {
        this.cleanupMediaTransfer(transferId, "Failed to open staged temp file");
        return {
          type: "ws.media.ack",
          transferId,
          ok: false,
          errorCode: "INTERNAL_ERROR",
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const tr = this.activeMediaTransfers.get(transferId);
    if (!tr || tr.state !== "writing" || tr.fd === null || tr.aborted) {
      return {
        type: "ws.media.ack",
        transferId,
        ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
        ok: false,
        errorCode: "NOT_FOUND",
        errorMessage: "Unknown or closed media transfer",
      };
    }

    if (phase === "chunk") {
      const seq = msg.seq ?? -1;
      if (seq !== tr.nextSeq) {
        this.cleanupMediaTransfer(transferId, "Out-of-order chunk");
        return {
          type: "ws.media.ack",
          transferId,
          seq,
          ok: false,
          errorCode: "INTERNAL_ERROR",
          errorMessage: `Out-of-order media chunk (expected ${tr.nextSeq}, got ${seq})`,
        };
      }
      try {
        const rawB64 = String(msg.dataBase64 ?? "");
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(rawB64) || rawB64.length % 4 !== 0) {
          throw new Error("Invalid base64 payload in media chunk");
        }
        const buf = Buffer.from(rawB64, "base64");
        if (
          tr.writtenBytes + buf.length > MAX_MEDIA_TRANSFER_BYTES ||
          tr.writtenBytes + buf.length > tr.expectedBytes
        ) {
          this.cleanupMediaTransfer(transferId, "Chunk exceeded expected size");
          return {
            type: "ws.media.ack",
            transferId,
            seq,
            ok: false,
            errorCode: "FILE_TOO_LARGE",
            errorMessage: "Media chunk exceeded expected size limit",
          };
        }
        if (buf.length > 0) {
          // Fixes P0-03: Loop writeSync until all bytes hit disk; reject short/zero writes before updating hash!
          writeBufferFullySync(tr.fd, buf);
          tr.hash.update(buf);
          tr.writtenBytes += buf.length;
        }
        tr.nextSeq += 1;
        clearTimeout(tr.timer);
        tr.timer = setTimeout(() => {
          this.cleanupMediaTransfer(transferId, "Media transfer idle timeout");
        }, MEDIA_TRANSFER_IDLE_TIMEOUT_MS);
        tr.timer.unref?.();
        return { type: "ws.media.ack", transferId, seq, ok: true };
      } catch (err: unknown) {
        this.cleanupMediaTransfer(transferId, "Chunk write failed");
        return {
          type: "ws.media.ack",
          transferId,
          seq,
          ok: false,
          errorCode: "INTERNAL_ERROR",
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (phase === "commit") {
      clearTimeout(tr.timer);
      this.activeMediaTransfers.delete(transferId);
      const fd = tr.fd;
      const tmpPath = tr.tmpPath;
      tr.fd = null;
      tr.tmpPath = "";
      let fdClosed = false;
      const closeFdStrict = () => {
        if (fdClosed) return;
        fdClosed = true;
        fs.closeSync(fd);
      };
      const closeFdBestEffort = () => {
        if (fdClosed) return;
        fdClosed = true;
        try {
          fs.closeSync(fd);
        } catch {
          // Best-effort cleanup on error path without masking original error
        }
      };
      try {
        // Verify lease is still active & matching generation before committing to disk
        const currentCtx = this.contexts.get(tr.threadId);
        if (
          !currentCtx ||
          currentCtx.leaseId !== tr.leaseId ||
          currentCtx.leaseGeneration !== tr.leaseGeneration ||
          currentCtx.abortController.signal.aborted
        ) {
          closeFdBestEffort();
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
          return {
            type: "ws.media.ack",
            transferId,
            ok: false,
            errorCode: "LEASE_STALE",
            errorMessage: "Workspace lease changed or closed before media commit",
          };
        }
        // Fixes P0-03, P0-05, P1-R2-05 & P0-R3-01:
        // Verify staged disk size, ALWAYS close fd on fstatSync error, and PROPAGATE fs.closeSync EIO on normal commit!
        let stagedSize = -1;
        let fstatErr: unknown = null;
        try {
          stagedSize = fs.fstatSync(fd).size;
        } catch (err) {
          fstatErr = err;
        }
        if (fstatErr !== null) {
          closeFdBestEffort();
          throw fstatErr;
        }
        closeFdStrict();
        const commitExpected =
          typeof msg.expectedBytes === "number" && Number.isInteger(msg.expectedBytes)
            ? msg.expectedBytes
            : 0;
        if (
          tr.writtenBytes <= 0 ||
          commitExpected <= 0 ||
          tr.writtenBytes !== tr.expectedBytes ||
          tr.writtenBytes !== commitExpected ||
          stagedSize !== tr.writtenBytes
        ) {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
          return {
            type: "ws.media.ack",
            transferId,
            ok: false,
            errorCode: "INTERNAL_ERROR",
            errorMessage: `Incomplete or mismatched media file (initial=${tr.expectedBytes}, commit=${commitExpected}, written=${tr.writtenBytes}, disk=${stagedSize})`,
          };
        }
        const digest = tr.hash.digest("hex");
        if (!msg.sha256 || msg.sha256 !== digest) {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
          return {
            type: "ws.media.ack",
            transferId,
            ok: false,
            errorCode: "INTERNAL_ERROR",
            errorMessage: "Media transfer SHA-256 checksum mismatch",
          };
        }
        // Fixes P1-07: Atomic non-clobbering publish when overwrite=false!
        publishMediaFileSync(tmpPath, tr.finalPath, tr.overwrite);
        const successAck: WorkspaceMediaAckMessage = {
          type: "ws.media.ack",
          transferId,
          ok: true,
          path: tr.normalizedPath,
          clientPath: tr.finalPath,
          bytes: tr.writtenBytes,
          sha256: digest,
        };
        if (tr.opId && tr.opArgsHash) {
          this.completedMediaOps.set(`${tr.leaseId}:${tr.threadId}:${tr.opId}`, {
            argsHash: tr.opArgsHash,
            ack: successAck,
            ts: Date.now(),
          });
        }
        return successAck;
      } catch (err: unknown) {
        closeFdBestEffort();
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        const errCode = (err as NodeJS.ErrnoException)?.code;
        return {
          type: "ws.media.ack",
          transferId,
          ok: false,
          errorCode:
            errCode === "EEXIST"
              ? "VERSION_CONFLICT"
              : errCode === "EISDIR"
                ? "PATH_INVALID"
                : "INTERNAL_ERROR",
          errorMessage:
            errCode === "EEXIST"
              ? `Destination file already exists (${tr.normalizedPath})`
              : err instanceof Error
                ? err.message
                : String(err),
        };
      }
    }

    return {
      type: "ws.media.ack",
      transferId,
      ok: false,
      errorCode: "INTERNAL_ERROR",
      errorMessage: `Unsupported media transfer phase: ${String(phase)}`,
    };
  }
}
