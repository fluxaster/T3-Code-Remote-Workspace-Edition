import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ClaudeFailureDiagnostics } from "../protocol/types.ts";
import { ClaudeDiagnostics } from "./claudeDiagnostics.ts";
import { guardChildPipes } from "./childPipes.ts";
import { ChildStdin } from "./childStdin.ts";
import { McpRouteTimeouts } from "../protocol/mcpHttp.ts";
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
  materializeClaudeRemoteHooks,
  materializeEffectiveSkills,
  sanitizeLocalHookDescriptors,
} from "./hookMaterializer.ts";
import { terminateProxyProcessTree } from "./processTree.ts";
import { buildRemoteWorkspacePrompt, mergeClaudePrompt } from "./claudeWorkspacePrompt.ts";
import { readHostInstructionsFile } from "./workspacePrompt.ts";
import { isAllowedMcpBridgeRouteId, isLocalCustomMcpRouteId } from "../protocol/types.ts";
import {
  commitClaudeChat,
  prepareAuthSnapshotSync,
  readClaudeSetupToken,
  redactSecrets,
  resolvePrimaryWorkspaceKey,
  resolveSessionWorkspaceLayout,
  type AuthSyncSnapshot,
} from "./accountAuthSync.ts";
import { writeWorkspaceOwnerMetadata } from "./persistentWorkspace.ts";

export interface ClaudeProxySessionOptions {
  hostId: string;
  leaseId: string;
  deviceId: string;
  threadId: string;
  accountId?: string;
  workspaceRootDir?: string;
  persistNativeSessionHistory?: boolean;
  purpose?: SessionPurpose;
  allowWorkspaceTools?: boolean;
  runtimeMode: RuntimeMode;
  filesystemScope?: FilesystemScope;
  clientCaps: ClientCapabilities;
  roots: ReadonlyArray<WorkspaceRootDescriptor>;
  projectInstructions?: string;
  /** Raw CLI args requested by Client T3 Claude Agent SDK (strictly sanitized by allowlist!) */
  requestedArgs?: ReadonlyArray<string>;
  /** Validated Claude Code auto-compact window (100,000..1,000,000) forwarded as CLAUDE_CODE_AUTO_COMPACT_WINDOW */
  autoCompactWindow?: string;
  /** Allowlisted prompt cache TTL ("5m" | "1h") forwarded as CLAUDE_CODE_PROMPT_CACHE_TTL (P2-18) */
  promptCacheTtl?: "5m" | "1h";
  /** Allowlisted MCP connection nonblocking flag ("0" | "1") forwarded as MCP_CONNECTION_NONBLOCKING (P2-18) */
  mcpConnectionNonblocking?: "0" | "1";
  /** Allowlisted T3 loopback & local-* MCP routes (e.g. ["t3-code", "local-postgres"]) to expose in mcp-config.json */
  t3McpBridgeRoutes?: ReadonlyArray<string>;
  t3McpTimeouts?: Readonly<Record<string, number>>;
  t3McpBaseUrl?: string;
  sharedSkills?: ReadonlyArray<SharedSkillRecord>;
  sharedMcps?: ReadonlyArray<SharedMcpServerRecord>;
  /** Engine-scoped personal skills synced from this client machine (chat only) */
  localSkills?: ReadonlyArray<LocalSkillPayload>;
  /** Engine-scoped local hook descriptors (opaque IDs only, chat only) */
  localHooks?: ReadonlyArray<LocalHookDescriptor>;
  /** Enables built-in SessionStart(compact) post-compaction 5-file rehydration (chat only) */
  enablePostCompactRehydrate?: boolean;
  hookBridgeScriptPath?: string;
  hookUrl?: string;
  callbackUrl: string;
  callbackSecret: string;
  mcpBridgeScriptPath: string;
  claudeAuthSourceDir?: string;
  claudeExecutable?: string;
  /** Optional host-side Markdown file appended to Claude system prompt for chat sessions only */
  claudeMdFile?: string;
  /** HARD SAFETY GATE: Claude exits through verified egress proxy unless allowDirectEgress is explicitly opted in */
  egressGuard?: EgressGuard;
  requiredProxyUrl?: string;
  proxyVerified?: boolean;
  allowDirectEgress?: boolean;
  onStdoutLine: (line: string) => void;
  /** Host-only partial messages when the caller requested complete replies. */
  onMeterLine?: (line: string) => void;
  onStderrLine: (line: string) => void;
  /** Live `rate_limit_event.rate_limit_info` observed on stdout during an active chat turn. */
  onRateLimitEvent?: (info: Record<string, unknown>) => void;
  onTerminated: (
    code: number | null,
    reason: string,
    diagnostics?: ClaudeFailureDiagnostics,
  ) => void;
}

const DISALLOWED_HOST_NATIVE_TOOLS = [
  "Bash",
  "PowerShell",
  "Read",
  "Write",
  "Edit",
  "NotebookEdit",
  "Glob",
  "Grep",
  "Monitor",
  "EnterWorktree",
  "ExitWorktree",
].join(",");

/**
 * STRICT ALLOWLIST of Claude CLI flags accepted from Client T3 SDK.
 * Strips all host-filesystem/MCP/plugin/settings-path flags (`--add-dir`, `--mcp-config`,
 * `--plugin-dir`, `--settings`, `--agents`, `--debug-file`, etc.) so a client can NEVER
 * mount host directories or inject host MCP servers on the remote host!
 */
