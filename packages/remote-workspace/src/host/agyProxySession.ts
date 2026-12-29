import { buildAgyRuntimeProfile } from "./agyRuntimeProfile.ts";
import { optionalFields } from "../optionalFields.ts";
import { readHostInstructionsFile, workspacePrompt } from "./workspacePrompt.ts";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { guardChildPipes } from "./childPipes.ts";
import { ChildStdin } from "./childStdin.ts";
import { spawn, type ChildProcess } from "node:child_process";
import type {
  ClientCapabilities,
  FilesystemScope,
  LocalSkillPayload,
  RuntimeMode,
  SessionPurpose,
  WorkspaceRootDescriptor,
} from "../protocol/types.ts";
import type { EgressGuard } from "./egressGuard.ts";
import type { SharedMcpServerRecord, SharedSkillRecord } from "./adminStore.ts";
import { materializeEffectiveSkills } from "./hookMaterializer.ts";
import { terminateProxyProcessTree } from "./processTree.ts";
import { isLocalCustomMcpRouteId } from "../protocol/types.ts";
import { McpRouteTimeouts } from "../protocol/mcpHttp.ts";
import {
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
  t3McpTimeouts?: Readonly<Record<string, number>>;
  sharedSkills?: ReadonlyArray<SharedSkillRecord>;
  sharedMcps?: ReadonlyArray<SharedMcpServerRecord>;
  /** Engine-scoped personal skills synced from this client machine (chat only) */
  localSkills?: ReadonlyArray<LocalSkillPayload>;
  mcpBridgeScriptPath: string;
  agyAuthSourceDir?: string;
  agyExecutable?: string;
  /** Optional host-side Markdown file appended to Antigravity system prompt for chat sessions only */
  agyMdFile?: string;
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
  "workspace_task_query",
  "workspace_task_control",
  "workspace_op_status",
]);

export const buildMinimalAgyProxyEnv = buildAgyRuntimeProfile;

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
    typeof rawInput?.toolName === "string" && rawInput.toolName
      ? rawInput.toolName.toLowerCase()
      : null,
    typeof rawInput?.ToolName === "string" && rawInput.ToolName
      ? rawInput.ToolName.toLowerCase()
      : null,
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
  if (
    prefixedMatch?.groups?.tool &&
    KNOWN_WORKSPACE_TOOLS.has(prefixedMatch.groups.tool.toLowerCase())
  ) {
    return prefixedMatch.groups.tool.toLowerCase();
  }

  // 3. Antigravity eager MCP title (`Run mcp_workspace_<tool>?`)
  const eagerMatch = EAGER_WORKSPACE_TITLE_RE.exec(title);
  if (eagerMatch?.groups?.tool && KNOWN_WORKSPACE_TOOLS.has(eagerMatch.groups.tool.toLowerCase())) {
    return eagerMatch.groups.tool.toLowerCase();
  }

  // 4. Antigravity proxied MCP title (`MCP Tool <tool>`) — must strictly match known workspace tool
  const proxiedMatch = PROXIED_MCP_TITLE_RE.exec(title);
  if (
    proxiedMatch?.groups?.tool &&
    KNOWN_WORKSPACE_TOOLS.has(proxiedMatch.groups.tool.toLowerCase())
  ) {
    if (!rawServer || rawServer === "workspace") {
      return proxiedMatch.groups.tool.toLowerCase();
    }
  }

  return null;
}

type AcpFrame = Record<string, unknown>;

function record(value: unknown): AcpFrame {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as AcpFrame) : {};
}

function eagerServer(name: string, registered: ReadonlySet<string>): string | undefined {
  const separator = name.startsWith("mcp__") ? "__" : "_";
  const matches = [...registered].filter((server) => {
    const prefix = "mcp" + separator + server + separator;
    return name.startsWith(prefix) && /^[\w.-]+$/.test(name.slice(prefix.length));
  });
  // A single underscore can also occur inside a slug. Do not guess between two bindings.
  return matches.length === 1 ? matches[0] : undefined;
}

