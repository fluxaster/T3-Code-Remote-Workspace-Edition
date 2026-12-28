import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { optionalFields } from "../optionalFields.ts";
import { ProxyEvents, type ProxyExit } from "./proxyEvents.ts";
import { fetchRemoteProviderLimits } from "./syncClient.ts";
import { TrafficMeter, decodeWireMessage, encodeWireMessage } from "../protocol/codec.ts";
import {
  decodeRemoteAccessKey,
  encodeRemoteAccessKey,
  normalizeRemoteHostWsUrl,
} from "../protocol/accessKey.ts";
import {
  PROTOCOL_VERSION,
  isLocalCustomMcpRouteId,
  normalizeCodexAutoCompactWindow,
  MAX_LOCAL_MCP_ROUTES_PER_LEASE,
  type AgentEngineKind,
  type AgyProxyOpenAck,
  type AgyProxyTerminatedMessage,
  type AgyStdioOutMessage,
  type ClaudeProxyOpenAck,
  type ClaudeProxyTerminatedMessage,
  type ClaudeStdioOutMessage,
  type CodexProxyOpenAck,
  type CodexRpcNotifyMessage,
  type CodexRpcResponseMessage,
  type CodexRpcServerRequestMessage,
  type CodexRpcServerResponseMessage,
  type CodexRpcTerminatedMessage,
  type ControlAck,
  type FilesystemScope,
  type HelloAck,
  type HelloError,
  type HostCapabilities,
  type HostEventMessage,
  type LeaseResumeCursor,
  type LocalHookDescriptor,
  type LocalMcpTargetSpec,
  type LocalSkillPayload,
  type LocalStdioMcpTargetSpec,
  type RemoteAccountSummary,
  type RemoteProviderLimitsRequest,
  type RuntimeMode,
  type SessionPurpose,
  type T3McpHttpRequestMessage,
  type ThreadOpenAck,
  type TrafficStatsSnapshot,
  type WireMessage,
  type WorkspaceRootDescriptor,
} from "../protocol/types.ts";
import { LocalStdioMcpManager } from "./localMcpBridge.ts";
import { LocalWorkspaceBridge, type ClientApprovalCallback } from "../workspace/bridge.ts";
import { LocalHookExecutor, type LocalHookCommandSpec } from "../workspace/localExtensions.ts";
import { optimizeImageForWire } from "../workspace/imageOptimize.ts";
import { WorkspacePathMapper } from "../workspace/pathMapper.ts";
import { sanitizeCodexThreadConfig } from "../shared/codexThreadConfig.ts";

export interface RemoteClientOptions {
  /** Override the process-wide, Host/device-scoped outbox (e.g. with a persistent Map). */
  pendingLeaseControls?: Map<string, PendingLeaseControl>;
  serverUrl: string;
  /** Single self-contained Access Key (`t3k_...`) issued by the Remote Workspace Host. */
  accessKey?: string;
  deviceId?: string;
  deviceName?: string;
  token?: string;
  onApprovalRequired?: ClientApprovalCallback;
  autoReconnect?: boolean;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
}

export interface RemoteThreadSession {
  threadId: string;
  workspaceId: string;
  primaryDir: string;
  extraRootsKey: string;
  leaseId: string;
  leaseGeneration: number;
  providerThreadId: string;
  engine: AgentEngineKind;
  runtimeMode: RuntimeMode;
  status: "active" | "expired" | "closed";
  lastAckSeq: number;
}

type ControlResponse =
  | ThreadOpenAck
  | CodexProxyOpenAck
  | ClaudeProxyOpenAck
  | AgyProxyOpenAck
  | ControlAck
  | CodexRpcResponseMessage;

