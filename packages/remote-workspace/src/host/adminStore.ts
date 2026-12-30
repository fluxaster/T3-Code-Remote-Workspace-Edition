import {
  buildUsageAnalytics,
  exportHistoryWindow,
  filterUsage,
  keyUsageRates,
  pricedUsage,
  readInterval,
  resolveAnalyticsWindow,
  RpcDayCache,
  sessionMetrics,
  type UsageFilter,
} from "./usageAnalytics.ts";
import {
  amendUsageDetail,
  commitUsageJournal,
  partitionUnlimitedBootTurns,
  prepareAmendments,
  publishedUsageDay,
  stageBatch,
  findSettlement,
  parseReviewUsage,
  recoveredDetails,
  replayCodexReview,
  reviewIntent,
  stagedParents,
  prepareUsage,
  type BillableUsage,
  type JournalIntent,
  type PendingLedgerDelta,
  type PendingUsageAmendment,
  type QuotaLedgerFile,
  type UsageAmendment,
} from "./usageLedgerJournal.ts";
import {
  cloneLedger,
  makeEmptyLedger,
  parseCodexCheckpoints,
  parseQuotaLedger,
  rolloverLedgerIfNeeded,
  parseStagedUsage,
  type CodexCheckpoints,
  type StagedCodexUsage,
} from "./quotaLedgerFormat.ts";
import { turnBudget, type InflightMarker as Reservation } from "./turnBudget.ts";
import { BillingReceipts } from "./billingReceipts.ts";
import { codexBaselineStatus, LegacyCodexBaselines, reviewCount } from "./legacyCodexBaselines.ts";
import type {
  GlobalQuotaConfig,
  RpcLatencyRecord,
  SessionTranscriptEntry,
  UsageRecord,
  UsageTimeRangeQuery,
} from "./usageTypes.ts";
import type { CloudSyncSnapshotMeta } from "../protocol/cloudSync.ts";
export type {
  GlobalQuotaConfig,
  RpcLatencyRecord,
  SessionTranscriptEntry,
  UsageRecord,
  UsageTimeRangeQuery,
};
import type { ClaudeCheckpoint } from "./claudeUsageTracking.ts";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import type { AgentEngineKind } from "../protocol/types.ts";
import { REMOTE_API_KEY_PREFIX } from "../protocol/accessKey.ts";
import { redactSecrets } from "./accountAuthSync.ts";

type InflightMarker = Reservation & { reviewUsage?: JournalIntent };

export interface AdminSwitches {
  recordAuditLogs: boolean;
  recordUsageMetrics: boolean;
  recordConversationTranscripts: boolean;
  /** Controls whether native CLI session history (Codex sessions, Claude projects, Agy ACP DB) persists across leases */
  persistNativeSessionHistory: boolean;
  /** Controls whether Host runs on-demand single-flight OAuth pre-refresh before launching sessions */
  autoRefreshOAuthTokens: boolean;
  enableCloudSync: boolean;
  allowClientLocalMcpBridge: boolean;
  enforceIpPolicy: boolean;
  enforceQuotas: boolean;
  enginesEnabled: Record<AgentEngineKind, boolean>;
  retentionDays: number;
}

export type { CloudSyncSnapshotMeta };

export interface IpRule {
  id: string;
  cidr: string;
  note: string;
  createdAt: string;
}

export interface IpPolicyConfig {
  mode: "blacklist" | "whitelist";
  blacklist: IpRule[];
  whitelist: IpRule[];
}

export interface EngineAccountProfile {
  accountId: string;
  engine: AgentEngineKind;
  label: string;
  enabled: boolean;
  createdAt: string;
  note: string;
}

export interface SharedSkillRecord {
  id: string;
  slug: string;
  name: string;
  description: string;
  content: string;
  enabled: boolean;
  engines: AgentEngineKind[];
  createdAt: string;
  updatedAt: string;
}

export interface SharedMcpServerRecord {
  id: string;
  slug: string;
  name: string;
  url: string;
  headers: Record<string, string>;
  enabled: boolean;
  engines: AgentEngineKind[];
  createdAt: string;
  updatedAt: string;
}

export interface PublicSharedMcpView {
  id: string;
  slug: string;
  name: string;
  url: string;
  headerKeys: string[];
  headersMasked: Record<string, string>;
  enabled: boolean;
  engines: AgentEngineKind[];
  createdAt: string;
  updatedAt: string;
}

export interface AdminConfigFile {
  version: 1;
  adminPasswordSalt: string;
  adminPasswordHash: string;
  switches: AdminSwitches;
  ipPolicy: IpPolicyConfig;
  globalQuota: GlobalQuotaConfig;
  accounts?: EngineAccountProfile[];
  sharedSkills?: SharedSkillRecord[];
  sharedMcps?: SharedMcpServerRecord[];
}

export interface ApiKeyRecord {
  keyId: string;
  name: string;
  note: string;
  prefix: string;
  keyHash: string;
  enabled: boolean;
  revoked: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  expiresAt: string | null;
  allowedEngines: AgentEngineKind[];
  allowedAccounts?: Partial<Record<AgentEngineKind, string[]>>;
  defaultAccounts?: Partial<Record<AgentEngineKind, string>>;
  allowSharedSkills?: boolean;
  allowSharedMcps?: boolean;
  allowLocalMcpBridge?: boolean;
  maxConcurrentSessions: number;
  dailyTokenLimit: number;
  monthlyTokenLimit: number;
  allowedIps: string[];
}

export interface PublicApiKeyView {
  keyId: string;
  name: string;
  note: string;
  prefix: string;
  enabled: boolean;
  revoked: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  expiresAt: string | null;
  allowedEngines: AgentEngineKind[];
  allowedAccounts?: Partial<Record<AgentEngineKind, string[]>>;
  defaultAccounts?: Partial<Record<AgentEngineKind, string>>;
  allowSharedSkills?: boolean;
  allowSharedMcps?: boolean;
  allowLocalMcpBridge?: boolean;
  maxConcurrentSessions: number;
  dailyTokenLimit: number;
  monthlyTokenLimit: number;
  allowedIps: string[];
  todayTokens: number;
  monthTokens: number;
  totalTokens: number;
  totalRequests: number;
}

export interface AuditLogEntry {
  id: string;
  ts: string;
  category: "auth" | "session" | "key" | "ip" | "quota" | "egress" | "engine" | "admin";
  action: string;
  severity: "info" | "warn" | "error";
  actor: string;
  clientIp: string;
  detail: string;
}

export interface ObservedIpInfo {
  ip: string;
  firstSeenAt: string;
  lastSeenAt: string;
  connections: number;
  authFailures: number;
  lastKeyName: string;
  lastDeviceName: string;
}

export type ApiKeyVerifyResult =
  | { ok: true; key: ApiKeyRecord }
  | {
      ok: false;
      code: "AUTH_INVALID" | "KEY_DISABLED" | "KEY_REVOKED" | "KEY_EXPIRED" | "IP_BLOCKED";
      message: string;
    };

const DEFAULT_SWITCHES: AdminSwitches = {
  recordAuditLogs: true,
  recordUsageMetrics: true,
  recordConversationTranscripts: true,
  persistNativeSessionHistory: true,
  autoRefreshOAuthTokens: true,
  enableCloudSync: true,
  allowClientLocalMcpBridge: true,
  enforceIpPolicy: true,
  enforceQuotas: true,
  enginesEnabled: { codex: true, claude: true, agy: true },
  retentionDays: 30,
};

const DEFAULT_IP_POLICY: IpPolicyConfig = {
  mode: "blacklist",
  blacklist: [],
  whitelist: [],
};

const DEFAULT_GLOBAL_QUOTA: GlobalQuotaConfig = {
  dailyTokenLimit: 0,
  monthlyTokenLimit: 0,
  maxTotalConcurrentSessions: 0,
  maxSessionsPerDevice: 0,
  maxSnapshotsPerKey: 10,
  idleSessionTimeoutMinutes: 30,
};

const VALID_ENGINE_SET = new Set<string>(["codex", "claude", "agy"]);
const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function isValidAccountId(accountId: string): boolean {
  return accountId === "default" || ACCOUNT_ID_RE.test(accountId);
}

function deriveSafeAccountId(
  rawId: string,
  rawLabel: string,
  existingIds: ReadonlySet<string>,
): string {
  const explicit = rawId.trim().toLowerCase();
  if (explicit === "default") {
    throw new Error('Account ID "default" is reserved; leave empty or choose another identifier.');
  }
  const source = explicit || rawLabel.trim().toLowerCase();
  let base = source
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/[-_]+$/, "")
    .slice(0, 28);
  if (!base || base === "default") {
    base = `acct_${crypto.randomBytes(3).toString("hex")}`;
  }
  let candidate = base;
  let suffix = 2;
  while (existingIds.has(candidate) || candidate === "default" || !ACCOUNT_ID_RE.test(candidate)) {
    const tag = `-${suffix}`;
    candidate = `${base.slice(0, Math.max(1, 32 - tag.length))}${tag}`;
    suffix += 1;
    if (suffix > 999) {
      candidate = `acct_${crypto.randomBytes(4).toString("hex")}`;
      break;
    }
  }
  return candidate;
}

function defaultAccountSeed(): EngineAccountProfile[] {
  const now = new Date().toISOString();
  return [
    {
      accountId: "default",
      engine: "codex",
      label: "Default",
      enabled: true,
      createdAt: now,
      note: "",
    },
    {
      accountId: "default",
      engine: "claude",
      label: "Default",
      enabled: true,
      createdAt: now,
      note: "",
    },
    {
      accountId: "default",
      engine: "agy",
      label: "Default",
      enabled: true,
      createdAt: now,
      note: "",
    },
  ];
}

function normalizeAccountsList(raw: unknown): EngineAccountProfile[] {
  const out: EngineAccountProfile[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const engine =
        typeof rec.engine === "string" && VALID_ENGINE_SET.has(rec.engine)
          ? (rec.engine as AgentEngineKind)
          : null;
      const accountId = typeof rec.accountId === "string" ? rec.accountId.trim().toLowerCase() : "";
      if (!engine || !isValidAccountId(accountId)) continue;
      const key = `${engine}:${accountId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        accountId,
        engine,
        label:
          typeof rec.label === "string" && rec.label.trim()
            ? rec.label.trim().slice(0, 64)
            : accountId === "default"
              ? "Default"
              : accountId,
        enabled: typeof rec.enabled === "boolean" ? rec.enabled : true,
        createdAt:
          typeof rec.createdAt === "string" && rec.createdAt
            ? rec.createdAt
            : new Date().toISOString(),
        note: typeof rec.note === "string" ? rec.note.trim().slice(0, 200) : "",
      });
    }
  }
  for (const seed of defaultAccountSeed()) {
    const key = `${seed.engine}:${seed.accountId}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.unshift(seed);
    }
  }
  return out;
}

function sanitizeKeyAllowedAccounts(
  raw: unknown,
): Partial<Record<AgentEngineKind, string[]>> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("allowedAccounts must be an object mapping engine -> accountId[]");
  }
  const out: Partial<Record<AgentEngineKind, string[]>> = {};
  for (const [eng, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_ENGINE_SET.has(eng)) throw new Error(`Invalid engine in allowedAccounts: "${eng}"`);
    if (val === undefined || val === null) continue;
    if (!Array.isArray(val)) throw new Error(`allowedAccounts.${eng} must be an array`);
    const ids: string[] = [];
    for (const item of val) {
      const id = String(item).trim().toLowerCase();
      if (!id) continue;
      if (!isValidAccountId(id))
        throw new Error(`Invalid accountId in allowedAccounts.${eng}: "${id}"`);
      if (!ids.includes(id)) ids.push(id);
    }
    // P1-02: Preserve explicit empty array `[]` (meaning NO accounts allowed for this engine!) instead of collapsing to undefined.
    out[eng as AgentEngineKind] = ids;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeKeyDefaultAccounts(
  raw: unknown,
): Partial<Record<AgentEngineKind, string>> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("defaultAccounts must be an object mapping engine -> accountId");
  }
  const out: Partial<Record<AgentEngineKind, string>> = {};
  for (const [eng, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_ENGINE_SET.has(eng)) throw new Error(`Invalid engine in defaultAccounts: "${eng}"`);
    if (val === undefined || val === null || val === "") continue;
    const id = String(val).trim().toLowerCase();
    if (!isValidAccountId(id))
      throw new Error(`Invalid accountId in defaultAccounts.${eng}: "${id}"`);
    out[eng as AgentEngineKind] = id;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
const MAX_SESSION_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_SESSION_CACHE_ITEMS = 500;
const MAX_TAIL_READ_BYTES = 4 * 1024 * 1024;
const MAX_ADMIN_SESSIONS = 128;
const MAX_LOGIN_FAILURES_TRACKED = 2048;
const MAX_OBSERVED_IPS = 1024;
const MAX_SYNC_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const MAX_SYNC_UNCOMPRESSED_BYTES = 192 * 1024 * 1024;
const MAX_GLOBAL_SYNC_STORAGE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB cap on Remote Workspace Host

function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey, "utf8").digest("hex");
}

function hashAdminPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 32).toString("hex");
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

export function normalizeClientIp(raw: string | undefined): string {
  if (!raw) return "unknown";
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  let ip = parts[parts.length - 1] ?? "";
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (ip === "::1") return "127.0.0.1";
  if (!ip || net.isIP(ip) === 0) return "unknown";
  return ip;
}

export function isLoopbackSocketAddress(raw: string | undefined): boolean {
  if (!raw) return false;
  return raw === "127.0.0.1" || raw === "::1" || raw === "::ffff:127.0.0.1";
}

export function isDirectLoopbackRequest(req: {
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string | undefined };
}): boolean {
  if (!isLoopbackSocketAddress(req.socket?.remoteAddress)) return false;
  return !Boolean(
    req.headers["x-forwarded-for"] || req.headers["x-real-ip"] || req.headers.forwarded,
  );
}

export function resolveHttpClientIp(req: {
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string | undefined };
}): string {
  const remote = req.socket?.remoteAddress;
  if (isLoopbackSocketAddress(remote)) {
    const xri = req.headers["x-real-ip"];
    const xriStr = Array.isArray(xri) ? xri[0] : xri;
    if (typeof xriStr === "string" && xriStr.trim()) {
      return normalizeClientIp(xriStr);
    }
    const xff = req.headers["x-forwarded-for"];
    const xffStr = Array.isArray(xff) ? xff[xff.length - 1] : xff;
    if (typeof xffStr === "string" && xffStr.trim()) {
      return normalizeClientIp(xffStr);
    }
  }
  return normalizeClientIp(remote);
}

function ipv4ToInt(ip: string): number | null {
  if (net.isIPv4(ip) === false) return null;
  const parts = ip.split(".");
  let out = 0;
  for (const p of parts) {
    out = (out << 8) | Number(p);
  }
  return out >>> 0;
}

