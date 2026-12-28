import { optionalFields } from "../optionalFields.ts";
import type * as http from "node:http";
import * as zlib from "node:zlib";
import {
  isDirectLoopbackRequest,
  isValidAccountId,
  resolveHttpClientIp,
  type AdminStore,
  type EngineAccountProfile,
} from "./adminStore.ts";
import type { EngineLoginManager, HeadlessLoginMode } from "./engineLoginManager.ts";
import { renderAdminWebHtml } from "./adminUi.ts";
import type { AgentEngineKind, RemoteProviderLimitsSnapshot } from "../protocol/types.ts";
import { withAccountMutationLock } from "./accountAuthSync.ts";
import type { AccountAuthMode, TokenRefreshOutcome } from "./oauthRefreshManager.ts";

export interface EngineAccountAdminView extends EngineAccountProfile {
  authDir: string;
  authMode: AccountAuthMode;
  authenticated: boolean;
  hasRefreshToken: boolean;
  expiresAt: string | null;
  lastRefreshedAt: string | null;
  tokenPreview?: string;
  detail: string;
  updatedAt: string | null;
  email?: string;
  limits: RemoteProviderLimitsSnapshot | null;
  refreshStatus: TokenRefreshOutcome | null;
}

export interface ActiveConnectionView {
  connectionId: string;
  ownerId: string;
  keyId: string | null;
  keyName: string;
  clientId: string;
  deviceName: string;
  clientIp: string;
  connectedAt: string;
  activeLeases: number;
}

export interface ActiveLeaseView {
  leaseId: string;
  threadId: string;
  ownerId: string;
  keyId: string | null;
  keyName: string;
  clientId: string;
  deviceName: string;
  clientIp: string;
  engine: AgentEngineKind;
  mode: string;
  startedAt: string;
  lastActivityAt: string;
  connected: boolean;
}

export interface AdminHostBridge {
  readonly hostId: string;
  readonly hostName: string;
  readonly store: AdminStore;
  readonly loginManager: EngineLoginManager;
  getOverviewSnapshot(): {
    hostId: string;
    hostName: string;
    uptimeSec: number;
    memoryMb: number;
    heapUsedMb?: number;
    egressActiveSockets?: number;
    egress: Record<string, unknown>;
    engines: ReadonlyArray<{
      kind: AgentEngineKind;
      available: boolean;
      version?: string;
      proxyEnforced?: boolean;
      reason?: string;
    }>;
    connections: ActiveConnectionView[];
    leases: ActiveLeaseView[];
    leakedClosingLeases?: number;
  };
  forceDisconnectKey(
    keyId: string,
  ): Promise<{ closedConnections: number; closedLeases: number; failedLeases: number }>;
  forceDisconnectOwner(
    ownerId: string,
  ): Promise<{ closedConnections: number; closedLeases: number; failedLeases: number }>;
  forceTerminateLease(leaseId: string): Promise<{ ok: boolean; error?: string }>;
  enforcePolicyOnActiveConnections(): Promise<number>;
  enforceAccountPolicyOnLeases(): Promise<number>;
  enforceLocalMcpPolicyOnActiveLeases(): number;
  purgeActiveTurnTranscripts(): void;
  purgeNativeWorkspaces?(): Promise<{ removed: number; failed: number; deferred: number }>;
  forceVerifyEgress(): Promise<Record<string, unknown>>;
  getEngineLoginTarget(
    engine: AgentEngineKind,
    accountId?: string,
  ): {
    executable: string | undefined;
    authDir: string | undefined;
    accountId: string;
  };
  listEngineAccountViews(): EngineAccountAdminView[];
  probeEngineAccountLimits(
    engine: AgentEngineKind,
    accountId: string,
    forceRefresh?: boolean,
  ): Promise<RemoteProviderLimitsSnapshot>;
  importCodexAuthJson(
    accountId: string,
    rawJson: string,
    actorIp: string,
  ): Promise<{ accountId: string; email?: string; updatedAt: string }>;
  setClaudeSetupToken(
    accountId: string,
    token: string,
    actorIp: string,
  ): Promise<{ accountId: string; tokenPreview: string; expiresAt: string; updatedAt: string }>;
  clearClaudeSetupToken(
    accountId: string,
    actorIp: string,
  ): Promise<{ accountId: string; removed: boolean }>;
  refreshEngineAccountToken(
    engine: AgentEngineKind,
    accountId: string,
    actorIp: string,
  ): Promise<TokenRefreshOutcome>;
  startRefreshEngineAccountToken?(
    engine: AgentEngineKind,
    accountId: string,
    actorIp: string,
  ): { promise: Promise<TokenRefreshOutcome> };
  deleteAccountAuthDir(engine: AgentEngineKind, accountId: string): Promise<void>;
  getAuthStatusInput(): {
    codexAuthDir?: string;
    claudeConfigDir?: string;
    agyAuthDir?: string;
  };
  getHostDefaults(): {
    maxTotalActiveRunners: number;
    maxActiveRunnersPerDevice: number;
    idleRunnerTtlMs: number;
  };
  getEgressGuard(): import("./egressGuard.ts").EgressGuard | undefined;
  allowDirectEgress(): boolean;
}

const SESSION_COOKIE_NAME = "t3rw_admin_sess";

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function resolveRequestIp(req: http.IncomingMessage): string {
  return resolveHttpClientIp(req);
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = 64 * 1024,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error(
        `BODY_TOO_LARGE: Request body exceeds ${Math.round(maxBytes / 1024)} KiB limit`,
      );
      (err as Error & { statusCode?: number }).statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  if (total === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected JSON object body");
  }
  return parsed as Record<string, unknown>;
}

const cachedAdminHtmlByHost = new Map<string, { raw: Buffer; gzip: Buffer }>();

function getCachedAdminHtml(hostName: string): { raw: Buffer; gzip: Buffer } {
  const existing = cachedAdminHtmlByHost.get(hostName);
  if (existing) return existing;
  const raw = Buffer.from(renderAdminWebHtml(hostName), "utf8");
  const gzip = zlib.gzipSync(raw, { level: 6 });
  if (cachedAdminHtmlByHost.size > 8) cachedAdminHtmlByHost.clear();
  const entry = { raw, gzip };
  cachedAdminHtmlByHost.set(hostName, entry);
  return entry;
}

function acceptsGzip(req: http.IncomingMessage): boolean {
  const ae = req.headers["accept-encoding"];
  const raw = Array.isArray(ae) ? ae.join(",") : (ae ?? "");
  return /\bgzip\b/i.test(raw);
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  data: unknown,
  extraHeaders?: Record<string, string>,
  req?: http.IncomingMessage,
): void {
  const payload = Buffer.from(JSON.stringify(data), "utf8");
  const useGzip = Boolean(req && payload.length >= 2048 && acceptsGzip(req));
  const body = useGzip ? zlib.gzipSync(payload, { level: 4 }) : payload;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    ...(useGzip ? { "content-encoding": "gzip", vary: "Accept-Encoding" } : {}),
    "content-length": String(body.length),
    ...extraHeaders,
  });
  res.end(body);
}

