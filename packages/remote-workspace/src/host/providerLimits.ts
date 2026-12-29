import { buildAgyRuntimeProfile } from "./agyRuntimeProfile.ts";
import { optionalFields } from "../optionalFields.ts";
import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AgentEngineKind,
  ProviderLimitsRefresh,
  RemoteProviderLimitWindow,
  RemoteProviderLimitsSnapshot,
} from "../protocol/types.ts";
import type { EgressGuard } from "./egressGuard.ts";
import {
  CLAUDE_SETUP_TOKEN_FILE,
  commitUpdatedAuthSnapshot,
  computeClaudeJsonIdentityDigest,
  getAccountAuthEpoch,
  isAccountLoginActive,
  agyAccountFingerprint,
  parseAgyCredential,
  onAccountAuthEpochBumped,
  prepareAuthSnapshotSync,
  readClaudeSetupToken,
  redactSecrets,
  resolveActiveAgyCredential,
  withAccountAuthCliGate,
  prepareAgyCliSnapshot,
  type AuthSyncSnapshot,
} from "./accountAuthSync.ts";

const CACHE_TTL_MS = 90_000;
const CLIENT_REFRESH_COOLDOWN_MS = 60_000;
const FAILURE_BACKOFF_MS = 5 * 60_000;
const FAILURE_RECOVERY_DELAY_MS = 15_000;
const PROBE_CLIENT_VERSION = (() => {
  try {
    const pkgPath = path.resolve(import.meta.dirname ?? process.cwd(), "..", "..", "package.json");
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    }
  } catch {
    // fallback below
  }
  return "0.1.17";
})();
const PROBE_TIMEOUT_MS = 25_000;
const MAX_LINE_BYTES = 256 * 1024;
const MAX_CONCURRENT_PROBES = 3;
const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MONTH_MINS = 30 * 24 * 60;

const BASE_ENV_KEYS = [
  "PATH",
  "Path",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "COMSPEC",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
];

function clampPct(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, Math.round(v * 100) / 100));
}

function filterExpiredWindows(windows: RemoteProviderLimitWindow[], nowMs: number) {
  return windows.filter((w) => !w.resetsAt || !(Date.parse(w.resetsAt) <= nowMs));
}

function isoFromEpochSeconds(v: unknown): string | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return undefined;
  const d = new Date(v * 1000);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function isoFromString(v: unknown): string | undefined {
  if (typeof v !== "string" || !v.trim()) return undefined;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return new Date(ms).toISOString();
}

function buildProbeEnv(proxyEnv: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of BASE_ENV_KEYS) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  Object.assign(env, proxyEnv);
  env.NO_PROXY = "127.0.0.1,localhost,::1";
  env.no_proxy = "127.0.0.1,localhost,::1";
  return env;
}

/**
 * P0-R3-02B/C: Controlled error classifier for provider limits probes so raw CLI stderr or RPC
 * exception text (which may contain arbitrary opaque refresh tokens or session secrets) is NEVER
 * copied verbatim into public snapshots, caches, or Admin/Client HTTP APIs.
 */
function classifyLimitsError(
  engine: AgentEngineKind,
  rawMessage: string,
  fallback: string,
  exitCode?: number | null,
): string {
  const s = (rawMessage || "").toLowerCase();
  if (/egress_guard_required|egress|proxy|socks|connect\s+tunnel/.test(s)) {
    return "EGRESS_GUARD_REQUIRED: Strict verified egress proxy failed while probing provider limits.";
  }
  if (
    /unauth|not\s*authenticated|login|sign\s*in|401|forbidden|403|invalid_grant|revoked|expired/.test(
      s,
    )
  ) {
    return `${engine} account authentication is invalid or expired; sign in again.`;
  }
  if (/429|rate\s*limit|too\s*many\s*requests|quota/.test(s)) {
    return `${engine} rate-limited usage probe; retry later.`;
  }
  if (/enoent|not\s+found|spawn/.test(s)) {
    return `${engine} CLI executable is unavailable on Host.`;
  }
  if (/timeout|timed\s*out|abort|cancel/.test(s)) {
    return `${engine} usage probe timed out or was cancelled.`;
  }
  if (typeof exitCode === "number" && exitCode !== 0) {
    return `${engine} usage probe exited with code ${exitCode}.`;
  }
  return fallback;
}

function resolveBinSpawn(
  explicit: string | undefined,
  fallback: string,
): { cmd: string; prefix: string[] } {
  if (explicit && fs.existsSync(explicit)) {
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(explicit)) {
      return {
        cmd: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
        prefix: ["/d", "/s", "/c", explicit],
      };
    }
    if (/\.m?js$/i.test(explicit)) {
      return { cmd: process.execPath, prefix: [explicit] };
    }
    return { cmd: explicit, prefix: [] };
  }
  return { cmd: fallback, prefix: [] };
}

function readJwtEmail(token: string | undefined): string | undefined {
  if (!token || typeof token !== "string") return undefined;
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    if (typeof payload.email === "string" && payload.email.includes("@")) return payload.email;
    const profile = payload["https://api.openai.com/profile"] as
      | Record<string, unknown>
      | undefined;
    if (typeof profile?.email === "string" && profile.email.includes("@")) return profile.email;
  } catch {
    // ignore
  }
  return undefined;
}

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

/**
 * Fast synchronous fingerprint of the active on-disk credential state for cache & identity binding.
 * Captures active file path, real source marker presence (for Agy), and content SHA-256 so that
 * any credential change (even without bumping authEpoch) invalidates cached usage snapshots.
 */
export function computeAccountAuthFingerprint(engine: AgentEngineKind, authDir: string): string {
  if (!authDir || !fs.existsSync(authDir)) return `${engine}:none`;
  try {
    if (engine === "agy") {
      const active = resolveActiveAgyCredential(authDir);
      if (!active) return "agy:none";
      return agyAccountFingerprint(active, fs.readFileSync(active.srcTokenPath));
    }
    if (engine === "codex") {
      const f = path.join(authDir, "auth.json");
      if (!isRegularNonSymlinkFile(f)) return "codex:none";
      const hash = crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
      return `codex:${hash}`;
    }
    if (engine === "claude") {
      const parts: string[] = [];
      for (const name of [
        CLAUDE_SETUP_TOKEN_FILE,
        ".credentials.json",
        "credentials.json",
        ".claude.json",
      ]) {
        const f = path.join(authDir, name);
        if (!isRegularNonSymlinkFile(f)) continue;
        const buf = fs.readFileSync(f);
        const digest =
          name === ".claude.json"
            ? computeClaudeJsonIdentityDigest(buf)
            : crypto.createHash("sha256").update(buf).digest("hex");
        parts.push(`${name}=${digest}`);
      }
      return parts.length > 0 ? `claude:${parts.join("|")}` : "claude:none";
    }
  } catch {
    return `${engine}:err`;
  }
  return `${engine}:none`;
}

/** Lightweight local-only email/identity reader (no network call) for account cards. */
export function readLocalAccountEmail(
  engine: AgentEngineKind,
  authDir: string,
): string | undefined {
  if (!authDir || !fs.existsSync(authDir)) return undefined;
  try {
    if (engine === "codex") {
      const f = path.join(authDir, "auth.json");
      if (!fs.existsSync(f)) return undefined;
      const j = JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>;
      const tokens = j.tokens as Record<string, unknown> | undefined;
      return (
        readJwtEmail(typeof tokens?.id_token === "string" ? tokens.id_token : undefined) ??
        readJwtEmail(typeof tokens?.access_token === "string" ? tokens.access_token : undefined)
      );
    }
    if (engine === "claude") {
      // P1-R3-02: Never trust stale standard-OAuth .claude.json email metadata when setup-token mode is active!
      if (readClaudeSetupToken(authDir)) return undefined;
      for (const name of [".claude.json", ".credentials.json", "credentials.json"]) {
        const f = path.join(authDir, name);
        if (!fs.existsSync(f)) continue;
        const j = JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>;
        const oauth = j.oauthAccount as Record<string, unknown> | undefined;
        if (typeof oauth?.emailAddress === "string" && oauth.emailAddress)
          return oauth.emailAddress;
        if (typeof j.email === "string" && j.email) return j.email;
      }
      return undefined;
    }
    if (engine === "agy") {
      const active = resolveActiveAgyCredential(authDir);
      if (!active) return undefined;
      const j = JSON.parse(fs.readFileSync(active.srcTokenPath, "utf8")) as Record<string, unknown>;
      return parseAgyCredential(j).email || undefined;
    }
  } catch {
    // ignore malformed auth files
  }
  return undefined;
}

async function killProcessTreeAndWait(proc: ChildProcess | null, waitMs = 1500): Promise<boolean> {
  if (!proc) return true;
  try {
    proc.stdin?.end();
  } catch {
    // ignore
  }
  if (proc.exitCode !== null || proc.signalCode !== null) return true;

  const pid = proc.pid;
  const sendKill = (sig: NodeJS.Signals) => {
    try {
      if (process.platform !== "win32" && pid && pid > 0) {
        try {
          process.kill(-pid, sig);
          return;
        } catch {
          // fallback to direct pid
        }
      }
      if (proc.exitCode === null) proc.kill(sig);
    } catch {
      // ignore
    }
  };

  sendKill("SIGTERM");
  return await new Promise<boolean>((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      resolve(true);
      return;
    }
    const done = () => {
      clearTimeout(t);
      resolve(true);
    };
    proc.once("close", done);
    const t = setTimeout(() => {
      sendKill("SIGKILL");
      const t2 = setTimeout(() => {
        proc.off("close", done);
        resolve(proc.exitCode !== null || proc.signalCode !== null);
      }, 600);
      t2.unref?.();
    }, waitMs);
    t.unref?.();
  });
}

function attachBoundedLines(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
): { cleanup: () => void } {
  let buf = "";
  const onData = (chunk: Buffer | string) => {
    const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let idx = 0;
    while (idx < s.length) {
      const nl = s.indexOf("\n", idx);
      if (nl === -1) {
        const rem = s.slice(idx);
        if (buf.length < MAX_LINE_BYTES) {
          buf += rem.slice(0, MAX_LINE_BYTES - buf.length);
        }
        return;
      }
      const part = s.slice(idx, nl);
      const rawLine =
        buf.length < MAX_LINE_BYTES ? buf + part.slice(0, MAX_LINE_BYTES - buf.length) : buf;
      buf = "";
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line) onLine(line);
      idx = nl + 1;
    }
  };
  stream.on("data", onData);
  return {
    cleanup: () => {
      stream.off("data", onData);
      buf = "";
    },
  };
}