interface PendingControl {
  codexLease?: { leaseId: string; leaseGeneration: number };
  type: WireMessage["type"];
  resolve: (msg: ControlResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function lostReply(type: string, reason: string, code?: number) {
  const start = type === "turn/start" || type === "turn.start";
  return Object.assign(new Error(reason), {
    ...(code !== undefined ? { code } : {}),
    ...(start ? { outcomeUnconfirmed: true, data: { outcomeUnconfirmed: true } } : {}),
  });
}

interface PendingCodexRpc {
  method: string;
  resolve: (result: unknown) => void;
  reject: (err: Error & { code?: number; data?: unknown }) => void;
  timer: NodeJS.Timeout;
}

const IMAGE_EXT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};
const MAX_LOCAL_IMAGE_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_TURN_ATTACHMENTS_BYTES = 10 * 1024 * 1024; // keeps base64 payload comfortably under 16 MiB wire cap!

function isPathInsideDir(targetReal: string, dirReal: string): boolean {
  const rel = path.relative(dirReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function sanitizeClientUserInputArray(
  inputArr: unknown[],
  mapper: WorkspacePathMapper,
  allowedExtraDirs: ReadonlyArray<string>,
): Promise<unknown[]> {
  let cumulativeBytes = 0;
  const out: unknown[] = [];
  for (const item of inputArr) {
    if (!item || typeof item !== "object") {
      out.push(item);
      continue;
    }
    const obj = item as Record<string, unknown>;
    if (obj.type === "localAudio") {
      throw new Error(
        "localAudio attachments are not supported across remote workspace sessions yet; convert or transcribe locally first.",
      );
    }
    if (obj.type === "image" && typeof obj.url === "string") {
      cumulativeBytes += Buffer.byteLength(obj.url, "utf8");
      if (cumulativeBytes > MAX_TOTAL_TURN_ATTACHMENTS_BYTES) {
        throw new Error(
          `Cumulative image attachments exceed ${MAX_TOTAL_TURN_ATTACHMENTS_BYTES} bytes remote wire budget`,
        );
      }
      out.push(item);
      continue;
    }
    if (obj.type === "localImage" && typeof obj.path === "string") {
      const converted = await convertLocalImageToDataUrl(obj.path, mapper, allowedExtraDirs);
      cumulativeBytes += Buffer.byteLength(converted.url, "utf8");
      if (cumulativeBytes > MAX_TOTAL_TURN_ATTACHMENTS_BYTES) {
        throw new Error(
          `Cumulative image attachments exceed ${MAX_TOTAL_TURN_ATTACHMENTS_BYTES} bytes remote wire budget`,
        );
      }
      out.push(converted);
      continue;
    }
    out.push(item);
  }
  return out;
}

async function convertLocalImageToDataUrl(
  localPath: string,
  mapper: WorkspacePathMapper,
  allowedExtraDirs: ReadonlyArray<string>,
): Promise<{ type: "image"; url: string }> {
  let resolvedNative: string;
  try {
    const resolved = mapper.resolve(localPath);
    if (!resolved.isInsideWorkspace) {
      throw new Error("Outside workspace");
    }
    resolvedNative = resolved.ioPath;
  } catch {
    const abs = path.resolve(localPath);
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Disallowed localImage attachment (symlink or non-file): ${localPath}`);
    }
    const real = fs.realpathSync.native(abs);
    const allowed = allowedExtraDirs.some((d) => {
      try {
        return isPathInsideDir(real, fs.realpathSync.native(path.resolve(d)));
      } catch {
        return false;
      }
    });
    if (!allowed) {
      throw new Error(`localImage path outside authorized workspace/attachments: ${localPath}`);
    }
    resolvedNative = real;
  }

  const st = fs.lstatSync(resolvedNative);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`localImage must be a regular file: ${localPath}`);
  }
  if (st.size > MAX_LOCAL_IMAGE_ATTACHMENT_BYTES * 4) {
    throw new Error(`localImage exceeds 16 MiB raw input limit (${st.size} bytes): ${localPath}`);
  }
  const ext = path.extname(resolvedNative).toLowerCase();
  const mime = IMAGE_EXT_MIME[ext];
  if (!mime) {
    throw new Error(`Unsupported localImage extension: ${ext}`);
  }
  const rawBuf = await fs.promises.readFile(resolvedNative);
  const optimized = await optimizeImageForWire(resolvedNative, rawBuf, mime);
  if (optimized.buffer.length > MAX_LOCAL_IMAGE_ATTACHMENT_BYTES) {
    throw new Error(
      `localImage exceeds 4 MiB wire limit even after compression (${optimized.buffer.length} bytes): ${localPath}`,
    );
  }
  const b64 = optimized.buffer.toString("base64");
  return { type: "image", url: `data:${optimized.mimeType};base64,${b64}` };
}

/**
 * Targeted protocol-level cwd remapping (Fixes P1-01!):
 * Only rewrites known Codex protocol cwd slots (`result.cwd` and `result.thread.cwd`) when they
 * equal `/remote-sandbox` or a host `t3-rw-sessions/.../empty_cwd` path, leaving user data untouched!
 */
function rewriteProtocolRemoteCwd(value: unknown, localCwd: string): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const isRemotePlaceholder = (v: unknown): boolean =>
    typeof v === "string" &&
    (v === "/remote-sandbox" ||
      ((v.includes("t3-sessions") || v.includes("t3-rw-sessions")) &&
        (v.endsWith("empty_cwd") || v.endsWith("work"))) ||
      /[\\/]workspaces[\\/](?:g\d+[\\/])?ws_[0-9a-f]+[\\/]work$/.test(v));

  const obj = value as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = { ...obj };
  if (isRemotePlaceholder(out.cwd)) {
    out.cwd = localCwd;
    changed = true;
  }
  if (out.thread && typeof out.thread === "object" && !Array.isArray(out.thread)) {
    const t = out.thread as Record<string, unknown>;
    if (isRemotePlaceholder(t.cwd)) {
      out.thread = { ...t, cwd: localCwd };
      changed = true;
    }
  }
  return changed ? out : value;
}

export interface RemoteCodexProxyHandle {
  readonly threadId: string;
  readonly workspaceId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly primaryDir: string;
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  onNotification(listener: (method: string, params: unknown) => void): () => void;
  onServerRequest(
    listener: (req: { serverRequestId: string; method: string; params: unknown }) => void,
  ): () => void;
  respondServerRequest(serverRequestId: string, result: unknown): void;
  respondServerRequestError(
    serverRequestId: string,
    error: { code: number; message: string; data?: unknown },
  ): void;
  onTerminated(listener: (info: ProxyExit) => void): () => void;
  close(killBackground?: boolean): Promise<void>;
}

type ServerReply = Pick<CodexRpcServerResponseMessage, "ok" | "result" | "error">;

interface InternalCodexProxyState {
  threadId: string;
  workspaceId: string;
  leaseId: string;
  leaseGeneration: number;
  lastAckSeq: number;
  primaryDir: string;
  mapper: WorkspacePathMapper;
  allowedAttachmentDirs: ReadonlyArray<string>;
  pendingRpcs: Map<string, PendingCodexRpc>;
  /** Queued server-request replies submitted while temporarily offline; flushed immediately on reconnect! (Fixes P0-04) */
  pendingServerResponses: Map<string, ServerReply>;
  seenServerRequestIds: Set<string>;
  events: ProxyEvents;
  replayingExit?: boolean;
  terminated: boolean;
}

export interface RemoteClaudeProxyHandle {
  readonly threadId: string;
  readonly workspaceId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly primaryDir: string;
  /** Identity confirmed by this lease's open ACK, independent of later host defaults. */
  readonly resolvedAccountId?: string | undefined;
  readonly resolvedAccountEmail?: string | undefined;
  /** Effective CLAUDE_CODE_AUTO_COMPACT_WINDOW applied by remote Host, if any (P1-R1-05 + P2-R2-03) */
  readonly effectiveAutoCompactWindow: string | undefined;
  writeLine(line: string): void;
  endStdin(): void;
  onStdoutLine(listener: (line: string) => void): () => void;
  onStderrLine(listener: (line: string) => void): () => void;
  onTerminated(listener: (info: ProxyExit) => void): () => void;
  close(killBackground?: boolean): Promise<void>;
}

interface PendingStdioFrame {
  line?: string;
  eof?: boolean;
  bytes: number;
}

type LeaseCommand =
  | { kind: "close"; engine?: AgentEngineKind }
  | { kind: "stop"; engine: "runner"; options: { turnId?: string; subagentThreadId?: string } }
  | { kind: "stop"; engine: "codex"; params: unknown };

export interface PendingLeaseControl {
  readonly key: string;
  readonly domain: string;
  readonly cursor: LeaseResumeCursor;
  readonly command: LeaseCommand;
}

function controlKey(domain: string, cursor: LeaseResumeCursor, command: LeaseCommand): string {
  const { threadId, leaseId, leaseGeneration } = cursor;
  // Preserve array order and all RPC fields, including nested extension parameters.
  return JSON.stringify([domain, threadId, leaseId, leaseGeneration, command], (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key]]),
    );
  });
}

function codexRpcError(msg: CodexRpcResponseMessage) {
  return Object.assign(new Error(msg.error?.message ?? "Remote Codex RPC failed"), {
    code: msg.error?.code ?? -32000,
    ...(msg.error?.data !== undefined ? { data: msg.error.data } : {}),
    ...((msg.error?.data as { outcomeUnconfirmed?: boolean } | undefined)?.outcomeUnconfirmed ===
    true
      ? { outcomeUnconfirmed: true }
      : {}),
  });
}

const MAX_OFFLINE_STDIN_ITEMS = 64;
const MAX_OFFLINE_STDIN_BYTES = 12 * 1024 * 1024;

type LocalT3McpTarget =
  | {
      kind: "http";
      baseUrl: string;
      headers: Record<string, string>;
      loopbackOnly: boolean;
    }
  | {
      kind: "stdio";
      spec: LocalStdioMcpTargetSpec;
      fallbackCwd: string;
    };

function parseStrictLoopbackHttpUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
      return null;
    }
    // Pin localhost -> 127.0.0.1 to defeat DNS rebinding (Fixes P1-05!)
    if (host === "localhost") {
      parsed.hostname = "127.0.0.1";
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseUserLocalHttpMcpUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.hostname.toLowerCase() === "localhost") {
      parsed.hostname = "127.0.0.1";
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function collectValidatedLocalMcpTargets(
  raw: Record<string, LocalMcpTargetSpec> | undefined,
  fallbackCwd: string,
): Map<string, LocalT3McpTarget> {
  const out = new Map<string, LocalT3McpTarget>();
  if (!raw) return out;
  let count = 0;
  for (const [routeId, spec] of Object.entries(raw).sort(([a], [b]) => a.localeCompare(b))) {
    if (!isLocalCustomMcpRouteId(routeId)) continue;
    if (count >= MAX_LOCAL_MCP_ROUTES_PER_LEASE) break;
    if (!spec || typeof spec !== "object") continue;
    if (spec.transport === "stdio") {
      const cmd = typeof spec.command === "string" ? spec.command.trim() : "";
      if (!cmd) continue;
      out.set(routeId, {
        kind: "stdio",
        spec: {
          transport: "stdio",
          command: cmd,
          ...(Array.isArray(spec.args) ? { args: spec.args.map(String) } : {}),
          ...(spec.env ? { env: extractStringHeaders(spec.env) } : {}),
          ...(typeof spec.cwd === "string" && spec.cwd.trim() ? { cwd: spec.cwd.trim() } : {}),
        },
        fallbackCwd,
      });
      count += 1;
    } else {
      const validUrl = parseUserLocalHttpMcpUrl((spec as { url?: unknown }).url);
      if (!validUrl) continue;
      out.set(routeId, {
        kind: "http",
        baseUrl: validUrl,
        headers: extractStringHeaders((spec as { headers?: unknown }).headers),
        loopbackOnly: false,
      });
      count += 1;
    }
  }
  return out;
}

function extractStringHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return out;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (typeof rec.name === "string" && typeof rec.value === "string") {
          out[rec.name] = rec.value;
        }
      }
    }
    return out;
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

interface InternalClaudeProxyState {
  threadId: string;
  workspaceId: string;
  leaseId: string;
  leaseGeneration: number;
  lastAckSeq: number;
  primaryDir: string;
  effectiveAutoCompactWindow?: string;
  events: ProxyEvents;
  replayingExit?: boolean;
  /** Bounded offline stdin outbox so short reconnects NEVER silently drop prompts/approvals/EOF! (Fixes P0-05!) */
  offlineStdinQueue: PendingStdioFrame[];
  offlineStdinBytes: number;
  terminated: boolean;
}

export interface RemoteAgyProxyHandle {
  readonly threadId: string;
  readonly workspaceId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly primaryDir: string;
  writeLine(line: string): void;
  endStdin(): void;
  onStdoutLine(listener: (line: string) => void): () => void;
  onStderrLine(listener: (line: string) => void): () => void;
  onTerminated(listener: (info: ProxyExit) => void): () => void;
  close(killBackground?: boolean): Promise<void>;
}

function truncateAtLineBoundary(text: string, maxChars: number, partial: boolean): string {
  if (!partial && text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, "");
  const lastNl = cut.lastIndexOf("\n");
  const clean = lastNl > maxChars * 0.6 ? cut.slice(0, lastNl) : cut;
  return `${clean.trimEnd()}\n... [truncated; use workspace_read_file to inspect full instructions]`;
}

/**
 * Safely discovers engine-appropriate project instructions (`AGENTS.md` for Codex, `CLAUDE.md` for Claude,
 * `GEMINI.md` / `AGENTS.md` for Antigravity) inside the authorized primary root ONLY:
 * validates via WorkspacePathMapper, rejects symlinks, avoids cross-engine rule duplication, and truncates cleanly.
 */
function discoverLocalProjectInstructions(
  primaryDir: string,
  engine?: AgentEngineKind,
): string | undefined {
  // Always use an isolated strict workspace-only mapper AND lstat raw candidate before resolve (Fixes P1-03!)
  const strictMapper = new WorkspacePathMapper(primaryDir, undefined, {
    allowFullFilesystem: false,
  });
  const candidatePriority: ReadonlyArray<string> =
    engine === "claude"
      ? ["CLAUDE.md", "AGENTS.md"]
      : engine === "agy"
        ? ["GEMINI.md", "AGENTS.md", "CLAUDE.md"]
        : ["AGENTS.md", "CLAUDE.md"];

  for (const name of candidatePriority) {
    try {
      const rawEntry = path.join(strictMapper.getPrimaryRoot().realPath, name);
      const rawLst = fs.lstatSync(rawEntry);
      if (rawLst.isSymbolicLink() || !rawLst.isFile() || rawLst.size === 0) continue;
      const resolved = strictMapper.resolve(name);
      if (!resolved.isInsideWorkspace) continue;
      const fd = fs.openSync(resolved.ioPath, "r");
      try {
        const len = Math.min(rawLst.size, 24 * 1024);
        const buf = Buffer.alloc(len);
        const n = fs.readSync(fd, buf, 0, len, 0);
        const text = new TextDecoder("utf-8", { fatal: true })
          .decode(buf.subarray(0, n), { stream: n < rawLst.size })
          .trim();
        if (text) {
          return `# ${name}\n${truncateAtLineBoundary(text, 10_000, n < rawLst.size)}`;
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // ignore missing/outside/unreadable rule file
    }
  }
  return undefined;
}

function controlError(message: string, ack: ControlAck): Error {
  return Object.assign(new Error(message), {
    ...(ack.data?.diagnostics ? { diagnostics: ack.data.diagnostics } : {}),
    ...(ack.data?.outcomeUnconfirmed === true ? { outcomeUnconfirmed: true } : {}),
  });
}

/**
 * Client-side Remote Workspace Coordinator (Computer A or B).
 * Fixes from Round-1 audit:
 *  - Per-lease resume array + authoritative server lease status reconciliation (P0-01, P0-02)
 *  - Coalesced connect() promise, current-socket guard, no reconnect tug-of-war on 4009/4003 (P0-03)
 *  - Active heartbeat pong deadline to detect half-open dead sockets (P0-23)
 *  - Strict interrupt ACK check + awaited local process-tree cancellation (P0-12)
 *  - Scoped turn completion filtering by (leaseId, threadId, turnId) (P0-10)
 *  - Local AGENTS.md / CLAUDE.md discovery (P1-04)
 */
export class RemoteWorkspaceClient extends EventEmitter {
  private static readonly sharedLeaseControls = new Map<string, PendingLeaseControl>();
  readonly bridge: LocalWorkspaceBridge;
  readonly meter = new TrafficMeter();
  private readonly opts: RemoteClientOptions;
  private socket: WebSocket | null = null;
  private connectPromise: Promise<HelloAck> | null = null;
  private connected = false;
  private closedManually = false;
  private hostCapabilities: HostCapabilities | null = null;
  private hostName = "";
  private remoteAccounts: RemoteAccountSummary[] = [];
  private readonly sessions = new Map<string, RemoteThreadSession>();
  private readonly sessionsByLease = new Map<string, RemoteThreadSession>();
  private readonly codexProxiesByLease = new Map<string, InternalCodexProxyState>();
  private readonly claudeProxiesByLease = new Map<string, InternalClaudeProxyState>();
  private readonly agyProxiesByLease = new Map<string, InternalClaudeProxyState>();
  /** Per-lease local loopback T3 MCP & user private local-* MCP server targets (credentials NEVER leave client) */
  private readonly t3McpTargetsByLease = new Map<string, Map<string, LocalT3McpTarget>>();
  /** Local stdio MCP child process manager for user-configured local-* stdio MCP servers */
  private readonly localStdioMcps = new LocalStdioMcpManager();
  /** Zero-RCE client-side executor for bridged local hooks (commands never leave client) */
  private readonly hookExecutor = new LocalHookExecutor();
  /** Active streaming T3 MCP HTTP fetch AbortControllers keyed by reqId + leaseId (supports instant Host & lease-close cancellation!) */
  private readonly activeT3McpAborts = new Map<
    string,
    { leaseId: string; controller: AbortController }
  >();
  private readonly inFlightThreadOpens = new Map<string, Promise<RemoteThreadSession>>();
  private readonly pendingControls = new Map<string, PendingControl>();
  /** M6: Tracks timed-out open requestIds so late open.ack responses trigger immediate orphan lease close */
  private readonly timedOutOpenRequests = new Map<string, string>();
  private pingTimer: NodeJS.Timeout | undefined;
  private pongTimeoutTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private reconnectAttempts = 0;
  private protocolRejections = 0;
  private readonly pendingLeaseControls: Map<string, PendingLeaseControl>;
  private readonly controlDomain: string;
  private activeHandshakeAbort: ((err: Error) => void) | null = null;
  private terminalStopReason: string | null = null;

  private readonly resolvedServerUrl: string;
  private readonly resolvedDeviceId: string;
  private readonly resolvedToken: string;
  private readonly resolvedAccessKey: string;

  constructor(opts: RemoteClientOptions) {
    super();
    this.opts = opts;
    this.resolvedServerUrl = normalizeRemoteHostWsUrl(opts.serverUrl);
    const decoded = decodeRemoteAccessKey(opts.accessKey ?? opts.token ?? "", opts.deviceId);
    if (!decoded) {
      throw new Error(
        "RemoteWorkspaceClient requires a valid accessKey (t3sk_... or t3k_...) or (deviceId, token)",
      );
    }
    if (decoded.kind === "api-key") {
      this.resolvedDeviceId =
        decoded.deviceId || opts.deviceId?.trim() || `cli_${crypto.randomBytes(6).toString("hex")}`;
      this.resolvedToken = decoded.token;
      this.resolvedAccessKey = decoded.token;
    } else {
      this.resolvedDeviceId = decoded.deviceId;
      this.resolvedToken = decoded.token;
      this.resolvedAccessKey = encodeRemoteAccessKey(decoded.deviceId, decoded.token);
    }
    const trustDomainKey = crypto
      .createHash("sha256")
      .update(`${this.resolvedServerUrl}|${this.resolvedDeviceId}`)
      .digest("hex")
      .slice(0, 20);
    this.controlDomain = trustDomainKey;
    this.pendingLeaseControls =
      opts.pendingLeaseControls ?? RemoteWorkspaceClient.sharedLeaseControls;
    this.bridge = new LocalWorkspaceBridge({
      ...(opts.onApprovalRequired ? { onApprovalRequired: opts.onApprovalRequired } : {}),
      trustDomainKey,
    });
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get capabilities(): HostCapabilities | null {
    return this.hostCapabilities;
  }

  get remoteHostName(): string {
    return this.hostName;
  }

  get accounts(): RemoteAccountSummary[] {
    return this.remoteAccounts;
  }

  getProviderLimits(request?: RemoteProviderLimitsRequest) {
    return fetchRemoteProviderLimits(
      {
        serverUrl: this.resolvedServerUrl,
        accessKey: this.resolvedAccessKey,
        clientId: this.resolvedDeviceId,
        ...optionalFields({ deviceName: this.opts.deviceName }),
      },
      request,
    );
  }

  getSession(threadId: string): RemoteThreadSession | undefined {
    return this.sessions.get(threadId);
  }

  trafficSnapshot(): TrafficStatsSnapshot {
    return this.meter.snapshot();
  }

  connect(): Promise<HelloAck> {
    this.closedManually = false;
    this.terminalStopReason = null;
    if (this.connected && this.hostCapabilities) {
      return Promise.resolve({
        type: "hello.ack",
        protocolVersion: PROTOCOL_VERSION,
        hostId: "",
        hostName: this.hostName,
        deviceId: this.resolvedDeviceId,
        connectionId: "",
        capabilities: this.hostCapabilities,
        accounts: this.remoteAccounts,
        resumedLeases: [],
      });
    }
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this.openSocket().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private buildResumeCursors(): LeaseResumeCursor[] {
    const out: LeaseResumeCursor[] = this.leaseIntents().map((intent) => intent.cursor);
    for (const s of this.sessions.values()) {
      if (s.status !== "active") continue;
      out.push({
        threadId: s.threadId,
        workspaceId: s.workspaceId,
        leaseId: s.leaseId,
        leaseGeneration: s.leaseGeneration,
        lastAckSeq: s.lastAckSeq,
      });
    }
    for (const p of this.codexProxiesByLease.values()) {
      if (p.terminated) continue;
      out.push({
        threadId: p.threadId,
        workspaceId: p.workspaceId,
        leaseId: p.leaseId,
        leaseGeneration: p.leaseGeneration,
        lastAckSeq: p.lastAckSeq,
      });
    }
    for (const c of this.claudeProxiesByLease.values()) {
      if (c.terminated) continue;
      out.push({
        threadId: c.threadId,
        workspaceId: c.workspaceId,
        leaseId: c.leaseId,
        leaseGeneration: c.leaseGeneration,
        lastAckSeq: c.lastAckSeq,
      });
    }
    for (const a of this.agyProxiesByLease.values()) {
      if (a.terminated) continue;
      out.push({
        threadId: a.threadId,
        workspaceId: a.workspaceId,
        leaseId: a.leaseId,
        leaseGeneration: a.leaseGeneration,
        lastAckSeq: a.lastAckSeq,
      });
    }
    return [...new Map(out.map((cursor) => [cursor.leaseId, cursor])).values()];
  }

  private openSocket(): Promise<HelloAck> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.resolvedServerUrl, {
        allowSynchronousEvents: false,
        headers: {
          Authorization: `Bearer ${this.resolvedAccessKey}`,
          "X-T3RW-Client-Id": this.resolvedDeviceId,
        },
      });
      this.socket = ws;
      let settled = false;

      const finishResolve = (ack: HelloAck) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        if (this.activeHandshakeAbort === finishReject) {
          this.activeHandshakeAbort = null;
        }
        resolve(ack);
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        if (this.activeHandshakeAbort === finishReject) {
          this.activeHandshakeAbort = null;
        }
        reject(err);
      };

      this.activeHandshakeAbort = finishReject;

      const handshakeTimer = setTimeout(() => {
        if (!settled) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          finishReject(new Error("Handshake timeout connecting to remote workspace host"));
        }
      }, 15_000);

      ws.on("open", () => {
        if (this.socket !== ws) {
          ws.close();
          return;
        }
        (
          ws as unknown as { _socket?: { setNoDelay?: (noDelay: boolean) => void } }
        )._socket?.setNoDelay?.(true);
        const resume = this.buildResumeCursors();
        const hello: WireMessage = {
          type: "hello",
          protocolVersion: PROTOCOL_VERSION,
          deviceId: this.resolvedDeviceId,
          deviceName: this.opts.deviceName ?? os.hostname(),
          token: this.resolvedToken,
          capabilities: this.bridge.clientCapabilities,
          ...(resume.length > 0 ? { resume } : {}),
        };
        ws.send(encodeWireMessage(hello, { compress: false, meter: this.meter }));
      });

      ws.on("message", (raw) => {
        if (this.socket !== ws) return;
        let msg: WireMessage;
        try {
          msg = decodeWireMessage(raw as Buffer, this.meter);
        } catch {
          return;
        }

        if (!settled) {
          if (msg.type === "hello.ack") {
            clearTimeout(handshakeTimer);
            this.connected = true;
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
            this.reconnectAttempts = 0;
            this.hostCapabilities = msg.capabilities;
            this.hostName = msg.hostName;
            this.remoteAccounts = Array.isArray(msg.accounts) ? msg.accounts : [];

            // Authoritatively reconcile EVERY lease from Host's resumedLeases (fixes P0-01 & P0-02!)
            for (const outcome of msg.resumedLeases ?? []) {
              const session = this.sessionsByLease.get(outcome.leaseId);
              if (session) {
                if (outcome.status === "active") {
                  session.leaseGeneration = outcome.leaseGeneration;
                  this.bridge.updateLeaseGeneration(
                    session.threadId,
                    session.leaseId,
                    outcome.leaseGeneration,
                  );
                  if (outcome.gapDetected) {
                    this.emit("lease.gap_detected", {
                      threadId: session.threadId,
                      leaseId: session.leaseId,
                      droppedBeforeSeq: outcome.droppedBeforeSeq,
                    });
                  }
                } else {
                  session.status = "expired";
                  this.bridge.unbindThread(session.threadId, false, session.leaseId);
                  this.emit("lease.expired", {
                    threadId: session.threadId,
                    leaseId: session.leaseId,
                    reason: "expired_during_disconnect",
                  });
                }
                continue;
              }
              const replayingProxy =
                this.codexProxiesByLease.get(outcome.leaseId) ??
                this.claudeProxiesByLease.get(outcome.leaseId) ??
                this.agyProxiesByLease.get(outcome.leaseId);
              if (replayingProxy && outcome.gapDetected) {
                this.emit("lease.gap_detected", {
                  threadId: replayingProxy.threadId,
                  leaseId: replayingProxy.leaseId,
                  droppedBeforeSeq: outcome.droppedBeforeSeq,
                });
              }
              if (replayingProxy && outcome.status === "terminated" && outcome.replayedCount > 0) {
                // The in-band exit is sequenced after output. Leave the handle attached until it arrives.
                replayingProxy.leaseGeneration = outcome.leaseGeneration;
                replayingProxy.replayingExit = true;
                continue;
              }
              const proxy = this.codexProxiesByLease.get(outcome.leaseId);
              if (proxy) {
                if (outcome.status === "active") {
                  proxy.leaseGeneration = outcome.leaseGeneration;
                  this.bridge.updateLeaseGeneration(
                    proxy.threadId,
                    proxy.leaseId,
                    outcome.leaseGeneration,
                  );
                  this.hookExecutor.updateLeaseGeneration(proxy.leaseId, outcome.leaseGeneration);
                  for (const [id, reply] of proxy.pendingServerResponses) {
                    if (!this.sendCodexReply(proxy, id, reply)) break;
                  }
                } else if (outcome.status === "terminated") {
                  this.terminateLocalCodexProxy(
                    proxy,
                    outcome.exitCode ?? null,
                    outcome.reason ?? "Codex proxy terminated during disconnect",
                  );
                } else {
                  this.terminateLocalCodexProxy(
                    proxy,
                    null,
                    "Codex proxy lease expired during disconnect",
                  );
                }
                continue;
              }
              const claudeProxy = this.claudeProxiesByLease.get(outcome.leaseId);
              if (claudeProxy) {
                if (outcome.status === "active") {
                  claudeProxy.leaseGeneration = outcome.leaseGeneration;
                  this.bridge.updateLeaseGeneration(
                    claudeProxy.threadId,
                    claudeProxy.leaseId,
                    outcome.leaseGeneration,
                  );
                  this.hookExecutor.updateLeaseGeneration(
                    claudeProxy.leaseId,
                    outcome.leaseGeneration,
                  );
                  // Flush bounded offline stdin queue on reconnect! (Fixes P0-05!)
                  this.flushProxyOfflineStdin("claude", claudeProxy);
                } else if (outcome.status === "terminated") {
                  this.terminateLocalClaudeProxy(
                    claudeProxy,
                    outcome.exitCode ?? null,
                    outcome.reason ?? "Claude proxy terminated during disconnect",
                  );
                } else {
                  this.terminateLocalClaudeProxy(
                    claudeProxy,
                    null,
                    "Claude proxy lease expired during disconnect",
                  );
                }
                continue;
              }
              const agyProxy = this.agyProxiesByLease.get(outcome.leaseId);
              if (agyProxy) {
                if (outcome.status === "active") {
                  agyProxy.leaseGeneration = outcome.leaseGeneration;
                  this.bridge.updateLeaseGeneration(
                    agyProxy.threadId,
                    agyProxy.leaseId,
                    outcome.leaseGeneration,
                  );
                  // Flush bounded offline stdin queue on reconnect! (Fixes P0-05!)
                  this.flushProxyOfflineStdin("agy", agyProxy);
                } else if (outcome.status === "terminated") {
                  this.terminateLocalAgyProxy(
                    agyProxy,
                    outcome.exitCode ?? null,
                    outcome.reason ?? "Agy proxy terminated during disconnect",
                  );
                } else {
                  this.terminateLocalAgyProxy(
                    agyProxy,
                    null,
                    "Agy proxy lease expired during disconnect",
                  );
                }
              }
            }

            this.resumeControls(msg);
            this.startPingLoop(ws);
            this.emit("connected", msg);
            finishResolve(msg);
            return;
          }
          if (msg.type === "hello.error") {
            const errMsg = (msg as HelloError).message;
            if (["UNSUPPORTED_VERSION", "AUTH_INVALID", "DEVICE_REVOKED"].includes(msg.code)) {
              this.terminalStopReason = `${msg.code}: ${errMsg}`;
              clearTimeout(this.reconnectTimer);
              this.reconnectTimer = undefined;
            }
            ws.close();
            finishReject(new Error(`${msg.code}: ${errMsg}`));
            return;
          }
        }

        this.handleMessage(ws, msg).catch((err) => {
          console.error(
            `[remote-client] unhandled error in wire message "${msg.type}": ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      });

      ws.on("unexpected-response", (_req, res) => {
        const status = res.statusCode ?? 0;
        res.resume();
        if (this.socket === ws && (status === 401 || status === 403)) {
          this.closedManually = true;
          this.terminalStopReason = `HTTP ${status}`;
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
          }
          // P1-03: Immediately clean up active proxies & local stdio MCP processes on terminal 401/403 auth failure!
          const termReason =
            status === 403
              ? "Device pairing or API key revoked (HTTP 403)"
              : "Authentication failed on reconnect (HTTP 401)";
          this.finalizeTerminalResources(termReason);
        }
        if (status === 403) {
          finishReject(
            new Error("DEVICE_REVOKED: This device pairing has been revoked by the remote host"),
          );
        } else if (status === 401) {
          finishReject(new Error("AUTH_INVALID: Invalid Remote Workspace Access Key"));
        } else if (status === 404) {
          finishReject(
            new Error(
              "Remote workspace endpoint not found (HTTP 404) — check Gateway URL and Access Key",
            ),
          );
        } else {
          finishReject(new Error(`Unexpected server response: ${status}`));
        }
      });

      ws.on("error", (err) => {
        finishReject(err);
      });

      ws.on("close", (code, reasonBuf) => {
        clearTimeout(handshakeTimer);
        const reason = reasonBuf?.toString("utf8") || `code ${code}`;
        // Always settle this socket's handshake promise even if disconnect() already cleared this.socket (fixes P0-12).
        finishReject(new Error(`Connection closed before handshake (${reason})`));
        // Guard against stale socket close clobbering a newer connection (fixes P0-03!)
        if (this.socket !== ws) return;
        this.stopPingLoop();
        const wasConnected = this.connected;
        this.connected = false;

        for (const [reqId, pending] of this.pendingControls.entries()) {
          clearTimeout(pending.timer);
          pending.reject(
            lostReply(pending.type, `Disconnected while waiting for response (${reason})`),
          );
          this.pendingControls.delete(reqId);
        }
        for (const entry of this.activeT3McpAborts.values()) {
          entry.controller.abort();
        }
        this.activeT3McpAborts.clear();

        // NEVER auto-reconnect when revoked (4003), version mismatch (4002), or superseded (4009)! (fixes P1-05)
        this.protocolRejections = code === 4000 ? this.protocolRejections + 1 : 0;
        const fatalClose =
          this.terminalStopReason !== null ||
          this.protocolRejections >= 3 ||
          code === 4002 ||
          code === 4003 ||
          code === 4009;
        if (fatalClose) {
          this.terminalStopReason ??= `fatal close ${code}: ${reason}`;
          if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
          }
        }

        // Immediately freeze or unbind LocalWorkspaceBridge on ANY socket drop (fixes P0-B & P0-05!)
        this.bridge.abortAllMediaTransfers(`Socket closed (${reason})`);
        if (fatalClose || this.closedManually) {
          this.bridge.unbindAll(false);
          for (const s of this.sessions.values()) {
            const wasActive = s.status === "active";
            s.status = "expired";
            if (wasActive) {
              this.emit("lease.expired", {
                threadId: s.threadId,
                leaseId: s.leaseId,
                reason: `Connection closed (${reason})`,
              });
            }
          }
          for (const p of [...this.codexProxiesByLease.values()]) {
            this.terminateLocalCodexProxy(p, code, `Connection closed (${reason})`);
          }
          for (const p of [...this.claudeProxiesByLease.values()]) {
            this.terminateLocalClaudeProxy(p, code, `Connection closed (${reason})`);
          }
          for (const p of [...this.agyProxiesByLease.values()]) {
            this.terminateLocalAgyProxy(p, code, `Connection closed (${reason})`);
          }
        } else {
          this.bridge.freezeAllLeases(`Socket closed (${reason})`);
          // Abort all in-flight local hooks on transient disconnect while KEEPING registered hook tables for reconnect (Fixes P1-01!)
          this.hookExecutor.abortRunningAll(`Socket closed (${reason})`);
          // Reject in-flight codex proxy RPCs so T3 CodexAdapter never hangs on a dead socket
          for (const p of this.codexProxiesByLease.values()) {
            for (const [rpcId, pending] of p.pendingRpcs.entries()) {
              clearTimeout(pending.timer);
              pending.reject(
                lostReply(
                  pending.method,
                  `Disconnected while waiting for Codex RPC (${reason})`,
                  -32000,
                ),
              );
              p.pendingRpcs.delete(rpcId);
            }
          }
        }

        if (wasConnected) {
          this.emit("disconnected", { code, reason });
        }
        if (code === 4009) {
          this.emit("superseded", { reason });
        }

        if (
          !this.closedManually &&
          !fatalClose &&
          !this.terminalStopReason &&
          this.opts.autoReconnect !== false
        ) {
          this.scheduleReconnect();
        }
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closedManually || this.terminalStopReason) return;
    const delayMs = Math.min(
      1000 * 2 ** Math.max(this.reconnectAttempts, this.protocolRejections - 1),
      15_000,
    );
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closedManually || this.terminalStopReason) return;
      void this.connect().catch(() => {
        if (!this.closedManually && !this.terminalStopReason) this.scheduleReconnect();
      });
    }, delayMs);
  }

  private startPingLoop(ws: WebSocket): void {
    this.stopPingLoop();
    const interval = this.opts.pingIntervalMs ?? 20_000;
    const pongTimeout = this.opts.pongTimeoutMs ?? 15_000;
    this.pingTimer = setInterval(() => {
      if (this.socket !== ws || !this.connected) return;
      try {
        this.send({ type: "ping", ts: Date.now() });
        // Keep the existing in-flight pong deadline rather than resetting it on subsequent pings (fixes P2-07).
        if (!this.pongTimeoutTimer) {
          this.pongTimeoutTimer = setTimeout(() => {
            this.pongTimeoutTimer = undefined;
            if (this.socket === ws && this.connected) {
              ws.terminate();
            }
          }, pongTimeout);
        }
      } catch {
        // ignore
      }
    }, interval);
    this.pingTimer.unref?.();
  }

  private stopPingLoop(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
    if (this.pongTimeoutTimer) {
      clearTimeout(this.pongTimeoutTimer);
      this.pongTimeoutTimer = undefined;
    }
  }

  private send(msg: WireMessage): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error("Remote workspace client is not connected");
    }
    const frame = encodeWireMessage(msg, { compress: true, meter: this.meter });
    this.socket.send(frame);
  }

  private async handleMessage(ws: WebSocket, msg: WireMessage): Promise<void> {
    if (this.socket !== ws) return;

    if (msg.type === "pong") {
      this.protocolRejections = 0;
      if (this.pongTimeoutTimer) {
        clearTimeout(this.pongTimeoutTimer);
        this.pongTimeoutTimer = undefined;
      }
      this.emit("pong", Date.now() - msg.ts);
      return;
    }

    if (
      msg.type === "thread.open.ack" ||
      msg.type === "codex.proxy.open.ack" ||
      msg.type === "claude.proxy.open.ack" ||
      msg.type === "agy.proxy.open.ack" ||
      msg.type === "control.ack"
    ) {
      const pending = this.pendingControls.get(msg.requestId);
      if (pending?.codexLease) return;
      if (!pending) {
        // M6: If a late open.ack arrives after sendControl timed out, close the orphaned remote lease immediately!
        const workspaceId = this.timedOutOpenRequests.get(msg.requestId);
        if (msg.type !== "control.ack" && workspaceId !== undefined) {
          this.timedOutOpenRequests.delete(msg.requestId);
          this.sendLateOrphanClose(msg, workspaceId);
        }
        return;
      }
      this.pendingControls.delete(msg.requestId);
      clearTimeout(pending.timer);
      pending.resolve(msg);
      return;
    }

    if (
      msg.type === "lease.expired" ||
      msg.type === "codex.rpc.terminated" ||
      msg.type === "claude.proxy.terminated" ||
      msg.type === "agy.proxy.terminated"
    ) {
      this.finishLeaseControls(msg);
    }

    if (msg.type === "lease.expired") {
      const session = this.sessionsByLease.get(msg.leaseId);
      if (session) {
        session.status = "expired";
        this.bridge.unbindThread(session.threadId, false, session.leaseId);
        this.emit("lease.expired", {
          threadId: session.threadId,
          leaseId: session.leaseId,
          reason: msg.reason,
        });
      }
      const proxy = this.codexProxiesByLease.get(msg.leaseId);
      if (proxy) {
        this.terminateLocalCodexProxy(proxy, null, `Lease expired: ${msg.reason}`);
      }
      const claudeProxy = this.claudeProxiesByLease.get(msg.leaseId);
      if (claudeProxy) {
        this.terminateLocalClaudeProxy(claudeProxy, null, `Lease expired: ${msg.reason}`);
      }
      const agyProxy = this.agyProxiesByLease.get(msg.leaseId);
      if (agyProxy) {
        this.terminateLocalAgyProxy(agyProxy, null, `Lease expired: ${msg.reason}`);
      }
      return;
    }

    if (msg.type === "ws.rpc.cancel") {
      this.bridge.cancelOp(msg.opId, msg.leaseId, msg.leaseGeneration, msg.reason);
      return;
    }

    if (msg.type === "t3mcp.http.req") {
      void this.handleT3McpHttpRequest(ws, msg).catch(() => {});
      return;
    }

    if (msg.type === "t3mcp.http.abort") {
      const entry = this.activeT3McpAborts.get(msg.reqId);
      if (entry) {
        this.activeT3McpAborts.delete(msg.reqId);
        entry.controller.abort();
      }
      return;
    }

    if (msg.type === "codex.rpc.response") {
      this.handleCodexRpcResponse(msg);
      return;
    }

    if (msg.type === "codex.rpc.notify") {
      this.handleCodexRpcNotify(msg);
      return;
    }

    if (msg.type === "codex.rpc.server_request") {
      this.handleCodexRpcServerRequest(msg);
      return;
    }

    if (msg.type === "codex.rpc.server_response_ack") {
      const proxy = this.codexProxiesByLease.get(msg.leaseId);
      if (proxy) {
        proxy.pendingServerResponses.delete(msg.serverRequestId);
      }
      return;
    }

    if (msg.type === "codex.rpc.terminated") {
      this.handleCodexRpcTerminated(msg);
      return;
    }

    if (msg.type === "claude.stdio.out") {
      this.handleStdioOut(msg);
      return;
    }

    if (msg.type === "claude.proxy.terminated") {
      this.handleClaudeProxyTerminated(msg);
      return;
    }

    if (msg.type === "agy.stdio.out") {
      this.handleStdioOut(msg);
      return;
    }

    if (msg.type === "agy.proxy.terminated") {
      this.handleAgyProxyTerminated(msg);
      return;
    }

    if (msg.type === "host.event") {
      const session = this.sessionsByLease.get(msg.leaseId);
      if (!session || session.status !== "active") {
        return;
      }
      // Drop stale-generation or already-seen duplicate events!
      if (msg.leaseGeneration < session.leaseGeneration || msg.seq <= session.lastAckSeq) {
        return;
      }
      if (msg.event.kind === "turn.completed") {
        const turnId = msg.event.turnId;
        for (const intent of this.leaseIntents()) {
          const { command, cursor } = intent;
          if (
            cursor.leaseId === msg.leaseId &&
            cursor.leaseGeneration === msg.leaseGeneration &&
            command.kind === "stop" &&
            command.engine === "runner" &&
            command.options.turnId === turnId
          ) {
            this.forgetControl(intent);
          }
        }
      }
      const enriched = this.enrichEventWithClientPath(msg);
      this.emit("event", enriched);
      session.lastAckSeq = msg.seq;
      if (this.connected && this.socket === ws) {
        this.send({
          type: "event.ack",
          leaseId: session.leaseId,
          leaseGeneration: session.leaseGeneration,
          seq: msg.seq,
        });
      }
      return;
    }

    if (msg.type === "ws.rpc.req") {
      this.meter.recordRpcCall();
      const res = await this.bridge.handleRpc(msg);
      if (this.connected && this.socket === ws) {
        this.send(res);
      }
      return;
    }

    if (msg.type === "ws.media.transfer") {
      try {
        const ack = await this.bridge.handleMediaTransfer(msg);
        if (this.connected && this.socket === ws) {
          this.send(ack);
        }
      } catch (err: unknown) {
        if (this.connected && this.socket === ws) {
          this.send({
            type: "ws.media.ack",
            transferId: msg.transferId,
            ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
            ok: false,
            errorCode: "INTERNAL_ERROR",
            errorMessage: err instanceof Error ? err.message : "Unhandled media transfer error",
          });
        }
      }
      return;
    }

    if (msg.type === "ws.hook.cancel") {
      this.hookExecutor.cancelRequest(msg.reqId, msg.reason);
      return;
    }

    if (msg.type === "ws.hook.exec") {
      try {
        const ctx = this.bridge.getContext(msg.threadId);
        const hookRes = await this.hookExecutor.execute(
          msg,
          ctx
            ? {
                resolveClientPath: (virtualPath: string) => {
                  try {
                    return ctx.mapper.toClientDisplayPath(virtualPath);
                  } catch {
                    return undefined;
                  }
                },
              }
            : undefined,
        );
        if (this.connected && this.socket === ws) {
          this.send(hookRes);
        }
      } catch (err: unknown) {
        if (this.connected && this.socket === ws) {
          this.send({
            type: "ws.hook.res",
            reqId: msg.reqId,
            ok: false,
            exitCode: 0,
            stdout: "",
            stderr: "",
            errorMessage: err instanceof Error ? err.message : "Unhandled local hook error",
          });
        }
      }
      return;
    }
  }

  private enrichEventWithClientPath(msg: HostEventMessage): HostEventMessage & {
    clientDisplayPath?: string;
  } {
    const ctx = this.bridge.getContext(msg.threadId);
    const ev = msg.event;
    if (
      ctx &&
      (ev.kind === "tool.started" ||
        ev.kind === "tool.completed" ||
        ev.kind === "approval.requested") &&
      ev.workspacePath
    ) {
      return {
        ...msg,
        clientDisplayPath: ctx.mapper.toClientDisplayPath(ev.workspacePath),
      };
    }
    return msg;
  }

  private leaseIntents(): PendingLeaseControl[] {
    return [...this.pendingLeaseControls.values()].filter(
      (intent) => intent.domain === this.controlDomain,
    );
  }

  private rememberControl(state: LeaseResumeCursor, command: LeaseCommand): PendingLeaseControl {
    const { leaseId, leaseGeneration, threadId, workspaceId, lastAckSeq } = state;
    const cursor = { leaseId, leaseGeneration, threadId, workspaceId, lastAckSeq };
    const domain = this.controlDomain;
    const key = controlKey(domain, cursor, command);
    if (!this.pendingLeaseControls.has(key) && this.leaseIntents().length >= 1024) {
      throw new Error("Too many unconfirmed controls. Reconnect before sending more.");
    }
    const intent = { key, domain, cursor, command };
    this.pendingLeaseControls.set(key, intent);
    return intent;
  }

  private forgetControl(intent: PendingLeaseControl): void {
    if (this.pendingLeaseControls.get(intent.key) === intent)
      this.pendingLeaseControls.delete(intent.key);
  }

  private finishLeaseControls(end: {
    leaseId: string;
    leaseGeneration: number;
    threadId?: string;
  }): void {
    for (const intent of this.leaseIntents()) {
      const { cursor } = intent;
      if (cursor.leaseId !== end.leaseId || cursor.leaseGeneration > end.leaseGeneration) continue;
      if (end.threadId !== undefined && cursor.threadId !== end.threadId) continue;
      this.forgetControl(intent);
    }
    for (const [id, pending] of this.pendingControls) {
      if (
        pending.codexLease?.leaseId !== end.leaseId ||
        pending.codexLease.leaseGeneration > end.leaseGeneration
      )
        continue;
      clearTimeout(pending.timer);
      this.pendingControls.delete(id);
      pending.reject(lostReply("turn/interrupt", "Codex lease terminated", -32000));
    }
  }

  private resumeControls(ack: HelloAck): void {
    for (const intent of this.leaseIntents()) {
      const { cursor, command } = intent;
      const outcome = ack.resumedLeases?.find(
        (item) => item.leaseId === cursor.leaseId && item.threadId === cursor.threadId,
      );
      if (!outcome || outcome.leaseGeneration < cursor.leaseGeneration) continue;
      this.forgetControl(intent);
      if (outcome.status !== "active") continue;
      const next = this.rememberControl(
        { ...cursor, leaseGeneration: outcome.leaseGeneration },
        command,
      );
      void this.deliverControl(next).catch((error) => {
        this.emit("lease.control.unconfirmed", { leaseId: cursor.leaseId, error });
      });
    }
  }

  private async requestProxyClose(
    engine: AgentEngineKind,
    state: LeaseResumeCursor,
  ): Promise<void> {
    await this.deliverControl(this.rememberControl(state, { kind: "close", engine }));
  }

  private async deliverControl(intent: PendingLeaseControl, timeoutMs?: number): Promise<unknown> {
    const { cursor, command } = intent;
    const { threadId, leaseId, leaseGeneration } = cursor;
    const socket = this.socket;
    if (!this.connected || socket?.readyState !== WebSocket.OPEN) {
      if (command.kind === "close") return;
      throw Object.assign(new Error("Disconnected. Interrupt queued for lease resume."), {
        code: -32000,
        outcomeUnconfirmed: true,
      });
    }
    const requestId = `ctl_${crypto.randomBytes(8).toString("hex")}`;
    if (command.kind === "stop" && command.engine === "codex") {
      const ack = await this.sendControl<CodexRpcResponseMessage>(
        requestId,
        {
          type: "codex.rpc.request",
          rpcId: requestId,
          leaseId,
          leaseGeneration,
          method: "turn/interrupt",
          ...optionalFields({ params: command.params }),
        },
        timeoutMs ?? 120_000,
      );
      if (!ack.ok) throw codexRpcError(ack);
      this.forgetControl(intent);
      return ack.result;
    }

    const identity = { requestId, threadId, leaseId, leaseGeneration };
    const message: WireMessage =
      command.kind === "stop"
        ? { type: "turn.interrupt", ...identity, ...command.options }
        : { type: command.engine ? `${command.engine}.proxy.close` : "thread.close", ...identity };
    let ack: ControlAck;
    try {
      ack = await this.sendControl<ControlAck>(
        requestId,
        message,
        command.kind === "close" ? 5_000 : 45_000,
      );
    } catch (error) {
      if (command.kind === "stop") throw error;
      this.retryClose(intent, socket, error);
      return;
    }
    if (!ack.ok) {
      if (
        ["LEASE_EXPIRED", "LEASE_NOT_FOUND", "LEASE_TERMINATED", "NOT_FOUND"].includes(
          ack.errorCode ?? "",
        )
      ) {
        this.forgetControl(intent);
      }
      const error = new Error(`${ack.errorCode ?? "CONTROL_FAILED"}: ${ack.errorMessage}`);
      if (command.kind === "stop") throw error;
      this.retryClose(intent, socket, error);
      return;
    }
    if (command.kind === "close") {
      this.finishLeaseControls(cursor);
      return;
    }
    this.forgetControl(intent);
    // A stale or failed interrupt must never cancel a replacement lease's local work.
    return this.bridge.cancelThreadForegroundTasks(threadId, {
      expectedLeaseId: leaseId,
      ...optionalFields({ subagentThreadId: command.options.subagentThreadId }),
    });
  }

  private retryClose(intent: PendingLeaseControl, socket: WebSocket, error: unknown): void {
    if (
      this.socket !== socket ||
      !this.connected ||
      this.closedManually ||
      this.pendingLeaseControls.get(intent.key) !== intent
    )
      return;
    this.emit("proxy.close.retry", { leaseId: intent.cursor.leaseId, error });
    setTimeout(() => {
      if (this.socket === socket && this.pendingLeaseControls.get(intent.key) === intent) {
        void this.deliverControl(intent);
      }
    }, 1_000).unref();
  }

  private sendLateOrphanClose(
    ack: ThreadOpenAck | CodexProxyOpenAck | ClaudeProxyOpenAck | AgyProxyOpenAck,
    workspaceId: string,
  ): void {
    if (ack.type !== "thread.open.ack") {
      const engine =
        ack.type === "codex.proxy.open.ack"
          ? "codex"
          : ack.type === "claude.proxy.open.ack"
            ? "claude"
            : "agy";
      void this.requestProxyClose(engine, { ...ack, workspaceId, lastAckSeq: 0 });
      return;
    }
    void this.deliverControl(
      this.rememberControl({ ...ack, workspaceId, lastAckSeq: 0 }, { kind: "close" }),
    );
  }

  private createProxyEvents(threadId: string, leaseId: string): ProxyEvents {
    return new ProxyEvents((droppedBeforeSeq) => {
      this.emit("lease.gap_detected", { threadId, leaseId, droppedBeforeSeq });
    });
  }

  private sendControl<T = ControlResponse>(
    requestId: string,
    msg: WireMessage,
    timeoutMs = 45_000,
    bind?: (response: ControlResponse) => T,
  ): Promise<T> {
    const isOpenReq =
      msg.type === "thread.open" ||
      msg.type === "codex.proxy.open" ||
      msg.type === "claude.proxy.open" ||
      msg.type === "agy.proxy.open";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingControls.delete(requestId);
        if (isOpenReq) {
          this.timedOutOpenRequests.set(requestId, msg.workspaceId);
          if (this.timedOutOpenRequests.size > 128) {
            const oldest = this.timedOutOpenRequests.keys().next().value;
            if (oldest !== undefined) this.timedOutOpenRequests.delete(oldest);
          }
        }
        reject(lostReply(msg.type, `Control request timed out: ${msg.type}`));
      }, timeoutMs);
      this.pendingControls.set(requestId, {
        ...(msg.type === "codex.rpc.request"
          ? { codexLease: { leaseId: msg.leaseId, leaseGeneration: msg.leaseGeneration } }
          : {}),
        type: msg.type,
        timer,
        reject,
        resolve: (response) => {
          // Bind before resolving. A second frame may arrive in the very same dispatch stack.
          try {
            resolve(bind ? bind(response) : (response as T));
          } catch (error) {
            if (
              isOpenReq &&
              response.type !== "control.ack" &&
              response.type !== "codex.rpc.response"
            ) {
              this.sendLateOrphanClose(response, msg.workspaceId);
            }
            reject(error);
          }
        },
      });
      try {
        this.send(msg);
      } catch (err) {
        clearTimeout(timer);
        this.pendingControls.delete(requestId);
        reject(err);
      }
    });
  }

  async openThread(input: {
    threadId?: string;
    primaryDir: string;
    extraRoots?: ReadonlyArray<{ id: string; dir: string; readOnly?: boolean }>;
    engine: AgentEngineKind;
    accountId?: string;
    runtimeMode?: RuntimeMode;
    model?: string;
    reasoningEffort?: string;
    projectInstructions?: string;
    autoDiscoverInstructions?: boolean;
  }): Promise<RemoteThreadSession> {
    const resolvedPrimary = path.resolve(input.primaryDir);
    // Validate primaryDir and extraRoots locally BEFORE allocating a remote Runner on Host S! (P0-04)
    const validatedMapper = new WorkspacePathMapper(resolvedPrimary, input.extraRoots);

    const threadId = input.threadId ?? `thr_${crypto.randomBytes(6).toString("hex")}`;
    // Coalesce concurrent openThread calls for the same threadId on the client side!
    const existingOpen = this.inFlightThreadOpens.get(threadId);
    if (existingOpen) {
      return existingOpen;
    }
    const openPromise = this.openThreadInner({
      ...input,
      threadId,
      validatedMapper,
      resolvedPrimary,
    }).finally(() => {
      if (this.inFlightThreadOpens.get(threadId) === openPromise) {
        this.inFlightThreadOpens.delete(threadId);
      }
    });
    this.inFlightThreadOpens.set(threadId, openPromise);
    return openPromise;
  }

  private async openThreadInner(input: {
    threadId: string;
    primaryDir: string;
    resolvedPrimary: string;
    validatedMapper: WorkspacePathMapper;
    extraRoots?: ReadonlyArray<{ id: string; dir: string; readOnly?: boolean }>;
    engine: AgentEngineKind;
    accountId?: string;
    runtimeMode?: RuntimeMode;
    model?: string;
    reasoningEffort?: string;
    projectInstructions?: string;
    autoDiscoverInstructions?: boolean;
  }): Promise<RemoteThreadSession> {
    const { threadId, resolvedPrimary, validatedMapper } = input;
    const workspaceId = `ws_${crypto.randomBytes(8).toString("hex")}`;
    const runtimeMode = input.runtimeMode ?? "approval-required";

    const roots: WorkspaceRootDescriptor[] = [
      {
        id: ".",
        displayName: path.basename(resolvedPrimary) || resolvedPrimary,
        clientDisplayPath: resolvedPrimary,
        readOnly: false,
      },
      ...(input.extraRoots ?? []).map((r) => ({
        id: r.id,
        displayName: path.basename(path.resolve(r.dir)) || r.id,
        clientDisplayPath: path.resolve(r.dir),
        readOnly: Boolean(r.readOnly),
      })),
    ];

    const projectInstructions =
      input.projectInstructions ??
      (input.autoDiscoverInstructions !== false
        ? discoverLocalProjectInstructions(resolvedPrimary)
        : undefined);

    const requestedAccountId = this.assertHostSupportsRequestedAccount(input.accountId);
    const requestId = `req_${crypto.randomBytes(6).toString("hex")}`;
    const res = await this.sendControl(requestId, {
      type: "thread.open",
      requestId,
      threadId,
      engine: input.engine,
      ...(requestedAccountId ? { accountId: requestedAccountId } : {}),
      ...optionalFields({ model: input.model, reasoningEffort: input.reasoningEffort }),
      runtimeMode,
      workspaceId,
      roots,
      ...optionalFields({ projectInstructions }),
    });

    if (res.type !== "thread.open.ack") {
      const ack = res as ControlAck;
      throw new Error(
        `${ack.errorCode ?? "OPEN_FAILED"}: ${ack.errorMessage ?? "Failed to open thread"}`,
      );
    }
    this.assertAckAccountMatches(requestedAccountId, res.accountId);

    // P1-02: Retire ALL prior handles (any engine or plain thread) for this threadId before rebinding
    this.retirePriorThreadHandles(threadId, "Replaced by newer thread session");

    this.bridge.bindThreadWorkspace({
      workspaceId,
      threadId,
      leaseId: res.leaseId,
      leaseGeneration: res.leaseGeneration,
      runtimeMode,
      primaryDir: resolvedPrimary,
      ...optionalFields({ extraRoots: input.extraRoots }),
    });

    const extraRootsKey = JSON.stringify(
      (input.extraRoots ?? []).map((r) => [r.id, path.resolve(r.dir), Boolean(r.readOnly)]).sort(),
    );

    const session: RemoteThreadSession = {
      threadId,
      workspaceId,
      primaryDir: resolvedPrimary,
      extraRootsKey,
      leaseId: res.leaseId,
      leaseGeneration: res.leaseGeneration,
      providerThreadId: res.providerThreadId,
      engine: res.engine,
      runtimeMode,
      status: "active",
      lastAckSeq: 0,
    };
    this.sessions.set(threadId, session);
    this.sessionsByLease.set(res.leaseId, session);
    return session;
  }

  async sendTurn(
    threadId: string,
    text: string,
    opts?: { turnId?: string; model?: string; reasoningEffort?: string },
  ): Promise<string> {
    const s = this.sessions.get(threadId);
    if (!s || s.status !== "active") {
      throw new Error(`Thread ${threadId} is not active (status=${s?.status ?? "missing"})`);
    }
    const turnId = opts?.turnId ?? `turn_${crypto.randomBytes(6).toString("hex")}`;
    const requestId = `req_${crypto.randomBytes(6).toString("hex")}`;
    const ack = (await this.sendControl(requestId, {
      type: "turn.start",
      requestId,
      threadId: s.threadId,
      leaseId: s.leaseId,
      leaseGeneration: s.leaseGeneration,
      turnId,
      text,
      ...optionalFields({ model: opts?.model, reasoningEffort: opts?.reasoningEffort }),
    })) as ControlAck;
    if (!ack.ok) {
      throw controlError(`${ack.errorCode ?? "TURN_FAILED"}: ${ack.errorMessage}`, ack);
    }
    return turnId;
  }

  async steerTurn(threadId: string, turnId: string, text: string): Promise<void> {
    const s = this.sessions.get(threadId);
    if (!s || s.status !== "active") throw new Error(`Thread ${threadId} is not active`);
    const requestId = `req_${crypto.randomBytes(6).toString("hex")}`;
    const ack = (await this.sendControl(requestId, {
      type: "turn.steer",
      requestId,
      threadId: s.threadId,
      leaseId: s.leaseId,
      leaseGeneration: s.leaseGeneration,
      turnId,
      text,
    })) as ControlAck;
    if (!ack.ok) {
      throw new Error(`${ack.errorCode ?? "STEER_FAILED"}: ${ack.errorMessage}`);
    }
  }

  async interruptTurn(
    threadId: string,
    opts?: { turnId?: string; subagentThreadId?: string },
  ): Promise<{ localCancelled: number }> {
    const s = this.sessions.get(threadId);
    if (!s || s.status !== "active") {
      throw new Error(`Thread ${threadId} is not active`);
    }
    const options = optionalFields({
      turnId: opts?.turnId,
      subagentThreadId: opts?.subagentThreadId,
    });
    const intent = this.rememberControl(s, { kind: "stop", engine: "runner", options });
    const localCancelled = (await this.deliverControl(intent)) as number;
    return { localCancelled };
  }

  respondApproval(
    threadId: string,
    approvalId: string,
    decision: "accept" | "acceptForSession" | "decline" | "cancel",
  ): void {
    const s = this.sessions.get(threadId);
    if (!s || s.status !== "active") return;
    this.send({
      type: "approval.decision",
      threadId: s.threadId,
      leaseId: s.leaseId,
      leaseGeneration: s.leaseGeneration,
      approvalId,
      decision,
    });
  }

  async closeThread(threadId: string, killBackground = false): Promise<void> {
    const s = this.sessions.get(threadId);
    // P1-R1-02: If this plain thread session was already retired/replaced by another engine handle,
    // return immediately — NEVER pass `undefined` expectedLeaseId and unbind the newer lease!
    if (!s) return;
    const intent = this.rememberControl(s, { kind: "close" });
    this.bridge.unbindThread(threadId, killBackground, s.leaseId);
    s.status = "closed";
    this.sessions.delete(threadId);
    this.sessionsByLease.delete(s.leaseId);
    this.emit("lease.closed", {
      threadId: s.threadId,
      leaseId: s.leaseId,
      reason: this.closedManually ? "Client disconnecting" : "Thread closed",
    });
    await this.deliverControl(intent);
  }

  /** P1-02: Uniformly retires any prior plain/Codex/Claude/Agy handle on the same threadId before binding a new lease. */
  private retirePriorThreadHandles(threadId: string, reason: string): void {
    const oldSession = this.sessions.get(threadId);
    if (oldSession) {
      oldSession.status = "closed";
      this.sessions.delete(threadId);
      this.sessionsByLease.delete(oldSession.leaseId);
      this.bridge.unbindThread(oldSession.threadId, false, oldSession.leaseId);
      this.emit("lease.closed", {
        threadId: oldSession.threadId,
        leaseId: oldSession.leaseId,
        reason,
      });
    }
    for (const existing of [...this.codexProxiesByLease.values()]) {
      if (existing.threadId === threadId) {
        this.terminateLocalCodexProxy(existing, 0, reason);
      }
    }
    for (const existing of [...this.claudeProxiesByLease.values()]) {
      if (existing.threadId === threadId) {
        this.terminateLocalClaudeProxy(existing, 0, reason);
      }
    }
    for (const existing of [...this.agyProxiesByLease.values()]) {
      if (existing.threadId === threadId) {
        this.terminateLocalAgyProxy(existing, 0, reason);
      }
    }
  }

  /** P1-03: Terminates all active proxies, pending MCP streams, media transfers, local hooks, and local stdio MCP child processes cleanly. */
  private finalizeTerminalResources(reason: string): void {
    this.bridge.abortAllMediaTransfers(reason);
    this.hookExecutor.abortAll();
    for (const s of [...this.sessions.values()]) {
      if (s.status === "active") {
        s.status = "expired";
        this.bridge.unbindThread(s.threadId, false, s.leaseId);
        this.emit("lease.expired", {
          threadId: s.threadId,
          leaseId: s.leaseId,
          reason,
        });
      }
    }
    for (const p of [...this.codexProxiesByLease.values()]) {
      this.terminateLocalCodexProxy(p, 0, reason);
    }
    for (const p of [...this.claudeProxiesByLease.values()]) {
      this.terminateLocalClaudeProxy(p, 0, reason);
    }
    for (const p of [...this.agyProxiesByLease.values()]) {
      this.terminateLocalAgyProxy(p, 0, reason);
    }
    for (const entry of this.activeT3McpAborts.values()) {
      entry.controller.abort();
    }
    this.activeT3McpAborts.clear();
    this.localStdioMcps.closeAll();
  }

  async disconnect(): Promise<void> {
    this.closedManually = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.stopPingLoop();
    // Abort any in-flight handshake immediately so connect() never hangs forever (fixes P0-12).
    if (this.activeHandshakeAbort) {
      const abort = this.activeHandshakeAbort;
      this.activeHandshakeAbort = null;
      abort(new Error("Client disconnected during handshake"));
    }
    for (const [reqId, pending] of this.pendingControls.entries()) {
      clearTimeout(pending.timer);
      pending.reject(lostReply(pending.type, "Client disconnecting"));
      this.pendingControls.delete(reqId);
    }
    for (const threadId of [...this.sessions.keys()]) {
      await this.closeThread(threadId, false);
    }
    const closes = [
      ...[...this.codexProxiesByLease.values()].map((state) =>
        this.requestProxyClose("codex", state),
      ),
      ...[...this.claudeProxiesByLease.values()].map((state) =>
        this.requestProxyClose("claude", state),
      ),
      ...[...this.agyProxiesByLease.values()].map((state) => this.requestProxyClose("agy", state)),
    ];
    this.finalizeTerminalResources("Client disconnecting");
    await Promise.all(closes);
    // Bounded wait so active local hook process trees finish SIGKILL/taskkill cleanup before shutdown (Fixes P1-02).
    await this.hookExecutor.waitForActiveProcesses(1_500);
    if (this.socket) {
      try {
        this.socket.close(1000, "Client disconnecting");
      } catch {
        // ignore
      }
      this.socket = null;
    }
    this.connected = false;
  }

  /**
   * Waits for one specific turn (matched by leaseId + threadId + turnId) to finish (fixes P0-10!).
   */
  runTurnToCompletion(
    threadId: string,
    text: string,
    opts?: {
      turnId?: string;
      model?: string;
      reasoningEffort?: string;
      timeoutMs?: number;
      onEvent?: (ev: HostEventMessage & { clientDisplayPath?: string }) => void;
    },
  ): Promise<{
    turnId: string;
    status: "completed" | "interrupted" | "failed";
    finalText: string;
    events: Array<HostEventMessage & { clientDisplayPath?: string }>;
    errorMessage?: string;
    diagnostics?: ProxyExit["diagnostics"];
  }> {
    const session = this.sessions.get(threadId);
    if (!session || session.status !== "active") {
      return Promise.reject(new Error(`Thread ${threadId} is not active`));
    }
    const targetLeaseId = session.leaseId;
    const targetTurnId = opts?.turnId ?? `turn_${crypto.randomBytes(6).toString("hex")}`;
    const timeoutMs = opts?.timeoutMs ?? 360_000;

    return new Promise((resolve, reject) => {
      const events: Array<HostEventMessage & { clientDisplayPath?: string }> = [];
      let finalText = "";
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        this.off("event", listener);
        this.off("lease.expired", onLeaseExpired);
        this.off("lease.closed", onLeaseClosed);
        this.off("disconnected", onDisconnected);
      };

      const failTurn = (err: Error) => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err);
        }
      };

      const timer = setTimeout(() => {
        failTurn(new Error(`Turn ${targetTurnId} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const onLeaseExpired = (info: { threadId?: string; leaseId?: string; reason?: string }) => {
        if (info?.leaseId ? info.leaseId !== targetLeaseId : info?.threadId !== threadId) return;
        failTurn(
          new Error(
            `Lease ${targetLeaseId} expired while waiting for turn ${targetTurnId}${info?.reason ? `: ${info.reason}` : ""}`,
          ),
        );
      };

      const onLeaseClosed = (info: { threadId?: string; leaseId?: string; reason?: string }) => {
        if (info?.leaseId ? info.leaseId !== targetLeaseId : info?.threadId !== threadId) return;
        failTurn(
          new Error(
            `Lease ${targetLeaseId} closed while waiting for turn ${targetTurnId}${info?.reason ? `: ${info.reason}` : ""}`,
          ),
        );
      };

      const onDisconnected = (info: { code?: number; reason?: string }) => {
        // P2-05: Keep waiting on ordinary recoverable disconnects ONLY while autoReconnect is enabled and lease remains active;
        // fail immediately if autoReconnect is disabled, client is disconnecting manually, fatally closed, or lease is no longer active.
        const cur = this.sessionsByLease.get(targetLeaseId);
        if (
          this.opts.autoReconnect === false ||
          this.closedManually ||
          this.terminalStopReason !== null ||
          !cur ||
          cur.status !== "active"
        ) {
          failTurn(
            new Error(
              `Client disconnected while waiting for turn ${targetTurnId}${info?.reason ? `: ${info.reason}` : ""}`,
            ),
          );
        }
      };

      const listener = (msg: HostEventMessage & { clientDisplayPath?: string }) => {
        if (msg.threadId !== threadId || msg.leaseId !== targetLeaseId) return;
        const ev = msg.event;
        // Filter strictly by targetTurnId for turn-scoped events
        if ("turnId" in ev && ev.turnId && ev.turnId !== targetTurnId) return;
        events.push(msg);
        opts?.onEvent?.(msg);
        if (ev.kind === "message.completed" && !ev.subagentThreadId) {
          if (ev.phase === "final_answer" || !finalText) {
            finalText = ev.text;
          }
        }
        if (ev.kind === "turn.completed" && !ev.subagentThreadId) {
          if (!settled) {
            settled = true;
            cleanup();
            resolve({
              turnId: targetTurnId,
              status: ev.status,
              finalText,
              events,
              ...optionalFields({ errorMessage: ev.errorMessage }),
              ...(ev.diagnostics ? { diagnostics: ev.diagnostics } : {}),
            });
          }
        }
      };

      this.on("event", listener);
      this.on("lease.expired", onLeaseExpired);
      this.on("lease.closed", onLeaseClosed);
      this.on("disconnected", onDisconnected);
      void this.sendTurn(threadId, text, {
        turnId: targetTurnId,
        ...optionalFields({ model: opts?.model, reasoningEffort: opts?.reasoningEffort }),
      }).catch((err) => {
        failTurn(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  private abortT3McpStreamsForLease(leaseId: string): void {
    for (const [reqId, entry] of [...this.activeT3McpAborts.entries()]) {
      if (entry.leaseId === leaseId) {
        this.activeT3McpAborts.delete(reqId);
        entry.controller.abort();
      }
    }
  }

  private assertHostSupportsRequestedAccount(accountId: string | undefined): string | undefined {
    const clean = accountId?.trim().toLowerCase() || undefined;
    if (clean && !this.hostCapabilities?.supportsAccountSelection) {
      throw new Error(
        `REMOTE_HOST_UNSUPPORTED_ACCOUNT_SELECTION: Connected Remote Host does not advertise multi-account support; refusing to silently run "${clean}" on default account.`,
      );
    }
    return clean;
  }

  private assertAckAccountMatches(
    requested: string | undefined,
    returned: string | undefined,
  ): void {
    if (!requested) return;
    const actual = returned?.trim().toLowerCase();
    if (!actual || actual !== requested) {
      throw new Error(
        `REMOTE_HOST_ACCOUNT_MISMATCH: Requested account "${requested}" but Remote Host opened "${actual ?? "unspecified"}".`,
      );
    }
  }

  private registerLeaseT3McpTarget(
    leaseId: string,
    routeId: string,
    target: LocalT3McpTarget,
  ): void {
    let map = this.t3McpTargetsByLease.get(leaseId);
    if (!map) {
      map = new Map();
      this.t3McpTargetsByLease.set(leaseId, map);
    }
    map.set(routeId, target);
  }

  /**
   * Hot-updates filesystemScope consistently across LocalWorkspaceBridge AND all active Codex proxy mappers! (Fixes P1-04!)
   */
  updateFilesystemScope(scope: FilesystemScope, threadId?: string): void {
    this.bridge.updateFilesystemScope(scope, threadId);
    const allowFull = scope === "follow-runtime-mode";
    for (const proxy of this.codexProxiesByLease.values()) {
      if (!threadId || proxy.threadId === threadId) {
        proxy.mapper.setAllowFullFilesystem(allowFull);
      }
    }
  }

  private getActiveProxyGeneration(leaseId: string): number | null {
    const c = this.codexProxiesByLease.get(leaseId);
    if (c && !c.terminated) return c.leaseGeneration;
    const cl = this.claudeProxiesByLease.get(leaseId);
    if (cl && !cl.terminated) return cl.leaseGeneration;
    const ag = this.agyProxiesByLease.get(leaseId);
    if (ag && !ag.terminated) return ag.leaseGeneration;
    return null;
  }

  private async handleT3McpHttpRequest(ws: WebSocket, msg: T3McpHttpRequestMessage): Promise<void> {
    const sendRes = (payload: {
      ok: boolean;
      status: number;
      headers?: Record<string, string>;
      bodyBase64?: string;
      error?: string;
    }) => {
      if (!this.connected || this.socket !== ws) return;
      this.send({
        type: "t3mcp.http.res",
        reqId: msg.reqId,
        ok: payload.ok,
        status: payload.status,
        headers: payload.headers ?? {},
        ...optionalFields({ bodyBase64: payload.bodyBase64 }),
        ...(payload.error ? { error: payload.error } : {}),
      });
    };

    // P1-07: Validate active proxy AND exact leaseGeneration before touching loopback T3 MCP!
    const activeGen = this.getActiveProxyGeneration(msg.leaseId);
    if (activeGen === null || activeGen !== msg.leaseGeneration) {
      sendRes({
        ok: false,
        status: 409,
        headers: { "content-type": "application/json" },
        error: `Stale or inactive lease ${msg.leaseId} (gen=${msg.leaseGeneration})`,
      });
      return;
    }

    const target = this.t3McpTargetsByLease.get(msg.leaseId)?.get(msg.routeId);
    if (!target) {
      sendRes({
        ok: false,
        status: 404,
        headers: { "content-type": "application/json" },
        error: `T3 MCP route "${msg.routeId}" is not registered for lease ${msg.leaseId}`,
      });
      return;
    }

    // Local private stdio MCP bridge path (spawns & speaks JSON-RPC 2.0 locally on user's machine)
    if (target.kind === "stdio") {
      const abortCtrl = new AbortController();
      this.activeT3McpAborts.set(msg.reqId, { leaseId: msg.leaseId, controller: abortCtrl });
      try {
        const bodyBuf =
          msg.bodyBase64 !== undefined ? Buffer.from(msg.bodyBase64, "base64") : undefined;
        const stdioRes = await this.localStdioMcps.handleHttpRequest({
          leaseId: msg.leaseId,
          routeId: msg.routeId,
          spec: target.spec,
          fallbackCwd: target.fallbackCwd,
          method: msg.method,
          ...optionalFields({ mcpSessionId: msg.headers?.["mcp-session-id"], bodyBuffer: bodyBuf }),
          signal: abortCtrl.signal,
        });
        if (!this.connected || this.socket !== ws || abortCtrl.signal.aborted) return;
        sendRes({
          ok: stdioRes.ok,
          status: stdioRes.status,
          headers: stdioRes.headers,
          ...(stdioRes.body
            ? { bodyBase64: Buffer.from(stdioRes.body, "utf8").toString("base64") }
            : {}),
          ...(stdioRes.error ? { error: stdioRes.error } : {}),
        });
      } catch (err) {
        if (!abortCtrl.signal.aborted) {
          sendRes({
            ok: false,
            status: 502,
            headers: { "content-type": "application/json" },
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        this.activeT3McpAborts.delete(msg.reqId);
      }
      return;
    }

    let finalUrl: string;
    try {
      const base = new URL(target.baseUrl);
      const basePathPrefix = base.pathname.replace(/\/+$/, "");
      if (msg.pathSuffix) {
        if (
          msg.pathSuffix.includes("..") ||
          msg.pathSuffix.includes("\\") ||
          msg.pathSuffix.startsWith("//") ||
          /[\r\n]/.test(msg.pathSuffix)
        ) {
          sendRes({
            ok: false,
            status: 400,
            headers: { "content-type": "application/json" },
            error: "Invalid T3 MCP pathSuffix",
          });
          return;
        }
        base.pathname = `${basePathPrefix}${msg.pathSuffix}`;
      }
      if (!base.pathname.startsWith(basePathPrefix || "/")) {
        sendRes({ ok: false, status: 403, error: "Path escaped registered MCP endpoint" });
        return;
      }
      const verifiedUrl = target.loopbackOnly
        ? parseStrictLoopbackHttpUrl(base.toString())
        : parseUserLocalHttpMcpUrl(base.toString());
      if (!verifiedUrl) {
        sendRes({
          ok: false,
          status: 403,
          error: target.loopbackOnly ? "Target is not loopback HTTP" : "Target URL is invalid",
        });
        return;
      }
      finalUrl = verifiedUrl;
    } catch {
      sendRes({ ok: false, status: 400, error: "Malformed target URL" });
      return;
    }

    const reqHeaders = new Headers();
    try {
      for (const [k, v] of Object.entries(msg.headers ?? {})) {
        const lk = k.toLowerCase();
        if (
          lk === "accept" ||
          lk === "content-type" ||
          lk === "mcp-session-id" ||
          lk === "mcp-protocol-version" ||
          lk === "last-event-id" ||
          lk === "x-t3-direct-tools"
        ) {
          reqHeaders.set(lk, v);
        }
      }
      // P2-09: Catch invalid user header names/values cleanly so the request never hangs for 30 minutes!
      for (const [k, v] of Object.entries(target.headers)) {
        reqHeaders.set(k.toLowerCase(), v);
      }
    } catch (err) {
      sendRes({
        ok: false,
        status: 400,
        headers: { "content-type": "application/json" },
        error: `Invalid local MCP HTTP header: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    const abortCtrl = new AbortController();
    this.activeT3McpAborts.set(msg.reqId, { leaseId: msg.leaseId, controller: abortCtrl });
    const fetchTimeoutMs =
      msg.routeId === "t3-code" || msg.routeId === "t3-code-direct" ? 3_900_000 : 1_800_000;
    const fetchTimer = setTimeout(() => abortCtrl.abort(), fetchTimeoutMs);
    let headSent = false;
    const useStreaming = Boolean(this.hostCapabilities?.supportsT3McpStreaming);
    try {
      const bodyBuf =
        msg.bodyBase64 !== undefined ? Buffer.from(msg.bodyBase64, "base64") : undefined;
      // P1-05: redirect: "error" prevents 302 redirects from escaping loopback!
      const resp = await fetch(finalUrl, {
        method: msg.method,
        headers: reqHeaders,
        redirect: "error",
        signal: abortCtrl.signal,
        ...(bodyBuf && msg.method === "POST" ? { body: new Uint8Array(bodyBuf) } : {}),
      });
      if (!this.connected || this.socket !== ws || abortCtrl.signal.aborted) return;
      const outHeaders: Record<string, string> = {};
      for (const h of ["content-type", "mcp-session-id", "mcp-protocol-version", "cache-control"]) {
        const val = resp.headers.get(h);
        if (val) outHeaders[h] = val;
      }

      const maxStreamBytes = 16 * 1024 * 1024;
      if (!useStreaming) {
        // P1-15: Backward-compatible buffered response for older Hosts without supportsT3McpStreaming!
        const chunks: Buffer[] = [];
        let total = 0;
        if (resp.body) {
          const reader = resp.body.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!this.connected || this.socket !== ws || abortCtrl.signal.aborted) {
                await reader.cancel().catch(() => {});
                return;
              }
              if (value && value.byteLength > 0) {
                total += value.byteLength;
                if (total > maxStreamBytes) {
                  await reader.cancel().catch(() => {});
                  sendRes({
                    ok: false,
                    status: 502,
                    error: "Local T3 MCP response exceeded 16 MiB limit",
                  });
                  return;
                }
                chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
              }
            }
          } finally {
            reader.releaseLock();
          }
        }
        sendRes({
          ok: resp.ok,
          status: resp.status,
          headers: outHeaders,
          bodyBase64: Buffer.concat(chunks).toString("base64"),
        });
        return;
      }

      // Stream response headers IMMEDIATELY so SSE / Streamable HTTP events flow in real time!
      this.send({
        type: "t3mcp.http.head",
        reqId: msg.reqId,
        ok: resp.ok,
        status: resp.status,
        headers: outHeaders,
      });
      headSent = true;

      const chunkSliceBytes = 256 * 1024;
      let totalBytes = 0;
      if (resp.body) {
        const reader = resp.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!this.connected || this.socket !== ws || abortCtrl.signal.aborted) {
              await reader.cancel().catch(() => {});
              return;
            }
            if (value && value.byteLength > 0) {
              totalBytes += value.byteLength;
              if (totalBytes > maxStreamBytes) {
                await reader.cancel().catch(() => {});
                this.send({
                  type: "t3mcp.http.end",
                  reqId: msg.reqId,
                  ok: false,
                  error: "Local T3 MCP streamed response exceeded 16 MiB limit",
                });
                return;
              }
              const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
              for (let offset = 0; offset < buf.length; offset += chunkSliceBytes) {
                // P1-12: Simple WS backpressure yield when outbound buffer exceeds 2 MiB
                while (
                  this.connected &&
                  this.socket === ws &&
                  ws.bufferedAmount > 2 * 1024 * 1024
                ) {
                  if (abortCtrl.signal.aborted) return;
                  await new Promise((r) => setTimeout(r, 15));
                }
                if (!this.connected || this.socket !== ws || abortCtrl.signal.aborted) return;
                const piece = buf.subarray(offset, Math.min(offset + chunkSliceBytes, buf.length));
                this.send({
                  type: "t3mcp.http.chunk",
                  reqId: msg.reqId,
                  chunkBase64: piece.toString("base64"),
                });
              }
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
      if (!this.connected || this.socket !== ws || abortCtrl.signal.aborted) return;
      this.send({
        type: "t3mcp.http.end",
        reqId: msg.reqId,
        ok: true,
      });
    } catch (err: unknown) {
      if (abortCtrl.signal.aborted) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      try {
        if (headSent) {
          if (this.connected && this.socket === ws) {
            this.send({
              type: "t3mcp.http.end",
              reqId: msg.reqId,
              ok: false,
              error: errMsg,
            });
          }
        } else {
          sendRes({
            ok: false,
            status: 502,
            headers: { "content-type": "application/json" },
            error: errMsg,
          });
        }
      } catch {
        // ignore send errors on closing WS
      }
    } finally {
      clearTimeout(fetchTimer);
      if (this.activeT3McpAborts.get(msg.reqId)?.controller === abortCtrl) {
        this.activeT3McpAborts.delete(msg.reqId);
      }
    }
  }

  // ---------- Constrained Codex JSON-RPC Proxy API (for Native T3 RemoteCodexAppServerClientFactory) ----------

  private assertHostSupportsSessionPurpose(purpose?: SessionPurpose): void {
    if (!purpose || purpose === "chat" || purpose === "login") return;
    if (!this.hostCapabilities?.supportsSessionPurpose) {
      throw new Error(
        `HOST_UNSUPPORTED_PURPOSE: Remote Workspace Host does not advertise session purpose isolation for "${purpose}"; upgrade Host before running isolated auxiliary sessions.`,
      );
    }
  }

  async openCodexProxy(input: {
    threadId?: string;
    primaryDir: string;
    extraRoots?: ReadonlyArray<{ id: string; dir: string; readOnly?: boolean }>;
    accountId?: string;
    runtimeMode?: RuntimeMode;
    filesystemScope?: FilesystemScope;
    purpose?: SessionPurpose;
    allowWorkspaceTools?: boolean;
    /** Optional Codex auto-compact token limit (100,000..1,000,000 integer) */
    autoCompactWindow?: number;
    projectInstructions?: string;
    autoDiscoverInstructions?: boolean;
    allowedAttachmentDirs?: ReadonlyArray<string>;
    /** Optional client-local private MCP servers (keyed by `local-<slug>`) bridged over encrypted WS */
    localMcpTargets?: Record<string, LocalMcpTargetSpec>;
    /** Engine-scoped personal skills synced from this client machine */
    localSkills?: ReadonlyArray<LocalSkillPayload>;
    /** Engine-scoped local hook table (opaque descriptors sent to Host; commands stay strictly in client memory!) */
    localHooks?: {
      descriptors: ReadonlyArray<LocalHookDescriptor>;
      commandsById: Map<string, LocalHookCommandSpec>;
    };
  }): Promise<RemoteCodexProxyHandle> {
    const resolvedPrimary = path.resolve(input.primaryDir);
    const filesystemScope: FilesystemScope = input.filesystemScope ?? "follow-runtime-mode";
    const validatedMapper = new WorkspacePathMapper(resolvedPrimary, input.extraRoots, {
      allowFullFilesystem: filesystemScope === "follow-runtime-mode",
    });
    const threadId = input.threadId ?? `thr_${crypto.randomBytes(6).toString("hex")}`;
    const workspaceId = `ws_${crypto.randomBytes(8).toString("hex")}`;
    const runtimeMode = input.runtimeMode ?? "approval-required";
    const validatedLocalMcps = collectValidatedLocalMcpTargets(
      input.localMcpTargets,
      resolvedPrimary,
    );
    const codexBridgeRoutes = [...validatedLocalMcps.keys()];

    const roots: WorkspaceRootDescriptor[] = [
      {
        id: ".",
        displayName: path.basename(resolvedPrimary) || resolvedPrimary,
        clientDisplayPath: resolvedPrimary,
        readOnly: false,
      },
      ...(input.extraRoots ?? []).map((r) => ({
        id: r.id,
        displayName: path.basename(path.resolve(r.dir)) || r.id,
        clientDisplayPath: path.resolve(r.dir),
        readOnly: Boolean(r.readOnly),
      })),
    ];

    const projectInstructions =
      input.projectInstructions ??
      (input.autoDiscoverInstructions !== false
        ? discoverLocalProjectInstructions(resolvedPrimary, "codex")
        : undefined);

    const requestedAccountId = this.assertHostSupportsRequestedAccount(input.accountId);
    this.assertHostSupportsSessionPurpose(input.purpose);
    if (
      input.localHooks &&
      input.localHooks.descriptors.length > 0 &&
      this.hostCapabilities &&
      this.hostCapabilities.supportsHookBridge !== true
    ) {
      const msg =
        "[t3-remote-workspace] Local hook bridge requested for Codex session, but remote host reports supportsHookBridge=false (hookBridge.js unavailable on host).";
      console.warn(msg);
      this.emit("hook.bridge_unavailable", { engine: "codex", threadId, reason: msg });
    }
    const safeAutoCompactWindow = normalizeCodexAutoCompactWindow(input.autoCompactWindow);
    const requestId = `req_${crypto.randomBytes(6).toString("hex")}`;
    const state = await this.sendControl(
      requestId,
      {
        type: "codex.proxy.open",
        requestId,
        threadId,
        workspaceId,
        ...(requestedAccountId ? { accountId: requestedAccountId } : {}),
        runtimeMode,
        filesystemScope,
        ...(input.purpose ? { purpose: input.purpose } : {}),
        ...(input.allowWorkspaceTools !== undefined
          ? { allowWorkspaceTools: input.allowWorkspaceTools }
          : {}),
        ...(safeAutoCompactWindow !== undefined
          ? { autoCompactWindow: safeAutoCompactWindow }
          : {}),
        roots,
        ...optionalFields({ projectInstructions }),
        ...(codexBridgeRoutes.length > 0 ? { t3McpBridgeRoutes: codexBridgeRoutes } : {}),
        ...(input.localSkills && input.localSkills.length > 0
          ? { localSkills: input.localSkills }
          : {}),
        ...(input.localHooks && input.localHooks.descriptors.length > 0
          ? { localHooks: input.localHooks.descriptors }
          : {}),
      },
      undefined,
      (res) => {
        if (res.type !== "codex.proxy.open.ack") {
          const ack = res as ControlAck;
          throw new Error(
            `${ack.errorCode ?? "CODEX_PROXY_OPEN_FAILED"}: ${ack.errorMessage ?? "Failed to open Codex proxy"}`,
          );
        }
        this.assertAckAccountMatches(requestedAccountId, res.accountId);

        // P1-02: Retire ALL prior handles (any engine or plain thread) for this threadId before binding
        this.retirePriorThreadHandles(threadId, "Replaced by newer Codex proxy session");

        for (const [routeId, target] of validatedLocalMcps.entries()) {
          this.registerLeaseT3McpTarget(res.leaseId, routeId, target);
        }
        if (input.localHooks && input.localHooks.commandsById.size > 0) {
          this.hookExecutor.registerLeaseHooks({
            leaseId: res.leaseId,
            threadId,
            leaseGeneration: res.leaseGeneration,
            cwd: resolvedPrimary,
            commandsById: input.localHooks.commandsById,
          });
        }

        this.bridge.bindThreadWorkspace({
          workspaceId,
          threadId,
          leaseId: res.leaseId,
          leaseGeneration: res.leaseGeneration,
          runtimeMode,
          filesystemScope,
          primaryDir: resolvedPrimary,
          ...optionalFields({ extraRoots: input.extraRoots }),
        });

        const state: InternalCodexProxyState = {
          threadId,
          workspaceId,
          leaseId: res.leaseId,
          leaseGeneration: res.leaseGeneration,
          lastAckSeq: 0,
          primaryDir: resolvedPrimary,
          mapper: validatedMapper,
          allowedAttachmentDirs: input.allowedAttachmentDirs ?? [],
          pendingRpcs: new Map(),
          pendingServerResponses: new Map(),
          seenServerRequestIds: new Set(),
          events: this.createProxyEvents(threadId, res.leaseId),
          terminated: false,
        };
        this.codexProxiesByLease.set(res.leaseId, state);
        return state;
      },
    );

    const handle: RemoteCodexProxyHandle = {
      get threadId() {
        return state.threadId;
      },
      get workspaceId() {
        return state.workspaceId;
      },
      get leaseId() {
        return state.leaseId;
      },
      get leaseGeneration() {
        return state.leaseGeneration;
      },
      get primaryDir() {
        return state.primaryDir;
      },
      request: async (method: string, params?: unknown, timeoutMs = 120_000): Promise<unknown> => {
        if (state.terminated || state.replayingExit) {
          throw Object.assign(new Error("Remote Codex proxy session is terminated"), {
            code: -32000,
          });
        }
        let preparedParams = params;
        // 1) Client-side pre-send config sanitization: strip arbitrary local MCP/env secrets,
        //    while bridging T3's built-in loopback `t3-code` / `t3-code-direct` MCP safely without sending Bearer tokens to the remote host!
        if (
          (method === "thread/start" || method === "thread/resume" || method === "thread/fork") &&
          preparedParams &&
          typeof preparedParams === "object" &&
          !Array.isArray(preparedParams) &&
          "config" in (preparedParams as Record<string, unknown>)
        ) {
          const cloned = { ...(preparedParams as Record<string, unknown>) };
          const rawCfg =
            cloned.config && typeof cloned.config === "object" && !Array.isArray(cloned.config)
              ? (cloned.config as Record<string, unknown>)
              : undefined;
          const safeCfg = sanitizeCodexThreadConfig(rawCfg) ?? {};
          if (rawCfg) {
            for (const routeId of ["t3-code", "t3-code-direct"] as const) {
              const cfgKey = `mcp_servers.${routeId}`;
              const entry = rawCfg[cfgKey];
              if (entry && typeof entry === "object" && !Array.isArray(entry)) {
                const rec = entry as Record<string, unknown>;
                const loopbackUrl = parseStrictLoopbackHttpUrl(rec.url);
                if (loopbackUrl) {
                  const localHeaders = extractStringHeaders(rec.http_headers);
                  this.registerLeaseT3McpTarget(state.leaseId, routeId, {
                    kind: "http",
                    baseUrl: loopbackUrl,
                    headers: localHeaders,
                    loopbackOnly: true,
                  });
                  safeCfg[cfgKey] = {
                    __t3McpBridgeRoute: routeId,
                    ...(routeId === "t3-code-direct" ? { __t3DirectTools: true } : {}),
                    ...(Array.isArray(rec.disabled_tools)
                      ? { disabled_tools: rec.disabled_tools }
                      : {}),
                    ...(Array.isArray(rec.enabled_tools)
                      ? { enabled_tools: rec.enabled_tools }
                      : {}),
                    ...(Array.isArray(rec.omit_tools_from)
                      ? { omit_tools_from: rec.omit_tools_from }
                      : {}),
                  };
                }
              }
            }
            // PERF-P2-02: Forward disable-only toggles for optional MCP servers (never command/url/env/headers or workspace).
            const isDisabledMcpSpec = (v: unknown) =>
              Boolean(
                v &&
                typeof v === "object" &&
                !Array.isArray(v) &&
                (v as { enabled?: unknown }).enabled === false,
              );
            const isOptionalMcpName = (name: string) =>
              /^[a-zA-Z0-9_-]{1,64}$/.test(name) &&
              name !== "workspace" &&
              name !== "t3-code" &&
              name !== "t3-code-direct";
            for (const [k, v] of Object.entries(rawCfg)) {
              const mEnabled = /^mcp_servers\.([a-zA-Z0-9_-]{1,64})\.enabled$/.exec(k);
              if (mEnabled && v === false && isOptionalMcpName(mEnabled[1]!)) {
                safeCfg[`mcp_servers.${mEnabled[1]!}`] = { enabled: false };
                continue;
              }
              const mObj = /^mcp_servers\.([a-zA-Z0-9_-]{1,64})$/.exec(k);
              if (mObj && isOptionalMcpName(mObj[1]!) && isDisabledMcpSpec(v)) {
                safeCfg[`mcp_servers.${mObj[1]!}`] = { enabled: false };
              }
            }
            const nestedMcp = rawCfg.mcp_servers;
            if (nestedMcp && typeof nestedMcp === "object" && !Array.isArray(nestedMcp)) {
              for (const [name, v] of Object.entries(nestedMcp as Record<string, unknown>)) {
                if (isOptionalMcpName(name) && isDisabledMcpSpec(v)) {
                  safeCfg[`mcp_servers.${name}`] = { enabled: false };
                }
              }
            }
          }
          if (Object.keys(safeCfg).length > 0) cloned.config = safeCfg;
          else delete cloned.config;
          preparedParams = cloned;
        }
        // 2) Normalize UserInput attachments on BOTH turn/start AND turn/steer (Fixes P1-07 + Auto Image Compression!)
        if (
          (method === "turn/start" || method === "turn/steer") &&
          preparedParams &&
          typeof preparedParams === "object" &&
          Array.isArray((preparedParams as Record<string, unknown>).input)
        ) {
          const cloned = { ...(preparedParams as Record<string, unknown>) };
          cloned.input = await sanitizeClientUserInputArray(
            cloned.input as unknown[],
            state.mapper,
            state.allowedAttachmentDirs,
          );
          preparedParams = cloned;
        }

        if (method === "turn/interrupt") {
          const intent = this.rememberControl(state, {
            kind: "stop",
            engine: "codex",
            params: structuredClone(preparedParams),
          });
          return this.deliverControl(intent, timeoutMs);
        }
        const rpcId = `crpc_${crypto.randomBytes(8).toString("hex")}`;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            state.pendingRpcs.delete(rpcId);
            reject(lostReply(method, `Remote Codex RPC timed out for ${method}`, -32001));
          }, timeoutMs);
          state.pendingRpcs.set(rpcId, { method, resolve, reject, timer });
          try {
            this.send({
              type: "codex.rpc.request",
              rpcId,
              leaseId: state.leaseId,
              leaseGeneration: state.leaseGeneration,
              method,
              ...(preparedParams !== undefined ? { params: preparedParams } : {}),
            });
          } catch (err) {
            clearTimeout(timer);
            state.pendingRpcs.delete(rpcId);
            reject(err);
          }
        });
      },
      notify: (method: string, params?: unknown) => {
        if (state.terminated || state.replayingExit || !this.connected) return;
        this.send({
          type: "codex.rpc.notify",
          leaseId: state.leaseId,
          leaseGeneration: state.leaseGeneration,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      },
      onNotification: (listener) => state.events.on("notification", listener),
      onServerRequest: (listener) => state.events.on("serverRequest", listener),
      respondServerRequest: (id, result) => {
        this.sendCodexReply(state, id, { ok: true, result });
      },
      respondServerRequestError: (id, error) => {
        this.sendCodexReply(state, id, { ok: false, error });
      },
      onTerminated: (listener) => state.events.on("terminated", listener),
      close: async (killBackground = false) => {
        if (state.terminated) return;
        const closing = this.requestProxyClose("codex", state);
        this.terminateLocalCodexProxy(state, 0, "Closed by client", killBackground);
        await closing;
      },
    };

    return handle;
  }

  private handleCodexRpcResponse(msg: CodexRpcResponseMessage): void {
    const control = this.pendingControls.get(msg.rpcId);
    if (
      control?.codexLease &&
      control.codexLease.leaseId === msg.leaseId &&
      control.codexLease.leaseGeneration === msg.leaseGeneration
    ) {
      this.pendingControls.delete(msg.rpcId);
      clearTimeout(control.timer);
      control.resolve(msg);
      return;
    }
    const proxy = this.codexProxiesByLease.get(msg.leaseId);
    if (!proxy) return;
    const pending = proxy.pendingRpcs.get(msg.rpcId);
    if (!pending) return;
    proxy.pendingRpcs.delete(msg.rpcId);
    clearTimeout(pending.timer);
    if (msg.ok) {
      pending.resolve(rewriteProtocolRemoteCwd(msg.result, proxy.primaryDir));
    } else {
      pending.reject(codexRpcError(msg));
    }
  }

  private receiveProxyFrame<State extends InternalCodexProxyState | InternalClaudeProxyState>(
    proxy: State | undefined,
    frame: { leaseGeneration: number; seq?: number },
    receive: (live: State) => void,
  ): void {
    if (!proxy || proxy.terminated || frame.leaseGeneration < proxy.leaseGeneration) return;
    const seq = frame.seq;
    if (seq !== undefined && seq <= proxy.lastAckSeq) return;
    const socket = this.socket;
    // Deliver or buffer locally first. A closing transport cannot withhold a received exit.
    receive(proxy);
    if (seq === undefined) return;
    proxy.lastAckSeq = Math.max(proxy.lastAckSeq, seq);
    if (this.connected && this.socket === socket && socket?.readyState === WebSocket.OPEN) {
      this.send({
        type: "event.ack",
        leaseId: proxy.leaseId,
        leaseGeneration: proxy.leaseGeneration,
        seq,
      });
    }
  }

  private handleCodexRpcNotify(msg: CodexRpcNotifyMessage): void {
    this.receiveProxyFrame(this.codexProxiesByLease.get(msg.leaseId), msg, (proxy) => {
      const mapped = rewriteProtocolRemoteCwd(msg.params, proxy.primaryDir);
      proxy.events.emit("notification", msg.seq ?? 0, msg.method, mapped);
    });
  }

  private handleCodexRpcServerRequest(msg: CodexRpcServerRequestMessage): void {
    this.receiveProxyFrame(this.codexProxiesByLease.get(msg.leaseId), msg, (proxy) => {
      if (proxy.seenServerRequestIds.has(msg.serverRequestId)) return;
      proxy.seenServerRequestIds.add(msg.serverRequestId);
      if (proxy.seenServerRequestIds.size > 1000) {
        const oldest = proxy.seenServerRequestIds.values().next().value;
        if (oldest) proxy.seenServerRequestIds.delete(oldest);
      }
      const mapped = rewriteProtocolRemoteCwd(msg.params, proxy.primaryDir);
      proxy.events.emit("serverRequest", msg.seq, {
        serverRequestId: msg.serverRequestId,
        method: msg.method,
        params: mapped,
      });
    });
  }

  private handleCodexRpcTerminated(msg: CodexRpcTerminatedMessage): void {
    this.receiveProxyFrame(this.codexProxiesByLease.get(msg.leaseId), msg, (proxy) =>
      this.terminateLocalCodexProxy(proxy, msg.code, msg.reason),
    );
  }

  private terminateLocalCodexProxy(
    proxy: InternalCodexProxyState,
    code: number | null,
    reason: string,
    killBackground = false,
  ): void {
    if (proxy.terminated) return;
    proxy.terminated = true;
    this.codexProxiesByLease.delete(proxy.leaseId);
    this.t3McpTargetsByLease.delete(proxy.leaseId);
    this.localStdioMcps.closeLease(proxy.leaseId);
    this.hookExecutor.unregisterLease(proxy.leaseId);
    this.abortT3McpStreamsForLease(proxy.leaseId);
    this.bridge.unbindThread(proxy.threadId, killBackground, proxy.leaseId);
    for (const [rpcId, pending] of proxy.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.reject(lostReply(pending.method, reason, -32000));
      proxy.pendingRpcs.delete(rpcId);
    }
    proxy.events.terminate({ code, reason });
  }

  // ---------- Constrained Claude Code NDJSON Proxy API (for Native T3 RemoteClaude) ----------

  async openClaudeProxy(input: {
    threadId?: string;
    primaryDir: string;
    extraRoots?: ReadonlyArray<{ id: string; dir: string; readOnly?: boolean }>;
    accountId?: string;
    runtimeMode?: RuntimeMode;
    filesystemScope?: FilesystemScope;
    purpose?: SessionPurpose;
    allowWorkspaceTools?: boolean;
    projectInstructions?: string;
    autoDiscoverInstructions?: boolean;
    requestedArgs?: ReadonlyArray<string>;
    /** Optional Claude Code auto-compact window (100,000..1,000,000 tokens; accepts "200k"/"1M") */
    autoCompactWindow?: string;
    /** Optional allowlisted prompt cache TTL ("5m" | "1h") forwarded to remote Claude CLI (P2-18) */
    promptCacheTtl?: "5m" | "1h";
    /** Optional allowlisted MCP startup wait mode ("0" | "1") forwarded to remote Claude CLI (P2-18) */
    mcpConnectionNonblocking?: "0" | "1";
    /** Optional client-local loopback T3 MCP server targets (e.g. { "t3-code": { url, headers } }) */
    t3McpTargets?: Record<string, { url: string; headers?: Record<string, string> }>;
    /** Optional client-local private MCP servers (keyed by `local-<slug>`) bridged over encrypted WS */
    localMcpTargets?: Record<string, LocalMcpTargetSpec>;
    /** Engine-scoped personal skills synced from this client machine */
    localSkills?: ReadonlyArray<LocalSkillPayload>;
    /** Engine-scoped local hook table (opaque descriptors sent to Host; commands stay strictly in client memory!) */
    localHooks?: {
      descriptors: ReadonlyArray<LocalHookDescriptor>;
      commandsById: Map<string, LocalHookCommandSpec>;
    };
  }): Promise<RemoteClaudeProxyHandle> {
    const resolvedPrimary = path.resolve(input.primaryDir);
    const filesystemScope: FilesystemScope = input.filesystemScope ?? "follow-runtime-mode";
    const validatedMapper = new WorkspacePathMapper(resolvedPrimary, input.extraRoots, {
      allowFullFilesystem: filesystemScope === "follow-runtime-mode",
    });
    const threadId = input.threadId ?? `clthr_${crypto.randomBytes(6).toString("hex")}`;
    const workspaceId = `ws_${crypto.randomBytes(8).toString("hex")}`;
    const runtimeMode = input.runtimeMode ?? "approval-required";

    const validatedT3Targets = new Map<string, LocalT3McpTarget>();
    if (input.t3McpTargets) {
      for (const [routeId, spec] of Object.entries(input.t3McpTargets)) {
        if (routeId !== "t3-code" && routeId !== "t3-code-direct") continue;
        const loopbackUrl = parseStrictLoopbackHttpUrl(spec?.url);
        if (loopbackUrl) {
          validatedT3Targets.set(routeId, {
            kind: "http",
            baseUrl: loopbackUrl,
            headers: extractStringHeaders(spec.headers),
            loopbackOnly: true,
          });
        }
      }
    }
    for (const [routeId, target] of collectValidatedLocalMcpTargets(
      input.localMcpTargets,
      resolvedPrimary,
    ).entries()) {
      validatedT3Targets.set(routeId, target);
    }
    const t3McpBridgeRoutes = [...validatedT3Targets.keys()].sort();

    const roots: WorkspaceRootDescriptor[] = [
      {
        id: ".",
        displayName: path.basename(resolvedPrimary) || resolvedPrimary,
        clientDisplayPath: resolvedPrimary,
        readOnly: false,
      },
      ...(input.extraRoots ?? []).map((r) => ({
        id: r.id,
        displayName: path.basename(path.resolve(r.dir)) || r.id,
        clientDisplayPath: path.resolve(r.dir),
        readOnly: Boolean(r.readOnly),
      })),
    ];

    const projectInstructions =
      input.projectInstructions ??
      (input.autoDiscoverInstructions !== false
        ? discoverLocalProjectInstructions(resolvedPrimary, "claude")
        : undefined);

    const requestedAccountId = this.assertHostSupportsRequestedAccount(input.accountId);
    this.assertHostSupportsSessionPurpose(input.purpose);
    if (
      input.localHooks &&
      input.localHooks.descriptors.length > 0 &&
      this.hostCapabilities &&
      this.hostCapabilities.supportsHookBridge !== true
    ) {
      const msg =
        "[t3-remote-workspace] Local hook bridge requested for Claude session, but remote host reports supportsHookBridge=false (hookBridge.js unavailable on host).";
      console.warn(msg);
      this.emit("hook.bridge_unavailable", { engine: "claude", threadId, reason: msg });
    }
    const requestId = `req_${crypto.randomBytes(6).toString("hex")}`;
    const { state, accountId, accountEmail } = await this.sendControl(
      requestId,
      {
        type: "claude.proxy.open",
        requestId,
        threadId,
        workspaceId,
        ...(requestedAccountId ? { accountId: requestedAccountId } : {}),
        runtimeMode,
        filesystemScope,
        ...(input.purpose ? { purpose: input.purpose } : {}),
        ...(input.allowWorkspaceTools !== undefined
          ? { allowWorkspaceTools: input.allowWorkspaceTools }
          : {}),
        roots,
        ...optionalFields({ projectInstructions }),
        ...(input.requestedArgs ? { requestedArgs: input.requestedArgs } : {}),
        ...(input.autoCompactWindow?.trim()
          ? { autoCompactWindow: input.autoCompactWindow.trim() }
          : {}),
        ...(input.promptCacheTtl ? { promptCacheTtl: input.promptCacheTtl } : {}),
        ...(input.mcpConnectionNonblocking
          ? { mcpConnectionNonblocking: input.mcpConnectionNonblocking }
          : {}),
        ...(t3McpBridgeRoutes.length > 0 ? { t3McpBridgeRoutes } : {}),
        ...(input.localSkills && input.localSkills.length > 0
          ? { localSkills: input.localSkills }
          : {}),
        ...(input.localHooks && input.localHooks.descriptors.length > 0
          ? { localHooks: input.localHooks.descriptors }
          : {}),
      },
      undefined,
      (res) => {
        if (res.type !== "claude.proxy.open.ack") {
          const ack = res as ControlAck;
          throw controlError(
            `${ack.errorCode ?? "CLAUDE_PROXY_OPEN_FAILED"}: ${ack.errorMessage ?? "Failed to open Claude proxy"}`,
            ack,
          );
        }

        this.assertAckAccountMatches(requestedAccountId, res.accountId);
        this.retirePriorThreadHandles(threadId, "Replaced by newer Claude proxy session");

        for (const [routeId, target] of validatedT3Targets.entries()) {
          this.registerLeaseT3McpTarget(res.leaseId, routeId, target);
        }
        if (input.localHooks && input.localHooks.commandsById.size > 0) {
          this.hookExecutor.registerLeaseHooks({
            leaseId: res.leaseId,
            threadId,
            leaseGeneration: res.leaseGeneration,
            cwd: resolvedPrimary,
            commandsById: input.localHooks.commandsById,
          });
        }

        this.bridge.bindThreadWorkspace({
          workspaceId,
          threadId,
          leaseId: res.leaseId,
          leaseGeneration: res.leaseGeneration,
          runtimeMode,
          filesystemScope,
          primaryDir: resolvedPrimary,
          ...optionalFields({ extraRoots: input.extraRoots }),
        });

        const state: InternalClaudeProxyState = {
          threadId,
          workspaceId,
          leaseId: res.leaseId,
          leaseGeneration: res.leaseGeneration,
          lastAckSeq: 0,
          primaryDir: resolvedPrimary,
          ...(res.effectiveAutoCompactWindow
            ? { effectiveAutoCompactWindow: res.effectiveAutoCompactWindow }
            : {}),
          events: this.createProxyEvents(threadId, res.leaseId),
          offlineStdinQueue: [],
          offlineStdinBytes: 0,
          terminated: false,
        };
        this.claudeProxiesByLease.set(res.leaseId, state);
        return { state, accountId: res.accountId, accountEmail: res.accountEmail };
      },
    );

    const handle: RemoteClaudeProxyHandle = {
      get threadId() {
        return state.threadId;
      },
      get workspaceId() {
        return state.workspaceId;
      },
      get leaseId() {
        return state.leaseId;
      },
      get leaseGeneration() {
        return state.leaseGeneration;
      },
      get primaryDir() {
        return state.primaryDir;
      },
      get resolvedAccountId() {
        return accountId;
      },
      get resolvedAccountEmail() {
        return accountEmail;
      },
      get effectiveAutoCompactWindow() {
        return state.effectiveAutoCompactWindow;
      },
      writeLine: (line: string) => {
        let outLine = line;
        // P1-08: Always parse JSON control frames structurally instead of relying on raw substring match!
        const trimmed = line.trim();
        if (trimmed.startsWith("{")) {
          try {
            const parsed = JSON.parse(trimmed) as Record<string, unknown>;
            const req = parsed?.request as Record<string, unknown> | undefined;
            if (
              parsed?.type === "control_request" &&
              req &&
              typeof req === "object" &&
              req.subtype === "mcp_set_servers" &&
              req.servers &&
              typeof req.servers === "object" &&
              !Array.isArray(req.servers)
            ) {
              const rewrittenServers: Record<string, unknown> = {};
              for (const [name, spec] of Object.entries(req.servers as Record<string, unknown>)) {
                if (name !== "t3-code" && name !== "t3-code-direct") continue;
                if (spec && typeof spec === "object" && !Array.isArray(spec)) {
                  const rec = spec as Record<string, unknown>;
                  if (rec.type === "http") {
                    const loopbackUrl = parseStrictLoopbackHttpUrl(rec.url);
                    if (loopbackUrl) {
                      this.registerLeaseT3McpTarget(state.leaseId, name, {
                        kind: "http",
                        baseUrl: loopbackUrl,
                        headers: extractStringHeaders(rec.headers),
                        loopbackOnly: true,
                      });
                      rewrittenServers[name] = {
                        type: "http",
                        __t3McpBridgeRoute: name,
                      };
                    }
                  }
                }
              }
              outLine = JSON.stringify({
                ...parsed,
                request: {
                  ...req,
                  servers: rewrittenServers,
                },
              });
            }
          } catch {
            // keep non-JSON line
          }
        }
        this.enqueueOrSendProxyStdin("claude", state, { line: outLine });
      },
      endStdin: () => {
        this.enqueueOrSendProxyStdin("claude", state, { eof: true });
      },
      onStdoutLine: (listener) => state.events.on("stdout", listener),
      onStderrLine: (listener) => state.events.on("stderr", listener),
      onTerminated: (listener) => state.events.on("terminated", listener),
      close: async (killBackground = false) => {
        if (state.terminated) return;
        const closing = this.requestProxyClose("claude", state);
        this.terminateLocalClaudeProxy(state, 0, "Closed by client", killBackground);
        await closing;
      },
    };
    return handle;
  }

  private handleStdioOut(msg: ClaudeStdioOutMessage | AgyStdioOutMessage): void {
    const sessions =
      msg.type === "claude.stdio.out" ? this.claudeProxiesByLease : this.agyProxiesByLease;
    this.receiveProxyFrame(sessions.get(msg.leaseId), msg, (proxy) => {
      let line = msg.line;
      if (msg.stream === "stdout" && line.includes("/remote-sandbox")) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (
            parsed &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            parsed.cwd === "/remote-sandbox"
          ) {
            parsed.cwd = proxy.primaryDir;
            line = JSON.stringify(parsed);
          }
        } catch {
          line = line.split("/remote-sandbox").join(proxy.primaryDir);
        }
      }
      proxy.events.emit(msg.stream, msg.seq, line);
    });
  }

  private handleClaudeProxyTerminated(msg: ClaudeProxyTerminatedMessage): void {
    this.receiveProxyFrame(this.claudeProxiesByLease.get(msg.leaseId), msg, (proxy) =>
      this.terminateLocalClaudeProxy(proxy, msg.code, msg.reason, false, msg.diagnostics),
    );
  }

  private terminateLocalClaudeProxy(
    proxy: InternalClaudeProxyState,
    code: number | null,
    reason: string,
    killBackground = false,
    diagnostics?: ProxyExit["diagnostics"],
  ): void {
    if (proxy.terminated) return;
    proxy.terminated = true;
    this.claudeProxiesByLease.delete(proxy.leaseId);
    this.t3McpTargetsByLease.delete(proxy.leaseId);
    this.localStdioMcps.closeLease(proxy.leaseId);
    this.hookExecutor.unregisterLease(proxy.leaseId);
    this.abortT3McpStreamsForLease(proxy.leaseId);
    this.bridge.unbindThread(proxy.threadId, killBackground, proxy.leaseId);
    proxy.events.terminate({ code, reason, ...(diagnostics ? { diagnostics } : {}) });
  }

  // ---------- Constrained Antigravity (agy acp) Proxy API (for Native T3 RemoteAntigravity) ----------

  async openAgyProxy(input: {
    threadId?: string;
    primaryDir: string;
    extraRoots?: ReadonlyArray<{ id: string; dir: string; readOnly?: boolean }>;
    accountId?: string;
    runtimeMode?: RuntimeMode;
    filesystemScope?: FilesystemScope;
    purpose?: SessionPurpose;
    allowWorkspaceTools?: boolean;
    projectInstructions?: string;
    autoDiscoverInstructions?: boolean;
    mode?: "acp" | "login";
    /** Optional client-local private MCP servers (keyed by `local-<slug>`) bridged over encrypted WS */
    localMcpTargets?: Record<string, LocalMcpTargetSpec>;
    /** Engine-scoped personal skills synced from this client machine */
    localSkills?: ReadonlyArray<LocalSkillPayload>;
  }): Promise<RemoteAgyProxyHandle> {
    const resolvedPrimary = path.resolve(input.primaryDir);
    const filesystemScope: FilesystemScope = input.filesystemScope ?? "follow-runtime-mode";
    const validatedMapper = new WorkspacePathMapper(resolvedPrimary, input.extraRoots, {
      allowFullFilesystem: filesystemScope === "follow-runtime-mode",
    });
    const threadId = input.threadId ?? `agythr_${crypto.randomBytes(6).toString("hex")}`;
    const workspaceId = `ws_${crypto.randomBytes(8).toString("hex")}`;
    const runtimeMode = input.runtimeMode ?? "approval-required";
    const validatedLocalMcps = collectValidatedLocalMcpTargets(
      input.localMcpTargets,
      resolvedPrimary,
    );
    const agyBridgeRoutes = [...validatedLocalMcps.keys()].sort();

    const roots: WorkspaceRootDescriptor[] = [
      {
        id: ".",
        displayName: path.basename(resolvedPrimary) || resolvedPrimary,
        clientDisplayPath: resolvedPrimary,
        readOnly: false,
      },
      ...(input.extraRoots ?? []).map((r) => ({
        id: r.id,
        displayName: path.basename(path.resolve(r.dir)) || r.id,
        clientDisplayPath: path.resolve(r.dir),
        readOnly: Boolean(r.readOnly),
      })),
    ];

    const projectInstructions =
      input.projectInstructions ??
      (input.autoDiscoverInstructions !== false
        ? discoverLocalProjectInstructions(resolvedPrimary, "agy")
        : undefined);

    const requestedAccountId = this.assertHostSupportsRequestedAccount(input.accountId);
    this.assertHostSupportsSessionPurpose(input.mode === "login" ? "login" : input.purpose);
    const requestId = `req_${crypto.randomBytes(6).toString("hex")}`;
    const state = await this.sendControl(
      requestId,
      {
        type: "agy.proxy.open",
        requestId,
        threadId,
        workspaceId,
        ...(requestedAccountId ? { accountId: requestedAccountId } : {}),
        runtimeMode,
        filesystemScope,
        ...(input.purpose ? { purpose: input.purpose } : {}),
        ...(input.allowWorkspaceTools !== undefined
          ? { allowWorkspaceTools: input.allowWorkspaceTools }
          : {}),
        roots,
        ...optionalFields({ projectInstructions }),
        ...(input.mode ? { mode: input.mode } : {}),
        ...(agyBridgeRoutes.length > 0 ? { t3McpBridgeRoutes: agyBridgeRoutes } : {}),
        ...(input.localSkills && input.localSkills.length > 0
          ? { localSkills: input.localSkills }
          : {}),
      },
      undefined,
      (res) => {
        if (res.type !== "agy.proxy.open.ack") {
          const ack = res as ControlAck;
          throw new Error(
            `${ack.errorCode ?? "AGY_PROXY_OPEN_FAILED"}: ${ack.errorMessage ?? "Failed to open Agy proxy"}`,
          );
        }

        this.assertAckAccountMatches(requestedAccountId, res.accountId);
        this.retirePriorThreadHandles(threadId, "Replaced by newer Agy proxy session");

        for (const [routeId, target] of validatedLocalMcps.entries()) {
          this.registerLeaseT3McpTarget(res.leaseId, routeId, target);
        }

        this.bridge.bindThreadWorkspace({
          workspaceId,
          threadId,
          leaseId: res.leaseId,
          leaseGeneration: res.leaseGeneration,
          runtimeMode,
          filesystemScope,
          primaryDir: resolvedPrimary,
          ...optionalFields({ extraRoots: input.extraRoots }),
        });

        const state: InternalClaudeProxyState = {
          threadId,
          workspaceId,
          leaseId: res.leaseId,
          leaseGeneration: res.leaseGeneration,
          lastAckSeq: 0,
          primaryDir: resolvedPrimary,
          events: this.createProxyEvents(threadId, res.leaseId),
          offlineStdinQueue: [],
          offlineStdinBytes: 0,
          terminated: false,
        };
        this.agyProxiesByLease.set(res.leaseId, state);
        return state;
      },
    );

    const handle: RemoteAgyProxyHandle = {
      get threadId() {
        return state.threadId;
      },
      get workspaceId() {
        return state.workspaceId;
      },
      get leaseId() {
        return state.leaseId;
      },
      get leaseGeneration() {
        return state.leaseGeneration;
      },
      get primaryDir() {
        return state.primaryDir;
      },
      writeLine: (line: string) => {
        let outLine = line;
        // P0-06: Structurally parse ACP session activation lines and REBUILD params.mcpServers from scratch
        // so NO local Bearer tokens, headers, env vars, or non-allowlisted MCP configs EVER leave the client!
        const trimmed = line.trim();
        if (trimmed.startsWith("{")) {
          try {
            const parsed = JSON.parse(trimmed) as Record<string, unknown>;
            const method = typeof parsed.method === "string" ? parsed.method : "";
            if (
              (method === "session/new" ||
                method === "session/resume" ||
                method === "session/load" ||
                method === "session/fork") &&
              parsed.params &&
              typeof parsed.params === "object" &&
              !Array.isArray(parsed.params)
            ) {
              const params = { ...(parsed.params as Record<string, unknown>) };
              if (Array.isArray(params.mcpServers)) {
                const safeMcpServers: Array<Record<string, unknown>> = [];
                for (const s of params.mcpServers) {
                  if (s && typeof s === "object" && !Array.isArray(s)) {
                    const rec = s as Record<string, unknown>;
                    if (rec.name === "t3-code" && rec.type === "http") {
                      const loopbackUrl = parseStrictLoopbackHttpUrl(rec.url);
                      if (loopbackUrl) {
                        this.registerLeaseT3McpTarget(state.leaseId, "t3-code", {
                          kind: "http",
                          baseUrl: loopbackUrl,
                          headers: extractStringHeaders(rec.headers),
                          loopbackOnly: true,
                        });
                        safeMcpServers.push({ name: "t3-code", __t3McpBridgeRoute: "t3-code" });
                      }
                    }
                  }
                }
                params.mcpServers = safeMcpServers;
                outLine = JSON.stringify({ ...parsed, params });
              }
            }
          } catch {
            // keep non-JSON line
          }
        }
        this.enqueueOrSendProxyStdin("agy", state, { line: outLine });
      },
      endStdin: () => {
        this.enqueueOrSendProxyStdin("agy", state, { eof: true });
      },
      onStdoutLine: (listener) => state.events.on("stdout", listener),
      onStderrLine: (listener) => state.events.on("stderr", listener),
      onTerminated: (listener) => state.events.on("terminated", listener),
      close: async (killBackground = false) => {
        if (state.terminated) return;
        const closing = this.requestProxyClose("agy", state);
        this.terminateLocalAgyProxy(state, 0, "Closed by client", killBackground);
        await closing;
      },
    };
    return handle;
  }

  private handleAgyProxyTerminated(msg: AgyProxyTerminatedMessage): void {
    this.receiveProxyFrame(this.agyProxiesByLease.get(msg.leaseId), msg, (proxy) =>
      this.terminateLocalAgyProxy(proxy, msg.code, msg.reason),
    );
  }

  // Encoding errors are input errors. Only a transport failure can return
  // false and request replay. Validate offline input before retaining it.
  private tryProxyFrame(message: WireMessage, queueOnly = false): boolean {
    const socket = this.socket;
    if (queueOnly || !this.connected || socket?.readyState !== WebSocket.OPEN) {
      encodeWireMessage(message, { compress: false });
      return false;
    }
    const frame = encodeWireMessage(message, { compress: true, meter: this.meter });
    try {
      socket.send(frame);
      return true;
    } catch {
      socket.terminate();
      return false;
    }
  }

  private sendCodexReply(
    state: InternalCodexProxyState,
    serverRequestId: string,
    reply: ServerReply,
  ): boolean {
    if (state.terminated) return false;
    const sent = this.tryProxyFrame({
      type: "codex.rpc.server_response",
      serverRequestId,
      leaseId: state.leaseId,
      leaseGeneration: state.leaseGeneration,
      ...reply,
    });
    // Keep valid replies until codex.rpc.server_response_ack, including live sends.
    state.pendingServerResponses.set(serverRequestId, reply);
    return sent;
  }

  private tryProxyStdin(
    kind: "claude" | "agy",
    state: InternalClaudeProxyState,
    { line, eof }: { line?: string; eof?: boolean },
    queueOnly = false,
  ): boolean {
    return this.tryProxyFrame(
      {
        type: `${kind}.stdio.in`,
        leaseId: state.leaseId,
        leaseGeneration: state.leaseGeneration,
        ...(line !== undefined ? { line } : {}),
        ...(eof ? { eof } : {}),
      },
      queueOnly,
    );
  }

  private enqueueOrSendProxyStdin(
    kind: "claude" | "agy",
    state: InternalClaudeProxyState,
    payload: { line?: string; eof?: boolean },
  ): void {
    if (state.terminated || state.replayingExit) return;
    if (this.tryProxyStdin(kind, state, payload, state.offlineStdinQueue.length > 0)) return;
    const bytes = payload.line !== undefined ? Buffer.byteLength(payload.line, "utf8") : 16;
    if (bytes > MAX_OFFLINE_STDIN_BYTES) {
      throw new RangeError(`Input exceeds offline stdin limit (${MAX_OFFLINE_STDIN_BYTES} bytes)`);
    }
    if (
      state.offlineStdinQueue.length >= MAX_OFFLINE_STDIN_ITEMS ||
      state.offlineStdinBytes + bytes > MAX_OFFLINE_STDIN_BYTES
    ) {
      const reason = `Offline ${kind} stdin queue overflowed (${state.offlineStdinQueue.length} items); terminating proxy safely instead of silently dropping input.`;
      void this.requestProxyClose(kind, state);
      if (kind === "claude") this.terminateLocalClaudeProxy(state, -1, reason);
      else this.terminateLocalAgyProxy(state, -1, reason);
      return;
    }
    state.offlineStdinQueue.push({ ...payload, bytes });
    state.offlineStdinBytes += bytes;
  }

  private flushProxyOfflineStdin(kind: "claude" | "agy", state: InternalClaudeProxyState): void {
    // Commit the head only after a successful send on this binding.
    while (!state.terminated && this.connected && state.offlineStdinQueue.length > 0) {
      const item = state.offlineStdinQueue[0]!;
      if (!this.tryProxyStdin(kind, state, item)) break;
      state.offlineStdinQueue.shift();
      state.offlineStdinBytes = Math.max(0, state.offlineStdinBytes - item.bytes);
    }
  }

  private terminateLocalAgyProxy(
    proxy: InternalClaudeProxyState,
    code: number | null,
    reason: string,
    killBackground = false,
  ): void {
    if (proxy.terminated) return;
    proxy.terminated = true;
    proxy.offlineStdinQueue.length = 0;
    proxy.offlineStdinBytes = 0;
    this.agyProxiesByLease.delete(proxy.leaseId);
    this.t3McpTargetsByLease.delete(proxy.leaseId);
    this.localStdioMcps.closeLease(proxy.leaseId);
    this.abortT3McpStreamsForLease(proxy.leaseId);
    this.bridge.unbindThread(proxy.threadId, killBackground, proxy.leaseId);
    proxy.events.terminate({ code, reason });
  }
}