function ipv6ToBigInt(ip: string): bigint | null {
  if (!net.isIPv6(ip)) return null;
  let expanded = ip;
  if (expanded.includes(".")) {
    const lastColon = expanded.lastIndexOf(":");
    const v4 = ipv4ToInt(expanded.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    expanded = `${expanded.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = expanded.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  let val = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    val = (val << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return val;
}

export function ipMatchesCidr(rawIp: string, rawRule: string): boolean {
  const ip = normalizeClientIp(rawIp);
  if (ip === "unknown") return false;
  const rule = rawRule.trim();
  if (!rule) return false;
  if (rule === "*") return true;
  if (!rule.includes("/")) {
    const normRule = normalizeClientIp(rule);
    if (normRule === "unknown") return false;
    if (net.isIPv6(ip) && net.isIPv6(normRule)) {
      return ipv6ToBigInt(ip) === ipv6ToBigInt(normRule);
    }
    return ip === normRule;
  }
  const parts = rule.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1] || !/^\d+$/.test(parts[1])) return false;
  const baseIp = normalizeClientIp(parts[0]);
  const bits = Number(parts[1]);
  if (net.isIPv4(baseIp) && net.isIPv4(ip)) {
    if (bits < 0 || bits > 32) return false;
    const ipInt = ipv4ToInt(ip);
    const baseInt = ipv4ToInt(baseIp);
    if (ipInt === null || baseInt === null) return false;
    if (bits === 0) return true;
    const mask = (~0 << (32 - bits)) >>> 0;
    return (ipInt & mask) === (baseInt & mask);
  }
  if (net.isIPv6(baseIp) && net.isIPv6(ip)) {
    if (bits < 0 || bits > 128) return false;
    const ipBig = ipv6ToBigInt(ip);
    const baseBig = ipv6ToBigInt(baseIp);
    if (ipBig === null || baseBig === null) return false;
    if (bits === 0) return true;
    const shift = BigInt(128 - bits);
    return ipBig >> shift === baseBig >> shift;
  }
  return false;
}

export function isValidIpOrCidr(raw: string): boolean {
  const rule = raw.trim();
  if (!rule) return false;
  if (!rule.includes("/")) {
    return normalizeClientIp(rule) !== "unknown";
  }
  const parts = rule.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1] || !/^\d+$/.test(parts[1])) return false;
  const base = normalizeClientIp(parts[0]);
  const bits = Number(parts[1]);
  if (net.isIPv4(base)) return bits >= 0 && bits <= 32;
  if (net.isIPv6(base)) return bits >= 0 && bits <= 128;
  return false;
}

function renameSyncWithWinRetry(tmp: string, filePath: string): void {
  const maxAttempts = process.platform === "win32" ? 6 : 1;
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (
        process.platform === "win32" &&
        (code === "EPERM" || code === "EBUSY" || code === "EACCES") &&
        attempt < maxAttempts - 1
      ) {
        lastErr = err;
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
        } catch {
          // ignore
        }
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function writeFileAtomic(filePath: string, content: string | Buffer, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString("hex")}`;
  try {
    if (typeof content === "string") {
      fs.writeFileSync(tmp, content, { encoding: "utf8", mode, flush: true });
    } else {
      fs.writeFileSync(tmp, content, { mode, flush: true });
    }
    renameSyncWithWinRetry(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function appendJsonl(filePath: string, obj: unknown): number {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  // P1-R5-02: Repair truncated trailing JSONL line boundary (missing `\n` from prior partial write EIO)
  // in the same atomic append payload so the new valid JSON line is NEVER concatenated onto a broken tail!
  let prefix = "";
  if (fs.existsSync(filePath)) {
    const st = fs.statSync(filePath);
    if (st.size > 0) {
      const fd = fs.openSync(filePath, "r");
      try {
        const lastByte = Buffer.allocUnsafe(1);
        const n = fs.readSync(fd, lastByte, 0, 1, st.size - 1);
        if (n === 1 && lastByte[0] !== 0x0a) {
          prefix = "\n";
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  const line = `${prefix}${JSON.stringify(obj)}\n`;
  fs.appendFileSync(filePath, line, {
    encoding: "utf8",
    mode: 0o600,
    flush: path.basename(filePath).startsWith("usage-"),
  });
  return Buffer.byteLength(line);
}

/**
 * Bounded tail JSONL reader (Fixes P0-06!): never loads multi-hundred-MB files into RAM.
 * Reads at most `maxBytes` from the end of the file via positioned `fs.readSync`.
 */
function readJsonlTailBounded<T>(
  filePath: string,
  maxLines: number,
  maxBytes = MAX_TAIL_READ_BYTES,
): T[] {
  if (!fs.existsSync(filePath)) return [];
  let fd: number | null = null;
  try {
    const st = fs.statSync(filePath);
    if (st.size === 0) return [];
    const readLen = Math.min(st.size, maxBytes);
    const startOffset = st.size - readLen;
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, startOffset);
    let raw = buf.subarray(0, bytesRead).toString("utf8");
    if (startOffset > 0) {
      // Drop potentially truncated first partial line when starting mid-file
      const nl = raw.indexOf("\n");
      raw = nl >= 0 ? raw.slice(nl + 1) : "";
    }
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const slice = lines.slice(-maxLines);
    const out: T[] = [];
    for (const line of slice) {
      try {
        out.push(JSON.parse(line) as T);
      } catch {
        // skip corrupted line
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function estimateSessionEntryBytes(entry: SessionTranscriptEntry): number {
  return (entry.promptPreview.length + entry.responsePreview.length) * 2 + 512;
}

function validateAllowedEnginesStrict(raw: unknown): AgentEngineKind[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("allowedEngines must be a non-empty array of codex, claude, or agy");
  }
  const out: AgentEngineKind[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_ENGINE_SET.has(item)) {
      throw new Error(`Unsupported engine in allowedEngines: "${String(item)}"`);
    }
    if (!out.includes(item as AgentEngineKind)) out.push(item as AgentEngineKind);
  }
  return out;
}

function validateOptionalIsoDate(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string") throw new Error("expiresAt must be an ISO-8601 string or null");
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid expiresAt timestamp: "${raw}"`);
  }
  return new Date(parsed).toISOString();
}

function validateNonNegativeInt(raw: unknown, fieldName: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new Error(`${fieldName} must be a non-negative finite number`);
  }
  return Math.floor(raw);
}

export class AdminStore {
  private readonly dataDir: string;
  private readonly configPath: string;
  private readonly keysPath: string;
  private readonly ledgerPath: string;
  private readonly ledgerBackupPath: string;
  private readonly ledgerPendingPath: string;
  private readonly ledgerInflightPath: string;
  private readonly logsDir: string;
  private readonly syncDir: string;
  private config: AdminConfigFile;
  private ledger: QuotaLedgerFile;
  private readonly archivedReceipts: BillingReceipts;
  private readonly codexMirror: LegacyCodexBaselines;
  private ledgerWriteFailed = false;
  /** P0-R2-01: True when in-memory pendingLedgerDeltas failed to persist to quota-ledger.pending.json */
  private pendingDeltasPersistFailed = false;
  /** P0-R3-01 + P0-R4-01 + P0-R5-01: Uncommitted per-turn usage deltas with targetCommitSeq & turnId for idempotent recovery */
  private pendingLedgerDeltas: PendingLedgerDelta[] = [];
  /** P0-R4-01 + P0-R5-01: Active billable turn markers persisted to quota-ledger.inflight.json */
  private readonly trackedInflightTurns = new Map<string, InflightMarker>();
  private readonly queuedReservations = new Set<InflightMarker>();
  /** P0-R5-01: Unknown unreconciled inflight turnIds left from a crash/full-disk restart (no matching pending delta) */
  private unreconciledTurns = new Map<string, InflightMarker>();
  private keys = new Map<string, ApiKeyRecord>();
  private keyIdByHash = new Map<string, string>();

  // Bounded display caches (NEVER used for quota enforcement!)
  private usageRecordsCache: UsageRecord[] = [];
  /** P2-06: Per-day merged usage file cache keyed by filePath + (size, mtimeMs, ctimeMs, ino) */
  private readonly usageDayCache = new Map<
    string,
    {
      size: number;
      mtimeMs: number;
      ctimeMs: number;
      ino: number;
      records: UsageRecord[];
      byId: Map<string, UsageRecord>;
      amendmentIds: Set<string>;
    }
  >();
  private readonly rpcDays = new RpcDayCache();
  private sessionRecordsCache: SessionTranscriptEntry[] = [];
  private sessionCacheBytes = 0;
  private auditLogsCache: AuditLogEntry[] = [];
  private observedIps = new Map<string, ObservedIpInfo>();

  // Admin web session tokens (cookie -> expiresAtMs) + login brute-force tracker (bounded)
  private adminSessions = new Map<
    string,
    { createdAtMs: number; expiresAtMs: number; ip: string }
  >();
  private loginFailuresByIp = new Map<string, { count: number; resetAtMs: number }>();
  private snapshotSeq = 0;

  readonly initialGeneratedPassword: string | undefined;

  constructor(dataDir: string, explicitAdminPassword?: string) {
    this.dataDir = dataDir;
    this.configPath = path.join(dataDir, "admin-config.json");
    this.keysPath = path.join(dataDir, "api-keys.json");
    this.ledgerPath = path.join(dataDir, "quota-ledger.json");
    this.ledgerBackupPath = path.join(dataDir, "quota-ledger.json.bak");
    this.ledgerPendingPath = path.join(dataDir, "quota-ledger.pending.json");
    this.ledgerInflightPath = path.join(dataDir, "quota-ledger.inflight.json");
    this.logsDir = path.join(dataDir, "records");
    this.syncDir = path.join(dataDir, "sync");
    fs.mkdirSync(this.logsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.syncDir, { recursive: true, mode: 0o700 });

    const loaded = this.loadOrInitConfig(explicitAdminPassword);
    this.config = loaded.config;
    this.initialGeneratedPassword = loaded.initialPassword;

    this.loadKeys();
    // P0-R3-01: Bootstrap/migrate QuotaLedger BEFORE pruning expired usage files so short retentionDays
    // never erases current billing-cycle usage on first-time migration!
    this.ledger = this.loadOrBootstrapLedger();
    this.archivedReceipts = new BillingReceipts(dataDir, this.ledger);
    this.codexMirror = new LegacyCodexBaselines(dataDir);
    if (this.codexMirror.migrate(this.ledger)) {
      try {
        this.persistLedgerPreserveSeq(this.ledger);
      } catch (error) {
        this.ledgerWriteFailed = true;
        console.warn(
          "[quota] Codex migration pending persistence",
          (error as NodeJS.ErrnoException).code,
        );
      }
    }
    // P0-R4-01: Recover any persisted pending ledger deltas & check for unreconciled crash/ENOSPC turns!
    this.recoverPendingLedgerStateOnBoot();
    // P1-R2-06: Prune expired log files BEFORE loading recent display caches into memory!
    this.pruneExpiredFiles();
    this.loadRecentRecords();
    this.sweepOrphanSyncTempFiles();
  }

  private backupCorruptedFile(filePath: string): void {
    try {
      if (fs.existsSync(filePath)) {
        const bak = `${filePath}.corrupt-${Date.now()}`;
        fs.copyFileSync(filePath, bak);
      }
    } catch {
      // ignore
    }
  }

  private loadOrInitConfig(explicitPassword?: string): {
    config: AdminConfigFile;
    initialPassword?: string;
  } {
    if (fs.existsSync(this.configPath)) {
      let parsed: Partial<AdminConfigFile>;
      try {
        parsed = JSON.parse(fs.readFileSync(this.configPath, "utf8")) as Partial<AdminConfigFile>;
      } catch (err) {
        this.backupCorruptedFile(this.configPath);
        throw new Error(
          `Corrupted admin-config.json backed up; refusing to silently overwrite (${err instanceof Error ? err.message : String(err)})`,
        );
      }
      const merged: AdminConfigFile = {
        version: 1,
        adminPasswordSalt: parsed.adminPasswordSalt || crypto.randomBytes(16).toString("hex"),
        adminPasswordHash: parsed.adminPasswordHash || "",
        switches: {
          ...DEFAULT_SWITCHES,
          ...(parsed.switches ?? {}),
          enginesEnabled: {
            ...DEFAULT_SWITCHES.enginesEnabled,
            ...(parsed.switches?.enginesEnabled ?? {}),
          },
        },
        ipPolicy: {
          mode: parsed.ipPolicy?.mode === "whitelist" ? "whitelist" : "blacklist",
          blacklist: Array.isArray(parsed.ipPolicy?.blacklist) ? parsed.ipPolicy.blacklist : [],
          whitelist: Array.isArray(parsed.ipPolicy?.whitelist) ? parsed.ipPolicy.whitelist : [],
        },
        globalQuota: {
          dailyTokenLimit: Math.max(0, Number(parsed.globalQuota?.dailyTokenLimit ?? 0) || 0),
          monthlyTokenLimit: Math.max(0, Number(parsed.globalQuota?.monthlyTokenLimit ?? 0) || 0),
          maxTotalConcurrentSessions: Math.min(
            64,
            Math.max(
              0,
              Math.floor(Number(parsed.globalQuota?.maxTotalConcurrentSessions ?? 0) || 0),
            ),
          ),
          maxSessionsPerDevice: Math.min(
            32,
            Math.max(0, Math.floor(Number(parsed.globalQuota?.maxSessionsPerDevice ?? 0) || 0)),
          ),
          maxSnapshotsPerKey: Math.min(
            30,
            Math.max(1, Math.floor(Number(parsed.globalQuota?.maxSnapshotsPerKey ?? 10) || 10)),
          ),
          idleSessionTimeoutMinutes: Math.min(
            240,
            Math.max(
              5,
              Math.floor(Number(parsed.globalQuota?.idleSessionTimeoutMinutes ?? 30) || 30),
            ),
          ),
        },
        accounts: normalizeAccountsList(parsed.accounts),
        sharedSkills: Array.isArray(parsed.sharedSkills) ? parsed.sharedSkills : [],
        sharedMcps: Array.isArray(parsed.sharedMcps) ? parsed.sharedMcps : [],
      };
      // P1-11: Only apply explicit startup password when NO password hash exists yet (never overwrite rotated password on restart!)
      if (!merged.adminPasswordHash) {
        const chosen = explicitPassword?.trim();
        if (chosen && chosen.length < 8) {
          throw new Error("Admin password must be at least 8 characters");
        }
        const pw = chosen || `t3admin_${crypto.randomBytes(12).toString("base64url")}`;
        merged.adminPasswordSalt = crypto.randomBytes(16).toString("hex");
        merged.adminPasswordHash = hashAdminPassword(pw, merged.adminPasswordSalt);
        writeFileAtomic(this.configPath, JSON.stringify(merged, null, 2));
        if (!chosen) {
          writeFileAtomic(path.join(this.dataDir, "admin-initial-password.txt"), `${pw}\n`, 0o600);
          return { config: merged, initialPassword: pw };
        }
      }
      return { config: merged };
    }

    const chosen = explicitPassword?.trim();
    if (chosen && chosen.length < 8) {
      throw new Error("Admin password must be at least 8 characters");
    }
    const salt = crypto.randomBytes(16).toString("hex");
    const pw = chosen || `t3admin_${crypto.randomBytes(12).toString("base64url")}`;
    const fresh: AdminConfigFile = {
      version: 1,
      adminPasswordSalt: salt,
      adminPasswordHash: hashAdminPassword(pw, salt),
      switches: { ...DEFAULT_SWITCHES, enginesEnabled: { ...DEFAULT_SWITCHES.enginesEnabled } },
      ipPolicy: { ...DEFAULT_IP_POLICY, blacklist: [], whitelist: [] },
      globalQuota: { ...DEFAULT_GLOBAL_QUOTA },
      accounts: defaultAccountSeed(),
      sharedSkills: [],
      sharedMcps: [],
    };
    writeFileAtomic(this.configPath, JSON.stringify(fresh, null, 2));
    if (!chosen) {
      writeFileAtomic(path.join(this.dataDir, "admin-initial-password.txt"), `${pw}\n`, 0o600);
    }
    return chosen ? { config: fresh } : { config: fresh, initialPassword: pw };
  }

  private saveConfig(nextConfig: AdminConfigFile = this.config): void {
    writeFileAtomic(this.configPath, JSON.stringify(nextConfig, null, 2));
  }

  private loadKeys(): void {
    this.keys.clear();
    this.keyIdByHash.clear();
    if (!fs.existsSync(this.keysPath)) return;
    let list: ApiKeyRecord[];
    try {
      list = JSON.parse(fs.readFileSync(this.keysPath, "utf8")) as ApiKeyRecord[];
      if (!Array.isArray(list)) throw new Error("api-keys.json is not an array");
    } catch (err) {
      this.backupCorruptedFile(this.keysPath);
      throw new Error(
        `Corrupted api-keys.json backed up; refusing to boot with empty key store (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    for (const rec of list) {
      if (!rec?.keyId || !rec?.keyHash) continue;
      this.keys.set(rec.keyId, rec);
      this.keyIdByHash.set(rec.keyHash, rec.keyId);
    }
  }

  private saveKeys(records: ApiKeyRecord[] = [...this.keys.values()]): void {
    writeFileAtomic(this.keysPath, JSON.stringify(records, null, 2));
  }

  private parseStrictLedgerFile(filePath: string): QuotaLedgerFile {
    return parseQuotaLedger(JSON.parse(fs.readFileSync(filePath, "utf8")));
  }

  /**
   * P0-R2-01: Fixed-buffer full line-by-line JSONL scanner for first-time ledger migration
   * (NEVER truncates at 2,000 lines or 10,000 cache cap!).
   */
  private scanJsonlFileLines<T>(filePath: string, onItem: (item: T) => void): void {
    if (!fs.existsSync(filePath)) return;
    const fd = fs.openSync(filePath, "r");
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    const decoder = new TextDecoder();
    const consume = (line: string) => {
      if (!line.trim()) return;
      let item: T;
      try {
        item = JSON.parse(line) as T;
      } catch (error) {
        if (error instanceof SyntaxError) return; // A torn JSONL line is not a sample.
        throw error;
      }
      onItem(item);
    };
    let remainder = "";
    try {
      let bytesRead = 0;
      while ((bytesRead = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, null)) > 0) {
        const text = remainder + decoder.decode(chunkBuf.subarray(0, bytesRead), { stream: true });
        const lines = text.split(/\r?\n/);
        remainder = lines.pop()!;
        for (const line of lines) consume(line);
      }
      consume(remainder + decoder.decode());
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * P0-R3-01 + P0-R5-01 + P0-R6-01:
   *  - `persistLedgerWithBackup`: advances monotonic `commitSeq` ONLY when committing new usage deltas.
   *  - `persistLedgerPreserveSeq`: mirrors/rolls over/probes storage WITHOUT ever advancing `commitSeq`,
   *    so UTC rollover or repair can NEVER consume a pending delta's `targetCommitSeq`!
   */
  private persistLedgerWithBackup(nextLedger: QuotaLedgerFile, explicitCommitSeq?: number): void {
    const baseSeq = Math.max(this.ledger?.commitSeq ?? 0, nextLedger.commitSeq || 0);
    const nextSeq =
      explicitCommitSeq !== undefined ? Math.max(explicitCommitSeq, baseSeq + 1) : baseSeq + 1;
    const toWrite: QuotaLedgerFile = { ...nextLedger, commitSeq: nextSeq };
    const serialized = JSON.stringify(toWrite, null, 2);
    writeFileAtomic(this.ledgerBackupPath, serialized);
    writeFileAtomic(this.ledgerPath, serialized);
    nextLedger.commitSeq = nextSeq;
  }

  private persistLedgerPreserveSeq(ledger: QuotaLedgerFile): void {
    const serialized = JSON.stringify(ledger, null, 2);
    writeFileAtomic(this.ledgerBackupPath, serialized);
    writeFileAtomic(this.ledgerPath, serialized);
  }

  /** P2-02: Backward-compatible backfill of per-key day/month request counts when loading pre-upgrade ledgers */
  private seedMissingKeyRequestCounts(ledger: QuotaLedgerFile): void {
    if (ledger.byKeyDayRequests !== undefined && ledger.byKeyMonthRequests !== undefined) {
      return;
    }
    const dayReqs: Record<string, number> = ledger.byKeyDayRequests
      ? { ...ledger.byKeyDayRequests }
      : {};
    const monthReqs: Record<string, number> = ledger.byKeyMonthRequests
      ? { ...ledger.byKeyMonthRequests }
      : {};
    if (
      (ledger.globalMonthRequests > 0 || ledger.globalDayRequests > 0) &&
      fs.existsSync(this.logsDir)
    ) {
      const prefix = `usage-${ledger.month}-`;
      const monthFiles = fs
        .readdirSync(this.logsDir)
        .filter((f) => f.startsWith(prefix) && /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
        .sort();
      for (const f of monthFiles) {
        // P0-R2-02: Strict read so transient EIO aborts backfill instead of persisting miscounted request totals!
        const recs = this.readMergedUsageDayFile(path.join(this.logsDir, f), { strict: true });
        for (const u of recs) {
          if (u.month === ledger.month && ledger.byKeyMonthRequests === undefined) {
            monthReqs[u.keyId] = (monthReqs[u.keyId] ?? 0) + 1;
          }
          if (u.day === ledger.day && ledger.byKeyDayRequests === undefined) {
            dayReqs[u.keyId] = (dayReqs[u.keyId] ?? 0) + 1;
          }
        }
      }
    }
    ledger.byKeyDayRequests = dayReqs;
    ledger.byKeyMonthRequests = monthReqs;
  }

  private loadOrBootstrapLedger(): QuotaLedgerFile {
    const hasPrimary = fs.existsSync(this.ledgerPath);
    const hasBackup = fs.existsSync(this.ledgerBackupPath);

    if (hasPrimary || hasBackup) {
      let primary: QuotaLedgerFile | null = null;
      let primaryErr: unknown = null;
      if (hasPrimary) {
        try {
          primary = this.parseStrictLedgerFile(this.ledgerPath);
        } catch (err) {
          primaryErr = err;
          this.backupCorruptedFile(this.ledgerPath);
        }
      }

      let backup: QuotaLedgerFile | null = null;
      let backupErr: unknown = null;
      if (hasBackup) {
        try {
          backup = this.parseStrictLedgerFile(this.ledgerBackupPath);
        } catch (err) {
          backupErr = err;
          this.backupCorruptedFile(this.ledgerBackupPath);
        }
      }

      if (primary && backup) {
        // Choose whichever verified copy has the newer commitSeq (handles crash between .bak and primary writes)
        const chosen = backup.commitSeq > primary.commitSeq ? backup : primary;
        const rolled = rolloverLedgerIfNeeded(chosen);
        this.seedMissingKeyRequestCounts(chosen);
        if (rolled || backup.commitSeq !== primary.commitSeq) {
          // P0-R6-01: Preserve commitSeq across rollover/mirroring AND degrade gracefully on write failure!
          try {
            this.persistLedgerPreserveSeq(chosen);
          } catch {
            this.ledgerWriteFailed = true;
          }
        }
        return chosen;
      }
      if (primary) {
        // Primary valid, backup missing or corrupt -> mirror/rollover WITHOUT advancing commitSeq!
        rolloverLedgerIfNeeded(primary);
        this.seedMissingKeyRequestCounts(primary);
        try {
          this.persistLedgerPreserveSeq(primary);
        } catch {
          this.ledgerWriteFailed = true;
        }
        return primary;
      }
      if (backup) {
        // P0-R3-01 + P0-R6-01: Restore primary from valid backup WITHOUT advancing commitSeq!
        rolloverLedgerIfNeeded(backup);
        this.seedMissingKeyRequestCounts(backup);
        try {
          this.persistLedgerPreserveSeq(backup);
        } catch {
          this.ledgerWriteFailed = true;
        }
        return backup;
      }

      const detail =
        (primaryErr instanceof Error ? primaryErr.message : primaryErr ? String(primaryErr) : "") ||
        (backupErr instanceof Error
          ? backupErr.message
          : backupErr
            ? String(backupErr)
            : "corrupt");
      throw new Error(
        `Corrupted quota-ledger.json and no valid quota-ledger.json.bak available; refusing to zero out quotas (${detail})`,
      );
    }

    // First-time upgrade migration: neither primary nor .bak exists -> scan ALL usage-*.jsonl in full (folding amendments)!
    const ledger = makeEmptyLedger();
    if (fs.existsSync(this.logsDir)) {
      const usageFiles = fs
        .readdirSync(this.logsDir)
        .filter((f) => /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
        .sort();
      for (const f of usageFiles) {
        // P0-R2-02: Strict read so transient EIO aborts first-time migration instead of creating an empty ledger!
        const merged = this.readMergedUsageDayFile(path.join(this.logsDir, f), { strict: true });
        for (const u of merged) {
          if (
            u &&
            typeof u.keyId === "string" &&
            typeof u.day === "string" &&
            typeof u.month === "string"
          ) {
            this.applyUsageToLedger(ledger, u.keyId, u.day, u.month, u.totalTokens, 1);
          }
        }
      }
    }
    this.persistLedgerWithBackup(ledger);
    return ledger;
  }

  private applyUsageToLedger(
    ledger: QuotaLedgerFile,
    keyId: string,
    day: string,
    month: string,
    totalTokens: number,
    requests = 1,
  ): void {
    rolloverLedgerIfNeeded(ledger);
    // P1-R2-03: Support signed token deltas (positive or negative amendments) while clamping buckets at >= 0
    const tok =
      typeof totalTokens === "number" && Number.isFinite(totalTokens) ? Math.trunc(totalTokens) : 0;
    // P1-04: Preserve requests === 0 for late token amendments instead of forcing 0 -> 1!
    const reqs = Math.max(
      0,
      Math.floor(typeof requests === "number" && Number.isFinite(requests) ? requests : 0),
    );
    // P0-R2-01: Always allocate a fresh object so failed writes NEVER mutate the old in-memory ledger!
    const prevTotal = ledger.byKeyTotal[keyId];
    ledger.byKeyTotal[keyId] = {
      totalTokens: Math.max(0, (prevTotal?.totalTokens ?? 0) + tok),
      totalRequests: Math.max(0, (prevTotal?.totalRequests ?? 0) + reqs),
    };
    if (month === ledger.month) {
      ledger.globalMonthTokens = Math.max(0, ledger.globalMonthTokens + tok);
      ledger.globalMonthRequests = Math.max(0, ledger.globalMonthRequests + reqs);
      ledger.byKeyMonth[keyId] = Math.max(0, (ledger.byKeyMonth[keyId] ?? 0) + tok);
      if (!ledger.byKeyMonthRequests) ledger.byKeyMonthRequests = {};
      ledger.byKeyMonthRequests[keyId] = Math.max(
        0,
        (ledger.byKeyMonthRequests[keyId] ?? 0) + reqs,
      );
    }
    if (day === ledger.day) {
      ledger.globalDayTokens = Math.max(0, ledger.globalDayTokens + tok);
      ledger.globalDayRequests = Math.max(0, ledger.globalDayRequests + reqs);
      ledger.byKeyDay[keyId] = Math.max(0, (ledger.byKeyDay[keyId] ?? 0) + tok);
      if (!ledger.byKeyDayRequests) ledger.byKeyDayRequests = {};
      ledger.byKeyDayRequests[keyId] = Math.max(0, (ledger.byKeyDayRequests[keyId] ?? 0) + reqs);
    }
  }

  hasPendingLedgerDeltas(): boolean {
    return this.pendingLedgerDeltas.length > 0;
  }

  /**
   * P0-R4-02: True ONLY when pending entries exist whose quota accounting has NOT yet been durably committed
   * to `this.ledger` (targetCommitSeq > ledger.commitSeq) or unknown unreconciled turns exist.
   * Detail-only JSONL retry entries (`targetCommitSeq <= ledger.commitSeq`) do NOT block Codex baseline saves!
   */
  hasUncommittedQuotaDeltas(): boolean {
    if (this.unreconciledTurns.size > 0) return true;
    return this.pendingLedgerDeltas.some((p) => p.targetCommitSeq > this.ledger.commitSeq);
  }

  hasUnpersistedPendingDeltas(): boolean {
    return (
      this.pendingDeltasPersistFailed &&
      this.pendingLedgerDeltas.some((p) => p.targetCommitSeq > this.ledger.commitSeq)
    );
  }

  getClaudeBaseline(key: string, legacy: readonly string[] = []): ClaudeCheckpoint | undefined {
    const entries = this.ledger.claudeBaselines;
    return structuredClone(
      entries?.find((entry) => entry.key === key) ??
        (legacy.length
          ? entries
              ?.slice()
              .reverse()
              .find((entry) => legacy.includes(entry.key))
          : undefined),
    );
  }

  migrateClaudeBaseline(from: string, to: string): void {
    const day = new Date().toISOString().slice(0, 10);
    try {
      this.commitJournal([
        {
          id: "cb_" + crypto.randomBytes(8).toString("hex"),
          day,
          month: day.slice(0, 7),
          keyId: "",
          totalTokens: 0,
          requests: 0,
          claudeBaselineMove: { from, to },
        },
      ]);
    } catch (error) {
      // The journal already holds this move. Keep processing the same
      // Claude result so its usage joins the retry in the correct order.
      this.safeRecordAudit(
        "quota",
        "quota.claude_baseline_move_pending",
        "warn",
        "system",
        "127.0.0.1",
        (error as NodeJS.ErrnoException).code ?? "QUOTA_LEDGER_ERROR",
      );
    }
  }

  getCodexBaselines(): CodexCheckpoints {
    return structuredClone(this.ledger.codexBaselines ?? {});
  }

  stageCodexChild(row: StagedCodexUsage): void {
    if (row.recovery?.details) {
      const { details, ...identity } = row.recovery;
      const recovery = this.config.switches.recordUsageMetrics
        ? { ...identity, details: { ...details, clientIp: normalizeClientIp(details.clientIp) } }
        : identity;
      row = { ...row, recovery };
    }
    this.commitJournal([reviewIntent(row)]);
  }

  codexCheckpoint(key: string) {
    const row = this.ledger.codexBaselines?.[key];
    return row && { ...row };
  }

  codexBaselineStatus(key: string) {
    return codexBaselineStatus(this.ledger, key);
  }

  /** Legacy readers get a projection of the ledger, never live observations. */
  exportCodexBaselines(): void {
    this.codexMirror.export(this.ledger, writeFileAtomic);
  }

  recordCodexAnchor(codexCheckpoints: CodexCheckpoints): void {
    const day = new Date().toISOString().slice(0, 10);
    this.commitJournal([
      {
        id: `base_${crypto.randomBytes(8).toString("hex")}`,
        keyId: "",
        day,
        month: day.slice(0, 7),
        requests: 0,
        totalTokens: 0,
        codexCheckpoints: parseCodexCheckpoints(codexCheckpoints),
      },
    ]);
  }

  private settlement(turnId: string, keyId: string) {
    return findSettlement(
      this.ledger,
      this.pendingLedgerDeltas,
      turnId,
      keyId,
      this.archivedReceipts,
    );
  }

  private commitJournal(batch: JournalIntent[]): void {
    stageBatch(this.pendingLedgerDeltas, this.ledger.commitSeq, batch);
    try {
      const retained = commitUsageJournal(cloneLedger(this.ledger), this.pendingLedgerDeltas, {
        archived: this.archivedReceipts,
        writeAhead: () => this.persistPendingDeltasFileBestEffort(),
        addUsage: (ledger, item) =>
          this.applyUsageToLedger(
            ledger,
            item.keyId,
            item.day,
            item.month,
            item.totalTokens,
            item.requests,
          ),
        publish: (next, target) => {
          const indexed = this.archivedReceipts.seal(this.ledger, next, writeFileAtomic);
          if (target === next.commitSeq) this.persistLedgerPreserveSeq(next);
          else this.persistLedgerWithBackup(next, target);
          this.ledger = next;
          indexed?.();
        },
        appendRecord: (record) => this.reconcileSingleRecoveredUsageRecord(record),
        appendAmendment: (item) => this.reconcileSingleRecoveredUsageAmendment(item),
        clearInflight: (ids) => {
          if (!ids.length) return;
          for (const id of ids) {
            this.trackedInflightTurns.delete(id);
            this.unreconciledTurns.delete(id);
          }
          this.persistInflightTurns();
        },
      });
      this.pendingLedgerDeltas = retained;
      if (!this.persistPendingDeltasFileBestEffort())
        throw new Error("Cannot acknowledge usage journal");
      this.ledgerWriteFailed = this.unreconciledTurns.size !== 0;
    } catch (error) {
      this.ledgerWriteFailed = true;
      throw error;
    }
  }

  private persistPendingDeltasFileBestEffort(): boolean {
    try {
      if (this.pendingLedgerDeltas.length === 0) {
        if (fs.existsSync(this.ledgerPendingPath)) fs.unlinkSync(this.ledgerPendingPath);
      } else {
        writeFileAtomic(
          this.ledgerPendingPath,
          JSON.stringify(
            { version: 1, updatedAt: new Date().toISOString(), deltas: this.pendingLedgerDeltas },
            null,
            2,
          ),
        );
      }
      this.pendingDeltasPersistFailed = false;
      return true;
    } catch {
      // If disk is completely full, ledgerInflightPath (written before turn start) keeps fail-closed protection across restart!
      this.pendingDeltasPersistFailed = this.pendingLedgerDeltas.length > 0;
      return false;
    }
  }

  /**
   * P2-R6-01: Inserts or updates a merged UsageRecord inside the bounded in-memory `usageRecordsCache`
   * while maintaining chronological `ts` order so recent listings, 24h cache hit rate, and last-turn
   * cache hit rate reflect recovered records immediately without requiring a restart.
   */
  private upsertUsageRecordsCache(rec: UsageRecord): void {
    const cloned: UsageRecord = { ...rec };
    const idx = this.usageRecordsCache.findIndex((r) => r.id === rec.id);
    if (idx >= 0) {
      this.usageRecordsCache[idx] = cloned;
      return;
    }
    let pos = this.usageRecordsCache.length;
    while (pos > 0 && this.usageRecordsCache[pos - 1]!.ts > cloned.ts) {
      pos -= 1;
    }
    this.usageRecordsCache.splice(pos, 0, cloned);
    if (this.usageRecordsCache.length > 10_000) {
      this.usageRecordsCache.shift();
    }
  }

  /**
   * P1-R2-04 + P1-R3-02 + P2-R6-01: Idempotently verifies or appends a single recovered UsageRecord to its daily JSONL log.
   * Returns true ONLY when the record is confirmed present on disk (or newly appended without error);
   * returns false on any filesystem read/append failure so the caller retains its pending entry for retry!
   */
  private reconcileSingleRecoveredUsageRecord(rec: UsageRecord): boolean {
    // The capture policy was applied before staging. A later settings change
    // cannot acknowledge an unappended part of an already committed batch.
    if (!rec || typeof rec.id !== "string" || !rec.id || typeof rec.day !== "string" || !rec.day)
      return true;
    const dayFile = path.join(this.logsDir, `usage-${rec.day}.jsonl`);
    try {
      if (fs.existsSync(dayFile)) {
        const dayState = this.readMergedUsageDayFileDetailed(dayFile, { strict: true });
        const existingRec = dayState.byId.get(rec.id);
        if (existingRec) {
          // P2-R6-01: Sync already-persisted merged record back into running in-memory cache!
          this.upsertUsageRecordsCache(existingRec);
          return true;
        }
      }
      appendJsonl(dayFile, rec);
      this.upsertUsageRecordsCache(rec);
      const cachedDay = this.usageDayCache.get(dayFile);
      if (cachedDay) {
        try {
          const st = fs.statSync(dayFile);
          const cloned: UsageRecord = { ...rec };
          // P2-R7-01: Insert recovered record into day cache in chronological `ts` order (matching usageRecordsCache)
          let pos = cachedDay.records.length;
          while (pos > 0 && cachedDay.records[pos - 1]!.ts > cloned.ts) {
            pos -= 1;
          }
          cachedDay.records.splice(pos, 0, cloned);
          cachedDay.byId.set(cloned.id, cloned);
          cachedDay.size = st.size;
          cachedDay.mtimeMs = st.mtimeMs;
          cachedDay.ctimeMs = st.ctimeMs;
          cachedDay.ino = st.ino;
        } catch {
          this.usageDayCache.delete(dayFile);
        }
      }
      return true;
    } catch {
      this.usageDayCache.delete(dayFile);
      return false;
    }
  }

  /**
   * P1-R4-01 + P1-R5-02 + P1-R6-02 + P2-R6-01: Idempotently verifies or appends a signed detail amendment line
   * (`amendmentId` + `amendmentForId`) to its daily JSONL log. Uses strictly parsed `amendmentIds` (never raw
   * substring matching) for both hot and cold historical files, and refreshes `usageRecordsCache` on hit or append!
   */
  private reconcileSingleRecoveredUsageAmendment(amd: PendingUsageAmendment): boolean {
    if (!amd || !amd.amendmentId || !amd.amendmentForId || !amd.day) return true;
    const dayFile = path.join(this.logsDir, `usage-${amd.day}.jsonl`);
    try {
      let existingDayState: {
        records: UsageRecord[];
        byId: Map<string, UsageRecord>;
        amendmentIds: Set<string>;
      } | null = null;
      if (fs.existsSync(dayFile)) {
        existingDayState = this.readMergedUsageDayFileDetailed(dayFile, { strict: true });
        if (existingDayState.amendmentIds.has(amd.amendmentId)) {
          // P2-R6-01: Sync merged parent back into running in-memory cache on idempotent hit!
          const existingParent = existingDayState.byId.get(amd.amendmentForId);
          if (existingParent) {
            this.upsertUsageRecordsCache(existingParent);
          }
          return true;
        }
      }
      const { day, ...change } = amd;
      appendJsonl(dayFile, change);
      const cachedDay = this.usageDayCache.get(dayFile);
      if (cachedDay) {
        try {
          const parent = cachedDay.byId.get(amd.amendmentForId);
          if (parent && !cachedDay.amendmentIds.has(amd.amendmentId)) {
            cachedDay.amendmentIds.add(amd.amendmentId);
            const merged = amendUsageDetail(parent, amd);
            const position = cachedDay.records.indexOf(parent);
            if (position === -1) throw new Error("Missing usage parent in daily snapshot");
            cachedDay.records[position] = merged;
            cachedDay.byId.set(merged.id, merged);
            const st = fs.statSync(dayFile);
            cachedDay.size = st.size;
            cachedDay.mtimeMs = st.mtimeMs;
            cachedDay.ctimeMs = st.ctimeMs;
            cachedDay.ino = st.ino;
            this.upsertUsageRecordsCache(merged);
          } else {
            this.usageDayCache.delete(dayFile);
          }
        } catch {
          this.usageDayCache.delete(dayFile);
        }
      } else if (existingDayState) {
        const coldParent = existingDayState.byId.get(amd.amendmentForId);
        if (coldParent) {
          const mergedParent = amendUsageDetail(coldParent, amd);
          if (this.usageRecordsCache.some((r) => r.id === mergedParent.id)) {
            this.upsertUsageRecordsCache(mergedParent);
          }
        }
      }
      return true;
    } catch {
      this.usageDayCache.delete(dayFile);
      return false;
    }
  }

  private persistInflightTurns(unresolved = this.unreconciledTurns): void {
    const combined = new Map([...unresolved, ...this.trackedInflightTurns]);
    const combinedEntries = Array.from(combined, ([turnId, marker]) => ({ turnId, ...marker }));
    if (combinedEntries.length === 0) {
      if (fs.existsSync(this.ledgerInflightPath)) {
        fs.unlinkSync(this.ledgerInflightPath);
      }
      return;
    }
    writeFileAtomic(
      this.ledgerInflightPath,
      JSON.stringify(
        { version: 1, updatedAt: new Date().toISOString(), turns: combinedEntries },
        null,
        2,
      ),
    );
  }

  private budget(keyId?: string | null) {
    rolloverLedgerIfNeeded(this.ledger);
    const pending = [
      ...this.trackedInflightTurns.values(),
      ...this.unreconciledTurns.values(),
      ...this.queuedReservations,
    ];
    return turnBudget(
      this.ledger,
      pending,
      this.config.globalQuota,
      keyId ? this.keys.get(keyId) : undefined,
    );
  }

  private reserveBudget(keyId: string, estimatedTokens?: number): InflightMarker {
    const plan = this.budget(keyId).plan(estimatedTokens);
    if (!plan.allowed) throw Object.assign(new Error(plan.message), { code: plan.code });
    return { keyId, startedAt: new Date().toISOString(), reservedTokens: plan.tokens };
  }

  /** A queued input may be merged or ignored by the CLI. Keep its capacity in memory until claimed. */
  reserveQueuedTurn(keyId: string): () => void {
    if (!this.config.switches.enforceQuotas) return () => {};
    const hold = this.reserveBudget(keyId);
    this.queuedReservations.add(hold);
    return () => this.queuedReservations.delete(hold);
  }

  /** Admission and the durable marker are one synchronous operation, before upstream dispatch. */
  beginBillableTurn(turnId: string, keyId: string, estimatedTokens?: number): void {
    if (!this.config.switches.enforceQuotas) return;
    if (this.settlement(turnId, keyId)) return;
    const active = this.trackedInflightTurns.get(turnId);
    if (active) {
      if (active.keyId !== keyId) throw new Error("Billing marker owner mismatch");
      return;
    }
    if (this.unreconciledTurns.has(turnId)) throw new Error("Billing marker awaiting recovery");
    this.trackedInflightTurns.set(turnId, this.reserveBudget(keyId, estimatedTokens));
    try {
      this.persistInflightTurns();
    } catch (err) {
      this.trackedInflightTurns.delete(turnId);
      this.ledgerWriteFailed = true;
      throw err;
    }
  }

  /** Clears a turn-start marker ONLY after its usage has been durably committed to the ledger! */
  completeBillableTurn(turnId: string): void {
    const changed =
      this.trackedInflightTurns.delete(turnId) || this.unreconciledTurns.delete(turnId);
    if (!changed) return;
    try {
      this.persistInflightTurns();
    } catch {
      // Non-fatal: leaving a stale marker errs safely on the fail-closed side
    }
  }

  /** P0-R5-01: Rolls back a turn-start marker when upstream explicitly rejected starting the turn! */
  cancelBillableTurn(turnId: string): void {
    this.completeBillableTurn(turnId);
  }

  markTurnUnreconciled(turnId: string, observed?: BillableUsage): void {
    if (observed && this.settlement(turnId, observed.keyId)) return;
    const marker =
      this.trackedInflightTurns.get(turnId) ??
      (observed ? { keyId: observed.keyId, startedAt: new Date().toISOString() } : undefined);
    if (marker) {
      if (observed)
        marker.reviewUsage = parseReviewUsage(this.prepareUsage(observed), turnId, marker.keyId);
      this.trackedInflightTurns.delete(turnId);
      this.unreconciledTurns.set(turnId, marker);
      this.ledgerWriteFailed = true;
      if (observed) {
        try {
          this.persistInflightTurns();
        } catch (error) {
          // The original reservation still protects restart. Keep the measured
          // amount in memory for retry and make the storage failure visible.
          this.safeRecordAudit(
            "quota",
            "quota.review_write_failed",
            "error",
            "system",
            "127.0.0.1",
            turnId + " " + (error as NodeJS.ErrnoException).code,
          );
        }
      }
    }
    this.safeRecordAudit("quota", "quota.turn_unreconciled", "warn", "system", "127.0.0.1", turnId);
  }

  private recoverPendingLedgerStateOnBoot(): void {
    const pendingCoveredTurnIds = new Set<string>();
    const alreadyCommittedTurnIds = new Set<string>();

    // 1. Load persisted pending deltas and filter out any batch ALREADY included in selected ledger.commitSeq!
    if (fs.existsSync(this.ledgerPendingPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.ledgerPendingPath, "utf8")) as {
          deltas?: PendingLedgerDelta[];
        };
        if (!Array.isArray(parsed.deltas)) {
          throw new Error("Invalid quota-ledger.pending.json format");
        }
        for (const d of parsed.deltas) {
          if (
            !d ||
            typeof d.keyId !== "string" ||
            typeof d.day !== "string" ||
            typeof d.month !== "string" ||
            typeof d.totalTokens !== "number" ||
            !Number.isFinite(d.totalTokens)
          ) {
            continue;
          }
          const reqs = Math.max(
            0,
            Math.floor(
              typeof d.requests === "number" && Number.isFinite(d.requests) ? d.requests : 1,
            ),
          );
          if (reqs > 0 && d.totalTokens < 0) continue;
          const targetSeq =
            typeof d.targetCommitSeq === "number" && Number.isFinite(d.targetCommitSeq)
              ? Math.floor(d.targetCommitSeq)
              : this.ledger.commitSeq + 1;
          const turnId = typeof d.turnId === "string" && d.turnId ? d.turnId : undefined;
          const { usageRecord, usageAmendment } = recoveredDetails(d);
          // P0-R5-01 + P1-R3-02 + P1-R4-01: Idempotent check! If `.bak` succeeded with commitSeq >= targetSeq before crash,
          // DO NOT double-bill quota, but DO keep entries carrying `usageRecord` or `usageAmendment` in pendingLedgerDeltas
          // so `flushPendingLedgerDeltas()` reconciles (and retries on failure!) their detail JSONL line!
          if (targetSeq <= this.ledger.commitSeq) {
            if (turnId) alreadyCommittedTurnIds.add(turnId);
            if (!usageRecord && !usageAmendment) continue;
          } else if (turnId) {
            pendingCoveredTurnIds.add(turnId);
          }
          this.pendingLedgerDeltas.push({
            id:
              typeof d.id === "string" && d.id
                ? d.id
                : `pd_${crypto.randomBytes(5).toString("hex")}`,
            ...(turnId ? { turnId } : {}),
            targetCommitSeq: targetSeq,
            ...(d.stagedChild ? { stagedChild: parseStagedUsage(d.stagedChild) } : {}),
            ...(d.acknowledgeReview === true ? { acknowledgeReview: true } : {}),
            ...(d.claudeCheckpoint ? { claudeCheckpoint: d.claudeCheckpoint } : {}),
            ...(d.claudeBaselineMove ? { claudeBaselineMove: d.claudeBaselineMove } : {}),
            ...(d.codexCheckpoints
              ? { codexCheckpoints: parseCodexCheckpoints(d.codexCheckpoints) }
              : {}),
            keyId: d.keyId,
            day: d.day,
            month: d.month,
            totalTokens: Math.trunc(d.totalTokens),
            // P1-04: Preserve requests === 0 for pending late amendments during boot recovery!
            requests: reqs,
            ...(usageRecord ? { usageRecord } : {}),
            ...(usageAmendment ? { usageAmendment } : {}),
          });
        }
      } catch {
        this.unreconciledTurns.set("corrupt_pending_file", {});
        this.ledgerWriteFailed = true;
      }
    }

    // 2. Load inflight markers and classify EACH turnId individually:
    //    - alreadyCommittedTurnIds -> already inside chosen ledger (.bak), safe to clear!
    //    - pendingCoveredTurnIds -> tracked in trackedInflightTurns and will be cleared when pendingLedgerDeltas flushes!
    //    - unmatched markers retain their original billing identity until admin recovery.
    if (fs.existsSync(this.ledgerInflightPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.ledgerInflightPath, "utf8")) as {
          turns?: Array<InflightMarker & { turnId?: string }>;
        };
        if (!Array.isArray(parsed.turns)) {
          throw new Error("Invalid quota-ledger.inflight.json format");
        }
        for (const t of parsed.turns) {
          const tid =
            typeof t?.turnId === "string" && t.turnId
              ? t.turnId
              : `unknown_${crypto.randomBytes(4).toString("hex")}`;
          if (
            alreadyCommittedTurnIds.has(tid) ||
            this.archivedReceipts.has(tid) ||
            (this.ledger.settledTurns && Object.hasOwn(this.ledger.settledTurns, tid))
          ) {
            alreadyCommittedTurnIds.add(tid);
            continue;
          }
          const markers = pendingCoveredTurnIds.has(tid)
            ? this.trackedInflightTurns
            : this.unreconciledTurns;
          markers.set(tid, {
            ...(typeof t?.keyId === "string" ? { keyId: t.keyId } : {}),
            ...(t.reviewUsage !== undefined
              ? { reviewUsage: parseReviewUsage(t.reviewUsage, tid, t.keyId) }
              : {}),
            ...(typeof t?.startedAt === "string" ? { startedAt: t.startedAt } : {}),
            ...(typeof t?.reservedTokens === "number" &&
            Number.isSafeInteger(t.reservedTokens) &&
            t.reservedTokens > 0
              ? { reservedTokens: t.reservedTokens }
              : {}),
          });
        }
      } catch {
        this.unreconciledTurns.set("corrupt_inflight_file", {});
      }
    }

    // Only boot can recover a parent from staged evidence alone (e.g. quotas disabled).
    // Persist the missing marker before a replay can consume the staged identity.
    const stagedParentMap = stagedParents(this.ledger, this.pendingLedgerDeltas);
    let restored = false;
    for (const [id, { keyId, startedAt }] of stagedParentMap) {
      const marker = this.unreconciledTurns.get(id);
      if (
        alreadyCommittedTurnIds.has(id) ||
        pendingCoveredTurnIds.has(id) ||
        (marker?.keyId && marker.startedAt)
      )
        continue;
      this.unreconciledTurns.set(id, { keyId, startedAt, ...marker });
      restored = true;
    }
    if (restored) this.persistInflightTurns();

    if (!this.ledgerWriteFailed && this.unreconciledTurns.size > 0) {
      const { clearedIds, remaining, auditDetail } = partitionUnlimitedBootTurns(
        this.unreconciledTurns,
        new Set(stagedParentMap.keys()),
        this.config.globalQuota,
        (id) => this.keys.get(id),
      );
      if (clearedIds.length > 0) {
        try {
          this.persistInflightTurns(remaining);
          this.unreconciledTurns = remaining;
          this.safeRecordAudit(
            "quota",
            "quota.unreconciled_auto_cleared",
            "info",
            "system",
            "127.0.0.1",
            auditDetail,
          );
        } catch {
          this.ledgerWriteFailed = true;
        }
      }
    }
    if (this.unreconciledTurns.size) this.ledgerWriteFailed = true;

    // 3. Reconcile pending deltas independently of unknown turns.
    if (this.pendingLedgerDeltas.length > 0 || alreadyCommittedTurnIds.size > 0) {
      this.flushPendingLedgerDeltas();
      // Persist cleaned inflight/pending files best-effort
      try {
        this.persistInflightTurns();
      } catch {
        // ignore if storage still degraded
      }
      this.persistPendingDeltasFileBestEffort();
    }
  }

  /**
   * P0-R4-01 + P0-R5-01 + P1-R2-04 + P1-R3-02: Independently flushes known pending deltas (filtering by commitSeq
   * for idempotency), reconciles persisted UsageRecord details idempotently, and retains any pending entry whose
   * detail JSONL append failed (with targetCommitSeq <= ledger.commitSeq so quota is never double-counted on retry).
   * Returns true ONLY when pending deltas AND unknown unreconciled turns are both empty and storage is healthy!
   */
  flushPendingLedgerDeltas(): boolean {
    if (!this.flushKnownDeltas(!this.unreconciledTurns.size)) return false;
    this.ledgerWriteFailed = this.unreconciledTurns.size > 0;
    return !this.ledgerWriteFailed;
  }

  private flushKnownDeltas(probe: boolean): boolean {
    if (this.pendingLedgerDeltas.length > 0) {
      try {
        this.commitJournal([]);
        if (this.pendingLedgerDeltas.length) return false;
      } catch {
        return false;
      }
    } else if (this.ledgerWriteFailed && probe) {
      // P0-R6-01: Storage probe preserves existing commitSeq so it never consumes a usage commit sequence!
      try {
        const copy = cloneLedger(this.ledger);
        rolloverLedgerIfNeeded(copy);
        this.persistLedgerPreserveSeq(copy);
        this.ledger = copy;
        if (!this.persistPendingDeltasFileBestEffort()) return false;
      } catch {
        return false;
      }
    }

    return true;
  }

  /** Publish evidence before replacing any unresolved markers, including on retry. */
  acknowledgeUnreconciledInflight(actorIp = "127.0.0.1"): boolean {
    const initial = this.ledger.codexBaselineReview;
    if (!this.flushKnownDeltas(!initial || !!initial.acknowledged)) return false;
    let keep: Map<string, InflightMarker>;
    try {
      const observed = [...this.unreconciledTurns.values()].flatMap(
        (marker) => marker.reviewUsage ?? [],
      );
      if (observed.length) this.commitJournal(observed);
      const parents = stagedParents(this.ledger, this.pendingLedgerDeltas);
      keep = new Map([...this.unreconciledTurns].filter(([id]) => parents.has(id)));
      const review = this.ledger.codexBaselineReview;
      if (review && !review.acknowledged) {
        if (review.staged?.some((row) => !row.receipt && !keep.has(row.parent))) return false;
        this.commitJournal(
          replayCodexReview(this.ledger, this.config.switches.recordUsageMetrics, keep),
        );
        if (this.pendingLedgerDeltas.length) return false;
      }
      this.persistInflightTurns(keep);
      this.unreconciledTurns = keep;
      this.ledgerWriteFailed = keep.size > 0;
    } catch (error) {
      this.ledgerWriteFailed = true;
      console.warn(
        "[quota] Cannot acknowledge quota recovery",
        (error as NodeJS.ErrnoException).code ?? String(error),
      );
      return false;
    }
    this.safeRecordAudit(
      "quota",
      "quota.unreconciled_cleared",
      "warn",
      "admin",
      normalizeClientIp(actorIp),
      `Quota recovery committed, ${keep.size} unresolved parent turns`,
    );
    return true;
  }

  private pushSessionToCache(entry: SessionTranscriptEntry): void {
    const bytes = estimateSessionEntryBytes(entry);
    this.sessionRecordsCache.push(entry);
    this.sessionCacheBytes += bytes;
    while (
      this.sessionRecordsCache.length > MAX_SESSION_CACHE_ITEMS ||
      (this.sessionCacheBytes > MAX_SESSION_CACHE_BYTES && this.sessionRecordsCache.length > 1)
    ) {
      const evicted = this.sessionRecordsCache.shift();
      if (evicted) {
        this.sessionCacheBytes = Math.max(
          0,
          this.sessionCacheBytes - estimateSessionEntryBytes(evicted),
        );
      }
    }
  }

  private loadRecentRecords(): void {
    const files = fs.existsSync(this.logsDir) ? fs.readdirSync(this.logsDir).sort() : [];
    const usageFiles = files.filter((f) => /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).slice(-31);
    const usage: UsageRecord[] = [];
    for (const f of usageFiles) {
      // P1-05 + P2-06: Merge append-only amendments per day and clone into recent cache (never store raw amendment lines!)
      const merged = this.readMergedUsageDayFile(path.join(this.logsDir, f));
      for (const r of merged) {
        usage.push({ ...r });
      }
    }
    this.usageRecordsCache = usage.slice(-10_000);

    // Load rotated daily sessions-YYYY-MM-DD.jsonl (plus legacy sessions.jsonl if present) under strict byte budget!
    const sessionFiles = files
      .filter((f) => /^sessions-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .slice(-14);
    if (files.includes("sessions.jsonl")) {
      sessionFiles.unshift("sessions.jsonl");
    }
    this.sessionRecordsCache = [];
    this.sessionCacheBytes = 0;
    for (const f of sessionFiles) {
      const items = readJsonlTailBounded<SessionTranscriptEntry>(
        path.join(this.logsDir, f),
        200,
        MAX_TAIL_READ_BYTES,
      );
      for (const item of items) {
        this.pushSessionToCache(item);
      }
    }

    const auditFiles = files.filter((f) => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).slice(-7);
    const audits: AuditLogEntry[] = [];
    for (const f of auditFiles) {
      audits.push(
        ...readJsonlTailBounded<AuditLogEntry>(path.join(this.logsDir, f), 500, 1024 * 1024),
      );
    }
    this.auditLogsCache = audits.slice(-1000);
  }

  pruneExpiredFiles(): number {
    const days = Math.max(1, Math.min(365, this.config.switches.retentionDays || 30));
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    let removed = 0;
    if (!fs.existsSync(this.logsDir)) return 0;
    const pendingDays = new Set(this.pendingLedgerDeltas.map((entry) => entry.day));
    for (const name of fs.readdirSync(this.logsDir)) {
      const m = /^(?:usage|audit|sessions|rpc)-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
      if (m) {
        if (name.startsWith("usage-") && pendingDays.has(m[1]!)) continue;
        const fileTime = Date.parse(`${m[1]}T00:00:00Z`);
        if (Number.isFinite(fileTime) && fileTime < cutoff) {
          try {
            const fullPath = path.join(this.logsDir, name);
            fs.unlinkSync(fullPath);
            this.usageDayCache.delete(fullPath);
            this.rpcDays.delete(fullPath);
            removed += 1;
          } catch {
            // ignore
          }
        }
        continue;
      }
      // P1-R3-05: Also prune legacy unrotated sessions.jsonl once its mtime exceeds retentionDays!
      if (name === "sessions.jsonl") {
        try {
          const full = path.join(this.logsDir, name);
          const st = fs.statSync(full);
          if (st.mtimeMs < cutoff) {
            fs.unlinkSync(full);
            removed += 1;
          }
        } catch {
          // ignore
        }
      }
    }
    return removed;
  }

  private sweepOrphanSyncTempFiles(): void {
    if (!fs.existsSync(this.syncDir)) return;
    try {
      for (const ent of fs.readdirSync(this.syncDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const dir = path.join(this.syncDir, ent.name);
        const entries = fs.readdirSync(dir);
        const jsonSet = new Set(entries.filter((f) => f.endsWith(".json")));
        for (const f of entries) {
          // Remove unfinished temp files AND orphan .tar.gz without committed .json metadata (Fixes P1-R2-09!)
          if (f.includes(".tmp.")) {
            try {
              fs.unlinkSync(path.join(dir, f));
            } catch {
              // ignore
            }
          } else if (f.endsWith(".tar.gz")) {
            const metaFile = `${f.slice(0, -7)}.json`;
            if (!jsonSet.has(metaFile)) {
              try {
                fs.unlinkSync(path.join(dir, f));
              } catch {
                // ignore
              }
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // ---------- Admin Web Auth ----------

  private pruneSecurityMaps(now = Date.now()): void {
    for (const [tok, sess] of this.adminSessions.entries()) {
      if (now > sess.expiresAtMs) this.adminSessions.delete(tok);
    }
    while (this.adminSessions.size > MAX_ADMIN_SESSIONS) {
      const oldest = this.adminSessions.keys().next().value;
      if (oldest) this.adminSessions.delete(oldest);
      else break;
    }
    for (const [ip, rec] of this.loginFailuresByIp.entries()) {
      if (now >= rec.resetAtMs) this.loginFailuresByIp.delete(ip);
    }
    while (this.loginFailuresByIp.size > MAX_LOGIN_FAILURES_TRACKED) {
      const oldest = this.loginFailuresByIp.keys().next().value;
      if (oldest) this.loginFailuresByIp.delete(oldest);
      else break;
    }
  }

  verifyAdminPassword(
    password: string,
    clientIp: string,
  ): { ok: true; sessionToken: string } | { ok: false; status: number; error: string } {
    const ip = normalizeClientIp(clientIp);
    const now = Date.now();
    this.pruneSecurityMaps(now);
    const fail = this.loginFailuresByIp.get(ip);
    if (fail && now < fail.resetAtMs && fail.count >= 8) {
      return {
        ok: false,
        status: 429,
        error: "Too many failed login attempts. Try again in 10 minutes.",
      };
    }

    const candidateHash = hashAdminPassword(password, this.config.adminPasswordSalt);
    if (!timingSafeHexEqual(candidateHash, this.config.adminPasswordHash)) {
      const nextCount = fail && now < fail.resetAtMs ? fail.count + 1 : 1;
      this.loginFailuresByIp.set(ip, { count: nextCount, resetAtMs: now + 10 * 60 * 1000 });
      this.safeRecordAudit(
        "admin",
        "admin.login_failed",
        "warn",
        "admin",
        ip,
        `Failed admin login (${nextCount})`,
      );
      return { ok: false, status: 401, error: "Invalid administrator password" };
    }

    this.loginFailuresByIp.delete(ip);
    const sessionToken = crypto.randomBytes(32).toString("base64url");
    this.adminSessions.set(sessionToken, {
      createdAtMs: now,
      expiresAtMs: now + 24 * 60 * 60 * 1000,
      ip,
    });
    this.pruneSecurityMaps(now);
    this.safeRecordAudit("admin", "admin.login", "info", "admin", ip, "Signed in to Admin Console");
    return { ok: true, sessionToken };
  }

  verifyAdminPasswordOnly(password: string): boolean {
    const candidateHash = hashAdminPassword(password, this.config.adminPasswordSalt);
    return timingSafeHexEqual(candidateHash, this.config.adminPasswordHash);
  }

  verifyAdminSession(sessionToken: string | undefined): boolean {
    if (!sessionToken) return false;
    const sess = this.adminSessions.get(sessionToken);
    if (!sess) return false;
    if (Date.now() > sess.expiresAtMs) {
      this.adminSessions.delete(sessionToken);
      return false;
    }
    return true;
  }

  revokeAdminSession(sessionToken: string | undefined): void {
    if (sessionToken) this.adminSessions.delete(sessionToken);
  }

  setAdminPassword(newPassword: string, actorIp = "127.0.0.1"): void {
    const clean = newPassword.trim();
    if (clean.length < 8) {
      throw new Error("Admin password must be at least 8 characters");
    }
    const salt = crypto.randomBytes(16).toString("hex");
    const nextConfig: AdminConfigFile = {
      ...this.config,
      adminPasswordSalt: salt,
      adminPasswordHash: hashAdminPassword(clean, salt),
    };
    this.saveConfig(nextConfig);
    this.config = nextConfig;
    this.adminSessions.clear();
    const initFile = path.join(this.dataDir, "admin-initial-password.txt");
    if (fs.existsSync(initFile)) {
      try {
        fs.unlinkSync(initFile);
      } catch {
        // ignore
      }
    }
    this.safeRecordAudit(
      "admin",
      "admin.password_changed",
      "info",
      "admin",
      normalizeClientIp(actorIp),
      "Administrator password updated",
    );
  }

  // ---------- Switches, IP Policy & Quotas ----------

  getSwitches(): AdminSwitches {
    return {
      ...this.config.switches,
      enginesEnabled: { ...this.config.switches.enginesEnabled },
    };
  }

  /**
   * P1-R2-04: Atomic combined settings transaction (validates BOTH switches & globalQuota before persisting!).
   */
  updateSettingsAtomic(
    input: {
      switches?: Partial<AdminSwitches>;
      globalQuota?: Partial<GlobalQuotaConfig>;
    },
    actorIp = "127.0.0.1",
  ): { switches: AdminSwitches; globalQuota: GlobalQuotaConfig } {
    const prev = this.config.switches;
    const swPatch = input.switches;
    const nextSwitches: AdminSwitches = swPatch
      ? {
          recordAuditLogs:
            typeof swPatch.recordAuditLogs === "boolean"
              ? swPatch.recordAuditLogs
              : prev.recordAuditLogs,
          recordUsageMetrics:
            typeof swPatch.recordUsageMetrics === "boolean"
              ? swPatch.recordUsageMetrics
              : prev.recordUsageMetrics,
          recordConversationTranscripts:
            typeof swPatch.recordConversationTranscripts === "boolean"
              ? swPatch.recordConversationTranscripts
              : prev.recordConversationTranscripts,
          persistNativeSessionHistory:
            typeof swPatch.persistNativeSessionHistory === "boolean"
              ? swPatch.persistNativeSessionHistory
              : prev.persistNativeSessionHistory !== false,
          autoRefreshOAuthTokens:
            typeof swPatch.autoRefreshOAuthTokens === "boolean"
              ? swPatch.autoRefreshOAuthTokens
              : prev.autoRefreshOAuthTokens !== false,
          enableCloudSync:
            typeof swPatch.enableCloudSync === "boolean"
              ? swPatch.enableCloudSync
              : prev.enableCloudSync,
          allowClientLocalMcpBridge:
            typeof swPatch.allowClientLocalMcpBridge === "boolean"
              ? swPatch.allowClientLocalMcpBridge
              : prev.allowClientLocalMcpBridge,
          enforceIpPolicy:
            typeof swPatch.enforceIpPolicy === "boolean"
              ? swPatch.enforceIpPolicy
              : prev.enforceIpPolicy,
          enforceQuotas:
            typeof swPatch.enforceQuotas === "boolean" ? swPatch.enforceQuotas : prev.enforceQuotas,
          enginesEnabled: {
            codex:
              typeof swPatch.enginesEnabled?.codex === "boolean"
                ? swPatch.enginesEnabled.codex
                : prev.enginesEnabled.codex,
            claude:
              typeof swPatch.enginesEnabled?.claude === "boolean"
                ? swPatch.enginesEnabled.claude
                : prev.enginesEnabled.claude,
            agy:
              typeof swPatch.enginesEnabled?.agy === "boolean"
                ? swPatch.enginesEnabled.agy
                : prev.enginesEnabled.agy,
          },
          retentionDays:
            swPatch.retentionDays !== undefined
              ? Math.max(
                  1,
                  Math.min(
                    365,
                    validateNonNegativeInt(swPatch.retentionDays, "retentionDays") || 1,
                  ),
                )
              : prev.retentionDays,
        }
      : { ...prev, enginesEnabled: { ...prev.enginesEnabled } };

    const nextQuota: GlobalQuotaConfig = { ...DEFAULT_GLOBAL_QUOTA, ...this.config.globalQuota };
    if (input.globalQuota) {
      if (input.globalQuota.dailyTokenLimit !== undefined) {
        nextQuota.dailyTokenLimit = validateNonNegativeInt(
          input.globalQuota.dailyTokenLimit,
          "dailyTokenLimit",
        );
      }
      if (input.globalQuota.monthlyTokenLimit !== undefined) {
        nextQuota.monthlyTokenLimit = validateNonNegativeInt(
          input.globalQuota.monthlyTokenLimit,
          "monthlyTokenLimit",
        );
      }
      if (input.globalQuota.maxTotalConcurrentSessions !== undefined) {
        const v = validateNonNegativeInt(
          input.globalQuota.maxTotalConcurrentSessions,
          "maxTotalConcurrentSessions",
        );
        if (v > 64) throw new Error("maxTotalConcurrentSessions must be between 0 and 64");
        nextQuota.maxTotalConcurrentSessions = v;
      }
      if (input.globalQuota.maxSessionsPerDevice !== undefined) {
        const v = validateNonNegativeInt(
          input.globalQuota.maxSessionsPerDevice,
          "maxSessionsPerDevice",
        );
        if (v > 32) throw new Error("maxSessionsPerDevice must be between 0 and 32");
        nextQuota.maxSessionsPerDevice = v;
      }
      if (input.globalQuota.maxSnapshotsPerKey !== undefined) {
        const v = validateNonNegativeInt(
          input.globalQuota.maxSnapshotsPerKey,
          "maxSnapshotsPerKey",
        );
        if (v < 1 || v > 30) throw new Error("maxSnapshotsPerKey must be between 1 and 30");
        nextQuota.maxSnapshotsPerKey = v;
      }
      if (input.globalQuota.idleSessionTimeoutMinutes !== undefined) {
        const v = validateNonNegativeInt(
          input.globalQuota.idleSessionTimeoutMinutes,
          "idleSessionTimeoutMinutes",
        );
        if (v < 5 || v > 240)
          throw new Error("idleSessionTimeoutMinutes must be between 5 and 240");
        nextQuota.idleSessionTimeoutMinutes = v;
      }
    }

    const nextConfig: AdminConfigFile = {
      ...this.config,
      switches: nextSwitches,
      globalQuota: nextQuota,
    };
    this.saveConfig(nextConfig);
    this.config = nextConfig;
    this.safeRecordAudit(
      "admin",
      "settings.updated",
      "info",
      "admin",
      normalizeClientIp(actorIp),
      JSON.stringify({ switches: nextSwitches, globalQuota: nextQuota }),
    );
    return { switches: this.getSwitches(), globalQuota: this.getGlobalQuota() };
  }

  updateSwitches(patch: Partial<AdminSwitches>, actorIp = "127.0.0.1"): AdminSwitches {
    return this.updateSettingsAtomic({ switches: patch }, actorIp).switches;
  }

  getGlobalQuota(): GlobalQuotaConfig {
    return { ...DEFAULT_GLOBAL_QUOTA, ...this.config.globalQuota };
  }

  getQuotaLedgerHealth() {
    const pendingDetails = this.pendingLedgerDeltas.filter(
      (delta) =>
        delta.targetCommitSeq <= this.ledger.commitSeq &&
        (delta.usageAmendment || delta.usageRecord),
    ).length;
    const codexBaselineReviews = reviewCount(this.ledger);
    const ledgerDegraded = this.ledgerWriteFailed || codexBaselineReviews > 0;
    return {
      degraded: ledgerDegraded || pendingDetails > 0,
      ledgerDegraded,
      codexBaselineReviews,
      detailSyncDegraded: pendingDetails > 0,
      pendingDetails,
      unreconciledCount: this.unreconciledTurns.size + codexBaselineReviews,
      pendingCount: this.pendingLedgerDeltas.length,
    };
  }

  updateGlobalQuota(patch: Partial<GlobalQuotaConfig>, actorIp = "127.0.0.1"): GlobalQuotaConfig {
    return this.updateSettingsAtomic({ globalQuota: patch }, actorIp).globalQuota;
  }

  getIpPolicy(): IpPolicyConfig {
    return {
      mode: this.config.ipPolicy.mode,
      blacklist: [...this.config.ipPolicy.blacklist],
      whitelist: [...this.config.ipPolicy.whitelist],
    };
  }

  setIpPolicyMode(mode: "blacklist" | "whitelist", actorIp = "127.0.0.1"): IpPolicyConfig {
    const nextMode = mode === "whitelist" ? "whitelist" : "blacklist";
    const nextConfig: AdminConfigFile = {
      ...this.config,
      ipPolicy: { ...this.config.ipPolicy, mode: nextMode },
    };
    this.saveConfig(nextConfig);
    this.config = nextConfig;
    this.safeRecordAudit(
      "ip",
      "ip.mode_changed",
      "info",
      "admin",
      normalizeClientIp(actorIp),
      `IP mode -> ${nextMode}`,
    );
    return this.getIpPolicy();
  }

  addIpRule(
    list: "blacklist" | "whitelist",
    cidr: string,
    note = "",
    actorIp = "127.0.0.1",
  ): IpRule {
    const clean = cidr.trim();
    if (!isValidIpOrCidr(clean)) {
      throw new Error(`Invalid IP or CIDR: "${cidr}"`);
    }
    const nextList = [
      ...(list === "whitelist" ? this.config.ipPolicy.whitelist : this.config.ipPolicy.blacklist),
    ];
    const existingIdx = nextList.findIndex((r) => r.cidr === clean);
    let rule: IpRule;
    if (existingIdx >= 0) {
      rule = { ...nextList[existingIdx]!, note: note.trim() || nextList[existingIdx]!.note };
      nextList[existingIdx] = rule;
    } else {
      rule = {
        id: `ip_${crypto.randomBytes(5).toString("hex")}`,
        cidr: clean,
        note: note.trim(),
        createdAt: new Date().toISOString(),
      };
      nextList.push(rule);
    }
    const nextConfig: AdminConfigFile = {
      ...this.config,
      ipPolicy: {
        ...this.config.ipPolicy,
        [list]: nextList,
      },
    };
    this.saveConfig(nextConfig);
    this.config = nextConfig;
    this.safeRecordAudit(
      "ip",
      `ip.${list}_added`,
      "info",
      "admin",
      normalizeClientIp(actorIp),
      `${clean} (${rule.note || "no note"})`,
    );
    return rule;
  }

  removeIpRule(list: "blacklist" | "whitelist", ruleId: string, actorIp = "127.0.0.1"): boolean {
    const curList =
      list === "whitelist" ? this.config.ipPolicy.whitelist : this.config.ipPolicy.blacklist;
    const idx = curList.findIndex((r) => r.id === ruleId);
    if (idx < 0) return false;
    const removed = curList[idx];
    const nextList = curList.filter((r) => r.id !== ruleId);
    const nextConfig: AdminConfigFile = {
      ...this.config,
      ipPolicy: {
        ...this.config.ipPolicy,
        [list]: nextList,
      },
    };
    this.saveConfig(nextConfig);
    this.config = nextConfig;
    this.safeRecordAudit(
      "ip",
      `ip.${list}_removed`,
      "info",
      "admin",
      normalizeClientIp(actorIp),
      removed?.cidr ?? ruleId,
    );
    return true;
  }

  checkGlobalIpAllowed(
    rawIp: string,
    isDirectLoopback = false,
  ): { allowed: true } | { allowed: false; reason: string } {
    if (!this.config.switches.enforceIpPolicy) return { allowed: true };
    if (isDirectLoopback) return { allowed: true };
    const ip = normalizeClientIp(rawIp);
    if (ip === "unknown") {
      return { allowed: false, reason: "Missing or invalid client IP address" };
    }
    for (const rule of this.config.ipPolicy.blacklist) {
      if (ipMatchesCidr(ip, rule.cidr)) {
        return { allowed: false, reason: `IP ${ip} is blocked by blacklist rule ${rule.cidr}` };
      }
    }
    if (this.config.ipPolicy.mode === "whitelist") {
      const ok = this.config.ipPolicy.whitelist.some((r) => ipMatchesCidr(ip, r.cidr));
      if (!ok) {
        return { allowed: false, reason: `IP ${ip} is not in global IP whitelist` };
      }
    }
    return { allowed: true };
  }

  observeIp(
    rawIp: string,
    opts: { authFailure?: boolean; keyName?: string; deviceName?: string } = {},
  ): void {
    const ip = normalizeClientIp(rawIp);
    const now = new Date().toISOString();
    let rec = this.observedIps.get(ip);
    if (!rec) {
      if (this.observedIps.size >= MAX_OBSERVED_IPS) {
        const oldest = this.observedIps.keys().next().value;
        if (oldest) this.observedIps.delete(oldest);
      }
      rec = {
        ip,
        firstSeenAt: now,
        lastSeenAt: now,
        connections: 0,
        authFailures: 0,
        lastKeyName: "",
        lastDeviceName: "",
      };
    } else {
      // Refresh LRU insertion order
      this.observedIps.delete(ip);
    }
    rec.lastSeenAt = now;
    if (opts.authFailure) {
      rec.authFailures += 1;
    } else {
      rec.connections += 1;
    }
    if (opts.keyName) rec.lastKeyName = opts.keyName;
    if (opts.deviceName) rec.lastDeviceName = opts.deviceName;
    this.observedIps.set(ip, rec);
  }

  listObservedIps(): ObservedIpInfo[] {
    return [...this.observedIps.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  // ---------- Multi-Account Profiles per Engine ----------

  listAccounts(engine?: AgentEngineKind): EngineAccountProfile[] {
    const list = normalizeAccountsList(this.config.accounts);
    const filtered = engine ? list.filter((a) => a.engine === engine) : list;
    return filtered
      .map((a) => ({ ...a }))
      .sort((a, b) => {
        if (a.engine !== b.engine) return a.engine.localeCompare(b.engine);
        if (a.accountId === "default") return -1;
        if (b.accountId === "default") return 1;
        return a.createdAt.localeCompare(b.createdAt);
      });
  }

  getAccount(engine: AgentEngineKind, accountId: string): EngineAccountProfile | undefined {
    const clean = accountId.trim().toLowerCase() || "default";
    return this.listAccounts(engine).find((a) => a.accountId === clean);
  }

  resolveAccountIdForCreate(input: {
    engine: AgentEngineKind;
    accountId?: string;
    label?: string;
  }): string {
    if (!VALID_ENGINE_SET.has(input.engine)) {
      throw new Error(`Unsupported engine: "${String(input.engine)}"`);
    }
    const existing = normalizeAccountsList(this.config.accounts);
    const existingIds = new Set(
      existing.filter((a) => a.engine === input.engine).map((a) => a.accountId.toLowerCase()),
    );
    const rawId = (input.accountId ?? "").trim();
    const rawLabel = (input.label ?? "").trim();
    const rawLower = rawId.toLowerCase();
    if (rawLower === "default") {
      throw new Error('Account ID "default" is reserved');
    }
    if (rawLower && ACCOUNT_ID_RE.test(rawLower)) {
      return rawLower;
    }
    return deriveSafeAccountId(rawId, rawLabel, existingIds);
  }

  createAccount(
    input: { engine: AgentEngineKind; accountId?: string; label?: string; note?: string },
    actorIp = "127.0.0.1",
  ): EngineAccountProfile {
    if (!VALID_ENGINE_SET.has(input.engine)) {
      throw new Error(`Unsupported engine: "${String(input.engine)}"`);
    }
    const existing = normalizeAccountsList(this.config.accounts);
    const existingIds = new Set(
      existing.filter((a) => a.engine === input.engine).map((a) => a.accountId.toLowerCase()),
    );
    const rawId = (input.accountId ?? "").trim();
    const rawLabel = (input.label ?? "").trim();
    const rawLower = rawId.toLowerCase();
    let cleanId: string;
    if (rawLower === "default") {
      throw new Error('Account ID "default" is reserved');
    } else if (rawLower && ACCOUNT_ID_RE.test(rawLower)) {
      if (existingIds.has(rawLower)) {
        throw new Error(`Account "${rawLower}" already exists for ${input.engine}`);
      }
      cleanId = rawLower;
    } else {
      cleanId = deriveSafeAccountId(rawId, rawLabel, existingIds);
    }
    const created: EngineAccountProfile = {
      accountId: cleanId,
      engine: input.engine,
      label: (rawLabel || rawId || cleanId).slice(0, 64),
      enabled: true,
      createdAt: new Date().toISOString(),
      note: (input.note ?? "").trim().slice(0, 200),
    };
    const nextConfig: AdminConfigFile = {
      ...this.config,
      accounts: [...existing, created],
    };
    this.saveConfig(nextConfig);
    this.config = nextConfig;
    this.safeRecordAudit(
      "engine",
      "account.created",
      "info",
      "admin",
      normalizeClientIp(actorIp),
      `Created ${input.engine} account "${cleanId}" (${created.label})`,
    );
    return { ...created };
  }

  updateAccount(
    engine: AgentEngineKind,
    accountId: string,
    patch: { label?: string; note?: string; enabled?: boolean },
    actorIp = "127.0.0.1",
  ): EngineAccountProfile {
    const cleanId = accountId.trim().toLowerCase();
    const list = normalizeAccountsList(this.config.accounts);
    const idx = list.findIndex((a) => a.engine === engine && a.accountId === cleanId);
    if (idx < 0) throw new Error(`Account "${cleanId}" not found for ${engine}`);
    const cur = list[idx]!;
    const updated: EngineAccountProfile = {
      ...cur,
      label: patch.label !== undefined ? patch.label.trim().slice(0, 64) || cur.label : cur.label,
      note: patch.note !== undefined ? patch.note.trim().slice(0, 200) : cur.note,
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : cur.enabled,
    };
    const nextList = list.map((a, i) => (i === idx ? updated : a));
    const nextConfig: AdminConfigFile = { ...this.config, accounts: nextList };
    this.saveConfig(nextConfig);
    this.config = nextConfig;
    this.safeRecordAudit(
      "engine",
      "account.updated",
      "info",
      "admin",
      normalizeClientIp(actorIp),
      `Updated ${engine} account "${cleanId}" (enabled=${updated.enabled})`,
    );
    return { ...updated };
  }

  deleteAccount(engine: AgentEngineKind, accountId: string, actorIp = "127.0.0.1"): boolean {
    const cleanId = accountId.trim().toLowerCase();
    if (cleanId === "default") {
      throw new Error('Cannot delete the built-in "default" account profile');
    }
    const list = normalizeAccountsList(this.config.accounts);
    const nextList = list.filter((a) => !(a.engine === engine && a.accountId === cleanId));
    if (nextList.length === list.length) return false;
    const nextConfig: AdminConfigFile = { ...this.config, accounts: nextList };
    this.saveConfig(nextConfig);
    this.config = nextConfig;
    // P1-06: Scrub deleted accountId from all API keys' allowedAccounts & defaultAccounts so recreating the same slug never inherits old grants!
    let keysChanged = false;
    for (const rec of this.keys.values()) {
      if (rec.allowedAccounts?.[engine]?.includes(cleanId)) {
        rec.allowedAccounts = {
          ...rec.allowedAccounts,
          [engine]: rec.allowedAccounts[engine]!.filter((a) => a !== cleanId),
        };
        keysChanged = true;
      }
      if (rec.defaultAccounts?.[engine] === cleanId) {
        const nextDefaults = { ...rec.defaultAccounts };
        delete nextDefaults[engine];
        if (Object.keys(nextDefaults).length > 0) rec.defaultAccounts = nextDefaults;
        else delete rec.defaultAccounts;
        keysChanged = true;
      }
    }
    if (keysChanged) {
      this.saveKeys();
    }
    this.safeRecordAudit(
      "engine",
      "account.deleted",
      "warn",
      "admin",
      normalizeClientIp(actorIp),
      `Deleted ${engine} account "${cleanId}"`,
    );
    return true;
  }

  // ---------- Standard API Keys (Device-Independent) ----------

  createApiKey(
    input: {
      name: string;
      note?: string;
      expiresAt?: string | null;
      allowedEngines?: AgentEngineKind[];
      allowedAccounts?: Partial<Record<AgentEngineKind, string[]>>;
      defaultAccounts?: Partial<Record<AgentEngineKind, string>>;
      allowSharedSkills?: boolean;
      allowSharedMcps?: boolean;
      allowLocalMcpBridge?: boolean;
      maxConcurrentSessions?: number;
      dailyTokenLimit?: number;
      monthlyTokenLimit?: number;
      allowedIps?: string[];
    },
    actorIp = "127.0.0.1",
  ): { record: PublicApiKeyView; apiKey: string } {
    const cleanName = input.name.trim();
    if (!cleanName) throw new Error("API Key name is required");
    const allowedIps = (input.allowedIps ?? []).map((s) => s.trim()).filter(Boolean);
    for (const cidr of allowedIps) {
      if (!isValidIpOrCidr(cidr)) throw new Error(`Invalid IP/CIDR in key allowedIps: "${cidr}"`);
    }
    const allowedEngines =
      input.allowedEngines !== undefined
        ? validateAllowedEnginesStrict(input.allowedEngines)!
        : (["codex", "claude", "agy"] as AgentEngineKind[]);
    const allowedAccounts = sanitizeKeyAllowedAccounts(input.allowedAccounts);
    const defaultAccounts = sanitizeKeyDefaultAccounts(input.defaultAccounts);
    const expiresAt = validateOptionalIsoDate(input.expiresAt) ?? null;
    const maxConcurrentSessions =
      input.maxConcurrentSessions !== undefined
        ? validateNonNegativeInt(input.maxConcurrentSessions, "maxConcurrentSessions")
        : 4;
    const dailyTokenLimit =
      input.dailyTokenLimit !== undefined
        ? validateNonNegativeInt(input.dailyTokenLimit, "dailyTokenLimit")
        : 0;
    const monthlyTokenLimit =
      input.monthlyTokenLimit !== undefined
        ? validateNonNegativeInt(input.monthlyTokenLimit, "monthlyTokenLimit")
        : 0;

    const rawKey = `${REMOTE_API_KEY_PREFIX}${crypto.randomBytes(24).toString("base64url")}`;
    const keyId = `key_${crypto.randomBytes(5).toString("hex")}`;

    const rec: ApiKeyRecord = {
      keyId,
      name: cleanName,
      note: (input.note ?? "").trim(),
      prefix: `${rawKey.slice(0, 12)}...`,
      keyHash: hashApiKey(rawKey),
      enabled: true,
      revoked: false,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      lastUsedIp: null,
      expiresAt,
      allowedEngines,
      ...(allowedAccounts ? { allowedAccounts } : {}),
      ...(defaultAccounts ? { defaultAccounts } : {}),
      ...(input.allowSharedSkills !== undefined
        ? { allowSharedSkills: Boolean(input.allowSharedSkills) }
        : {}),
      ...(input.allowSharedMcps !== undefined
        ? { allowSharedMcps: Boolean(input.allowSharedMcps) }
        : {}),
      ...(input.allowLocalMcpBridge !== undefined
        ? { allowLocalMcpBridge: Boolean(input.allowLocalMcpBridge) }
        : {}),
      maxConcurrentSessions,
      dailyTokenLimit,
      monthlyTokenLimit,
      allowedIps,
    };

    const nextList = [...this.keys.values(), rec];
    this.saveKeys(nextList);
    this.keys.set(rec.keyId, rec);
    this.keyIdByHash.set(rec.keyHash, rec.keyId);
    this.safeRecordAudit(
      "key",
      "key.created",
      "info",
      "admin",
      normalizeClientIp(actorIp),
      `Created API Key "${rec.name}" (${rec.keyId})`,
    );
    return { record: this.toPublicKeyView(rec), apiKey: rawKey };
  }

  /**
   * P1-08: Copy -> Validate ALL fields -> Persist atomically -> Commit to memory.
   * Failed validation or disk write NEVER leaves partial mutations in memory!
   */
  updateApiKey(
    keyId: string,
    patch: Partial<
      Pick<
        ApiKeyRecord,
        | "name"
        | "note"
        | "enabled"
        | "expiresAt"
        | "allowedEngines"
        | "allowedAccounts"
        | "defaultAccounts"
        | "allowSharedSkills"
        | "allowSharedMcps"
        | "allowLocalMcpBridge"
        | "maxConcurrentSessions"
        | "dailyTokenLimit"
        | "monthlyTokenLimit"
        | "allowedIps"
      >
    >,
    actorIp = "127.0.0.1",
  ): PublicApiKeyView {
    const existing = this.keys.get(keyId);
    if (!existing) throw new Error(`API Key not found: ${keyId}`);
    if (existing.revoked) throw new Error("Cannot edit a revoked API Key");

    const draft: ApiKeyRecord = {
      ...existing,
      allowedEngines: [...existing.allowedEngines],
      allowedIps: [...existing.allowedIps],
      ...(existing.allowedAccounts ? { allowedAccounts: { ...existing.allowedAccounts } } : {}),
      ...(existing.defaultAccounts ? { defaultAccounts: { ...existing.defaultAccounts } } : {}),
    };

    if (patch.name !== undefined) {
      if (typeof patch.name !== "string" || !patch.name.trim()) {
        throw new Error("API Key name cannot be empty");
      }
      draft.name = patch.name.trim();
    }
    if (patch.note !== undefined) {
      draft.note = String(patch.note).trim();
    }
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== "boolean") throw new Error("enabled must be boolean");
      draft.enabled = patch.enabled;
    }
    if (patch.expiresAt !== undefined) {
      draft.expiresAt = validateOptionalIsoDate(patch.expiresAt) ?? null;
    }
    if (patch.allowedEngines !== undefined) {
      draft.allowedEngines = validateAllowedEnginesStrict(patch.allowedEngines)!;
    }
    if (patch.allowedAccounts !== undefined) {
      const cleaned = sanitizeKeyAllowedAccounts(patch.allowedAccounts);
      if (cleaned) draft.allowedAccounts = cleaned;
      else delete draft.allowedAccounts;
    }
    if (patch.defaultAccounts !== undefined) {
      const cleaned = sanitizeKeyDefaultAccounts(patch.defaultAccounts);
      if (cleaned) draft.defaultAccounts = cleaned;
      else delete draft.defaultAccounts;
    }
    if (patch.allowSharedSkills !== undefined) {
      if (typeof patch.allowSharedSkills !== "boolean")
        throw new Error("allowSharedSkills must be boolean");
      draft.allowSharedSkills = patch.allowSharedSkills;
    }
    if (patch.allowSharedMcps !== undefined) {
      if (typeof patch.allowSharedMcps !== "boolean")
        throw new Error("allowSharedMcps must be boolean");
      draft.allowSharedMcps = patch.allowSharedMcps;
    }
    if (patch.allowLocalMcpBridge !== undefined) {
      if (typeof patch.allowLocalMcpBridge !== "boolean")
        throw new Error("allowLocalMcpBridge must be boolean");
      draft.allowLocalMcpBridge = patch.allowLocalMcpBridge;
    }
    if (patch.maxConcurrentSessions !== undefined) {
      draft.maxConcurrentSessions = validateNonNegativeInt(
        patch.maxConcurrentSessions,
        "maxConcurrentSessions",
      );
    }
    if (patch.dailyTokenLimit !== undefined) {
      draft.dailyTokenLimit = validateNonNegativeInt(patch.dailyTokenLimit, "dailyTokenLimit");
    }
    if (patch.monthlyTokenLimit !== undefined) {
      draft.monthlyTokenLimit = validateNonNegativeInt(
        patch.monthlyTokenLimit,
        "monthlyTokenLimit",
      );
    }
    if (patch.allowedIps !== undefined) {
      if (!Array.isArray(patch.allowedIps)) throw new Error("allowedIps must be an array");
      const cleaned = patch.allowedIps.map((s) => String(s).trim()).filter(Boolean);
      for (const cidr of cleaned) {
        if (!isValidIpOrCidr(cidr)) throw new Error(`Invalid IP/CIDR: "${cidr}"`);
      }
      draft.allowedIps = cleaned;
    }

    const nextList = [...this.keys.values()].map((k) => (k.keyId === keyId ? draft : k));
    this.saveKeys(nextList);
    this.keys.set(keyId, draft);
    this.safeRecordAudit(
      "key",
      "key.updated",
      "info",
      "admin",
      normalizeClientIp(actorIp),
      `Updated API Key "${draft.name}" (${draft.keyId})`,
    );
    return this.toPublicKeyView(draft);
  }

  revokeApiKey(keyId: string, actorIp = "127.0.0.1"): boolean {
    const existing = this.keys.get(keyId);
    if (!existing) return false;
    const draft: ApiKeyRecord = { ...existing, revoked: true, enabled: false };
    const nextList = [...this.keys.values()].map((k) => (k.keyId === keyId ? draft : k));
    this.saveKeys(nextList);
    this.keys.set(keyId, draft);
    this.safeRecordAudit(
      "key",
      "key.revoked",
      "warn",
      "admin",
      normalizeClientIp(actorIp),
      `Revoked API Key "${draft.name}" (${draft.keyId})`,
    );
    return true;
  }

  deleteApiKey(keyId: string, actorIp = "127.0.0.1"): boolean {
    const existing = this.keys.get(keyId);
    if (!existing) return false;
    const nextList = [...this.keys.values()].filter((k) => k.keyId !== keyId);
    this.saveKeys(nextList);
    this.keys.delete(keyId);
    this.keyIdByHash.delete(existing.keyHash);
    this.safeRecordAudit(
      "key",
      "key.deleted",
      "warn",
      "admin",
      normalizeClientIp(actorIp),
      `Deleted API Key "${existing.name}" (${existing.keyId})`,
    );
    return true;
  }

  getApiKeyById(keyId: string): ApiKeyRecord | undefined {
    return this.keys.get(keyId);
  }

  /**
   * Live authorization check for an ALREADY-authenticated standard API Key (Fixes P0-01!).
   * Detects revocation, disabling, deletion, expiration, or IP policy updates immediately on active connections.
   */
  verifyActiveApiKeyStatus(
    keyId: string,
    clientIp: string,
    isDirectLoopback = false,
  ): { ok: true; key: ApiKeyRecord } | { ok: false; code: string; message: string } {
    const ipCheck = this.checkGlobalIpAllowed(clientIp, isDirectLoopback);
    if (!ipCheck.allowed) {
      return { ok: false, code: "IP_BLOCKED", message: ipCheck.reason };
    }
    const rec = this.keys.get(keyId);
    if (!rec) {
      return { ok: false, code: "KEY_REVOKED", message: "API Key no longer exists" };
    }
    if (rec.revoked) {
      return { ok: false, code: "KEY_REVOKED", message: `API Key "${rec.name}" has been revoked` };
    }
    if (!rec.enabled) {
      return {
        ok: false,
        code: "KEY_DISABLED",
        message: `API Key "${rec.name}" is currently disabled`,
      };
    }
    if (rec.expiresAt) {
      const exp = Date.parse(rec.expiresAt);
      if (Number.isFinite(exp) && Date.now() > exp) {
        return {
          ok: false,
          code: "KEY_EXPIRED",
          message: `API Key "${rec.name}" expired at ${rec.expiresAt}`,
        };
      }
    }
    if (this.config.switches.enforceIpPolicy && rec.allowedIps.length > 0 && !isDirectLoopback) {
      const ip = normalizeClientIp(clientIp);
      if (ip === "unknown" || !rec.allowedIps.some((cidr) => ipMatchesCidr(ip, cidr))) {
        return {
          ok: false,
          code: "IP_BLOCKED",
          message: `IP ${ip} is not allowed for API Key "${rec.name}"`,
        };
      }
    }
    return { ok: true, key: rec };
  }

  verifyApiKey(rawKey: string, clientIp: string, isDirectLoopback = false): ApiKeyVerifyResult {
    const ipCheck = this.checkGlobalIpAllowed(clientIp, isDirectLoopback);
    if (!ipCheck.allowed) {
      return { ok: false, code: "IP_BLOCKED", message: ipCheck.reason };
    }
    const h = hashApiKey(rawKey.trim());
    const keyId = this.keyIdByHash.get(h);
    if (!keyId) {
      return { ok: false, code: "AUTH_INVALID", message: "Invalid API Key" };
    }
    const rec = this.keys.get(keyId);
    if (!rec || !timingSafeHexEqual(rec.keyHash, h)) {
      return { ok: false, code: "AUTH_INVALID", message: "Invalid API Key" };
    }
    const live = this.verifyActiveApiKeyStatus(keyId, clientIp, isDirectLoopback);
    if (!live.ok) {
      return {
        ok: false,
        code: live.code as "KEY_DISABLED" | "KEY_REVOKED" | "KEY_EXPIRED" | "IP_BLOCKED",
        message: live.message,
      };
    }
    return { ok: true, key: live.key };
  }

  touchApiKeyUsage(keyId: string, clientIp: string): void {
    const rec = this.keys.get(keyId);
    if (!rec) return;
    const nextRec: ApiKeyRecord = {
      ...rec,
      lastUsedAt: new Date().toISOString(),
      lastUsedIp: normalizeClientIp(clientIp),
    };
    try {
      const nextList = [...this.keys.values()].map((k) => (k.keyId === keyId ? nextRec : k));
      this.saveKeys(nextList);
      this.keys.set(keyId, nextRec);
    } catch {
      // Non-fatal touch failure should not abort live connection
    }
  }

  listApiKeys(): PublicApiKeyView[] {
    rolloverLedgerIfNeeded(this.ledger);
    return [...this.keys.values()]
      .map((rec) => this.toPublicKeyView(rec))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private toPublicKeyView(rec: ApiKeyRecord): PublicApiKeyView {
    rolloverLedgerIfNeeded(this.ledger);
    const tot = this.ledger.byKeyTotal[rec.keyId] ?? { totalTokens: 0, totalRequests: 0 };
    return {
      keyId: rec.keyId,
      name: rec.name,
      note: rec.note,
      prefix: rec.prefix,
      enabled: rec.enabled,
      revoked: rec.revoked,
      createdAt: rec.createdAt,
      lastUsedAt: rec.lastUsedAt,
      lastUsedIp: rec.lastUsedIp,
      expiresAt: rec.expiresAt,
      allowedEngines: [...rec.allowedEngines],
      ...(rec.allowedAccounts ? { allowedAccounts: { ...rec.allowedAccounts } } : {}),
      ...(rec.defaultAccounts ? { defaultAccounts: { ...rec.defaultAccounts } } : {}),
      allowSharedSkills: rec.allowSharedSkills !== false,
      allowSharedMcps: rec.allowSharedMcps !== false,
      allowLocalMcpBridge: rec.allowLocalMcpBridge !== false,
      maxConcurrentSessions: rec.maxConcurrentSessions,
      dailyTokenLimit: rec.dailyTokenLimit,
      monthlyTokenLimit: rec.monthlyTokenLimit,
      allowedIps: [...rec.allowedIps],
      todayTokens: this.ledger.byKeyDay[rec.keyId] ?? 0,
      monthTokens: this.ledger.byKeyMonth[rec.keyId] ?? 0,
      totalTokens: tot.totalTokens,
      totalRequests: tot.totalRequests,
    };
  }

  /**
   * O(1) Quota, Engine, and Live API Key Authorization Check (Fixes P0-01 & P0-02!).
   * Reads persistent QuotaLedger (NEVER bounded display cache!).
   */
  checkQuotaAndEngineAllowed(input: {
    codexThreadKey?: string;
    keyId?: string | null;
    isStandardKey?: boolean;
    clientIp?: string;
    isDirectLoopback?: boolean;
    engine: AgentEngineKind;
    currentKeyActiveSessions: number;
    checkConcurrency?: boolean;
    estimatedTokens?: number;
  }): { allowed: true } | { allowed: false; code: string; message: string } {
    if (!this.config.switches.enginesEnabled[input.engine]) {
      return {
        allowed: false,
        code: "ENGINE_DISABLED",
        message: `Engine "${input.engine}" is disabled in Host Admin Settings`,
      };
    }

    let keyRec: ApiKeyRecord | undefined;
    if (
      input.isStandardKey ||
      (typeof input.keyId === "string" && input.keyId.startsWith("key_"))
    ) {
      if (!input.keyId) {
        return {
          allowed: false,
          code: "KEY_REVOKED",
          message: "Missing standard API Key identity",
        };
      }
      const status = this.verifyActiveApiKeyStatus(
        input.keyId,
        input.clientIp ?? "127.0.0.1",
        input.isDirectLoopback ?? input.clientIp === undefined,
      );
      if (!status.ok) {
        return { allowed: false, code: status.code, message: status.message };
      }
      keyRec = status.key;
      if (!keyRec.allowedEngines.includes(input.engine)) {
        return {
          allowed: false,
          code: "ENGINE_FORBIDDEN",
          message: `API Key "${keyRec.name}" is not permitted to use engine "${input.engine}"`,
        };
      }
      if (
        input.checkConcurrency !== false &&
        this.config.switches.enforceQuotas &&
        keyRec.maxConcurrentSessions > 0 &&
        input.currentKeyActiveSessions >= keyRec.maxConcurrentSessions
      ) {
        return {
          allowed: false,
          code: "CONCURRENCY_LIMIT",
          message: `API Key "${keyRec.name}" reached concurrent session limit (${keyRec.maxConcurrentSessions})`,
        };
      }
    } else if (input.clientIp) {
      const globalIp = this.checkGlobalIpAllowed(input.clientIp, input.isDirectLoopback ?? false);
      if (!globalIp.allowed) {
        return { allowed: false, code: "IP_BLOCKED", message: globalIp.reason };
      }
    }

    if (
      input.engine === "codex" &&
      input.codexThreadKey !== undefined &&
      this.codexBaselineStatus(input.codexThreadKey) === "pending"
    ) {
      return {
        allowed: false,
        code: "QUOTA_LEDGER_ERROR",
        message: "Codex thread baseline pending admin recovery",
      };
    }
    if (!this.config.switches.enforceQuotas) return { allowed: true };

    // The same retry may commit quota and still have detail-only backlog.
    // Re-read the ledger state before deciding admission.
    if (this.ledgerWriteFailed) this.flushPendingLedgerDeltas();
    if (this.ledgerWriteFailed) {
      return {
        allowed: false,
        code: "QUOTA_LEDGER_ERROR",
        message:
          this.unreconciledTurns.size > 0
            ? `Unreconciled billable turns (${this.unreconciledTurns.size}) detected after storage failure/restart; quotas paused pending admin recovery (POST /admin/api/quota/recover)`
            : "Quota ledger persistence failed; new turns paused until host storage recovers",
      };
    }

    const plan = this.budget(keyRec?.keyId).plan(input.estimatedTokens);
    return plan.allowed ? { allowed: true } : plan;
  }

  // ---------- Usage, Session Transcripts & Audit Persistence ----------

  recordUsage(input: BillableUsage): UsageRecord | null {
    const turnId = input.billableTurnId;
    if (turnId) {
      const owner = (this.trackedInflightTurns.get(turnId) ?? this.unreconciledTurns.get(turnId))
        ?.keyId;
      if (owner && owner !== input.keyId) throw new Error("Billing settlement owner mismatch");
      const prior = this.settlement(turnId, input.keyId);
      if (prior) {
        if (prior.needsCommit) this.publishUsage([], prior.recordId, prior.day);
        return prior.recordId
          ? structuredClone(this.publishedDay(prior.day).byId.get(prior.recordId) ?? null)
          : null;
      }
    }
    const intent = this.prepareUsage(input);
    const rec = intent.usageRecord;
    this.publishUsage([intent], rec?.id, intent.day);
    return rec ? structuredClone(rec) : null;
  }

  private publishUsage(
    batch: JournalIntent[],
    recordId: string | null | undefined,
    day: string,
  ): void {
    try {
      this.commitJournal(batch);
    } catch (error) {
      if (recordId && error instanceof Error) {
        Object.assign(error, { usageRecordId: recordId, usageRecordDay: day });
      }
      throw error;
    }
  }

  private prepareUsage(input: BillableUsage): JournalIntent {
    return prepareUsage(
      { ...input, clientIp: normalizeClientIp(input.clientIp) },
      this.config.switches.recordUsageMetrics,
    );
  }

  amendUsageRecordsBatch(inputs: readonly UsageAmendment[]): { ok: boolean; durable: boolean } {
    const batch = prepareAmendments(inputs, this.config.switches.recordUsageMetrics);
    if (!batch.length) return { ok: false, durable: true };
    try {
      this.commitJournal(batch);
      return { ok: true, durable: true };
    } catch {
      // A durable intent can be replayed after a failed quota commit.
      return { ok: true, durable: !this.hasUnpersistedPendingDeltas() };
    }
  }

  amendUsageRecord(input: UsageAmendment): { ok: boolean; durable: boolean } {
    return this.amendUsageRecordsBatch([input]);
  }

  private readMergedUsageDayFileDetailed(
    filePath: string,
    opts?: { strict?: boolean },
  ): { records: UsageRecord[]; byId: Map<string, UsageRecord>; amendmentIds: Set<string> } {
    let st: fs.Stats;
    try {
      st = fs.statSync(filePath);
    } catch (err) {
      this.usageDayCache.delete(filePath);
      if (opts?.strict) throw err;
      return { records: [], byId: new Map(), amendmentIds: new Set() };
    }
    const cached = this.usageDayCache.get(filePath);
    if (
      cached &&
      cached.size === st.size &&
      cached.mtimeMs === st.mtimeMs &&
      cached.ctimeMs === st.ctimeMs &&
      cached.ino === st.ino
    ) {
      return { records: cached.records, byId: cached.byId, amendmentIds: cached.amendmentIds };
    }

    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      this.usageDayCache.delete(filePath);
      if (opts?.strict) throw err;
      return { records: [], byId: new Map(), amendmentIds: new Set() };
    }

    const records: UsageRecord[] = [];
    const byId = new Map<string, UsageRecord>();
    const amendmentIds = new Set<string>();
    const lines = raw.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof parsed.amendmentForId === "string" && parsed.amendmentForId) {
        if (typeof parsed.amendmentId === "string" && parsed.amendmentId) {
          if (amendmentIds.has(parsed.amendmentId)) continue;
          amendmentIds.add(parsed.amendmentId);
        }
        const parent = byId.get(parsed.amendmentForId);
        if (parent) {
          Object.assign(parent, amendUsageDetail(parent, parsed));
        }
        continue;
      }
      if (typeof parsed.id === "string" && typeof parsed.ts === "string") {
        const rec = parsed as unknown as UsageRecord;
        if (byId.has(rec.id)) continue;
        records.push(rec);
        byId.set(rec.id, rec);
      }
    }

    // P2-R7-01: Maintain chronological `ts` order even when recovered records were appended after later records!
    let outOfOrder = false;
    for (let i = 1; i < records.length; i += 1) {
      if (records[i - 1]!.ts > records[i]!.ts) {
        outOfOrder = true;
        break;
      }
    }
    if (outOfOrder) {
      records.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
    }

    const MAX_USAGE_DAY_CACHE = 90;
    if (!this.usageDayCache.has(filePath) && this.usageDayCache.size >= MAX_USAGE_DAY_CACHE) {
      const incomingName = path.basename(filePath);
      let oldestKey: string | undefined;
      let oldestName: string | undefined;
      for (const k of this.usageDayCache.keys()) {
        const name = path.basename(k);
        if (oldestName === undefined || name < oldestName) {
          oldestName = name;
          oldestKey = k;
        }
      }
      if (oldestName !== undefined && incomingName <= oldestName) {
        // P2-R2-05 + P1-R6-02: Cold historical day older than the 90-day hot cache -> return full parsed state without thrashing cache!
        return { records, byId, amendmentIds };
      }
      if (oldestKey !== undefined) {
        this.usageDayCache.delete(oldestKey);
      }
    }
    this.usageDayCache.set(filePath, {
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      ino: st.ino,
      records,
      byId,
      amendmentIds,
    });
    return { records, byId, amendmentIds };
  }

  private readMergedUsageDayFile(filePath: string, opts?: { strict?: boolean }): UsageRecord[] {
    return this.readMergedUsageDayFileDetailed(filePath, opts).records;
  }

  private publishedDay(day: string) {
    const file = path.join(this.logsDir, `usage-${day}.jsonl`);
    const disk = this.readMergedUsageDayFileDetailed(file);
    return publishedUsageDay(disk, this.pendingLedgerDeltas, this.ledger.commitSeq, day);
  }

  /**
   * P1-15 + P1-11 + P2-06: Reads complete merged usage records from disk `usage-YYYY-MM-DD.jsonl`
   * files covering `[startMs, endMs]` using the per-day merged cache (no 2,000-line / 2 MiB / 31-day truncation).
   */
  private readUsageRecordsInWindow(startMs: number, endMs: number): UsageRecord[] {
    if (!fs.existsSync(this.logsDir)) {
      return this.usageRecordsCache;
    }
    const days = new Set(
      fs
        .readdirSync(this.logsDir)
        .filter((f) => /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
        .map((f) => f.slice(6, 16)),
    );
    for (const delta of this.pendingLedgerDeltas) {
      if (delta.targetCommitSeq <= this.ledger.commitSeq && delta.usageRecord) days.add(delta.day);
    }
    if (!days.size) {
      return this.usageRecordsCache;
    }
    const startDayStr = Number.isFinite(startMs)
      ? new Date(startMs - 86_400_000).toISOString().slice(0, 10)
      : "0000-00-00";
    const endDayStr = Number.isFinite(endMs)
      ? new Date(endMs + 86_400_000).toISOString().slice(0, 10)
      : "9999-99-99";

    const records: UsageRecord[] = [];
    for (const dayPart of [...days].sort()) {
      if (dayPart < startDayStr || dayPart > endDayStr) continue;
      const dayRecords = this.publishedDay(dayPart).records;
      for (let i = 0; i < dayRecords.length; i += 1) {
        records.push(dayRecords[i]!);
      }
    }
    return records;
  }

  recordRpcLatency(input: Omit<RpcLatencyRecord, "id" | "ts" | "day">): RpcLatencyRecord | null {
    if (!this.config.switches.recordUsageMetrics) return null;
    const now = new Date();
    const ts = now.toISOString();
    const day = ts.slice(0, 10);
    const rpcTotalMs = Math.max(0, Math.round(input.rpcTotalMs || 0));
    const clientExecMs =
      input.clientExecMs !== null && Number.isFinite(input.clientExecMs)
        ? Math.max(0, Math.round(input.clientExecMs))
        : null;
    const transportMs =
      input.transportMs !== null && Number.isFinite(input.transportMs)
        ? Math.max(0, Math.round(input.transportMs))
        : clientExecMs !== null
          ? Math.max(0, rpcTotalMs - clientExecMs)
          : null;
    const rec: RpcLatencyRecord = {
      id: `rpc_${crypto.randomBytes(5).toString("hex")}`,
      ts,
      day,
      keyId: input.keyId,
      keyName: input.keyName,
      clientId: input.clientId,
      deviceName: input.deviceName,
      engine: input.engine,
      threadId: input.threadId,
      leaseId: input.leaseId,
      tool: input.tool,
      ok: Boolean(input.ok),
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
      rpcTotalMs,
      clientExecMs,
      transportMs,
      reqBytes: Math.max(0, Math.floor(input.reqBytes || 0)),
      resBytes: Math.max(0, Math.floor(input.resBytes || 0)),
    };
    const file = path.join(this.logsDir, `rpc-${day}.jsonl`);
    this.rpcDays.append(file, rec, appendJsonl);
    return rec;
  }

  recordSessionTurn(
    input: Omit<SessionTranscriptEntry, "id" | "ts" | "transcriptRecorded"> & {
      captureAllowed?: boolean;
    },
  ): SessionTranscriptEntry | null {
    const keepText =
      this.config.switches.recordConversationTranscripts && input.captureAllowed !== false;
    const keepMetrics = this.config.switches.recordUsageMetrics;
    if (!keepText && !keepMetrics) return null;

    const now = new Date();
    const ts = now.toISOString();
    const day = ts.slice(0, 10);
    const maxPrompt = 64 * 1024;
    const maxResp = 128 * 1024;
    const truncated =
      keepText &&
      (Boolean(input.truncated) ||
        input.promptPreview.length > maxPrompt ||
        input.responsePreview.length > maxResp);

    const entry: SessionTranscriptEntry = {
      ...(keepMetrics && input.usageRef ? { usageRef: { ...input.usageRef } } : {}),
      ...(input.timingQuality ? { timingQuality: input.timingQuality } : {}),
      id: `trn_${crypto.randomBytes(5).toString("hex")}`,
      ts,
      keyId: input.keyId,
      keyName: input.keyName,
      clientId: input.clientId,
      deviceName: input.deviceName,
      clientIp: normalizeClientIp(input.clientIp),
      engine: input.engine,
      ...(input.accountId ? { accountId: input.accountId } : {}),
      model: input.model || "unknown",
      threadId: input.threadId,
      leaseId: input.leaseId,
      promptPreview: keepText
        ? input.promptPreview.slice(0, maxPrompt)
        : "[Transcript recording disabled]",
      responsePreview: keepText
        ? input.responsePreview.slice(0, maxResp)
        : "[Transcript recording disabled]",
      toolsUsed: input.toolsUsed.slice(0, 100),
      inputTokens: Math.max(0, Math.floor(input.inputTokens || 0)),
      outputTokens: Math.max(0, Math.floor(input.outputTokens || 0)),
      cachedTokens: Math.max(0, Math.floor(input.cachedTokens || 0)),
      ...(input.cacheWriteTokens !== undefined &&
      Number.isFinite(input.cacheWriteTokens) &&
      input.cacheWriteTokens > 0
        ? { cacheWriteTokens: Math.floor(input.cacheWriteTokens) }
        : {}),
      ...(input.cacheWrite1hTokens !== undefined &&
      Number.isFinite(input.cacheWrite1hTokens) &&
      input.cacheWrite1hTokens > 0
        ? { cacheWrite1hTokens: Math.floor(input.cacheWrite1hTokens) }
        : {}),
      totalTokens: Math.max(0, Math.floor(input.totalTokens || 0)),
      ...(input.contextTokens !== undefined &&
      Number.isFinite(input.contextTokens) &&
      input.contextTokens > 0
        ? { contextTokens: Math.floor(input.contextTokens) }
        : {}),
      durationMs: Math.max(0, Math.floor(input.durationMs || 0)),
      ...(input.toolRpcCount && input.toolRpcCount > 0
        ? {
            toolRpcCount: Math.floor(input.toolRpcCount),
            toolRpcWallMs: Math.max(0, Math.floor(input.toolRpcWallMs || 0)),
            toolClientExecMs: Math.max(0, Math.floor(input.toolClientExecMs || 0)),
            toolTransportMs: Math.max(0, Math.floor(input.toolTransportMs || 0)),
          }
        : {}),
      status: input.status,
      transcriptRecorded: keepText,
      ...(truncated ? { truncated: true } : {}),
    };

    // P0-06: Daily rotated sessions-YYYY-MM-DD.jsonl (pruned automatically by retentionDays!)
    appendJsonl(path.join(this.logsDir, `sessions-${day}.jsonl`), entry);
    this.pushSessionToCache(entry);
    return entry;
  }

  private readonly auditDedupWindow = new Map<
    string,
    { lastRecordedMs: number; suppressed: number }
  >();

  recordAudit(
    category: AuditLogEntry["category"],
    action: string,
    severity: AuditLogEntry["severity"],
    actor: string,
    clientIp: string,
    detail: string,
  ): void {
    if (!this.config.switches.recordAuditLogs) return;
    const normIp = normalizeClientIp(clientIp);
    let effectiveDetail = redactSecrets(detail).slice(0, 1000);
    // Coalesce repetitive egress infrastructure error storms (5-min window) without ever weakening enforcement
    if (category === "egress" && severity === "error") {
      const dedupKey = `${action}|${normIp}|${effectiveDetail.slice(0, 160)}`;
      const nowMs = Date.now();
      const prev = this.auditDedupWindow.get(dedupKey);
      if (prev && nowMs - prev.lastRecordedMs < 5 * 60_000) {
        prev.suppressed += 1;
        return;
      }
      if (prev && prev.suppressed > 0) {
        effectiveDetail = `${effectiveDetail} (+${prev.suppressed} repeated in last 5m)`.slice(
          0,
          1000,
        );
      }
      if (this.auditDedupWindow.size > 256) this.auditDedupWindow.clear();
      this.auditDedupWindow.set(dedupKey, { lastRecordedMs: nowMs, suppressed: 0 });
    }
    const ts = new Date().toISOString();
    const day = ts.slice(0, 10);
    const entry: AuditLogEntry = {
      id: `aud_${crypto.randomBytes(5).toString("hex")}`,
      ts,
      category,
      action,
      severity,
      actor,
      clientIp: normIp,
      detail: effectiveDetail,
    };
    appendJsonl(path.join(this.logsDir, `audit-${day}.jsonl`), entry);
    this.auditLogsCache.push(entry);
    if (this.auditLogsCache.length > 1000) {
      this.auditLogsCache.shift();
    }
  }

  /** Non-throwing audit helper so disk errors NEVER abort egress cleanup or auth paths (P1-09). */
  safeRecordAudit(
    category: AuditLogEntry["category"],
    action: string,
    severity: AuditLogEntry["severity"],
    actor: string,
    clientIp: string,
    detail: string,
  ): void {
    try {
      this.recordAudit(category, action, severity, actor, clientIp, detail);
    } catch {
      // swallow non-critical audit write failures
    }
  }

  getKeyQuotaTelemetry(keyId: string | null, activeKeySessions = 0) {
    rolloverLedgerIfNeeded(this.ledger);
    const gq = this.getGlobalQuota();
    const rec = keyId ? this.getApiKeyById(keyId) : undefined;
    const keyDayTokens = keyId ? (this.ledger.byKeyDay[keyId] ?? 0) : this.ledger.globalDayTokens;
    const keyMonthTokens = keyId
      ? (this.ledger.byKeyMonth[keyId] ?? 0)
      : this.ledger.globalMonthTokens;
    // P2-02: Read authoritative per-key day/month request counters directly from ledger (never truncated by tail cache!)
    const keyDayRequests = keyId
      ? (this.ledger.byKeyDayRequests?.[keyId] ?? 0)
      : this.ledger.globalDayRequests;
    const keyMonthRequests = keyId
      ? (this.ledger.byKeyMonthRequests?.[keyId] ?? 0)
      : this.ledger.globalMonthRequests;

    const win = resolveAnalyticsWindow(this.logsDir, { range: "24h" }, this.usageRecordsCache);
    const speed = keyUsageRates(this.readUsageRecordsInWindow(win.startMs, win.endMs), win, keyId);

    return {
      keyId: rec?.keyId ?? keyId ?? "legacy",
      keyName: rec?.name ?? "Legacy Device",
      enforceQuotas: this.config.switches.enforceQuotas,
      ...this.budget(keyId).telemetry,
      todayTokens: keyDayTokens,
      todayRequests: keyDayRequests,
      monthTokens: keyMonthTokens,
      monthRequests: keyMonthRequests,
      dailyTokenLimit: rec?.dailyTokenLimit ?? 0,
      monthlyTokenLimit: rec?.monthlyTokenLimit ?? 0,
      maxConcurrentSessions: rec?.maxConcurrentSessions ?? 0,
      activeSessions: activeKeySessions,
      globalTodayTokens: this.ledger.globalDayTokens,
      globalMonthTokens: this.ledger.globalMonthTokens,
      globalDailyTokenLimit: gq.dailyTokenLimit,
      globalMonthlyTokenLimit: gq.monthlyTokenLimit,
      ...speed,
    };
  }

  getUsageAnalytics(rangeInput: number | UsageTimeRangeQuery = 14) {
    rolloverLedgerIfNeeded(this.ledger);
    const win = resolveAnalyticsWindow(this.logsDir, rangeInput, this.usageRecordsCache);
    const interval = readInterval(win, this.ledger);
    const rows = this.readUsageRecordsInWindow(interval.startMs, interval.endMs);
    return {
      ...buildUsageAnalytics(win, this.ledger, this.getGlobalQuota(), rows),
      rpcLatency: this.readRpcWindow(win, rows),
    };
  }

  getRpcLatencyAnalytics(rangeInput: number | UsageTimeRangeQuery = 14) {
    const win = resolveAnalyticsWindow(this.logsDir, rangeInput, this.usageRecordsCache);
    return this.readRpcWindow(win, this.readUsageRecordsInWindow(win.startMs, win.endMs));
  }

  private readRpcWindow(win: ReturnType<typeof resolveAnalyticsWindow>, records: UsageRecord[]) {
    return this.rpcDays.read(this.logsDir, win, records, (file, visit) =>
      this.scanJsonlFileLines<RpcLatencyRecord>(file, visit),
    );
  }

  queryUsageRecords(filter?: UsageFilter & { page?: number; pageSize?: number }) {
    const win = this.resolveExportWindow(filter);
    const records = this.readUsageRecordsInWindow(win.startMs, win.endMs);
    const filtered = filterUsage(records, win, filter).reverse();
    const pageSize = Math.max(10, Math.min(5000, filter?.pageSize ?? 25));
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.max(1, Math.min(totalPages, filter?.page ?? 1));
    const start = (page - 1) * pageSize;
    return {
      items: filtered.slice(start, start + pageSize).map(pricedUsage),
      total,
      page,
      pageSize,
      totalPages,
    };
  }

  /**
   * Full disk-backed usage export across ALL daily `usage-YYYY-MM-DD.jsonl` files in the selected window
   * (no 5,000-row pagination truncation; supports full `model` filter!).
   */
  private resolveExportWindow(filter?: UsageTimeRangeQuery): {
    startMs: number;
    endMs: number;
    unboundedStart: boolean;
  } {
    const rawRange = (filter?.range ?? "").trim().toLowerCase();
    if (rawRange === "all") {
      const hasFrom = typeof filter?.from === "number" && Number.isFinite(filter.from);
      const hasTo = typeof filter?.to === "number" && Number.isFinite(filter.to);
      const startMs = hasFrom ? filter!.from! : 0;
      const endMs = hasTo ? filter!.to! : Number.POSITIVE_INFINITY;
      return { startMs, endMs, unboundedStart: !hasFrom };
    }
    const win = resolveAnalyticsWindow(
      this.logsDir,
      { ...filter, days: filter?.days ?? 30 },
      this.usageRecordsCache,
    );
    return { startMs: win.startMs, endMs: win.endMs, unboundedStart: false };
  }

  /** Capture one immutable view across every matching UTC day before yielding to a writer. */
  async streamUsageRecordsForExport(
    filter: (UsageFilter & { maxRows?: number; isAborted?: () => boolean }) | undefined,
    onRecord: (rec: ReturnType<typeof pricedUsage>) => Promise<void> | void,
  ): Promise<{ exported: number; truncated: boolean }> {
    if (filter?.isAborted?.()) return { exported: 0, truncated: false };
    const win = this.resolveExportWindow(filter);
    const limit = filter?.maxRows && filter.maxRows > 0 ? Math.floor(filter.maxRows) : Infinity;
    const rows = filterUsage(this.readUsageRecordsInWindow(win.startMs, win.endMs), win, filter);
    // Published rows are copy-on-write. Clone nested metadata only as each row is emitted.
    const snapshot = rows.slice(0, limit);
    let exported = 0;
    for (const row of snapshot) {
      if (filter?.isAborted?.()) break;
      await onRecord(pricedUsage(row));
      exported++;
    }
    return { exported, truncated: rows.length > limit };
  }

  exportUsageRecordsAll(filter?: UsageFilter & { maxRows?: number }) {
    const win = this.resolveExportWindow(filter);
    const rows = filterUsage(this.readUsageRecordsInWindow(win.startMs, win.endMs), win, filter);
    const maxRows = Math.max(1000, Math.min(100_000, filter?.maxRows ?? 100_000));
    return {
      items: rows.reverse().slice(0, maxRows).map(pricedUsage),
      total: rows.length,
      truncated: rows.length > maxRows,
    };
  }

  exportHistory(window: { startMs: number; endMs: number }) {
    const sessions = exportHistoryWindow<SessionTranscriptEntry>(
      this.logsDir,
      "sessions",
      window,
      (file, visit) => this.scanJsonlFileLines(file, visit),
    );
    const audit = exportHistoryWindow<AuditLogEntry>(this.logsDir, "audit", window, (file, visit) =>
      this.scanJsonlFileLines(file, visit),
    );
    return {
      sessions: sessions.rows.map((row) => this.sessionView(row)),
      auditLogs: audit.rows,
      historyCounts: {
        sessions: sessions.count,
        auditLogs: audit.count,
        sessionsTruncated: sessions.truncated,
        auditLogsTruncated: audit.truncated,
      },
    };
  }

  private sessionView(row: SessionTranscriptEntry): SessionTranscriptEntry {
    const ref = row.usageRef;
    if (!ref || !/^\d{4}-\d{2}-\d{2}$/.test(ref.day)) return sessionMetrics(row);
    const usage = this.publishedDay(ref.day).byId.get(ref.id);
    return sessionMetrics(row, usage);
  }

  querySessionHistory(filter?: {
    keyId?: string;
    engine?: string;
    status?: string;
    q?: string;
    page?: number;
    pageSize?: number;
    summarize?: boolean;
  }) {
    const needle = (filter?.q ?? "").trim().toLowerCase();
    const filtered: SessionTranscriptEntry[] = [];
    for (let i = this.sessionRecordsCache.length - 1; i >= 0; i -= 1) {
      const s = this.sessionRecordsCache[i]!;
      if (filter?.keyId && s.keyId !== filter.keyId) continue;
      if (filter?.engine && s.engine !== filter.engine) continue;
      if (filter?.status && s.status !== filter.status) continue;
      if (needle) {
        if (
          !s.promptPreview.toLowerCase().includes(needle) &&
          !s.responsePreview.toLowerCase().includes(needle) &&
          !s.threadId.toLowerCase().includes(needle) &&
          !s.deviceName.toLowerCase().includes(needle) &&
          !s.clientIp.toLowerCase().includes(needle) &&
          !s.model.toLowerCase().includes(needle) &&
          !s.keyName.toLowerCase().includes(needle)
        ) {
          continue;
        }
      }
      filtered.push(s);
    }
    const pageSize = Math.max(10, Math.min(100, filter?.pageSize ?? 30));
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.max(1, Math.min(totalPages, filter?.page ?? 1));
    const start = (page - 1) * pageSize;
    const slice = filtered.slice(start, start + pageSize).map((entry) => this.sessionView(entry));
    const items = filter?.summarize
      ? slice.map((s) => ({
          ...s,
          isSummary: s.promptPreview.length > 4096 || s.responsePreview.length > 8192,
          promptPreview: s.promptPreview.slice(0, 4096),
          responsePreview: s.responsePreview.slice(0, 8192),
        }))
      : slice;
    return { items, total, page, pageSize, totalPages };
  }

  listSessionHistory(filter?: {
    keyId?: string;
    engine?: string;
    q?: string;
    limit?: number;
    summarize?: boolean;
  }): SessionTranscriptEntry[] {
    let items = this.sessionRecordsCache;
    if (filter?.keyId) items = items.filter((s) => s.keyId === filter.keyId);
    if (filter?.engine) items = items.filter((s) => s.engine === filter.engine);
    if (filter?.q && filter.q.trim()) {
      const needle = filter.q.trim().toLowerCase();
      items = items.filter(
        (s) =>
          s.promptPreview.toLowerCase().includes(needle) ||
          s.responsePreview.toLowerCase().includes(needle) ||
          s.threadId.toLowerCase().includes(needle) ||
          s.deviceName.toLowerCase().includes(needle) ||
          s.model.toLowerCase().includes(needle),
      );
    }
    const limit = Math.max(1, Math.min(200, filter?.limit ?? 100));
    const sliced = items
      .slice(-limit)
      .reverse()
      .map((entry) => this.sessionView(entry));
    if (!filter?.summarize) return sliced;
    return sliced.map((s) => ({
      ...s,
      isSummary: s.promptPreview.length > 4096 || s.responsePreview.length > 8192,
      promptPreview: s.promptPreview.slice(0, 4096),
      responsePreview: s.responsePreview.slice(0, 8192),
    }));
  }

  getSessionEntryById(id: string): SessionTranscriptEntry | null {
    if (!id || !/^trn_[A-Za-z0-9_-]+$/.test(id)) return null;
    for (let i = this.sessionRecordsCache.length - 1; i >= 0; i -= 1) {
      if (this.sessionRecordsCache[i]!.id === id)
        return this.sessionView(this.sessionRecordsCache[i]!);
    }
    // P1-R3-05: Bounded disk fallback across recent daily session logs when evicted from 16 MiB memory cache!
    if (!fs.existsSync(this.logsDir)) return null;
    const sessionFiles = fs
      .readdirSync(this.logsDir)
      .filter((f) => /^sessions-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort()
      .slice(-7)
      .reverse();
    for (const f of sessionFiles) {
      const items = readJsonlTailBounded<SessionTranscriptEntry>(
        path.join(this.logsDir, f),
        2000,
        MAX_TAIL_READ_BYTES,
      );
      for (let i = items.length - 1; i >= 0; i -= 1) {
        if (items[i]!.id === id) return this.sessionView(items[i]!);
      }
    }
    return null;
  }

  // ---------- Cloud Sync Snapshots (Full T3 Local DB Backup & Cross-Device Restore) ----------

  /**
   * P1-13: Standard keys use server-generated `key_<hex>`; legacy device buckets use SHA-256 digest
   * so arbitrary device IDs like `pc.a` vs `pc_a` NEVER collide!
   */
  private safeBucketDir(bucketKey: string): string {
    if (/^key_[a-f0-9]{10,}$/i.test(bucketKey)) {
      return path.join(this.syncDir, bucketKey);
    }
    const digest = crypto.createHash("sha256").update(bucketKey, "utf8").digest("hex").slice(0, 24);
    return path.join(this.syncDir, `bkt_${digest}`);
  }

  computeTotalSyncStorageBytes(): number {
    if (!fs.existsSync(this.syncDir)) return 0;
    let total = 0;
    for (const ent of fs.readdirSync(this.syncDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const dir = path.join(this.syncDir, ent.name);
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith(".tar.gz")) continue;
        try {
          total += fs.statSync(path.join(dir, f)).size;
        } catch {
          // ignore
        }
      }
    }
    return total;
  }

  /**
   * P1-R2-08: Streaming gzip verification discarding decompressed bytes on the fly (peak ~64 KiB RAM instead of 192 MiB!).
   */
  async verifyGzipFileStreamed(filePath: string): Promise<void> {
    const fd = fs.openSync(filePath, "r");
    try {
      const hdr = Buffer.alloc(10);
      const n = fs.readSync(fd, hdr, 0, 10, 0);
      if (n < 10 || hdr[0] !== 0x1f || hdr[1] !== 0x8b) {
        throw new Error("Snapshot payload must be a valid gzip archive");
      }
    } finally {
      fs.closeSync(fd);
    }
    let expanded = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        expanded += chunk.length;
        if (expanded > MAX_SYNC_UNCOMPRESSED_BYTES) {
          cb(
            new Error(
              "Invalid or oversized gzip snapshot payload (decompressed size limit exceeded)",
            ),
          );
          return;
        }
        cb(); // discard decompressed bytes immediately!
      },
    });
    const sink = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    try {
      await pipeline(fs.createReadStream(filePath), zlib.createGunzip(), limiter, sink);
    } catch (err) {
      throw new Error(
        `Invalid or oversized gzip snapshot payload: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * P1-R2-08 & P1-R2-07: Commits an already-streamed & gzip-verified temp file synchronously (ZERO 64 MiB Buffer read!).
   */
  commitSyncSnapshotFromFile(input: {
    keyId: string;
    keyName: string;
    clientId: string;
    deviceName: string;
    clientIp: string;
    tmpFilePath: string;
    sizeBytes: number;
    sha256: string;
    threadCount?: number;
    messageCount?: number;
    note?: string;
    kind?: "manual" | "auto";
    keepAutoCount?: number;
    maxSnapshotsPerKey?: number;
    maxGlobalBytes?: number;
  }): CloudSyncSnapshotMeta {
    if (!this.config.switches.enableCloudSync) {
      throw new Error(
        "CLOUD_SYNC_DISABLED: Remote cloud backup is disabled in Host Admin Settings",
      );
    }
    if (input.sizeBytes <= 0 || input.sizeBytes > MAX_SYNC_SNAPSHOT_BYTES) {
      throw new Error("Snapshot size must be between 1 byte and 64 MiB");
    }
    const globalCap = input.maxGlobalBytes ?? MAX_GLOBAL_SYNC_STORAGE_BYTES;
    const currentGlobalBytes = this.computeTotalSyncStorageBytes();
    if (currentGlobalBytes + input.sizeBytes > globalCap) {
      throw new Error(
        `SYNC_STORAGE_FULL: Global cloud sync storage limit (${Math.round(globalCap / (1024 * 1024))} MiB) exceeded; delete old snapshots first`,
      );
    }

    const bucketDir = this.safeBucketDir(input.keyId);
    fs.mkdirSync(bucketDir, { recursive: true, mode: 0o700 });
    this.snapshotSeq += 1;
    const snapshotId = `snap_${Date.now()}_${this.snapshotSeq}_${crypto.randomBytes(4).toString("hex")}`;
    const binPath = path.join(bucketDir, `${snapshotId}.tar.gz`);
    const metaPath = path.join(bucketDir, `${snapshotId}.json`);
    const snapKind: "manual" | "auto" = input.kind === "auto" ? "auto" : "manual";

    const meta: CloudSyncSnapshotMeta = {
      snapshotId,
      seq: this.snapshotSeq,
      keyId: input.keyId,
      keyName: input.keyName,
      clientId: input.clientId,
      deviceName: input.deviceName,
      createdAt: new Date().toISOString(),
      sizeBytes: input.sizeBytes,
      sha256: input.sha256,
      threadCount: Math.max(0, Math.floor(input.threadCount ?? 0)),
      messageCount: Math.max(0, Math.floor(input.messageCount ?? 0)),
      note: (input.note ?? "").trim().slice(0, 200),
      kind: snapKind,
    };

    try {
      fs.renameSync(input.tmpFilePath, binPath);
    } catch {
      fs.copyFileSync(input.tmpFilePath, binPath);
      fs.unlinkSync(input.tmpFilePath);
    }
    try {
      fs.chmodSync(binPath, 0o600);
    } catch {
      // ignore on Windows
    }
    try {
      writeFileAtomic(metaPath, JSON.stringify(meta, null, 2), 0o600);
    } catch (err) {
      try {
        if (fs.existsSync(binPath)) fs.unlinkSync(binPath);
      } catch {
        // ignore
      }
      throw err;
    }

    // P0-06: Auto uploads ONLY prune older `kind === "auto"` snapshots and NEVER delete manual snapshots!
    const existing = this.listSyncSnapshots(input.keyId);
    if (snapKind === "auto") {
      const keepAuto = Math.max(
        1,
        Math.min(30, input.keepAutoCount ?? input.maxSnapshotsPerKey ?? 10),
      );
      const autoSnaps = existing.filter((s) => s.kind === "auto");
      for (const stale of autoSnaps.slice(keepAuto)) {
        this.deleteSyncSnapshot(stale.keyId, stale.snapshotId, "system", "127.0.0.1");
      }
    } else {
      const maxKeep = Math.max(1, Math.min(30, input.maxSnapshotsPerKey ?? 10));
      const manualSnaps = existing.filter((s) => (s.kind ?? "manual") === "manual");
      for (const stale of manualSnaps.slice(maxKeep)) {
        this.deleteSyncSnapshot(stale.keyId, stale.snapshotId, "system", "127.0.0.1");
      }
    }

    this.safeRecordAudit(
      "session",
      "sync.snapshot_saved",
      "info",
      `${input.keyName}/${input.deviceName}`,
      input.clientIp,
      `Saved cloud snapshot ${snapshotId} (${Math.round(meta.sizeBytes / 1024)} KB, ${meta.threadCount} threads)`,
    );
    return meta;
  }

  resolveSyncSnapshotFile(
    keyId: string,
    snapshotId: string,
  ): { meta: CloudSyncSnapshotMeta; binPath: string; sizeBytes: number } | null {
    if (!/^snap_[A-Za-z0-9_-]+$/.test(snapshotId)) return null;
    const bucketDir = this.safeBucketDir(keyId);
    const metaPath = path.join(bucketDir, `${snapshotId}.json`);
    const binPath = path.join(bucketDir, `${snapshotId}.tar.gz`);
    if (!fs.existsSync(metaPath) || !fs.existsSync(binPath)) return null;
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as CloudSyncSnapshotMeta;
    // P1-R3-04: Verify ownership, exact snapshotId, file size, and gzip header magic BEFORE streaming!
    if (meta.keyId !== keyId || meta.snapshotId !== snapshotId) return null;
    const stat = fs.statSync(binPath);
    if (stat.size !== meta.sizeBytes || stat.size < 10) {
      throw new Error(
        `Snapshot integrity check failed (size mismatch: disk=${stat.size}, meta=${meta.sizeBytes}) for ${snapshotId}`,
      );
    }
    const header = Buffer.allocUnsafe(2);
    const fd = fs.openSync(binPath, "r");
    try {
      fs.readSync(fd, header, 0, 2, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (header[0] !== 0x1f || header[1] !== 0x8b) {
      throw new Error(`Snapshot integrity check failed (invalid gzip header) for ${snapshotId}`);
    }
    return { meta, binPath, sizeBytes: stat.size };
  }

  private verifyGzipPayloadBounded(payloadGzip: Buffer): void {
    if (payloadGzip.length < 10 || payloadGzip[0] !== 0x1f || payloadGzip[1] !== 0x8b) {
      throw new Error("Snapshot payload must be a valid gzip archive");
    }
    try {
      // Bounded gunzip verification prevents corrupted archives and gzip bombs from being stored (P1-14)
      zlib.gunzipSync(payloadGzip, { maxOutputLength: MAX_SYNC_UNCOMPRESSED_BYTES });
    } catch (err) {
      throw new Error(
        `Invalid or oversized gzip snapshot payload: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  saveSyncSnapshot(input: {
    keyId: string;
    keyName: string;
    clientId: string;
    deviceName: string;
    clientIp: string;
    payloadGzip: Buffer;
    threadCount?: number;
    messageCount?: number;
    note?: string;
    kind?: "manual" | "auto";
    keepAutoCount?: number;
    maxSnapshotsPerKey?: number;
    maxGlobalBytes?: number;
  }): CloudSyncSnapshotMeta {
    if (!this.config.switches.enableCloudSync) {
      throw new Error(
        "CLOUD_SYNC_DISABLED: Remote cloud backup is disabled in Host Admin Settings",
      );
    }
    if (input.payloadGzip.length === 0 || input.payloadGzip.length > MAX_SYNC_SNAPSHOT_BYTES) {
      throw new Error("Snapshot size must be between 1 byte and 64 MiB");
    }
    this.verifyGzipPayloadBounded(input.payloadGzip);

    const globalCap = input.maxGlobalBytes ?? MAX_GLOBAL_SYNC_STORAGE_BYTES;
    const currentGlobalBytes = this.computeTotalSyncStorageBytes();
    if (currentGlobalBytes + input.payloadGzip.length > globalCap) {
      throw new Error(
        `SYNC_STORAGE_FULL: Global cloud sync storage limit (${Math.round(globalCap / (1024 * 1024))} MiB) exceeded; delete old snapshots first`,
      );
    }

    const bucketDir = this.safeBucketDir(input.keyId);
    fs.mkdirSync(bucketDir, { recursive: true, mode: 0o700 });
    this.snapshotSeq += 1;
    const snapshotId = `snap_${Date.now()}_${this.snapshotSeq}_${crypto.randomBytes(4).toString("hex")}`;
    const sha256 = crypto.createHash("sha256").update(input.payloadGzip).digest("hex");
    const binPath = path.join(bucketDir, `${snapshotId}.tar.gz`);
    const metaPath = path.join(bucketDir, `${snapshotId}.json`);
    const snapKind: "manual" | "auto" = input.kind === "auto" ? "auto" : "manual";

    const meta: CloudSyncSnapshotMeta = {
      snapshotId,
      seq: this.snapshotSeq,
      keyId: input.keyId,
      keyName: input.keyName,
      clientId: input.clientId,
      deviceName: input.deviceName,
      createdAt: new Date().toISOString(),
      sizeBytes: input.payloadGzip.length,
      sha256,
      threadCount: Math.max(0, Math.floor(input.threadCount ?? 0)),
      messageCount: Math.max(0, Math.floor(input.messageCount ?? 0)),
      note: (input.note ?? "").trim().slice(0, 200),
      kind: snapKind,
    };

    // P1-14: Write binary atomically, then metadata as commit marker; clean up binary if metadata fails!
    writeFileAtomic(binPath, input.payloadGzip, 0o600);
    try {
      writeFileAtomic(metaPath, JSON.stringify(meta, null, 2), 0o600);
    } catch (err) {
      try {
        if (fs.existsSync(binPath)) fs.unlinkSync(binPath);
      } catch {
        // ignore
      }
      throw err;
    }

    // P0-06: Separate rolling retention for auto vs manual so auto backups NEVER delete manual snapshots!
    const existing = this.listSyncSnapshots(input.keyId);
    if (snapKind === "auto") {
      const keepAuto = Math.max(
        1,
        Math.min(30, input.keepAutoCount ?? input.maxSnapshotsPerKey ?? 10),
      );
      const autoSnaps = existing.filter((s) => s.kind === "auto");
      for (const stale of autoSnaps.slice(keepAuto)) {
        this.deleteSyncSnapshot(stale.keyId, stale.snapshotId, "system", "127.0.0.1");
      }
    } else {
      const maxKeep = Math.max(1, Math.min(30, input.maxSnapshotsPerKey ?? 10));
      const manualSnaps = existing.filter((s) => (s.kind ?? "manual") === "manual");
      for (const stale of manualSnaps.slice(maxKeep)) {
        this.deleteSyncSnapshot(stale.keyId, stale.snapshotId, "system", "127.0.0.1");
      }
    }

    this.safeRecordAudit(
      "session",
      "sync.snapshot_saved",
      "info",
      `${input.keyName}/${input.deviceName}`,
      input.clientIp,
      `Saved cloud snapshot ${snapshotId} (${Math.round(meta.sizeBytes / 1024)} KB, ${meta.threadCount} threads)`,
    );
    return meta;
  }

  listSyncSnapshots(keyId?: string): CloudSyncSnapshotMeta[] {
    if (!fs.existsSync(this.syncDir)) return [];
    const buckets = keyId
      ? [this.safeBucketDir(keyId)]
      : fs
          .readdirSync(this.syncDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => path.join(this.syncDir, d.name));
    const out: CloudSyncSnapshotMeta[] = [];
    for (const dir of buckets) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(
            fs.readFileSync(path.join(dir, name), "utf8"),
          ) as CloudSyncSnapshotMeta;
          if (!parsed?.snapshotId || !parsed?.sha256) continue;
          if (keyId && parsed.keyId !== keyId) continue;
          out.push(parsed);
        } catch {
          // skip corrupt metadata
        }
      }
    }
    return out.sort((a, b) => {
      const cmp = b.createdAt.localeCompare(a.createdAt);
      if (cmp !== 0) return cmp;
      return (b.seq ?? 0) - (a.seq ?? 0) || b.snapshotId.localeCompare(a.snapshotId);
    });
  }

  readSyncSnapshot(
    keyId: string,
    snapshotId: string,
  ): { meta: CloudSyncSnapshotMeta; payloadGzip: Buffer } | null {
    if (!/^snap_[A-Za-z0-9_-]+$/.test(snapshotId)) return null;
    const bucketDir = this.safeBucketDir(keyId);
    const metaPath = path.join(bucketDir, `${snapshotId}.json`);
    const binPath = path.join(bucketDir, `${snapshotId}.tar.gz`);
    if (!fs.existsSync(metaPath) || !fs.existsSync(binPath)) return null;
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as CloudSyncSnapshotMeta;
    // P1-13: Strict ownership check against metadata
    if (meta.keyId !== keyId) return null;
    const payloadGzip = fs.readFileSync(binPath);
    const actualSha = crypto.createHash("sha256").update(payloadGzip).digest("hex");
    if (actualSha !== meta.sha256) {
      throw new Error(`Snapshot integrity check failed (SHA-256 mismatch) for ${snapshotId}`);
    }
    return { meta, payloadGzip };
  }

  deleteSyncSnapshot(
    keyId: string,
    snapshotId: string,
    actor = "admin",
    actorIp = "127.0.0.1",
  ): boolean {
    if (!/^snap_[A-Za-z0-9_-]+$/.test(snapshotId)) return false;
    const bucketDir = this.safeBucketDir(keyId);
    const metaPath = path.join(bucketDir, `${snapshotId}.json`);
    const binPath = path.join(bucketDir, `${snapshotId}.tar.gz`);
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as CloudSyncSnapshotMeta;
        if (meta.keyId && meta.keyId !== keyId) return false;
      } catch {
        // allow deleting corrupt metadata inside own bucket
      }
    }
    let existed = false;
    const failures: string[] = [];
    for (const p of [metaPath, binPath]) {
      if (fs.existsSync(p)) {
        existed = true;
        try {
          fs.unlinkSync(p);
        } catch (err) {
          failures.push(`${path.basename(p)}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    // P1-R3-05: Never report clean deletion when only one of (.json, .tar.gz) succeeded!
    if (failures.length > 0) {
      throw new Error(
        `Partial snapshot deletion failure for ${snapshotId}: ${failures.join("; ")}`,
      );
    }
    if (existed && actor !== "system") {
      this.safeRecordAudit(
        "session",
        "sync.snapshot_deleted",
        "warn",
        actor,
        actorIp,
        `Deleted cloud snapshot ${snapshotId}`,
      );
    }
    return existed;
  }

  listAuditLogs(filter?: {
    category?: string;
    severity?: string;
    limit?: number;
  }): AuditLogEntry[] {
    let items = this.auditLogsCache;
    if (filter?.category) items = items.filter((a) => a.category === filter.category);
    if (filter?.severity) items = items.filter((a) => a.severity === filter.severity);
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 200));
    return items.slice(-limit).reverse();
  }

  queryAuditLogs(filter?: {
    category?: string;
    severity?: string;
    ip?: string;
    q?: string;
    page?: number;
    pageSize?: number;
  }) {
    const countsBySeverity = { info: 0, warn: 0, error: 0 };
    const categorySet = new Set<string>();
    const needle = (filter?.q ?? "").trim().toLowerCase();
    const ipFilter = (filter?.ip ?? "").trim().toLowerCase();
    const matched: AuditLogEntry[] = [];

    for (let i = this.auditLogsCache.length - 1; i >= 0; i -= 1) {
      const a = this.auditLogsCache[i]!;
      categorySet.add(a.category);
      if (a.severity === "error") countsBySeverity.error += 1;
      else if (a.severity === "warn") countsBySeverity.warn += 1;
      else countsBySeverity.info += 1;

      if (filter?.category && a.category !== filter.category) continue;
      if (filter?.severity && a.severity !== filter.severity) continue;
      if (ipFilter && !a.clientIp.toLowerCase().includes(ipFilter)) continue;
      if (needle) {
        const hay =
          `${a.category} ${a.action} ${a.severity} ${a.actor} ${a.clientIp} ${a.detail}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      matched.push(a);
    }

    const pageSize = Math.max(10, Math.min(200, filter?.pageSize ?? 50));
    const total = matched.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.max(1, Math.min(totalPages, filter?.page ?? 1));
    const start = (page - 1) * pageSize;
    return {
      items: matched.slice(start, start + pageSize),
      total,
      page,
      pageSize,
      totalPages,
      countsBySeverity,
      categories: [...categorySet].sort(),
    };
  }

  queryObservedIps(filter?: {
    q?: string;
    status?: "all" | "failures";
    page?: number;
    pageSize?: number;
  }) {
    const all = this.listObservedIps();
    const needle = (filter?.q ?? "").trim().toLowerCase();
    const matched = all.filter((o) => {
      if (filter?.status === "failures" && o.authFailures <= 0) return false;
      if (needle) {
        const hay = `${o.ip} ${o.lastKeyName ?? ""} ${o.lastDeviceName ?? ""}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
    const pageSize = Math.max(10, Math.min(100, filter?.pageSize ?? 20));
    const total = matched.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.max(1, Math.min(totalPages, filter?.page ?? 1));
    const start = (page - 1) * pageSize;
    return {
      items: matched.slice(start, start + pageSize),
      total,
      page,
      pageSize,
      totalPages,
    };
  }

  countRecentAuditErrors(windowMs = 24 * 60 * 60_000): number {
    const b = this.countRecentAuditBreakdown(windowMs);
    return b.securityEvents + b.infraErrors;
  }

  /**
   * Separates genuine security/access-control alerts (`auth`, `ip`, `quota` warn/error)
   * from operational/egress/engine errors so proxy hiccups don't masquerade as security attacks.
   */
  countRecentAuditBreakdown(windowMs = 24 * 60 * 60_000): {
    securityEvents: number;
    egressErrors: number;
    engineErrors: number;
    infraErrors: number;
  } {
    const cutoff = Date.now() - windowMs;
    let securityEvents = 0;
    let egressErrors = 0;
    let engineErrors = 0;
    let infraErrors = 0;
    for (let i = this.auditLogsCache.length - 1; i >= 0; i -= 1) {
      const a = this.auditLogsCache[i]!;
      const ms = Date.parse(a.ts);
      if (Number.isFinite(ms) && ms < cutoff) break;
      if (
        (a.category === "auth" || a.category === "ip" || a.category === "quota") &&
        (a.severity === "warn" || a.severity === "error")
      ) {
        securityEvents += 1;
      } else if (a.severity === "error") {
        infraErrors += 1;
        if (a.category === "egress") egressErrors += 1;
        else if (a.category === "engine") engineErrors += 1;
      }
    }
    return { securityEvents, egressErrors, engineErrors, infraErrors };
  }

  /**
   * P0-02: Clears historical JSONL & display caches while PRESERVING current billing period QuotaLedger!
   */
  clearRecords(
    scope: "usage" | "sessions" | "audit" | "all",
    actorIp = "127.0.0.1",
  ): { removedFiles: number; failedFiles: number; error?: "USAGE_SYNC_PENDING" } {
    if ((scope === "usage" || scope === "all") && !this.flushPendingLedgerDeltas()) {
      return { removedFiles: 0, failedFiles: 1, error: "USAGE_SYNC_PENDING" };
    }
    const files = fs.existsSync(this.logsDir) ? fs.readdirSync(this.logsDir) : [];
    let removedFiles = 0;
    let failedFiles = 0;
    for (const f of files) {
      const matchUsage =
        (scope === "usage" || scope === "all") && (f.startsWith("usage-") || f.startsWith("rpc-"));
      const matchSessions =
        (scope === "sessions" || scope === "all") &&
        (f === "sessions.jsonl" || f.startsWith("sessions-"));
      const matchAudit = (scope === "audit" || scope === "all") && f.startsWith("audit-");
      if (matchUsage || matchSessions || matchAudit) {
        try {
          fs.unlinkSync(path.join(this.logsDir, f));
          removedFiles += 1;
        } catch {
          failedFiles += 1;
        }
      }
    }
    if (scope === "usage" || scope === "all") {
      this.usageRecordsCache = [];
      this.usageDayCache.clear();
      this.rpcDays.clear();
    }
    if (scope === "sessions" || scope === "all") {
      this.sessionRecordsCache = [];
      this.sessionCacheBytes = 0;
    }
    if (scope === "audit" || scope === "all") {
      this.auditLogsCache = [];
      this.auditDedupWindow.clear();
    }
    this.safeRecordAudit(
      "admin",
      "records.cleared",
      failedFiles > 0 ? "error" : "warn",
      "admin",
      normalizeClientIp(actorIp),
      `Cleared persisted records (${scope}): removed=${removedFiles}, failed=${failedFiles}; active quota ledger preserved`,
    );
    return { removedFiles, failedFiles };
  }

  // ---------- Team Shared Skills & Shared HTTP/SSE MCP Catalog ----------

  private static readonly SHARED_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
  private static readonly SHARED_MCP_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

  private toPublicSharedMcpView(rec: SharedMcpServerRecord): PublicSharedMcpView {
    const headersMasked: Record<string, string> = {};
    for (const k of Object.keys(rec.headers ?? {})) {
      headersMasked[k] = "***";
    }
    return {
      id: rec.id,
      slug: rec.slug,
      name: rec.name,
      url: rec.url,
      headerKeys: Object.keys(rec.headers ?? {}),
      headersMasked,
      enabled: rec.enabled,
      engines: [...rec.engines],
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    };
  }

  listSharedSkills(): SharedSkillRecord[] {
    return (this.config.sharedSkills ?? []).map((s) => ({ ...s, engines: [...s.engines] }));
  }

  upsertSharedSkill(
    input: {
      id?: string;
      slug: string;
      name: string;
      description?: string;
      content: string;
      enabled?: boolean;
      engines?: AgentEngineKind[];
    },
    actorIp = "127.0.0.1",
  ): SharedSkillRecord {
    const slug = String(input.slug ?? "")
      .trim()
      .toLowerCase();
    if (!AdminStore.SHARED_SLUG_RE.test(slug)) {
      throw new Error("Skill slug must match /^[a-z0-9][a-z0-9_-]{0,47}$/");
    }
    const name = String(input.name ?? "")
      .trim()
      .slice(0, 80);
    if (!name) throw new Error("Skill name is required");
    const description = String(input.description ?? "")
      .trim()
      .slice(0, 300);
    const content = String(input.content ?? "");
    if (!content.trim()) throw new Error("Skill SKILL.md content is required");
    if (Buffer.byteLength(content, "utf8") > 256 * 1024) {
      throw new Error("Skill content exceeds 256 KiB limit");
    }
    const engines =
      input.engines !== undefined
        ? validateAllowedEnginesStrict(input.engines)!
        : (["codex", "claude", "agy"] as AgentEngineKind[]);
    const list = [...(this.config.sharedSkills ?? [])];
    const existingIdx = input.id ? list.findIndex((s) => s.id === input.id) : -1;
    if (input.id && existingIdx < 0) {
      throw new Error(`SHARED_SKILL_NOT_FOUND: Shared skill not found: ${input.id}`);
    }
    const dupSlug = list.find((s, i) => s.slug === slug && i !== existingIdx);
    if (dupSlug) throw new Error(`Shared skill slug "${slug}" already exists`);
    if (existingIdx < 0 && list.length >= 64) {
      throw new Error("Maximum 64 shared skills allowed");
    }
    const now = new Date().toISOString();
    const record: SharedSkillRecord =
      existingIdx >= 0
        ? {
            ...list[existingIdx]!,
            slug,
            name,
            description,
            content,
            enabled:
              input.enabled !== undefined ? Boolean(input.enabled) : list[existingIdx]!.enabled,
            engines,
            updatedAt: now,
          }
        : {
            id: `sk_${crypto.randomBytes(6).toString("hex")}`,
            slug,
            name,
            description,
            content,
            enabled: input.enabled !== false,
            engines,
            createdAt: now,
            updatedAt: now,
          };
    if (existingIdx >= 0) list[existingIdx] = record;
    else list.push(record);
    const nextConfig: AdminConfigFile = { ...this.config, sharedSkills: list };
    this.saveConfig(nextConfig);
    this.config = nextConfig;
    this.safeRecordAudit(
      "admin",
      existingIdx >= 0 ? "catalog.skill_updated" : "catalog.skill_created",
      "info",
      "admin",
      normalizeClientIp(actorIp),
      `Shared skill "${record.slug}" (${record.enabled ? "enabled" : "disabled"})`,
    );
    return { ...record, engines: [...record.engines] };
  }

  /** P1-04: Atomic partial update by ID; reads latest state synchronously and returns null (404) if deleted. */
  patchSharedSkill(
    id: string,
    patch: {
      slug?: string;
      name?: string;
      description?: string;
      content?: string;
      enabled?: boolean;
      engines?: AgentEngineKind[];
    },
    actorIp = "127.0.0.1",
  ): SharedSkillRecord | null {
    const existing = (this.config.sharedSkills ?? []).find((s) => s.id === id);
    if (!existing) return null;
    return this.upsertSharedSkill(
      {
        id,
        slug: patch.slug !== undefined ? patch.slug : existing.slug,
        name: patch.name !== undefined ? patch.name : existing.name,
        description: patch.description !== undefined ? patch.description : existing.description,
        content: patch.content !== undefined ? patch.content : existing.content,
        enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled,
        engines: patch.engines !== undefined ? patch.engines : existing.engines,
      },
      actorIp,
    );
  }

  deleteSharedSkill(id: string, actorIp = "127.0.0.1"): boolean {
    const list = this.config.sharedSkills ?? [];
    const target = list.find((s) => s.id === id);
    if (!target) return false;
    const nextList = list.filter((s) => s.id !== id);
    const nextConfig: AdminConfigFile = { ...this.config, sharedSkills: nextList };
    this.saveConfig(nextConfig);
    this.config = nextConfig;
    this.safeRecordAudit(
      "admin",
      "catalog.skill_deleted",
      "warn",
      "admin",
      normalizeClientIp(actorIp),
      `Deleted shared skill "${target.slug}"`,
    );
    return true;
  }

  listSharedMcpsPublic(): PublicSharedMcpView[] {
    return (this.config.sharedMcps ?? []).map((m) => this.toPublicSharedMcpView(m));
  }

  listSharedMcpsInternal(): SharedMcpServerRecord[] {
    return (this.config.sharedMcps ?? []).map((m) => ({
      ...m,
      headers: { ...(m.headers ?? {}) },
      engines: [...m.engines],
    }));
  }

  upsertSharedMcp(
    input: {
      id?: string;
      slug: string;
      name: string;
      url: string;
      headers?: Record<string, string>;
      enabled?: boolean;
      engines?: AgentEngineKind[];
    },
    actorIp = "127.0.0.1",
  ): PublicSharedMcpView {
    const slug = String(input.slug ?? "")
      .trim()
      .toLowerCase();
    if (!AdminStore.SHARED_MCP_SLUG_RE.test(slug)) {
      throw new Error("Shared MCP slug must match /^[a-z0-9][a-z0-9_-]{0,31}$/");
    }
    const name = String(input.name ?? "")
      .trim()
      .slice(0, 80);
    if (!name) throw new Error("Shared MCP name is required");
    const rawUrl = String(input.url ?? "").trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid Shared MCP URL: "${rawUrl}"`);
    }
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      throw new Error("Shared MCP URL must use http:// or https://");
    }
    if (parsedUrl.username || parsedUrl.password) {
      throw new Error("Shared MCP URL must not embed credentials; pass secrets via headers");
    }
    const engines =
      input.engines !== undefined
        ? validateAllowedEnginesStrict(input.engines)!
        : (["codex", "claude", "agy"] as AgentEngineKind[]);

    const list = [...(this.config.sharedMcps ?? [])];
    const existingIdx = input.id ? list.findIndex((m) => m.id === input.id) : -1;
    if (input.id && existingIdx < 0) {
      throw new Error(`SHARED_MCP_NOT_FOUND: Shared MCP not found: ${input.id}`);
    }
    const dupSlug = list.find((m, i) => m.slug === slug && i !== existingIdx);
    if (dupSlug) throw new Error(`Shared MCP slug "${slug}" already exists`);
    if (existingIdx < 0 && list.length >= 32) {
      throw new Error("Maximum 32 shared MCP servers allowed");
    }

    const prevRecord = existingIdx >= 0 ? list[existingIdx]! : undefined;
    const prevHeaders = prevRecord?.headers ?? {};
    const prevHeadersByLower = new Map<string, string>();
    for (const [pk, pv] of Object.entries(prevHeaders)) {
      prevHeadersByLower.set(pk.toLowerCase(), pv);
    }
    const urlOriginChanged =
      prevRecord !== undefined && new URL(prevRecord.url).origin !== parsedUrl.origin;

    const nextHeaders: Record<string, string> = {};
    if (input.headers !== undefined) {
      if (!input.headers || typeof input.headers !== "object" || Array.isArray(input.headers)) {
        throw new Error("headers must be a key-value object");
      }
      const entries = Object.entries(input.headers);
      if (entries.length > 16) throw new Error("Maximum 16 headers per shared MCP server");
      const seenLower = new Set<string>();
      for (const [k, v] of entries) {
        const cleanKey = k.trim();
        if (!cleanKey || /[^A-Za-z0-9!#$%&'*+.^_`|~-]/.test(cleanKey) || cleanKey.length > 128) {
          throw new Error(`Invalid header name: "${k}"`);
        }
        const lk = cleanKey.toLowerCase();
        if (seenLower.has(lk)) {
          throw new Error(`Duplicate header name (case-insensitive): "${cleanKey}"`);
        }
        seenLower.add(lk);
        const strVal = String(v ?? "");
        if (/[\r\n]/.test(strVal) || strVal.length > 4096) {
          throw new Error(`Invalid header value for "${cleanKey}"`);
        }
        if (strVal === "***" || strVal === "__KEEP__") {
          if (urlOriginChanged) {
            throw new Error(
              `Cannot reuse masked secret header "${cleanKey}" when changing MCP endpoint origin; re-enter explicit header value`,
            );
          }
          const preserved = prevHeadersByLower.get(lk);
          if (preserved === undefined) {
            throw new Error(`Cannot preserve unknown secret header "${cleanKey}"`);
          }
          nextHeaders[cleanKey] = preserved;
        } else {
          nextHeaders[cleanKey] = strVal;
        }
      }
    } else if (existingIdx >= 0 && !urlOriginChanged) {
      Object.assign(nextHeaders, prevHeaders);
    } else if (existingIdx >= 0 && urlOriginChanged && Object.keys(prevHeaders).length > 0) {
      throw new Error("Changing Shared MCP endpoint origin requires explicitly specifying headers");
    }

    const now = new Date().toISOString();
    const record: SharedMcpServerRecord =
      existingIdx >= 0
        ? {
            ...list[existingIdx]!,
            slug,
            name,
            url: parsedUrl.toString(),
            headers: nextHeaders,
            enabled:
              input.enabled !== undefined ? Boolean(input.enabled) : list[existingIdx]!.enabled,
            engines,
            updatedAt: now,
          }
        : {
            id: `mcp_${crypto.randomBytes(6).toString("hex")}`,
            slug,
            name,
            url: parsedUrl.toString(),
            headers: nextHeaders,
            enabled: input.enabled !== false,
            engines,
            createdAt: now,
            updatedAt: now,
          };
    if (existingIdx >= 0) list[existingIdx] = record;
    else list.push(record);
    const nextConfig: AdminConfigFile = { ...this.config, sharedMcps: list };
    this.saveConfig(nextConfig);
    this.config = nextConfig;
    this.safeRecordAudit(
      "admin",
      existingIdx >= 0 ? "catalog.mcp_updated" : "catalog.mcp_created",
      "info",
      "admin",
      normalizeClientIp(actorIp),
      `Shared MCP "${record.slug}" -> ${record.url} (${record.enabled ? "enabled" : "disabled"})`,
    );
    return this.toPublicSharedMcpView(record);
  }

  /** P1-04: Atomic partial update by ID; reads latest state synchronously and returns null (404) if deleted. */
  patchSharedMcp(
    id: string,
    patch: {
      slug?: string;
      name?: string;
      url?: string;
      headers?: Record<string, string>;
      enabled?: boolean;
      engines?: AgentEngineKind[];
    },
    actorIp = "127.0.0.1",
  ): PublicSharedMcpView | null {
    const existing = (this.config.sharedMcps ?? []).find((m) => m.id === id);
    if (!existing) return null;
    return this.upsertSharedMcp(
      {
        id,
        slug: patch.slug !== undefined ? patch.slug : existing.slug,
        name: patch.name !== undefined ? patch.name : existing.name,
        url: patch.url !== undefined ? patch.url : existing.url,
        ...(patch.headers !== undefined ? { headers: patch.headers } : {}),
        enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled,
        engines: patch.engines !== undefined ? patch.engines : existing.engines,
      },
      actorIp,
    );
  }

  deleteSharedMcp(id: string, actorIp = "127.0.0.1"): boolean {
    const list = this.config.sharedMcps ?? [];
    const target = list.find((m) => m.id === id);
    if (!target) return false;
    const nextList = list.filter((m) => m.id !== id);
    const nextConfig: AdminConfigFile = { ...this.config, sharedMcps: nextList };
    this.saveConfig(nextConfig);
    this.config = nextConfig;
    this.safeRecordAudit(
      "admin",
      "catalog.mcp_deleted",
      "warn",
      "admin",
      normalizeClientIp(actorIp),
      `Deleted shared MCP "${target.slug}"`,
    );
    return true;
  }

  isLocalMcpBridgeAllowed(keyId?: string | null): boolean {
    if (this.config.switches.allowClientLocalMcpBridge === false) return false;
    if (keyId) {
      const rec = this.keys.get(keyId);
      if (rec && rec.allowLocalMcpBridge === false) return false;
    }
    return true;
  }

  getEffectiveSharedSkills(engine: AgentEngineKind, keyId?: string | null): SharedSkillRecord[] {
    if (keyId) {
      const rec = this.keys.get(keyId);
      if (rec && rec.allowSharedSkills === false) return [];
    }
    return (this.config.sharedSkills ?? [])
      .filter((s) => s.enabled && s.engines.includes(engine))
      .map((s) => ({ ...s, engines: [...s.engines] }));
  }

  getEffectiveSharedMcps(
    engine: AgentEngineKind,
    keyId?: string | null,
    forbiddenCallbackPort?: number,
  ): SharedMcpServerRecord[] {
    if (keyId) {
      const rec = this.keys.get(keyId);
      if (rec && rec.allowSharedMcps === false) return [];
    }
    return (this.config.sharedMcps ?? [])
      .filter((m) => {
        if (!m.enabled || !m.engines.includes(engine)) return false;
        if (forbiddenCallbackPort) {
          try {
            const u = new URL(m.url);
            const h = u.hostname.toLowerCase();
            const isLoopback =
              h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
            const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
            if (isLoopback && port === forbiddenCallbackPort) return false;
          } catch {
            return false;
          }
        }
        return true;
      })
      .map((m) => ({ ...m, headers: { ...(m.headers ?? {}) }, engines: [...m.engines] }));
  }
}
