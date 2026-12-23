import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  resolveProviderRemoteExecutionMode,
  type AntigravitySettings,
} from "@t3tools/contracts";
import type { SessionPurpose } from "@t3tools/remote-workspace/client";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  acquirePooledRemoteClient,
  getActiveLocalMcpTargetsForDriver,
  getActiveRemoteFilesystemScope,
  resolveRemoteWorkspaceConfig,
  subscribeRemoteFilesystemScopeChanges,
  type RemoteAgyProxyHandleLike,
  type RemoteFilesystemScope,
  type ResolvedRemoteCodexConfig,
  type WorkspacePathMapperLike,
} from "./RemoteCodexAppServerClient.ts";

const textEncoder = new TextEncoder();

/** Virtual PID base outside realistic low local PIDs; taskkill is intercepted as a no-op anyway. */
let nextVirtualPid = 900_000;

export function isRemoteAntigravitySettings(
  settings:
    | (Pick<AntigravitySettings, "remoteWorkspaceUrl"> & {
        readonly remoteExecutionMode?: string | undefined;
      })
    | null
    | undefined,
): boolean {
  return (
    resolveProviderRemoteExecutionMode(settings) === "remote" &&
    Boolean(settings?.remoteWorkspaceUrl && settings.remoteWorkspaceUrl.trim().length > 0)
  );
}

export function resolveRemoteAntigravityConfig(
  settings: AntigravitySettings,
): ResolvedRemoteCodexConfig {
  return resolveRemoteWorkspaceConfig(settings, "Antigravity");
}

export interface RemoteAgyProbeResult {
  readonly available: boolean;
  readonly proxyEnforced: boolean;
  readonly hostName: string;
  readonly version?: string;
  readonly reason?: string;
}

/**
 * Probes the Remote Workspace Host for Antigravity (`agy`) availability & egress verification
 * WITHOUT requiring a local `agy` CLI binary or local Node runtime on Client B!
 */
export async function probeRemoteAgyHost(
  settings: AntigravitySettings,
): Promise<RemoteAgyProbeResult> {
  const cfg = resolveRemoteAntigravityConfig(settings);
  const pooled = await acquirePooledRemoteClient(cfg);
  try {
    const caps = pooled.entry.client.capabilities;
    const agyEngine = caps?.engines?.find((e) => e.kind === "agy");
    return {
      available: Boolean(agyEngine?.available),
      proxyEnforced: Boolean(agyEngine?.proxyEnforced),
      hostName: pooled.entry.client.remoteHostName || cfg.serverUrl,
      ...(agyEngine?.version ? { version: agyEngine.version } : {}),
      ...(agyEngine?.reason ? { reason: agyEngine.reason } : {}),
    };
  } finally {
    pooled.release();
  }
}

