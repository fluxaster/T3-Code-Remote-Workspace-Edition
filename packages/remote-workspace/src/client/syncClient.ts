import * as crypto from "node:crypto";
import * as os from "node:os";
import {
  decodeRemoteAccessKey,
  encodeRemoteAccessKey,
  normalizeRemoteHostWsUrl,
} from "../protocol/accessKey.ts";
import type { CloudSyncSnapshotMeta } from "../host/adminStore.ts";
export type { CloudSyncSnapshotMeta };
import type {
  AgentEngineKind,
  RemoteAccountSummary,
  RemoteProviderLimitsSnapshot,
  SharedMcpMeta,
  SharedSkillMeta,
} from "../protocol/types.ts";

export interface RemoteSyncClientConfig {
  serverUrl: string;
  accessKey: string;
  clientId?: string;
  deviceName?: string;
}

export function deriveRemoteHostHttpBase(serverUrl: string): string {
  const wsUrl = normalizeRemoteHostWsUrl(serverUrl);
  const parsed = new URL(wsUrl);
  parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
  parsed.pathname = parsed.pathname.replace(/\/ws$/i, "") || "/";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/+$/, "");
}

function buildSyncHeaders(cfg: RemoteSyncClientConfig): Record<string, string> {
  const decoded = decodeRemoteAccessKey(cfg.accessKey, cfg.clientId);
  if (!decoded) {
    throw new Error("Invalid Remote Workspace accessKey");
  }
  const bearer =
    decoded.kind === "api-key"
      ? decoded.token
      : encodeRemoteAccessKey(decoded.deviceId, decoded.token);
  const clientId = decoded.deviceId || cfg.clientId?.trim() || os.hostname();
  return {
    Authorization: `Bearer ${bearer}`,
    "X-T3RW-Client-Id": clientId,
    "X-T3RW-Device-Name": encodeURIComponent(cfg.deviceName?.trim() || os.hostname()),
  };
}

export interface RemoteQuotaTelemetry {
  keyId: string;
  keyName: string;
  enforceQuotas: boolean;
  todayTokens: number;
  todayRequests: number;
  monthTokens: number;
  monthRequests: number;
  dailyTokenLimit: number;
  monthlyTokenLimit: number;
  maxConcurrentSessions: number;
  activeSessions: number;
  globalTodayTokens: number;
  globalMonthTokens: number;
  globalDailyTokenLimit: number;
  globalMonthlyTokenLimit: number;
  avgTokensPerSec: number;
  lastTurnTps: number;
  cacheHitRate: number;
  lastTurnCacheHitRate: number;
}

export async function fetchRemoteQuotaTelemetry(cfg: RemoteSyncClientConfig): Promise<{
  hostId: string;
  hostName: string;
  quota: RemoteQuotaTelemetry;
}> {
  const base = deriveRemoteHostHttpBase(cfg.serverUrl);
  const resp = await fetch(`${base}/api/sync/quota`, {
    method: "GET",
    headers: buildSyncHeaders(cfg),
  });
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    hostId?: string;
    hostName?: string;
    quota?: RemoteQuotaTelemetry;
  };
  if (!resp.ok || !data.ok || !data.quota) {
    throw new Error(data.error || `Failed to fetch remote quota (HTTP ${resp.status})`);
  }
  return {
    hostId: data.hostId ?? "",
    hostName: data.hostName ?? "",
    quota: data.quota,
  };
}

export async function fetchRemoteAccounts(cfg: RemoteSyncClientConfig): Promise<{
  hostId: string;
  hostName: string;
  accounts: RemoteAccountSummary[];
}> {
  const base = deriveRemoteHostHttpBase(cfg.serverUrl);
  const resp = await fetch(`${base}/api/sync/accounts`, {
    method: "GET",
    headers: buildSyncHeaders(cfg),
  });
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    hostId?: string;
    hostName?: string;
    accounts?: RemoteAccountSummary[];
  };
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `Failed to fetch remote accounts (HTTP ${resp.status})`);
  }
  return {
    hostId: data.hostId ?? "",
    hostName: data.hostName ?? "",
    accounts: Array.isArray(data.accounts) ? data.accounts : [],
  };
}

