import * as crypto from "node:crypto";
import * as path from "node:path";
import type {
  FilesystemScope,
  RuntimeMode,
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

const FILE_EDIT_TOOLS = new Set<WorkspaceToolName>([
  "workspace_write_file",
  "workspace_edit_file",
  "workspace_mkdir",
  "workspace_move",
  "workspace_delete",
]);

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
    (tool === "workspace_write_file" || tool === "workspace_edit_file" || tool === "workspace_mkdir")
  ) {
    return false;
  }
  return true;
}

interface LedgerEntry {
  argsHash: string;
  state: "in_flight" | "settled";
  promise?: Promise<WorkspaceRpcResponse>;
  response?: WorkspaceRpcResponse;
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
      throw new WorkspacePathError("PATH_INVALID", `Tool ${tool} field "${field}" must be a string`);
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
    case "workspace_view_image": {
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
const sharedLocalExecManager = new LocalExecManager();

export class LocalWorkspaceBridge {
  private readonly contexts = new Map<string, BoundWorkspaceContext>();
  private readonly ledger = new Map<string, LedgerEntry>();
  private readonly inFlightOps = new Map<string, AbortController>();
  /** Bounded tombstone set so cancellation arriving BEFORE ws.rpc.req prevents execution (Fixes P0-08!) */
  private readonly cancelledOps = new Map<string, number>();
  private readonly execManager: LocalExecManager;
  private readonly approvalCallback?: ClientApprovalCallback;
  private readonly trustDomainKey?: string;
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
      opts?.execManager ?? (opts?.isolatedExecManager ? new LocalExecManager() : sharedLocalExecManager);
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
    for (const ctx of this.contexts.values()) {
      ctx.abortController.abort(new Error(reason));
    }
  }

  /**
   * Permanently unbinds ALL threads on this device (used on 4003 device revoke / 4009 supersede).
   */
  unbindAll(killBackground = false): void {
    for (const threadId of [...this.contexts.keys()]) {
      this.unbindThread(threadId, killBackground);
    }
  }

  unbindThread(threadId: string, killBackground = false): void {
    const existing = this.contexts.get(threadId);
    if (existing) {
      existing.abortController.abort(new Error("Thread unbound"));
      if (killBackground) {
        void this.execManager.killAllForLease(threadId, existing.leaseId);
      } else {
        void this.execManager.cancelForegroundForScope({ threadId, leaseId: existing.leaseId });
      }
      this.contexts.delete(threadId);
    }
  }

  async cancelThreadForegroundTasks(
    threadId: string,
    opts?: { subagentThreadId?: string },
  ): Promise<number> {
    const ctx = this.contexts.get(threadId);
    return this.execManager.cancelForegroundForScope({
      threadId,
      leaseId: ctx?.leaseId,
      subagentThreadId: opts?.subagentThreadId,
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

    const sideEffect = isSideEffectTool(req.tool, req.args);
    const argsHash = hashArgs(req.tool, req.args);
    const ledgerKey = `${req.leaseId}:${req.threadId}:${req.opId}`;

    // CONCURRENT IN-FLIGHT IDEMPOTENCY DEDUPLICATION (fixes P0-07!)
    if (sideEffect) {
      const existing = this.ledger.get(ledgerKey);
      if (existing) {
        if (existing.argsHash !== argsHash) {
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
        if (existing.state === "in_flight" && existing.promise) {
          const settled = await existing.promise;
          return { ...settled, rpcId: req.rpcId, replayed: true };
        }
        if (existing.response) {
          return { ...existing.response, rpcId: req.rpcId, replayed: true };
        }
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

      const targetsToCheck: Array<{ raw: string; entryMode: boolean }> = [...validatedPaths.targets];
      // P1-02: For workspace_task_control targeting a specific task (non-kill), re-authorize against the task's original cwd!
      if (req.tool === "workspace_task_control") {
        const action = typeof req.args.action === "string" ? req.args.action : "list";
        const taskId = typeof req.args.taskId === "string" ? req.args.taskId : undefined;
        if (taskId && action !== "kill") {
          const taskCwd = this.execManager.getTaskCwdForScope({
            leaseId: ctx.leaseId,
            workspaceId: ctx.workspaceId,
            workspaceRootKey: ctx.mapper.resolve(".").canonicalKey,
            trustDomainKey: this.trustDomainKey,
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
        const baseKey =
          isUnscopedDangerous
            ? null
            : req.tool === "workspace_move"
              ? "workspace_move:no_overwrite"
              : req.tool;
        const approvalKey = baseKey === null || isOutsideWorkspace ? null : `inside:${baseKey}`;
        const canAcceptForSession =
          !isOutsideWorkspace && approvalKey !== null && !req.subagentThreadId;
        const alreadyApproved = canAcceptForSession && ctx.sessionApprovedTools.has(approvalKey);

        if (!alreadyApproved) {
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
            (targetsToCheck[0] ? ctx.mapper.toClientDisplayPath(targetsToCheck[0].raw) : undefined);
          const decision = await this.approvalCallback({
            threadId: req.threadId,
            leaseId: req.leaseId,
            leaseGeneration: req.leaseGeneration,
            opId: req.opId,
            workspaceDir: ctx.mapper.getPrimaryRoot().displayPath,
            tool: req.tool,
            args: req.args,
            clientDisplayPath: primaryDisplay,
            isOutsideWorkspace,
            canAcceptForSession,
            subagentThreadId: req.subagentThreadId,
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
    const entry: LedgerEntry = {
      argsHash,
      state: "in_flight",
      promise,
      recordedAtMs: Date.now(),
    };
    this.ledger.set(ledgerKey, entry);

    const response = await promise;
    entry.state = "settled";
    entry.response = response;
    delete entry.promise;

    if (this.ledger.size > 5000) {
      const oldestKey = this.ledger.keys().next().value;
      if (oldestKey) this.ledger.delete(oldestKey);
    }
    return response;
  }

  private async executeTool(
    ctx: BoundWorkspaceContext,
    req: WorkspaceRpcRequest,
    validatedPaths: ValidatedToolPaths,
    signal: AbortSignal,
  ): Promise<{ result: unknown; imageContent?: { mimeType: string; base64Data: string } }> {
    const a = req.args;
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
            maxEntries: typeof a.maxEntries === "number" ? a.maxEntries : undefined,
            includeIgnored: Boolean(a.includeIgnored),
          }),
        };

      case "workspace_stat":
        return { result: await statOp(ctx.mapper, { path: validatedPaths.path ?? "." }) };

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
            startLine: typeof a.startLine === "number" ? a.startLine : undefined,
            endLine: typeof a.endLine === "number" ? a.endLine : undefined,
            maxBytes: typeof a.maxBytes === "number" ? a.maxBytes : undefined,
            numbered: typeof a.numbered === "boolean" ? a.numbered : true,
            encoding:
              a.encoding === "utf-8" ||
              a.encoding === "gb18030" ||
              a.encoding === "gbk" ||
              a.encoding === "utf-16le"
                ? a.encoding
                : undefined,
          }),
        };

      case "workspace_write_file":
        return {
          result: await writeFileOp(ctx.mapper, {
            path: validatedPaths.path!,
            content: typeof a.content === "string" ? a.content : String(a.content ?? ""),
            expectedVersion: typeof a.expectedVersion === "string" ? a.expectedVersion : undefined,
            eol:
              a.eol === "lf" || a.eol === "crlf" || a.eol === "preserve"
                ? a.eol
                : "preserve",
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
            expectedVersion: typeof a.expectedVersion === "string" ? a.expectedVersion : undefined,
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
            maxResults: typeof a.maxResults === "number" ? a.maxResults : undefined,
            includeIgnored: Boolean(a.includeIgnored),
          }),
        };

      case "workspace_grep":
        return {
          result: await grepFilesOp(
            ctx.mapper,
            {
              pattern: typeof a.pattern === "string" ? a.pattern : "",
              path: validatedPaths.path ?? ".",
              glob: typeof a.glob === "string" ? a.glob : undefined,
              caseInsensitive: Boolean(a.caseInsensitive),
              fixedString: Boolean(a.fixedString),
              maxResults: typeof a.maxResults === "number" ? a.maxResults : undefined,
              includeIgnored: Boolean(a.includeIgnored),
            },
            { rgPath: this.execManager.rgPath },
          ),
        };

      case "workspace_exec":
        return {
          result: await this.execManager.exec(ctx.mapper, {
            leaseId: ctx.leaseId,
            workspaceId: ctx.workspaceId,
            trustDomainKey: this.trustDomainKey,
            threadId: ctx.threadId,
            subagentThreadId: req.subagentThreadId,
            command: typeof a.command === "string" ? a.command : "",
            argv: Array.isArray(a.argv) ? a.argv.map(String) : undefined,
            cwd: validatedPaths.cwd ?? ".",
            shell:
              a.shell === "auto" ||
              a.shell === "pwsh" ||
              a.shell === "powershell" ||
              a.shell === "bash" ||
              a.shell === "cmd"
                ? a.shell
                : "auto",
            timeoutMs: typeof a.timeoutMs === "number" ? a.timeoutMs : undefined,
            background: Boolean(a.background),
            maxOutputBytes: typeof a.maxOutputBytes === "number" ? a.maxOutputBytes : undefined,
            signal,
          }),
        };

      case "workspace_task_control":
        return {
          result: await this.execManager.controlTask({
            leaseId: ctx.leaseId,
            workspaceId: ctx.workspaceId,
            workspaceRootKey: ctx.mapper.resolve(".").canonicalKey,
            trustDomainKey: this.trustDomainKey,
            threadId: ctx.threadId,
            action:
              a.action === "list" ||
              a.action === "status" ||
              a.action === "output" ||
              a.action === "tail" ||
              a.action === "kill"
                ? a.action
                : "list",
            taskId: typeof a.taskId === "string" ? a.taskId : undefined,
            offsetBytes: typeof a.offsetBytes === "number" ? a.offsetBytes : undefined,
            maxBytes: typeof a.maxBytes === "number" ? a.maxBytes : undefined,
            allowTaskCwd:
              ctx.filesystemScope === "workspace-only"
                ? (cwdNative) => {
                    try {
                      return ctx.mapper.resolve(cwdNative).isInsideWorkspace;
                    } catch {
                      return false;
                    }
                  }
                : undefined,
          }),
        };

      default:
        throw new Error(`Unsupported workspace tool: ${String(req.tool)}`);
    }
  }
}
