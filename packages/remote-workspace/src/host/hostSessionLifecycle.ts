import { optionalFields } from "../optionalFields.ts";
import * as crypto from "node:crypto";
import type { Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import * as fs from "node:fs";
import * as path from "node:path";
import { HostProxyDelivery, type DeliveryHost } from "./hostProxyDelivery.ts";
import { SequenceReplayBuffer } from "../protocol/codec.ts";
import {
  normalizeCodexAutoCompactWindow,
  type AgentEngineKind,
  type AgentEventPayload,
  type AgyProxyOpenRequest,
  type ClaudeProxyOpenRequest,
  type CodexProxyOpenRequest,
  type HostEventMessage,
  type LeaseResumeCursor,
  type LeaseResumeOutcome,
  type SessionPurpose,
  type ThreadOpenRequest,
  type WorkspaceRpcResponse,
} from "../protocol/types.ts";
import {
  bumpAccountAuthEpoch,
  type CodexAuthWriteback,
  isAccountLoginActive,
  releaseAccountLogin,
  resolvePrimaryWorkspaceKey,
  tryAcquireAccountLogin,
} from "./accountAuthSync.ts";
import type { AdminStore } from "./adminStore.ts";
import type { RunnerSlots } from "./runnerSlots.ts";
import { AgyProxySession } from "./agyProxySession.ts";
import { ClaudeProxySession, normalizeClaudeAutoCompactWindow } from "./claudeProxySession.ts";
import { claudeResumeId } from "./claudeUsageTracking.ts";
import { ClaudeCodeRunner } from "./claudeRunner.ts";
import { CodexProxySession } from "./codexProxySession.ts";
import { CodexAppServerRunner, type AgentRunner } from "./codexRunner.ts";
import type { EgressGuard } from "./egressGuard.ts";
import type { EngineLoginManager } from "./engineLoginManager.ts";
import { sanitizeLocalHookDescriptors, sanitizeLocalSkills } from "./hookMaterializer.ts";
import { LeaseFileActivityTracker } from "./postCompactRehydrate.ts";
import { collectPostCompactContext } from "./collectPostCompactContext.ts";
import type { TurnSettlement } from "./turnState.ts";
import { sanitizeAllowedMcpBridgeRoutes } from "./sharedCatalogMaterializer.ts";
import {
  buildUnconfirmedSideEffectMessage,
  type ActiveLease,
  type ActiveTurnTracker,
  type ClientConnection,
  type LeakedClosingRunnerEntry,
  type RemoteWorkspaceHostOptions,
} from "./serverTypes.ts";

export interface HostSessionLifecycleHost extends DeliveryHost {
  readonly hostId: string;
  readonly adminStore: AdminStore;
  readonly loginManager: EngineLoginManager;
  readonly opts: RemoteWorkspaceHostOptions;
  readonly callbackPort: number;
  readonly egressGuard: EgressGuard | undefined;
  readonly leasesByDevice: Map<string, Map<string, ActiveLease>>;
  readonly openingLocks: Map<string, Promise<void>>;
  readonly closingLeasesByThread: Map<string, Promise<unknown>>;
  readonly latestOpenTicket: Map<string, number>;
  openTicketCounter: number;
  readonly runnerSlots: RunnerSlots;
  readonly leakedClosingRunners: Map<string, LeakedClosingRunnerEntry>;
  readonly stopping: boolean;
  readonly egressGeneration: number;
  getDeviceLeaseMap(deviceId: string): Map<string, ActiveLease>;
  sendControlAck(
    conn: ClientConnection,
    requestId: string,
    ok: boolean,
    errorCode?: string,
    errorMessage?: string,
    data?: Record<string, unknown>,
  ): void;
  resolveAuthorizedAccount(
    engine: AgentEngineKind,
    requestedAccountId: string | undefined,
    keyId: string | null,
  ):
    | { ok: true; accountId: string; authDir: string | undefined }
    | { ok: false; code: string; message: string };
  getClaudeAccountEmail(accountId: string, authDir: string | undefined): string | undefined;
  recordLiveClaudeRateLimit(
    accountId: string,
    authDir: string,
    info: Record<string, unknown>,
  ): void;
  ensureFreshAccountAuthBeforeLease(
    engine: AgentEngineKind,
    accountId: string,
    authDir: string | undefined,
  ): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
  prepareWorkspaceRootForOpen(input: {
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
  }>;
  tryReserveRunnerSlot(
    conn: ClientConnection,
    requestId: string,
    leaseId: string,
    engine: AgentEngineKind,
    proxy?: boolean,
  ): boolean;
  validateOpenCommit(
    conn: ClientConnection,
    engine: AgentEngineKind,
    accountId: string,
    snapEgressGen: number,
    lockKey?: string,
    ticket?: number,
  ): { ok: true } | { ok: false; code: string; message: string; stillConnected: boolean };
  releaseWorkspaceDir(resolvedDir: string | null | undefined): void;
  recoverInterruptedStart(lease: ActiveLease): void;
  resolveHookBridgeScriptPath(): string | undefined;
  abortMediaOpsForScope(
    scope: { leaseId?: string; opId?: string; conn?: ClientConnection },
    reason: string,
    errorCode?: WorkspaceRpcResponse["errorCode"],
  ): void;
  flushLeaseTurn(
    lease: ActiveLease,
    status?: "ok" | "error" | "interrupted",
    override?: TurnSettlement,
    explicitTurn?: ActiveTurnTracker,
  ): void;
  observeRunnerEvent(lease: ActiveLease, event: AgentEventPayload): void;
}

export class HostSessionLifecycle {
  private readonly host: HostSessionLifecycleHost;
  private readonly closingByLeaseId = new Map<
    string,
    {
      deviceId: string;
      threadId: string;
      workspaceId: string;
      promise: Promise<{ closed: boolean; error?: string }>;
    }
  >();
  private readonly httpTasks = new Set<Promise<void>>();
  private readonly preconnections = new Set<Socket>();
  private readonly retries = new WeakMap<LeakedClosingRunnerEntry, Promise<void>>();
  private shutdown?: Promise<void>;

  constructor(host: HostSessionLifecycleHost) {
    this.host = host;
  }

  private authAudit(leaseId: string, accountId: string) {
    return (result: CodexAuthWriteback) =>
      this.host.adminStore.safeRecordAudit(
        "engine",
        `codex.auth_writeback.${result.status}`,
        result.status === "failed" || result.status === "conflict" ? "warn" : "info",
        "system",
        "127.0.0.1",
        JSON.stringify({ leaseId, accountId, ...result }),
      );
  }

  trackConnections(server: Server): void {
    server.on("connection", (socket) => {
      if (this.host.stopping) {
        socket.destroy();
        return;
      }
      socket.setNoDelay(true);
      // A client may open a replacement TCP connection after cancelling SSE
      // without ever issuing a request on it. Retire it on first input or close.
      this.preconnections.add(socket);
      const retire = () => {
        this.preconnections.delete(socket);
        socket.off("data", retire);
        socket.off("close", retire);
      };
      socket.once("data", retire);
      socket.once("close", retire);
    });
  }

  handleHttp(res: ServerResponse, handle: () => Promise<void>): void {
    if (this.host.stopping) {
      res.writeHead(503, { connection: "close" });
      res.end();
      return;
    }
    // A socket can disappear long before an upload handler's finally block finishes.
    const task = Promise.resolve()
      .then(handle)
      .catch((error: unknown) => {
        console.error("HTTP handler failed", error);
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        if (!res.writableEnded)
          res.end(JSON.stringify({ ok: false, error: "Internal Server Error" }));
      })
      .finally(() => this.httpTasks.delete(task));
    this.httpTasks.add(task);
  }

  async stop(servers: Server[], cleanup: () => Promise<void>, graceMs = 30_000): Promise<void> {
    if (!this.shutdown) {
      // close() may wait for upgraded sockets. Drain handlers before disposing their
      // dependencies, but let cleanup close the WebSockets before awaiting close().
      const closed = servers.map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.close((error) => {
              if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING")
                reject(error);
              else resolve();
            });
            server.closeIdleConnections();
          }),
      );
      for (const socket of this.preconnections) socket.destroy();
      const drained = Promise.all(this.httpTasks).then(() => {
        for (const server of servers) server.closeIdleConnections();
        return cleanup();
      });
      this.shutdown = Promise.all([...closed, drained]).then(() => undefined);
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const pending = `HTTP=${this.httpTasks.size}, closing=${this.closingByLeaseId.size}, leaked=${this.host.leakedClosingRunners.size}`;
        const error = new Error(`Host shutdown incomplete after ${graceMs}ms (${pending})`);
        console.error(error.message);
        reject(error);
        for (const server of servers) server.closeAllConnections();
      }, graceMs);
    });
    try {
      await Promise.race([this.shutdown, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  resumeClosing(deviceId: string, cursor: LeaseResumeCursor): LeaseResumeOutcome | undefined {
    const closing = this.closingByLeaseId.get(cursor.leaseId);
    const entry = closing ?? this.host.leakedClosingRunners.get(cursor.leaseId);
    if (
      !entry ||
      entry.deviceId !== deviceId ||
      entry.threadId !== cursor.threadId ||
      ("workspaceId" in entry && entry.workspaceId !== cursor.workspaceId)
    )
      return;
    // "active" is the wire status that tells resumeControls to retransmit close.
    // No transport or replay buffer is rebound to this closing process.
    return {
      threadId: cursor.threadId,
      leaseId: cursor.leaseId,
      leaseGeneration: cursor.leaseGeneration,
      status: "active",
      reason: closing ? "LEASE_CLOSING" : "LEASE_CLOSE_INCOMPLETE",
      replayedCount: 0,
    };
  }

  async awaitLeaseCloseStatus(
    deviceId: string,
    threadId: string,
    leaseId: string,
  ): Promise<{ closed: boolean; error?: string }> {
    const inFlight = this.closingByLeaseId.get(leaseId);
    if (inFlight && inFlight.deviceId === deviceId && inFlight.threadId === threadId) {
      return await inFlight.promise;
    }
    const leaked = this.host.leakedClosingRunners.get(leaseId);
    if (leaked && leaked.deviceId === deviceId && leaked.threadId === threadId) {
      return {
        closed: false,
        error: "Previous process for this lease is still terminating",
      };
    }
    return { closed: true };
  }

  async handleCodexProxyOpenInner(
    conn: ClientConnection,
    msg: CodexProxyOpenRequest,
    lockKey?: string,
    ticket?: number,
  ): Promise<void> {
    // P1-04: Validate account authorization & wait for any prior destroyLease BEFORE touching healthy state!
    const acct = this.host.resolveAuthorizedAccount("codex", msg.accountId, conn.keyId);
    if (!acct.ok) {
      this.host.sendControlAck(conn, msg.requestId, false, acct.code, acct.message);
      return;
    }
    if (lockKey && this.host.closingLeasesByThread.has(lockKey)) {
      await this.host.closingLeasesByThread.get(lockKey);
    }
    if (this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
      this.host.sendControlAck(
        conn,
        msg.requestId,
        false,
        "THREAD_CLOSING",
        "Previous process for this thread is still terminating; please retry shortly.",
      );
      return;
    }
    const prePolicy = this.host.adminStore.checkQuotaAndEngineAllowed({
      keyId: conn.keyId,
      isStandardKey: conn.keyId !== null,
      clientIp: conn.clientIp,
      isDirectLoopback: conn.isDirectLoopback,
      engine: "codex",
      currentKeyActiveSessions: 0,
      checkConcurrency: false,
    });
    if (!prePolicy.allowed) {
      this.host.sendControlAck(conn, msg.requestId, false, prePolicy.code, prePolicy.message);
      return;
    }

    const existing = this.host.leasesByDevice.get(conn.deviceId)?.get(msg.threadId);
    if (existing) {
      if (existing.activeTurn) existing.activeTurn.endReason = "superseded";
      const closedRes = await this.destroyLease(existing);
      if (!closedRes.closed || this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
        this.host.sendControlAck(
          conn,
          msg.requestId,
          false,
          "THREAD_CLOSING",
          "Previous process for this thread did not exit yet; please retry shortly.",
        );
        return;
      }
    }

    const snapEgressGen = this.host.egressGeneration;

    const leaseId = `lease_${crypto.randomBytes(10).toString("hex")}`;
    const callbackSecret = crypto.randomBytes(24).toString("hex");
    const callbackUrl = `http://127.0.0.1:${this.host.callbackPort}/rpc`;
    const replayBuffer = new SequenceReplayBuffer<HostEventMessage>(16, 64 * 1024);
    const delivery = new HostProxyDelivery(this.host, leaseId, (lease, flushStatus) => {
      void this.destroyLease(lease, undefined, flushStatus);
    });

    const codexPurpose: SessionPurpose = msg.purpose ?? "chat";
    const t3McpBaseUrl = `http://127.0.0.1:${this.host.callbackPort}/t3-mcp/${encodeURIComponent(leaseId)}`;
    const allowLocalMcp =
      codexPurpose === "chat" && this.host.adminStore.isLocalMcpBridgeAllowed(conn.keyId);
    const codexMcpRoutes =
      codexPurpose === "chat"
        ? sanitizeAllowedMcpBridgeRoutes(msg.t3McpBridgeRoutes, allowLocalMcp)
        : [];
    const codexRouteAccess = new Set(["t3-code", "t3-code-direct", ...codexMcpRoutes]);
    const codexSharedSkills =
      codexPurpose === "chat"
        ? this.host.adminStore.getEffectiveSharedSkills("codex", conn.keyId)
        : [];
    const codexSharedMcps =
      codexPurpose === "chat"
        ? this.host.adminStore.getEffectiveSharedMcps("codex", conn.keyId, this.host.callbackPort)
        : [];
    let proxy: CodexProxySession | null = null;
    let retainedWorkspaceDir: string | null = null;
    if (!this.host.tryReserveRunnerSlot(conn, msg.requestId, leaseId, "codex", true)) return;
    try {
      const wsPrep = await this.host.prepareWorkspaceRootForOpen({
        engine: "codex",
        accountId: acct.accountId,
        deviceId: conn.deviceId,
        workspaceKey: resolvePrimaryWorkspaceKey(msg.roots),
        threadId: msg.threadId,
        allowPersistence: codexPurpose === "chat",
        purpose: codexPurpose,
      });
      retainedWorkspaceDir = wsPrep.retainedWorkspaceDir;
      if (this.host.stopping) {
        const wsDir = retainedWorkspaceDir;
        retainedWorkspaceDir = null;
        this.host.releaseWorkspaceDir(wsDir);
        this.host.sendControlAck(
          conn,
          msg.requestId,
          false,
          "HOST_STOPPING",
          "Remote Workspace Host is shutting down",
        );
        return;
      }
      const codexPre = await this.host.ensureFreshAccountAuthBeforeLease(
        "codex",
        acct.accountId,
        acct.authDir ?? this.host.opts.codexAuthSourceDir,
      );
      if (!codexPre.ok) {
        const wsDir = retainedWorkspaceDir;
        retainedWorkspaceDir = null;
        this.host.releaseWorkspaceDir(wsDir);
        this.host.sendControlAck(conn, msg.requestId, false, codexPre.code, codexPre.message);
        return;
      }
      const postPreCodex = this.host.validateOpenCommit(
        conn,
        "codex",
        acct.accountId,
        snapEgressGen,
        lockKey,
        ticket,
      );
      if (!postPreCodex.ok) {
        const wsDir = retainedWorkspaceDir;
        retainedWorkspaceDir = null;
        this.host.releaseWorkspaceDir(wsDir);
        this.host.sendControlAck(
          conn,
          msg.requestId,
          false,
          postPreCodex.code,
          postPreCodex.message,
        );
        return;
      }
      const codexAutoCompactWindow = normalizeCodexAutoCompactWindow(msg.autoCompactWindow);
      proxy = new CodexProxySession({
        hostId: this.host.hostId,
        leaseId,
        deviceId: conn.deviceId,
        threadId: msg.threadId,
        accountId: acct.accountId,
        workspaceRootDir: wsPrep.workspaceRootDir,
        persistNativeSessionHistory: wsPrep.persistNativeHistory,
        purpose: codexPurpose,
        ...optionalFields({ allowWorkspaceTools: msg.allowWorkspaceTools }),
        ...(codexAutoCompactWindow !== undefined
          ? { autoCompactWindow: codexAutoCompactWindow }
          : {}),
        allowDirectEgress: Boolean(this.host.opts.allowDirectEgress) && !this.host.egressGuard,
        runtimeMode: msg.runtimeMode,
        ...optionalFields({ filesystemScope: msg.filesystemScope }),
        clientCaps: conn.capabilities,
        roots: msg.roots,
        ...optionalFields({ projectInstructions: msg.projectInstructions }),
        callbackUrl,
        callbackSecret,
        t3McpBaseUrl,
        t3McpBridgeRoutes: codexMcpRoutes,
        ...optionalFields({ t3McpTimeouts: msg.t3McpTimeouts }),
        isBridgeRouteActive: (route) => codexRouteAccess.has(route),
        sharedSkills: codexSharedSkills,
        sharedMcps: codexSharedMcps,
        ...(codexPurpose === "chat" && msg.localSkills?.length
          ? { localSkills: sanitizeLocalSkills(msg.localSkills) }
          : {}),
        ...(codexPurpose === "chat" &&
        conn.capabilities.supportsHookBridge === true &&
        msg.localHooks?.length &&
        this.host.resolveHookBridgeScriptPath()
          ? {
              localHooks: sanitizeLocalHookDescriptors(msg.localHooks),
              hookBridgeScriptPath: this.host.resolveHookBridgeScriptPath()!,
              hookUrl: callbackUrl.replace(/\/rpc$/, "/hook"),
            }
          : {}),
        mcpBridgeScriptPath: this.host.opts.mcpBridgeScriptPath,
        codexAuthSourceDir: acct.authDir ?? this.host.opts.codexAuthSourceDir,
        ...optionalFields({
          codexExecutable: this.host.opts.codexExecutable,
          codexAgentsMdFile: this.host.opts.codexAgentsMdFile,
          egressGuard: this.host.egressGuard,
        }),
        serverRequestTimeoutMs: this.host.opts.disconnectGraceMs ?? 180_000,
        ...(codexPurpose === "chat"
          ? {
              readPostCompactContext: async (signal: AbortSignal) => {
                const current = this.host.leasesById.get(leaseId);
                if (!current || current.destroyed || current.codexProxy !== proxy) return;
                return collectPostCompactContext(this.host, current, signal);
              },
            }
          : {}),
        onAuthWriteback: this.authAudit(leaseId, acct.accountId),
        onNotification: (method, params) =>
          delivery.emit({ type: "codex.rpc.notify", method, params }),
        onServerRequest: (serverRequestId, method, params) =>
          delivery.emit({ type: "codex.rpc.server_request", serverRequestId, method, params }),
        onTerminated: (code, reason) =>
          delivery.emit({ type: "codex.rpc.terminated", code, reason }),
      });
      await proxy.start();
      delivery.checkOpening();

      // Re-verify connection, open ticket, egress generation & LIVE policy BEFORE committing lease (Fixes P0-12, P0-01, P0-R2-02, P1-R2-10, P0-02!)
      const commitCheck = this.host.validateOpenCommit(
        conn,
        "codex",
        acct.accountId,
        snapEgressGen,
        lockKey,
        ticket,
      );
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
          {
            close: () => proxy!.close(),
            isExited: () => proxy!.isExited(),
          } as unknown as AgentRunner,
          () => this.host.releaseWorkspaceDir(wsDir),
        );
        if (commitCheck.stillConnected) {
          this.host.sendControlAck(
            conn,
            msg.requestId,
            false,
            commitCheck.code,
            commitCheck.message,
          );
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
        stableWorkspaceKey: resolvePrimaryWorkspaceKey(msg.roots),
        callbackSecret,
        roots: msg.roots,
        workCwd: proxy.sandboxEmptyCwd,
        ...(codexPurpose === "chat" &&
        conn.capabilities.supportsHookBridge === true &&
        msg.localHooks?.length &&
        this.host.resolveHookBridgeScriptPath()
          ? {
              registeredHookIds: new Set(
                sanitizeLocalHookDescriptors(msg.localHooks).map((h) => h.hookId),
              ),
            }
          : {}),
        codexProxy: proxy,
        runtimeMode: msg.runtimeMode,
        ...(codexPurpose === "chat" ? { fileActivityTracker: new LeaseFileActivityTracker() } : {}),
        replayBuffer,
        proxyReplayBuffer: delivery.buffer,
        lastActivityMs: Date.now(),
        destroyed: false,
        retainedWorkspaceDir,
        allowedMcpBridgeRoutes: codexRouteAccess,
      };
      retainedWorkspaceDir = null;
      this.host.getDeviceLeaseMap(conn.deviceId).set(msg.threadId, lease);
      this.host.leasesById.set(leaseId, lease);

      this.host.send(conn, {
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
      delivery.activate(lease);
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
          {
            close: () => proxy!.close(),
            isExited: () => proxy!.isExited(),
          } as unknown as AgentRunner,
          () => this.host.releaseWorkspaceDir(wsDir),
        );
      } else {
        this.host.releaseWorkspaceDir(wsDir);
      }
      this.host.sendControlAck(
        conn,
        msg.requestId,
        false,
        "CODEX_PROXY_OPEN_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      this.host.runnerSlots.finishOpening(leaseId);
    }
  }

  async handleClaudeProxyOpenSerialized(
    conn: ClientConnection,
    msg: ClaudeProxyOpenRequest,
  ): Promise<void> {
    const lockKey = JSON.stringify([conn.deviceId, msg.threadId]);
    const ticket = ++this.host.openTicketCounter;
    this.host.latestOpenTicket.set(lockKey, ticket);
    const prev = this.host.openingLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => next);
    this.host.openingLocks.set(lockKey, chained);
    await prev;
    try {
      if (this.host.latestOpenTicket.get(lockKey) !== ticket) {
        this.host.sendControlAck(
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
      if (this.host.openingLocks.get(lockKey) === chained) {
        this.host.openingLocks.delete(lockKey);
        this.host.latestOpenTicket.delete(lockKey);
      }
    }
  }

  async handleClaudeProxyOpenInner(
    conn: ClientConnection,
    msg: ClaudeProxyOpenRequest,
    lockKey?: string,
    ticket?: number,
  ): Promise<void> {
    // P1-04: Validate account authorization & wait for any prior destroyLease BEFORE touching healthy state!
    const acct = this.host.resolveAuthorizedAccount("claude", msg.accountId, conn.keyId);
    if (!acct.ok) {
      this.host.sendControlAck(conn, msg.requestId, false, acct.code, acct.message);
      return;
    }
    if (lockKey && this.host.closingLeasesByThread.has(lockKey)) {
      await this.host.closingLeasesByThread.get(lockKey);
    }
    if (this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
      this.host.sendControlAck(
        conn,
        msg.requestId,
        false,
        "THREAD_CLOSING",
        "Previous process for this thread is still terminating; please retry shortly.",
      );
      return;
    }
    const prePolicy = this.host.adminStore.checkQuotaAndEngineAllowed({
      keyId: conn.keyId,
      isStandardKey: conn.keyId !== null,
      clientIp: conn.clientIp,
      isDirectLoopback: conn.isDirectLoopback,
      engine: "claude",
      currentKeyActiveSessions: 0,
      checkConcurrency: false,
    });
    if (!prePolicy.allowed) {
      this.host.sendControlAck(conn, msg.requestId, false, prePolicy.code, prePolicy.message);
      return;
    }

    const existing = this.host.leasesByDevice.get(conn.deviceId)?.get(msg.threadId);
    if (existing) {
      if (existing.activeTurn) existing.activeTurn.endReason = "superseded";
      const closedRes = await this.destroyLease(existing);
      if (!closedRes.closed || this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
        this.host.sendControlAck(
          conn,
          msg.requestId,
          false,
          "THREAD_CLOSING",
          "Previous process for this thread did not exit yet; please retry shortly.",
        );
        return;
      }
    }

    const snapEgressGen = this.host.egressGeneration;

    const leaseId = `lease_${crypto.randomBytes(10).toString("hex")}`;
    const callbackSecret = crypto.randomBytes(24).toString("hex");
    const callbackUrl = `http://127.0.0.1:${this.host.callbackPort}/rpc`;
    const replayBuffer = new SequenceReplayBuffer<HostEventMessage>(16, 64 * 1024);
    const delivery = new HostProxyDelivery(this.host, leaseId, (lease, flushStatus) => {
      void this.destroyLease(lease, undefined, flushStatus);
    });

    const t3McpBaseUrl = `http://127.0.0.1:${this.host.callbackPort}/t3-mcp/${encodeURIComponent(leaseId)}`;
    const allowLocalMcp = this.host.adminStore.isLocalMcpBridgeAllowed(conn.keyId);
    const claudeMcpRoutes = sanitizeAllowedMcpBridgeRoutes(msg.t3McpBridgeRoutes, allowLocalMcp);
    const claudeSharedSkills = this.host.adminStore.getEffectiveSharedSkills("claude", conn.keyId);
    const claudePurpose: SessionPurpose = msg.purpose ?? "chat";
    const claudeSharedMcps =
      claudePurpose === "chat"
        ? this.host.adminStore.getEffectiveSharedMcps("claude", conn.keyId, this.host.callbackPort)
        : [];
    const stableWorkspaceKey = resolvePrimaryWorkspaceKey(msg.roots);
    let claudeProxy: ClaudeProxySession | null = null;
    let retainedWorkspaceDir: string | null = null;
    if (!this.host.tryReserveRunnerSlot(conn, msg.requestId, leaseId, "claude", true)) return;
    try {
      const wsPrep = await this.host.prepareWorkspaceRootForOpen({
        engine: "claude",
        accountId: acct.accountId,
        deviceId: conn.deviceId,
        workspaceKey: stableWorkspaceKey,
        threadId: msg.threadId,
        allowPersistence: claudePurpose === "chat",
        purpose: claudePurpose,
      });
      retainedWorkspaceDir = wsPrep.retainedWorkspaceDir;
      if (this.host.stopping) {
        const wsDir = retainedWorkspaceDir;
        retainedWorkspaceDir = null;
        this.host.releaseWorkspaceDir(wsDir);
        this.host.sendControlAck(
          conn,
          msg.requestId,
          false,
          "HOST_STOPPING",
          "Remote Workspace Host is shutting down",
        );
        return;
      }
      const claudeAuthSourceDir = acct.authDir ?? this.host.opts.claudeConfigDir;
      const claudePre = await this.host.ensureFreshAccountAuthBeforeLease(
        "claude",
        acct.accountId,
        claudeAuthSourceDir,
      );
      if (!claudePre.ok) {
        const wsDir = retainedWorkspaceDir;
        retainedWorkspaceDir = null;
        this.host.releaseWorkspaceDir(wsDir);
        this.host.sendControlAck(conn, msg.requestId, false, claudePre.code, claudePre.message);
        return;
      }
      const postPreClaude = this.host.validateOpenCommit(
        conn,
        "claude",
        acct.accountId,
        snapEgressGen,
        lockKey,
        ticket,
      );
      if (!postPreClaude.ok) {
        const wsDir = retainedWorkspaceDir;
        retainedWorkspaceDir = null;
        this.host.releaseWorkspaceDir(wsDir);
        this.host.sendControlAck(
          conn,
          msg.requestId,
          false,
          postPreClaude.code,
          postPreClaude.message,
        );
        return;
      }
      const resolvedClaudeHookBridge = this.host.resolveHookBridgeScriptPath();
      const enablePostCompactRehydrate =
        claudePurpose === "chat" && Boolean(resolvedClaudeHookBridge);
      const enableClaudeLocalHooks =
        claudePurpose === "chat" &&
        conn.capabilities.supportsHookBridge === true &&
        Boolean(msg.localHooks?.length) &&
        Boolean(resolvedClaudeHookBridge);
      const accountEmail = this.host.getClaudeAccountEmail(acct.accountId, claudeAuthSourceDir);
      claudeProxy = new ClaudeProxySession({
        hostId: this.host.hostId,
        leaseId,
        deviceId: conn.deviceId,
        threadId: msg.threadId,
        accountId: acct.accountId,
        workspaceRootDir: wsPrep.workspaceRootDir,
        persistNativeSessionHistory: wsPrep.persistNativeHistory,
        purpose: claudePurpose,
        ...optionalFields({ allowWorkspaceTools: msg.allowWorkspaceTools }),
        runtimeMode: msg.runtimeMode,
        ...optionalFields({ filesystemScope: msg.filesystemScope }),
        clientCaps: conn.capabilities,
        roots: msg.roots,
        ...optionalFields({
          projectInstructions: msg.projectInstructions,
          requestedArgs: msg.requestedArgs,
        }),
        ...(msg.autoCompactWindow ? { autoCompactWindow: msg.autoCompactWindow } : {}),
        ...(msg.promptCacheTtl ? { promptCacheTtl: msg.promptCacheTtl } : {}),
        ...(msg.mcpConnectionNonblocking
          ? { mcpConnectionNonblocking: msg.mcpConnectionNonblocking }
          : {}),
        t3McpBridgeRoutes: claudePurpose === "chat" ? claudeMcpRoutes : [],
        ...optionalFields({ t3McpTimeouts: msg.t3McpTimeouts }),
        t3McpBaseUrl,
        sharedSkills: claudePurpose === "chat" ? claudeSharedSkills : [],
        sharedMcps: claudeSharedMcps,
        ...(claudePurpose === "chat" && msg.localSkills?.length
          ? { localSkills: sanitizeLocalSkills(msg.localSkills) }
          : {}),
        ...(enableClaudeLocalHooks
          ? { localHooks: sanitizeLocalHookDescriptors(msg.localHooks) }
          : {}),
        ...(enablePostCompactRehydrate ? { enablePostCompactRehydrate: true } : {}),
        ...((enableClaudeLocalHooks || enablePostCompactRehydrate) && resolvedClaudeHookBridge
          ? {
              hookBridgeScriptPath: resolvedClaudeHookBridge,
              hookUrl: callbackUrl.replace(/\/rpc$/, "/hook"),
            }
          : {}),
        callbackUrl,
        callbackSecret,
        mcpBridgeScriptPath: this.host.opts.mcpBridgeScriptPath,
        ...optionalFields({
          claudeAuthSourceDir,
          claudeExecutable: this.host.opts.claudeExecutable,
          claudeMdFile: this.host.opts.claudeMdFile,
          egressGuard: this.host.egressGuard,
          requiredProxyUrl: this.host.opts.claudeProxyUrl,
          proxyVerified: this.host.opts.claudeProxyVerified,
        }),
        allowDirectEgress: Boolean(this.host.opts.allowDirectEgress),
        onStdoutLine: (line) => delivery.emit({ type: "claude.stdio.out", stream: "stdout", line }),
        onMeterLine: (line) => delivery.meterClaude(line),
        onStderrLine: (line) => delivery.emit({ type: "claude.stdio.out", stream: "stderr", line }),
        onRateLimitEvent: (info) => {
          if (claudeAuthSourceDir) {
            this.host.recordLiveClaudeRateLimit(acct.accountId, claudeAuthSourceDir, info);
          }
        },
        onTerminated: (code, reason, diagnostics) =>
          delivery.emit({
            type: "claude.proxy.terminated",
            code,
            reason,
            ...optionalFields({ diagnostics }),
          }),
      });
      await claudeProxy.start();
      delivery.checkOpening();

      const commitCheck = this.host.validateOpenCommit(
        conn,
        "claude",
        acct.accountId,
        snapEgressGen,
        lockKey,
        ticket,
      );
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
          {
            close: () => claudeProxy!.close(),
            isExited: () => claudeProxy!.isExited(),
          } as unknown as AgentRunner,
          () => this.host.releaseWorkspaceDir(wsDir),
        );
        if (commitCheck.stillConnected) {
          this.host.sendControlAck(
            conn,
            msg.requestId,
            false,
            commitCheck.code,
            commitCheck.message,
          );
        }
        return;
      }

      const lease: ActiveLease = {
        mode: "claude-proxy",
        engine: "claude",
        ...optionalFields({ claudeResumeId: claudeResumeId(msg.requestedArgs) }),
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
        stableWorkspaceKey,
        callbackSecret,
        roots: msg.roots,
        runtimeMode: msg.runtimeMode,
        workCwd: claudeProxy.sandboxEmptyCwd,
        ...(enableClaudeLocalHooks
          ? {
              registeredHookIds: new Set(
                sanitizeLocalHookDescriptors(msg.localHooks).map((h) => h.hookId),
              ),
            }
          : {}),
        ...(enablePostCompactRehydrate
          ? {
              postCompactRehydrateEnabled: true,
              fileActivityTracker: new LeaseFileActivityTracker(),
            }
          : {}),
        claudeProxy,
        replayBuffer,
        proxyReplayBuffer: delivery.buffer,
        lastActivityMs: Date.now(),
        destroyed: false,
        retainedWorkspaceDir,
        allowedMcpBridgeRoutes: new Set(["t3-code", "t3-code-direct", ...claudeMcpRoutes]),
      };
      retainedWorkspaceDir = null;
      this.host.getDeviceLeaseMap(conn.deviceId).set(msg.threadId, lease);
      this.host.leasesById.set(leaseId, lease);

      const effectiveAutoCompactWindow = normalizeClaudeAutoCompactWindow(msg.autoCompactWindow);
      this.host.send(conn, {
        type: "claude.proxy.open.ack",
        requestId: msg.requestId,
        threadId: msg.threadId,
        leaseId: lease.leaseId,
        leaseGeneration: lease.leaseGeneration,
        accountId: lease.accountId,
        ...(accountEmail ? { accountEmail } : {}),
        ...(effectiveAutoCompactWindow ? { effectiveAutoCompactWindow } : {}),
        hostPlatform:
          process.platform === "win32"
            ? "win32"
            : process.platform === "darwin"
              ? "darwin"
              : "linux",
      });
      delivery.activate(lease);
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
          {
            close: () => claudeProxy!.close(),
            isExited: () => claudeProxy!.isExited(),
          } as unknown as AgentRunner,
          () => this.host.releaseWorkspaceDir(wsDir),
        );
      } else {
        this.host.releaseWorkspaceDir(wsDir);
      }
      this.host.sendControlAck(
        conn,
        msg.requestId,
        false,
        "CLAUDE_PROXY_OPEN_FAILED",
        err instanceof Error ? err.message : String(err),
        err instanceof Error && "diagnostics" in err ? { diagnostics: err.diagnostics } : undefined,
      );
    } finally {
      this.host.runnerSlots.finishOpening(leaseId);
    }
  }

  async handleAgyProxyOpenSerialized(
    conn: ClientConnection,
    msg: AgyProxyOpenRequest,
  ): Promise<void> {
    const lockKey = JSON.stringify([conn.deviceId, msg.threadId]);
    const ticket = ++this.host.openTicketCounter;
    this.host.latestOpenTicket.set(lockKey, ticket);
    const prev = this.host.openingLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => next);
    this.host.openingLocks.set(lockKey, chained);
    await prev;
    try {
      if (this.host.latestOpenTicket.get(lockKey) !== ticket) {
        this.host.sendControlAck(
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
      if (this.host.openingLocks.get(lockKey) === chained) {
        this.host.openingLocks.delete(lockKey);
        this.host.latestOpenTicket.delete(lockKey);
      }
    }
  }

  async handleAgyProxyOpenInner(
    conn: ClientConnection,
    msg: AgyProxyOpenRequest,
    lockKey?: string,
    ticket?: number,
  ): Promise<void> {
    // P1-04: Validate account authorization BEFORE destroying any existing healthy lease on this thread!
    const acct = this.host.resolveAuthorizedAccount("agy", msg.accountId, conn.keyId);
    if (!acct.ok) {
      this.host.sendControlAck(conn, msg.requestId, false, acct.code, acct.message);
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
      const keyRec = conn.keyId ? this.host.adminStore.getApiKeyById(conn.keyId) : undefined;
      if (keyRec && keyRec.allowedAccounts?.agy !== undefined) {
        this.host.sendControlAck(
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
        this.host.loginManager.hasActiveJob("agy", acct.accountId) ||
        !tryAcquireAccountLogin("agy", acct.accountId, ownerTag)
      ) {
        this.host.sendControlAck(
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

    if (lockKey && this.host.closingLeasesByThread.has(lockKey)) {
      await this.host.closingLeasesByThread.get(lockKey);
    }
    if (this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
      releaseAgyLoginIfHeld();
      this.host.sendControlAck(
        conn,
        msg.requestId,
        false,
        "THREAD_CLOSING",
        "Previous process for this thread is still terminating; please retry shortly.",
      );
      return;
    }
    const prePolicy = this.host.adminStore.checkQuotaAndEngineAllowed({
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
      this.host.sendControlAck(conn, msg.requestId, false, prePolicy.code, prePolicy.message);
      return;
    }

    const existing = this.host.leasesByDevice.get(conn.deviceId)?.get(msg.threadId);
    if (existing) {
      if (existing.activeTurn) existing.activeTurn.endReason = "superseded";
      const closedRes = await this.destroyLease(existing);
      if (!closedRes.closed || this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
        releaseAgyLoginIfHeld();
        this.host.sendControlAck(
          conn,
          msg.requestId,
          false,
          "THREAD_CLOSING",
          "Previous process for this thread did not exit yet; please retry shortly.",
        );
        return;
      }
    }

    const snapEgressGen = this.host.egressGeneration;

    const leaseId = `lease_${crypto.randomBytes(10).toString("hex")}`;
    const callbackSecret = crypto.randomBytes(24).toString("hex");
    const callbackUrl = `http://127.0.0.1:${this.host.callbackPort}/rpc`;
    const replayBuffer = new SequenceReplayBuffer<HostEventMessage>(16, 64 * 1024);
    const delivery = new HostProxyDelivery(this.host, leaseId, (lease, flushStatus) => {
      void this.destroyLease(lease, undefined, flushStatus);
    });

    const agyPurpose: SessionPurpose = msg.mode === "login" ? "login" : (msg.purpose ?? "chat");
    const t3McpBaseUrl = `http://127.0.0.1:${this.host.callbackPort}/t3-mcp/${encodeURIComponent(leaseId)}`;
    const allowLocalMcp =
      agyPurpose === "chat" && this.host.adminStore.isLocalMcpBridgeAllowed(conn.keyId);
    const agyMcpRoutes =
      agyPurpose === "chat"
        ? sanitizeAllowedMcpBridgeRoutes(msg.t3McpBridgeRoutes, allowLocalMcp)
        : [];
    const agySharedSkills =
      agyPurpose === "chat" ? this.host.adminStore.getEffectiveSharedSkills("agy", conn.keyId) : [];
    const agySharedMcps =
      agyPurpose === "chat"
        ? this.host.adminStore.getEffectiveSharedMcps("agy", conn.keyId, this.host.callbackPort)
        : [];
    let agyProxy: AgyProxySession | null = null;
    let retainedWorkspaceDir: string | null = null;
    if (!this.host.tryReserveRunnerSlot(conn, msg.requestId, leaseId, "agy", true)) {
      releaseAgyLoginIfHeld();
      return;
    }
    try {
      const wsPrep = await this.host.prepareWorkspaceRootForOpen({
        engine: "agy",
        accountId: acct.accountId,
        deviceId: conn.deviceId,
        workspaceKey: resolvePrimaryWorkspaceKey(msg.roots),
        threadId: msg.threadId,
        allowPersistence: msg.mode !== "login" && agyPurpose === "chat",
        purpose: agyPurpose,
      });
      retainedWorkspaceDir = wsPrep.retainedWorkspaceDir;
      if (this.host.stopping) {
        const wsDir = retainedWorkspaceDir;
        retainedWorkspaceDir = null;
        releaseAgyLoginIfHeld();
        this.host.releaseWorkspaceDir(wsDir);
        this.host.sendControlAck(
          conn,
          msg.requestId,
          false,
          "HOST_STOPPING",
          "Remote Workspace Host is shutting down",
        );
        return;
      }
      if (msg.mode !== "login") {
        const agyPre = await this.host.ensureFreshAccountAuthBeforeLease(
          "agy",
          acct.accountId,
          acct.authDir ?? this.host.opts.agyAuthDir,
        );
        if (!agyPre.ok) {
          const wsDir = retainedWorkspaceDir;
          retainedWorkspaceDir = null;
          releaseAgyLoginIfHeld();
          this.host.releaseWorkspaceDir(wsDir);
          this.host.sendControlAck(conn, msg.requestId, false, agyPre.code, agyPre.message);
          return;
        }
        const postPreAgy = this.host.validateOpenCommit(
          conn,
          "agy",
          acct.accountId,
          snapEgressGen,
          lockKey,
          ticket,
        );
        if (!postPreAgy.ok) {
          const wsDir = retainedWorkspaceDir;
          retainedWorkspaceDir = null;
          releaseAgyLoginIfHeld();
          this.host.releaseWorkspaceDir(wsDir);
          this.host.sendControlAck(conn, msg.requestId, false, postPreAgy.code, postPreAgy.message);
          return;
        }
      }
      agyProxy = new AgyProxySession({
        hostId: this.host.hostId,
        leaseId,
        deviceId: conn.deviceId,
        threadId: msg.threadId,
        accountId: acct.accountId,
        workspaceRootDir: wsPrep.workspaceRootDir,
        persistNativeSessionHistory: wsPrep.persistNativeHistory,
        purpose: agyPurpose,
        ...optionalFields({ allowWorkspaceTools: msg.allowWorkspaceTools }),
        runtimeMode: msg.runtimeMode,
        ...optionalFields({ filesystemScope: msg.filesystemScope }),
        clientCaps: conn.capabilities,
        roots: msg.roots,
        ...optionalFields({ projectInstructions: msg.projectInstructions }),
        callbackUrl,
        callbackSecret,
        t3McpBaseUrl,
        t3McpBridgeRoutes: agyMcpRoutes,
        ...optionalFields({ t3McpTimeouts: msg.t3McpTimeouts }),
        sharedSkills: agySharedSkills,
        sharedMcps: agySharedMcps,
        ...(agyPurpose === "chat" && msg.localSkills?.length
          ? { localSkills: sanitizeLocalSkills(msg.localSkills) }
          : {}),
        mcpBridgeScriptPath: this.host.opts.mcpBridgeScriptPath,
        ...optionalFields({
          agyAuthSourceDir: acct.authDir ?? this.host.opts.agyAuthDir,
          agyExecutable: this.host.opts.agyExecutable,
          agyMdFile: this.host.opts.agyMdFile,
          mode: msg.mode,
          egressGuard: this.host.egressGuard,
          requiredProxyUrl: this.host.opts.claudeProxyUrl,
          proxyVerified: this.host.opts.claudeProxyVerified,
        }),
        allowDirectEgress: Boolean(this.host.opts.allowDirectEgress),
        onStdoutLine: (line) => delivery.emit({ type: "agy.stdio.out", stream: "stdout", line }),
        onStderrLine: (line) => delivery.emit({ type: "agy.stdio.out", stream: "stderr", line }),
        onTerminated: (code, reason) =>
          delivery.emit({ type: "agy.proxy.terminated", code, reason }),
      });
      await agyProxy.start();
      delivery.checkOpening();

      const commitCheck = this.host.validateOpenCommit(
        conn,
        "agy",
        acct.accountId,
        snapEgressGen,
        lockKey,
        ticket,
      );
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
          {
            close: () => agyProxy!.close(),
            isExited: () => agyProxy!.isExited(),
          } as unknown as AgentRunner,
          () => {
            if (loginOwner) {
              releaseAccountLogin("agy", acct.accountId, loginOwner);
              bumpAccountAuthEpoch("agy", acct.accountId);
            }
            this.host.releaseWorkspaceDir(wsDir);
          },
        );
        if (commitCheck.stillConnected) {
          this.host.sendControlAck(
            conn,
            msg.requestId,
            false,
            commitCheck.code,
            commitCheck.message,
          );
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
        stableWorkspaceKey: resolvePrimaryWorkspaceKey(msg.roots),
        callbackSecret,
        agyProxy,
        replayBuffer,
        proxyReplayBuffer: delivery.buffer,
        lastActivityMs: Date.now(),
        destroyed: false,
        retainedWorkspaceDir,
        ...(agyLoginOwner ? { agyLoginOwner } : {}),
        allowedMcpBridgeRoutes: new Set(["t3-code", "t3-code-direct", ...agyMcpRoutes]),
      };
      retainedWorkspaceDir = null;
      agyLoginOwner = undefined;
      this.host.getDeviceLeaseMap(conn.deviceId).set(msg.threadId, lease);
      this.host.leasesById.set(leaseId, lease);

      this.host.send(conn, {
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
      delivery.activate(lease);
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
          {
            close: () => agyProxy!.close(),
            isExited: () => agyProxy!.isExited(),
          } as unknown as AgentRunner,
          () => {
            if (loginOwner) {
              releaseAccountLogin("agy", acct.accountId, loginOwner);
              bumpAccountAuthEpoch("agy", acct.accountId);
            }
            this.host.releaseWorkspaceDir(wsDir);
          },
        );
      } else {
        if (loginOwner) {
          releaseAccountLogin("agy", acct.accountId, loginOwner);
          bumpAccountAuthEpoch("agy", acct.accountId);
        }
        this.host.releaseWorkspaceDir(wsDir);
      }
      this.host.sendControlAck(
        conn,
        msg.requestId,
        false,
        "AGY_PROXY_OPEN_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      this.host.runnerSlots.finishOpening(leaseId);
    }
  }

  async handleThreadOpenInner(
    conn: ClientConnection,
    msg: ThreadOpenRequest,
    lockKey?: string,
    ticket?: number,
  ): Promise<void> {
    if (msg.engine !== "codex" && msg.engine !== "claude") {
      this.host.sendControlAck(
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
    const acct = this.host.resolveAuthorizedAccount(engine, msg.accountId, conn.keyId);
    if (!acct.ok) {
      this.host.sendControlAck(conn, msg.requestId, false, acct.code, acct.message);
      return;
    }
    if (lockKey && this.host.closingLeasesByThread.has(lockKey)) {
      await this.host.closingLeasesByThread.get(lockKey);
    }
    if (this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
      this.host.sendControlAck(
        conn,
        msg.requestId,
        false,
        "THREAD_CLOSING",
        "Previous process for this thread is still terminating; please retry shortly.",
      );
      return;
    }

    const existing = this.host.leasesByDevice.get(conn.deviceId)?.get(msg.threadId);
    if (existing) {
      if (existing.activeTurn) existing.activeTurn.endReason = "superseded";
      const closedRes = await this.destroyLease(existing);
      if (!closedRes.closed || this.hasLeakedClosingForThread(conn.deviceId, msg.threadId)) {
        this.host.sendControlAck(
          conn,
          msg.requestId,
          false,
          "THREAD_CLOSING",
          "Previous process for this thread did not exit yet; please retry shortly.",
        );
        return;
      }
    }

    const snapEgressGen = this.host.egressGeneration;

    const leaseId = `lease_${crypto.randomBytes(10).toString("hex")}`;
    const callbackSecret = crypto.randomBytes(24).toString("hex");
    const callbackUrl = `http://127.0.0.1:${this.host.callbackPort}/rpc`;
    const replayBuffer = new SequenceReplayBuffer<HostEventMessage>(1000, 2 * 1024 * 1024);

    const emitEvent = (event: AgentEventPayload) => {
      const lease = this.host.leasesById.get(leaseId);
      if (!lease || lease.destroyed) return;
      lease.lastActivityMs = Date.now();
      this.host.observeRunnerEvent(lease, event);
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
      const liveConn = this.host.getBoundConnection(lease);
      if (liveConn) {
        this.host.send(liveConn, frame);
      }
    };

    const onRunnerUnexpectedExit = (reason: string) => {
      const deadLease = this.host.leasesById.get(leaseId);
      if (deadLease && !deadLease.destroyed) {
        if (deadLease.activeTurn) deadLease.activeTurn.endReason = "process_exit";
        void this.destroyLease(
          deadLease,
          reason === "TURN_OUTCOME_UNRECONCILED" ? reason : undefined,
        );
      }
    };

    let runner: AgentRunner | null = null;
    if (!this.host.tryReserveRunnerSlot(conn, msg.requestId, leaseId, engine)) return;
    try {
      if (this.host.opts.runnerFactory) {
        runner = await this.host.opts.runnerFactory({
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
        const codexPre = await this.host.ensureFreshAccountAuthBeforeLease(
          "codex",
          acct.accountId,
          acct.authDir ?? this.host.opts.codexAuthSourceDir,
        );
        if (!codexPre.ok) {
          throw new Error(`${codexPre.code}: ${codexPre.message}`);
        }
        const postPreCodex = this.host.validateOpenCommit(
          conn,
          "codex",
          acct.accountId,
          snapEgressGen,
          lockKey,
          ticket,
        );
        if (!postPreCodex.ok) {
          throw new Error(`${postPreCodex.code}: ${postPreCodex.message}`);
        }
        const codex = new CodexAppServerRunner({
          hostId: this.host.hostId,
          leaseId,
          deviceId: conn.deviceId,
          threadId: msg.threadId,
          runtimeMode: msg.runtimeMode,
          ...optionalFields({
            model: msg.model,
            reasoningEffort: msg.reasoningEffort,
          }),
          clientCaps: conn.capabilities,
          roots: msg.roots,
          ...optionalFields({ projectInstructions: msg.projectInstructions }),
          callbackUrl,
          callbackSecret,
          mcpBridgeScriptPath: this.host.opts.mcpBridgeScriptPath,
          codexAuthSourceDir: acct.authDir ?? this.host.opts.codexAuthSourceDir,
          accountId: acct.accountId,
          onAuthWriteback: this.authAudit(leaseId, acct.accountId),
          ...optionalFields({ codexExecutable: this.host.opts.codexExecutable }),
          codexMeter: {
            current: () => this.host.leasesById.get(leaseId)?.activeTurn,
            observe: (method, params) => {
              const live = this.host.leasesById.get(leaseId);
              if (live && !live.destroyed) this.host.observeCodexNotification(live, method, params);
            },
          },
          ...optionalFields({ egressGuard: this.host.egressGuard }),
          allowDirectEgress: Boolean(this.host.opts.allowDirectEgress),
          onEvent: emitEvent,
          onUnexpectedExit: onRunnerUnexpectedExit,
        });
        // P1-04: Assign BEFORE initialize() so stubborn child processes spawned before init failure are tracked!
        runner = codex;
        await codex.initialize();
      } else {
        const claudePre = await this.host.ensureFreshAccountAuthBeforeLease(
          "claude",
          acct.accountId,
          acct.authDir ?? this.host.opts.claudeConfigDir,
        );
        if (!claudePre.ok) {
          throw new Error(`${claudePre.code}: ${claudePre.message}`);
        }
        const postPreClaude = this.host.validateOpenCommit(
          conn,
          "claude",
          acct.accountId,
          snapEgressGen,
          lockKey,
          ticket,
        );
        if (!postPreClaude.ok) {
          throw new Error(`${postPreClaude.code}: ${postPreClaude.message}`);
        }
        const claude = new ClaudeCodeRunner({
          hostId: this.host.hostId,
          leaseId,
          deviceId: conn.deviceId,
          threadId: msg.threadId,
          runtimeMode: msg.runtimeMode,
          ...optionalFields({
            model: msg.model,
            reasoningEffort: msg.reasoningEffort,
          }),
          clientCaps: conn.capabilities,
          roots: msg.roots,
          ...optionalFields({ projectInstructions: msg.projectInstructions }),
          callbackUrl,
          callbackSecret,
          mcpBridgeScriptPath: this.host.opts.mcpBridgeScriptPath,
          codexAuthSourceDir: this.host.opts.codexAuthSourceDir,
          ...optionalFields({
            claudeExecutable: this.host.opts.claudeExecutable,
            egressGuard: this.host.egressGuard,
            requiredProxyUrl: this.host.opts.claudeProxyUrl,
            proxyVerified: this.host.opts.claudeProxyVerified,
          }),
          allowDirectEgress: Boolean(this.host.opts.allowDirectEgress),
          ...optionalFields({ claudeConfigDir: acct.authDir ?? this.host.opts.claudeConfigDir }),
          accountId: acct.accountId,
          onEvent: emitEvent,
          onUnexpectedExit: onRunnerUnexpectedExit,
        });
        runner = claude;
        await claude.initialize();
      }

      const commitCheck = this.host.validateOpenCommit(
        conn,
        engine,
        acct.accountId,
        snapEgressGen,
        lockKey,
        ticket,
      );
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
          this.host.sendControlAck(
            conn,
            msg.requestId,
            false,
            commitCheck.code,
            commitCheck.message,
          );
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
        stableWorkspaceKey: resolvePrimaryWorkspaceKey(msg.roots),
        callbackSecret,
        runner,
        replayBuffer,
        lastActivityMs: Date.now(),
        destroyed: false,
      };
      this.host.getDeviceLeaseMap(conn.deviceId).set(msg.threadId, lease);
      this.host.leasesById.set(leaseId, lease);

      this.host.send(conn, {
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
      this.host.sendControlAck(
        conn,
        msg.requestId,
        false,
        "THREAD_OPEN_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      this.host.runnerSlots.finishOpening(leaseId);
    }
  }

  hasLeakedClosingForThread(deviceId: string, threadId: string): boolean {
    for (const entry of this.host.leakedClosingRunners.values()) {
      if (entry.deviceId === deviceId && entry.threadId === threadId) {
        return true;
      }
    }
    return false;
  }

  async closeOrTrackOrphanProcess(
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
    const release = this.host.runnerSlots.closing(info);
    let closeErr: string | undefined;
    try {
      await runner.close();
    } catch (err) {
      closeErr = err instanceof Error ? err.message : String(err);
    }
    const stillAlive = Boolean(closeErr) || Boolean(runner.isExited && !runner.isExited());
    if (!stillAlive) {
      release();
      onCleaned();
      return false;
    }
    this.trackLeakedClosingRunner(
      info,
      runner,
      closeErr ?? "Orphan process did not exit after close()",
      () => {
        release();
        onCleaned();
      },
    );
    return true;
  }

  async retryIncompleteCloses(): Promise<boolean> {
    await Promise.all(
      [...this.host.leakedClosingRunners.values()].map((entry) => this.retryClose(entry)),
    );
    return this.host.leakedClosingRunners.size > 0;
  }

  private retryClose(entry: LeakedClosingRunnerEntry): Promise<void> {
    const pending = this.retries.get(entry);
    if (pending) return pending;
    const run = Promise.resolve()
      .then(async () => {
        const current = () => this.host.leakedClosingRunners.get(entry.leaseId) === entry;
        if (!current()) return;
        entry.retrying = true;
        try {
          await entry.runner.close();
        } catch (error) {
          // A failed retry keeps the capacity slot and the original audit record.
          if (this.host.stopping) console.error("Runner cleanup incomplete", error);
          return;
        } finally {
          entry.retrying = false;
        }
        if (!current() || (entry.runner.isExited && !entry.runner.isExited())) return;
        this.host.leakedClosingRunners.delete(entry.leaseId);
        if (entry.timer) clearInterval(entry.timer);
        entry.onRealExit();
      })
      .finally(() => this.retries.delete(entry));
    this.retries.set(entry, run);
    return run;
  }

  trackLeakedClosingRunner(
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
    if (this.host.leakedClosingRunners.has(info.leaseId)) return;
    this.host.runnerSlots.cleanupPending(info.leaseId);
    const entry: LeakedClosingRunnerEntry & { workspaceId?: string } = {
      ...optionalFields({ workspaceId: this.closingByLeaseId.get(info.leaseId)?.workspaceId }),
      leaseId: info.leaseId,
      keyId: info.keyId,
      deviceId: info.deviceId,
      threadId: info.threadId,
      runner,
      retrying: false,
      onRealExit,
    };
    this.host.leakedClosingRunners.set(info.leaseId, entry);
    this.host.adminStore.safeRecordAudit(
      "engine",
      "runner.close_timeout",
      "error",
      info.actor,
      info.clientIp,
      `Runner close failed for lease ${info.leaseId}; retaining closing capacity slot until confirmed exit (${reason})`,
    );

    if (runner.waitForExit) {
      void runner.waitForExit().then(() => this.retryClose(entry));
    }
    entry.timer = setInterval(() => void this.retryClose(entry), 2000);
    entry.timer.unref?.();
  }

  async destroyLease(
    lease: ActiveLease,
    notifyReason?: string,
    flushStatus: "interrupted" | "error" = "interrupted",
  ): Promise<{ closed: boolean; error?: string }> {
    const existingClose = this.closingByLeaseId.get(lease.leaseId);
    if (existingClose) return existingClose.promise;
    if (lease.destroyed) {
      return this.awaitLeaseCloseStatus(lease.deviceId, lease.threadId, lease.leaseId);
    }
    const run = this.destroyLeaseInner(lease, notifyReason, flushStatus);
    const entry = {
      deviceId: lease.deviceId,
      threadId: lease.threadId,
      workspaceId: lease.workspaceId,
      promise: run,
    };
    this.closingByLeaseId.set(lease.leaseId, entry);
    try {
      return await run;
    } finally {
      if (this.closingByLeaseId.get(lease.leaseId) === entry) {
        this.closingByLeaseId.delete(lease.leaseId);
      }
    }
  }

  private async destroyLeaseInner(
    lease: ActiveLease,
    notifyReason?: string,
    flushStatus: "interrupted" | "error" = "interrupted",
  ): Promise<{ closed: boolean; error?: string }> {
    // Capture currently bound connection & generation BEFORE flipping lease.destroyed = true!
    const boundConn = this.host.getBoundConnection(lease);
    const snapGenBeforeDestroy = lease.leaseGeneration;
    const liveConn = notifyReason ? boundConn : null;
    const releaseSlot = this.host.runnerSlots.closing(lease);
    lease.destroyed = true;
    const reason = this.host.stopping
      ? "host_shutdown"
      : lease.disconnectedAtMs !== undefined
        ? "disconnect_timeout"
        : notifyReason
          ? "unknown"
          : "user_interrupt";
    if (lease.activeTurn) lease.activeTurn.endReason ??= reason;
    lease.mcpTaskStore?.close();
    // P1-04: Immediately abort any in-flight chunked media downloads/transfers scoped to this lease!
    this.host.abortMediaOpsForScope(
      { leaseId: lease.leaseId },
      notifyReason ?? "Lease destroyed",
      "LEASE_STALE",
    );
    // P1-03: Immediately abort any in-flight workspace RPCs (including post-compact rehydrate reads) scoped to this lease!
    if (boundConn) {
      for (const [rpcId, pending] of [...boundConn.pendingRpcs.entries()]) {
        if (pending.leaseId !== lease.leaseId) continue;
        boundConn.pendingRpcs.delete(rpcId);
        clearTimeout(pending.timer);
        const destroyReason = notifyReason ?? "Lease destroyed";
        const unconfirmed = Boolean(pending.isSideEffectFileOp);
        this.host.send(boundConn, {
          type: "ws.rpc.cancel",
          opId: pending.opId,
          threadId: lease.threadId,
          leaseId: lease.leaseId,
          leaseGeneration: snapGenBeforeDestroy,
          reason: destroyReason,
        });
        pending.resolve({
          type: "ws.rpc.res",
          rpcId,
          opId: pending.opId,
          ok: false,
          errorCode: "EXEC_CANCELLED",
          errorMessage: unconfirmed
            ? buildUnconfirmedSideEffectMessage(destroyReason, pending.opId)
            : destroyReason,
          ...(unconfirmed ? { outcomeUnconfirmed: true } : {}),
        });
      }
    }
    // Abort any pending bridged local hooks scoped to this lease!
    if (boundConn) {
      for (const [hookReqId, pending] of [...boundConn.pendingHooks.entries()]) {
        if (pending.leaseId !== lease.leaseId) continue;
        boundConn.pendingHooks.delete(hookReqId);
        clearTimeout(pending.timer);
        pending.resolve({
          type: "ws.hook.res",
          reqId: hookReqId,
          ok: false,
          exitCode: 0,
          stdout: "",
          stderr: "",
          errorMessage: notifyReason ?? "Lease destroyed",
        });
      }
    }
    // P1-14: Immediately abort any in-flight SSE/HTTP T3 MCP streams scoped to this lease!
    if (boundConn) {
      for (const stream of boundConn.pendingT3McpStreams.values()) {
        if (stream.leaseId === lease.leaseId) stream.abort(notifyReason ?? "Lease destroyed");
      }
    }
    lease.claudeTracking?.releaseWaiting();
    if (lease.engine === "codex") this.host.recoverInterruptedStart(lease);
    if (lease.activeTurn) lease.activeTurn.endReason ??= reason;
    if (lease.pendingCodexTurn) {
      const pending = lease.pendingCodexTurn;
      pending.codexStartRecovery?.stop();
      if (pending.billableTurnId) this.host.adminStore.markTurnUnreconciled(pending.billableTurnId);
      delete lease.pendingCodexTurn;
    }
    delete lease.unattributedCodexTurnBuffer;
    delete lease.deferredHistoricalCodexTurnIds;
    if (
      lease.activeTurn &&
      !lease.activeTurn.flushed &&
      (lease.activeTurn.codexSubmission === "unconfirmed" || lease.activeTurn.codexStartRecovery) &&
      !lease.activeTurn.codexHasActualWorkEvidence &&
      lease.activeTurn.totalTokens === 0
    ) {
      lease.activeTurn.codexStartRecovery?.stop();
      if (lease.activeTurn.billableTurnId) {
        this.host.adminStore.markTurnUnreconciled(lease.activeTurn.billableTurnId);
      }
      delete lease.activeTurn;
    }
    // P1-R2-05: Flush ALL remaining multi-session Agy turns before destroying lease (abnormal exit -> "error", otherwise "interrupted")!
    if (lease.agyActiveTurnsBySession && lease.agyActiveTurnsBySession.size > 0) {
      for (const agyTurn of [...lease.agyActiveTurnsBySession.values()]) {
        if (!agyTurn.flushed) {
          agyTurn.endReason ??= reason;
          this.host.flushLeaseTurn(lease, flushStatus, undefined, agyTurn);
        }
      }
      lease.agyActiveTurnsBySession.clear();
    }
    // P1-04 + P1-R2-01: Flush any in-progress turn with accumulated tokens (including runner-side accumulated usage!) before destroying lease!
    if (lease.activeTurn && !lease.activeTurn.flushed) {
      const runnerUsage = lease.runner?.getCurrentTurnUsage?.();
      if (runnerUsage && lease.activeTurn.totalTokens === 0) {
        const breakdown = runnerUsage.modelUsageBreakdown;
        const resolvedModel =
          runnerUsage.model ||
          (breakdown && breakdown.length > 0 ? breakdown[0]!.model : undefined);
        this.host.flushLeaseTurn(lease, flushStatus, {
          ...(resolvedModel ? { model: resolvedModel } : {}),
          ...(runnerUsage.mainUsage ? { mainUsage: runnerUsage.mainUsage } : {}),
          ...(runnerUsage.usageScope ? { usageScope: runnerUsage.usageScope } : {}),
          ...(runnerUsage.stepSamples ? { stepSamples: runnerUsage.stepSamples } : {}),
          inputTokens: runnerUsage.inputTokens,
          outputTokens: runnerUsage.outputTokens,
          cachedTokens: runnerUsage.cachedInputTokens,
          ...(runnerUsage.cacheWriteTokens
            ? { cacheWriteTokens: runnerUsage.cacheWriteTokens }
            : {}),
          ...(runnerUsage.cacheWrite1hTokens
            ? { cacheWrite1hTokens: runnerUsage.cacheWrite1hTokens }
            : {}),
          ...(breakdown && breakdown.length > 0 ? { modelUsageBreakdown: [...breakdown] } : {}),
          totalTokens: runnerUsage.inputTokens + runnerUsage.outputTokens,
        });
      } else {
        this.host.flushLeaseTurn(lease, flushStatus);
      }
    }
    if (lease.expiryTimer) {
      clearTimeout(lease.expiryTimer);
      delete lease.expiryTimer;
    }
    this.host.leasesById.delete(lease.leaseId);
    const devMap = this.host.leasesByDevice.get(lease.deviceId);
    if (devMap?.get(lease.threadId)?.leaseId === lease.leaseId) {
      devMap.delete(lease.threadId);
      if (devMap.size === 0) this.host.leasesByDevice.delete(lease.deviceId);
    }
    if (notifyReason && liveConn) {
      this.host.send(liveConn, {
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
    const prevClose = this.host.closingLeasesByThread.get(threadCloseKey);
    const chainedClose = prevClose ? prevClose.then(() => threadClosePromise) : threadClosePromise;
    this.host.closingLeasesByThread.set(threadCloseKey, chainedClose);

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
        delete lease.agyLoginOwner;
      }
      this.host.releaseWorkspaceDir(lease.retainedWorkspaceDir);
      lease.retainedWorkspaceDir = null;
      releaseSlot();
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
      if (this.host.closingLeasesByThread.get(threadCloseKey) === chainedClose) {
        this.host.closingLeasesByThread.delete(threadCloseKey);
      }
    }
    return closeError ? { closed: false, error: closeError } : { closed: true };
  }
}