export function classifyAgyRequest(frame: AcpFrame, registered: ReadonlySet<string>) {
  if (frame.method === "elicitation/create") return "question";
  if (frame.method !== "session/request_permission") return "other";
  const params = record(frame.params);
  const call = record(params.toolCall);
  const input = record(call.rawInput);
  const meta = record(call._meta);
  const names = [input.ServerName, input.serverName, meta.mcpServer].filter((v) => v !== undefined);
  if (names.some((v) => typeof v !== "string" || !registered.has(v)) || new Set(names).size > 1)
    return "deny";
  const server = names[0];
  const name = typeof call.name === "string" ? call.name.trim() : "";
  const title = typeof call.title === "string" ? call.title.trim() : "";
  const eager = /^(?:Run )?(mcp_[\w.-]+)\??$/.exec(title)?.[1];
  const proxyCall = /^(?:mcp|mcp_tool|call_mcp_tool|use_mcp_tool)$/i.test(name);
  const direct = name.startsWith("mcp_") && !proxyCall ? name : eager;
  const interaction = (v: unknown) => typeof v === "string" && /^interaction_[\w.-]+$/.test(v);
  if (
    !server &&
    !direct &&
    (interaction(name) || interaction(call.toolCallId) || interaction(frame.id)) &&
    (!name || interaction(name)) &&
    !["execute", "edit", "delete", "move"].includes(String(call.kind))
  ) {
    return "question";
  }
  // An eager title cannot override a different structured tool or claim a native command.
  if (eager && name && name !== eager && !proxyCall) return "deny";
  if (
    input.ToolName !== undefined &&
    input.toolName !== undefined &&
    input.ToolName !== input.toolName
  )
    return "deny";
  if (
    server &&
    name &&
    !direct &&
    !proxyCall &&
    name !== (input.ToolName ?? input.toolName) &&
    !KNOWN_WORKSPACE_TOOLS.has(name)
  )
    return "deny";
  if (
    /^(run_command|execute_command|bash|shell|write_to_file|read_file|edit_file|view_file)$/i.test(
      name,
    )
  )
    return "deny";
  if (direct) {
    const owner = eagerServer(direct, registered);
    if (!owner || (server && owner !== server) || (eager && direct !== eager)) return "deny";
    if (owner !== "workspace") return "mcp";
  } else if (server && server !== "workspace") {
    return "mcp";
  }
  return registered.has("workspace") && extractBoundWorkspaceMcpTool(params) ? "mcp" : "deny";
}

/** Bind the sanitized registration to the session actually acknowledged by ACP. */
interface Registration {
  sid: string;
  sequence: number;
  servers: ReadonlySet<string>;
}

class SessionRegistrations {
  private sequence = 0;
  private readonly pending = new Map<string | number, Registration>();
  private readonly sessions = new Map<string, Registration>();

  request(frame: AcpFrame, names: string[]): void {
    const sid = record(frame.params).sessionId;
    if (typeof frame.id !== "string" && typeof frame.id !== "number") return;
    if (this.pending.has(frame.id)) throw new Error("Duplicate ACP session request ID");
    this.pending.set(frame.id, {
      sid:
        (frame.method === "session/load" || frame.method === "session/resume") &&
        typeof sid === "string"
          ? sid
          : "",
      sequence: ++this.sequence,
      servers: new Set(names),
    });
  }

  observe(frame: AcpFrame): void {
    if (frame.method || (typeof frame.id !== "string" && typeof frame.id !== "number")) return;
    const request = this.pending.get(frame.id);
    if (!request || !("result" in frame || "error" in frame)) return;
    this.pending.delete(frame.id);
    if (frame.error) return;
    const sid = record(frame.result).sessionId ?? request.sid;
    if (
      typeof sid === "string" &&
      sid &&
      (this.sessions.get(sid)?.sequence ?? 0) < request.sequence
    ) {
      this.sessions.set(sid, request);
    }
  }

  lookup(sid: unknown): ReadonlySet<string> {
    if (typeof sid === "string") return this.sessions.get(sid)?.servers ?? new Set();
    if (sid === undefined && this.sessions.size === 1 && !this.pending.size) {
      return this.sessions.values().next().value!.servers;
    }
    return new Set();
  }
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
  readonly mcpTimeouts: McpRouteTimeouts;
  private readonly registrations = new SessionRegistrations();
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