export async function handleAdminWebHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  bridge: AdminHostBridge,
): Promise<boolean> {
  const rawUrl = req.url ?? "/";
  const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
  const pathname = parsedUrl.pathname;

  if (pathname !== "/admin" && pathname !== "/admin/" && !pathname.startsWith("/admin/api/")) {
    return false;
  }

  const clientIp = resolveRequestIp(req);
  const directLoopback = isDirectLoopbackRequest(req);
  const ipCheck = bridge.store.checkGlobalIpAllowed(clientIp, directLoopback);
  if (!ipCheck.allowed) {
    bridge.store.safeRecordAudit(
      "ip",
      "admin.ip_blocked",
      "warn",
      "admin",
      clientIp,
      ipCheck.reason,
    );
    sendJson(res, 403, { ok: false, error: ipCheck.reason });
    return true;
  }

  // 1. Static single-page Admin Console UI (cached & gzip-compressed for fast WAN loads)
  if ((pathname === "/admin" || pathname === "/admin/") && req.method === "GET") {
    const cached = getCachedAdminHtml(bridge.hostName);
    const useGzip = acceptsGzip(req);
    const body = useGzip ? cached.gzip : cached.raw;
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "content-security-policy":
        "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
      ...(useGzip ? { "content-encoding": "gzip", vary: "Accept-Encoding" } : {}),
      "content-length": String(body.length),
    });
    res.end(body);
    return true;
  }

  const cookies = parseCookies(req.headers.cookie);
  const sessionToken = cookies[SESSION_COOKIE_NAME];
  const method = req.method ?? "GET";

  try {
    // 2. Public auth endpoints
    if (pathname === "/admin/api/auth/status" && method === "GET") {
      sendJson(res, 200, {
        authenticated: bridge.store.verifyAdminSession(sessionToken),
        hostName: bridge.hostName,
      });
      return true;
    }

    if (pathname === "/admin/api/auth/login" && method === "POST") {
      const body = await readJsonBody(req);
      const password = typeof body.password === "string" ? body.password : "";
      const verdict = bridge.store.verifyAdminPassword(password, clientIp);
      if (!verdict.ok) {
        sendJson(res, verdict.status, { ok: false, error: verdict.error });
        return true;
      }
      const isHttps =
        req.headers["x-forwarded-proto"] === "https" ||
        Boolean((req.socket as { encrypted?: boolean }).encrypted);
      const cookieFlags = [
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(verdict.sessionToken)}`,
        "HttpOnly",
        "Path=/admin",
        "SameSite=Strict",
        "Max-Age=86400",
        ...(isHttps ? ["Secure"] : []),
      ].join("; ");
      sendJson(res, 200, { ok: true }, { "set-cookie": cookieFlags });
      return true;
    }

    if (pathname === "/admin/api/auth/logout" && method === "POST") {
      bridge.store.revokeAdminSession(sessionToken);
      sendJson(
        res,
        200,
        { ok: true },
        {
          "set-cookie": `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/admin; SameSite=Strict; Max-Age=0`,
        },
      );
      return true;
    }

    // 3. Require valid admin session for all remaining /admin/api/* endpoints
    if (!bridge.store.verifyAdminSession(sessionToken)) {
      sendJson(res, 401, { ok: false, error: "Unauthorized" });
      return true;
    }

    // 3b. CSRF protection on state-mutating admin endpoints: require custom header + same-origin check when Origin is present
    if (method !== "GET" && method !== "HEAD") {
      if (req.headers["x-t3rw-admin-csrf"] !== "1") {
        sendJson(res, 403, { ok: false, error: "Missing CSRF protection header" });
        return true;
      }
      const origin = req.headers.origin;
      const hostHdr = req.headers.host;
      if (typeof origin === "string" && hostHdr) {
        try {
          const parsedOrigin = new URL(origin);
          if (parsedOrigin.host !== hostHdr) {
            sendJson(res, 403, { ok: false, error: "Cross-origin admin request rejected" });
            return true;
          }
        } catch {
          sendJson(res, 403, { ok: false, error: "Invalid Origin header" });
          return true;
        }
      }
    }

    if (pathname === "/admin/api/auth/password" && method === "POST") {
      const body = await readJsonBody(req);
      const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
      const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
      if (!bridge.store.verifyAdminPasswordOnly(currentPassword)) {
        sendJson(res, 403, { ok: false, error: "Current password is incorrect" });
        return true;
      }
      bridge.store.setAdminPassword(newPassword, clientIp);
      sendJson(
        res,
        200,
        { ok: true },
        {
          "set-cookie": `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/admin; SameSite=Strict; Max-Age=0`,
        },
      );
      return true;
    }

    const parseUsageRangeParams = () => {
      const selected = parsedUrl.searchParams.get("range") || undefined;
      const daysRaw = parsedUrl.searchParams.get("days");
      const days = daysRaw ? Math.max(1, Math.min(365, Number(daysRaw) || 14)) : undefined;
      const fromRaw = parsedUrl.searchParams.get("from");
      const toRaw = parsedUrl.searchParams.get("to");
      const tzRaw = parsedUrl.searchParams.get("tz");
      const from = fromRaw && Number.isFinite(Number(fromRaw)) ? Number(fromRaw) : undefined;
      const to = toRaw && Number.isFinite(Number(toRaw)) ? Number(toRaw) : undefined;
      const tzOffsetMin = tzRaw !== null && Number.isFinite(Number(tzRaw)) ? Number(tzRaw) : 0;
      const range = selected ?? (from !== undefined && to !== undefined ? "custom" : undefined);
      return { ...optionalFields({ range, days, from, to }), tzOffsetMin };
    };

    // 4. Overview
    if (pathname === "/admin/api/overview" && method === "GET") {
      const rq = parseUsageRangeParams();
      const snap = bridge.getOverviewSnapshot();
      const usage = bridge.store.getUsageAnalytics(rq);
      const keys = bridge.store.listApiKeys();
      const authStatus = bridge.loginManager.inspectAuthStatus(bridge.getAuthStatusInput());
      sendJson(res, 200, {
        ok: true,
        ...snap,
        days: rq.days ?? 14,
        range: usage.range,
        switches: bridge.store.getSwitches(),
        ipPolicy: bridge.store.getIpPolicy(),
        globalQuota: bridge.store.getGlobalQuota(),
        usageSummary: usage.summary,
        rpcLatency: usage.rpcLatency,
        cacheOverview: usage.cacheOverview,
        tariffs: usage.tariffs,
        dailySeries: usage.dailySeries,
        hourlySeries: usage.hourlySeries,
        byStatus: usage.byStatus,
        byEngine: usage.byEngine,
        byModel: usage.byModel,
        byKey: usage.byKey,
        byAccount: usage.byAccount,
        byDevice: usage.byDevice,
        apiKeysCount: keys.filter((k) => !k.revoked).length,
        activeKeysCount: keys.filter((k) => k.enabled && !k.revoked).length,
        accountsCount: bridge.store.listAccounts().length,
        sharedSkillsCount: bridge.store.listSharedSkills().filter((s) => s.enabled).length,
        sharedMcpsCount: bridge.store.listSharedMcpsPublic().filter((m) => m.enabled).length,
        auditErrors24h: bridge.store.countRecentAuditErrors(24 * 60 * 60_000),
        auditBreakdown24h: bridge.store.countRecentAuditBreakdown(24 * 60 * 60_000),
        ledgerHealth: bridge.store.getQuotaLedgerHealth(),
        authStatus,
      });
      return true;
    }

    // 5. API Keys CRUD
    if (pathname === "/admin/api/keys" && method === "GET") {
      const snap = bridge.getOverviewSnapshot();
      const onlineByKey = new Map<string, number>();
      for (const c of snap.connections) {
        if (c.keyId) onlineByKey.set(c.keyId, (onlineByKey.get(c.keyId) ?? 0) + 1);
      }
      const keys = bridge.store.listApiKeys().map((k) => ({
        ...k,
        onlineClients: onlineByKey.get(k.keyId) ?? 0,
      }));
      sendJson(res, 200, { ok: true, keys });
      return true;
    }

    if (pathname === "/admin/api/keys" && method === "POST") {
      const body = await readJsonBody(req);
      const created = bridge.store.createApiKey(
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
            allowedAccounts: body.allowedAccounts as
              | Partial<Record<AgentEngineKind, string[]>>
              | undefined,
            defaultAccounts: body.defaultAccounts as
              | Partial<Record<AgentEngineKind, string>>
              | undefined,
          }),
          ...(typeof body.allowSharedSkills === "boolean"
            ? { allowSharedSkills: body.allowSharedSkills }
            : {}),
          ...(typeof body.allowSharedMcps === "boolean"
            ? { allowSharedMcps: body.allowSharedMcps }
            : {}),
          ...(typeof body.allowLocalMcpBridge === "boolean"
            ? { allowLocalMcpBridge: body.allowLocalMcpBridge }
            : {}),
          maxConcurrentSessions:
            typeof body.maxConcurrentSessions === "number" ? body.maxConcurrentSessions : 4,
          dailyTokenLimit: typeof body.dailyTokenLimit === "number" ? body.dailyTokenLimit : 0,
          monthlyTokenLimit:
            typeof body.monthlyTokenLimit === "number" ? body.monthlyTokenLimit : 0,
          allowedIps: Array.isArray(body.allowedIps) ? body.allowedIps.map(String) : [],
        },
        clientIp,
      );
      sendJson(res, 201, { ok: true, key: created.record, apiKey: created.apiKey });
      return true;
    }

    const keyMatch = /^\/admin\/api\/keys\/([^/]+)$/.exec(pathname);
    if (keyMatch && method === "PATCH") {
      const keyId = decodeURIComponent(keyMatch[1]!);
      const body = await readJsonBody(req);
      const updated = bridge.store.updateApiKey(
        keyId,
        {
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.note === "string" ? { note: body.note } : {}),
          ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          ...(body.expiresAt !== undefined
            ? {
                expiresAt:
                  typeof body.expiresAt === "string" && body.expiresAt.trim()
                    ? body.expiresAt
                    : null,
              }
            : {}),
          ...(Array.isArray(body.allowedEngines)
            ? {
                allowedEngines: body.allowedEngines.filter(
                  (e) => e === "codex" || e === "claude" || e === "agy",
                ) as AgentEngineKind[],
              }
            : {}),
          ...(body.allowedAccounts !== undefined
            ? {
                allowedAccounts: body.allowedAccounts as Partial<Record<AgentEngineKind, string[]>>,
              }
            : {}),
          ...(body.defaultAccounts !== undefined
            ? {
                defaultAccounts: body.defaultAccounts as Partial<Record<AgentEngineKind, string>>,
              }
            : {}),
          ...(typeof body.allowSharedSkills === "boolean"
            ? { allowSharedSkills: body.allowSharedSkills }
            : {}),
          ...(typeof body.allowSharedMcps === "boolean"
            ? { allowSharedMcps: body.allowSharedMcps }
            : {}),
          ...(typeof body.allowLocalMcpBridge === "boolean"
            ? { allowLocalMcpBridge: body.allowLocalMcpBridge }
            : {}),
          ...(typeof body.maxConcurrentSessions === "number"
            ? { maxConcurrentSessions: body.maxConcurrentSessions }
            : {}),
          ...(typeof body.dailyTokenLimit === "number"
            ? { dailyTokenLimit: body.dailyTokenLimit }
            : {}),
          ...(typeof body.monthlyTokenLimit === "number"
            ? { monthlyTokenLimit: body.monthlyTokenLimit }
            : {}),
          ...(Array.isArray(body.allowedIps) ? { allowedIps: body.allowedIps.map(String) } : {}),
        },
        clientIp,
      );
      // If key was disabled, expired, or its IP/engine/account policy changed, immediately re-enforce on live connections & leases! (Fixes P0-01 & P0-02!)
      if (body.enabled === false) {
        await bridge.forceDisconnectKey(keyId);
      } else {
        if (body.allowedIps !== undefined || body.expiresAt !== undefined) {
          await bridge.enforcePolicyOnActiveConnections();
        }
        if (body.allowedEngines !== undefined || body.allowedAccounts !== undefined) {
          await bridge.enforceAccountPolicyOnLeases();
        }
        if (body.allowLocalMcpBridge === false) {
          bridge.enforceLocalMcpPolicyOnActiveLeases();
        }
      }
      sendJson(res, 200, { ok: true, key: updated });
      return true;
    }

    if (keyMatch && method === "DELETE") {
      const keyId = decodeURIComponent(keyMatch[1]!);
      const hardDelete = parsedUrl.searchParams.get("hard") === "true";
      // P0-01: Commit revoke/delete SYNCHRONOUSLY FIRST so no reconnect can slip in while async close awaits!
      const ok = hardDelete
        ? bridge.store.deleteApiKey(keyId, clientIp)
        : bridge.store.revokeApiKey(keyId, clientIp);
      const kick = await bridge.forceDisconnectKey(keyId);
      sendJson(res, 200, { ok, ...kick });
      return true;
    }

    // 6. Active & Historical Sessions
    if (pathname === "/admin/api/sessions" && method === "GET") {
      const snap = bridge.getOverviewSnapshot();
      const keyId = parsedUrl.searchParams.get("keyId") ?? undefined;
      const engine = parsedUrl.searchParams.get("engine") ?? undefined;
      const status = parsedUrl.searchParams.get("status") ?? undefined;
      const q = parsedUrl.searchParams.get("q") ?? undefined;
      const page = Number(parsedUrl.searchParams.get("page") ?? 1) || 1;
      const pageSize = Number(parsedUrl.searchParams.get("pageSize") ?? 30) || 30;
      const paged = bridge.store.querySessionHistory({
        ...optionalFields({ keyId, engine, status, q }),
        page,
        pageSize,
        summarize: true,
      });
      sendJson(res, 200, {
        ok: true,
        connections: snap.connections,
        activeLeases: snap.leases,
        history: paged.items,
        total: paged.total,
        page: paged.page,
        pageSize: paged.pageSize,
        totalPages: paged.totalPages,
      });
      return true;
    }

    const sessDetailMatch = /^\/admin\/api\/sessions\/([^/]+)$/.exec(pathname);
    if (sessDetailMatch && method === "GET") {
      const turnId = decodeURIComponent(sessDetailMatch[1]!);
      const entry = bridge.store.getSessionEntryById(turnId);
      if (!entry) {
        sendJson(res, 404, { ok: false, error: "Session entry not found" });
        return true;
      }
      sendJson(res, 200, { ok: true, entry });
      return true;
    }

    // 6b. Cloud Sync Snapshots (Admin list / download / delete)
    if (pathname === "/admin/api/sync/snapshots" && method === "GET") {
      const keyId = parsedUrl.searchParams.get("keyId") ?? undefined;
      sendJson(res, 200, {
        ok: true,
        enabled: bridge.store.getSwitches().enableCloudSync,
        maxSnapshotsPerKey: bridge.store.getGlobalQuota().maxSnapshotsPerKey,
        snapshots: bridge.store.listSyncSnapshots(keyId),
      });
      return true;
    }

    const syncSnapMatch = /^\/admin\/api\/sync\/snapshots\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (syncSnapMatch && method === "GET") {
      const keyId = decodeURIComponent(syncSnapMatch[1]!);
      const snapshotId = decodeURIComponent(syncSnapMatch[2]!);
      const found = bridge.store.readSyncSnapshot(keyId, snapshotId);
      if (!found) {
        sendJson(res, 404, { ok: false, error: "Snapshot not found" });
        return true;
      }
      res.writeHead(200, {
        "content-type": "application/gzip",
        "content-length": String(found.payloadGzip.length),
        "content-disposition": `attachment; filename="${found.meta.snapshotId}.tar.gz"`,
        "x-t3rw-sha256": found.meta.sha256,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(found.payloadGzip);
      return true;
    }

    if (syncSnapMatch && method === "DELETE") {
      const keyId = decodeURIComponent(syncSnapMatch[1]!);
      const snapshotId = decodeURIComponent(syncSnapMatch[2]!);
      const removed = bridge.store.deleteSyncSnapshot(keyId, snapshotId, "admin", clientIp);
      sendJson(res, 200, { ok: removed });
      return true;
    }

    if (pathname === "/admin/api/sessions/terminate" && method === "POST") {
      const body = await readJsonBody(req);
      if (typeof body.leaseId === "string" && body.leaseId) {
        const termRes = await bridge.forceTerminateLease(body.leaseId);
        bridge.store.safeRecordAudit(
          "session",
          "lease.force_terminated",
          termRes.ok ? "warn" : "error",
          "admin",
          clientIp,
          termRes.ok ? body.leaseId : `${body.leaseId} (${termRes.error ?? "close failed"})`,
        );
        sendJson(res, termRes.ok ? 200 : 500, {
          ok: termRes.ok,
          closed: termRes.ok,
          ...(termRes.error ? { error: termRes.error } : {}),
        });
        return true;
      }
      if (typeof body.ownerId === "string" && body.ownerId) {
        const resKick = await bridge.forceDisconnectOwner(body.ownerId);
        bridge.store.recordAudit(
          "session",
          "client.force_disconnected",
          "warn",
          "admin",
          clientIp,
          body.ownerId,
        );
        sendJson(res, 200, { ok: true, ...resKick });
        return true;
      }
      sendJson(res, 400, { ok: false, error: "leaseId or ownerId is required" });
      return true;
    }

    // 7. Token Usage Analytics, Raw Usage Records & Quota Recovery
    if (pathname === "/admin/api/usage" && method === "GET") {
      const rq = parseUsageRangeParams();
      sendJson(res, 200, { ok: true, days: rq.days ?? 14, ...bridge.store.getUsageAnalytics(rq) });
      return true;
    }

    if (pathname === "/admin/api/rpc-latency" && method === "GET") {
      const rq = parseUsageRangeParams();
      sendJson(res, 200, {
        ok: true,
        days: rq.days ?? 14,
        ...bridge.store.getRpcLatencyAnalytics(rq),
      });
      return true;
    }

    if (pathname === "/admin/api/usage/records" && method === "GET") {
      const rq = parseUsageRangeParams();
      const engine = parsedUrl.searchParams.get("engine") || undefined;
      const model = parsedUrl.searchParams.get("model") || undefined;
      const keyId = parsedUrl.searchParams.get("keyId") || undefined;
      const status = parsedUrl.searchParams.get("status") || undefined;
      const q = parsedUrl.searchParams.get("q") || undefined;
      const page = Number(parsedUrl.searchParams.get("page") ?? 1) || 1;
      const pageSize = Number(parsedUrl.searchParams.get("pageSize") ?? 25) || 25;
      sendJson(res, 200, {
        ok: true,
        ...bridge.store.queryUsageRecords({
          ...rq,
          ...optionalFields({ engine, model, keyId, status, q }),
          page,
          pageSize,
        }),
      });
      return true;
    }

    if (pathname === "/admin/api/usage/export.csv" && method === "GET") {
      const rq = parseUsageRangeParams();
      const engine = parsedUrl.searchParams.get("engine") || undefined;
      const model = parsedUrl.searchParams.get("model") || undefined;
      const keyId = parsedUrl.searchParams.get("keyId") || undefined;
      const status = parsedUrl.searchParams.get("status") || undefined;
      const q = parsedUrl.searchParams.get("q") || undefined;
      const csvEsc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const header =
        "timestamp,engine,accountId,model,keyName,deviceName,clientIp,status,inputTokens,cachedTokens,cacheWriteTokens,cacheWrite1hTokens,outputTokens,totalTokens,contextTokens,durationMs,costUsd,savedCostUsd," +
        "toolRpcWallMs,rpcCount,unfinishedRpcCount,endReason,timingQuality,pricingSource,rateVersion,usageScope";

      res.writeHead(200, {
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
        "content-type": "text/csv; charset=utf-8",
        "x-t3rw-export-mode": "streaming",
        "content-disposition": `attachment; filename="t3-usage-${new Date().toISOString().slice(0, 10)}.csv"`,
      });

      const writeChunk = async (chunk: string) => {
        if (res.destroyed || res.writableEnded) return;
        if (!res.write(chunk, "utf8")) {
          await new Promise<void>((resolve) => {
            const done = () => {
              res.off("drain", done);
              res.off("close", done);
              resolve();
            };
            res.once("drain", done);
            res.once("close", done);
          });
        }
      };

      try {
        await writeChunk("\uFEFF" + header);
        await bridge.store.streamUsageRecordsForExport(
          {
            ...rq,
            ...optionalFields({ engine, model, keyId, status, q }),
            isAborted: () => res.destroyed || res.writableEnded,
          },
          async (u) => {
            const line = [
              u.ts,
              u.engine,
              u.accountId ?? "default",
              u.model,
              u.keyName,
              u.deviceName,
              u.clientIp,
              u.status,
              u.inputTokens,
              u.cachedTokens,
              u.cacheWriteTokens ?? 0,
              u.cacheWrite1hTokens ?? 0,
              u.outputTokens,
              u.totalTokens,
              u.contextTokens,
              u.durationMs,
              u.costUsd,
              u.savedCostUsd,
              u.toolRpcWallMs,
              u.toolRpcCount,
              u.unfinishedRpcCount,
              u.endReason,
              u.timingQuality,
              u.pricingSource,
              u.rateVersion,
              u.usageScope,
            ]
              .map(csvEsc)
              .join(",");
            await writeChunk("\r\n" + line);
          },
        );
        if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
      } catch (err) {
        if (!res.destroyed) {
          res.destroy(err instanceof Error ? err : new Error(String(err)));
        }
      }
      return true;
    }

    if (pathname === "/admin/api/quota/recover" && method === "POST") {
      const recovered = bridge.store.acknowledgeUnreconciledInflight(clientIp);
      sendJson(res, recovered ? 200 : 500, {
        ok: recovered,
        ...(recovered
          ? {}
          : { error: "Failed to persist recovered quota ledger; check host storage" }),
      });
      return true;
    }

    // 8. IP Policy & Audit Logs (with full server-side pagination, search, and multi-facet filtering)
    if (pathname === "/admin/api/security" && method === "GET") {
      const category = parsedUrl.searchParams.get("category") || undefined;
      const severity = parsedUrl.searchParams.get("severity") || undefined;
      const ip = parsedUrl.searchParams.get("ip") || undefined;
      const q = parsedUrl.searchParams.get("q") || undefined;
      const page = Number(parsedUrl.searchParams.get("page") ?? 1) || 1;
      const pageSize = Number(parsedUrl.searchParams.get("pageSize") ?? 50) || 50;
      const ipQ = parsedUrl.searchParams.get("ipQ") || undefined;
      const ipStatus = parsedUrl.searchParams.get("ipStatus") === "failures" ? "failures" : "all";
      const ipPageNum = Number(parsedUrl.searchParams.get("ipPage") ?? 1) || 1;
      const ipPageSize = Number(parsedUrl.searchParams.get("ipPageSize") ?? 20) || 20;

      const auditPage = bridge.store.queryAuditLogs({
        ...optionalFields({ category, severity, ip, q }),
        page,
        pageSize,
      });
      const ipPage = bridge.store.queryObservedIps({
        ...optionalFields({ q: ipQ }),
        status: ipStatus,
        page: ipPageNum,
        pageSize: ipPageSize,
      });
      sendJson(res, 200, {
        ok: true,
        enforceIpPolicy: bridge.store.getSwitches().enforceIpPolicy,
        ipPolicy: bridge.store.getIpPolicy(),
        observedIps: bridge.store.listObservedIps(),
        auditLogs: auditPage.items,
        auditPage,
        ipPage,
      });
      return true;
    }

    if (pathname === "/admin/api/audit" && method === "GET") {
      const category = parsedUrl.searchParams.get("category") || undefined;
      const severity = parsedUrl.searchParams.get("severity") || undefined;
      const ip = parsedUrl.searchParams.get("ip") || undefined;
      const q = parsedUrl.searchParams.get("q") || undefined;
      const page = Number(parsedUrl.searchParams.get("page") ?? 1) || 1;
      const pageSize = Number(parsedUrl.searchParams.get("pageSize") ?? 50) || 50;
      sendJson(res, 200, {
        ok: true,
        ...bridge.store.queryAuditLogs({
          ...optionalFields({ category, severity, ip, q }),
          page,
          pageSize,
        }),
      });
      return true;
    }

    if (pathname === "/admin/api/ip-policy/mode" && method === "POST") {
      const body = await readJsonBody(req);
      const mode = body.mode === "whitelist" ? "whitelist" : "blacklist";
      const ipPolicy = bridge.store.setIpPolicyMode(mode, clientIp);
      await bridge.enforcePolicyOnActiveConnections();
      sendJson(res, 200, { ok: true, ipPolicy });
      return true;
    }

    if (pathname === "/admin/api/ip-policy/rules" && method === "POST") {
      const body = await readJsonBody(req);
      const list = body.list === "whitelist" ? "whitelist" : "blacklist";
      const rule = bridge.store.addIpRule(
        list,
        String(body.cidr ?? ""),
        String(body.note ?? ""),
        clientIp,
      );
      await bridge.enforcePolicyOnActiveConnections();
      sendJson(res, 201, { ok: true, rule, ipPolicy: bridge.store.getIpPolicy() });
      return true;
    }

    const ipRuleMatch = /^\/admin\/api\/ip-policy\/rules\/(blacklist|whitelist)\/([^/]+)$/.exec(
      pathname,
    );
    if (ipRuleMatch && method === "DELETE") {
      const list = ipRuleMatch[1] as "blacklist" | "whitelist";
      const ruleId = decodeURIComponent(ipRuleMatch[2]!);
      const removed = bridge.store.removeIpRule(list, ruleId, clientIp);
      // P1-R2-10: Removing a whitelist rule must immediately re-evaluate active connections!
      if (removed) {
        await bridge.enforcePolicyOnActiveConnections();
      }
      sendJson(res, 200, { ok: removed, ipPolicy: bridge.store.getIpPolicy() });
      return true;
    }

    // 9. Engines, Multi-Account Profiles & Headless Login Management
    if (pathname === "/admin/api/engines" && method === "GET") {
      const snap = bridge.getOverviewSnapshot();
      const sw = bridge.store.getSwitches();
      sendJson(res, 200, {
        ok: true,
        engines: snap.engines,
        egress: snap.egress,
        authStatus: bridge.loginManager.inspectAuthStatus(bridge.getAuthStatusInput()),
        accounts: bridge.listEngineAccountViews(),
        loginJobs: bridge.loginManager.listJobs(),
        enginesEnabled: sw.enginesEnabled,
        autoRefreshOAuthTokens: sw.autoRefreshOAuthTokens !== false,
      });
      return true;
    }

    if (pathname === "/admin/api/engines/accounts" && method === "GET") {
      sendJson(res, 200, { ok: true, accounts: bridge.listEngineAccountViews() });
      return true;
    }

    if (pathname === "/admin/api/engines/accounts" && method === "POST") {
      const body = await readJsonBody(req);
      const engine =
        body.engine === "codex" || body.engine === "claude" || body.engine === "agy"
          ? body.engine
          : null;
      if (!engine) {
        sendJson(res, 400, { ok: false, error: 'engine must be "codex", "claude", or "agy"' });
        return true;
      }
      const rawAccountId = typeof body.accountId === "string" ? body.accountId : "";
      const rawLabel = typeof body.label === "string" ? body.label : undefined;
      const rawNote = typeof body.note === "string" ? body.note : undefined;
      const explicitClean = rawAccountId.trim().toLowerCase();
      const isExplicit = Boolean(
        explicitClean && explicitClean !== "default" && isValidAccountId(explicitClean),
      );
      let account!: EngineAccountProfile;
      for (;;) {
        const candidateId = bridge.store.resolveAccountIdForCreate({
          engine,
          accountId: rawAccountId,
          ...optionalFields({ label: rawLabel }),
        });
        const created = await withAccountMutationLock(engine, candidateId, async () => {
          if (!isExplicit && bridge.store.getAccount(engine, candidateId)) {
            return null;
          }
          return bridge.store.createAccount(
            {
              engine,
              accountId: candidateId,
              label: rawLabel?.trim() || rawAccountId.trim() || candidateId,
              ...optionalFields({ note: rawNote }),
            },
            clientIp,
          );
        });
        if (created) {
          account = created;
          break;
        }
      }
      sendJson(res, 201, { ok: true, account, accounts: bridge.listEngineAccountViews() });
      return true;
    }

    const acctImportMatch =
      /^\/admin\/api\/engines\/accounts\/(codex|claude|agy)\/([^/]+)\/import-auth$/.exec(pathname);
    if (acctImportMatch && method === "POST") {
      const engine = acctImportMatch[1] as AgentEngineKind;
      const accountId = decodeURIComponent(acctImportMatch[2]!);
      if (engine !== "codex") {
        sendJson(res, 400, {
          ok: false,
          error: "JSON credential import is currently supported for codex only",
        });
        return true;
      }
      const body = await readJsonBody(req, 256 * 1024);
      const rawJson =
        typeof body.authJson === "string"
          ? body.authJson
          : body.authJson && typeof body.authJson === "object"
            ? JSON.stringify(body.authJson)
            : "";
      if (!rawJson.trim()) {
        sendJson(res, 400, { ok: false, error: "authJson is required" });
        return true;
      }
      const imported = await withAccountMutationLock(engine, accountId, async () =>
        bridge.importCodexAuthJson(accountId, rawJson, clientIp),
      );
      sendJson(res, 200, { ok: true, imported, accounts: bridge.listEngineAccountViews() });
      return true;
    }

    const claudeSetupTokenMatch =
      /^\/admin\/api\/engines\/accounts\/claude\/([^/]+)\/setup-token$/.exec(pathname);
    if (claudeSetupTokenMatch && (method === "POST" || method === "DELETE")) {
      const rawAccountId = decodeURIComponent(claudeSetupTokenMatch[1]!);
      if (!rawAccountId.trim() || !isValidAccountId(rawAccountId.trim().toLowerCase())) {
        sendJson(res, 400, { ok: false, error: "Invalid accountId format" });
        return true;
      }
      const accountId = rawAccountId.trim().toLowerCase();
      if (method === "DELETE") {
        const cleared = await withAccountMutationLock("claude", accountId, async () =>
          bridge.clearClaudeSetupToken(accountId, clientIp),
        );
        sendJson(res, 200, { ok: true, ...cleared, accounts: bridge.listEngineAccountViews() });
        return true;
      }
      const body = await readJsonBody(req, 32 * 1024);
      if (body.clear === true) {
        const cleared = await withAccountMutationLock("claude", accountId, async () =>
          bridge.clearClaudeSetupToken(accountId, clientIp),
        );
        sendJson(res, 200, { ok: true, ...cleared, accounts: bridge.listEngineAccountViews() });
        return true;
      }
      const token = typeof body.token === "string" ? body.token.trim() : "";
      if (!token) {
        sendJson(res, 400, { ok: false, error: "token is required (expected sk-ant-oat01-...)" });
        return true;
      }
      const saved = await withAccountMutationLock("claude", accountId, async () =>
        bridge.setClaudeSetupToken(accountId, token, clientIp),
      );
      sendJson(res, 200, { ok: true, saved, accounts: bridge.listEngineAccountViews() });
      return true;
    }

    const acctRefreshTokenMatch =
      /^\/admin\/api\/engines\/accounts\/(codex|claude|agy)\/([^/]+)\/refresh-token$/.exec(
        pathname,
      );
    if (acctRefreshTokenMatch && method === "POST") {
      const engine = acctRefreshTokenMatch[1] as AgentEngineKind;
      const rawAccountId = decodeURIComponent(acctRefreshTokenMatch[2]!);
      if (!rawAccountId.trim() || !isValidAccountId(rawAccountId.trim().toLowerCase())) {
        sendJson(res, 400, { ok: false, error: "Invalid accountId format" });
        return true;
      }
      const accountId = rawAccountId.trim().toLowerCase();
      // P1-R2-04: Hold mutation lock ONLY while validating & registering the single-flight Promise in a
      // non-thenable wrapper `{ promise }`, then await OUTSIDE the lock so concurrent HTTP calls coalesce!
      const handle = await withAccountMutationLock(engine, accountId, async () => {
        if (bridge.startRefreshEngineAccountToken) {
          return bridge.startRefreshEngineAccountToken(engine, accountId, clientIp);
        }
        return { promise: bridge.refreshEngineAccountToken(engine, accountId, clientIp) };
      });
      const outcome = await handle.promise;
      const ok = outcome.status !== "failed";
      sendJson(res, ok ? 200 : 502, {
        ok,
        ...(ok ? {} : { error: outcome.detail }),
        outcome,
        accounts: bridge.listEngineAccountViews(),
      });
      return true;
    }

    const acctMatch = /^\/admin\/api\/engines\/accounts\/(codex|claude|agy)\/([^/]+)$/.exec(
      pathname,
    );
    if (acctMatch && method === "PATCH") {
      const engine = acctMatch[1] as AgentEngineKind;
      const accountId = decodeURIComponent(acctMatch[2]!);
      const body = await readJsonBody(req);
      const updated = bridge.store.updateAccount(
        engine,
        accountId,
        {
          ...(typeof body.label === "string" ? { label: body.label } : {}),
          ...(typeof body.note === "string" ? { note: body.note } : {}),
          ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        },
        clientIp,
      );
      if (body.enabled === false) {
        await bridge.loginManager.cancelAccountJobs(engine, accountId);
        await bridge.enforceAccountPolicyOnLeases();
      }
      sendJson(res, 200, { ok: true, account: updated, accounts: bridge.listEngineAccountViews() });
      return true;
    }

    if (acctMatch && method === "DELETE") {
      const engine = acctMatch[1] as AgentEngineKind;
      const accountId = decodeURIComponent(acctMatch[2]!);
      const keepFiles = parsedUrl.searchParams.get("keepFiles") === "1";
      // P1-02: Hold per-account mutation lock across cancel -> delete -> lease enforce -> authDir removal
      // so a concurrent recreate + import can NEVER race and lose newly imported credentials!
      const delOutcome = await withAccountMutationLock(engine, accountId, async () => {
        await bridge.loginManager.cancelAccountJobs(engine, accountId);
        if (bridge.loginManager.hasActiveJob(engine, accountId)) {
          return { conflict: true as const, deleted: false };
        }
        const deleted = bridge.store.deleteAccount(engine, accountId, clientIp);
        if (deleted) {
          await bridge.enforceAccountPolicyOnLeases();
          if (!keepFiles) {
            await bridge.deleteAccountAuthDir(engine, accountId);
          }
        }
        return { conflict: false as const, deleted };
      });
      if (delOutcome.conflict) {
        sendJson(res, 409, {
          ok: false,
          error: `Cannot delete ${engine} account "${accountId}" while a login session is active`,
        });
        return true;
      }
      sendJson(res, delOutcome.deleted ? 200 : 404, {
        ok: delOutcome.deleted,
        accounts: bridge.listEngineAccountViews(),
      });
      return true;
    }

    if (pathname === "/admin/api/engines/limits" && (method === "GET" || method === "POST")) {
      const body = method === "POST" ? await readJsonBody(req) : {};
      const engineParam =
        (typeof body.engine === "string" ? body.engine : parsedUrl.searchParams.get("engine")) ??
        "";
      const accountParam =
        (typeof body.accountId === "string"
          ? body.accountId
          : parsedUrl.searchParams.get("accountId")) ?? "";
      const forceRefresh =
        method === "POST" || parsedUrl.searchParams.get("refresh") === "1" || body.refresh === true;

      const allViews = bridge.listEngineAccountViews();
      const targets = allViews.filter((a) => {
        if (engineParam && a.engine !== engineParam) return false;
        if (accountParam && a.accountId !== accountParam) return false;
        return a.enabled && (a.authenticated || Boolean(accountParam));
      });
      const results = await Promise.all(
        targets.map((a) => bridge.probeEngineAccountLimits(a.engine, a.accountId, forceRefresh)),
      );
      sendJson(res, 200, { ok: true, limits: results, accounts: bridge.listEngineAccountViews() });
      return true;
    }

    if (pathname === "/admin/api/engines/verify-egress" && method === "POST") {
      const egress = await bridge.forceVerifyEgress();
      sendJson(res, 200, { ok: true, egress });
      return true;
    }

    if (pathname === "/admin/api/engines/login/start" && method === "POST") {
      const body = await readJsonBody(req);
      const engine =
        body.engine === "codex" || body.engine === "claude" || body.engine === "agy"
          ? body.engine
          : null;
      if (!engine) {
        sendJson(res, 400, { ok: false, error: 'engine must be "codex", "claude", or "agy"' });
        return true;
      }
      let requestedAccountId = "default";
      if (body.accountId !== undefined) {
        if (typeof body.accountId !== "string" || !body.accountId.trim()) {
          sendJson(res, 400, {
            ok: false,
            error: "accountId must be a non-empty string when provided",
          });
          return true;
        }
        requestedAccountId = body.accountId.trim().toLowerCase();
        if (!isValidAccountId(requestedAccountId)) {
          sendJson(res, 400, { ok: false, error: "Invalid accountId format" });
          return true;
        }
      }
      let requestedMode: HeadlessLoginMode = "oauth";
      if (body.mode !== undefined) {
        if (body.mode !== "oauth" && body.mode !== "setup-token") {
          sendJson(res, 400, { ok: false, error: 'mode must be "oauth" or "setup-token"' });
          return true;
        }
        requestedMode = body.mode;
      }
      if (requestedMode === "setup-token" && engine !== "claude") {
        sendJson(res, 400, { ok: false, error: "setup-token mode is only supported for claude" });
        return true;
      }
      const { target, job } = await withAccountMutationLock(
        engine,
        requestedAccountId,
        async () => {
          const resolved = bridge.getEngineLoginTarget(engine, requestedAccountId);
          const started = await bridge.loginManager.startHeadlessLogin({
            engine,
            accountId: resolved.accountId,
            mode: requestedMode,
            executable: resolved.executable,
            authDir: resolved.authDir,
            egressGuard: bridge.getEgressGuard(),
            allowDirectEgress: bridge.allowDirectEgress(),
          });
          return { target: resolved, job: started };
        },
      );
      bridge.store.recordAudit(
        "engine",
        `engine.login_started`,
        "info",
        "admin",
        clientIp,
        `Started headless ${requestedMode} login for ${engine}/${target.accountId} (${job.jobId})`,
      );
      sendJson(res, 200, { ok: true, job });
      return true;
    }

    if (pathname === "/admin/api/engines/login/submit" && method === "POST") {
      const body = await readJsonBody(req);
      const jobId = String(body.jobId ?? "");
      const code = String(body.code ?? "");
      if (!jobId || !code) {
        sendJson(res, 400, { ok: false, error: "jobId and code are required" });
        return true;
      }
      const job = bridge.loginManager.submitLoginCode(jobId, code);
      bridge.store.recordAudit(
        "engine",
        "engine.login_code_submitted",
        "info",
        "admin",
        clientIp,
        `Submitted OAuth code for ${jobId}`,
      );
      sendJson(res, 200, { ok: true, job });
      return true;
    }

    if (pathname === "/admin/api/engines/login/cancel" && method === "POST") {
      const body = await readJsonBody(req);
      const job = await bridge.loginManager.cancelJob(String(body.jobId ?? ""));
      sendJson(res, 200, { ok: Boolean(job), job });
      return true;
    }

    // 9b. Team Shared Skills & Shared HTTP/SSE MCP Catalog
    if (pathname === "/admin/api/catalog" && method === "GET") {
      sendJson(res, 200, {
        ok: true,
        allowClientLocalMcpBridge: bridge.store.getSwitches().allowClientLocalMcpBridge !== false,
        skills: bridge.store.listSharedSkills(),
        mcps: bridge.store.listSharedMcpsPublic(),
      });
      return true;
    }

    if (pathname === "/admin/api/catalog/skills" && method === "POST") {
      const body = await readJsonBody(req, 320 * 1024);
      const skill = bridge.store.upsertSharedSkill(
        {
          slug: String(body.slug ?? ""),
          name: String(body.name ?? ""),
          description: typeof body.description === "string" ? body.description : "",
          content: String(body.content ?? ""),
          enabled: typeof body.enabled === "boolean" ? body.enabled : true,
          ...(Array.isArray(body.engines) ? { engines: body.engines as AgentEngineKind[] } : {}),
        },
        clientIp,
      );
      sendJson(res, 201, { ok: true, skill });
      return true;
    }

    const skillMatch = /^\/admin\/api\/catalog\/skills\/([^/]+)$/.exec(pathname);
    if (skillMatch && method === "PATCH") {
      const id = decodeURIComponent(skillMatch[1]!);
      // P1-04: Read full JSON body BEFORE reading store state so concurrent PATCH/DELETE never lose updates or resurrect records!
      const body = await readJsonBody(req, 320 * 1024);
      const skill = bridge.store.patchSharedSkill(
        id,
        {
          ...(typeof body.slug === "string" ? { slug: body.slug } : {}),
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.description === "string" ? { description: body.description } : {}),
          ...(typeof body.content === "string" ? { content: body.content } : {}),
          ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          ...(Array.isArray(body.engines) ? { engines: body.engines as AgentEngineKind[] } : {}),
        },
        clientIp,
      );
      if (!skill) {
        sendJson(res, 404, { ok: false, error: `Shared skill not found: ${id}` });
        return true;
      }
      sendJson(res, 200, { ok: true, skill });
      return true;
    }

    if (skillMatch && method === "DELETE") {
      const id = decodeURIComponent(skillMatch[1]!);
      const deleted = bridge.store.deleteSharedSkill(id, clientIp);
      sendJson(res, deleted ? 200 : 404, { ok: deleted });
      return true;
    }

    if (pathname === "/admin/api/catalog/mcps" && method === "POST") {
      const body = await readJsonBody(req);
      const mcp = bridge.store.upsertSharedMcp(
        {
          slug: String(body.slug ?? ""),
          name: String(body.name ?? ""),
          url: String(body.url ?? ""),
          ...(body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)
            ? { headers: body.headers as Record<string, string> }
            : {}),
          enabled: typeof body.enabled === "boolean" ? body.enabled : true,
          ...(Array.isArray(body.engines) ? { engines: body.engines as AgentEngineKind[] } : {}),
        },
        clientIp,
      );
      sendJson(res, 201, { ok: true, mcp });
      return true;
    }

    const mcpMatch = /^\/admin\/api\/catalog\/mcps\/([^/]+)$/.exec(pathname);
    if (mcpMatch && method === "PATCH") {
      const id = decodeURIComponent(mcpMatch[1]!);
      // P1-04: Read full JSON body BEFORE reading store state!
      const body = await readJsonBody(req);
      const mcp = bridge.store.patchSharedMcp(
        id,
        {
          ...(typeof body.slug === "string" ? { slug: body.slug } : {}),
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.url === "string" ? { url: body.url } : {}),
          ...(body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)
            ? { headers: body.headers as Record<string, string> }
            : {}),
          ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          ...(Array.isArray(body.engines) ? { engines: body.engines as AgentEngineKind[] } : {}),
        },
        clientIp,
      );
      if (!mcp) {
        sendJson(res, 404, { ok: false, error: `Shared MCP not found: ${id}` });
        return true;
      }
      sendJson(res, 200, { ok: true, mcp });
      return true;
    }

    if (mcpMatch && method === "DELETE") {
      const id = decodeURIComponent(mcpMatch[1]!);
      const deleted = bridge.store.deleteSharedMcp(id, clientIp);
      sendJson(res, deleted ? 200 : 404, { ok: deleted });
      return true;
    }

    // 10. System Switches, Global Quotas & Record Maintenance
    if (pathname === "/admin/api/settings" && method === "GET") {
      sendJson(res, 200, {
        ok: true,
        switches: bridge.store.getSwitches(),
        globalQuota: bridge.store.getGlobalQuota(),
        hostDefaults: bridge.getHostDefaults(),
        ledgerHealth: bridge.store.getQuotaLedgerHealth(),
      });
      return true;
    }

    if (pathname === "/admin/api/settings" && method === "PATCH") {
      const body = await readJsonBody(req);
      // P1-R2-04: Validate & commit switches + globalQuota as ONE atomic transaction!
      const updated = bridge.store.updateSettingsAtomic(
        {
          ...(body.switches ? { switches: body.switches as Record<string, unknown> } : {}),
          ...(body.globalQuota ? { globalQuota: body.globalQuota as Record<string, unknown> } : {}),
        },
        clientIp,
      );
      if (updated.switches.recordConversationTranscripts === false) {
        bridge.purgeActiveTurnTranscripts();
      }
      let nativeWorkspaces: { removed: number; failed: number; deferred: number } | undefined;
      if (updated.switches.persistNativeSessionHistory === false && bridge.purgeNativeWorkspaces) {
        try {
          nativeWorkspaces = await bridge.purgeNativeWorkspaces();
        } catch (err) {
          nativeWorkspaces = { removed: 0, failed: 1, deferred: 0 };
          bridge.store.safeRecordAudit(
            "admin",
            "native_workspaces.purge_failed",
            "error",
            "admin",
            clientIp,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      if (body.switches && (body.switches as Record<string, unknown>).enforceIpPolicy === true) {
        await bridge.enforcePolicyOnActiveConnections();
      }
      if (updated.switches.allowClientLocalMcpBridge === false) {
        bridge.enforceLocalMcpPolicyOnActiveLeases();
      }
      sendJson(res, 200, {
        ok: (nativeWorkspaces?.failed ?? 0) === 0,
        switches: updated.switches,
        globalQuota: updated.globalQuota,
        ...(nativeWorkspaces ? { nativeWorkspaces } : {}),
        ...((nativeWorkspaces?.failed ?? 0) > 0
          ? { error: `Failed to purge ${nativeWorkspaces!.failed} native workspace cache dir(s)` }
          : {}),
      });
      return true;
    }

    if (pathname === "/admin/api/records/clear" && method === "POST") {
      const body = await readJsonBody(req);
      const scope =
        body.scope === "usage" ||
        body.scope === "sessions" ||
        body.scope === "audit" ||
        body.scope === "all"
          ? body.scope
          : null;
      if (!scope) {
        sendJson(res, 400, { ok: false, error: "scope must be usage, sessions, audit, or all" });
        return true;
      }
      const cleared = bridge.store.clearRecords(scope, clientIp);
      if (cleared.error) {
        sendJson(res, 503, {
          ok: false,
          ...cleared,
          ledgerHealth: bridge.store.getQuotaLedgerHealth(),
        });
        return true;
      }
      if (scope === "sessions" || scope === "all") {
        bridge.purgeActiveTurnTranscripts();
      }
      let nativeCleanup: { removed: number; failed: number; deferred: number } | undefined;
      if ((scope === "sessions" || scope === "all") && bridge.purgeNativeWorkspaces) {
        try {
          nativeCleanup = await bridge.purgeNativeWorkspaces();
        } catch {
          nativeCleanup = { removed: 0, failed: 1, deferred: 0 };
        }
      }
      const hasFailures = cleared.failedFiles > 0 || (nativeCleanup?.failed ?? 0) > 0;
      sendJson(res, hasFailures ? 500 : 200, {
        ok: !hasFailures,
        ...cleared,
        ...(nativeCleanup ? { nativeWorkspaces: nativeCleanup } : {}),
        ...(hasFailures
          ? {
              error: `Partial failure clearing records (failedFiles=${cleared.failedFiles}, failedWorkspaces=${nativeCleanup?.failed ?? 0})`,
            }
          : {}),
      });
      return true;
    }

    if (pathname === "/admin/api/records/export" && method === "GET") {
      const range = parseUsageRangeParams();
      const usage = bridge.store.getUsageAnalytics(
        range.range || range.days ? range : { range: "all" },
      );
      sendJson(
        res,
        200,
        {
          exportedAt: new Date().toISOString(),
          hostName: bridge.hostName,
          switches: bridge.store.getSwitches(),
          ipPolicy: bridge.store.getIpPolicy(),
          globalQuota: bridge.store.getGlobalQuota(),
          keys: bridge.store.listApiKeys(),
          usage,
          ...bridge.store.exportHistory(usage.range),
        },
        {
          "content-disposition": `attachment; filename="t3-remote-host-export-${new Date().toISOString().slice(0, 10)}.json"`,
        },
      );
      return true;
    }

    sendJson(res, 404, { ok: false, error: "Admin endpoint not found" });
    return true;
  } catch (err: unknown) {
    const statusCode =
      typeof (err as { statusCode?: unknown })?.statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 400;
    sendJson(res, statusCode, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
    return true;
  }
}
