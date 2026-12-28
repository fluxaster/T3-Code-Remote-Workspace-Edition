/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-date-in-effect, effecttsgo/global-fetch-in-effect, effecttsgo/global-json-in-effect -- Bridges node:sqlite/node:zlib/node:fs hot-backup & tar.gz restore into Effect HTTP routes. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";

import {
  AuthOrchestrationOperateScope,
  type ProviderDriverKind,
  ProviderInstanceId,
  defaultInstanceIdForDriver,
  settingsSecretLiteral,
  type ProviderInstanceConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  explicitRemoteAccountId,
  remoteAccountDefaults,
  remoteAccountId,
  remoteEngineToDriverKind,
  remoteInstanceHost,
  tryNormalizeRemoteWorkspaceWsUrl,
  type RemoteAccountDefaults,
} from "@t3tools/shared/remoteWorkspace";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import * as ServerConfig from "../config.ts";
import { discoverLocalCliMcpConfigs } from "../provider/RemoteSkillsCatalog.ts";
import { decodeRemoteAccessKeyInput } from "../remote/remoteWorkspaceConfig.ts";
import { isRemoteExecution } from "../remote/remoteExecutionPolicy.ts";
import * as ServerSettingsModule from "../serverSettings.ts";

export interface RemoteSyncSnapshotSummary {
  readonly snapshotId: string;
  readonly keyId: string;
  readonly keyName: string;
  readonly clientId: string;
  readonly deviceName: string;
  readonly createdAt: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly threadCount: number;
  readonly messageCount: number;
  readonly note: string;
}

export interface PendingRestoreMarker {
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly stagedAt: string;
  readonly sha256: string;
  readonly threadCount?: number;
  readonly messageCount?: number;
}

const TAR_BLOCK = 512;
const MAX_TAR_ENTRY_BYTES = 192 * 1024 * 1024;

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const oct = Math.max(0, Math.floor(value))
    .toString(8)
    .padStart(length - 1, "0");
  buf.write(oct.slice(-(length - 1)), offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

export function packTarGz(
  entries: ReadonlyArray<{ readonly name: string; readonly content: Buffer }>,
): Buffer {
  return NodeZlib.gzipSync(buildTarBuffer(entries), { level: 6 });
}

function buildTarBuffer(
  entries: ReadonlyArray<{ readonly name: string; readonly content: Buffer }>,
): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const cleanName = entry.name.replace(/^\/+/, "");
    if (!cleanName || cleanName.includes("..") || cleanName.length > 99) {
      throw new Error(`Invalid tar entry name: ${entry.name}`);
    }
    const header = Buffer.alloc(TAR_BLOCK, 0);
    header.write(cleanName, 0, 100, "utf8");
    writeOctal(header, 100, 8, 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, entry.content.length);
    writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
    header.fill(0x20, 148, 156); // checksum placeholder spaces
    header[156] = "0".charCodeAt(0); // regular file
    header.write("ustar", 257, 5, "ascii");
    header.write("00", 263, 2, "ascii");

    let checksum = 0;
    for (let i = 0; i < TAR_BLOCK; i++) checksum += header[i]!;
    const chkStr = checksum.toString(8).padStart(6, "0");
    header.write(chkStr, 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;

    chunks.push(header);
    chunks.push(entry.content);
    const rem = entry.content.length % TAR_BLOCK;
    if (rem !== 0) {
      chunks.push(Buffer.alloc(TAR_BLOCK - rem, 0));
    }
  }
  chunks.push(Buffer.alloc(TAR_BLOCK * 2, 0));
  return Buffer.concat(chunks);
}

async function packTarGzAsync(
  entries: ReadonlyArray<{ readonly name: string; readonly content: Buffer }>,
): Promise<Buffer> {
  const tarBuf = buildTarBuffer(entries);
  return new Promise<Buffer>((resolve, reject) => {
    NodeZlib.gzip(tarBuf, { level: 6 }, (err, out) => {
      if (err) reject(err);
      else resolve(out);
    });
  });
}

export function unpackTarGz(payloadGzip: Buffer): Map<string, Buffer> {
  const raw = NodeZlib.gunzipSync(payloadGzip, { maxOutputLength: MAX_TAR_ENTRY_BYTES });
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + TAR_BLOCK <= raw.length) {
    const header = raw.subarray(offset, offset + TAR_BLOCK);
    offset += TAR_BLOCK;
    if (header.every((b) => b === 0)) break;

    const nameEnd = header.indexOf(0, 0);
    const name = header
      .subarray(0, nameEnd >= 0 && nameEnd < 100 ? nameEnd : 100)
      .toString("utf8")
      .trim();
    const typeFlag = String.fromCharCode(header[156] || 48);
    const sizeStr = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
    const size = Number.parseInt(sizeStr || "0", 8);
    if (!Number.isFinite(size) || size < 0 || offset + size > raw.length) {
      throw new Error("Corrupted tar archive entry size");
    }
    const content = Buffer.from(raw.subarray(offset, offset + size));
    const padded = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
    offset += padded;

    if (typeFlag !== "0" && typeFlag !== "\0") continue;
    if (!name || name.startsWith("/") || name.includes("..") || name.includes("\\")) {
      throw new Error(`Unsafe tar entry path rejected: ${name}`);
    }
    files.set(name, content);
  }
  return files;
}

interface ResolvedRemoteSyncTarget {
  readonly httpBaseUrl: string;
  readonly wsUrl: string;
  readonly bearerToken: string;
  readonly clientId: string;
  readonly deviceName: string;
  readonly rawSecret: string;
  readonly rawDeviceId: string;
}

function deriveHttpBase(wsUrl: string): string {
  const parsed = new URL(wsUrl);
  parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
  parsed.pathname = parsed.pathname.replace(/\/ws$/i, "") || "/";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/+$/, "");
}

function encodeLegacyAccessKey(deviceId: string, token: string): string {
  const payload = Buffer.from(JSON.stringify({ v: 1, d: deviceId, t: token }), "utf8").toString(
    "base64url",
  );
  return `t3k_${payload}`;
}

export function verifyExpectedHostWsUrl(
  target: ResolvedRemoteSyncTarget,
  expectedRaw: unknown,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 400 | 409; readonly error: string } {
  // R26-P0-02: Mutating remote-sync POST routes MUST require an explicit, valid expectedHostWsUrl.
  if (typeof expectedRaw !== "string" || !expectedRaw.trim()) {
    return {
      ok: false,
      status: 400,
      error: "expectedHostWsUrl is required; refresh or upgrade your T3 Code client and retry.",
    };
  }
  const normalizedExpected = tryNormalizeRemoteWorkspaceWsUrl(expectedRaw);
  if (!normalizedExpected) {
    return {
      ok: false,
      status: 400,
      error: "Invalid expectedHostWsUrl; refresh Remote Workspace Host settings and retry.",
    };
  }
  if (normalizedExpected !== target.wsUrl) {
    return {
      ok: false,
      status: 409,
      error: `Remote Workspace Host target changed (expected ${normalizedExpected}, resolved ${target.wsUrl}). Refresh settings and retry.`,
    };
  }
  return { ok: true };
}

