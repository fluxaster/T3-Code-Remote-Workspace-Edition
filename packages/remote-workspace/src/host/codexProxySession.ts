import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { spawn, type ChildProcess } from "node:child_process";
import type {
  ClientCapabilities,
  FilesystemScope,
  RuntimeMode,
  SessionPurpose,
  WorkspaceRootDescriptor,
} from "../protocol/types.ts";
import type { EgressGuard } from "./egressGuard.ts";
import type { SharedMcpServerRecord, SharedSkillRecord } from "./adminStore.ts";
import { materializeSharedSkills } from "./sharedCatalogMaterializer.ts";
import { isLocalCustomMcpRouteId } from "../protocol/types.ts";
import {
  buildPlatformWorkspaceGuidance,
  commitUpdatedAuthSnapshot,
  prepareAuthSnapshotSync,
  resolvePrimaryWorkspaceKey,
  resolveSessionWorkspaceLayout,
  type AuthSyncSnapshot,
} from "./accountAuthSync.ts";

export interface CodexProxySessionOptions {
  hostId: string;
  leaseId: string;
  deviceId: string;
  threadId: string;
  accountId?: string;
  workspaceRootDir?: string;
  persistNativeSessionHistory?: boolean;
  purpose?: SessionPurpose;
  allowWorkspaceTools?: boolean;
  allowDirectEgress?: boolean;
  runtimeMode: RuntimeMode;
  filesystemScope?: FilesystemScope;
  clientCaps: ClientCapabilities;
  roots: ReadonlyArray<WorkspaceRootDescriptor>;
  projectInstructions?: string;
  callbackUrl: string;
  callbackSecret: string;
  /** Optional loopback base URL on Host (http://127.0.0.1:<port>/t3-mcp/<leaseId>) for bridging T3's local t3-code & local-* MCPs */
  t3McpBaseUrl?: string;
  /** Validated client-registered reverse-tunnel MCP route IDs (e.g. ["t3-code", "local-postgres"]) */
  t3McpBridgeRoutes?: ReadonlyArray<string>;
  /** Team-shared skills materialized read-only inside this lease's sandbox */
  sharedSkills?: ReadonlyArray<SharedSkillRecord>;
  /** Team-shared HTTP/SSE MCP servers injected server-side into config.toml */
  sharedMcps?: ReadonlyArray<SharedMcpServerRecord>;
  mcpBridgeScriptPath: string;
  codexAuthSourceDir: string;
  codexExecutable?: string;
  /** Mandatory egress proxy guard (fail-closed before spawn when configured!) */
  egressGuard?: EgressGuard;
  /** Deadline for unanswered upstream server requests before returning explicit cancellation (Fixes P0-04) */
  serverRequestTimeoutMs?: number;
  onNotification: (method: string, params: unknown) => void;
  onServerRequest: (serverRequestId: string, method: string, params: unknown) => void;
  onTerminated: (code: number | null, reason: string) => void;
}

interface PendingHostRpc {
  resolve: (result: unknown) => void;
  reject: (err: { code: number; message: string; data?: unknown }) => void;
  timer: NodeJS.Timeout;
}

interface TrackedServerRequest {
  upstreamId: number | string;
  method: string;
  timer: NodeJS.Timeout;
}

/**
 * STRICT ALLOWLIST of client->app-server JSON-RPC methods (Fixes P0-02!).
 * Replaces fragile denylists across Codex 0.179.0's 113+ client request methods:
 * any unlisted method (host exec, config writes, account login/logout, plugin/skill installs,
 * feedback upload, realtime host sockets, etc.) is DENIED by default.
 */
const ALLOWED_CLIENT_REQUEST_METHODS = new Set<string>([
  "initialize",
  "account/read",
  "account/rateLimits/read",
  "model/list",
  "config/read",
  "configRequirements/read",
  "mcpServerStatus/list",
  "skills/list",
  "plugin/list",
  "app/list",
  "thread/start",
  "thread/resume",
  "thread/fork",
  "thread/list",
  "thread/read",
  "thread/turns/list",
  "thread/inject_items",
  "thread/rollback",
  "thread/revert",
  "thread/compact/start",
  "thread/unsubscribe",
  "thread/archive",
  "thread/unarchive",
  "thread/name/set",
  "thread/goal/get",
  "thread/goal/set",
  "thread/goal/clear",
  "thread/backgroundTerminals/list",
  "thread/backgroundTerminals/terminate",
  "turn/start",
  "turn/steer",
  "turn/interrupt",
]);

const ALLOWED_CLIENT_NOTIFY_METHODS = new Set<string>([
  "initialized",
  "notifications/cancelled",
  "$/cancelRequest",
]);

/**
 * STRICT ALLOWLIST of per-thread `config` keys accepted from Client T3 (Fixes P0-02!).
 * Strips ALL client-local MCP servers, local shell_environment_policy / env secrets,
 * features toggles, sandbox overrides, and host path settings before forwarding to the remote host.
 */
const ALLOWED_THREAD_CONFIG_KEYS = new Set<string>([
  "model",
  "model_reasoning_effort",
  "model_reasoning_summary",
  "model_verbosity",
  "model_auto_compact_token_limit",
  "personality",
  "service_tier",
  "plan_mode_reasoning_effort",
  "hide_agent_reasoning",
  "show_raw_agent_reasoning",
]);

const ALLOWED_T3_MCP_BRIDGE_ROUTES = new Set<string>(["t3-code", "t3-code-direct"]);

function sanitizeStringArray(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const out = val.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 128);
  return out.length > 0 ? out : undefined;
}

