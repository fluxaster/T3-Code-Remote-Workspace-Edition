import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { WebSocketServer, WebSocket } from "ws";
import {
  MAX_WIRE_FRAME_BYTES,
  SequenceReplayBuffer,
  TrafficMeter,
  decodeWireMessage,
  encodeWireMessage,
} from "../protocol/codec.ts";
import {
  encodeRemoteAccessKey,
  extractBearerAccessKey,
  isStandardApiKey,
} from "../protocol/accessKey.ts";
import {
  forkRemoteClaudeSession,
  getRemoteClaudeSessionMessages,
  getRemoteClaudeSubagentMessages,
} from "./claudeHistoryStore.ts";
import {
  PROTOCOL_VERSION,
  type AgentEngineKind,
  type AgentEventPayload,
  type AgyProxyOpenRequest,
  type AgyProxyTerminatedMessage,
  type AgyStdioOutMessage,
  type ClaudeProxyOpenRequest,
  type ClaudeProxyTerminatedMessage,
  type ClaudeStdioOutMessage,
  type ClientCapabilities,
  type CodexProxyOpenRequest,
  type CodexRpcNotifyMessage,
  type CodexRpcServerRequestMessage,
  type CodexRpcTerminatedMessage,
  type ControlAck,
  type HelloAck,
  type HelloError,
  type HostCapabilities,
  type HostEventMessage,
  type LeaseResumeOutcome,
  type RemoteAccountSummary,
  type RemoteProviderLimitsSnapshot,
  type SessionPurpose,
  type T3McpHttpRequestMessage,
  type T3McpHttpResponseMessage,
  type ThreadOpenRequest,
  type WireMessage,
  type WorkspaceRpcRequest,
  type WorkspaceRpcResponse,
  type WorkspaceToolName,
} from "../protocol/types.ts";
import { AgyProxySession } from "./agyProxySession.ts";
import { ClaudeProxySession } from "./claudeProxySession.ts";
import { ClaudeCodeRunner } from "./claudeRunner.ts";
import { CodexProxySession } from "./codexProxySession.ts";
import { CodexAppServerRunner, type AgentRunner } from "./codexRunner.ts";
import { EgressGuard } from "./egressGuard.ts";
import { sanitizeAllowedMcpBridgeRoutes } from "./sharedCatalogMaterializer.ts";
import { isLocalCustomMcpRouteId } from "../protocol/types.ts";
import {
  AdminStore,
  isDirectLoopbackRequest,
  isLoopbackSocketAddress,
  isValidAccountId,
  resolveHttpClientIp,
} from "./adminStore.ts";
import {
  handleAdminWebHttp,
  type ActiveConnectionView,
  type ActiveLeaseView,
  type AdminHostBridge,
  type EngineAccountAdminView,
} from "./adminHttp.ts";
import { EngineLoginManager } from "./engineLoginManager.ts";
import { ProviderLimitsProber, readLocalAccountEmail } from "./providerLimits.ts";
import {
  bumpAccountAuthEpoch,
  isAccountLoginActive,
  releaseAccountLogin,
  resolvePrimaryWorkspaceKey,
  resolveSessionWorkspaceLayout,
  tryAcquireAccountLogin,
} from "./accountAuthSync.ts";

/**
 * Normalizes Antigravity / Gemini ACP usage payloads to match T3 native ACP adapter
 * (`packages/provider-acp/src/server/adapter.ts:427-452`):
 * - For ACP split payloads (`cachedReadTokens` present): `inputTokens` is non-cached input (already including
 *   `cachedWriteTokens`), so total input is `rawIn + cachedRead`, and `outputTokens` ALREADY includes `thoughtTokens`.
 * - Preserves explicit numeric zero values in final responses so stale streaming figures are never substituted.
 */
export function normalizeAgyAcpUsage(uObj: Record<string, unknown>): {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  hasExplicitInput: boolean;
  hasExplicitOutput: boolean;
  hasExplicitCachedRead: boolean;
  hasExplicitCachedWrite: boolean;
  hasExplicitTotal: boolean;
} {
  const numOrUndef = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = uObj[k];
      if (typeof v === "number" && Number.isFinite(v)) return Math.max(0, Math.floor(v));
    }
    return undefined;
  };
  const rawInOpt = numOrUndef("inputTokens", "input_tokens");
  const rawOutOpt = numOrUndef("outputTokens", "output_tokens");
  const cachedReadOpt = numOrUndef(
    "cachedReadTokens",
    "cached_read_tokens",
    "cacheReadInputTokens",
    "cachedTokens",
    "cached_tokens",
  );
  const cachedWriteOpt = numOrUndef(
    "cachedWriteTokens",
    "cached_write_tokens",
    "cacheCreationInputTokens",
  );
  const explicitTotalOpt = numOrUndef("totalTokens", "total_tokens");

  const rawIn = rawInOpt ?? 0;
  const rawOut = rawOutOpt ?? 0;
  const cachedRead = cachedReadOpt ?? 0;
  const cachedWrite = cachedWriteOpt ?? 0;

  const hasAcpSplitField =
    uObj.cachedReadTokens !== undefined || uObj.cached_read_tokens !== undefined;
  const inputTokens = hasAcpSplitField
    ? rawIn + cachedRead
    : Math.max(rawIn, cachedRead + cachedWrite);
  const outputTokens = rawOut;
  const cachedTokens = Math.min(inputTokens, cachedRead);
  const cacheWriteTokens = Math.min(Math.max(0, inputTokens - cachedTokens), cachedWrite);
  const computedTotal = inputTokens + outputTokens;
  const totalTokens =
    explicitTotalOpt !== undefined ? Math.max(explicitTotalOpt, computedTotal) : computedTotal;

  return {
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheWriteTokens,
    totalTokens,
    hasExplicitInput: rawInOpt !== undefined || cachedReadOpt !== undefined,
    hasExplicitOutput: rawOutOpt !== undefined,
    hasExplicitCachedRead: cachedReadOpt !== undefined,
    hasExplicitCachedWrite: cachedWriteOpt !== undefined,
    hasExplicitTotal: explicitTotalOpt !== undefined,
  };
}

export interface PairedDeviceRecord {
  deviceId: string;
  deviceName: string;
  tokenHash: string;
  createdAt: string;
  revoked: boolean;
}

export class DeviceRegistry {
  private readonly devices = new Map<string, PairedDeviceRecord>();
  private readonly storePath?: string;

  constructor(storePath?: string) {
    this.storePath = storePath;
    this.reload();
  }

  reload(): void {
    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    const raw = JSON.parse(fs.readFileSync(this.storePath, "utf8")) as {
      devices?: PairedDeviceRecord[];
    };
    this.devices.clear();
    for (const d of raw.devices ?? []) {
      this.devices.set(d.deviceId, d);
    }
  }

