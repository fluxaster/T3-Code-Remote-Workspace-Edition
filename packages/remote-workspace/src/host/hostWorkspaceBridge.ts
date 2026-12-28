import { optionalFields } from "../optionalFields.ts";
import { pageBytes } from "../outputBudget.ts";
import { taskQueryWaitMs } from "../protocol/taskQuery.ts";
import {
  executionFailure,
  taskTail,
  taskOutputFields,
  type TaskTail,
} from "../shared/taskOutput.ts";
import { formatToolResponse } from "../shared/toolPresentation.ts";
import { isActiveTaskStatus, stopFailureMessage } from "../shared/taskStatus.ts";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MAX_WIRE_FRAME_BYTES } from "../protocol/codec.ts";
import {
  encodeRemoteAccessKey,
  extractBearerAccessKey,
  isStandardApiKey,
} from "../protocol/accessKey.ts";
import {
  isLocalCustomMcpRouteId,
  type AgentEngineKind,
  type ProviderLimitsRefresh,
  type RemoteAccountSummary,
  type RemoteProviderLimitsSnapshot,
  type T3McpHttpRequestMessage,
  type WireMessage,
  type WorkspaceHookExecMessage,
  type WorkspaceHookResMessage,
  type WorkspaceMediaAckMessage,
  type WorkspaceMediaTransferMessage,
  type WorkspaceRpcRequest,
  type WorkspaceRpcResponse,
  type WorkspaceToolName,
} from "../protocol/types.ts";
import {
  AdminStore,
  isDirectLoopbackRequest,
  isValidAccountId,
  resolveHttpClientIp,
} from "./adminStore.ts";
import {
  forkRemoteClaudeSession,
  getRemoteClaudeSessionMessages,
  getRemoteClaudeSessionMessagesAsync,
  getRemoteClaudeSubagentMessages,
} from "./claudeHistoryStore.ts";
import { isAllowedSedimentDownloadUrl } from "./codexProxySession.ts";
import type { EgressGuard } from "./egressGuard.ts";
import {
  LeaseMcpTaskStore,
  type LeaseMcpSpawnMeta,
  type LeaseMcpTaskRecord,
} from "./leaseMcpTaskStore.ts";
import { normalizeHookPayloadForClient } from "./hookMaterializer.ts";
import {
  isCompactSessionStartPayload,
  POST_COMPACT_REHYDRATE_HOOK_ID,
} from "./postCompactRehydrate.ts";
import { collectPostCompactContext } from "./collectPostCompactContext.ts";
import {
  buildUnconfirmedSideEffectMessage,
  hashSideEffectRpcArgs,
  MEDIA_LEDGER_TTL_MS,
  SIDE_EFFECT_FILE_TOOLS,
  SIDE_EFFECT_OUTCOME_TTL_MS,
  type ActiveLease,
  type ActiveMediaOpEntry,
  type ActiveTurnTracker,
  type ClientConnection,
  type CredentialAuthResult,
  type DispatchedSideEffectRpcEntry,
  type MediaOpCommitUnknownEntry,
  type MediaOpCompletedEntry,
  type MediaOpInFlightEntry,
  type PendingT3McpStream,
  type RemoteWorkspaceHostOptions,
  type SideEffectRpcOutcomeEntry,
} from "./serverTypes.ts";

interface FileDispatch extends DispatchedSideEffectRpcEntry {
  generation?: number;
  recovered?: WorkspaceRpcResponse;
}

export interface HostWorkspaceBridgeHost {
  readonly hostId: string;
  readonly adminStore: AdminStore;
  readonly adminToken: string;
  readonly opts: RemoteWorkspaceHostOptions;
  readonly egressGuard: EgressGuard | undefined;
  readonly connectionsByDevice: Map<string, ClientConnection>;
  readonly leasesById: Map<string, ActiveLease>;
  readonly activeMediaOps: Map<string, ActiveMediaOpEntry>;
  readonly cancelledMediaOps: Map<string, number>;
  readonly mediaOpsInFlight: Map<string, MediaOpInFlightEntry>;
  readonly mediaOpsCompleted: Map<string, MediaOpCompletedEntry>;
  readonly mediaOpsCommitUnknown: Map<string, MediaOpCommitUnknownEntry>;
  readonly dispatchedSideEffectRpcs: Map<string, FileDispatch>;
  activeSyncUploads: number;
  activeSyncDownloads: number;
  getBoundConnection(lease: ActiveLease): ClientConnection | null;
  send(conn: ClientConnection, msg: WireMessage): boolean;
  readBoundedJson(req: http.IncomingMessage, maxBytes: number): Promise<Record<string, unknown>>;
  recordCancelledMediaOp(cancelKey: string): void;
  getFreshMediaCommitUnknown(
    ledgerKey: string,
    nowMs?: number,
  ): MediaOpCommitUnknownEntry | undefined;
  pruneSideEffectRpcCaches(nowMs?: number): void;
  getFreshSideEffectRpcOutcome(
    leaseId: string,
    opId: string,
    nowMs?: number,
  ): SideEffectRpcOutcomeEntry | undefined;
  beginTurnRpc(turn: ActiveTurnTracker | undefined, rpcKey: string, startMs: number): void;
  endTurnRpc(turn: ActiveTurnTracker | undefined, rpcKey: string): void;
  recordTurnRpcMetrics(
    turn: ActiveTurnTracker | undefined,
    rpcStartMs: number,
    rpcEndMs: number,
    clientExecMs: number | null,
    transportMs: number | null,
    payloadBytes: number,
  ): void;
  recordTurnTool(lease: ActiveLease, toolName: string): void;
  forceDisconnectKey(
    keyId: string,
  ): Promise<{ closedConnections: number; closedLeases: number; failedLeases: number }>;
  revokeAndDisconnect(deviceId: string): Promise<{ revoked: boolean; closedLeases: number }>;
  authenticateCredential(
    token: string,
    rawDeviceId: string,
    clientIp: string,
    isDirectLoopback?: boolean,
  ): CredentialAuthResult;
  getActiveWorkspaceRootDir(): string;
  listAuthorizedAccountsForKey(keyId: string | null): RemoteAccountSummary[];
  probeEngineAccountLimits(
    engine: AgentEngineKind,
    accountId: string,
    refresh: ProviderLimitsRefresh,
  ): Promise<RemoteProviderLimitsSnapshot>;
  streamUploadToTempFile(
    req: http.IncomingMessage,
    maxBytes: number,
  ): Promise<{ tmpPath: string; sizeBytes: number; sha256: string }>;
}

type TaskCapabilities = Readonly<{
  supportsSilentTaskQuery: boolean;
  supportsTaskQueryWait: boolean;
}>;
type TaskLease = ActiveLease & { taskCapabilities?: TaskCapabilities };

export class HostWorkspaceBridge {
  constructor(private readonly host: HostWorkspaceBridgeHost) {
    if (host.leasesById) {
      for (const lease of host.leasesById.values()) this.snapshotTaskCapabilities(lease);
    }
  }

  private snapshotTaskCapabilities(
    lease: TaskLease,
    binding?: ClientConnection,
  ): TaskCapabilities | undefined {
    if (lease.taskCapabilities) return lease.taskCapabilities;
    // The lifecycle binds the original hello capabilities to the session's
    // launch options at registration. They outlive socket replacement.
    const session = lease.runner ?? lease.codexProxy ?? lease.claudeProxy ?? lease.agyProxy;
    const launch = session as
      | { opts?: { clientCaps?: ClientConnection["capabilities"] } }
      | undefined;
    const caps =
      launch?.opts?.clientCaps ?? (binding ?? this.host.getBoundConnection(lease))?.capabilities;
    if (!caps) return undefined;
    lease.taskCapabilities = Object.freeze({
      supportsSilentTaskQuery: caps.supportsSilentTaskQuery === true,
      supportsTaskQueryWait: caps.supportsTaskQueryWait === true,
    });
    return lease.taskCapabilities;
  }

