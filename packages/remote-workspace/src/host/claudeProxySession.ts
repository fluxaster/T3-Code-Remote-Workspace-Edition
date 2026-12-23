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
import { isAllowedMcpBridgeRouteId } from "../protocol/types.ts";
import {
  buildPlatformWorkspaceGuidance,
  commitUpdatedAuthSnapshot,
  prepareAuthSnapshotSync,
  resolvePrimaryWorkspaceKey,
  resolveSessionWorkspaceLayout,
  type AuthSyncSnapshot,
} from "./accountAuthSync.ts";
import { writeWorkspaceOwnerMetadata } from "./claudeHistoryStore.ts";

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
  /** Allowlisted T3 loopback & local-* MCP routes (e.g. ["t3-code", "local-postgres"]) to expose in mcp-config.json */
  t3McpBridgeRoutes?: ReadonlyArray<string>;
  t3McpBaseUrl?: string;
  sharedSkills?: ReadonlyArray<SharedSkillRecord>;
  sharedMcps?: ReadonlyArray<SharedMcpServerRecord>;
  callbackUrl: string;
  callbackSecret: string;
  mcpBridgeScriptPath: string;
  claudeAuthSourceDir?: string;
  claudeExecutable?: string;
  /** HARD SAFETY GATE: Claude exits through verified egress proxy unless allowDirectEgress is explicitly opted in */
  egressGuard?: EgressGuard;
  requiredProxyUrl?: string;
  proxyVerified?: boolean;
  allowDirectEgress?: boolean;
  onStdoutLine: (line: string) => void;
  onStderrLine: (line: string) => void;
  onTerminated: (code: number | null, reason: string) => void;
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
  let out = text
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
    `Use the \`workspace\` MCP tools (mcp__workspace__workspace_info, workspace_list_dir, workspace_stat, workspace_mkdir, workspace_move, workspace_delete, workspace_read_file, workspace_write_file, workspace_edit_file, workspace_view_image, workspace_glob, workspace_grep, workspace_exec, workspace_task_control) for all file reads/edits/writes, image viewing, search, Git, and shell commands on the user's machine. ${pathGuidance} Pass expectedVersion on edits/writes when available; write commands matching ${opts.clientCaps.platform}. If a tool returns CLIENT_DISCONNECTED or PERMISSION_DENIED, stop and explain clearly.`,
  ];
  if (opts.projectInstructions?.trim()) {
    lines.push(`Project instructions:\n${opts.projectInstructions.trim().slice(0, 12_000)}`);
  }
  return lines.join("\n");
}

