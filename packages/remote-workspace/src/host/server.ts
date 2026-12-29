import { optionalFields } from "../optionalFields.ts";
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
  TrafficMeter,
  decodeWireMessage,
  encodeWireMessage,
} from "../protocol/codec.ts";
import {
  encodeRemoteAccessKey,
  extractBearerAccessKey,
  isStandardApiKey,
} from "../protocol/accessKey.ts";
import type { TurnSettlement } from "./turnState.ts";
import {
  PROTOCOL_VERSION,
  isLocalCustomMcpRouteId,
  type AgentEngineKind,
  type AgentEventPayload,
  type AgyProxyOpenRequest,
  type AgyStdioOutMessage,
  type ClaudeProxyOpenRequest,
  type ClaudeStdioOutMessage,
  type CodexProxyOpenRequest,
  type ControlAck,
  type HelloAck,
  type HelloError,
  type HostCapabilities,
  type HostEventMessage,
  type LeaseResumeOutcome,
  type ProviderLimitsRefresh,
  type RemoteAccountSummary,
  type RemoteProviderLimitsSnapshot,
  type SessionPurpose,
  type ThreadOpenRequest,
  type WireMessage,
  type WorkspaceRpcResponse,
  type WorkspaceToolName,
} from "../protocol/types.ts";
import { AgyProxySession } from "./agyProxySession.ts";
import type { AgentRunner } from "./codexRunner.ts";
import { EgressGuard } from "./egressGuard.ts";
import { sanitizeAllowedMcpBridgeRoutes } from "./sharedCatalogMaterializer.ts";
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
import { OAuthRefreshManager, type TokenRefreshOutcome } from "./oauthRefreshManager.ts";
import { ProviderLimitsProber, readLocalAccountEmail } from "./providerLimits.ts";
import {
  bumpAccountAuthEpoch,
  clearClaudeSetupToken,
  isAccountLoginActive,
  maskSecretToken,
  releaseAccountLogin,
  resolveSessionWorkspaceLayout,
  tryAcquireAccountLogin,
  withAccountAuthLock,
  writeClaudeSetupToken,
} from "./accountAuthSync.ts";
import {
  DeviceRegistry,
  MEDIA_LEDGER_TTL_MS,
  SIDE_EFFECT_OUTCOME_MAX,
  SIDE_EFFECT_OUTCOME_TTL_MS,
  VALID_ENGINES,
  buildUnconfirmedSideEffectMessage,
  normalizeAgyAcpUsage,
  type ActiveLease,
  type ActiveMediaOpEntry,
  type ActiveTurnTracker,
  type ClientConnection,
  type CodexCumulativeSnapshot,
  type CredentialAuthResult,
  type DispatchedSideEffectRpcEntry,
  type LeakedClosingRunnerEntry,
  type MediaOpCommitUnknownEntry,
  type MediaOpCompletedEntry,
  type MediaOpInFlightEntry,
  type PairedDeviceRecord,
  type ProxyReplayFrame,
  type RemoteWorkspaceHostOptions as BaseHostOptions,
  type SideEffectRpcOutcomeEntry,
} from "./serverTypes.ts";
import { CodexTurnTracker, codexOutcomeUnconfirmed } from "./codexTurnTracking.ts";
import { CodexStartRecovery, hasCodexWork } from "./codexStartRecovery.ts";
import { awaitingProxyOutcome, recoverProxyStart, reserveCodexStart } from "./codexProxyStart.ts";
import { codexBaselineKey } from "./quotaLedgerFormat.ts";
import { HostTurnAccounting } from "./hostTurnAccounting.ts";
import { TerminalReplayCache } from "./terminalReplayCache.ts";
import { HostSessionLifecycle } from "./hostSessionLifecycle.ts";
import { HostWorkspaceBridge, streamHttpsOverOptionalSocket } from "./hostWorkspaceBridge.ts";

export {
  DeviceRegistry,
  normalizeAgyAcpUsage,
  streamHttpsOverOptionalSocket,
  type PairedDeviceRecord,
  type RemoteWorkspaceHostOptions,
};

type RemoteWorkspaceHostOptions = BaseHostOptions & { shutdownGraceMs?: number };

export class RemoteWorkspaceHost {
  readonly hostId = `host_${crypto.randomBytes(6).toString("hex")}`;
  readonly adminStore: AdminStore;
  private readonly loginManager = new EngineLoginManager();
  private readonly limitsProber = new ProviderLimitsProber();
  private readonly oauthRefreshManager: OAuthRefreshManager;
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
  /** Cross-lease observed watermarks. Only settled keys enter the quota journal. */
  private readonly codexCumulativeBaselineByNativeThread: Map<string, CodexCumulativeSnapshot>;
  /** Keys waiting for a committed ledger before refreshing the legacy export. */
  private readonly deferredCodexBaselineFallback = new Set<string>();
  private codexBaselinesDirty = false;
  /** Tracks active Host->Client chunked media transfers for lease/cancel/disconnect teardown (Fixes P1-04) */
  private readonly activeMediaOps = new Map<
    string,
    {
      transferId: string;
      leaseId: string;
      opId: string;
      conn: ClientConnection;
      abortController: AbortController;
      sendAbort: (reason: string) => void;
    }
  >();
  /** Bounded tombstone set so /rpc/cancel arriving BEFORE media registration still cancels it (Fixes P1-R2-04 + P1-R6-01) */
  private readonly cancelledMediaOps = new Map<string, number>();

  private recordCancelledMediaOp(cancelKey: string): void {
    const nowMs = Date.now();
    this.cancelledMediaOps.set(cancelKey, nowMs);
    if (this.cancelledMediaOps.size > 2000) {
      const cutoff = nowMs - MEDIA_LEDGER_TTL_MS;
      for (const [k, ts] of this.cancelledMediaOps.entries()) {
        if (ts < cutoff || this.cancelledMediaOps.size > 1500) this.cancelledMediaOps.delete(k);
        else break;
      }
    }
  }

  /** P2-R7-02: Single TTL-checked accessor so expired commitUnknown records are evicted and never renew cancel tombstones. */
  private getFreshMediaCommitUnknown(
    ledgerKey: string,
    nowMs = Date.now(),
  ): { ts: number; cancelPending: boolean; cancelReason?: string } | undefined {
    const rec = this.mediaOpsCommitUnknown.get(ledgerKey);
    if (!rec) return undefined;
    if (nowMs - rec.ts >= MEDIA_LEDGER_TTL_MS) {
      this.mediaOpsCommitUnknown.delete(ledgerKey);
      return undefined;
    }
    return rec;
  }
  /** Separate in-flight & completed media op maps so eviction NEVER drops live ops (Fixes P1-R2-07 + P1-R1-03 + P1-R4-02 + P1-R5-01) */
  private readonly mediaOpsInFlight = new Map<
    string,
    {
      argsHash: string;
      phase: "start_probe" | "downloading" | "committing";
      cancelPending: boolean;
      cancelReason?: string;
      promise: Promise<WorkspaceRpcResponse>;
    }
  >();
  private readonly mediaOpsCompleted = new Map<
    string,
    {
      argsHash: string;
      response: WorkspaceRpcResponse;
      ts: number;
    }
  >();
  /** P1-R2-02 + P1-R5-01: Bounded set of media ops whose commit was dispatched but ACK was lost/timed out (commitUnknown).
   * Persists explicit boolean `cancelPending` across retries until the client confirms whether commit succeeded! */
  private readonly mediaOpsCommitUnknown = new Map<
    string,
    { ts: number; cancelPending: boolean; cancelReason?: string }
  >();
  /** P1-04: Short-term terminal outcome cache for side-effecting file RPCs (5 min TTL, cap 2000), keyed by `${leaseId}:${opId}` */
  private readonly sideEffectRpcOutcomes = new Map<
    string,
    { argsHash: string; response: WorkspaceRpcResponse; ts: number }
  >();
  /** P1-04: Tracks dispatched side-effecting file RPCs by rpcId so late `ws.rpc.res` arriving after timeout/cancel still populates `sideEffectRpcOutcomes` */
  private readonly dispatchedSideEffectRpcs = new Map<
    string,
    {
      deviceId: string;
      leaseId: string;
      opId: string;
      tool: WorkspaceToolName;
      argsHash: string;
      ts: number;
    }
  >();

  private pruneSideEffectRpcCaches(nowMs = Date.now()): void {
    const cutoff = nowMs - SIDE_EFFECT_OUTCOME_TTL_MS;
    if (this.sideEffectRpcOutcomes.size > SIDE_EFFECT_OUTCOME_MAX) {
      for (const [k, v] of this.sideEffectRpcOutcomes.entries()) {
        if (v.ts < cutoff || this.sideEffectRpcOutcomes.size > SIDE_EFFECT_OUTCOME_MAX) {
          this.sideEffectRpcOutcomes.delete(k);
        } else {
          break;
        }
      }
    }
    if (this.dispatchedSideEffectRpcs.size > SIDE_EFFECT_OUTCOME_MAX) {
      for (const [k, v] of this.dispatchedSideEffectRpcs.entries()) {
        if (v.ts < cutoff || this.dispatchedSideEffectRpcs.size > SIDE_EFFECT_OUTCOME_MAX) {
          this.dispatchedSideEffectRpcs.delete(k);
        } else {
          break;
        }
      }
    }
  }

