import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AgentEngineKind,
  RemoteProviderLimitWindow,
  RemoteProviderLimitsSnapshot,
} from "../protocol/types.ts";
import type { EgressGuard } from "./egressGuard.ts";
import {
  commitUpdatedAuthSnapshot,
  getAccountAuthEpoch,
  isAccountLoginActive,
  onAccountAuthEpochBumped,
  prepareAuthSnapshotSync,
  withAccountAuthLock,
  type AuthSyncSnapshot,
} from "./accountAuthSync.ts";

const CACHE_TTL_MS = 90_000;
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
  return Math.max(0, Math.min(100, Math.round(v * 10) / 10));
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

function resolveBinSpawn(explicit: string | undefined, fallback: string): { cmd: string; prefix: string[] } {
  if (explicit && fs.existsSync(explicit)) {
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(explicit)) {
      return { cmd: process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe", prefix: ["/d", "/s", "/c", explicit] };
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
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    if (typeof payload.email === "string" && payload.email.includes("@")) return payload.email;
    const profile = payload["https://api.openai.com/profile"] as Record<string, unknown> | undefined;
    if (typeof profile?.email === "string" && profile.email.includes("@")) return profile.email;
  } catch {
    // ignore
  }
  return undefined;
}

interface ActiveAgyCredential {
  srcTokenPath: string;
  tokenName: string;
  /** True iff the real source directory currently contains the unified session marker file. */
  hasSourceUnifiedMarker: boolean;
  /** True when the ephemeral shadow CLI directory needs the unified marker to read `tokenName`. */
  needsShadowUnifiedMarker: boolean;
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
 * Shared active Antigravity credential resolver (matches native `antigravityUsageLimits.ts:151-162`):
 * strictly searches `antigravity-acp/` first (then flat `authDir`), NEVER `antigravity-cli/`.
 */
function resolveActiveAgyCredential(authDir: string): ActiveAgyCredential | null {
  if (!authDir || !fs.existsSync(authDir)) return null;
  const acpSrcDir = path.join(authDir, "antigravity-acp");
  const unified = "antigravity-oauth-token-unified";
  const unifiedMarker = `${unified}-session`;
  const legacy = "antigravity-oauth-token";
  const altUnified = "unified-oauth-token";
  for (const dir of [acpSrcDir, authDir]) {
    if (!fs.existsSync(dir)) continue;
    const markerPath = path.join(dir, unifiedMarker);
    const hasSourceUnifiedMarker = isRegularNonSymlinkFile(markerPath);
    const unifiedPath = path.join(dir, unified);
    if (hasSourceUnifiedMarker && isRegularNonSymlinkFile(unifiedPath)) {
      return {
        srcTokenPath: unifiedPath,
        tokenName: unified,
        hasSourceUnifiedMarker: true,
        needsShadowUnifiedMarker: true,
      };
    }
    const legacyPath = path.join(dir, legacy);
    if (isRegularNonSymlinkFile(legacyPath)) {
      return {
        srcTokenPath: legacyPath,
        tokenName: legacy,
        hasSourceUnifiedMarker,
        needsShadowUnifiedMarker: false,
      };
    }
    if (isRegularNonSymlinkFile(unifiedPath)) {
      return {
        srcTokenPath: unifiedPath,
        tokenName: unified,
        hasSourceUnifiedMarker,
        needsShadowUnifiedMarker: true,
      };
    }
    const altUnifiedPath = path.join(dir, altUnified);
    if (isRegularNonSymlinkFile(altUnifiedPath)) {
      return {
        srcTokenPath: altUnifiedPath,
        tokenName: altUnified,
        hasSourceUnifiedMarker,
        needsShadowUnifiedMarker: false,
      };
    }
  }
  return null;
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
      const hash = crypto.createHash("sha256").update(fs.readFileSync(active.srcTokenPath)).digest("hex");
      return `agy:${active.srcTokenPath}|m=${active.hasSourceUnifiedMarker ? 1 : 0}|${hash}`;
    }
    if (engine === "codex") {
      const f = path.join(authDir, "auth.json");
      if (!isRegularNonSymlinkFile(f)) return "codex:none";
      const hash = crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
      return `codex:${hash}`;
    }
    if (engine === "claude") {
      const parts: string[] = [];
      for (const name of [".credentials.json", "credentials.json", ".claude.json"]) {
        const f = path.join(authDir, name);
        if (!isRegularNonSymlinkFile(f)) continue;
        const hash = crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
        parts.push(`${name}=${hash}`);
      }
      return parts.length > 0 ? `claude:${parts.join("|")}` : "claude:none";
    }
  } catch {
    return `${engine}:err`;
  }
  return `${engine}:none`;
}

