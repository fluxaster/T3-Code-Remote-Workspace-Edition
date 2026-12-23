import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as readline from "node:readline";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import type { AgentEngineKind } from "../protocol/types.ts";
import { REMOTE_API_KEY_PREFIX } from "../protocol/accessKey.ts";
import { priceUsageRecord } from "./pricing.ts";

export interface UsageTimeRangeQuery {
  range?: string;
  days?: number;
  from?: number;
  to?: number;
  tzOffsetMin?: number;
}

export interface AdminSwitches {
  recordAuditLogs: boolean;
  recordUsageMetrics: boolean;
  recordConversationTranscripts: boolean;
  /** Controls whether native CLI session history (Codex sessions, Claude projects, Agy ACP DB) persists across leases */
  persistNativeSessionHistory: boolean;
  enableCloudSync: boolean;
  allowClientLocalMcpBridge: boolean;
  enforceIpPolicy: boolean;
  enforceQuotas: boolean;
  enginesEnabled: Record<AgentEngineKind, boolean>;
  retentionDays: number;
}

export interface CloudSyncSnapshotMeta {
  snapshotId: string;
  seq?: number;
  keyId: string;
  keyName: string;
  clientId: string;
  deviceName: string;
  createdAt: string;
  sizeBytes: number;
  sha256: string;
  threadCount: number;
  messageCount: number;
  note: string;
  /** Structured backup kind so automatic pruning NEVER deletes manual snapshots (P0-06) */
  kind?: "manual" | "auto";
}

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