export function isRemoteSyncSourceInstanceStillBound(
  settings: ServerSettings,
  instanceId: string,
  expectedWsUrl: string,
  original?: ProviderInstanceConfig,
): boolean {
  const current = settings.providerInstances[instanceId as ProviderInstanceId];
  if (!current || current.enabled === false || remoteInstanceHost(current) !== expectedWsUrl) {
    return false;
  }
  return (
    !original ||
    (current.driver === original.driver &&
      explicitRemoteAccountId(current) === explicitRemoteAccountId(original))
  );
}

function syncedAccountMapKey(
  driver: ProviderDriverKind,
  normalizedHostWsUrl: string,
  cleanAccountId: string,
): string {
  return `${driver}\0${normalizedHostWsUrl}\0${cleanAccountId}`;
}

/**
 * Captures the `(driver, normalizedHostWsUrl, cleanAccountId) -> original instanceId` mapping at
 * sync start so concurrent user edits/deletions/switches on an originally bound account can never
 * be bypassed by picking a new slot (R28-P1-01).
 */
export function buildInitialSyncedAccountMap(
  initialInstances: Readonly<Record<string, ProviderInstanceConfig>>,
  normalizedHostWsUrl: string,
  defaults: RemoteAccountDefaults,
): ReadonlyMap<string, ProviderInstanceId> {
  const map = new Map<string, ProviderInstanceId>();
  const rank = (instanceId: string, inst: ProviderInstanceConfig): number => {
    const isDefaultSlot = instanceId === defaultInstanceIdForDriver(inst.driver);
    const isEnabled = inst.enabled !== false;
    return (isDefaultSlot ? 2 : 0) + (isEnabled ? 1 : 0);
  };
  const bestRankByKey = new Map<string, number>();

  for (const [instanceIdStr, inst] of Object.entries(initialInstances)) {
    if (!inst || remoteInstanceHost(inst) !== normalizedHostWsUrl) continue;
    const cleanAcct = remoteAccountId(inst, defaults);
    if (!cleanAcct) continue;
    const key = syncedAccountMapKey(inst.driver, normalizedHostWsUrl, cleanAcct);
    const candidateRank = rank(instanceIdStr, inst);
    const prevRank = bestRankByKey.get(key) ?? -1;
    if (candidateRank > prevRank) {
      bestRankByKey.set(key, candidateRank);
      map.set(key, ProviderInstanceId.make(instanceIdStr));
    }
  }

  return map;
}

function doesInstanceMatchRemoteAccount(
  inst: ProviderInstanceConfig | undefined,
  driver: ProviderDriverKind,
  normalizedHostWsUrl: string,
  cleanAccountId: string,
  defaults: RemoteAccountDefaults,
): boolean {
  return (
    inst?.driver === driver &&
    remoteInstanceHost(inst) === normalizedHostWsUrl &&
    remoteAccountId(inst, defaults) === cleanAccountId
  );
}

/**
 * Resolves the target instance ID for a synced remote account (R28-P1-01 + R28-P1-02):
 * originally bound accounts stay pinned to their initial ID so concurrent conflicts fail closed (409);
 * newly discovered accounts pick a free slot checking driver, mode, host, and account ID.
 */
export function resolveSyncedAccountTargetInstanceId(input: {
  readonly defaults: RemoteAccountDefaults;
  readonly initialAccountInstanceIds: ReadonlyMap<string, ProviderInstanceId>;
  readonly initialInstances: Readonly<Record<string, ProviderInstanceConfig>>;
  readonly latestInstances: Readonly<Record<string, ProviderInstanceConfig>>;
  readonly driver: ProviderDriverKind;
  readonly enginePrefix: "codex" | "claude" | "antigravity";
  readonly normalizedHostWsUrl: string;
  readonly cleanAccountId: string;
}): ProviderInstanceId {
  const mapKey = syncedAccountMapKey(input.driver, input.normalizedHostWsUrl, input.cleanAccountId);
  const initialBoundId = input.initialAccountInstanceIds.get(mapKey);
  if (initialBoundId !== undefined) {
    return initialBoundId;
  }

  const existingSameHostEntry = Object.entries(input.latestInstances).find(([, inst]) =>
    doesInstanceMatchRemoteAccount(
      inst,
      input.driver,
      input.normalizedHostWsUrl,
      input.cleanAccountId,
      input.defaults,
    ),
  );
  if (existingSameHostEntry) {
    return ProviderInstanceId.make(existingSameHostEntry[0]);
  }

  const slug = input.cleanAccountId.replace(/[^a-z0-9_-]/g, "-");
  const hostHash = NodeCrypto.createHash("sha256")
    .update(input.normalizedHostWsUrl)
    .digest("hex")
    .slice(0, 6);
  const acctHash = NodeCrypto.createHash("sha256")
    .update(input.cleanAccountId)
    .digest("hex")
    .slice(0, 6);

  const defaultCandidateId =
    input.cleanAccountId === input.defaults.get(input.driver)
      ? defaultInstanceIdForDriver(input.driver)
      : `${input.enginePrefix}-remote-${slug}`;
  const hashedCandidateId = `${input.enginePrefix}-remote-${hostHash}-${slug}`;
  const disambiguatedCandidateId = `${input.enginePrefix}-remote-${hostHash}-${slug}-${acctHash}`;

  const isSlotUsable = (candidateId: string): boolean => {
    const latestInst = input.latestInstances[candidateId];
    if (latestInst !== undefined) {
      return doesInstanceMatchRemoteAccount(
        latestInst,
        input.driver,
        input.normalizedHostWsUrl,
        input.cleanAccountId,
        input.defaults,
      );
    }
    // Never pick a slot that existed at sync start and was concurrently deleted.
    return input.initialInstances[candidateId] === undefined;
  };

  for (const candidateId of [defaultCandidateId, hashedCandidateId, disambiguatedCandidateId]) {
    if (isSlotUsable(candidateId)) {
      return ProviderInstanceId.make(candidateId);
    }
  }
  return ProviderInstanceId.make(disambiguatedCandidateId);
}