function parseCodexRateLimitWindows(snapshot: Record<string, unknown> | null | undefined): {
  windows: RemoteProviderLimitWindow[];
  planType?: string;
} {
  if (!snapshot) return { windows: [] };
  const planType = typeof snapshot.planType === "string" ? snapshot.planType : undefined;
  const isMonthly = planType === "free" || planType === "go";
  const windows: RemoteProviderLimitWindow[] = [];
  const entries: Array<["primary" | "secondary", unknown, number]> = [
    ["primary", snapshot.primary, isMonthly ? MONTH_MINS : SESSION_MINS],
    ["secondary", snapshot.secondary, WEEK_MINS],
  ];
  for (const [id, rawWin, fallbackMins] of entries) {
    if (!rawWin || typeof rawWin !== "object") continue;
    const w = rawWin as Record<string, unknown>;
    const usedPercent = Number(w.usedPercent);
    if (!Number.isFinite(usedPercent)) continue;
    const mins =
      typeof w.windowDurationMins === "number" && Number.isFinite(w.windowDurationMins)
        ? w.windowDurationMins
        : fallbackMins;
    const kind: RemoteProviderLimitWindow["kind"] =
      mins >= MONTH_MINS ? "monthly" : mins >= WEEK_MINS ? "weekly" : "session";
    const label = kind === "session" ? "Session" : kind === "weekly" ? "Weekly" : "Monthly";
    const resetsAt = isoFromEpochSeconds(w.resetsAt);
    windows.push({
      id,
      kind,
      label,
      usedPercent: clampPct(usedPercent),
      windowDurationMins: mins,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  const indiv = snapshot.individualLimit as Record<string, unknown> | undefined;
  if (
    indiv &&
    typeof indiv.remainingPercent === "number" &&
    Number.isFinite(indiv.remainingPercent)
  ) {
    const resetsAt = isoFromEpochSeconds(indiv.resetsAt);
    windows.push({
      id: "individual",
      kind: "monthly",
      label: "Monthly credit limit",
      usedPercent: clampPct(100 - indiv.remainingPercent),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return { windows, ...(planType ? { planType } : {}) };
}

interface ProbeExecCtx {
  deadlineMs: number;
  signal: AbortSignal;
  registerProc: (proc: ChildProcess) => () => void;
  retainSlotUntilExit?: (proc: ChildProcess, onExited: () => Promise<void> | void) => void;
  markStale?: () => void;
  onRefreshedAuthFingerprint?: (fp: string) => void;
}

// A quota service can fail after the CLI has already redeemed a one-use refresh token.
function retryableQuotaError(error: unknown): boolean {
  const message = typeof error === "string" ? error : JSON.stringify(error);
  return /\b(?:429|5\d\d)\b|too many requests|rate limit|internal server error/i.test(message);
}

class CredentialCommitError extends Error {}

async function commitProbeCredentials(
  snapshot: AuthSyncSnapshot,
  ctx: ProbeExecCtx,
): Promise<void> {
  const result = await commitUpdatedAuthSnapshot(snapshot, {
    signal: ctx.signal,
    requireAuthIdentityUnchanged: true,
    onlyIdentityCredentials: true,
  });
  if (result.writeErrors.length) {
    throw new CredentialCommitError("Failed to validate or save refreshed OAuth credentials.");
  }
  if (result.aborted || !result.authIdentityValid) ctx.markStale?.();
  else if (result.committedAuthFingerprint)
    ctx.onRefreshedAuthFingerprint?.(result.committedAuthFingerprint);
}

function isClaudeOAuthSubscription(authDir: string | undefined, planLabel?: string): boolean {
  if (planLabel && /^(?:pro|max|team|enterprise|claude_pro|claude_max)/i.test(planLabel.trim())) {
    return true;
  }
  if (!authDir || readClaudeSetupToken(authDir) !== null) return false;
  for (const name of [".credentials.json", "credentials.json"]) {
    const file = path.join(authDir, name);
    if (!isRegularNonSymlinkFile(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      const oauth =
        (parsed.claudeAiOauth &&
        typeof parsed.claudeAiOauth === "object" &&
        !Array.isArray(parsed.claudeAiOauth)
          ? (parsed.claudeAiOauth as Record<string, unknown>)
          : null) ??
        (parsed.oauth && typeof parsed.oauth === "object" && !Array.isArray(parsed.oauth)
          ? (parsed.oauth as Record<string, unknown>)
          : null);
      if (!oauth) continue;
      const hasToken =
        (typeof oauth.accessToken === "string" && oauth.accessToken.trim().length > 0) ||
        (typeof oauth.access_token === "string" && oauth.access_token.trim().length > 0) ||
        (typeof oauth.refreshToken === "string" && oauth.refreshToken.trim().length > 0) ||
        (typeof oauth.refresh_token === "string" && oauth.refresh_token.trim().length > 0);
      const hasSub =
        typeof oauth.subscriptionType === "string" && oauth.subscriptionType.trim().length > 0;
      if (hasToken || hasSub) return true;
    } catch {
      // ignore malformed file
    }
  }
  return false;
}

function isoFromEpochOrString(raw: unknown): string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  if (typeof raw === "string") return isoFromString(raw);
  return undefined;
}

export function claudeRateLimitEventWindows(
  info: Record<string, unknown>,
): RemoteProviderLimitWindow[] {
  const windows = new Map<string, RemoteProviderLimitWindow>();
  const addWindow = (rawId: string, utilization: unknown, rawResetsAt: unknown) => {
    if (typeof utilization !== "number" || !Number.isFinite(utilization)) return;
    const key = rawId.trim().toLowerCase();
    const id = key === "5h" ? "five_hour" : key === "7d" ? "seven_day" : key;
    let label: string;
    let kind: RemoteProviderLimitWindow["kind"];
    let duration: number;
    if (id === "five_hour") {
      label = "Session";
      kind = "session";
      duration = SESSION_MINS;
    } else if (id === "seven_day") {
      label = "Weekly";
      kind = "weekly";
      duration = WEEK_MINS;
    } else if (id === "seven_day_opus") {
      label = "Opus";
      kind = "weekly";
      duration = WEEK_MINS;
    } else if (id === "seven_day_sonnet") {
      label = "Sonnet";
      kind = "weekly";
      duration = WEEK_MINS;
    } else {
      return;
    }
    const usedPercent = clampPct(utilization * 100);
    const resetsAt = isoFromEpochOrString(rawResetsAt);
    const prev = windows.get(id);
    windows.set(id, {
      id,
      label,
      kind,
      usedPercent,
      windowDurationMins: duration,
      ...(resetsAt ? { resetsAt } : prev?.resetsAt ? { resetsAt: prev.resetsAt } : {}),
    });
  };
  const unified = info.unifiedWindows;
  if (unified && typeof unified === "object" && !Array.isArray(unified)) {
    for (const [k, v] of Object.entries(unified as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const entry = v as Record<string, unknown>;
      addWindow(k, entry.utilization, entry.resetsAt ?? entry.resets_at);
    }
  }
  if (typeof info.rateLimitType === "string") {
    addWindow(info.rateLimitType, info.utilization, info.resetsAt ?? info.resets_at);
  }
  return [...windows.values()];
}

function claudeWindows(limits: Record<string, unknown>): RemoteProviderLimitWindow[] {
  const windows = new Map<string, RemoteProviderLimitWindow>();
  function add(id: string, label: string, kind: RemoteProviderLimitWindow["kind"], raw: unknown) {
    if (!raw || typeof raw !== "object") return;
    const entry = raw as Record<string, unknown>;
    if (entry.is_enabled === false || entry.enabled === false) return;
    let used = entry.utilization;
    if (
      kind === "monthly" &&
      used == null &&
      typeof entry.used_credits === "number" &&
      typeof entry.monthly_limit === "number" &&
      entry.monthly_limit > 0
    ) {
      used = (entry.used_credits * 100) / entry.monthly_limit;
    }
    if (typeof used !== "number" || !Number.isFinite(used)) return;
    const resetsAt = isoFromString(entry.resets_at);
    windows.set(id, {
      id,
      label,
      kind,
      usedPercent: clampPct(used),
      windowDurationMins:
        kind === "session" ? SESSION_MINS : kind === "monthly" ? MONTH_MINS : WEEK_MINS,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  add("five_hour", "Session", "session", limits.five_hour);
  add("seven_day", "Weekly", "weekly", limits.seven_day);
  if (Array.isArray(limits.model_scoped)) {
    for (const entry of limits.model_scoped) {
      if (typeof entry?.display_name !== "string") continue;
      const name = entry.display_name.trim();
      const family = /\b(opus|sonnet)\b/i.exec(name)?.[1] ?? name.replace(/[^a-z0-9]+/gi, "_");
      add("seven_day_" + family.toLowerCase(), name, "weekly", entry);
    }
  }
  add("seven_day_opus", "Opus", "weekly", limits.seven_day_opus);
  add("seven_day_sonnet", "Sonnet", "weekly", limits.seven_day_sonnet);
  add("monthly_spend", "Extra usage", "monthly", limits.monthly_spend ?? limits.extra_usage);
  return [...windows.values()];
}

function agyUsedPercent(remaining: number): number {
  if (remaining <= 0) return 100;
  if (remaining >= 1) return 0;
  const used = 100 - remaining * 100;
  // Remove multiplication noise around whole percentages without rounding away positive balances.
  const nearest = Math.round(used);
  if (nearest > 0 && nearest < 100 && Math.abs(used - nearest) <= Number.EPSILON * 100)
    return nearest;
  return Math.min(used, 100 - Number.EPSILON * 64);
}

function agyPlanLabel(data: Record<string, unknown>): string | undefined {
  for (const field of [
    data.plan_label,
    data.plan,
    data.tier_name,
    data.tier,
    data.subscription_tier,
    data.user_tier,
  ]) {
    if (typeof field === "string" && field.trim()) return field.trim();
    if (field && typeof field === "object") {
      const tier = field as Record<string, unknown>;
      for (const label of [tier.display_name, tier.name, tier.id]) {
        if (typeof label === "string" && label.trim()) return label.trim();
      }
    }
  }
  return undefined;
}

async function probeCodexLimits(
  accountId: string,
  authDir: string,
  executable: string | undefined,
  proxyEnv: Record<string, string>,
  ctx: ProbeExecCtx,
): Promise<RemoteProviderLimitsSnapshot> {
  const checkedAt = new Date().toISOString();
  const localEmail = readLocalAccountEmail("codex", authDir);
  const authFile = authDir ? path.join(authDir, "auth.json") : "";
  if (!authFile || !fs.existsSync(authFile)) {
    return {
      engine: "codex",
      accountId,
      ...(localEmail ? { email: localEmail } : {}),
      checkedAt,
      windows: [],
      unavailableReason: "unauthenticated",
      unavailableMessage: "Codex account is not signed in on Remote Host.",
    };
  }

  if (ctx.signal.aborted) {
    return {
      engine: "codex",
      accountId,
      ...(localEmail ? { email: localEmail } : {}),
      checkedAt,
      windows: [],
      unavailableReason: "probeFailed",
      unavailableMessage: "Codex rate limit probe cancelled.",
    };
  }
  let tmpDir: string | null = null;
  let authSnapshot: AuthSyncSnapshot | null = null;
  let proc: ChildProcess | null = null;
  let unregisterProc: () => void = () => {};
  let cleanupLines: () => void = () => {};
  let mayCommit = false;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-codex-lim-"));
    const shadowHome = path.join(tmpDir, "home");
    fs.mkdirSync(shadowHome, { recursive: true, mode: 0o700 });
    authSnapshot = prepareAuthSnapshotSync({
      engine: "codex",
      accountId,
      sourceDir: authDir,
      shadowDir: shadowHome,
    });

    const spec = resolveBinSpawn(executable, process.platform === "win32" ? "codex.cmd" : "codex");
    const env = buildProbeEnv(proxyEnv);
    env.HOME = tmpDir;
    env.USERPROFILE = tmpDir;
    env.CODEX_HOME = shadowHome;
    env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "T3 Code";

    return await new Promise<RemoteProviderLimitsSnapshot>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        done({
          engine: "codex",
          accountId,
          ...(localEmail ? { email: localEmail } : {}),
          checkedAt: new Date().toISOString(),
          windows: [],
          unavailableReason: "probeFailed",
          unavailableMessage: "Codex rate limit probe cancelled.",
        });
      };
      const done = (snap: RemoteProviderLimitsSnapshot, commitAllowed = false) => {
        if (settled) return;
        settled = true;
        mayCommit = commitAllowed;
        if (timer !== undefined) clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
        cleanupLines?.();
        resolve(snap);
      };
      if (ctx.signal.aborted) {
        onAbort();
        return;
      }
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      const remainingMs = Math.max(250, ctx.deadlineMs - Date.now());
      timer = setTimeout(() => {
        done({
          engine: "codex",
          accountId,
          ...(localEmail ? { email: localEmail } : {}),
          checkedAt,
          windows: [],
          unavailableReason: "probeFailed",
          unavailableMessage: "Timed out probing Codex rate limits on Remote Host.",
        });
      }, remainingMs);

      proc = spawn(spec.cmd, [...spec.prefix, "app-server"], {
        cwd: tmpDir!,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
      unregisterProc = ctx.registerProc(proc);
      proc.stdin?.on("error", () => {});
      let errBuf = "";
      proc.stderr?.on("data", (c: Buffer) => {
        if (errBuf.length < 16 * 1024) errBuf += c.toString("utf8");
      });

      let email = localEmail;
      let planLabel: string | undefined;
      let rateRes: Record<string, unknown> | null = null;
      let rateRpcError: Record<string, unknown> | null = null;
      let gotAccount = false;
      let gotRates = false;

      const send = (obj: Record<string, unknown>) => {
        if (proc?.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
          try {
            proc.stdin.write(`${JSON.stringify(obj)}\n`, "utf8");
          } catch {
            // ignore broken pipe on early exit
          }
        }
      };

      const finishIfReady = () => {
        if (!gotRates || !gotAccount) return;
        if (rateRpcError) {
          const reason =
            typeof rateRpcError.message === "string"
              ? rateRpcError.message
              : "account/rateLimits/read failed";
          const isAuthErr = /unauth|login|sign\s*in|401|token/i.test(reason);
          done(
            {
              engine: "codex",
              accountId,
              ...(email ? { email } : {}),
              ...(planLabel ? { planLabel } : {}),
              checkedAt: new Date().toISOString(),
              windows: [],
              unavailableReason: isAuthErr ? "unauthenticated" : "probeFailed",
              unavailableMessage: classifyLimitsError(
                "codex",
                reason,
                "Codex account/rateLimits/read failed.",
              ),
            },
            retryableQuotaError(rateRpcError),
          );
          return;
        }
        const byId = rateRes?.rateLimitsByLimitId as
          | Record<string, Record<string, unknown>>
          | undefined;
        let primarySnap: Record<string, unknown> | null | undefined = byId?.codex;
        if (!primarySnap) {
          const direct = (rateRes?.rateLimits as Record<string, unknown> | undefined) ?? rateRes;
          const lid =
            typeof direct?.limitId === "string" ? direct.limitId.trim().toLowerCase() : "";
          // P1-11: Ignore model-scoped non-codex limitId entries (matches native codexUsageLimits.ts)
          primarySnap = !lid || lid === "codex" ? direct : null;
        }
        const parsed = parseCodexRateLimitWindows(primarySnap);
        done(
          {
            engine: "codex",
            accountId,
            ...(email ? { email } : {}),
            ...(planLabel || parsed.planType ? { planLabel: planLabel ?? parsed.planType } : {}),
            checkedAt: new Date().toISOString(),
            windows: parsed.windows,
            ...(parsed.windows.length === 0
              ? {
                  unavailableReason: "unsupported",
                  unavailableMessage: "No subscription windows reported.",
                }
              : {}),
          },
          true,
        );
      };

      const lines = attachBoundedLines(proc.stdout!, (line) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.id === 1 && !msg.error) {
          send({ jsonrpc: "2.0", method: "initialized", params: {} });
          send({ jsonrpc: "2.0", id: 2, method: "account/read", params: {} });
        } else if (msg.id === 1 && msg.error) {
          const e = msg.error as Record<string, unknown>;
          const rawErr = typeof e.message === "string" ? e.message : "";
          done({
            engine: "codex",
            accountId,
            ...(localEmail ? { email: localEmail } : {}),
            checkedAt: new Date().toISOString(),
            windows: [],
            unavailableReason: "probeFailed",
            unavailableMessage: classifyLimitsError("codex", rawErr, "Codex initialize failed."),
          });
        } else if (msg.id === 2) {
          gotAccount = true;
          if (msg.error) {
            const e = msg.error as Record<string, unknown>;
            const errMsg = typeof e.message === "string" ? e.message : "account/read failed";
            const isAuthErr = /unauth|login|sign\s*in|401|token/i.test(errMsg);
            done({
              engine: "codex",
              accountId,
              ...(localEmail ? { email: localEmail } : {}),
              checkedAt: new Date().toISOString(),
              windows: [],
              unavailableReason: isAuthErr ? "unauthenticated" : "probeFailed",
              unavailableMessage: classifyLimitsError(
                "codex",
                errMsg,
                "Codex account/read failed.",
              ),
            });
            return;
          }
          const res = msg.result as Record<string, unknown> | undefined;
          const hasExplicitAccountField = Boolean(res && "account" in res);
          const acct = hasExplicitAccountField
            ? (res?.account as Record<string, unknown> | null | undefined)
            : res;
          if (typeof acct?.email === "string" && acct.email) email = acct.email;
          if (typeof acct?.planType === "string" && acct.planType) planLabel = acct.planType;
          const acctType = typeof acct?.type === "string" ? acct.type.trim() : "";
          const hasExplicitIdentity = Boolean(
            acct &&
            typeof acct === "object" &&
            (acctType.length > 0 ||
              (typeof acct.email === "string" && acct.email.trim().length > 0) ||
              (typeof acct.planType === "string" && acct.planType.trim().length > 0)),
          );
          if (!hasExplicitIdentity || (res?.requiresOpenaiAuth === true && !res?.account)) {
            done({
              engine: "codex",
              accountId,
              ...(email ? { email } : {}),
              checkedAt: new Date().toISOString(),
              windows: [],
              unavailableReason: "unauthenticated",
              unavailableMessage: "Codex account requires sign-in.",
            });
            return;
          }
          if (acctType && acctType !== "chatgpt") {
            done({
              engine: "codex",
              accountId,
              ...(email ? { email } : {}),
              ...(planLabel ? { planLabel } : {}),
              checkedAt: new Date().toISOString(),
              windows: [],
              unavailableReason: "unsupported",
              unavailableMessage: `Codex ${acctType} account does not report subscription windows.`,
            });
            return;
          }
          send({ jsonrpc: "2.0", id: 3, method: "account/rateLimits/read", params: null });
        } else if (msg.id === 3) {
          gotRates = true;
          if (msg.error) {
            const e = msg.error as Record<string, unknown>;
            rateRpcError = e;
          } else if (msg.result && typeof msg.result === "object") {
            rateRes = msg.result as Record<string, unknown>;
          }
          finishIfReady();
        }
      });
      cleanupLines = lines.cleanup;

      proc.once("error", (err) => {
        done({
          engine: "codex",
          accountId,
          ...(localEmail ? { email: localEmail } : {}),
          checkedAt,
          windows: [],
          unavailableReason: "probeFailed",
          unavailableMessage: classifyLimitsError(
            "codex",
            err.message,
            "Codex app-server failed to start.",
          ),
        });
      });
      proc.once("close", (code) => {
        if (!settled) {
          done({
            engine: "codex",
            accountId,
            ...(email ? { email } : {}),
            ...(planLabel ? { planLabel } : {}),
            checkedAt,
            windows: [],
            unavailableReason: "probeFailed",
            unavailableMessage: classifyLimitsError(
              "codex",
              errBuf,
              "Codex app-server exited before returning limits.",
              code,
            ),
          });
        }
      });

      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "T3 Code", title: "T3 Code", version: PROBE_CLIENT_VERSION },
          capabilities: { experimentalApi: true },
        },
      });
    });
  } finally {
    cleanupLines?.();
    const exited = await killProcessTreeAndWait(proc);
    if (exited || !proc) {
      unregisterProc?.();
      try {
        if (mayCommit && !ctx.signal.aborted && authSnapshot)
          await commitProbeCredentials(authSnapshot, ctx);
      } finally {
        if (tmpDir) await fs.promises.rm(tmpDir, { recursive: true, force: true });
      }
    } else if (ctx.retainSlotUntilExit) {
      const cleanupDir = tmpDir;
      ctx.markStale?.();
      ctx.retainSlotUntilExit(proc, async () => {
        unregisterProc?.();
        if (cleanupDir) {
          await fs.promises.rm(cleanupDir, { recursive: true, force: true }).catch(() => {});
        }
      });
    }
  }
}

async function probeClaudeLimits(
  accountId: string,
  authDir: string,
  executable: string | undefined,
  proxyEnv: Record<string, string>,
  ctx: ProbeExecCtx,
): Promise<RemoteProviderLimitsSnapshot> {
  const checkedAt = new Date().toISOString();
  const localEmail = readLocalAccountEmail("claude", authDir);
  const setupTokenRec = readClaudeSetupToken(authDir);
  if (setupTokenRec) {
    return {
      engine: "claude",
      accountId,
      ...(localEmail ? { email: localEmail } : {}),
      checkedAt,
      windows: [],
      unavailableReason: "unsupported",
      unavailableMessage:
        "1-year setup-token (inference-only scope) does not expose 5h/7d usage windows; switch to standard OAuth if quota probing is needed.",
    };
  }
  const hasCreds = Boolean(
    authDir &&
    [".credentials.json", "credentials.json", ".claude.json"].some((f) => {
      const p = path.join(authDir, f);
      return fs.existsSync(p) && fs.statSync(p).size > 20;
    }),
  );
  if (!hasCreds) {
    return {
      engine: "claude",
      accountId,
      ...(localEmail ? { email: localEmail } : {}),
      checkedAt,
      windows: [],
      unavailableReason: "unauthenticated",
      unavailableMessage: "Claude account is not signed in on Remote Host.",
    };
  }

  if (ctx.signal.aborted) {
    return {
      engine: "claude",
      accountId,
      ...(localEmail ? { email: localEmail } : {}),
      checkedAt,
      windows: [],
      unavailableReason: "probeFailed",
      unavailableMessage: "Claude usage limit probe cancelled.",
    };
  }
  let tmpDir: string | null = null;
  let authSnapshot: AuthSyncSnapshot | null = null;
  let proc: ChildProcess | null = null;
  let unregisterProc: () => void = () => {};
  let cleanupLines: () => void = () => {};
  let mayCommit = false;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-claude-lim-"));
    const shadowHome = path.join(tmpDir, "home");
    fs.mkdirSync(shadowHome, { recursive: true, mode: 0o700 });
    authSnapshot = prepareAuthSnapshotSync({
      engine: "claude",
      accountId,
      sourceDir: authDir,
      shadowDir: shadowHome,
    });
    const probeSettingsFile = path.join(tmpDir, "probe-settings.json");
    const probeMcpConfigFile = path.join(tmpDir, "probe-mcp.json");
    fs.writeFileSync(probeSettingsFile, JSON.stringify({ disableAllHooks: true }), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.writeFileSync(probeMcpConfigFile, JSON.stringify({ mcpServers: {} }), {
      encoding: "utf8",
      mode: 0o600,
    });

    const spec = resolveBinSpawn(
      executable,
      process.platform === "win32" ? "claude.cmd" : "claude",
    );
    const env = buildProbeEnv(proxyEnv);
    env.HOME = tmpDir;
    env.USERPROFILE = tmpDir;
    env.CLAUDE_CONFIG_DIR = shadowHome;
    env.CLAUDE_CODE_ENTRYPOINT = "t3-code";
    env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
    env.CLAUDE_CODE_AUTO_CONNECT_IDE = "0";
    env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL = "1";
    env.DISABLE_AUTOUPDATER = "1";

    return await new Promise<RemoteProviderLimitsSnapshot>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        done({
          engine: "claude",
          accountId,
          ...(localEmail ? { email: localEmail } : {}),
          checkedAt: new Date().toISOString(),
          windows: [],
          unavailableReason: "probeFailed",
          unavailableMessage: "Claude usage limit probe cancelled.",
        });
      };
      const done = (snap: RemoteProviderLimitsSnapshot, commitAllowed = false) => {
        if (settled) return;
        settled = true;
        mayCommit = commitAllowed;
        if (timer !== undefined) clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
        cleanupLines?.();
        resolve(snap);
      };
      if (ctx.signal.aborted) {
        onAbort();
        return;
      }
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      const remainingMs = Math.max(250, ctx.deadlineMs - Date.now());
      timer = setTimeout(() => {
        done({
          engine: "claude",
          accountId,
          ...(localEmail ? { email: localEmail } : {}),
          checkedAt,
          windows: [],
          unavailableReason: "probeFailed",
          unavailableMessage: "Timed out probing Claude usage limits on Remote Host.",
        });
      }, remainingMs);

      proc = spawn(
        spec.cmd,
        [
          ...spec.prefix,
          "--output-format",
          "stream-json",
          "--input-format",
          "stream-json",
          "--verbose",
          "--no-session-persistence",
          "--setting-sources",
          "project",
          "--settings",
          probeSettingsFile,
          "--mcp-config",
          probeMcpConfigFile,
          "--strict-mcp-config",
        ],
        {
          cwd: tmpDir!,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        },
      );
      unregisterProc = ctx.registerProc(proc);
      proc.stdin?.on("error", () => {});
      let errBuf = "";
      proc.stderr?.on("data", (c: Buffer) => {
        if (errBuf.length < 16 * 1024) errBuf += c.toString("utf8");
      });

      const initReqId = `init_${crypto.randomBytes(4).toString("hex")}`;
      const usageReqId = `usage_${crypto.randomBytes(4).toString("hex")}`;
      let email = localEmail;
      let planLabel: string | undefined;

      const send = (obj: Record<string, unknown>) => {
        if (proc?.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
          try {
            proc.stdin.write(`${JSON.stringify(obj)}\n`, "utf8");
          } catch {
            // ignore broken pipe on early exit
          }
        }
      };

      const lines = attachBoundedLines(proc.stdout!, (line) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === "control_response" && msg.response && typeof msg.response === "object") {
          const resp = msg.response as Record<string, unknown>;
          const reqId = resp.request_id;
          const payload = (resp.response as Record<string, unknown> | undefined) ?? resp;
          if (reqId === initReqId) {
            if (resp.subtype === "error" || resp.error) {
              const errMsg =
                typeof resp.error === "string" ? resp.error : "Claude initialize failed.";
              const isAuthErr = /unauth|login|sign\s*in|401|token/i.test(errMsg);
              done({
                engine: "claude",
                accountId,
                ...(email ? { email } : {}),
                ...(planLabel ? { planLabel } : {}),
                checkedAt: new Date().toISOString(),
                windows: [],
                unavailableReason: isAuthErr ? "unauthenticated" : "probeFailed",
                unavailableMessage: classifyLimitsError(
                  "claude",
                  errMsg,
                  "Claude initialize failed.",
                ),
              });
              return;
            }
            const acct = payload.account as Record<string, unknown> | undefined;
            if (typeof acct?.email === "string" && acct.email) email = acct.email;
            if (typeof acct?.subscriptionType === "string" && acct.subscriptionType) {
              planLabel = acct.subscriptionType;
            }
            send({
              type: "control_request",
              request_id: usageReqId,
              request: { subtype: "get_usage", skipBehaviors: true },
            });
          } else if (reqId === usageReqId) {
            if (resp.subtype === "error" || resp.error) {
              const errMsg =
                typeof resp.error === "string" ? resp.error : "Claude get_usage failed.";
              const isAuthErr = /unauth|login|sign\s*in|401|token/i.test(errMsg);
              done(
                {
                  engine: "claude",
                  accountId,
                  ...(email ? { email } : {}),
                  ...(planLabel ? { planLabel } : {}),
                  checkedAt: new Date().toISOString(),
                  windows: [],
                  unavailableReason: isAuthErr ? "unauthenticated" : "probeFailed",
                  unavailableMessage: classifyLimitsError(
                    "claude",
                    errMsg,
                    "Claude get_usage failed.",
                  ),
                },
                retryableQuotaError(resp.error),
              );
              return;
            }
            const available = payload.rate_limits_available === true;
            const rateLimits = payload.rate_limits as Record<string, unknown> | undefined;
            if (!available || !rateLimits) {
              const oauthSubscription = isClaudeOAuthSubscription(authDir, planLabel);
              done({
                engine: "claude",
                accountId,
                ...(email ? { email } : {}),
                ...(planLabel ? { planLabel } : {}),
                checkedAt: new Date().toISOString(),
                windows: [],
                unavailableReason: available || oauthSubscription ? "probeFailed" : "unsupported",
                unavailableMessage: oauthSubscription
                  ? "Claude usage limits temporarily unavailable. Retry or send a message to refresh."
                  : "Claude usage limits unavailable for this account.",
              });
              return;
            }
            const windows = claudeWindows(rateLimits);
            done(
              {
                engine: "claude",
                accountId,
                ...(email ? { email } : {}),
                ...(planLabel ? { planLabel } : {}),
                checkedAt: new Date().toISOString(),
                windows,
                ...(windows.length === 0
                  ? {
                      unavailableReason: "unavailable",
                      unavailableMessage: "No Claude usage windows returned.",
                    }
                  : {}),
              },
              true,
            );
          }
        }
      });
      cleanupLines = lines.cleanup;

      proc.once("error", (err) => {
        done({
          engine: "claude",
          accountId,
          ...(localEmail ? { email: localEmail } : {}),
          checkedAt,
          windows: [],
          unavailableReason: "probeFailed",
          unavailableMessage: classifyLimitsError(
            "claude",
            err.message,
            "Claude CLI failed to start.",
          ),
        });
      });
      proc.once("close", (code) => {
        if (!settled) {
          done({
            engine: "claude",
            accountId,
            ...(email ? { email } : {}),
            ...(planLabel ? { planLabel } : {}),
            checkedAt,
            windows: [],
            unavailableReason: "probeFailed",
            unavailableMessage: classifyLimitsError(
              "claude",
              errBuf,
              "Claude CLI exited before returning usage limits.",
              code,
            ),
          });
        }
      });

      send({
        type: "control_request",
        request_id: initReqId,
        request: { subtype: "initialize" },
      });
    });
  } finally {
    cleanupLines?.();
    const exited = await killProcessTreeAndWait(proc);
    if (exited || !proc) {
      unregisterProc?.();
      try {
        if (mayCommit && !ctx.signal.aborted && authSnapshot)
          await commitProbeCredentials(authSnapshot, ctx);
      } finally {
        if (tmpDir) await fs.promises.rm(tmpDir, { recursive: true, force: true });
      }
    } else if (ctx.retainSlotUntilExit) {
      const cleanupDir = tmpDir;
      ctx.markStale?.();
      ctx.retainSlotUntilExit(proc, async () => {
        unregisterProc?.();
        if (cleanupDir) {
          await fs.promises.rm(cleanupDir, { recursive: true, force: true }).catch(() => {});
        }
      });
    }
  }
}

