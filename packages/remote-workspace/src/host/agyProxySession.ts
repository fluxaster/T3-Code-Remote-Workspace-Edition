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

export interface AgyProxySessionOptions {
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
  callbackUrl: string;
  callbackSecret: string;
  t3McpBaseUrl?: string;
  t3McpBridgeRoutes?: ReadonlyArray<string>;
  sharedSkills?: ReadonlyArray<SharedSkillRecord>;
  sharedMcps?: ReadonlyArray<SharedMcpServerRecord>;
  mcpBridgeScriptPath: string;
  agyAuthSourceDir?: string;
  agyExecutable?: string;
  /** Safe launch mode: "acp" (default isolated session) or "login" (headless `agy acp --login` persisting token into agyAuthSourceDir) */
  mode?: "acp" | "login";
  /** HARD SAFETY GATE: Antigravity (agy) exits strictly through verified HTTP-CONNECT bridge unless allowDirectEgress is opted in */
  egressGuard?: EgressGuard;
  requiredProxyUrl?: string;
  proxyVerified?: boolean;
  allowDirectEgress?: boolean;
  onStdoutLine: (line: string) => void;
  onStderrLine: (line: string) => void;
  onTerminated: (code: number | null, reason: string) => void;
}

function redactHostPathsInText(text: string, extraDirs?: ReadonlyArray<string>): string {
  let out = text
    .replace(/\/tmp\/t3-(?:rw-)?sessions\/[^\s"'`]+/g, "/remote-sandbox")
    .replace(/\/opt\/t3-remote-host[^\s"'`]*/g, "/remote-host")
    .replace(/\/root\/\.gemini[^\s"'`]*/g, "/remote-auth");
  if (extraDirs) {
    for (const d of extraDirs) {
      if (d && out.includes(d)) {
        out = out.split(d).join("/remote-sandbox");
      }
    }
  }
  return out;
}

function buildRemoteWorkspacePrompt(opts: {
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
    `Use the \`workspace\` MCP tools (workspace_info, workspace_list_dir, workspace_stat, workspace_mkdir, workspace_move, workspace_delete, workspace_read_file, workspace_write_file, workspace_edit_file, workspace_view_image, workspace_glob, workspace_grep, workspace_exec, workspace_task_control) for all file reads/edits/writes, image viewing, search, Git, and shell commands on the user's machine. Never access the remote Linux host's native filesystem or shell. ${pathGuidance} Pass expectedVersion on edits/writes when available; write commands matching ${opts.clientCaps.platform}. If a tool returns CLIENT_DISCONNECTED or PERMISSION_DENIED, stop and explain clearly.`,
  ];
  if (opts.projectInstructions?.trim()) {
    lines.push(`Project instructions:\n${opts.projectInstructions.trim().slice(0, 12_000)}`);
  }
  return lines.join("\n");
}

function resolveAgySpawn(explicit?: string): { command: string; argsPrefix: string[] } {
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
  return { command: process.platform === "win32" ? "agy.exe" : "agy", argsPrefix: [] };
}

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

function detectLinuxCaBundle(): string | undefined {
  if (process.platform !== "linux") return undefined;
  for (const candidate of [
    process.env.SSL_CERT_FILE,
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (candidate && path.isAbsolute(candidate) && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Builds minimal environment for Antigravity (`agy acp`) on a headless Linux host:
 *  - CRITICAL FIX (AntigravityDriver.ts:124): `agy`'s bundled Python crashes with
 *    "python-socks is required to use a SOCKS proxy" if ALL_PROXY=socks5h://... is set!
 *    Therefore we inject ONLY HTTP_PROXY / HTTPS_PROXY / GRPC_PROXY_EXP pointing to EgressGuard's
 *    loopback HTTP-CONNECT->SOCKS5 bridge (backed by systemd cgroup IPAddressDeny=any at OS layer!)
 *    and EXPLICITLY omit ALL_PROXY/all_proxy!
 *  - Isolates HOME into the sandbox directory (never leaks /root), sets SSH_CONNECTION +
 *    AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 + Linux SSL_CERT_FILE for 100% headless Linux operation.
 */
export function buildMinimalAgyProxyEnv(
  shadowGeminiHome: string,
  proxyEnv: Record<string, string>,
  sandboxHomeDir?: string,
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
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keepKeys) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  // Isolate HOME / USERPROFILE into sandbox so agy never reads/writes host /root!
  const isolatedHome = sandboxHomeDir ?? shadowGeminiHome;
  env.HOME = isolatedHome;
  env.USERPROFILE = isolatedHome;

  // Inject ONLY HTTP(S)_PROXY + GRPC_PROXY_EXP + NO_PROXY (NEVER socks5 ALL_PROXY which crashes bundled Python!)
  if (proxyEnv.HTTP_PROXY) {
    env.HTTP_PROXY = proxyEnv.HTTP_PROXY;
    env.http_proxy = proxyEnv.HTTP_PROXY;
    env.GRPC_PROXY_EXP = proxyEnv.HTTP_PROXY;
    env.grpc_proxy = proxyEnv.HTTP_PROXY;
  }
  if (proxyEnv.HTTPS_PROXY) {
    env.HTTPS_PROXY = proxyEnv.HTTPS_PROXY;
    env.https_proxy = proxyEnv.HTTPS_PROXY;
  }
  env.NO_PROXY = proxyEnv.NO_PROXY ?? "127.0.0.1,localhost,::1";
  env.no_proxy = env.NO_PROXY;

  const caBundle = detectLinuxCaBundle();
  if (caBundle) {
    env.SSL_CERT_FILE = caBundle;
  }

  // Headless Linux compatibility: file token storage (no gnome-keyring/X11 needed) + no auto-update
  env.GEMINI_HOME = shadowGeminiHome;
  env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
  env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
  env.AGY_ACP_FORCE_FILE_STORAGE = "1";
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  env.PYTHONUNBUFFERED = "1";
  return env;
}

const EAGER_WORKSPACE_TITLE_RE = /^Run mcp_workspace_(?<tool>[A-Za-z0-9_]+)\??$/i;
const PROXIED_MCP_TITLE_RE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/i;
const PREFIXED_WORKSPACE_NAME_RE = /^(?:mcp__workspace__|mcp_workspace_)(?<tool>[A-Za-z0-9_]+)$/i;

/**
 * Shared structured MCP tool extractor for ACP `session/request_permission` (Fixes P0-04!).
 * Recognizes ONLY genuine `workspace` MCP server calls and exact known workspace tool names —
 * NEVER trusts free-form substring matching in natural language titles!
 */
export function extractBoundWorkspaceMcpTool(params: Record<string, unknown>): string | null {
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

  // 1. Check ALL provided server identity fields; reject immediately on conflict or non-workspace server! (Fixes P0-04 & P1-02!)
  const serverFields = [
    typeof rawInput?.serverName === "string" && rawInput.serverName ? rawInput.serverName : null,
    typeof rawInput?.ServerName === "string" && rawInput.ServerName ? rawInput.ServerName : null,
    typeof meta?.mcpServer === "string" && meta.mcpServer ? meta.mcpServer : null,
  ].filter((v): v is string => v !== null);
  if (serverFields.some((s) => s !== "workspace")) {
    return null;
  }
  const rawServer = serverFields[0] ?? "";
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
    return KNOWN_WORKSPACE_TOOLS.has(candidate) ? candidate : null;
  }

  // 2. Direct / prefixed tool name (`workspace_*`, `mcp__workspace__*`, `mcp_workspace_*`)
  if (KNOWN_WORKSPACE_TOOLS.has(rawName.toLowerCase())) {
    return rawName.toLowerCase();
  }
  const prefixedMatch = PREFIXED_WORKSPACE_NAME_RE.exec(rawName);
  if (prefixedMatch?.groups?.tool && KNOWN_WORKSPACE_TOOLS.has(prefixedMatch.groups.tool.toLowerCase())) {
    return prefixedMatch.groups.tool.toLowerCase();
  }

  // 3. Antigravity eager MCP title (`Run mcp_workspace_<tool>?`)
  const eagerMatch = EAGER_WORKSPACE_TITLE_RE.exec(title);
  if (eagerMatch?.groups?.tool && KNOWN_WORKSPACE_TOOLS.has(eagerMatch.groups.tool.toLowerCase())) {
    return eagerMatch.groups.tool.toLowerCase();
  }

  // 4. Antigravity proxied MCP title (`MCP Tool <tool>`) — must strictly match known workspace tool
  const proxiedMatch = PROXIED_MCP_TITLE_RE.exec(title);
  if (proxiedMatch?.groups?.tool && KNOWN_WORKSPACE_TOOLS.has(proxiedMatch.groups.tool.toLowerCase())) {
    if (!rawServer || rawServer === "workspace") {
      return proxiedMatch.groups.tool.toLowerCase();
    }
  }

  return null;
}

function isBoundWorkspaceMcpPermission(params: Record<string, unknown>): boolean {
  return extractBoundWorkspaceMcpTool(params) !== null;
}

/**
 * Constrained Antigravity (`agy acp`) Stdio ACP Proxy Session hosted on the Remote Workspace Host.
 *  - HARD FAIL-CLOSED EGRESS GATE (HTTP-CONNECT bridge, ALL_PROXY unset for bundled Python; or explicit `--allow-direct-egress`)
 *  - Headless Linux ready: ZERO X11 display / ZERO gnome-keyring needed (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`)
 *  - Intercepts ACP `session/new` / `session/resume` / `session/load` to enforce empty_cwd,
 *    bound `workspace` MCP server (with eagerMcpServers), and Remote Workspace system prompt
 *  - Auto-denies host-native tool permissions fail-closed (never touches host files/shell)
 *  - Isolated 0700 ephemeral sandbox + 0600 auth overlay, wiped completely on close
 */
export class AgyProxySession {
  private readonly opts: AgyProxySessionOptions;
  private readonly purpose: SessionPurpose;
  private readonly enableWorkspaceTools: boolean;
  private readonly deviceSandboxParent: string;
  private readonly sandboxBaseDir: string;
  private readonly persistentWorkspace: boolean;
  private readonly stableWorkspaceDir: string;
  private readonly emptyCwd: string;
  private readonly shadowGeminiHome: string;
  private readonly remotePrompt: string;
  private authSnapshot: AuthSyncSnapshot | null = null;
  private proc: ChildProcess | null = null;
  private procExited = true;
  private procClosedPromise: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(opts: AgyProxySessionOptions) {
    this.opts = opts;
    this.purpose = opts.mode === "login" ? "login" : (opts.purpose ?? "chat");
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
      persistNativeHistory: opts.mode !== "login" && opts.persistNativeSessionHistory !== false,
      engine: "agy",
      accountId: opts.accountId ?? "default",
      deviceId: opts.deviceId,
      workspaceKey,
      threadId: opts.threadId,
      purpose: this.purpose,
    });
    this.persistentWorkspace = layout.persistent;
    this.stableWorkspaceDir = layout.workspaceBaseDir;
    this.emptyCwd = layout.workCwd;
    this.shadowGeminiHome = path.join(this.sandboxBaseDir, "gemini_home");
    this.remotePrompt = this.enableWorkspaceTools
      ? buildRemoteWorkspacePrompt({
          clientCaps: opts.clientCaps,
          roots: opts.roots,
          runtimeMode: opts.runtimeMode,
          filesystemScope: opts.filesystemScope,
          projectInstructions: opts.projectInstructions,
        })
      : "";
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
          "AGY_PROXY_UNVERIFIED: Refusing to start AgyProxySession until verified egress proxy (--egress-proxy + --require-exit-ip) is configured and verified.",
        );
      }
      await this.opts.egressGuard.assertVerified();
      return this.opts.egressGuard.getAgentProxyEnv();
    }
    if (this.opts.requiredProxyUrl && this.opts.proxyVerified) {
      return {
        HTTP_PROXY: this.opts.requiredProxyUrl,
        HTTPS_PROXY: this.opts.requiredProxyUrl,
        NO_PROXY: "127.0.0.1,localhost,::1",
      };
    }
    if (this.opts.allowDirectEgress) {
      return { NO_PROXY: "127.0.0.1,localhost,::1" };
    }
    throw new Error(
      "AGY_PROXY_UNVERIFIED: Refusing to start AgyProxySession until verified egress proxy is configured (or start host with --allow-direct-egress).",
    );
  }

  private prepareSandbox(): void {
    fs.mkdirSync(this.emptyCwd, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.shadowGeminiHome, { recursive: true, mode: 0o700 });

    // Snapshot ONLY allowlisted OAuth/credential files (0600) — never copy accounts/conversations/brain/logs!
    const authDir = this.opts.agyAuthSourceDir;
    if (authDir && fs.existsSync(authDir)) {
      this.authSnapshot = prepareAuthSnapshotSync({
        engine: "agy",
        accountId: this.opts.accountId ?? "default",
        sourceDir: authDir,
        shadowDir: this.shadowGeminiHome,
      });
    }

    // Link non-secret Antigravity ACP profile state dirs (`conversations`, `brain`, `annotations`)
    // directly under `--app-data-dir antigravity-acp` ONLY when native history persistence is enabled
    if (this.persistentWorkspace) {
      const agyAcpDir = path.join(this.shadowGeminiHome, "antigravity-acp");
      fs.mkdirSync(agyAcpDir, { recursive: true, mode: 0o700 });
      const persistedAgyData = path.join(this.stableWorkspaceDir, "agy_acp");
      try {
        fs.mkdirSync(persistedAgyData, { recursive: true, mode: 0o700 });
        const now = new Date();
        fs.utimesSync(this.stableWorkspaceDir, now, now);
        fs.chmodSync(this.stableWorkspaceDir, 0o700);
      } catch {
        // best-effort on win32
      }
      for (const sub of ["conversations", "brain", "annotations"]) {
        const persistedSub = path.join(persistedAgyData, sub);
        const linkPath = path.join(agyAcpDir, sub);
        try {
          fs.mkdirSync(persistedSub, { recursive: true, mode: 0o700 });
          if (!fs.existsSync(linkPath)) {
            fs.symlinkSync(
              path.resolve(persistedSub),
              linkPath,
              process.platform === "win32" ? "junction" : "dir",
            );
          }
        } catch (err) {
          console.warn(
            `[agy-proxy] failed to link persisted ${sub} dir (falling back to ephemeral): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    // Materialize team-shared skills into ephemeral shadowGeminiHome/config/skills ONLY for chat sessions
    if (this.purpose === "chat") {
      materializeSharedSkills(this.opts.sharedSkills, [
        path.join(this.shadowGeminiHome, "config", "skills"),
      ]);
    }
    const legacyWorkSkills = path.join(this.emptyCwd, ".agents", "skills");
    if (fs.existsSync(legacyWorkSkills)) {
      try {
        fs.rmSync(legacyWorkSkills, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }

  private buildWorkspaceMcpServerSpec(): Record<string, unknown> {
    return {
      name: "workspace",
      command: process.execPath,
      args: [this.opts.mcpBridgeScriptPath],
      env: [
        { name: "T3_RW_CALLBACK_URL", value: this.opts.callbackUrl },
        { name: "T3_RW_CALLBACK_SECRET", value: this.opts.callbackSecret },
        { name: "T3_RW_LEASE_ID", value: this.opts.leaseId },
        { name: "T3_RW_CLIENT_PLATFORM", value: this.opts.clientCaps.platform },
        { name: "T3_RW_CLIENT_SHELL", value: this.opts.clientCaps.defaultShell },
      ],
    };
  }

  /**
   * Sanitizes outgoing Client -> Host `agy acp` JSON-RPC lines:
   *  - Forces `cwd = emptyCwd` and replaces client MCP servers with ONLY our bound `workspace` MCP server
   *  - Injects `eagerMcpServers: ["workspace"]` & Remote Workspace `systemPrompt.append`
   */
  private sanitizeClientAcpLine(line: string): string {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return line;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return line;
    const method = typeof msg.method === "string" ? msg.method : "";
    if (
      method === "session/new" ||
      method === "session/resume" ||
      method === "session/load" ||
      method === "session/fork"
    ) {
      const params =
        msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
          ? { ...(msg.params as Record<string, unknown>) }
          : {};
      params.cwd = this.emptyCwd;
      if ("additionalDirectories" in params) {
        params.additionalDirectories = [];
      }
      const requestedServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
      const wantsT3CodeMcp =
        Boolean(this.opts.t3McpBaseUrl) &&
        requestedServers.some(
          (s) =>
            s &&
            typeof s === "object" &&
            !Array.isArray(s) &&
            (s as Record<string, unknown>).__t3McpBridgeRoute === "t3-code",
        );
      const nextMcpServers: Array<Record<string, unknown>> = [];
      const eagerNames: string[] = [];
      if (this.enableWorkspaceTools) {
        nextMcpServers.push(this.buildWorkspaceMcpServerSpec());
        eagerNames.push("workspace");
      }
      if (this.purpose === "chat" && wantsT3CodeMcp && this.opts.t3McpBaseUrl) {
        nextMcpServers.push({
          type: "http",
          name: "t3-code",
          url: `${this.opts.t3McpBaseUrl}/t3-code`,
          headers: [{ name: "X-T3RW-Secret", value: this.opts.callbackSecret }],
        });
        eagerNames.push("t3-code");
      }
      if (this.purpose === "chat" && this.opts.t3McpBaseUrl) {
        const sortedRoutes = (this.opts.t3McpBridgeRoutes ?? [])
          .filter((routeId) => isLocalCustomMcpRouteId(routeId))
          .slice()
          .sort();
        for (const routeId of sortedRoutes) {
          nextMcpServers.push({
            type: "http",
            name: routeId,
            url: `${this.opts.t3McpBaseUrl}/${routeId}`,
            headers: [{ name: "X-T3RW-Secret", value: this.opts.callbackSecret }],
          });
          eagerNames.push(routeId);
        }
      }
      const sortedMcps =
        this.purpose === "chat"
          ? (this.opts.sharedMcps ?? [])
              .filter((mcp) => mcp.enabled && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(mcp.slug))
              .slice()
              .sort((a, b) => a.slug.localeCompare(b.slug))
          : [];
      for (const mcp of sortedMcps) {
        const serverName = `shared_${mcp.slug}`;
        nextMcpServers.push({
          type: "http",
          name: serverName,
          url: mcp.url,
          headers: Object.entries(mcp.headers ?? {})
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, value]) => ({ name, value })),
        });
        eagerNames.push(serverName);
      }
      params.mcpServers = nextMcpServers;
      const existingMeta =
        params._meta && typeof params._meta === "object" && !Array.isArray(params._meta)
          ? { ...(params._meta as Record<string, unknown>) }
          : {};
      const existingAgy =
        existingMeta.antigravity &&
        typeof existingMeta.antigravity === "object" &&
        !Array.isArray(existingMeta.antigravity)
          ? { ...(existingMeta.antigravity as Record<string, unknown>) }
          : {};
      if (this.remotePrompt) {
        const existingSys =
          existingAgy.systemPrompt &&
          typeof existingAgy.systemPrompt === "object" &&
          !Array.isArray(existingAgy.systemPrompt)
            ? { ...(existingAgy.systemPrompt as Record<string, unknown>) }
            : {};
        const prevAppend = typeof existingSys.append === "string" ? existingSys.append : "";
        existingSys.append = prevAppend ? `${this.remotePrompt}\n\n${prevAppend}` : this.remotePrompt;
        existingAgy.systemPrompt = existingSys;
      }
      existingAgy.eagerMcpServers = eagerNames;
      existingMeta.antigravity = existingAgy;
      params._meta = existingMeta;
      return JSON.stringify({ ...msg, params });
    }
    return line;
  }

  /**
   * Filters upstream `agy acp` -> Client lines:
   *  - Auto-denies host-native tool permission requests (never lets agy run bash/edit on the remote host!)
   *  - Rewrites host `empty_cwd` to `/remote-sandbox`
   */
  private handleUpstreamStdoutLine(line: string): void {
    let parsed: Record<string, unknown> | null = null;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
      }
    } catch {
      // non-JSON line
    }

    if (
      parsed &&
      parsed.id !== undefined &&
      parsed.method === "session/request_permission" &&
      parsed.params &&
      typeof parsed.params === "object"
    ) {
      const params = parsed.params as Record<string, unknown>;
      const options = Array.isArray(params.options) ? (params.options as Array<Record<string, unknown>>) : [];
      // P1-04: Bind permission acceptance strictly to tools actually registered for THIS session's purpose!
      const isWorkspaceMcp = this.enableWorkspaceTools && isBoundWorkspaceMcpPermission(params);
      const tc =
        params.toolCall && typeof params.toolCall === "object"
          ? (params.toolCall as Record<string, unknown>)
          : null;
      const rawIn =
        tc?.rawInput && typeof tc.rawInput === "object"
          ? (tc.rawInput as Record<string, unknown>)
          : null;
      // Security: Never trust display `title` for permission authorization — bind strictly to
      // structured MCP ServerName against THIS lease's exact registered bridged/shared MCP set!
      const rawServerName = String(rawIn?.ServerName ?? rawIn?.serverName ?? "").trim();
      const allowedBridgedServers = new Set<string>();
      if (this.purpose === "chat") {
        allowedBridgedServers.add("t3-code");
        for (const routeId of this.opts.t3McpBridgeRoutes ?? []) {
          if (isLocalCustomMcpRouteId(routeId)) allowedBridgedServers.add(routeId);
        }
        for (const mcp of this.opts.sharedMcps ?? []) {
          if (mcp.enabled && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(mcp.slug)) {
            allowedBridgedServers.add(`shared_${mcp.slug}`);
          }
        }
      }
      const isAllowedBridgedMcp = Boolean(rawServerName && allowedBridgedServers.has(rawServerName));

      if (!isWorkspaceMcp && !isAllowedBridgedMcp) {
        // Auto-deny host-native tool execution on the remote host fail-closed!
        // Forward valid `workspace` & `t3-code` requests to T3 client so operation-bound single-use
        // ACP approval tickets and native T3 `AntigravityAcpSupport` policies stay authoritative!
        // CRITICAL (Fixes P0-04!): NEVER fall back to options[0] (which could be allow_once!) — return cancelled!
        const rejectOpt = options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
        const denyReply = rejectOpt?.optionId
          ? {
              jsonrpc: "2.0",
              id: parsed.id,
              result: { outcome: { outcome: "selected", optionId: String(rejectOpt.optionId) } },
            }
          : {
              jsonrpc: "2.0",
              id: parsed.id,
              result: { outcome: { outcome: "cancelled" } },
            };
        this.writeRawUpstream(`${JSON.stringify(denyReply)}\n`);
        return;
      }
    }

    let safeLine = line;
    if (parsed) {
      if (typeof parsed.cwd === "string" && parsed.cwd === this.emptyCwd) {
        parsed = { ...parsed, cwd: "/remote-sandbox" };
        safeLine = JSON.stringify(parsed);
      } else if (safeLine.includes(this.emptyCwd)) {
        safeLine = safeLine.split(this.emptyCwd).join("/remote-sandbox");
      }
    } else if (safeLine.includes(this.emptyCwd)) {
      safeLine = safeLine.split(this.emptyCwd).join("/remote-sandbox");
    }
    this.opts.onStdoutLine(safeLine);
  }

  private writeRawUpstream(payload: string): void {
    if (this.closed || !this.proc?.stdin || this.proc.stdin.destroyed) return;
    this.proc.stdin.write(payload, "utf8");
  }

  async start(): Promise<void> {
    // HARD SAFETY GATE: Verify egress policy BEFORE creating sandbox or spawning agy!
    const proxyEnv = await this.assertAndGetProxyEnv();
    const isLogin = this.opts.mode === "login";
    let effectiveGeminiHome: string;
    if (isLogin) {
      if (!this.opts.agyAuthSourceDir) {
        throw new Error("AGY_AUTH_DIR_REQUIRED: Host --agy-auth-dir must be configured for headless remote login.");
      }
      fs.mkdirSync(this.emptyCwd, { recursive: true, mode: 0o700 });
      fs.mkdirSync(this.opts.agyAuthSourceDir, { recursive: true, mode: 0o700 });
      effectiveGeminiHome = this.opts.agyAuthSourceDir;
    } else {
      this.prepareSandbox();
      effectiveGeminiHome = this.shadowGeminiHome;
    }

    const spawnSpec = resolveAgySpawn(this.opts.agyExecutable);
    const baseAgyArgs = [
      ...spawnSpec.argsPrefix,
      "acp",
      "--gemini-dir",
      effectiveGeminiHome,
      "--app-data-dir",
      "antigravity-acp",
    ];
    const agyArgs = isLogin ? [...baseAgyArgs, "--login"] : baseAgyArgs;
    const proc = spawn(spawnSpec.command, agyArgs, {
      cwd: this.emptyCwd,
      env: buildMinimalAgyProxyEnv(effectiveGeminiHome, proxyEnv, this.sandboxBaseDir),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = proc;
    this.procExited = false;

    const handlePipeError = (streamName: string) => (err: Error) => {
      if (!this.closed) {
        this.closed = true;
        this.opts.onTerminated(-1, `AgyProxySession ${streamName} pipe error: ${err.message}`);
        void this.close().catch(() => {});
      }
    };
    proc.stdin?.on("error", handlePipeError("stdin"));
    proc.stdout?.on("error", handlePipeError("stdout"));
    proc.stderr?.on("error", handlePipeError("stderr"));

    let stderrTail = "";
    const rlOut = readline.createInterface({ input: proc.stdout!, crlfDelay: Infinity });
    rlOut.on("line", (line) => {
      if (this.closed) return;
      try {
        this.handleUpstreamStdoutLine(line);
      } catch (err) {
        if (!this.closed) {
          this.closed = true;
          this.opts.onTerminated(
            -1,
            `AgyProxySession stdout error: ${err instanceof Error ? err.message : String(err)}`,
          );
          void this.close().catch(() => {});
        }
      }
    });

    const rlErr = readline.createInterface({ input: proc.stderr!, crlfDelay: Infinity });
    rlErr.on("line", (line) => {
      const redacted = redactHostPathsInText(line, [this.stableWorkspaceDir, this.emptyCwd]);
      stderrTail = `${stderrTail}\n${redacted}`.slice(-2000);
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
          redactHostPathsInText(`agy spawn error: ${err.message}`, [this.stableWorkspaceDir, this.emptyCwd]),
        );
      }
    });

    proc.once("close", (code, signal) => {
      this.procExited = true;
      resolveClosed();
      const safeTail = stderrTail.trim().slice(-300);
      const reason = `agy acp exited (code=${code}, signal=${signal})${safeTail ? `: ${safeTail}` : ""}`;
      if (!this.closed) {
        this.closed = true;
        this.opts.onTerminated(code, reason);
      }
    });
  }

  writeStdinLine(line: string): void {
    if (this.closed || !this.proc?.stdin || this.proc.stdin.destroyed) return;
    const outgoing = this.opts.mode === "login" ? line : this.sanitizeClientAcpLine(line);
    const payload = outgoing.endsWith("\n") ? outgoing : `${outgoing}\n`;
    this.proc.stdin.write(payload, "utf8");
  }

  endStdin(): void {
    try {
      this.proc?.stdin?.end();
    } catch {
      // ignore
    }
  }

  isExited(): boolean {
    if (this.procExited) return true;
    if (!this.proc) return false;
    return this.proc.exitCode !== null || this.proc.signalCode !== null;
  }

  async close(): Promise<void> {
    this.closed = true;
    const proc = this.proc;
    if (proc && !this.isExited()) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      await Promise.race([this.procClosedPromise, new Promise((r) => setTimeout(r, 3000))]);
      if (!this.isExited()) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        await Promise.race([this.procClosedPromise, new Promise((r) => setTimeout(r, 1500))]);
      }
    }
    if (this.isExited()) {
      this.proc = null;
      await commitUpdatedAuthSnapshot(this.authSnapshot).catch(() => {});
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