/** Synthesizes a synced account instance inside the settings write lock, returning null on any concurrent user conflict (R27-P1-01). */
export function synthesizeSyncedAccountInstance(input: {
  readonly currentSettings: ServerSettings;
  readonly initialInstances: Readonly<Record<string, ProviderInstanceConfig>>;
  readonly sourceInstanceId: string;
  readonly defaults: RemoteAccountDefaults;
  readonly target: ResolvedRemoteSyncTarget;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly cleanAccountId: string;
  readonly defaultDisplayName: string | undefined;
}): ProviderInstanceConfig | null {
  if (
    !isRemoteSyncSourceInstanceStillBound(
      input.currentSettings,
      input.sourceInstanceId,
      input.target.wsUrl,
      input.initialInstances[input.sourceInstanceId],
    )
  ) {
    return null;
  }

  const initialInst = input.initialInstances[input.instanceId];
  const latestInst = input.currentSettings.providerInstances?.[input.instanceId];

  // A newly discovered literal account can precede the dynamic default in the Host response.
  // Check revocations before creating any sibling, without depending on the Host's order.
  if (!initialInst && !latestInst) {
    for (const [id, original] of Object.entries(input.initialInstances)) {
      if (original.driver !== input.driver || original.enabled === false) continue;
      if (remoteInstanceHost(original) !== input.target.wsUrl) continue;
      if (
        !isRemoteSyncSourceInstanceStillBound(
          input.currentSettings,
          id,
          input.target.wsUrl,
          original,
        )
      ) {
        return null;
      }
    }
    if (
      Object.values(input.currentSettings.providerInstances).some((entry) =>
        doesInstanceMatchRemoteAccount(
          entry,
          input.driver,
          input.target.wsUrl,
          input.cleanAccountId,
          input.defaults,
        ),
      )
    )
      return null;
  }

  if (
    initialInst &&
    (!latestInst || explicitRemoteAccountId(initialInst) !== explicitRemoteAccountId(latestInst))
  ) {
    return null;
  }
  if (latestInst) {
    if (initialInst?.enabled !== false && latestInst.enabled === false) return null;
    if (
      !doesInstanceMatchRemoteAccount(
        latestInst,
        input.driver,
        input.target.wsUrl,
        input.cleanAccountId,
        input.defaults,
      )
    )
      return null;
  }

  // Only a new slot needs pinning. Existing blank IDs keep following the Host default.
  const baseCfg: Record<string, unknown> = {
    ...(latestInst?.config as Record<string, unknown> | undefined),
    remoteExecutionMode: "remote",
    remoteWorkspaceUrl: input.target.wsUrl,
    remotePairingToken: input.target.rawSecret,
    ...(!latestInst ? { remoteAccountId: input.cleanAccountId } : {}),
  };
  if (input.target.rawDeviceId) {
    baseCfg.remoteDeviceId = input.target.rawDeviceId;
  } else {
    delete baseCfg.remoteDeviceId;
  }

  const resolvedDisplayName = latestInst?.displayName || input.defaultDisplayName;
  const resolvedEnabled = latestInst?.enabled !== undefined ? latestInst.enabled : true;

  return {
    driver: input.driver,
    enabled: resolvedEnabled,
    ...(resolvedDisplayName ? { displayName: resolvedDisplayName } : {}),
    ...(latestInst?.accentColor ? { accentColor: latestInst.accentColor } : {}),
    ...(latestInst?.usageAccess ? { usageAccess: latestInst.usageAccess } : {}),
    ...(latestInst?.environment ? { environment: latestInst.environment } : {}),
    config: baseCfg,
  };
}

export function resolveRemoteSyncTarget(
  settings: ServerSettings,
  stateDir: string,
  preferredInstanceId?: string,
): ResolvedRemoteSyncTarget | null {
  const entries = Object.entries(settings.providerInstances ?? {});
  // P1-04: When a caller explicitly targets an instanceId, NEVER silently fall back to a different Host!
  // Only fall back across enabled remote instances when no preferredInstanceId was specified.
  const cleanPreferred = preferredInstanceId?.trim() || undefined;
  const ordered = cleanPreferred ? entries.filter(([id]) => id === cleanPreferred) : entries;
  for (const [, inst] of ordered) {
    // P0-07: Never pick an explicitly disabled provider instance for remote sync or background backups!
    if (inst?.enabled === false) continue;
    const cfg = inst?.config as Record<string, unknown> | undefined;
    if (!isRemoteExecution(cfg)) {
      continue;
    }
    const rawUrl = typeof cfg?.remoteWorkspaceUrl === "string" ? cfg.remoteWorkspaceUrl.trim() : "";
    if (!rawUrl) continue;
    const wsUrl = tryNormalizeRemoteWorkspaceWsUrl(rawUrl);
    if (!wsUrl) continue;
    const rawSecret = settingsSecretLiteral(cfg?.remotePairingToken as never).trim();
    if (!rawSecret) continue;
    const rawDevId = typeof cfg?.remoteDeviceId === "string" ? cfg.remoteDeviceId.trim() : "";
    const decoded = decodeRemoteAccessKeyInput(rawSecret, rawDevId, stateDir);
    if (!decoded) continue;

    const bearerToken =
      decoded.kind === "api-key"
        ? decoded.token
        : encodeLegacyAccessKey(decoded.deviceId, decoded.token);
    return {
      httpBaseUrl: deriveHttpBase(wsUrl),
      wsUrl,
      bearerToken,
      clientId: decoded.deviceId,
      deviceName: NodeOS.hostname(),
      rawSecret,
      rawDeviceId: rawDevId,
    };
  }
  return null;
}

/** Resolves the bound auto-backup target, or returns null on incomplete binding, invalid URL, host mismatch, or ambiguity. */
export function resolveAutoBackupRemoteSyncTarget(
  settings: ServerSettings,
  stateDir: string,
): ResolvedRemoteSyncTarget | null {
  const boundInstanceId = settings.remoteCloudAutoBackupTargetInstanceId.trim();
  const boundHostRaw = settings.remoteCloudAutoBackupTargetHostUrl.trim();
  const hasBoundInstance = boundInstanceId.length > 0;
  const hasBoundHost = boundHostRaw.length > 0;

  // R25-P2-01: Reject incomplete binding (instanceId without hostUrl or vice versa).
  if (hasBoundInstance !== hasBoundHost) {
    return null;
  }

  if (hasBoundInstance && hasBoundHost) {
    const boundHostWs = tryNormalizeRemoteWorkspaceWsUrl(boundHostRaw);
    if (!boundHostWs) return null;
    const resolved = resolveRemoteSyncTarget(settings, stateDir, boundInstanceId);
    if (!resolved || resolved.wsUrl !== boundHostWs) {
      return null;
    }
    return resolved;
  }

  // Legacy completely unbound settings: EVERY device-enabled remote instance MUST have a non-empty valid URL
  // and all of them must unanimously point to ONE normalized Host WS URL (R24-P0-01 / R25-P1-03 / R26-P0-01).
  const distinctHosts = new Set<string>();
  for (const [, inst] of Object.entries(settings.providerInstances ?? {})) {
    if (inst?.enabled === false) continue;
    const cfg = inst?.config as Record<string, unknown> | undefined;
    if (!isRemoteExecution(cfg)) {
      continue;
    }
    const rawUrl = typeof cfg?.remoteWorkspaceUrl === "string" ? cfg.remoteWorkspaceUrl.trim() : "";
    const normalizedWs = tryNormalizeRemoteWorkspaceWsUrl(rawUrl);
    if (!normalizedWs) return null;
    distinctHosts.add(normalizedWs);
  }
  if (distinctHosts.size !== 1) {
    return null;
  }
  return resolveRemoteSyncTarget(settings, stateDir);
}

function buildSyncHeaders(target: ResolvedRemoteSyncTarget): Record<string, string> {
  return {
    Authorization: `Bearer ${target.bearerToken}`,
    "X-T3RW-Client-Id": target.clientId,
    "X-T3RW-Device-Name": encodeURIComponent(target.deviceName),
  };
}