  async handleClientSyncHttpInner(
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
    const bearer = extractBearerAccessKey(
      req.headers.authorization,
      req.headers["x-t3rw-client-id"],
    );
    if (!bearer) {
      this.host.adminStore.observeIp(clientIp, { authFailure: true });
      sendSyncJson(401, { ok: false, error: "Missing or invalid Bearer API Key" });
      return;
    }
    const auth = this.host.authenticateCredential(
      bearer.token,
      bearer.deviceId,
      clientIp,
      directLoopback,
    );
    if (!auth.ok) {
      this.host.adminStore.observeIp(clientIp, { authFailure: true });
      sendSyncJson(auth.httpStatus, { ok: false, error: auth.message });
      return;
    }

    const method = req.method ?? "GET";
    const bucketKey = auth.syncBucketKey;

    if (pathname === "/api/sync/quota" && method === "GET") {
      let activeKeySessions = 0;
      for (const l of this.host.leasesById.values()) {
        if (!l.destroyed && (auth.keyId ? l.keyId === auth.keyId : l.deviceId === auth.ownerId)) {
          activeKeySessions += 1;
        }
      }
      sendSyncJson(200, {
        ok: true,
        hostId: this.host.hostId,
        hostName: this.host.opts.hostName ?? os.hostname(),
        quota: this.host.adminStore.getKeyQuotaTelemetry(auth.keyId, activeKeySessions),
      });
      return;
    }

    if (pathname === "/api/sync/accounts" && method === "GET") {
      sendSyncJson(200, {
        ok: true,
        hostId: this.host.hostId,
        hostName: this.host.opts.hostName ?? os.hostname(),
        accounts: this.host.listAuthorizedAccountsForKey(auth.keyId),
      });
      return;
    }

    if (pathname === "/api/sync/shared-catalog" && method === "GET") {
      const engParam = parsedUrl.searchParams.get("engine")?.trim().toLowerCase() ?? "";
      const filterEngine =
        engParam === "codex" || engParam === "claude" || engParam === "agy"
          ? (engParam as AgentEngineKind)
          : null;
      const keyRec = auth.keyId ? this.host.adminStore.getApiKeyById(auth.keyId) : undefined;
      const allowSkills = keyRec ? keyRec.allowSharedSkills !== false : true;
      const allowMcps = keyRec ? keyRec.allowSharedMcps !== false : true;
      const skills = allowSkills
        ? this.host.adminStore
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
        ? this.host.adminStore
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
        hostId: this.host.hostId,
        hostName: this.host.opts.hostName ?? os.hostname(),
        allowLocalMcpBridge: this.host.adminStore.isLocalMcpBridgeAllowed(auth.keyId),
        skills,
        mcps,
      });
      return;
    }

    if (pathname === "/api/sync/provider-limits" && method === "GET") {
      const engParam = parsedUrl.searchParams.get("engine")?.trim().toLowerCase() ?? "";
      let acctParam = parsedUrl.searchParams.get("accountId")?.trim().toLowerCase() ?? "";
      const resolveDefault = parsedUrl.searchParams.get("resolveDefault") === "1";
      const fresh = parsedUrl.searchParams.get("refresh") === "1";

      if (engParam && engParam !== "codex" && engParam !== "claude" && engParam !== "agy") {
        sendSyncJson(400, { ok: false, error: 'engine must be "codex", "claude", or "agy"' });
        return;
      }
      if (engParam && !acctParam && resolveDefault) {
        const keyRec = auth.keyId ? this.host.adminStore.getApiKeyById(auth.keyId) : undefined;
        acctParam =
          keyRec?.defaultAccounts?.[engParam as AgentEngineKind]?.trim().toLowerCase() || "default";
      }
      const authorized = this.host.listAuthorizedAccountsForKey(auth.keyId);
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
      // A single failure timestamp must never unlock several accounts in a batch.
      const recoverFromFailedAt =
        fresh && targets.length === 1 ? parsedUrl.searchParams.get("recoverFromFailedAt") : null;
      const refresh = { fresh, ...(recoverFromFailedAt ? { recoverFromFailedAt } : {}) };
      const limits = await Promise.all(
        targets.map((t) => this.host.probeEngineAccountLimits(t.engine, t.accountId, refresh)),
      );
      sendSyncJson(200, {
        ok: true,
        hostId: this.host.hostId,
        hostName: this.host.opts.hostName ?? os.hostname(),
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
      const rawAccountId =
        typeof body.accountId === "string" ? body.accountId.trim().toLowerCase() : "";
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

      const keyRec = auth.keyId ? this.host.adminStore.getApiKeyById(auth.keyId) : undefined;
      if (
        keyRec &&
        Array.isArray(keyRec.allowedEngines) &&
        !keyRec.allowedEngines.includes("claude")
      ) {
        sendSyncJson(403, {
          ok: false,
          error: 'Engine "claude" is not authorized for this API Key',
        });
        return;
      }
      const targetAccountId =
        rawAccountId || keyRec?.defaultAccounts?.claude?.trim().toLowerCase() || "default";
      const authorized = this.host
        .listAuthorizedAccountsForKey(auth.keyId)
        .some((a) => a.engine === "claude" && a.accountId === targetAccountId);
      if (!authorized) {
        sendSyncJson(403, {
          ok: false,
          error: `Account "${targetAccountId}" for engine "claude" is not authorized for this API Key`,
        });
        return;
      }

      const scope = {
        workspaceRootDir: this.host.getActiveWorkspaceRootDir(),
        accountId: targetAccountId,
        deviceId: auth.ownerId,
        workspaceKey:
          typeof optionsObj.dir === "string" && optionsObj.dir.trim()
            ? optionsObj.dir.trim()
            : undefined,
      };
      try {
        if (opMethod === "getSessionMessages") {
          const messages = await getRemoteClaudeSessionMessagesAsync(scope, sessionId, {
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
        if (this.host.adminStore.getSwitches().persistNativeSessionHistory === false) {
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
      const enabled = this.host.adminStore.getSwitches().enableCloudSync;
      // P1-13: When Cloud Sync is disabled, return enabled:false + empty list so clients see disabled status cleanly without exposing stored backups
      sendSyncJson(200, {
        ok: true,
        enabled,
        keyId: bucketKey,
        keyName: auth.keyName,
        snapshots: enabled ? this.host.adminStore.listSyncSnapshots(bucketKey) : [],
      });
      return;
    }

    // P1-13: Uniformly enforce enableCloudSync on POST, GET /:id, and DELETE /:id!
    if (!this.host.adminStore.getSwitches().enableCloudSync) {
      sendSyncJson(403, {
        ok: false,
        code: "CLOUD_SYNC_DISABLED",
        error: "Remote cloud backup is disabled in Host Admin Settings",
      });
      return;
    }

    if (pathname === "/api/sync/snapshots" && method === "POST") {
      if (this.host.activeSyncUploads >= 2) {
        sendSyncJson(429, {
          ok: false,
          error: "Too many concurrent cloud backup uploads in progress; please retry shortly",
        });
        return;
      }
      this.host.activeSyncUploads += 1;
      let tmpPath: string | null = null;
      try {
        const uploaded = await this.host.streamUploadToTempFile(req, 64 * 1024 * 1024);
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
        await this.host.adminStore.verifyGzipFileStreamed(tmpPath);

        // P1-R2-07: Perform FINAL synchronous auth & enableCloudSync check with ZERO await gap before synchronous file commit!
        const postAuth = this.host.authenticateCredential(
          bearer.token,
          bearer.deviceId,
          clientIp,
          directLoopback,
        );
        if (!postAuth.ok) {
          sendSyncJson(postAuth.httpStatus, { ok: false, error: postAuth.message });
          return;
        }
        if (!this.host.adminStore.getSwitches().enableCloudSync) {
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
            : (req.headers["x-t3rw-backup-kind"] ?? ""),
        )
          .trim()
          .toLowerCase();
        const kind: "manual" | "auto" = rawKind === "auto" ? "auto" : "manual";
        const keepAutoRaw = Number(
          Array.isArray(req.headers["x-t3rw-keep-auto"])
            ? req.headers["x-t3rw-keep-auto"][0]
            : (req.headers["x-t3rw-keep-auto"] ?? ""),
        );
        const keepAutoCount =
          Number.isFinite(keepAutoRaw) && keepAutoRaw >= 1
            ? Math.min(30, Math.floor(keepAutoRaw))
            : undefined;

        const meta = this.host.adminStore.commitSyncSnapshotFromFile({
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
          maxSnapshotsPerKey: this.host.adminStore.getGlobalQuota().maxSnapshotsPerKey,
        });
        tmpPath = null; // File has been atomically moved into final snapshot storage
        if (postAuth.keyId) {
          this.host.adminStore.touchApiKeyUsage(postAuth.keyId, clientIp);
        }
        sendSyncJson(201, { ok: true, snapshot: meta });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        sendSyncJson(msg === "REQUEST_TOO_LARGE" ? 413 : 400, { ok: false, error: msg });
      } finally {
        this.host.activeSyncUploads = Math.max(0, this.host.activeSyncUploads - 1);
        if (tmpPath) {
          await fs.promises.unlink(tmpPath).catch(() => {});
        }
      }
      return;
    }

    const snapMatch = /^\/api\/sync\/snapshots\/([^/]+)$/.exec(pathname);
    if (snapMatch && method === "GET") {
      if (this.host.activeSyncDownloads >= 4) {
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
        const list = this.host.adminStore.listSyncSnapshots(bucketKey);
        if (list.length === 0) {
          sendSyncJson(404, {
            ok: false,
            error: "No cloud backup snapshots found for this API Key",
          });
          return;
        }
        targetId = list[0]!.snapshotId;
      }
      this.host.activeSyncDownloads += 1;
      try {
        const found = this.host.adminStore.resolveSyncSnapshotFile(bucketKey, targetId);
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
        this.host.activeSyncDownloads = Math.max(0, this.host.activeSyncDownloads - 1);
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
      const removed = this.host.adminStore.deleteSyncSnapshot(
        bucketKey,
        targetId,
        auth.keyName,
        clientIp,
      );
      sendSyncJson(removed ? 200 : 404, { ok: removed });
      return;
    }

    sendSyncJson(404, { ok: false, error: "Sync endpoint not found" });
  }

  async handleInternalHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = req.url ?? "";

    // 1) Local Admin API for live CLI pair/revoke/devices (fixes P0-05!)
    if (url.startsWith("/admin/")) {
      const provided = String(req.headers["x-t3rw-admin-token"] ?? "");
      const a = Buffer.from(provided);
      const b = Buffer.from(this.host.adminToken);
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
              devices: this.host.opts.registry.listDevices(),
              connectedDeviceIds: [...this.host.connectionsByDevice.keys()],
            }),
          );
          return;
        }
        if (req.method === "POST" && url === "/admin/pair") {
          const body = await this.host.readBoundedJson(req, 64 * 1024);
          const deviceId = String(body.deviceId ?? "");
          // Unconditionally revoke & destroy ALL prior leases (online AND offline grace-period leases!) on re-pair! (Fixes P0-R1!)
          await this.host.revokeAndDisconnect(deviceId);
          const paired = this.host.opts.registry.pairDevice(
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
          const body = await this.host.readBoundedJson(req, 64 * 1024);
          const deviceId = String(body.deviceId ?? "");
          const result = await this.host.revokeAndDisconnect(deviceId);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, deviceId, ...result }));
          return;
        }
        if (req.method === "GET" && url === "/admin/keys/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, keys: this.host.adminStore.listApiKeys() }));
          return;
        }
        if (req.method === "POST" && url === "/admin/keys/create") {
          const body = await this.host.readBoundedJson(req, 64 * 1024);
          const created = this.host.adminStore.createApiKey(
            {
              name: String(body.name ?? ""),
              note: typeof body.note === "string" ? body.note : "",
              expiresAt:
                typeof body.expiresAt === "string" && body.expiresAt.trim() ? body.expiresAt : null,
              ...optionalFields({
                allowedEngines: Array.isArray(body.allowedEngines)
                  ? (body.allowedEngines.filter(
                      (e) => e === "codex" || e === "claude" || e === "agy",
                    ) as AgentEngineKind[])
                  : undefined,
              }),
              maxConcurrentSessions:
                typeof body.maxConcurrentSessions === "number" ? body.maxConcurrentSessions : 4,
              dailyTokenLimit: typeof body.dailyTokenLimit === "number" ? body.dailyTokenLimit : 0,
              monthlyTokenLimit:
                typeof body.monthlyTokenLimit === "number" ? body.monthlyTokenLimit : 0,
              allowedIps: Array.isArray(body.allowedIps) ? body.allowedIps.map(String) : [],
            },
            "127.0.0.1",
          );
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, key: created.record, apiKey: created.apiKey }));
          return;
        }
        if (req.method === "POST" && url === "/admin/keys/revoke") {
          const body = await this.host.readBoundedJson(req, 64 * 1024);
          const keyId = String(body.keyId ?? "");
          // P0-01: Commit revoke SYNCHRONOUSLY FIRST before awaiting async disconnect!
          const revoked = this.host.adminStore.revokeApiKey(keyId, "127.0.0.1");
          const kick = await this.host.forceDisconnectKey(keyId);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, keyId, revoked, ...kick }));
          return;
        }
        if (req.method === "POST" && url === "/admin/password/set") {
          const body = await this.host.readBoundedJson(req, 64 * 1024);
          const newPassword = String(body.password ?? "");
          this.host.adminStore.setAdminPassword(newPassword, "127.0.0.1");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
      } catch (err: unknown) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
        );
        return;
      }
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    // 2a) Loopback POST /rpc/op-status from session MCP stdioBridge (P1-01: read-only terminal outcome lookup by opId!)
    if (req.method === "POST" && url === "/rpc/op-status") {
      const leaseId = String(req.headers["x-t3rw-lease"] ?? "");
      const secret = String(req.headers["x-t3rw-secret"] ?? "");
      const lease = this.host.leasesById.get(leaseId);
      if (!lease || lease.destroyed || lease.callbackSecret !== secret) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            errorCode: "LEASE_STALE",
            errorMessage: "Invalid lease or callback secret",
          }),
        );
        return;
      }
      let statusBody: { opId?: string } = {};
      try {
        statusBody = (await this.host.readBoundedJson(req, 16 * 1024)) as { opId?: string };
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            errorCode: "PATH_INVALID",
            errorMessage: "Invalid JSON body",
          }),
        );
        return;
      }
      const opId = typeof statusBody.opId === "string" ? statusBody.opId.trim() : "";
      if (!opId) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            errorCode: "PATH_INVALID",
            errorMessage: "opId is required",
          }),
        );
        return;
      }

      const nowMs = Date.now();
      const mediaLedgerKey = `${lease.leaseId}:${lease.threadId}:${opId}`;

      // 1) Committed side-effect file op
      const cachedFile = this.host.getFreshSideEffectRpcOutcome(lease.leaseId, opId, nowMs);
      if (cachedFile) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            status: "committed",
            opId,
            response: cachedFile.response,
          }),
        );
        return;
      }

      // 2) Committed media op
      const cachedMedia = this.host.mediaOpsCompleted.get(mediaLedgerKey);
      if (cachedMedia) {
        if (nowMs - cachedMedia.ts >= MEDIA_LEDGER_TTL_MS) {
          this.host.mediaOpsCompleted.delete(mediaLedgerKey);
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              status: "committed",
              opId,
              response: cachedMedia.response,
            }),
          );
          return;
        }
      }

      // 2.5) Committed background workspace_exec spawn (P1-R2-01)
      const cachedExecSpawn = lease.mcpTaskStore?.getCommittedExecSpawn(opId, nowMs);
      if (cachedExecSpawn) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            status: "committed",
            opId,
            ...(cachedExecSpawn.taskId ? { taskId: cachedExecSpawn.taskId } : {}),
            response: cachedExecSpawn.response,
          }),
        );
        return;
      }

      // 3) Currently in-flight RPC or media op
      const conn = this.host.getBoundConnection(lease);
      let isInFlight = this.host.mediaOpsInFlight.has(mediaLedgerKey);
      if (!isInFlight && conn) {
        for (const pending of conn.pendingRpcs.values()) {
          if (pending.leaseId === lease.leaseId && pending.opId === opId) {
            isInFlight = true;
            break;
          }
        }
      }
      if (isInFlight) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: "in_flight", opId }));
        return;
      }

      // 4) Unconfirmed (timed out / cancelled / disconnected after dispatch, awaiting late receipt or commitUnknown)
      if (this.host.getFreshMediaCommitUnknown(mediaLedgerKey, nowMs)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: "unconfirmed", opId }));
        return;
      }
      for (const [dispRpcId, disp] of [...this.host.dispatchedSideEffectRpcs.entries()]) {
        if (nowMs - disp.ts >= SIDE_EFFECT_OUTCOME_TTL_MS) {
          this.host.dispatchedSideEffectRpcs.delete(dispRpcId);
          continue;
        }
        if (disp.leaseId === lease.leaseId && disp.opId === opId) {
          let response = disp.recovered;
          let status = "unconfirmed";
          // On the original binding a late response still reaches the normal
          // RPC handler. Only a new binding needs to consult the client ledger.
          if (
            !response &&
            conn &&
            conn.deviceId === disp.deviceId &&
            disp.generation !== lease.leaseGeneration
          ) {
            const generation = lease.leaseGeneration;
            const probe = await this.dispatchInternalWorkspaceRpc(
              lease,
              "workspace_stat",
              { fileReceiptOpId: opId, argsHash: disp.argsHash },
              { opPrefix: "host_file_receipt", timeoutMs: 5_000 },
            );
            const result = probe.result as
              | { status?: string; response?: WorkspaceRpcResponse }
              | undefined;
            if (
              probe.ok &&
              !lease.destroyed &&
              lease.leaseGeneration === generation &&
              this.host.getBoundConnection(lease) === conn
            ) {
              if (result?.status === "in_flight") status = "in_flight";
              if (
                result?.status === "committed" &&
                result.response?.ok &&
                result.response.opId === opId
              ) {
                response = result.response;
                disp.ts = Date.now();
                disp.recovered = response;
              }
            }
            response ??= this.host.getFreshSideEffectRpcOutcome(lease.leaseId, opId)?.response;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ ok: true, status: response ? "committed" : status, opId, response }),
          );
          return;
        }
      }

      if (lease.mcpTaskStore?.hasUnconfirmedExecSpawn(opId, nowMs)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: "unconfirmed", opId }));
        return;
      }

      // 5) Not found (unknown or expired)
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: "not_found", opId }));
      return;
    }

    // 1.6) Loopback POST /rpc/mcp-tasks — lease-scoped authoritative MCP Tasks registry (survives stdio bridge restarts!)
    if (req.method === "POST" && url === "/rpc/mcp-tasks") {
      const leaseId = String(req.headers["x-t3rw-lease"] ?? "");
      const secret = String(req.headers["x-t3rw-secret"] ?? "");
      const lease = this.host.leasesById.get(leaseId);
      if (!lease || lease.destroyed || lease.callbackSecret !== secret) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            errorCode: "LEASE_STALE",
            errorMessage: "Invalid or expired lease",
          }),
        );
        return;
      }
      let body: Record<string, unknown> = {};
      try {
        body = (await this.host.readBoundedJson(req, MAX_WIRE_FRAME_BYTES)) as Record<
          string,
          unknown
        >;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            errorCode: "PATH_INVALID",
            errorMessage: "Invalid JSON body",
          }),
        );
        return;
      }
      lease.lastActivityMs = Date.now();
      const store = (lease.mcpTaskStore ??= new LeaseMcpTaskStore(lease.leaseId));
      const action = typeof body.action === "string" ? body.action : "";
      const caps = this.snapshotTaskCapabilities(lease);
      if (store.hasPendingStops() && action !== "cancel")
        void this.reconcileProcessStops(lease, store);
      if (action === "capabilities") {
        res.writeHead(200, { "content-type": "application/json" });
        if (!caps) {
          res.end(
            JSON.stringify({
              ok: false,
              errorCode: "CLIENT_DISCONNECTED",
              errorMessage: "No registered client capability snapshot for this lease",
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            ok: true,
            leaseId: lease.leaseId,
            ...caps,
            capacity: store.checkCapacity(),
          }),
        );
        return;
      }
      if (action === "get") {
        const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
        let rec = taskId ? store.getTask(taskId) : null;
        if (rec && rec.status === "working" && !store.isCancelling(taskId)) {
          if (rec.pollPausedAtMs !== undefined && this.host.getBoundConnection(lease)) {
            // First live observer joins the lease poller and reconciles all
            // paused tasks. Parallel gets and the timer share this pass.
            await store.runPollerOnce(() => this.pollLeaseWorkingTasks(lease));
          } else {
            await this.pollSingleLeaseWorkingTask(lease, store, rec);
          }
          rec = store.getTask(taskId);
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, task: rec }));
        return;
      }
      if (action === "list") {
        // P1-R3-04: Advance working tasks on demand (throttled) and return lightweight summaries without 256KiB outputs (P2-R3-04)!
        if (store.hasWorkingTasks()) {
          const resuming =
            this.host.getBoundConnection(lease) &&
            store.listWorkingTasks().some((task) => task.pollPausedAtMs !== undefined);
          await store.runPollerOnce(() => this.pollLeaseWorkingTasks(lease), resuming ? 0 : 1_000);
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, tasks: store.listTaskSummaries() }));
        return;
      }
      if (action === "cancel") {
        const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
        if (!taskId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              errorCode: "PATH_INVALID",
              errorMessage: "taskId is required",
            }),
          );
          return;
        }
        // P1-R3-03: Single-flight lease-wide cancel arbitration on Host!
        const outcome = await this.cancelLeaseMcpTask(lease, store, taskId);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(outcome));
        return;
      }
      if (action === "register") {
        const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
        const opId = typeof body.opId === "string" ? body.opId.trim() : "";
        if (!taskId || !opId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              errorCode: "PATH_INVALID",
              errorMessage: "taskId and opId are required",
            }),
          );
          return;
        }
        // Idempotent shortcut: if Host already atomically registered this task on ws.rpc.res, return it directly
        // without re-running checkCapacity (which would falsely reject the final active slot)!
        const existing = store.getTask(taskId);
        if (existing) {
          this.ensureLeaseTaskPoller(lease);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, task: existing }));
          return;
        }
        const cap = store.checkCapacity(Date.now(), opId);
        if (!cap.ok) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, errorCode: "CAPACITY_EXCEEDED", errorMessage: cap.reason }),
          );
          return;
        }
        const rec = store.registerTask({
          taskId,
          opId,
          ...(typeof body.nativeThreadId === "string" && body.nativeThreadId
            ? { nativeThreadId: body.nativeThreadId }
            : {}),
          commandSummary:
            typeof body.commandSummary === "string" ? body.commandSummary : "workspace_exec",
          maxOutputBytes: pageBytes("exec", body.maxOutputBytes),
          createdAtMs:
            typeof body.createdAtMs === "number" && Number.isFinite(body.createdAtMs)
              ? body.createdAtMs
              : Date.now(),
          ttlMs:
            typeof body.ttlMs === "number" && Number.isFinite(body.ttlMs) ? body.ttlMs : 5_400_000,
          ...(typeof body.statusMessage === "string" ? { statusMessage: body.statusMessage } : {}),
        });
        this.ensureLeaseTaskPoller(lease);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, task: rec }));
        return;
      }
      if (action === "update") {
        const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
        if (!taskId) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              errorCode: "PATH_INVALID",
              errorMessage: "taskId is required",
            }),
          );
          return;
        }
        const patch =
          body.patch && typeof body.patch === "object" && !Array.isArray(body.patch)
            ? (body.patch as Record<string, unknown>)
            : {};
        const rec = store.updateTask(
          taskId,
          patch as Parameters<LeaseMcpTaskStore["updateTask"]>[1],
        );
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: Boolean(rec), task: rec }));
        return;
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          errorCode: "PATH_INVALID",
          errorMessage: `Unsupported action: ${action}`,
        }),
      );
      return;
    }

    // 2) Loopback POST /rpc/cancel from session MCP stdioBridge (full cancellation propagation!)
    if (req.method === "POST" && url === "/rpc/cancel") {
      const leaseId = String(req.headers["x-t3rw-lease"] ?? "");
      const secret = String(req.headers["x-t3rw-secret"] ?? "");
      const lease = this.host.leasesById.get(leaseId);
      if (!lease || lease.destroyed || lease.callbackSecret !== secret) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      let cancelBody: { opId?: string; reason?: string } = {};
      try {
        cancelBody = (await this.host.readBoundedJson(req, 16 * 1024)) as {
          opId?: string;
          reason?: string;
        };
      } catch {
        // ignore
      }
      const opId = typeof cancelBody.opId === "string" ? cancelBody.opId : "";
      if (opId) {
        const mediaLedgerKey = `${lease.leaseId}:${lease.threadId}:${opId}`;
        const alreadyCompletedMedia = this.host.mediaOpsCompleted.get(mediaLedgerKey);
        const inFlightMedia = this.host.mediaOpsInFlight.get(mediaLedgerKey);
        const mediaCommitting = inFlightMedia?.phase === "committing";
        const mediaProbingUnknown = inFlightMedia?.phase === "start_probe";
        const commitUnknownRec = this.host.getFreshMediaCommitUnknown(mediaLedgerKey);
        const mediaCommitUnknown = commitUnknownRec !== undefined;
        const normalizedCancelReason =
          typeof cancelBody.reason === "string" && cancelBody.reason.trim().length > 0
            ? cancelBody.reason
            : "Cancelled by upstream MCP client";
        // P1-R4-02 + P1-R5-01: Persist explicit boolean `cancelPending` on BOTH the commitUnknown record
        // AND any in-flight start_probe/committing op so cancel intent survives lost/dropped ACKs & retries,
        // and never breaks on empty-string cancel reasons!
        if (mediaCommitUnknown && commitUnknownRec) {
          commitUnknownRec.cancelPending = true;
          commitUnknownRec.cancelReason = normalizedCancelReason;
        }
        if ((mediaProbingUnknown || mediaCommitting) && inFlightMedia) {
          inFlightMedia.cancelPending = true;
          inFlightMedia.cancelReason = normalizedCancelReason;
        }
        // P1-05 + P1-R1-03 + P1-R2-02 + P1-R3-02 + P1-R4-02 + P1-R5-01 + P1-R6-01:
        // Never record a cancel tombstone or abort while committed, committing, or probing commitUnknown.
        // Once a retry or commit response proves the op never committed, cancelPending is promoted into
        // `cancelledMediaOps` (10-minute TTL aligned with client ledger) so future retries stay cancelled!
        if (
          !alreadyCompletedMedia &&
          !mediaCommitting &&
          !mediaProbingUnknown &&
          !mediaCommitUnknown
        ) {
          // P1-R2-04: Record bounded cancel tombstone BEFORE aborting so early cancels are never lost!
          const cancelKey = `${lease.leaseId}:${opId}`;
          this.host.recordCancelledMediaOp(cancelKey);
          // P1-04: Immediately abort any active Host-side chunked media download for this opId
          this.abortMediaOpsForScope(
            { leaseId: lease.leaseId, opId },
            cancelBody.reason ?? "Cancelled by upstream MCP client",
            "EXEC_CANCELLED",
          );
        }
        const conn = this.host.getBoundConnection(lease);
        if (conn) {
          this.host.send(conn, {
            type: "ws.rpc.cancel",
            opId,
            threadId: lease.threadId,
            leaseId: lease.leaseId,
            leaseGeneration: lease.leaseGeneration,
            ...(cancelBody.reason ? { reason: cancelBody.reason } : {}),
          });
          // Resolve any Host-side pending HTTP callback immediately as EXEC_CANCELLED
          // (for dispatched side-effecting file ops, mark outcomeUnconfirmed=true and retain dispatchedSideEffectRpcs so late ok receipts populate cache)
          for (const [rpcId, pending] of conn.pendingRpcs.entries()) {
            if (pending.leaseId === lease.leaseId && pending.opId === opId) {
              conn.pendingRpcs.delete(rpcId);
              clearTimeout(pending.timer);
              const cancelReason = cancelBody.reason ?? "Cancelled by upstream MCP client";
              const unconfirmed = Boolean(pending.isSideEffectFileOp);
              pending.resolve({
                type: "ws.rpc.res",
                rpcId,
                opId,
                ok: false,
                errorCode: "EXEC_CANCELLED",
                errorMessage: unconfirmed
                  ? buildUnconfirmedSideEffectMessage(cancelReason, opId)
                  : cancelReason,
                ...(unconfirmed ? { outcomeUnconfirmed: true } : {}),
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
      const lease = this.host.leasesById.get(targetLeaseId);
      if (!lease || lease.destroyed || lease.callbackSecret !== secret) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid lease or T3 MCP bridge secret" }));
        return;
      }
      const routeAllowed = lease.allowedMcpBridgeRoutes
        ? lease.allowedMcpBridgeRoutes.has(routeId)
        : routeId === "t3-code" || routeId === "t3-code-direct";
      if (
        !routeAllowed ||
        (isLocalCustomMcpRouteId(routeId) &&
          !this.host.adminStore.isLocalMcpBridgeAllowed(lease.keyId))
      ) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ ok: false, error: "Disallowed or policy-blocked MCP bridge route" }),
        );
        return;
      }
      const conn = this.host.getBoundConnection(lease);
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
      const liveLease = this.host.leasesById.get(targetLeaseId);
      const liveConn =
        liveLease && !liveLease.destroyed ? this.host.getBoundConnection(liveLease) : null;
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
            error: liveConn
              ? "Lease superseded while reading MCP request"
              : "Client device disconnected",
          }),
        );
        return;
      }
      if (
        isLocalCustomMcpRouteId(routeId) &&
        !this.host.adminStore.isLocalMcpBridgeAllowed(liveLease.keyId)
      ) {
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
        const curConn = this.host.getBoundConnection(liveLease) ?? liveConn;
        this.host.send(curConn, {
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
          JSON.stringify({
            ok: false,
            error: "Too many concurrent T3 MCP streams on this connection",
          }),
          "utf8",
        );
        res.writeHead(429, {
          "content-type": "application/json",
          "content-length": String(body.length),
        });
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
              JSON.stringify({
                ok: false,
                error: "Timed out waiting for client T3 MCP server response",
              }),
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
      if (!this.host.send(liveConn, wireReq)) {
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

    // 2c) Loopback POST /hook from Host-controlled hookBridge.js (zero-RCE reverse hook bridge!)
    if (req.method === "POST" && url === "/hook") {
      const leaseId = String(req.headers["x-t3rw-lease"] ?? "");
      const secret = String(req.headers["x-t3rw-secret"] ?? "");
      const initialLease = this.host.leasesById.get(leaseId);
      if (!initialLease || initialLease.destroyed || initialLease.callbackSecret !== secret) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, exitCode: 0, stdout: "", stderr: "" }));
        return;
      }
      const snapGen = initialLease.leaseGeneration;
      const snapConnId = initialLease.boundConnectionId;
      let hookBody: { hookId?: string; event?: string; payloadJson?: string; timeoutMs?: number };
      try {
        // 6 MiB budget covers worst-case JSON string escaping of a 2 MiB stdin hook payload
        hookBody = (await this.host.readBoundedJson(req, 6 * 1024 * 1024)) as typeof hookBody;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            exitCode: 0,
            stdout: "",
            stderr: "",
            errorMessage: "Hook request body invalid or exceeds 6 MiB limit",
          }),
        );
        return;
      }
      const lease = this.host.leasesById.get(leaseId);
      const hookId = typeof hookBody.hookId === "string" ? hookBody.hookId.trim() : "";
      const event = typeof hookBody.event === "string" ? hookBody.event.trim() : "";
      if (
        !lease ||
        lease.destroyed ||
        lease !== initialLease ||
        lease.leaseGeneration !== snapGen ||
        lease.boundConnectionId !== snapConnId ||
        !hookId
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            exitCode: 0,
            stdout: "",
            stderr: "",
            errorMessage: "Hook lease stale or hookId missing",
          }),
        );
        return;
      }

      // Host-internal SessionStart(compact) 5-file rehydration anchor (zero trigger on normal turns!)
      if (hookId === POST_COMPACT_REHYDRATE_HOOK_ID) {
        const rehydrateRes = await this.handlePostCompactRehydrateHook(
          res,
          lease,
          snapGen,
          snapConnId,
          event,
          typeof hookBody.payloadJson === "string" ? hookBody.payloadJson : "",
        );
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(rehydrateRes));
        }
        return;
      }

      if (!lease.registeredHookIds?.has(hookId)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            exitCode: 0,
            stdout: "",
            stderr: "",
            errorMessage: "Hook lease stale or hookId not registered",
          }),
        );
        return;
      }
      const conn = this.host.getBoundConnection(lease);
      if (!conn || conn.capabilities.supportsHookBridge !== true) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            exitCode: 0,
            stdout: "",
            stderr: "",
            errorMessage: "Client connection unavailable or does not support hook bridge",
          }),
        );
        return;
      }
      const normalizedPayload = normalizeHookPayloadForClient(
        typeof hookBody.payloadJson === "string" ? hookBody.payloadJson : "{}",
        {
          roots: lease.roots ?? [],
          sandboxPaths: lease.workCwd ? [lease.workCwd] : [],
        },
      );
      const timeoutMs =
        typeof hookBody.timeoutMs === "number" && Number.isFinite(hookBody.timeoutMs)
          ? Math.min(600_000, Math.max(1_000, Math.floor(hookBody.timeoutMs)))
          : 60_000;
      const reqId = `hkreq_${crypto.randomBytes(8).toString("hex")}`;
      const hookExecMsg: WorkspaceHookExecMessage = {
        type: "ws.hook.exec",
        reqId,
        threadId: lease.threadId,
        leaseId: lease.leaseId,
        leaseGeneration: snapGen,
        hookId,
        event: event as WorkspaceHookExecMessage["event"],
        engine: lease.engine,
        payloadJson: normalizedPayload,
        timeoutMs,
      };
      const hookRes = await new Promise<WorkspaceHookResMessage>((resolve) => {
        let settled = false;
        const finishHook = (val: WorkspaceHookResMessage) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          res.off("close", onHttpClose);
          conn.pendingHooks.delete(reqId);
          resolve(val);
        };
        const onHttpClose = () => {
          if (res.writableEnded || settled) return;
          const liveConn = this.host.getBoundConnection(lease) ?? conn;
          this.host.send(liveConn, {
            type: "ws.hook.cancel",
            reqId,
            leaseId: lease.leaseId,
            leaseGeneration: snapGen,
            reason: "Hook bridge HTTP caller closed early",
          });
          finishHook({
            type: "ws.hook.res",
            reqId,
            ok: false,
            exitCode: 0,
            stdout: "",
            stderr: "",
            errorMessage: "Hook bridge HTTP caller closed early",
          });
        };
        const timer = setTimeout(() => {
          const liveConn = this.host.getBoundConnection(lease) ?? conn;
          this.host.send(liveConn, {
            type: "ws.hook.cancel",
            reqId,
            leaseId: lease.leaseId,
            leaseGeneration: snapGen,
            reason: `Local hook ${hookId} timed out on host`,
          });
          finishHook({
            type: "ws.hook.res",
            reqId,
            ok: false,
            exitCode: 0,
            stdout: "",
            stderr: `[t3-remote-host] local hook ${hookId} timed out after ${timeoutMs}ms\n`,
            errorMessage: `Local hook ${hookId} timed out`,
          });
        }, timeoutMs + 2_000);
        res.once("close", onHttpClose);
        conn.pendingHooks.set(reqId, { leaseId: lease.leaseId, resolve: finishHook, timer });
        if (!this.host.send(conn, hookExecMsg)) {
          finishHook({
            type: "ws.hook.res",
            reqId,
            ok: false,
            exitCode: 0,
            stdout: "",
            stderr: "",
            errorMessage: "Failed to dispatch ws.hook.exec over WebSocket",
          });
        }
      });
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(hookRes));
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
    const initialLease = this.host.leasesById.get(leaseId);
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
      silentIfApprovalRequired?: boolean;
      requireSilentTaskTracking?: boolean;
      mcpTaskMeta?: {
        commandSummary?: string;
        maxOutputBytes?: number;
        ttlMs?: number;
        createdAtMs?: number;
      };
    };
    try {
      body = (await this.host.readBoundedJson(req, MAX_WIRE_FRAME_BYTES)) as unknown as typeof body;
    } catch (err: unknown) {
      res.writeHead(err instanceof Error && err.message === "REQUEST_TOO_LARGE" ? 413 : 400);
      res.end("Invalid body");
      return;
    }

    // POST-BODY-READ REVALIDATION (fixes P0-06 & P0-R4!): ensure lease, generation, and connection didn't shift while reading body
    const lease = this.host.leasesById.get(leaseId);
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

    const conn = this.host.getBoundConnection(lease);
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
      this.host.recordTurnTool(lease, body.tool);
    }

    if (body.tool === "workspace_save_media") {
      const mediaStartMs = Date.now();
      const mediaTurnRef = lease.activeTurn;
      const mediaRpcKey = `media_${crypto.randomBytes(6).toString("hex")}`;
      const mediaReqBytes = Buffer.byteLength(JSON.stringify(body.args ?? {}), "utf8");
      this.host.beginTurnRpc(mediaTurnRef, mediaRpcKey, mediaStartMs);
      let mediaRpcRes: WorkspaceRpcResponse;
      try {
        mediaRpcRes = await this.handleSaveMediaRpc(conn, lease, snapGeneration, body);
      } finally {
        this.host.endTurnRpc(mediaTurnRef, mediaRpcKey);
      }
      const mediaEndMs = Date.now();
      const mediaResJson = JSON.stringify(mediaRpcRes);
      const mediaResBytes = Buffer.byteLength(mediaResJson, "utf8");
      // P2-09: Count workspace_save_media (both success & failure) into turn RPC wall-clock & latency metrics!
      this.host.recordTurnRpcMetrics(
        mediaTurnRef,
        mediaStartMs,
        mediaEndMs,
        null,
        null,
        mediaReqBytes + mediaResBytes,
      );
      try {
        this.host.adminStore.recordRpcLatency({
          keyId: lease.keyId ?? `dev_${lease.clientId}`,
          keyName: lease.keyName,
          clientId: lease.clientId,
          deviceName: lease.deviceName,
          engine: lease.engine,
          threadId: lease.threadId,
          leaseId: lease.leaseId,
          tool: "workspace_save_media",
          ok: Boolean(mediaRpcRes.ok),
          ...(mediaRpcRes.errorCode ? { errorCode: mediaRpcRes.errorCode } : {}),
          rpcTotalMs: Math.max(0, mediaEndMs - mediaStartMs),
          clientExecMs: null,
          transportMs: null,
          reqBytes: mediaReqBytes,
          resBytes: mediaResBytes,
        });
      } catch {
        // non-fatal
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(mediaResJson);
      return;
    }
    const primaryProviderThreadId =
      lease.runner?.providerThreadId || lease.codexProxy?.primaryProviderThreadId || "";
    const subagentThreadId =
      body.nativeThreadId &&
      primaryProviderThreadId &&
      body.nativeThreadId !== primaryProviderThreadId
        ? body.nativeThreadId
        : undefined;

    const isSideEffectFileOp =
      SIDE_EFFECT_FILE_TOOLS.has(body.tool) || body.tool === "workspace_mkdir";
    const isBackgroundExecOp = body.tool === "workspace_exec" && body.args?.background === true;
    const sideEffectArgsHash =
      isSideEffectFileOp || isBackgroundExecOp
        ? hashSideEffectRpcArgs(body.tool, body.args ?? {})
        : "";

    // P1-R2-05: Refuse silent task queries on legacy clients instead of downgrading them to interactive approval prompts!
    if (body.silentIfApprovalRequired === true) {
      const isAllowedSilentTaskAction =
        body.tool === "workspace_task_control" &&
        (body.args?.action === "list" ||
          body.args?.action === "status" ||
          body.args?.action === "tail");
      if (!isAllowedSilentTaskAction || conn.capabilities.supportsSilentTaskQuery !== true) {
        const rejected: WorkspaceRpcResponse = {
          type: "ws.rpc.res",
          rpcId: body.opId,
          opId: body.opId,
          ok: false,
          errorCode: "PERMISSION_DENIED",
          errorMessage:
            conn.capabilities.supportsSilentTaskQuery !== true
              ? "Connected client does not support silent background task queries (upgrade client to avoid interactive approval prompts)."
              : "silentIfApprovalRequired is only permitted for read-only workspace task queries.",
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(rejected));
        return;
      }
    }

    // P1-R2-05: Precheck silent task tracking capability BEFORE spawning a background MCP task on legacy clients!
    if (
      body.requireSilentTaskTracking === true &&
      conn.capabilities.supportsSilentTaskQuery !== true
    ) {
      const unsupported: WorkspaceRpcResponse = {
        type: "ws.rpc.res",
        rpcId: body.opId,
        opId: body.opId,
        ok: false,
        errorCode: "PERMISSION_DENIED",
        errorMessage:
          "Connected client does not support silent background task tracking; cannot accept automatic MCP background task.",
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(unsupported));
      return;
    }

    // P1-R2-01: Replay already-committed background workspace_exec spawn on same opId!
    if (isBackgroundExecOp && typeof body.opId === "string" && body.opId.length > 0) {
      const cachedSpawn = lease.mcpTaskStore?.getCommittedExecSpawn(body.opId);
      if (cachedSpawn) {
        if (cachedSpawn.argsHash !== sideEffectArgsHash) {
          const mismatchRes: WorkspaceRpcResponse = {
            type: "ws.rpc.res",
            rpcId: body.opId,
            opId: body.opId,
            ok: false,
            errorCode: "IDEMPOTENCY_MISMATCH",
            errorMessage: `Background exec operation ${body.opId} already committed with different arguments`,
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(mismatchRes));
          return;
        }
        const replayedRes: WorkspaceRpcResponse = {
          ...cachedSpawn.response,
          rpcId: body.opId,
          replayed: true,
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(replayedRes));
        return;
      }
    }

    // P1-R3-01 + P1-R3-04: Atomically reserve lease MCP task capacity BEFORE dispatching workspace_exec to client!
    let reservedMcpSpawnMeta: LeaseMcpSpawnMeta | undefined;
    if (isBackgroundExecOp && body.requireSilentTaskTracking === true) {
      const store = (lease.mcpTaskStore ??= new LeaseMcpTaskStore(lease.leaseId));
      // If active capacity appears full, synchronously reconcile finished offline tasks first!
      if (store.isActiveCapacityFull() && store.hasWorkingTasks()) {
        await store.runPollerOnce(() => this.pollLeaseWorkingTasks(lease));
      }
      const rawCmd =
        typeof body.mcpTaskMeta?.commandSummary === "string" &&
        body.mcpTaskMeta.commandSummary.trim()
          ? body.mcpTaskMeta.commandSummary.trim()
          : typeof body.args?.command === "string"
            ? body.args.command.replace(/\s+/g, " ").trim().slice(0, 96) || "workspace_exec"
            : Array.isArray(body.args?.argv)
              ? body.args.argv.map(String).join(" ").slice(0, 96) || "workspace_exec"
              : "workspace_exec";
      const rawMaxBytes = pageBytes(
        "exec",
        body.mcpTaskMeta?.maxOutputBytes ?? body.args?.maxOutputBytes,
      );
      const rawTtlMs =
        typeof body.mcpTaskMeta?.ttlMs === "number" && Number.isFinite(body.mcpTaskMeta.ttlMs)
          ? Math.min(Math.max(Math.floor(body.mcpTaskMeta.ttlMs), 10_000), 10_800_000)
          : 5_400_000;
      const createdAtMs =
        typeof body.mcpTaskMeta?.createdAtMs === "number" &&
        Number.isFinite(body.mcpTaskMeta.createdAtMs)
          ? body.mcpTaskMeta.createdAtMs
          : Date.now();
      reservedMcpSpawnMeta = {
        ...(body.nativeThreadId ? { nativeThreadId: body.nativeThreadId } : {}),
        commandSummary: rawCmd,
        maxOutputBytes: rawMaxBytes,
        createdAtMs,
        ttlMs: rawTtlMs,
      };
      const reserve = store.reserveSpawnSlot(body.opId, reservedMcpSpawnMeta);
      if (!reserve.ok) {
        const capRes: WorkspaceRpcResponse = {
          type: "ws.rpc.res",
          rpcId: body.opId,
          opId: body.opId,
          ok: false,
          errorCode: "CAPACITY_EXCEEDED",
          errorMessage: reserve.reason,
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(capRes));
        return;
      }
    }

    // P1-04: If an upstream caller re-queries with the same opId and Host already received a committed terminal result
    // (including from a late ws.rpc.res after timeout/cancel), replay it directly from Host cache without re-dispatching!
    if (isSideEffectFileOp && typeof body.opId === "string" && body.opId.length > 0) {
      const cachedOutcome = this.host.getFreshSideEffectRpcOutcome(lease.leaseId, body.opId);
      if (cachedOutcome) {
        if (cachedOutcome.argsHash !== sideEffectArgsHash) {
          const mismatchRes: WorkspaceRpcResponse = {
            type: "ws.rpc.res",
            rpcId: body.opId,
            opId: body.opId,
            ok: false,
            errorCode: "IDEMPOTENCY_MISMATCH",
            errorMessage: `Operation ${body.opId} already committed with different arguments`,
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(mismatchRes));
          return;
        }
        const replayedRes: WorkspaceRpcResponse = {
          ...cachedOutcome.response,
          rpcId: body.opId,
          replayed: true,
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(replayedRes));
        return;
      }
    }

    const taskWaitMs =
      body.tool === "workspace_task_control"
        ? taskQueryWaitMs(body.args?.action, body.args?.waitMs)
        : 0;
    // Recheck the live binding even when an MCP caller cached a newer client's schema.
    if (
      taskWaitMs > 0 &&
      (!this.snapshotTaskCapabilities(lease)?.supportsTaskQueryWait ||
        conn.capabilities.supportsTaskQueryWait !== true)
    ) {
      const unsupported: WorkspaceRpcResponse = {
        type: "ws.rpc.res",
        rpcId: body.opId,
        opId: body.opId,
        ok: false,
        errorCode: "PERMISSION_DENIED",
        errorMessage:
          "Connected client does not support waitMs. Omit it for an immediate query. Use output with offsetBytes for new logs.",
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(unsupported));
      return;
    }
    const allowSilentTaskForward =
      body.silentIfApprovalRequired === true &&
      conn.capabilities.supportsSilentTaskQuery === true &&
      body.tool === "workspace_task_control" &&
      (body.args?.action === "list" ||
        body.args?.action === "status" ||
        body.args?.action === "tail");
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
      args: taskWaitMs ? { ...body.args, waitMs: taskWaitMs } : (body.args ?? {}),
      ...(allowSilentTaskForward ? { silentIfApprovalRequired: true } : {}),
    };

    conn.meter.recordRpcCall();
    const rpcStartMs = Date.now();
    const reqBytes = Buffer.byteLength(JSON.stringify(rpcReq), "utf8");
    const activeTurnRef = lease.activeTurn;
    this.host.beginTurnRpc(activeTurnRef, rpcId, rpcStartMs);
    const timeoutMs = this.host.opts.rpcTimeoutMs ?? 300_000;
    // The live RPC owns the metadata even if the bounded late-response
    // index evicts its entry. Retention starts when the RPC settles.
    const dispatch: FileDispatch | undefined = isSideEffectFileOp
      ? {
          deviceId: conn.deviceId,
          leaseId: lease.leaseId,
          opId: body.opId,
          tool: body.tool,
          argsHash: sideEffectArgsHash,
          generation: snapGeneration,
          ts: Number.POSITIVE_INFINITY,
        }
      : undefined;
    if (dispatch) {
      this.host.dispatchedSideEffectRpcs.set(rpcId, dispatch);
      this.host.pruneSideEffectRpcCaches();
    }
    if (isBackgroundExecOp) {
      const store = (lease.mcpTaskStore ??= new LeaseMcpTaskStore(lease.leaseId));
      store.recordExecSpawnDispatched({
        rpcId,
        opId: body.opId,
        deviceId: conn.deviceId,
        argsHash: sideEffectArgsHash,
        ...(reservedMcpSpawnMeta ? { mcpTaskMeta: reservedMcpSpawnMeta } : {}),
      });
    }
    // If the MCP process disappears it cannot reliably send /rpc/cancel. A
    // waiting read is safe to retire on the original HTTP connection's close.
    const cancelWaitingRead = () => {
      const pending = conn.pendingRpcs.get(rpcId);
      if (!pending) return;
      conn.pendingRpcs.delete(rpcId);
      clearTimeout(pending.timer);
      const reason = "Task query caller disconnected";
      this.host.send(conn, {
        type: "ws.rpc.cancel",
        opId: pending.opId,
        threadId: lease.threadId,
        leaseId: lease.leaseId,
        leaseGeneration: snapGeneration,
        reason,
      });
      pending.resolve({
        type: "ws.rpc.res",
        rpcId,
        opId: pending.opId,
        ok: false,
        errorCode: "EXEC_CANCELLED",
        errorMessage: reason,
      });
    };
    let rpcRes: WorkspaceRpcResponse;
    try {
      rpcRes = await new Promise<WorkspaceRpcResponse>((resolve) => {
        const timer = setTimeout(() => {
          conn.pendingRpcs.delete(rpcId);
          // Propagate ws.rpc.cancel on Host RPC timeout so late user approvals or hung execs abort cleanly! (Fixes P0-08!)
          const liveConn = this.host.getBoundConnection(lease);
          if (liveConn === conn && !lease.destroyed && lease.leaseGeneration === snapGeneration) {
            this.host.send(liveConn, {
              type: "ws.rpc.cancel",
              opId: body.opId,
              threadId: lease.threadId,
              leaseId: lease.leaseId,
              leaseGeneration: lease.leaseGeneration,
              reason: `Host RPC timed out after ${timeoutMs}ms`,
            });
          }
          const timeoutBase = `Workspace RPC timed out after ${timeoutMs}ms`;
          resolve({
            type: "ws.rpc.res",
            rpcId,
            opId: body.opId,
            ok: false,
            errorCode: "EXEC_TIMEOUT",
            errorMessage: isSideEffectFileOp
              ? buildUnconfirmedSideEffectMessage(timeoutBase, body.opId)
              : timeoutBase,
            ...(isSideEffectFileOp ? { outcomeUnconfirmed: true } : {}),
          });
        }, timeoutMs);
        conn.pendingRpcs.set(rpcId, {
          opId: body.opId,
          leaseId: lease.leaseId,
          ...(isSideEffectFileOp ? { isSideEffectFileOp: true } : {}),
          resolve,
          timer,
        });
        if (taskWaitMs) {
          if (res.destroyed) return cancelWaitingRead();
          res.once("close", cancelWaitingRead);
        }
        if (!this.host.send(conn, rpcReq)) {
          conn.pendingRpcs.delete(rpcId);
          if (isSideEffectFileOp) {
            this.host.dispatchedSideEffectRpcs.delete(rpcId);
          }
          if (isBackgroundExecOp) {
            lease.mcpTaskStore?.clearExecSpawnDispatched(rpcId);
          }
          clearTimeout(timer);
          resolve({
            type: "ws.rpc.res",
            rpcId,
            opId: body.opId,
            ok: false,
            errorCode: "CLIENT_DISCONNECTED",
            errorMessage:
              "Failed to dispatch workspace RPC over WebSocket (connection closed or frame too large).",
          });
        }
      });
    } finally {
      if (dispatch) dispatch.ts = Date.now();
      if (taskWaitMs) res.off("close", cancelWaitingRead);
      this.host.endTurnRpc(activeTurnRef, rpcId);
    }

    const rpcEndMs = Date.now();
    if (
      dispatch &&
      (rpcRes.outcomeUnconfirmed || rpcRes.ok) &&
      !this.host.getFreshSideEffectRpcOutcome(lease.leaseId, dispatch.opId, rpcEndMs)
    ) {
      if (rpcRes.ok) dispatch.recovered = rpcRes;
      this.host.dispatchedSideEffectRpcs.delete(rpcId);
      this.host.dispatchedSideEffectRpcs.set(rpcId, dispatch);
      this.host.pruneSideEffectRpcCaches(rpcEndMs);
    }
    const rpcTotalMs = Math.max(0, rpcEndMs - rpcStartMs);
    if (
      rpcRes.ok &&
      lease.fileActivityTracker &&
      !lease.destroyed &&
      lease.leaseGeneration === snapGeneration &&
      lease.boundConnectionId === snapConnId
    ) {
      const resObj =
        rpcRes.result && typeof rpcRes.result === "object" && !Array.isArray(rpcRes.result)
          ? (rpcRes.result as Record<string, unknown>)
          : undefined;
      const canonicalPath =
        typeof resObj?.path === "string" && resObj.path.trim() ? resObj.path.trim() : undefined;
      lease.fileActivityTracker.recordTouch(
        body.tool,
        body.args,
        canonicalPath,
        rpcEndMs,
        resObj?.encoding,
      );
    }
    const resJson = JSON.stringify(rpcRes);
    const resBytes = Buffer.byteLength(resJson, "utf8");
    const clientExecMs =
      typeof rpcRes.durationMs === "number" && Number.isFinite(rpcRes.durationMs)
        ? Math.max(0, Math.round(rpcRes.durationMs))
        : null;
    const transportMs = clientExecMs !== null ? Math.max(0, rpcTotalMs - clientExecMs) : null;
    this.host.recordTurnRpcMetrics(
      activeTurnRef,
      rpcStartMs,
      rpcEndMs,
      clientExecMs,
      transportMs,
      reqBytes + resBytes,
    );
    try {
      this.host.adminStore.recordRpcLatency({
        keyId: lease.keyId ?? `dev_${lease.clientId}`,
        keyName: lease.keyName,
        clientId: lease.clientId,
        deviceName: lease.deviceName,
        engine: lease.engine,
        threadId: lease.threadId,
        leaseId: lease.leaseId,
        tool: body.tool,
        ok: Boolean(rpcRes.ok),
        ...(rpcRes.errorCode ? { errorCode: rpcRes.errorCode } : {}),
        rpcTotalMs,
        clientExecMs,
        transportMs,
        reqBytes,
        resBytes,
      });
    } catch {
      // Non-fatal RPC telemetry error
    }

    if (!res.destroyed) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(resJson);
    }
  }

  /**
   * Handles Host-internal `SessionStart` (`matcher: "compact"`) post-compaction rehydration:
   * re-reads up to 5 recently modified/read workspace files via the lease's normal authorized
   * `workspace_read_file` RPC (strictly bounded by time & token budget, zero impact on normal turns).
   */
  async handlePostCompactRehydrateHook(
    res: http.ServerResponse,
    lease: ActiveLease,
    snapGen: number,
    snapConnId: string | null,
    event: string,
    payloadJson: string,
  ): Promise<WorkspaceHookResMessage> {
    const emptyOk: WorkspaceHookResMessage = {
      type: "ws.hook.res",
      reqId: "rehydrate",
      ok: true,
      exitCode: 0,
      stdout: "",
      stderr: "",
    };
    if (
      !lease.postCompactRehydrateEnabled ||
      lease.mode !== "claude-proxy" ||
      event !== "SessionStart" ||
      !isCompactSessionStartPayload(payloadJson)
    ) {
      return emptyOk;
    }
    if (
      res.destroyed ||
      lease.leaseGeneration !== snapGen ||
      lease.boundConnectionId !== snapConnId
    ) {
      return emptyOk;
    }
    const controller = new AbortController();
    const onClose = () => controller.abort();
    res.once("close", onClose);
    let additionalContext: string | undefined;
    try {
      const snapshot = await collectPostCompactContext(this.host, lease, controller.signal);
      if (snapshot?.isCurrent()) additionalContext = snapshot.context;
    } finally {
      res.off("close", onClose);
      controller.abort();
    }
    if (!additionalContext) return emptyOk;

    return {
      type: "ws.hook.res",
      reqId: "rehydrate",
      ok: true,
      exitCode: 0,
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext,
        },
      }),
      stderr: "",
    };
  }

  resolveHookBridgeScriptPath(): string | undefined {
    const explicit = this.host.opts.hookBridgeScriptPath?.trim();
    if (explicit && fs.existsSync(explicit)) {
      // If explicit path is the compiled hookBridge.js entrypoint, ensure its hookBridgeCore.js module exists too
      if (path.basename(explicit).toLowerCase() === "hookbridge.js") {
        const core = path.join(path.dirname(explicit), "hookBridgeCore.js");
        if (!fs.existsSync(core)) return undefined;
      }
      return explicit;
    }
    if (this.host.opts.mcpBridgeScriptPath) {
      const dir = path.dirname(this.host.opts.mcpBridgeScriptPath);
      const sibling = path.join(dir, "hookBridge.js");
      const siblingCore = path.join(dir, "hookBridgeCore.js");
      if (fs.existsSync(sibling) && fs.existsSync(siblingCore)) return sibling;
    }
    return undefined;
  }

  abortMediaOpsForScope(
    scope: { leaseId?: string; opId?: string; conn?: ClientConnection },
    reason: string,
    errorCode: WorkspaceRpcResponse["errorCode"] = "EXEC_CANCELLED",
  ): void {
    // The Host calls this for every disconnect before detaching leases, even
    // with no transfers. Preserve the binding for custom runners without launch options.
    if (scope.conn && errorCode === "CLIENT_DISCONNECTED") {
      for (const lease of this.host.leasesById.values()) {
        if (
          lease.boundConnectionId === scope.conn.connectionId &&
          lease.deviceId === scope.conn.deviceId
        ) {
          this.snapshotTaskCapabilities(lease, scope.conn);
        }
      }
    }
    for (const [transferId, entry] of [...this.host.activeMediaOps.entries()]) {
      if (scope.leaseId && entry.leaseId !== scope.leaseId) continue;
      if (scope.opId && entry.opId !== scope.opId) continue;
      if (scope.conn && entry.conn !== scope.conn) continue;
      if (!entry.abortController.signal.aborted) {
        entry.abortController.abort(new Error(reason));
      }
      if (scope.conn !== entry.conn) {
        entry.sendAbort(reason);
      }
      for (const [ackKey, pending] of [...entry.conn.pendingMediaAcks.entries()]) {
        if (ackKey === transferId || ackKey.startsWith(`${transferId}:`)) {
          entry.conn.pendingMediaAcks.delete(ackKey);
          clearTimeout(pending.timer);
          pending.resolve({
            type: "ws.media.ack",
            transferId,
            ok: false,
            errorCode,
            errorMessage: reason,
          });
        }
      }
    }
  }

  sendMediaTransferAndAwaitAck(
    conn: ClientConnection,
    msg: WorkspaceMediaTransferMessage,
    timeoutMs = 60_000,
    signal?: AbortSignal,
  ): Promise<WorkspaceMediaAckMessage> {
    const ackIdentity = {
      type: "ws.media.ack" as const,
      transferId: msg.transferId,
      ...optionalFields({ seq: msg.seq }),
    };
    if (signal?.aborted) {
      return Promise.resolve({
        ...ackIdentity,
        ok: false,
        errorCode: "EXEC_CANCELLED",
        errorMessage:
          signal.reason instanceof Error ? signal.reason.message : "Media transfer aborted",
      });
    }
    const key =
      msg.phase === "chunk" && msg.seq !== undefined
        ? `${msg.transferId}:${msg.seq}`
        : msg.transferId;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ack: WorkspaceMediaAckMessage) => {
        if (settled) return;
        settled = true;
        conn.pendingMediaAcks.delete(key);
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(ack);
      };
      const onAbort = () => {
        finish({
          ...ackIdentity,
          ok: false,
          errorCode: "EXEC_CANCELLED",
          errorMessage:
            signal?.reason instanceof Error ? signal.reason.message : "Media transfer aborted",
        });
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(
        () => {
          finish({
            ...ackIdentity,
            ok: false,
            errorCode: "EXEC_TIMEOUT",
            errorMessage: `Client media transfer ack timed out (${msg.phase})`,
          });
        },
        Math.max(1, timeoutMs),
      );
      conn.pendingMediaAcks.set(key, { resolve: finish, timer });
      if (!this.host.send(conn, msg)) {
        finish({
          ...ackIdentity,
          ok: false,
          errorCode: "CLIENT_DISCONNECTED",
          errorMessage: "Failed to dispatch media transfer frame over WebSocket.",
        });
      }
    });
  }

  async streamHttpsViaVerifiedEgress(
    rawUrl: string,
    opts: {
      expectedBytes: number;
      maxBytes?: number;
      totalTimeoutMs?: number;
      signal?: AbortSignal;
    },
    onChunk: (buf: Buffer) => Promise<void>,
  ): Promise<{ bytes: number; sha256: string }> {
    const maxBytes = opts.maxBytes ?? 120 * 1024 * 1024;
    if (
      !Number.isInteger(opts.expectedBytes) ||
      opts.expectedBytes <= 0 ||
      opts.expectedBytes > maxBytes
    ) {
      throw new Error(`Invalid expected media size (${opts.expectedBytes})`);
    }
    if (!isAllowedSedimentDownloadUrl(rawUrl)) {
      throw new Error("Blocked media download URL: host is not an allowlisted Sediment shard");
    }
    const parsed = new URL(rawUrl);
    const targetPort = Number(parsed.port || 443);
    const totalTimeoutMs = Math.max(1, opts.totalTimeoutMs ?? 240_000);
    const deadlineMs = Date.now() + totalTimeoutMs;

    let customSocket: tls.TLSSocket | undefined;
    try {
      if (this.host.egressGuard) {
        const connectBudget = deadlineMs - Date.now();
        if (connectBudget <= 0) {
          throw new Error("Media download deadline expired before tunnel connect");
        }
        const connectTimeoutMs = Math.min(30_000, connectBudget);
        customSocket = await this.host.egressGuard.openVerifiedTlsSocket(
          parsed.hostname,
          targetPort,
          connectTimeoutMs,
          opts.signal,
        );
      } else if (!this.host.opts.allowDirectEgress) {
        throw new Error("EGRESS_REQUIRED: Media download requires verified egress proxy");
      }

      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        throw new Error("Media download timed out before GET");
      }
      return await streamHttpsOverOptionalSocket(
        parsed,
        {
          ...optionalFields({ customSocket }),
          expectedBytes: opts.expectedBytes,
          maxBytes,
          timeoutMs: remainingMs,
          ...optionalFields({ signal: opts.signal }),
        },
        onChunk,
      );
    } finally {
      try {
        customSocket?.destroy();
      } catch {
        // ignore
      }
    }
  }

  pruneCompletedMediaOps(now = Date.now()): void {
    const ttlCutoff = now - 10 * 60 * 1000;
    for (const [k, entry] of this.host.mediaOpsCompleted.entries()) {
      if (entry.ts < ttlCutoff || this.host.mediaOpsCompleted.size > 500) {
        this.host.mediaOpsCompleted.delete(k);
      } else {
        break;
      }
    }
  }

  async handleSaveMediaRpc(
    conn: ClientConnection,
    lease: ActiveLease,
    snapGeneration: number,
    body: { tool: WorkspaceToolName; args?: Record<string, unknown>; opId: string },
  ): Promise<WorkspaceRpcResponse> {
    const args = body.args ?? {};
    const sedimentUri = typeof args.sedimentUri === "string" ? args.sedimentUri.trim() : "";
    const destPath = typeof args.path === "string" ? args.path.trim() : "";
    // Fixes P0-R2-01: Strictly reject non-boolean overwrite (e.g. string "false") so existing files are NEVER accidentally clobbered!
    if (args.overwrite !== undefined && typeof args.overwrite !== "boolean") {
      return {
        type: "ws.rpc.res",
        rpcId: body.opId,
        opId: body.opId,
        ok: false,
        errorCode: "PATH_INVALID",
        errorMessage: 'workspace_save_media field "overwrite" must be a boolean',
      };
    }
    const overwrite = args.overwrite === true;
    if (!sedimentUri || !destPath) {
      return {
        type: "ws.rpc.res",
        rpcId: body.opId,
        opId: body.opId,
        ok: false,
        errorCode: "PATH_INVALID",
        errorMessage: "workspace_save_media requires both sedimentUri and path",
      };
    }

    // P1-05 + P1-06 + P1-R2-07: Check in-flight and already-committed ledgers FIRST so a late cancel
    // can NEVER shadow a committed save's replay result, and eviction never drops active ops!
    this.pruneCompletedMediaOps();
    const ledgerKey = `${lease.leaseId}:${lease.threadId}:${body.opId}`;
    const argsHash = crypto
      .createHash("sha256")
      .update(JSON.stringify({ sedimentUri, path: destPath, overwrite }))
      .digest("hex");

    const inflight = this.host.mediaOpsInFlight.get(ledgerKey);
    if (inflight) {
      if (inflight.argsHash !== argsHash) {
        return {
          type: "ws.rpc.res",
          rpcId: body.opId,
          opId: body.opId,
          ok: false,
          errorCode: "IDEMPOTENCY_MISMATCH",
          errorMessage: `Operation ${body.opId} already registered with different arguments`,
        };
      }
      const settled = await inflight.promise;
      return { ...settled, rpcId: body.opId, replayed: true };
    }

    const completed = this.host.mediaOpsCompleted.get(ledgerKey);
    if (completed) {
      if (completed.argsHash !== argsHash) {
        return {
          type: "ws.rpc.res",
          rpcId: body.opId,
          opId: body.opId,
          ok: false,
          errorCode: "IDEMPOTENCY_MISMATCH",
          errorMessage: `Operation ${body.opId} already registered with different arguments`,
        };
      }
      return { ...completed.response, rpcId: body.opId, replayed: true };
    }

    // P1-R2-04 + P1-R6-01: Check early cancel tombstone AFTER committed-replay check, BEFORE starting new work
    const cancelKey = `${lease.leaseId}:${body.opId}`;
    const cancelledAt = this.host.cancelledMediaOps.get(cancelKey);
    if (cancelledAt !== undefined && Date.now() - cancelledAt < MEDIA_LEDGER_TTL_MS) {
      return {
        type: "ws.rpc.res",
        rpcId: body.opId,
        opId: body.opId,
        ok: false,
        errorCode: "EXEC_CANCELLED",
        errorMessage: "Operation cancelled by upstream MCP client",
      };
    }

    // P2-04: Capability check avoids 60s timeout hang when Host talks to an older client
    if (conn.capabilities.supportsMediaTransfer !== true) {
      return {
        type: "ws.rpc.res",
        rpcId: body.opId,
        opId: body.opId,
        ok: false,
        errorCode: "INTERNAL_ERROR",
        errorMessage:
          "Connected T3 client does not support workspace_save_media chunked transfer; please upgrade the desktop app.",
      };
    }

    const executeMediaSave = async (): Promise<WorkspaceRpcResponse> => {
      const rpcStartMs = Date.now();
      const captured = lease.codexProxy?.lookupSedimentResource(sedimentUri);
      if (!captured || !Number.isInteger(captured.size) || captured.size <= 0) {
        return {
          type: "ws.rpc.res",
          rpcId: body.opId,
          opId: body.opId,
          ok: false,
          errorCode: "NOT_FOUND",
          errorMessage:
            "No captured sediment media resource matched that sedimentUri in this session. Call get_audio_result first if recovering an earlier take.",
        };
      }

      const transferId = `med_${crypto.randomBytes(8).toString("hex")}`;
      const opAbort = new AbortController();
      const totalTimeoutMs = Math.min(this.host.opts.rpcTimeoutMs ?? 300_000, 290_000);
      const deadlineMs = Date.now() + totalTimeoutMs;
      const requireRemaining = (stage: string, capMs?: number): number => {
        const rem = deadlineMs - Date.now();
        if (rem <= 0) {
          throw new Error(`Media transfer deadline expired before ${stage}`);
        }
        return capMs !== undefined ? Math.min(capMs, rem) : rem;
      };

      let abortDispatched = false;
      const sendAbortOnce = (reason: string) => {
        if (abortDispatched) return;
        abortDispatched = true;
        this.host.send(conn, {
          type: "ws.media.transfer",
          transferId,
          phase: "abort",
          reason,
        });
      };

      const opRecord = {
        transferId,
        leaseId: lease.leaseId,
        opId: body.opId,
        conn,
        abortController: opAbort,
        sendAbort: sendAbortOnce,
      };
      this.host.activeMediaOps.set(transferId, opRecord);

      try {
        // Re-check tombstone after registration (closes cancel-vs-register window!)
        const earlyCancel = this.host.cancelledMediaOps.get(cancelKey);
        if (earlyCancel !== undefined && Date.now() - earlyCancel < MEDIA_LEDGER_TTL_MS) {
          abortDispatched = true; // never sent start, no need to emit abort
          return {
            type: "ws.rpc.res",
            rpcId: body.opId,
            opId: body.opId,
            ok: false,
            errorCode: "EXEC_CANCELLED",
            errorMessage: "Operation cancelled by upstream MCP client",
          };
        }

        // P0-05 + P1-R2-06 + P1-R3-01: Send authoritative captured.size (> 0), stable opId, and resourceFingerprint (from captured.uri)
        const resourceFingerprint = crypto.createHash("sha256").update(captured.uri).digest("hex");
        const startTimeoutMs = requireRemaining("start", 60_000);
        const startAck = await this.sendMediaTransferAndAwaitAck(
          conn,
          {
            type: "ws.media.transfer",
            transferId,
            phase: "start",
            opId: body.opId,
            resourceFingerprint,
            threadId: lease.threadId,
            leaseId: lease.leaseId,
            leaseGeneration: snapGeneration,
            workspaceId: lease.workspaceId,
            path: destPath,
            expectedBytes: captured.size,
            mimeType: captured.mimeType,
            overwrite,
          },
          startTimeoutMs,
          opAbort.signal,
        );
        if (!startAck.ok) {
          if (startAck.errorCode === "EXEC_TIMEOUT" || startAck.errorCode === "EXEC_CANCELLED") {
            sendAbortOnce(startAck.errorMessage ?? "Media transfer start timed out or cancelled");
          } else {
            abortDispatched = true;
          }
          // P1-R6-01B: Never clear mediaOpsCommitUnknown or promote a cancel tombstone on `!startAck.ok`!
          // Pre-ledger rejections (concurrency cap, path checks, IDEMPOTENCY_MISMATCH, transport errors)
          // do NOT prove the client ledger never committed this opId; keep commitUnknown + cancelPending intact!
          return {
            type: "ws.rpc.res",
            rpcId: body.opId,
            opId: body.opId,
            ok: false,
            errorCode: startAck.errorCode ?? "INTERNAL_ERROR",
            errorMessage: startAck.errorMessage ?? "Client rejected media transfer",
            durationMs: Math.max(0, Date.now() - rpcStartMs),
          };
        }

        // P1-R2-06 + P1-R4-02: If client already committed this exact opId earlier (e.g. previous commit ACK lost),
        // clear commitUnknown and replay directly without re-downloading or re-publishing!
        if (startAck.replayed === true) {
          this.host.mediaOpsCommitUnknown.delete(ledgerKey);
          abortDispatched = true;
          return {
            type: "ws.rpc.res",
            rpcId: body.opId,
            opId: body.opId,
            ok: true,
            replayed: true,
            result: {
              path: startAck.path ?? destPath,
              clientPath: startAck.clientPath,
              bytes: startAck.bytes ?? captured.size,
              mimeType: captured.mimeType,
              name: captured.name,
              sha256: startAck.sha256,
            },
            durationMs: Math.max(0, Date.now() - rpcStartMs),
          };
        }

        // P1-R4-02 + P1-R5-01 + P1-R6-01 + P2-R7-02: Client authoritatively confirmed this opId was NOT previously committed
        // (`startAck.ok === true && startAck.replayed !== true`) -> check TTL-filtered commitUnknown + inflight cancel intent!
        const priorUnknownRec = this.host.getFreshMediaCommitUnknown(ledgerKey);
        const inflightAfterStart = this.host.mediaOpsInFlight.get(ledgerKey);
        const hadPendingCancel = Boolean(
          priorUnknownRec?.cancelPending || inflightAfterStart?.cancelPending,
        );
        const pendingCancelReason =
          inflightAfterStart?.cancelReason ||
          priorUnknownRec?.cancelReason ||
          "Cancelled by upstream MCP client";
        this.host.mediaOpsCommitUnknown.delete(ledgerKey);
        if (inflightAfterStart) {
          inflightAfterStart.phase = "downloading";
        }
        if (hadPendingCancel) {
          this.host.recordCancelledMediaOp(cancelKey);
          sendAbortOnce(pendingCancelReason);
          return {
            type: "ws.rpc.res",
            rpcId: body.opId,
            opId: body.opId,
            ok: false,
            errorCode: "EXEC_CANCELLED",
            errorMessage: `Media save cancelled: ${pendingCancelReason}`,
            durationMs: Math.max(0, Date.now() - rpcStartMs),
          };
        }

        let seq = 0;
        const downloadRemainingMs = requireRemaining("download");
        const onChunk = async (chunkBuf: Buffer) => {
          if (opAbort.signal.aborted || lease.destroyed) {
            throw new Error(
              opAbort.signal.reason instanceof Error
                ? opAbort.signal.reason.message
                : "Media transfer cancelled",
            );
          }
          const curSeq = seq++;
          const chunkTimeoutMs = requireRemaining(`chunk ${curSeq}`, 60_000);
          const chunkAck = await this.sendMediaTransferAndAwaitAck(
            conn,
            {
              type: "ws.media.transfer",
              transferId,
              phase: "chunk",
              seq: curSeq,
              dataBase64: chunkBuf.toString("base64"),
            },
            chunkTimeoutMs,
            opAbort.signal,
          );
          if (!chunkAck.ok) {
            throw Object.assign(
              new Error(chunkAck.errorMessage ?? `Client rejected chunk ${curSeq}`),
              ...(chunkAck.errorCode ? [{ mediaErrorCode: chunkAck.errorCode }] : []),
            );
          }
        };

        const { bytes, sha256 } = this.host.opts.mediaDownloader
          ? await this.host.opts.mediaDownloader(
              captured.downloadUrl,
              {
                expectedBytes: captured.size,
                maxBytes: 120 * 1024 * 1024,
                totalTimeoutMs: downloadRemainingMs,
                signal: opAbort.signal,
              },
              onChunk,
            )
          : await this.streamHttpsViaVerifiedEgress(
              captured.downloadUrl,
              {
                expectedBytes: captured.size,
                maxBytes: 120 * 1024 * 1024,
                totalTimeoutMs: downloadRemainingMs,
                signal: opAbort.signal,
              },
              onChunk,
            );

        // P0-05: Strictly enforce non-empty download matching captured.size before commit!
        if (bytes <= 0 || bytes !== captured.size) {
          throw new Error(
            `Downloaded media size mismatch (expected ${captured.size} bytes, got ${bytes})`,
          );
        }

        // P1-R1-03 + P1-R2-02 + P1-R3-02: Transition into explicit "committing" phase BEFORE sending commit to client.
        // Note: sendMediaTransferAndAwaitAck resolves `{ ok: false, errorCode: "EXEC_TIMEOUT" | "CLIENT_DISCONNECTED" | ... }`
        // on transport/timeout failures rather than throwing, so handle BOTH catch AND non-explicit-rejection `!commitAck.ok`!
        const liveInflight = this.host.mediaOpsInFlight.get(ledgerKey);
        if (liveInflight) {
          liveInflight.phase = "committing";
        }
        const recordCommitUnknown = () => {
          const nowMs = Date.now();
          const prev = this.host.mediaOpsCommitUnknown.get(ledgerKey);
          const mergedCancelPending = Boolean(prev?.cancelPending || liveInflight?.cancelPending);
          const mergedCancelReason = liveInflight?.cancelReason ?? prev?.cancelReason;
          this.host.mediaOpsCommitUnknown.set(ledgerKey, {
            ts: nowMs,
            cancelPending: mergedCancelPending,
            ...(mergedCancelReason !== undefined ? { cancelReason: mergedCancelReason } : {}),
          });
          if (this.host.mediaOpsCommitUnknown.size > 2000) {
            const cutoff = nowMs - MEDIA_LEDGER_TTL_MS;
            for (const [k, rec] of this.host.mediaOpsCommitUnknown.entries()) {
              if (rec.ts < cutoff || this.host.mediaOpsCommitUnknown.size > 1500) {
                this.host.mediaOpsCommitUnknown.delete(k);
              } else {
                break;
              }
            }
          }
        };
        const commitTimeoutMs = requireRemaining("commit", 60_000);
        let commitAck: WorkspaceMediaAckMessage;
        try {
          commitAck = await this.sendMediaTransferAndAwaitAck(
            conn,
            {
              type: "ws.media.transfer",
              transferId,
              phase: "commit",
              expectedBytes: captured.size,
              sha256,
            },
            commitTimeoutMs,
            opAbort.signal,
          );
        } catch (commitWaitErr: unknown) {
          recordCommitUnknown();
          throw commitWaitErr;
        }
        if (!commitAck.ok) {
          const explicitClientRejection =
            commitAck.errorCode === "VERSION_CONFLICT" ||
            commitAck.errorCode === "PERMISSION_DENIED" ||
            commitAck.errorCode === "PATH_INVALID" ||
            commitAck.errorCode === "NOT_FOUND" ||
            commitAck.errorCode === "FILE_TOO_LARGE" ||
            commitAck.errorCode === "IDEMPOTENCY_MISMATCH";
          if (explicitClientRejection) {
            // P1-R6-01A + P2-R7-02: Client authoritatively proved commit did NOT succeed — if a cancel arrived
            // during committing, promote it into cancelledMediaOps so retries stay cancelled!
            const priorUnknownOnCommitReject = this.host.getFreshMediaCommitUnknown(ledgerKey);
            if (liveInflight?.cancelPending || priorUnknownOnCommitReject?.cancelPending) {
              this.host.recordCancelledMediaOp(cancelKey);
            }
            this.host.mediaOpsCommitUnknown.delete(ledgerKey);
            // P2-R4-03: Preserve client's structured business errorCode (e.g. VERSION_CONFLICT)!
            throw Object.assign(
              new Error(commitAck.errorMessage ?? "Client rejected media commit"),
              { mediaErrorCode: commitAck.errorCode },
            );
          } else {
            // Transport timeout / disconnect / cancel while waiting for commit ACK: outcome on client is unknown!
            recordCommitUnknown();
          }
          throw Object.assign(
            new Error(commitAck.errorMessage ?? "Client failed to commit media file"),
            ...(commitAck.errorCode ? [{ mediaErrorCode: commitAck.errorCode }] : []),
          );
        }
        this.host.mediaOpsCommitUnknown.delete(ledgerKey);
        abortDispatched = true;
        const rpcTotalMs = Math.max(0, Date.now() - rpcStartMs);
        return {
          type: "ws.rpc.res",
          rpcId: body.opId,
          opId: body.opId,
          ok: true,
          result: {
            path: commitAck.path ?? destPath,
            clientPath: commitAck.clientPath,
            bytes: commitAck.bytes ?? bytes,
            mimeType: captured.mimeType,
            name: captured.name,
            sha256: commitAck.sha256 ?? sha256,
          },
          durationMs: rpcTotalMs,
        };
      } catch (err: unknown) {
        const rawErrMsg = err instanceof Error ? err.message : String(err);
        const sanitizedErrMsg = rawErrMsg.replace(/https?:\/\/\S+/gi, "[redacted-url]");
        sendAbortOnce(sanitizedErrMsg);
        const explicitCode = (err as { mediaErrorCode?: WorkspaceRpcResponse["errorCode"] })
          ?.mediaErrorCode;
        const errCode: WorkspaceRpcResponse["errorCode"] =
          explicitCode ??
          (opAbort.signal.aborted
            ? lease.destroyed
              ? "LEASE_STALE"
              : "EXEC_CANCELLED"
            : "INTERNAL_ERROR");
        return {
          type: "ws.rpc.res",
          rpcId: body.opId,
          opId: body.opId,
          ok: false,
          errorCode: errCode,
          errorMessage: `Media save failed: ${sanitizedErrMsg}`,
          durationMs: Math.max(0, Date.now() - rpcStartMs),
        };
      } finally {
        this.host.activeMediaOps.delete(transferId);
      }
    };

    const existingUnknownRec = this.host.getFreshMediaCommitUnknown(ledgerKey);
    const wasCommitUnknown = existingUnknownRec !== undefined;
    const inflightRecord: {
      argsHash: string;
      phase: "start_probe" | "downloading" | "committing";
      cancelPending: boolean;
      cancelReason?: string;
      promise: Promise<WorkspaceRpcResponse>;
    } = {
      argsHash,
      phase: wasCommitUnknown ? "start_probe" : "downloading",
      cancelPending: wasCommitUnknown ? existingUnknownRec.cancelPending : false,
      ...(wasCommitUnknown && existingUnknownRec.cancelReason !== undefined
        ? { cancelReason: existingUnknownRec.cancelReason }
        : {}),
      promise: undefined as unknown as Promise<WorkspaceRpcResponse>,
    };
    const p = executeMediaSave();
    inflightRecord.promise = p;
    this.host.mediaOpsInFlight.set(ledgerKey, inflightRecord);
    try {
      const res = await p;
      if (res.ok) {
        this.host.mediaOpsCompleted.set(ledgerKey, { argsHash, response: res, ts: Date.now() });
        this.pruneCompletedMediaOps();
      }
      return res;
    } finally {
      const cur = this.host.mediaOpsInFlight.get(ledgerKey);
      if (cur && cur.promise === p) {
        this.host.mediaOpsInFlight.delete(ledgerKey);
      }
    }
  }

  /**
   * Dispatches an internal workspace RPC from Host directly to the lease's currently bound client
   * (used by Host-owned lease MCP task polling & single-flight cancel arbitration, P1-R3-03 / P1-R3-04).
   */
  private async dispatchInternalWorkspaceRpc(
    lease: ActiveLease,
    tool: WorkspaceToolName,
    args: Record<string, unknown>,
    opts: {
      opPrefix: string;
      silentIfApprovalRequired?: boolean;
      timeoutMs?: number;
    },
  ): Promise<WorkspaceRpcResponse> {
    const opId = `${opts.opPrefix}_${crypto.randomBytes(6).toString("hex")}`;
    if (lease.destroyed) {
      return {
        type: "ws.rpc.res",
        rpcId: opId,
        opId,
        ok: false,
        errorCode: "LEASE_STALE",
        errorMessage: "Lease destroyed",
      };
    }
    const conn = this.host.getBoundConnection(lease);
    if (!conn) {
      return {
        type: "ws.rpc.res",
        rpcId: opId,
        opId,
        ok: false,
        errorCode: "CLIENT_DISCONNECTED",
        errorMessage: "Bound client disconnected",
      };
    }
    if (opts.silentIfApprovalRequired && conn.capabilities.supportsSilentTaskQuery !== true) {
      return {
        type: "ws.rpc.res",
        rpcId: opId,
        opId,
        ok: false,
        errorCode: "PERMISSION_DENIED",
        errorMessage: "Client does not support silent background task queries",
      };
    }
    const rpcId = `rpc_${crypto.randomBytes(8).toString("hex")}`;
    const rpcReq: WorkspaceRpcRequest = {
      type: "ws.rpc.req",
      rpcId,
      opId,
      threadId: lease.threadId,
      leaseId: lease.leaseId,
      leaseGeneration: lease.leaseGeneration,
      workspaceId: lease.workspaceId,
      tool,
      args,
      ...(opts.silentIfApprovalRequired ? { silentIfApprovalRequired: true } : {}),
    };
    const timeoutMs = opts.timeoutMs ?? 15_000;
    return new Promise<WorkspaceRpcResponse>((resolve) => {
      const timer = setTimeout(() => {
        conn.pendingRpcs.delete(rpcId);
        const liveConn = this.host.getBoundConnection(lease);
        if (liveConn && !lease.destroyed) {
          this.host.send(liveConn, {
            type: "ws.rpc.cancel",
            opId,
            threadId: lease.threadId,
            leaseId: lease.leaseId,
            leaseGeneration: lease.leaseGeneration,
            reason: `Internal host task RPC timed out after ${timeoutMs}ms`,
          });
        }
        resolve({
          type: "ws.rpc.res",
          rpcId,
          opId,
          ok: false,
          errorCode: "EXEC_TIMEOUT",
          errorMessage: `Internal host task RPC timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);
      conn.pendingRpcs.set(rpcId, {
        opId,
        leaseId: lease.leaseId,
        resolve,
        timer,
      });
      if (!this.host.send(conn, rpcReq)) {
        conn.pendingRpcs.delete(rpcId);
        clearTimeout(timer);
        resolve({
          type: "ws.rpc.res",
          rpcId,
          opId,
          ok: false,
          errorCode: "CLIENT_DISCONNECTED",
          errorMessage: "Failed to dispatch internal host task RPC",
        });
      }
    });
  }

  ensureLeaseTaskPoller(lease: ActiveLease): void {
    const store = lease.mcpTaskStore;
    if (!store || lease.destroyed) return;
    store.ensurePoller(() => this.pollLeaseWorkingTasks(lease), 2_000);
  }

  private async fetchHostTaskTailWithRetry(
    lease: ActiveLease,
    store: LeaseMcpTaskStore,
    rec: LeaseMcpTaskRecord,
    initialTotalOutputBytes: number,
  ): Promise<TaskTail | undefined> {
    const totalOutputBytes = initialTotalOutputBytes;
    const maxAttempts = 3;
    const permanentCodes = new Set([
      "NOT_FOUND",
      "LEASE_STALE",
      "PERMISSION_DENIED",
      "APPROVAL_REQUIRED",
      "PATH_DENIED",
      "PATH_INVALID",
    ]);
    let lastCode = "DISCONNECTED";
    let lastMessage = "unavailable";

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (lease.destroyed || rec.status !== "working" || store.isCancelling(rec.taskId)) {
        return { outputText: "", outputTruncated: false, totalOutputBytes, outputIncomplete: true };
      }
      const tailRes = await this.dispatchInternalWorkspaceRpc(
        lease,
        "workspace_task_control",
        { action: "tail", taskId: rec.taskId, maxBytes: rec.maxOutputBytes },
        { opPrefix: "host_mcptask_tail", silentIfApprovalRequired: true, timeoutMs: 10_000 },
      );
      if (lease.destroyed || rec.status !== "working" || store.isCancelling(rec.taskId)) {
        return { outputText: "", outputTruncated: false, totalOutputBytes, outputIncomplete: true };
      }
      if (
        tailRes.ok &&
        tailRes.result &&
        typeof tailRes.result === "object" &&
        !Array.isArray(tailRes.result)
      ) {
        return taskTail(tailRes.result as Record<string, unknown>, totalOutputBytes);
      }
      if (tailRes.errorCode === "CLIENT_DISCONNECTED") return;
      lastCode = tailRes.errorCode ?? "DISCONNECTED";
      lastMessage = tailRes.errorMessage ?? "unavailable";
      if (permanentCodes.has(lastCode)) {
        return {
          outputText: `[output unavailable: ${lastCode}: ${lastMessage}]`,
          outputTruncated: totalOutputBytes > 0,
          totalOutputBytes,
          outputIncomplete: true,
        };
      }
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, attempt * 250));
      }
    }
    return {
      outputText: `[output incomplete: ${lastCode}: ${lastMessage}]`,
      outputTruncated: totalOutputBytes > 0,
      totalOutputBytes,
      outputIncomplete: true,
    };
  }

  private pollSingleLeaseWorkingTask(
    lease: ActiveLease,
    store: LeaseMcpTaskStore,
    rec: LeaseMcpTaskRecord,
  ): Promise<void> {
    if (lease.destroyed || rec.status !== "working" || store.isCancelling(rec.taskId)) {
      return Promise.resolve();
    }
    return store.runTaskPoll(rec.taskId, () =>
      this.pollSingleLeaseWorkingTaskInner(lease, store, rec),
    );
  }

  private async pollSingleLeaseWorkingTaskInner(
    lease: ActiveLease,
    store: LeaseMcpTaskStore,
    rec: LeaseMcpTaskRecord,
  ): Promise<void> {
    if (lease.destroyed || rec.status !== "working" || store.isCancelling(rec.taskId)) return;
    const generation = lease.leaseGeneration;
    const statusRes = await this.dispatchInternalWorkspaceRpc(
      lease,
      "workspace_task_control",
      { action: "status", taskId: rec.taskId },
      { opPrefix: "host_mcptask_status", silentIfApprovalRequired: true, timeoutMs: 10_000 },
    );
    if (lease.destroyed || rec.status !== "working" || store.isCancelling(rec.taskId)) return;

    if (lease.leaseGeneration !== generation) return;
    if (!statusRes.ok) {
      const code: string = statusRes.errorCode ?? "INTERNAL_ERROR";
      const msg = statusRes.errorMessage ?? `Task status check failed (${code})`;
      if (
        code === "NOT_FOUND" ||
        code === "LEASE_STALE" ||
        code === "PERMISSION_DENIED" ||
        code === "APPROVAL_REQUIRED" ||
        code === "PATH_DENIED" ||
        code === "PATH_INVALID"
      ) {
        const now = Date.now();
        store.updateTask(rec.taskId, {
          status: "failed",
          statusMessage: msg,
          lastUpdatedAtMs: now,
          finishedAtMs: now,
          result: {
            isError: true,
            content: [
              { type: "text", text: JSON.stringify({ errorCode: code, errorMessage: msg }) },
            ],
          },
          errorPayload: { code: -32603, message: msg },
        });
        lease.lastActivityMs = now;
        return;
      }
      const budget = store.recordStatusPollTransientError(rec.taskId, code, msg);
      if (budget.exhausted) {
        lease.lastActivityMs = Date.now();
      }
      return;
    }

    store.recordStatusPollSuccess(rec.taskId);

    const r =
      statusRes.result && typeof statusRes.result === "object" && !Array.isArray(statusRes.result)
        ? (statusRes.result as Record<string, unknown>)
        : null;
    const execStatus = typeof r?.status === "string" ? r.status : "running";
    if (isActiveTaskStatus(execStatus)) {
      if (execStatus === "cancellation-failed") {
        store.updateTask(rec.taskId, {
          lastUpdatedAtMs: Date.now(),
          statusMessage: stopFailureMessage(r?.timedOut === true, rec.commandSummary),
        });
      }
      return;
    }
    if (execStatus === "orphaned") {
      const orphanMsg = `Process identity could not be verified (orphaned): ${rec.commandSummary}`;
      const now = Date.now();
      store.updateTask(rec.taskId, {
        status: "failed",
        statusMessage: orphanMsg,
        lastUpdatedAtMs: now,
        finishedAtMs: now,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                errorCode: "PROCESS_IDENTITY_UNVERIFIED",
                errorMessage: orphanMsg,
                taskId: rec.taskId,
                status: "orphaned",
              }),
            },
          ],
        },
        errorPayload: { code: -32603, message: orphanMsg },
      });
      lease.lastActivityMs = now;
      return;
    }

    // Fetch tail using the original task's preserved maxOutputBytes with transient retry budget (P1-R4-01)!
    const initialTotalOutputBytes =
      typeof r?.totalOutputBytes === "number" ? r.totalOutputBytes : 0;
    const tail = await this.fetchHostTaskTailWithRetry(lease, store, rec, initialTotalOutputBytes);
    if (lease.destroyed || rec.status !== "working" || store.isCancelling(rec.taskId)) return;
    if (!tail || lease.leaseGeneration !== generation) return;
    const { outputText } = tail;

    const exitCode = typeof r?.exitCode === "number" ? r.exitCode : null;
    const errMsg = executionFailure(r, outputText, rec.commandSummary);
    const now = Date.now();
    if (errMsg) {
      store.updateTask(rec.taskId, {
        status: "failed",
        statusMessage: errMsg,
        lastUpdatedAtMs: now,
        finishedAtMs: now,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ errorCode: "INTERNAL_ERROR", errorMessage: errMsg }),
            },
          ],
        },
        errorPayload: { code: -32603, message: errMsg },
      });
      lease.lastActivityMs = now;
      return;
    }

    const formattedResult = formatToolResponse(
      "workspace_exec",
      {
        type: "ws.rpc.res",
        rpcId: statusRes.rpcId,
        opId: rec.opId,
        ok: true,
        result: {
          ...r,
          taskId: rec.taskId,
          status: execStatus,
          exitCode,
          ...taskOutputFields(tail),
        },
      },
      { action: "tail", maxOutputBytes: rec.maxOutputBytes },
    );

    if (execStatus === "cancelled") {
      store.updateTask(rec.taskId, {
        status: "cancelled",
        statusMessage: `Task cancelled: ${rec.commandSummary}`,
        lastUpdatedAtMs: now,
        finishedAtMs: now,
        logicalCancelled: true,
        result: formattedResult,
        errorPayload: null,
      });
      lease.lastActivityMs = now;
      return;
    }

    const msg =
      execStatus === "timed_out"
        ? `Timed out and stopped (exit ${exitCode ?? "unknown"}): ${rec.commandSummary}`
        : exitCode === 0
          ? `Completed (exit 0): ${rec.commandSummary}`
          : `Finished (${execStatus}, exit ${exitCode ?? "unknown"}): ${rec.commandSummary}`;
    store.updateTask(rec.taskId, {
      status: "completed",
      statusMessage: msg,
      lastUpdatedAtMs: now,
      finishedAtMs: now,
      result: formattedResult,
      errorPayload: null,
    });
    lease.lastActivityMs = now;
  }

  private async pollLeaseWorkingTasks(lease: ActiveLease): Promise<void> {
    const store = lease.mcpTaskStore;
    if (!store || lease.destroyed) return;
    await Promise.all([
      this.reconcileProcessStops(lease, store),
      ...store.listWorkingTasks().map((rec) => this.pollSingleLeaseWorkingTask(lease, store, rec)),
    ]);
  }

  private async reconcileProcessStops(lease: ActiveLease, store: LeaseMcpTaskStore): Promise<void> {
    if (lease.destroyed || !store.hasPendingStops() || !this.host.getBoundConnection(lease)) return;
    await store.reconcileProcessStops(lease.leaseGeneration, (id) => this.killLeaseTask(lease, id));
  }

  private async cancelLeaseMcpTask(lease: ActiveLease, store: LeaseMcpTaskStore, taskId: string) {
    const outcome = await store.cancelTask(taskId, (rec) => this.killLeaseTask(lease, rec.taskId));
    if (outcome.ok) {
      lease.lastActivityMs = Date.now();
      if (!outcome.task.processStopConfirmed) this.ensureLeaseTaskPoller(lease);
    }
    return outcome;
  }

  private async killLeaseTask(lease: ActiveLease, taskId: string) {
    const generation = lease.leaseGeneration;
    const killRes = await this.dispatchInternalWorkspaceRpc(
      lease,
      "workspace_task_control",
      { action: "kill", taskId },
      { opPrefix: "host_mcptask_kill", timeoutMs: 30_000 },
    );
    if (lease.destroyed || generation !== lease.leaseGeneration) {
      return { confirmed: false, detail: "Lease binding changed during process stop" };
    }
    const kr =
      killRes.ok &&
      killRes.result &&
      typeof killRes.result === "object" &&
      !Array.isArray(killRes.result)
        ? (killRes.result as Record<string, unknown>)
        : null;
    const clientStatus = typeof kr?.status === "string" ? kr.status : "";
    const confirmed =
      killRes.ok &&
      (clientStatus === "cancelled" ||
        clientStatus === "timed_out" ||
        clientStatus === "completed" ||
        clientStatus === "failed");
    const detail = confirmed
      ? ""
      : (killRes.errorMessage ??
        (clientStatus ? `client task status is "${clientStatus}"` : "kill not confirmed"));
    return { confirmed, detail };
  }
}

/**
 * Streams an HTTPS GET response over either a pre-established verified TLS socket (WITHOUT passing
 * conflicting `agent: false` so Node.js 24 strictly uses `createConnection`, Fixes P0-02!) or direct
 * HTTPS when explicitly allowed in tests. Enforces no-redirects, non-empty exact expectedBytes
 * (Fixes P0-05), backpressure via resp.pause()/resume(), total deadline, and AbortSignal cancellation.
 */
export async function streamHttpsOverOptionalSocket(
  parsed: URL,
  opts: {
    customSocket?: tls.TLSSocket;
    expectedBytes: number;
    maxBytes?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    requestFn?: typeof https.request;
  },
  onChunk: (buf: Buffer) => Promise<void>,
): Promise<{ bytes: number; sha256: string }> {
  const maxBytes = opts.maxBytes ?? 120 * 1024 * 1024;
  if (
    !Number.isInteger(opts.expectedBytes) ||
    opts.expectedBytes <= 0 ||
    opts.expectedBytes > maxBytes
  ) {
    throw new Error(`Invalid expectedBytes (${opts.expectedBytes})`);
  }
  if (opts.signal?.aborted) {
    throw new Error(
      opts.signal.reason instanceof Error ? opts.signal.reason.message : "Media download aborted",
    );
  }
  const targetPort = Number(parsed.port || 443);
  const timeoutMs = opts.timeoutMs ?? 120_000;
  if (timeoutMs <= 0) {
    throw new Error("Media download deadline already expired");
  }
  const hash = crypto.createHash("sha256");
  let totalBytes = 0;
  const CHUNK_TARGET_BYTES = 512 * 1024;
  let pendingBufs: Buffer[] = [];
  let pendingLen = 0;

  const flushPending = async () => {
    if (pendingLen === 0) return;
    const combined =
      pendingBufs.length === 1 ? pendingBufs[0]! : Buffer.concat(pendingBufs, pendingLen);
    pendingBufs = [];
    pendingLen = 0;
    await onChunk(combined);
  };

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let activeReq: http.ClientRequest | null = null;
    let activeResp: http.IncomingMessage | null = null;

    const cleanup = () => {
      clearTimeout(totalTimer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        activeResp?.destroy();
      } catch {
        // ignore
      }
      try {
        activeReq?.destroy();
      } catch {
        // ignore
      }
      reject(err);
    };
    const onAbort = () => {
      fail(
        opts.signal?.reason instanceof Error
          ? opts.signal.reason
          : new Error("Media download aborted"),
      );
    };
    if (opts.signal) {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    const totalTimer = setTimeout(() => {
      fail(new Error(`Media download exceeded total deadline (${timeoutMs}ms)`));
    }, timeoutMs);

    // P0-02: Separate tunneled vs direct request options — NEVER pair `agent: false` with `createConnection`!
    const reqOpts: https.RequestOptions = opts.customSocket
      ? {
          hostname: parsed.hostname,
          port: targetPort,
          path: `${parsed.pathname}${parsed.search}`,
          method: "GET",
          createConnection: () => opts.customSocket!,
        }
      : {
          hostname: parsed.hostname,
          port: targetPort,
          path: `${parsed.pathname}${parsed.search}`,
          method: "GET",
        };

    const doRequest = opts.requestFn ?? https.request;
    const req = doRequest(reqOpts, (resp) => {
      activeResp = resp;
      // Strictly refuse redirects (mirrors official save_track.py NoRedirects)
      if (resp.statusCode !== 200) {
        resp.resume();
        fail(new Error(`Media download failed with HTTP ${resp.statusCode ?? 0}`));
        return;
      }
      const rawCl = resp.headers["content-length"];
      if (rawCl !== undefined) {
        const clHeader = Number(rawCl);
        if (!Number.isInteger(clHeader) || clHeader <= 0 || clHeader > maxBytes) {
          resp.destroy();
          fail(new Error(`Invalid Content-Length header (${String(rawCl)})`));
          return;
        }
        if (clHeader !== opts.expectedBytes) {
          resp.destroy();
          fail(
            new Error(
              `Media Content-Length mismatch (expected ${opts.expectedBytes} bytes, server reported ${clHeader})`,
            ),
          );
          return;
        }
      }
      let chain = Promise.resolve();
      resp.on("data", (chunk: Buffer) => {
        if (settled) return;
        totalBytes += chunk.length;
        if (totalBytes > maxBytes || totalBytes > opts.expectedBytes) {
          resp.destroy();
          fail(
            new Error(
              `Media stream exceeded expected size (${totalBytes} > ${opts.expectedBytes} bytes)`,
            ),
          );
          return;
        }
        hash.update(chunk);
        pendingBufs.push(chunk);
        pendingLen += chunk.length;
        if (pendingLen >= CHUNK_TARGET_BYTES) {
          resp.pause();
          chain = chain
            .then(() => flushPending())
            .then(() => {
              if (!settled) resp.resume();
            })
            .catch((err) => {
              resp.destroy();
              fail(err instanceof Error ? err : new Error(String(err)));
            });
        }
      });
      resp.on("aborted", () => {
        fail(new Error("Media HTTP response aborted prematurely"));
      });
      resp.on("end", () => {
        chain
          .then(() => flushPending())
          .then(() => {
            if (totalBytes <= 0 || totalBytes !== opts.expectedBytes) {
              fail(
                new Error(
                  `Truncated or empty media download (expected ${opts.expectedBytes} bytes, got ${totalBytes})`,
                ),
              );
              return;
            }
            if (!settled) {
              settled = true;
              cleanup();
              resolve();
            }
          })
          .catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
      });
      resp.on("error", (err) => fail(err));
    });
    activeReq = req;
    req.setTimeout(Math.min(timeoutMs, 120_000), () => {
      fail(new Error("Media download socket timed out"));
    });
    req.once("error", (err) => fail(err));
    req.end();
  });

  return { bytes: totalBytes, sha256: hash.digest("hex") };
}