function sanitizeAsyncCompactionConfig(
  val: unknown,
): boolean | { enabled: boolean; model_async_compact_threshold_percent?: number } | undefined {
  if (typeof val === "boolean") return val;
  if (!val || typeof val !== "object" || Array.isArray(val)) return undefined;
  const rec = val as Record<string, unknown>;
  if (typeof rec.enabled !== "boolean") return undefined;
  const threshold = rec.model_async_compact_threshold_percent;
  if (threshold !== undefined) {
    if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 10 || threshold > 99) {
      return undefined;
    }
    return { enabled: rec.enabled, model_async_compact_threshold_percent: Math.round(threshold) };
  }
  return { enabled: rec.enabled };
}

function sanitizeSkillsConfig(
  val: unknown,
): { config: Array<{ name: string; enabled: boolean }> } | undefined {
  if (!val || typeof val !== "object" || Array.isArray(val)) return undefined;
  const rawList = (val as Record<string, unknown>).config;
  if (!Array.isArray(rawList)) return undefined;
  const safeList: Array<{ name: string; enabled: boolean }> = [];
  for (const item of rawList.slice(0, 256)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.name !== "string" || typeof rec.enabled !== "boolean") continue;
    const name = rec.name.trim();
    if (!name || name.length > 128 || /[\\/\0]/.test(name)) continue;
    safeList.push({ name, enabled: rec.enabled });
  }
  return safeList.length > 0 ? { config: safeList } : undefined;
}