function inspectSqliteCounts(sqlitePath: string): { threadCount: number; messageCount: number } {
  let db: NodeSqlite.DatabaseSync | null = null;
  try {
    db = new NodeSqlite.DatabaseSync(sqlitePath, { readOnly: true });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const names = new Set(tables.map((t) => t.name));

    const safeCount = (tableCandidates: string[]): number => {
      for (const tbl of tableCandidates) {
        if (!names.has(tbl)) continue;
        try {
          const row = db!.prepare(`SELECT COUNT(*) AS cnt FROM "${tbl}"`).get() as
            | { cnt?: number }
            | undefined;
          if (typeof row?.cnt === "number") return row.cnt;
        } catch {
          // ignore
        }
      }
      return 0;
    };

    const threadCount = safeCount([
      "projection_threads",
      "threads",
      "orchestration_threads",
      "thread_projections",
    ]);
    const messageCount = safeCount([
      "projection_thread_messages",
      "thread_messages",
      "messages",
      "orchestration_events",
    ]);
    return { threadCount, messageCount };
  } catch {
    return { threadCount: 0, messageCount: 0 };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function verifySqliteSnapshotFile(sqlitePath: string): void {
  const fd = NodeFS.openSync(sqlitePath, "r");
  try {
    const magic = Buffer.alloc(16);
    const read = NodeFS.readSync(fd, magic, 0, 16, 0);
    if (read < 16 || magic.toString("ascii") !== "SQLite format 3\0") {
      throw new Error("Downloaded backup does not contain a valid SQLite 3 database header");
    }
  } finally {
    NodeFS.closeSync(fd);
  }
  const db = new NodeSqlite.DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const check = db.prepare("PRAGMA quick_check(1)").get() as Record<string, unknown> | undefined;
    const val = check ? Object.values(check)[0] : undefined;
    if (val !== "ok") {
      throw new Error(`SQLite quick_check failed: ${String(val)}`);
    }
  } finally {
    db.close();
  }
}

function readPendingRestoreMarker(stateDir: string): PendingRestoreMarker | null {
  const markerPath = NodePath.join(stateDir, "restore-pending.json");
  const pendingDb = NodePath.join(stateDir, "statev2.sqlite.pending-restore");
  if (!NodeFS.existsSync(markerPath) || !NodeFS.existsSync(pendingDb)) return null;
  try {
    return JSON.parse(NodeFS.readFileSync(markerPath, "utf8")) as PendingRestoreMarker;
  } catch {
    return null;
  }
}

/**
 * Called synchronously on startup BEFORE opening statev2.sqlite so a staged cloud restore
 * replaces the local database atomically with an automatic backup of the previous local file.
 */
export function applyPendingRemoteRestoreIfPresent(dbPath: string): boolean {
  const pendingDbPath = `${dbPath}.pending-restore`;
  if (!NodeFS.existsSync(pendingDbPath)) return false;

  const stateDir = NodePath.dirname(dbPath);
  const markerPath = NodePath.join(stateDir, "restore-pending.json");

  // Validate staged DB before touching the live database
  verifySqliteSnapshotFile(pendingDbPath);

  if (NodeFS.existsSync(dbPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupBase = `${dbPath}.bak-pre-restore-${stamp}`;
    NodeFS.copyFileSync(dbPath, backupBase);
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${dbPath}${suffix}`;
      if (NodeFS.existsSync(sidecar)) {
        try {
          NodeFS.copyFileSync(sidecar, `${backupBase}${suffix}`);
        } catch {
          // ignore
        }
        try {
          NodeFS.unlinkSync(sidecar);
        } catch {
          // ignore
        }
      }
    }
  }

  NodeFS.renameSync(pendingDbPath, dbPath);
  if (NodeFS.existsSync(markerPath)) {
    try {
      NodeFS.unlinkSync(markerPath);
    } catch {
      // ignore
    }
  }
  return true;
}

const requireOperateAuth = Effect.fn("remoteSync.requireOperateAuth")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
        EnvironmentAuth.serverAuthCredentialFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(AuthOrchestrationOperateScope)) {
    return yield* failEnvironmentScopeRequired(AuthOrchestrationOperateScope);
  }
});

const jsonResponse = (status: number, body: unknown) =>
  HttpServerResponse.text(JSON.stringify(body), {
    status,
    contentType: "application/json; charset=utf-8",
    headers: { "cache-control": "no-store" },
  });

type OperateAuthError = Effect.Error<ReturnType<typeof requireOperateAuth>>;

const handleAuthErrors = <A, R>(effect: Effect.Effect<A, OperateAuthError, R>) =>
  effect.pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
  );

const layerListSnapshotsRoute = HttpRouter.add(
  "GET",
  "/api/remote-sync/snapshots",
  Effect.gen(function* () {
    yield* requireOperateAuth();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const settingsSvc = yield* ServerSettingsModule.ServerSettingsService;
    const settings = yield* settingsSvc.getSettings.pipe(Effect.orDie);
    const preferredInstanceId = parseInstanceIdFromUrl(request.url);
    const target = resolveRemoteSyncTarget(settings, config.stateDir, preferredInstanceId);
    const pendingRestore = readPendingRestoreMarker(config.stateDir);

    if (!target) {
      return jsonResponse(200, {
        ok: true,
        configured: false,
        enabled: false,
        pendingRestore,
        snapshots: [],
      });
    }

    const result = yield* Effect.tryPromise({
      try: async () => {
        const resp = await fetch(`${target.httpBaseUrl}/api/sync/snapshots`, {
          method: "GET",
          headers: buildSyncHeaders(target),
        });
        const data = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          enabled?: boolean;
          keyName?: string;
          snapshots?: RemoteSyncSnapshotSummary[];
          error?: string;
        };
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || `Remote host returned HTTP ${resp.status}`);
        }
        return data;
      },
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(Effect.result);

    if (result._tag === "Failure") {
      return jsonResponse(502, {
        ok: false,
        configured: true,
        hostUrl: target.httpBaseUrl,
        clientId: target.clientId,
        pendingRestore,
        error: result.failure,
      });
    }

    return jsonResponse(200, {
      ok: true,
      configured: true,
      enabled: Boolean(result.success.enabled),
      hostUrl: target.httpBaseUrl,
      keyName: result.success.keyName ?? "",
      clientId: target.clientId,
      pendingRestore,
      snapshots: result.success.snapshots ?? [],
    });
  }).pipe(handleAuthErrors),
);

const sharedBackupSemaphore = Semaphore.makeUnsafe(1);

function computeLocalDbFingerprint(
  dbPath: string,
  keybindingsConfigPath: string,
  targetScopeKey: string,
): string {
  const parts: string[] = [`target:${targetScopeKey}`];
  for (const [label, p] of [
    ["main", dbPath],
    ["wal", `${dbPath}-wal`],
    ["keys", keybindingsConfigPath],
  ] as const) {
    try {
      if (NodeFS.existsSync(p)) {
        const st = NodeFS.statSync(p);
        parts.push(`${label}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      }
    } catch {
      // ignore stat race
    }
  }
  return parts.join("|");
}

function executeCloudBackupUpload(
  sql: SqlClient.SqlClient,
  config: { readonly keybindingsConfigPath: string },
  target: ResolvedRemoteSyncTarget,
  opts: {
    readonly note: string;
    readonly kind: "manual" | "auto";
    readonly keepAutoCount?: number;
  },
): Effect.Effect<
  RemoteSyncSnapshotSummary,
  { readonly code?: string | undefined; readonly message: string }