export async function fetchRemoteSharedCatalog(
  cfg: RemoteSyncClientConfig,
  opts?: { engine?: AgentEngineKind },
): Promise<{
  hostId: string;
  hostName: string;
  allowLocalMcpBridge: boolean;
  skills: SharedSkillMeta[];
  mcps: SharedMcpMeta[];
}> {
  const base = deriveRemoteHostHttpBase(cfg.serverUrl);
  const suffix = opts?.engine ? `?engine=${encodeURIComponent(opts.engine)}` : "";
  const resp = await fetch(`${base}/api/sync/shared-catalog${suffix}`, {
    method: "GET",
    headers: buildSyncHeaders(cfg),
  });
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    hostId?: string;
    hostName?: string;
    allowLocalMcpBridge?: boolean;
    skills?: SharedSkillMeta[];
    mcps?: SharedMcpMeta[];
  };
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `Failed to fetch remote shared catalog (HTTP ${resp.status})`);
  }
  return {
    hostId: data.hostId ?? "",
    hostName: data.hostName ?? "",
    allowLocalMcpBridge: data.allowLocalMcpBridge !== false,
    skills: Array.isArray(data.skills) ? data.skills : [],
    mcps: Array.isArray(data.mcps) ? data.mcps : [],
  };
}

export async function fetchRemoteProviderLimits(
  cfg: RemoteSyncClientConfig,
  opts?: { engine?: AgentEngineKind; accountId?: string; resolveDefault?: boolean; refresh?: boolean },
): Promise<{
  hostId: string;
  hostName: string;
  limits: RemoteProviderLimitsSnapshot[];
  snapshot?: RemoteProviderLimitsSnapshot;
}> {
  const base = deriveRemoteHostHttpBase(cfg.serverUrl);
  const qs = new URLSearchParams();
  if (opts?.engine) qs.set("engine", opts.engine);
  if (opts?.accountId) qs.set("accountId", opts.accountId);
  if (opts?.resolveDefault) qs.set("resolveDefault", "1");
  if (opts?.refresh) qs.set("refresh", "1");
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const resp = await fetch(`${base}/api/sync/provider-limits${suffix}`, {
    method: "GET",
    headers: buildSyncHeaders(cfg),
  });
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    hostId?: string;
    hostName?: string;
    limits?: RemoteProviderLimitsSnapshot[];
    snapshot?: RemoteProviderLimitsSnapshot;
  };
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `Failed to fetch remote provider limits (HTTP ${resp.status})`);
  }
  return {
    hostId: data.hostId ?? "",
    hostName: data.hostName ?? "",
    limits: Array.isArray(data.limits) ? data.limits : [],
    ...(data.snapshot ? { snapshot: data.snapshot } : {}),
  };
}

export async function runRemoteClaudeHistory(
  cfg: RemoteSyncClientConfig,
  input: {
    readonly method: "getSessionMessages" | "getSubagentMessages" | "forkSession";
    readonly sessionId: string;
    readonly accountId?: string | undefined;
    readonly options?: Record<string, unknown> | undefined;
  },
): Promise<unknown> {
  const base = deriveRemoteHostHttpBase(cfg.serverUrl);
  const resp = await fetch(`${base}/api/sync/claude-history`, {
    method: "POST",
    headers: {
      ...buildSyncHeaders(cfg),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      method: input.method,
      sessionId: input.sessionId,
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.options ? { options: input.options } : {}),
    }),
  });
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    result?: unknown;
  };
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `Remote Claude history operation failed (HTTP ${resp.status})`);
  }
  return data.result;
}

export async function listRemoteSyncSnapshots(cfg: RemoteSyncClientConfig): Promise<{
  enabled: boolean;
  keyId: string;
  keyName: string;
  snapshots: CloudSyncSnapshotMeta[];
}> {
  const base = deriveRemoteHostHttpBase(cfg.serverUrl);
  const resp = await fetch(`${base}/api/sync/snapshots`, {
    method: "GET",
    headers: buildSyncHeaders(cfg),
  });
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    enabled?: boolean;
    keyId?: string;
    keyName?: string;
    snapshots?: CloudSyncSnapshotMeta[];
  };
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `Failed to list cloud snapshots (HTTP ${resp.status})`);
  }
  return {
    enabled: Boolean(data.enabled),
    keyId: data.keyId ?? "",
    keyName: data.keyName ?? "",
    snapshots: Array.isArray(data.snapshots) ? data.snapshots : [],
  };
}

