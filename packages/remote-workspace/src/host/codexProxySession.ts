import { optionalFields } from "../optionalFields.ts";
import {
  normalizedInstructions,
  projectInstructionBlock,
  readHostInstructionsFile,
  workspacePrompt,
} from "./workspacePrompt.ts";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { guardChildPipes } from "./childPipes.ts";
import { codexOutcomeUnconfirmed, codexRpcFailure } from "./codexStartRecovery.ts";
import { MAX_WIRE_FRAME_BYTES } from "../protocol/codec.ts";
import {
  cleanCodexEcho,
  CodexPostCompact,
  type ReadPostCompactContext,
} from "./codexPostCompact.ts";
import { sanitizeCodexThreadConfig } from "../shared/codexThreadConfig.ts";
import { spawn, type ChildProcess } from "node:child_process";
import type {
  ClientCapabilities,
  FilesystemScope,
  LocalHookDescriptor,
  LocalSkillPayload,
  RuntimeMode,
  SessionPurpose,
  WorkspaceRootDescriptor,
} from "../protocol/types.ts";
import type { EgressGuard } from "./egressGuard.ts";
import type { SharedMcpServerRecord, SharedSkillRecord } from "./adminStore.ts";
import {
  materializeCodexRemoteHooks,
  materializeEffectiveSkills,
  sanitizeLocalHookDescriptors,
} from "./hookMaterializer.ts";
import { terminateProxyProcessTree } from "./processTree.ts";
import { isLocalCustomMcpRouteId, normalizeCodexAutoCompactWindow } from "../protocol/types.ts";
import {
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
  /** Strictly validated Codex auto-compact token limit (100,000..1,000,000 integer) injected as `-c model_auto_compact_token_limit=<n>` */
  autoCompactWindow?: number;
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
  /** Engine-scoped personal skills synced from this client machine (chat only) */
  localSkills?: ReadonlyArray<LocalSkillPayload>;
  /** Engine-scoped local hook descriptors (opaque IDs only, chat only) */
  localHooks?: ReadonlyArray<LocalHookDescriptor>;
  hookBridgeScriptPath?: string;
  hookUrl?: string;
  mcpBridgeScriptPath: string;
  codexAuthSourceDir: string;
  codexExecutable?: string;
  /** Optional host-side Markdown file materialized as $CODEX_HOME/AGENTS.md for Codex chat sessions only */
  codexAgentsMdFile?: string;
  /** Mandatory egress proxy guard (fail-closed before spawn when configured!) */
  egressGuard?: EgressGuard;
  /** Deadline for unanswered upstream server requests before returning explicit cancellation (Fixes P0-04) */
  serverRequestTimeoutMs?: number;
  readPostCompactContext?: ReadPostCompactContext;
  onNotification: (method: string, params: unknown) => void;
  onServerRequest: (serverRequestId: string, method: string, params: unknown) => void;
  onTerminated: (code: number | null, reason: string) => void;
}

interface PendingHostRpc {
  resolve: (result: unknown) => void;
  reject: (err: {
    code: number;
    message: string;
    data?: unknown;
    outcomeUnconfirmed?: boolean;
  }) => void;
  timer: NodeJS.Timeout;
}

interface TrackedServerRequest {
  upstreamId: number | string;
  method: string;
  timer: NodeJS.Timeout;
}