export interface GlobalQuotaConfig {
  dailyTokenLimit: number;
  monthlyTokenLimit: number;
  /** 0 = use host CLI startup default; 1..64 = live runtime cap across all devices */
  maxTotalConcurrentSessions: number;
  /** 0 = use host CLI startup default; 1..32 = live runtime cap per client device */
  maxSessionsPerDevice: number;
  /** Max cloud backup snapshots retained per API key (1..30) */
  maxSnapshotsPerKey: number;
  /** Idle session auto-reap threshold in minutes (5..240) */
  idleSessionTimeoutMinutes: number;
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

interface QuotaLedgerFile {
  version: 1;
  commitSeq: number;
  day: string;
  month: string;
  globalDayTokens: number;
  globalDayRequests: number;
  globalMonthTokens: number;
  globalMonthRequests: number;
  byKeyDay: Record<string, number>;
  byKeyMonth: Record<string, number>;
  byKeyTotal: Record<string, { totalTokens: number; totalRequests: number }>;
}

interface PendingLedgerDelta {
  id: string;
  turnId?: string;
  targetCommitSeq: number;
  keyId: string;
  day: string;
  month: string;
  totalTokens: number;
  requests: number;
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

export interface UsageRecord {
  id: string;
  ts: string;
  day: string;
  month: string;
  keyId: string;
  keyName: string;
  clientId: string;
  deviceName: string;
  clientIp: string;
  engine: AgentEngineKind;
  accountId?: string;
  model: string;
  threadId: string;
  leaseId: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Prompt cache creation/write tokens (e.g. Claude cache_creation_input_tokens, billed at 1.25x input) */
  cacheWriteTokens?: number;
  totalTokens: number;
  /** True last-API-call context window occupancy (separate from cumulative multi-step inputTokens). */
  contextTokens?: number;
  durationMs: number;
  status: "ok" | "error" | "interrupted";
}

export interface SessionTranscriptEntry {
  id: string;
  ts: string;
  keyId: string;
  keyName: string;
  clientId: string;
  deviceName: string;
  clientIp: string;
  engine: AgentEngineKind;
  accountId?: string;
  model: string;
  threadId: string;
  leaseId: string;
  promptPreview: string;
  responsePreview: string;
  toolsUsed: string[];
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Prompt cache creation/write tokens (e.g. Claude cache_creation_input_tokens, billed at 1.25x input) */
  cacheWriteTokens?: number;
  totalTokens: number;
  contextTokens?: number;
  durationMs: number;
  status: "ok" | "error" | "interrupted";
  transcriptRecorded: boolean;
  truncated?: boolean;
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
    { accountId: "default", engine: "codex", label: "Default", enabled: true, createdAt: now, note: "" },
    { accountId: "default", engine: "claude", label: "Default", enabled: true, createdAt: now, note: "" },
    { accountId: "default", engine: "agy", label: "Default", enabled: true, createdAt: now, note: "" },
  ];
}

function normalizeAccountsList(raw: unknown): EngineAccountProfile[] {
  const out: EngineAccountProfile[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const engine = typeof rec.engine === "string" && VALID_ENGINE_SET.has(rec.engine) ? (rec.engine as AgentEngineKind) : null;
      const accountId = typeof rec.accountId === "string" ? rec.accountId.trim().toLowerCase() : "";
      if (!engine || !isValidAccountId(accountId)) continue;
      const key = `${engine}:${accountId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        accountId,
        engine,
        label: typeof rec.label === "string" && rec.label.trim() ? rec.label.trim().slice(0, 64) : accountId === "default" ? "Default" : accountId,
        enabled: typeof rec.enabled === "boolean" ? rec.enabled : true,
        createdAt: typeof rec.createdAt === "string" && rec.createdAt ? rec.createdAt : new Date().toISOString(),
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

function sanitizeKeyAllowedAccounts(raw: unknown): Partial<Record<AgentEngineKind, string[]>> | undefined {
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
      if (!isValidAccountId(id)) throw new Error(`Invalid accountId in allowedAccounts.${eng}: "${id}"`);
      if (!ids.includes(id)) ids.push(id);
    }
    // P1-02: Preserve explicit empty array `[]` (meaning NO accounts allowed for this engine!) instead of collapsing to undefined.
    out[eng as AgentEngineKind] = ids;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeKeyDefaultAccounts(raw: unknown): Partial<Record<AgentEngineKind, string>> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("defaultAccounts must be an object mapping engine -> accountId");
  }
  const out: Partial<Record<AgentEngineKind, string>> = {};
  for (const [eng, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_ENGINE_SET.has(eng)) throw new Error(`Invalid engine in defaultAccounts: "${eng}"`);
    if (val === undefined || val === null || val === "") continue;
    const id = String(val).trim().toLowerCase();
    if (!isValidAccountId(id)) throw new Error(`Invalid accountId in defaultAccounts.${eng}: "${id}"`);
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

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function monthUtc(): string {
  return new Date().toISOString().slice(0, 7);
}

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
  return !Boolean(req.headers["x-forwarded-for"] || req.headers["x-real-ip"] || req.headers.forwarded);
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
    return (ipBig >> shift) === (baseBig >> shift);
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

function writeFileAtomic(filePath: string, content: string | Buffer, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString("hex")}`;
  try {
    if (typeof content === "string") {
      fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
    } else {
      fs.writeFileSync(tmp, content, { mode });
    }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function appendJsonl(filePath: string, obj: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.appendFileSync(filePath, `${JSON.stringify(obj)}\n`, { encoding: "utf8", mode: 0o600 });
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
  private ledgerWriteFailed = false;
  /** P0-R3-01 + P0-R4-01 + P0-R5-01: Uncommitted per-turn usage deltas with targetCommitSeq & turnId for idempotent recovery */
  private pendingLedgerDeltas: PendingLedgerDelta[] = [];
  /** P0-R4-01 + P0-R5-01: Active billable turn markers persisted to quota-ledger.inflight.json */
  private readonly trackedInflightTurns = new Map<string, { keyId: string; startedAt: string }>();
  /** P0-R5-01: Unknown unreconciled inflight turnIds left from a crash/full-disk restart (no matching pending delta) */
  private readonly unreconciledTurnIds = new Set<string>();
  private keys = new Map<string, ApiKeyRecord>();
  private keyIdByHash = new Map<string, string>();

  // Bounded display caches (NEVER used for quota enforcement!)
  private usageRecordsCache: UsageRecord[] = [];
  private sessionRecordsCache: SessionTranscriptEntry[] = [];
  private sessionCacheBytes = 0;
  private auditLogsCache: AuditLogEntry[] = [];
  private observedIps = new Map<string, ObservedIpInfo>();

  // Admin web session tokens (cookie -> expiresAtMs) + login brute-force tracker (bounded)
  private adminSessions = new Map<string, { createdAtMs: number; expiresAtMs: number; ip: string }>();
  private loginFailuresByIp = new Map<string, { count: number; resetAtMs: number }>();
  private snapshotSeq = 0;

  readonly initialGeneratedPassword?: string;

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
            Math.max(0, Math.floor(Number(parsed.globalQuota?.maxTotalConcurrentSessions ?? 0) || 0)),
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
            Math.max(5, Math.floor(Number(parsed.globalQuota?.idleSessionTimeoutMinutes ?? 30) || 30)),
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
    return { config: fresh, initialPassword: chosen ? undefined : pw };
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

  private makeEmptyLedger(): QuotaLedgerFile {
    return {
      version: 1,
      commitSeq: 0,
      day: todayUtc(),
      month: monthUtc(),
      globalDayTokens: 0,
      globalDayRequests: 0,
      globalMonthTokens: 0,
      globalMonthRequests: 0,
      byKeyDay: {},
      byKeyMonth: {},
      byKeyTotal: {},
    };
  }

  private rolloverLedgerIfNeeded(ledger: QuotaLedgerFile): boolean {
    const today = todayUtc();
    const month = monthUtc();
    let changed = false;
    if (ledger.month !== month) {
      ledger.month = month;
      ledger.globalMonthTokens = 0;
      ledger.globalMonthRequests = 0;
      ledger.byKeyMonth = {};
      changed = true;
    }
    if (ledger.day !== today) {
      ledger.day = today;
      ledger.globalDayTokens = 0;
      ledger.globalDayRequests = 0;
      ledger.byKeyDay = {};
      changed = true;
    }
    return changed;
  }

  private parseStrictLedgerFile(filePath: string): QuotaLedgerFile {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Quota ledger must be a JSON object");
    }
    const p = raw as Record<string, unknown>;
    if (
      p.version !== 1 ||
      typeof p.day !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(p.day) ||
      typeof p.month !== "string" ||
      !/^\d{4}-\d{2}$/.test(p.month) ||
      typeof p.globalDayTokens !== "number" ||
      !Number.isFinite(p.globalDayTokens) ||
      p.globalDayTokens < 0 ||
      typeof p.globalMonthTokens !== "number" ||
      !Number.isFinite(p.globalMonthTokens) ||
      p.globalMonthTokens < 0 ||
      !p.byKeyDay ||
      typeof p.byKeyDay !== "object" ||
      Array.isArray(p.byKeyDay) ||
      !p.byKeyMonth ||
      typeof p.byKeyMonth !== "object" ||
      Array.isArray(p.byKeyMonth) ||
      !p.byKeyTotal ||
      typeof p.byKeyTotal !== "object" ||
      Array.isArray(p.byKeyTotal)
    ) {
      throw new Error("Quota ledger schema validation failed");
    }
    const byKeyDay: Record<string, number> = {};
    for (const [k, v] of Object.entries(p.byKeyDay as Record<string, unknown>)) {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        throw new Error(`Invalid byKeyDay entry for ${k}`);
      }
      byKeyDay[k] = Math.floor(v);
    }
    const byKeyMonth: Record<string, number> = {};
    for (const [k, v] of Object.entries(p.byKeyMonth as Record<string, unknown>)) {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        throw new Error(`Invalid byKeyMonth entry for ${k}`);
      }
      byKeyMonth[k] = Math.floor(v);
    }
    const byKeyTotal: Record<string, { totalTokens: number; totalRequests: number }> = {};
    for (const [k, v] of Object.entries(p.byKeyTotal as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) {
        throw new Error(`Invalid byKeyTotal entry for ${k}`);
      }
      const obj = v as Record<string, unknown>;
      if (
        typeof obj.totalTokens !== "number" ||
        !Number.isFinite(obj.totalTokens) ||
        obj.totalTokens < 0 ||
        typeof obj.totalRequests !== "number" ||
        !Number.isFinite(obj.totalRequests) ||
        obj.totalRequests < 0
      ) {
        throw new Error(`Invalid byKeyTotal counters for ${k}`);
      }
      byKeyTotal[k] = {
        totalTokens: Math.floor(obj.totalTokens),
        totalRequests: Math.floor(obj.totalRequests),
      };
    }
    const commitSeq =
      p.commitSeq === undefined
        ? 0
        : typeof p.commitSeq === "number" && Number.isFinite(p.commitSeq) && p.commitSeq >= 0
          ? Math.floor(p.commitSeq)
          : -1;
    if (commitSeq < 0) {
      throw new Error("Invalid commitSeq in quota ledger");
    }
    return {
      version: 1,
      commitSeq,
      day: p.day,
      month: p.month,
      globalDayTokens: Math.floor(p.globalDayTokens),
      globalDayRequests: Math.max(0, Math.floor(Number(p.globalDayRequests ?? 0) || 0)),
      globalMonthTokens: Math.floor(p.globalMonthTokens),
      globalMonthRequests: Math.max(0, Math.floor(Number(p.globalMonthRequests ?? 0) || 0)),
      byKeyDay,
      byKeyMonth,
      byKeyTotal,
    };
  }

  /**
   * P0-R2-01: Fixed-buffer full line-by-line JSONL scanner for first-time ledger migration
   * (NEVER truncates at 2,000 lines or 10,000 cache cap!).
   */
  private scanJsonlFileLines<T>(filePath: string, onItem: (item: T) => void): void {
    if (!fs.existsSync(filePath)) return;
    const fd = fs.openSync(filePath, "r");
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    let remainder = "";
    try {
      let bytesRead = 0;
      while ((bytesRead = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, null)) > 0) {
        const text = remainder + chunkBuf.subarray(0, bytesRead).toString("utf8");
        const lines = text.split(/\r?\n/);
        remainder = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            onItem(JSON.parse(line) as T);
          } catch {
            // skip malformed JSONL line
          }
        }
      }
      if (remainder.trim()) {
        try {
          onItem(JSON.parse(remainder) as T);
        } catch {
          // skip malformed trailing line
        }
      }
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
        const rolled = this.rolloverLedgerIfNeeded(chosen);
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
        this.rolloverLedgerIfNeeded(primary);
        try {
          this.persistLedgerPreserveSeq(primary);
        } catch {
          this.ledgerWriteFailed = true;
        }
        return primary;
      }
      if (backup) {
        // P0-R3-01 + P0-R6-01: Restore primary from valid backup WITHOUT advancing commitSeq!
        this.rolloverLedgerIfNeeded(backup);
        try {
          this.persistLedgerPreserveSeq(backup);
        } catch {
          this.ledgerWriteFailed = true;
        }
        return backup;
      }

      const detail =
        (primaryErr instanceof Error ? primaryErr.message : primaryErr ? String(primaryErr) : "") ||
        (backupErr instanceof Error ? backupErr.message : backupErr ? String(backupErr) : "corrupt");
      throw new Error(
        `Corrupted quota-ledger.json and no valid quota-ledger.json.bak available; refusing to zero out quotas (${detail})`,
      );
    }

    // First-time upgrade migration: neither primary nor .bak exists -> scan ALL usage-*.jsonl in full!
    const ledger = this.makeEmptyLedger();
    if (fs.existsSync(this.logsDir)) {
      const usageFiles = fs
        .readdirSync(this.logsDir)
        .filter((f) => /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
        .sort();
      for (const f of usageFiles) {
        this.scanJsonlFileLines<UsageRecord>(path.join(this.logsDir, f), (u) => {
          if (u && typeof u.keyId === "string" && typeof u.day === "string" && typeof u.month === "string") {
            this.applyUsageToLedger(ledger, u.keyId, u.day, u.month, u.totalTokens, 1);
          }
        });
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
    this.rolloverLedgerIfNeeded(ledger);
    const tok = Math.max(0, Math.floor(totalTokens || 0));
    const reqs = Math.max(1, Math.floor(requests || 1));
    // P0-R2-01: Always allocate a fresh object so failed writes NEVER mutate the old in-memory ledger!
    const prevTotal = ledger.byKeyTotal[keyId];
    ledger.byKeyTotal[keyId] = {
      totalTokens: (prevTotal?.totalTokens ?? 0) + tok,
      totalRequests: (prevTotal?.totalRequests ?? 0) + reqs,
    };
    if (month === ledger.month) {
      ledger.globalMonthTokens += tok;
      ledger.globalMonthRequests += reqs;
      ledger.byKeyMonth[keyId] = (ledger.byKeyMonth[keyId] ?? 0) + tok;
    }
    if (day === ledger.day) {
      ledger.globalDayTokens += tok;
      ledger.globalDayRequests += reqs;
      ledger.byKeyDay[keyId] = (ledger.byKeyDay[keyId] ?? 0) + tok;
    }
  }

  private queuePendingLedgerDelta(delta: PendingLedgerDelta): void {
    // Preserve per-turnId & targetCommitSeq for idempotent reconciliation; cap extreme growth safely
    if (this.pendingLedgerDeltas.length < 4096) {
      this.pendingLedgerDeltas.push({ ...delta });
    } else {
      const existing = this.pendingLedgerDeltas.find(
        (d) => !d.turnId && d.keyId === delta.keyId && d.day === delta.day && d.month === delta.month,
      );
      if (existing) {
        existing.totalTokens += delta.totalTokens;
        existing.requests += delta.requests;
        existing.targetCommitSeq = Math.max(existing.targetCommitSeq, delta.targetCommitSeq);
      } else {
        this.pendingLedgerDeltas.push({ ...delta });
      }
    }
    this.persistPendingDeltasFileBestEffort();
  }

  private persistPendingDeltasFileBestEffort(): void {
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
    } catch {
      // If disk is completely full, ledgerInflightPath (written before turn start) keeps fail-closed protection across restart!
    }
  }

  private persistInflightTurns(): void {
    const combinedEntries: Array<{ turnId: string; keyId: string; startedAt: string }> = [];
    for (const [turnId, v] of this.trackedInflightTurns.entries()) {
      combinedEntries.push({ turnId, keyId: v.keyId, startedAt: v.startedAt });
    }
    for (const turnId of this.unreconciledTurnIds) {
      if (!this.trackedInflightTurns.has(turnId)) {
        combinedEntries.push({ turnId, keyId: "unknown", startedAt: new Date().toISOString() });
      }
    }
    if (combinedEntries.length === 0) {
      if (fs.existsSync(this.ledgerInflightPath)) {
        fs.unlinkSync(this.ledgerInflightPath);
      }
      return;
    }
    writeFileAtomic(
      this.ledgerInflightPath,
      JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), turns: combinedEntries }, null, 2),
    );
  }

  /**
   * P0-R4-01 + P0-R5-01: Persists a lightweight turn-start marker BEFORE executing a metered turn.
   * If storage fails, marks ledgerWriteFailed and throws so caller MUST refuse to start the turn!
   */
  beginBillableTurn(turnId: string, keyId: string): void {
    if (!this.config.switches.enforceQuotas) return;
    this.trackedInflightTurns.set(turnId, { keyId, startedAt: new Date().toISOString() });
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
    const changed = this.trackedInflightTurns.delete(turnId) || this.unreconciledTurnIds.delete(turnId);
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
            !Number.isFinite(d.totalTokens) ||
            d.totalTokens < 0
          ) {
            continue;
          }
          const targetSeq =
            typeof d.targetCommitSeq === "number" && Number.isFinite(d.targetCommitSeq)
              ? Math.floor(d.targetCommitSeq)
              : this.ledger.commitSeq + 1;
          const turnId = typeof d.turnId === "string" && d.turnId ? d.turnId : undefined;
          // P0-R5-01: Idempotent check! If `.bak` succeeded with commitSeq >= targetSeq before crash, DO NOT double-bill!
          if (targetSeq <= this.ledger.commitSeq) {
            if (turnId) alreadyCommittedTurnIds.add(turnId);
            continue;
          }
          if (turnId) pendingCoveredTurnIds.add(turnId);
          this.pendingLedgerDeltas.push({
            id: typeof d.id === "string" && d.id ? d.id : `pd_${crypto.randomBytes(5).toString("hex")}`,
            ...(turnId ? { turnId } : {}),
            targetCommitSeq: targetSeq,
            keyId: d.keyId,
            day: d.day,
            month: d.month,
            totalTokens: Math.floor(d.totalTokens),
            requests: Math.max(1, Math.floor(Number(d.requests ?? 1) || 1)),
          });
        }
      } catch {
        this.unreconciledTurnIds.add("corrupt_pending_file");
        this.ledgerWriteFailed = true;
      }
    }

    // 2. Load inflight markers and classify EACH turnId individually:
    //    - alreadyCommittedTurnIds -> already inside chosen ledger (.bak), safe to clear!
    //    - pendingCoveredTurnIds -> tracked in trackedInflightTurns and will be cleared when pendingLedgerDeltas flushes!
    //    - anything else -> genuinely unknown/unreconciled turn -> stays in unreconciledTurnIds until admin clears!
    if (fs.existsSync(this.ledgerInflightPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.ledgerInflightPath, "utf8")) as {
          turns?: Array<{ turnId?: string; keyId?: string; startedAt?: string }>;
        };
        if (!Array.isArray(parsed.turns)) {
          throw new Error("Invalid quota-ledger.inflight.json format");
        }
        for (const t of parsed.turns) {
          const tid = typeof t?.turnId === "string" && t.turnId ? t.turnId : `unknown_${crypto.randomBytes(4).toString("hex")}`;
          if (alreadyCommittedTurnIds.has(tid)) {
            continue;
          }
          if (pendingCoveredTurnIds.has(tid)) {
            this.trackedInflightTurns.set(tid, {
              keyId: typeof t?.keyId === "string" ? t.keyId : "unknown",
              startedAt: typeof t?.startedAt === "string" ? t.startedAt : new Date().toISOString(),
            });
          } else {
            this.unreconciledTurnIds.add(tid);
          }
        }
      } catch {
        this.unreconciledTurnIds.add("corrupt_inflight_file");
      }
    }

    if (this.unreconciledTurnIds.size > 0) {
      this.ledgerWriteFailed = true;
    }

    // 3. Reconcile pending deltas independently (even if another unknown turn exists in unreconciledTurnIds!)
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
   * P0-R4-01 + P0-R5-01: Independently flushes known pending deltas (filtering by commitSeq for idempotency)
   * and clears ONLY their matched `turnId`s from inflight. Returns true ONLY when both pending deltas AND
   * unknown unreconciled turns are empty and storage is healthy!
   */
  flushPendingLedgerDeltas(): boolean {
    // 1. Always attempt to flush known pending deltas even if unreconciledTurnIds is non-empty!
    if (this.pendingLedgerDeltas.length > 0) {
      const nextLedger: QuotaLedgerFile = {
        ...this.ledger,
        byKeyDay: { ...this.ledger.byKeyDay },
        byKeyMonth: { ...this.ledger.byKeyMonth },
        byKeyTotal: { ...this.ledger.byKeyTotal },
      };
      const turnIdsToClear: string[] = [];
      let appliedAny = false;
      let maxTargetSeq = this.ledger.commitSeq;
      for (const pending of this.pendingLedgerDeltas) {
        if (pending.turnId) turnIdsToClear.push(pending.turnId);
        if (pending.targetCommitSeq <= this.ledger.commitSeq) {
          continue; // already committed in selected ledger!
        }
        appliedAny = true;
        maxTargetSeq = Math.max(maxTargetSeq, pending.targetCommitSeq);
        this.applyUsageToLedger(
          nextLedger,
          pending.keyId,
          pending.day,
          pending.month,
          pending.totalTokens,
          pending.requests,
        );
      }
      try {
        if (appliedAny || this.ledgerWriteFailed) {
          this.persistLedgerWithBackup(nextLedger, Math.max(this.ledger.commitSeq + 1, maxTargetSeq));
          this.ledger = nextLedger;
        }
        this.pendingLedgerDeltas = [];
        for (const tid of turnIdsToClear) {
          this.trackedInflightTurns.delete(tid);
        }
        this.persistPendingDeltasFileBestEffort();
        try {
          this.persistInflightTurns();
        } catch {
          // ignore
        }
      } catch {
        this.ledgerWriteFailed = true;
        this.persistPendingDeltasFileBestEffort();
        return false;
      }
    } else if (this.ledgerWriteFailed && this.unreconciledTurnIds.size === 0) {
      // P0-R6-01: Storage probe preserves existing commitSeq so it never consumes a usage commit sequence!
      try {
        const copy: QuotaLedgerFile = {
          ...this.ledger,
          byKeyDay: { ...this.ledger.byKeyDay },
          byKeyMonth: { ...this.ledger.byKeyMonth },
          byKeyTotal: { ...this.ledger.byKeyTotal },
        };
        this.rolloverLedgerIfNeeded(copy);
        this.persistLedgerPreserveSeq(copy);
        this.ledger = copy;
        this.persistPendingDeltasFileBestEffort();
      } catch {
        return false;
      }
    }

    if (this.unreconciledTurnIds.size > 0) {
      this.ledgerWriteFailed = true;
      return false;
    }
    this.ledgerWriteFailed = false;
    return true;
  }

  /** P1-R6-01: Transactional admin override — restores unreconciledTurnIds & lock if disk cleanup/flush fails! */
  acknowledgeUnreconciledInflight(actorIp = "127.0.0.1"): boolean {
    const saved = new Set(this.unreconciledTurnIds);
    this.unreconciledTurnIds.clear();
    try {
      this.persistInflightTurns();
    } catch {
      for (const id of saved) this.unreconciledTurnIds.add(id);
      this.ledgerWriteFailed = true;
      return false;
    }
    const ok = this.flushPendingLedgerDeltas();
    if (!ok) {
      for (const id of saved) this.unreconciledTurnIds.add(id);
      this.ledgerWriteFailed = true;
      try {
        this.persistInflightTurns();
      } catch {
        // ignore
      }
      return false;
    }
    this.safeRecordAudit("quota", "quota.unreconciled_cleared", "warn", "admin", normalizeClientIp(actorIp), "Cleared unreconciled inflight turn lock");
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
        this.sessionCacheBytes = Math.max(0, this.sessionCacheBytes - estimateSessionEntryBytes(evicted));
      }
    }
  }

  private loadRecentRecords(): void {
    const files = fs.existsSync(this.logsDir) ? fs.readdirSync(this.logsDir).sort() : [];
    const usageFiles = files.filter((f) => /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).slice(-31);
    const usage: UsageRecord[] = [];
    for (const f of usageFiles) {
      usage.push(...readJsonlTailBounded<UsageRecord>(path.join(this.logsDir, f), 2000, 2 * 1024 * 1024));
    }
    this.usageRecordsCache = usage.slice(-10_000);

    // Load rotated daily sessions-YYYY-MM-DD.jsonl (plus legacy sessions.jsonl if present) under strict byte budget!
    const sessionFiles = files.filter((f) => /^sessions-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).slice(-14);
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
      audits.push(...readJsonlTailBounded<AuditLogEntry>(path.join(this.logsDir, f), 500, 1024 * 1024));
    }
    this.auditLogsCache = audits.slice(-1000);
  }

  pruneExpiredFiles(): number {
    const days = Math.max(1, Math.min(365, this.config.switches.retentionDays || 30));
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    let removed = 0;
    if (!fs.existsSync(this.logsDir)) return 0;
    for (const name of fs.readdirSync(this.logsDir)) {
      const m = /^(?:usage|audit|sessions)-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
      if (m) {
        const fileTime = Date.parse(`${m[1]}T00:00:00Z`);
        if (Number.isFinite(fileTime) && fileTime < cutoff) {
          try {
            fs.unlinkSync(path.join(this.logsDir, name));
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
      return { ok: false, status: 429, error: "Too many failed login attempts. Try again in 10 minutes." };
    }

    const candidateHash = hashAdminPassword(password, this.config.adminPasswordSalt);
    if (!timingSafeHexEqual(candidateHash, this.config.adminPasswordHash)) {
      const nextCount = fail && now < fail.resetAtMs ? fail.count + 1 : 1;
      this.loginFailuresByIp.set(ip, { count: nextCount, resetAtMs: now + 10 * 60 * 1000 });
      this.safeRecordAudit("admin", "admin.login_failed", "warn", "admin", ip, `Failed admin login (${nextCount})`);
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
    this.safeRecordAudit("admin", "admin.password_changed", "info", "admin", normalizeClientIp(actorIp), "Administrator password updated");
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
            typeof swPatch.recordAuditLogs === "boolean" ? swPatch.recordAuditLogs : prev.recordAuditLogs,
          recordUsageMetrics:
            typeof swPatch.recordUsageMetrics === "boolean" ? swPatch.recordUsageMetrics : prev.recordUsageMetrics,
          recordConversationTranscripts:
            typeof swPatch.recordConversationTranscripts === "boolean"
              ? swPatch.recordConversationTranscripts
              : prev.recordConversationTranscripts,
          persistNativeSessionHistory:
            typeof swPatch.persistNativeSessionHistory === "boolean"
              ? swPatch.persistNativeSessionHistory
              : prev.persistNativeSessionHistory !== false,
          enableCloudSync:
            typeof swPatch.enableCloudSync === "boolean" ? swPatch.enableCloudSync : prev.enableCloudSync,
          allowClientLocalMcpBridge:
            typeof swPatch.allowClientLocalMcpBridge === "boolean"
              ? swPatch.allowClientLocalMcpBridge
              : prev.allowClientLocalMcpBridge,
          enforceIpPolicy:
            typeof swPatch.enforceIpPolicy === "boolean" ? swPatch.enforceIpPolicy : prev.enforceIpPolicy,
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
              ? Math.max(1, Math.min(365, validateNonNegativeInt(swPatch.retentionDays, "retentionDays") || 1))
              : prev.retentionDays,
        }
      : { ...prev, enginesEnabled: { ...prev.enginesEnabled } };

    const nextQuota: GlobalQuotaConfig = { ...DEFAULT_GLOBAL_QUOTA, ...this.config.globalQuota };
    if (input.globalQuota) {
      if (input.globalQuota.dailyTokenLimit !== undefined) {
        nextQuota.dailyTokenLimit = validateNonNegativeInt(input.globalQuota.dailyTokenLimit, "dailyTokenLimit");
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
        const v = validateNonNegativeInt(input.globalQuota.maxSnapshotsPerKey, "maxSnapshotsPerKey");
        if (v < 1 || v > 30) throw new Error("maxSnapshotsPerKey must be between 1 and 30");
        nextQuota.maxSnapshotsPerKey = v;
      }
      if (input.globalQuota.idleSessionTimeoutMinutes !== undefined) {
        const v = validateNonNegativeInt(
          input.globalQuota.idleSessionTimeoutMinutes,
          "idleSessionTimeoutMinutes",
        );
        if (v < 5 || v > 240) throw new Error("idleSessionTimeoutMinutes must be between 5 and 240");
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
    this.safeRecordAudit("admin", "settings.updated", "info", "admin", normalizeClientIp(actorIp), JSON.stringify({ switches: nextSwitches, globalQuota: nextQuota }));
    return { switches: this.getSwitches(), globalQuota: this.getGlobalQuota() };
  }

  updateSwitches(patch: Partial<AdminSwitches>, actorIp = "127.0.0.1"): AdminSwitches {
    return this.updateSettingsAtomic({ switches: patch }, actorIp).switches;
  }

  getGlobalQuota(): GlobalQuotaConfig {
    return { ...DEFAULT_GLOBAL_QUOTA, ...this.config.globalQuota };
  }

  getQuotaLedgerHealth(): { degraded: boolean; unreconciledCount: number; pendingCount: number } {
    return {
      degraded: this.ledgerWriteFailed,
      unreconciledCount: this.unreconciledTurnIds.size,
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
    this.safeRecordAudit("ip", "ip.mode_changed", "info", "admin", normalizeClientIp(actorIp), `IP mode -> ${nextMode}`);
    return this.getIpPolicy();
  }

  addIpRule(list: "blacklist" | "whitelist", cidr: string, note = "", actorIp = "127.0.0.1"): IpRule {
    const clean = cidr.trim();
    if (!isValidIpOrCidr(clean)) {
      throw new Error(`Invalid IP or CIDR: "${cidr}"`);
    }
    const nextList = [...(list === "whitelist" ? this.config.ipPolicy.whitelist : this.config.ipPolicy.blacklist)];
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
    this.safeRecordAudit("ip", `ip.${list}_added`, "info", "admin", normalizeClientIp(actorIp), `${clean} (${rule.note || "no note"})`);
    return rule;
  }

  removeIpRule(list: "blacklist" | "whitelist", ruleId: string, actorIp = "127.0.0.1"): boolean {
    const curList = list === "whitelist" ? this.config.ipPolicy.whitelist : this.config.ipPolicy.blacklist;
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
    this.safeRecordAudit("ip", `ip.${list}_removed`, "info", "admin", normalizeClientIp(actorIp), removed?.cidr ?? ruleId);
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

  observeIp(rawIp: string, opts: { authFailure?: boolean; keyName?: string; deviceName?: string } = {}): void {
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
    this.safeRecordAudit("engine", "account.created", "info", "admin", normalizeClientIp(actorIp), `Created ${input.engine} account "${cleanId}" (${created.label})`);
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
      label: patch.label !== undefined ? (patch.label.trim().slice(0, 64) || cur.label) : cur.label,
      note: patch.note !== undefined ? patch.note.trim().slice(0, 200) : cur.note,
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : cur.enabled,
    };
    const nextList = list.map((a, i) => (i === idx ? updated : a));
    const nextConfig: AdminConfigFile = { ...this.config, accounts: nextList };
    this.saveConfig(nextConfig);
    this.config = nextConfig;
    this.safeRecordAudit("engine", "account.updated", "info", "admin", normalizeClientIp(actorIp), `Updated ${engine} account "${cleanId}" (enabled=${updated.enabled})`);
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
        rec.defaultAccounts = Object.keys(nextDefaults).length > 0 ? nextDefaults : undefined;
        keysChanged = true;
      }
    }
    if (keysChanged) {
      this.saveKeys();
    }
    this.safeRecordAudit("engine", "account.deleted", "warn", "admin", normalizeClientIp(actorIp), `Deleted ${engine} account "${cleanId}"`);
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
      ...(input.allowSharedSkills !== undefined ? { allowSharedSkills: Boolean(input.allowSharedSkills) } : {}),
      ...(input.allowSharedMcps !== undefined ? { allowSharedMcps: Boolean(input.allowSharedMcps) } : {}),
      ...(input.allowLocalMcpBridge !== undefined ? { allowLocalMcpBridge: Boolean(input.allowLocalMcpBridge) } : {}),
      maxConcurrentSessions,
      dailyTokenLimit,
      monthlyTokenLimit,
      allowedIps,
    };

    const nextList = [...this.keys.values(), rec];
    this.saveKeys(nextList);
    this.keys.set(rec.keyId, rec);
    this.keyIdByHash.set(rec.keyHash, rec.keyId);
    this.safeRecordAudit("key", "key.created", "info", "admin", normalizeClientIp(actorIp), `Created API Key "${rec.name}" (${rec.keyId})`);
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
      if (typeof patch.allowSharedSkills !== "boolean") throw new Error("allowSharedSkills must be boolean");
      draft.allowSharedSkills = patch.allowSharedSkills;
    }
    if (patch.allowSharedMcps !== undefined) {
      if (typeof patch.allowSharedMcps !== "boolean") throw new Error("allowSharedMcps must be boolean");
      draft.allowSharedMcps = patch.allowSharedMcps;
    }
    if (patch.allowLocalMcpBridge !== undefined) {
      if (typeof patch.allowLocalMcpBridge !== "boolean") throw new Error("allowLocalMcpBridge must be boolean");
      draft.allowLocalMcpBridge = patch.allowLocalMcpBridge;
    }
    if (patch.maxConcurrentSessions !== undefined) {
      draft.maxConcurrentSessions = validateNonNegativeInt(patch.maxConcurrentSessions, "maxConcurrentSessions");
    }
    if (patch.dailyTokenLimit !== undefined) {
      draft.dailyTokenLimit = validateNonNegativeInt(patch.dailyTokenLimit, "dailyTokenLimit");
    }
    if (patch.monthlyTokenLimit !== undefined) {
      draft.monthlyTokenLimit = validateNonNegativeInt(patch.monthlyTokenLimit, "monthlyTokenLimit");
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
    this.safeRecordAudit("key", "key.updated", "info", "admin", normalizeClientIp(actorIp), `Updated API Key "${draft.name}" (${draft.keyId})`);
    return this.toPublicKeyView(draft);
  }

  revokeApiKey(keyId: string, actorIp = "127.0.0.1"): boolean {
    const existing = this.keys.get(keyId);
    if (!existing) return false;
    const draft: ApiKeyRecord = { ...existing, revoked: true, enabled: false };
    const nextList = [...this.keys.values()].map((k) => (k.keyId === keyId ? draft : k));
    this.saveKeys(nextList);
    this.keys.set(keyId, draft);
    this.safeRecordAudit("key", "key.revoked", "warn", "admin", normalizeClientIp(actorIp), `Revoked API Key "${draft.name}" (${draft.keyId})`);
    return true;
  }

  deleteApiKey(keyId: string, actorIp = "127.0.0.1"): boolean {
    const existing = this.keys.get(keyId);
    if (!existing) return false;
    const nextList = [...this.keys.values()].filter((k) => k.keyId !== keyId);
    this.saveKeys(nextList);
    this.keys.delete(keyId);
    this.keyIdByHash.delete(existing.keyHash);
    this.safeRecordAudit("key", "key.deleted", "warn", "admin", normalizeClientIp(actorIp), `Deleted API Key "${existing.name}" (${existing.keyId})`);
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
      return { ok: false, code: "KEY_DISABLED", message: `API Key "${rec.name}" is currently disabled` };
    }
    if (rec.expiresAt) {
      const exp = Date.parse(rec.expiresAt);
      if (Number.isFinite(exp) && Date.now() > exp) {
        return { ok: false, code: "KEY_EXPIRED", message: `API Key "${rec.name}" expired at ${rec.expiresAt}` };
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
    this.rolloverLedgerIfNeeded(this.ledger);
    return [...this.keys.values()]
      .map((rec) => this.toPublicKeyView(rec))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private toPublicKeyView(rec: ApiKeyRecord): PublicApiKeyView {
    this.rolloverLedgerIfNeeded(this.ledger);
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
    keyId?: string | null;
    isStandardKey?: boolean;
    clientIp?: string;
    isDirectLoopback?: boolean;
    engine: AgentEngineKind;
    currentKeyActiveSessions: number;
    checkConcurrency?: boolean;
  }): { allowed: true } | { allowed: false; code: string; message: string } {
    if (!this.config.switches.enginesEnabled[input.engine]) {
      return {
        allowed: false,
        code: "ENGINE_DISABLED",
        message: `Engine "${input.engine}" is disabled in Host Admin Settings`,
      };
    }

    let keyRec: ApiKeyRecord | undefined;
    if (input.isStandardKey || (typeof input.keyId === "string" && input.keyId.startsWith("key_"))) {
      if (!input.keyId) {
        return { allowed: false, code: "KEY_REVOKED", message: "Missing standard API Key identity" };
      }
      const status = this.verifyActiveApiKeyStatus(
        input.keyId,
        input.clientIp ?? "127.0.0.1",
        input.isDirectLoopback ?? (input.clientIp === undefined),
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

    if (!this.config.switches.enforceQuotas) return { allowed: true };

    // P0-R2-01 + P0-R4-01 + P0-R5-01: Attempt automatic self-heal flush of known pending deltas; fail-closed if degraded or unknown unreconciled turns exist!
    if (this.ledgerWriteFailed) {
      if (!this.flushPendingLedgerDeltas()) {
        return {
          allowed: false,
          code: "QUOTA_LEDGER_ERROR",
          message:
            this.unreconciledTurnIds.size > 0
              ? `Unreconciled billable turns (${this.unreconciledTurnIds.size}) detected after storage failure/restart; quotas paused pending admin recovery (POST /admin/api/quota/recover)`
              : "Quota ledger persistence failed; new turns paused until host storage recovers",
        };
      }
    }

    this.rolloverLedgerIfNeeded(this.ledger);
    const globalDay = this.ledger.globalDayTokens;
    const globalMonth = this.ledger.globalMonthTokens;
    const keyDay = keyRec ? (this.ledger.byKeyDay[keyRec.keyId] ?? 0) : 0;
    const keyMonth = keyRec ? (this.ledger.byKeyMonth[keyRec.keyId] ?? 0) : 0;

    if (this.config.globalQuota.dailyTokenLimit > 0 && globalDay >= this.config.globalQuota.dailyTokenLimit) {
      return {
        allowed: false,
        code: "QUOTA_EXCEEDED",
        message: `Global daily token quota exceeded (${globalDay}/${this.config.globalQuota.dailyTokenLimit})`,
      };
    }
    if (this.config.globalQuota.monthlyTokenLimit > 0 && globalMonth >= this.config.globalQuota.monthlyTokenLimit) {
      return {
        allowed: false,
        code: "QUOTA_EXCEEDED",
        message: `Global monthly token quota exceeded (${globalMonth}/${this.config.globalQuota.monthlyTokenLimit})`,
      };
    }
    if (keyRec && keyRec.dailyTokenLimit > 0 && keyDay >= keyRec.dailyTokenLimit) {
      return {
        allowed: false,
        code: "QUOTA_EXCEEDED",
        message: `API Key "${keyRec.name}" daily token quota exceeded (${keyDay}/${keyRec.dailyTokenLimit})`,
      };
    }
    if (keyRec && keyRec.monthlyTokenLimit > 0 && keyMonth >= keyRec.monthlyTokenLimit) {
      return {
        allowed: false,
        code: "QUOTA_EXCEEDED",
        message: `API Key "${keyRec.name}" monthly token quota exceeded (${keyMonth}/${keyRec.monthlyTokenLimit})`,
      };
    }

    return { allowed: true };
  }

  // ---------- Usage, Session Transcripts & Audit Persistence ----------

  recordUsage(
    input: Omit<UsageRecord, "id" | "ts" | "day" | "month" | "totalTokens"> & {
      totalTokens?: number;
      billableTurnId?: string;
    },
  ): UsageRecord | null {
    const now = new Date();
    const ts = now.toISOString();
    const day = ts.slice(0, 10);
    const month = ts.slice(0, 7);
    const inputTokens = Math.max(0, Math.floor(input.inputTokens || 0));
    const outputTokens = Math.max(0, Math.floor(input.outputTokens || 0));
    const cachedTokens = Math.max(0, Math.floor(input.cachedTokens || 0));
    const cacheWriteTokens = Math.max(0, Math.floor(input.cacheWriteTokens || 0));
    const totalTokens = Math.max(0, Math.floor(input.totalTokens ?? inputTokens + outputTokens));

    // P0-02 + P0-R3-01 + P0-R5-01: Assign deterministic targetCommitSeq BEFORE writing so partial (.bak-ok, primary-fail)
    // crashes are 100% idempotent on restart and NEVER double-bill!
    const nextLedger: QuotaLedgerFile = {
      ...this.ledger,
      byKeyDay: { ...this.ledger.byKeyDay },
      byKeyMonth: { ...this.ledger.byKeyMonth },
      byKeyTotal: { ...this.ledger.byKeyTotal },
    };
    const turnIdsToClear: string[] = [];
    let maxPendingSeq = this.ledger.commitSeq;
    for (const pending of this.pendingLedgerDeltas) {
      if (pending.turnId) turnIdsToClear.push(pending.turnId);
      if (pending.targetCommitSeq <= this.ledger.commitSeq) continue;
      maxPendingSeq = Math.max(maxPendingSeq, pending.targetCommitSeq);
      this.applyUsageToLedger(nextLedger, pending.keyId, pending.day, pending.month, pending.totalTokens, pending.requests);
    }
    if (input.billableTurnId) turnIdsToClear.push(input.billableTurnId);
    const targetCommitSeq = Math.max(this.ledger.commitSeq, maxPendingSeq) + 1;
    this.applyUsageToLedger(nextLedger, input.keyId, day, month, totalTokens, 1);
    try {
      this.persistLedgerWithBackup(nextLedger, targetCommitSeq);
      this.ledger = nextLedger;
      this.pendingLedgerDeltas = [];
      for (const tid of turnIdsToClear) {
        this.trackedInflightTurns.delete(tid);
      }
      if (this.unreconciledTurnIds.size === 0) {
        this.ledgerWriteFailed = false;
      }
      this.persistPendingDeltasFileBestEffort();
      try {
        this.persistInflightTurns();
      } catch {
        // non-fatal
      }
    } catch (err) {
      this.queuePendingLedgerDelta({
        id: input.billableTurnId || `pd_${crypto.randomBytes(5).toString("hex")}`,
        ...(input.billableTurnId ? { turnId: input.billableTurnId } : {}),
        targetCommitSeq,
        keyId: input.keyId,
        day,
        month,
        totalTokens,
        requests: 1,
      });
      this.ledgerWriteFailed = true;
      throw err;
    }

    if (!this.config.switches.recordUsageMetrics) return null;

    const rec: UsageRecord = {
      id: `usg_${crypto.randomBytes(5).toString("hex")}`,
      ts,
      day,
      month,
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
      inputTokens,
      outputTokens,
      cachedTokens,
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      totalTokens,
      ...(input.contextTokens !== undefined && Number.isFinite(input.contextTokens) && input.contextTokens > 0
        ? { contextTokens: Math.floor(input.contextTokens) }
        : {}),
      durationMs: Math.max(0, Math.floor(input.durationMs || 0)),
      status: input.status,
    };
    // Write detail log independently from quota ledger (P0-R2-01)
    try {
      appendJsonl(path.join(this.logsDir, `usage-${day}.jsonl`), rec);
      this.usageRecordsCache.push(rec);
      if (this.usageRecordsCache.length > 10_000) {
        this.usageRecordsCache.shift();
      }
    } catch {
      // detail log failure does not invalidate already-committed quota ledger
    }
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
      keepText && (input.promptPreview.length > maxPrompt || input.responsePreview.length > maxResp);

    const entry: SessionTranscriptEntry = {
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
      promptPreview: keepText ? input.promptPreview.slice(0, maxPrompt) : "[Transcript recording disabled]",
      responsePreview: keepText ? input.responsePreview.slice(0, maxResp) : "[Transcript recording disabled]",
      toolsUsed: input.toolsUsed.slice(0, 100),
      inputTokens: Math.max(0, Math.floor(input.inputTokens || 0)),
      outputTokens: Math.max(0, Math.floor(input.outputTokens || 0)),
      cachedTokens: Math.max(0, Math.floor(input.cachedTokens || 0)),
      ...(input.cacheWriteTokens !== undefined &&
      Number.isFinite(input.cacheWriteTokens) &&
      input.cacheWriteTokens > 0
        ? { cacheWriteTokens: Math.floor(input.cacheWriteTokens) }
        : {}),
      totalTokens: Math.max(0, Math.floor(input.totalTokens || 0)),
      ...(input.contextTokens !== undefined && Number.isFinite(input.contextTokens) && input.contextTokens > 0
        ? { contextTokens: Math.floor(input.contextTokens) }
        : {}),
      durationMs: Math.max(0, Math.floor(input.durationMs || 0)),
      status: input.status,
      transcriptRecorded: keepText,
      ...(truncated ? { truncated: true } : {}),
    };

    // P0-06: Daily rotated sessions-YYYY-MM-DD.jsonl (pruned automatically by retentionDays!)
    appendJsonl(path.join(this.logsDir, `sessions-${day}.jsonl`), entry);
    this.pushSessionToCache(entry);
    return entry;
  }

  private readonly auditDedupWindow = new Map<string, { lastRecordedMs: number; suppressed: number }>();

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
    let effectiveDetail = detail.slice(0, 1000);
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
        effectiveDetail = `${effectiveDetail} (+${prev.suppressed} repeated in last 5m)`.slice(0, 1000);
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
    this.rolloverLedgerIfNeeded(this.ledger);
    const gq = this.getGlobalQuota();
    const rec = keyId ? this.getApiKeyById(keyId) : undefined;
    const keyDayTokens = keyId ? (this.ledger.byKeyDay[keyId] ?? 0) : this.ledger.globalDayTokens;
    const keyMonthTokens = keyId ? (this.ledger.byKeyMonth[keyId] ?? 0) : this.ledger.globalMonthTokens;
    const keyDayRequests = keyId
      ? this.usageRecordsCache.filter((u) => u.keyId === keyId && u.day === this.ledger.day).length
      : this.ledger.globalDayRequests;
    const keyMonthRequests = keyId
      ? this.usageRecordsCache.filter((u) => u.keyId === keyId && u.month === this.ledger.month).length
      : this.ledger.globalMonthRequests;

    let outSum = 0;
    let durSecSum = 0;
    let inSum = 0;
    let cachedSum = 0;
    let lastTurnTps = 0;
    let lastTurnCacheHitRate = 0;
    const cutoff24hMs = Date.now() - 24 * 60 * 60 * 1000;
    for (const u of this.usageRecordsCache) {
      if (keyId && u.keyId !== keyId) continue;
      // P2-04: Compute 24h average speed and cache hit strictly within the last 24 hours
      const tsMs = Date.parse(u.ts);
      if (Number.isFinite(tsMs) && tsMs < cutoff24hMs) continue;
      inSum += u.inputTokens;
      cachedSum += u.cachedTokens;
      if (u.outputTokens > 0 && u.durationMs > 0) {
        outSum += u.outputTokens;
        durSecSum += u.durationMs / 1000;
        lastTurnTps = Math.round((u.outputTokens / (u.durationMs / 1000)) * 10) / 10;
      }
      if (u.inputTokens > 0) {
        const denom = Math.max(u.inputTokens, u.cachedTokens);
        lastTurnCacheHitRate = Math.min(100, Math.round((u.cachedTokens / denom) * 1000) / 10);
      }
    }
    const avgTokensPerSec = durSecSum > 0 ? Math.round((outSum / durSecSum) * 10) / 10 : 0;
    const cacheDenom = Math.max(inSum, cachedSum);
    const cacheHitRate = cacheDenom > 0 ? Math.min(100, Math.round((cachedSum / cacheDenom) * 1000) / 10) : 0;

    return {
      keyId: rec?.keyId ?? keyId ?? "legacy",
      keyName: rec?.name ?? "Legacy Device",
      enforceQuotas: this.config.switches.enforceQuotas,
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
      avgTokensPerSec,
      lastTurnTps,
      cacheHitRate,
      lastTurnCacheHitRate,
    };
  }

  private resolveAnalyticsWindow(
    input: number | UsageTimeRangeQuery | undefined,
    records: readonly UsageRecord[],
  ): {
    rangeKey: string;
    startMs: number;
    endMs: number;
    prevStartMs: number | null;
    prevEndMs: number | null;
    tzOffsetMin: number;
    unit: "1h" | "1d";
  } {
    const q: UsageTimeRangeQuery = typeof input === "number" ? { days: input } : (input ?? {});
    const nowMs = Date.now();
    // tzOffsetMin follows JS Date.prototype.getTimezoneOffset() convention (e.g. -480 for UTC+8, 0 for UTC)
    const tzOffsetMin =
      typeof q.tzOffsetMin === "number" && Number.isFinite(q.tzOffsetMin)
        ? Math.max(-840, Math.min(840, Math.trunc(q.tzOffsetMin)))
        : 0;
    const shiftMs = -tzOffsetMin * 60_000; // add to UTC ms to get local-as-UTC ms

    const localMidnightUtcMs = (utcMs: number, dayDelta = 0): number => {
      const d = new Date(utcMs + shiftMs);
      const localDayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + dayDelta);
      return localDayStart - shiftMs;
    };
    const localMonthStartUtcMs = (utcMs: number, monthDelta = 0): number => {
      const d = new Date(utcMs + shiftMs);
      const localStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + monthDelta, 1);
      return localStart - shiftMs;
    };

    const rawRange = (q.range || "").trim().toLowerCase();
    let rangeKey = rawRange || (q.days ? `${Math.max(1, Math.min(365, Math.floor(q.days)))}d` : "14d");
    let startMs = localMidnightUtcMs(nowMs, -13);
    let endMs = localMidnightUtcMs(nowMs, 1);
    let hasPrev = true;

    if (rangeKey === "custom" && typeof q.from === "number" && typeof q.to === "number" && Number.isFinite(q.from) && Number.isFinite(q.to) && q.to > q.from) {
      startMs = Math.floor(q.from);
      endMs = Math.floor(q.to);
    } else if (rangeKey === "today") {
      startMs = localMidnightUtcMs(nowMs, 0);
      endMs = localMidnightUtcMs(nowMs, 1);
    } else if (rangeKey === "yesterday") {
      startMs = localMidnightUtcMs(nowMs, -1);
      endMs = localMidnightUtcMs(nowMs, 0);
    } else if (rangeKey === "24h" || rangeKey === "1d") {
      rangeKey = "24h";
      endMs = nowMs;
      startMs = nowMs - 24 * 3_600_000;
    } else if (rangeKey === "month") {
      startMs = localMonthStartUtcMs(nowMs, 0);
      endMs = localMidnightUtcMs(nowMs, 1);
    } else if (rangeKey === "lastmonth") {
      startMs = localMonthStartUtcMs(nowMs, -1);
      endMs = localMonthStartUtcMs(nowMs, 0);
    } else if (rangeKey === "all") {
      let earliest = localMidnightUtcMs(nowMs, -13);
      for (const r of records) {
        const ms = Date.parse(r.ts);
        if (Number.isFinite(ms) && ms < earliest) earliest = ms;
      }
      startMs = localMidnightUtcMs(earliest, 0);
      endMs = localMidnightUtcMs(nowMs, 1);
      hasPrev = false;
    } else {
      const m = /^(\d+)d$/.exec(rangeKey);
      const dCount = m ? Math.max(1, Math.min(365, Number(m[1]))) : Math.max(1, Math.min(365, Math.floor(q.days ?? 14)));
      rangeKey = `${dCount}d`;
      startMs = localMidnightUtcMs(nowMs, -(dCount - 1));
      endMs = localMidnightUtcMs(nowMs, 1);
    }

    const spanMs = Math.max(60_000, endMs - startMs);
    const prevEndMs = hasPrev ? startMs : null;
    const prevStartMs = hasPrev ? startMs - spanMs : null;
    const unit: "1h" | "1d" = spanMs <= 48 * 3_600_000 ? "1h" : "1d";

    return { rangeKey, startMs, endMs, prevStartMs, prevEndMs, tzOffsetMin, unit };
  }

  getUsageAnalytics(rangeInput: number | UsageTimeRangeQuery = 14) {
    this.rolloverLedgerIfNeeded(this.ledger);
    const win = this.resolveAnalyticsWindow(rangeInput, this.usageRecordsCache);
    const shiftMs = -win.tzOffsetMin * 60_000;
    const fmtLocalDay = (utcMs: number): string => {
      const d = new Date(utcMs + shiftMs);
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
    };
    const fmtLocalHourKey = (utcMs: number): { key: string; label: string; shortLabel: string } => {
      const d = new Date(utcMs + shiftMs);
      const y = d.getUTCFullYear();
      const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
      const da = String(d.getUTCDate()).padStart(2, "0");
      const hh = String(d.getUTCHours()).padStart(2, "0");
      return {
        key: `${y}-${mo}-${da} ${hh}`,
        label: `${mo}-${da} ${hh}:00`,
        shortLabel: `${hh}:00`,
      };
    };

    type BucketRow = {
      key: string;
      day: string;
      label: string;
      shortLabel: string;
      inputTokens: number;
      uncachedInputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      totalTokens: number;
      requests: number;
      errorRequests: number;
      durationMsSum: number;
      durationCount: number;
      inputCostUsd: number;
      cachedCostUsd: number;
      outputCostUsd: number;
      costUsd: number;
      savedCostUsd: number;
    };

    const buckets = new Map<string, BucketRow>();
    const makeBucket = (key: string, day: string, label: string, shortLabel: string): BucketRow => ({
      key,
      day,
      label,
      shortLabel,
      inputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      requests: 0,
      errorRequests: 0,
      durationMsSum: 0,
      durationCount: 0,
      inputCostUsd: 0,
      cachedCostUsd: 0,
      outputCostUsd: 0,
      costUsd: 0,
      savedCostUsd: 0,
    });

    if (win.unit === "1h") {
      const firstHour = Math.floor((win.startMs + shiftMs) / 3_600_000) * 3_600_000 - shiftMs;
      const maxSteps = 50;
      for (let t = firstHour, n = 0; t < win.endMs && n < maxSteps; t += 3_600_000, n += 1) {
        const hk = fmtLocalHourKey(t);
        buckets.set(hk.key, makeBucket(hk.key, fmtLocalDay(t), hk.label, hk.shortLabel));
      }
    } else {
      const startDayLocal = new Date(win.startMs + shiftMs);
      let curLocalMid = Date.UTC(
        startDayLocal.getUTCFullYear(),
        startDayLocal.getUTCMonth(),
        startDayLocal.getUTCDate(),
      );
      const endLocalMs = win.endMs + shiftMs;
      const maxDays = 366;
      for (let n = 0; curLocalMid < endLocalMs && n < maxDays; n += 1) {
        const utcMs = curLocalMid - shiftMs;
        const dayStr = fmtLocalDay(utcMs);
        buckets.set(dayStr, makeBucket(dayStr, dayStr, dayStr, dayStr.slice(5)));
        curLocalMid += 86_400_000;
      }
    }

    const hourlyBuckets = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      label: `${String(hour).padStart(2, "0")}:00`,
      requests: 0,
      totalTokens: 0,
      costUsd: 0,
      errorRequests: 0,
    }));

    type GroupAcc = {
      inputTokens: number;
      uncachedInputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      totalTokens: number;
      requests: number;
      errorRequests: number;
      durationMsSum: number;
      durationCount: number;
      outputForRateSum: number;
      rateDurationMsSum: number;
      inputCostUsd: number;
      cachedCostUsd: number;
      outputCostUsd: number;
      costUsd: number;
      savedCostUsd: number;
    };

    const byEngine = new Map<string, GroupAcc & { engine: string }>();
    const byModel = new Map<string, GroupAcc & { model: string; engine: string }>();
    const byKey = new Map<string, GroupAcc & { keyId: string; keyName: string }>();
    const byAccount = new Map<string, GroupAcc & { engine: string; accountId: string }>();
    const byDevice = new Map<
      string,
      {
        clientId: string;
        deviceName: string;
        clientIp: string;
        keyName: string;
        requests: number;
        totalTokens: number;
        costUsd: number;
        savedCostUsd: number;
        errorRequests: number;
        lastSeenAt: string;
      }
    >();
    const tariffs = new Map<
      string,
      {
        engine: string;
        model: string;
        longContext: boolean;
        priced: boolean;
        rates: { inputPerM: number; cachedPerM: number; outputPerM: number };
        requests: number;
        uncachedInputTokens: number;
        cachedTokens: number;
        outputTokens: number;
        costUsd: number;
        savedCostUsd: number;
      }
    >();
    const unpricedSet = new Set<string>();

    let winInput = 0;
    let winUncachedInput = 0;
    let winOutput = 0;
    let winCached = 0;
    let winTotal = 0;
    let winRequests = 0;
    let winOk = 0;
    let winError = 0;
    let winInterrupted = 0;
    let winDurSec = 0;
    let winRateOutput = 0;
    let peakTokensPerSec = 0;
    let peakContextTokens = 0;
    let contextInputSum = 0;
    let contextTurns = 0;
    let winInputCostUsd = 0;
    let winCachedCostUsd = 0;
    let winOutputCostUsd = 0;
    let winCostUsd = 0;
    let winSavedCostUsd = 0;
    let winUnpricedRequests = 0;

    let prevTokens = 0;
    let prevCostUsd = 0;
    let prevRequests = 0;

    let todayCostUsd = 0;
    let todaySavedCostUsd = 0;
    let monthCostUsd = 0;
    let monthSavedCostUsd = 0;
    let monthInput = 0;
    let monthOutput = 0;
    let monthCached = 0;

    const durationsMs: number[] = [];
    const curMonth = this.ledger.month;
    const curDay = this.ledger.day;

    for (const u of this.usageRecordsCache) {
      const tsMs = Date.parse(u.ts);
      const priced = priceUsageRecord({
        engine: u.engine,
        model: u.model,
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        cachedTokens: u.cachedTokens,
        cacheWriteTokens: u.cacheWriteTokens,
        contextTokens: u.contextTokens,
      });

      if (u.day === curDay) {
        todayCostUsd += priced.totalCostUsd;
        todaySavedCostUsd += priced.savedCostUsd;
      }
      if (u.month === curMonth) {
        monthInput += u.inputTokens;
        monthOutput += u.outputTokens;
        monthCached += u.cachedTokens;
        monthCostUsd += priced.totalCostUsd;
        monthSavedCostUsd += priced.savedCostUsd;
      }

      if (!Number.isFinite(tsMs)) continue;

      if (win.prevStartMs !== null && win.prevEndMs !== null && tsMs >= win.prevStartMs && tsMs < win.prevEndMs) {
        prevTokens += u.totalTokens;
        prevCostUsd += priced.totalCostUsd;
        prevRequests += 1;
      }

      if (tsMs < win.startMs || tsMs >= win.endMs) continue;

      winInput += u.inputTokens;
      winUncachedInput += priced.uncachedInputTokens;
      winOutput += u.outputTokens;
      winCached += priced.cachedTokens;
      winTotal += u.totalTokens;
      winRequests += 1;
      winInputCostUsd += priced.inputCostUsd;
      winCachedCostUsd += priced.cachedCostUsd;
      winOutputCostUsd += priced.outputCostUsd;
      winCostUsd += priced.totalCostUsd;
      winSavedCostUsd += priced.savedCostUsd;
      if (!priced.priced) {
        winUnpricedRequests += 1;
        if (u.model) unpricedSet.add(u.model);
      }

      const isErr = u.status === "error";
      if (u.status === "ok") winOk += 1;
      else if (u.status === "interrupted") winInterrupted += 1;
      else winError += 1;

      const localHour = new Date(tsMs + shiftMs).getUTCHours();
      if (localHour >= 0 && localHour < 24) {
        hourlyBuckets[localHour]!.requests += 1;
        hourlyBuckets[localHour]!.totalTokens += u.totalTokens;
        hourlyBuckets[localHour]!.costUsd += priced.totalCostUsd;
        if (isErr) hourlyBuckets[localHour]!.errorRequests += 1;
      }

      const turnContextTokens =
        typeof u.contextTokens === "number" && Number.isFinite(u.contextTokens) && u.contextTokens > 0
          ? u.contextTokens
          : u.inputTokens;
      if (turnContextTokens > 0) {
        contextInputSum += turnContextTokens;
        contextTurns += 1;
        if (turnContextTokens > peakContextTokens) peakContextTokens = turnContextTokens;
      }
      if (u.durationMs > 0) {
        durationsMs.push(u.durationMs);
      }
      if (u.outputTokens > 0 && u.durationMs > 0) {
        const sec = u.durationMs / 1000;
        winDurSec += sec;
        winRateOutput += u.outputTokens;
        const tps = u.outputTokens / sec;
        if (tps > peakTokensPerSec) peakTokensPerSec = tps;
      }

      const bKey = win.unit === "1h" ? fmtLocalHourKey(tsMs).key : fmtLocalDay(tsMs);
      let b = buckets.get(bKey);
      if (!b) {
        const hk = fmtLocalHourKey(tsMs);
        const dayStr = fmtLocalDay(tsMs);
        b = makeBucket(bKey, dayStr, win.unit === "1h" ? hk.label : dayStr, win.unit === "1h" ? hk.shortLabel : dayStr.slice(5));
        buckets.set(bKey, b);
      }
      b.inputTokens += u.inputTokens;
      b.uncachedInputTokens += priced.uncachedInputTokens;
      b.outputTokens += u.outputTokens;
      b.cachedTokens += priced.cachedTokens;
      b.totalTokens += u.totalTokens;
      b.requests += 1;
      b.inputCostUsd += priced.inputCostUsd;
      b.cachedCostUsd += priced.cachedCostUsd;
      b.outputCostUsd += priced.outputCostUsd;
      b.costUsd += priced.totalCostUsd;
      b.savedCostUsd += priced.savedCostUsd;
      if (isErr) b.errorRequests += 1;
      if (u.durationMs > 0) {
        b.durationMsSum += u.durationMs;
        b.durationCount += 1;
      }

      const accum = (row: GroupAcc) => {
        row.inputTokens += u.inputTokens;
        row.uncachedInputTokens += priced.uncachedInputTokens;
        row.outputTokens += u.outputTokens;
        row.cachedTokens += priced.cachedTokens;
        row.totalTokens += u.totalTokens;
        row.requests += 1;
        row.inputCostUsd += priced.inputCostUsd;
        row.cachedCostUsd += priced.cachedCostUsd;
        row.outputCostUsd += priced.outputCostUsd;
        row.costUsd += priced.totalCostUsd;
        row.savedCostUsd += priced.savedCostUsd;
        if (isErr) row.errorRequests += 1;
        if (u.durationMs > 0) {
          row.durationMsSum += u.durationMs;
          row.durationCount += 1;
        }
        if (u.outputTokens > 0 && u.durationMs > 0) {
          row.rateDurationMsSum += u.durationMs;
          row.outputForRateSum += u.outputTokens;
        }
      };
      const emptyGroup = (): GroupAcc => ({
        inputTokens: 0,
        uncachedInputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        requests: 0,
        errorRequests: 0,
        durationMsSum: 0,
        durationCount: 0,
        outputForRateSum: 0,
        rateDurationMsSum: 0,
        inputCostUsd: 0,
        cachedCostUsd: 0,
        outputCostUsd: 0,
        costUsd: 0,
        savedCostUsd: 0,
      });

      const eng = byEngine.get(u.engine) ?? { engine: u.engine, ...emptyGroup() };
      accum(eng);
      byEngine.set(u.engine, eng);

      const mKey = `${u.engine}:${u.model}`;
      const mod = byModel.get(mKey) ?? { model: u.model, engine: u.engine, ...emptyGroup() };
      accum(mod);
      byModel.set(mKey, mod);

      const kRec = byKey.get(u.keyId) ?? { keyId: u.keyId, keyName: u.keyName, ...emptyGroup() };
      accum(kRec);
      byKey.set(u.keyId, kRec);

      const acctId = u.accountId || "default";
      const aKey = `${u.engine}:${acctId}`;
      const aRec = byAccount.get(aKey) ?? { engine: u.engine, accountId: acctId, ...emptyGroup() };
      accum(aRec);
      byAccount.set(aKey, aRec);

      const devKey = `${u.clientId || u.deviceName}|${u.keyId}`;
      const devRec = byDevice.get(devKey) ?? {
        clientId: u.clientId,
        deviceName: u.deviceName,
        clientIp: u.clientIp,
        keyName: u.keyName,
        requests: 0,
        totalTokens: 0,
        costUsd: 0,
        savedCostUsd: 0,
        errorRequests: 0,
        lastSeenAt: u.ts,
      };
      devRec.requests += 1;
      devRec.totalTokens += u.totalTokens;
      devRec.costUsd += priced.totalCostUsd;
      devRec.savedCostUsd += priced.savedCostUsd;
      if (isErr) devRec.errorRequests += 1;
      if (u.ts > devRec.lastSeenAt) {
        devRec.lastSeenAt = u.ts;
        devRec.clientIp = u.clientIp;
      }
      byDevice.set(devKey, devRec);

      const tKey = `${u.engine}:${u.model}:${priced.longContext ? "long" : "std"}`;
      const tRow = tariffs.get(tKey) ?? {
        engine: u.engine,
        model: u.model,
        longContext: priced.longContext,
        priced: priced.priced,
        rates: {
          inputPerM: priced.rateInputPerM,
          cachedPerM: priced.rateCachedPerM,
          outputPerM: priced.rateOutputPerM,
        },
        requests: 0,
        uncachedInputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        savedCostUsd: 0,
      };
      tRow.requests += 1;
      tRow.uncachedInputTokens += priced.uncachedInputTokens;
      tRow.cachedTokens += priced.cachedTokens;
      tRow.outputTokens += priced.outputTokens;
      tRow.costUsd += priced.totalCostUsd;
      tRow.savedCostUsd += priced.savedCostUsd;
      tariffs.set(tKey, tRow);
    }

    const roundUsd = (v: number) => Math.round(v * 1_000_000) / 1_000_000;
    const enrichGroup = <T extends GroupAcc>(row: T) => {
      const denom = Math.max(row.inputTokens, row.cachedTokens);
      const cacheHitRate = denom > 0 ? Math.min(100, Math.round((row.cachedTokens / denom) * 1000) / 10) : 0;
      const avgTokensPerSec =
        row.rateDurationMsSum > 0
          ? Math.round((row.outputForRateSum / (row.rateDurationMsSum / 1000)) * 10) / 10
          : 0;
      const avgDurationMs = row.durationCount > 0 ? Math.round(row.durationMsSum / row.durationCount) : 0;
      const successRate =
        row.requests > 0 ? Math.round(((row.requests - row.errorRequests) / row.requests) * 1000) / 10 : 100;
      const { durationMsSum: _d, durationCount: _dc, outputForRateSum: _o, rateDurationMsSum: _rd, ...rest } = row;
      return {
        ...rest,
        inputCostUsd: roundUsd(row.inputCostUsd),
        cachedCostUsd: roundUsd(row.cachedCostUsd),
        outputCostUsd: roundUsd(row.outputCostUsd),
        costUsd: roundUsd(row.costUsd),
        savedCostUsd: roundUsd(row.savedCostUsd),
        cacheHitRate,
        avgTokensPerSec,
        avgDurationMs,
        successRate,
      };
    };

    durationsMs.sort((a, b) => a - b);
    const pct = (p: number) =>
      durationsMs.length > 0 ? durationsMs[Math.min(durationsMs.length - 1, Math.floor((durationsMs.length - 1) * p))]! : 0;
    const avgDurationMs =
      durationsMs.length > 0 ? Math.round(durationsMs.reduce((a, b) => a + b, 0) / durationsMs.length) : 0;

    const winCacheDenom = Math.max(winInput, winCached);
    const cacheHitRate =
      winCacheDenom > 0 ? Math.min(100, Math.round((winCached / winCacheDenom) * 1000) / 10) : 0;
    const avgTokensPerSec = winDurSec > 0 ? Math.round((winRateOutput / winDurSec) * 10) / 10 : 0;
    const avgContextTokens = contextTurns > 0 ? Math.round(contextInputSum / contextTurns) : 0;
    const successRate = winRequests > 0 ? Math.round(((winRequests - winError) / winRequests) * 1000) / 10 : 100;
    const avgTokensPerRequest = winRequests > 0 ? Math.round(winTotal / winRequests) : 0;
    const winGrossCostUsd = winCostUsd + winSavedCostUsd;
    const cacheSavingsPct =
      winGrossCostUsd > 0 ? Math.round((winSavedCostUsd / winGrossCostUsd) * 1000) / 10 : 0;
    const effectiveInputRatePerM =
      winCacheDenom > 0 ? Math.round(((winInputCostUsd + winCachedCostUsd) / (winCacheDenom / 1e6)) * 1000) / 1000 : 0;
    const baseInputRatePerM =
      winCacheDenom > 0
        ? Math.round(((winInputCostUsd + winCachedCostUsd + winSavedCostUsd) / (winCacheDenom / 1e6)) * 1000) / 1000
        : 0;

    const tokDelta = win.prevStartMs !== null && prevTokens > 0 ? (winTotal - prevTokens) / prevTokens : null;
    const costDelta = win.prevStartMs !== null && prevCostUsd > 0 ? (winCostUsd - prevCostUsd) / prevCostUsd : null;

    const dailySeries = [...buckets.values()].map((d) => {
      const denom = Math.max(d.inputTokens, d.cachedTokens);
      return {
        key: d.key,
        day: d.day,
        label: d.label,
        shortLabel: d.shortLabel,
        inputTokens: d.inputTokens,
        uncachedInputTokens: d.uncachedInputTokens,
        outputTokens: d.outputTokens,
        cachedTokens: d.cachedTokens,
        totalTokens: d.totalTokens,
        requests: d.requests,
        errorRequests: d.errorRequests,
        avgDurationMs: d.durationCount > 0 ? Math.round(d.durationMsSum / d.durationCount) : 0,
        cacheHitRate: denom > 0 ? Math.min(100, Math.round((d.cachedTokens / denom) * 1000) / 10) : 0,
        inputCostUsd: roundUsd(d.inputCostUsd),
        cachedCostUsd: roundUsd(d.cachedCostUsd),
        outputCostUsd: roundUsd(d.outputCostUsd),
        costUsd: roundUsd(d.costUsd),
        savedCostUsd: roundUsd(d.savedCostUsd),
      };
    });

    const sortedModels = [...byModel.values()].sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens).map(enrichGroup);

    return {
      range: {
        key: win.rangeKey,
        startMs: win.startMs,
        endMs: win.endMs,
        prevStartMs: win.prevStartMs,
        prevEndMs: win.prevEndMs,
        tzOffsetMin: win.tzOffsetMin,
        unit: win.unit,
      },
      summary: {
        todayTokens: this.ledger.globalDayTokens,
        todayRequests: this.ledger.globalDayRequests,
        todayCostUsd: roundUsd(todayCostUsd),
        todaySavedCostUsd: roundUsd(todaySavedCostUsd),
        monthTokens: this.ledger.globalMonthTokens,
        monthRequests: this.ledger.globalMonthRequests,
        monthCostUsd: roundUsd(monthCostUsd),
        monthSavedCostUsd: roundUsd(monthSavedCostUsd),
        monthInputTokens: monthInput,
        monthOutputTokens: monthOutput,
        monthCachedTokens: monthCached,
        totalInputTokens: winInput,
        uncachedInputTokens: winUncachedInput,
        totalOutputTokens: winOutput,
        totalCachedTokens: winCached,
        totalTokens: Math.max(winTotal, this.ledger.globalMonthTokens),
        totalRequests: Math.max(winRequests, this.ledger.globalMonthRequests),
        windowTokens: winTotal,
        windowRequests: winRequests,
        windowCostUsd: roundUsd(winCostUsd),
        inputCostUsd: roundUsd(winInputCostUsd),
        cachedCostUsd: roundUsd(winCachedCostUsd),
        outputCostUsd: roundUsd(winOutputCostUsd),
        savedCostUsd: roundUsd(winSavedCostUsd),
        grossCostUsd: roundUsd(winGrossCostUsd),
        cacheSavingsPct,
        prevTokens,
        prevCostUsd: roundUsd(prevCostUsd),
        prevRequests,
        tokDelta,
        costDelta,
        unpricedRequests: winUnpricedRequests,
        unpricedModels: [...unpricedSet].sort(),
        okRequests: winOk,
        errorRequests: winError,
        interruptedRequests: winInterrupted,
        successRate,
        cacheHitRate,
        avgTokensPerSec,
        peakTokensPerSec: Math.round(peakTokensPerSec * 10) / 10,
        avgContextTokens,
        peakContextTokens,
        avgDurationMs,
        p50DurationMs: pct(0.5),
        p95DurationMs: pct(0.95),
        avgTokensPerRequest,
        activeDaysCount: dailySeries.filter((d) => d.requests > 0).length,
        globalQuota: this.getGlobalQuota(),
      },
      cacheOverview: {
        hitRate: cacheHitRate,
        cachedTokens: winCached,
        uncachedInputTokens: winUncachedInput,
        totalInputTokens: winInput,
        savedCostUsd: roundUsd(winSavedCostUsd),
        grossCostUsd: roundUsd(winGrossCostUsd),
        costReductionPct: cacheSavingsPct,
        effectiveInputRatePerM,
        baseInputRatePerM,
        byModel: sortedModels.slice(0, 6).map((m) => ({
          engine: m.engine,
          model: m.model,
          requests: m.requests,
          inputTokens: m.inputTokens,
          cachedTokens: m.cachedTokens,
          cacheHitRate: m.cacheHitRate,
          savedCostUsd: m.savedCostUsd,
          costUsd: m.costUsd,
        })),
      },
      tariffs: [...tariffs.values()]
        .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests)
        .map((r) => ({ ...r, costUsd: roundUsd(r.costUsd), savedCostUsd: roundUsd(r.savedCostUsd) })),
      dailySeries,
      hourlySeries: hourlyBuckets.map((h) => ({ ...h, costUsd: roundUsd(h.costUsd) })),
      byStatus: { ok: winOk, error: winError, interrupted: winInterrupted },
      byEngine: [...byEngine.values()].sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens).map(enrichGroup),
      byModel: sortedModels,
      byKey: [...byKey.values()].sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens).map(enrichGroup),
      byAccount: [...byAccount.values()].sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens).map(enrichGroup),
      byDevice: [...byDevice.values()]
        .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens)
        .slice(0, 30)
        .map((d) => ({ ...d, costUsd: roundUsd(d.costUsd), savedCostUsd: roundUsd(d.savedCostUsd) })),
      recent: this.usageRecordsCache.slice(-100).reverse(),
    };
  }

  queryUsageRecords(filter?: {
    range?: string;
    days?: number;
    from?: number;
    to?: number;
    tzOffsetMin?: number;
    engine?: string;
    model?: string;
    keyId?: string;
    status?: string;
    q?: string;
    page?: number;
    pageSize?: number;
  }) {
    const win = this.resolveAnalyticsWindow(
      {
        range: filter?.range,
        days: filter?.days ?? 30,
        from: filter?.from,
        to: filter?.to,
        tzOffsetMin: filter?.tzOffsetMin,
      },
      this.usageRecordsCache,
    );
    const needle = (filter?.q ?? "").trim().toLowerCase();
    const filtered: Array<UsageRecord & { costUsd: number; savedCostUsd: number; priced: boolean }> = [];
    for (let i = this.usageRecordsCache.length - 1; i >= 0; i -= 1) {
      const u = this.usageRecordsCache[i]!;
      const tsMs = Date.parse(u.ts);
      if (!Number.isFinite(tsMs) || tsMs < win.startMs || tsMs >= win.endMs) continue;
      if (filter?.engine && u.engine !== filter.engine) continue;
      if (filter?.model && u.model !== filter.model) continue;
      if (filter?.keyId && u.keyId !== filter.keyId) continue;
      if (filter?.status && u.status !== filter.status) continue;
      if (needle) {
        const hay = `${u.keyName} ${u.deviceName} ${u.clientIp} ${u.engine} ${u.accountId ?? ""} ${u.model} ${u.threadId} ${u.status}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      const p = priceUsageRecord({
        engine: u.engine,
        model: u.model,
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        cachedTokens: u.cachedTokens,
        cacheWriteTokens: u.cacheWriteTokens,
        contextTokens: u.contextTokens,
      });
      filtered.push({
        ...u,
        costUsd: Math.round(p.totalCostUsd * 1_000_000) / 1_000_000,
        savedCostUsd: Math.round(p.savedCostUsd * 1_000_000) / 1_000_000,
        priced: p.priced,
      });
    }
    const pageSize = Math.max(10, Math.min(5000, filter?.pageSize ?? 25));
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.max(1, Math.min(totalPages, filter?.page ?? 1));
    const start = (page - 1) * pageSize;
    return {
      items: filtered.slice(start, start + pageSize),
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
    const win = this.resolveAnalyticsWindow(
      {
        range: filter?.range,
        days: filter?.days ?? 30,
        from: filter?.from,
        to: filter?.to,
        tzOffsetMin: filter?.tzOffsetMin,
      },
      this.usageRecordsCache,
    );
    return { startMs: win.startMs, endMs: win.endMs, unboundedStart: false };
  }

  /**
   * Streams matching usage records directly from daily `usage-YYYY-MM-DD.jsonl` files on disk
   * line-by-line in consistent chronological order (constant memory, supports full `range=all`
   * with optional `from`/`to` beyond the 10k in-memory cache, aborts immediately on disconnect).
   */
  async streamUsageRecordsForExport(
    filter: (UsageTimeRangeQuery & {
      engine?: string;
      model?: string;
      keyId?: string;
      status?: string;
      q?: string;
      maxRows?: number;
      isAborted?: () => boolean;
    }) | undefined,
    onRecord: (
      rec: UsageRecord & { costUsd: number; savedCostUsd: number; priced: boolean },
    ) => Promise<void> | void,
  ): Promise<{ exported: number; truncated: boolean }> {
    const win = this.resolveExportWindow(filter);
    const needle = (filter?.q ?? "").trim().toLowerCase();
    const maxRows =
      typeof filter?.maxRows === "number" && Number.isFinite(filter.maxRows) && filter.maxRows > 0
        ? Math.floor(filter.maxRows)
        : Number.POSITIVE_INFINITY;
    const isAborted = filter?.isAborted;
    const startDayStr = win.unboundedStart
      ? "0000-00-00"
      : new Date(win.startMs - 86_400_000).toISOString().slice(0, 10);
    const endDayStr = Number.isFinite(win.endMs)
      ? new Date(win.endMs + 86_400_000).toISOString().slice(0, 10)
      : "9999-99-99";

    const matchesFilter = (u: UsageRecord): boolean => {
      const tsMs = Date.parse(u.ts);
      if (!Number.isFinite(tsMs) || tsMs < win.startMs || tsMs >= win.endMs) return false;
      if (filter?.engine && u.engine !== filter.engine) return false;
      if (filter?.model && u.model !== filter.model) return false;
      if (filter?.keyId && u.keyId !== filter.keyId) return false;
      if (filter?.status && u.status !== filter.status) return false;
      if (needle) {
        const hay = `${u.keyName} ${u.deviceName} ${u.clientIp} ${u.engine} ${u.accountId ?? ""} ${u.model} ${u.threadId} ${u.status}`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    };

    const emitPriced = async (u: UsageRecord) => {
      const p = priceUsageRecord({
        engine: u.engine,
        model: u.model,
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        cachedTokens: u.cachedTokens,
        cacheWriteTokens: u.cacheWriteTokens,
        contextTokens: u.contextTokens,
      });
      await onRecord({
        ...u,
        costUsd: Math.round(p.totalCostUsd * 1_000_000) / 1_000_000,
        savedCostUsd: Math.round(p.savedCostUsd * 1_000_000) / 1_000_000,
        priced: p.priced,
      });
    };

    let exported = 0;
    let truncated = false;
    let foundDiskFiles = false;

    if (fs.existsSync(this.logsDir)) {
      const files = fs
        .readdirSync(this.logsDir)
        .filter((f) => /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
        .sort();
      for (const f of files) {
        if (isAborted?.()) break;
        const dayPart = f.slice(6, 16);
        if (dayPart < startDayStr || dayPart > endDayStr) continue;
        foundDiskFiles = true;
        const filePath = path.join(this.logsDir, f);
        const stream = fs.createReadStream(filePath, { encoding: "utf8" });
        const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
        try {
          for await (const rawLine of rl) {
            if (isAborted?.()) break;
            const line = rawLine.trim();
            if (!line) continue;
            let u: UsageRecord;
            try {
              u = JSON.parse(line) as UsageRecord;
            } catch {
              continue;
            }
            if (!matchesFilter(u)) continue;
            if (exported >= maxRows) {
              truncated = true;
              break;
            }
            await emitPriced(u);
            exported += 1;
          }
        } finally {
          rl.close();
          stream.destroy();
        }
        if (truncated || isAborted?.()) break;
      }
    }

    if (!foundDiskFiles && this.usageRecordsCache.length > 0) {
      for (let i = 0; i < this.usageRecordsCache.length; i += 1) {
        if (isAborted?.()) break;
        const u = this.usageRecordsCache[i]!;
        if (!matchesFilter(u)) continue;
        if (exported >= maxRows) {
          truncated = true;
          break;
        }
        await emitPriced(u);
        exported += 1;
      }
    }

    return { exported, truncated };
  }

  exportUsageRecordsAll(filter?: UsageTimeRangeQuery & {
    engine?: string;
    model?: string;
    keyId?: string;
    status?: string;
    q?: string;
    maxRows?: number;
  }): {
    items: Array<UsageRecord & { costUsd: number; savedCostUsd: number; priced: boolean }>;
    total: number;
    truncated: boolean;
  } {
    const win = this.resolveExportWindow(filter);
    const needle = (filter?.q ?? "").trim().toLowerCase();
    const maxRows = Math.max(1000, Math.min(100_000, filter?.maxRows ?? 100_000));
    const startDayStr = win.unboundedStart
      ? "0000-00-00"
      : new Date(win.startMs - 86_400_000).toISOString().slice(0, 10);
    const endDayStr = Number.isFinite(win.endMs)
      ? new Date(win.endMs + 86_400_000).toISOString().slice(0, 10)
      : "9999-99-99";

    const diskRecords: UsageRecord[] = [];
    if (fs.existsSync(this.logsDir)) {
      const files = fs
        .readdirSync(this.logsDir)
        .filter((f) => /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
        .sort()
        .reverse();
      for (const f of files) {
        const dayPart = f.slice(6, 16);
        if (dayPart < startDayStr || dayPart > endDayStr) continue;
        try {
          const raw = fs.readFileSync(path.join(this.logsDir, f), "utf8");
          const lines = raw.split(/\r?\n/);
          for (let i = lines.length - 1; i >= 0; i -= 1) {
            const line = lines[i]?.trim();
            if (!line) continue;
            try {
              diskRecords.push(JSON.parse(line) as UsageRecord);
            } catch {
              // skip malformed line
            }
          }
        } catch {
          // ignore unreadable log file
        }
      }
    }

    const source = diskRecords.length > 0 ? diskRecords : [...this.usageRecordsCache].reverse();
    const items: Array<UsageRecord & { costUsd: number; savedCostUsd: number; priced: boolean }> = [];
    let total = 0;
    for (const u of source) {
      const tsMs = Date.parse(u.ts);
      if (!Number.isFinite(tsMs) || tsMs < win.startMs || tsMs >= win.endMs) continue;
      if (filter?.engine && u.engine !== filter.engine) continue;
      if (filter?.model && u.model !== filter.model) continue;
      if (filter?.keyId && u.keyId !== filter.keyId) continue;
      if (filter?.status && u.status !== filter.status) continue;
      if (needle) {
        const hay = `${u.keyName} ${u.deviceName} ${u.clientIp} ${u.engine} ${u.accountId ?? ""} ${u.model} ${u.threadId} ${u.status}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      total += 1;
      if (items.length < maxRows) {
        const p = priceUsageRecord({
          engine: u.engine,
          model: u.model,
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          cachedTokens: u.cachedTokens,
          cacheWriteTokens: u.cacheWriteTokens,
          contextTokens: u.contextTokens,
        });
        items.push({
          ...u,
          costUsd: Math.round(p.totalCostUsd * 1_000_000) / 1_000_000,
          savedCostUsd: Math.round(p.savedCostUsd * 1_000_000) / 1_000_000,
          priced: p.priced,
        });
      }
    }
    return { items, total, truncated: total > maxRows };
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
    const slice = filtered.slice(start, start + pageSize);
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
    const sliced = items.slice(-limit).reverse();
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
      if (this.sessionRecordsCache[i]!.id === id) return this.sessionRecordsCache[i]!;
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
        if (items[i]!.id === id) return items[i]!;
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
          cb(new Error("Invalid or oversized gzip snapshot payload (decompressed size limit exceeded)"));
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
      throw new Error("CLOUD_SYNC_DISABLED: Remote cloud backup is disabled in Host Admin Settings");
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
      const keepAuto = Math.max(1, Math.min(30, input.keepAutoCount ?? input.maxSnapshotsPerKey ?? 10));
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
      throw new Error("CLOUD_SYNC_DISABLED: Remote cloud backup is disabled in Host Admin Settings");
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
      const keepAuto = Math.max(1, Math.min(30, input.keepAutoCount ?? input.maxSnapshotsPerKey ?? 10));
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
          const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as CloudSyncSnapshotMeta;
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

  readSyncSnapshot(keyId: string, snapshotId: string): { meta: CloudSyncSnapshotMeta; payloadGzip: Buffer } | null {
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

  deleteSyncSnapshot(keyId: string, snapshotId: string, actor = "admin", actorIp = "127.0.0.1"): boolean {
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
      throw new Error(`Partial snapshot deletion failure for ${snapshotId}: ${failures.join("; ")}`);
    }
    if (existed && actor !== "system") {
      this.safeRecordAudit("session", "sync.snapshot_deleted", "warn", actor, actorIp, `Deleted cloud snapshot ${snapshotId}`);
    }
    return existed;
  }

  listAuditLogs(filter?: { category?: string; severity?: string; limit?: number }): AuditLogEntry[] {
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
        const hay = `${a.category} ${a.action} ${a.severity} ${a.actor} ${a.clientIp} ${a.detail}`.toLowerCase();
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
      if ((a.category === "auth" || a.category === "ip" || a.category === "quota") && (a.severity === "warn" || a.severity === "error")) {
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
  ): { removedFiles: number; failedFiles: number } {
    const files = fs.existsSync(this.logsDir) ? fs.readdirSync(this.logsDir) : [];
    let removedFiles = 0;
    let failedFiles = 0;
    for (const f of files) {
      const matchUsage = (scope === "usage" || scope === "all") && f.startsWith("usage-");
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
    if (scope === "usage" || scope === "all") this.usageRecordsCache = [];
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
    const slug = String(input.slug ?? "").trim().toLowerCase();
    if (!AdminStore.SHARED_SLUG_RE.test(slug)) {
      throw new Error("Skill slug must match /^[a-z0-9][a-z0-9_-]{0,47}$/");
    }
    const name = String(input.name ?? "").trim().slice(0, 80);
    if (!name) throw new Error("Skill name is required");
    const description = String(input.description ?? "").trim().slice(0, 300);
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
            enabled: input.enabled !== undefined ? Boolean(input.enabled) : list[existingIdx]!.enabled,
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
    const slug = String(input.slug ?? "").trim().toLowerCase();
    if (!AdminStore.SHARED_MCP_SLUG_RE.test(slug)) {
      throw new Error("Shared MCP slug must match /^[a-z0-9][a-z0-9_-]{0,31}$/");
    }
    const name = String(input.name ?? "").trim().slice(0, 80);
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
            enabled: input.enabled !== undefined ? Boolean(input.enabled) : list[existingIdx]!.enabled,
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
            const isLoopback = h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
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