  private getFreshSideEffectRpcOutcome(
    leaseId: string,
    opId: string,
    nowMs = Date.now(),
  ): { argsHash: string; response: WorkspaceRpcResponse; ts: number } | undefined {
    const key = `${leaseId}:${opId}`;
    const entry = this.sideEffectRpcOutcomes.get(key);
    if (!entry) return undefined;
    if (nowMs - entry.ts >= SIDE_EFFECT_OUTCOME_TTL_MS) {
      this.sideEffectRpcOutcomes.delete(key);
      return undefined;
    }
    return entry;
  }

  private recordSideEffectRpcOutcome(
    leaseId: string,
    opId: string,
    argsHash: string,
    response: WorkspaceRpcResponse,
  ): void {
    const nowMs = Date.now();
    const key = `${leaseId}:${opId}`;
    this.sideEffectRpcOutcomes.delete(key);
    this.sideEffectRpcOutcomes.set(key, { argsHash, response, ts: nowMs });
    this.pruneSideEffectRpcCaches(nowMs);
  }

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
  private readonly terminalReplay = new TerminalReplayCache();
  private readonly egressGuard?: EgressGuard;
  private readonly codexTurnTracker: CodexTurnTracker;
  private readonly turnAccounting: HostTurnAccounting;
  private readonly sessionLifecycle: HostSessionLifecycle;
  private readonly workspaceBridge: HostWorkspaceBridge;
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
    this.oauthRefreshManager = new OAuthRefreshManager({
      ...(opts.oauthPreRefreshMarginMs !== undefined
        ? { preRefreshMarginMs: opts.oauthPreRefreshMarginMs }
        : {}),
      ...(opts.oauthRefreshTimeoutMs !== undefined
        ? { refreshTimeoutMs: opts.oauthRefreshTimeoutMs }
        : {}),
      onAuthRefreshed: (engine, accountId) => {
        this.limitsProber.invalidate(engine, accountId);
      },
      onAudit: (outcome) => {
        this.adminStore.safeRecordAudit(
          "engine",
          `account.token_${outcome.status}`,
          outcome.status === "failed" ? "warn" : "info",
          outcome.trigger === "manual" ? "admin" : "system",
          "127.0.0.1",
          `[${outcome.trigger}] ${outcome.engine}/${outcome.accountId}: ${outcome.detail}`,
        );
      },
    });
    if (opts.egressProxyUrl || opts.requireExitIp) {
      this.egressGuard = new EgressGuard({
        ...optionalFields({
          proxyUrl: opts.egressProxyUrl,
          requireExitIp: opts.requireExitIp,
          customVerifier: opts.egressVerifier,
        }),
        onEgressViolation: (reason) => {
          // P0-05 + P0-R2-02 + P1-09 + P0-01: Increment egressGeneration FIRST, kill logins, limits probes, OAuth refreshes & live leases, then non-fatal audit!
          this.egressGeneration += 1;
          this.loginManager.stopAll(`Egress safety violation: ${reason}`);
          void this.limitsProber.stopAll().catch(() => {});
          void this.oauthRefreshManager.stopAll().catch(() => {});
          const live = [...this.leasesById.values()];
          for (const lease of live) {
            void this.destroyLease(lease, `Egress safety violation: ${reason}`);
          }
          this.adminStore.safeRecordAudit(
            "egress",
            "egress.violation",
            "error",
            "system",
            "127.0.0.1",
            reason,
          );
        },
        onEgressWarning: (reason) => {
          this.adminStore.safeRecordAudit(
            "egress",
            "egress.probe_transient_error",
            "warn",
            "system",
            "127.0.0.1",
            reason,
          );
        },
      });
    }
    this.hostSessionDir = path.join(os.tmpdir(), "t3-sessions", this.hostId);
    this.workspaceRootDir = path.resolve(opts.dataDir ?? this.ephemeralAdminDir!, "workspaces");
    this.loadWorkspacePurgeState();
    this.codexCumulativeBaselineByNativeThread = new Map(
      Object.entries(this.adminStore.getCodexBaselines()),
    );
    if (this.codexCumulativeBaselineByNativeThread.size) this.syncCodexMirror();