  private persist(): void {
    if (!this.storePath) return;
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true, mode: 0o700 });
    const data = JSON.stringify({ devices: [...this.devices.values()] }, null, 2);
    const tmp = `${this.storePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, data, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.storePath);
  }

  static hashToken(token: string): string {
    return crypto.createHash("sha256").update(token, "utf8").digest("hex");
  }

  pairDevice(
    deviceId: string,
    deviceName: string,
    explicitToken?: string,
  ): { deviceId: string; token: string } {
    const token = explicitToken ?? `t3rw_${crypto.randomBytes(24).toString("base64url")}`;
    this.devices.set(deviceId, {
      deviceId,
      deviceName,
      tokenHash: DeviceRegistry.hashToken(token),
      createdAt: new Date().toISOString(),
      revoked: false,
    });
    this.persist();
    return { deviceId, token };
  }

  revokeDevice(deviceId: string): boolean {
    const rec = this.devices.get(deviceId);
    if (!rec) return false;
    rec.revoked = true;
    this.persist();
    return true;
  }

  verify(deviceId: string, token: string): "ok" | "revoked" | "invalid" {
    const rec = this.devices.get(deviceId);
    if (!rec) return "invalid";
    if (rec.revoked) return "revoked";
    const provided = Buffer.from(DeviceRegistry.hashToken(token), "hex");
    const expected = Buffer.from(rec.tokenHash, "hex");
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
      return "invalid";
    }
    return "ok";
  }

  listDevices(): Array<Omit<PairedDeviceRecord, "tokenHash">> {
    return [...this.devices.values()].map(({ tokenHash: _ignored, ...rest }) => rest);
  }
}

interface PendingReverseRpc {
  opId: string;
  leaseId: string;
  resolve: (res: WorkspaceRpcResponse) => void;
  timer: NodeJS.Timeout;
}

type ProxyReplayFrame =
  | (CodexRpcNotifyMessage & { seq: number })
  | CodexRpcServerRequestMessage
  | CodexRpcTerminatedMessage
  | ClaudeStdioOutMessage
  | ClaudeProxyTerminatedMessage
  | AgyStdioOutMessage
  | AgyProxyTerminatedMessage;

interface ActiveTurnTracker {
  startedAtMs: number;
  billableTurnId?: string;
  captureTranscript: boolean;
  flushed: boolean;
  prompt: string;
  responseParts: string[];
  responseLen: number;
  itemTexts: Map<string, string>;
  itemTextLen: number;
  plainSegmentSeq: number;
  lastResponseKey?: string;
  claudeAssistantUsageById?: Map<string, { input: number; output: number; cached: number; cacheWrite: number }>;
  claudeAnonMsgSeq: number;
  model: string;
  tools: Set<string>;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  contextTokens?: number;
  primaryThreadId?: string;
  nativeTurnId?: string;
  agyPromptRpcId?: string | number;
  agySessionId?: string;
}

interface ActiveLease {
  mode: "runner" | "codex-proxy" | "claude-proxy" | "agy-proxy";
  engine: AgentEngineKind;
  accountId: string;
  leaseId: string;
  leaseGeneration: number;
  /** Canonical owner bucket: `<keyId>::<clientId>` for standard API Keys, or legacy `deviceId` */
  deviceId: string;
  keyId: string | null;
  keyName: string;
  clientId: string;
  deviceName: string;
  clientIp: string;
  isDirectLoopback: boolean;
  startedAt: string;
  /** Exact connectionId currently owning this lease; null while disconnected or un-resumed (Fixes P0-R1!) */
  boundConnectionId: string | null;
  threadId: string;
  workspaceId: string;
  callbackSecret: string;
  runner?: AgentRunner;
  codexProxy?: CodexProxySession;
  claudeProxy?: ClaudeProxySession;
  agyProxy?: AgyProxySession;
  replayBuffer: SequenceReplayBuffer<HostEventMessage>;
  proxyReplayBuffer?: SequenceReplayBuffer<ProxyReplayFrame>;
  lastActivityMs: number;
  disconnectedAtMs?: number;
  expiryTimer?: NodeJS.Timeout;
  destroyed: boolean;
  /** Resolved persistent workspace directory retained by this lease (ref-counted until true process exit) */
  retainedWorkspaceDir?: string | null;
  /** Exclusive login owner token when this lease is a remote client-initiated Agy login session */
  agyLoginOwner?: string;
  allowedMcpBridgeRoutes?: Set<string>;
  activeTurn?: ActiveTurnTracker;
  lastCodexCumulativeByThread?: Map<string, { input: number; output: number; cached: number; total: number }>;
  evictedCodexSubagents?: Set<string>;
  resumedCodexThreads?: Set<string>;
}

interface PendingT3McpStream {
  leaseId: string;
  leaseGeneration: number;
  routeId: string;
  res: http.ServerResponse;
  state: "WAIT_HEAD" | "STREAMING" | "ENDED";
  headersSent: boolean;
  ended: boolean;
  totalBytes: number;
  timer: NodeJS.Timeout;
  onClientClose: () => void;
}

interface ClientConnection {
  connectionId: string;
  /** Canonical owner bucket: `<keyId>::<clientId>` for standard API Keys, or legacy `deviceId` */
  deviceId: string;
  keyId: string | null;
  keyName: string;
  clientId: string;
  deviceName: string;
  clientIp: string;
  isDirectLoopback: boolean;
  connectedAt: string;
  socket: WebSocket;
  capabilities: ClientCapabilities;
  meter: TrafficMeter;
  pendingRpcs: Map<string, PendingReverseRpc>;
  pendingT3McpStreams: Map<string, PendingT3McpStream>;
  lastSeenMs: number;
}

type CredentialAuthResult =
  | {
      ok: true;
      kind: "api-key" | "legacy";
      ownerId: string;
      keyId: string | null;
      keyName: string;
      clientId: string;
      syncBucketKey: string;
    }
  | {
      ok: false;
      httpStatus: 401 | 403;
      errorCode: "AUTH_INVALID" | "DEVICE_REVOKED";
      message: string;
    };

export interface RemoteWorkspaceHostOptions {
  host?: string;
  port?: number;
  hostName?: string;
  dataDir?: string;
  adminPassword?: string;
  registry: DeviceRegistry;
  codexAuthSourceDir: string;
  codexExecutable?: string;
  claudeExecutable?: string;
  claudeProxyUrl?: string;
  claudeProxyVerified?: boolean;
  claudeConfigDir?: string;
  agyExecutable?: string;
  agyAuthDir?: string;
  /** Mandatory outbound proxy URL for ALL Agent runners on Host (e.g. socks5h://127.0.0.1:1080) */
  egressProxyUrl?: string;
  /** Fail-closed expected exit IP (e.g. "203.0.113.10"); Host refuses to spawn Codex/Claude/Agy if mismatched */
  requireExitIp?: string;
  /**
   * Opt-in flag allowing direct host internet egress when NO `egressProxyUrl`/`requireExitIp` is configured
   * (for standalone overseas VPS deployments). Default is `false` (fail-closed for Claude/Agy/logins/limits).
   * Ignored whenever `egressGuard` is configured (configured proxy/IP pinning always wins).
   */
  allowDirectEgress?: boolean;
  /** Optional custom IP verifier for deterministic tests */
  egressVerifier?: (httpProxyUrl: string) => Promise<string>;
  mcpBridgeScriptPath: string;
  disconnectGraceMs?: number;
  rpcTimeoutMs?: number;
  /** Max simultaneous live runners per device (protects 2.4GB VPS from OOM) */
  maxActiveRunnersPerDevice?: number;
  /** Max simultaneous live runners across ALL devices combined on this Host (Fixes P1-R8!) */
  maxTotalActiveRunners?: number;
  /** Idle runner reaper threshold in ms (default 30 min) */
  idleRunnerTtlMs?: number;
  runnerFactory?: (opts: {
    engine: "codex" | "claude";
    leaseId: string;
    deviceId: string;
    threadId: string;
    workspaceId: string;
    req: ThreadOpenRequest;
    clientCaps: ClientCapabilities;
    callbackUrl: string;
    callbackSecret: string;
    onEvent: (ev: AgentEventPayload) => void;
  }) => Promise<AgentRunner>;
}

const VALID_ENGINES = new Set<string>(["codex", "claude"]);

export class RemoteWorkspaceHost {
  readonly hostId = `host_${crypto.randomBytes(6).toString("hex")}`;
  readonly adminStore: AdminStore;
  private readonly loginManager = new EngineLoginManager();
  private readonly limitsProber = new ProviderLimitsProber();
  private readonly ephemeralAdminDir?: string;
  private readonly opts: RemoteWorkspaceHostOptions;
  private readonly httpServer: http.Server;
  private readonly wss: WebSocketServer;
  private readonly internalCallbackServer: http.Server;
  private readonly adminToken = crypto.randomBytes(24).toString("hex");
  private callbackPort = 0;
  private listenPort = 0;

  private readonly connectionsByDevice = new Map<string, ClientConnection>();
  private readonly incomingSockets = new Set<WebSocket>();
  /** Nested Map<deviceId, Map<threadId, ActiveLease>> eliminates string-concatenation key collisions (P0-04) */
  private readonly leasesByDevice = new Map<string, Map<string, ActiveLease>>();
  private readonly leasesById = new Map<string, ActiveLease>();
  /** Per-(deviceId, threadId) open lock serializes concurrent thread.open calls (P0-04) */
  private readonly openingLocks = new Map<string, Promise<void>>();
  /** Per-(deviceId, threadId) closing barrier so a new open NEVER races an in-flight destroyLease on the same thread */
  private readonly closingLeasesByThread = new Map<string, Promise<unknown>>();
  /** Reference count of starting / active / closing leases per resolved persistent workspace directory */
  private readonly activeWorkspaceRefCount = new Map<string, number>();
  /** Resolved persistent workspace directories queued for deletion as soon as their refCount reaches 0 */
  private readonly pendingWorkspacePurges = new Set<string>();
  /** Resolved persistent workspace directories currently undergoing async deletion (value resolves true iff deleted) */
  private readonly deletingWorkspacePromises = new Map<string, Promise<boolean>>();
  /** Monotonic workspace generation bumped on every purge so new sessions never enter a dying workspace dir */
  private workspaceGeneration = 0;
  /** Persistent cross-lease Codex cumulative token baselines keyed by engine:accountId:nativeThreadId */
  private readonly codexCumulativeBaselineByNativeThread = new Map<
    string,
    { input: number; output: number; cached: number; total: number }
  >();
  private codexBaselinesDirty = false;
  private codexBaselinesFlushTimer?: NodeJS.Timeout;
  /** Tracks latest open sequence per (deviceId, threadId) so superseded queued opens skip spawning */
  private readonly latestOpenTicket = new Map<string, number>();
  private openTicketCounter = 0;
  /** Reserved Runner slots per device during async init (fixes concurrent quota bypass!) */
  private readonly reservedRunnersByDevice = new Map<string, number>();
  /** Reserved Runner slots per API key during async init (prevents multi-device key concurrency race!) */
  private readonly reservedRunnersByKey = new Map<string, number>();
  /** Closing Runner slots per API key during async shutdown (Fixes P1-01!) */
  private readonly closingRunnersByKey = new Map<string, number>();
  /** Number of leases currently shutting down (Fixes P1-12 closing-peak OOM bypass!) */
  private closingLeasesCount = 0;
  /** P0-R4-02 + P1-04: Stubborn runners whose close() timed out retain closing slots, workspace refs, login locks & background reaper until confirmed exited! */
  private readonly leakedClosingRunners = new Map<
    string,
    {
      leaseId: string;
      keyId: string | null;
      deviceId: string;
      threadId: string;
      runner: AgentRunner;
      retrying: boolean;
      timer?: NodeJS.Timeout;
      onRealExit: () => void;
    }
  >();
  /** Active concurrent client Cloud Sync uploads (caps RAM on 768M VPS, Fixes P1-14!) */
  private activeSyncUploads = 0;
  /** Active concurrent client Cloud Sync downloads (Fixes P1-R2-08!) */
  private activeSyncDownloads = 0;
  /** True once stop() begins; blocks new upgrades & in-flight lease commits (fixes P1-10). */
  private stopping = false;
  /** Monotonic generation incremented on every egress violation so in-flight opens never commit (Fixes P0-R2-02!) */
  private egressGeneration = 0;
  /** Last timestamp periodic retention prune ran */
  private lastPruneAtMs = 0;
  /** Cached detected agy version on Host */
  private agyDetectedVersion?: string;
  /** Short-lived termination tombstones so offline proxy crashes still deliver codex.rpc.terminated on reconnect (Fixes P0-R2!) */
  private readonly terminatedProxyTombstones = new Map<
    string,
    {
      deviceId: string;
      threadId: string;
      workspaceId: string;
      frame: CodexRpcTerminatedMessage | ClaudeProxyTerminatedMessage | AgyProxyTerminatedMessage;
      recordedAtMs: number;
    }
  >();
  private readonly egressGuard?: EgressGuard;
  private readonly hostSessionDir: string;
  private readonly workspaceRootDir: string;
  private idleReaperTimer?: NodeJS.Timeout;

  constructor(opts: RemoteWorkspaceHostOptions) {
    this.opts = opts;
    if (!opts.dataDir) {
      this.ephemeralAdminDir = path.join(os.tmpdir(), "t3-rw-admin", this.hostId);
    }
    this.adminStore = new AdminStore(
      opts.dataDir ?? this.ephemeralAdminDir!,
      opts.adminPassword ?? process.env.T3_RW_ADMIN_PASSWORD,
    );
    if (opts.egressProxyUrl || opts.requireExitIp) {
      this.egressGuard = new EgressGuard({
        proxyUrl: opts.egressProxyUrl,
        requireExitIp: opts.requireExitIp,
        customVerifier: opts.egressVerifier,
        onEgressViolation: (reason) => {
          // P0-05 + P0-R2-02 + P1-09 + P0-01: Increment egressGeneration FIRST, kill logins, limits probes & live leases, then non-fatal audit!
          this.egressGeneration += 1;
          this.loginManager.stopAll(`Egress safety violation: ${reason}`);
          void this.limitsProber.stopAll().catch(() => {});
          const live = [...this.leasesById.values()];
          for (const lease of live) {
            void this.destroyLease(lease, `Egress safety violation: ${reason}`);
          }
          this.adminStore.safeRecordAudit("egress", "egress.violation", "error", "system", "127.0.0.1", reason);
        },
      });
    }
    this.hostSessionDir = path.join(os.tmpdir(), "t3-sessions", this.hostId);
    this.workspaceRootDir = path.resolve(opts.dataDir ?? this.ephemeralAdminDir!, "workspaces");
    this.loadWorkspacePurgeState();
    this.loadCodexUsageBaselines();

    this.httpServer = http.createServer((req, res) => {
      void this.handlePublicHttp(req, res).catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Internal Server Error" }));
        }
      });
    });
    this.httpServer.keepAliveTimeout = 60_000;
    this.httpServer.headersTimeout = 65_000;
    this.httpServer.on("connection", (socket) => {
      socket.setNoDelay(true);
    });

    this.wss = new WebSocketServer({
      server: this.httpServer,
      path: "/ws",
      maxPayload: MAX_WIRE_FRAME_BYTES,
      verifyClient: ({ req }, done) => {
        if (this.stopping) {
          done(false, 503, "Host shutting down");
          return;
        }
        // Zero-trust upgrade check: enforce IP policy and reject invalid/revoked keys BEFORE upgrading WebSocket!
        // Direct legacy clients without Authorization header still authenticate via `hello`.
        const clientIp = resolveHttpClientIp(req);
        const directLoopback = isDirectLoopbackRequest(req);
        const globalIp = this.adminStore.checkGlobalIpAllowed(clientIp, directLoopback);
        if (!globalIp.allowed) {
          this.adminStore.observeIp(clientIp, { authFailure: true });
          this.adminStore.safeRecordAudit("ip", "ws.ip_blocked", "warn", "anonymous", clientIp, globalIp.reason);
          done(false, 403, "IP Blocked");
          return;
        }
        const authHeader = req.headers.authorization;
        const isProxied = Boolean(
          req.headers["x-forwarded-for"] || req.headers["x-real-ip"] || req.headers["forwarded"],
        );
        if (authHeader !== undefined) {
          const bearer = extractBearerAccessKey(authHeader, req.headers["x-t3rw-client-id"]);
          if (!bearer) {
            this.adminStore.observeIp(clientIp, { authFailure: true });
            done(false, 401, "Unauthorized");
            return;
          }
          const verdict = this.authenticateCredential(
            bearer.token,
            bearer.deviceId,
            clientIp,
            directLoopback,
          );
          if (!verdict.ok) {
            this.adminStore.observeIp(clientIp, { authFailure: true });
            this.adminStore.safeRecordAudit("auth", "ws.upgrade_denied", "warn", bearer.deviceId || "api-key", clientIp, verdict.message);
            done(false, verdict.httpStatus, verdict.httpStatus === 403 ? "Forbidden" : "Unauthorized");
            return;
          }
        } else if (isProxied) {
          done(false, 404, "Not Found");
          return;
        }
        done(true);
      },
    });
    this.wss.on("connection", (socket, req) => this.handleIncomingSocket(socket, req));

    // Loopback-only HTTP server handling BOTH:
    //  1) POST /rpc from session MCP stdio bridges (authenticated by per-lease callbackSecret)
    //  2) POST /admin/{pair,revoke,devices,keys/*,password/set} from local host CLI (authenticated by admin.token 0600)
    this.internalCallbackServer = http.createServer((req, res) => {
      void this.handleInternalHttp(req, res);
    });
    this.internalCallbackServer.keepAliveTimeout = 60_000;
    this.internalCallbackServer.on("connection", (socket) => {
      socket.setNoDelay(true);
    });
  }

  get port(): number {
    return this.listenPort;
  }

  get adminPort(): number {
    return this.callbackPort;
  }

  get adminSecret(): string {
    return this.adminToken;
  }

  get url(): string {
    const host = this.opts.host ?? "127.0.0.1";
    return `ws://${host === "0.0.0.0" ? "127.0.0.1" : host}:${this.listenPort}/ws`;
  }

  private static isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err: unknown) {
      return (err as NodeJS.ErrnoException)?.code === "EPERM";
    }
  }

  private getWorkspaceStateFilePath(): string {
    return path.join(this.workspaceRootDir, ".workspace-state.json");
  }

  private getActiveWorkspaceRootDir(): string {
    return this.workspaceGeneration > 0
      ? path.join(this.workspaceRootDir, `g${this.workspaceGeneration}`)
      : this.workspaceRootDir;
  }

  private loadWorkspacePurgeState(): void {
    const file = this.getWorkspaceStateFilePath();
    if (!fs.existsSync(file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
        generation?: unknown;
        pendingPurges?: unknown;
      };
      if (typeof parsed.generation === "number" && Number.isInteger(parsed.generation) && parsed.generation >= 0) {
        this.workspaceGeneration = parsed.generation;
      }
      if (Array.isArray(parsed.pendingPurges)) {
        for (const p of parsed.pendingPurges) {
          if (typeof p === "string" && p.trim()) {
            const resolved = path.resolve(p);
            const rel = path.relative(this.workspaceRootDir, resolved);
            if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
              this.pendingWorkspacePurges.add(resolved);
            }
          }
        }
      }
    } catch {
      // ignore corrupted state file
    }
  }

  private getCodexBaselinesFilePath(): string {
    return path.resolve(this.opts.dataDir ?? this.ephemeralAdminDir!, "codex-usage-baselines.json");
  }

  private loadCodexUsageBaselines(): void {
    const file = this.getCodexBaselinesFilePath();
    if (!fs.existsSync(file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      for (const [k, v] of Object.entries(parsed)) {
        if (this.codexCumulativeBaselineByNativeThread.size >= 4096) break;
        if (!v || typeof v !== "object" || Array.isArray(v)) continue;
        const o = v as Record<string, unknown>;
        const input = typeof o.input === "number" && Number.isFinite(o.input) ? Math.max(0, Math.floor(o.input)) : 0;
        const output = typeof o.output === "number" && Number.isFinite(o.output) ? Math.max(0, Math.floor(o.output)) : 0;
        const cached = typeof o.cached === "number" && Number.isFinite(o.cached) ? Math.max(0, Math.floor(o.cached)) : 0;
        const total = typeof o.total === "number" && Number.isFinite(o.total) ? Math.max(0, Math.floor(o.total)) : input + output;
        this.codexCumulativeBaselineByNativeThread.set(k, { input, output, cached, total });
      }
    } catch {
      // ignore corrupted baseline cache
    }
  }

  private persistCodexUsageBaselines(force = false): void {
    if (!force && !this.codexBaselinesDirty) return;
    if (this.codexBaselinesFlushTimer) {
      clearTimeout(this.codexBaselinesFlushTimer);
      this.codexBaselinesFlushTimer = undefined;
    }
    const file = this.getCodexBaselinesFilePath();
    const tmp = `${file}.tmp.${crypto.randomBytes(4).toString("hex")}`;
    let renamed = false;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const obj: Record<string, { input: number; output: number; cached: number; total: number }> = {};
      for (const [k, v] of this.codexCumulativeBaselineByNativeThread.entries()) {
        obj[k] = v;
      }
      fs.writeFileSync(tmp, JSON.stringify(obj), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, file);
      renamed = true;
      // P1-07: Clear dirty flag ONLY after atomic rename succeeds!
      this.codexBaselinesDirty = false;
    } catch (err) {
      this.codexBaselinesDirty = true;
      if (!this.stopping && !this.codexBaselinesFlushTimer) {
        this.codexBaselinesFlushTimer = setTimeout(() => {
          this.codexBaselinesFlushTimer = undefined;
          this.persistCodexUsageBaselines(false);
        }, 1000);
        this.codexBaselinesFlushTimer.unref?.();
      } else if (this.stopping) {
        console.warn(
          `[host] failed to persist Codex usage baselines during shutdown: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      if (!renamed) {
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {
          // ignore
        }
      }
    }
  }

  private scheduleCodexBaselinesFlush(immediate = false): void {
    this.codexBaselinesDirty = true;
    if (immediate) {
      this.persistCodexUsageBaselines(true);
      return;
    }
    if (this.codexBaselinesFlushTimer) return;
    this.codexBaselinesFlushTimer = setTimeout(() => {
      this.codexBaselinesFlushTimer = undefined;
      this.persistCodexUsageBaselines(false);
    }, 250);
    this.codexBaselinesFlushTimer.unref?.();
  }

  private persistWorkspacePurgeState(strict = false): boolean {
    const file = this.getWorkspaceStateFilePath();
    try {
      if (this.workspaceGeneration === 0 && this.pendingWorkspacePurges.size === 0) {
        if (fs.existsSync(file)) fs.unlinkSync(file);
        return true;
      }
      fs.mkdirSync(this.workspaceRootDir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp.${crypto.randomBytes(4).toString("hex")}`;
      fs.writeFileSync(
        tmp,
        JSON.stringify(
          {
            generation: this.workspaceGeneration,
            pendingPurges: [...this.pendingWorkspacePurges],
          },
          null,
          2,
        ),
        { encoding: "utf8", mode: 0o600 },
      );
      fs.renameSync(tmp, file);
      return true;
    } catch (err) {
      if (strict) throw err;
      return false;
    }
  }

  private retainWorkspaceDir(dir: string | null | undefined): string | null {
    if (!dir) return null;
    const resolved = path.resolve(dir);
    this.activeWorkspaceRefCount.set(resolved, (this.activeWorkspaceRefCount.get(resolved) ?? 0) + 1);
    return resolved;
  }

  /**
   * P1-03 + P1-05: Resolves the persistent workspace directory BEFORE Proxy construction; if a stale sweep is
   * currently deleting that exact directory, awaits deletion first, re-reads BOTH the latest workspace
   * generation AND the live `persistNativeSessionHistory` privacy switch, and synchronously retains the refCount!
   */
  private async prepareWorkspaceRootForOpen(input: {
    engine: AgentEngineKind;
    accountId: string;
    deviceId: string;
    workspaceKey: string;
    threadId: string;
    allowPersistence: boolean;
    purpose?: SessionPurpose;
  }): Promise<{
    workspaceRootDir: string;
    retainedWorkspaceDir: string | null;
    persistNativeHistory: boolean;
  }> {
    for (;;) {
      const workspaceRootDir = this.getActiveWorkspaceRootDir();
      const persistNativeHistory =
        input.allowPersistence &&
        (input.purpose === undefined || input.purpose === "chat") &&
        this.adminStore.getSwitches().persistNativeSessionHistory !== false;
      const layout = resolveSessionWorkspaceLayout({
        sandboxBaseDir: this.hostSessionDir,
        workspaceRootDir,
        persistNativeHistory,
        engine: input.engine,
        accountId: input.accountId,
        deviceId: input.deviceId,
        workspaceKey: input.workspaceKey,
        threadId: input.threadId,
        purpose: input.purpose,
      });
      if (!layout.persistent) {
        return { workspaceRootDir, retainedWorkspaceDir: null, persistNativeHistory: false };
      }
      const targetDir = path.resolve(layout.workspaceBaseDir);
      const deleting = this.deletingWorkspacePromises.get(targetDir);
      if (deleting) {
        await deleting.catch(() => {});
        continue;
      }
      const retainedWorkspaceDir = this.retainWorkspaceDir(targetDir);
      return { workspaceRootDir, retainedWorkspaceDir, persistNativeHistory: true };
    }
  }

  private releaseWorkspaceDir(resolvedDir: string | null | undefined): void {
    if (!resolvedDir) return;
    const resolved = path.resolve(resolvedDir);
    const next = (this.activeWorkspaceRefCount.get(resolved) ?? 1) - 1;
    if (next > 0) {
      this.activeWorkspaceRefCount.set(resolved, next);
      return;
    }
    this.activeWorkspaceRefCount.delete(resolved);
    if (this.pendingWorkspacePurges.has(resolved)) {
      void this.tryFinalizePendingWorkspacePurge(resolved);
    }
  }

  /**
   * Unified managed directory deletion shared by periodic stale sweep, deferred exit cleanup, and
   * admin `purgeNativeWorkspaces()` so concurrent callers await the SAME promise and never misreport failures!
   */
  private deleteWorkspaceDirManaged(resolvedDir: string): Promise<boolean> {
    const resolved = path.resolve(resolvedDir);
    const existing = this.deletingWorkspacePromises.get(resolved);
    if (existing) return existing;
    if ((this.activeWorkspaceRefCount.get(resolved) ?? 0) > 0) {
      return Promise.resolve(false);
    }
    let task!: Promise<boolean>;
    task = (async (): Promise<boolean> => {
      try {
        if ((this.activeWorkspaceRefCount.get(resolved) ?? 0) > 0) {
          return false;
        }
        await fs.promises.rm(resolved, { recursive: true, force: true });
        if ((this.activeWorkspaceRefCount.get(resolved) ?? 0) === 0) {
          this.pendingWorkspacePurges.delete(resolved);
          this.persistWorkspacePurgeState(false);
        }
        const parent = path.dirname(resolved);
        if (parent !== this.workspaceRootDir && /^g\d+$/.test(path.basename(parent))) {
          const rem = await fs.promises.readdir(parent).catch(() => ["keep"]);
          if (rem.length === 0) {
            await fs.promises.rmdir(parent).catch(() => {});
          }
        }
        return true;
      } catch {
        return false;
      } finally {
        if (this.deletingWorkspacePromises.get(resolved) === task) {
          this.deletingWorkspacePromises.delete(resolved);
        }
      }
    })();
    this.deletingWorkspacePromises.set(resolved, task);
    return task;
  }

  private async tryFinalizePendingWorkspacePurge(resolvedDir: string): Promise<boolean> {
    return this.deleteWorkspaceDirManaged(resolvedDir);
  }

  private async listOwnedWorkspaceDirs(options?: {
    maxGeneration?: number;
  }): Promise<{ dirs: string[]; readErrors: number }> {
    const out: string[] = [];
    let readErrors = 0;
    const maxGen = options?.maxGeneration ?? Number.POSITIVE_INFINITY;
    let topEntries: fs.Dirent[];
    try {
      topEntries = await fs.promises.readdir(this.workspaceRootDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { dirs: [], readErrors: 0 };
      }
      return { dirs: [], readErrors: 1 };
    }
    for (const ent of topEntries) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith("ws_") || ent.name.startsWith("w_")) {
        if (0 <= maxGen) {
          out.push(path.resolve(this.workspaceRootDir, ent.name));
        }
      } else if (/^g(\d+)$/.test(ent.name)) {
        const genNum = Number.parseInt(ent.name.slice(1), 10);
        if (genNum > maxGen) continue;
        const genDir = path.resolve(this.workspaceRootDir, ent.name);
        try {
          const subEntries = await fs.promises.readdir(genDir, { withFileTypes: true });
          for (const sub of subEntries) {
            if (sub.isDirectory() && (sub.name.startsWith("ws_") || sub.name.startsWith("w_"))) {
              out.push(path.resolve(genDir, sub.name));
            }
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            readErrors += 1;
          }
        }
      }
    }
    return { dirs: out, readErrors };
  }

  private async sweepStaleWorkspaces(maxAgeMs = 7 * 86_400_000): Promise<void> {
    const cutoffMs = Date.now() - maxAgeMs;
    const { dirs } = await this.listOwnedWorkspaceDirs();
    for (const dir of dirs) {
      if ((this.activeWorkspaceRefCount.get(dir) ?? 0) > 0 || this.deletingWorkspacePromises.has(dir)) continue;
      if (this.pendingWorkspacePurges.has(dir)) {
        await this.deleteWorkspaceDirManaged(dir);
        continue;
      }
      try {
        const st = await fs.promises.stat(dir);
        if (st.mtimeMs < cutoffMs && (this.activeWorkspaceRefCount.get(dir) ?? 0) === 0) {
          await this.deleteWorkspaceDirManaged(dir);
        }
      } catch {
        // ignore
      }
    }
    for (const pending of [...this.pendingWorkspacePurges]) {
      if ((this.activeWorkspaceRefCount.get(pending) ?? 0) === 0 && !fs.existsSync(pending)) {
        this.pendingWorkspacePurges.delete(pending);
      }
    }
    this.persistWorkspacePurgeState(false);
  }

  /**
   * Purges all persisted native CLI workspace session caches (`codex_sessions`, `claude_projects`, `agy_acp`)
   * owned by this Host when privacy mode is disabled or the admin clears conversation records.
   * Synchronously bumps `workspaceGeneration` BEFORE any async I/O so new sessions ALWAYS enter a fresh
   * generation directory; awaits any in-flight stale sweep deletion and surfaces failures loudly.
   */
  async purgeNativeWorkspaces(): Promise<{ removed: number; failed: number; deferred: number }> {
    let removed = 0;
    let failed = 0;

    // P1-03 + P1-05: Synchronously snapshot max generation to purge AND bump generation BEFORE any await!
    const maxGenToPurge = this.workspaceGeneration;
    this.workspaceGeneration += 1;

    // Queue every currently active/starting/closing workspace owned by this Host
    const activeOwnedDirs = new Set<string>();
    for (const [dir, count] of this.activeWorkspaceRefCount.entries()) {
      if (count > 0) {
        const resolved = path.resolve(dir);
        activeOwnedDirs.add(resolved);
        this.pendingWorkspacePurges.add(resolved);
      }
    }
    const deferred = activeOwnedDirs.size;

    // Persist generation bump + pending purges BEFORE any async directory operations; surface failure loudly!
    if (!this.persistWorkspacePurgeState(false)) {
      failed += 1;
    }

    const { dirs, readErrors } = await this.listOwnedWorkspaceDirs({ maxGeneration: maxGenToPurge });
    failed += readErrors;
    for (const dir of dirs) {
      if ((this.activeWorkspaceRefCount.get(dir) ?? 0) > 0 || activeOwnedDirs.has(dir)) {
        this.pendingWorkspacePurges.add(dir);
        continue;
      }
      // P1-05: Reuse & await any in-flight stale sweep promise instead of skipping it!
      const deletedOk = await this.deleteWorkspaceDirManaged(dir);
      if (deletedOk) {
        this.pendingWorkspacePurges.delete(dir);
        removed += 1;
      } else if ((this.activeWorkspaceRefCount.get(dir) ?? 0) > 0) {
        this.pendingWorkspacePurges.add(dir);
      } else {
        this.pendingWorkspacePurges.add(dir);
        failed += 1;
      }
    }
    // Prune empty old generation directories (strictly <= maxGenToPurge)
    if (fs.existsSync(this.workspaceRootDir)) {
      const topEntries = await fs.promises.readdir(this.workspaceRootDir, { withFileTypes: true }).catch(() => []);
      for (const ent of topEntries) {
        if (ent.isDirectory() && /^g(\d+)$/.test(ent.name)) {
          const genNum = Number.parseInt(ent.name.slice(1), 10);
          if (genNum > maxGenToPurge) continue;
          const genDir = path.join(this.workspaceRootDir, ent.name);
          const sub = await fs.promises.readdir(genDir).catch(() => ["keep"]);
          if (sub.length === 0) {
            await fs.promises.rmdir(genDir).catch(() => {});
          }
        }
      }
    }
    if (!this.persistWorkspacePurgeState(false)) {
      failed += 1;
    }
    return { removed, failed, deferred };
  }

  private async sweepDeadHostSessionDirs(): Promise<void> {
    for (const rootName of ["t3-sessions", "t3-rw-sessions"]) {
      const root = path.join(os.tmpdir(), rootName);
      if (!fs.existsSync(root)) continue;
      const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name === this.hostId) continue;
        const dir = path.join(root, ent.name);
        const pidFile = path.join(dir, "host.pid");
        if (!fs.existsSync(pidFile)) continue; // never delete dirs without ownership marker!
        try {
          const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
          if (!RemoteWorkspaceHost.isPidAlive(pid)) {
            await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
          }
        } catch {
          // skip unreadable marker
        }
      }
    }
    // Complete any deferred workspace purges left over from a prior crash, or purge all if privacy mode is OFF
    if (this.adminStore.getSwitches().persistNativeSessionHistory === false) {
      await this.purgeNativeWorkspaces().catch(() => {});
    } else if (this.pendingWorkspacePurges.size > 0) {
      for (const dir of [...this.pendingWorkspacePurges]) {
        await this.tryFinalizePendingWorkspacePurge(dir);
      }
    }
    const retainDays = Math.max(7, this.adminStore.getSwitches().retentionDays || 30);
    await this.sweepStaleWorkspaces(retainDays * 86_400_000);
  }

  async start(): Promise<void> {
    // Verify mandatory egress proxy (when configured) BEFORE binding & accepting clients!
    if (this.egressGuard) {
      await this.egressGuard.start();
    }

    // Best-effort probe of Host agy CLI version using minimal allowlisted env (M9)
    if (this.opts.agyExecutable && fs.existsSync(this.opts.agyExecutable) && !/\.m?js$/i.test(this.opts.agyExecutable)) {
      try {
        const { execFileSync } = await import("node:child_process");
        const minimalVerEnv: NodeJS.ProcessEnv = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
        for (const k of ["PATH", "Path", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SystemRoot", "SYSTEMROOT"]) {
          if (process.env[k] !== undefined) minimalVerEnv[k] = process.env[k];
        }
        const verOut = execFileSync(this.opts.agyExecutable, ["--version"], {
          encoding: "utf8",
          timeout: 3000,
          env: minimalVerEnv,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        const m = verOut.match(/\d+\.\d+\.\d+/);
        if (m) this.agyDetectedVersion = m[0];
      } catch {
        // ignore version probe failure
      }
    }

    // P1-05: Complete privacy recovery / dead-host session cleanup BEFORE accepting client connections!
    await fs.promises.mkdir(this.hostSessionDir, { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(path.join(this.hostSessionDir, "host.pid"), String(process.pid), {
      encoding: "utf8",
      mode: 0o600,
    });
    await this.sweepDeadHostSessionDirs();

    // Bind ports AFTER recovery cleanup completes
    await new Promise<void>((resolve, reject) => {
      this.internalCallbackServer.once("error", reject);
      this.internalCallbackServer.listen(0, "127.0.0.1", () => {
        const addr = this.internalCallbackServer.address();
        if (addr && typeof addr === "object") this.callbackPort = addr.port;
        resolve();
      });
    });

    const host = this.opts.host ?? "127.0.0.1";
    const port = this.opts.port ?? 0;
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once("error", reject);
      this.httpServer.listen(port, host, () => {
        const addr = this.httpServer.address();
        if (addr && typeof addr === "object") this.listenPort = addr.port;
        resolve();
      });
    });

    if (this.opts.dataDir) {
      fs.mkdirSync(this.opts.dataDir, { recursive: true, mode: 0o700 });
      const adminMeta = path.join(this.opts.dataDir, "admin.json");
      fs.writeFileSync(
        adminMeta,
        JSON.stringify({ port: this.callbackPort, token: this.adminToken, pid: process.pid }),
        { encoding: "utf8", mode: 0o600 },
      );
    }

    const startupIdleTtl = this.opts.idleRunnerTtlMs ?? 30 * 60 * 1000;
    this.lastPruneAtMs = Date.now();
    this.idleReaperTimer = setInterval(() => {
      const now = Date.now();
      const configuredIdleMin = this.adminStore.getGlobalQuota().idleSessionTimeoutMinutes;
      // Respect short explicit test TTLs (< 60s), otherwise apply live admin-configured idle timeout!
      const effectiveIdleTtl =
        this.opts.idleRunnerTtlMs !== undefined && this.opts.idleRunnerTtlMs < 60_000
          ? this.opts.idleRunnerTtlMs
          : configuredIdleMin > 0
            ? configuredIdleMin * 60_000
            : startupIdleTtl;
      for (const lease of [...this.leasesById.values()]) {
        if (this.isLeaseBusy(lease)) continue;
        if (now - lease.lastActivityMs > effectiveIdleTtl) {
          void this.destroyLease(lease, "idle_timeout");
        }
      }
      // P1-09: Terminate zombie WebSockets that stopped sending pings/frames past heartbeat window (120s).
      const wsHeartbeatTimeoutMs = 120_000;
      for (const conn of [...this.connectionsByDevice.values()]) {
        if (now - conn.lastSeenMs > wsHeartbeatTimeoutMs) {
          try {
            conn.socket.terminate();
          } catch {
            // ignore
          }
        }
      }
      // P1-R2-10: Periodically enforce policy on active connections (catches naturally expired API keys!)
      void this.enforcePolicyOnActiveConnections().catch(() => {});
      // P0-R4-01: Periodically retry flushing any pending ledger deltas so host self-heals once disk recovers!
      this.adminStore.flushPendingLedgerDeltas();
      // P1-R2-06: Run retention file & workspace cache pruning periodically (every 6h) on long-lived hosts!
      if (now - this.lastPruneAtMs >= 6 * 60 * 60 * 1000) {
        this.lastPruneAtMs = now;
        try {
          this.adminStore.pruneExpiredFiles();
        } catch {
          // non-fatal
        }
        const retainDays = Math.max(7, this.adminStore.getSwitches().retentionDays || 30);
        void this.sweepStaleWorkspaces(retainDays * 86_400_000).catch(() => {});
      }
    }, Math.min(60_000, Math.max(200, Math.floor(startupIdleTtl / 4))));
    this.idleReaperTimer.unref?.();
  }

  hasLiveLeakedRunners(): boolean {
    return this.leakedClosingRunners.size > 0 || this.limitsProber.hasPendingCleanup();
  }

  async stop(): Promise<void> {
    // P1-10: Immediately block new connections and invalidate all in-flight open tickets before draining!
    this.stopping = true;
    this.latestOpenTicket.clear();
    if (this.idleReaperTimer) {
      clearInterval(this.idleReaperTimer);
      this.idleReaperTimer = undefined;
    }

    if (this.opts.dataDir) {
      await fs.promises.unlink(path.join(this.opts.dataDir, "admin.json")).catch(() => {});
    }

    // P1-04: Drain ALL active leases, in-flight opens, AND already-closing leases until all three sets are empty!
    for (;;) {
      const liveCloses = [...this.leasesById.values()].map((l) => this.destroyLease(l));
      const inFlightOpens = [...this.openingLocks.values()];
      const inFlightCloses = [...this.closingLeasesByThread.values()];
      if (liveCloses.length === 0 && inFlightOpens.length === 0 && inFlightCloses.length === 0) {
        break;
      }
      await Promise.allSettled([...liveCloses, ...inFlightOpens, ...inFlightCloses]);
    }
    let anyLeakedStillAlive = false;
    for (const [id, leaked] of [...this.leakedClosingRunners.entries()]) {
      await leaked.runner.close().catch(() => {});
      if (leaked.runner.isExited && !leaked.runner.isExited()) {
        // Keep the unref'd background retry timer alive so onRealExit() still fires when this stubborn child exits!
        anyLeakedStillAlive = true;
      } else {
        if (leaked.timer) clearInterval(leaked.timer);
        this.leakedClosingRunners.delete(id);
        leaked.onRealExit();
      }
    }
    this.persistCodexUsageBaselines(true);

    for (const conn of this.connectionsByDevice.values()) {
      this.rejectAllPendingRpcs(conn, "Host shutting down");
    }
    this.connectionsByDevice.clear();

    // Terminate ALL sockets, including unauthenticated ones still mid-handshake (P0-20)
    for (const sock of this.incomingSockets) {
      try {
        sock.close(1001, "Host shutting down");
      } catch {
        // ignore
      }
    }
    this.incomingSockets.clear();

    this.loginManager.stopAll();
    await this.limitsProber.dispose().catch(() => {});
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
    await new Promise<void>((resolve) => this.internalCallbackServer.close(() => resolve()));
    if (this.egressGuard) {
      await this.egressGuard.stop().catch(() => {});
    }
    if (!anyLeakedStillAlive) {
      await fs.promises.rm(this.hostSessionDir, { recursive: true, force: true }).catch(() => {});
      if (this.ephemeralAdminDir) {
        await fs.promises.rm(this.ephemeralAdminDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  private authenticateCredential(
    token: string,
    rawDeviceId: string,
    clientIp: string,
    isDirectLoopback = false,
  ): CredentialAuthResult {
    const globalIp = this.adminStore.checkGlobalIpAllowed(clientIp, isDirectLoopback);
    if (!globalIp.allowed) {
      return {
        ok: false,
        httpStatus: 403,
        errorCode: "DEVICE_REVOKED",
        message: globalIp.reason,
      };
    }

    if (isStandardApiKey(token)) {
      const check = this.adminStore.verifyApiKey(token, clientIp, isDirectLoopback);
      if (!check.ok) {
        const isRevokedOrBlocked =
          check.code === "KEY_REVOKED" || check.code === "KEY_DISABLED" || check.code === "IP_BLOCKED";
        return {
          ok: false,
          httpStatus: isRevokedOrBlocked ? 403 : 401,
          errorCode: isRevokedOrBlocked ? "DEVICE_REVOKED" : "AUTH_INVALID",
          message: check.message,
        };
      }
      // P1-02: Strict clientId validation (never silently map two distinct malformed IDs to the same owner!)
      const trimmedCid = rawDeviceId.trim();
      if (trimmedCid && !/^[A-Za-z0-9_.-]{1,96}$/.test(trimmedCid)) {
        return {
          ok: false,
          httpStatus: 401,
          errorCode: "AUTH_INVALID",
          message: "Invalid clientId format (allowed: 1-96 chars of A-Za-z0-9_.-)",
        };
      }
      const safeClientId = trimmedCid || `cli_${crypto.randomBytes(6).toString("hex")}`;
      return {
        ok: true,
        kind: "api-key",
        ownerId: `${check.key.keyId}::${safeClientId}`,
        keyId: check.key.keyId,
        keyName: check.key.name,
        clientId: safeClientId,
        syncBucketKey: check.key.keyId,
      };
    }

    const legacy = this.opts.registry.verify(rawDeviceId, token);
    if (legacy !== "ok") {
      return {
        ok: false,
        httpStatus: legacy === "revoked" ? 403 : 401,
        errorCode: legacy === "revoked" ? "DEVICE_REVOKED" : "AUTH_INVALID",
        message:
          legacy === "revoked"
            ? "This device pairing has been revoked"
            : "Invalid device credentials",
      };
    }
    return {
      ok: true,
      kind: "legacy",
      ownerId: rawDeviceId,
      keyId: null,
      keyName: `device:${rawDeviceId}`,
      clientId: rawDeviceId,
      syncBucketKey: `dev_${rawDeviceId}`,
    };
  }

  private async handlePublicHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    // 1. Admin Web Console & Admin JSON API (/admin, /admin/api/*)
    if (await handleAdminWebHttp(req, res, this.buildAdminBridge())) {
      return;
    }

    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    // 2. Client Cloud Sync Backup, Restore, Accounts & Quota Telemetry API (/api/sync/*)
    if (
      pathname === "/api/sync/quota" ||
      pathname === "/api/sync/accounts" ||
      pathname === "/api/sync/shared-catalog" ||
      pathname === "/api/sync/provider-limits" ||
      pathname === "/api/sync/claude-history" ||
      pathname === "/api/sync/snapshots" ||
      pathname.startsWith("/api/sync/snapshots/")
    ) {
      await this.handleClientSyncHttp(req, res, pathname, parsedUrl);
      return;
    }

    // 3. Health probe (/healthz)
    if (pathname === "/healthz") {
      const directLoopback = isDirectLoopbackRequest(req);
      if (!directLoopback) {
        const clientIp = resolveHttpClientIp(req);
        const bearer = extractBearerAccessKey(req.headers.authorization, req.headers["x-t3rw-client-id"]);
        const auth = bearer
          ? this.authenticateCredential(bearer.token, bearer.deviceId, clientIp, false)
          : null;
        if (!auth || !auth.ok) {
          res.writeHead(404);
          res.end("Not Found");
          return;
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          hostId: this.hostId,
          protocolVersion: PROTOCOL_VERSION,
          connectedDevices: this.connectionsByDevice.size,
          activeLeases: this.leasesById.size,
          startingLeases: this.totalReservedRunners(),
          closingLeases: this.closingLeasesCount,
          egress: this.egressGuard?.getStatus() ?? { enabled: false },
          uptimeSec: Math.floor(process.uptime()),
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  }

  /**
   * Streams an HTTP upload to a temp file via stream.pipeline() while hashing SHA-256 incrementally.
   * Zero per-backpressure listener leaks, immediate error propagation, and clean FD close before unlink (Fixes P0-R2-04!).
   */
  private async streamUploadToTempFile(
    req: http.IncomingMessage,
    maxBytes: number,
  ): Promise<{ tmpPath: string; sizeBytes: number; sha256: string }> {
    const clHeader = req.headers["content-length"];
    if (typeof clHeader === "string") {
      const declared = Number(clHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error("REQUEST_TOO_LARGE");
      }
    }
    const tmpDir = path.join(this.hostSessionDir, "sync-uploads");
    await fs.promises.mkdir(tmpDir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(tmpDir, `up_${crypto.randomBytes(6).toString("hex")}.tmp`);
    const hash = crypto.createHash("sha256");
    let total = 0;

    const meterAndHash = new Transform({
      transform(chunk, _encoding, callback) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        total += b.length;
        if (total > maxBytes) {
          callback(new Error("REQUEST_TOO_LARGE"));
          return;
        }
        hash.update(b);
        callback(null, b);
      },
    });

    const ws = fs.createWriteStream(tmpPath, { mode: 0o600 });
    try {
      await pipeline(req, meterAndHash, ws);
      return { tmpPath, sizeBytes: total, sha256: hash.digest("hex") };
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  private handleClientSyncHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    parsedUrl: URL,
  ): Promise<void> {
    return this.handleClientSyncHttpInner(req, res, pathname, parsedUrl);
  }

  private getBaseAuthDir(engine: AgentEngineKind): string | undefined {
    if (engine === "codex") return this.opts.codexAuthSourceDir;
    if (engine === "claude") return this.opts.claudeConfigDir;
    return this.opts.agyAuthDir;
  }

  private getEngineExecutable(engine: AgentEngineKind): string | undefined {
    if (engine === "codex") return this.opts.codexExecutable;
    if (engine === "claude") return this.opts.claudeExecutable;
    return this.opts.agyExecutable;
  }

  private assertNotSymlinkPath(targetPath: string, stopAtDir?: string): void {
    let cur = path.resolve(targetPath);
    const stop = stopAtDir ? path.resolve(stopAtDir) : undefined;
    while (true) {
      if (fs.existsSync(cur)) {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink()) {
          throw new Error(`Refusing symlink/reparse path in account auth directory: "${cur}"`);
        }
      }
      if (stop && cur.toLowerCase() === stop.toLowerCase()) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      if (!stop) break;
      cur = parent;
    }
  }

  private computeAccountAuthDir(engine: AgentEngineKind, accountId: string): string | undefined {
    const clean = accountId.trim().toLowerCase() || "default";
    if (!isValidAccountId(clean)) {
      throw new Error(`Invalid accountId: "${accountId}"`);
    }
    const base = this.getBaseAuthDir(engine);
    if (clean === "default") return base;
    const resolvedBase = base
      ? path.resolve(base)
      : path.resolve(this.opts.dataDir ?? this.ephemeralAdminDir!);
    const accountsRoot = base
      ? path.resolve(resolvedBase, "accounts")
      : path.resolve(resolvedBase, "engine-accounts", engine);
    const target = path.resolve(accountsRoot, clean);
    const rel = path.relative(accountsRoot, target);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
      throw new Error(`Account auth directory escaped root: "${accountId}"`);
    }
    // P1-01: Reject any symlink/junction on accountsRoot or target, and verify realpath containment!
    this.assertNotSymlinkPath(target, resolvedBase);
    if (fs.existsSync(resolvedBase) && fs.existsSync(accountsRoot)) {
      const realBase = fs.realpathSync(resolvedBase);
      const realAccountsRoot = fs.realpathSync(accountsRoot);
      const relRoot = path.relative(realBase, realAccountsRoot);
      if (relRoot.startsWith("..") || path.isAbsolute(relRoot)) {
        throw new Error(`Account auth root escaped base via symlink: "${accountId}"`);
      }
      if (fs.existsSync(target)) {
        const realTarget = fs.realpathSync(target);
        const relTarget = path.relative(realAccountsRoot, realTarget);
        if (!relTarget || relTarget.startsWith("..") || path.isAbsolute(relTarget)) {
          throw new Error(`Account auth directory escaped root via symlink: "${accountId}"`);
        }
      }
    }
    return target;
  }

  /**
   * P0-02 & P1-04: Pure read-only account authorization check (ZERO fs side effects).
   * Checks API Key engine & allowedAccounts BEFORE profile existence/enabled so restricted keys cannot probe account existence.
   */
  private checkAccountAuthorizedReadOnly(
    engine: AgentEngineKind,
    requestedAccountId: string | undefined,
    keyId: string | null,
  ):
    | { ok: true; accountId: string; authDir: string | undefined }
    | { ok: false; code: string; message: string } {
    const switches = this.adminStore.getSwitches();
    if (!switches.enginesEnabled[engine]) {
      return {
        ok: false,
        code: "ENGINE_DISABLED",
        message: `Engine "${engine}" is disabled in Host Admin Settings`,
      };
    }
    const keyRec = keyId ? this.adminStore.getApiKeyById(keyId) : undefined;
    if (keyId && (!keyRec || !keyRec.enabled || keyRec.revoked)) {
      return {
        ok: false,
        code: "KEY_DISABLED",
        message: "API Key is disabled or revoked",
      };
    }
    if (keyRec && !keyRec.allowedEngines.includes(engine)) {
      return {
        ok: false,
        code: "ENGINE_FORBIDDEN",
        message: `API Key "${keyRec.name}" is not permitted to use engine "${engine}"`,
      };
    }
    const desired =
      requestedAccountId?.trim().toLowerCase() ||
      keyRec?.defaultAccounts?.[engine]?.trim().toLowerCase() ||
      "default";
    if (!isValidAccountId(desired)) {
      return {
        ok: false,
        code: "ACCOUNT_INVALID",
        message: `Invalid ${engine} accountId "${requestedAccountId ?? ""}"`,
      };
    }
    // P1-02 + P1-04: Check allowedAccounts BEFORE checking account existence/enabled!
    // Explicit empty array `[]` means ZERO accounts permitted for this engine.
    const allowedList = keyRec?.allowedAccounts?.[engine];
    if (allowedList !== undefined && !allowedList.includes(desired)) {
      return {
        ok: false,
        code: "ACCOUNT_FORBIDDEN",
        message: `API Key "${keyRec?.name ?? keyId}" is not permitted to use ${engine} account "${desired}"`,
      };
    }
    const profile = this.adminStore.getAccount(engine, desired);
    if (!profile) {
      return {
        ok: false,
        code: "ACCOUNT_NOT_FOUND",
        message: `${engine} account "${desired}" does not exist on Remote Host`,
      };
    }
    if (!profile.enabled) {
      return {
        ok: false,
        code: "ACCOUNT_DISABLED",
        message: `${engine} account "${desired}" is disabled in Host Admin Console`,
      };
    }
    try {
      const authDir = this.computeAccountAuthDir(engine, desired);
      return { ok: true, accountId: desired, authDir };
    } catch (err: unknown) {
      return {
        ok: false,
        code: "ACCOUNT_AUTH_DIR_ERROR",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private resolveAuthorizedAccount(
    engine: AgentEngineKind,
    requestedAccountId: string | undefined,
    keyId: string | null,
  ):
    | { ok: true; accountId: string; authDir: string | undefined }
    | { ok: false; code: string; message: string } {
    const check = this.checkAccountAuthorizedReadOnly(engine, requestedAccountId, keyId);
    if (!check.ok) return check;
    if (check.authDir && check.accountId !== "default") {
      fs.mkdirSync(check.authDir, { recursive: true, mode: 0o700 });
    }
    return check;
  }

  private listAuthorizedAccountsForKey(keyId: string | null): RemoteAccountSummary[] {
    const keyRec = keyId ? this.adminStore.getApiKeyById(keyId) : undefined;
    const switches = this.adminStore.getSwitches();
    const out: RemoteAccountSummary[] = [];
    for (const acct of this.adminStore.listAccounts()) {
      if (!acct.enabled) continue;
      if (!switches.enginesEnabled[acct.engine]) continue;
      if (keyRec) {
        if (!keyRec.allowedEngines.includes(acct.engine)) continue;
        const allowedForEng = keyRec.allowedAccounts?.[acct.engine];
        if (allowedForEng !== undefined && !allowedForEng.includes(acct.accountId)) {
          continue;
        }
      }
      let authDir = "";
      try {
        authDir = this.computeAccountAuthDir(acct.engine, acct.accountId) ?? "";
      } catch {
        continue;
      }
      const st = this.loginManager.inspectSingleAccountAuth(acct.engine, authDir, acct.accountId);
      const email = readLocalAccountEmail(acct.engine, authDir);
      const effectiveDefault = keyRec?.defaultAccounts?.[acct.engine]?.trim().toLowerCase() || "default";
      out.push({
        engine: acct.engine,
        accountId: acct.accountId,
        label: acct.label,
        enabled: acct.enabled,
        authenticated: st.authenticated,
        isDefault: acct.accountId === effectiveDefault,
        ...(email ? { email } : {}),
        updatedAt: st.updatedAt,
      });
    }
    return out;
  }

  private listEngineAccountViews(): EngineAccountAdminView[] {
    return this.adminStore.listAccounts().map((acct) => {
      let authDir = "";
      try {
        authDir = this.computeAccountAuthDir(acct.engine, acct.accountId) ?? "";
      } catch {
        authDir = "";
      }
      const st = this.loginManager.inspectSingleAccountAuth(acct.engine, authDir, acct.accountId);
      const email = readLocalAccountEmail(acct.engine, authDir);
      const cachedLimits = this.limitsProber.getCached(acct.engine, acct.accountId, authDir);
      return {
        ...acct,
        authDir,
        authenticated: st.authenticated,
        detail: st.detail,
        updatedAt: st.updatedAt,
        ...(cachedLimits?.email || email ? { email: cachedLimits?.email ?? email } : {}),
        limits: cachedLimits,
      };
    });
  }

  private async probeEngineAccountLimits(
    engine: AgentEngineKind,
    accountId: string,
    forceRefresh = false,
  ): Promise<RemoteProviderLimitsSnapshot> {
    const clean = accountId.trim().toLowerCase() || "default";
    const profile = this.adminStore.getAccount(engine, clean);
    if (!profile) {
      throw new Error(`Account "${clean}" not found for ${engine}`);
    }
    const authDir = this.computeAccountAuthDir(engine, clean) ?? "";
    return this.limitsProber.probe({
      engine,
      accountId: clean,
      authDir,
      executable: this.getEngineExecutable(engine),
      egressGuard: this.egressGuard,
      allowDirectEgress: Boolean(this.opts.allowDirectEgress),
      forceRefresh,
    });
  }

  private importCodexAuthJson(
    accountId: string,
    rawJson: string,
    actorIp: string,
  ): { accountId: string; email?: string; updatedAt: string } {
    const clean = accountId.trim().toLowerCase() || "default";
    const profile = this.adminStore.getAccount("codex", clean);
    if (!profile) {
      throw new Error(`Codex account "${clean}" does not exist; create the account profile first`);
    }
    if (this.loginManager.hasActiveJob("codex", clean) || isAccountLoginActive("codex", clean)) {
      throw new Error(`Codex account "${clean}" has an active login job; cancel it before importing auth.json`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new Error("auth.json content is not valid JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("auth.json must be a JSON object");
    }
    const obj = parsed as Record<string, unknown>;
    const tokensObj =
      obj.tokens && typeof obj.tokens === "object" && !Array.isArray(obj.tokens)
        ? (obj.tokens as Record<string, unknown>)
        : null;
    const hasNonEmptyToken = Boolean(
      tokensObj &&
        [tokensObj.access_token, tokensObj.refresh_token, tokensObj.id_token].some(
          (v) => typeof v === "string" && v.trim().length > 0,
        ),
    );
    const hasApiKey = typeof obj.OPENAI_API_KEY === "string" && obj.OPENAI_API_KEY.trim().length > 0;
    if (!hasNonEmptyToken && !hasApiKey) {
      throw new Error(
        "auth.json must contain a non-empty Codex token (access_token/refresh_token/id_token) or 'OPENAI_API_KEY'",
      );
    }
    const serialized = JSON.stringify(parsed, null, 2);
    if (Buffer.byteLength(serialized, "utf8") > 256 * 1024) {
      throw new Error("Serialized auth.json exceeds 256 KiB limit");
    }
    const authDir = this.computeAccountAuthDir("codex", clean);
    if (!authDir) {
      throw new Error("Codex auth base directory is not configured on host");
    }
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const dst = path.join(authDir, "auth.json");
    const tmp = `${dst}.tmp.${crypto.randomBytes(6).toString("hex")}`;
    let renamed = false;
    try {
      fs.writeFileSync(tmp, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, dst);
      renamed = true;
    } finally {
      if (!renamed) {
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {
          // ignore cleanup failure
        }
      }
    }
    // Invalidate all older running Codex session snapshots so stale OAuth refreshes can NEVER overwrite imported auth.json
    bumpAccountAuthEpoch("codex", clean);
    this.limitsProber.invalidate("codex", clean);
    const email = readLocalAccountEmail("codex", authDir);
    const updatedAt = new Date().toISOString();
    this.adminStore.safeRecordAudit(
      "engine",
      "account.auth_imported",
      "info",
      "admin",
      actorIp,
      `Imported Codex auth.json for account "${clean}"${email ? ` (${email})` : ""}`,
    );
    return { accountId: clean, ...(email ? { email } : {}), updatedAt };
  }

  private async deleteAccountAuthDir(engine: AgentEngineKind, accountId: string): Promise<void> {
    const clean = accountId.trim().toLowerCase();
    if (!clean || clean === "default") return;
    if (this.loginManager.hasActiveJob(engine, clean) || isAccountLoginActive(engine, clean)) {
      throw new Error(`Cannot delete ${engine} account "${clean}" while a login session is active`);
    }
    const authDir = this.computeAccountAuthDir(engine, clean);
    if (!authDir) return;
    // Invalidate any live snapshots for this account BEFORE removing the directory
    bumpAccountAuthEpoch(engine, clean);
    this.limitsProber.invalidate(engine, clean);
    if (fs.existsSync(authDir)) {
      const st = fs.lstatSync(authDir);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to delete symlinked account directory: "${authDir}"`);
      }
      await fs.promises.rm(authDir, { recursive: true, force: true });
    }
  }

  private async handleClientSyncHttpInner(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    parsedUrl: URL,
  ): Promise<void> {
    const sendSyncJson = (status: number, payload: unknown) => {
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(JSON.stringify(payload));
    };

    const clientIp = resolveHttpClientIp(req);
    const directLoopback = isDirectLoopbackRequest(req);
    const bearer = extractBearerAccessKey(req.headers.authorization, req.headers["x-t3rw-client-id"]);
    if (!bearer) {
      this.adminStore.observeIp(clientIp, { authFailure: true });
      sendSyncJson(401, { ok: false, error: "Missing or invalid Bearer API Key" });
      return;
    }
    const auth = this.authenticateCredential(bearer.token, bearer.deviceId, clientIp, directLoopback);
    if (!auth.ok) {
      this.adminStore.observeIp(clientIp, { authFailure: true });
      sendSyncJson(auth.httpStatus, { ok: false, error: auth.message });
      return;
    }

    const method = req.method ?? "GET";
    const bucketKey = auth.syncBucketKey;

    if (pathname === "/api/sync/quota" && method === "GET") {
      let activeKeySessions = 0;
      for (const l of this.leasesById.values()) {
        if (!l.destroyed && (auth.keyId ? l.keyId === auth.keyId : l.deviceId === auth.ownerId)) {
          activeKeySessions += 1;
        }
      }
      sendSyncJson(200, {
        ok: true,
        hostId: this.hostId,
        hostName: this.opts.hostName ?? os.hostname(),
        quota: this.adminStore.getKeyQuotaTelemetry(auth.keyId, activeKeySessions),
      });
      return;
    }

    if (pathname === "/api/sync/accounts" && method === "GET") {
      sendSyncJson(200, {
        ok: true,
        hostId: this.hostId,
        hostName: this.opts.hostName ?? os.hostname(),
        accounts: this.listAuthorizedAccountsForKey(auth.keyId),
      });
      return;
    }

    if (pathname === "/api/sync/shared-catalog" && method === "GET") {
      const engParam = parsedUrl.searchParams.get("engine")?.trim().toLowerCase() ?? "";
      const filterEngine =
        engParam === "codex" || engParam === "claude" || engParam === "agy"
          ? (engParam as AgentEngineKind)
          : null;
      const keyRec = auth.keyId ? this.adminStore.getApiKeyById(auth.keyId) : undefined;
      const allowSkills = keyRec ? keyRec.allowSharedSkills !== false : true;
      const allowMcps = keyRec ? keyRec.allowSharedMcps !== false : true;
      const skills = allowSkills
        ? this.adminStore
            .listSharedSkills()
            .filter((s) => s.enabled && (!filterEngine || s.engines.includes(filterEngine)))
            .map((s) => ({
              id: s.id,
              slug: s.slug,
              name: s.name,
              description: s.description,
              engines: s.engines,
              updatedAt: s.updatedAt,
            }))
        : [];
      const mcps = allowMcps
        ? this.adminStore
            .listSharedMcpsPublic()
            .filter((m) => m.enabled && (!filterEngine || m.engines.includes(filterEngine)))
            .map((m) => ({
              id: m.id,
              slug: m.slug,
              name: m.name,
              url: m.url,
              engines: m.engines,
              updatedAt: m.updatedAt,
            }))
        : [];
      sendSyncJson(200, {
        ok: true,
        hostId: this.hostId,
        hostName: this.opts.hostName ?? os.hostname(),
        allowLocalMcpBridge: this.adminStore.isLocalMcpBridgeAllowed(auth.keyId),
        skills,
        mcps,
      });
      return;
    }

    if (pathname === "/api/sync/provider-limits" && method === "GET") {
      const engParam = parsedUrl.searchParams.get("engine")?.trim().toLowerCase() ?? "";
      let acctParam = parsedUrl.searchParams.get("accountId")?.trim().toLowerCase() ?? "";
      const resolveDefault = parsedUrl.searchParams.get("resolveDefault") === "1";
      const forceRefresh = parsedUrl.searchParams.get("refresh") === "1";

      if (engParam && engParam !== "codex" && engParam !== "claude" && engParam !== "agy") {
        sendSyncJson(400, { ok: false, error: 'engine must be "codex", "claude", or "agy"' });
        return;
      }
      if (engParam && !acctParam && resolveDefault) {
        const keyRec = auth.keyId ? this.adminStore.getApiKeyById(auth.keyId) : undefined;
        acctParam = keyRec?.defaultAccounts?.[engParam as AgentEngineKind]?.trim().toLowerCase() || "default";
      }
      const authorized = this.listAuthorizedAccountsForKey(auth.keyId);
      const targets = authorized.filter((a) => {
        if (engParam && a.engine !== engParam) return false;
        if (acctParam && a.accountId !== acctParam) return false;
        return true;
      });
      if (engParam && acctParam && targets.length === 0) {
        sendSyncJson(403, {
          ok: false,
          error: `Account "${acctParam}" for engine "${engParam}" is not available or not authorized for this API Key`,
        });
        return;
      }
      const limits = await Promise.all(
        targets.map((t) => this.probeEngineAccountLimits(t.engine, t.accountId, forceRefresh)),
      );
      sendSyncJson(200, {
        ok: true,
        hostId: this.hostId,
        hostName: this.opts.hostName ?? os.hostname(),
        limits,
        ...(limits.length === 1 ? { snapshot: limits[0] } : {}),
      });
      return;
    }

    if (pathname === "/api/sync/claude-history" && method === "POST") {
      const chunks: Buffer[] = [];
      let total = 0;
      const MAX_HISTORY_REQ_BYTES = 64 * 1024;
      for await (const chunk of req) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        total += b.length;
        if (total > MAX_HISTORY_REQ_BYTES) {
          sendSyncJson(413, { ok: false, error: "Request body too large" });
          return;
        }
        chunks.push(b);
      }
      let body: Record<string, unknown>;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Expected JSON object");
        }
        body = parsed as Record<string, unknown>;
      } catch {
        sendSyncJson(400, { ok: false, error: "Invalid JSON request body" });
        return;
      }

      const opMethod = typeof body.method === "string" ? body.method : "";
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
      const rawAccountId = typeof body.accountId === "string" ? body.accountId.trim().toLowerCase() : "";
      const optionsObj =
        body.options && typeof body.options === "object" && !Array.isArray(body.options)
          ? (body.options as Record<string, unknown>)
          : {};
      if (
        (opMethod !== "getSessionMessages" &&
          opMethod !== "getSubagentMessages" &&
          opMethod !== "forkSession") ||
        !sessionId
      ) {
        sendSyncJson(400, { ok: false, error: "Invalid method or missing sessionId" });
        return;
      }

      const keyRec = auth.keyId ? this.adminStore.getApiKeyById(auth.keyId) : undefined;
      if (keyRec && Array.isArray(keyRec.allowedEngines) && !keyRec.allowedEngines.includes("claude")) {
        sendSyncJson(403, { ok: false, error: 'Engine "claude" is not authorized for this API Key' });
        return;
      }
      const targetAccountId =
        rawAccountId || keyRec?.defaultAccounts?.claude?.trim().toLowerCase() || "default";
      const authorized = this.listAuthorizedAccountsForKey(auth.keyId).some(
        (a) => a.engine === "claude" && a.accountId === targetAccountId,
      );
      if (!authorized) {
        sendSyncJson(403, {
          ok: false,
          error: `Account "${targetAccountId}" for engine "claude" is not authorized for this API Key`,
        });
        return;
      }

      const scope = {
        workspaceRootDir: this.getActiveWorkspaceRootDir(),
        accountId: targetAccountId,
        deviceId: auth.ownerId,
        workspaceKey:
          typeof optionsObj.dir === "string" && optionsObj.dir.trim() ? optionsObj.dir.trim() : undefined,
      };
      try {
        if (opMethod === "getSessionMessages") {
          const messages = getRemoteClaudeSessionMessages(scope, sessionId, {
            includeSystemMessages: optionsObj.includeSystemMessages === true,
            ...(typeof optionsObj.limit === "number" ? { limit: optionsObj.limit } : {}),
          });
          sendSyncJson(200, { ok: true, result: messages });
          return;
        }
        if (opMethod === "getSubagentMessages") {
          const agentId = typeof optionsObj.agentId === "string" ? optionsObj.agentId.trim() : "";
          if (!agentId) {
            sendSyncJson(400, { ok: false, error: "agentId is required for getSubagentMessages" });
            return;
          }
          const messages = getRemoteClaudeSubagentMessages(scope, sessionId, agentId, {
            ...(typeof optionsObj.limit === "number" ? { limit: optionsObj.limit } : {}),
          });
          sendSyncJson(200, { ok: true, result: messages });
          return;
        }
        if (this.adminStore.getSwitches().persistNativeSessionHistory === false) {
          sendSyncJson(403, {
            ok: false,
            error: "Native session history persistence is disabled in Host Admin Settings",
          });
          return;
        }
        const forked = forkRemoteClaudeSession(scope, sessionId, {
          ...(typeof optionsObj.upToMessageId === "string" && optionsObj.upToMessageId.trim()
            ? { upToMessageId: optionsObj.upToMessageId.trim() }
            : {}),
          ...(typeof optionsObj.title === "string" && optionsObj.title.trim()
            ? { title: optionsObj.title.trim() }
            : {}),
        });
        sendSyncJson(200, { ok: true, result: forked });
        return;
      } catch (err) {
        sendSyncJson(404, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }

    if (pathname === "/api/sync/snapshots" && method === "GET") {
      const enabled = this.adminStore.getSwitches().enableCloudSync;
      // P1-13: When Cloud Sync is disabled, return enabled:false + empty list so clients see disabled status cleanly without exposing stored backups
      sendSyncJson(200, {
        ok: true,
        enabled,
        keyId: bucketKey,
        keyName: auth.keyName,
        snapshots: enabled ? this.adminStore.listSyncSnapshots(bucketKey) : [],
      });
      return;
    }

    // P1-13: Uniformly enforce enableCloudSync on POST, GET /:id, and DELETE /:id!
    if (!this.adminStore.getSwitches().enableCloudSync) {
      sendSyncJson(403, {
        ok: false,
        code: "CLOUD_SYNC_DISABLED",
        error: "Remote cloud backup is disabled in Host Admin Settings",
      });
      return;
    }

    if (pathname === "/api/sync/snapshots" && method === "POST") {
      if (this.activeSyncUploads >= 2) {
        sendSyncJson(429, {
          ok: false,
          error: "Too many concurrent cloud backup uploads in progress; please retry shortly",
        });
        return;
      }
      this.activeSyncUploads += 1;
      let tmpPath: string | null = null;
      try {
        const uploaded = await this.streamUploadToTempFile(req, 64 * 1024 * 1024);
        tmpPath = uploaded.tmpPath;

        const expectedSha =
          typeof req.headers["x-t3rw-sha256"] === "string"
            ? req.headers["x-t3rw-sha256"].trim().toLowerCase()
            : "";
        if (expectedSha && uploaded.sha256 !== expectedSha) {
          sendSyncJson(400, { ok: false, error: "Uploaded snapshot SHA-256 checksum mismatch" });
          return;
        }

        // P1-R2-08: Verify gzip stream in constant ~64 KiB memory (never Buffer-read 64 MiB into RAM!)
        await this.adminStore.verifyGzipFileStreamed(tmpPath);

        // P1-R2-07: Perform FINAL synchronous auth & enableCloudSync check with ZERO await gap before synchronous file commit!
        const postAuth = this.authenticateCredential(
          bearer.token,
          bearer.deviceId,
          clientIp,
          directLoopback,
        );
        if (!postAuth.ok) {
          sendSyncJson(postAuth.httpStatus, { ok: false, error: postAuth.message });
          return;
        }
        if (!this.adminStore.getSwitches().enableCloudSync) {
          sendSyncJson(403, {
            ok: false,
            code: "CLOUD_SYNC_DISABLED",
            error: "Remote cloud backup was disabled during upload",
          });
          return;
        }

        const decodeHdr = (v: string | string[] | undefined, fallback = ""): string => {
          const raw = Array.isArray(v) ? v[0] : v;
          if (!raw) return fallback;
          try {
            return decodeURIComponent(raw).slice(0, 200);
          } catch {
            return raw.slice(0, 200);
          }
        };
        const deviceName = decodeHdr(req.headers["x-t3rw-device-name"], postAuth.clientId);
        const note = decodeHdr(req.headers["x-t3rw-note"], "");
        const threadCount = Number(req.headers["x-t3rw-thread-count"] ?? 0) || 0;
        const messageCount = Number(req.headers["x-t3rw-message-count"] ?? 0) || 0;
        const rawKind = String(
          Array.isArray(req.headers["x-t3rw-backup-kind"])
            ? req.headers["x-t3rw-backup-kind"][0]
            : req.headers["x-t3rw-backup-kind"] ?? "",
        )
          .trim()
          .toLowerCase();
        const kind: "manual" | "auto" = rawKind === "auto" ? "auto" : "manual";
        const keepAutoRaw = Number(
          Array.isArray(req.headers["x-t3rw-keep-auto"])
            ? req.headers["x-t3rw-keep-auto"][0]
            : req.headers["x-t3rw-keep-auto"] ?? "",
        );
        const keepAutoCount =
          Number.isFinite(keepAutoRaw) && keepAutoRaw >= 1
            ? Math.min(30, Math.floor(keepAutoRaw))
            : undefined;

        const meta = this.adminStore.commitSyncSnapshotFromFile({
          keyId: bucketKey,
          keyName: postAuth.keyName,
          clientId: postAuth.clientId,
          deviceName,
          clientIp,
          tmpFilePath: tmpPath,
          sizeBytes: uploaded.sizeBytes,
          sha256: uploaded.sha256,
          threadCount,
          messageCount,
          note,
          kind,
          ...(keepAutoCount !== undefined ? { keepAutoCount } : {}),
          maxSnapshotsPerKey: this.adminStore.getGlobalQuota().maxSnapshotsPerKey,
        });
        tmpPath = null; // File has been atomically moved into final snapshot storage
        if (postAuth.keyId) {
          this.adminStore.touchApiKeyUsage(postAuth.keyId, clientIp);
        }
        sendSyncJson(201, { ok: true, snapshot: meta });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        sendSyncJson(msg === "REQUEST_TOO_LARGE" ? 413 : 400, { ok: false, error: msg });
      } finally {
        this.activeSyncUploads = Math.max(0, this.activeSyncUploads - 1);
        if (tmpPath) {
          await fs.promises.unlink(tmpPath).catch(() => {});
        }
      }
      return;
    }

    const snapMatch = /^\/api\/sync\/snapshots\/([^/]+)$/.exec(pathname);
    if (snapMatch && method === "GET") {
      if (this.activeSyncDownloads >= 4) {
        sendSyncJson(429, {
          ok: false,
          error: "Too many concurrent cloud backup downloads in progress; please retry shortly",
        });
        return;
      }
      let requested: string;
      try {
        requested = decodeURIComponent(snapMatch[1]!);
      } catch {
        sendSyncJson(400, { ok: false, error: "Invalid snapshot ID encoding" });
        return;
      }
      let targetId = requested;
      if (requested === "latest") {
        const list = this.adminStore.listSyncSnapshots(bucketKey);
        if (list.length === 0) {
          sendSyncJson(404, { ok: false, error: "No cloud backup snapshots found for this API Key" });
          return;
        }
        targetId = list[0]!.snapshotId;
      }
      this.activeSyncDownloads += 1;
      try {
        const found = this.adminStore.resolveSyncSnapshotFile(bucketKey, targetId);
        if (!found) {
          sendSyncJson(404, { ok: false, error: "Snapshot not found" });
          return;
        }
        res.writeHead(200, {
          "content-type": "application/gzip",
          "content-length": String(found.sizeBytes),
          "content-disposition": `attachment; filename="${found.meta.snapshotId}.tar.gz"`,
          "x-t3rw-snapshot-id": found.meta.snapshotId,
          "x-t3rw-sha256": found.meta.sha256,
          "x-t3rw-created-at": found.meta.createdAt,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        await pipeline(fs.createReadStream(found.binPath), res);
      } catch (err: unknown) {
        if (!res.headersSent) {
          sendSyncJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        } else {
          res.destroy();
        }
      } finally {
        this.activeSyncDownloads = Math.max(0, this.activeSyncDownloads - 1);
      }
      return;
    }

    if (snapMatch && method === "DELETE") {
      let targetId: string;
      try {
        targetId = decodeURIComponent(snapMatch[1]!);
      } catch {
        sendSyncJson(400, { ok: false, error: "Invalid snapshot ID encoding" });
        return;
      }
      const removed = this.adminStore.deleteSyncSnapshot(bucketKey, targetId, auth.keyName, clientIp);
      sendSyncJson(removed ? 200 : 404, { ok: removed });
      return;
    }

    sendSyncJson(404, { ok: false, error: "Sync endpoint not found" });
  }

  private buildAdminBridge(): AdminHostBridge {
    return {
      hostId: this.hostId,
      hostName: this.opts.hostName ?? os.hostname(),
      store: this.adminStore,
      loginManager: this.loginManager,
      getOverviewSnapshot: () => {
        const connections: ActiveConnectionView[] = [];
        for (const c of this.connectionsByDevice.values()) {
          connections.push({
            connectionId: c.connectionId,
            ownerId: c.deviceId,
            keyId: c.keyId,
            keyName: c.keyName,
            clientId: c.clientId,
            deviceName: c.deviceName,
            clientIp: c.clientIp,
            connectedAt: c.connectedAt,
            activeLeases: this.leasesByDevice.get(c.deviceId)?.size ?? 0,
          });
        }
        const leases: ActiveLeaseView[] = [];
        for (const l of this.leasesById.values()) {
          leases.push({
            leaseId: l.leaseId,
            threadId: l.threadId,
            ownerId: l.deviceId,
            keyId: l.keyId,
            keyName: l.keyName,
            clientId: l.clientId,
            deviceName: l.deviceName,
            clientIp: l.clientIp,
            engine: l.engine,
            mode: l.mode,
            startedAt: l.startedAt,
            lastActivityAt: new Date(l.lastActivityMs).toISOString(),
            connected: this.getBoundConnection(l) !== null,
          });
        }
        const caps = this.getHostCapabilities();
        const mem = process.memoryUsage();
        return {
          hostId: this.hostId,
          hostName: this.opts.hostName ?? os.hostname(),
          uptimeSec: Math.floor(process.uptime()),
          memoryMb: Math.round(mem.rss / (1024 * 1024)),
          heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
          egressActiveSockets: this.egressGuard?.getActiveSocketCount() ?? 0,
          egress: (this.egressGuard?.getStatus() ?? { enabled: false }) as unknown as Record<string, unknown>,
          engines: caps.engines,
          connections,
          leases,
          leakedClosingLeases: this.leakedClosingRunners.size,
        };
      },
      forceDisconnectKey: (keyId) => this.forceDisconnectKey(keyId),
      forceDisconnectOwner: (ownerId) => this.forceDisconnectOwner(ownerId),
      forceTerminateLease: (leaseId) => this.forceTerminateLease(leaseId),
      enforcePolicyOnActiveConnections: () => this.enforcePolicyOnActiveConnections(),
      enforceAccountPolicyOnLeases: () => this.enforceAccountPolicyOnLeases(),
      enforceLocalMcpPolicyOnActiveLeases: () => this.enforceLocalMcpPolicyOnActiveLeases(),
      purgeActiveTurnTranscripts: () => this.purgeActiveTurnTranscripts(),
      purgeNativeWorkspaces: () => this.purgeNativeWorkspaces(),
      forceVerifyEgress: async () => {
        if (!this.egressGuard) return { enabled: false };
        await this.egressGuard.assertVerified(true).catch(() => {});
        return this.egressGuard.getStatus() as unknown as Record<string, unknown>;
      },
      getEngineLoginTarget: (engine, accountId = "default") => {
        const clean = accountId.trim().toLowerCase() || "default";
        const profile = this.adminStore.getAccount(engine, clean);
        if (!profile) {
          throw new Error(`Account "${clean}" not found for ${engine}`);
        }
        return {
          executable: this.getEngineExecutable(engine),
          authDir: this.computeAccountAuthDir(engine, clean),
          accountId: clean,
        };
      },
      listEngineAccountViews: () => this.listEngineAccountViews(),
      probeEngineAccountLimits: (engine, accountId, forceRefresh) =>
        this.probeEngineAccountLimits(engine, accountId, forceRefresh),
      importCodexAuthJson: (accountId, rawJson, actorIp) =>
        this.importCodexAuthJson(accountId, rawJson, actorIp),
      deleteAccountAuthDir: (engine, accountId) => this.deleteAccountAuthDir(engine, accountId),
      getAuthStatusInput: () => ({
        codexAuthDir: this.opts.codexAuthSourceDir,
        claudeConfigDir: this.opts.claudeConfigDir,
        agyAuthDir: this.opts.agyAuthDir,
      }),
      getHostDefaults: () => ({
        maxTotalActiveRunners: this.opts.maxTotalActiveRunners ?? 8,
        maxActiveRunnersPerDevice: this.opts.maxActiveRunnersPerDevice ?? 6,
        idleRunnerTtlMs: this.opts.idleRunnerTtlMs ?? 30 * 60 * 1000,
      }),
      getEgressGuard: () => this.egressGuard,
      allowDirectEgress: () => Boolean(this.opts.allowDirectEgress),
    };
  }

  /** P0-01 + P1-R2-10: Re-validates all live connections against current IP policy, key expiry, and revocation, scoped by exact connectionId! */
  async enforcePolicyOnActiveConnections(): Promise<number> {
    const targetsToKick: Array<{ ownerId: string; connectionId: string }> = [];
    for (const [ownerId, conn] of this.connectionsByDevice.entries()) {
      if (conn.keyId) {
        const check = this.adminStore.verifyActiveApiKeyStatus(
          conn.keyId,
          conn.clientIp,
          conn.isDirectLoopback,
        );
        if (!check.ok) targetsToKick.push({ ownerId, connectionId: conn.connectionId });
      } else {
        const ipOk = this.adminStore.checkGlobalIpAllowed(conn.clientIp, conn.isDirectLoopback);
        if (!ipOk.allowed) targetsToKick.push({ ownerId, connectionId: conn.connectionId });
      }
    }
    let kicked = 0;
    for (const target of targetsToKick) {
      const live = this.connectionsByDevice.get(target.ownerId);
      if (live && live.connectionId === target.connectionId) {
        await this.forceDisconnectConnection(target.ownerId, target.connectionId);
        kicked += 1;
      }
    }
    await this.enforceAccountPolicyOnLeases();
    return kicked;
  }

  /** P2-08: Immediately aborts in-flight local-* MCP streams & strips local-* routes when policy disables local MCP bridging. */
  enforceLocalMcpPolicyOnActiveLeases(): number {
    let aborted = 0;
    for (const lease of this.leasesById.values()) {
      if (lease.destroyed) continue;
      if (this.adminStore.isLocalMcpBridgeAllowed(lease.keyId)) continue;
      if (lease.allowedMcpBridgeRoutes) {
        for (const r of [...lease.allowedMcpBridgeRoutes]) {
          if (isLocalCustomMcpRouteId(r)) lease.allowedMcpBridgeRoutes.delete(r);
        }
      }
      const conn = this.getBoundConnection(lease);
      if (conn) {
        for (const [reqId, st] of [...conn.pendingT3McpStreams.entries()]) {
          if (st.leaseId !== lease.leaseId || st.ended || !isLocalCustomMcpRouteId(st.routeId)) continue;
          conn.pendingT3McpStreams.delete(reqId);
          clearTimeout(st.timer);
          st.res.off("close", st.onClientClose);
          st.ended = true;
          this.send(conn, {
            type: "t3mcp.http.abort",
            reqId,
            leaseId: lease.leaseId,
            leaseGeneration: lease.leaseGeneration,
            reason: "Local MCP bridge disabled by host policy",
          });
          if (!st.res.writableEnded && !st.res.destroyed) {
            if (!st.headersSent) {
              st.res.writeHead(403, { "content-type": "application/json" });
              st.res.end(JSON.stringify({ ok: false, error: "Local MCP bridge disabled by host policy" }));
            } else {
              st.res.end();
            }
          }
          aborted += 1;
        }
      }
    }
    return aborted;
  }

  /** P0-02: Destroys any active OR offline-grace lease whose engine/account authorization was disabled, deleted, or revoked. */
  async enforceAccountPolicyOnLeases(): Promise<number> {
    const victims: Array<{ lease: ActiveLease; reason: string }> = [];
    for (const lease of this.leasesById.values()) {
      if (lease.destroyed) continue;
      const acctCheck = this.checkAccountAuthorizedReadOnly(lease.engine, lease.accountId, lease.keyId);
      if (!acctCheck.ok) {
        victims.push({ lease, reason: `${acctCheck.code}: ${acctCheck.message}` });
      }
    }
    for (const v of victims) {
      await this.destroyLease(v.lease, v.reason);
    }
    return victims.length;
  }

  /** P1-05: Immediately wipes buffered prompt/response text on all active turns when transcript recording is turned off. */
  purgeActiveTurnTranscripts(): void {
    for (const lease of this.leasesById.values()) {
      if (lease.activeTurn) {
        lease.activeTurn.captureTranscript = false;
        lease.activeTurn.prompt = "";
        lease.activeTurn.responseParts = [];
        lease.activeTurn.responseLen = 0;
        lease.activeTurn.itemTexts.clear();
        lease.activeTurn.itemTextLen = 0;
      }
    }
  }

  async forceDisconnectKey(
    keyId: string,
  ): Promise<{ closedConnections: number; closedLeases: number; failedLeases: number }> {
    let closedConnections = 0;
    for (const [ownerId, conn] of [...this.connectionsByDevice.entries()]) {
      if (conn.keyId !== keyId) continue;
      this.rejectAllPendingRpcs(conn, "API Key revoked or disabled");
      this.connectionsByDevice.delete(ownerId);
      closedConnections += 1;
      try {
        conn.socket.close(4003, "API Key revoked or disabled");
      } catch {
        // ignore
      }
    }
    const keyLeases = [...this.leasesById.values()].filter((l) => l.keyId === keyId);
    const results = await Promise.all(
      keyLeases.map((l) => this.destroyLease(l, "API Key revoked or disabled")),
    );
    const closedLeases = results.filter((r) => r.closed).length;
    const failedLeases = results.length - closedLeases;
    return { closedConnections, closedLeases, failedLeases };
  }

  async forceDisconnectConnection(
    ownerId: string,
    connectionId: string,
  ): Promise<{ closedConnections: number; closedLeases: number; failedLeases: number }> {
    let closedConnections = 0;
    const conn = this.connectionsByDevice.get(ownerId);
    if (conn && conn.connectionId === connectionId) {
      this.rejectAllPendingRpcs(conn, "Disconnected by policy enforcement");
      this.connectionsByDevice.delete(ownerId);
      closedConnections = 1;
      try {
        conn.socket.close(4003, "Disconnected by policy enforcement");
      } catch {
        // ignore
      }
    }
    const matchingLeases = [...this.leasesById.values()].filter(
      (l) => l.deviceId === ownerId && (l.boundConnectionId === connectionId || l.boundConnectionId === null),
    );
    const results = await Promise.all(
      matchingLeases.map((l) => this.destroyLease(l, "Disconnected by policy enforcement")),
    );
    const closedLeases = results.filter((r) => r.closed).length;
    const failedLeases = results.length - closedLeases;
    return { closedConnections, closedLeases, failedLeases };
  }

  async forceDisconnectOwner(
    ownerId: string,
  ): Promise<{ closedConnections: number; closedLeases: number; failedLeases: number }> {
    let closedConnections = 0;
    const conn = this.connectionsByDevice.get(ownerId);
    if (conn) {
      this.rejectAllPendingRpcs(conn, "Disconnected by administrator");
      this.connectionsByDevice.delete(ownerId);
      closedConnections = 1;
      try {
        conn.socket.close(4003, "Disconnected by administrator");
      } catch {
        // ignore
      }
    }
    const ownerLeases = [...this.leasesById.values()].filter((l) => l.deviceId === ownerId);
    const results = await Promise.all(
      ownerLeases.map((l) => this.destroyLease(l, "Disconnected by administrator")),
    );
    const closedLeases = results.filter((r) => r.closed).length;
    const failedLeases = results.length - closedLeases;
    return { closedConnections, closedLeases, failedLeases };
  }

  async forceTerminateLease(leaseId: string): Promise<{ ok: boolean; error?: string }> {
    const lease = this.leasesById.get(leaseId);
    if (!lease || lease.destroyed) return { ok: false, error: "Lease not found" };
    const res = await this.destroyLease(lease, "Terminated by administrator");
    return res.closed ? { ok: true } : { ok: false, error: res.error ?? "Failed to close lease runner" };
  }

  async revokeAndDisconnect(deviceId: string): Promise<{ revoked: boolean; closedLeases: number }> {
    const revoked = this.opts.registry.revokeDevice(deviceId);
    const conn = this.connectionsByDevice.get(deviceId);
    if (conn) {
      this.rejectAllPendingRpcs(conn, "Device revoked");
      this.connectionsByDevice.delete(deviceId);
      try {
        conn.socket.close(4003, "Device revoked");
      } catch {
        // ignore
      }
    }
    const deviceLeases = [...this.leasesById.values()].filter((l) => l.deviceId === deviceId);
    await Promise.allSettled(deviceLeases.map((l) => this.destroyLease(l)));
    return { revoked, closedLeases: deviceLeases.length };
  }

  getHostCapabilities(): HostCapabilities {
    const switches = this.adminStore.getSwitches();
    const codexAuthExists = this.adminStore
      .listAccounts("codex")
      .some((a) => {
        if (!a.enabled) return false;
        const dir = this.computeAccountAuthDir("codex", a.accountId);
        return Boolean(dir && fs.existsSync(path.join(dir, "auth.json")));
      });
    const egressStatus = this.egressGuard?.getStatus();
    const allowDirect = Boolean(this.opts.allowDirectEgress) && !this.egressGuard;
    const codexEgressOk = this.egressGuard
      ? !this.egressGuard.isStrict || Boolean(egressStatus?.verified)
      : allowDirect;
    const codexAvailable =
      switches.enginesEnabled.codex &&
      codexAuthExists &&
      codexEgressOk;
    const claudeProxyReady = Boolean(
      (this.egressGuard?.isStrict && egressStatus?.verified) ||
        (this.opts.claudeProxyUrl && this.opts.claudeProxyVerified) ||
        allowDirect,
    );
    const claudeExeReady = !this.opts.claudeExecutable || fs.existsSync(this.opts.claudeExecutable);
    const claudeReady = switches.enginesEnabled.claude && claudeProxyReady && claudeExeReady;
    const agyExeReady = Boolean(this.opts.agyExecutable && fs.existsSync(this.opts.agyExecutable));
    const agyReady = switches.enginesEnabled.agy && claudeProxyReady && agyExeReady;
    const egressLockedReason =
      "Locked offline until verified egress proxy is configured (or start host with --allow-direct-egress)";
    return {
      platform:
        process.platform === "win32"
          ? "win32"
          : process.platform === "darwin"
            ? "darwin"
            : "linux",
      arch: process.arch,
      engines: [
        {
          kind: "codex",
          available: codexAvailable,
          ...(this.egressGuard?.isStrict ? { proxyEnforced: true } : {}),
          ...(codexAvailable
            ? {}
            : {
                reason: !switches.enginesEnabled.codex
                  ? "Disabled in Host Admin Settings"
                  : !codexAuthExists
                    ? "Codex auth.json not configured on host"
                    : egressLockedReason,
              }),
        },
        {
          kind: "claude",
          available: claudeReady,
          proxyEnforced: !allowDirect,
          ...(claudeReady
            ? {}
            : {
                reason: !switches.enginesEnabled.claude
                  ? "Disabled in Host Admin Settings"
                  : !claudeProxyReady
                    ? egressLockedReason
                    : "Claude CLI (--claude-exe) not installed on remote host yet",
              }),
        },
        {
          kind: "agy",
          available: agyReady,
          proxyEnforced: !allowDirect,
          ...(this.agyDetectedVersion ? { version: this.agyDetectedVersion } : {}),
          ...(agyReady
            ? {}
            : {
                reason: !switches.enginesEnabled.agy
                  ? "Disabled in Host Admin Settings"
                  : !claudeProxyReady
                    ? egressLockedReason
                    : "Antigravity CLI (--agy-exe) not installed on remote host yet",
              }),
        },
      ],
      supportsSubagents: true,
      supportsSteer: true,
      supportsResume: true,
      supportsAccountSelection: true,
      supportsT3McpStreaming: true,
      supportsSessionPurpose: true,
    };
  }

  getDeviceStats(deviceId: string) {
    const conn = this.connectionsByDevice.get(deviceId);
    return conn ? conn.meter.snapshot() : null;
  }

  private getDeviceLeaseMap(deviceId: string): Map<string, ActiveLease> {
    let m = this.leasesByDevice.get(deviceId);
    if (!m) {
      m = new Map();
      this.leasesByDevice.set(deviceId, m);
    }
    return m;
  }

  private send(conn: ClientConnection, msg: WireMessage): boolean {
    if (conn.socket.readyState !== WebSocket.OPEN) return false;
    try {
      const frame = encodeWireMessage(msg, {
        compress: conn.capabilities.supportsCompression,
        meter: conn.meter,
      });
      conn.socket.send(frame);
      return true;
    } catch {
      // Never allow oversized or closed-socket send errors to crash the shared Host process! (Fixes P0-R6!)
      return false;
    }
  }

  private getBoundConnection(lease: ActiveLease): ClientConnection | null {
    if (!lease.boundConnectionId || lease.destroyed) return null;
    const conn = this.connectionsByDevice.get(lease.deviceId);
    if (!conn || conn.connectionId !== lease.boundConnectionId) return null;
    if (conn.socket.readyState !== WebSocket.OPEN) return null;
    return conn;
  }

  private markLeaseDisconnected(lease: ActiveLease): void {
    lease.boundConnectionId = null;
    if (lease.disconnectedAtMs === undefined) {
      lease.disconnectedAtMs = Date.now();
    }
    if (lease.expiryTimer) clearTimeout(lease.expiryTimer);
    const graceMs = this.opts.disconnectGraceMs ?? 120_000;
    lease.expiryTimer = setTimeout(() => {
      if (lease.disconnectedAtMs !== undefined && lease.boundConnectionId === null) {
        void this.destroyLease(lease);
      }
    }, graceMs);
  }

  private recordTerminatedTombstone(
    lease: ActiveLease,
    frame: CodexRpcTerminatedMessage | ClaudeProxyTerminatedMessage | AgyProxyTerminatedMessage,
  ): void {
    const now = Date.now();
    for (const [k, v] of this.terminatedProxyTombstones.entries()) {
      if (now - v.recordedAtMs > 5 * 60 * 1000) this.terminatedProxyTombstones.delete(k);
    }
    if (this.terminatedProxyTombstones.size >= 200) {
      const oldest = this.terminatedProxyTombstones.keys().next().value;
      if (oldest) this.terminatedProxyTombstones.delete(oldest);
    }
    this.terminatedProxyTombstones.set(lease.leaseId, {
      deviceId: lease.deviceId,
      threadId: lease.threadId,
      workspaceId: lease.workspaceId,
      frame,
      recordedAtMs: now,
    });
  }

  private sendRawBeforeAuth(socket: WebSocket, msg: WireMessage): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(encodeWireMessage(msg, { compress: false }));
    } catch {
      // ignore
    }
  }

  private handleIncomingSocket(socket: WebSocket, req?: http.IncomingMessage): void {
    (socket as unknown as { _socket?: { setNoDelay?: (noDelay: boolean) => void } })._socket?.setNoDelay?.(true);
    const clientIp = req ? resolveHttpClientIp(req) : "127.0.0.1";
    const directLoopback = req ? isDirectLoopbackRequest(req) : true;
    this.incomingSockets.add(socket);
    let authedConn: ClientConnection | null = null;
    let handshaking = false;
    socket.on("error", () => {
      try {
        socket.terminate();
      } catch {
        // ignore
      }
    });
    const authTimer = setTimeout(() => {
      if (!authedConn) {
        this.sendRawBeforeAuth(socket, {
          type: "hello.error",
          code: "AUTH_INVALID",
          message: "Handshake timeout",
        });
        socket.close(4001, "Handshake timeout");
      }
    }, 10_000);

    socket.on("message", async (raw) => {
      let msg: WireMessage;
      try {
        msg = decodeWireMessage(raw as Buffer, authedConn?.meter);
      } catch {
        socket.close(4000, "Malformed wire frame");
        return;
      }

      if (!authedConn) {
        if (handshaking) return;
        if (msg.type !== "hello") {
          this.sendRawBeforeAuth(socket, {
            type: "hello.error",
            code: "AUTH_INVALID",
            message: "First frame must be hello",
          });
          socket.close(4001, "Expected hello");
          return;
        }
        handshaking = true;
        clearTimeout(authTimer);
        if (msg.protocolVersion !== PROTOCOL_VERSION) {
          const err: HelloError = {
            type: "hello.error",
            code: "UNSUPPORTED_VERSION",
            message: `Host requires protocol v${PROTOCOL_VERSION}, got v${msg.protocolVersion}`,
          };
          this.sendRawBeforeAuth(socket, err);
          socket.close(4002, "Unsupported protocol version");
          return;
        }
        const authResult = this.authenticateCredential(
          msg.token,
          msg.deviceId,
          clientIp,
          directLoopback,
        );
        if (!authResult.ok) {
          this.adminStore.observeIp(clientIp, { authFailure: true, deviceName: msg.deviceName });
          this.adminStore.safeRecordAudit(
            "auth",
            "hello.denied",
            "warn",
            msg.deviceName || msg.deviceId || "unknown",
            clientIp,
            authResult.message,
          );
          const err: HelloError = {
            type: "hello.error",
            code: authResult.errorCode,
            message: authResult.message,
          };
          this.sendRawBeforeAuth(socket, err);
          // P1-09: Fixed short close reason (< 123 bytes); full detail is already in hello.error
          socket.close(4003, authResult.errorCode === "DEVICE_REVOKED" ? "Access revoked" : "Unauthorized");
          return;
        }

        // CRITICAL (Fixes P0-R6-05 & P0-01!):
        // 1) Perform any async egress refresh BEFORE touching device connections or leases.
        // 2) Re-verify credentials & IP policy AFTER the async wait so a revoke/disable during handshake
        //    can NEVER register a revoked connection!
        // 3) Commit connection registration, lease resume, hello.ack, replayFrames, and live binding synchronously!
        if (this.egressGuard?.isStrict && !this.egressGuard.getStatus().verified) {
          await this.egressGuard.assertVerified(false).catch(() => {});
        }
        if (socket.readyState !== WebSocket.OPEN) {
          return;
        }
        const postRefreshAuth = this.authenticateCredential(
          msg.token,
          msg.deviceId,
          clientIp,
          directLoopback,
        );
        if (!postRefreshAuth.ok) {
          this.adminStore.observeIp(clientIp, { authFailure: true, deviceName: msg.deviceName });
          const err: HelloError = {
            type: "hello.error",
            code: postRefreshAuth.errorCode,
            message: postRefreshAuth.message,
          };
          this.sendRawBeforeAuth(socket, err);
          socket.close(4003, postRefreshAuth.errorCode === "DEVICE_REVOKED" ? "Access revoked" : "Unauthorized");
          return;
        }

        const ownerId = postRefreshAuth.ownerId;
        const previous = this.connectionsByDevice.get(ownerId);
        if (previous) {
          this.rejectAllPendingRpcs(previous, "Superseded by newer connection from same client");
          // Unbind ALL leases owned by the superseded connection until explicitly resumed (Fixes P0-R1!)
          const prevLeases = this.leasesByDevice.get(ownerId);
          if (prevLeases) {
            for (const lease of prevLeases.values()) {
              if (lease.boundConnectionId === previous.connectionId) {
                this.markLeaseDisconnected(lease);
              }
            }
          }
          try {
            previous.socket.close(4009, "Superseded by reconnect");
          } catch {
            // ignore
          }
        }

        const conn: ClientConnection = {
          connectionId: `conn_${crypto.randomBytes(6).toString("hex")}`,
          deviceId: ownerId,
          keyId: postRefreshAuth.keyId,
          keyName: postRefreshAuth.keyName,
          clientId: postRefreshAuth.clientId,
          deviceName: msg.deviceName || postRefreshAuth.clientId,
          clientIp,
          isDirectLoopback: directLoopback,
          connectedAt: new Date().toISOString(),
          socket,
          capabilities: msg.capabilities,
          meter: new TrafficMeter(),
          pendingRpcs: new Map(),
          pendingT3McpStreams: new Map(),
          lastSeenMs: Date.now(),
        };
        authedConn = conn;
        this.connectionsByDevice.set(ownerId, conn);
        this.adminStore.observeIp(clientIp, {
          keyName: conn.keyName,
          deviceName: conn.deviceName,
        });
        if (conn.keyId) {
          this.adminStore.touchApiKeyUsage(conn.keyId, clientIp);
        }
        this.adminStore.safeRecordAudit(
          "auth",
          "client.connected",
          "info",
          `${conn.keyName}/${conn.deviceName}`,
          clientIp,
          `Connected (${conn.clientId})`,
        );

        // MULTI-LEASE RESUME (fixes P0-01..04, P0-R1, P0-R2, P0-R6-05, P1-03!):
        // Deduplicate cursors by leaseId & enforce 5-min tombstone TTL on read!
        const resumedLeases: LeaseResumeOutcome[] = [];
        const replayFrames: Array<HostEventMessage | ProxyReplayFrame> = [];
        const leasesToDestroyAfterGap: ActiveLease[] = [];
        const leasesToBindLive: ActiveLease[] = [];
        const seenResumeLeaseIds = new Set<string>();
        const nowMs = Date.now();
        for (const reqCursor of msg.resume ?? []) {
          if (seenResumeLeaseIds.has(reqCursor.leaseId)) continue;
          seenResumeLeaseIds.add(reqCursor.leaseId);
          const lease = this.leasesById.get(reqCursor.leaseId);
          if (
            !lease ||
            lease.destroyed ||
            lease.deviceId !== ownerId ||
            lease.threadId !== reqCursor.threadId ||
            lease.workspaceId !== reqCursor.workspaceId
          ) {
            const tomb = this.terminatedProxyTombstones.get(reqCursor.leaseId);
            if (tomb && nowMs - tomb.recordedAtMs > 5 * 60 * 1000) {
              this.terminatedProxyTombstones.delete(reqCursor.leaseId);
            } else if (
              tomb &&
              tomb.deviceId === ownerId &&
              tomb.threadId === reqCursor.threadId &&
              tomb.workspaceId === reqCursor.workspaceId
            ) {
              this.terminatedProxyTombstones.delete(reqCursor.leaseId);
              resumedLeases.push({
                threadId: reqCursor.threadId,
                leaseId: reqCursor.leaseId,
                status: "terminated",
                leaseGeneration: tomb.frame.leaseGeneration,
                replayedCount: 0,
                exitCode: tomb.frame.code,
                reason: tomb.frame.reason,
              });
              continue;
            }
            resumedLeases.push({
              threadId: reqCursor.threadId,
              leaseId: reqCursor.leaseId,
              status: "expired",
              leaseGeneration: reqCursor.leaseGeneration,
              replayedCount: 0,
            });
            continue;
          }
          // P0-02: Re-verify account/engine authorization BEFORE resuming an offline lease!
          const resumeAcctCheck = this.checkAccountAuthorizedReadOnly(lease.engine, lease.accountId, conn.keyId);
          if (!resumeAcctCheck.ok) {
            leasesToDestroyAfterGap.push(lease);
            resumedLeases.push({
              threadId: lease.threadId,
              leaseId: lease.leaseId,
              status: "terminated",
              leaseGeneration: lease.leaseGeneration,
              replayedCount: 0,
              reason: `${resumeAcctCheck.code}: ${resumeAcctCheck.message}`,
            });
            continue;
          }
          // P1-03: Refresh lease audit metadata from reconnected socket
          lease.clientIp = conn.clientIp;
          lease.isDirectLoopback = conn.isDirectLoopback;
          lease.deviceName = conn.deviceName;

          if (
            (lease.mode === "codex-proxy" ||
              lease.mode === "claude-proxy" ||
              lease.mode === "agy-proxy") &&
            lease.proxyReplayBuffer
          ) {
            const replayResult = lease.proxyReplayBuffer.sinceWithMeta(reqCursor.lastAckSeq);
            if (replayResult.gapDetected) {
              leasesToDestroyAfterGap.push(lease);
              resumedLeases.push({
                threadId: lease.threadId,
                leaseId: lease.leaseId,
                status: "expired",
                leaseGeneration: lease.leaseGeneration,
                replayedCount: 0,
                gapDetected: true,
                droppedBeforeSeq: replayResult.droppedBeforeSeq,
              });
              continue;
            }

            if (lease.expiryTimer) {
              clearTimeout(lease.expiryTimer);
              lease.expiryTimer = undefined;
            }
            lease.disconnectedAtMs = undefined;
            lease.lastActivityMs = Date.now();
            lease.leaseGeneration += 1;
            leasesToBindLive.push(lease);

            let count = 0;
            for (const frame of replayResult.items) {
              if (
                frame.type === "codex.rpc.server_request" &&
                lease.codexProxy &&
                !lease.codexProxy.hasPendingServerRequest(frame.serverRequestId)
              ) {
                continue;
              }
              replayFrames.push({ ...frame, leaseGeneration: lease.leaseGeneration });
              count++;
            }
            resumedLeases.push({
              threadId: lease.threadId,
              leaseId: lease.leaseId,
              status: "active",
              leaseGeneration: lease.leaseGeneration,
              replayedCount: count,
            });
          } else {
            if (lease.expiryTimer) {
              clearTimeout(lease.expiryTimer);
              lease.expiryTimer = undefined;
            }
            lease.disconnectedAtMs = undefined;
            lease.lastActivityMs = Date.now();
            lease.leaseGeneration += 1;
            leasesToBindLive.push(lease);

            const replayResult = lease.replayBuffer.sinceWithMeta(reqCursor.lastAckSeq);
            for (const ev of replayResult.items) {
              replayFrames.push({ ...ev, leaseGeneration: lease.leaseGeneration });
            }
            resumedLeases.push({
              threadId: lease.threadId,
              leaseId: lease.leaseId,
              status: "active",
              leaseGeneration: lease.leaseGeneration,
              replayedCount: replayResult.items.length,
              ...(replayResult.gapDetected
                ? {
                    gapDetected: true,
                    droppedBeforeSeq: replayResult.droppedBeforeSeq,
                  }
                : {}),
            });
          }
        }

        for (const gapLease of leasesToDestroyAfterGap) {
          void this.destroyLease(gapLease);
        }

        const ack: HelloAck = {
          type: "hello.ack",
          protocolVersion: PROTOCOL_VERSION,
          hostId: this.hostId,
          hostName: this.opts.hostName ?? os.hostname(),
          deviceId: conn.clientId,
          connectionId: conn.connectionId,
          capabilities: this.getHostCapabilities(),
          accounts: this.listAuthorizedAccountsForKey(conn.keyId),
          resumedLeases,
        };
        this.send(conn, ack);
        for (const ev of replayFrames) {
          this.send(conn, ev);
        }
        // Only AFTER hello.ack + replayFrames are flushed do we open live event delivery! (Fixes P0-R6-05!)
        for (const liveLease of leasesToBindLive) {
          if (!liveLease.destroyed) {
            liveLease.boundConnectionId = conn.connectionId;
          }
        }
        return;
      }

      authedConn.lastSeenMs = Date.now();
      void this.handleAuthedMessage(authedConn, msg).catch(() => {});
    });

    socket.on("close", () => {
      clearTimeout(authTimer);
      this.incomingSockets.delete(socket);
      if (!authedConn) return;
      const current = this.connectionsByDevice.get(authedConn.deviceId);
      if (current && current.connectionId === authedConn.connectionId) {
        this.connectionsByDevice.delete(authedConn.deviceId);
        this.rejectAllPendingRpcs(authedConn, "Client disconnected");

        const devLeases = this.leasesByDevice.get(authedConn.deviceId);
        if (devLeases) {
          for (const lease of devLeases.values()) {
            if (lease.boundConnectionId === authedConn.connectionId) {
              this.markLeaseDisconnected(lease);
            }
          }
        }
      }
    });
  }

  private rejectAllPendingRpcs(conn: ClientConnection, reason: string): void {
    for (const [rpcId, pending] of conn.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.resolve({
        type: "ws.rpc.res",
        rpcId,
        opId: rpcId,
        ok: false,
        errorCode: "CLIENT_DISCONNECTED",
        errorMessage: reason,
      });
    }
    conn.pendingRpcs.clear();
    for (const [reqId, stream] of conn.pendingT3McpStreams.entries()) {
      clearTimeout(stream.timer);
      stream.res.off("close", stream.onClientClose);
      if (!stream.ended) {
        stream.ended = true;
        if (!stream.headersSent && !stream.res.writableEnded && !stream.res.destroyed) {
          const body = Buffer.from(JSON.stringify({ ok: false, error: reason }), "utf8");
          stream.res.writeHead(503, {
            "content-type": "application/json",
            "content-length": String(body.length),
          });
          stream.res.end(body);
        } else if (!stream.res.destroyed) {
          stream.res.destroy();
        }
      }
      conn.pendingT3McpStreams.delete(reqId);
    }
    conn.pendingT3McpStreams.clear();
  }

  private async handleAuthedMessage(conn: ClientConnection, msg: WireMessage): Promise<void> {
    if (msg.type === "ping") {
      this.send(conn, { type: "pong", ts: msg.ts });
      return;
    }

    // Per-lease ACK (fixes P0-01, P0-03 & P1-03: verify boundConnectionId too!)
    if (msg.type === "event.ack") {
      const lease = this.leasesById.get(msg.leaseId);
      if (
        lease &&
        !lease.destroyed &&
        lease.deviceId === conn.deviceId &&
        lease.boundConnectionId === conn.connectionId &&
        lease.leaseGeneration === msg.leaseGeneration
      ) {
        if (
            (lease.mode === "codex-proxy" ||
              lease.mode === "claude-proxy" ||
              lease.mode === "agy-proxy") &&
            lease.proxyReplayBuffer
          ) {
          lease.proxyReplayBuffer.ackUpTo(msg.seq);
        } else {
          lease.replayBuffer.ackUpTo(msg.seq);
        }
        lease.lastActivityMs = Date.now();
      }
      return;
    }

    if (msg.type === "ws.rpc.res") {
      const pending = conn.pendingRpcs.get(msg.rpcId);
      if (!pending) return;
      conn.pendingRpcs.delete(msg.rpcId);
      clearTimeout(pending.timer);
      pending.resolve(msg);
      return;
    }

    if (msg.type === "t3mcp.http.head") {
      const stream = conn.pendingT3McpStreams.get(msg.reqId);
      if (!stream || stream.state !== "WAIT_HEAD" || stream.res.writableEnded || stream.res.destroyed) {
        return;
      }
      const outHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(msg.headers ?? {})) {
        const lk = k.toLowerCase();
        if (
          lk === "content-type" ||
          lk === "mcp-session-id" ||
          lk === "mcp-protocol-version" ||
          lk === "cache-control"
        ) {
          outHeaders[lk] = v;
        }
      }
      stream.state = "STREAMING";
      stream.headersSent = true;
      stream.res.writeHead(msg.status || (msg.ok ? 200 : 502), outHeaders);
      stream.res.flushHeaders?.();
      return;
    }

    if (msg.type === "t3mcp.http.chunk") {
      const stream = conn.pendingT3McpStreams.get(msg.reqId);
      if (!stream || stream.state !== "STREAMING" || stream.res.writableEnded || stream.res.destroyed) {
        // P1-13: Strictly reject out-of-order chunk before head (WAIT_HEAD) or after end (ENDED)!
        if (stream && stream.state === "WAIT_HEAD") {
          conn.pendingT3McpStreams.delete(msg.reqId);
          clearTimeout(stream.timer);
          stream.res.off("close", stream.onClientClose);
          stream.state = "ENDED";
          stream.ended = true;
          this.send(conn, {
            type: "t3mcp.http.abort",
            reqId: msg.reqId,
            leaseId: stream.leaseId,
            leaseGeneration: stream.leaseGeneration,
            reason: "Protocol violation: received chunk before head",
          });
          if (!stream.res.writableEnded && !stream.res.destroyed) {
            const body = Buffer.from(JSON.stringify({ ok: false, error: "Invalid stream framing (chunk before head)" }), "utf8");
            stream.res.writeHead(502, { "content-type": "application/json", "content-length": String(body.length) });
            stream.res.end(body);
          }
        }
        return;
      }
      if (msg.chunkBase64) {
        const decoded = Buffer.from(msg.chunkBase64, "base64");
        stream.totalBytes += decoded.length;
        // P1-12: Host independently enforces 16 MiB cumulative byte cap on streamed responses!
        if (stream.totalBytes > 16 * 1024 * 1024) {
          conn.pendingT3McpStreams.delete(msg.reqId);
          clearTimeout(stream.timer);
          stream.res.off("close", stream.onClientClose);
          stream.state = "ENDED";
          stream.ended = true;
          this.send(conn, {
            type: "t3mcp.http.abort",
            reqId: msg.reqId,
            leaseId: stream.leaseId,
            leaseGeneration: stream.leaseGeneration,
            reason: "Streamed T3 MCP response exceeded 16 MiB host limit",
          });
          try {
            stream.res.destroy();
          } catch {
            // ignore
          }
          return;
        }
        try {
          const okWrite = stream.res.write(decoded);
          // P1-12: Abort stream if slow HTTP consumer builds excessive socket buffer (>4 MiB)!
          if (!okWrite && stream.res.writableLength > 4 * 1024 * 1024) {
            conn.pendingT3McpStreams.delete(msg.reqId);
            clearTimeout(stream.timer);
            stream.res.off("close", stream.onClientClose);
            stream.state = "ENDED";
            stream.ended = true;
            this.send(conn, {
              type: "t3mcp.http.abort",
              reqId: msg.reqId,
              leaseId: stream.leaseId,
              leaseGeneration: stream.leaseGeneration,
              reason: "Upstream HTTP consumer backpressure limit exceeded",
            });
            stream.res.destroy();
          }
        } catch {
          // ignore write error on closing response
        }
      }
      return;
    }

    if (msg.type === "t3mcp.http.end") {
      const stream = conn.pendingT3McpStreams.get(msg.reqId);
      if (!stream) return;
      conn.pendingT3McpStreams.delete(msg.reqId);
      clearTimeout(stream.timer);
      stream.res.off("close", stream.onClientClose);
      if (stream.ended || stream.state === "ENDED") return;
      stream.state = "ENDED";
      stream.ended = true;
      if (stream.res.writableEnded || stream.res.destroyed) return;
      if (!stream.headersSent) {
        const body = msg.error
          ? Buffer.from(JSON.stringify({ ok: false, error: msg.error }), "utf8")
          : Buffer.alloc(0);
        stream.res.writeHead(msg.ok ? 200 : 502, {
          "content-type": "application/json",
          "content-length": String(body.length),
        });
        stream.res.end(body);
      } else if (!msg.ok) {
        // P1-13: Abort stream on error after headersSent instead of clean EOF!
        try {
          stream.res.destroy();
        } catch {
          // ignore
        }
      } else {
        stream.res.end();
      }
      return;
    }

    if (msg.type === "t3mcp.http.res") {
      const stream = conn.pendingT3McpStreams.get(msg.reqId);
      if (!stream || stream.state !== "WAIT_HEAD") return;
      conn.pendingT3McpStreams.delete(msg.reqId);
      clearTimeout(stream.timer);
      stream.res.off("close", stream.onClientClose);
      if (stream.ended || stream.res.writableEnded || stream.res.destroyed) return;
      stream.state = "ENDED";
      stream.ended = true;
      const outHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(msg.headers ?? {})) {
        const lk = k.toLowerCase();
        if (
          lk === "content-type" ||
          lk === "mcp-session-id" ||
          lk === "mcp-protocol-version" ||
          lk === "cache-control"
        ) {
          outHeaders[lk] = v;
        }
      }
      const bodyBuf = msg.bodyBase64
        ? Buffer.from(msg.bodyBase64, "base64")
        : msg.error
          ? Buffer.from(JSON.stringify({ ok: false, error: msg.error }), "utf8")
          : Buffer.alloc(0);
      outHeaders["content-length"] = String(bodyBuf.length);
      stream.headersSent = true;
      stream.res.writeHead(msg.status || (msg.ok ? 200 : 502), outHeaders);
      stream.res.end(bodyBuf);
      return;
    }

    if (msg.type === "thread.open") {
      await this.handleThreadOpenSerialized(conn, msg);
      return;
    }

    if (msg.type === "codex.proxy.open") {
      await this.handleCodexProxyOpenSerialized(conn, msg);
      return;
    }

    if (msg.type === "codex.proxy.close") {
      const lease = this.resolveAuthorizedLease(conn, msg.threadId, msg.leaseId, msg.leaseGeneration);
      if (lease && lease.mode === "codex-proxy") {
        await this.destroyLease(lease);
      }
      this.sendControlAck(conn, msg.requestId, true);
      return;
    }

    if (msg.type === "claude.proxy.open") {
      await this.handleClaudeProxyOpenSerialized(conn, msg);
      return;
    }

    if (msg.type === "claude.proxy.close") {
      const lease = this.resolveAuthorizedLease(conn, msg.threadId, msg.leaseId, msg.leaseGeneration);
      if (lease && lease.mode === "claude-proxy") {
        await this.destroyLease(lease);
      }
      this.sendControlAck(conn, msg.requestId, true);
      return;
    }

    if (msg.type === "claude.stdio.in") {
      const lease = this.leasesById.get(msg.leaseId);
      if (
        !lease ||
        lease.destroyed ||
        lease.mode !== "claude-proxy" ||
        !lease.claudeProxy ||
        lease.deviceId !== conn.deviceId ||
        lease.boundConnectionId !== conn.connectionId ||
        lease.leaseGeneration !== msg.leaseGeneration
      ) {
        return;
      }
      lease.lastActivityMs = Date.now();
      if (typeof msg.line === "string") {
        // P1-07: Split multi-line payloads so every logical JSON message goes through identical quota/turn checks!
        const subLines = msg.line.split(/\r?\n/);
        for (const subLine of subLines) {
          if (!subLine) continue;
          const promptCheck = this.inspectClaudeStdinPrompt(subLine);
          if (promptCheck !== null) {
            const acctVerdict = this.checkAccountAuthorizedReadOnly("claude", lease.accountId, conn.keyId);
            const verdict = !acctVerdict.ok
              ? { allowed: false as const, code: acctVerdict.code, message: acctVerdict.message }
              : this.adminStore.checkQuotaAndEngineAllowed({
                  keyId: conn.keyId,
                  isStandardKey: conn.keyId !== null,
                  clientIp: conn.clientIp,
                  isDirectLoopback: conn.isDirectLoopback,
                  engine: "claude",
                  currentKeyActiveSessions: 0,
                  checkConcurrency: false,
                });
            if (!verdict.allowed) {
              this.adminStore.safeRecordAudit("quota", "turn.quota_denied", "warn", `${conn.keyName}/${conn.deviceName}`, conn.clientIp, verdict.message);
              const errJson = JSON.stringify({
                type: "result",
                subtype: "error_during_execution",
                is_error: true,
                result: `${verdict.code}: ${verdict.message}`,
              });
              const seq = lease.proxyReplayBuffer?.allocateSeq() ?? 0;
              const errFrame: ClaudeStdioOutMessage = {
                type: "claude.stdio.out",
                seq,
                leaseId: lease.leaseId,
                leaseGeneration: lease.leaseGeneration,
                stream: "stdout",
                line: errJson,
              };
              lease.proxyReplayBuffer?.push(errFrame);
              this.send(conn, errFrame);
              return;
            }
            try {
              this.startLeaseTurn(lease, promptCheck.prompt, promptCheck.model);
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              const errJson = JSON.stringify({
                type: "result",
                subtype: "error_during_execution",
                is_error: true,
                result: `QUOTA_LEDGER_ERROR: ${errMsg}`,
              });
              const seq = lease.proxyReplayBuffer?.allocateSeq() ?? 0;
              const errFrame: ClaudeStdioOutMessage = {
                type: "claude.stdio.out",
                seq,
                leaseId: lease.leaseId,
                leaseGeneration: lease.leaseGeneration,
                stream: "stdout",
                line: errJson,
              };
              lease.proxyReplayBuffer?.push(errFrame);
              this.send(conn, errFrame);
              return;
            }
          }
          lease.claudeProxy.writeStdinLine(subLine);
        }
      }
      if (msg.eof) {
        lease.claudeProxy.endStdin();
      }
      return;
    }

    if (msg.type === "agy.proxy.open") {
      await this.handleAgyProxyOpenSerialized(conn, msg);
      return;
    }

    if (msg.type === "agy.proxy.close") {
      const lease = this.resolveAuthorizedLease(conn, msg.threadId, msg.leaseId, msg.leaseGeneration);
      if (lease && lease.mode === "agy-proxy") {
        await this.destroyLease(lease);
      }
      this.sendControlAck(conn, msg.requestId, true);
      return;
    }

    if (msg.type === "agy.stdio.in") {
      const lease = this.leasesById.get(msg.leaseId);
      if (
        !lease ||
        lease.destroyed ||
        lease.mode !== "agy-proxy" ||
        !lease.agyProxy ||
        lease.deviceId !== conn.deviceId ||
        lease.boundConnectionId !== conn.connectionId ||
        lease.leaseGeneration !== msg.leaseGeneration
      ) {
        return;
      }
      lease.lastActivityMs = Date.now();
      if (typeof msg.line === "string") {
        // P1-07: Split multi-line payloads so every logical JSON-RPC message goes through identical quota/turn checks!
        const subLines = msg.line.split(/\r?\n/);
        for (const subLine of subLines) {
          if (!subLine) continue;
          const promptCheck = this.inspectAgyStdinPrompt(subLine);
          if (promptCheck !== null) {
            const acctVerdict = this.checkAccountAuthorizedReadOnly("agy", lease.accountId, conn.keyId);
            const verdict = !acctVerdict.ok
              ? { allowed: false as const, code: acctVerdict.code, message: acctVerdict.message }
              : this.adminStore.checkQuotaAndEngineAllowed({
                  keyId: conn.keyId,
                  isStandardKey: conn.keyId !== null,
                  clientIp: conn.clientIp,
                  isDirectLoopback: conn.isDirectLoopback,
                  engine: "agy",
                  currentKeyActiveSessions: 0,
                  checkConcurrency: false,
                });
            if (!verdict.allowed) {
              this.adminStore.safeRecordAudit("quota", "turn.quota_denied", "warn", `${conn.keyName}/${conn.deviceName}`, conn.clientIp, verdict.message);
              if (promptCheck.rpcId !== undefined) {
                const errJson = JSON.stringify({
                  jsonrpc: "2.0",
                  id: promptCheck.rpcId,
                  error: { code: -32029, message: `${verdict.code}: ${verdict.message}` },
                });
                const seq = lease.proxyReplayBuffer?.allocateSeq() ?? 0;
                const errFrame: AgyStdioOutMessage = {
                  type: "agy.stdio.out",
                  seq,
                  leaseId: lease.leaseId,
                  leaseGeneration: lease.leaseGeneration,
                  stream: "stdout",
                  line: errJson,
                };
                lease.proxyReplayBuffer?.push(errFrame);
                this.send(conn, errFrame);
              }
              return;
            }
            try {
              this.startLeaseTurn(
                lease,
                promptCheck.prompt,
                promptCheck.model,
                promptCheck.rpcId,
                promptCheck.sessionId,
              );
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              if (promptCheck.rpcId !== undefined) {
                const errJson = JSON.stringify({
                  jsonrpc: "2.0",
                  id: promptCheck.rpcId,
                  error: { code: -32029, message: `QUOTA_LEDGER_ERROR: ${errMsg}` },
                });
                const seq = lease.proxyReplayBuffer?.allocateSeq() ?? 0;
                const errFrame: AgyStdioOutMessage = {
                  type: "agy.stdio.out",
                  seq,
                  leaseId: lease.leaseId,
                  leaseGeneration: lease.leaseGeneration,
                  stream: "stdout",
                  line: errJson,
                };
                lease.proxyReplayBuffer?.push(errFrame);
                this.send(conn, errFrame);
              }
              return;
            }
          }
          lease.agyProxy.writeStdinLine(subLine);
        }
      }
      if (msg.eof) {
        lease.agyProxy.endStdin();
      }
      return;
    }

    if (msg.type === "codex.rpc.request") {
      const lease = this.leasesById.get(msg.leaseId);
      if (
        !lease ||
        lease.destroyed ||
        lease.mode !== "codex-proxy" ||
        !lease.codexProxy ||
        lease.deviceId !== conn.deviceId ||
        lease.boundConnectionId !== conn.connectionId ||
        lease.leaseGeneration !== msg.leaseGeneration
      ) {
        this.send(conn, {
          type: "codex.rpc.response",
          rpcId: msg.rpcId,
          leaseId: msg.leaseId,
          leaseGeneration: msg.leaseGeneration,
          ok: false,
          error: { code: -32000, message: "Unknown or stale Codex proxy lease" },
        });
        return;
      }
      lease.lastActivityMs = Date.now();
      let startedCodexTurn: ActiveTurnTracker | undefined;
      let prevCodexTurn: ActiveTurnTracker | undefined;
      let resumedThreadIdForRollback = "";
      if (msg.method === "thread/resume") {
        const rp = msg.params && typeof msg.params === "object" ? (msg.params as Record<string, unknown>) : null;
        const rtid = typeof rp?.threadId === "string" ? rp.threadId : "";
        if (rtid) {
          if (!lease.resumedCodexThreads) lease.resumedCodexThreads = new Set();
          lease.resumedCodexThreads.add(rtid);
          resumedThreadIdForRollback = rtid;
        }
      }
      if (msg.method === "turn/start") {
        const acctVerdict = this.checkAccountAuthorizedReadOnly("codex", lease.accountId, conn.keyId);
        const verdict = !acctVerdict.ok
          ? { allowed: false as const, code: acctVerdict.code, message: acctVerdict.message }
          : this.adminStore.checkQuotaAndEngineAllowed({
              keyId: conn.keyId,
              isStandardKey: conn.keyId !== null,
              clientIp: conn.clientIp,
              isDirectLoopback: conn.isDirectLoopback,
              engine: "codex",
              currentKeyActiveSessions: 0,
              checkConcurrency: false,
            });
        if (!verdict.allowed) {
          this.adminStore.safeRecordAudit("quota", "turn.quota_denied", "warn", `${conn.keyName}/${conn.deviceName}`, conn.clientIp, verdict.message);
          this.send(conn, {
            type: "codex.rpc.response",
            rpcId: msg.rpcId,
            leaseId: lease.leaseId,
            leaseGeneration: lease.leaseGeneration,
            ok: false,
            error: { code: -32029, message: `${verdict.code}: ${verdict.message}` },
          });
          return;
        }
        const { prompt, model, threadId } = this.extractCodexTurnStartInfo(msg.params);
        prevCodexTurn = lease.activeTurn;
        try {
          startedCodexTurn = this.startLeaseTurn(
            lease,
            prompt,
            model,
            undefined,
            undefined,
            threadId || lease.codexProxy.primaryProviderThreadId || undefined,
          );
        } catch (err) {
          this.send(conn, {
            type: "codex.rpc.response",
            rpcId: msg.rpcId,
            leaseId: lease.leaseId,
            leaseGeneration: lease.leaseGeneration,
            ok: false,
            error: {
              code: -32029,
              message: `QUOTA_LEDGER_ERROR: ${err instanceof Error ? err.message : String(err)}`,
            },
          });
          return;
        }
      }
      try {
        const result = await lease.codexProxy.forwardRequest(msg.method, msg.params);
        if (startedCodexTurn && result && typeof result === "object") {
          const rObj = result as Record<string, unknown>;
          const turnObj = rObj.turn && typeof rObj.turn === "object" ? (rObj.turn as Record<string, unknown>) : null;
          if (typeof turnObj?.id === "string" && !startedCodexTurn.nativeTurnId) {
            startedCodexTurn.nativeTurnId = turnObj.id;
          }
        }
        const targetConn = this.getBoundConnection(lease) ?? conn;
        this.send(targetConn, {
          type: "codex.rpc.response",
          rpcId: msg.rpcId,
          leaseId: lease.leaseId,
          leaseGeneration: lease.leaseGeneration,
          ok: true,
          result,
        });
      } catch (err: unknown) {
        if (resumedThreadIdForRollback) {
          lease.resumedCodexThreads?.delete(resumedThreadIdForRollback);
        }
        // P1-04 + P0-R5-01: Roll back pending turn tracker AND cancel persisted billable turn marker if upstream rejected turn/start!
        if (startedCodexTurn && lease.activeTurn === startedCodexTurn && startedCodexTurn.totalTokens === 0) {
          if (startedCodexTurn.billableTurnId) {
            this.adminStore.cancelBillableTurn(startedCodexTurn.billableTurnId);
          }
          lease.activeTurn = prevCodexTurn;
        }
        const errObj =
          err && typeof err === "object" && "message" in err
            ? (err as { code?: number; message: string; data?: unknown })
            : { code: -32000, message: String(err) };
        const targetConn = this.getBoundConnection(lease) ?? conn;
        this.send(targetConn, {
          type: "codex.rpc.response",
          rpcId: msg.rpcId,
          leaseId: lease.leaseId,
          leaseGeneration: lease.leaseGeneration,
          ok: false,
          error: {
            code: typeof errObj.code === "number" ? errObj.code : -32000,
            message: String(errObj.message),
            ...(errObj.data !== undefined ? { data: errObj.data } : {}),
          },
        });
      }
      return;
    }

    if (msg.type === "codex.rpc.notify") {
      const lease = this.leasesById.get(msg.leaseId);
      if (
        !lease ||
        lease.destroyed ||
        lease.mode !== "codex-proxy" ||
        !lease.codexProxy ||
        lease.deviceId !== conn.deviceId ||
        lease.boundConnectionId !== conn.connectionId ||
        lease.leaseGeneration !== msg.leaseGeneration
      ) {
        return;
      }
      lease.lastActivityMs = Date.now();
      try {
        lease.codexProxy.forwardNotify(msg.method, msg.params);
      } catch {
        // ignore if proxy already closing
      }
      return;
    }

    if (msg.type === "codex.rpc.server_response") {
      const lease = this.leasesById.get(msg.leaseId);
      if (
        !lease ||
        lease.destroyed ||
        lease.mode !== "codex-proxy" ||
        !lease.codexProxy ||
        lease.deviceId !== conn.deviceId ||
        lease.boundConnectionId !== conn.connectionId ||
        lease.leaseGeneration !== msg.leaseGeneration
      ) {
        return;
      }
      lease.lastActivityMs = Date.now();
      let delivered = false;
      try {
        delivered = lease.codexProxy.respondToServerRequest(msg.serverRequestId, {
          ok: msg.ok,
          result: msg.result,
          error: msg.error,
        });
      } catch {
        delivered = false;
      }
      // Only ACK when upstream accepted the response (Fixes P1-10!)
      if (delivered) {
        this.send(conn, {
          type: "codex.rpc.server_response_ack",
          serverRequestId: msg.serverRequestId,
          leaseId: lease.leaseId,
          leaseGeneration: lease.leaseGeneration,
        });
      }
      return;
    }

    if (msg.type === "turn.start") {
      const lease = this.resolveAuthorizedLease(conn, msg.threadId, msg.leaseId, msg.leaseGeneration);
      if (!lease || !lease.runner) {
        this.sendControlAck(conn, msg.requestId, false, "LEASE_STALE", "Unknown or stale lease");
        return;
      }
      const acctVerdict = this.checkAccountAuthorizedReadOnly(lease.engine, lease.accountId, conn.keyId);
      const verdict = !acctVerdict.ok
        ? { allowed: false as const, code: acctVerdict.code, message: acctVerdict.message }
        : this.adminStore.checkQuotaAndEngineAllowed({
            keyId: conn.keyId,
            isStandardKey: conn.keyId !== null,
            clientIp: conn.clientIp,
            isDirectLoopback: conn.isDirectLoopback,
            engine: lease.engine,
            currentKeyActiveSessions: 0,
            checkConcurrency: false,
          });
      if (!verdict.allowed) {
        this.adminStore.safeRecordAudit("quota", "turn.quota_denied", "warn", `${conn.keyName}/${conn.deviceName}`, conn.clientIp, verdict.message);
        this.sendControlAck(conn, msg.requestId, false, verdict.code, verdict.message);
        return;
      }
      lease.lastActivityMs = Date.now();
      const prevTurn = lease.activeTurn;
      let startedTurn: ActiveTurnTracker;
      try {
        startedTurn = this.startLeaseTurn(lease, msg.text, msg.model ?? "");
      } catch (err: unknown) {
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "QUOTA_LEDGER_ERROR",
          err instanceof Error ? err.message : String(err),
        );
        return;
      }
      try {
        await lease.runner.startTurn({
          turnId: msg.turnId,
          text: msg.text,
          model: msg.model,
          reasoningEffort: msg.reasoningEffort,
        });
        this.sendControlAck(conn, msg.requestId, true);
      } catch (err: unknown) {
        if (lease.activeTurn === startedTurn && startedTurn.totalTokens === 0) {
          if (startedTurn.billableTurnId) {
            this.adminStore.cancelBillableTurn(startedTurn.billableTurnId);
          }
          lease.activeTurn = prevTurn;
        }
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "TURN_START_FAILED",
          err instanceof Error ? err.message : String(err),
        );
      }
      return;
    }

    if (msg.type === "turn.steer") {
      const lease = this.resolveAuthorizedLease(conn, msg.threadId, msg.leaseId, msg.leaseGeneration);
      if (!lease || !lease.runner) {
        this.sendControlAck(conn, msg.requestId, false, "LEASE_STALE", "Unknown or stale lease");
        return;
      }
      lease.lastActivityMs = Date.now();
      try {
        await lease.runner.steerTurn({ turnId: msg.turnId, text: msg.text });
        this.sendControlAck(conn, msg.requestId, true);
      } catch (err: unknown) {
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "STEER_FAILED",
          err instanceof Error ? err.message : String(err),
        );
      }
      return;
    }

    if (msg.type === "turn.interrupt") {
      const lease = this.resolveAuthorizedLease(conn, msg.threadId, msg.leaseId, msg.leaseGeneration);
      if (!lease || !lease.runner) {
        this.sendControlAck(conn, msg.requestId, false, "LEASE_STALE", "Unknown or stale lease");
        return;
      }
      lease.lastActivityMs = Date.now();
      try {
        await lease.runner.interruptTurn({
          turnId: msg.turnId,
          subagentThreadId: msg.subagentThreadId,
        });
        this.sendControlAck(conn, msg.requestId, true);
      } catch (err: unknown) {
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "INTERRUPT_FAILED",
          err instanceof Error ? err.message : String(err),
        );
      }
      return;
    }

    if (msg.type === "approval.decision") {
      const lease = this.resolveAuthorizedLease(conn, msg.threadId, msg.leaseId, msg.leaseGeneration);
      if (!lease || !lease.runner) return;
      lease.lastActivityMs = Date.now();
      await lease.runner.respondApproval({
        approvalId: msg.approvalId,
        decision: msg.decision,
      });
      return;
    }

    if (msg.type === "thread.close") {
      const lease = this.resolveAuthorizedLease(conn, msg.threadId, msg.leaseId, msg.leaseGeneration);
      if (lease) {
        await this.destroyLease(lease);
      }
      this.sendControlAck(conn, msg.requestId, true);
      return;
    }
  }

  private resolveAuthorizedLease(
    conn: ClientConnection,
    threadId: string,
    leaseId: string,
    leaseGeneration: number,
  ): ActiveLease | null {
    const lease = this.leasesById.get(leaseId);
    if (!lease || lease.destroyed) return null;
    if (lease.deviceId !== conn.deviceId) return null;
    if (lease.boundConnectionId !== conn.connectionId) return null;
    if (lease.threadId !== threadId) return null;
    if (lease.leaseGeneration !== leaseGeneration) return null;
    return lease;
  }

  /**
   * Serializes concurrent `thread.open` requests for the same (deviceId, threadId) with latest-wins
   * coalescing so queued superseded opens never wastefully spawn+destroy extra Runners!
   */
  private async handleThreadOpenSerialized(
    conn: ClientConnection,
    msg: ThreadOpenRequest,
  ): Promise<void> {
    const lockKey = JSON.stringify([conn.deviceId, msg.threadId]);
    const ticket = ++this.openTicketCounter;
    this.latestOpenTicket.set(lockKey, ticket);
    const prev = this.openingLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => next);
    this.openingLocks.set(lockKey, chained);
    await prev;
    try {
      if (this.latestOpenTicket.get(lockKey) !== ticket) {
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "OPEN_SUPERSEDED",
          "Superseded by a newer open request for the same thread",
        );
        return;
      }
      await this.handleThreadOpenInner(conn, msg, lockKey, ticket);
    } finally {
      release();
      if (this.openingLocks.get(lockKey) === chained) {
        this.openingLocks.delete(lockKey);
        this.latestOpenTicket.delete(lockKey);
      }
    }
  }

  private async handleCodexProxyOpenSerialized(
    conn: ClientConnection,
    msg: CodexProxyOpenRequest,
  ): Promise<void> {
    const lockKey = JSON.stringify([conn.deviceId, msg.threadId]);
    const ticket = ++this.openTicketCounter;
    this.latestOpenTicket.set(lockKey, ticket);
    const prev = this.openingLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => next);
    this.openingLocks.set(lockKey, chained);
    await prev;
    try {
      if (this.latestOpenTicket.get(lockKey) !== ticket) {
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "OPEN_SUPERSEDED",
          "Superseded by a newer proxy open request for the same thread",
        );
        return;
      }
      await this.handleCodexProxyOpenInner(conn, msg, lockKey, ticket);
    } finally {
      release();
      if (this.openingLocks.get(lockKey) === chained) {
        this.openingLocks.delete(lockKey);
        this.latestOpenTicket.delete(lockKey);
      }
    }
  }

  private totalReservedRunners(): number {
    let total = 0;
    for (const v of this.reservedRunnersByDevice.values()) total += v;
    return total;
  }

  private countActiveAndReservedForKey(keyId: string | null): number {
    if (!keyId) return 0;
    let active = 0;
    for (const lease of this.leasesById.values()) {
      if (!lease.destroyed && lease.keyId === keyId) active += 1;
    }
    return (
      active +
      (this.reservedRunnersByKey.get(keyId) ?? 0) +
      (this.closingRunnersByKey.get(keyId) ?? 0)
    );
  }

  private tryReserveRunnerSlot(
    conn: ClientConnection,
    requestId: string,
    engine: AgentEngineKind,
  ): boolean {
    // P1-04: Never reserve a new runner slot or spawn a new process once Host stop() has begun!
    if (this.stopping) {
      this.sendControlAck(conn, requestId, false, "HOST_STOPPING", "Remote Workspace Host is shutting down");
      return false;
    }
    const policy = this.adminStore.checkQuotaAndEngineAllowed({
      keyId: conn.keyId,
      isStandardKey: conn.keyId !== null,
      clientIp: conn.clientIp,
      isDirectLoopback: conn.isDirectLoopback,
      engine,
      currentKeyActiveSessions: this.countActiveAndReservedForKey(conn.keyId),
      checkConcurrency: true,
    });
    if (!policy.allowed) {
      this.adminStore.safeRecordAudit(
        policy.code === "ENGINE_DISABLED" || policy.code === "ENGINE_FORBIDDEN" ? "engine" : "quota",
        "session.policy_denied",
        "warn",
        `${conn.keyName}/${conn.deviceName}`,
        conn.clientIp,
        policy.message,
      );
      this.sendControlAck(conn, requestId, false, policy.code, policy.message);
      return false;
    }

    const switches = this.adminStore.getSwitches();
    const globalQuota = this.adminStore.getGlobalQuota();
    const currentDevLeases = this.leasesByDevice.get(conn.deviceId);
    const activeDevCount = currentDevLeases?.size ?? 0;
    const defaultMaxPerDevice = this.opts.maxActiveRunnersPerDevice ?? 6;
    const maxPerDevice = switches.enforceQuotas
      ? globalQuota.maxSessionsPerDevice > 0
        ? globalQuota.maxSessionsPerDevice
        : defaultMaxPerDevice
      : 32;
    const devReserved = this.reservedRunnersByDevice.get(conn.deviceId) ?? 0;
    if (activeDevCount + devReserved >= maxPerDevice) {
      this.sendControlAck(
        conn,
        requestId,
        false,
        "RUNNER_LIMIT_REACHED",
        `Device already has ${activeDevCount + devReserved} active/starting remote sessions (limit ${maxPerDevice}). Close an idle session first.`,
      );
      return false;
    }
    const defaultMaxTotal = this.opts.maxTotalActiveRunners ?? 8;
    const maxTotal = switches.enforceQuotas
      ? globalQuota.maxTotalConcurrentSessions > 0
        ? globalQuota.maxTotalConcurrentSessions
        : defaultMaxTotal
      : 64;
    const totalActiveAndReserved =
      this.leasesById.size + this.totalReservedRunners() + this.closingLeasesCount;
    if (totalActiveAndReserved >= maxTotal) {
      this.sendControlAck(
        conn,
        requestId,
        false,
        "HOST_CAPACITY_REACHED",
        `Remote host already has ${totalActiveAndReserved} active/starting sessions across all devices (host limit ${maxTotal}). Close an idle session first.`,
      );
      return false;
    }
    this.reservedRunnersByDevice.set(conn.deviceId, devReserved + 1);
    if (conn.keyId) {
      this.reservedRunnersByKey.set(conn.keyId, (this.reservedRunnersByKey.get(conn.keyId) ?? 0) + 1);
    }
    return true;
  }

  private releaseRunnerSlot(conn: ClientConnection): void {
    const cur = (this.reservedRunnersByDevice.get(conn.deviceId) ?? 1) - 1;
    if (cur <= 0) this.reservedRunnersByDevice.delete(conn.deviceId);
    else this.reservedRunnersByDevice.set(conn.deviceId, cur);
    if (conn.keyId) {
      const kCur = (this.reservedRunnersByKey.get(conn.keyId) ?? 1) - 1;
      if (kCur <= 0) this.reservedRunnersByKey.delete(conn.keyId);
      else this.reservedRunnersByKey.set(conn.keyId, kCur);
    }
  }

  private validateOpenCommit(
    conn: ClientConnection,
    engine: AgentEngineKind,
    accountId: string,
    snapEgressGen: number,
    lockKey?: string,
    ticket?: number,
  ): { ok: true } | { ok: false; code: string; message: string; stillConnected: boolean } {
    if (this.stopping) {
      return { ok: false, code: "HOST_STOPPING", message: "Remote host is shutting down", stillConnected: false };
    }
    const liveConn = this.connectionsByDevice.get(conn.deviceId);
    const stillConnected = Boolean(liveConn && liveConn.connectionId === conn.connectionId);
    if (!stillConnected) {
      return { ok: false, code: "CLIENT_DISCONNECTED", message: "Client disconnected during startup", stillConnected: false };
    }
    if (lockKey !== undefined && ticket !== undefined && this.latestOpenTicket.get(lockKey) !== ticket) {
      return {
        ok: false,
        code: "OPEN_SUPERSEDED",
        message: "Superseded by a newer open request while starting",
        stillConnected: true,
      };
    }
    // P0-R2-02: Never commit a lease if egress violated during async startup!
    if (
      this.egressGeneration !== snapEgressGen ||
      (this.egressGuard?.isStrict && !this.egressGuard.getStatus().verified)
    ) {
      return {
        ok: false,
        code: "EGRESS_UNVERIFIED",
        message: "Egress proxy verification failed during session startup",
        stillConnected: true,
      };
    }
    // P0-02: Re-verify account authorization at commit time (catches mid-startup disable/delete/revoke)!
    const acctCheck = this.checkAccountAuthorizedReadOnly(engine, accountId, conn.keyId);
    if (!acctCheck.ok) {
      return { ok: false, code: acctCheck.code, message: acctCheck.message, stillConnected: true };
    }
    // P1-R2-10 + P1-R3-02: Re-verify key status, IP policy, engine permissions & live concurrency cap (excluding our own reserved slot)!
    const policy = this.adminStore.checkQuotaAndEngineAllowed({
      keyId: conn.keyId,
      isStandardKey: conn.keyId !== null,
      clientIp: conn.clientIp,
      isDirectLoopback: conn.isDirectLoopback,
      engine,
      currentKeyActiveSessions: Math.max(0, this.countActiveAndReservedForKey(conn.keyId) - 1),
      checkConcurrency: true,
    });
    if (!policy.allowed) {
      return { ok: false, code: policy.code, message: policy.message, stillConnected: true };
    }
    return { ok: true };
  }

  // ---------- Turn, Token & Transcript Tracking ----------

  private static readonly MAX_TURN_RESPONSE_CHARS = 128 * 1024;
  private static readonly MAX_TURN_ITEMS = 128;
  private static readonly MAX_TURN_TOOLS = 100;

  private isLeaseBusy(lease: ActiveLease): boolean {
    if (lease.destroyed) return false;
    if (lease.activeTurn && !lease.activeTurn.flushed) return true;
    if (lease.codexProxy && lease.codexProxy.pendingServerRequestCount > 0) return true;
    const conn = this.getBoundConnection(lease);
    if (conn) {
      for (const pending of conn.pendingRpcs.values()) {
        if (pending.leaseId === lease.leaseId) return true;
      }
      for (const stream of conn.pendingT3McpStreams.values()) {
        if (stream.leaseId === lease.leaseId && !stream.ended) return true;
      }
    }
    return false;
  }

  private startLeaseTurn(
    lease: ActiveLease,
    prompt: string,
    model = "",
    agyPromptRpcId?: string | number,
    agySessionId?: string,
    primaryThreadId?: string,
    requireInflightMarker = true,
  ): ActiveTurnTracker {
    // Flush any previous unsettled activeTurn before starting a new one so billableTurnId markers NEVER leak!
    if (lease.activeTurn && !lease.activeTurn.flushed) {
      this.flushLeaseTurn(lease, "interrupted");
    }
    // P1-05: Snapshot privacy switch at turn creation — never buffer text when recording is off!
    const captureTranscript = this.adminStore.getSwitches().recordConversationTranscripts;
    const billableTurnId = `bt_${crypto.randomBytes(6).toString("hex")}`;
    const keyId = lease.keyId ?? `dev_${lease.clientId}`;
    // P0-R5-01: When starting a client-initiated turn, fail immediately if inflight marker cannot be persisted!
    if (requireInflightMarker) {
      this.adminStore.beginBillableTurn(billableTurnId, keyId);
    } else {
      try {
        this.adminStore.beginBillableTurn(billableTurnId, keyId);
      } catch {
        // Passive observer fallback (turn already running upstream)
      }
    }
    const tracker: ActiveTurnTracker = {
      startedAtMs: Date.now(),
      billableTurnId,
      captureTranscript,
      flushed: false,
      prompt: captureTranscript ? prompt.slice(0, 64 * 1024) : "",
      responseParts: [],
      responseLen: 0,
      itemTexts: new Map<string, string>(),
      itemTextLen: 0,
      plainSegmentSeq: 0,
      claudeAnonMsgSeq: 0,
      model,
      tools: new Set<string>(),
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      ...(primaryThreadId ? { primaryThreadId } : {}),
      ...(agyPromptRpcId !== undefined ? { agyPromptRpcId } : {}),
      ...(agySessionId ? { agySessionId } : {}),
    };
    lease.activeTurn = tracker;
    return tracker;
  }

  /** P1-R2-05 + P1-R3-03: Replaces or sets an item's text under a single unified 128 KiB total budget across BOTH itemTexts and responseParts! */
  private setLeaseItemText(lease: ActiveLease, itemId: string, text: string): void {
    const turn = lease.activeTurn;
    if (!turn || !text || !turn.captureTranscript) return;
    const prev = turn.itemTexts.get(itemId);
    if (prev === undefined && turn.itemTexts.size >= RemoteWorkspaceHost.MAX_TURN_ITEMS) return;
    const prevLen = prev?.length ?? 0;
    const usedExcludingThis = turn.itemTextLen - prevLen + turn.responseLen;
    const available = RemoteWorkspaceHost.MAX_TURN_RESPONSE_CHARS - usedExcludingThis;
    if (available <= 0) return;
    const bounded = text.length > available ? text.slice(0, available) : text;
    turn.itemTexts.set(itemId, bounded);
    turn.itemTextLen = turn.itemTextLen - prevLen + bounded.length;
    turn.lastResponseKey = itemId;
  }

  /** P1-R3-03 + P1-R5-02: Preserves exact ordering of interleaved anonymous and itemId chunks under ONE shared 128 KiB budget! */
  private appendLeaseResponse(lease: ActiveLease, chunk: string, itemId?: string): void {
    const turn = lease.activeTurn;
    if (!turn || !chunk || !turn.captureTranscript) return;
    const remaining = RemoteWorkspaceHost.MAX_TURN_RESPONSE_CHARS - (turn.itemTextLen + turn.responseLen);
    if (remaining <= 0) return;
    const piece = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
    let key: string;
    if (itemId) {
      key = itemId;
    } else if (turn.lastResponseKey && turn.lastResponseKey.startsWith("__plain_")) {
      key = turn.lastResponseKey;
    } else {
      key = `__plain_${++turn.plainSegmentSeq}`;
    }
    const prev = turn.itemTexts.get(key);
    if (prev === undefined && turn.itemTexts.size >= RemoteWorkspaceHost.MAX_TURN_ITEMS) return;
    turn.itemTexts.set(key, (prev ?? "") + piece);
    turn.itemTextLen += piece.length;
    turn.lastResponseKey = key;
  }

  private recordTurnTool(lease: ActiveLease, toolName: string): void {
    if (!lease.activeTurn || !toolName) return;
    if (lease.activeTurn.tools.size < RemoteWorkspaceHost.MAX_TURN_TOOLS) {
      lease.activeTurn.tools.add(toolName);
    }
  }

  private flushLeaseTurn(
    lease: ActiveLease,
    status: "ok" | "error" | "interrupted" = "ok",
    override?: {
      model?: string;
      responseText?: string;
      inputTokens?: number;
      outputTokens?: number;
      cachedTokens?: number;
      cacheWriteTokens?: number;
      totalTokens?: number;
    },
  ): void {
    const turn = lease.activeTurn;
    if (turn?.flushed) return;
    if (turn) turn.flushed = true;
    const now = Date.now();
    const inputTokens = Math.max(0, Math.floor(override?.inputTokens ?? turn?.inputTokens ?? 0));
    const outputTokens = Math.max(0, Math.floor(override?.outputTokens ?? turn?.outputTokens ?? 0));
    const cachedTokens = Math.max(0, Math.floor(override?.cachedTokens ?? turn?.cachedTokens ?? 0));
    const cacheWriteTokens = Math.max(0, Math.floor(override?.cacheWriteTokens ?? turn?.cacheWriteTokens ?? 0));
    const totalTokens = Math.max(
      0,
      Math.floor(override?.totalTokens ?? turn?.totalTokens ?? inputTokens + outputTokens),
    );
    const model = override?.model || turn?.model || lease.engine;
    const captureAllowed = Boolean(turn?.captureTranscript && this.adminStore.getSwitches().recordConversationTranscripts);
    const promptText = captureAllowed ? (turn?.prompt ?? "") : "";
    let assembledResponse = "";
    if (captureAllowed) {
      if (turn && turn.itemTexts.size > 0) {
        assembledResponse = [...turn.itemTexts.values()].join("\n\n");
      } else if (turn && turn.responseParts.length > 0) {
        assembledResponse = turn.responseParts.join("");
      }
      if (override?.responseText && !assembledResponse) {
        assembledResponse = override.responseText;
      }
    }
    const durationMs = turn ? Math.max(0, now - turn.startedAtMs) : 0;
    const toolsUsed = turn ? [...turn.tools] : [];
    lease.activeTurn = undefined;

    if (!turn && totalTokens === 0 && !assembledResponse) return;

    const keyId = lease.keyId ?? `dev_${lease.clientId}`;
    try {
      this.adminStore.recordUsage({
        keyId,
        keyName: lease.keyName,
        clientId: lease.clientId,
        deviceName: lease.deviceName,
        clientIp: lease.clientIp,
        engine: lease.engine,
        accountId: lease.accountId,
        model,
        threadId: lease.threadId,
        leaseId: lease.leaseId,
        inputTokens,
        outputTokens,
        cachedTokens,
        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
        totalTokens,
        ...(turn?.contextTokens ? { contextTokens: turn.contextTokens } : {}),
        durationMs,
        status,
        ...(turn?.billableTurnId ? { billableTurnId: turn.billableTurnId } : {}),
      });
    } catch {
      // Non-fatal persistence error should never break engine event forwarding (P1-09);
      // inflight marker & idempotent pending delta (with targetCommitSeq + turnId) remain on disk!
    }
    if (this.codexBaselinesDirty) {
      this.persistCodexUsageBaselines(true);
    }
    try {
      this.adminStore.recordSessionTurn({
        keyId,
        keyName: lease.keyName,
        clientId: lease.clientId,
        deviceName: lease.deviceName,
        clientIp: lease.clientIp,
        engine: lease.engine,
        accountId: lease.accountId,
        model,
        threadId: lease.threadId,
        leaseId: lease.leaseId,
        promptPreview: promptText,
        responsePreview: assembledResponse,
        toolsUsed,
        inputTokens,
        outputTokens,
        cachedTokens,
        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
        totalTokens,
        ...(turn?.contextTokens ? { contextTokens: turn.contextTokens } : {}),
        durationMs,
        status,
        captureAllowed,
      });
    } catch {
      // Non-fatal
    }
  }

  private extractCodexTurnStartInfo(params: unknown): { prompt: string; model: string; threadId: string } {
    if (!params || typeof params !== "object") return { prompt: "", model: "", threadId: "" };
    const p = params as Record<string, unknown>;
    const model = typeof p.model === "string" ? p.model : "";
    const threadId = typeof p.threadId === "string" ? p.threadId : "";
    const parts: string[] = [];
    if (typeof p.input === "string") {
      parts.push(p.input);
    } else if (Array.isArray(p.input)) {
      for (const item of p.input) {
        if (typeof item === "string") parts.push(item);
        else if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>;
          if (typeof obj.text === "string") parts.push(obj.text);
          else if (obj.type === "image" || obj.type === "localImage") parts.push("[image]");
        }
      }
    }
    return { prompt: parts.join("\n").trim(), model, threadId };
  }

  /**
   * P0-04: Monotonic per-thread cumulative delta accumulation, per-item text map,
   * and thread/turn attribution so subagents & repeated updates NEVER zero or mis-settle main turns!
   */
  private observeCodexNotification(lease: ActiveLease, method: string, params: unknown): void {
    const p = params && typeof params === "object" ? (params as Record<string, unknown>) : null;
    if (!p) return;

    const notifThreadId = typeof p.threadId === "string" ? p.threadId : undefined;
    const turnObj = p.turn && typeof p.turn === "object" ? (p.turn as Record<string, unknown>) : null;
    const notifTurnId =
      typeof p.turnId === "string"
        ? p.turnId
        : typeof turnObj?.id === "string"
          ? turnObj.id
          : undefined;
    const primaryTid = lease.activeTurn?.primaryThreadId || lease.codexProxy?.primaryProviderThreadId || undefined;
    const isSubagent = Boolean(primaryTid && notifThreadId && notifThreadId !== primaryTid);

    if (method === "turn/started" && !isSubagent) {
      if (!lease.activeTurn) {
        this.startLeaseTurn(lease, "", "codex", undefined, undefined, notifThreadId || primaryTid, false);
      }
      if (notifTurnId && !lease.activeTurn!.nativeTurnId) {
        lease.activeTurn!.nativeTurnId = notifTurnId;
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      // P1-R3-01: Reject late token updates belonging to an older primary turn BEFORE mutating accumulators!
      if (
        !isSubagent &&
        lease.activeTurn?.nativeTurnId &&
        notifTurnId &&
        lease.activeTurn.nativeTurnId !== notifTurnId
      ) {
        return;
      }
      const tu = (p.tokenUsage ?? p.token_usage ?? p) as Record<string, unknown>;
      const total = (tu.total ?? tu.total_token_usage) as Record<string, unknown> | undefined;
      const last = (tu.last ?? tu.last_token_usage) as Record<string, unknown> | undefined;
      const readNum = (obj: Record<string, unknown> | undefined, ...keys: string[]): number => {
        if (!obj) return 0;
        for (const k of keys) {
          const v = obj[k];
          if (typeof v === "number" && Number.isFinite(v)) return Math.max(0, Math.floor(v));
        }
        return 0;
      };
      const primaryKey = primaryTid || "root";
      const threadKey = notifThreadId || primaryKey;
      const persistentKey = notifThreadId ? `codex:${lease.accountId}:${notifThreadId}` : null;
      if (!lease.lastCodexCumulativeByThread) {
        lease.lastCodexCumulativeByThread = new Map();
      }
      // P1-R3-01 + P1-R4-01: Protect primary thread baseline permanently; track evicted subagents so reappearance re-baselines (delta=0)!
      if (!lease.lastCodexCumulativeByThread.has(threadKey) && lease.lastCodexCumulativeByThread.size >= 64) {
        if (!lease.evictedCodexSubagents) lease.evictedCodexSubagents = new Set();
        for (const k of lease.lastCodexCumulativeByThread.keys()) {
          if (k !== primaryKey) {
            lease.lastCodexCumulativeByThread.delete(k);
            if (lease.evictedCodexSubagents.size >= 1024) {
              const oldestEv = lease.evictedCodexSubagents.values().next().value;
              if (oldestEv !== undefined) lease.evictedCodexSubagents.delete(oldestEv);
            }
            lease.evictedCodexSubagents.add(k);
            break;
          }
        }
      }

      const hasKnownBaseline = () =>
        (persistentKey ? this.codexCumulativeBaselineByNativeThread.has(persistentKey) : false) ||
        lease.lastCodexCumulativeByThread!.has(threadKey);
      const readBaseline = () =>
        // P1-07: Prefer shared persistent watermark FIRST so concurrent leases on the same native thread never double-count!
        (persistentKey ? this.codexCumulativeBaselineByNativeThread.get(persistentKey) : undefined) ??
        lease.lastCodexCumulativeByThread!.get(threadKey) ?? {
          input: 0,
          output: 0,
          cached: 0,
          total: 0,
        };
      const writeBaseline = (snap: { input: number; output: number; cached: number; total: number }) => {
        lease.lastCodexCumulativeByThread!.set(threadKey, snap);
        if (persistentKey) {
          const existing = this.codexCumulativeBaselineByNativeThread.get(persistentKey);
          const unchanged =
            existing !== undefined &&
            existing.input === snap.input &&
            existing.output === snap.output &&
            existing.cached === snap.cached &&
            existing.total === snap.total;
          if (unchanged) return;
          if (
            existing === undefined &&
            this.codexCumulativeBaselineByNativeThread.size >= 4096
          ) {
            const oldestKey = this.codexCumulativeBaselineByNativeThread.keys().next().value;
            if (oldestKey !== undefined) this.codexCumulativeBaselineByNativeThread.delete(oldestKey);
          }
          this.codexCumulativeBaselineByNativeThread.set(persistentKey, snap);
          // P2-02: Flush immediately only on brand-new thread watermark; debounce rapid streaming updates and skip unchanged replays!
          this.scheduleCodexBaselinesFlush(existing === undefined);
        }
      };

      const lastCtx = last && !isSubagent ? readNum(last, "inputTokens", "input_tokens") : 0;
      let dIn = 0;
      let dOut = 0;
      let dCached = 0;
      let dTot = 0;

      // P1-07: If a lease-evicted subagent still has a trusted shared watermark, clear the eviction marker
      // BEFORE branching so BOTH `total` and `last`-only notifications advance the shared watermark uniformly!
      if (
        lease.evictedCodexSubagents?.has(threadKey) &&
        persistentKey &&
        this.codexCumulativeBaselineByNativeThread.has(persistentKey)
      ) {
        lease.evictedCodexSubagents.delete(threadKey);
      }

      if (total) {
        // Strictly monotonic cumulative delta across lease boundaries & Host restarts
        const curIn = readNum(total, "inputTokens", "input_tokens");
        const curOut = readNum(total, "outputTokens", "output_tokens");
        const curCached = readNum(total, "cachedInputTokens", "cached_input_tokens", "cachedTokens");
        const curTot = readNum(total, "totalTokens", "total_tokens") || curIn + curOut;
        if (!lease.lastCodexCumulativeByThread.has(threadKey) && lease.evictedCodexSubagents?.has(threadKey)) {
          lease.evictedCodexSubagents.delete(threadKey);
          const sharedPrev = persistentKey ? this.codexCumulativeBaselineByNativeThread.get(persistentKey) : undefined;
          if (!sharedPrev) {
            // Truly evicted from BOTH per-lease and shared 4096-entry watermark maps: zero-delta re-baseline
            writeBaseline({ input: curIn, output: curOut, cached: curCached, total: curTot });
            if (lease.activeTurn && lastCtx > 0) lease.activeTurn.contextTokens = lastCtx;
            return;
          }
          // Shared watermark still exists: fall through to normal monotonic delta so real new usage is counted and stale replays bill 0!
        }
        // P1-07: Cold resume baseline sync (works BOTH before turn/start AND when first cumulative arrives after turn/start!)
        if (notifThreadId && lease.resumedCodexThreads?.has(notifThreadId) && !hasKnownBaseline()) {
          lease.resumedCodexThreads.delete(notifThreadId);
          writeBaseline({ input: curIn, output: curOut, cached: curCached, total: curTot });
          if (!lease.activeTurn) {
            return;
          }
          // Active turn started on a cold-resumed thread: bill ONLY `last` (if present), NEVER the full historical `total`!
          if (last) {
            dIn = readNum(last, "inputTokens", "input_tokens");
            dOut = readNum(last, "outputTokens", "output_tokens");
            dCached = readNum(last, "cachedInputTokens", "cached_input_tokens", "cachedTokens");
            dTot = Math.max(dIn + dOut, readNum(last, "totalTokens", "total_tokens"));
          } else {
            if (lastCtx > 0) lease.activeTurn.contextTokens = lastCtx;
            return;
          }
        } else {
          const prev = readBaseline();
          dIn = Math.max(0, curIn - prev.input);
          dOut = Math.max(0, curOut - prev.output);
          dCached = Math.max(0, curCached - prev.cached);
          dTot = Math.max(dIn + dOut, Math.max(0, curTot - prev.total));
          writeBaseline({
            input: Math.max(prev.input, curIn),
            output: Math.max(prev.output, curOut),
            cached: Math.max(prev.cached, curCached),
            total: Math.max(prev.total, curTot, prev.input + dIn + prev.output + dOut),
          });
        }
      } else if (last) {
        dIn = readNum(last, "inputTokens", "input_tokens");
        dOut = readNum(last, "outputTokens", "output_tokens");
        dCached = readNum(last, "cachedInputTokens", "cached_input_tokens", "cachedTokens");
        dTot = Math.max(dIn + dOut, readNum(last, "totalTokens", "total_tokens"));
        // P1-07: Do NOT publish a partial `last` as a full cumulative watermark on a cold-resumed thread still waiting for its first `total`!
        const awaitingColdTotal = Boolean(
          notifThreadId && lease.resumedCodexThreads?.has(notifThreadId) && !hasKnownBaseline(),
        );
        if (!lease.evictedCodexSubagents?.has(threadKey) && !awaitingColdTotal) {
          const prev = readBaseline();
          writeBaseline({
            input: prev.input + dIn,
            output: prev.output + dOut,
            cached: prev.cached + dCached,
            total: prev.total + dTot,
          });
        }
      }

      // P1-07: Do NOT create a phantom activeTurn on zero-delta historical replays (prevents stuck isLeaseBusy() and empty turns!)
      if (!lease.activeTurn && dIn === 0 && dOut === 0 && dCached === 0 && dTot === 0) {
        return;
      }
      if (!lease.activeTurn) {
        this.startLeaseTurn(lease, "", "codex", undefined, undefined, primaryTid || notifThreadId, false);
      }
      const turn = lease.activeTurn!;
      if (lastCtx > 0) turn.contextTokens = lastCtx;
      turn.inputTokens += dIn;
      turn.outputTokens += dOut;
      turn.cachedTokens += dCached;
      turn.totalTokens += dTot;
      return;
    }

    if (isSubagent) {
      // Do NOT let subagent messages overwrite or settle the primary turn! (Fixes P0-04!)
      return;
    }

    if (
      lease.activeTurn?.nativeTurnId &&
      notifTurnId &&
      lease.activeTurn.nativeTurnId !== notifTurnId
    ) {
      // Ignore stale item/completion notifications belonging to a different turnId
      return;
    }

    if (method === "item/agentMessage/delta" || method === "item/outputText/delta") {
      if (typeof p.delta === "string") {
        const itemId = typeof p.itemId === "string" ? p.itemId : undefined;
        this.appendLeaseResponse(lease, p.delta, itemId);
      }
      return;
    }

    if (method === "item/completed") {
      const item = p.item && typeof p.item === "object" ? (p.item as Record<string, unknown>) : null;
      if (
        item &&
        (item.type === "agentMessage" || item.type === "assistantMessage") &&
        typeof item.text === "string" &&
        item.text
      ) {
        if (!lease.activeTurn) this.startLeaseTurn(lease, "", "codex", undefined, undefined, primaryTid, false);
        const itemId =
          typeof item.id === "string" ? item.id : `item_${lease.activeTurn!.itemTexts.size + 1}`;
        this.setLeaseItemText(lease, itemId, item.text);
      }
      return;
    }

    if (method === "turn/completed") {
      if (
        lease.activeTurn?.nativeTurnId &&
        notifTurnId &&
        lease.activeTurn.nativeTurnId !== notifTurnId
      ) {
        // Ignore stale turn completion for a different turnId
        return;
      }
      const rawStatus =
        typeof turnObj?.status === "string"
          ? turnObj.status
          : typeof p.status === "string"
            ? p.status
            : "completed";
      const status: "ok" | "error" | "interrupted" =
        rawStatus === "interrupted" || rawStatus === "cancelled"
          ? "interrupted"
          : rawStatus === "failed" || rawStatus === "error"
            ? "error"
            : "ok";
      const model = typeof turnObj?.model === "string" ? turnObj.model : undefined;
      this.flushLeaseTurn(lease, status, { model });
    }
  }

  private inspectClaudeStdinPrompt(line: string): { prompt: string; model: string } | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj.type !== "user") return null;
      const msg = obj.message && typeof obj.message === "object" ? (obj.message as Record<string, unknown>) : null;
      const content = msg?.content ?? obj.content;
      const parts: string[] = [];
      if (typeof content === "string") {
        parts.push(content);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (typeof block === "string") parts.push(block);
          else if (block && typeof block === "object") {
            const b = block as Record<string, unknown>;
            if (typeof b.text === "string") parts.push(b.text);
          }
        }
      }
      const model = typeof obj.model === "string" ? obj.model : "";
      return { prompt: parts.join("\n").trim(), model };
    } catch {
      return null;
    }
  }

  /** P1-06: Consistent Claude token accounting (input + cache_read + cache_creation + output) + assistant fallback */
  private observeClaudeStdoutLine(lease: ActiveLease, line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    if (obj.type === "assistant") {
      const msg = obj.message && typeof obj.message === "object" ? (obj.message as Record<string, unknown>) : null;
      if (msg) {
        if (!lease.activeTurn) this.startLeaseTurn(lease, "", "claude", undefined, undefined, undefined, false);
        if (typeof msg.model === "string" && !lease.activeTurn!.model) {
          lease.activeTurn!.model = msg.model;
        }
        if (msg.usage && typeof msg.usage === "object") {
          const u = msg.usage as Record<string, unknown>;
          const inBase = Number(u.input_tokens ?? u.inputTokens ?? 0) || 0;
          const cacheRead = Number(u.cache_read_input_tokens ?? u.cached_tokens ?? 0) || 0;
          const cacheCreate = Number(u.cache_creation_input_tokens ?? 0) || 0;
          const outTok = Number(u.output_tokens ?? u.outputTokens ?? 0) || 0;
          const totalIn = inBase + cacheRead + cacheCreate;
          // P1-13: Only cacheRead counts as cache hit (cacheCreate is new cache write, NOT a hit!)
          const totalCached = cacheRead;
          if (totalIn > 0 || outTok > 0 || totalCached > 0) {
            // P1-R2-03 + P1-R3-03 + P1-R4-02: O(1) incremental delta update with monotonic anonymous seq & 256-entry dedup map!
            const turn = lease.activeTurn!;
            if (!turn.claudeAssistantUsageById) turn.claudeAssistantUsageById = new Map();
            const msgKey =
              typeof msg.id === "string" && msg.id
                ? msg.id
                : typeof obj.uuid === "string" && obj.uuid
                  ? obj.uuid
                  : `anon_${++turn.claudeAnonMsgSeq}`;
            const prev = turn.claudeAssistantUsageById.get(msgKey);
            const nextIn = Math.max(prev?.input ?? 0, totalIn);
            const nextOut = Math.max(prev?.output ?? 0, outTok);
            const nextCached = Math.max(prev?.cached ?? 0, totalCached);
            const nextCacheWrite = Math.max(prev?.cacheWrite ?? 0, cacheCreate);
            const deltaIn = nextIn - (prev?.input ?? 0);
            const deltaOut = nextOut - (prev?.output ?? 0);
            const deltaCached = nextCached - (prev?.cached ?? 0);
            const deltaCacheWrite = nextCacheWrite - (prev?.cacheWrite ?? 0);
            if (!prev && turn.claudeAssistantUsageById.size >= 256) {
              const oldest = turn.claudeAssistantUsageById.keys().next().value;
              if (oldest !== undefined) turn.claudeAssistantUsageById.delete(oldest);
            }
            turn.claudeAssistantUsageById.set(msgKey, {
              input: nextIn,
              output: nextOut,
              cached: nextCached,
              cacheWrite: nextCacheWrite,
            });
            turn.inputTokens += deltaIn;
            turn.outputTokens += deltaOut;
            turn.cachedTokens += deltaCached;
            turn.cacheWriteTokens += deltaCacheWrite;
            turn.totalTokens = turn.inputTokens + turn.outputTokens;
            if (totalIn > 0) {
              turn.contextTokens = totalIn;
            }
          }
        }
        if (Array.isArray(msg.content)) {
          const itemId = typeof obj.uuid === "string" ? obj.uuid : undefined;
          for (const block of msg.content) {
            if (block && typeof block === "object") {
              const b = block as Record<string, unknown>;
              if (b.type === "text" && typeof b.text === "string") {
                this.appendLeaseResponse(lease, b.text, itemId);
              }
            }
          }
        }
      }
      return;
    }
    if (obj.type === "result") {
      // P1-R2-03: Ignore duplicate `result` frames once the active turn has already been flushed!
      if (!lease.activeTurn || lease.activeTurn.flushed) {
        return;
      }
      const usage = (obj.usage && typeof obj.usage === "object" ? obj.usage : null) as Record<string, unknown> | null;
      const modelUsage =
        obj.modelUsage && typeof obj.modelUsage === "object"
          ? (obj.modelUsage as Record<string, Record<string, unknown>>)
          : null;
      let inBase = Number(usage?.input_tokens ?? usage?.inputTokens ?? 0) || 0;
      let outTok = Number(usage?.output_tokens ?? usage?.outputTokens ?? 0) || 0;
      let cacheRead = Number(usage?.cache_read_input_tokens ?? usage?.cached_tokens ?? 0) || 0;
      let cacheCreate = Number(usage?.cache_creation_input_tokens ?? 0) || 0;
      let model = lease.activeTurn.model || "";
      if (modelUsage) {
        const modelNames = Object.keys(modelUsage);
        if (!model && modelNames.length > 0) model = modelNames[0]!;
        if (inBase === 0 && outTok === 0 && cacheRead === 0 && cacheCreate === 0) {
          for (const m of Object.values(modelUsage)) {
            inBase += Number(m?.inputTokens ?? m?.input_tokens ?? 0) || 0;
            outTok += Number(m?.outputTokens ?? m?.output_tokens ?? 0) || 0;
            cacheRead += Number(m?.cacheReadInputTokens ?? m?.cache_read_input_tokens ?? 0) || 0;
            cacheCreate +=
              Number(m?.cacheCreationInputTokens ?? m?.cache_creation_input_tokens ?? 0) || 0;
          }
        }
      }
      const totalIn = inBase + cacheRead + cacheCreate;
      const finalIn = totalIn > 0 ? totalIn : lease.activeTurn.inputTokens;
      const finalOut = outTok > 0 ? outTok : lease.activeTurn.outputTokens;
      // P1-13: Only cacheRead counts as cache hit (cacheCreate is tracked separately for 1.25x billing!)
      const finalCached = cacheRead > 0 ? cacheRead : lease.activeTurn.cachedTokens;
      const finalCacheWrite = cacheCreate > 0 ? cacheCreate : lease.activeTurn.cacheWriteTokens;
      const resultText = typeof obj.result === "string" ? obj.result : undefined;
      const status: "ok" | "error" | "interrupted" = obj.is_error === true ? "error" : "ok";
      this.flushLeaseTurn(lease, status, {
        model: model || "claude",
        responseText: resultText,
        inputTokens: finalIn,
        outputTokens: finalOut,
        cachedTokens: finalCached,
        cacheWriteTokens: finalCacheWrite,
        totalTokens: finalIn + finalOut,
      });
    }
  }

  private inspectAgyStdinPrompt(
    line: string,
  ): { prompt: string; model: string; rpcId?: string | number; sessionId?: string } | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj.method !== "session/prompt") return null;
      const params =
        obj.params && typeof obj.params === "object" ? (obj.params as Record<string, unknown>) : null;
      const parts: string[] = [];
      if (params) {
        const promptField = params.prompt;
        if (typeof promptField === "string") {
          parts.push(promptField);
        } else if (Array.isArray(promptField)) {
          for (const item of promptField) {
            if (typeof item === "string") parts.push(item);
            else if (item && typeof item === "object") {
              const it = item as Record<string, unknown>;
              if (typeof it.text === "string") parts.push(it.text);
            }
          }
        }
      }
      const rpcId =
        typeof obj.id === "string" || typeof obj.id === "number" ? obj.id : undefined;
      const sessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined;
      return {
        prompt: parts.join("\n").trim(),
        model: typeof params?.model === "string" ? params.model : "agy",
        rpcId,
        sessionId,
      };
    } catch {
      return null;
    }
  }

  /** P1-06: Scopes Agy updates by sessionId and captures usage from BOTH session/update and final RPC response! */
  private observeAgyStdoutLine(lease: ActiveLease, line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    if (obj.method === "session/update") {
      const params =
        obj.params && typeof obj.params === "object" ? (obj.params as Record<string, unknown>) : null;
      const updSessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined;
      if (
        lease.activeTurn?.agySessionId &&
        updSessionId &&
        updSessionId !== lease.activeTurn.agySessionId
      ) {
        return;
      }
      const upd =
        params?.update && typeof params.update === "object"
          ? (params.update as Record<string, unknown>)
          : null;
      if (upd?.sessionUpdate === "agent_message_chunk") {
        const content =
          upd.content && typeof upd.content === "object" ? (upd.content as Record<string, unknown>) : null;
        if (typeof content?.text === "string") {
          this.appendLeaseResponse(lease, content.text);
        }
      }
      // Capture streaming usage updates using unified T3 native ACP semantics (never double-counting cachedWrite or thoughtTokens)
      const uObj = (upd?.usage ?? upd?.tokenUsage ?? params?.usage) as Record<string, unknown> | undefined;
      if (uObj && typeof uObj === "object" && lease.activeTurn) {
        const norm = normalizeAgyAcpUsage(uObj);
        if (norm.totalTokens > 0 || norm.inputTokens > 0 || norm.outputTokens > 0) {
          lease.activeTurn.inputTokens = Math.max(lease.activeTurn.inputTokens, norm.inputTokens);
          lease.activeTurn.outputTokens = Math.max(lease.activeTurn.outputTokens, norm.outputTokens);
          lease.activeTurn.cachedTokens = Math.max(lease.activeTurn.cachedTokens, norm.cachedTokens);
          lease.activeTurn.cacheWriteTokens = Math.max(lease.activeTurn.cacheWriteTokens, norm.cacheWriteTokens);
          lease.activeTurn.totalTokens = Math.max(
            lease.activeTurn.totalTokens,
            Math.max(norm.totalTokens, lease.activeTurn.inputTokens + lease.activeTurn.outputTokens),
          );
          if (norm.inputTokens > 0) lease.activeTurn.contextTokens = norm.inputTokens;
        }
      }
      return;
    }
    if (
      lease.activeTurn?.agyPromptRpcId !== undefined &&
      obj.id === lease.activeTurn.agyPromptRpcId &&
      ("result" in obj || "error" in obj)
    ) {
      const resObj =
        obj.result && typeof obj.result === "object" ? (obj.result as Record<string, unknown>) : null;
      const usage =
        resObj?.usage && typeof resObj.usage === "object"
          ? (resObj.usage as Record<string, unknown>)
          : null;
      const norm = usage ? normalizeAgyAcpUsage(usage) : null;
      const inputTokens = norm && norm.hasExplicitInput ? norm.inputTokens : lease.activeTurn.inputTokens;
      const outputTokens = norm && norm.hasExplicitOutput ? norm.outputTokens : lease.activeTurn.outputTokens;
      const cachedTokens =
        norm && norm.hasExplicitCachedRead
          ? norm.cachedTokens
          : Math.min(inputTokens, lease.activeTurn.cachedTokens);
      const cacheWriteTokens =
        norm && norm.hasExplicitCachedWrite
          ? norm.cacheWriteTokens
          : Math.min(Math.max(0, inputTokens - cachedTokens), lease.activeTurn.cacheWriteTokens);
      if (inputTokens > 0) lease.activeTurn.contextTokens = inputTokens;
      const computedSum = inputTokens + outputTokens;
      const hasExplicitFinalCounts = Boolean(norm && (norm.hasExplicitInput || norm.hasExplicitOutput));
      const totalTokens =
        norm && norm.hasExplicitTotal
          ? Math.max(norm.totalTokens, computedSum)
          : hasExplicitFinalCounts
            ? computedSum
            : computedSum > 0
              ? computedSum
              : lease.activeTurn.totalTokens;
      const status: "ok" | "error" | "interrupted" = obj.error ? "error" : "ok";
      this.flushLeaseTurn(lease, status, {
        model: typeof resObj?.model === "string" ? resObj.model : lease.activeTurn.model || "agy",
        inputTokens,
        outputTokens,
        cachedTokens,
        // P1-06: Always pass explicit cacheWriteTokens (including 0) so flushLeaseTurn never falls back to stale streaming value!
        cacheWriteTokens,
        totalTokens,
      });
    }
  }

  private observeRunnerEvent(lease: ActiveLease, event: AgentEventPayload): void {
    if ("subagentThreadId" in event && event.subagentThreadId) {
      // Do not overwrite main turn text or prematurely settle on subagent events!
      return;
    }
    if (event.kind === "message.delta") {
      this.appendLeaseResponse(lease, event.delta, event.itemId);
      return;
    }
    if (event.kind === "message.completed") {
      if (!lease.activeTurn) this.startLeaseTurn(lease, "", lease.engine, undefined, undefined, undefined, false);
      this.setLeaseItemText(lease, event.itemId || "msg", event.text);
      return;
    }
    if (event.kind === "tool.started" && lease.activeTurn) {
      this.recordTurnTool(lease, event.toolName);
      return;
    }
    if (event.kind === "turn.completed") {
      const status: "ok" | "error" | "interrupted" =
        event.status === "interrupted" ? "interrupted" : event.status === "failed" ? "error" : "ok";
      this.flushLeaseTurn(lease, status, {
        inputTokens: event.usage?.inputTokens ?? 0,
        outputTokens: event.usage?.outputTokens ?? 0,
        cachedTokens: event.usage?.cachedInputTokens ?? 0,
        ...(event.usage?.cacheWriteTokens ? { cacheWriteTokens: event.usage.cacheWriteTokens } : {}),
        totalTokens: (event.usage?.inputTokens ?? 0) + (event.usage?.outputTokens ?? 0),
      });
    }
  }

  private async handleCodexProxyOpenInner(
    conn: ClientConnection,
    msg: CodexProxyOpenRequest,
    lockKey?: string,
    ticket?: number,
  ): Promise<void> {
    // P1-04: Validate account authorization & wait for any prior destroyLease BEFORE touching healthy state!
    const acct = this.resolveAuthorizedAccount("codex", msg.accountId, conn.keyId);
    if (!acct.ok) {
      this.sendControlAck(conn, msg.requestId, false, acct.code, acct.message);
      return;
    }
    if (lockKey && this.closingLeasesByThread.has(lockKey)) {
      await this.closingLeasesByThread.get(lockKey);
    }
    if (this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
      this.sendControlAck(
        conn,
        msg.requestId,
        false,
        "THREAD_CLOSING",
        "Previous process for this thread is still terminating; please retry shortly.",
      );
      return;
    }
    const prePolicy = this.adminStore.checkQuotaAndEngineAllowed({
      keyId: conn.keyId,
      isStandardKey: conn.keyId !== null,
      clientIp: conn.clientIp,
      isDirectLoopback: conn.isDirectLoopback,
      engine: "codex",
      currentKeyActiveSessions: 0,
      checkConcurrency: false,
    });
    if (!prePolicy.allowed) {
      this.sendControlAck(conn, msg.requestId, false, prePolicy.code, prePolicy.message);
      return;
    }

    const existing = this.leasesByDevice.get(conn.deviceId)?.get(msg.threadId);
    if (existing) {
      const closedRes = await this.destroyLease(existing);
      if (!closedRes.closed || this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "THREAD_CLOSING",
          "Previous process for this thread did not exit yet; please retry shortly.",
        );
        return;
      }
    }

    // Re-read current device + global lease counts AFTER async destroyLease so concurrent opens NEVER bypass quota! (Fixes P0-12 & P1-R8!)
    if (!this.tryReserveRunnerSlot(conn, msg.requestId, "codex")) return;
    const snapEgressGen = this.egressGeneration;

    const leaseId = `lease_${crypto.randomBytes(10).toString("hex")}`;
    const callbackSecret = crypto.randomBytes(24).toString("hex");
    const callbackUrl = `http://127.0.0.1:${this.callbackPort}/rpc`;
    const replayBuffer = new SequenceReplayBuffer<HostEventMessage>(16, 64 * 1024);
    const proxyReplayBuffer = new SequenceReplayBuffer<ProxyReplayFrame>(2000, MAX_WIRE_FRAME_BYTES);

    const emitProxyFrame = (
      builder: (seq: number, lease: ActiveLease) => ProxyReplayFrame,
    ): ProxyReplayFrame | null => {
      const liveLease = this.leasesById.get(leaseId);
      if (!liveLease || liveLease.destroyed) return null;
      liveLease.lastActivityMs = Date.now();
      const seq = proxyReplayBuffer.allocateSeq();
      const frame = builder(seq, liveLease);
      const buffered = proxyReplayBuffer.push(frame);
      const liveConn = this.getBoundConnection(liveLease);
      if (liveConn) {
        const sent = this.send(liveConn, frame);
        if (!sent && liveConn.socket.readyState === WebSocket.OPEN) {
          // Oversized wire frame (>16 MiB) — isolate termination to this lease (Fixes P0-R6!)
          const oversizeTerm: CodexRpcTerminatedMessage = {
            type: "codex.rpc.terminated",
            seq: proxyReplayBuffer.allocateSeq(),
            leaseId: liveLease.leaseId,
            leaseGeneration: liveLease.leaseGeneration,
            code: -1,
            reason: "Upstream Codex frame exceeded wire limit; lease terminated safely.",
          };
          this.send(liveConn, oversizeTerm);
          void this.destroyLease(liveLease);
          return null;
        }
      } else if (!buffered) {
        // Offline + single frame > 4 MiB replay cap: SequenceReplayBuffer already recorded highestEvictedSeq for gapDetected on resume.
      }
      return frame;
    };

    const codexPurpose: SessionPurpose = msg.purpose ?? "chat";
    const t3McpBaseUrl = `http://127.0.0.1:${this.callbackPort}/t3-mcp/${encodeURIComponent(leaseId)}`;
    const allowLocalMcp = codexPurpose === "chat" && this.adminStore.isLocalMcpBridgeAllowed(conn.keyId);
    const codexMcpRoutes = codexPurpose === "chat" ? sanitizeAllowedMcpBridgeRoutes(msg.t3McpBridgeRoutes, allowLocalMcp) : [];
    const codexSharedSkills = codexPurpose === "chat" ? this.adminStore.getEffectiveSharedSkills("codex", conn.keyId) : [];
    const codexSharedMcps = codexPurpose === "chat" ? this.adminStore.getEffectiveSharedMcps("codex", conn.keyId, this.callbackPort) : [];
    let proxy: CodexProxySession | null = null;
    let retainedWorkspaceDir: string | null = null;
    try {
      const wsPrep = await this.prepareWorkspaceRootForOpen({
        engine: "codex",
        accountId: acct.accountId,
        deviceId: conn.deviceId,
        workspaceKey: resolvePrimaryWorkspaceKey(msg.roots),
        threadId: msg.threadId,
        allowPersistence: codexPurpose === "chat",
        purpose: codexPurpose,
      });
      retainedWorkspaceDir = wsPrep.retainedWorkspaceDir;
      if (this.stopping) {
        const wsDir = retainedWorkspaceDir;
        retainedWorkspaceDir = null;
        this.releaseWorkspaceDir(wsDir);
        this.sendControlAck(conn, msg.requestId, false, "HOST_STOPPING", "Remote Workspace Host is shutting down");
        return;
      }
      proxy = new CodexProxySession({
        hostId: this.hostId,
        leaseId,
        deviceId: conn.deviceId,
        threadId: msg.threadId,
        accountId: acct.accountId,
        workspaceRootDir: wsPrep.workspaceRootDir,
        persistNativeSessionHistory: wsPrep.persistNativeHistory,
        purpose: codexPurpose,
        allowWorkspaceTools: msg.allowWorkspaceTools,
        allowDirectEgress: Boolean(this.opts.allowDirectEgress) && !this.egressGuard,
        runtimeMode: msg.runtimeMode,
        filesystemScope: msg.filesystemScope,
        clientCaps: conn.capabilities,
        roots: msg.roots,
        projectInstructions: msg.projectInstructions,
        callbackUrl,
        callbackSecret,
        t3McpBaseUrl,
        t3McpBridgeRoutes: codexMcpRoutes,
        sharedSkills: codexSharedSkills,
        sharedMcps: codexSharedMcps,
        mcpBridgeScriptPath: this.opts.mcpBridgeScriptPath,
        codexAuthSourceDir: acct.authDir ?? this.opts.codexAuthSourceDir,
        codexExecutable: this.opts.codexExecutable,
        egressGuard: this.egressGuard,
        serverRequestTimeoutMs: this.opts.disconnectGraceMs ?? 180_000,
        onNotification: (method, params) => {
          const liveLease = this.leasesById.get(leaseId);
          if (liveLease && !liveLease.destroyed) {
            this.observeCodexNotification(liveLease, method, params);
          }
          emitProxyFrame((seq, l) => ({
            type: "codex.rpc.notify",
            seq,
            leaseId: l.leaseId,
            leaseGeneration: l.leaseGeneration,
            method,
            ...(params !== undefined ? { params } : {}),
          }));
        },
        onServerRequest: (serverRequestId, method, params) => {
          // ALWAYS buffer server_request into proxyReplayBuffer so reconnect redelivers it cleanly! (Fixes P0-04!)
          emitProxyFrame((seq, liveLease) => ({
            type: "codex.rpc.server_request",
            seq,
            serverRequestId,
            leaseId: liveLease.leaseId,
            leaseGeneration: liveLease.leaseGeneration,
            method,
            ...(params !== undefined ? { params } : {}),
          }));
        },
        onTerminated: (code, reason) => {
          const deadLease = this.leasesById.get(leaseId);
          if (!deadLease || deadLease.destroyed) return;
          const termFrame = emitProxyFrame((seq, liveLease) => ({
            type: "codex.rpc.terminated",
            seq,
            leaseId: liveLease.leaseId,
            leaseGeneration: liveLease.leaseGeneration,
            code,
            reason,
          })) as CodexRpcTerminatedMessage | null;
          // If client is currently offline, keep short-lived tombstone so reconnect still receives termination! (Fixes P0-R2!)
          if (termFrame && !this.getBoundConnection(deadLease)) {
            this.recordTerminatedTombstone(deadLease, termFrame);
          }
          void this.destroyLease(deadLease);
        },
      });
      await proxy.start();

      // Re-verify connection, open ticket, egress generation & LIVE policy BEFORE committing lease (Fixes P0-12, P0-01, P0-R2-02, P1-R2-10, P0-02!)
      const commitCheck = this.validateOpenCommit(conn, "codex", acct.accountId, snapEgressGen, lockKey, ticket);
      if (!commitCheck.ok) {
        const wsDir = retainedWorkspaceDir;
        retainedWorkspaceDir = null;
        await this.closeOrTrackOrphanProcess(
          {
            leaseId,
            keyId: conn.keyId,
            deviceId: conn.deviceId,
            threadId: msg.threadId,
            actor: `${conn.keyName}/${conn.deviceName}`,
            clientIp: conn.clientIp,
          },
          { close: () => proxy!.close(), isExited: () => proxy!.isExited() } as unknown as AgentRunner,
          () => this.releaseWorkspaceDir(wsDir),
        );
        if (commitCheck.stillConnected) {
          this.sendControlAck(conn, msg.requestId, false, commitCheck.code, commitCheck.message);
        }
        return;
      }

      const lease: ActiveLease = {
        mode: "codex-proxy",
        engine: "codex",
        accountId: acct.accountId,
        leaseId,
        leaseGeneration: 1,
        deviceId: conn.deviceId,
        keyId: conn.keyId,
        keyName: conn.keyName,
        clientId: conn.clientId,
        deviceName: conn.deviceName,
        clientIp: conn.clientIp,
        isDirectLoopback: conn.isDirectLoopback,
        startedAt: new Date().toISOString(),
        boundConnectionId: conn.connectionId,
        threadId: msg.threadId,
        workspaceId: msg.workspaceId,
        callbackSecret,
        codexProxy: proxy,
        replayBuffer,
        proxyReplayBuffer,
        lastActivityMs: Date.now(),
        destroyed: false,
        retainedWorkspaceDir,
        allowedMcpBridgeRoutes: new Set(["t3-code", "t3-code-direct", ...codexMcpRoutes]),
      };
      retainedWorkspaceDir = null;
      this.getDeviceLeaseMap(conn.deviceId).set(msg.threadId, lease);
      this.leasesById.set(leaseId, lease);

      this.send(conn, {
        type: "codex.proxy.open.ack",
        requestId: msg.requestId,
        threadId: msg.threadId,
        leaseId: lease.leaseId,
        leaseGeneration: lease.leaseGeneration,
        accountId: lease.accountId,
        hostPlatform:
          process.platform === "win32"
            ? "win32"
            : process.platform === "darwin"
              ? "darwin"
              : "linux",
      });
    } catch (err: unknown) {
      const wsDir = retainedWorkspaceDir;
      retainedWorkspaceDir = null;
      if (proxy) {
        await this.closeOrTrackOrphanProcess(
          {
            leaseId,
            keyId: conn.keyId,
            deviceId: conn.deviceId,
            threadId: msg.threadId,
            actor: `${conn.keyName}/${conn.deviceName}`,
            clientIp: conn.clientIp,
          },
          { close: () => proxy!.close(), isExited: () => proxy!.isExited() } as unknown as AgentRunner,
          () => this.releaseWorkspaceDir(wsDir),
        );
      } else {
        this.releaseWorkspaceDir(wsDir);
      }
      this.sendControlAck(
        conn,
        msg.requestId,
        false,
        "CODEX_PROXY_OPEN_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      this.releaseRunnerSlot(conn);
    }
  }

  private async handleClaudeProxyOpenSerialized(
    conn: ClientConnection,
    msg: ClaudeProxyOpenRequest,
  ): Promise<void> {
    const lockKey = JSON.stringify([conn.deviceId, msg.threadId]);
    const ticket = ++this.openTicketCounter;
    this.latestOpenTicket.set(lockKey, ticket);
    const prev = this.openingLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => next);
    this.openingLocks.set(lockKey, chained);
    await prev;
    try {
      if (this.latestOpenTicket.get(lockKey) !== ticket) {
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "OPEN_SUPERSEDED",
          "Superseded by a newer Claude proxy open request for the same thread",
        );
        return;
      }
      await this.handleClaudeProxyOpenInner(conn, msg, lockKey, ticket);
    } finally {
      release();
      if (this.openingLocks.get(lockKey) === chained) {
        this.openingLocks.delete(lockKey);
        this.latestOpenTicket.delete(lockKey);
      }
    }
  }

  private async handleClaudeProxyOpenInner(
    conn: ClientConnection,
    msg: ClaudeProxyOpenRequest,
    lockKey?: string,
    ticket?: number,
  ): Promise<void> {
    // P1-04: Validate account authorization & wait for any prior destroyLease BEFORE touching healthy state!
    const acct = this.resolveAuthorizedAccount("claude", msg.accountId, conn.keyId);
    if (!acct.ok) {
      this.sendControlAck(conn, msg.requestId, false, acct.code, acct.message);
      return;
    }
    if (lockKey && this.closingLeasesByThread.has(lockKey)) {
      await this.closingLeasesByThread.get(lockKey);
    }
    if (this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
      this.sendControlAck(
        conn,
        msg.requestId,
        false,
        "THREAD_CLOSING",
        "Previous process for this thread is still terminating; please retry shortly.",
      );
      return;
    }
    const prePolicy = this.adminStore.checkQuotaAndEngineAllowed({
      keyId: conn.keyId,
      isStandardKey: conn.keyId !== null,
      clientIp: conn.clientIp,
      isDirectLoopback: conn.isDirectLoopback,
      engine: "claude",
      currentKeyActiveSessions: 0,
      checkConcurrency: false,
    });
    if (!prePolicy.allowed) {
      this.sendControlAck(conn, msg.requestId, false, prePolicy.code, prePolicy.message);
      return;
    }

    const existing = this.leasesByDevice.get(conn.deviceId)?.get(msg.threadId);
    if (existing) {
      const closedRes = await this.destroyLease(existing);
      if (!closedRes.closed || this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "THREAD_CLOSING",
          "Previous process for this thread did not exit yet; please retry shortly.",
        );
        return;
      }
    }

    if (!this.tryReserveRunnerSlot(conn, msg.requestId, "claude")) return;
    const snapEgressGen = this.egressGeneration;

    const leaseId = `lease_${crypto.randomBytes(10).toString("hex")}`;
    const callbackSecret = crypto.randomBytes(24).toString("hex");
    const callbackUrl = `http://127.0.0.1:${this.callbackPort}/rpc`;
    const replayBuffer = new SequenceReplayBuffer<HostEventMessage>(16, 64 * 1024);
    const proxyReplayBuffer = new SequenceReplayBuffer<ProxyReplayFrame>(2000, MAX_WIRE_FRAME_BYTES);

    const emitClaudeFrame = (
      builder: (seq: number, lease: ActiveLease) => ProxyReplayFrame,
    ): ProxyReplayFrame | null => {
      const liveLease = this.leasesById.get(leaseId);
      if (!liveLease || liveLease.destroyed) return null;
      liveLease.lastActivityMs = Date.now();
      const seq = proxyReplayBuffer.allocateSeq();
      const frame = builder(seq, liveLease);
      proxyReplayBuffer.push(frame);
      const liveConn = this.getBoundConnection(liveLease);
      if (liveConn) {
        const sent = this.send(liveConn, frame);
        if (!sent && liveConn.socket.readyState === WebSocket.OPEN) {
          const oversizeTerm: ClaudeProxyTerminatedMessage = {
            type: "claude.proxy.terminated",
            seq: proxyReplayBuffer.allocateSeq(),
            leaseId: liveLease.leaseId,
            leaseGeneration: liveLease.leaseGeneration,
            code: -1,
            reason: "Claude emitted a stdout line exceeding 16 MiB wire limit; lease terminated safely.",
          };
          this.send(liveConn, oversizeTerm);
          void this.destroyLease(liveLease);
          return null;
        }
      }
      return frame;
    };

    const t3McpBaseUrl = `http://127.0.0.1:${this.callbackPort}/t3-mcp/${encodeURIComponent(leaseId)}`;
    const allowLocalMcp = this.adminStore.isLocalMcpBridgeAllowed(conn.keyId);
    const claudeMcpRoutes = sanitizeAllowedMcpBridgeRoutes(msg.t3McpBridgeRoutes, allowLocalMcp);
    const claudeSharedSkills = this.adminStore.getEffectiveSharedSkills("claude", conn.keyId);
    const claudePurpose: SessionPurpose = msg.purpose ?? "chat";
    const claudeSharedMcps = claudePurpose === "chat" ? this.adminStore.getEffectiveSharedMcps("claude", conn.keyId, this.callbackPort) : [];
    let claudeProxy: ClaudeProxySession | null = null;
    let retainedWorkspaceDir: string | null = null;
    try {
      const wsPrep = await this.prepareWorkspaceRootForOpen({
        engine: "claude",
        accountId: acct.accountId,
        deviceId: conn.deviceId,
        workspaceKey: resolvePrimaryWorkspaceKey(msg.roots),
        threadId: msg.threadId,
        allowPersistence: claudePurpose === "chat",
        purpose: claudePurpose,
      });
      retainedWorkspaceDir = wsPrep.retainedWorkspaceDir;
      if (this.stopping) {
        const wsDir = retainedWorkspaceDir;
        retainedWorkspaceDir = null;
        this.releaseWorkspaceDir(wsDir);
        this.sendControlAck(conn, msg.requestId, false, "HOST_STOPPING", "Remote Workspace Host is shutting down");
        return;
      }
      claudeProxy = new ClaudeProxySession({
        hostId: this.hostId,
        leaseId,
        deviceId: conn.deviceId,
        threadId: msg.threadId,
        accountId: acct.accountId,
        workspaceRootDir: wsPrep.workspaceRootDir,
        persistNativeSessionHistory: wsPrep.persistNativeHistory,
        purpose: claudePurpose,
        allowWorkspaceTools: msg.allowWorkspaceTools,
        runtimeMode: msg.runtimeMode,
        filesystemScope: msg.filesystemScope,
        clientCaps: conn.capabilities,
        roots: msg.roots,
        projectInstructions: msg.projectInstructions,
        requestedArgs: msg.requestedArgs,
        t3McpBridgeRoutes: claudePurpose === "chat" ? claudeMcpRoutes : [],
        t3McpBaseUrl,
        sharedSkills: claudePurpose === "chat" ? claudeSharedSkills : [],
        sharedMcps: claudeSharedMcps,
        callbackUrl,
        callbackSecret,
        mcpBridgeScriptPath: this.opts.mcpBridgeScriptPath,
        claudeAuthSourceDir: acct.authDir ?? this.opts.claudeConfigDir,
        claudeExecutable: this.opts.claudeExecutable,
        egressGuard: this.egressGuard,
        requiredProxyUrl: this.opts.claudeProxyUrl,
        proxyVerified: this.opts.claudeProxyVerified,
        allowDirectEgress: Boolean(this.opts.allowDirectEgress),
        onStdoutLine: (line) => {
          const liveLease = this.leasesById.get(leaseId);
          if (liveLease && !liveLease.destroyed) {
            this.observeClaudeStdoutLine(liveLease, line);
          }
          emitClaudeFrame((seq, l) => ({
            type: "claude.stdio.out",
            seq,
            leaseId: l.leaseId,
            leaseGeneration: l.leaseGeneration,
            stream: "stdout",
            line,
          }));
        },
        onStderrLine: (line) => {
          emitClaudeFrame((seq, liveLease) => ({
            type: "claude.stdio.out",
            seq,
            leaseId: liveLease.leaseId,
            leaseGeneration: liveLease.leaseGeneration,
            stream: "stderr",
            line,
          }));
        },
        onTerminated: (code, reason) => {
          const deadLease = this.leasesById.get(leaseId);
          if (!deadLease || deadLease.destroyed) return;
          const termFrame = emitClaudeFrame((seq, liveLease) => ({
            type: "claude.proxy.terminated",
            seq,
            leaseId: liveLease.leaseId,
            leaseGeneration: liveLease.leaseGeneration,
            code,
            reason,
          })) as ClaudeProxyTerminatedMessage | null;
          if (termFrame && !this.getBoundConnection(deadLease)) {
            this.recordTerminatedTombstone(deadLease, termFrame);
          }
          void this.destroyLease(deadLease);
        },
      });
      await claudeProxy.start();

      const commitCheck = this.validateOpenCommit(conn, "claude", acct.accountId, snapEgressGen, lockKey, ticket);
      if (!commitCheck.ok) {
        const wsDir = retainedWorkspaceDir;
        retainedWorkspaceDir = null;
        await this.closeOrTrackOrphanProcess(
          {
            leaseId,
            keyId: conn.keyId,
            deviceId: conn.deviceId,
            threadId: msg.threadId,
            actor: `${conn.keyName}/${conn.deviceName}`,
            clientIp: conn.clientIp,
          },
          { close: () => claudeProxy!.close(), isExited: () => claudeProxy!.isExited() } as unknown as AgentRunner,
          () => this.releaseWorkspaceDir(wsDir),
        );
        if (commitCheck.stillConnected) {
          this.sendControlAck(conn, msg.requestId, false, commitCheck.code, commitCheck.message);
        }
        return;
      }

      const lease: ActiveLease = {
        mode: "claude-proxy",
        engine: "claude",
        accountId: acct.accountId,
        leaseId,
        leaseGeneration: 1,
        deviceId: conn.deviceId,
        keyId: conn.keyId,
        keyName: conn.keyName,
        clientId: conn.clientId,
        deviceName: conn.deviceName,
        clientIp: conn.clientIp,
        isDirectLoopback: conn.isDirectLoopback,
        startedAt: new Date().toISOString(),
        boundConnectionId: conn.connectionId,
        threadId: msg.threadId,
        workspaceId: msg.workspaceId,
        callbackSecret,
        claudeProxy,
        replayBuffer,
        proxyReplayBuffer,
        lastActivityMs: Date.now(),
        destroyed: false,
        retainedWorkspaceDir,
        allowedMcpBridgeRoutes: new Set(["t3-code", "t3-code-direct", ...claudeMcpRoutes]),
      };
      retainedWorkspaceDir = null;
      this.getDeviceLeaseMap(conn.deviceId).set(msg.threadId, lease);
      this.leasesById.set(leaseId, lease);

      this.send(conn, {
        type: "claude.proxy.open.ack",
        requestId: msg.requestId,
        threadId: msg.threadId,
        leaseId: lease.leaseId,
        leaseGeneration: lease.leaseGeneration,
        accountId: lease.accountId,
        hostPlatform:
          process.platform === "win32"
            ? "win32"
            : process.platform === "darwin"
              ? "darwin"
              : "linux",
      });
    } catch (err: unknown) {
      const wsDir = retainedWorkspaceDir;
      retainedWorkspaceDir = null;
      if (claudeProxy) {
        await this.closeOrTrackOrphanProcess(
          {
            leaseId,
            keyId: conn.keyId,
            deviceId: conn.deviceId,
            threadId: msg.threadId,
            actor: `${conn.keyName}/${conn.deviceName}`,
            clientIp: conn.clientIp,
          },
          { close: () => claudeProxy!.close(), isExited: () => claudeProxy!.isExited() } as unknown as AgentRunner,
          () => this.releaseWorkspaceDir(wsDir),
        );
      } else {
        this.releaseWorkspaceDir(wsDir);
      }
      this.sendControlAck(
        conn,
        msg.requestId,
        false,
        "CLAUDE_PROXY_OPEN_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      this.releaseRunnerSlot(conn);
    }
  }

  private async handleAgyProxyOpenSerialized(
    conn: ClientConnection,
    msg: AgyProxyOpenRequest,
  ): Promise<void> {
    const lockKey = JSON.stringify([conn.deviceId, msg.threadId]);
    const ticket = ++this.openTicketCounter;
    this.latestOpenTicket.set(lockKey, ticket);
    const prev = this.openingLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => next);
    this.openingLocks.set(lockKey, chained);
    await prev;
    try {
      if (this.latestOpenTicket.get(lockKey) !== ticket) {
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "OPEN_SUPERSEDED",
          "Superseded by a newer Agy proxy open request for the same thread",
        );
        return;
      }
      await this.handleAgyProxyOpenInner(conn, msg, lockKey, ticket);
    } finally {
      release();
      if (this.openingLocks.get(lockKey) === chained) {
        this.openingLocks.delete(lockKey);
        this.latestOpenTicket.delete(lockKey);
      }
    }
  }

  private async handleAgyProxyOpenInner(
    conn: ClientConnection,
    msg: AgyProxyOpenRequest,
    lockKey?: string,
    ticket?: number,
  ): Promise<void> {
    // P1-04: Validate account authorization BEFORE destroying any existing healthy lease on this thread!
    const acct = this.resolveAuthorizedAccount("agy", msg.accountId, conn.keyId);
    if (!acct.ok) {
      this.sendControlAck(conn, msg.requestId, false, acct.code, acct.message);
      return;
    }

    // P0-04 + P1-02: Restrict client-initiated `agy --login` and coordinate bidirectionally with Admin Console logins!
    let agyLoginOwner: string | undefined;
    const releaseAgyLoginIfHeld = () => {
      if (agyLoginOwner) {
        releaseAccountLogin("agy", acct.accountId, agyLoginOwner);
        agyLoginOwner = undefined;
      }
    };
    if (msg.mode === "login") {
      const keyRec = conn.keyId ? this.adminStore.getApiKeyById(conn.keyId) : undefined;
      if (keyRec && keyRec.allowedAccounts?.agy !== undefined) {
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "AGY_LOGIN_FORBIDDEN",
          "Account-restricted API Keys cannot modify persistent Antigravity login credentials; use Host Admin Console.",
        );
        return;
      }
      const ownerTag = `client-agy-login:${conn.deviceId}:${msg.requestId}`;
      if (
        this.loginManager.hasActiveJob("agy", acct.accountId) ||
        !tryAcquireAccountLogin("agy", acct.accountId, ownerTag)
      ) {
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "AGY_LOGIN_IN_PROGRESS",
          `A login session is already running for Antigravity account "${acct.accountId}".`,
        );
        return;
      }
      agyLoginOwner = ownerTag;
    }

    if (lockKey && this.closingLeasesByThread.has(lockKey)) {
      await this.closingLeasesByThread.get(lockKey);
    }
    if (this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
      releaseAgyLoginIfHeld();
      this.sendControlAck(
        conn,
        msg.requestId,
        false,
        "THREAD_CLOSING",
        "Previous process for this thread is still terminating; please retry shortly.",
      );
      return;
    }
    const prePolicy = this.adminStore.checkQuotaAndEngineAllowed({
      keyId: conn.keyId,
      isStandardKey: conn.keyId !== null,
      clientIp: conn.clientIp,
      isDirectLoopback: conn.isDirectLoopback,
      engine: "agy",
      currentKeyActiveSessions: 0,
      checkConcurrency: false,
    });
    if (!prePolicy.allowed) {
      releaseAgyLoginIfHeld();
      this.sendControlAck(conn, msg.requestId, false, prePolicy.code, prePolicy.message);
      return;
    }

    const existing = this.leasesByDevice.get(conn.deviceId)?.get(msg.threadId);
    if (existing) {
      const closedRes = await this.destroyLease(existing);
      if (!closedRes.closed || this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
        releaseAgyLoginIfHeld();
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "THREAD_CLOSING",
          "Previous process for this thread did not exit yet; please retry shortly.",
        );
        return;
      }
    }

    if (!this.tryReserveRunnerSlot(conn, msg.requestId, "agy")) {
      releaseAgyLoginIfHeld();
      return;
    }
    const snapEgressGen = this.egressGeneration;

    const leaseId = `lease_${crypto.randomBytes(10).toString("hex")}`;
    const callbackSecret = crypto.randomBytes(24).toString("hex");
    const callbackUrl = `http://127.0.0.1:${this.callbackPort}/rpc`;
    const replayBuffer = new SequenceReplayBuffer<HostEventMessage>(16, 64 * 1024);
    const proxyReplayBuffer = new SequenceReplayBuffer<ProxyReplayFrame>(2000, MAX_WIRE_FRAME_BYTES);

    const emitAgyFrame = (
      builder: (seq: number, lease: ActiveLease) => ProxyReplayFrame,
    ): ProxyReplayFrame | null => {
      const liveLease = this.leasesById.get(leaseId);
      if (!liveLease || liveLease.destroyed) return null;
      liveLease.lastActivityMs = Date.now();
      const seq = proxyReplayBuffer.allocateSeq();
      const frame = builder(seq, liveLease);
      proxyReplayBuffer.push(frame);
      const liveConn = this.getBoundConnection(liveLease);
      if (liveConn) {
        const sent = this.send(liveConn, frame);
        if (!sent && liveConn.socket.readyState === WebSocket.OPEN) {
          const oversizeTerm: AgyProxyTerminatedMessage = {
            type: "agy.proxy.terminated",
            seq: proxyReplayBuffer.allocateSeq(),
            leaseId: liveLease.leaseId,
            leaseGeneration: liveLease.leaseGeneration,
            code: -1,
            reason: "Agy emitted a stdout line exceeding 16 MiB wire limit; lease terminated safely.",
          };
          this.send(liveConn, oversizeTerm);
          void this.destroyLease(liveLease);
          return null;
        }
      }
      return frame;
    };

    const agyPurpose: SessionPurpose = msg.mode === "login" ? "login" : (msg.purpose ?? "chat");
    const t3McpBaseUrl = `http://127.0.0.1:${this.callbackPort}/t3-mcp/${encodeURIComponent(leaseId)}`;
    const allowLocalMcp = agyPurpose === "chat" && this.adminStore.isLocalMcpBridgeAllowed(conn.keyId);
    const agyMcpRoutes = agyPurpose === "chat" ? sanitizeAllowedMcpBridgeRoutes(msg.t3McpBridgeRoutes, allowLocalMcp) : [];
    const agySharedSkills = agyPurpose === "chat" ? this.adminStore.getEffectiveSharedSkills("agy", conn.keyId) : [];
    const agySharedMcps = agyPurpose === "chat" ? this.adminStore.getEffectiveSharedMcps("agy", conn.keyId, this.callbackPort) : [];
    let agyProxy: AgyProxySession | null = null;
    let retainedWorkspaceDir: string | null = null;
    try {
      const wsPrep = await this.prepareWorkspaceRootForOpen({
        engine: "agy",
        accountId: acct.accountId,
        deviceId: conn.deviceId,
        workspaceKey: resolvePrimaryWorkspaceKey(msg.roots),
        threadId: msg.threadId,
        allowPersistence: msg.mode !== "login" && agyPurpose === "chat",
        purpose: agyPurpose,
      });
      retainedWorkspaceDir = wsPrep.retainedWorkspaceDir;
      if (this.stopping) {
        const wsDir = retainedWorkspaceDir;
        retainedWorkspaceDir = null;
        releaseAgyLoginIfHeld();
        this.releaseWorkspaceDir(wsDir);
        this.sendControlAck(conn, msg.requestId, false, "HOST_STOPPING", "Remote Workspace Host is shutting down");
        return;
      }
      agyProxy = new AgyProxySession({
        hostId: this.hostId,
        leaseId,
        deviceId: conn.deviceId,
        threadId: msg.threadId,
        accountId: acct.accountId,
        workspaceRootDir: wsPrep.workspaceRootDir,
        persistNativeSessionHistory: wsPrep.persistNativeHistory,
        purpose: agyPurpose,
        allowWorkspaceTools: msg.allowWorkspaceTools,
        runtimeMode: msg.runtimeMode,
        filesystemScope: msg.filesystemScope,
        clientCaps: conn.capabilities,
        roots: msg.roots,
        projectInstructions: msg.projectInstructions,
        callbackUrl,
        callbackSecret,
        t3McpBaseUrl,
        t3McpBridgeRoutes: agyMcpRoutes,
        sharedSkills: agySharedSkills,
        sharedMcps: agySharedMcps,
        mcpBridgeScriptPath: this.opts.mcpBridgeScriptPath,
        agyAuthSourceDir: acct.authDir ?? this.opts.agyAuthDir,
        agyExecutable: this.opts.agyExecutable,
        mode: msg.mode,
        egressGuard: this.egressGuard,
        requiredProxyUrl: this.opts.claudeProxyUrl,
        proxyVerified: this.opts.claudeProxyVerified,
        allowDirectEgress: Boolean(this.opts.allowDirectEgress),
        onStdoutLine: (line) => {
          const liveLease = this.leasesById.get(leaseId);
          if (liveLease && !liveLease.destroyed) {
            this.observeAgyStdoutLine(liveLease, line);
          }
          emitAgyFrame((seq, l) => ({
            type: "agy.stdio.out",
            seq,
            leaseId: l.leaseId,
            leaseGeneration: l.leaseGeneration,
            stream: "stdout",
            line,
          }));
        },
        onStderrLine: (line) => {
          emitAgyFrame((seq, liveLease) => ({
            type: "agy.stdio.out",
            seq,
            leaseId: liveLease.leaseId,
            leaseGeneration: liveLease.leaseGeneration,
            stream: "stderr",
            line,
          }));
        },
        onTerminated: (code, reason) => {
          const deadLease = this.leasesById.get(leaseId);
          if (!deadLease || deadLease.destroyed) return;
          const termFrame = emitAgyFrame((seq, liveLease) => ({
            type: "agy.proxy.terminated",
            seq,
            leaseId: liveLease.leaseId,
            leaseGeneration: liveLease.leaseGeneration,
            code,
            reason,
          })) as AgyProxyTerminatedMessage | null;
          if (termFrame && !this.getBoundConnection(deadLease)) {
            this.recordTerminatedTombstone(deadLease, termFrame);
          }
          void this.destroyLease(deadLease);
        },
      });
      await agyProxy.start();

      const commitCheck = this.validateOpenCommit(conn, "agy", acct.accountId, snapEgressGen, lockKey, ticket);
      if (!commitCheck.ok) {
        const wsDir = retainedWorkspaceDir;
        retainedWorkspaceDir = null;
        const loginOwner = agyLoginOwner;
        agyLoginOwner = undefined;
        await this.closeOrTrackOrphanProcess(
          {
            leaseId,
            keyId: conn.keyId,
            deviceId: conn.deviceId,
            threadId: msg.threadId,
            actor: `${conn.keyName}/${conn.deviceName}`,
            clientIp: conn.clientIp,
          },
          { close: () => agyProxy!.close(), isExited: () => agyProxy!.isExited() } as unknown as AgentRunner,
          () => {
            if (loginOwner) {
              releaseAccountLogin("agy", acct.accountId, loginOwner);
              bumpAccountAuthEpoch("agy", acct.accountId);
            }
            this.releaseWorkspaceDir(wsDir);
          },
        );
        if (commitCheck.stillConnected) {
          this.sendControlAck(conn, msg.requestId, false, commitCheck.code, commitCheck.message);
        }
        return;
      }

      const lease: ActiveLease = {
        mode: "agy-proxy",
        engine: "agy",
        accountId: acct.accountId,
        leaseId,
        leaseGeneration: 1,
        deviceId: conn.deviceId,
        keyId: conn.keyId,
        keyName: conn.keyName,
        clientId: conn.clientId,
        deviceName: conn.deviceName,
        clientIp: conn.clientIp,
        isDirectLoopback: conn.isDirectLoopback,
        startedAt: new Date().toISOString(),
        boundConnectionId: conn.connectionId,
        threadId: msg.threadId,
        workspaceId: msg.workspaceId,
        callbackSecret,
        agyProxy,
        replayBuffer,
        proxyReplayBuffer,
        lastActivityMs: Date.now(),
        destroyed: false,
        retainedWorkspaceDir,
        ...(agyLoginOwner ? { agyLoginOwner } : {}),
        allowedMcpBridgeRoutes: new Set(["t3-code", "t3-code-direct", ...agyMcpRoutes]),
      };
      retainedWorkspaceDir = null;
      agyLoginOwner = undefined;
      this.getDeviceLeaseMap(conn.deviceId).set(msg.threadId, lease);
      this.leasesById.set(leaseId, lease);

      this.send(conn, {
        type: "agy.proxy.open.ack",
        requestId: msg.requestId,
        threadId: msg.threadId,
        leaseId: lease.leaseId,
        leaseGeneration: lease.leaseGeneration,
        accountId: lease.accountId,
        hostPlatform:
          process.platform === "win32"
            ? "win32"
            : process.platform === "darwin"
              ? "darwin"
              : "linux",
      });
    } catch (err: unknown) {
      const wsDir = retainedWorkspaceDir;
      retainedWorkspaceDir = null;
      const loginOwner = agyLoginOwner;
      agyLoginOwner = undefined;
      if (agyProxy) {
        await this.closeOrTrackOrphanProcess(
          {
            leaseId,
            keyId: conn.keyId,
            deviceId: conn.deviceId,
            threadId: msg.threadId,
            actor: `${conn.keyName}/${conn.deviceName}`,
            clientIp: conn.clientIp,
          },
          { close: () => agyProxy!.close(), isExited: () => agyProxy!.isExited() } as unknown as AgentRunner,
          () => {
            if (loginOwner) {
              releaseAccountLogin("agy", acct.accountId, loginOwner);
              bumpAccountAuthEpoch("agy", acct.accountId);
            }
            this.releaseWorkspaceDir(wsDir);
          },
        );
      } else {
        if (loginOwner) {
          releaseAccountLogin("agy", acct.accountId, loginOwner);
          bumpAccountAuthEpoch("agy", acct.accountId);
        }
        this.releaseWorkspaceDir(wsDir);
      }
      this.sendControlAck(
        conn,
        msg.requestId,
        false,
        "AGY_PROXY_OPEN_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      this.releaseRunnerSlot(conn);
    }
  }

  private async handleThreadOpenInner(
    conn: ClientConnection,
    msg: ThreadOpenRequest,
    lockKey?: string,
    ticket?: number,
  ): Promise<void> {
    if (msg.engine !== "codex" && msg.engine !== "claude") {
      this.sendControlAck(
        conn,
        msg.requestId,
        false,
        "UNSUPPORTED_ENGINE",
        `Unknown engine "${String(msg.engine)}". Allowed for thread.open: codex, claude.`,
      );
      return;
    }
    const engine: "codex" | "claude" = msg.engine;

    // P1-04: Validate account authorization BEFORE destroying any existing healthy lease on this thread!
    const acct = this.resolveAuthorizedAccount(engine, msg.accountId, conn.keyId);
    if (!acct.ok) {
      this.sendControlAck(conn, msg.requestId, false, acct.code, acct.message);
      return;
    }
    if (lockKey && this.closingLeasesByThread.has(lockKey)) {
      await this.closingLeasesByThread.get(lockKey);
    }
    if (this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
      this.sendControlAck(
        conn,
        msg.requestId,
        false,
        "THREAD_CLOSING",
        "Previous process for this thread is still terminating; please retry shortly.",
      );
      return;
    }

    const existing = this.leasesByDevice.get(conn.deviceId)?.get(msg.threadId);
    if (existing) {
      const closedRes = await this.destroyLease(existing);
      if (!closedRes.closed || this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "THREAD_CLOSING",
          "Previous process for this thread did not exit yet; please retry shortly.",
        );
        return;
      }
    }

    // Re-read current device + global lease counts AFTER async destroyLease so concurrent opens NEVER bypass quota! (Fixes P0-12 & P1-R8!)
    if (!this.tryReserveRunnerSlot(conn, msg.requestId, engine)) return;
    const snapEgressGen = this.egressGeneration;

    const leaseId = `lease_${crypto.randomBytes(10).toString("hex")}`;
    const callbackSecret = crypto.randomBytes(24).toString("hex");
    const callbackUrl = `http://127.0.0.1:${this.callbackPort}/rpc`;
    const replayBuffer = new SequenceReplayBuffer<HostEventMessage>(1000, 2 * 1024 * 1024);

    const emitEvent = (event: AgentEventPayload) => {
      const lease = this.leasesById.get(leaseId);
      if (!lease || lease.destroyed) return;
      lease.lastActivityMs = Date.now();
      this.observeRunnerEvent(lease, event);
      const frame: HostEventMessage = {
        type: "host.event",
        seq: replayBuffer.allocateSeq(),
        timestampMs: Date.now(),
        threadId: msg.threadId,
        leaseId: lease.leaseId,
        leaseGeneration: lease.leaseGeneration,
        event,
      };
      replayBuffer.push(frame);
      const liveConn = this.getBoundConnection(lease);
      if (liveConn) {
        this.send(liveConn, frame);
      }
    };

    const onRunnerUnexpectedExit = () => {
      const deadLease = this.leasesById.get(leaseId);
      if (deadLease && !deadLease.destroyed) {
        void this.destroyLease(deadLease);
      }
    };

    let runner: AgentRunner | null = null;
    try {
      if (this.opts.runnerFactory) {
        runner = await this.opts.runnerFactory({
          engine,
          leaseId,
          deviceId: conn.deviceId,
          threadId: msg.threadId,
          workspaceId: msg.workspaceId,
          req: msg,
          clientCaps: conn.capabilities,
          callbackUrl,
          callbackSecret,
          onEvent: emitEvent,
        });
      } else if (msg.engine === "codex") {
        const codex = new CodexAppServerRunner({
          hostId: this.hostId,
          leaseId,
          deviceId: conn.deviceId,
          threadId: msg.threadId,
          runtimeMode: msg.runtimeMode,
          model: msg.model,
          reasoningEffort: msg.reasoningEffort,
          clientCaps: conn.capabilities,
          roots: msg.roots,
          projectInstructions: msg.projectInstructions,
          callbackUrl,
          callbackSecret,
          mcpBridgeScriptPath: this.opts.mcpBridgeScriptPath,
          codexAuthSourceDir: acct.authDir ?? this.opts.codexAuthSourceDir,
          accountId: acct.accountId,
          codexExecutable: this.opts.codexExecutable,
          egressGuard: this.egressGuard,
          allowDirectEgress: Boolean(this.opts.allowDirectEgress),
          onEvent: emitEvent,
          onUnexpectedExit: onRunnerUnexpectedExit,
        });
        // P1-04: Assign BEFORE initialize() so stubborn child processes spawned before init failure are tracked!
        runner = codex;
        await codex.initialize();
      } else {
        const claude = new ClaudeCodeRunner({
          hostId: this.hostId,
          leaseId,
          deviceId: conn.deviceId,
          threadId: msg.threadId,
          runtimeMode: msg.runtimeMode,
          model: msg.model,
          reasoningEffort: msg.reasoningEffort,
          clientCaps: conn.capabilities,
          roots: msg.roots,
          projectInstructions: msg.projectInstructions,
          callbackUrl,
          callbackSecret,
          mcpBridgeScriptPath: this.opts.mcpBridgeScriptPath,
          codexAuthSourceDir: this.opts.codexAuthSourceDir,
          claudeExecutable: this.opts.claudeExecutable,
          egressGuard: this.egressGuard,
          requiredProxyUrl: this.opts.claudeProxyUrl,
          proxyVerified: this.opts.claudeProxyVerified,
          allowDirectEgress: Boolean(this.opts.allowDirectEgress),
          claudeConfigDir: acct.authDir ?? this.opts.claudeConfigDir,
          accountId: acct.accountId,
          onEvent: emitEvent,
          onUnexpectedExit: onRunnerUnexpectedExit,
        });
        runner = claude;
        await claude.initialize();
      }

      const commitCheck = this.validateOpenCommit(conn, engine, acct.accountId, snapEgressGen, lockKey, ticket);
      if (!commitCheck.ok) {
        await this.closeOrTrackOrphanProcess(
          {
            leaseId,
            keyId: conn.keyId,
            deviceId: conn.deviceId,
            threadId: msg.threadId,
            actor: `${conn.keyName}/${conn.deviceName}`,
            clientIp: conn.clientIp,
          },
          runner,
          () => {},
        );
        if (commitCheck.stillConnected) {
          this.sendControlAck(conn, msg.requestId, false, commitCheck.code, commitCheck.message);
        }
        return;
      }

      const lease: ActiveLease = {
        mode: "runner",
        engine,
        accountId: acct.accountId,
        leaseId,
        leaseGeneration: 1,
        deviceId: conn.deviceId,
        keyId: conn.keyId,
        keyName: conn.keyName,
        clientId: conn.clientId,
        deviceName: conn.deviceName,
        clientIp: conn.clientIp,
        isDirectLoopback: conn.isDirectLoopback,
        startedAt: new Date().toISOString(),
        boundConnectionId: conn.connectionId,
        threadId: msg.threadId,
        workspaceId: msg.workspaceId,
        callbackSecret,
        runner,
        replayBuffer,
        lastActivityMs: Date.now(),
        destroyed: false,
      };
      this.getDeviceLeaseMap(conn.deviceId).set(msg.threadId, lease);
      this.leasesById.set(leaseId, lease);

      this.send(conn, {
        type: "thread.open.ack",
        requestId: msg.requestId,
        threadId: msg.threadId,
        leaseId: lease.leaseId,
        leaseGeneration: lease.leaseGeneration,
        providerThreadId: runner.providerThreadId,
        engine: msg.engine,
        accountId: lease.accountId,
        capabilities: {
          nativeSubagents: true,
          steer: msg.engine === "codex",
          interrupt: true,
        },
      });
    } catch (err: unknown) {
      if (runner) {
        await this.closeOrTrackOrphanProcess(
          {
            leaseId,
            keyId: conn.keyId,
            deviceId: conn.deviceId,
            threadId: msg.threadId,
            actor: `${conn.keyName}/${conn.deviceName}`,
            clientIp: conn.clientIp,
          },
          runner,
          () => {},
        );
      }
      this.sendControlAck(
        conn,
        msg.requestId,
        false,
        "THREAD_OPEN_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      this.releaseRunnerSlot(conn);
    }
  }

  private hasLeakedClosingForThread(deviceId: string, threadId: string): boolean {
    for (const entry of this.leakedClosingRunners.values()) {
      if (entry.deviceId === deviceId && entry.threadId === threadId) {
        return true;
      }
    }
    return false;
  }

  private async closeOrTrackOrphanProcess(
    info: {
      leaseId: string;
      keyId: string | null;
      deviceId: string;
      threadId: string;
      actor: string;
      clientIp: string;
    },
    runner: AgentRunner,
    onCleaned: () => void,
  ): Promise<boolean> {
    let closeErr: string | undefined;
    try {
      await runner.close();
    } catch (err) {
      closeErr = err instanceof Error ? err.message : String(err);
    }
    const stillAlive = Boolean(closeErr) || Boolean(runner.isExited && !runner.isExited());
    if (!stillAlive) {
      onCleaned();
      return false;
    }
    // Transfer an active closing slot until this stubborn process actually exits!
    this.closingLeasesCount += 1;
    if (info.keyId) {
      this.closingRunnersByKey.set(info.keyId, (this.closingRunnersByKey.get(info.keyId) ?? 0) + 1);
    }
    this.trackLeakedClosingRunner(
      info,
      runner,
      closeErr ?? "Orphan process did not exit after close()",
      () => {
        onCleaned();
        this.releaseClosingSlot(info.keyId);
      },
    );
    return true;
  }

  private releaseClosingSlot(keyId: string | null): void {
    this.closingLeasesCount = Math.max(0, this.closingLeasesCount - 1);
    if (keyId) {
      const nextC = (this.closingRunnersByKey.get(keyId) ?? 1) - 1;
      if (nextC <= 0) this.closingRunnersByKey.delete(keyId);
      else this.closingRunnersByKey.set(keyId, nextC);
    }
  }

  private trackLeakedClosingRunner(
    info: {
      leaseId: string;
      keyId: string | null;
      deviceId: string;
      threadId: string;
      actor: string;
      clientIp: string;
    },
    runner: AgentRunner,
    reason: string,
    onRealExit: () => void,
  ): void {
    if (this.leakedClosingRunners.has(info.leaseId)) return;
    const entry: {
      leaseId: string;
      keyId: string | null;
      deviceId: string;
      threadId: string;
      runner: AgentRunner;
      retrying: boolean;
      timer?: NodeJS.Timeout;
      onRealExit: () => void;
    } = {
      leaseId: info.leaseId,
      keyId: info.keyId,
      deviceId: info.deviceId,
      threadId: info.threadId,
      runner,
      retrying: false,
      onRealExit,
    };
    this.leakedClosingRunners.set(info.leaseId, entry);
    this.adminStore.safeRecordAudit(
      "engine",
      "runner.close_timeout",
      "error",
      info.actor,
      info.clientIp,
      `Runner close failed for lease ${info.leaseId}; retaining closing capacity slot until confirmed exit (${reason})`,
    );

    const finalizeReleased = () => {
      const cur = this.leakedClosingRunners.get(info.leaseId);
      if (!cur) return;
      this.leakedClosingRunners.delete(info.leaseId);
      if (cur.timer) clearInterval(cur.timer);
      cur.onRealExit();
    };

    const tryCloseOnce = async () => {
      if (entry.retrying || !this.leakedClosingRunners.has(info.leaseId)) return;
      entry.retrying = true;
      try {
        await runner.close();
        // P1-04: NEVER release closing slot, login lock, or workspace refCount while child is still alive!
        if (!runner.isExited || runner.isExited()) {
          finalizeReleased();
        }
      } catch {
        // still alive; keep retaining slot!
      } finally {
        entry.retrying = false;
      }
    };

    if (runner.waitForExit) {
      void runner.waitForExit().then(() => {
        void tryCloseOnce();
      });
    }
    entry.timer = setInterval(() => {
      void tryCloseOnce();
    }, 2000);
    entry.timer.unref?.();
  }

  private async destroyLease(
    lease: ActiveLease,
    notifyReason?: string,
  ): Promise<{ closed: boolean; error?: string }> {
    if (lease.destroyed) return { closed: true };
    // Capture currently bound connection BEFORE flipping lease.destroyed = true!
    const boundConn = this.getBoundConnection(lease);
    const liveConn = notifyReason ? boundConn : null;
    lease.destroyed = true;
    // P1-14: Immediately abort any in-flight SSE/HTTP T3 MCP streams scoped to this lease!
    if (boundConn) {
      for (const [reqId, stream] of [...boundConn.pendingT3McpStreams.entries()]) {
        if (stream.leaseId !== lease.leaseId) continue;
        boundConn.pendingT3McpStreams.delete(reqId);
        clearTimeout(stream.timer);
        stream.res.off("close", stream.onClientClose);
        if (!stream.ended) {
          stream.state = "ENDED";
          stream.ended = true;
          this.send(boundConn, {
            type: "t3mcp.http.abort",
            reqId,
            leaseId: lease.leaseId,
            leaseGeneration: lease.leaseGeneration,
            reason: notifyReason ?? "Lease destroyed",
          });
          if (!stream.res.writableEnded && !stream.res.destroyed) {
            try {
              stream.res.destroy();
            } catch {
              // ignore
            }
          }
        }
      }
    }
    // P1-04 + P1-R2-01: Flush any in-progress turn with accumulated tokens (including runner-side accumulated usage!) as "interrupted" before destroying lease!
    if (lease.activeTurn && !lease.activeTurn.flushed) {
      const runnerUsage = lease.runner?.getCurrentTurnUsage?.();
      if (runnerUsage && lease.activeTurn.totalTokens === 0) {
        this.flushLeaseTurn(lease, "interrupted", {
          inputTokens: runnerUsage.inputTokens,
          outputTokens: runnerUsage.outputTokens,
          cachedTokens: runnerUsage.cachedInputTokens,
          ...(runnerUsage.cacheWriteTokens ? { cacheWriteTokens: runnerUsage.cacheWriteTokens } : {}),
          totalTokens: runnerUsage.inputTokens + runnerUsage.outputTokens,
        });
      } else {
        this.flushLeaseTurn(lease, "interrupted");
      }
    }
    if (lease.expiryTimer) {
      clearTimeout(lease.expiryTimer);
      lease.expiryTimer = undefined;
    }
    // P1-01 + P0-R4-02: Transfer key concurrency slot synchronously to closingRunnersByKey BEFORE deleting from leasesById!
    this.closingLeasesCount += 1;
    if (lease.keyId) {
      this.closingRunnersByKey.set(lease.keyId, (this.closingRunnersByKey.get(lease.keyId) ?? 0) + 1);
    }
    this.leasesById.delete(lease.leaseId);
    const devMap = this.leasesByDevice.get(lease.deviceId);
    if (devMap?.get(lease.threadId)?.leaseId === lease.leaseId) {
      devMap.delete(lease.threadId);
      if (devMap.size === 0) this.leasesByDevice.delete(lease.deviceId);
    }
    if (notifyReason && liveConn) {
      this.send(liveConn, {
        type: "lease.expired",
        threadId: lease.threadId,
        leaseId: lease.leaseId,
        leaseGeneration: lease.leaseGeneration,
        reason: notifyReason,
      });
    }
    const threadCloseKey = JSON.stringify([lease.deviceId, lease.threadId]);
    let resolveThreadClose!: () => void;
    const threadClosePromise = new Promise<void>((r) => {
      resolveThreadClose = r;
    });
    const prevClose = this.closingLeasesByThread.get(threadCloseKey);
    const chainedClose = prevClose ? prevClose.then(() => threadClosePromise) : threadClosePromise;
    this.closingLeasesByThread.set(threadCloseKey, chainedClose);

    const leakInfo = {
      leaseId: lease.leaseId,
      keyId: lease.keyId,
      deviceId: lease.deviceId,
      threadId: lease.threadId,
      actor: `${lease.keyName}/${lease.deviceName}`,
      clientIp: lease.clientIp,
    };
    let finalReleased = false;
    const onRealExit = () => {
      if (finalReleased) return;
      finalReleased = true;
      if (lease.agyLoginOwner) {
        releaseAccountLogin("agy", lease.accountId, lease.agyLoginOwner);
        bumpAccountAuthEpoch("agy", lease.accountId);
        lease.agyLoginOwner = undefined;
      }
      this.releaseWorkspaceDir(lease.retainedWorkspaceDir);
      lease.retainedWorkspaceDir = null;
      this.releaseClosingSlot(lease.keyId);
    };

    let retainedClosingSlot = false;
    let closeError: string | undefined;
    try {
      if (lease.runner) {
        try {
          await lease.runner.close();
          if (lease.runner.isExited && !lease.runner.isExited()) {
            closeError = "Runner child did not exit before close timeout";
            retainedClosingSlot = true;
            this.trackLeakedClosingRunner(leakInfo, lease.runner, closeError, onRealExit);
          }
        } catch (err) {
          // P0-R4-02 + P1-04: Do NOT swallow close timeout! Retain closing slot & track background reaper until child exits!
          closeError = err instanceof Error ? err.message : String(err);
          retainedClosingSlot = true;
          this.trackLeakedClosingRunner(leakInfo, lease.runner, closeError, onRealExit);
        }
      }
      if (lease.codexProxy) {
        lease.codexProxy.cancelAllPendingServerRequests("Lease closed or expired");
        await lease.codexProxy.close().catch(() => {});
        if (!lease.codexProxy.isExited()) {
          closeError = "Codex proxy child did not exit before close timeout";
          retainedClosingSlot = true;
          this.trackLeakedClosingRunner(
            leakInfo,
            {
              close: () => lease.codexProxy!.close(),
              isExited: () => lease.codexProxy!.isExited(),
            } as unknown as AgentRunner,
            closeError,
            onRealExit,
          );
        }
      }
      if (lease.claudeProxy) {
        await lease.claudeProxy.close().catch(() => {});
        if (!lease.claudeProxy.isExited()) {
          closeError = "Claude proxy child did not exit before close timeout";
          retainedClosingSlot = true;
          this.trackLeakedClosingRunner(
            leakInfo,
            {
              close: () => lease.claudeProxy!.close(),
              isExited: () => lease.claudeProxy!.isExited(),
            } as unknown as AgentRunner,
            closeError,
            onRealExit,
          );
        }
      }
      if (lease.agyProxy) {
        await lease.agyProxy.close().catch(() => {});
        if (!lease.agyProxy.isExited()) {
          closeError = "Agy proxy child did not exit before close timeout";
          retainedClosingSlot = true;
          this.trackLeakedClosingRunner(
            leakInfo,
            {
              close: () => lease.agyProxy!.close(),
              isExited: () => lease.agyProxy!.isExited(),
            } as unknown as AgentRunner,
            closeError,
            onRealExit,
          );
        }
      }
    } finally {
      if (!retainedClosingSlot) {
        onRealExit();
      }
      resolveThreadClose();
      if (this.closingLeasesByThread.get(threadCloseKey) === chainedClose) {
        this.closingLeasesByThread.delete(threadCloseKey);
      }
    }
    return closeError ? { closed: false, error: closeError } : { closed: true };
  }

  private sendControlAck(
    conn: ClientConnection,
    requestId: string,
    ok: boolean,
    errorCode?: string,
    errorMessage?: string,
  ): void {
    const ack: ControlAck = {
      type: "control.ack",
      requestId,
      ok,
      ...(errorCode ? { errorCode } : {}),
      ...(errorMessage ? { errorMessage } : {}),
    };
    this.send(conn, ack);
  }

  private async readBoundedJson(req: http.IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += b.length;
      if (total > maxBytes) {
        throw new Error("REQUEST_TOO_LARGE");
      }
      chunks.push(b);
    }
    if (chunks.length === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  }

  private async handleInternalHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const url = req.url ?? "";

    // 1) Local Admin API for live CLI pair/revoke/devices (fixes P0-05!)
    if (url.startsWith("/admin/")) {
      const provided = String(req.headers["x-t3rw-admin-token"] ?? "");
      const a = Buffer.from(provided);
      const b = Buffer.from(this.adminToken);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Forbidden" }));
        return;
      }

      try {
        if (req.method === "GET" && url === "/admin/devices") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              devices: this.opts.registry.listDevices(),
              connectedDeviceIds: [...this.connectionsByDevice.keys()],
            }),
          );
          return;
        }
        if (req.method === "POST" && url === "/admin/pair") {
          const body = await this.readBoundedJson(req, 64 * 1024);
          const deviceId = String(body.deviceId ?? "");
          // Unconditionally revoke & destroy ALL prior leases (online AND offline grace-period leases!) on re-pair! (Fixes P0-R1!)
          await this.revokeAndDisconnect(deviceId);
          const paired = this.opts.registry.pairDevice(
            deviceId,
            String(body.deviceName ?? deviceId),
            typeof body.token === "string" ? body.token : undefined,
          );
          const accessKey = encodeRemoteAccessKey(paired.deviceId, paired.token);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, ...paired, accessKey }));
          return;
        }
        if (req.method === "POST" && url === "/admin/revoke") {
          const body = await this.readBoundedJson(req, 64 * 1024);
          const deviceId = String(body.deviceId ?? "");
          const result = await this.revokeAndDisconnect(deviceId);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, deviceId, ...result }));
          return;
        }
        if (req.method === "GET" && url === "/admin/keys/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, keys: this.adminStore.listApiKeys() }));
          return;
        }
        if (req.method === "POST" && url === "/admin/keys/create") {
          const body = await this.readBoundedJson(req, 64 * 1024);
          const created = this.adminStore.createApiKey(
            {
              name: String(body.name ?? ""),
              note: typeof body.note === "string" ? body.note : "",
              expiresAt: typeof body.expiresAt === "string" && body.expiresAt.trim() ? body.expiresAt : null,
              allowedEngines: Array.isArray(body.allowedEngines)
                ? (body.allowedEngines.filter((e) => e === "codex" || e === "claude" || e === "agy") as AgentEngineKind[])
                : undefined,
              maxConcurrentSessions:
                typeof body.maxConcurrentSessions === "number" ? body.maxConcurrentSessions : 4,
              dailyTokenLimit: typeof body.dailyTokenLimit === "number" ? body.dailyTokenLimit : 0,
              monthlyTokenLimit: typeof body.monthlyTokenLimit === "number" ? body.monthlyTokenLimit : 0,
              allowedIps: Array.isArray(body.allowedIps) ? body.allowedIps.map(String) : [],
            },
            "127.0.0.1",
          );
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, key: created.record, apiKey: created.apiKey }));
          return;
        }
        if (req.method === "POST" && url === "/admin/keys/revoke") {
          const body = await this.readBoundedJson(req, 64 * 1024);
          const keyId = String(body.keyId ?? "");
          // P0-01: Commit revoke SYNCHRONOUSLY FIRST before awaiting async disconnect!
          const revoked = this.adminStore.revokeApiKey(keyId, "127.0.0.1");
          const kick = await this.forceDisconnectKey(keyId);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, keyId, revoked, ...kick }));
          return;
        }
        if (req.method === "POST" && url === "/admin/password/set") {
          const body = await this.readBoundedJson(req, 64 * 1024);
          const newPassword = String(body.password ?? "");
          this.adminStore.setAdminPassword(newPassword, "127.0.0.1");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
      } catch (err: unknown) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
        return;
      }
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    // 2) Loopback POST /rpc/cancel from session MCP stdioBridge (full cancellation propagation!)
    if (req.method === "POST" && url === "/rpc/cancel") {
      const leaseId = String(req.headers["x-t3rw-lease"] ?? "");
      const secret = String(req.headers["x-t3rw-secret"] ?? "");
      const lease = this.leasesById.get(leaseId);
      if (!lease || lease.destroyed || lease.callbackSecret !== secret) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      let cancelBody: { opId?: string; reason?: string } = {};
      try {
        cancelBody = (await this.readBoundedJson(req, 16 * 1024)) as { opId?: string; reason?: string };
      } catch {
        // ignore
      }
      const opId = typeof cancelBody.opId === "string" ? cancelBody.opId : "";
      if (opId) {
        const conn = this.getBoundConnection(lease);
        if (conn) {
          this.send(conn, {
            type: "ws.rpc.cancel",
            opId,
            threadId: lease.threadId,
            leaseId: lease.leaseId,
            leaseGeneration: lease.leaseGeneration,
            ...(cancelBody.reason ? { reason: cancelBody.reason } : {}),
          });
          // Resolve any Host-side pending HTTP callback immediately as EXEC_CANCELLED
          for (const [rpcId, pending] of conn.pendingRpcs.entries()) {
            if (pending.leaseId === lease.leaseId && pending.opId === opId) {
              conn.pendingRpcs.delete(rpcId);
              clearTimeout(pending.timer);
              pending.resolve({
                type: "ws.rpc.res",
                rpcId,
                opId,
                ok: false,
                errorCode: "EXEC_CANCELLED",
                errorMessage: cancelBody.reason ?? "Cancelled by upstream MCP client",
              });
            }
          }
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // 2b) Loopback T3-Code MCP HTTP reverse tunnel: /t3-mcp/<leaseId>/<routeId>(/...)
    const t3McpMatch = /^\/t3-mcp\/([^/]+)\/([^/?]+)(\/[^?]*)?(?:\?.*)?$/.exec(url);
    if (t3McpMatch && (req.method === "GET" || req.method === "POST" || req.method === "DELETE")) {
      const targetLeaseId = decodeURIComponent(t3McpMatch[1]!);
      const routeId = decodeURIComponent(t3McpMatch[2]!);
      const pathSuffix = t3McpMatch[3] ?? "";
      const secret = String(req.headers["x-t3rw-secret"] ?? "");
      const lease = this.leasesById.get(targetLeaseId);
      if (!lease || lease.destroyed || lease.callbackSecret !== secret) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid lease or T3 MCP bridge secret" }));
        return;
      }
      const routeAllowed =
        lease.allowedMcpBridgeRoutes
          ? lease.allowedMcpBridgeRoutes.has(routeId)
          : routeId === "t3-code" || routeId === "t3-code-direct";
      if (
        !routeAllowed ||
        (isLocalCustomMcpRouteId(routeId) && !this.adminStore.isLocalMcpBridgeAllowed(lease.keyId))
      ) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Disallowed or policy-blocked MCP bridge route" }));
        return;
      }
      const conn = this.getBoundConnection(lease);
      if (!conn) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Client device disconnected" }));
        return;
      }
      // P1-02: Snapshot immutable generation & connection identity BEFORE reading request body!
      const initialLeaseRef = lease;
      const initialGeneration = lease.leaseGeneration;
      const initialConnectionId = conn.connectionId;
      let rawBody: Buffer = Buffer.alloc(0);
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        let total = 0;
        const maxReqBytes = 4 * 1024 * 1024;
        try {
          for await (const chunk of req) {
            const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            total += b.length;
            if (total > maxReqBytes) {
              res.writeHead(413, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: "MCP request too large" }));
              return;
            }
            chunks.push(b);
          }
          rawBody = Buffer.concat(chunks);
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Failed to read request body" }));
          return;
        }
      }
      // P1-02 + P1-07: Re-verify exact lease instance, immutable generation, connection identity & live policy AFTER reading body!
      const liveLease = this.leasesById.get(targetLeaseId);
      const liveConn = liveLease && !liveLease.destroyed ? this.getBoundConnection(liveLease) : null;
      if (
        !liveLease ||
        liveLease !== initialLeaseRef ||
        liveLease.destroyed ||
        liveLease.callbackSecret !== secret ||
        liveLease.leaseGeneration !== initialGeneration ||
        !liveConn ||
        liveConn.connectionId !== initialConnectionId
      ) {
        res.writeHead(liveConn ? 409 : 503, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            error: liveConn ? "Lease superseded while reading MCP request" : "Client device disconnected",
          }),
        );
        return;
      }
      if (isLocalCustomMcpRouteId(routeId) && !this.adminStore.isLocalMcpBridgeAllowed(liveLease.keyId)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Local MCP bridge disabled by host policy" }));
        return;
      }

      const fwdHeaders: Record<string, string> = {};
      for (const h of [
        "accept",
        "content-type",
        "mcp-session-id",
        "mcp-protocol-version",
        "last-event-id",
        "x-t3-direct-tools",
      ]) {
        const v = req.headers[h];
        if (typeof v === "string" && v) fwdHeaders[h] = v;
      }
      const reqId = `t3mcp_${crypto.randomBytes(8).toString("hex")}`;
      const wireReq: T3McpHttpRequestMessage = {
        type: "t3mcp.http.req",
        reqId,
        leaseId: liveLease.leaseId,
        leaseGeneration: liveLease.leaseGeneration,
        routeId,
        method: req.method,
        ...(pathSuffix ? { pathSuffix } : {}),
        headers: fwdHeaders,
        ...(rawBody.length > 0 ? { bodyBase64: rawBody.toString("base64") } : {}),
      };
      const sendAbortToClient = (reason: string) => {
        const curConn = this.getBoundConnection(liveLease) ?? liveConn;
        this.send(curConn, {
          type: "t3mcp.http.abort",
          reqId,
          leaseId: liveLease.leaseId,
          leaseGeneration: liveLease.leaseGeneration,
          reason,
        });
      };
      const onClientClose = () => {
        if (res.writableEnded) return;
        const st = liveConn.pendingT3McpStreams.get(reqId);
        if (!st || st.ended) return;
        liveConn.pendingT3McpStreams.delete(reqId);
        clearTimeout(st.timer);
        st.ended = true;
        sendAbortToClient("Upstream MCP client closed connection");
      };
      // P2-10: Check concurrent stream cap BEFORE allocating a 30-minute timer!
      if (liveConn.pendingT3McpStreams.size >= 16) {
        const body = Buffer.from(
          JSON.stringify({ ok: false, error: "Too many concurrent T3 MCP streams on this connection" }),
          "utf8",
        );
        res.writeHead(429, { "content-type": "application/json", "content-length": String(body.length) });
        res.end(body);
        return;
      }
      const t3McpTimeoutMs =
        routeId === "t3-code" || routeId === "t3-code-direct" ? 3_900_000 : 1_800_000;
      const timer = setTimeout(() => {
        const st = liveConn.pendingT3McpStreams.get(reqId);
        if (!st || st.ended) return;
        liveConn.pendingT3McpStreams.delete(reqId);
        res.off("close", onClientClose);
        st.ended = true;
        sendAbortToClient("Timed out waiting for client T3 MCP server response");
        if (!res.writableEnded && !res.destroyed) {
          if (!st.headersSent) {
            const body = Buffer.from(
              JSON.stringify({ ok: false, error: "Timed out waiting for client T3 MCP server response" }),
              "utf8",
            );
            res.writeHead(504, {
              "content-type": "application/json",
              "content-length": String(body.length),
            });
            res.end(body);
          } else {
            res.end();
          }
        }
      }, t3McpTimeoutMs);
      res.once("close", onClientClose);
      liveConn.pendingT3McpStreams.set(reqId, {
        leaseId: liveLease.leaseId,
        leaseGeneration: liveLease.leaseGeneration,
        routeId,
        res,
        state: "WAIT_HEAD",
        headersSent: false,
        ended: false,
        totalBytes: 0,
        timer,
        onClientClose,
      });
      if (!this.send(liveConn, wireReq)) {
        liveConn.pendingT3McpStreams.delete(reqId);
        clearTimeout(timer);
        res.off("close", onClientClose);
        const body = Buffer.from(
          JSON.stringify({ ok: false, error: "Failed to dispatch T3 MCP request over WebSocket" }),
          "utf8",
        );
        res.writeHead(503, {
          "content-type": "application/json",
          "content-length": String(body.length),
        });
        res.end(body);
      }
      return;
    }

    // 3) Loopback POST /rpc from session MCP stdioBridge
    if (req.method !== "POST" || url !== "/rpc") {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const leaseId = String(req.headers["x-t3rw-lease"] ?? "");
    const secret = String(req.headers["x-t3rw-secret"] ?? "");
    const initialLease = this.leasesById.get(leaseId);
    if (!initialLease || initialLease.destroyed || initialLease.callbackSecret !== secret) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          type: "ws.rpc.res",
          rpcId: "denied",
          opId: "denied",
          ok: false,
          errorCode: "LEASE_STALE",
          errorMessage: "Invalid lease or callback secret",
        }),
      );
      return;
    }
    // Snapshot immutable generation & connectionId BEFORE async body read (Fixes P0-R4!)
    const snapGeneration = initialLease.leaseGeneration;
    const snapConnId = initialLease.boundConnectionId;

    let body: {
      tool: WorkspaceToolName;
      args: Record<string, unknown>;
      opId: string;
      nativeThreadId?: string;
    };
    try {
      body = (await this.readBoundedJson(req, MAX_WIRE_FRAME_BYTES)) as unknown as typeof body;
    } catch (err: unknown) {
      res.writeHead(err instanceof Error && err.message === "REQUEST_TOO_LARGE" ? 413 : 400);
      res.end("Invalid body");
      return;
    }

    // POST-BODY-READ REVALIDATION (fixes P0-06 & P0-R4!): ensure lease, generation, and connection didn't shift while reading body
    const lease = this.leasesById.get(leaseId);
    if (
      !lease ||
      lease.destroyed ||
      lease !== initialLease ||
      lease.leaseGeneration !== snapGeneration ||
      lease.boundConnectionId !== snapConnId
    ) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          type: "ws.rpc.res",
          rpcId: body.opId ?? "stale",
          opId: body.opId ?? "stale",
          ok: false,
          errorCode: "LEASE_STALE",
          errorMessage: "Lease was closed or re-bound before RPC could be forwarded",
        }),
      );
      return;
    }

    const conn = this.getBoundConnection(lease);
    if (!conn) {
      const offline: WorkspaceRpcResponse = {
        type: "ws.rpc.res",
        rpcId: body.opId,
        opId: body.opId,
        ok: false,
        errorCode: "CLIENT_DISCONNECTED",
        errorMessage:
          "Bound client computer is disconnected. Operation halted; will NOT execute on server or another device.",
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(offline));
      return;
    }

    lease.lastActivityMs = Date.now();
    if (lease.activeTurn && body.tool) {
      this.recordTurnTool(lease, body.tool);
    }
    const primaryProviderThreadId =
      lease.runner?.providerThreadId || lease.codexProxy?.primaryProviderThreadId || "";
    const subagentThreadId =
      body.nativeThreadId && primaryProviderThreadId && body.nativeThreadId !== primaryProviderThreadId
        ? body.nativeThreadId
        : undefined;

    const rpcId = `rpc_${crypto.randomBytes(8).toString("hex")}`;
    const rpcReq: WorkspaceRpcRequest = {
      type: "ws.rpc.req",
      rpcId,
      opId: body.opId,
      threadId: lease.threadId,
      leaseId: lease.leaseId,
      leaseGeneration: snapGeneration,
      workspaceId: lease.workspaceId,
      ...(subagentThreadId ? { subagentThreadId } : {}),
      tool: body.tool,
      args: body.args ?? {},
    };

    conn.meter.recordRpcCall();
    const timeoutMs = this.opts.rpcTimeoutMs ?? 300_000;
    const rpcRes = await new Promise<WorkspaceRpcResponse>((resolve) => {
      const timer = setTimeout(() => {
        conn.pendingRpcs.delete(rpcId);
        // Propagate ws.rpc.cancel on Host RPC timeout so late user approvals or hung execs abort cleanly! (Fixes P0-08!)
        const liveConn = this.getBoundConnection(lease);
        if (liveConn && !lease.destroyed) {
          this.send(liveConn, {
            type: "ws.rpc.cancel",
            opId: body.opId,
            threadId: lease.threadId,
            leaseId: lease.leaseId,
            leaseGeneration: lease.leaseGeneration,
            reason: `Host RPC timed out after ${timeoutMs}ms`,
          });
        }
        resolve({
          type: "ws.rpc.res",
          rpcId,
          opId: body.opId,
          ok: false,
          errorCode: "EXEC_TIMEOUT",
          errorMessage: `Workspace RPC timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);
      conn.pendingRpcs.set(rpcId, { opId: body.opId, leaseId: lease.leaseId, resolve, timer });
      if (!this.send(conn, rpcReq)) {
        conn.pendingRpcs.delete(rpcId);
        clearTimeout(timer);
        resolve({
          type: "ws.rpc.res",
          rpcId,
          opId: body.opId,
          ok: false,
          errorCode: "CLIENT_DISCONNECTED",
          errorMessage: "Failed to dispatch workspace RPC over WebSocket (connection closed or frame too large).",
        });
      }
    });

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(rpcRes));
  }
}