export function sanitizeClaudeCliArgs(
  rawArgs: ReadonlyArray<string> | undefined,
  enforced: {
    mcpConfigPath: string;
    appendSystemPrompt: string;
  },
): string[] {
  const safe: string[] = [];
  let userAppendPrompt = "";
  const input = rawArgs ?? [];

  for (let i = 0; i < input.length; i++) {
    const token = input[i]!;
    if (!token.startsWith("-")) continue; // drop positional args/paths

    const eqIdx = token.indexOf("=");
    const flag = eqIdx > 0 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx > 0 ? token.slice(eqIdx + 1) : undefined;

    if (ALLOWED_BOOL_FLAGS.has(flag) && inlineVal === undefined) {
      safe.push(flag);
      continue;
    }

    if (ALLOWED_VALUE_FLAGS.has(flag)) {
      const val = inlineVal !== undefined ? inlineVal : input[i + 1];
      if (inlineVal === undefined && i + 1 < input.length) i++;
      if (val === undefined) continue;
      if (flag === "--append-system-prompt") {
        userAppendPrompt = userAppendPrompt ? `${userAppendPrompt}\n${val}` : val;
        continue;
      }
      if (flag === "--setting-sources") {
        // Only allow project/local inside our isolated empty_cwd (never user host settings!)
        safe.push("--setting-sources", "project");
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
  if (!isOneShotJson && !safe.includes("--verbose")) {
    safe.push("--verbose");
  }

  const mergedAppend =
    enforced.appendSystemPrompt && userAppendPrompt
      ? `${enforced.appendSystemPrompt}\n\n${userAppendPrompt}`
      : enforced.appendSystemPrompt || userAppendPrompt;

  // Enforce remote workspace MCP & block all host native file/shell tools
  safe.push(
    "--mcp-config",
    enforced.mcpConfigPath,
    "--strict-mcp-config",
    "--disallowedTools",
    DISALLOWED_HOST_NATIVE_TOOLS,
  );
  if (mergedAppend) {
    safe.push("--append-system-prompt", mergedAppend);
  }
  return safe;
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

function buildMinimalClaudeProxyEnv(
  shadowClaudeHome: string,
  sandboxHomeDir: string,
  proxyEnv: Record<string, string>,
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
  env.DISABLE_AUTOUPDATER = "1";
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
  private readonly purpose: SessionPurpose;
  private readonly enableWorkspaceTools: boolean;
  private readonly deviceSandboxParent: string;
  private readonly sandboxBaseDir: string;
  private readonly persistentWorkspace: boolean;
  private readonly stableWorkspaceDir: string;
  private readonly emptyCwd: string;
  private readonly shadowClaudeHome: string;
  private readonly mcpConfigPath: string;
  private readonly remotePrompt: string;
  private authSnapshot: AuthSyncSnapshot | null = null;
  private proc: ChildProcess | null = null;
  private procExited = true;
  private procClosedPromise: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(opts: ClaudeProxySessionOptions) {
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
          "CLAUDE_PROXY_UNVERIFIED: Refusing to start ClaudeProxySession until verified egress proxy (--egress-proxy + --require-exit-ip) is configured and verified.",
        );
      }
      await this.opts.egressGuard.assertVerified();
      return this.opts.egressGuard.getAgentProxyEnv();
    }
    if (this.opts.requiredProxyUrl && this.opts.proxyVerified) {
      return {
        HTTP_PROXY: this.opts.requiredProxyUrl,
        HTTPS_PROXY: this.opts.requiredProxyUrl,
        ALL_PROXY: this.opts.requiredProxyUrl,
        http_proxy: this.opts.requiredProxyUrl,
        https_proxy: this.opts.requiredProxyUrl,
        all_proxy: this.opts.requiredProxyUrl,
        NO_PROXY: "127.0.0.1,localhost,::1",
        no_proxy: "127.0.0.1,localhost,::1",
      };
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
  private buildEffectiveMcpServers(dynamicT3Routes?: ReadonlyArray<string>): Record<string, unknown> {
    const mcpServers: Record<string, unknown> = {};
    if (this.enableWorkspaceTools) {
      mcpServers.workspace = this.buildWorkspaceMcpConfigEntry();
    }
    if (this.purpose !== "chat") {
      return mcpServers;
    }
    if (this.opts.t3McpBaseUrl) {
      const builtInRoutes = (dynamicT3Routes ?? this.opts.t3McpBridgeRoutes ?? [])
        .filter((routeId) => routeId === "t3-code" || routeId === "t3-code-direct")
        .slice()
        .sort();
      for (const routeId of builtInRoutes) {
        mcpServers[routeId] = {
          type: "http",
          url: `${this.opts.t3McpBaseUrl}/${routeId}`,
          headers: { "X-T3RW-Secret": this.opts.callbackSecret },
        };
      }
      const localRoutes = (this.opts.t3McpBridgeRoutes ?? [])
        .filter(
          (routeId) =>
            isAllowedMcpBridgeRouteId(routeId) && routeId !== "t3-code" && routeId !== "t3-code-direct",
        )
        .slice()
        .sort();
      for (const routeId of localRoutes) {
        mcpServers[routeId] = {
          type: "http",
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
      for (const [hk, hv] of Object.entries(mcp.headers ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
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

    // Materialize team-shared skills into per-lease ephemeral shadowClaudeHome/skills ONLY for chat sessions
    if (this.purpose === "chat") {
      materializeSharedSkills(this.opts.sharedSkills, [
        path.join(this.shadowClaudeHome, "skills"),
      ]);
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
    // HARD SAFETY GATE: Verify egress policy BEFORE creating sandbox or spawning Claude!
    const proxyEnv = await this.assertAndGetProxyEnv();
    this.prepareSandbox();

    const spawnSpec = resolveClaudeSpawn(this.opts.claudeExecutable);
    const sanitizedArgs = sanitizeClaudeCliArgs(this.opts.requestedArgs, {
      mcpConfigPath: this.mcpConfigPath,
      appendSystemPrompt: this.remotePrompt,
    });
    const proc = spawn(spawnSpec.command, [...spawnSpec.argsPrefix, ...sanitizedArgs], {
      cwd: this.emptyCwd,
      env: buildMinimalClaudeProxyEnv(this.shadowClaudeHome, this.sandboxBaseDir, proxyEnv),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = proc;
    this.procExited = false;

    const handlePipeError = (streamName: string) => (err: Error) => {
      if (!this.closed) {
        this.closed = true;
        this.opts.onTerminated(-1, `ClaudeProxySession ${streamName} pipe error: ${err.message}`);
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
        // Rewrite host empty_cwd placeholder safely (both raw & JSON-escaped) without breaking JSON!
        let safeLine = line;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            let changed = false;
            if (typeof parsed.cwd === "string" && parsed.cwd === this.emptyCwd) {
              parsed.cwd = "/remote-sandbox";
              changed = true;
            }
            if (changed) safeLine = JSON.stringify(parsed);
          }
        } catch {
          if (safeLine.includes(this.emptyCwd)) {
            safeLine = safeLine.split(this.emptyCwd).join("/remote-sandbox");
          }
        }
        this.opts.onStdoutLine(safeLine);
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
          redactHostPathsInText(`claude spawn error: ${err.message}`, [this.stableWorkspaceDir, this.emptyCwd]),
        );
      }
    });

    proc.once("close", (code, signal) => {
      this.procExited = true;
      resolveClosed();
      const safeTail = stderrTail.trim().slice(-300);
      const reason = `claude exited (code=${code}, signal=${signal})${safeTail ? `: ${safeTail}` : ""}`;
      if (!this.closed) {
        this.closed = true;
        this.opts.onTerminated(code, reason);
      }
    });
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
          const dynamicT3Routes: string[] = [];
          for (const [name, spec] of Object.entries(incoming)) {
            if (name !== "t3-code" && name !== "t3-code-direct") continue;
            const route =
              spec && typeof spec === "object" && !Array.isArray(spec)
                ? (spec as Record<string, unknown>).__t3McpBridgeRoute
                : undefined;
            if (route === "t3-code" || route === "t3-code-direct") {
              dynamicT3Routes.push(route);
            }
          }
          const safeServers = this.buildEffectiveMcpServers(dynamicT3Routes);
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

export function makeClaudeProxySessionId(): string {
  return `claude_proxy_${crypto.randomBytes(6).toString("hex")}`;
}