async function probeAgyLimits(
  accountId: string,
  authDir: string,
  executable: string | undefined,
  proxyEnv: Record<string, string>,
  ctx: ProbeExecCtx,
): Promise<RemoteProviderLimitsSnapshot> {
  const checkedAt = new Date().toISOString();
  const localEmail = readLocalAccountEmail("agy", authDir);
  if (!authDir || !fs.existsSync(authDir)) {
    return {
      engine: "agy",
      accountId,
      ...(localEmail ? { email: localEmail } : {}),
      checkedAt,
      windows: [],
      unavailableReason: "unauthenticated",
      unavailableMessage: "Antigravity account is not signed in on Remote Host.",
    };
  }

  if (ctx.signal.aborted) {
    return {
      engine: "agy",
      accountId,
      ...(localEmail ? { email: localEmail } : {}),
      checkedAt,
      windows: [],
      unavailableReason: "probeFailed",
      unavailableMessage: "Antigravity usage limit probe cancelled.",
    };
  }

  // P0-01 + P1-R2-02 + P2-R2-03: Select the SINGLE active credential via shared resolver.
  // NEVER copy into or commit `sourceDir/antigravity-cli`, so a stale CLI copy can NEVER roll back a fresh ACP login!
  const activeToken = resolveActiveAgyCredential(authDir);
  if (!activeToken) {
    return {
      engine: "agy",
      accountId,
      ...(localEmail ? { email: localEmail } : {}),
      checkedAt,
      windows: [],
      unavailableReason: "unauthenticated",
      unavailableMessage: "Antigravity account is not signed in on Remote Host.",
    };
  }

  const spec = resolveBinSpawn(executable, "agy");
  const probeTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-agy-lim-"));
  const shadowGeminiDir = path.join(probeTmpDir, ".gemini");
  let authSnapshot: AuthSyncSnapshot;
  let env: NodeJS.ProcessEnv;
  try {
    env = buildAgyRuntimeProfile(shadowGeminiDir, proxyEnv, probeTmpDir, "antigravity-cli");
    authSnapshot = prepareAgyCliSnapshot(accountId, authDir, shadowGeminiDir, activeToken);
  } catch (err) {
    fs.rmSync(probeTmpDir, { recursive: true, force: true });
    return {
      engine: "agy",
      accountId,
      ...(localEmail ? { email: localEmail } : {}),
      checkedAt,
      windows: [],
      unavailableReason: "probeFailed",
      unavailableMessage: `Failed to snapshot Antigravity credentials: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let mayCommit = false;
  let proc: ChildProcess | null = null;
  let unregisterProc: () => void = () => {};
  let resultSnap: RemoteProviderLimitsSnapshot;
  try {
    resultSnap = await new Promise<RemoteProviderLimitsSnapshot>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        done({
          engine: "agy",
          accountId,
          ...(localEmail ? { email: localEmail } : {}),
          checkedAt: new Date().toISOString(),
          windows: [],
          unavailableReason: "probeFailed",
          unavailableMessage: "Antigravity usage limit probe cancelled.",
        });
      };
      // Timeout and abort must win over any subsequent process close.
      const done = (snap: RemoteProviderLimitsSnapshot, commitAllowed = false) => {
        if (settled) return;
        settled = true;
        mayCommit = commitAllowed;
        if (timer !== undefined) clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
        resolve(snap);
      };
      if (ctx.signal.aborted) {
        onAbort();
        return;
      }
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      const remainingMs = Math.max(250, ctx.deadlineMs - Date.now());
      timer = setTimeout(() => {
        done({
          engine: "agy",
          accountId,
          ...(localEmail ? { email: localEmail } : {}),
          checkedAt,
          windows: [],
          unavailableReason: "probeFailed",
          unavailableMessage: "Timed out probing Antigravity usage limits.",
        });
      }, remainingMs);

      proc = spawn(spec.cmd, [...spec.prefix, "usage", "--json"], {
        cwd: probeTmpDir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
      unregisterProc = ctx.registerProc(proc);

      let out = "";
      let errBuf = "";
      proc.stdout?.on("data", (c: Buffer) => {
        if (out.length < 512 * 1024) out += c.toString("utf8");
      });
      proc.stderr?.on("data", (c: Buffer) => {
        if (errBuf.length < 16 * 1024) errBuf += c.toString("utf8");
      });
      proc.once("error", (err) => {
        done({
          engine: "agy",
          accountId,
          ...(localEmail ? { email: localEmail } : {}),
          checkedAt,
          windows: [],
          unavailableReason: "probeFailed",
          unavailableMessage: classifyLimitsError("agy", err.message, "agy CLI failed to start."),
        });
      });
      proc.once("close", (code) => {
        if (settled) return;
        if (code !== 0 || !out.trim()) {
          const errText = errBuf.trim().slice(0, 200);
          const isAuthErr = /unauth|login|sign\s*in|401|not\s*authenticated/i.test(errText);
          done(
            {
              engine: "agy",
              accountId,
              ...(localEmail ? { email: localEmail } : {}),
              checkedAt,
              windows: [],
              unavailableReason: isAuthErr ? "unauthenticated" : "probeFailed",
              unavailableMessage: classifyLimitsError(
                "agy",
                errText,
                `agy usage exited (${code})`,
                code,
              ),
            },
            retryableQuotaError(errBuf) || retryableQuotaError(out),
          );
          return;
        }
        try {
          const parsed = JSON.parse(out.trim()) as {
            status?: unknown;
            command?: {
              data?: Record<string, unknown>;
            };
          };
          if (
            parsed.status !== "SUCCESS" ||
            !parsed.command?.data ||
            !Array.isArray(parsed.command.data.groups)
          ) {
            done(
              {
                engine: "agy",
                accountId,
                ...(localEmail ? { email: localEmail } : {}),
                checkedAt: new Date().toISOString(),
                windows: [],
                unavailableReason: "probeFailed",
                unavailableMessage: "Antigravity usage returned invalid payload.",
              },
              parsed.status !== "SUCCESS" && retryableQuotaError(out),
            );
            return;
          }
          // P2-R3-01: Strictly validate inner group and bucket structure before accepting as success.
          const planLabel = agyPlanLabel(parsed.command.data);
          const rawGroups = parsed.command.data.groups as unknown[];
          const windows: RemoteProviderLimitWindow[] = [];
          for (const rawGroup of rawGroups) {
            if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) {
              done({
                engine: "agy",
                accountId,
                ...(localEmail ? { email: localEmail } : {}),
                checkedAt: new Date().toISOString(),
                windows: [],
                unavailableReason: "probeFailed",
                unavailableMessage: "Antigravity usage returned malformed group entry.",
              });
              return;
            }
            const group = rawGroup as Record<string, unknown>;
            if (group.buckets !== undefined && !Array.isArray(group.buckets)) {
              done({
                engine: "agy",
                accountId,
                ...(localEmail ? { email: localEmail } : {}),
                checkedAt: new Date().toISOString(),
                windows: [],
                unavailableReason: "probeFailed",
                unavailableMessage: "Antigravity usage returned malformed buckets list.",
              });
              return;
            }
            const familyRaw =
              typeof group.name === "string"
                ? group.name.trim().replace(/^(gemini|claude and gpt)\s+models$/i, "$1")
                : "";
            const buckets = (group.buckets as unknown[] | undefined) ?? [];
            for (const rawBucket of buckets) {
              if (!rawBucket || typeof rawBucket !== "object" || Array.isArray(rawBucket)) {
                done({
                  engine: "agy",
                  accountId,
                  ...(localEmail ? { email: localEmail } : {}),
                  checkedAt: new Date().toISOString(),
                  windows: [],
                  unavailableReason: "probeFailed",
                  unavailableMessage: "Antigravity usage returned malformed bucket entry.",
                });
                return;
              }
              const bucket = rawBucket as Record<string, unknown>;
              if (
                bucket.remaining_fraction !== undefined &&
                (typeof bucket.remaining_fraction !== "number" ||
                  !Number.isFinite(bucket.remaining_fraction))
              ) {
                done({
                  engine: "agy",
                  accountId,
                  ...(localEmail ? { email: localEmail } : {}),
                  checkedAt: new Date().toISOString(),
                  windows: [],
                  unavailableReason: "probeFailed",
                  unavailableMessage: "Antigravity usage returned invalid remaining_fraction.",
                });
                return;
              }
              if (typeof bucket.remaining_fraction !== "number") {
                continue;
              }
              const id = String(bucket.id ?? "agy");
              const winKind: RemoteProviderLimitWindow["kind"] =
                bucket.window === "5h"
                  ? "session"
                  : bucket.window === "weekly"
                    ? "weekly"
                    : "other";
              const mins =
                winKind === "session" ? SESSION_MINS : winKind === "weekly" ? WEEK_MINS : undefined;
              const family =
                familyRaw ||
                (id.startsWith("gemini-")
                  ? "Gemini"
                  : id.startsWith("3p-")
                    ? "Claude and GPT"
                    : "Antigravity");
              const bucketName = typeof bucket.name === "string" ? bucket.name.trim() : "";
              const baseLabel =
                winKind === "session"
                  ? "Session"
                  : winKind === "weekly"
                    ? "Weekly"
                    : bucketName || "quota";
              const label =
                winKind !== "other" && family.toLowerCase() === "gemini"
                  ? baseLabel
                  : `${family} ${baseLabel}`;
              const resetsAt = isoFromString(bucket.reset_time);
              windows.push({
                id,
                kind: winKind,
                label,
                usedPercent: agyUsedPercent(bucket.remaining_fraction),
                ...optionalFields({
                  disabled: typeof bucket.disabled === "boolean" ? bucket.disabled : undefined,
                }),
                ...(resetsAt ? { resetsAt } : {}),
                ...(mins !== undefined ? { windowDurationMins: mins } : {}),
              });
            }
          }
          done(
            {
              engine: "agy",
              accountId,
              ...(localEmail ? { email: localEmail } : {}),
              checkedAt: new Date().toISOString(),
              ...optionalFields({ planLabel }),
              windows,
              ...(windows.length === 0
                ? {
                    unavailableReason: "unavailable",
                    unavailableMessage: "No Antigravity quota buckets returned.",
                  }
                : {}),
            },
            true,
          );
        } catch (err) {
          done({
            engine: "agy",
            accountId,
            ...(localEmail ? { email: localEmail } : {}),
            checkedAt: new Date().toISOString(),
            windows: [],
            unavailableReason: "probeFailed",
            unavailableMessage: err instanceof Error ? err.message : String(err),
          });
        }
      });
    });
  } finally {
    const exited = await killProcessTreeAndWait(proc);
    if (exited || !proc) {
      unregisterProc?.();
      try {
        if (mayCommit && !ctx.signal.aborted) await commitProbeCredentials(authSnapshot, ctx);
      } finally {
        fs.rmSync(probeTmpDir, { recursive: true, force: true });
      }
    } else if (ctx.retainSlotUntilExit) {
      // P1-R3-01: A stubborn process that did not exit before we return probeFailed MUST NEVER
      // commit auth state later; delayed cleanup only unregisters proc, removes tmpDir, and frees slot.
      ctx.markStale?.();
      ctx.retainSlotUntilExit(proc, () => {
        unregisterProc?.();
        fs.rmSync(probeTmpDir, { recursive: true, force: true });
      });
    } else {
      ctx.markStale?.();
    }
  }
  return resultSnap;
}

/** One small record per account, retained across auth invalidation without any credentials or quota data. */
interface LimitsFailure {
  readonly checkedAt: string;
  readonly stage: "egress" | "probe" | "unbound";
  consumed: boolean;
}

interface CachedLimits {
  createdAtMs: number;
  expiresAtMs: number;
  activityVersion: number;
  authEpoch: number;
  authDir: string;
  authFingerprint: string;
  failure?: LimitsFailure;
  snapshot: RemoteProviderLimitsSnapshot;
}

function inFailureBackoff(
  hit: CachedLimits | undefined,
  activityVersion: number,
  now: number,
): boolean {
  return (
    hit?.snapshot.unavailableReason === "probeFailed" &&
    hit.activityVersion === activityVersion &&
    now - hit.createdAtMs < FAILURE_BACKOFF_MS
  );
}

function safeClaudeEmail(
  raw: string | undefined,
  scrub: (value: string) => string,
): string | undefined {
  const email = raw?.trim();
  if (!email || !/^[^\s@]+@[^\s@]+$/.test(email) || email.includes("••••")) return undefined;
  return scrub(email) === email ? email : undefined;
}

function changedAuthFailure(
  engine: AgentEngineKind,
  accountId: string,
): RemoteProviderLimitsSnapshot {
  return {
    engine,
    accountId,
    checkedAt: new Date().toISOString(),
    windows: [],
    unavailableReason: "probeFailed",
    unavailableMessage: "Provider account credentials changed while probing limits.",
  };
}

export class ProviderLimitsProber {
  private readonly cache = new Map<string, CachedLimits>();
  private readonly lastFailure = new Map<string, LimitsFailure>();
  /** Monotonic per-(engine, accountId) turn activity version so idle clients never trigger overnight probes. */
  private readonly activityVersions = new Map<string, number>();
  private readonly lastClientRefresh = new Map<string, { atMs: number; activityVersion: number }>();
  private readonly inFlight = new Map<
    string,
    {
      gen: number;
      authEpoch: number;
      authFingerprint: string;
      recovery?: LimitsFailure;
      promise: Promise<RemoteProviderLimitsSnapshot>;
      abort: AbortController;
    }
  >();
  private readonly keyGenerations = new Map<string, number>();
  private readonly activeProcs = new Set<ChildProcess>();
  private pendingCleanups = 0;
  private cleanupErrorCount = 0;
  private activeSlotCount = 0;
  private readonly slotWaiters: Array<() => void> = [];
  private readonly unsubAuthEpoch: () => void;

  constructor() {
    this.unsubAuthEpoch = onAccountAuthEpochBumped((engine, accountId) => {
      this.invalidate(engine, accountId);
    });
  }

  hasPendingCleanup(): boolean {
    return this.activeProcs.size > 0 || this.pendingCleanups > 0 || this.activeSlotCount > 0;
  }

  getCleanupErrorCount(): number {
    return this.cleanupErrorCount;
  }

  private bumpGen(key: string): number {
    const next = (this.keyGenerations.get(key) ?? 0) + 1;
    this.keyGenerations.set(key, next);
    return next;
  }

  private getGen(key: string): number {
    return this.keyGenerations.get(key) ?? 0;
  }

  private async acquireSlot(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    if (this.activeSlotCount < MAX_CONCURRENT_PROBES) {
      this.activeSlotCount += 1;
      return true;
    }
    return new Promise<boolean>((resolve) => {
      const wake = () => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve(false);
          return;
        }
        this.activeSlotCount += 1;
        resolve(true);
      };
      const onAbort = () => {
        const idx = this.slotWaiters.indexOf(wake);
        if (idx >= 0) this.slotWaiters.splice(idx, 1);
        resolve(false);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.slotWaiters.push(wake);
    });
  }

  private releaseSlot(): void {
    this.activeSlotCount = Math.max(0, this.activeSlotCount - 1);
    while (this.activeSlotCount < MAX_CONCURRENT_PROBES && this.slotWaiters.length > 0) {
      const next = this.slotWaiters.shift();
      next?.();
    }
  }

  invalidate(engine?: AgentEngineKind, accountId?: string): void {
    if (!engine) {
      this.cache.clear();
      for (const [k, entry] of [...this.inFlight.entries()]) {
        this.bumpGen(k);
        entry.abort.abort();
        this.inFlight.delete(k);
      }
      for (const k of this.keyGenerations.keys()) {
        this.bumpGen(k);
      }
      return;
    }
    if (accountId) {
      const k = `${engine}:${accountId}`;
      this.cache.delete(k);
      this.bumpGen(k);
      const existing = this.inFlight.get(k);
      if (existing) {
        existing.abort.abort();
        this.inFlight.delete(k);
      }
      return;
    }
    for (const k of [...this.cache.keys()]) {
      if (k.startsWith(`${engine}:`)) {
        this.cache.delete(k);
        this.bumpGen(k);
      }
    }
    for (const [k, entry] of [...this.inFlight.entries()]) {
      if (k.startsWith(`${engine}:`)) {
        this.bumpGen(k);
        entry.abort.abort();
        this.inFlight.delete(k);
      }
    }
  }

  async stopAll(): Promise<void> {
    this.invalidate();
    const procs = [...this.activeProcs];
    await Promise.all(procs.map((p) => killProcessTreeAndWait(p, 800)));
  }

  async dispose(): Promise<void> {
    this.unsubAuthEpoch();
    await this.stopAll();
    this.lastFailure.clear();
  }

  markAccountActivity(engine: AgentEngineKind, accountId = "default"): void {
    const cleanId = (accountId || "default").trim().toLowerCase() || "default";
    const k = `${engine}:${cleanId}`;
    this.activityVersions.set(k, (this.activityVersions.get(k) ?? 0) + 1);
  }

  getActivityVersion(engine: AgentEngineKind, accountId = "default"): number {
    const cleanId = (accountId || "default").trim().toLowerCase() || "default";
    return this.activityVersions.get(`${engine}:${cleanId}`) ?? 0;
  }

  /**
   * Captures live `rate_limit_event` windows streamed during an active Claude chat session so passive
   * UI reads and Admin Console receive zero-cost real-time limits without hammering `/api/oauth/usage`.
   */
  recordLiveClaudeRateLimit(
    accountId: string,
    authDir: string,
    info: Record<string, unknown>,
  ): void {
    const cleanId = (accountId || "default").trim().toLowerCase() || "default";
    if (!authDir) return;
    const now = Date.now();
    const incoming = filterExpiredWindows(claudeRateLimitEventWindows(info), now);
    if (incoming.length === 0) return;

    const key = `claude:${cleanId}`;
    const authEpoch = getAccountAuthEpoch("claude", cleanId);
    const authFingerprint = computeAccountAuthFingerprint("claude", authDir);
    const activityVersion = this.getActivityVersion("claude", cleanId);
    const prior = this.currentEntry(key, authEpoch, authFingerprint);
    const merged = new Map<string, RemoteProviderLimitWindow>();
    if (prior) {
      for (const w of filterExpiredWindows(prior.snapshot.windows, now)) {
        merged.set(w.id, w);
      }
    }
    for (const w of incoming) {
      const existing = merged.get(w.id);
      merged.set(w.id, {
        ...w,
        ...(!w.resetsAt && existing?.resetsAt ? { resetsAt: existing.resetsAt } : {}),
      });
    }
    const email = prior?.snapshot.email ?? this.getClaudeAccountEmail(cleanId, authDir);
    const planLabel = prior?.snapshot.planLabel;
    const safeSnap = this.sanitizeSnapshot(
      {
        engine: "claude",
        accountId: cleanId,
        ...(email ? { email } : {}),
        ...(planLabel ? { planLabel } : {}),
        checkedAt: new Date(now).toISOString(),
        windows: [...merged.values()],
      },
      authDir,
    );
    this.lastFailure.delete(key);
    this.cache.set(key, {
      createdAtMs: now,
      expiresAtMs: now + CACHE_TTL_MS,
      activityVersion,
      authEpoch,
      authDir,
      authFingerprint,
      snapshot: safeSnap,
    });
  }

  private currentEntry(
    key: string,
    authEpoch: number,
    authFingerprint: string,
  ): CachedLimits | undefined {
    const hit = this.cache.get(key);
    if (hit && (hit.authEpoch !== authEpoch || hit.authFingerprint !== authFingerprint)) {
      this.cache.delete(key);
      return undefined;
    }
    return hit;
  }

  private readEntry(
    engine: AgentEngineKind,
    accountId: string,
    authDir?: string,
  ): CachedLimits | undefined {
    const cleanId = (accountId || "default").trim().toLowerCase() || "default";
    const key = `${engine}:${cleanId}`;
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    const fingerprint = computeAccountAuthFingerprint(engine, authDir ?? hit.authDir);
    return this.currentEntry(key, getAccountAuthEpoch(engine, cleanId), fingerprint);
  }

  isIdleProbeFailedBackoff(
    engine: AgentEngineKind,
    accountId = "default",
    authDir?: string,
  ): boolean {
    const hit = this.readEntry(engine, accountId, authDir);
    return inFailureBackoff(hit, this.getActivityVersion(engine, accountId), Date.now());
  }

  private collectActiveAuthSecrets(engine: AgentEngineKind, authDir: string | undefined): string[] {
    if (!authDir || !fs.existsSync(authDir)) return [];
    const secrets = new Set<string>();
    const add = (val: unknown) => {
      if (typeof val === "string") {
        const s = val.trim();
        if (s.length >= 12) secrets.add(s);
      }
    };
    const walkSecrets = (obj: unknown) => {
      if (!obj || typeof obj !== "object") return;
      if (Array.isArray(obj)) {
        for (const item of obj) walkSecrets(item);
        return;
      }
      // P0-R4-02: Always recurse into nested objects (e.g., Codex `tokens: { access_token, refresh_token }`) BEFORE leaf string checks!
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        if (v && typeof v === "object") {
          walkSecrets(v);
        } else if (typeof v === "string" && /token|secret|api_?key/i.test(k) && !/email/i.test(k)) {
          add(v);
        }
      }
    };
    try {
      if (engine === "codex") {
        const f = path.join(authDir, "auth.json");
        if (isRegularNonSymlinkFile(f)) walkSecrets(JSON.parse(fs.readFileSync(f, "utf8")));
      } else if (engine === "claude") {
        const setup = readClaudeSetupToken(authDir);
        if (setup) add(setup.token);
        for (const name of [".credentials.json", "credentials.json"]) {
          const f = path.join(authDir, name);
          if (isRegularNonSymlinkFile(f)) walkSecrets(JSON.parse(fs.readFileSync(f, "utf8")));
        }
      } else if (engine === "agy") {
        const active = resolveActiveAgyCredential(authDir);
        if (active && isRegularNonSymlinkFile(active.srcTokenPath)) {
          walkSecrets(JSON.parse(fs.readFileSync(active.srcTokenPath, "utf8")));
        }
      }
    } catch {
      // ignore malformed files
    }
    return [...secrets];
  }

  private accountTextScrubber(engine: AgentEngineKind, authDir?: string) {
    const liveSecrets = this.collectActiveAuthSecrets(engine, authDir);
    return (raw: string): string => {
      let out = redactSecrets(raw);
      for (const sec of liveSecrets) {
        if (out.includes(sec)) out = out.split(sec).join("••••");
      }
      return out;
    };
  }

  /** Use only this account's local or identity-checked cached metadata. Never probe on open. */
  getClaudeAccountEmail(accountId: string, authDir: string | undefined): string | undefined {
    if (!authDir) return undefined;
    const email =
      readLocalAccountEmail("claude", authDir)?.trim() ||
      this.readEntry("claude", accountId, authDir)?.snapshot.email;
    return email ? safeClaudeEmail(email, this.accountTextScrubber("claude", authDir)) : undefined;
  }

  getAccountEmail(
    engine: AgentEngineKind,
    accountId: string,
    authDir: string,
    cachedEmail?: string,
  ): string | undefined {
    return engine === "claude"
      ? this.getClaudeAccountEmail(accountId, authDir)
      : (cachedEmail ?? readLocalAccountEmail(engine, authDir));
  }

  /** Scrub both known token patterns and opaque credentials from every public snapshot field. */
  private sanitizeSnapshot(
    snap: RemoteProviderLimitsSnapshot,
    authDir?: string,
  ): RemoteProviderLimitsSnapshot {
    const scrubText = this.accountTextScrubber(snap.engine, authDir);
    const safeMsg = snap.unavailableMessage ? scrubText(snap.unavailableMessage) : undefined;
    const { email, ...fields } = snap;
    const safeEmail =
      snap.engine === "claude"
        ? safeClaudeEmail(email, scrubText)
        : email
          ? scrubText(email)
          : undefined;
    const safePlan = snap.planLabel ? scrubText(snap.planLabel) : undefined;
    // A label containing credentials cannot safely identify a model, including via its derived slug.
    const safeWindows = snap.windows.filter(
      (w) => scrubText(w.label) === w.label && scrubText(w.id) === w.id,
    );
    return {
      ...fields,
      ...(safeEmail !== undefined ? { email: safeEmail } : {}),
      ...(safePlan !== undefined ? { planLabel: safePlan } : {}),
      windows: safeWindows,
      ...(safeMsg !== undefined ? { unavailableMessage: safeMsg } : {}),
    };
  }

  /**
   * Pure read-only cache lookup for Admin Console & passive UI views (Fixes P1-R2-06 + P1-R3-04:
   * checks expired `resetsAt` BEFORE TTL hit so reset windows never display stale percentages,
   * and never evicts idle-reusable snapshots just because 90s elapsed!).
   */
  getCached(
    engine: AgentEngineKind,
    accountId: string,
    authDir?: string,
  ): RemoteProviderLimitsSnapshot | null {
    const hit = this.readEntry(engine, accountId, authDir);
    return hit
      ? this.visibleSnapshot(hit, this.getActivityVersion(engine, accountId), Date.now())
      : null;
  }

  private visibleSnapshot(
    hit: CachedLimits,
    activityVersion: number,
    now: number,
  ): RemoteProviderLimitsSnapshot | null {
    const idleUnchanged = activityVersion === hit.activityVersion;
    const windows = filterExpiredWindows(hit.snapshot.windows, now);
    if (hit.snapshot.windows.length && !windows.length) {
      if (!idleUnchanged) return null;
      return {
        ...hit.snapshot,
        windows: [],
        unavailableReason: "unavailable",
        unavailableMessage:
          "Quota window reset while idle; refresh or start a turn to fetch updated limits.",
      };
    }
    if (hit.expiresAtMs <= now) {
      if (!idleUnchanged || hit.snapshot.unavailableReason === "probeFailed") {
        return null;
      }
    }
    return windows.length === hit.snapshot.windows.length
      ? hit.snapshot
      : { ...hit.snapshot, windows };
  }

  async probe(
    input: ProviderLimitsRefresh & {
      engine: AgentEngineKind;
      accountId: string;
      authDir: string;
      executable: string | undefined;
      egressGuard: EgressGuard | undefined;
      allowDirectEgress?: boolean;
      /** Unthrottled admin refresh. Client requests use fresh and the per-account cooldown. */
      forceRefresh?: boolean;
      timeoutMs?: number;
    },
  ): Promise<RemoteProviderLimitsSnapshot> {
    const cleanId = (input.accountId || "default").trim().toLowerCase() || "default";
    const key = `${input.engine}:${cleanId}`;

    // P1-08: Local setup-token capability check BEFORE any egress/network/slot gating!
    if (input.engine === "claude" && readClaudeSetupToken(input.authDir)) {
      return {
        engine: "claude",
        accountId: cleanId,
        checkedAt: new Date().toISOString(),
        windows: [],
        unavailableReason: "unsupported",
        unavailableMessage:
          "1-year setup-token (inference-only scope) does not expose 5h/7d usage windows; switch to standard OAuth if quota probing is needed.",
      };
    }

    const startAuthEpoch = getAccountAuthEpoch(input.engine, cleanId);
    const startAuthFingerprint = computeAccountAuthFingerprint(input.engine, input.authDir);
    const startActivityVersion = this.getActivityVersion(input.engine, cleanId);
    const now = Date.now();
    const cached = this.currentEntry(key, startAuthEpoch, startAuthFingerprint);
    let existing = this.inFlight.get(key);
    if (
      existing &&
      (existing.gen !== this.getGen(key) ||
        existing.authEpoch !== startAuthEpoch ||
        existing.authFingerprint !== startAuthFingerprint ||
        existing.abort.signal.aborted)
    ) {
      this.bumpGen(key);
      existing.abort.abort();
      this.inFlight.delete(key);
      existing = undefined;
    }

    // A transport failure before this host's first read has no history and follows the normal path.
    // Only the authenticated cache entry that owns this failure can authorize a retry or replay.
    const requestedAt = input.fresh ? input.recoverFromFailedAt : undefined;
    const recovery = requestedAt ? this.lastFailure.get(key) : undefined;
    if (requestedAt && !recovery) {
      // An old account's retry must not become a first read after the default account changes.
      for (const failure of this.lastFailure.values()) {
        if (failure.checkedAt === requestedAt) return changedAuthFailure(input.engine, cleanId);
      }
    }
    if (recovery) {
      if (cached?.failure !== recovery) return changedAuthFailure(input.engine, cleanId);
      const matches = recovery.checkedAt === requestedAt;
      if (matches && existing?.recovery === recovery) return existing.promise;
      if (
        !matches ||
        recovery.consumed ||
        now - Date.parse(recovery.checkedAt) < FAILURE_RECOVERY_DELAY_MS
      ) {
        if (cached.snapshot.unavailableReason === "probeFailed") return cached.snapshot;
        return (
          this.visibleSnapshot(cached, startActivityVersion, now) ??
          changedAuthFailure(input.engine, cleanId)
        );
      }
      recovery.consumed = true;
    }

    const inBackoff = inFailureBackoff(cached, startActivityVersion, now);
    let forceRefresh = input.forceRefresh;
    if (input.fresh) {
      const previous = this.lastClientRefresh.get(key);
      const cooling =
        previous?.activityVersion === startActivityVersion &&
        now - previous.atMs < CLIENT_REFRESH_COOLDOWN_MS;
      if (recovery || (!cooling && !inBackoff)) {
        this.lastClientRefresh.set(key, { atMs: now, activityVersion: startActivityVersion });
        forceRefresh = true;
      }
    }
    if (cached && !forceRefresh) {
      const visible = this.visibleSnapshot(cached, startActivityVersion, now);
      if (visible) return visible;
      // Keep idle failures in backoff even after they disappear from the 20s UI cache.
      if (inBackoff) return cached.snapshot;
    }
    if (existing) return existing.promise;
    const gen = this.getGen(key);

    const abort = new AbortController();
    const effectiveTimeoutMs =
      typeof input.timeoutMs === "number" &&
      Number.isFinite(input.timeoutMs) &&
      input.timeoutMs >= 250
        ? input.timeoutMs
        : PROBE_TIMEOUT_MS;
    const deadlineMs = Date.now() + effectiveTimeoutMs;
    const registerProc = (proc: ChildProcess) => {
      this.activeProcs.add(proc);
      return () => {
        this.activeProcs.delete(proc);
      };
    };

    let markedStale = false;
    let expectedAuthFingerprint = startAuthFingerprint;
    const failed = (unavailableMessage: string): RemoteProviderLimitsSnapshot => ({
      engine: input.engine,
      accountId: cleanId,
      checkedAt: new Date().toISOString(),
      windows: [],
      unavailableReason: "probeFailed",
      unavailableMessage,
    });
    const publish = (
      snap: RemoteProviderLimitsSnapshot,
      stage: LimitsFailure["stage"] = "probe",
    ): RemoteProviderLimitsSnapshot => {
      // Validate the original account before reading metadata or granting recovery.
      const endAuthEpoch = getAccountAuthEpoch(input.engine, cleanId);
      const endAuthFingerprint = computeAccountAuthFingerprint(input.engine, input.authDir);
      const stillValid =
        !markedStale &&
        this.getGen(key) === gen &&
        endAuthEpoch === startAuthEpoch &&
        endAuthFingerprint === expectedAuthFingerprint &&
        !abort.signal.aborted;
      if (!stillValid) {
        this.currentEntry(key, endAuthEpoch, endAuthFingerprint);
        return changedAuthFailure(input.engine, cleanId);
      }
      if (snap.unavailableReason === "probeFailed" && !snap.email?.trim()) {
        const prior = this.currentEntry(key, endAuthEpoch, endAuthFingerprint);
        const email = this.getAccountEmail(
          input.engine,
          cleanId,
          input.authDir,
          prior?.snapshot.email,
        );
        if (email) snap = { ...snap, email };
      }
      const safeSnap = this.sanitizeSnapshot(snap, input.authDir);
      const nowStamp = Date.now();
      if (stage === "unbound")
        return { ...safeSnap, windows: filterExpiredWindows(safeSnap.windows, nowStamp) };
      const ttl = safeSnap.windows.length > 0 ? CACHE_TTL_MS : 20_000;
      let failure = recovery;
      if (safeSnap.unavailableReason === "probeFailed") {
        // The full delay starts after timeout and cleanup, at publication. Never chain failed retries.
        safeSnap.checkedAt = new Date(nowStamp).toISOString();
        // Two failures published in the same millisecond cannot be distinguished on the wire.
        const ambiguous = this.lastFailure.get(key)?.checkedAt === safeSnap.checkedAt;
        failure = {
          checkedAt: safeSnap.checkedAt,
          stage,
          consumed: recovery !== undefined || ambiguous,
        };
        this.lastFailure.set(key, failure);
      }
      const entry: CachedLimits = {
        createdAtMs: nowStamp,
        expiresAtMs: nowStamp + ttl,
        activityVersion: startActivityVersion,
        authEpoch: startAuthEpoch,
        authDir: input.authDir,
        authFingerprint: endAuthFingerprint,
        ...optionalFields({ failure }),
        snapshot: safeSnap,
      };
      this.cache.set(key, entry);
      return this.visibleSnapshot(entry, startActivityVersion, nowStamp)!;
    };

    const task = (async (): Promise<RemoteProviderLimitsSnapshot> => {
      let proxyEnv: Record<string, string> = {};
      const guard = input.egressGuard;
      if (guard) {
        if (!guard.isStrict) {
          return publish(
            failed(
              "EGRESS_GUARD_REQUIRED: Strict verified EgressGuard (--egress-proxy + --require-exit-ip) is required before probing provider limits.",
            ),
            "unbound",
          );
        }
        let failureStage: LimitsFailure["stage"] = "egress";
        try {
          // A background check can have repopulated the guard's TTL during the 15s wait.
          await guard.assertVerified(recovery?.stage === "egress");
          failureStage = "unbound";
          if (abort.signal.aborted || !guard.getStatus().verified) {
            throw new Error("Egress verification invalidated before spawning probe");
          }
          proxyEnv = guard.getAgentProxyEnv();
          if (!proxyEnv.HTTPS_PROXY && !proxyEnv.HTTP_PROXY) {
            throw new Error("EgressGuard did not provide a valid proxy URL");
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const terminal =
            (err instanceof Error && err.name === "AbortError") ||
            /^(?:EGRESS_EXIT_IP_MISMATCH|EGRESS_PROXY_REQUIRED|EgressGuard stop)/i.test(message);
          const reason = classifyLimitsError(
            input.engine,
            message,
            "EGRESS_GUARD_REQUIRED: Strict verified egress proxy failed while probing provider limits.",
          );
          return publish(failed(reason), terminal ? "unbound" : failureStage);
        }
      } else if (!input.allowDirectEgress || recovery?.stage === "egress") {
        return publish(
          failed(
            "EGRESS_GUARD_REQUIRED: Strict verified egress proxy is required before probing provider limits (or start host with --allow-direct-egress).",
          ),
          "unbound",
        );
      }

      if (!input.authDir) {
        return {
          engine: input.engine,
          accountId: input.accountId,
          checkedAt: new Date().toISOString(),
          windows: [],
          unavailableReason: "unauthenticated",
          unavailableMessage: `Auth directory is not configured for ${input.engine} account "${input.accountId}".`,
        };
      }

      const acquired = await this.acquireSlot(abort.signal);
      if (!acquired) {
        return publish(failed("Provider limits probe was cancelled before starting."), "unbound");
      }

      let snap: RemoteProviderLimitsSnapshot;
      let slotRetainedByStubbornProc = false;
      const retainSlotUntilExit = (
        stubbornProc: ChildProcess,
        onExited: () => Promise<void> | void,
      ) => {
        if (slotRetainedByStubbornProc) return;
        slotRetainedByStubbornProc = true;
        this.pendingCleanups += 1;
        let finished = false;
        let timer: NodeJS.Timeout | undefined;
        const finalize = () => {
          if (finished) return;
          finished = true;
          if (timer) clearInterval(timer);
          // P2-R4-01: Execute onExited inside Promise.resolve().then(...) so synchronous fs errors
          // are caught and NEVER leak pendingCleanups or probe concurrency slots!
          void Promise.resolve()
            .then(() => onExited())
            .catch(() => {
              this.cleanupErrorCount += 1;
            })
            .finally(() => {
              this.pendingCleanups = Math.max(0, this.pendingCleanups - 1);
              this.releaseSlot();
            });
        };
        if (stubbornProc.exitCode !== null || stubbornProc.signalCode !== null) {
          finalize();
          return;
        }
        stubbornProc.once("close", finalize);
        timer = setInterval(() => {
          if (finished) return;
          if (stubbornProc.exitCode !== null || stubbornProc.signalCode !== null) {
            finalize();
            return;
          }
          try {
            if (process.platform !== "win32" && stubbornProc.pid && stubbornProc.pid > 0) {
              try {
                process.kill(-stubbornProc.pid, "SIGKILL");
              } catch {
                stubbornProc.kill("SIGKILL");
              }
            } else {
              stubbornProc.kill("SIGKILL");
            }
          } catch {
            // ignore
          }
        }, 1500);
        timer.unref?.();
      };

      try {
        if (abort.signal.aborted || getAccountAuthEpoch(input.engine, cleanId) !== startAuthEpoch) {
          snap = failed("Provider limits probe was cancelled before starting.");
        } else {
          // OAuth refreshes and probes share this gate. Recheck the deadline and exit policy inside it.
          snap = await withAccountAuthCliGate(input.engine, cleanId, async () => {
            if (
              abort.signal.aborted ||
              getAccountAuthEpoch(input.engine, cleanId) !== startAuthEpoch
            ) {
              return failed(
                "Provider limits probe was cancelled while waiting for account auth gate.",
              );
            }
            if (isAccountLoginActive(input.engine, cleanId)) {
              return failed(
                "Account login is currently active; retry usage probe once login finishes.",
              );
            }
            if (Date.now() >= deadlineMs) {
              return failed("Timed out waiting for account auth gate before probing limits.");
            }
            if (guard) {
              if (!guard.isStrict || !guard.getStatus().verified) {
                return failed(
                  "Egress verification invalidated while waiting for account auth gate.",
                );
              }
              proxyEnv = guard.getAgentProxyEnv();
              if (!proxyEnv.HTTPS_PROXY && !proxyEnv.HTTP_PROXY) {
                return failed("EgressGuard did not provide an active proxy after acquiring gate.");
              }
            }
            // A normal probe may adopt refreshed credentials. A retry belongs to the original failure.
            const gateFp = computeAccountAuthFingerprint(input.engine, input.authDir);
            if (recovery && gateFp !== startAuthFingerprint) {
              markedStale = true;
              return changedAuthFailure(input.engine, cleanId);
            }
            expectedAuthFingerprint = gateFp;
            const ctx: ProbeExecCtx = {
              deadlineMs,
              signal: abort.signal,
              registerProc,
              retainSlotUntilExit,
              markStale: () => {
                markedStale = true;
              },
              onRefreshedAuthFingerprint: (nextFp: string) => {
                expectedAuthFingerprint = nextFp;
              },
            };
            if (input.engine === "codex") {
              return probeCodexLimits(cleanId, input.authDir, input.executable, proxyEnv, ctx);
            }
            if (input.engine === "claude") {
              return probeClaudeLimits(cleanId, input.authDir, input.executable, proxyEnv, ctx);
            }
            return probeAgyLimits(cleanId, input.authDir, input.executable, proxyEnv, ctx);
          });
        }
      } catch (error) {
        if (!(error instanceof CredentialCommitError)) throw error;
        snap = failed(error.message);
      } finally {
        if (!slotRetainedByStubbornProc) {
          this.releaseSlot();
        }
      }

      return publish(snap);
    })()
      .then((snapshot) => {
        // An aborted first read can return a failure without publishing a cache entry.
        // A late cancellation must never replace a newer account's recovery record.
        if (snapshot.unavailableReason === "probeFailed" && !this.lastFailure.has(key)) {
          this.lastFailure.set(key, {
            checkedAt: snapshot.checkedAt,
            stage: "unbound",
            consumed: true,
          });
        }
        return snapshot;
      })
      .finally(() => {
        const cur = this.inFlight.get(key);
        if (cur && cur.promise === task) {
          this.inFlight.delete(key);
        }
      });

    this.inFlight.set(key, {
      gen,
      authEpoch: startAuthEpoch,
      authFingerprint: startAuthFingerprint,
      ...optionalFields({ recovery }),
      promise: task,
      abort,
    });
    return task;
  }
}