export function sanitizeCodexThreadConfig(
  rawConfig: unknown,
  t3McpBridge?: { baseUrl: string; callbackSecret: string },
): Record<string, unknown> | undefined {
  if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(rawConfig as Record<string, unknown>)) {
    if (ALLOWED_THREAD_CONFIG_KEYS.has(key)) {
      out[key] = val;
      continue;
    }
    // P1-03: Preserve strictly type-validated native T3 Codex feature/tool/compaction/skills configs
    if (
      (key === "tools.update_plan.enabled" ||
        key === "features.concurrent_reasoning_summaries" ||
        key === "suppress_unstable_features_warning") &&
      typeof val === "boolean"
    ) {
      out[key] = val;
      continue;
    }
    if (
      key === "mcp_optional_startup_grace_ms" &&
      typeof val === "number" &&
      Number.isFinite(val) &&
      val >= 0 &&
      val <= 60_000
    ) {
      out[key] = Math.round(val);
      continue;
    }
    if (key === "features.async_compaction") {
      const safeAsync = sanitizeAsyncCompactionConfig(val);
      if (safeAsync !== undefined) out[key] = safeAsync;
      continue;
    }
    if (key === "skills") {
      const safeSkills = sanitizeSkillsConfig(val);
      if (safeSkills !== undefined) out[key] = safeSkills;
      continue;
    }
    // Bridge ONLY T3's built-in loopback MCP servers ("t3-code" & "t3-code-direct") through Host's authenticated WS tunnel!
    if (
      t3McpBridge &&
      (key === "mcp_servers.t3-code" || key === "mcp_servers.t3-code-direct") &&
      val &&
      typeof val === "object" &&
      !Array.isArray(val)
    ) {
      const rec = val as Record<string, unknown>;
      const routeId = typeof rec.__t3McpBridgeRoute === "string" ? rec.__t3McpBridgeRoute : "";
      if (!ALLOWED_T3_MCP_BRIDGE_ROUTES.has(routeId)) continue;
      const httpHeaders: Record<string, string> = {
        "X-T3RW-Secret": t3McpBridge.callbackSecret,
      };
      if (rec.__t3DirectTools === true || routeId === "t3-code-direct") {
        httpHeaders["X-T3-Direct-Tools"] = "1";
      }
      const disabledTools = sanitizeStringArray(rec.disabled_tools);
      const enabledTools = sanitizeStringArray(rec.enabled_tools);
      const omitToolsFrom = sanitizeStringArray(rec.omit_tools_from);
      out[key] = {
        url: `${t3McpBridge.baseUrl}/${encodeURIComponent(routeId)}`,
        http_headers: httpHeaders,
        // P1-10 + M7: Align tool timeout with native T3 65-minute Codex MCP deadline
        tool_timeout_sec: 3900,
        ...(disabledTools ? { disabled_tools: disabledTools } : {}),
        ...(enabledTools ? { enabled_tools: enabledTools } : {}),
        ...(omitToolsFrom ? { omit_tools_from: omitToolsFrom } : {}),
      };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function redactHostPathsInText(text: string, extraDirs?: ReadonlyArray<string>): string {
  let out = text
    .replace(/\/tmp\/t3-(?:rw-)?sessions\/[^\s"'`]+/g, "/remote-sandbox")
    .replace(/\/opt\/t3-remote-host[^\s"'`]*/g, "/remote-host")
    .replace(/\/root\/\.codex[^\s"'`]*/g, "/remote-auth");
  if (extraDirs) {
    for (const d of extraDirs) {
      if (d && out.includes(d)) {
        out = out.split(d).join("/remote-sandbox");
      }
    }
  }
  return out;
}

function buildRemoteWorkspaceInstructions(opts: {
  clientCaps: ClientCapabilities;
  roots: ReadonlyArray<WorkspaceRootDescriptor>;
  runtimeMode: RuntimeMode;
  filesystemScope?: FilesystemScope;
  projectInstructions?: string;
}): string {
  const primary = opts.roots.find((r) => r.id === ".") ?? opts.roots[0];
  const primaryPath = primary?.clientDisplayPath || primary?.displayName || ".";
  const { envLine, pathGuidance } = buildPlatformWorkspaceGuidance({
    platform: opts.clientCaps.platform,
    arch: opts.clientCaps.arch,
    defaultShell: opts.clientCaps.defaultShell,
    shells: opts.clientCaps.shells,
    primaryPath,
    runtimeMode: opts.runtimeMode,
    filesystemScope: opts.filesystemScope,
  });
  const lines = [
    envLine,
    `Use the \`workspace\` tools (workspace_info, workspace_list_dir, workspace_stat, workspace_mkdir, workspace_move, workspace_delete, workspace_read_file, workspace_write_file, workspace_edit_file, workspace_view_image, workspace_glob, workspace_grep, workspace_exec, workspace_task_control) for all file reads/edits/writes, image viewing, search, Git, and shell commands on the user's machine. ${pathGuidance} Pass expectedVersion on edits/writes when available; write commands matching ${opts.clientCaps.platform}. If a tool returns CLIENT_DISCONNECTED or PERMISSION_DENIED, stop and explain clearly.`,
  ];
  if (opts.projectInstructions?.trim()) {
    lines.push(`Project instructions:\n${opts.projectInstructions.trim().slice(0, 12_000)}`);
  }
  return lines.join("\n");
}

function resolveCodexSpawn(explicit?: string): { command: string; argsPrefix: string[] } {
  if (explicit && fs.existsSync(explicit)) {
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(explicit)) {
      return {
        command: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
        argsPrefix: ["/d", "/s", "/c", explicit],
      };
    }
    return { command: explicit, argsPrefix: [] };
  }
  if (process.platform === "win32") {
    const npmCmd = path.join(os.homedir(), "AppData", "Roaming", "npm", "codex.cmd");
    const cmdPath = fs.existsSync(npmCmd) ? npmCmd : "codex.cmd";
    return {
      command: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
      argsPrefix: ["/d", "/s", "/c", cmdPath],
    };
  }
  return { command: "codex", argsPrefix: [] };
}

function buildMinimalProxyEnv(
  shadowCodexHome: string,
  sandboxHomeDir: string,
  egressProxyEnv?: Record<string, string>,
  allowHostProxyFallback = false,
): NodeJS.ProcessEnv {
  const keepKeys = [
    "PATH",
    "Path",
    "SYSTEMROOT",
    "SystemRoot",
    "COMSPEC",
    "ComSpec",
    "WINDIR",
    "TMP",
    "TEMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keepKeys) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  // Isolate HOME / USERPROFILE into sandbox so Codex never reads or leaks host /root
  env.HOME = sandboxHomeDir;
  env.USERPROFILE = sandboxHomeDir;
  if (egressProxyEnv) {
    Object.assign(env, egressProxyEnv);
  } else if (allowHostProxyFallback) {
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
      if (process.env[k] !== undefined) env[k] = process.env[k];
    }
  } else {
    env.NO_PROXY = "127.0.0.1,localhost,::1";
    env.no_proxy = "127.0.0.1,localhost,::1";
  }
  env.CODEX_HOME = shadowCodexHome;
  env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "T3 Code";
  return env;
}

/**
 * Constrained Codex App-Server JSON-RPC Proxy Session hosted on Server S.
 * Security hardening (Round-3):
 *  - Strict client RPC method allowlist & strict thread `config` key allowlist (P0-02)
 *  - Blocks ALL localImage & localAudio host path inputs in BOTH turn/start AND turn/steer (P1-07)
 *  - Targeted protocol-level path sanitization without mutating user payload fields (P1-01)
 *  - Tracked upstream server requests with explicit timeout & disconnect cancellation (P0-04)
 *  - Isolated per-lease 0700/0600 shadow CODEX_HOME, zero host persistence
 */
export class CodexProxySession {
  private readonly opts: CodexProxySessionOptions;
  private readonly purpose: SessionPurpose;
  private readonly enableWorkspaceTools: boolean;
  private readonly deviceSandboxParent: string;
  private readonly sandboxBaseDir: string;
  private readonly persistentWorkspace: boolean;
  private readonly stableWorkspaceDir: string;
  private readonly emptyCwd: string;
  private readonly shadowCodexHome: string;
  private readonly remoteInstructions: string;
  private authSnapshot: AuthSyncSnapshot | null = null;
  private proc: ChildProcess | null = null;
  private procExited = true;
  private procClosedPromise: Promise<void> = Promise.resolve();
  private nextUpstreamId = 1;
  private readonly pendingUpstream = new Map<number, PendingHostRpc>();
  private readonly pendingServerRequests = new Map<string, TrackedServerRequest>();
  /** Bounded ledger of already-delivered serverRequestIds so lost ACKs re-ACK cleanly without double-writing upstream! (Fixes P1-R6-04!) */
  private readonly completedServerRequests = new Set<string>();
  /** Native thread IDs associated with this lease (used to scope thread/list strictly to archive checks — P1-05) */
  private readonly knownNativeThreadIds = new Set<string>();
  private _primaryProviderThreadId = "";
  private closed = false;

  constructor(opts: CodexProxySessionOptions) {
    this.opts = opts;
    this.purpose = opts.purpose ?? "chat";
    this.enableWorkspaceTools =
      this.purpose === "chat" ||
      (this.purpose === "text-generation" && opts.allowWorkspaceTools === true);
    const safeHost = opts.hostId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const safeDev = opts.deviceId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const safeLease = opts.leaseId.replace(/[^a-zA-Z0-9_-]/g, "_");
    this.deviceSandboxParent = path.join(os.tmpdir(), "t3-sessions", safeHost, safeDev);
    this.sandboxBaseDir = path.join(this.deviceSandboxParent, safeLease);
    const workspaceKey = resolvePrimaryWorkspaceKey(opts.roots);
    const layout = resolveSessionWorkspaceLayout({
      sandboxBaseDir: this.sandboxBaseDir,
      workspaceRootDir: opts.workspaceRootDir,
      persistNativeHistory: opts.persistNativeSessionHistory !== false,
      engine: "codex",
      accountId: opts.accountId ?? "default",
      deviceId: opts.deviceId,
      workspaceKey,
      threadId: opts.threadId,
      purpose: this.purpose,
    });
    this.persistentWorkspace = layout.persistent;
    this.stableWorkspaceDir = layout.workspaceBaseDir;
    this.emptyCwd = layout.workCwd;
    this.shadowCodexHome = path.join(this.sandboxBaseDir, "codex_home");
    this.remoteInstructions = this.enableWorkspaceTools
      ? buildRemoteWorkspaceInstructions({
          clientCaps: opts.clientCaps,
          roots: opts.roots,
          runtimeMode: opts.runtimeMode,
          filesystemScope: opts.filesystemScope,
          projectInstructions: opts.projectInstructions,
        })
      : "";
  }

  get primaryProviderThreadId(): string {
    return this._primaryProviderThreadId;
  }

  get sandboxEmptyCwd(): string {
    return this.emptyCwd;
  }

  get persistentWorkspaceDir(): string | null {
    return this.persistentWorkspace ? this.stableWorkspaceDir : null;
  }

  hasPendingServerRequest(serverRequestId: string): boolean {
    return this.pendingServerRequests.has(serverRequestId);
  }

  get pendingServerRequestCount(): number {
    return this.pendingServerRequests.size;
  }

  /**
   * Cancels all pending upstream server requests (e.g. when client fails to reconnect within grace period).
   */
  cancelAllPendingServerRequests(reason: string): number {
    let count = 0;
    for (const [srId, tracked] of [...this.pendingServerRequests.entries()]) {
      clearTimeout(tracked.timer);
      this.pendingServerRequests.delete(srId);
      count++;
      try {
        this.writeUpstream({
          jsonrpc: "2.0",
          id: tracked.upstreamId,
          error: { code: -32000, message: reason },
        });
      } catch {
        // ignore if upstream already closed
      }
    }
    return count;
  }

  async start(): Promise<void> {
    // HARD EGRESS GATE: Verify egress proxy BEFORE spawning Codex so the host NEVER bypasses configured egress! (P1-06)
    if (this.opts.egressGuard) {
      await this.opts.egressGuard.assertVerified();
    } else if (this.opts.allowDirectEgress !== true) {
      throw new Error(
        "CODEX_PROXY_UNVERIFIED: Refusing to start CodexProxySession until verified egress proxy is configured (or start host with --allow-direct-egress).",
      );
    }
    this.prepareShadowCodexHome();

    const spawnSpec = resolveCodexSpawn(this.opts.codexExecutable);
    const args = [...spawnSpec.argsPrefix, "app-server", "--listen", "stdio://"];
    const proc = spawn(spawnSpec.command, args, {
      cwd: this.emptyCwd,
      env: buildMinimalProxyEnv(
        this.shadowCodexHome,
        this.sandboxBaseDir,
        this.opts.egressGuard?.getAgentProxyEnv(),
        !this.opts.egressGuard && this.opts.allowDirectEgress === true,
      ),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = proc;
    this.procExited = false;

    const handlePipeError = (streamName: string) => (err: Error) => {
      if (!this.closed) {
        this.closed = true;
        this.opts.onTerminated(-1, `CodexProxySession ${streamName} pipe error: ${err.message}`);
        void this.close().catch(() => {});
      }
    };
    proc.stdin?.on("error", handlePipeError("stdin"));
    proc.stdout?.on("error", handlePipeError("stdout"));
    proc.stderr?.on("error", handlePipeError("stderr"));

    let stderrTail = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
    });

    const rl = readline.createInterface({ input: proc.stdout!, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      // Isolate per-lease upstream handling errors so a malformed or oversized event NEVER crashes Host! (Fixes P0-R6!)
      try {
        this.handleUpstreamMessage(msg);
      } catch (err) {
        if (!this.closed) {
          this.closed = true;
          this.opts.onTerminated(
            -1,
            `CodexProxySession upstream handler error: ${err instanceof Error ? err.message : String(err)}`,
          );
          void this.close().catch(() => {});
        }
      }
    });

    let resolveClosed!: () => void;
    this.procClosedPromise = new Promise<void>((r) => {
      resolveClosed = r;
    });

    proc.once("close", (code, signal) => {
      this.procExited = true;
      resolveClosed();
      const safeTail = redactHostPathsInText(stderrTail.trim().slice(-300), [this.stableWorkspaceDir, this.emptyCwd]);
      const reason = `codex app-server exited (code=${code}, signal=${signal})${safeTail ? `: ${safeTail}` : ""}`;
      for (const p of this.pendingUpstream.values()) {
        clearTimeout(p.timer);
        p.reject({ code: -32000, message: reason });
      }
      this.pendingUpstream.clear();
      for (const sr of this.pendingServerRequests.values()) clearTimeout(sr.timer);
      this.pendingServerRequests.clear();
      if (!this.closed) {
        this.closed = true;
        this.opts.onTerminated(code, reason);
      }
    });

    proc.on("error", (err) => {
      // P1-04: Only treat `error` as process exit when the child NEVER spawned (`pid === undefined`)!
      if (proc.pid !== undefined) {
        return;
      }
      this.procExited = true;
      resolveClosed();
      const reason = `codex app-server spawn error: ${redactHostPathsInText(err.message, [this.stableWorkspaceDir, this.emptyCwd])}`;
      for (const p of this.pendingUpstream.values()) {
        clearTimeout(p.timer);
        p.reject({ code: -32000, message: reason });
      }
      this.pendingUpstream.clear();
      for (const sr of this.pendingServerRequests.values()) clearTimeout(sr.timer);
      this.pendingServerRequests.clear();
      if (!this.closed) {
        this.closed = true;
        this.opts.onTerminated(-1, reason);
      }
    });
  }

  private prepareShadowCodexHome(): void {
    fs.mkdirSync(this.emptyCwd, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.shadowCodexHome, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.deviceSandboxParent, 0o700);
      fs.chmodSync(this.sandboxBaseDir, 0o700);
      fs.chmodSync(this.shadowCodexHome, 0o700);
      fs.chmodSync(this.emptyCwd, 0o700);
    } catch {
      // chmod best-effort on Windows
    }

    // Link non-secret Codex sessions dir ONLY when native history persistence is enabled
    if (this.persistentWorkspace) {
      const persistedSessionsDir = path.join(this.stableWorkspaceDir, "codex_sessions");
      fs.mkdirSync(persistedSessionsDir, { recursive: true, mode: 0o700 });
      try {
        const now = new Date();
        fs.utimesSync(this.stableWorkspaceDir, now, now);
        fs.chmodSync(this.stableWorkspaceDir, 0o700);
        fs.chmodSync(persistedSessionsDir, 0o700);
      } catch {
        // best-effort on Windows
      }
      const sessionsLink = path.join(this.shadowCodexHome, "sessions");
      try {
        if (!fs.existsSync(sessionsLink)) {
          fs.symlinkSync(
            path.resolve(persistedSessionsDir),
            sessionsLink,
            process.platform === "win32" ? "junction" : "dir",
          );
        }
      } catch (err) {
        console.warn(
          `[codex-proxy] failed to link persisted sessions dir (falling back to ephemeral): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const srcAuth = path.join(this.opts.codexAuthSourceDir, "auth.json");
    if (!fs.existsSync(srcAuth)) {
      throw new Error("Codex auth.json not found on remote host");
    }
    this.authSnapshot = prepareAuthSnapshotSync({
      engine: "codex",
      accountId: this.opts.accountId ?? "default",
      sourceDir: this.opts.codexAuthSourceDir,
      shadowDir: this.shadowCodexHome,
    });

    const tomlEsc = (s: string) => JSON.stringify(s);
    const extraMcpBlocks: string[] = [];

    // 1. Client-side local private MCP reverse-tunnel routes (local-*), deterministically sorted (chat only)
    if (this.purpose === "chat" && this.opts.t3McpBaseUrl) {
      const sortedRoutes = (this.opts.t3McpBridgeRoutes ?? [])
        .filter((routeId) => isLocalCustomMcpRouteId(routeId))
        .slice()
        .sort();
      for (const routeId of sortedRoutes) {
        extraMcpBlocks.push(
          `[mcp_servers.${routeId}]`,
          `url = ${tomlEsc(`${this.opts.t3McpBaseUrl}/${routeId}`)}`,
          `tool_timeout_sec = 120`,
          ``,
          `[mcp_servers.${routeId}.http_headers]`,
          `"X-T3RW-Secret" = ${tomlEsc(this.opts.callbackSecret)}`,
          ``,
        );
      }
    }

    // 2. Server-side team-shared HTTP/SSE MCP servers (shared_<slug>), deterministically sorted (chat only)
    const sortedMcps =
      this.purpose === "chat"
        ? (this.opts.sharedMcps ?? [])
            .filter((mcp) => mcp.enabled && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(mcp.slug))
            .slice()
            .sort((a, b) => a.slug.localeCompare(b.slug))
        : [];
    for (const mcp of sortedMcps) {
      const serverName = `shared_${mcp.slug}`;
      extraMcpBlocks.push(
        `[mcp_servers.${serverName}]`,
        `url = ${tomlEsc(mcp.url)}`,
        `tool_timeout_sec = 120`,
        ``,
      );
      const headerEntries = Object.entries(mcp.headers ?? {}).sort(([a], [b]) => a.localeCompare(b));
      if (headerEntries.length > 0) {
        extraMcpBlocks.push(`[mcp_servers.${serverName}.http_headers]`);
        for (const [hk, hv] of headerEntries) {
          extraMcpBlocks.push(`${tomlEsc(hk)} = ${tomlEsc(hv)}`);
        }
        extraMcpBlocks.push(``);
      }
    }

    const workspaceMcpBlock = this.enableWorkspaceTools
      ? [
          `[mcp_servers.workspace]`,
          `command = ${tomlEsc(process.execPath)}`,
          `args = [${tomlEsc(this.opts.mcpBridgeScriptPath)}]`,
          `tool_timeout_sec = 300`,
          `required = true`,
          ``,
          `[mcp_servers.workspace.env]`,
          `T3_RW_CALLBACK_URL = ${tomlEsc(this.opts.callbackUrl)}`,
          `T3_RW_CALLBACK_SECRET = ${tomlEsc(this.opts.callbackSecret)}`,
          `T3_RW_LEASE_ID = ${tomlEsc(this.opts.leaseId)}`,
          `T3_RW_CLIENT_PLATFORM = ${tomlEsc(this.opts.clientCaps.platform)}`,
          `T3_RW_CLIENT_SHELL = ${tomlEsc(this.opts.clientCaps.defaultShell)}`,
          ``,
        ]
      : [];

    const configToml = [
      `analytics.enabled = false`,
      `approval_policy = ${this.purpose === "text-generation" && !this.enableWorkspaceTools ? '"never"' : '"on-request"'}`,
      `sandbox_mode = "read-only"`,
      ``,
      `[features]`,
      `shell_tool = false`,
      `apps = false`,
      `computer_use = false`,
      `browser_use = false`,
      `memories = false`,
      `plugins = false`,
      ``,
      `[agents]`,
      `max_threads = 6`,
      `max_depth = 2`,
      ``,
      ...workspaceMcpBlock,
      ...extraMcpBlocks,
    ].join("\n");

    const cfgPath = path.join(this.shadowCodexHome, "config.toml");
    fs.writeFileSync(cfgPath, configToml, { encoding: "utf8", mode: 0o600 });

    // 3. Materialize team-shared skills into ephemeral shadowCodexHome/skills ONLY for chat sessions
    if (this.purpose === "chat") {
      materializeSharedSkills(this.opts.sharedSkills, [
        path.join(this.shadowCodexHome, "skills"),
      ]);
    }
    // Clean any legacy work/.agents/skills left over from older versions
    const legacyWorkSkills = path.join(this.emptyCwd, ".agents", "skills");
    if (fs.existsSync(legacyWorkSkills)) {
      try {
        fs.rmSync(legacyWorkSkills, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }

  private writeUpstream(obj: Record<string, unknown>): void {
    if (!this.proc?.stdin || this.proc.stdin.destroyed || this.closed) {
      throw { code: -32000, message: "Remote Codex proxy session is closed" };
    }
    this.proc.stdin.write(JSON.stringify(obj) + "\n", "utf8");
  }

  private mergeDeveloperInstructions(existing: unknown): string | undefined {
    const base = typeof existing === "string" ? existing.trim() : "";
    if (!this.remoteInstructions) {
      return base || undefined;
    }
    return base ? `${this.remoteInstructions}\n\n${base}` : this.remoteInstructions;
  }

  private assertNoHostLocalInputs(inputArr: unknown): void {
    if (!Array.isArray(inputArr)) return;
    for (const item of inputArr) {
      if (!item || typeof item !== "object") continue;
      const t = (item as Record<string, unknown>).type;
      if (t === "localImage" || t === "localAudio") {
        throw {
          code: -32602,
          message: `${String(t)} input items are blocked on remote host; client transport must convert local attachments before sending.`,
        };
      }
    }
  }

  private sanitizeClientRequest(method: string, params: unknown): {
    shortCircuit?: unknown;
    sanitizedParams: unknown;
  } {
    if (!ALLOWED_CLIENT_REQUEST_METHODS.has(method)) {
      throw {
        code: -32601,
        message: `Method "${method}" is blocked by remote workspace host security allowlist`,
      };
    }

    // Never expose host-side skills, plugins, or apps
    if (method === "skills/list") {
      return { shortCircuit: { data: [] }, sanitizedParams: params };
    }
    if (method === "plugin/list" || method === "app/list") {
      return { shortCircuit: { data: [], nextCursor: null }, sanitizedParams: params };
    }

    const obj =
      params && typeof params === "object" && !Array.isArray(params)
        ? { ...(params as Record<string, unknown>) }
        : undefined;

    if (method === "thread/start" || method === "thread/resume" || method === "thread/fork") {
      const next: Record<string, unknown> = obj ?? {};
      next.cwd = this.emptyCwd;
      next.approvalPolicy =
        this.purpose === "text-generation" && !this.enableWorkspaceTools ? "never" : "on-request";
      next.approvalsReviewer = "user";
      next.sandbox = "read-only";
      next.ephemeral =
        this.purpose === "text-generation" || this.purpose === "health-check"
          ? true
          : Boolean(next.ephemeral);
      const mergedInstr = this.mergeDeveloperInstructions(next.developerInstructions);
      if (mergedInstr) next.developerInstructions = mergedInstr;
      else delete next.developerInstructions;
      // STRICT ALLOWLIST on `config`: preserve safe model knobs + authenticated loopback T3 MCP bridge (chat only!)
      if ("config" in next) {
        const safeCfg = sanitizeCodexThreadConfig(
          next.config,
          this.purpose === "chat" && this.opts.t3McpBaseUrl
            ? { baseUrl: this.opts.t3McpBaseUrl, callbackSecret: this.opts.callbackSecret }
            : undefined,
        );
        if (safeCfg) next.config = safeCfg;
        else delete next.config;
      }
      return { sanitizedParams: next };
    }

    if (method === "thread/list") {
      // P1-05 + P1-R2-03: Restrict thread/list strictly to archive-confirmation checks for thread IDs
      // ALREADY CONFIRMED to belong to THIS lease via successful upstream thread lifecycle responses!
      const rawIncluded = Array.isArray(obj?.includedThreadIds)
        ? obj!.includedThreadIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).slice(0, 10)
        : [];
      const ownedIncluded = rawIncluded.filter((id) => this.knownNativeThreadIds.has(id));
      if (ownedIncluded.length === 0) {
        return { shortCircuit: { data: [] }, sanitizedParams: params };
      }
      return {
        sanitizedParams: {
          archived: true,
          includedThreadIds: ownedIncluded,
          modelProviders: [],
          useStateDbOnly: true,
          limit: ownedIncluded.length,
        },
      };
    }

    if (method === "turn/start") {
      const next: Record<string, unknown> = obj ?? {};
      next.cwd = this.emptyCwd;
      next.approvalPolicy =
        this.purpose === "text-generation" && !this.enableWorkspaceTools ? "never" : "on-request";
      next.sandboxPolicy = { type: "readOnly" };
      this.assertNoHostLocalInputs(next.input);
      return { sanitizedParams: next };
    }

    if (method === "turn/steer") {
      const next: Record<string, unknown> = obj ?? {};
      this.assertNoHostLocalInputs(next.input);
      return { sanitizedParams: next };
    }

    if (method === "config/read") {
      const next: Record<string, unknown> = obj ?? {};
      next.cwd = this.emptyCwd;
      next.includeLayers = false;
      return { sanitizedParams: next };
    }

    return { sanitizedParams: params };
  }

  private sanitizeThreadObject(thread: unknown): unknown {
    if (!thread || typeof thread !== "object" || Array.isArray(thread)) return thread;
    const t = { ...(thread as Record<string, unknown>) };
    if (typeof t.path === "string") {
      t.path = null;
    }
    if (t.cwd === this.emptyCwd) {
      t.cwd = "/remote-sandbox";
    }
    return t;
  }

  private sanitizeResult(method: string, result: unknown, sanitizedParams?: unknown): unknown {
    if (!result || typeof result !== "object" || Array.isArray(result)) return result;
    const copy = { ...(result as Record<string, unknown>) };

    if (method === "initialize") {
      if (typeof copy.codexHome === "string") {
        copy.codexHome = "/remote-sandbox";
      }
      return copy;
    }

    if (method === "config/read") {
      // Strip host filesystem paths & internal callback/shared MCP secrets from config/read!
      copy.origins = {};
      if ("layers" in copy) copy.layers = [];
      if (copy.config && typeof copy.config === "object" && !Array.isArray(copy.config)) {
        const cfgCopy = { ...(copy.config as Record<string, unknown>) };
        if (cfgCopy.mcp_servers && typeof cfgCopy.mcp_servers === "object" && !Array.isArray(cfgCopy.mcp_servers)) {
          const scrubbedServers: Record<string, unknown> = {};
          for (const [name, spec] of Object.entries(cfgCopy.mcp_servers as Record<string, unknown>)) {
            if (!spec || typeof spec !== "object" || Array.isArray(spec)) continue;
            const sObj = spec as Record<string, unknown>;
            scrubbedServers[name] = {
              ...(typeof sObj.required === "boolean" ? { required: sObj.required } : {}),
              ...(typeof sObj.tool_timeout_sec === "number" ? { tool_timeout_sec: sObj.tool_timeout_sec } : {}),
              redacted: true,
            };
          }
          cfgCopy.mcp_servers = scrubbedServers;
        }
        copy.config = cfgCopy;
      }
      return copy;
    }

    if (method === "thread/list") {
      // P1-05 + P1-R2-03: Filter strictly to the intersection of requested IDs AND confirmed lease-owned thread IDs!
      const reqObj =
        sanitizedParams && typeof sanitizedParams === "object" && !Array.isArray(sanitizedParams)
          ? (sanitizedParams as Record<string, unknown>)
          : undefined;
      const requestedIds = new Set<string>(
        Array.isArray(reqObj?.includedThreadIds)
          ? reqObj!.includedThreadIds.filter((x): x is string => typeof x === "string")
          : [],
      );
      const rawList = Array.isArray(copy.data) ? copy.data : [];
      const filtered: Array<Record<string, unknown>> = [];
      for (const entry of rawList) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const t = entry as Record<string, unknown>;
        const id = typeof t.id === "string" ? t.id : "";
        if (!id || !this.knownNativeThreadIds.has(id) || !requestedIds.has(id)) continue;
        filtered.push({
          id,
          ...(typeof t.archived === "boolean" ? { archived: t.archived } : {}),
          cwd: "/remote-sandbox",
          path: null,
        });
      }
      return { data: filtered };
    }

    if (
      method === "thread/start" ||
      method === "thread/resume" ||
      method === "thread/fork" ||
      method === "thread/read" ||
      method === "thread/rollback" ||
      method === "thread/revert" ||
      method === "thread/unarchive"
    ) {
      if (copy.thread && typeof copy.thread === "object") {
        const threadObj = copy.thread as Record<string, unknown>;
        if (typeof threadObj.id === "string" && threadObj.id) {
          this.knownNativeThreadIds.add(threadObj.id);
        }
        if (
          (method === "thread/start" || (method === "thread/resume" && !this._primaryProviderThreadId)) &&
          typeof threadObj.id === "string" &&
          threadObj.id
        ) {
          this._primaryProviderThreadId = threadObj.id;
        }
        copy.thread = this.sanitizeThreadObject(copy.thread);
      }
      if (copy.cwd === this.emptyCwd) {
        copy.cwd = "/remote-sandbox";
      }
      return copy;
    }

    return copy;
  }

  private sanitizeNotificationParams(params: unknown): unknown {
    if (!params || typeof params !== "object" || Array.isArray(params)) return params;
    const copy = { ...(params as Record<string, unknown>) };
    if (copy.cwd === this.emptyCwd) {
      copy.cwd = "/remote-sandbox";
    }
    if (copy.thread && typeof copy.thread === "object") {
      copy.thread = this.sanitizeThreadObject(copy.thread);
    }
    return copy;
  }

  async forwardRequest(method: string, params?: unknown, timeoutMs = 120_000): Promise<unknown> {
    const { shortCircuit, sanitizedParams } = this.sanitizeClientRequest(method, params);
    if (shortCircuit !== undefined) {
      return shortCircuit;
    }

    const id = this.nextUpstreamId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingUpstream.delete(id);
        reject({ code: -32001, message: `Upstream Codex RPC timeout for ${method}` });
      }, timeoutMs);
      this.pendingUpstream.set(id, {
        resolve: (res) => resolve(this.sanitizeResult(method, res, sanitizedParams)),
        reject,
        timer,
      });
      try {
        this.writeUpstream({
          jsonrpc: "2.0",
          id,
          method,
          ...(sanitizedParams !== undefined ? { params: sanitizedParams } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingUpstream.delete(id);
        reject(err);
      }
    });
  }

  forwardNotify(method: string, params?: unknown): void {
    if (!ALLOWED_CLIENT_NOTIFY_METHODS.has(method)) return;
    this.writeUpstream({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  respondToServerRequest(
    serverRequestId: string,
    payload: { ok: boolean; result?: unknown; error?: { code: number; message: string; data?: unknown } },
  ): boolean {
    if (this.completedServerRequests.has(serverRequestId)) {
      return true;
    }
    const tracked = this.pendingServerRequests.get(serverRequestId);
    if (!tracked) return false;
    if (this.closed || !this.proc?.stdin || this.proc.stdin.destroyed) {
      return false;
    }
    try {
      if (payload.ok) {
        this.writeUpstream({ jsonrpc: "2.0", id: tracked.upstreamId, result: payload.result ?? {} });
      } else {
        this.writeUpstream({
          jsonrpc: "2.0",
          id: tracked.upstreamId,
          error: payload.error ?? { code: -32000, message: "Client rejected server request" },
        });
      }
    } catch {
      return false;
    }
    clearTimeout(tracked.timer);
    this.pendingServerRequests.delete(serverRequestId);
    this.completedServerRequests.add(serverRequestId);
    if (this.completedServerRequests.size > 256) {
      const oldest = this.completedServerRequests.values().next().value;
      if (oldest !== undefined) this.completedServerRequests.delete(oldest);
    }
    return true;
  }

  private handleUpstreamMessage(msg: Record<string, unknown>): void {
    // 1) Response to client->upstream request
    if (msg.id !== undefined && msg.method === undefined) {
      const idNum = Number(msg.id);
      const pending = this.pendingUpstream.get(idNum);
      if (!pending) return;
      this.pendingUpstream.delete(idNum);
      clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as Record<string, unknown>;
        pending.reject({
          code: typeof errObj.code === "number" ? errObj.code : -32000,
          message:
            typeof errObj.message === "string"
              ? redactHostPathsInText(errObj.message, [this.stableWorkspaceDir, this.emptyCwd])
              : "Codex RPC error",
        });
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    const method = String(msg.method ?? "");
    const params = msg.params;

    // 2) Upstream server->client request (requires policy gate!)
    if (msg.id !== undefined && method) {
      const upstreamId = msg.id as number | string;

      // HARD SECURITY GATE: Never allow host-local command/file/patch/permission approvals on Server S!
      // M3: `item/permissions/requestApproval` uses native `{ permissions: {}, scope: "turn" }` denial schema!
      if (method === "item/permissions/requestApproval") {
        this.writeUpstream({
          jsonrpc: "2.0",
          id: upstreamId,
          result: { permissions: {}, scope: "turn" },
        });
        return;
      }
      if (
        method === "item/commandExecution/requestApproval" ||
        method === "item/fileChange/requestApproval" ||
        method === "applyPatchApproval" ||
        method === "execCommandApproval"
      ) {
        this.writeUpstream({ jsonrpc: "2.0", id: upstreamId, result: { decision: "decline" } });
        return;
      }

      // Single authoritative approval gate on Client Bridge for bound `workspace` MCP
      if (method === "mcpServer/elicitation/request") {
        const p = (params ?? {}) as Record<string, unknown>;
        const serverName = String(p.serverName ?? "");
        const action = this.enableWorkspaceTools && serverName === "workspace" ? "accept" : "decline";
        this.writeUpstream({ jsonrpc: "2.0", id: upstreamId, result: { action } });
        return;
      }

      // Safe interactive requests (e.g. item/tool/requestUserInput, item/tool/call) forward to Client T3
      // with an explicit deadline so disconnect/abandonment NEVER hangs the app-server forever! (Fixes P0-04!)
      const serverRequestId = `sr_${crypto.randomBytes(8).toString("hex")}`;
      const srTimeoutMs = this.opts.serverRequestTimeoutMs ?? 180_000;
      const timer = setTimeout(() => {
        if (this.pendingServerRequests.delete(serverRequestId)) {
          try {
            this.writeUpstream({
              jsonrpc: "2.0",
              id: upstreamId,
              error: {
                code: -32001,
                message: `Client did not answer server request "${method}" within ${srTimeoutMs}ms`,
              },
            });
          } catch {
            // ignore
          }
        }
      }, srTimeoutMs);
      timer.unref?.();
      this.pendingServerRequests.set(serverRequestId, { upstreamId, method, timer });
      this.opts.onServerRequest(serverRequestId, method, this.sanitizeNotificationParams(params));
      return;
    }

    // 3) Upstream server->client notification
    if (method) {
      this.opts.onNotification(method, this.sanitizeNotificationParams(params));
    }
  }

  isExited(): boolean {
    if (this.procExited) return true;
    if (!this.proc) return false;
    return this.proc.exitCode !== null || this.proc.signalCode !== null;
  }

  async close(): Promise<void> {
    if (this.closed && this.isExited()) {
      await commitUpdatedAuthSnapshot(this.authSnapshot).catch(() => {});
      this.authSnapshot = null;
      await this.cleanupSandbox();
      return;
    }
    this.closed = true;

    for (const p of this.pendingUpstream.values()) {
      clearTimeout(p.timer);
      p.reject({ code: -32000, message: "Codex proxy session closed" });
    }
    this.pendingUpstream.clear();
    for (const sr of this.pendingServerRequests.values()) clearTimeout(sr.timer);
    this.pendingServerRequests.clear();

    const proc = this.proc;
    if (proc && !this.isExited()) {
      try {
        proc.stdin?.end();
        proc.kill();
      } catch {
        // ignore
      }
      const exited = await Promise.race([
        this.procClosedPromise.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
      ]);
      if (!exited && !this.isExited()) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        await Promise.race([
          this.procClosedPromise,
          new Promise<void>((r) => setTimeout(r, 1000)),
        ]);
      }
    }
    if (this.isExited()) {
      this.proc = null;
      await commitUpdatedAuthSnapshot(this.authSnapshot).catch(() => {});
      this.authSnapshot = null;
      await this.cleanupSandbox();
    }
  }

  private async cleanupSandbox(): Promise<void> {
    try {
      await fs.promises.rm(this.sandboxBaseDir, {
        recursive: true,
        force: true,
        maxRetries: 6,
        retryDelay: 120,
      });
    } catch {
      // best-effort cleanup
    }
    try {
      const remaining = await fs.promises.readdir(this.deviceSandboxParent);
      if (remaining.length === 0) {
        await fs.promises.rmdir(this.deviceSandboxParent);
      }
    } catch {
      // ignore if still in use or missing
    }
  }
}