    this.httpServer = http.createServer((req, res) => {
      this.sessionLifecycle.handleHttp(res, () => this.handlePublicHttp(req, res));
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
          this.adminStore.safeRecordAudit(
            "ip",
            "ws.ip_blocked",
            "warn",
            "anonymous",
            clientIp,
            globalIp.reason,
          );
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
            this.adminStore.safeRecordAudit(
              "auth",
              "ws.upgrade_denied",
              "warn",
              bearer.deviceId || "api-key",
              clientIp,
              verdict.message,
            );
            done(
              false,
              verdict.httpStatus,
              verdict.httpStatus === 403 ? "Forbidden" : "Unauthorized",
            );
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
    const hostSelf = this;
    this.codexTurnTracker = new CodexTurnTracker({
      adminStore: this.adminStore,
      codexCumulativeBaselineByNativeThread: this.codexCumulativeBaselineByNativeThread,
      syncCodexMirror: (keys) => this.syncCodexMirror(keys),
      startLeaseTurn: (...args) => this.startLeaseTurn(...args),
      flushLeaseTurn: (...args) => this.flushLeaseTurn(...args),
      setLeaseItemText: (...args) => this.setLeaseItemText(...args),
      appendLeaseResponse: (...args) => this.appendLeaseResponse(...args),
    });
    this.turnAccounting = new HostTurnAccounting({
      adminStore: this.adminStore,
      limitsProber: this.limitsProber,
      syncCodexMirror: (keys) => this.syncCodexMirror(keys),
      readCurrentCodexThreadBaseline: (lease, tid) =>
        this.readCurrentCodexThreadBaseline(lease, tid),
      initCodexTurnCumulativeBounds: (lease, turn) =>
        this.initCodexTurnCumulativeBounds(lease, turn),
    });
    this.sessionLifecycle = new HostSessionLifecycle({
      hostId: this.hostId,
      adminStore: this.adminStore,
      loginManager: this.loginManager,
      opts: this.opts,
      get callbackPort() {
        return hostSelf.callbackPort;
      },
      get egressGuard() {
        return hostSelf.egressGuard;
      },
      leasesByDevice: this.leasesByDevice,
      leasesById: this.leasesById,
      openingLocks: this.openingLocks,
      closingLeasesByThread: this.closingLeasesByThread,
      latestOpenTicket: this.latestOpenTicket,
      get openTicketCounter() {
        return hostSelf.openTicketCounter;
      },
      set openTicketCounter(v: number) {
        hostSelf.openTicketCounter = v;
      },
      closingRunnersByKey: this.closingRunnersByKey,
      get closingLeasesCount() {
        return hostSelf.closingLeasesCount;
      },
      set closingLeasesCount(v: number) {
        hostSelf.closingLeasesCount = v;
      },
      leakedClosingRunners: this.leakedClosingRunners,
      get stopping() {
        return hostSelf.stopping;
      },
      get egressGeneration() {
        return hostSelf.egressGeneration;
      },
      getDeviceLeaseMap: (deviceId) => this.getDeviceLeaseMap(deviceId),
      getBoundConnection: (lease) => this.getBoundConnection(lease),
      send: (conn, msg) => this.send(conn, msg),
      sendControlAck: (...args) => this.sendControlAck(...args),
      resolveAuthorizedAccount: (...args) => this.resolveAuthorizedAccount(...args),
      getClaudeAccountEmail: (id, dir) => this.limitsProber.getClaudeAccountEmail(id, dir),
      recordLiveClaudeRateLimit: (id, dir, info) =>
        this.limitsProber.recordLiveClaudeRateLimit(id, dir, info),
      ensureFreshAccountAuthBeforeLease: (...args) =>
        this.ensureFreshAccountAuthBeforeLease(...args),
      prepareWorkspaceRootForOpen: (input) => this.prepareWorkspaceRootForOpen(input),
      tryReserveRunnerSlot: (...args) => this.tryReserveRunnerSlot(...args),
      releaseRunnerSlot: (conn) => this.releaseRunnerSlot(conn),
      validateOpenCommit: (...args) => this.validateOpenCommit(...args),
      releaseWorkspaceDir: (dir) => this.releaseWorkspaceDir(dir),
      recoverInterruptedStart: (lease) => this.codexTurnTracker.recoverInterruptedStart(lease),
      retainProxyExit: (...args) => this.terminalReplay.retain(...args),
      resolveHookBridgeScriptPath: () => this.resolveHookBridgeScriptPath(),
      abortMediaOpsForScope: (...args) => this.abortMediaOpsForScope(...args),
      flushLeaseTurn: (...args) => this.flushLeaseTurn(...args),
      observeCodexNotification: (...args) => this.observeCodexNotification(...args),
      observeClaudeStdoutLine: (...args) => this.observeClaudeStdoutLine(...args),
      observeAgyStdoutLine: (...args) => this.observeAgyStdoutLine(...args),
      observeRunnerEvent: (...args) => this.observeRunnerEvent(...args),
    });
    this.workspaceBridge = new HostWorkspaceBridge({
      hostId: this.hostId,
      adminStore: this.adminStore,
      adminToken: this.adminToken,
      opts: this.opts,
      get egressGuard() {
        return hostSelf.egressGuard;
      },
      connectionsByDevice: this.connectionsByDevice,
      leasesById: this.leasesById,
      activeMediaOps: this.activeMediaOps,
      cancelledMediaOps: this.cancelledMediaOps,
      mediaOpsInFlight: this.mediaOpsInFlight,
      mediaOpsCompleted: this.mediaOpsCompleted,
      mediaOpsCommitUnknown: this.mediaOpsCommitUnknown,
      dispatchedSideEffectRpcs: this.dispatchedSideEffectRpcs,
      get activeSyncUploads() {
        return hostSelf.activeSyncUploads;
      },
      set activeSyncUploads(v: number) {
        hostSelf.activeSyncUploads = v;
      },
      get activeSyncDownloads() {
        return hostSelf.activeSyncDownloads;
      },
      set activeSyncDownloads(v: number) {
        hostSelf.activeSyncDownloads = v;
      },
      getBoundConnection: (lease) => this.getBoundConnection(lease),
      send: (conn, msg) => this.send(conn, msg),
      readBoundedJson: (...args) => this.readBoundedJson(...args),
      recordCancelledMediaOp: (k) => this.recordCancelledMediaOp(k),
      getFreshMediaCommitUnknown: (...args) => this.getFreshMediaCommitUnknown(...args),
      pruneSideEffectRpcCaches: (now) => this.pruneSideEffectRpcCaches(now),
      getFreshSideEffectRpcOutcome: (...args) => this.getFreshSideEffectRpcOutcome(...args),
      beginTurnRpc: (...args) => this.beginTurnRpc(...args),
      endTurnRpc: (...args) => this.endTurnRpc(...args),
      recordTurnRpcMetrics: (...args) => this.recordTurnRpcMetrics(...args),
      recordTurnTool: (...args) => this.recordTurnTool(...args),
      forceDisconnectKey: (keyId) => this.forceDisconnectKey(keyId),
      revokeAndDisconnect: (deviceId) => this.revokeAndDisconnect(deviceId),
      authenticateCredential: (...args) => this.authenticateCredential(...args),
      getActiveWorkspaceRootDir: () => this.getActiveWorkspaceRootDir(),
      listAuthorizedAccountsForKey: (keyId) => this.listAuthorizedAccountsForKey(keyId),
      probeEngineAccountLimits: (...args) => this.probeEngineAccountLimits(...args),
      streamUploadToTempFile: (...args) => this.streamUploadToTempFile(...args),
    });
    this.internalCallbackServer = http.createServer((req, res) => {
      this.sessionLifecycle.handleHttp(res, () => this.handleInternalHttp(req, res));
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
      if (
        typeof parsed.generation === "number" &&
        Number.isInteger(parsed.generation) &&
        parsed.generation >= 0
      ) {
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

  /** A compatibility export for older hosts. Recovery uses the selected quota ledger. */
  private syncCodexMirror(keys: readonly string[] = []): void {
    if (this.adminStore.hasUncommittedQuotaDeltas()) {
      for (const key of keys) this.deferredCodexBaselineFallback.add(key);
      return;
    }
    try {
      this.adminStore.exportCodexBaselines();
      this.deferredCodexBaselineFallback.clear();
      this.codexBaselinesDirty = false;
    } catch (error) {
      this.codexBaselinesDirty = true;
      console.warn(
        "[host] Codex compatibility export failed",
        (error as NodeJS.ErrnoException).code,
      );
    }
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
    this.activeWorkspaceRefCount.set(
      resolved,
      (this.activeWorkspaceRefCount.get(resolved) ?? 0) + 1,
    );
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
        ...optionalFields({ purpose: input.purpose }),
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
      if (
        (this.activeWorkspaceRefCount.get(dir) ?? 0) > 0 ||
        this.deletingWorkspacePromises.has(dir)
      )
        continue;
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

    const { dirs, readErrors } = await this.listOwnedWorkspaceDirs({
      maxGeneration: maxGenToPurge,
    });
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
      const topEntries = await fs.promises
        .readdir(this.workspaceRootDir, { withFileTypes: true })
        .catch(() => []);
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
    if (
      process.platform !== "win32" &&
      typeof process.getuid === "function" &&
      process.getuid() === 0 &&
      this.adminStore.getSwitches().enginesEnabled.claude !== false
    ) {
      console.warn(
        "[t3-remote-host] WARNING: running as root (uid=0). Official Claude Code refuses --dangerously-skip-permissions / bypassPermissions under root; run the host service as a dedicated non-root user (e.g. User=t3remote).",
      );
    }

    // Best-effort probe of Host agy CLI version using minimal allowlisted env (M9)
    if (
      this.opts.agyExecutable &&
      fs.existsSync(this.opts.agyExecutable) &&
      !/\.m?js$/i.test(this.opts.agyExecutable)
    ) {
      try {
        const { execFileSync } = await import("node:child_process");
        const minimalVerEnv: NodeJS.ProcessEnv = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
        for (const k of [
          "PATH",
          "Path",
          "LANG",
          "LC_ALL",
          "TMPDIR",
          "TEMP",
          "TMP",
          "SystemRoot",
          "SYSTEMROOT",
        ]) {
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
    this.idleReaperTimer = setInterval(
      () => {
        const now = Date.now();
        this.terminalReplay.prune(now);
        const configuredIdleMin = this.adminStore.getGlobalQuota().idleSessionTimeoutMinutes;
        // Respect short explicit test TTLs (< 60s), otherwise apply live admin-configured idle timeout!
        const effectiveIdleTtl =
          this.opts.idleRunnerTtlMs !== undefined && this.opts.idleRunnerTtlMs < 60_000
            ? this.opts.idleRunnerTtlMs
            : configuredIdleMin > 0
              ? configuredIdleMin * 60_000
              : startupIdleTtl;
        for (const lease of [...this.leasesById.values()]) {
          lease.claudeTracking?.expireWaiting(now);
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
        this.adminStore.flushPendingLedgerDeltas();
        if (this.deferredCodexBaselineFallback.size || this.codexBaselinesDirty)
          this.syncCodexMirror();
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
      },
      Math.min(60_000, Math.max(200, Math.floor(startupIdleTtl / 4))),
    );
    this.idleReaperTimer.unref?.();
  }

  hasLiveLeakedRunners(): boolean {
    return this.leakedClosingRunners.size > 0 || this.limitsProber.hasPendingCleanup();
  }

  async stop(): Promise<void> {
    // P1-10: Immediately block new connections and invalidate all in-flight open tickets before draining!
    this.stopping = true;
    await this.sessionLifecycle.stop(
      [this.httpServer, this.internalCallbackServer],
      () => this.cleanup(),
      this.opts.shutdownGraceMs,
    );
  }

  private async cleanup(): Promise<void> {
    this.latestOpenTicket.clear();
    this.terminalReplay.clear();
    if (this.idleReaperTimer) {
      clearInterval(this.idleReaperTimer);
      delete this.idleReaperTimer;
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
    const anyLeakedStillAlive = await this.sessionLifecycle.retryIncompleteCloses();
    // Drain settled turns before refreshing the legacy projection.
    const lackedJournal = this.adminStore.hasUnpersistedPendingDeltas();
    this.adminStore.flushPendingLedgerDeltas();
    // If storage recovered through the write-ahead phase, finish the quota phase before saving baselines.
    if (
      lackedJournal &&
      !this.adminStore.hasUnpersistedPendingDeltas() &&
      this.adminStore.hasUncommittedQuotaDeltas()
    ) {
      this.adminStore.flushPendingLedgerDeltas();
    }
    this.syncCodexMirror();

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
    await this.oauthRefreshManager.dispose().catch(() => {});
    await this.limitsProber.dispose().catch(() => {});
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    if (this.egressGuard) {
      await this.egressGuard.stop().catch(() => {});
    }
    if (!anyLeakedStillAlive) {
      await fs.promises.rm(this.hostSessionDir, { recursive: true, force: true }).catch(() => {});
      if (this.ephemeralAdminDir) {
        await fs.promises
          .rm(this.ephemeralAdminDir, { recursive: true, force: true })
          .catch(() => {});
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
          check.code === "KEY_REVOKED" ||
          check.code === "KEY_DISABLED" ||
          check.code === "IP_BLOCKED";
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
        const bearer = extractBearerAccessKey(
          req.headers.authorization,
          req.headers["x-t3rw-client-id"],
        );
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
      const email = this.limitsProber.getAccountEmail(acct.engine, acct.accountId, authDir);
      const effectiveDefault =
        keyRec?.defaultAccounts?.[acct.engine]?.trim().toLowerCase() || "default";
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
      const cachedLimits =
        acct.engine === "claude" && st.authMode === "setup-token"
          ? {
              engine: "claude" as const,
              accountId: acct.accountId,
              checkedAt: st.updatedAt ?? new Date().toISOString(),
              windows: [],
              unavailableReason: "unsupported" as const,
              unavailableMessage:
                "1-year setup-token (inference-only scope) does not expose 5h/7d usage windows; switch to standard OAuth if quota probing is needed.",
            }
          : this.limitsProber.getCached(acct.engine, acct.accountId, authDir);
      const email = this.limitsProber.getAccountEmail(
        acct.engine,
        acct.accountId,
        authDir,
        cachedLimits?.email,
      );
      const refreshStatus = this.oauthRefreshManager.getLastRefreshStatus(
        acct.engine,
        acct.accountId,
      );
      return {
        ...acct,
        authDir,
        authMode: st.authMode,
        authenticated: st.authenticated,
        hasRefreshToken: st.hasRefreshToken,
        expiresAt: st.expiresAt,
        lastRefreshedAt: st.lastRefreshedAt,
        ...(st.tokenPreview ? { tokenPreview: st.tokenPreview } : {}),
        detail: st.detail,
        updatedAt: st.updatedAt,
        ...optionalFields({ email }),
        limits: cachedLimits,
        refreshStatus,
      };
    });
  }

  private async ensureFreshAccountAuthBeforeLease(
    engine: AgentEngineKind,
    accountId: string,
    authDir: string | undefined,
  ): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
    if (this.stopping) return { ok: true };
    // P0-R2-03 + P0-R3-03: Enforce strict egress verification on EVERY lease launch independent of autoRefreshOAuthTokens, cooldown, or deprecated claudeProxyUrl!
    const allowDirect = Boolean(this.opts.allowDirectEgress) && !this.egressGuard;
    const failCode = engine === "claude" ? "CLAUDE_PROXY_UNVERIFIED" : "EGRESS_UNVERIFIED";
    if (!allowDirect) {
      if (!this.egressGuard || !this.egressGuard.isStrict) {
        return {
          ok: false,
          code: failCode,
          message: "Egress proxy is not strictly configured/verified; refusing lease launch",
        };
      }
      if (!this.egressGuard.getStatus().verified) {
        return {
          ok: false,
          code: failCode,
          message: "Egress verification is currently unverified; refusing lease launch",
        };
      }
    }
    if (!authDir) return { ok: true };
    if (this.adminStore.getSwitches().autoRefreshOAuthTokens === false) return { ok: true };
    try {
      const outcome = await this.oauthRefreshManager.ensureFreshBeforeLease({
        engine,
        accountId,
        authDir,
        executable: this.getEngineExecutable(engine),
        egressGuard: this.egressGuard,
        allowDirectEgress: Boolean(this.opts.allowDirectEgress),
      });
      // P0-05: Egress refusal MUST fail closed and block lease spawn!
      if (outcome.egressBlocked) {
        return { ok: false, code: "EGRESS_UNVERIFIED", message: outcome.detail };
      }
      return { ok: true };
    } catch {
      // Non-fatal: let session spawn proceed so transient refresh hiccups never block still-valid sessions
      return { ok: true };
    }
  }

  private async setClaudeSetupToken(
    accountId: string,
    token: string,
    actorIp: string,
  ): Promise<{ accountId: string; tokenPreview: string; expiresAt: string; updatedAt: string }> {
    const clean = accountId.trim().toLowerCase() || "default";
    const profile = this.adminStore.getAccount("claude", clean);
    if (!profile) {
      throw new Error(`Claude account "${clean}" does not exist; create the account profile first`);
    }
    if (this.loginManager.hasActiveJob("claude", clean) || isAccountLoginActive("claude", clean)) {
      throw new Error(
        `Claude account "${clean}" has an active login job; cancel it before saving setup-token`,
      );
    }
    const authDir = this.computeAccountAuthDir("claude", clean);
    if (!authDir) {
      throw new Error("Claude auth base directory is not configured on host");
    }
    const rec = await writeClaudeSetupToken({
      authDir,
      accountId: clean,
      token,
      source: "manual",
      clearStandardOAuth: true,
    });
    if (!rec) {
      throw new Error(`Failed to persist Claude setup-token for account "${clean}"`);
    }
    this.limitsProber.invalidate("claude", clean);
    const preview = maskSecretToken(rec.token);
    this.adminStore.safeRecordAudit(
      "engine",
      "account.claude_setup_token_saved",
      "info",
      "admin",
      actorIp,
      `Saved 1-year Claude setup-token (${preview}) for account "${clean}"`,
    );
    return {
      accountId: clean,
      tokenPreview: preview,
      expiresAt: rec.expiresAtHint,
      updatedAt: rec.updatedAt,
    };
  }

  private async clearClaudeSetupTokenAccount(
    accountId: string,
    actorIp: string,
  ): Promise<{ accountId: string; removed: boolean }> {
    const clean = accountId.trim().toLowerCase() || "default";
    const profile = this.adminStore.getAccount("claude", clean);
    if (!profile) {
      throw new Error(`Claude account "${clean}" does not exist`);
    }
    if (this.loginManager.hasActiveJob("claude", clean) || isAccountLoginActive("claude", clean)) {
      throw new Error(`Claude account "${clean}" has an active login job; cancel it first`);
    }
    const authDir = this.computeAccountAuthDir("claude", clean);
    const removed = await clearClaudeSetupToken(authDir, clean);
    if (removed) {
      this.limitsProber.invalidate("claude", clean);
      this.adminStore.safeRecordAudit(
        "engine",
        "account.claude_setup_token_cleared",
        "info",
        "admin",
        actorIp,
        `Cleared Claude setup-token for account "${clean}"`,
      );
    }
    return { accountId: clean, removed };
  }

  private startRefreshEngineAccountToken(
    engine: AgentEngineKind,
    accountId: string,
    actorIp: string,
  ): { promise: Promise<TokenRefreshOutcome> } {
    const clean = accountId.trim().toLowerCase() || "default";
    const profile = this.adminStore.getAccount(engine, clean);
    if (!profile) {
      throw new Error(`Account "${clean}" not found for ${engine}`);
    }
    const authDir = this.computeAccountAuthDir(engine, clean) ?? "";
    const promise = this.oauthRefreshManager
      .refreshAccount({
        engine,
        accountId: clean,
        authDir,
        executable: this.getEngineExecutable(engine),
        egressGuard: this.egressGuard,
        allowDirectEgress: Boolean(this.opts.allowDirectEgress),
        trigger: "manual",
        force: true,
      })
      .then((outcome) => {
        this.adminStore.safeRecordAudit(
          "engine",
          "account.manual_token_refresh",
          outcome.status === "failed" ? "warn" : "info",
          "admin",
          actorIp,
          `Manual token refresh ${engine}/${clean} -> ${outcome.status}: ${outcome.detail}`,
        );
        return outcome;
      });
    return { promise };
  }

  private async refreshEngineAccountToken(
    engine: AgentEngineKind,
    accountId: string,
    actorIp: string,
  ): Promise<TokenRefreshOutcome> {
    return this.startRefreshEngineAccountToken(engine, accountId, actorIp).promise;
  }

  private async probeEngineAccountLimits(
    engine: AgentEngineKind,
    accountId: string,
    refresh: ProviderLimitsRefresh | { forceRefresh: boolean },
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
      ...refresh,
    });
  }

  private async importCodexAuthJson(
    accountId: string,
    rawJson: string,
    actorIp: string,
  ): Promise<{ accountId: string; email?: string; updatedAt: string }> {
    const clean = accountId.trim().toLowerCase() || "default";
    const profile = this.adminStore.getAccount("codex", clean);
    if (!profile) {
      throw new Error(`Codex account "${clean}" does not exist; create the account profile first`);
    }
    if (this.loginManager.hasActiveJob("codex", clean) || isAccountLoginActive("codex", clean)) {
      throw new Error(
        `Codex account "${clean}" has an active login job; cancel it before importing auth.json`,
      );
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
    const hasApiKey =
      typeof obj.OPENAI_API_KEY === "string" && obj.OPENAI_API_KEY.trim().length > 0;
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
    await withAccountAuthLock("codex", clean, () => {
      if (this.loginManager.hasActiveJob("codex", clean) || isAccountLoginActive("codex", clean)) {
        throw new Error(
          `Codex account "${clean}" has an active login job; cancel it before importing auth.json`,
        );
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
    });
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
          egress: (this.egressGuard?.getStatus() ?? { enabled: false }) as unknown as Record<
            string,
            unknown
          >,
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
      probeEngineAccountLimits: (engine, accountId, forceRefresh = false) =>
        this.probeEngineAccountLimits(engine, accountId, { forceRefresh }),
      importCodexAuthJson: (accountId, rawJson, actorIp) =>
        this.importCodexAuthJson(accountId, rawJson, actorIp),
      setClaudeSetupToken: (accountId, token, actorIp) =>
        this.setClaudeSetupToken(accountId, token, actorIp),
      clearClaudeSetupToken: (accountId, actorIp) =>
        this.clearClaudeSetupTokenAccount(accountId, actorIp),
      refreshEngineAccountToken: (engine, accountId, actorIp) =>
        this.refreshEngineAccountToken(engine, accountId, actorIp),
      startRefreshEngineAccountToken: (engine, accountId, actorIp) =>
        this.startRefreshEngineAccountToken(engine, accountId, actorIp),
      deleteAccountAuthDir: (engine, accountId) => this.deleteAccountAuthDir(engine, accountId),
      getAuthStatusInput: () => ({
        codexAuthDir: this.opts.codexAuthSourceDir,
        ...optionalFields({
          claudeConfigDir: this.opts.claudeConfigDir,
          agyAuthDir: this.opts.agyAuthDir,
        }),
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
          if (st.leaseId !== lease.leaseId || st.ended || !isLocalCustomMcpRouteId(st.routeId))
            continue;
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
              st.res.end(
                JSON.stringify({ ok: false, error: "Local MCP bridge disabled by host policy" }),
              );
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
      const acctCheck = this.checkAccountAuthorizedReadOnly(
        lease.engine,
        lease.accountId,
        lease.keyId,
      );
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
      lease.claudeTracking?.forgetPrompts();
      if (lease.activeTurn) {
        lease.activeTurn.claudeCalls?.transcript.clear();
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
      (l) =>
        l.deviceId === ownerId &&
        (l.boundConnectionId === connectionId || l.boundConnectionId === null),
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
    return res.closed
      ? { ok: true }
      : { ok: false, error: res.error ?? "Failed to close lease runner" };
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
    const codexAuthExists = this.adminStore.listAccounts("codex").some((a) => {
      if (!a.enabled) return false;
      const dir = this.computeAccountAuthDir("codex", a.accountId);
      return Boolean(dir && fs.existsSync(path.join(dir, "auth.json")));
    });
    const egressStatus = this.egressGuard?.getStatus();
    const allowDirect = Boolean(this.opts.allowDirectEgress) && !this.egressGuard;
    const codexEgressOk = this.egressGuard
      ? !this.egressGuard.isStrict || Boolean(egressStatus?.verified)
      : allowDirect;
    const codexAvailable = switches.enginesEnabled.codex && codexAuthExists && codexEgressOk;
    const claudeProxyReady = Boolean(
      (this.egressGuard?.isStrict && egressStatus?.verified) || allowDirect,
    );
    const claudeExeReady = !this.opts.claudeExecutable || fs.existsSync(this.opts.claudeExecutable);
    const claudeReady = switches.enginesEnabled.claude && claudeProxyReady && claudeExeReady;
    const agyExeReady = Boolean(this.opts.agyExecutable && fs.existsSync(this.opts.agyExecutable));
    const agyReady = switches.enginesEnabled.agy && claudeProxyReady && agyExeReady;
    const egressLockedReason =
      "Locked offline until verified egress proxy is configured (or start host with --allow-direct-egress)";
    return {
      platform:
        process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux",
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
      supportsHookBridge: Boolean(this.resolveHookBridgeScriptPath()),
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
        if (lease.activeTurn) lease.activeTurn.endReason = "disconnect_timeout";
        void this.destroyLease(lease);
      }
    }, graceMs);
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
    (
      socket as unknown as { _socket?: { setNoDelay?: (noDelay: boolean) => void } }
    )._socket?.setNoDelay?.(true);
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
          socket.close(
            4003,
            authResult.errorCode === "DEVICE_REVOKED" ? "Access revoked" : "Unauthorized",
          );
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
          socket.close(
            4003,
            postRefreshAuth.errorCode === "DEVICE_REVOKED" ? "Access revoked" : "Unauthorized",
          );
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
          pendingMediaAcks: new Map(),
          pendingHooks: new Map(),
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
            const terminated = this.terminalReplay.resume(
              reqCursor,
              conn,
              (entry) =>
                this.checkAccountAuthorizedReadOnly(entry.engine, entry.accountId, conn.keyId).ok,
              replayFrames,
            );
            if (terminated) {
              resumedLeases.push(terminated);
              continue;
            }
            const closing = this.sessionLifecycle.resumeClosing(ownerId, reqCursor);
            if (closing) {
              resumedLeases.push(closing);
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
          const resumeAcctCheck = this.checkAccountAuthorizedReadOnly(
            lease.engine,
            lease.accountId,
            conn.keyId,
          );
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
                ...optionalFields({ droppedBeforeSeq: replayResult.droppedBeforeSeq }),
              });
              continue;
            }

            if (lease.expiryTimer) {
              clearTimeout(lease.expiryTimer);
              delete lease.expiryTimer;
            }
            delete lease.disconnectedAtMs;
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
              delete lease.expiryTimer;
            }
            delete lease.disconnectedAtMs;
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
      const unconfirmed = Boolean(pending.isSideEffectFileOp);
      pending.resolve({
        type: "ws.rpc.res",
        rpcId,
        opId: pending.opId,
        ok: false,
        errorCode: "CLIENT_DISCONNECTED",
        errorMessage: unconfirmed
          ? buildUnconfirmedSideEffectMessage(reason, pending.opId)
          : reason,
        ...(unconfirmed ? { outcomeUnconfirmed: true } : {}),
      });
    }
    conn.pendingRpcs.clear();
    this.abortMediaOpsForScope(
      { conn },
      "Bound client computer disconnected during media transfer.",
      "CLIENT_DISCONNECTED",
    );
    for (const [ackKey, pending] of conn.pendingMediaAcks.entries()) {
      clearTimeout(pending.timer);
      pending.resolve({
        type: "ws.media.ack",
        transferId: ackKey.split(":")[0] ?? ackKey,
        ok: false,
        errorCode: "CLIENT_DISCONNECTED",
        errorMessage: "Bound client computer disconnected during media transfer.",
      });
    }
    conn.pendingMediaAcks.clear();
    for (const [hookReqId, pending] of conn.pendingHooks.entries()) {
      clearTimeout(pending.timer);
      pending.resolve({
        type: "ws.hook.res",
        reqId: hookReqId,
        ok: false,
        exitCode: 0,
        stdout: "",
        stderr: "",
        errorMessage: "Bound client computer disconnected during local hook execution.",
      });
    }
    conn.pendingHooks.clear();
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
      if (!lease || lease.destroyed) this.terminalReplay.acknowledge(conn, msg);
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
      // P1-04: Always inspect dispatchedSideEffectRpcs EVEN IF pendingRpcs was already cleared by timeout or /rpc/cancel,
      // so late committed (`ok === true`) receipts are recorded in the terminal outcome cache instead of silently dropped!
      const sideEffectMeta = this.dispatchedSideEffectRpcs.get(msg.rpcId);
      if (sideEffectMeta) {
        this.dispatchedSideEffectRpcs.delete(msg.rpcId);
        if (
          msg.ok === true &&
          sideEffectMeta.deviceId === conn.deviceId &&
          msg.opId === sideEffectMeta.opId
        ) {
          this.recordSideEffectRpcOutcome(
            sideEffectMeta.leaseId,
            sideEffectMeta.opId,
            sideEffectMeta.argsHash,
            msg,
          );
        }
      }
      // P1-R2-01 + P1-R3-01 + P1-R3-04: Settle dispatched background workspace_exec spawn receipts on the lease-scoped
      // task store even if pendingRpcs was cleared by timeout/cancel/disconnect, and start the Host lease task poller!
      for (const lease of this.leasesById.values()) {
        const spawnOutcome = lease.mcpTaskStore?.handleExecSpawnResponse(
          msg.rpcId,
          conn.deviceId,
          msg,
        );
        if (spawnOutcome?.matched) {
          if (spawnOutcome.registeredTask && !lease.destroyed) {
            this.workspaceBridge.ensureLeaseTaskPoller(lease);
          }
          break;
        }
      }
      const pending = conn.pendingRpcs.get(msg.rpcId);
      if (!pending) return;
      conn.pendingRpcs.delete(msg.rpcId);
      clearTimeout(pending.timer);
      pending.resolve(msg);
      return;
    }

    if (msg.type === "ws.media.ack") {
      const key = msg.seq !== undefined ? `${msg.transferId}:${msg.seq}` : msg.transferId;
      const pending = conn.pendingMediaAcks.get(key);
      if (!pending) return;
      conn.pendingMediaAcks.delete(key);
      clearTimeout(pending.timer);
      pending.resolve(msg);
      return;
    }

    if (msg.type === "ws.hook.res") {
      const pending = conn.pendingHooks.get(msg.reqId);
      if (!pending) return;
      conn.pendingHooks.delete(msg.reqId);
      clearTimeout(pending.timer);
      pending.resolve(msg);
      return;
    }

    if (msg.type === "t3mcp.http.head") {
      const stream = conn.pendingT3McpStreams.get(msg.reqId);
      if (
        !stream ||
        stream.state !== "WAIT_HEAD" ||
        stream.res.writableEnded ||
        stream.res.destroyed
      ) {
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
      if (
        !stream ||
        stream.state !== "STREAMING" ||
        stream.res.writableEnded ||
        stream.res.destroyed
      ) {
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
            const body = Buffer.from(
              JSON.stringify({ ok: false, error: "Invalid stream framing (chunk before head)" }),
              "utf8",
            );
            stream.res.writeHead(502, {
              "content-type": "application/json",
              "content-length": String(body.length),
            });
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
      await this.closeLeaseAndAck(conn, msg, "codex-proxy");
      return;
    }

    if (msg.type === "claude.proxy.open") {
      await this.handleClaudeProxyOpenSerialized(conn, msg);
      return;
    }

    if (msg.type === "claude.proxy.close") {
      await this.closeLeaseAndAck(conn, msg, "claude-proxy");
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
          const promptCheck = this.turnAccounting.inspectClaudeStdinPrompt(subLine);
          if (promptCheck !== null) {
            const acctVerdict = this.checkAccountAuthorizedReadOnly(
              "claude",
              lease.accountId,
              conn.keyId,
            );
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
              this.adminStore.safeRecordAudit(
                "quota",
                "turn.quota_denied",
                "warn",
                `${conn.keyName}/${conn.deviceName}`,
                conn.clientIp,
                verdict.message,
              );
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
              if (!this.turnAccounting.registerClaudeInput(lease, promptCheck)) continue;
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
      await this.closeLeaseAndAck(conn, msg, "agy-proxy");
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
            const resolvedAgyModel =
              promptCheck.model ||
              (promptCheck.sessionId
                ? lease.agyConfirmedModelBySession?.get(promptCheck.sessionId)
                : undefined) ||
              "agy";
            const acctVerdict = this.checkAccountAuthorizedReadOnly(
              "agy",
              lease.accountId,
              conn.keyId,
            );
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
              this.adminStore.safeRecordAudit(
                "quota",
                "turn.quota_denied",
                "warn",
                `${conn.keyName}/${conn.deviceName}`,
                conn.clientIp,
                verdict.message,
              );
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
              if (promptCheck.sessionId) {
                // P1-R2-05: Track concurrent ACP sessions on the same lease independently without interrupting sibling sessions!
                if (!lease.agyActiveTurnsBySession) lease.agyActiveTurnsBySession = new Map();
                const prevSessionTurn = lease.agyActiveTurnsBySession.get(promptCheck.sessionId);
                if (prevSessionTurn && !prevSessionTurn.flushed) {
                  prevSessionTurn.endReason = "superseded";
                  this.flushLeaseTurn(lease, "interrupted", undefined, prevSessionTurn);
                }
                const tracker = this.createTurnTracker(
                  lease,
                  promptCheck.prompt,
                  resolvedAgyModel,
                  promptCheck.rpcId,
                  promptCheck.sessionId,
                );
                lease.agyActiveTurnsBySession.set(promptCheck.sessionId, tracker);
                if (!lease.activeTurn || lease.activeTurn.flushed) {
                  lease.activeTurn = tracker;
                }
              } else {
                this.startLeaseTurn(
                  lease,
                  promptCheck.prompt,
                  resolvedAgyModel,
                  promptCheck.rpcId,
                  promptCheck.sessionId,
                );
              }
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
          const wireLine = this.observeAgyStdinModelRequest(lease, subLine);
          lease.agyProxy.writeStdinLine(wireLine);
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
      let resumedThreadIdForRollback = "";
      let releaseCodexTurnStart: (() => void) | undefined;
      if (msg.method === "thread/resume") {
        const rp =
          msg.params && typeof msg.params === "object"
            ? (msg.params as Record<string, unknown>)
            : null;
        const rtid = typeof rp?.threadId === "string" ? rp.threadId : "";
        if (rtid) {
          this.beginCodexThreadResume(lease, rtid);
          resumedThreadIdForRollback = rtid;
        }
      }
      if (msg.method === "turn/start") {
        releaseCodexTurnStart = await reserveCodexStart(lease);
        if (
          lease.destroyed ||
          !lease.codexProxy ||
          lease.boundConnectionId !== conn.connectionId ||
          lease.leaseGeneration !== msg.leaseGeneration
        ) {
          releaseCodexTurnStart();
          this.send(this.getBoundConnection(lease) ?? conn, {
            type: "codex.rpc.response",
            rpcId: msg.rpcId,
            leaseId: lease.leaseId,
            leaseGeneration: lease.leaseGeneration,
            ok: false,
            error: { code: -32000, message: "Unknown or stale Codex proxy lease" },
          });
          return;
        }
        if (awaitingProxyOutcome(lease)) {
          releaseCodexTurnStart();
          this.send(conn, {
            type: "codex.rpc.response",
            rpcId: msg.rpcId,
            leaseId: lease.leaseId,
            leaseGeneration: lease.leaseGeneration,
            ok: false,
            error: {
              code: -32000,
              message: "TURN_ALREADY_ACTIVE: Waiting for the previous turn to complete",
            },
          });
          return;
        }
        const { prompt, model, threadId } = this.extractCodexTurnStartInfo(msg.params);
        const primaryTid = threadId || lease.codexProxy.primaryProviderThreadId || undefined;
        const acctVerdict = this.checkAccountAuthorizedReadOnly(
          "codex",
          lease.accountId,
          conn.keyId,
        );
        const verdict = !acctVerdict.ok
          ? { allowed: false as const, code: acctVerdict.code, message: acctVerdict.message }
          : this.adminStore.checkQuotaAndEngineAllowed({
              keyId: conn.keyId,
              isStandardKey: conn.keyId !== null,
              clientIp: conn.clientIp,
              isDirectLoopback: conn.isDirectLoopback,
              engine: "codex",
              codexThreadKey: primaryTid ? codexBaselineKey(lease.accountId, primaryTid) : "",
              currentKeyActiveSessions: 0,
              checkConcurrency: false,
            });
        if (!verdict.allowed) {
          releaseCodexTurnStart();
          this.adminStore.safeRecordAudit(
            "quota",
            "turn.quota_denied",
            "warn",
            `${conn.keyName}/${conn.deviceName}`,
            conn.clientIp,
            verdict.message,
          );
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
        try {
          if (lease.activeTurn && !lease.activeTurn.flushed) {
            // P1-10 + P1-02: Store pending overlapping turn tracker on lease so early `turn/started`
            // notifications claim the exact same tracker instead of racing with `forwardRequest()` return!
            startedCodexTurn = this.createTurnTracker(
              lease,
              prompt,
              model,
              undefined,
              undefined,
              primaryTid,
            );
            lease.pendingCodexTurn = startedCodexTurn;
          } else {
            startedCodexTurn = this.startLeaseTurn(
              lease,
              prompt,
              model,
              undefined,
              undefined,
              primaryTid,
            );
          }
          startedCodexTurn.codexSubmission = "preparing";
        } catch (err) {
          releaseCodexTurnStart();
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
        // Register identity before readline dispatches the next notification in the same chunk.
        let registered = false;
        const onResultSync = (result: unknown) => {
          if (registered) return;
          registered = true;
          if (startedCodexTurn) {
            const id = (result as { turn?: { id?: unknown } } | null)?.turn?.id;
            this.codexTurnTracker.resolveStart(
              lease,
              startedCodexTurn,
              "confirmed",
              typeof id === "string" && id ? id : undefined,
            );
          } else if (msg.method === "thread/fork") {
            this.registerForkedCodexThread(lease, result);
          } else if (msg.method === "thread/resume") {
            this.registerResumedCodexThread(lease, result, resumedThreadIdForRollback);
            resumedThreadIdForRollback = "";
          } else if (msg.method === "thread/start") {
            this.registerStartedCodexThread(lease, result);
          }
        };
        const onSubmissionSync = (phase: "preparing" | "submitting") => {
          if (startedCodexTurn) this.codexTurnTracker.resolveStart(lease, startedCodexTurn, phase);
        };
        const result =
          startedCodexTurn || ["thread/fork", "thread/resume", "thread/start"].includes(msg.method)
            ? await lease.codexProxy.forwardRequest(msg.method, msg.params, 120_000, {
                onResultSync,
                onSubmissionSync,
              })
            : await lease.codexProxy.forwardRequest(msg.method, msg.params);
        onResultSync(result);
        const targetConn = this.getBoundConnection(lease) ?? conn;
        const okFrame = {
          type: "codex.rpc.response" as const,
          rpcId: msg.rpcId,
          leaseId: lease.leaseId,
          leaseGeneration: lease.leaseGeneration,
        };
        if (
          !this.send(targetConn, { ...okFrame, ok: true, result }) &&
          targetConn.socket.readyState === WebSocket.OPEN
        ) {
          this.send(targetConn, {
            ...okFrame,
            ok: false,
            error: {
              code: -32000,
              message: "RESPONSE_TOO_LARGE: Codex RPC response exceeded wire frame limit",
              data: { code: "RESPONSE_TOO_LARGE" },
            },
          });
        }
      } catch (err: unknown) {
        if (resumedThreadIdForRollback) {
          this.rollbackCodexThreadResume(lease, resumedThreadIdForRollback);
        }
        const unconfirmed = codexOutcomeUnconfirmed(err);
        if (startedCodexTurn && unconfirmed) {
          recoverProxyStart(lease, startedCodexTurn, this.codexTurnTracker, () => {
            void this.destroyLease(lease, "TURN_OUTCOME_UNRECONCILED");
          });
        } else if (startedCodexTurn) {
          this.codexTurnTracker.resolveStart(lease, startedCodexTurn, "not_submitted");
        }
        const errObj =
          err && typeof err === "object" && "message" in err
            ? (err as { code?: number; message: string; data?: unknown })
            : { code: -32000, message: String(err) };
        const targetConn = this.getBoundConnection(lease) ?? conn;
        const errBase = {
          type: "codex.rpc.response" as const,
          rpcId: msg.rpcId,
          leaseId: lease.leaseId,
          leaseGeneration: lease.leaseGeneration,
          ok: false as const,
        };
        const errCode = typeof errObj.code === "number" ? errObj.code : -32000;
        const errData = unconfirmed
          ? { data: { outcomeUnconfirmed: true } }
          : errObj.data !== undefined
            ? { data: errObj.data }
            : {};
        if (
          !this.send(targetConn, {
            ...errBase,
            error: { code: errCode, message: String(errObj.message), ...errData },
          }) &&
          targetConn.socket.readyState === WebSocket.OPEN
        ) {
          this.send(targetConn, {
            ...errBase,
            error: {
              code: errCode,
              message: String(errObj.message).slice(0, 2048),
              ...(unconfirmed ? { data: { outcomeUnconfirmed: true } } : {}),
            },
          });
        }
      } finally {
        releaseCodexTurnStart?.();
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
          ...optionalFields({ result: msg.result, error: msg.error }),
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
      const lease = this.resolveAuthorizedLease(
        conn,
        msg.threadId,
        msg.leaseId,
        msg.leaseGeneration,
      );
      if (!lease || !lease.runner) {
        this.sendControlAck(conn, msg.requestId, false, "LEASE_STALE", "Unknown or stale lease");
        return;
      }
      const acctVerdict = this.checkAccountAuthorizedReadOnly(
        lease.engine,
        lease.accountId,
        conn.keyId,
      );
      const verdict = !acctVerdict.ok
        ? { allowed: false as const, code: acctVerdict.code, message: acctVerdict.message }
        : this.adminStore.checkQuotaAndEngineAllowed({
            keyId: conn.keyId,
            isStandardKey: conn.keyId !== null,
            clientIp: conn.clientIp,
            isDirectLoopback: conn.isDirectLoopback,
            engine: lease.engine,
            ...(lease.engine === "codex"
              ? {
                  codexThreadKey: lease.runner.providerThreadId
                    ? codexBaselineKey(lease.accountId, lease.runner.providerThreadId)
                    : "",
                }
              : {}),
            currentKeyActiveSessions: 0,
            checkConcurrency: false,
          });
      if (!verdict.allowed) {
        this.adminStore.safeRecordAudit(
          "quota",
          "turn.quota_denied",
          "warn",
          `${conn.keyName}/${conn.deviceName}`,
          conn.clientIp,
          verdict.message,
        );
        this.sendControlAck(conn, msg.requestId, false, verdict.code, verdict.message);
        return;
      }
      lease.lastActivityMs = Date.now();
      if (lease.activeTurn && !lease.activeTurn.flushed) {
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "TURN_ALREADY_ACTIVE",
          "Another turn is already in progress",
        );
        return;
      }
      let startedTurn: ActiveTurnTracker;
      try {
        startedTurn = this.startLeaseTurn(
          lease,
          msg.text,
          msg.model ?? "",
          undefined,
          undefined,
          lease.engine === "codex" ? lease.runner.providerThreadId : undefined,
        );
        startedTurn.logicalTurnId = msg.turnId;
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
          ...optionalFields({ model: msg.model, reasoningEffort: msg.reasoningEffort }),
        });
        this.sendControlAck(conn, msg.requestId, true);
      } catch (err: unknown) {
        const uncertain =
          startedTurn.codexSubmission === "unconfirmed" ||
          (lease.engine === "codex" && codexOutcomeUnconfirmed(err));
        if (lease.activeTurn === startedTurn && uncertain && !hasCodexWork(startedTurn)) {
          startedTurn.codexSubmission = "unconfirmed";
          startedTurn.codexStartRecovery ??= new CodexStartRecovery(() => {
            if (
              !lease.destroyed &&
              lease.activeTurn === startedTurn &&
              !startedTurn.flushed &&
              !hasCodexWork(startedTurn)
            ) {
              void this.destroyLease(lease, "TURN_OUTCOME_UNRECONCILED");
            }
          });
        } else if (
          !uncertain &&
          lease.activeTurn === startedTurn &&
          startedTurn.totalTokens === 0
        ) {
          if (startedTurn.billableTurnId) {
            this.adminStore.cancelBillableTurn(startedTurn.billableTurnId);
          }
          delete lease.activeTurn;
        }
        this.sendControlAck(
          conn,
          msg.requestId,
          false,
          "TURN_START_FAILED",
          err instanceof Error ? err.message : String(err),
          uncertain
            ? { outcomeUnconfirmed: true }
            : err instanceof Error && "diagnostics" in err
              ? { diagnostics: err.diagnostics }
              : undefined,
        );
      }
      return;
    }

    if (msg.type === "turn.steer") {
      const lease = this.resolveAuthorizedLease(
        conn,
        msg.threadId,
        msg.leaseId,
        msg.leaseGeneration,
      );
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
      const lease = this.resolveAuthorizedLease(
        conn,
        msg.threadId,
        msg.leaseId,
        msg.leaseGeneration,
      );
      if (!lease || !lease.runner) {
        this.sendControlAck(conn, msg.requestId, false, "LEASE_STALE", "Unknown or stale lease");
        return;
      }
      lease.lastActivityMs = Date.now();
      try {
        await lease.runner.interruptTurn(
          optionalFields({
            turnId: msg.turnId,
            subagentThreadId: msg.subagentThreadId,
          }),
        );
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
      const lease = this.resolveAuthorizedLease(
        conn,
        msg.threadId,
        msg.leaseId,
        msg.leaseGeneration,
      );
      if (!lease || !lease.runner) return;
      lease.lastActivityMs = Date.now();
      await lease.runner.respondApproval({
        approvalId: msg.approvalId,
        decision: msg.decision,
      });
      return;
    }

    if (msg.type === "thread.close") {
      await this.closeLeaseAndAck(conn, msg);
      return;
    }
  }

  private async closeLeaseAndAck(
    conn: ClientConnection,
    msg: { requestId: string; threadId: string; leaseId: string; leaseGeneration: number },
    expectedMode?: ActiveLease["mode"],
  ): Promise<void> {
    const lease = this.resolveAuthorizedLease(conn, msg.threadId, msg.leaseId, msg.leaseGeneration);
    const closedRes =
      lease && (!expectedMode || lease.mode === expectedMode)
        ? await this.destroyLease(lease)
        : await this.sessionLifecycle.awaitLeaseCloseStatus(
            conn.deviceId,
            msg.threadId,
            msg.leaseId,
          );
    if (!closedRes.closed) {
      this.sendControlAck(
        conn,
        msg.requestId,
        false,
        "LEASE_CLOSE_INCOMPLETE",
        closedRes.error ?? "Process did not exit cleanly",
      );
      return;
    }
    this.sendControlAck(conn, msg.requestId, true);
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
    proxy = false,
  ): boolean {
    // P1-04: Never reserve a new runner slot or spawn a new process once Host stop() has begun!
    if (this.stopping) {
      this.sendControlAck(
        conn,
        requestId,
        false,
        "HOST_STOPPING",
        "Remote Workspace Host is shutting down",
      );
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
        policy.code === "ENGINE_DISABLED" || policy.code === "ENGINE_FORBIDDEN"
          ? "engine"
          : "quota",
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
    if (proxy && !this.terminalReplay.canAdmit(totalActiveAndReserved)) {
      this.sendControlAck(
        conn,
        requestId,
        false,
        "HOST_CAPACITY_REACHED",
        "Proxy replay capacity reached",
      );
      return false;
    }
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
      this.reservedRunnersByKey.set(
        conn.keyId,
        (this.reservedRunnersByKey.get(conn.keyId) ?? 0) + 1,
      );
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
      return {
        ok: false,
        code: "HOST_STOPPING",
        message: "Remote host is shutting down",
        stillConnected: false,
      };
    }
    const liveConn = this.connectionsByDevice.get(conn.deviceId);
    const stillConnected = Boolean(liveConn && liveConn.connectionId === conn.connectionId);
    if (!stillConnected) {
      return {
        ok: false,
        code: "CLIENT_DISCONNECTED",
        message: "Client disconnected during startup",
        stillConnected: false,
      };
    }
    if (
      lockKey !== undefined &&
      ticket !== undefined &&
      this.latestOpenTicket.get(lockKey) !== ticket
    ) {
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

  private isLeaseBusy(lease: ActiveLease): boolean {
    if (lease.destroyed) return false;
    if (lease.activeTurn && !lease.activeTurn.flushed) return true;
    if (lease.pendingCodexTurn && !lease.pendingCodexTurn.flushed) return true;
    if (lease.agyActiveTurnsBySession) {
      for (const t of lease.agyActiveTurnsBySession.values()) {
        if (!t.flushed) return true;
      }
    }
    if (lease.codexProxy && lease.codexProxy.pendingServerRequestCount > 0) return true;
    if (lease.mcpTaskStore?.hasWorkingOrReservedTasks()) return true;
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

  private sendControlAck(
    conn: ClientConnection,
    requestId: string,
    ok: boolean,
    errorCode?: string,
    errorMessage?: string,
    data?: Record<string, unknown>,
  ): void {
    const ack: ControlAck = {
      type: "control.ack",
      requestId,
      ok,
      ...(errorCode ? { errorCode } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      ...(data ? { data } : {}),
    };
    this.send(conn, ack);
  }

  private async readBoundedJson(
    req: http.IncomingMessage,
    maxBytes: number,
  ): Promise<Record<string, unknown>> {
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

  // --- Thin delegates to extracted collaborator modules ---

  private handleClientSyncHttpInner(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    parsedUrl: URL,
  ): Promise<void> {
    return this.workspaceBridge.handleClientSyncHttpInner(req, res, pathname, parsedUrl);
  }

  private createTurnTracker(
    lease: ActiveLease,
    prompt: string,
    model = "",
    agyPromptRpcId?: string | number,
    agySessionId?: string,
    primaryThreadId?: string,
    requireInflightMarker = true,
  ): ActiveTurnTracker {
    return this.turnAccounting.createTurnTracker(
      lease,
      prompt,
      model,
      agyPromptRpcId,
      agySessionId,
      primaryThreadId,
      requireInflightMarker,
    );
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
    return this.turnAccounting.startLeaseTurn(
      lease,
      prompt,
      model,
      agyPromptRpcId,
      agySessionId,
      primaryThreadId,
      requireInflightMarker,
    );
  }

  private beginTurnRpc(turn: ActiveTurnTracker | undefined, rpcKey: string, startMs: number): void {
    this.turnAccounting.beginTurnRpc(turn, rpcKey, startMs);
  }

  private endTurnRpc(turn: ActiveTurnTracker | undefined, rpcKey: string): void {
    this.turnAccounting.endTurnRpc(turn, rpcKey);
  }

  private recordTurnRpcMetrics(
    turn: ActiveTurnTracker | undefined,
    rpcStartMs: number,
    rpcEndMs: number,
    clientExecMs: number | null,
    transportMs: number | null,
    payloadBytes: number,
  ): void {
    this.turnAccounting.recordTurnRpcMetrics(
      turn,
      rpcStartMs,
      rpcEndMs,
      clientExecMs,
      transportMs,
      payloadBytes,
    );
  }

  private recordTurnTool(lease: ActiveLease, toolName: string): void {
    this.turnAccounting.recordTurnTool(lease, toolName);
  }

  private setLeaseItemText(lease: ActiveLease, itemId: string, text: string): void {
    this.turnAccounting.setLeaseItemText(lease, itemId, text);
  }

  private appendLeaseResponse(lease: ActiveLease, chunk: string, itemId?: string): void {
    this.turnAccounting.appendLeaseResponse(lease, chunk, itemId);
  }

  private flushLeaseTurn(
    lease: ActiveLease,
    status: "ok" | "error" | "interrupted" = "ok",
    override?: TurnSettlement,
    explicitTurn?: ActiveTurnTracker,
  ): void {
    this.turnAccounting.flushLeaseTurn(lease, status, override, explicitTurn);
  }

  private observeClaudeStdoutLine(lease: ActiveLease, line: string): void {
    this.turnAccounting.observeClaudeStdoutLine(lease, line);
  }

  private observeAgyStdinModelRequest(lease: ActiveLease, line: string): string {
    return this.turnAccounting.observeAgyStdinModelRequest(lease, line);
  }

  private inspectAgyStdinPrompt(
    line: string,
  ): { prompt: string; model: string; rpcId?: string | number; sessionId?: string } | null {
    return this.turnAccounting.inspectAgyStdinPrompt(line);
  }

  private observeAgyStdoutLine(lease: ActiveLease, line: string): string | null {
    return this.turnAccounting.observeAgyStdoutLine(lease, line);
  }

  private observeRunnerEvent(lease: ActiveLease, event: AgentEventPayload): void {
    this.turnAccounting.observeRunnerEvent(lease, event);
  }

  private readCurrentCodexThreadBaseline(
    lease: ActiveLease,
    threadId?: string,
  ): CodexCumulativeSnapshot {
    return this.codexTurnTracker.readCurrentCodexThreadBaseline(lease, threadId);
  }

  private beginCodexThreadResume(lease: ActiveLease, threadId: string): void {
    this.codexTurnTracker.beginCodexThreadResume(lease, threadId);
  }

  private rollbackCodexThreadResume(lease: ActiveLease, threadId: string): void {
    this.codexTurnTracker.rollbackCodexThreadResume(lease, threadId);
  }

  private registerForkedCodexThread(lease: ActiveLease, result: unknown): void {
    this.codexTurnTracker.registerForkedCodexThread(lease, result);
  }

  private registerResumedCodexThread(
    lease: ActiveLease,
    result: unknown,
    fallbackThreadId?: string,
  ): void {
    this.codexTurnTracker.registerResumedCodexThread(lease, result, fallbackThreadId);
  }

  private registerStartedCodexThread(lease: ActiveLease, result: unknown): void {
    this.codexTurnTracker.registerStartedCodexThread(lease, result);
  }

  private initCodexTurnCumulativeBounds(lease: ActiveLease, turn: ActiveTurnTracker): void {
    this.codexTurnTracker.initCodexTurnCumulativeBounds(lease, turn);
  }

  private extractCodexTurnStartInfo(params: unknown): {
    prompt: string;
    model: string;
    threadId: string;
  } {
    return this.codexTurnTracker.extractCodexTurnStartInfo(params);
  }

  private observeCodexNotification(
    lease: ActiveLease,
    method: string,
    params: unknown,
    opts?: { suppressContextUpdate?: boolean },
  ): void {
    this.codexTurnTracker.observeCodexNotification(lease, method, params, opts);
  }

  private handleCodexProxyOpenInner(
    conn: ClientConnection,
    msg: CodexProxyOpenRequest,
    lockKey?: string,
    ticket?: number,
  ): Promise<void> {
    return this.sessionLifecycle.handleCodexProxyOpenInner(conn, msg, lockKey, ticket);
  }

  private handleClaudeProxyOpenSerialized(
    conn: ClientConnection,
    msg: ClaudeProxyOpenRequest,
  ): Promise<void> {
    return this.sessionLifecycle.handleClaudeProxyOpenSerialized(conn, msg);
  }

  private handleAgyProxyOpenSerialized(
    conn: ClientConnection,
    msg: AgyProxyOpenRequest,
  ): Promise<void> {
    return this.sessionLifecycle.handleAgyProxyOpenSerialized(conn, msg);
  }

  private handleThreadOpenInner(
    conn: ClientConnection,
    msg: ThreadOpenRequest,
    lockKey?: string,
    ticket?: number,
  ): Promise<void> {
    return this.sessionLifecycle.handleThreadOpenInner(conn, msg, lockKey, ticket);
  }

  private hasLeakedClosingForThread(deviceId: string, threadId: string): boolean {
    return this.sessionLifecycle.hasLeakedClosingForThread(deviceId, threadId);
  }

  private trackLeakedClosingRunner(
    ...args: Parameters<HostSessionLifecycle["trackLeakedClosingRunner"]>
  ): void {
    this.sessionLifecycle.trackLeakedClosingRunner(...args);
  }

  private destroyLease(
    lease: ActiveLease,
    notifyReason?: string,
  ): Promise<{ closed: boolean; error?: string }> {
    return this.sessionLifecycle.destroyLease(lease, notifyReason);
  }

  private handleInternalHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    return this.workspaceBridge.handleInternalHttp(req, res);
  }

  private resolveHookBridgeScriptPath(): string | undefined {
    return this.workspaceBridge.resolveHookBridgeScriptPath();
  }

  private abortMediaOpsForScope(
    scope: { leaseId?: string; opId?: string; conn?: ClientConnection },
    reason: string,
    errorCode?: WorkspaceRpcResponse["errorCode"],
  ): void {
    this.workspaceBridge.abortMediaOpsForScope(scope, reason, errorCode);
  }
}