export async function uploadRemoteSyncSnapshot(
  cfg: RemoteSyncClientConfig,
  payloadGzip: Buffer,
  meta?: {
    threadCount?: number;
    messageCount?: number;
    note?: string;
    kind?: "manual" | "auto";
    keepAutoCount?: number;
  },
): Promise<CloudSyncSnapshotMeta> {
  const base = deriveRemoteHostHttpBase(cfg.serverUrl);
  const sha256 = crypto.createHash("sha256").update(payloadGzip).digest("hex");
  const resp = await fetch(`${base}/api/sync/snapshots`, {
    method: "POST",
    headers: {
      ...buildSyncHeaders(cfg),
      "Content-Type": "application/gzip",
      "X-T3RW-SHA256": sha256,
      "X-T3RW-Thread-Count": String(Math.max(0, Math.floor(meta?.threadCount ?? 0))),
      "X-T3RW-Message-Count": String(Math.max(0, Math.floor(meta?.messageCount ?? 0))),
      ...(meta?.note ? { "X-T3RW-Note": encodeURIComponent(meta.note.slice(0, 200)) } : {}),
      ...(meta?.kind ? { "X-T3RW-Backup-Kind": meta.kind } : {}),
      ...(meta?.keepAutoCount !== undefined
        ? { "X-T3RW-Keep-Auto": String(Math.max(1, Math.min(30, Math.floor(meta.keepAutoCount)))) }
        : {}),
    },
    body: new Uint8Array(payloadGzip),
  });
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    snapshot?: CloudSyncSnapshotMeta;
  };
  if (!resp.ok || !data.ok || !data.snapshot) {
    throw new Error(data.error || `Failed to upload cloud snapshot (HTTP ${resp.status})`);
  }
  return data.snapshot;
}

export async function downloadRemoteSyncSnapshot(
  cfg: RemoteSyncClientConfig,
  snapshotId = "latest",
): Promise<{
  snapshotId: string;
  sha256: string;
  createdAt: string;
  payloadGzip: Buffer;
}> {
  const base = deriveRemoteHostHttpBase(cfg.serverUrl);
  const safeId = snapshotId === "latest" ? "latest" : encodeURIComponent(snapshotId);
  const resp = await fetch(`${base}/api/sync/snapshots/${safeId}`, {
    method: "GET",
    headers: buildSyncHeaders(cfg),
  });
  if (!resp.ok) {
    const errBody = (await resp.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Failed to download cloud snapshot (HTTP ${resp.status})`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  const expectedSha = (resp.headers.get("x-t3rw-sha256") ?? "").trim().toLowerCase();
  // P1-14: Require valid SHA-256 header from host (fail-closed if missing!)
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
    throw new Error("Downloaded cloud snapshot is missing a valid X-T3RW-SHA256 integrity header");
  }
  const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
  if (expectedSha !== actualSha) {
    throw new Error(`Downloaded cloud snapshot failed SHA-256 verification (${actualSha} != ${expectedSha})`);
  }
  const returnedId = (resp.headers.get("x-t3rw-snapshot-id") ?? "").trim();
  // P1-R2-09: Require valid snapshot ID on every download (fail-closed if missing or mismatched!)
  if (!/^snap_[A-Za-z0-9_-]+$/.test(returnedId)) {
    throw new Error("Downloaded cloud snapshot is missing a valid X-T3RW-Snapshot-Id header");
  }
  if (snapshotId !== "latest" && returnedId !== snapshotId) {
    throw new Error(`Downloaded snapshot ID mismatch (expected ${snapshotId}, got ${returnedId})`);
  }
  return {
    snapshotId: returnedId,
    sha256: actualSha,
    createdAt: resp.headers.get("x-t3rw-created-at") ?? "",
    payloadGzip: buf,
  };
}

export async function deleteRemoteSyncSnapshot(
  cfg: RemoteSyncClientConfig,
  snapshotId: string,
): Promise<boolean> {
  const base = deriveRemoteHostHttpBase(cfg.serverUrl);
  const resp = await fetch(`${base}/api/sync/snapshots/${encodeURIComponent(snapshotId)}`, {
    method: "DELETE",
    headers: buildSyncHeaders(cfg),
  });
  const data = (await resp.json().catch(() => ({}))) as { ok?: boolean };
  return resp.ok && Boolean(data.ok);
}