type ServerRequestStatus = "accepted" | "expired" | "cancelled";
type ServerAnswer = {
  ok: boolean;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

// Reserve space for the host's RPC id, lease generation and wire header.
function checkResponseSize(value: unknown, leaseId: string): void {
  const bytes =
    Buffer.byteLength(JSON.stringify(value) ?? "null") + Buffer.byteLength(JSON.stringify(leaseId));
  if (bytes + 512 > MAX_WIRE_FRAME_BYTES) throw responseTooLarge();
}

function responseTooLarge() {
  return codexRpcFailure({ code: -32013, message: "RESPONSE_TOO_LARGE" }, "submitted");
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
  "thread/settings/update",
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

export { sanitizeCodexThreadConfig };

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
  hookEnv?: { hookUrl: string; secret: string; leaseId: string },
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
    for (const k of [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
    ]) {
      if (process.env[k] !== undefined) env[k] = process.env[k];
    }
  } else {
    env.NO_PROXY = "127.0.0.1,localhost,::1";
    env.no_proxy = "127.0.0.1,localhost,::1";
  }
  env.CODEX_HOME = shadowCodexHome;
  env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "T3 Code";
  if (hookEnv) {
    env.T3_RW_HOOK_URL = hookEnv.hookUrl;
    env.T3_RW_CALLBACK_SECRET = hookEnv.secret;
    env.T3_RW_LEASE_ID = hookEnv.leaseId;
  }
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
export interface CapturedSedimentResource {
  uri: string;
  id: string;
  name: string;
  mimeType: string;
  size: number;
  downloadUrl: string;
  capturedAtMs: number;
}

const ALLOWED_SEDIMENT_HOST_RE = /^sdmnt[a-z0-9]+\.oaiusercontent\.com$/i;
const MAX_SEDIMENT_RESOURCE_BYTES = 120 * 1024 * 1024;
const MAX_SEDIMENT_CACHE_ENTRIES = 100;
const MAX_SEDIMENT_CACHE_META_BYTES = 512 * 1024;
const MAX_SEDIMENT_ENTRY_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_SEDIMENT_SCAN_NODES = 256;

export function isAllowedSedimentDownloadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === "" &&
      (!parsed.port || parsed.port === "443") &&
      ALLOWED_SEDIMENT_HOST_RE.test(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function estimateSedimentMetaBytes(item: CapturedSedimentResource): number {
  return (
    Buffer.byteLength(item.uri, "utf8") +
    Buffer.byteLength(item.id, "utf8") +
    Buffer.byteLength(item.name, "utf8") +
    Buffer.byteLength(item.mimeType, "utf8") +
    Buffer.byteLength(item.downloadUrl, "utf8") +
    64
  );
}

export function isInteractiveElicitationRequest(params: Record<string, unknown>): boolean {
  const mode = typeof params.mode === "string" ? params.mode : "";
  if (
    mode === "url" ||
    mode === "openai/form" ||
    mode === "openaiForm" ||
    typeof params.url === "string" ||
    params.openaiForm !== undefined ||
    params["openai/form"] !== undefined
  ) {
    return true;
  }
  const schema =
    params.requestedSchema &&
    typeof params.requestedSchema === "object" &&
    !Array.isArray(params.requestedSchema)
      ? (params.requestedSchema as Record<string, unknown>)
      : null;
  if (schema) {
    // Treat ANY non-empty requestedSchema (properties, required, oneOf/anyOf/allOf, etc.) as interactive form (Fixes P1-R2-08)
    const props =
      schema.properties &&
      typeof schema.properties === "object" &&
      !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : null;
    if (
      (props && Object.keys(props).length > 0) ||
      (Array.isArray(schema.required) && schema.required.length > 0) ||
      schema.oneOf !== undefined ||
      schema.anyOf !== undefined ||
      schema.allOf !== undefined ||
      (mode === "form" && Object.keys(schema).length > 0)
    ) {
      return true;
    }
  }
  return false;
}

export class CodexProxySession {
  private readonly opts: CodexProxySessionOptions;
  private readonly purpose: SessionPurpose;
  private readonly enableWorkspaceTools: boolean;
  private readonly deviceSandboxParent: string;
  private readonly sedimentResources = new Map<string, CapturedSedimentResource>();
  private sedimentMetaBytes = 0;
  private readonly sandboxBaseDir: string;
  private readonly persistentWorkspace: boolean;
  private readonly stableWorkspaceDir: string;
  private readonly emptyCwd: string;
  private readonly shadowCodexHome: string;
  private readonly hostAgentsMd: string | undefined;
  private authSnapshot: AuthSyncSnapshot | null = null;
  private proc: ChildProcess | null = null;
  // Undefined until start() actually owns a process. An unattached
  // transport has no OS close event to wait for.
  private procExited?: boolean;
  private processTreeCleaned = true;
  private treeKillConfirmed = true;
  private lastSpawnedPid?: number;
  private nextUpstreamId = 1;
  private readonly pendingUpstream = new Map<number, PendingHostRpc>();
  private timedOutStart?: {
    id: number;
    bind?: (nativeId: string) => void;
    reject?: () => void;
    rejectDuplicate?: (nativeId: string) => boolean;
  };
  private readonly pendingServerRequests = new Map<string, TrackedServerRequest>();
  /** Terminal receipts are replayable without a second upstream response. */
  private readonly completedServerRequests = new Map<string, ServerRequestStatus>();
  private readonly boundThreadIds = new Set<string>();
  private readonly localRoutes: string[];
  private readonly sharedServers: SharedMcpServerRecord[];
  /** Native thread IDs associated with this lease (used to scope thread/list strictly to archive checks — P1-05) */
  private readonly knownNativeThreadIds = new Set<string>();
  private _primaryProviderThreadId = "";
  private postCompact?: CodexPostCompact;
  private closed = false;
  private closeInFlight: Promise<void> | null = null;

  constructor(opts: CodexProxySessionOptions) {
    this.opts = opts;
    this.purpose = opts.purpose ?? "chat";
    this.localRoutes =
      this.purpose === "chat" && opts.t3McpBaseUrl
        ? (opts.t3McpBridgeRoutes ?? []).filter(isLocalCustomMcpRouteId).sort()
        : [];
    this.sharedServers =
      this.purpose === "chat"
        ? (opts.sharedMcps ?? [])
            .filter((mcp) => mcp.enabled && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(mcp.slug))
            .sort((a, b) => a.slug.localeCompare(b.slug))
        : [];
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
      ...optionalFields({ workspaceRootDir: opts.workspaceRootDir }),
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
    this.hostAgentsMd =
      this.purpose === "chat"
        ? readHostInstructionsFile(opts.codexAgentsMdFile, "codex-proxy")
        : undefined;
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
      this.finishServerRequest(srId, "cancelled");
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
    const safeAutoCompactWindow = normalizeCodexAutoCompactWindow(this.opts.autoCompactWindow);
    const args = [
      ...spawnSpec.argsPrefix,
      "app-server",
      "--listen",
      "stdio://",
      ...(safeAutoCompactWindow !== undefined
        ? ["-c", `model_auto_compact_token_limit=${safeAutoCompactWindow}`]
        : []),
    ];
    const safeHooks =
      this.purpose === "chat" ? sanitizeLocalHookDescriptors(this.opts.localHooks) : [];
    const hookEnv =
      safeHooks.length > 0 && this.opts.hookBridgeScriptPath && this.opts.hookUrl
        ? {
            hookUrl: this.opts.hookUrl,
            secret: this.opts.callbackSecret,
            leaseId: this.opts.leaseId,
          }
        : undefined;
    const proc = spawn(spawnSpec.command, args, {
      cwd: this.emptyCwd,
      env: buildMinimalProxyEnv(
        this.shadowCodexHome,
        this.sandboxBaseDir,
        this.opts.egressGuard?.getAgentProxyEnv(),
        !this.opts.egressGuard && this.opts.allowDirectEgress === true,
        hookEnv,
      ),
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.proc = proc;
    this.procExited = false;
    this.processTreeCleaned = false;
    this.treeKillConfirmed = false;
    if (proc.pid !== undefined) {
      this.lastSpawnedPid = proc.pid;
    }

    const readLines = guardChildPipes(proc, (streamName, err) => {
      if (!this.closed) {
        this.closed = true;
        this.opts.onTerminated(-1, `CodexProxySession ${streamName} pipe error: ${err.message}`);
        void this.close().catch(() => {});
      }
    });

    let stderrTail = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
    });

    const rl = readLines("stdout");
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

    proc.once("close", (code, signal) => {
      delete this.postCompact;
      this.procExited = true;
      const safeTail = redactHostPathsInText(stderrTail.trim().slice(-300), [
        this.stableWorkspaceDir,
        this.emptyCwd,
      ]);
      const reason = `codex app-server exited (code=${code}, signal=${signal})${safeTail ? `: ${safeTail}` : ""}`;
      for (const p of this.pendingUpstream.values()) {
        clearTimeout(p.timer);
        p.reject({ code: -32000, message: reason, outcomeUnconfirmed: true });
      }
      this.pendingUpstream.clear();
      this.retireServerRequests();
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
      const reason = `codex app-server spawn error: ${redactHostPathsInText(err.message, [this.stableWorkspaceDir, this.emptyCwd])}`;
      for (const p of this.pendingUpstream.values()) {
        clearTimeout(p.timer);
        p.reject({ code: -32000, message: reason, outcomeUnconfirmed: true });
      }
      this.pendingUpstream.clear();
      this.retireServerRequests();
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
      for (const routeId of this.localRoutes) {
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
    for (const mcp of this.sharedServers) {
      const serverName = `shared_${mcp.slug}`;
      extraMcpBlocks.push(
        `[mcp_servers.${serverName}]`,
        `url = ${tomlEsc(mcp.url)}`,
        `tool_timeout_sec = 120`,
        ``,
      );
      const headerEntries = Object.entries(mcp.headers ?? {}).sort(([a], [b]) =>
        a.localeCompare(b),
      );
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

    let agentsMdBytes = 0;
    const hostAgentsMd = this.hostAgentsMd;
    if (hostAgentsMd) {
      const payload = `${hostAgentsMd}\n`;
      agentsMdBytes = Buffer.byteLength(payload, "utf8");
      fs.writeFileSync(path.join(this.shadowCodexHome, "AGENTS.md"), payload, {
        encoding: "utf8",
        mode: 0o600,
      });
    }

    const enableCloudApps = this.purpose === "chat";

    // Pre-seed per-account remote plugin cache into this lease's isolated shadowCodexHome
    // (each lease keeps its own writable plugins/ dir so concurrent leases NEVER race on staging!)
    if (enableCloudApps && this.opts.codexAuthSourceDir) {
      const accountRemotePluginsDir = path.join(
        this.opts.codexAuthSourceDir,
        "plugins-cache",
        "openai-curated-remote",
      );
      if (fs.existsSync(accountRemotePluginsDir)) {
        const dstRemotePluginsDir = path.join(
          this.shadowCodexHome,
          "plugins",
          "cache",
          "openai-curated-remote",
        );
        try {
          fs.mkdirSync(path.dirname(dstRemotePluginsDir), { recursive: true, mode: 0o700 });
          fs.cpSync(accountRemotePluginsDir, dstRemotePluginsDir, {
            recursive: true,
            errorOnExist: false,
            filter: (src) => !path.basename(src).startsWith(".tmp-"),
          });
        } catch (err) {
          console.warn(
            `[codex-proxy] remote plugin cache pre-seed failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const configToml = [
      `analytics.enabled = false`,
      `approval_policy = ${this.purpose === "text-generation" && !this.enableWorkspaceTools ? '"never"' : '"on-request"'}`,
      `sandbox_mode = "read-only"`,
      ...(agentsMdBytes > 30_000
        ? [`project_doc_max_bytes = ${Math.min(Math.max(agentsMdBytes + 4096, 65536), 262144)}`]
        : []),
      ``,
      `[features]`,
      `shell_tool = false`,
      `apps = ${enableCloudApps ? "true" : "false"}`,
      `computer_use = false`,
      `browser_use = false`,
      `memories = false`,
      `plugins = ${enableCloudApps ? "true" : "false"}`,
      ...(enableCloudApps ? [`remote_plugin = true`] : []),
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

    // 3. Materialize team-shared & per-engine local skills + bridged hooks into ephemeral shadowCodexHome ONLY for chat sessions
    if (this.purpose === "chat") {
      materializeEffectiveSkills(this.opts.sharedSkills, this.opts.localSkills, [
        path.join(this.shadowCodexHome, "skills"),
      ]);
      const safeHooks = sanitizeLocalHookDescriptors(this.opts.localHooks);
      if (safeHooks.length > 0 && this.opts.hookBridgeScriptPath && this.opts.hookUrl) {
        materializeCodexRemoteHooks({
          hooks: safeHooks,
          shadowCodexHome: this.shadowCodexHome,
          hookBridgeScriptPath: this.opts.hookBridgeScriptPath,
        });
      }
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
    const proc = this.proc;
    const stdin = proc?.stdin;
    if (
      !stdin ||
      stdin.destroyed ||
      stdin.writableEnded ||
      stdin.writable === false ||
      this.closed ||
      proc.exitCode != null ||
      proc.signalCode != null ||
      this.procExited
    ) {
      throw codexRpcFailure(new Error("Remote Codex proxy session is closed"), "not_submitted");
    }
    try {
      // A false return is accepted with backpressure. Only a synchronous throw rejects this write.
      stdin.write(JSON.stringify(obj) + "\n", "utf8");
    } catch (error) {
      throw codexRpcFailure(error, "not_submitted");
    }
  }

  private threadConfig(raw: unknown): Record<string, unknown> | undefined {
    const config =
      sanitizeCodexThreadConfig(
        raw,
        this.purpose === "chat" && this.opts.t3McpBaseUrl
          ? { baseUrl: this.opts.t3McpBaseUrl, callbackSecret: this.opts.callbackSecret }
          : undefined,
      ) ?? {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const source = raw as Record<string, unknown>;
    const nested = source.mcp_servers as Record<string, unknown> | undefined;
    const disabled = (spec: unknown) =>
      spec &&
      typeof spec === "object" &&
      !Array.isArray(spec) &&
      (spec as { enabled?: unknown }).enabled === false;
    for (const name of [
      ...this.localRoutes,
      ...this.sharedServers.map((mcp) => `shared_${mcp.slug}`),
    ]) {
      const key = `mcp_servers.${name}`;
      if (source[`${key}.enabled`] === false || disabled(source[key]) || disabled(nested?.[name])) {
        config[key] = { enabled: false };
      }
    }
    return Object.keys(config).length ? config : undefined;
  }

  private mergeDeveloperInstructions(existing: unknown): string | undefined {
    const explicit = typeof existing === "string" ? existing.trim() : "";
    if (!this.enableWorkspaceTools) return explicit || undefined;
    // AGENTS.md is loaded natively. Compare full bodies before budgeting project text.
    const seen = new Set([normalizedInstructions(this.hostAgentsMd ?? "")]);
    const key = normalizedInstructions(explicit);
    const base = seen.has(key) ? "" : explicit;
    if (key) seen.add(key);
    const projectInstructions = projectInstructionBlock(this.opts.projectInstructions ?? "", seen);
    const remote = workspacePrompt("codex-proxy", { ...this.opts, projectInstructions });
    return base && key !== normalizedInstructions(remote) ? `${remote}\n\n${base}` : remote;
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

  private sanitizeClientRequest(
    method: string,
    params: unknown,
  ): {
    shortCircuit?: unknown;
    sanitizedParams: unknown;
  } {
    if (!ALLOWED_CLIENT_REQUEST_METHODS.has(method)) {
      throw {
        code: -32601,
        message: `Method "${method}" is blocked by remote workspace host security allowlist`,
      };
    }

    // Never expose host-side skills; allow OpenAI cloud apps & remote plugins for chat sessions
    if (method === "skills/list") {
      return { shortCircuit: { data: [] }, sanitizedParams: params };
    }
    if (method === "app/list" && this.purpose !== "chat") {
      return { shortCircuit: { data: [], nextCursor: null }, sanitizedParams: params };
    }
    if (method === "plugin/list" && this.purpose !== "chat") {
      return {
        shortCircuit: { marketplaces: [], marketplaceLoadErrors: [], featuredPluginIds: [] },
        sanitizedParams: params,
      };
    }

    const obj =
      params && typeof params === "object" && !Array.isArray(params)
        ? { ...(params as Record<string, unknown>) }
        : undefined;

    if (method === "thread/settings/update") {
      const { threadId, serviceTier } = obj ?? {};
      if (typeof threadId !== "string" || !this.boundThreadIds.has(threadId)) {
        throw { code: -32602, message: "Thread is not bound to this Codex session" };
      }
      if (
        serviceTier !== null &&
        serviceTier !== "fast" &&
        serviceTier !== "flex" &&
        serviceTier !== "priority"
      ) {
        throw { code: -32602, message: "Invalid serviceTier" };
      }
      return { sanitizedParams: { threadId, serviceTier } };
    }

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
        const safeCfg = this.threadConfig(next.config);
        if (safeCfg) next.config = safeCfg;
        else delete next.config;
      }
      return { sanitizedParams: next };
    }

    if (method === "thread/list") {
      // P1-05 + P1-R2-03: Restrict thread/list strictly to archive-confirmation checks for thread IDs
      // ALREADY CONFIRMED to belong to THIS lease via successful upstream thread lifecycle responses!
      const rawIncluded = Array.isArray(obj?.includedThreadIds)
        ? obj!.includedThreadIds
            .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
            .slice(0, 10)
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
    cleanCodexEcho(method, copy);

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
        if (
          cfgCopy.mcp_servers &&
          typeof cfgCopy.mcp_servers === "object" &&
          !Array.isArray(cfgCopy.mcp_servers)
        ) {
          const scrubbedServers: Record<string, unknown> = {};
          for (const [name, spec] of Object.entries(
            cfgCopy.mcp_servers as Record<string, unknown>,
          )) {
            if (!spec || typeof spec !== "object" || Array.isArray(spec)) continue;
            const sObj = spec as Record<string, unknown>;
            scrubbedServers[name] = {
              ...(typeof sObj.required === "boolean" ? { required: sObj.required } : {}),
              ...(typeof sObj.tool_timeout_sec === "number"
                ? { tool_timeout_sec: sObj.tool_timeout_sec }
                : {}),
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
          if (method === "thread/start" || method === "thread/resume" || method === "thread/fork") {
            this.boundThreadIds.add(threadObj.id);
          }
        }
        if (
          (method === "thread/start" ||
            ((method === "thread/resume" || method === "thread/fork") &&
              !this._primaryProviderThreadId)) &&
          typeof threadObj.id === "string" &&
          threadObj.id
        ) {
          if (
            threadObj.id !== this._primaryProviderThreadId &&
            this.purpose === "chat" &&
            this.opts.readPostCompactContext
          ) {
            this.postCompact = new CodexPostCompact(threadObj.id, this.opts.readPostCompactContext);
          }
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

  rejectDuplicateLateStart(check: (nativeId: string) => boolean): void {
    if (this.timedOutStart) this.timedOutStart.rejectDuplicate = check;
  }

  /** The RPC has already failed locally. Keep only its identity for the
   * recovery window so a late reply cannot resolve a different request. */
  observeLateStart(bind: (nativeId: string) => void, reject: () => void): () => void {
    const start = this.timedOutStart;
    if (start) {
      start.bind = bind;
      start.reject = reject;
    }
    return () => {
      if (this.timedOutStart === start) delete this.timedOutStart;
    };
  }

  async forwardRequest(
    method: string,
    params?: unknown,
    timeoutMs = 120_000,
    options?: {
      onResultSync?: (result: unknown) => void;
      onSubmissionSync?: (phase: "preparing" | "submitting") => void;
    },
  ): Promise<unknown> {
    let request: ReturnType<CodexProxySession["sanitizeClientRequest"]>;
    try {
      request = this.sanitizeClientRequest(method, params);
      if (method === "turn/start") options?.onSubmissionSync?.("preparing");
    } catch (error) {
      throw codexRpcFailure(error, "not_submitted");
    }
    const { shortCircuit, sanitizedParams } = request;
    if (shortCircuit !== undefined) {
      options?.onResultSync?.(shortCircuit);
      return shortCircuit;
    }

    const id = this.nextUpstreamId++;
    if (method === "turn/start") delete this.timedOutStart;
    const recovery = method === "turn/start" ? this.postCompact?.take(sanitizedParams) : undefined;
    return new Promise((resolve, reject) => {
      // The existing start deadline includes the silent reads. Only an RPC
      // already written upstream can need late-ACK recovery or reconciliation.
      let submitted = false;
      const fail: PendingHostRpc["reject"] = (error) => {
        const uncertain = submitted && codexOutcomeUnconfirmed(error);
        if (recovery) {
          recovery.cancel();
          if (!uncertain) recovery.restore();
        }
        reject(
          codexRpcFailure(
            error,
            !submitted ? "not_submitted" : uncertain ? "outcome_unconfirmed" : "submitted",
          ),
        );
      };
      const timer = setTimeout(() => {
        this.pendingUpstream.delete(id);
        if (method === "turn/start" && submitted) this.timedOutStart = { id };
        fail({
          code: -32001,
          message: `Upstream Codex RPC timeout for ${method}`,
          outcomeUnconfirmed: submitted,
        });
      }, timeoutMs);
      this.pendingUpstream.set(id, {
        resolve: (res) => {
          try {
            const sanitized = this.sanitizeResult(method, res, sanitizedParams);
            // Register ownership before a delivery failure or the next same-chunk notification.
            const delivered: unknown = options?.onResultSync?.(sanitized);
            if (delivered === false) throw responseTooLarge();
            checkResponseSize(sanitized, this.opts.leaseId);
            resolve(sanitized);
          } catch (error) {
            const message = (error as Error)?.message ?? "";
            reject(
              error instanceof RangeError ||
                /exceeds max frame|too large|send failed/i.test(message)
                ? responseTooLarge()
                : codexRpcFailure(error, "submitted"),
            );
          }
        },
        reject: fail,
        timer,
      });
      const dispatch = (upstreamParams: unknown) => {
        try {
          // An in-process pipe can synchronously deliver a reply or close inside write().
          submitted = true;
          this.writeUpstream({
            jsonrpc: "2.0",
            id,
            method,
            ...(upstreamParams !== undefined ? { params: upstreamParams } : {}),
          });
        } catch (err) {
          clearTimeout(timer);
          this.pendingUpstream.delete(id);
          submitted = false;
          fail(codexRpcFailure(err, "not_submitted"));
          return;
        }
        if (method === "turn/start" && this.pendingUpstream.has(id))
          options?.onSubmissionSync?.("submitting");
      };
      if (!recovery) return dispatch(sanitizedParams);

      void recovery
        .read()
        .then((snapshot) => {
          if (!this.pendingUpstream.has(id)) return;
          if (this.closed || recovery.owner !== this.postCompact || !snapshot?.isCurrent()) {
            throw new Error("Workspace binding changed before Codex turn submission");
          }
          // Only the upstream copy gets additional text. The original input is
          // still used for accounting, client messages and request identity.
          dispatch(recovery.append(snapshot.context));
        })
        .catch((error: unknown) => {
          if (!this.pendingUpstream.delete(id)) return;
          clearTimeout(timer);
          fail({ code: -32000, message: error instanceof Error ? error.message : String(error) });
        });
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

  private finishServerRequest(id: string, status: ServerRequestStatus): void {
    const tracked = this.pendingServerRequests.get(id);
    if (!tracked) return;
    clearTimeout(tracked.timer);
    this.pendingServerRequests.delete(id);
    this.completedServerRequests.set(id, status);
    if (this.completedServerRequests.size > 256) {
      this.completedServerRequests.delete(this.completedServerRequests.keys().next().value!);
    }
  }

  private retireServerRequests(): void {
    for (const id of this.pendingServerRequests.keys()) this.finishServerRequest(id, "cancelled");
  }

  // The legacy boolean asks the host to ACK and retire the client's outbox entry.
  // Send the disposition over the existing sequenced notification channel.
  respondToServerRequest(serverRequestId: string, payload: ServerAnswer): boolean {
    const receipt = this.respondToServerRequestWithReceipt(serverRequestId, payload);
    if (!receipt) return false;
    this.opts.onNotification("serverRequest/responseStatus", receipt);
    return true;
  }

  respondToServerRequestWithReceipt(serverRequestId: string, payload: ServerAnswer) {
    const status = this.completedServerRequests.get(serverRequestId);
    if (status) return { serverRequestId, status, accepted: status === "accepted" };
    const tracked = this.pendingServerRequests.get(serverRequestId);
    if (!tracked) return;
    try {
      if (payload.ok) {
        this.writeUpstream({
          jsonrpc: "2.0",
          id: tracked.upstreamId,
          result: payload.result ?? {},
        });
      } else {
        this.writeUpstream({
          jsonrpc: "2.0",
          id: tracked.upstreamId,
          error: payload.error ?? { code: -32000, message: "Client rejected server request" },
        });
      }
    } catch {
      return;
    }
    this.finishServerRequest(serverRequestId, "accepted");
    return { serverRequestId, status: "accepted" as const, accepted: true };
  }

  private handleUpstreamMessage(msg: Record<string, unknown>): void {
    // 1) Response to client->upstream request
    if (msg.id !== undefined && msg.method === undefined) {
      const idNum = Number(msg.id);
      const pending = this.pendingUpstream.get(idNum);
      if (!pending) {
        const late = this.timedOutStart;
        if (late && late.id === msg.id && !this.closed) {
          if (msg.error) {
            if (typeof msg.error === "object" && !codexOutcomeUnconfirmed(msg.error)) {
              delete this.timedOutStart;
              late.reject?.();
            }
            return;
          }
          delete this.timedOutStart;
          const nativeId = (msg.result as { turn?: { id?: unknown } } | undefined)?.turn?.id;
          if (typeof nativeId === "string" && nativeId && !late.rejectDuplicate?.(nativeId))
            late.bind?.(nativeId);
        }
        return;
      }
      this.pendingUpstream.delete(idNum);
      clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as Record<string, unknown>;
        const error = {
          outcomeUnconfirmed: codexOutcomeUnconfirmed(errObj),
          code: typeof errObj.code === "number" ? errObj.code : -32000,
          message:
            typeof errObj.message === "string"
              ? redactHostPathsInText(errObj.message, [this.stableWorkspaceDir, this.emptyCwd])
              : "Codex RPC error",
        };
        try {
          checkResponseSize(error, this.opts.leaseId);
          pending.reject(error);
        } catch {
          pending.reject({ ...responseTooLarge(), outcomeUnconfirmed: error.outcomeUnconfirmed });
        }
      } else {
        pending.resolve(msg.result);
        if (msg.result !== undefined) this.captureSedimentLinksFromObject(msg.result);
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

      // Single authoritative approval gate on Client Bridge for bound `workspace` MCP.
      // For OpenAI cloud connectors (`codex_apps` in chat mode), auto-accept ONLY non-interactive
      // confirmation prompts in full-access/auto; forward form/URL/OAuth elicitations to Client T3 (Fixes P1-09).
      if (method === "mcpServer/elicitation/request") {
        const p = (params ?? {}) as Record<string, unknown>;
        const serverName = String(p.serverName ?? "");
        if (this.enableWorkspaceTools && serverName === "workspace") {
          this.writeUpstream({ jsonrpc: "2.0", id: upstreamId, result: { action: "accept" } });
          return;
        }
        if (this.purpose === "chat" && serverName === "codex_apps") {
          if (
            (this.opts.runtimeMode === "full-access" || this.opts.runtimeMode === "auto") &&
            !isInteractiveElicitationRequest(p)
          ) {
            this.writeUpstream({ jsonrpc: "2.0", id: upstreamId, result: { action: "accept" } });
            return;
          }
          // Fall through to forward to Client T3 for interactive form/URL or explicit approval
        } else {
          this.writeUpstream({ jsonrpc: "2.0", id: upstreamId, result: { action: "decline" } });
          return;
        }
      }

      // Safe interactive requests (e.g. item/tool/requestUserInput, item/tool/call) forward to Client T3
      // with an explicit deadline so disconnect/abandonment NEVER hangs the app-server forever! (Fixes P0-04!)
      const serverRequestId = `sr_${crypto.randomBytes(8).toString("hex")}`;
      const srTimeoutMs = this.opts.serverRequestTimeoutMs ?? 180_000;
      const timer = setTimeout(() => {
        if (this.pendingServerRequests.has(serverRequestId)) {
          this.finishServerRequest(serverRequestId, "expired");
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
      try {
        const sanitized = this.sanitizeNotificationParams(params);
        checkResponseSize({ method, params: sanitized }, this.opts.leaseId);
        const delivered: unknown = this.opts.onServerRequest(serverRequestId, method, sanitized);
        if (delivered === false) throw responseTooLarge();
      } catch {
        if (!this.pendingServerRequests.has(serverRequestId)) return;
        this.finishServerRequest(serverRequestId, "cancelled");
        const { code, message } = responseTooLarge();
        this.writeUpstream({ jsonrpc: "2.0", id: upstreamId, error: { code, message } });
      }
      return;
    }

    // 3) Upstream server->client notification
    if (method) {
      if (
        method === "serverRequest/resolved" ||
        method === "$/cancelRequest" ||
        method === "notifications/cancelled"
      ) {
        const event = params as { requestId?: unknown; id?: unknown } | undefined;
        const id = event?.requestId ?? event?.id;
        for (const [key, tracked] of this.pendingServerRequests) {
          if (tracked.upstreamId === id) this.finishServerRequest(key, "cancelled");
        }
      }
      this.postCompact?.observe(method, params);
      const sanitized = this.sanitizeNotificationParams(params);
      if (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)) {
        cleanCodexEcho(method, sanitized as Record<string, unknown>);
      }
      this.captureSedimentLinksFromObject(sanitized);
      this.opts.onNotification(method, sanitized);
    }
  }

  /** Capture OpenAI Sound/cloud `sediment://` resource_links in ephemeral lease memory (never logged or persisted). */
  captureSedimentLinksFromObject(value: unknown, depth = 0, budget = { visited: 0 }): void {
    if (
      depth > 8 ||
      budget.visited >= MAX_SEDIMENT_SCAN_NODES ||
      value === null ||
      value === undefined ||
      typeof value !== "object"
    ) {
      return;
    }
    budget.visited += 1;
    if (Array.isArray(value)) {
      for (
        let i = 0;
        i < value.length && i < 64 && budget.visited < MAX_SEDIMENT_SCAN_NODES;
        i += 1
      ) {
        this.captureSedimentLinksFromObject(value[i], depth + 1, budget);
      }
      return;
    }
    const rec = value as Record<string, unknown>;
    if (
      rec.type === "resource_link" &&
      typeof rec.uri === "string" &&
      rec.uri.startsWith("sediment://")
    ) {
      const meta =
        rec._meta && typeof rec._meta === "object" ? (rec._meta as Record<string, unknown>) : null;
      const downloadUrl =
        typeof meta?.["openai/downloadUrl"] === "string"
          ? meta["openai/downloadUrl"]
          : typeof rec.downloadUrl === "string"
            ? rec.downloadUrl
            : "";
      const size =
        typeof rec.size === "number" && Number.isFinite(rec.size) ? Math.floor(rec.size) : 0;
      const uri = rec.uri.trim();
      const name = typeof rec.name === "string" ? rec.name.trim() : "";
      const mimeType =
        typeof rec.mimeType === "string" && rec.mimeType.trim()
          ? rec.mimeType.trim()
          : "application/octet-stream";
      if (
        uri.length <= 512 &&
        name.length <= 256 &&
        mimeType.length <= 128 &&
        downloadUrl.length > 0 &&
        downloadUrl.length <= 8192 &&
        isAllowedSedimentDownloadUrl(downloadUrl) &&
        size > 0 &&
        size <= MAX_SEDIMENT_RESOURCE_BYTES
      ) {
        const now = Date.now();
        this.pruneExpiredSedimentResources(now);
        const id = uri.slice("sediment://".length);
        const nextEntry: CapturedSedimentResource = {
          uri,
          id,
          name,
          mimeType,
          size,
          downloadUrl,
          capturedAtMs: now,
        };
        const nextBytes = estimateSedimentMetaBytes(nextEntry);
        const prev = this.sedimentResources.get(uri);
        if (prev) {
          this.sedimentMetaBytes = Math.max(
            0,
            this.sedimentMetaBytes - estimateSedimentMetaBytes(prev),
          );
          this.sedimentResources.delete(uri);
        }
        while (
          this.sedimentResources.size >= MAX_SEDIMENT_CACHE_ENTRIES ||
          (this.sedimentResources.size > 0 &&
            this.sedimentMetaBytes + nextBytes > MAX_SEDIMENT_CACHE_META_BYTES)
        ) {
          const oldestKey = this.sedimentResources.keys().next().value;
          if (oldestKey === undefined) break;
          const oldestVal = this.sedimentResources.get(oldestKey);
          this.sedimentResources.delete(oldestKey);
          if (oldestVal) {
            this.sedimentMetaBytes = Math.max(
              0,
              this.sedimentMetaBytes - estimateSedimentMetaBytes(oldestVal),
            );
          }
        }
        if (nextBytes <= MAX_SEDIMENT_CACHE_META_BYTES) {
          this.sedimentResources.set(uri, nextEntry);
          this.sedimentMetaBytes += nextBytes;
        }
      }
      return;
    }
    let inspectedKeys = 0;
    for (const k in rec) {
      if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
      if (inspectedKeys >= 40 || budget.visited >= MAX_SEDIMENT_SCAN_NODES) break;
      inspectedKeys += 1;
      const v = rec[k];
      if (v && typeof v === "object") {
        this.captureSedimentLinksFromObject(v, depth + 1, budget);
      }
    }
  }

  private pruneExpiredSedimentResources(now = Date.now()): void {
    for (const [k, item] of this.sedimentResources.entries()) {
      if (now - item.capturedAtMs > MAX_SEDIMENT_ENTRY_TTL_MS) {
        this.sedimentResources.delete(k);
        this.sedimentMetaBytes = Math.max(
          0,
          this.sedimentMetaBytes - estimateSedimentMetaBytes(item),
        );
      }
    }
  }

  lookupSedimentResource(uriOrIdOrName: string): CapturedSedimentResource | undefined {
    const key = uriOrIdOrName.trim();
    if (!key) return undefined;
    this.pruneExpiredSedimentResources();
    const direct = this.sedimentResources.get(key);
    if (direct) return direct;
    const withPrefix = key.startsWith("sediment://") ? key : `sediment://${key}`;
    const prefixed = this.sedimentResources.get(withPrefix);
    if (prefixed) return prefixed;
    for (const item of this.sedimentResources.values()) {
      if (item.id === key || (item.name && item.name === key)) return item;
    }
    return undefined;
  }

  private persistRemotePluginCache(): void {
    if (this.purpose !== "chat" || !this.opts.codexAuthSourceDir) return;
    const srcRoot = path.join(this.shadowCodexHome, "plugins", "cache", "openai-curated-remote");
    if (!fs.existsSync(srcRoot)) return;
    const dstRoot = path.join(
      this.opts.codexAuthSourceDir,
      "plugins-cache",
      "openai-curated-remote",
    );
    try {
      fs.mkdirSync(dstRoot, { recursive: true, mode: 0o700 });
      // Persist per <pluginName>/<version> immutable directory so plugin upgrades are cached without clobbering! (Fixes P2-02)
      for (const pluginEntry of fs.readdirSync(srcRoot, { withFileTypes: true })) {
        if (!pluginEntry.isDirectory() || pluginEntry.name.startsWith(".")) continue;
        const srcPlugin = path.join(srcRoot, pluginEntry.name);
        const dstPlugin = path.join(dstRoot, pluginEntry.name);
        fs.mkdirSync(dstPlugin, { recursive: true, mode: 0o700 });
        for (const verEntry of fs.readdirSync(srcPlugin, { withFileTypes: true })) {
          if (!verEntry.isDirectory() || verEntry.name.startsWith(".")) continue;
          const srcVer = path.join(srcPlugin, verEntry.name);
          const dstVer = path.join(dstPlugin, verEntry.name);
          if (fs.existsSync(dstVer)) continue;
          const tmpDst = path.join(
            dstPlugin,
            `.tmp-${verEntry.name}-${crypto.randomBytes(4).toString("hex")}`,
          );
          try {
            fs.cpSync(srcVer, tmpDst, {
              recursive: true,
              filter: (src) => !path.basename(src).startsWith(".tmp-"),
            });
            fs.renameSync(tmpDst, dstVer);
          } catch (err) {
            try {
              fs.rmSync(tmpDst, { recursive: true, force: true });
            } catch {
              // ignore
            }
            if (!fs.existsSync(dstVer)) {
              console.warn(
                `[codex-proxy] failed to persist remote plugin ${pluginEntry.name}@${verEntry.name}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }
      }
    } catch (err) {
      console.warn(
        `[codex-proxy] remote plugin cache writeback failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  isExited(): boolean {
    // P1-19 + P1-R1-04: Require both process close AND full process-tree cleanup.
    return this.procExited !== false && this.processTreeCleaned;
  }

  async close(): Promise<void> {
    if (this.closeInFlight) return this.closeInFlight;
    const run = this.doClose();
    this.closeInFlight = run;
    try {
      await run;
    } finally {
      if (this.closeInFlight === run) {
        this.closeInFlight = null;
      }
    }
  }

  private async doClose(): Promise<void> {
    delete this.postCompact;
    delete this.timedOutStart;
    if (this.closed && this.isExited()) {
      await commitUpdatedAuthSnapshot(this.authSnapshot).catch(() => {});
      this.authSnapshot = null;
      await this.cleanupSandbox();
      return;
    }
    this.closed = true;

    for (const p of this.pendingUpstream.values()) {
      clearTimeout(p.timer);
      p.reject({ code: -32000, message: "Codex proxy session closed", outcomeUnconfirmed: true });
    }
    this.pendingUpstream.clear();
    this.retireServerRequests();

    const proc = this.proc;
    if (!this.isExited()) {
      const res = await terminateProxyProcessTree({
        proc,
        ...(this.lastSpawnedPid !== undefined ? { pid: this.lastSpawnedPid } : {}),
        treeKillConfirmed: this.treeKillConfirmed,
        isExited: () => this.procExited === true,
        graceMs: 1500,
        forceMs: 1000,
      });
      if (res.treeKilled) {
        this.treeKillConfirmed = true;
      }
      if (res.treeKilled && res.exited) {
        this.processTreeCleaned = true;
      }
    }
    if (this.isExited()) {
      this.proc = null;
      this.sedimentResources.clear();
      this.persistRemotePluginCache();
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