function hasNonEmptyStringField(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.some((k) => typeof obj[k] === "string" && (obj[k] as string).trim().length > 0);
}

function isValidAgyCredentialPayload(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const rec = parsed as Record<string, unknown>;
  const tokenKeys = [
    "access_token",
    "refresh_token",
    "id_token",
    "accessToken",
    "refreshToken",
    "idToken",
    "token",
  ] as const;
  if (hasNonEmptyStringField(rec, tokenKeys)) return true;
  for (const nestedKey of ["token", "tokens", "oauth", "credentials"] as const) {
    const nested = rec[nestedKey];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      if (hasNonEmptyStringField(nested as Record<string, unknown>, tokenKeys)) return true;
    }
  }
  return false;
}

/** Lightweight local-only email/identity reader (no network call) for account cards. */
export function readLocalAccountEmail(engine: AgentEngineKind, authDir: string): string | undefined {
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
      for (const name of [".claude.json", ".credentials.json", "credentials.json"]) {
        const f = path.join(authDir, name);
        if (!fs.existsSync(f)) continue;
        const j = JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>;
        const oauth = j.oauthAccount as Record<string, unknown> | undefined;
        if (typeof oauth?.emailAddress === "string" && oauth.emailAddress) return oauth.emailAddress;
        if (typeof j.email === "string" && j.email) return j.email;
      }
      return undefined;
    }
    if (engine === "agy") {
      const active = resolveActiveAgyCredential(authDir);
      if (!active) return undefined;
      const j = JSON.parse(fs.readFileSync(active.srcTokenPath, "utf8")) as Record<string, unknown>;
      if (typeof j.id_token_email === "string" && j.id_token_email) return j.id_token_email;
      if (typeof j.email === "string" && j.email) return j.email;
      return undefined;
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
      const rawLine = buf.length < MAX_LINE_BYTES ? buf + part.slice(0, MAX_LINE_BYTES - buf.length) : buf;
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
  if (indiv && typeof indiv.remainingPercent === "number" && Number.isFinite(indiv.remainingPercent)) {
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
  let probeSucceeded = false;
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
      const done = (snap: RemoteProviderLimitsSnapshot, succeeded = false) => {
        if (settled) return;
        settled = true;
        probeSucceeded = succeeded;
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
      let rateRpcError: string | null = null;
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
          const isAuthErr = /unauth|login|sign\s*in|401|token/i.test(rateRpcError);
          done({
            engine: "codex",
            accountId,
            ...(email ? { email } : {}),
            ...(planLabel ? { planLabel } : {}),
            checkedAt: new Date().toISOString(),
            windows: [],
            unavailableReason: isAuthErr ? "unauthenticated" : "probeFailed",
            unavailableMessage: rateRpcError,
          });
          return;
        }
        const byId = rateRes?.rateLimitsByLimitId as Record<string, Record<string, unknown>> | undefined;
        let primarySnap: Record<string, unknown> | null | undefined = byId?.codex;
        if (!primarySnap) {
          const direct = (rateRes?.rateLimits as Record<string, unknown> | undefined) ?? rateRes;
          const lid = typeof direct?.limitId === "string" ? direct.limitId.trim().toLowerCase() : "";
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
              ? { unavailableReason: "unsupported", unavailableMessage: "No subscription windows reported." }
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
          done({
            engine: "codex",
            accountId,
            ...(localEmail ? { email: localEmail } : {}),
            checkedAt: new Date().toISOString(),
            windows: [],
            unavailableReason: "probeFailed",
            unavailableMessage: typeof e.message === "string" ? e.message : "Codex initialize failed.",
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
              unavailableMessage: errMsg,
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
            rateRpcError = typeof e.message === "string" ? e.message : "account/rateLimits/read failed";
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
          unavailableMessage: err.message,
        });
      });
      proc.once("close", () => {
        if (!settled) {
          done({
            engine: "codex",
            accountId,
            ...(email ? { email } : {}),
            ...(planLabel ? { planLabel } : {}),
            checkedAt,
            windows: [],
            unavailableReason: "probeFailed",
            unavailableMessage: errBuf.trim().slice(0, 200) || "Codex app-server exited before returning limits.",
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
      if (probeSucceeded && !ctx.signal.aborted && authSnapshot) {
        const commitRes = await commitUpdatedAuthSnapshot(authSnapshot, {
          signal: ctx.signal,
          requireAuthIdentityUnchanged: true,
        }).catch(() => null);
        if (
          !commitRes ||
          commitRes.aborted ||
          !commitRes.authIdentityValid ||
          commitRes.skippedConflicts.length > 0
        ) {
          ctx.markStale?.();
        } else if (commitRes.updatedAuthFiles.length > 0 && commitRes.committedAuthFingerprint) {
          ctx.onRefreshedAuthFingerprint?.(commitRes.committedAuthFingerprint);
        }
      }
      if (tmpDir) {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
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
  let probeSucceeded = false;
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
    fs.writeFileSync(probeSettingsFile, JSON.stringify({ disableAllHooks: true }), { encoding: "utf8", mode: 0o600 });
    fs.writeFileSync(probeMcpConfigFile, JSON.stringify({ mcpServers: {} }), { encoding: "utf8", mode: 0o600 });

    const spec = resolveBinSpawn(executable, process.platform === "win32" ? "claude.cmd" : "claude");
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
      const done = (snap: RemoteProviderLimitsSnapshot, succeeded = false) => {
        if (settled) return;
        settled = true;
        probeSucceeded = succeeded;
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
              const errMsg = typeof resp.error === "string" ? resp.error : "Claude initialize failed.";
              const isAuthErr = /unauth|login|sign\s*in|401|token/i.test(errMsg);
              done({
                engine: "claude",
                accountId,
                ...(email ? { email } : {}),
                ...(planLabel ? { planLabel } : {}),
                checkedAt: new Date().toISOString(),
                windows: [],
                unavailableReason: isAuthErr ? "unauthenticated" : "probeFailed",
                unavailableMessage: errMsg,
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
              const errMsg = typeof resp.error === "string" ? resp.error : "Claude get_usage failed.";
              const isAuthErr = /unauth|login|sign\s*in|401|token/i.test(errMsg);
              done({
                engine: "claude",
                accountId,
                ...(email ? { email } : {}),
                ...(planLabel ? { planLabel } : {}),
                checkedAt: new Date().toISOString(),
                windows: [],
                unavailableReason: isAuthErr ? "unauthenticated" : "probeFailed",
                unavailableMessage: errMsg,
              });
              return;
            }
            const available = payload.rate_limits_available === true;
            const rateLimits = payload.rate_limits as Record<string, unknown> | undefined;
            if (!available || !rateLimits) {
              done({
                engine: "claude",
                accountId,
                ...(email ? { email } : {}),
                ...(planLabel ? { planLabel } : {}),
                checkedAt: new Date().toISOString(),
                windows: [],
                unavailableReason: available ? "probeFailed" : "unsupported",
                unavailableMessage: "Claude usage limits unavailable for this account.",
              });
              return;
            }
            const windows: RemoteProviderLimitWindow[] = [];
            const fiveH = rateLimits.five_hour as Record<string, unknown> | null | undefined;
            if (fiveH && typeof fiveH.utilization === "number" && Number.isFinite(fiveH.utilization)) {
              const resetsAt = isoFromString(fiveH.resets_at);
              windows.push({
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: clampPct(fiveH.utilization),
                windowDurationMins: SESSION_MINS,
                ...(resetsAt ? { resetsAt } : {}),
              });
            }
            const sevenD = rateLimits.seven_day as Record<string, unknown> | null | undefined;
            if (sevenD && typeof sevenD.utilization === "number" && Number.isFinite(sevenD.utilization)) {
              const resetsAt = isoFromString(sevenD.resets_at);
              windows.push({
                id: "seven_day",
                kind: "weekly",
                label: "Weekly",
                usedPercent: clampPct(sevenD.utilization),
                windowDurationMins: WEEK_MINS,
                ...(resetsAt ? { resetsAt } : {}),
              });
            }
            const modelScoped = Array.isArray(rateLimits.model_scoped)
              ? (rateLimits.model_scoped as Array<Record<string, unknown>>)
              : [];
            for (const entry of modelScoped) {
              if (
                typeof entry?.display_name === "string" &&
                typeof entry.utilization === "number" &&
                Number.isFinite(entry.utilization)
              ) {
                const resetsAt = isoFromString(entry.resets_at);
                windows.push({
                  id: `model_${entry.display_name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
                  kind: "weekly",
                  label: entry.display_name,
                  usedPercent: clampPct(entry.utilization),
                  windowDurationMins: WEEK_MINS,
                  ...(resetsAt ? { resetsAt } : {}),
                });
              }
            }
            done(
              {
                engine: "claude",
                accountId,
                ...(email ? { email } : {}),
                ...(planLabel ? { planLabel } : {}),
                checkedAt: new Date().toISOString(),
                windows,
                ...(windows.length === 0
                  ? { unavailableReason: "unavailable", unavailableMessage: "No Claude usage windows returned." }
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
          unavailableMessage: err.message,
        });
      });
      proc.once("close", () => {
        if (!settled) {
          done({
            engine: "claude",
            accountId,
            ...(email ? { email } : {}),
            ...(planLabel ? { planLabel } : {}),
            checkedAt,
            windows: [],
            unavailableReason: "probeFailed",
            unavailableMessage: errBuf.trim().slice(0, 200) || "Claude CLI exited before returning usage limits.",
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
      if (probeSucceeded && !ctx.signal.aborted && authSnapshot) {
        const commitRes = await commitUpdatedAuthSnapshot(authSnapshot, {
          signal: ctx.signal,
          requireAuthIdentityUnchanged: true,
        }).catch(() => null);
        if (
          !commitRes ||
          commitRes.aborted ||
          !commitRes.authIdentityValid ||
          commitRes.skippedConflicts.length > 0
        ) {
          ctx.markStale?.();
        } else if (commitRes.updatedAuthFiles.length > 0 && commitRes.committedAuthFingerprint) {
          ctx.onRefreshedAuthFingerprint?.(commitRes.committedAuthFingerprint);
        }
      }
      if (tmpDir) {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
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
  const shadowCliDir = path.join(shadowGeminiDir, "antigravity-cli");
  const shadowCliTokenPath = path.join(shadowCliDir, activeToken.tokenName);
  const startAuthEpoch = getAccountAuthEpoch("agy", accountId);
  let srcTokenSha256 = "";
  try {
    fs.mkdirSync(shadowCliDir, { recursive: true, mode: 0o700 });
    const srcBuf = fs.readFileSync(activeToken.srcTokenPath);
    srcTokenSha256 = crypto.createHash("sha256").update(srcBuf).digest("hex");
    fs.writeFileSync(shadowCliTokenPath, srcBuf, { mode: 0o600 });
    try {
      fs.chmodSync(shadowCliTokenPath, 0o600);
    } catch {
      // best-effort on Windows
    }
    if (activeToken.needsShadowUnifiedMarker) {
      fs.writeFileSync(path.join(shadowCliDir, "antigravity-oauth-token-unified-session"), "", {
        mode: 0o600,
      });
    }
    const instIdSrc = path.join(authDir, "installation_id");
    if (fs.existsSync(instIdSrc)) {
      try {
        const st = fs.lstatSync(instIdSrc);
        if (!st.isSymbolicLink() && st.isFile() && st.size <= 256) {
          fs.copyFileSync(instIdSrc, path.join(shadowGeminiDir, "installation_id"));
        }
      } catch {
        // best-effort
      }
    }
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

  const env = buildProbeEnv(proxyEnv);
  delete env.ALL_PROXY;
  delete env.all_proxy;
  env.HOME = probeTmpDir;
  env.USERPROFILE = probeTmpDir;
  env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
  env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
  env.AGY_ACP_FORCE_FILE_STORAGE = "1";
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  env.SSL_CERT_FILE = env.SSL_CERT_FILE || "/etc/ssl/certs/ca-certificates.crt";

  let probeSucceeded = false;
  const verifyAndCommitAgyToken = async (): Promise<boolean> => {
    // P0-01 + P1-R2-01 + P1-R2-02 + P1-R3-01 + P2-R3-02:
    // Re-check abort/epoch/login/active-credential/real-marker/SHA-256 INSIDE `withAccountAuthLock` even when no write-back occurs!
    // Only commit when probe won the single settlement with valid payload, refreshed JSON passes credential schema check,
    // and strict single-file CAS still matches `srcTokenSha256`. Never touch `sourceDir/antigravity-cli`.
    if (ctx.signal.aborted) return false;
    if (getAccountAuthEpoch("agy", accountId) !== startAuthEpoch || isAccountLoginActive("agy", accountId)) {
      return false;
    }

    let nextBuf: Buffer | null = null;
    let nextHash = "";
    if (probeSucceeded) {
      try {
        const st = fs.lstatSync(shadowCliTokenPath);
        if (!st.isSymbolicLink() && st.isFile() && st.size >= 16 && st.size <= 512 * 1024) {
          const candidateBuf = fs.readFileSync(shadowCliTokenPath);
          const candidateHash = crypto.createHash("sha256").update(candidateBuf).digest("hex");
          if (candidateHash !== srcTokenSha256) {
            const parsed = JSON.parse(candidateBuf.toString("utf8")) as unknown;
            if (isValidAgyCredentialPayload(parsed)) {
              nextBuf = candidateBuf;
              nextHash = candidateHash;
            }
          }
        }
      } catch {
        nextBuf = null;
      }
    }

    try {
      return await withAccountAuthLock("agy", accountId, () => {
        if (
          ctx.signal.aborted ||
          getAccountAuthEpoch("agy", accountId) !== startAuthEpoch ||
          isAccountLoginActive("agy", accountId)
        ) {
          return false;
        }
        const currentActive = resolveActiveAgyCredential(authDir);
        if (
          !currentActive ||
          currentActive.srcTokenPath !== activeToken.srcTokenPath ||
          currentActive.hasSourceUnifiedMarker !== activeToken.hasSourceUnifiedMarker
        ) {
          return false;
        }
        let curHash = "";
        try {
          const curSt = fs.lstatSync(activeToken.srcTokenPath);
          if (curSt.isSymbolicLink() || !curSt.isFile()) return false;
          curHash = crypto.createHash("sha256").update(fs.readFileSync(activeToken.srcTokenPath)).digest("hex");
        } catch {
          return false;
        }
        if (curHash !== srcTokenSha256) return false;

        if (nextBuf && probeSucceeded) {
          const tmpPath = `${activeToken.srcTokenPath}.sync.${crypto.randomBytes(6).toString("hex")}.tmp`;
          let renamed = false;
          try {
            fs.writeFileSync(tmpPath, nextBuf, { mode: 0o600, flag: "wx" });
            fs.renameSync(tmpPath, activeToken.srcTokenPath);
            renamed = true;
            try {
              fs.chmodSync(activeToken.srcTokenPath, 0o600);
            } catch {
              // best-effort on Windows
            }
            ctx.onRefreshedAuthFingerprint?.(
              `agy:${activeToken.srcTokenPath}|m=${activeToken.hasSourceUnifiedMarker ? 1 : 0}|${nextHash}`,
            );
          } finally {
            if (!renamed) {
              try {
                if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
              } catch {
                // ignore
              }
            }
          }
        }
        return true;
      });
    } catch {
      return false;
    }
  };

  let proc: ChildProcess | null = null;
  let unregisterProc: () => void = () => {};
  let identityConsistent = true;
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
      // P1-R3-01: Make probeSucceeded strictly bound to winning the single settlement so a late
      // `close` after timeout/abort/error can NEVER flip probeSucceeded or trigger write-back.
      const done = (snap: RemoteProviderLimitsSnapshot, succeeded = false) => {
        if (settled) return;
        settled = true;
        probeSucceeded = succeeded;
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

      proc = spawn(
        spec.cmd,
        [
          ...spec.prefix,
          "usage",
          "--json",
        ],
        {
          cwd: probeTmpDir,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        },
      );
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
          unavailableMessage: err.message,
        });
      });
      proc.once("close", (code) => {
        if (settled) return;
        if (code !== 0 || !out.trim()) {
          const errText = errBuf.trim().slice(0, 200);
          const isAuthErr = /unauth|login|sign\s*in|401|not\s*authenticated/i.test(errText);
          done({
            engine: "agy",
            accountId,
            ...(localEmail ? { email: localEmail } : {}),
            checkedAt,
            windows: [],
            unavailableReason: isAuthErr ? "unauthenticated" : "probeFailed",
            unavailableMessage: errText || `agy usage exited (${code})`,
          });
          return;
        }
        try {
          const parsed = JSON.parse(out.trim()) as {
            status?: unknown;
            command?: {
              data?: {
                groups?: unknown;
              };
            };
          };
          if (parsed.status !== "SUCCESS" || !parsed.command?.data || !Array.isArray(parsed.command.data.groups)) {
            done({
              engine: "agy",
              accountId,
              ...(localEmail ? { email: localEmail } : {}),
              checkedAt: new Date().toISOString(),
              windows: [],
              unavailableReason: "probeFailed",
              unavailableMessage: "Antigravity usage returned invalid payload.",
            });
            return;
          }
          // P2-R3-01: Strictly validate inner group and bucket structure before accepting as success.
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
            const familyRaw = typeof group.name === "string"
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
                (typeof bucket.remaining_fraction !== "number" || !Number.isFinite(bucket.remaining_fraction))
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
                bucket.window === "5h" ? "session" : bucket.window === "weekly" ? "weekly" : "other";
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
              const baseLabel = winKind === "session" ? "Session" : winKind === "weekly" ? "Weekly" : (bucketName || "quota");
              const label =
                winKind !== "other" && family.toLowerCase() === "gemini"
                  ? baseLabel
                  : `${family} ${baseLabel}`;
              const resetsAt = isoFromString(bucket.reset_time);
              windows.push({
                id,
                kind: winKind,
                label,
                usedPercent: clampPct((1 - bucket.remaining_fraction) * 100),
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
              windows,
              ...(windows.length === 0
                ? { unavailableReason: "unavailable", unavailableMessage: "No Antigravity quota buckets returned." }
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
      identityConsistent = await verifyAndCommitAgyToken();
      fs.rmSync(probeTmpDir, { recursive: true, force: true });
    } else if (ctx.retainSlotUntilExit) {
      // P1-R3-01: A stubborn process that did not exit before we return probeFailed MUST NEVER
      // commit auth state later; delayed cleanup only unregisters proc, removes tmpDir, and frees slot.
      identityConsistent = false;
      ctx.retainSlotUntilExit(proc, () => {
        unregisterProc?.();
        fs.rmSync(probeTmpDir, { recursive: true, force: true });
      });
    } else {
      identityConsistent = false;
    }
  }
  if (!identityConsistent) {
    ctx.markStale?.();
    return {
      engine: "agy",
      accountId,
      checkedAt: new Date().toISOString(),
      windows: [],
      unavailableReason: "probeFailed",
      unavailableMessage: "Antigravity account credentials changed while probing limits.",
    };
  }
  return resultSnap;
}

export class ProviderLimitsProber {
  private readonly cache = new Map<
    string,
    {
      expiresAtMs: number;
      authEpoch: number;
      authDir: string;
      authFingerprint: string;
      snapshot: RemoteProviderLimitsSnapshot;
    }
  >();
  private readonly inFlight = new Map<
    string,
    {
      gen: number;
      authEpoch: number;
      authFingerprint: string;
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
  }

  getCached(engine: AgentEngineKind, accountId: string, authDir?: string): RemoteProviderLimitsSnapshot | null {
    const cleanId = (accountId || "default").trim().toLowerCase() || "default";
    const k = `${engine}:${cleanId}`;
    const hit = this.cache.get(k);
    if (!hit) return null;
    const effectiveAuthDir = authDir ?? hit.authDir;
    const currentFp = computeAccountAuthFingerprint(engine, effectiveAuthDir);
    if (
      hit.expiresAtMs <= Date.now() ||
      hit.authEpoch !== getAccountAuthEpoch(engine, cleanId) ||
      hit.authFingerprint !== currentFp
    ) {
      this.cache.delete(k);
      return null;
    }
    return hit.snapshot;
  }

  async probe(input: {
    engine: AgentEngineKind;
    accountId: string;
    authDir: string;
    executable: string | undefined;
    egressGuard: EgressGuard | undefined;
    allowDirectEgress?: boolean;
    forceRefresh?: boolean;
    timeoutMs?: number;
  }): Promise<RemoteProviderLimitsSnapshot> {
    const cleanId = (input.accountId || "default").trim().toLowerCase() || "default";
    const key = `${input.engine}:${cleanId}`;
    const startAuthEpoch = getAccountAuthEpoch(input.engine, cleanId);
    const startAuthFingerprint = computeAccountAuthFingerprint(input.engine, input.authDir);
    const now = Date.now();
    const cached = this.cache.get(key);
    if (cached) {
      const cacheValid =
        cached.expiresAtMs > now &&
        cached.authEpoch === startAuthEpoch &&
        cached.authFingerprint === startAuthFingerprint;
      if (!cacheValid) {
        this.cache.delete(key);
      } else if (!input.forceRefresh) {
        return cached.snapshot;
      }
    }
    const existing = this.inFlight.get(key);
    if (existing) {
      if (
        existing.gen === this.getGen(key) &&
        existing.authEpoch === startAuthEpoch &&
        existing.authFingerprint === startAuthFingerprint &&
        !existing.abort.signal.aborted
      ) {
        return existing.promise;
      }
      // Existing in-flight probe belongs to an older identity/epoch: abort it before starting fresh.
      this.bumpGen(key);
      existing.abort.abort();
      this.inFlight.delete(key);
    }
    const gen = this.getGen(key);

    const abort = new AbortController();
    const effectiveTimeoutMs =
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs >= 250
        ? input.timeoutMs
        : PROBE_TIMEOUT_MS;
    const deadlineMs = Date.now() + effectiveTimeoutMs;
    const registerProc = (proc: ChildProcess) => {
      this.activeProcs.add(proc);
      return () => {
        this.activeProcs.delete(proc);
      };
    };

    const task = (async (): Promise<RemoteProviderLimitsSnapshot> => {
      // P0-01: Enforce strict verified EgressGuard by default; only allow direct egress when explicitly opted in AND no egressGuard is configured!
      let proxyEnv: Record<string, string> = {};
      if (input.egressGuard) {
        if (!input.egressGuard.isStrict) {
          return {
            engine: input.engine,
            accountId: input.accountId,
            ...(readLocalAccountEmail(input.engine, input.authDir)
              ? { email: readLocalAccountEmail(input.engine, input.authDir) }
              : {}),
            checkedAt: new Date().toISOString(),
            windows: [],
            unavailableReason: "probeFailed",
            unavailableMessage:
              "EGRESS_GUARD_REQUIRED: Strict verified EgressGuard (--egress-proxy + --require-exit-ip) is required before probing provider limits.",
          };
        }
        try {
          await input.egressGuard.assertVerified();
          if (abort.signal.aborted || !input.egressGuard.getStatus().verified) {
            throw new Error("Egress verification invalidated before spawning probe");
          }
          proxyEnv = input.egressGuard.getAgentProxyEnv();
          if (!proxyEnv.HTTPS_PROXY && !proxyEnv.HTTP_PROXY) {
            throw new Error("EgressGuard did not provide a valid proxy URL");
          }
        } catch (err) {
          return {
            engine: input.engine,
            accountId: input.accountId,
            ...(readLocalAccountEmail(input.engine, input.authDir)
              ? { email: readLocalAccountEmail(input.engine, input.authDir) }
              : {}),
            checkedAt: new Date().toISOString(),
            windows: [],
            unavailableReason: "probeFailed",
            unavailableMessage: err instanceof Error ? err.message : String(err),
          };
        }
      } else if (!input.allowDirectEgress) {
        return {
          engine: input.engine,
          accountId: input.accountId,
          ...(readLocalAccountEmail(input.engine, input.authDir)
            ? { email: readLocalAccountEmail(input.engine, input.authDir) }
            : {}),
          checkedAt: new Date().toISOString(),
          windows: [],
          unavailableReason: "probeFailed",
          unavailableMessage:
            "EGRESS_GUARD_REQUIRED: Strict verified egress proxy is required before probing provider limits (or start host with --allow-direct-egress).",
        };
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
        return {
          engine: input.engine,
          accountId: input.accountId,
          ...(readLocalAccountEmail(input.engine, input.authDir)
            ? { email: readLocalAccountEmail(input.engine, input.authDir) }
            : {}),
          checkedAt: new Date().toISOString(),
          windows: [],
          unavailableReason: "probeFailed",
          unavailableMessage: "Provider limits probe was cancelled before starting.",
        };
      }

      let snap: RemoteProviderLimitsSnapshot;
      let markedStale = false;
      let expectedAuthFingerprint = startAuthFingerprint;
      let slotRetainedByStubbornProc = false;
      const retainSlotUntilExit = (stubbornProc: ChildProcess, onExited: () => Promise<void> | void) => {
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
          snap = {
            engine: input.engine,
            accountId: cleanId,
            checkedAt: new Date().toISOString(),
            windows: [],
            unavailableReason: "probeFailed",
            unavailableMessage: "Provider limits probe was cancelled before starting.",
          };
        } else {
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
            snap = await probeCodexLimits(cleanId, input.authDir, input.executable, proxyEnv, ctx);
          } else if (input.engine === "claude") {
            snap = await probeClaudeLimits(cleanId, input.authDir, input.executable, proxyEnv, ctx);
          } else {
            snap = await probeAgyLimits(cleanId, input.authDir, input.executable, proxyEnv, ctx);
          }
        }
      } finally {
        if (!slotRetainedByStubbornProc) {
          this.releaseSlot();
        }
      }

      // P1-10 + H5 + P1-02 + P1-R2-02 + P1-R3-02: Verify key generation, account authEpoch, abort,
      // AND active on-disk credential fingerprint BEFORE publishing OR returning!
      // If stale, also evict any older-identity cache entry without touching a newer valid entry.
      const endAuthEpoch = getAccountAuthEpoch(input.engine, cleanId);
      const endAuthFingerprint = computeAccountAuthFingerprint(input.engine, input.authDir);
      const stillValid =
        !markedStale &&
        this.getGen(key) === gen &&
        endAuthEpoch === startAuthEpoch &&
        endAuthFingerprint === expectedAuthFingerprint &&
        !abort.signal.aborted;
      if (!stillValid) {
        const curCached = this.cache.get(key);
        if (
          curCached &&
          (curCached.authEpoch !== endAuthEpoch || curCached.authFingerprint !== endAuthFingerprint)
        ) {
          this.cache.delete(key);
        }
        return {
          engine: input.engine,
          accountId: cleanId,
          checkedAt: new Date().toISOString(),
          windows: [],
          unavailableReason: "probeFailed",
          unavailableMessage: "Provider account credentials changed while probing limits.",
        };
      }
      const ttl = snap.windows.length > 0 ? CACHE_TTL_MS : 20_000;
      this.cache.set(key, {
        expiresAtMs: Date.now() + ttl,
        authEpoch: startAuthEpoch,
        authDir: input.authDir,
        authFingerprint: endAuthFingerprint,
        snapshot: snap,
      });
      return snap;
    })().finally(() => {
      const cur = this.inFlight.get(key);
      if (cur && cur.promise === task) {
        this.inFlight.delete(key);
      }
    });

    this.inFlight.set(key, {
      gen,
      authEpoch: startAuthEpoch,
      authFingerprint: startAuthFingerprint,
      promise: task,
      abort,
    });
    return task;
  }
}