  constructor(opts: AgyProxySessionOptions) {
    this.mcpTimeouts = new McpRouteTimeouts(opts);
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
      ...optionalFields({ workspaceRootDir: opts.workspaceRootDir }),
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
    const hostInstructions =
      this.purpose === "chat" ? readHostInstructionsFile(opts.agyMdFile, "agy-proxy") : undefined;
    this.remotePrompt = this.enableWorkspaceTools
      ? workspacePrompt("agy-proxy", {
          ...opts,
          ...(hostInstructions ? { hostInstructions } : {}),
        })
      : (hostInstructions ?? "");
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

    // Materialize team-shared & per-engine local skills into ephemeral shadowGeminiHome/config/skills ONLY for chat sessions
    if (this.purpose === "chat") {
      materializeEffectiveSkills(this.opts.sharedSkills, this.opts.localSkills, [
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
      const dynamic = new Map<string, unknown>();
      for (const server of requestedServers) {
        if (!server || typeof server !== "object" || Array.isArray(server)) continue;
        const route = server as Record<string, unknown>;
        const name = route.__t3McpBridgeRoute;
        if (typeof name === "string" && (route.name === name || route.name === undefined))
          dynamic.set(name, route.timeout);
      }
      const nextMcpServers: Array<Record<string, unknown>> = [];
      const eagerNames: string[] = [];
      if (this.enableWorkspaceTools) {
        nextMcpServers.push(this.buildWorkspaceMcpServerSpec());
        eagerNames.push("workspace");
      }
      if (this.purpose === "chat" && this.opts.t3McpBaseUrl) {
        const sortedRoutes = (this.opts.t3McpBridgeRoutes ?? [])
          .filter((routeId) => isLocalCustomMcpRouteId(routeId))
          .slice()
          .sort();
        if (dynamic.has("t3-code")) sortedRoutes.unshift("t3-code");
        for (const routeId of sortedRoutes) {
          this.mcpTimeouts.update(routeId, dynamic.get(routeId));
          nextMcpServers.push({
            type: "http",
            name: routeId,
            timeout: this.mcpTimeouts.get(routeId),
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
        existingSys.append = prevAppend
          ? `${this.remotePrompt}\n\n${prevAppend}`
          : this.remotePrompt;
        existingAgy.systemPrompt = existingSys;
      }
      existingAgy.eagerMcpServers = eagerNames;
      existingMeta.antigravity = existingAgy;
      params._meta = existingMeta;
      this.registrations.request(msg, eagerNames);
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

    if (parsed) this.registrations?.observe(parsed);
    if (
      parsed &&
      (parsed.method === "session/request_permission" || parsed.method === "elicitation/create")
    ) {
      const params = record(parsed.params);
      const registered = this.registrations?.lookup(params.sessionId) ?? new Set<string>();
      if (classifyAgyRequest(parsed, registered) === "deny") {
        // Never fall back to the first option. It may authorize execution on the host.
        if (parsed.id === undefined) return;
        const options = Array.isArray(params.options) ? params.options.map(record) : [];
        const rejectOpt = options.find(
          (o) => o.kind === "reject_once" || o.kind === "reject_always",
        );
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
    this.input.write(payload);
  }

  async start(): Promise<void> {
    // HARD SAFETY GATE: Verify egress policy BEFORE creating sandbox or spawning agy!
    const proxyEnv = await this.assertAndGetProxyEnv();
    const isLogin = this.opts.mode === "login";
    let effectiveGeminiHome: string;
    if (isLogin) {
      if (!this.opts.agyAuthSourceDir) {
        throw new Error(
          "AGY_AUTH_DIR_REQUIRED: Host --agy-auth-dir must be configured for headless remote login.",
        );
      }
      fs.mkdirSync(this.emptyCwd, { recursive: true, mode: 0o700 });
      fs.mkdirSync(this.opts.agyAuthSourceDir, { recursive: true, mode: 0o700 });
      effectiveGeminiHome = path.resolve(this.opts.agyAuthSourceDir);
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
      detached: process.platform !== "win32",
      windowsHide: true,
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
        this.opts.onTerminated(-1, `AgyProxySession ${streamName} pipe error: ${err.message}`);
        void this.close().catch(() => {});
      }
    });

    let stderrTail = "";
    const rlOut = readLines("stdout");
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

    const rlErr = readLines("stderr");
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
          redactHostPathsInText(`agy spawn error: ${err.message}`, [
            this.stableWorkspaceDir,
            this.emptyCwd,
          ]),
        );
      }
    });

    proc.once("close", (code, signal) => {
      this.procExited = true;
      this.input.close();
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
    this.writeRawUpstream(payload);
  }

  endStdin(): void {
    this.input.end();
  }

  isExited(): boolean {
    // P1-19 + P1-R1-04: Require both process close AND full process-tree cleanup.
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

  private async doClose(): Promise<void> {
    this.closed = true;
    this.input.close();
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
      try {
        const commit = await commitUpdatedAuthSnapshot(this.authSnapshot, {
          requireAuthIdentityUnchanged: true,
          onlyIdentityCredentials: true,
        });
        if (commit.writeErrors.length)
          this.opts.onStderrLine("Invalid Agy credential update. Account file preserved.");
      } finally {
        this.authSnapshot = null;
        await fs.promises.rm(this.sandboxBaseDir, { recursive: true, force: true });
      }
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