const ALLOWED_VALUE_FLAGS = new Set<string>([
  "--output-format",
  "--input-format",
  "--model",
  "--fallback-model",
  "--max-turns",
  "--max-budget-usd",
  "--max-thinking-tokens",
  "--effort",
  "--permission-mode",
  "--permission-prompt-tool",
  "--session-id",
  "--resume",
  "--resume-session-at",
  "--betas",
  "--json-schema",
  "--append-system-prompt",
  "--system-prompt",
  "--setting-sources",
]);

const ALLOWED_BOOL_FLAGS = new Set<string>([
  "--verbose",
  "--print",
  "-p",
  "--include-partial-messages",
  "--replay-user-messages",
  "--fork-session",
  "--no-session-persistence",
  "--disable-slash-commands",
  "--allow-dangerously-skip-permissions",
  "--dangerously-skip-permissions",
]);

function redactHostPathsInText(text: string, extraDirs?: ReadonlyArray<string>): string {
  let out = redactSecrets(text)
    .replace(/\/tmp\/t3-(?:rw-)?sessions\/[^\s"'`]+/g, "/remote-sandbox")
    .replace(/\/opt\/t3-remote-host[^\s"'`]*/g, "/remote-host")
    .replace(/\/root\/\.claude[^\s"'`]*/g, "/remote-auth");
  if (extraDirs) {
    for (const d of extraDirs) {
      if (d && out.includes(d)) {
        out = out.split(d).join("/remote-sandbox");
      }
    }
  }
  return out;
}

export function sanitizeClaudeCliArgs(
  rawArgs: ReadonlyArray<string> | undefined,
  enforced: {
    mcpConfigPath: string;
    appendSystemPrompt: string;
    hostInstructions?: string;
    projectInstructions?: string;
    enableShadowUserSettings?: boolean;
    /** Host-controlled session-only hooks settings file outside shadowClaudeHome (Fixes P0-01) */
    remoteHooksSettingsPath?: string;
  },
): string[] {
  return prepareClaudeArgs(rawArgs, enforced).args;
}

function prepareClaudeArgs(
  rawArgs: ReadonlyArray<string> | undefined,
  enforced: Parameters<typeof sanitizeClaudeCliArgs>[1],
) {
  const safe: string[] = [];
  let requestedPartials = false;
  const userAppendPrompts: string[] = [];
  const input = rawArgs ?? [];

  for (let i = 0; i < input.length; i++) {
    const token = input[i]!;
    if (!token.startsWith("-")) continue; // drop positional args/paths

    const eqIdx = token.indexOf("=");
    const flag = eqIdx > 0 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx > 0 ? token.slice(eqIdx + 1) : undefined;

    if (ALLOWED_BOOL_FLAGS.has(flag) && inlineVal === undefined) {
      if (flag === "--include-partial-messages") {
        if (requestedPartials) continue;
        requestedPartials = true;
      }
      safe.push(flag);
      continue;
    }

    if (ALLOWED_VALUE_FLAGS.has(flag)) {
      const val = inlineVal !== undefined ? inlineVal : input[i + 1];
      if (inlineVal === undefined && i + 1 < input.length) i++;
      if (val === undefined) continue;
      if (flag === "--append-system-prompt") {
        userAppendPrompts.push(val);
        continue;
      }
      if (flag === "--setting-sources") {
        // CLAUDE_CONFIG_DIR & HOME are strictly isolated per-lease sandboxes (never host ~/.claude).
        // Enable "user,project" when per-lease skills or bridged hooks are materialized inside shadowClaudeHome!
        safe.push(
          "--setting-sources",
          enforced.enableShadowUserSettings ? "user,project" : "project",
        );
        continue;
      }
      safe.push(flag, val);
    }
    // Any other flag (e.g. --add-dir, --mcp-config, --settings, --plugin-dir) is strictly dropped!
    else if (inlineVal === undefined && i + 1 < input.length && !input[i + 1]!.startsWith("-")) {
      i++; // skip dropped flag's value
    }
  }

  // Ensure streaming JSON protocol flags unless caller explicitly requested one-shot `--output-format json`
  const outFmtIdx = safe.indexOf("--output-format");
  const requestedOutFmt = outFmtIdx >= 0 ? safe[outFmtIdx + 1] : undefined;
  const isOneShotJson = requestedOutFmt === "json" && !safe.includes("--input-format");
  if (!safe.includes("--output-format")) {
    safe.push("--output-format", "stream-json");
  }
  if (!isOneShotJson && !safe.includes("--input-format")) {
    safe.push("--input-format", "stream-json");
  }
  if (!isOneShotJson && !safe.includes("--print") && !safe.includes("-p")) safe.push("--print");
  if (!isOneShotJson && !safe.includes("--verbose")) {
    safe.push("--verbose");
  }
  const meterOnly =
    !requestedPartials &&
    safe[safe.indexOf("--output-format") + 1] === "stream-json" &&
    safe[safe.indexOf("--input-format") + 1] === "stream-json";
  if (meterOnly) safe.push("--include-partial-messages");

  const mergedAppend = mergeClaudePrompt(
    enforced.appendSystemPrompt,
    enforced.projectInstructions,
    userAppendPrompts,
    enforced.hostInstructions,
  );

  // Enforce remote workspace MCP & block all host native file/shell tools
  safe.push(
    "--mcp-config",
    enforced.mcpConfigPath,
    "--strict-mcp-config",
    "--disallowedTools",
    DISALLOWED_HOST_NATIVE_TOOLS,
  );
  if (enforced.remoteHooksSettingsPath) {
    safe.push("--settings", enforced.remoteHooksSettingsPath);
  }
  if (mergedAppend) {
    safe.push("--append-system-prompt", mergedAppend);
  }
  return { args: safe, meterOnly };
}

function resolveClaudeSpawn(explicit?: string): { command: string; argsPrefix: string[] } {
  if (explicit && fs.existsSync(explicit)) {
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(explicit)) {
      return {
        command: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
        argsPrefix: ["/d", "/s", "/c", explicit],
      };
    }
    if (/\.m?js$/i.test(explicit)) {
      return { command: process.execPath, argsPrefix: [explicit] };
    }
    return { command: explicit, argsPrefix: [] };
  }
  return { command: process.platform === "win32" ? "claude.cmd" : "claude", argsPrefix: [] };
}

export function normalizeClaudeAutoCompactWindow(raw?: string | number): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim();
  if (!s) return undefined;
  let n: number;
  // P1-07: Support both plain integers ("1000000") and unit suffixed values ("200k", "1M", "0.5m")
  const unitMatch = /^(\d+(?:\.\d+)?)\s*([kKmM])$/.exec(s);
  if (unitMatch) {
    const base = Number(unitMatch[1]);
    const mult = unitMatch[2]!.toLowerCase() === "m" ? 1_000_000 : 1_000;
    n = Math.round(base * mult);
  } else if (/^\d{6,7}$/.test(s)) {
    n = Number(s);
  } else {
    return undefined;
  }
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 100_000 || n > 1_000_000) return undefined;
  return String(n);
}

export function normalizeClaudePromptCacheTtl(raw?: string): "5m" | "1h" | undefined {
  const s = raw?.trim().toLowerCase();
  if (s === "5m" || s === "1h") return s;
  return undefined;
}

export function normalizeClaudeMcpConnectionNonblocking(raw?: string): "0" | "1" | undefined {
  const s = raw?.trim();
  if (s === "0" || s === "1") return s;
  return undefined;
}

function buildMinimalClaudeProxyEnv(
  shadowClaudeHome: string,
  sandboxHomeDir: string,
  proxyEnv: Record<string, string>,
  oauthToken?: string,
  autoCompactWindow?: string,
  hookEnv?: { hookUrl: string; secret: string; leaseId: string },
  extraOptions?: { promptCacheTtl?: string; mcpConnectionNonblocking?: string },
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
  // Isolate HOME / USERPROFILE into sandbox so Claude never reads or leaks host /root
  env.HOME = sandboxHomeDir;
  env.USERPROFILE = sandboxHomeDir;
  Object.assign(env, proxyEnv);
  env.CLAUDE_CONFIG_DIR = shadowClaudeHome;
  env.CLAUDE_CODE_ENTRYPOINT = "t3-code";
  env.CLAUDE_CODE_STARTUP_FAILURE_RESULTS = "1";
  env.DISABLE_AUTOUPDATER = "1";
  // Enable Claude Code 2.1.323+ v2 MCP Tasks (2026-07-28) & automatic backgrounding in stream-json sessions!
  env.CLAUDE_AUTO_BACKGROUND_TASKS = "1";
  env.MCP_PROTOCOL_NEGOTIATION = "auto";
  if (oauthToken) {
    env.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
  }
  const safeCompactWindow = normalizeClaudeAutoCompactWindow(autoCompactWindow);
  if (safeCompactWindow) {
    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = safeCompactWindow;
  }
  const safeCacheTtl = normalizeClaudePromptCacheTtl(extraOptions?.promptCacheTtl);
  if (safeCacheTtl) {
    env.CLAUDE_CODE_PROMPT_CACHE_TTL = safeCacheTtl;
  }
  const safeMcpNonblocking = normalizeClaudeMcpConnectionNonblocking(
    extraOptions?.mcpConnectionNonblocking,
  );
  if (safeMcpNonblocking) {
    env.MCP_CONNECTION_NONBLOCKING = safeMcpNonblocking;
  }
  if (hookEnv) {
    env.T3_RW_HOOK_URL = hookEnv.hookUrl;
    env.T3_RW_CALLBACK_SECRET = hookEnv.secret;
    env.T3_RW_LEASE_ID = hookEnv.leaseId;
  }
  return env;
}

/**
 * Constrained Claude Code NDJSON Stdio Proxy Session hosted on the Remote Workspace Host.
 * Powers native T3 `ClaudeAdapter` (18k lines reused via `spawnClaudeCodeProcess`!) with:
 *  - HARD FAIL-CLOSED EGRESS GATE (verified `EgressGuard` or explicit `--allow-direct-egress`)
 *  - Strict CLI flag allowlist (strips host dirs, client MCP configs, host settings)
 *  - Host native Bash/Read/Write/Edit/Glob/Grep physically disallowed
 *  - Session-scoped `workspace` MCP server routing all project operations to Client A/B
 *  - Isolated 0700 ephemeral sandbox + 0600 auth overlay, wiped completely on close
 */
export class ClaudeProxySession {
  private readonly opts: ClaudeProxySessionOptions;
  readonly mcpTimeouts: McpRouteTimeouts;
  private readonly purpose: SessionPurpose;
  private readonly enableWorkspaceTools: boolean;
  private readonly deviceSandboxParent: string;
  private readonly sandboxBaseDir: string;
  private readonly persistentWorkspace: boolean;
  private readonly stableWorkspaceDir: string;
  private readonly emptyCwd: string;
  private readonly shadowClaudeHome: string;
  private readonly mcpConfigPath: string;
  private readonly remoteHooksSettingsPath: string;
  private readonly remotePrompt: string;
  private authSnapshot: AuthSyncSnapshot | null = null;
  private proc: ChildProcess | null = null;
  private readonly input = new ChildStdin(() => this.proc?.stdin);
  checkStdin(line: string) {
    return this.input.admission(line);
  }
  private procExited = true;
  private processTreeCleaned = true;
  private treeKillConfirmed = true;
  private hadTreeKillFailure = false;
  private lastSpawnedPid?: number;
  private procClosedPromise: Promise<void> = Promise.resolve();
  private closed = false;
  private closeInFlight: Promise<void> | null = null;
  private credSyncInFlight: Promise<void> | null = null;
  private lastSyncedCredSig = "";

  constructor(opts: ClaudeProxySessionOptions) {
    this.mcpTimeouts = new McpRouteTimeouts(opts);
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
      ...(opts.workspaceRootDir !== undefined ? { workspaceRootDir: opts.workspaceRootDir } : {}),
      persistNativeHistory: opts.persistNativeSessionHistory !== false,
      engine: "claude",
      accountId: opts.accountId ?? "default",
      deviceId: opts.deviceId,
      workspaceKey,
      threadId: opts.threadId,
      purpose: this.purpose,
    });
    this.persistentWorkspace = layout.persistent;
    this.stableWorkspaceDir = layout.workspaceBaseDir;
    this.emptyCwd = layout.workCwd;
    this.shadowClaudeHome = path.join(this.sandboxBaseDir, "claude_home");
    this.mcpConfigPath = path.join(this.sandboxBaseDir, "mcp-config.json");
    this.remoteHooksSettingsPath = path.join(this.sandboxBaseDir, "remote-hooks.json");
    this.remotePrompt = this.enableWorkspaceTools ? buildRemoteWorkspacePrompt(opts) : "";
  }

  get sandboxEmptyCwd(): string {
    return this.emptyCwd;
  }

  get persistentWorkspaceDir(): string | null {
    return this.persistentWorkspace ? this.stableWorkspaceDir : null;
  }

  private async assertAndGetProxyEnv(): Promise<Record<string, string>> {
    if (this.opts.egressGuard) {
      if (!this.opts.egressGuard.isStrict) {
        throw new Error(
          "CLAUDE_PROXY_UNVERIFIED: Refusing to start ClaudeProxySession until verified egress proxy (--egress-proxy + --require-exit-ip) is configured and verified.",
        );
      }
      await this.opts.egressGuard.assertVerified();
      return this.opts.egressGuard.getAgentProxyEnv();
    }
    if (this.opts.allowDirectEgress) {
      return { NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1" };
    }
    throw new Error(
      "CLAUDE_PROXY_UNVERIFIED: Refusing to start ClaudeProxySession until verified egress proxy is configured (or start host with --allow-direct-egress).",
    );
  }

  private buildWorkspaceMcpConfigEntry(): Record<string, unknown> {
    return {
      command: process.execPath,
      args: [this.opts.mcpBridgeScriptPath],
      // Official McpStdioServerConfig.alwaysLoad: keeps core workspace tools un-deferred on turn 1 and after compaction!
      alwaysLoad: true,
      env: {
        T3_RW_CALLBACK_URL: this.opts.callbackUrl,
        T3_RW_CALLBACK_SECRET: this.opts.callbackSecret,
        T3_RW_LEASE_ID: this.opts.leaseId,
        T3_RW_CLIENT_PLATFORM: this.opts.clientCaps.platform,
        T3_RW_CLIENT_SHELL: this.opts.clientCaps.defaultShell,
      },
    };
  }

  /** Unified MCP server builder for BOTH initial startup and dynamic `mcp_set_servers` (Fixes P2-14), deterministically ordered. */
  private buildEffectiveMcpServers(
    dynamicRoutes?: ReadonlyMap<string, unknown>,
  ): Record<string, unknown> {
    const mcpServers: Record<string, unknown> = {};
    if (this.enableWorkspaceTools) {
      mcpServers.workspace = this.buildWorkspaceMcpConfigEntry();
    }
    if (this.purpose !== "chat") {
      return mcpServers;
    }
    if (this.opts.t3McpBaseUrl) {
      const registered = this.opts.t3McpBridgeRoutes ?? [];
      const activeRoutes = dynamicRoutes ? [...dynamicRoutes.keys()] : registered;
      const builtIns = activeRoutes.filter(
        (route) => route === "t3-code" || route === "t3-code-direct",
      );
      const local = registered.filter(isLocalCustomMcpRouteId);
      for (const routeId of [...new Set([...builtIns, ...local])].sort()) {
        this.mcpTimeouts.update(routeId, dynamicRoutes?.get(routeId));
        mcpServers[routeId] = {
          type: "http",
          timeout: this.mcpTimeouts.get(routeId),
          url: `${this.opts.t3McpBaseUrl}/${routeId}`,
          headers: { "X-T3RW-Secret": this.opts.callbackSecret },
        };
      }
    }
    const sortedMcps = (this.opts.sharedMcps ?? [])
      .filter((mcp) => mcp.enabled && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(mcp.slug))
      .slice()
      .sort((a, b) => a.slug.localeCompare(b.slug));
    for (const mcp of sortedMcps) {
      const sortedHeaders: Record<string, string> = {};
      for (const [hk, hv] of Object.entries(mcp.headers ?? {}).sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        sortedHeaders[hk] = hv;
      }
      mcpServers[`shared_${mcp.slug}`] = {
        type: "http",
        url: mcp.url,
        ...(Object.keys(sortedHeaders).length > 0 ? { headers: sortedHeaders } : {}),
      };
    }
    return mcpServers;
  }

  private prepareSandbox(): void {
    fs.mkdirSync(this.emptyCwd, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.shadowClaudeHome, { recursive: true, mode: 0o700 });

    // Link non-secret Claude projects dir ONLY when native history persistence is enabled
    if (this.persistentWorkspace) {
      const persistedProjectsDir = path.join(this.stableWorkspaceDir, "claude_projects");
      writeWorkspaceOwnerMetadata(this.stableWorkspaceDir, {
        engine: "claude",
        accountId: this.opts.accountId ?? "default",
        deviceId: this.opts.deviceId,
        workspaceKey: resolvePrimaryWorkspaceKey(this.opts.roots),
      });
      fs.mkdirSync(persistedProjectsDir, { recursive: true, mode: 0o700 });
      try {
        const now = new Date();
        fs.utimesSync(this.stableWorkspaceDir, now, now);
        fs.chmodSync(this.stableWorkspaceDir, 0o700);
        fs.chmodSync(persistedProjectsDir, 0o700);
      } catch {
        // best-effort on win32
      }
      const projectsLink = path.join(this.shadowClaudeHome, "projects");
      try {
        if (!fs.existsSync(projectsLink)) {
          fs.symlinkSync(
            path.resolve(persistedProjectsDir),
            projectsLink,
            process.platform === "win32" ? "junction" : "dir",
          );
        }
      } catch (err) {
        console.warn(
          `[claude-proxy] failed to link persisted projects dir (falling back to ephemeral): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // Snapshot ONLY allowlisted credential files (0600) so refreshed OAuth tokens can be committed back safely
    const authDir = this.opts.claudeAuthSourceDir;
    if (authDir && fs.existsSync(authDir)) {
      this.authSnapshot = prepareAuthSnapshotSync({
        engine: "claude",
        accountId: this.opts.accountId ?? "default",
        sourceDir: authDir,
        shadowDir: this.shadowClaudeHome,
      });
      this.lastSyncedCredSig = this.readShadowCredSig();
    }

    // Do NOT duplicate `this.remotePrompt` into CLAUDE.md (it is already passed via `--append-system-prompt`);
    // remove any stale CLAUDE.md left over from earlier versions so Claude never loads the instructions twice!
    const legacyClaudeMd = path.join(this.emptyCwd, "CLAUDE.md");
    if (fs.existsSync(legacyClaudeMd)) {
      try {
        fs.unlinkSync(legacyClaudeMd);
      } catch {
        // ignore
      }
    }

    // Materialize team-shared & per-engine client local skills into ephemeral shadowClaudeHome/skills ONLY for chat sessions.
    // Materialize remote hooks into a dedicated session-only file (`sandboxBaseDir/remote-hooks.json`) loaded via `--settings`
    // so `shadowClaudeHome/settings.json` is NEVER mutated and persistent account config is NEVER polluted (Fixes P0-01!).
    if (this.purpose === "chat") {
      materializeEffectiveSkills(this.opts.sharedSkills, this.opts.localSkills, [
        path.join(this.shadowClaudeHome, "skills"),
      ]);
      const safeHooks = sanitizeLocalHookDescriptors(this.opts.localHooks);
      const enableRehydrate = Boolean(this.opts.enablePostCompactRehydrate);
      if (
        (safeHooks.length > 0 || enableRehydrate) &&
        this.opts.hookBridgeScriptPath &&
        this.opts.hookUrl
      ) {
        materializeClaudeRemoteHooks({
          hooks: safeHooks,
          shadowClaudeHome: this.shadowClaudeHome,
          hookBridgeScriptPath: this.opts.hookBridgeScriptPath,
          enablePostCompactRehydrate: enableRehydrate,
          targetSettingsPath: this.remoteHooksSettingsPath,
        });
      }
    }
    const legacyWorkSkills = path.join(this.emptyCwd, ".claude", "skills");
    if (fs.existsSync(legacyWorkSkills)) {
      try {
        fs.rmSync(legacyWorkSkills, { recursive: true, force: true });
      } catch {
        // best-effort cleanup of legacy shared skills dir
      }
    }

    const mcpConfig = { mcpServers: this.buildEffectiveMcpServers() };
    fs.writeFileSync(this.mcpConfigPath, JSON.stringify(mcpConfig, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  async start(): Promise<void> {
    const diagnostics = new ClaudeDiagnostics([
      this.stableWorkspaceDir,
      this.emptyCwd,
      this.sandboxBaseDir,
    ]);
    try {
      await this.startProcess(diagnostics);
    } catch (error) {
      throw diagnostics.failure(error);
    }
  }

  private async startProcess(diagnostics: ClaudeDiagnostics): Promise<void> {
    // HARD SAFETY GATE: Verify egress policy BEFORE creating sandbox or spawning Claude!
    const proxyEnv = await this.assertAndGetProxyEnv();
    this.prepareSandbox();

    const spawnSpec = resolveClaudeSpawn(this.opts.claudeExecutable);
    const safeHooks =
      this.purpose === "chat" ? sanitizeLocalHookDescriptors(this.opts.localHooks) : [];
    const enableRehydrate =
      this.purpose === "chat" && Boolean(this.opts.enablePostCompactRehydrate);
    const hasHookBridge =
      (safeHooks.length > 0 || enableRehydrate) &&
      Boolean(this.opts.hookBridgeScriptPath && this.opts.hookUrl);
    // Keep `--setting-sources` unchanged when only hooks/rehydrate are active (loaded via `--settings` instead),
    // ensuring zero startup setting-source drift or cache prefix perturbation (Fixes P0-01!).
    const hasShadowUserSkills =
      this.purpose === "chat" &&
      ((this.opts.sharedSkills?.some((s) => s.enabled) ?? false) ||
        (this.opts.localSkills?.length ?? 0) > 0);
    const hostInstructions =
      this.purpose === "chat"
        ? readHostInstructionsFile(this.opts.claudeMdFile, "claude-proxy")
        : undefined;
    const { args: sanitizedArgs, meterOnly } = prepareClaudeArgs(this.opts.requestedArgs, {
      mcpConfigPath: this.mcpConfigPath,
      appendSystemPrompt: this.remotePrompt,
      ...(hostInstructions ? { hostInstructions } : {}),
      ...(this.enableWorkspaceTools && this.opts.projectInstructions !== undefined
        ? { projectInstructions: this.opts.projectInstructions }
        : {}),
      enableShadowUserSettings: hasShadowUserSkills,
      ...(hasHookBridge ? { remoteHooksSettingsPath: this.remoteHooksSettingsPath } : {}),
    });
    const setupTokenRec = readClaudeSetupToken(this.opts.claudeAuthSourceDir);
    const injectedToken = setupTokenRec?.token ?? "";
    const injectedChunks = injectedToken
      ? [injectedToken, injectedToken.slice(0, 24), injectedToken.slice(-20)]
      : [];
    const hookEnv = hasHookBridge
      ? {
          hookUrl: this.opts.hookUrl!,
          secret: this.opts.callbackSecret,
          leaseId: this.opts.leaseId,
        }
      : undefined;
    const proc = spawn(spawnSpec.command, [...spawnSpec.argsPrefix, ...sanitizedArgs], {
      cwd: this.emptyCwd,
      env: buildMinimalClaudeProxyEnv(
        this.shadowClaudeHome,
        this.sandboxBaseDir,
        proxyEnv,
        setupTokenRec?.token,
        this.opts.autoCompactWindow,
        hookEnv,
        {
          ...(this.opts.promptCacheTtl ? { promptCacheTtl: this.opts.promptCacheTtl } : {}),
          ...(this.opts.mcpConnectionNonblocking
            ? { mcpConnectionNonblocking: this.opts.mcpConnectionNonblocking }
            : {}),
        },
      ),
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    diagnostics.stage = "spawn_confirmation";
    const spawned = new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => {
        proc.off("spawn", confirmed);
        reject(error);
      };
      const confirmed = () => {
        proc.off("error", failed);
        diagnostics.stage = "protocol_init";
        resolve();
      };
      proc.once("error", failed);
      proc.once("spawn", confirmed);
    });
    this.proc = proc;
    this.procExited = false;
    this.processTreeCleaned = false;
    this.treeKillConfirmed = false;
    this.hadTreeKillFailure = false;
    if (proc.pid !== undefined) {
      this.lastSpawnedPid = proc.pid;
    }

    const readLines = guardChildPipes(proc, (streamName, err) => {
      if (!this.closed) {
        this.closed = true;
        this.opts.onTerminated(
          -1,
          diagnostics.describe(`ClaudeProxySession ${streamName} pipe error: ${err.message}`),
          diagnostics.snapshot(),
        );
        void this.close().catch(() => {});
      }
    });

    // P0-R3-02A: Per-logical-stream sliding carry buffer fed ONLY by text content fields (never polluted by JSON
    // metadata like `type`/`event.type`/`delta.type`), masking ANY chunk split down to 1-char/4-char deltas!
    const streamCarryByKey = new Map<string, string>();
    const SENSITIVE_JSON_KEY_RE =
      /^(?:refresh_token|access_token|id_token|refreshToken|accessToken|idToken|client_secret|clientSecret|api_key|apiKey|oauth_token|oauthToken)$/i;
    const TEXT_CONTENT_KEYS = new Set([
      "text",
      "thinking",
      "partial_json",
      "content",
      "output",
      "result",
      "message",
      "error",
      "stderr",
      "stdout",
    ]);
    const scrubString = (raw: string, streamKey: string | null): string => {
      let cleaned = redactSecrets(raw);
      if (injectedToken) {
        for (const piece of injectedChunks) {
          if (piece && cleaned.includes(piece)) {
            cleaned = cleaned.split(piece).join("sk-ant-oat01-••••");
          }
        }
        if (streamKey !== null) {
          const carry = streamCarryByKey.get(streamKey) ?? "";
          const combined = carry + raw;
          if (combined.includes(injectedToken)) {
            cleaned = "sk-ant-oat01-••••";
            streamCarryByKey.set(streamKey, combined.slice(-injectedToken.length));
          } else {
            let masked = false;
            const maxK = Math.min(carry.length, injectedToken.length - 1);
            for (let k = maxK; k >= 3; k--) {
              if (injectedToken.startsWith(carry.slice(-k))) {
                const remainder = injectedToken.slice(k);
                let matchLen = 0;
                const lim = Math.min(raw.length, remainder.length);
                while (matchLen < lim && raw[matchLen] === remainder[matchLen]) {
                  matchLen += 1;
                }
                if (matchLen >= 1 && k + matchLen >= 8) {
                  cleaned = "••••" + redactSecrets(raw.slice(matchLen));
                  masked = true;
                  break;
                }
              }
            }
            if (!masked && raw.length >= 8 && injectedToken.startsWith(raw)) {
              cleaned = "sk-ant-oat01-••••";
            }
            streamCarryByKey.set(streamKey, (carry + raw).slice(-injectedToken.length));
            if (streamCarryByKey.size > 64) {
              const oldest = streamCarryByKey.keys().next().value;
              if (oldest !== undefined) streamCarryByKey.delete(oldest);
            }
          }
        }
      }
      return cleaned;
    };
    const rlOut = readLines("stdout");
    rlOut.on("line", (line) => {
      if (this.closed) return;
      try {
        // Rewrite host empty_cwd placeholder & scrub ALL JSON types (objects, arrays, primitives) without pre-filtering (Fixes P0-R3-02A!)
        let safeLine = line;
        let internal = false;
        const resolveLogicalStreamKey = (root: unknown): string => {
          if (root && typeof root === "object" && !Array.isArray(root)) {
            const r = root as Record<string, unknown>;
            const ev =
              r.event && typeof r.event === "object" && !Array.isArray(r.event)
                ? (r.event as Record<string, unknown>)
                : r;
            const idx = typeof ev.index === "number" ? ev.index : "main";
            const msgId = typeof r.message_id === "string" ? r.message_id : "";
            return `${msgId}:${idx}`;
          }
          return "root";
        };
        const scrubVal = (
          val: unknown,
          streamKey: string,
          isTextField: boolean,
        ): { next: unknown; changed: boolean } => {
          if (typeof val === "string") {
            const cleaned = scrubString(val, isTextField ? streamKey : null);
            return { next: cleaned, changed: cleaned !== val };
          }
          if (Array.isArray(val)) {
            let anyChanged = false;
            const out = val.map((item) => {
              const r = scrubVal(item, streamKey, true);
              if (r.changed) anyChanged = true;
              return r.next;
            });
            return { next: anyChanged ? out : val, changed: anyChanged };
          }
          if (val && typeof val === "object") {
            let anyChanged = false;
            const rec = val as Record<string, unknown>;
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(rec)) {
              if (typeof v === "string" && v.trim().length > 0 && SENSITIVE_JSON_KEY_RE.test(k)) {
                out[k] = "••••";
                anyChanged = true;
                continue;
              }
              const r = scrubVal(v, streamKey, TEXT_CONTENT_KEYS.has(k));
              if (r.changed) anyChanged = true;
              out[k] = r.next;
            }
            return { next: anyChanged ? out : val, changed: anyChanged };
          }
          return { next: val, changed: false };
        };
        try {
          const parsed = JSON.parse(line) as unknown;
          diagnostics.observe(parsed);
          let changed = false;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const obj = parsed as Record<string, unknown>;
            internal = meterOnly && obj.type === "stream_event";
            if (typeof obj.cwd === "string" && obj.cwd === this.emptyCwd) {
              obj.cwd = "/remote-sandbox";
              changed = true;
            }
            if (
              obj.type === "rate_limit_event" &&
              obj.rate_limit_info &&
              typeof obj.rate_limit_info === "object" &&
              !Array.isArray(obj.rate_limit_info)
            ) {
              const rateInfo = obj.rate_limit_info as Record<string, unknown>;
              this.syncRefreshedCredentials(() => {
                if (!this.closed) this.opts.onRateLimitEvent?.(rateInfo);
              });
            } else if (obj.type === "result") {
              this.syncRefreshedCredentials();
            }
          }
          const streamKey = resolveLogicalStreamKey(parsed);
          const scrubbed = scrubVal(
            parsed,
            streamKey,
            typeof parsed === "string" || Array.isArray(parsed),
          );
          if (scrubbed.changed) {
            safeLine = JSON.stringify(scrubbed.next);
          } else if (changed) {
            safeLine = JSON.stringify(parsed);
          }
        } catch {
          if (safeLine.includes(this.emptyCwd)) {
            safeLine = safeLine.split(this.emptyCwd).join("/remote-sandbox");
          }
          safeLine = scrubString(safeLine, "raw");
        }
        if (internal && this.opts.onMeterLine) this.opts.onMeterLine(safeLine);
        else this.opts.onStdoutLine(safeLine);
      } catch (err) {
        if (!this.closed) {
          this.closed = true;
          this.opts.onTerminated(
            -1,
            `ClaudeProxySession stdout error: ${err instanceof Error ? err.message : String(err)}`,
          );
          void this.close().catch(() => {});
        }
      }
    });

    const rlErr = readLines("stderr");
    rlErr.on("line", (line) => {
      const redacted = diagnostics.clean(scrubString(line, "stderr"));
      diagnostics.stderr(redacted + "\n");
      if (!this.closed) {
        this.opts.onStderrLine(redacted);
      }
    });

    let resolveClosed!: () => void;
    this.procClosedPromise = new Promise<void>((r) => {
      resolveClosed = r;
    });

    proc.on("error", (err) => {
      // P1-04: Only treat `error` as process exit when the child NEVER spawned (`pid === undefined`)!
      if (proc.pid !== undefined) {
        return;
      }
      this.procExited = true;
      resolveClosed();
      if (!this.closed) {
        this.closed = true;
        this.opts.onTerminated(
          -1,
          diagnostics.describe(`claude spawn error: ${err.message}`),
          diagnostics.snapshot(),
        );
      }
    });

    proc.once("close", (code, signal) => {
      this.input.close();
      this.procExited = true;
      resolveClosed();
      const reason = `claude exited (code=${code}, signal=${signal})`;
      const failed = code !== 0 || diagnostics.resultFailed;
      if (!this.closed) {
        this.closed = true;
        if (failed)
          this.opts.onTerminated(code, diagnostics.describe(reason), diagnostics.snapshot());
        else this.opts.onTerminated(code, reason);
      }
    });
    await spawned;
  }

  writeStdinLine(line: string): void {
    if (this.closed || !this.proc?.stdin || this.proc.stdin.destroyed) {
      return;
    }
    let outLine = line;
    const trimmed = line.trim();
    // P1-08: Structurally parse every JSON stdin control line (never depend on raw substring match!)
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        const req = parsed?.request as Record<string, unknown> | undefined;
        if (
          parsed?.type === "control_request" &&
          req &&
          typeof req === "object" &&
          req.subtype === "mcp_set_servers"
        ) {
          // Always preserve workspace, local-*, shared_* AND strictly allowlist dynamic t3-code routes (Fixes P2-14)!
          const incoming =
            req.servers && typeof req.servers === "object" && !Array.isArray(req.servers)
              ? (req.servers as Record<string, unknown>)
              : {};
          const dynamicRoutes = new Map<string, unknown>();
          for (const [name, spec] of Object.entries(incoming)) {
            if (
              !isAllowedMcpBridgeRouteId(name) ||
              !spec ||
              typeof spec !== "object" ||
              Array.isArray(spec)
            )
              continue;
            const route = spec as Record<string, unknown>;
            if (route.__t3McpBridgeRoute === name) dynamicRoutes.set(name, route.timeout);
          }
          const safeServers = this.buildEffectiveMcpServers(dynamicRoutes);
          outLine = JSON.stringify({
            ...parsed,
            request: {
              ...req,
              servers: safeServers,
            },
          });
        }
      } catch {
        // leave unparseable lines unchanged
      }
    }
    const payload = outLine.endsWith("\n") ? outLine : `${outLine}\n`;
    this.input.write(payload);
  }

  endStdin(): void {
    this.input.end();
  }

  isExited(): boolean {
    // P1-19 + P1-R1-04: Both the direct process (`procExited`) AND its process tree (`processTreeCleaned`)
    // must be finished before Host releases the lease capacity slot!
    return this.procExited && this.processTreeCleaned;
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

  private readShadowCredSig(): string {
    if (!this.authSnapshot) return "";
    const parts: string[] = [];
    for (const rel of [".credentials.json", "credentials.json"]) {
      const st = fs.lstatSync(path.join(this.authSnapshot.shadowDir, rel), {
        throwIfNoEntry: false,
      });
      if (st && st.isFile() && !st.isSymbolicLink()) {
        parts.push(`${rel}:${st.mtimeMs}:${st.size}`);
      }
    }
    return parts.join("|");
  }

  /**
   * Flushes mid-session OAuth token refreshes from the isolated shadow dir back to the shared
   * account authDir (`.credentials.json` only, never `.claude.json`) so long-running sessions never
   * leave expired/rotated tokens on disk for usage probes or concurrent sessions.
   */
  private syncRefreshedCredentials(afterSync?: () => void): void {
    const snap = this.authSnapshot;
    if (!snap || this.closed) {
      afterSync?.();
      return;
    }
    const sig = this.readShadowCredSig();
    if (!sig || sig === this.lastSyncedCredSig) {
      if (this.credSyncInFlight) {
        if (afterSync) void this.credSyncInFlight.finally(() => afterSync());
      } else {
        afterSync?.();
      }
      return;
    }
    const prev = this.credSyncInFlight ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        const curSnap = this.authSnapshot;
        if (!curSnap || this.closed) return;
        const latestSig = this.readShadowCredSig();
        if (!latestSig || latestSig === this.lastSyncedCredSig) return;
        try {
          await commitClaudeChat(curSnap);
          this.lastSyncedCredSig = latestSig;
        } catch (err) {
          console.warn(
            `[claude-proxy] mid-session credential sync skipped: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      })
      .finally(() => {
        if (this.credSyncInFlight === run) this.credSyncInFlight = null;
        afterSync?.();
      });
    this.credSyncInFlight = run;
  }

  private async doClose(): Promise<void> {
    this.closed = true;
    this.input.close();
    await this.credSyncInFlight?.catch(() => {});
    const proc = this.proc;
    if (!this.isExited()) {
      const res = await terminateProxyProcessTree({
        proc,
        ...(this.lastSpawnedPid !== undefined ? { pid: this.lastSpawnedPid } : {}),
        treeKillConfirmed: this.treeKillConfirmed,
        hadPreviousTreeKillFailure: this.hadTreeKillFailure,
        isExited: () => this.procExited,
        closedPromise: this.procClosedPromise,
        graceMs: 3000,
        forceMs: 1500,
      });
      if (res.unexpectedError) {
        this.hadTreeKillFailure = true;
      }
      if (res.treeKilled) {
        this.treeKillConfirmed = true;
      }
      if (res.treeKilled && res.exited) {
        this.processTreeCleaned = true;
      }
    }
    if (this.isExited()) {
      this.proc = null;
      await commitClaudeChat(this.authSnapshot);
      this.authSnapshot = null;
      await fs.promises.rm(this.sandboxBaseDir, { recursive: true, force: true }).catch(() => {});
      try {
        const rem = await fs.promises.readdir(this.deviceSandboxParent);
        if (rem.length === 0) {
          await fs.promises.rmdir(this.deviceSandboxParent).catch(() => {});
        }
      } catch {
        // ignore
      }
    }
  }
}

export function makeClaudeProxySessionId(): string {
  return `claude_proxy_${crypto.randomBytes(6).toString("hex")}`;
}