> {
  return sharedBackupSemaphore.withPermits(1)(
    Effect.suspend(() => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cloud-backup-"));
      const tmpDbPath = NodePath.join(tmpDir, "statev2.sqlite");
      const escapedSqlPath = tmpDbPath.replaceAll("'", "''");
      return sql.unsafe(`VACUUM INTO '${escapedSqlPath}'`).pipe(
        Effect.mapError((err) => ({ message: err instanceof Error ? err.message : String(err) })),
        Effect.andThen(
          Effect.tryPromise({
            try: async () => {
              const counts = inspectSqliteCounts(tmpDbPath);
              const entries: Array<{ name: string; content: Buffer }> = [
                { name: "statev2.sqlite", content: await NodeFS.promises.readFile(tmpDbPath) },
              ];
              if (NodeFS.existsSync(config.keybindingsConfigPath)) {
                entries.push({
                  name: "keybindings.json",
                  content: await NodeFS.promises.readFile(config.keybindingsConfigPath),
                });
              }
              entries.push({
                name: "manifest.json",
                content: Buffer.from(
                  JSON.stringify(
                    {
                      formatVersion: 1,
                      createdAt: new Date().toISOString(),
                      clientId: target.clientId,
                      deviceName: target.deviceName,
                      threadCount: counts.threadCount,
                      messageCount: counts.messageCount,
                      note: opts.note,
                      kind: opts.kind,
                    },
                    null,
                    2,
                  ),
                  "utf8",
                ),
              });

              const payloadGzip = await packTarGzAsync(entries);
              const sha256 = NodeCrypto.createHash("sha256").update(payloadGzip).digest("hex");

              const resp = await fetch(`${target.httpBaseUrl}/api/sync/snapshots`, {
                method: "POST",
                headers: {
                  ...buildSyncHeaders(target),
                  "Content-Type": "application/gzip",
                  "X-T3RW-SHA256": sha256,
                  "X-T3RW-Thread-Count": String(counts.threadCount),
                  "X-T3RW-Message-Count": String(counts.messageCount),
                  "X-T3RW-Backup-Kind": opts.kind,
                  ...(opts.keepAutoCount !== undefined
                    ? {
                        "X-T3RW-Keep-Auto": String(
                          Math.max(1, Math.min(30, Math.floor(opts.keepAutoCount))),
                        ),
                      }
                    : {}),
                  ...(opts.note ? { "X-T3RW-Note": encodeURIComponent(opts.note) } : {}),
                },
                body: new Uint8Array(payloadGzip),
                signal: AbortSignal.timeout(120_000),
              });
              const data = (await resp.json().catch(() => ({}))) as {
                ok?: boolean;
                code?: string;
                snapshot?: RemoteSyncSnapshotSummary;
                error?: string;
              };
              if (!resp.ok || !data.ok || !data.snapshot) {
                const err = new Error(data.error || `Upload failed (HTTP ${resp.status})`);
                if (data.code) {
                  (err as Error & { code?: string }).code = data.code;
                }
                throw err;
              }
              return data.snapshot;
            },
            catch: (err) => ({
              code:
                err && typeof (err as { code?: unknown }).code === "string"
                  ? (err as { code: string }).code
                  : undefined,
              message: err instanceof Error ? err.message : String(err),
            }),
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            NodeFS.rmSync(tmpDir, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );
}

const layerBackupRoute = HttpRouter.add(
  "POST",
  "/api/remote-sync/backup",
  Effect.gen(function* () {
    yield* requireOperateAuth();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const settingsSvc = yield* ServerSettingsModule.ServerSettingsService;
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* settingsSvc.getSettings.pipe(Effect.orDie);
    const body = yield* request.json.pipe(
      Effect.map((v) =>
        v && typeof v === "object"
          ? (v as { note?: unknown; instanceId?: unknown; expectedHostWsUrl?: unknown })
          : {},
      ),
      Effect.orElseSucceed(
        () => ({}) as { note?: unknown; instanceId?: unknown; expectedHostWsUrl?: unknown },
      ),
    );
    const preferredInstanceId =
      (typeof body.instanceId === "string" && body.instanceId.trim()) ||
      parseInstanceIdFromUrl(request.url);
    if (!preferredInstanceId) {
      return jsonResponse(400, {
        ok: false,
        error: "instanceId is required; refresh or upgrade your T3 Code client and retry.",
      });
    }
    const target = resolveRemoteSyncTarget(settings, config.stateDir, preferredInstanceId);

    if (!target) {
      return jsonResponse(400, {
        ok: false,
        error: `Remote Workspace Host instance "${preferredInstanceId}" is not configured or disabled.`,
      });
    }
    const hostCheck = verifyExpectedHostWsUrl(target, body.expectedHostWsUrl);
    if (!hostCheck.ok) {
      return jsonResponse(hostCheck.status, { ok: false, error: hostCheck.error });
    }

    const note = typeof body.note === "string" ? body.note.trim().slice(0, 200) : "";

    const backupOutcome = yield* executeCloudBackupUpload(sql, config, target, {
      note,
      kind: "manual",
    }).pipe(Effect.result);

    if (backupOutcome._tag === "Failure") {
      return jsonResponse(502, { ok: false, error: backupOutcome.failure.message });
    }

    return jsonResponse(201, { ok: true, snapshot: backupOutcome.success });
  }).pipe(handleAuthErrors),
);

const layerRestoreRoute = HttpRouter.add(
  "POST",
  "/api/remote-sync/restore",
  Effect.gen(function* () {
    yield* requireOperateAuth();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const settingsSvc = yield* ServerSettingsModule.ServerSettingsService;
    const settings = yield* settingsSvc.getSettings.pipe(Effect.orDie);
    const body = yield* request.json.pipe(
      Effect.map((v) =>
        v && typeof v === "object"
          ? (v as { snapshotId?: unknown; instanceId?: unknown; expectedHostWsUrl?: unknown })
          : {},
      ),
      Effect.orElseSucceed(
        () => ({}) as { snapshotId?: unknown; instanceId?: unknown; expectedHostWsUrl?: unknown },
      ),
    );
    const preferredInstanceId =
      (typeof body.instanceId === "string" && body.instanceId.trim()) ||
      parseInstanceIdFromUrl(request.url);
    if (!preferredInstanceId) {
      return jsonResponse(400, {
        ok: false,
        error: "instanceId is required; refresh or upgrade your T3 Code client and retry.",
      });
    }
    const target = resolveRemoteSyncTarget(settings, config.stateDir, preferredInstanceId);

    if (!target) {
      return jsonResponse(400, {
        ok: false,
        error: `Remote Workspace Host instance "${preferredInstanceId}" is not configured or disabled.`,
      });
    }
    const hostCheck = verifyExpectedHostWsUrl(target, body.expectedHostWsUrl);
    if (!hostCheck.ok) {
      return jsonResponse(hostCheck.status, { ok: false, error: hostCheck.error });
    }

    const requestedId =
      typeof body.snapshotId === "string" && body.snapshotId.trim()
        ? body.snapshotId.trim()
        : "latest";

    const restoreOutcome = yield* Effect.tryPromise({
      try: async () => {
        const safeId = requestedId === "latest" ? "latest" : encodeURIComponent(requestedId);
        const resp = await fetch(`${target.httpBaseUrl}/api/sync/snapshots/${safeId}`, {
          method: "GET",
          headers: buildSyncHeaders(target),
        });
        if (!resp.ok) {
          const errJson = (await resp.json().catch(() => ({}))) as { error?: string };
          throw new Error(errJson.error || `Download failed (HTTP ${resp.status})`);
        }
        const payloadGzip = Buffer.from(await resp.arrayBuffer());
        const expectedSha = (resp.headers.get("x-t3rw-sha256") ?? "").trim().toLowerCase();
        const actualSha = NodeCrypto.createHash("sha256").update(payloadGzip).digest("hex");
        if (expectedSha && expectedSha !== actualSha) {
          throw new Error("Downloaded snapshot failed SHA-256 integrity check");
        }

        const files = unpackTarGz(payloadGzip);
        const sqliteBytes = files.get("statev2.sqlite");
        if (!sqliteBytes || sqliteBytes.length === 0) {
          throw new Error("Snapshot archive does not contain statev2.sqlite");
        }

        const pendingTmp = `${config.dbPath}.pending-restore.tmp.${NodeCrypto.randomBytes(4).toString("hex")}`;
        const pendingFinal = `${config.dbPath}.pending-restore`;
        NodeFS.writeFileSync(pendingTmp, sqliteBytes, { mode: 0o600 });
        try {
          verifySqliteSnapshotFile(pendingTmp);
        } catch (err) {
          NodeFS.rmSync(pendingTmp, { force: true });
          throw err;
        }
        const counts = inspectSqliteCounts(pendingTmp);
        NodeFS.renameSync(pendingTmp, pendingFinal);

        const marker: PendingRestoreMarker = {
          snapshotId: resp.headers.get("x-t3rw-snapshot-id") ?? requestedId,
          createdAt: resp.headers.get("x-t3rw-created-at") ?? new Date().toISOString(),
          stagedAt: new Date().toISOString(),
          sha256: actualSha,
          threadCount: counts.threadCount,
          messageCount: counts.messageCount,
        };
        NodeFS.writeFileSync(
          NodePath.join(config.stateDir, "restore-pending.json"),
          JSON.stringify(marker, null, 2),
          { encoding: "utf8", mode: 0o600 },
        );
        return marker;
      },
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(Effect.result);

    if (restoreOutcome._tag === "Failure") {
      return jsonResponse(502, { ok: false, error: restoreOutcome.failure });
    }

    return jsonResponse(200, {
      ok: true,
      staged: true,
      requiresRestart: true,
      pendingRestore: restoreOutcome.success,
    });
  }).pipe(handleAuthErrors),
);

const layerDeleteRoute = HttpRouter.add(
  "POST",
  "/api/remote-sync/delete",
  Effect.gen(function* () {
    yield* requireOperateAuth();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const settingsSvc = yield* ServerSettingsModule.ServerSettingsService;
    const settings = yield* settingsSvc.getSettings.pipe(Effect.orDie);
    const body = yield* request.json.pipe(
      Effect.map((v) =>
        v && typeof v === "object"
          ? (v as { snapshotId?: unknown; instanceId?: unknown; expectedHostWsUrl?: unknown })
          : {},
      ),
      Effect.orElseSucceed(
        () => ({}) as { snapshotId?: unknown; instanceId?: unknown; expectedHostWsUrl?: unknown },
      ),
    );
    const preferredInstanceId =
      (typeof body.instanceId === "string" && body.instanceId.trim()) ||
      parseInstanceIdFromUrl(request.url);
    if (!preferredInstanceId) {
      return jsonResponse(400, {
        ok: false,
        error: "instanceId is required; refresh or upgrade your T3 Code client and retry.",
      });
    }
    const target = resolveRemoteSyncTarget(settings, config.stateDir, preferredInstanceId);
    if (!target) {
      return jsonResponse(400, {
        ok: false,
        error: `Remote Workspace Host instance "${preferredInstanceId}" is not configured or disabled.`,
      });
    }
    const hostCheck = verifyExpectedHostWsUrl(target, body.expectedHostWsUrl);
    if (!hostCheck.ok) {
      return jsonResponse(hostCheck.status, { ok: false, error: hostCheck.error });
    }
    const snapshotId = typeof body.snapshotId === "string" ? body.snapshotId.trim() : "";
    if (!snapshotId) {
      return jsonResponse(400, { ok: false, error: "snapshotId is required" });
    }

    const res = yield* Effect.tryPromise({
      try: async () => {
        const resp = await fetch(
          `${target.httpBaseUrl}/api/sync/snapshots/${encodeURIComponent(snapshotId)}`,
          {
            method: "DELETE",
            headers: buildSyncHeaders(target),
          },
        );
        const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || `Delete failed (HTTP ${resp.status})`);
        }
        return true;
      },
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(Effect.result);

    if (res._tag === "Failure") {
      return jsonResponse(502, { ok: false, error: res.failure });
    }
    return jsonResponse(200, { ok: true });
  }).pipe(handleAuthErrors),
);

function parseInstanceIdFromUrl(rawUrl: string): string | undefined {
  try {
    const parsedUrl = new URL(rawUrl, "https://request.invalid");
    const rawInst = parsedUrl.searchParams.get("instanceId")?.trim();
    return rawInst || undefined;
  } catch {
    return undefined;
  }
}

const layerQuotaRoute = HttpRouter.add(
  "GET",
  "/api/remote-sync/quota",
  Effect.gen(function* () {
    yield* requireOperateAuth();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const settingsSvc = yield* ServerSettingsModule.ServerSettingsService;
    const settings = yield* settingsSvc.getSettings.pipe(Effect.orDie);
    const preferredInstanceId = parseInstanceIdFromUrl(request.url);
    const target = resolveRemoteSyncTarget(settings, config.stateDir, preferredInstanceId);
    if (!target) {
      return jsonResponse(200, {
        ok: true,
        configured: false,
        quota: null,
      });
    }

    const res = yield* Effect.tryPromise({
      try: async (signal) => {
        const resp = await fetch(`${target.httpBaseUrl}/api/sync/quota`, {
          method: "GET",
          signal,
          headers: buildSyncHeaders(target),
        });
        const data = (await resp.json()) as {
          ok?: boolean;
          quota?: unknown;
          error?: string;
        };
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || `Remote host returned HTTP ${resp.status}`);
        }
        return data.quota ?? null;
      },
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(Effect.result);

    if (res._tag === "Failure") {
      return jsonResponse(502, {
        ok: false,
        configured: true,
        error: res.failure,
      });
    }
    const latest = yield* settingsSvc.getSettings.pipe(Effect.orDie);
    const current = resolveRemoteSyncTarget(latest, config.stateDir, preferredInstanceId);
    if (
      current?.wsUrl !== target.wsUrl ||
      current.bearerToken !== target.bearerToken ||
      current.clientId !== target.clientId
    ) {
      return jsonResponse(409, {
        ok: false,
        error: "Remote quota target changed during the request.",
      });
    }
    return jsonResponse(200, {
      ok: true,
      configured: true,
      hostUrl: target.httpBaseUrl,
      quota: res.success,
    });
  }).pipe(handleAuthErrors),
);

const layerAccountsRoute = HttpRouter.add(
  "GET",
  "/api/remote-sync/accounts",
  Effect.gen(function* () {
    yield* requireOperateAuth();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const settingsSvc = yield* ServerSettingsModule.ServerSettingsService;
    const settings = yield* settingsSvc.getSettings.pipe(Effect.orDie);
    const preferredInstanceId = parseInstanceIdFromUrl(request.url);
    const target = resolveRemoteSyncTarget(settings, config.stateDir, preferredInstanceId);
    if (!target) {
      return jsonResponse(200, { ok: true, configured: false, accounts: [] });
    }

    const res = yield* Effect.tryPromise({
      try: async () => {
        const resp = await fetch(`${target.httpBaseUrl}/api/sync/accounts`, {
          method: "GET",
          headers: buildSyncHeaders(target),
        });
        const data = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          hostName?: string;
          accounts?: unknown[];
          error?: string;
        };
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || `Remote host returned HTTP ${resp.status}`);
        }
        return data;
      },
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(Effect.result);

    if (res._tag === "Failure") {
      return jsonResponse(502, { ok: false, configured: true, error: res.failure });
    }
    return jsonResponse(200, {
      ok: true,
      configured: true,
      hostUrl: target.httpBaseUrl,
      hostName: res.success.hostName ?? "",
      accounts: res.success.accounts ?? [],
    });
  }).pipe(handleAuthErrors),
);

const layerProviderLimitsRoute = HttpRouter.add(
  "GET",
  "/api/remote-sync/provider-limits",
  Effect.gen(function* () {
    yield* requireOperateAuth();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const settingsSvc = yield* ServerSettingsModule.ServerSettingsService;
    const settings = yield* settingsSvc.getSettings.pipe(Effect.orDie);
    const parsedUrl = new URL(request.url, "http://127.0.0.1");
    const preferredInstanceId = parsedUrl.searchParams.get("instanceId")?.trim() || undefined;
    const target = resolveRemoteSyncTarget(settings, config.stateDir, preferredInstanceId);
    if (!target) {
      return jsonResponse(200, { ok: true, configured: false, limits: [] });
    }
    const qs = new URLSearchParams();
    const eng = parsedUrl.searchParams.get("engine")?.trim();
    const acct = parsedUrl.searchParams.get("accountId")?.trim();
    const refresh = parsedUrl.searchParams.get("refresh")?.trim();
    if (eng) qs.set("engine", eng);
    if (acct) qs.set("accountId", acct);
    if (refresh === "1") qs.set("refresh", "1");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";

    const res = yield* Effect.tryPromise({
      try: async () => {
        const resp = await fetch(`${target.httpBaseUrl}/api/sync/provider-limits${suffix}`, {
          method: "GET",
          headers: buildSyncHeaders(target),
        });
        const data = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          limits?: unknown[];
          snapshot?: unknown;
          error?: string;
        };
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || `Remote host returned HTTP ${resp.status}`);
        }
        return data;
      },
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(Effect.result);

    if (res._tag === "Failure") {
      return jsonResponse(502, { ok: false, configured: true, error: res.failure });
    }
    return jsonResponse(200, {
      ok: true,
      configured: true,
      hostUrl: target.httpBaseUrl,
      limits: res.success.limits ?? [],
      ...(res.success.snapshot ? { snapshot: res.success.snapshot } : {}),
    });
  }).pipe(handleAuthErrors),
);

const DRIVER_DISPLAY_PREFIX: Record<string, string> = {
  codex: "Codex",
  claudeAgent: "Claude Code",
  antigravity: "Antigravity",
};

/**
 * P0-05 + 5.1: Server-side controlled multi-account sync!
 * Uses ONLY the already-persisted Host URL & materialized secret (never unsaved form inputs or redacted sentinels),
 * preserves existing user names/enabled flags/custom models/env vars, and preserves dynamic account selection.
 */
export const layerSyncAccountsRoute = HttpRouter.add(
  "POST",
  "/api/remote-sync/sync-accounts",
  Effect.gen(function* () {
    yield* requireOperateAuth();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const settingsSvc = yield* ServerSettingsModule.ServerSettingsService;
    const settings = yield* settingsSvc.getSettings.pipe(Effect.orDie);
    const body = yield* request.json.pipe(
      Effect.map((v) =>
        v && typeof v === "object"
          ? (v as { instanceId?: unknown; expectedHostWsUrl?: unknown })
          : {},
      ),
      Effect.orElseSucceed(() => ({}) as { instanceId?: unknown; expectedHostWsUrl?: unknown }),
    );
    const preferredInstanceId =
      (typeof body.instanceId === "string" && body.instanceId.trim()) ||
      parseInstanceIdFromUrl(request.url);
    if (!preferredInstanceId) {
      return jsonResponse(400, {
        ok: false,
        error: "instanceId is required; refresh or upgrade your T3 Code client and retry.",
      });
    }
    const target = resolveRemoteSyncTarget(settings, config.stateDir, preferredInstanceId);

    if (!target) {
      return jsonResponse(400, {
        ok: false,
        error: `Remote Workspace Host instance "${preferredInstanceId}" is not configured or disabled.`,
      });
    }
    const hostCheck = verifyExpectedHostWsUrl(target, body.expectedHostWsUrl);
    if (!hostCheck.ok) {
      return jsonResponse(hostCheck.status, { ok: false, error: hostCheck.error });
    }

    const initialInstances: Readonly<Record<string, ProviderInstanceConfig>> = {
      ...settings.providerInstances,
    };
    const sourceInstance = initialInstances[preferredInstanceId];

    const res = yield* Effect.tryPromise({
      try: async () => {
        const resp = await fetch(`${target.httpBaseUrl}/api/sync/accounts`, {
          method: "GET",
          headers: buildSyncHeaders(target),
        });
        const data = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          accounts?: Array<{
            engine?: string;
            accountId?: string;
            isDefault?: boolean;
            label?: string;
            enabled?: boolean;
            authenticated?: boolean;
            email?: string;
          }>;
          error?: string;
        };
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || `Remote host returned HTTP ${resp.status}`);
        }
        return data.accounts ?? [];
      },
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(Effect.result);

    if (res._tag === "Failure") {
      return jsonResponse(502, { ok: false, error: res.failure });
    }

    const accounts = res.success;
    const defaults = remoteAccountDefaults(accounts);
    const initialAccountInstanceIds = buildInitialSyncedAccountMap(
      initialInstances,
      target.wsUrl,
      defaults,
    );
    let synced = 0;
    let failed = 0;
    let abortedBySourceChange = false;

    for (const acct of accounts) {
      if (!acct.enabled || !acct.engine || !acct.accountId) continue;
      const driver = remoteEngineToDriverKind(acct.engine);
      if (!driver) continue;
      const cleanAcct = acct.accountId.trim().toLowerCase();
      if (!cleanAcct) continue;

      const prefix =
        acct.engine === "codex" ? "codex" : acct.engine === "claude" ? "claude" : "antigravity";
      const latestSettings = yield* settingsSvc.getSettings.pipe(Effect.orDie);
      // R26-P1-01 + R27-P1-01: Abort immediately if the source instance disconnected, disabled, changed account, or changed Host!
      if (
        !isRemoteSyncSourceInstanceStillBound(
          latestSettings,
          preferredInstanceId,
          target.wsUrl,
          sourceInstance,
        )
      ) {
        abortedBySourceChange = true;
        break;
      }
      const allInstances = latestSettings.providerInstances ?? {};
      // R28-P1-01 + R28-P1-02: Preserve original instance ID for accounts bound at sync start;
      // only allocate a new free slot (checking driver, mode, host, AND account ID) for newly discovered accounts.
      const instanceId = resolveSyncedAccountTargetInstanceId({
        defaults,
        initialAccountInstanceIds,
        initialInstances,
        latestInstances: allInstances,
        driver,
        enginePrefix: prefix,
        normalizedHostWsUrl: target.wsUrl,
        cleanAccountId: cleanAcct,
      });
      const defaultName =
        cleanAcct === defaults.get(driver)
          ? undefined
          : `${DRIVER_DISPLAY_PREFIX[driver] ?? driver} · ${acct.label?.trim() || cleanAcct}`;

      // R27-P1-01: Synthesize from the latest lock-held settings and abort on any source or target conflict!
      const upsertRes = yield* settingsSvc
        .updateProviderInstanceWithCurrent(instanceId, (current) => {
          const nextInstance = synthesizeSyncedAccountInstance({
            currentSettings: current,
            initialInstances,
            sourceInstanceId: preferredInstanceId,
            defaults,
            target,
            instanceId,
            driver,
            cleanAccountId: cleanAcct,
            defaultDisplayName: defaultName,
          });
          if (!nextInstance) {
            return { kind: "skip" as const };
          }
          return { kind: "upsert" as const, instance: nextInstance };
        })
        .pipe(Effect.result);
      if (upsertRes._tag === "Success") {
        if (!upsertRes.success.applied) {
          abortedBySourceChange = true;
          break;
        }
        synced += 1;
      } else {
        failed += 1;
      }
    }

    if (abortedBySourceChange) {
      return jsonResponse(409, {
        ok: false,
        synced,
        failed,
        aborted: true,
        error:
          "Remote Workspace Host connection changed while syncing accounts; remaining updates were aborted.",
      });
    }

    return jsonResponse(200, {
      ok: failed === 0,
      synced,
      failed,
      accounts,
      ...(failed > 0 ? { error: `Failed to persist ${failed} remote account instance(s).` } : {}),
    });
  }).pipe(handleAuthErrors),
);

const AUTO_BACKUP_NOTE_PREFIX = "[auto]";

/**
 * Background daemon that periodically checks if local statev2.sqlite / keybindings changed and uploads
 * an atomic `kind: "auto"` cloud backup when `remoteCloudAutoBackupEnabled` is turned on.
 * Host atomically prunes ONLY `kind === "auto"` snapshots (manual snapshots are 100% untouched!).
 */
const layerAutoBackupDaemon = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const settingsSvc = yield* ServerSettingsModule.ServerSettingsService;
    const sql = yield* SqlClient.SqlClient;

    let lastBackupAtMs = 0;
    let lastFingerprint = "";
    let nextRetryAtMs = 0;
    let consecutiveFailures = 0;

    const tick = Effect.gen(function* () {
      const settings = yield* settingsSvc.getSettings.pipe(Effect.orDie);
      if (!settings.remoteCloudAutoBackupEnabled) return;
      const now = Date.now();
      if (nextRetryAtMs > now) return;

      const target = resolveAutoBackupRemoteSyncTarget(settings, config.stateDir);
      if (!target) return;

      const intervalMs =
        Math.max(5, Math.min(1440, settings.remoteCloudAutoBackupIntervalMinutes)) * 60_000;
      if (lastBackupAtMs > 0 && now - lastBackupAtMs < intervalMs) return;

      const targetScopeKey = NodeCrypto.createHash("sha256")
        .update(`${target.httpBaseUrl}|${target.clientId}`)
        .digest("hex")
        .slice(0, 12);
      const currentFp = computeLocalDbFingerprint(
        config.dbPath,
        config.keybindingsConfigPath,
        targetScopeKey,
      );
      if (!currentFp || currentFp === lastFingerprint) return;

      const keepCount = Math.max(1, Math.min(30, settings.remoteCloudAutoBackupKeepCount));
      const uploaded = yield* executeCloudBackupUpload(sql, config, target, {
        note: `${AUTO_BACKUP_NOTE_PREFIX} ${NodeOS.hostname()}`,
        kind: "auto",
        keepAutoCount: keepCount,
      }).pipe(Effect.result);

      if (uploaded._tag !== "Success") {
        consecutiveFailures += 1;
        const backoffMs =
          uploaded.failure.code === "CLOUD_SYNC_DISABLED"
            ? 10 * 60_000
            : Math.min(30 * 60_000, 60_000 * 2 ** Math.min(5, consecutiveFailures - 1));
        nextRetryAtMs = Date.now() + backoffMs;
        yield* Effect.logWarning("Automatic cloud backup failed", {
          error: uploaded.failure.message,
          code: uploaded.failure.code,
          nextRetryInSec: Math.round(backoffMs / 1000),
        });
        return;
      }

      consecutiveFailures = 0;
      nextRetryAtMs = 0;
      lastBackupAtMs = Date.now();
      lastFingerprint = currentFp;
    });

    yield* Effect.forkScoped(
      Effect.forever(
        Effect.sleep(Duration.seconds(60)).pipe(
          Effect.andThen(
            tick.pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  Effect.logWarning("Automatic cloud backup tick failed", {
                    cause: Cause.pretty(cause),
                  }),
              ),
            ),
          ),
        ),
      ),
    );
  }),
);