function makeSystemPlatformError(method: string, cause: unknown): PlatformError.PlatformError {
  return PlatformError.systemError({
    _tag: "Unknown",
    module: "ChildProcess",
    method,
    description: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

// ---------- Strict shared MCP identity & full-parameter operation-binding helpers (Fixes P0-02, P0-04, P0-R6-03!) ----------

const KNOWN_WORKSPACE_TOOLS = new Set<string>([
  "workspace_info",
  "workspace_list_dir",
  "workspace_stat",
  "workspace_mkdir",
  "workspace_move",
  "workspace_delete",
  "workspace_read_file",
  "workspace_write_file",
  "workspace_edit_file",
  "workspace_view_image",
  "workspace_glob",
  "workspace_grep",
  "workspace_exec",
  "workspace_task_control",
]);

const EAGER_WORKSPACE_TITLE_RE = /^Run mcp_workspace_(?<tool>[A-Za-z0-9_]+)\??$/i;
const PROXIED_MCP_TITLE_RE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/i;
const PREFIXED_WORKSPACE_NAME_RE = /^(?:mcp__workspace__|mcp_workspace_)(?<tool>[A-Za-z0-9_]+)$/i;

/**
 * Normalizes a workspace path for operation-bound approval digests WITHOUT stripping valid
 * leading/trailing filename whitespace (e.g. `" demo.txt"` !== `"demo.txt"`! Fixes P0-R8-03!).
 * When a live `WorkspacePathMapper` is available, delegates directly to `resolve()` / `resolveEntry()`
 * so approval identity and execution identity share the EXACT same canonical path semantics!
 */
function normalizePathToken(
  v: unknown,
  pathMapper?: WorkspacePathMapperLike | null,
  mode: "resolve" | "resolveEntry" = "resolve",
): string {
  if (typeof v !== "string") return "";
  if (v.length === 0 || v.trim().length === 0 || v.includes("\0")) return "";
  if (pathMapper) {
    try {
      const resolved = mode === "resolveEntry" ? pathMapper.resolveEntry(v) : pathMapper.resolve(v);
      return resolved.canonicalKey;
    } catch {
      return "";
    }
  }
  const slashNorm = v.replaceAll("\\", "/");
  const normalized = NodePath.posix.normalize(slashNorm).replace(/\/+$/, "");
  if (normalized === "" || normalized === ".." || normalized.startsWith("../")) {
    return "";
  }
  const clean = normalized === "." ? "." : normalized.replace(/^\.\//, "");
  // Preserve exact case on case-sensitive Linux filesystems; fold only on win32/darwin (Fixes P1-02!)
  return process.platform === "win32" || process.platform === "darwin" ? clean.toLowerCase() : clean;
}

function sha256Canonical(obj: unknown): string {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(obj), "utf8").digest("hex");
}

/**
 * Computes a deterministic FULL-PARAMETER operation digest for a `workspace_*` tool call
 * including content, eol, bom, expectedVersion, edits, command/argv/shell/timeoutMs/background (Fixes P0-R6-03, P1-02 & P0-R8-03!)
 */
export function computeWorkspaceOperationTargetKey(
  toolName: string,
  args: Record<string, unknown> | undefined,
  pathMapper?: WorkspacePathMapperLike | null,
): string | null {
  if (!args || typeof args !== "object") return null;
  const tool = toolName.toLowerCase();
  if (tool === "workspace_write_file") {
    const p = normalizePathToken(args.path, pathMapper, "resolve");
    if (!p || typeof args.content !== "string") return null;
    return `write:${sha256Canonical({
      path: p,
      content: args.content,
      expectedVersion: typeof args.expectedVersion === "string" ? args.expectedVersion : null,
      createOnly: Boolean(args.createOnly),
      eol: typeof args.eol === "string" ? args.eol : null,
      bom: typeof args.bom === "boolean" ? args.bom : null,
    })}`;
  }
  if (tool === "workspace_edit_file") {
    const p = normalizePathToken(args.path, pathMapper, "resolve");
    if (!p) return null;
    const hasEditPayload =
      typeof args.oldText === "string" ||
      typeof args.newText === "string" ||
      Array.isArray(args.edits);
    if (!hasEditPayload) return null;
    return `edit:${sha256Canonical({
      path: p,
      oldText: typeof args.oldText === "string" ? args.oldText : null,
      newText: typeof args.newText === "string" ? args.newText : null,
      edits: Array.isArray(args.edits) ? args.edits : null,
      expectedVersion: typeof args.expectedVersion === "string" ? args.expectedVersion : null,
      replaceAll: Boolean(args.replaceAll),
    })}`;
  }
  if (tool === "workspace_delete") {
    const p = normalizePathToken(args.path, pathMapper, "resolveEntry");
    return p ? `${tool}:${p}` : null;
  }
  if (
    tool === "workspace_mkdir" ||
    tool === "workspace_read_file" ||
    tool === "workspace_view_image" ||
    tool === "workspace_stat"
  ) {
    const p = normalizePathToken(
      tool === "workspace_stat" && (args.path === undefined || args.path === "") ? "." : args.path,
      pathMapper,
      "resolve",
    );
    return p ? `${tool}:${p}` : null;
  }
  if (tool === "workspace_list_dir") {
    const p = normalizePathToken(
      args.path === undefined || args.path === "" ? "." : args.path,
      pathMapper,
      "resolve",
    );
    if (!p) return null;
    return `list:${sha256Canonical({
      path: p,
      maxEntries: typeof args.maxEntries === "number" ? args.maxEntries : null,
      includeIgnored: Boolean(args.includeIgnored),
    })}`;
  }
  if (tool === "workspace_glob") {
    const p = normalizePathToken(
      args.path === undefined || args.path === "" ? "." : args.path,
      pathMapper,
      "resolve",
    );
    if (!p) return null;
    return `glob:${sha256Canonical({
      path: p,
      pattern: typeof args.pattern === "string" ? args.pattern : "**/*",
      maxResults: typeof args.maxResults === "number" ? args.maxResults : null,
      includeIgnored: Boolean(args.includeIgnored),
    })}`;
  }
  if (tool === "workspace_grep") {
    const p = normalizePathToken(
      args.path === undefined || args.path === "" ? "." : args.path,
      pathMapper,
      "resolve",
    );
    if (!p) return null;
    return `grep:${sha256Canonical({
      path: p,
      pattern: typeof args.pattern === "string" ? args.pattern : "",
      glob: typeof args.glob === "string" ? args.glob : null,
      caseInsensitive: Boolean(args.caseInsensitive),
      fixedString: Boolean(args.fixedString),
      maxResults: typeof args.maxResults === "number" ? args.maxResults : null,
      includeIgnored: Boolean(args.includeIgnored),
    })}`;
  }
  if (tool === "workspace_move") {
    const from = normalizePathToken(args.from, pathMapper, "resolveEntry");
    const to = normalizePathToken(args.to, pathMapper, "resolveEntry");
    if (!from || !to) return null;
    let toExact: string | null = null;
    if (pathMapper && typeof args.to === "string") {
      try {
        toExact = pathMapper.resolveEntry(args.to).requestedNativePath;
      } catch {
        return null;
      }
    } else if (typeof args.to === "string") {
      toExact = args.to.replaceAll("\\", "/");
    }
    return `move:${sha256Canonical({ from, to, toExact, overwrite: args.overwrite === true })}`;
  }
  if (tool === "workspace_exec") {
    const cwdRaw = args.cwd === undefined || args.cwd === "" ? "." : args.cwd;
    const cwd = normalizePathToken(cwdRaw, pathMapper, "resolve");
    if (!cwd) return null;
    const argv = Array.isArray(args.argv) && args.argv.length > 0 ? args.argv.map(String) : null;
    const cmd = typeof args.command === "string" && args.command.trim() ? args.command.trim() : null;
    if (!argv && !cmd) return null;
    return `exec:${sha256Canonical({
      cwd,
      argv,
      command: cmd,
      shell: typeof args.shell === "string" ? args.shell.toLowerCase() : "auto",
      background: Boolean(args.background),
      timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : null,
    })}`;
  }
  if (tool === "workspace_task_control") {
    const action = typeof args.action === "string" ? args.action.toLowerCase() : "";
    const tid = typeof args.taskId === "string" ? args.taskId.trim() : "";
    return action ? `task:${action}:${tid}` : null;
  }
  return `tool:${tool}`;
}

/**
 * Extracts structured `(toolName, targetKey)` from an ACP `session/request_permission` payload.
 * Mirrors Host `extractBoundWorkspaceMcpTool` — rejects explicit server conflicts immediately (Fixes P0-04!).
 */
export function extractWorkspacePermissionBinding(
  params: Record<string, unknown>,
  pathMapper?: WorkspacePathMapperLike | null,
): {
  readonly toolName: string;
  readonly targetKey: string | null;
} | null {
  const toolCall = params.toolCall as Record<string, unknown> | undefined;
  if (!toolCall || typeof toolCall !== "object") return null;

  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  const rawName = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  const rawInput =
    toolCall.rawInput && typeof toolCall.rawInput === "object" && !Array.isArray(toolCall.rawInput)
      ? (toolCall.rawInput as Record<string, unknown>)
      : undefined;
  const meta =
    toolCall._meta && typeof toolCall._meta === "object" && !Array.isArray(toolCall._meta)
      ? (toolCall._meta as Record<string, unknown>)
      : undefined;

  // Reject immediately if ANY provided server identity field conflicts or is not "workspace"! (Fixes P0-04 & P1-02!)
  const serverFields = [
    typeof rawInput?.serverName === "string" && rawInput.serverName ? rawInput.serverName : null,
    typeof rawInput?.ServerName === "string" && rawInput.ServerName ? rawInput.ServerName : null,
    typeof meta?.mcpServer === "string" && meta.mcpServer ? meta.mcpServer : null,
  ].filter((v): v is string => v !== null);
  if (serverFields.some((s) => s !== "workspace")) {
    return null;
  }
  const rawServer = serverFields[0] ?? "";

  let resolvedTool: string | null = null;
  let effectiveArgs: Record<string, unknown> | undefined = rawInput;

  const toolFields = [
    typeof rawInput?.toolName === "string" && rawInput.toolName ? rawInput.toolName.toLowerCase() : null,
    typeof rawInput?.ToolName === "string" && rawInput.ToolName ? rawInput.ToolName.toLowerCase() : null,
  ].filter((v): v is string => v !== null);
  if (toolFields.length > 1 && new Set(toolFields).size > 1) {
    return null;
  }
  const rawTool = toolFields[0] ?? "";

  if (rawServer === "workspace") {
    const candidate = (rawTool || rawName).toLowerCase();
    if (!KNOWN_WORKSPACE_TOOLS.has(candidate)) return null;
    resolvedTool = candidate;
    const nested = rawInput?.arguments ?? rawInput?.Arguments;
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      effectiveArgs = nested as Record<string, unknown>;
    }
  }
  if (!resolvedTool && KNOWN_WORKSPACE_TOOLS.has(rawName.toLowerCase())) {
    resolvedTool = rawName.toLowerCase();
  }
  if (!resolvedTool) {
    const prefixed = PREFIXED_WORKSPACE_NAME_RE.exec(rawName);
    if (prefixed?.groups?.tool && KNOWN_WORKSPACE_TOOLS.has(prefixed.groups.tool.toLowerCase())) {
      resolvedTool = prefixed.groups.tool.toLowerCase();
    }
  }
  if (!resolvedTool) {
    const eager = EAGER_WORKSPACE_TITLE_RE.exec(title);
    if (eager?.groups?.tool && KNOWN_WORKSPACE_TOOLS.has(eager.groups.tool.toLowerCase())) {
      resolvedTool = eager.groups.tool.toLowerCase();
    }
  }
  if (!resolvedTool) {
    const proxied = PROXIED_MCP_TITLE_RE.exec(title);
    if (proxied?.groups?.tool && KNOWN_WORKSPACE_TOOLS.has(proxied.groups.tool.toLowerCase())) {
      resolvedTool = proxied.groups.tool.toLowerCase();
    }
  }

  if (!resolvedTool) return null;
  return {
    toolName: resolvedTool,
    targetKey: computeWorkspaceOperationTargetKey(resolvedTool, effectiveArgs, pathMapper),
  };
}

type AgyModeLevel = "default" | "auto_edit" | "auto" | "yolo";

const MODE_RANK: Record<AgyModeLevel, number> = {
  default: 0,
  auto_edit: 1,
  auto: 2,
  yolo: 3,
};

function parseAgyModeLevel(raw: unknown): AgyModeLevel | null {
  if (raw === "default" || raw === "auto_edit" || raw === "auto" || raw === "yolo") {
    return raw;
  }
  return null;
}

type ExtractedServerMode =
  | { readonly kind: "none" }
  | { readonly kind: "known"; readonly mode: AgyModeLevel }
  | { readonly kind: "unknown" };

function extractModeFromConfigOptions(configOptions: unknown): ExtractedServerMode {
  if (!Array.isArray(configOptions)) return { kind: "none" };
  for (const opt of configOptions) {
    if (!opt || typeof opt !== "object") continue;
    const o = opt as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id.toLowerCase() : "";
    const category = typeof o.category === "string" ? o.category.toLowerCase() : "";
    if (
      category === "mode" ||
      id === "mode" ||
      id === "permission_mode" ||
      id === "permissionmode"
    ) {
      if (o.currentValue === undefined) return { kind: "none" };
      const parsed = parseAgyModeLevel(o.currentValue);
      return parsed ? { kind: "known", mode: parsed } : { kind: "unknown" };
    }
  }
  return { kind: "none" };
}

/**
 * Extracts server-confirmed actual permission mode from `session/set_mode` or `session/set_config_option`
 * responses, distinguishing absent mode fields from unrecognized mode strings (fail-closed -> default! Fixes P0-R8-01!).
 */
function extractConfirmedModeFromResponse(result: unknown): ExtractedServerMode {
  if (!result || typeof result !== "object") return { kind: "none" };
  const r = result as Record<string, unknown>;
  if (r.modeId !== undefined) {
    const parsed = parseAgyModeLevel(r.modeId);
    return parsed ? { kind: "known", mode: parsed } : { kind: "unknown" };
  }
  if (r.currentModeId !== undefined) {
    const parsed = parseAgyModeLevel(r.currentModeId);
    return parsed ? { kind: "known", mode: parsed } : { kind: "unknown" };
  }
  if (r.modes && typeof r.modes === "object") {
    const modes = r.modes as Record<string, unknown>;
    if (modes.currentModeId !== undefined) {
      const parsed = parseAgyModeLevel(modes.currentModeId);
      return parsed ? { kind: "known", mode: parsed } : { kind: "unknown" };
    }
  }
  return extractModeFromConfigOptions(r.configOptions);
}

/**
 * Extracts server-initiated mode changes from native ACP `session/update` notifications
 * (`current_mode_update` and `config_option_update`). (Fixes P0-R8-01!)
 */
function extractModeFromSessionUpdate(params: Record<string, unknown>): ExtractedServerMode {
  const update = params.update;
  if (!update || typeof update !== "object") return { kind: "none" };
  const u = update as Record<string, unknown>;
  if (u.sessionUpdate === "current_mode_update") {
    const raw = u.currentModeId !== undefined ? u.currentModeId : u.modeId;
    if (raw === undefined) return { kind: "none" };
    const parsed = parseAgyModeLevel(raw);
    return parsed ? { kind: "known", mode: parsed } : { kind: "unknown" };
  }
  if (u.sessionUpdate === "config_option_update") {
    return extractModeFromConfigOptions(u.configOptions);
  }
  return { kind: "none" };
}

interface PendingAcpPermission {
  readonly toolName: string;
  readonly targetKey: string;
  readonly leaseGeneration: number;
  readonly allowOptionIds: Set<string>;
}

interface PendingModeRequest {
  targetMode: AgyModeLevel;
  readonly revision: number;
  readonly leaseGeneration: number;
}

interface ApprovalTicket {
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly toolName: string;
  readonly targetKey: string;
  readonly expiresAtMs: number;
}

const APPROVAL_TICKET_TTL_MS = 45_000;
const MAX_RELIABLE_STDOUT_ITEMS = 4096;
const MAX_RELIABLE_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_SLIDING_ITEMS = 256;

/**
 * Creates an Effect `ChildProcessSpawner` backed by `RemoteWorkspaceClient.openAgyProxy()`.
 *
 * Hardened against all Round-6 fault-injection findings:
 *  - P0-R6-03: Tickets bind full canonical operation parameter digest (content/edits/command/shell) AND live `proxy.leaseGeneration`!
 *  - P0-R6-04: Monotonic `modeRevision` rejects stale out-of-order mode responses, parses server-confirmed `configOptions`, and clears pending upgrades on cancel/reconnect/new-session!
 *  - P0-R6-06: Reliable non-dropping stdout protocol queue with hard cap fail-closed termination (NEVER silently drops ACP JSON-RPC frames via Queue.sliding!); stderr retains sliding cap.
 *  - P1-05: Per-process isolated `TextDecoder` and on-demand `Stream.merge` for `all`.
 */
export function makeRemoteAgyChildProcessSpawner(input: {
  readonly settings: AntigravitySettings;
  readonly cwd: string;
  readonly extraRoots?: ReadonlyArray<string>;
  readonly attachmentsDir?: string;
  readonly filesystemScope?: RemoteFilesystemScope;
  readonly purpose?: SessionPurpose;
  readonly allowWorkspaceTools?: boolean;
}): ChildProcessSpawner.ChildProcessSpawner["Service"] {
  return ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") {
        return yield* Effect.fail(
          makeSystemPlatformError("spawn", "Remote Antigravity spawner only supports standard commands."),
        );
      }

      const cmdBase = command.command.toLowerCase();
      if (cmdBase.endsWith("taskkill.exe") || cmdBase === "taskkill") {
        const exitCode = ChildProcessSpawner.ExitCode(0);
        const exitStatus: ChildProcessSpawner.ExitStatus = { _tag: "Exited", code: exitCode };
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(++nextVirtualPid),
          exitCode: Effect.succeed(exitCode),
          exitStatus: Effect.succeed(exitStatus),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }

      const isLogin = command.args.some((arg) => String(arg) === "--login");
      const threadId = `agy_${NodeCrypto.randomBytes(8).toString("hex")}`;
      const effectiveCwd = command.options.cwd || input.cwd || process.cwd();

      const cfg = yield* Effect.try({
        try: () => resolveRemoteAntigravityConfig(input.settings),
        catch: (cause) => makeSystemPlatformError("spawn", cause),
      });

      const pooled = yield* Effect.tryPromise({
        try: () => acquirePooledRemoteClient(cfg),
        catch: (cause) => makeSystemPlatformError("spawn", cause),
      });

      const localTextDecoder = new TextDecoder();
      const effectiveFilesystemScope: RemoteFilesystemScope =
        input.filesystemScope ?? getActiveRemoteFilesystemScope();
      const extraRootSpecs: Array<{ id: string; dir: string; readOnly?: boolean }> = (
        input.extraRoots ?? []
      ).map((dir, i) => ({
        id: `@extra${i}`,
        dir,
        readOnly: false,
      }));
      if (input.attachmentsDir) {
        try {
          NodeFS.mkdirSync(input.attachmentsDir, { recursive: true });
          extraRootSpecs.push({ id: "@attachments", dir: input.attachmentsDir, readOnly: true });
        } catch {
          // ignore if attachment dir cannot be prepared
        }
      }
      let livePathMapper: WorkspacePathMapperLike | null = null;
      const rebuildLivePathMapper = (scope: RemoteFilesystemScope) => {
        if (!pooled.entry.WorkspacePathMapper) return;
        try {
          livePathMapper = new pooled.entry.WorkspacePathMapper(effectiveCwd, extraRootSpecs, {
            allowFullFilesystem: scope === "follow-runtime-mode",
          });
        } catch {
          livePathMapper = null;
        }
      };
      rebuildLivePathMapper(effectiveFilesystemScope);

      const pendingPerms = new Map<string, PendingAcpPermission>();
      const pendingModeRequests = new Map<string, PendingModeRequest>();
      const approvalTickets: ApprovalTicket[] = [];
      let activeSessionMode: AgyModeLevel = "default";
      let modeRevision = 0;
      let appliedModeRevision = 0;
      let liveProxyRef: RemoteAgyProxyHandleLike | null = null;
      let lastObservedGen = 0;

      const syncBridgeRuntimeMode = () => {
        const mapped =
          activeSessionMode === "yolo"
            ? "full-access"
            : activeSessionMode === "auto_edit"
              ? "auto-accept-edits"
              : activeSessionMode === "auto"
                ? "auto"
                : "approval-required";
        pooled.entry.client.bridge?.updateRuntimeMode?.(threadId, mapped);
      };

      const invalidateTransientAuthState = () => {
        approvalTickets.length = 0;
        pendingPerms.clear();
        pendingModeRequests.clear();
        appliedModeRevision = ++modeRevision;
      };

      const syncLiveGeneration = (): { leaseId: string; leaseGeneration: number } | null => {
        const p = liveProxyRef;
        if (!p) return null;
        if (p.leaseGeneration !== lastObservedGen) {
          lastObservedGen = p.leaseGeneration;
          invalidateTransientAuthState();
        }
        return { leaseId: p.leaseId, leaseGeneration: p.leaseGeneration };
      };

      const approvalHandler = async (req: {
        leaseId: string;
        leaseGeneration?: number;
        tool: string;
        args: Record<string, unknown>;
        isOutsideWorkspace?: boolean;
        signal: AbortSignal;
      }): Promise<"accept" | "acceptForSession" | "decline"> => {
        if (req.signal.aborted) return "decline";
        // Always read LIVE proxy.leaseGeneration instead of waiting for next stdout! (Fixes P0-R6-03!)
        const live = syncLiveGeneration();
        if (!live || req.leaseId !== live.leaseId) return "decline";
        if (req.leaseGeneration !== undefined && req.leaseGeneration !== live.leaseGeneration) {
          return "decline";
        }

        const now = Date.now();
        while (approvalTickets.length > 0 && approvalTickets[0]!.expiresAtMs < now) {
          approvalTickets.shift();
        }
        const toolNorm = req.tool.toLowerCase();
        const targetKey = computeWorkspaceOperationTargetKey(toolNorm, req.args, livePathMapper);

        // 1. Require EXACT (leaseId, liveLeaseGeneration, toolName, fullParamDigest) match! (Fixes P0-R6-03!)
        if (targetKey) {
          const idx = approvalTickets.findIndex(
            (t) =>
              t.leaseId === live.leaseId &&
              t.leaseGeneration === live.leaseGeneration &&
              t.toolName === toolNorm &&
              t.targetKey === targetKey,
          );
          if (idx >= 0) {
            approvalTickets.splice(idx, 1);
            return "accept";
          }
        }

        // 2. Confirmed permission mode fallback (strictly separates yolo vs auto/auto_edit; outside-workspace requires explicit approval outside yolo)
        if (activeSessionMode === "yolo") {
          return "accept";
        }
        if (
          !req.isOutsideWorkspace &&
          (activeSessionMode === "auto_edit" || activeSessionMode === "auto") &&
          (toolNorm === "workspace_edit_file" ||
            toolNorm === "workspace_write_file" ||
            toolNorm === "workspace_mkdir")
        ) {
          return "accept";
        }
        return "decline";
      };

      pooled.entry.approvalHandlersByThread.set(threadId, approvalHandler);

      // Register scope cleanup immediately so failure OR fiber interruption during openAgyProxy ALWAYS releases
      // the approval handler and pooled client reference (fixes Astra P1-06 & P1-07!).
      let releasedPool = false;
      const releasePoolAndHandler = () => {
        if (pooled.entry.approvalHandlersByThread.get(threadId) === approvalHandler) {
          pooled.entry.approvalHandlersByThread.delete(threadId);
        }
        if (!releasedPool) {
          releasedPool = true;
          pooled.release();
        }
      };
      yield* Effect.addFinalizer(() => Effect.sync(releasePoolAndHandler));

      let openCancelled = false;
      const accountId = input.settings.remoteAccountId?.trim() || undefined;
      const sessionPurpose: SessionPurpose = isLogin ? "login" : (input.purpose ?? "chat");
      const localMcpTargets =
        sessionPurpose === "chat" ? getActiveLocalMcpTargetsForDriver("antigravity") : {};
      const proxy = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () => {
            const opened = await pooled.entry.client.openAgyProxy({
              threadId,
              primaryDir: effectiveCwd,
              extraRoots: extraRootSpecs,
              ...(accountId ? { accountId } : {}),
              runtimeMode: "approval-required",
              filesystemScope: effectiveFilesystemScope,
              purpose: sessionPurpose,
              ...(input.allowWorkspaceTools !== undefined
                ? { allowWorkspaceTools: input.allowWorkspaceTools }
                : {}),
              autoDiscoverInstructions: sessionPurpose === "chat",
              mode: isLogin ? "login" : "acp",
              ...(Object.keys(localMcpTargets).length > 0 ? { localMcpTargets } : {}),
            });
            if (openCancelled) {
              void opened.close(false).catch(() => {});
              throw new Error("Agy proxy open cancelled before completion");
            }
            return opened;
          },
          catch: (cause) => makeSystemPlatformError("spawn", cause),
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              openCancelled = true;
            }),
          ),
        ),
        (opened) => Effect.promise(() => opened.close(false).catch(() => {})),
      );
      liveProxyRef = proxy;
      lastObservedGen = proxy.leaseGeneration;

      // Reliable non-dropping stdout queue (with hard fail-closed overflow cap — Fixes P0-R6-06!)
      // Diagnostic stderr keeps bounded sliding queue.
      const stdoutQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const stderrQueue = yield* Queue.sliding<Uint8Array, Cause.Done>(MAX_STDERR_SLIDING_ITEMS);
      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitStatus>();

      let queuedStdoutItems = 0;
      let queuedStdoutBytes = 0;
      let running = true;
      let cleanedUp = false;

      const unsubScope = subscribeRemoteFilesystemScopeChanges((nextScope) => {
        rebuildLivePathMapper(nextScope);
        invalidateTransientAuthState();
      });

      const finish = (code: number | null) => {
        if (cleanedUp) return;
        cleanedUp = true;
        running = false;
        unsubScope();
        invalidateTransientAuthState();
        const exitCode = ChildProcessSpawner.ExitCode(code === null ? 1 : code);
        const status: ChildProcessSpawner.ExitStatus = { _tag: "Exited", code: exitCode };
        Queue.endUnsafe(stdoutQueue);
        Queue.endUnsafe(stderrQueue);
        Deferred.doneUnsafe(exitDeferred, Exit.succeed(status));
        releasePoolAndHandler();
      };

      const applyServerTightenOnlyMode = (extracted: ExtractedServerMode) => {
        if (extracted.kind === "none") return;
        const serverMode: AgyModeLevel = extracted.kind === "known" ? extracted.mode : "default";
        if (MODE_RANK[serverMode] < MODE_RANK[activeSessionMode]) {
          activeSessionMode = serverMode;
          syncBridgeRuntimeMode();
          approvalTickets.length = 0;
          pendingPerms.clear();
        }
        for (const pending of pendingModeRequests.values()) {
          if (MODE_RANK[serverMode] < MODE_RANK[pending.targetMode]) {
            pending.targetMode = serverMode;
          }
        }
      };

      const unsubOut = proxy.onStdoutLine((line) => {
        syncLiveGeneration();
        if (!isLogin) {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            // A. Confirm pending permission mode requests (upgrades, same-level, AND downgrades!)
            //    strictly by LATEST revision === modeRevision AND clamp server-confirmed mode so server
            //    can ONLY lower (NEVER raise!) above user's requested ceiling; unrecognized mode -> default!
            //    AND for ANY other successful response carrying configOptions/mode (e.g. model switch returning mode=default),
            //    tighten-only so T3's config cache and local bridge NEVER diverge! (Fixes P0-02, P0-R8-01 & P0-R9-01!)
            if (parsed && parsed.id !== undefined && parsed.method === undefined) {
              const reqKey = String(parsed.id);
              const pending = pendingModeRequests.get(reqKey);
              if (pending !== undefined) {
                pendingModeRequests.delete(reqKey);
                if (
                  !parsed.error &&
                  pending.revision === modeRevision &&
                  pending.leaseGeneration === proxy.leaseGeneration
                ) {
                  const extracted = extractConfirmedModeFromResponse(parsed.result);
                  let effectiveMode: AgyModeLevel;
                  if (extracted.kind === "unknown") {
                    effectiveMode = "default";
                  } else if (
                    extracted.kind === "known" &&
                    MODE_RANK[extracted.mode] < MODE_RANK[pending.targetMode]
                  ) {
                    effectiveMode = extracted.mode;
                  } else {
                    effectiveMode = pending.targetMode;
                  }
                  if (MODE_RANK[effectiveMode] < MODE_RANK[activeSessionMode]) {
                    approvalTickets.length = 0;
                    pendingPerms.clear();
                  }
                  activeSessionMode = effectiveMode;
                  syncBridgeRuntimeMode();
                  appliedModeRevision = pending.revision;
                }
              } else if (!parsed.error) {
                applyServerTightenOnlyMode(extractConfirmedModeFromResponse(parsed.result));
              }
            }
            // A2. Synchronize server-initiated ACP mode updates (`current_mode_update` / `config_option_update`)!
            //     Server-pushed notifications can ONLY tighten local authorization (NEVER raise above user ceiling!),
            //     unrecognized mode -> default, and also clamp any in-flight pending request targetMode! (Fixes P0-R8-01!)
            if (
              parsed &&
              parsed.method === "session/update" &&
              parsed.params &&
              typeof parsed.params === "object"
            ) {
              applyServerTightenOnlyMode(
                extractModeFromSessionUpdate(parsed.params as Record<string, unknown>),
              );
            }
            // B. Track ACP `session/request_permission` with full-parameter digest!
            if (
              parsed &&
              parsed.id !== undefined &&
              parsed.method === "session/request_permission" &&
              parsed.params &&
              typeof parsed.params === "object"
            ) {
              const params = parsed.params as Record<string, unknown>;
              const binding = extractWorkspacePermissionBinding(params, livePathMapper);
              if (binding && binding.targetKey) {
                const options = Array.isArray(params.options)
                  ? (params.options as Array<Record<string, unknown>>)
                  : [];
                const allowOptionIds = new Set<string>();
                for (const opt of options) {
                  if (
                    typeof opt.optionId === "string" &&
                    (opt.kind === "allow_once" || opt.kind === "allow_always")
                  ) {
                    allowOptionIds.add(opt.optionId);
                  }
                }
                pendingPerms.set(String(parsed.id), {
                  toolName: binding.toolName,
                  targetKey: binding.targetKey,
                  leaseGeneration: proxy.leaseGeneration,
                  allowOptionIds,
                });
              }
            }
          } catch {
            // non-JSON stdout line
          }
        }
        const bytes = textEncoder.encode(`${line}\n`);
        // Hard fail-closed overflow guard: NEVER silently drop ACP protocol frames!
        // Call finish(-1) FIRST so exitCode is strictly non-zero (-1), BEFORE closing remote proxy! (Fixes P0-R6-06 & P1-01!)
        if (
          queuedStdoutItems + 1 > MAX_RELIABLE_STDOUT_ITEMS ||
          queuedStdoutBytes + bytes.byteLength > MAX_RELIABLE_STDOUT_BYTES
        ) {
          finish(-1);
          void proxy.close(false).catch(() => {});
          return;
        }
        queuedStdoutItems += 1;
        queuedStdoutBytes += bytes.byteLength;
        Queue.offerUnsafe(stdoutQueue, bytes);
      });

      const unsubErr = proxy.onStderrLine((line) => {
        const bytes = textEncoder.encode(`${line}\n`);
        Queue.offerUnsafe(stderrQueue, bytes);
      });

      const unsubTerm = proxy.onTerminated(({ code }) => {
        unsubOut();
        unsubErr();
        unsubTerm();
        finish(code);
      });

      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          unsubOut();
          unsubErr();
          unsubTerm();
          if (running) {
            await proxy.close(false).catch(() => {});
          }
          finish(0);
        }),
      );

      let stdinPartial = "";
      const applyOutgoingModeChange = (reqId: unknown, targetMode: AgyModeLevel) => {
        syncLiveGeneration();
        const rev = ++modeRevision;
        // Supersede ALL older unconfirmed mode requests immediately so an earlier yolo response can NEVER fire after a newer auto request! (Fixes P0-02!)
        pendingModeRequests.clear();
        if (MODE_RANK[targetMode] <= MODE_RANK[activeSessionMode]) {
          activeSessionMode = targetMode;
          syncBridgeRuntimeMode();
          appliedModeRevision = rev;
          approvalTickets.length = 0;
          pendingPerms.clear();
        }
        // ALWAYS retain pending record (for upgrade, same-level, AND downgrade!) so if the server confirms
        // a STRICTER mode (e.g. yolo -> req auto -> server returns default), local authorization tightens immediately! (Fixes P0-R8-01!)
        if (reqId !== undefined) {
          pendingModeRequests.set(String(reqId), {
            targetMode,
            revision: rev,
            leaseGeneration: proxy.leaseGeneration,
          });
        }
      };

      const handleClientLine = (line: string) => {
        syncLiveGeneration();
        if (!isLogin) {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (parsed && parsed.id !== undefined && parsed.method === undefined) {
              const perm = pendingPerms.get(String(parsed.id));
              if (perm) {
                pendingPerms.delete(String(parsed.id));
                const outcome = (parsed.result as Record<string, unknown> | undefined)
                  ?.outcome as Record<string, unknown> | undefined;
                if (
                  perm.leaseGeneration === proxy.leaseGeneration &&
                  outcome?.outcome === "selected" &&
                  typeof outcome.optionId === "string" &&
                  perm.allowOptionIds.has(outcome.optionId)
                ) {
                  approvalTickets.push({
                    leaseId: proxy.leaseId,
                    leaseGeneration: proxy.leaseGeneration,
                    toolName: perm.toolName,
                    targetKey: perm.targetKey,
                    expiresAtMs: Date.now() + APPROVAL_TICKET_TTL_MS,
                  });
                }
              }
            } else if (
              parsed &&
              (parsed.method === "session/cancel" ||
                parsed.method === "session/new" ||
                parsed.method === "session/load" ||
                parsed.method === "session/resume" ||
                parsed.method === "session/fork")
            ) {
              // Cancel or new/loaded session invalidates all stale tickets & pending mode upgrades! (Fixes P0-R6-04!)
              invalidateTransientAuthState();
              if (parsed.method !== "session/cancel") {
                activeSessionMode = "default";
                syncBridgeRuntimeMode();
              }
            } else if (
              parsed &&
              parsed.method === "session/set_mode" &&
              parsed.params &&
              typeof parsed.params === "object"
            ) {
              const rawMode = (parsed.params as Record<string, unknown>).modeId;
              if (rawMode !== undefined) {
                applyOutgoingModeChange(parsed.id, parseAgyModeLevel(rawMode) ?? "default");
              }
            } else if (
              parsed &&
              parsed.method === "session/set_config_option" &&
              parsed.params &&
              typeof parsed.params === "object"
            ) {
              const p = parsed.params as Record<string, unknown>;
              const cfgId = typeof p.configId === "string" ? p.configId.toLowerCase() : "";
              if (cfgId === "mode" || cfgId === "permission_mode" || cfgId === "permissionmode") {
                if (p.value !== undefined) {
                  applyOutgoingModeChange(parsed.id, parseAgyModeLevel(p.value) ?? "default");
                }
              }
            }
          } catch {
            // non-JSON stdin line
          }
        }
        proxy.writeLine(line);
      };

      const stdinSink: Sink.Sink<void, Uint8Array, never, PlatformError.PlatformError> =
        Sink.forEach<Uint8Array, void, never, never>((chunk) =>
          Effect.sync(() => {
            stdinPartial += localTextDecoder.decode(chunk, { stream: true });
            let idx = stdinPartial.indexOf("\n");
            while (idx >= 0) {
              const line = stdinPartial.slice(0, idx).replace(/\r$/, "");
              stdinPartial = stdinPartial.slice(idx + 1);
              if (line.length > 0) handleClientLine(line);
              idx = stdinPartial.indexOf("\n");
            }
          }),
        ).pipe(
          Sink.mapEffect(() =>
            Effect.sync(() => {
              const flushed = stdinPartial + localTextDecoder.decode();
              stdinPartial = "";
              if (flushed.trim().length > 0) {
                handleClientLine(flushed.replace(/\r$/, ""));
              }
              proxy.endStdin();
            }),
          ),
        );

      const exitStatusEffect = Deferred.await(exitDeferred);
      const exitCodeEffect = exitStatusEffect.pipe(
        Effect.map((status) =>
          status._tag === "Exited" ? status.code : ChildProcessSpawner.ExitCode(1),
        ),
      );
      const stdoutStream = Stream.fromQueue(stdoutQueue).pipe(
        Stream.tap((chunk) =>
          Effect.sync(() => {
            queuedStdoutItems = Math.max(0, queuedStdoutItems - 1);
            queuedStdoutBytes = Math.max(0, queuedStdoutBytes - chunk.byteLength);
          }),
        ),
      );
      const stderrStream = Stream.fromQueue(stderrQueue);

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(++nextVirtualPid),
        exitCode: exitCodeEffect,
        exitStatus: exitStatusEffect,
        isRunning: Effect.sync(() => running),
        kill: () =>
          Effect.promise(async () => {
            if (!running) return;
            await proxy.close(false).catch(() => {});
            finish(0);
          }),
        stdin: stdinSink,
        stdout: stdoutStream,
        stderr: stderrStream,
        all: Stream.merge(stdoutStream, stderrStream),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
}