const layerSharedCatalogRoute = HttpRouter.add(
  "GET",
  "/api/remote-sync/shared-catalog",
  Effect.gen(function* () {
    yield* requireOperateAuth();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const settingsSvc = yield* ServerSettingsModule.ServerSettingsService;
    const settings = yield* settingsSvc.getSettings.pipe(Effect.orDie);
    const preferredInstanceId = parseInstanceIdFromUrl(request.url);
    const target = resolveRemoteSyncTarget(settings, config.stateDir, preferredInstanceId);
    if (!target) {
      return jsonResponse(200, {
        ok: true,
        configured: false,
        allowLocalMcpBridge: true,
        skills: [],
        mcps: [],
      });
    }

    const res = yield* Effect.tryPromise({
      try: async () => {
        const resp = await fetch(`${target.httpBaseUrl}/api/sync/shared-catalog`, {
          method: "GET",
          headers: buildSyncHeaders(target),
        });
        const data = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          hostName?: string;
          allowLocalMcpBridge?: boolean;
          skills?: unknown[];
          mcps?: unknown[];
          error?: string;
        };
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || `Remote host returned HTTP ${resp.status}`);
        }
        return data;
      },
      catch: (err) => (err instanceof Error ? err.message : String(err)),
    }).pipe(Effect.result);

    if (res._tag === "Failure") {
      return jsonResponse(502, { ok: false, configured: true, error: res.failure });
    }
    return jsonResponse(200, {
      ok: true,
      configured: true,
      hostUrl: target.httpBaseUrl,
      hostName: res.success.hostName ?? "",
      allowLocalMcpBridge: res.success.allowLocalMcpBridge !== false,
      skills: res.success.skills ?? [],
      mcps: res.success.mcps ?? [],
    });
  }).pipe(handleAuthErrors),
);

const layerDiscoverLocalMcpsRoute = HttpRouter.add(
  "GET",
  "/api/remote-sync/discover-local-mcps",
  Effect.gen(function* () {
    yield* requireOperateAuth();
    const servers = discoverLocalCliMcpConfigs();
    return jsonResponse(200, { ok: true, servers });
  }).pipe(handleAuthErrors),
);

export const layerRoutes = Layer.mergeAll(
  layerListSnapshotsRoute,
  layerBackupRoute,
  layerRestoreRoute,
  layerDeleteRoute,
  layerQuotaRoute,
  layerAccountsRoute,
  layerSyncAccountsRoute,
  layerProviderLimitsRoute,
  layerSharedCatalogRoute,
  layerDiscoverLocalMcpsRoute,
  layerAutoBackupDaemon,
);
