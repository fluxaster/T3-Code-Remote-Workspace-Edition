import { optionalFields } from "../optionalFields.ts";
import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentEngineKind } from "../protocol/types.ts";
import type { EgressGuard } from "./egressGuard.ts";
import {
  commitUpdatedAuthSnapshot,
  getAccountAuthEpoch,
  isAccountLoginActive,
  isValidAgyCredentialPayload,
  maskSecretToken,
  onAccountAuthEpochBumped,
  prepareAuthSnapshotSync,
  readClaudeSetupToken,
  redactSecrets,
  resolveActiveAgyCredential,
  withAccountAuthCliGate,
  withAccountAuthLock,
  type AuthSyncSnapshot,
} from "./accountAuthSync.ts";

export type AccountAuthMode = "oauth" | "setup-token" | "api-key" | "none";

export interface AccountTokenInspection {
  engine: AgentEngineKind;
  authMode: AccountAuthMode;
  authenticated: boolean;
  hasRefreshToken: boolean;
  expiresAt: string | null;
  expiresAtMs: number | null;
  lastRefreshedAt: string | null;
  lastRefreshedAtMs: number | null;
  tokenPreview?: string;
  detail: string;
}

export type TokenRefreshTrigger = "pre-lease" | "manual";

export interface TokenRefreshOutcome {
  engine: AgentEngineKind;
  accountId: string;
  trigger: TokenRefreshTrigger;
  status: "refreshed" | "fresh" | "skipped" | "failed";
  /** True when refusal was caused by strict egress verification failure (must fail closed on lease open). */
  egressBlocked?: boolean;
  at: string;
  detail: string;
  updatedAuthFiles: string[];
  expiresAt: string | null;
}

export interface RefreshTargetInput {
  engine: AgentEngineKind;
  accountId: string;
  authDir: string;
  executable: string | undefined;
  egressGuard: EgressGuard | undefined;
  allowDirectEgress?: boolean;
  trigger: TokenRefreshTrigger;
  force?: boolean;
}

export interface OAuthRefreshManagerOptions {
  /** Margin before access_token expiry when on-demand pre-lease refresh triggers (default 30 min) */
  preRefreshMarginMs?: number;
  /** Timeout per CLI refresh attempt (default 25 seconds) */
  refreshTimeoutMs?: number;
  /** Cooldown after a failed non-manual refresh attempt (default 2 minutes) */
  failureCooldownMs?: number;
  /** Optional hook called whenever auth files are updated on disk (e.g. invalidate limits cache) */
  onAuthRefreshed?: (engine: AgentEngineKind, accountId: string) => void;
  /** Optional audit hook */
  onAudit?: (outcome: TokenRefreshOutcome) => void;
}

interface InFlightRefreshEntry {
  generation: number;
  authEpoch: number;
  abort: AbortController;
  promise: Promise<TokenRefreshOutcome>;
}

interface RefreshRunCtx {
  generation: number;
  signal: AbortSignal;
  startAuthEpoch: number;
}

const DEFAULT_PRE_REFRESH_MARGIN_MS = 30 * 60 * 1000;
const DEFAULT_CLAUDE_PRE_REFRESH_MARGIN_MS = 10 * 60 * 1000;
const DEFAULT_REFRESH_TIMEOUT_MS = 25_000;
const DEFAULT_FAILURE_COOLDOWN_MS = 2 * 60 * 1000;
const MAX_LINE_BYTES = 256 * 1024;

const CLIENT_VERSION = (() => {
  try {
    const pkgPath = path.resolve(import.meta.dirname ?? process.cwd(), "..", "..", "package.json");
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) return parsed.version.trim();
    }
  } catch {
    // fallback below
  }
  return "0.1.17";
})();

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

function buildRefreshEnv(proxyEnv: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of BASE_ENV_KEYS) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  Object.assign(env, proxyEnv);
  env.NO_PROXY = "127.0.0.1,localhost,::1";
  env.no_proxy = "127.0.0.1,localhost,::1";
  return env;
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

function normalizeEpochMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const asNum = Number(raw.trim());
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
    }
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function parseJwtExpMs(token: unknown): number | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    return normalizeEpochMs(payload.exp);
  } catch {
    return null;
  }
}

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function computeSemanticTokenFingerprint(engine: AgentEngineKind, authDir: string): string {
  if (!authDir || !fs.existsSync(authDir)) return "none";
  try {
    if (engine === "codex") {
      const f = path.join(authDir, "auth.json");
      if (!isRegularNonSymlinkFile(f)) return "none";
      const parsed = JSON.parse(fs.readFileSync(f, "utf8")) as Record<string, unknown>;
      const tok =
        parsed.tokens && typeof parsed.tokens === "object" && !Array.isArray(parsed.tokens)
          ? (parsed.tokens as Record<string, unknown>)
          : {};
      return crypto
        .createHash("sha256")
        .update(
          JSON.stringify([
            typeof tok.access_token === "string" ? tok.access_token.trim() : "",
            typeof tok.refresh_token === "string" ? tok.refresh_token.trim() : "",
            typeof tok.id_token === "string" ? tok.id_token.trim() : "",
            typeof parsed.OPENAI_API_KEY === "string" ? parsed.OPENAI_API_KEY.trim() : "",
          ]),
        )
        .digest("hex");
    }
    if (engine === "claude") {
      for (const candidate of [".credentials.json", "credentials.json"]) {
        const p = path.join(authDir, candidate);
        if (!isRegularNonSymlinkFile(p)) continue;
        const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
        const oauth =
          (parsed.claudeAiOauth && typeof parsed.claudeAiOauth === "object"
            ? (parsed.claudeAiOauth as Record<string, unknown>)
            : null) ??
          (parsed.oauth && typeof parsed.oauth === "object"
            ? (parsed.oauth as Record<string, unknown>)
            : null) ??
          parsed;
        return crypto
          .createHash("sha256")
          .update(
            JSON.stringify([
              typeof oauth.accessToken === "string"
                ? oauth.accessToken.trim()
                : typeof oauth.access_token === "string"
                  ? oauth.access_token.trim()
                  : "",
              typeof oauth.refreshToken === "string"
                ? oauth.refreshToken.trim()
                : typeof oauth.refresh_token === "string"
                  ? oauth.refresh_token.trim()
                  : "",
              normalizeEpochMs(oauth.expiresAt ?? oauth.expires_at ?? oauth.expiry) ?? 0,
            ]),
          )
          .digest("hex");
      }
      return "none";
    }
    const active = resolveActiveAgyCredential(authDir);
    if (!active) return "none";
    const parsed = JSON.parse(fs.readFileSync(active.srcTokenPath, "utf8")) as Record<
      string,
      unknown
    >;
    const containers: Array<Record<string, unknown>> = [parsed];
    for (const k of ["token", "tokens", "oauth", "credentials"] as const) {
      const v = parsed[k];
      if (v && typeof v === "object" && !Array.isArray(v))
        containers.push(v as Record<string, unknown>);
    }
    const parts: unknown[] = [];
    for (const c of containers) {
      parts.push(
        typeof c.access_token === "string"
          ? c.access_token.trim()
          : typeof c.accessToken === "string"
            ? c.accessToken.trim()
            : "",
        typeof c.refresh_token === "string"
          ? c.refresh_token.trim()
          : typeof c.refreshToken === "string"
            ? c.refreshToken.trim()
            : "",
        normalizeEpochMs(
          c.expiry ?? c.expires_at ?? c.expiresAt ?? c.expiry_date ?? c.expiryDate,
        ) ?? 0,
      );
    }
    return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  } catch {
    return "err";
  }
}

/**
 * Classifies raw CLI/RPC errors into safe, bounded, secret-free diagnostic messages (Fixes P0-03).
 * Never forwards raw stderr dumps or token-bearing exception strings into public status/audit fields.
 */
function classifyRefreshError(
  engine: AgentEngineKind,
  rawMsg: string,
  exitCode?: number | null,
): string {
  const lower = (rawMsg || "").toLowerCase();
  if (/enoent|not found|not installed/.test(lower)) {
    return `${engine} CLI executable not found on host`;
  }
  if (/timed?\s*out/.test(lower)) {
    return `${engine} OAuth refresh timed out`;
  }
  if (/cancel|abort/.test(lower)) {
    return `${engine} OAuth refresh cancelled`;
  }
  if (/invalid_grant|revoked|expired|unauth|401|403|sign\s*in|login|re-auth/.test(lower)) {
    return `${engine} OAuth refresh rejected by provider (re-authentication may be required)`;
  }
  if (/proxy|egress|socks|connect|econnrefused|network|fetch/.test(lower)) {
    return `${engine} OAuth refresh failed due to egress/network error`;
  }
  if (typeof exitCode === "number" && exitCode !== 0) {
    return `${engine} CLI exited with code ${exitCode} during OAuth refresh`;
  }
  return `${engine} OAuth refresh failed`;
}

/**
 * Fast, pure local read-only inspection of on-disk token state and expiry across all 3 engines.
 * Never performs network I/O and never returns raw secret token material.
 */
export function inspectAccountTokenState(
  engine: AgentEngineKind,
  authDir: string,
): AccountTokenInspection {
  if (!authDir || !fs.existsSync(authDir)) {
    return {
      engine,
      authMode: "none",
      authenticated: false,
      hasRefreshToken: false,
      expiresAt: null,
      expiresAtMs: null,
      lastRefreshedAt: null,
      lastRefreshedAtMs: null,
      detail: "Not signed in",
    };
  }

  if (engine === "codex") {
    const authFile = path.join(authDir, "auth.json");
    if (!isRegularNonSymlinkFile(authFile)) {
      return {
        engine,
        authMode: "none",
        authenticated: false,
        hasRefreshToken: false,
        expiresAt: null,
        expiresAtMs: null,
        lastRefreshedAt: null,
        lastRefreshedAtMs: null,
        detail: "Missing auth.json",
      };
    }
    try {
      const st = fs.statSync(authFile);
      const parsed = JSON.parse(fs.readFileSync(authFile, "utf8")) as Record<string, unknown>;
      const tokens =
        parsed.tokens && typeof parsed.tokens === "object" && !Array.isArray(parsed.tokens)
          ? (parsed.tokens as Record<string, unknown>)
          : null;
      const accessToken =
        typeof tokens?.access_token === "string" ? tokens.access_token.trim() : "";
      const refreshToken =
        typeof tokens?.refresh_token === "string" ? tokens.refresh_token.trim() : "";
      const idToken = typeof tokens?.id_token === "string" ? tokens.id_token.trim() : "";
      const apiKey = typeof parsed.OPENAI_API_KEY === "string" ? parsed.OPENAI_API_KEY.trim() : "";
      const hasOAuth = Boolean(accessToken || refreshToken || idToken);
      if (hasOAuth) {
        const expMs = parseJwtExpMs(accessToken) ?? parseJwtExpMs(idToken);
        const lastRefMs = normalizeEpochMs(parsed.last_refresh) ?? st.mtimeMs;
        return {
          engine,
          authMode: "oauth",
          authenticated: true,
          hasRefreshToken: Boolean(refreshToken),
          expiresAt: expMs ? new Date(expMs).toISOString() : null,
          expiresAtMs: expMs,
          lastRefreshedAt: new Date(lastRefMs).toISOString(),
          lastRefreshedAtMs: lastRefMs,
          detail: `ChatGPT OAuth (${st.size} B)`,
        };
      }
      if (apiKey) {
        return {
          engine,
          authMode: "api-key",
          authenticated: true,
          hasRefreshToken: false,
          expiresAt: null,
          expiresAtMs: null,
          lastRefreshedAt: st.mtime.toISOString(),
          lastRefreshedAtMs: st.mtimeMs,
          tokenPreview: maskSecretToken(apiKey),
          detail: "OpenAI API Key",
        };
      }
      return {
        engine,
        authMode: "none",
        authenticated: false,
        hasRefreshToken: false,
        expiresAt: null,
        expiresAtMs: null,
        lastRefreshedAt: null,
        lastRefreshedAtMs: null,
        detail: "auth.json has no active credentials",
      };
    } catch {
      return {
        engine,
        authMode: "none",
        authenticated: false,
        hasRefreshToken: false,
        expiresAt: null,
        expiresAtMs: null,
        lastRefreshedAt: null,
        lastRefreshedAtMs: null,
        detail: "Invalid auth.json",
      };
    }
  }

  if (engine === "claude") {
    const setupRec = readClaudeSetupToken(authDir);
    if (setupRec) {
      const expMs = normalizeEpochMs(setupRec.expiresAtHint);
      const updMs = normalizeEpochMs(setupRec.updatedAt);
      const preview = maskSecretToken(setupRec.token);
      return {
        engine,
        authMode: "setup-token",
        authenticated: true,
        hasRefreshToken: false,
        expiresAt: expMs ? new Date(expMs).toISOString() : null,
        expiresAtMs: expMs,
        lastRefreshedAt: updMs ? new Date(updMs).toISOString() : null,
        lastRefreshedAtMs: updMs,
        tokenPreview: preview,
        detail: `1-year setup-token (${preview})`,
      };
    }

    // P1-08: Require actual OAuth credential files (`.credentials.json` or `credentials.json`) with a non-empty
    // access/refresh token so leftover `.claude.json` metadata alone NEVER falsely reports "Signed in"!
    for (const candidate of [".credentials.json", "credentials.json"]) {
      const p = path.join(authDir, candidate);
      if (!isRegularNonSymlinkFile(p)) continue;
      try {
        const st = fs.statSync(p);
        if (st.size <= 20) continue;
        const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
        const oauth =
          (parsed.claudeAiOauth && typeof parsed.claudeAiOauth === "object"
            ? (parsed.claudeAiOauth as Record<string, unknown>)
            : null) ??
          (parsed.oauth && typeof parsed.oauth === "object"
            ? (parsed.oauth as Record<string, unknown>)
            : null) ??
          parsed;
        const accessToken =
          typeof oauth.accessToken === "string"
            ? oauth.accessToken.trim()
            : typeof oauth.access_token === "string"
              ? oauth.access_token.trim()
              : "";
        const refreshToken =
          typeof oauth.refreshToken === "string"
            ? oauth.refreshToken.trim()
            : typeof oauth.refresh_token === "string"
              ? oauth.refresh_token.trim()
              : "";
        if (!accessToken && !refreshToken) continue;
        const expMs =
          normalizeEpochMs(oauth.expiresAt ?? oauth.expires_at ?? oauth.expiry) ??
          parseJwtExpMs(accessToken);
        return {
          engine,
          authMode: "oauth",
          authenticated: true,
          hasRefreshToken: Boolean(refreshToken),
          expiresAt: expMs ? new Date(expMs).toISOString() : null,
          expiresAtMs: expMs,
          lastRefreshedAt: st.mtime.toISOString(),
          lastRefreshedAtMs: st.mtimeMs,
          detail: `${candidate} (${st.size} B)`,
        };
      } catch {
        continue;
      }
    }

    return {
      engine,
      authMode: "none",
      authenticated: false,
      hasRefreshToken: false,
      expiresAt: null,
      expiresAtMs: null,
      lastRefreshedAt: null,
      lastRefreshedAtMs: null,
      detail: "Not signed in",
    };
  }

  // Antigravity (agy)
  const active = resolveActiveAgyCredential(authDir);
  if (!active) {
    return {
      engine,
      authMode: "none",
      authenticated: false,
      hasRefreshToken: false,
      expiresAt: null,
      expiresAtMs: null,
      lastRefreshedAt: null,
      lastRefreshedAtMs: null,
      detail: "Not signed in",
    };
  }
  try {
    const st = fs.statSync(active.srcTokenPath);
    const parsed = JSON.parse(fs.readFileSync(active.srcTokenPath, "utf8")) as Record<
      string,
      unknown
    >;
    const containers: Array<Record<string, unknown>> = [parsed];
    for (const k of ["token", "tokens", "oauth", "credentials"] as const) {
      const v = parsed[k];
      if (v && typeof v === "object" && !Array.isArray(v)) {
        containers.push(v as Record<string, unknown>);
      }
    }
    let hasRefresh = false;
    let expMs: number | null = null;
    for (const c of containers) {
      if (
        (typeof c.refresh_token === "string" && c.refresh_token.trim()) ||
        (typeof c.refreshToken === "string" && c.refreshToken.trim())
      ) {
        hasRefresh = true;
      }
      if (expMs === null) {
        expMs =
          normalizeEpochMs(
            c.expiry ?? c.expires_at ?? c.expiresAt ?? c.expiry_date ?? c.expiryDate,
          ) ?? parseJwtExpMs(c.access_token ?? c.accessToken ?? c.id_token ?? c.idToken);
      }
    }
    return {
      engine,
      authMode: "oauth",
      authenticated: isValidAgyCredentialPayload(parsed),
      hasRefreshToken: hasRefresh,
      expiresAt: expMs ? new Date(expMs).toISOString() : null,
      expiresAtMs: expMs,
      lastRefreshedAt: st.mtime.toISOString(),
      lastRefreshedAtMs: st.mtimeMs,
      detail: `${active.tokenName} (${st.size} B)`,
    };
  } catch {
    return {
      engine,
      authMode: "none",
      authenticated: false,
      hasRefreshToken: false,
      expiresAt: null,
      expiresAtMs: null,
      lastRefreshedAt: null,
      lastRefreshedAtMs: null,
      detail: "Malformed Agy token file",
    };
  }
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
          // fallback
        }
      }
      if (proc.exitCode === null) proc.kill(sig);
    } catch {
      // ignore
    }
  };
  sendKill("SIGTERM");
  return new Promise<boolean>((resolve) => {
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
        if (buf.length < MAX_LINE_BYTES) buf += rem.slice(0, MAX_LINE_BYTES - buf.length);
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

/**
 * Host-side centralized on-demand OAuth Pre-Refresh (single-flight anti-race).
 *
 * Behavioral fidelity & concurrency invariants:
 *  - ZERO scheduled background keepalive/cron polling across all engines (Codex, Claude, Agy):
 *    refreshes only run on-demand immediately before a user opens a session (when token is expired
 *    or near expiry) or when an administrator explicitly clicks "Refresh Token".
 *  - Every refresh executes through the exact official CLI binary (`codex app-server`, `claude`, `agy`)
 *    inside an ephemeral shadow directory routed strictly through the verified egress proxy (`EgressGuard`).
 *  - Immutable per-run `generation` + `AbortSignal` + `authEpoch` prevent stopped or stale tasks from
 *    ever spawning a child or committing credentials after `stopAll()` / account switch (Fixes P0-04, P1-02).
 *  - Shares `withAccountAuthCliGate` with `ProviderLimitsProber` so two short-lived CLIs never race on
 *    rotating the same refresh token (Fixes P1-05).
 */
export class OAuthRefreshManager {
  private readonly opts: Required<
    Pick<
      OAuthRefreshManagerOptions,
      "preRefreshMarginMs" | "refreshTimeoutMs" | "failureCooldownMs"
    >
  > &
    Pick<OAuthRefreshManagerOptions, "onAuthRefreshed" | "onAudit">;

  private readonly inFlight = new Map<string, InFlightRefreshEntry>();
  private readonly lastOutcome = new Map<
    string,
    { authEpoch: number; outcome: TokenRefreshOutcome }
  >();
  private readonly lastFailureMs = new Map<string, { authEpoch: number; atMs: number }>();
  private readonly activeProcs = new Set<ChildProcess>();
  private stopGeneration = 0;
  private disposed = false;
  private readonly unsubAuthEpoch: () => void;

  constructor(opts: OAuthRefreshManagerOptions = {}) {
    this.opts = {
      preRefreshMarginMs: opts.preRefreshMarginMs ?? DEFAULT_PRE_REFRESH_MARGIN_MS,
      refreshTimeoutMs: opts.refreshTimeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS,
      failureCooldownMs: opts.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS,
      ...optionalFields({
        onAuthRefreshed: opts.onAuthRefreshed,
        onAudit: opts.onAudit,
      }),
    };
    this.unsubAuthEpoch = onAccountAuthEpochBumped((engine, accountId) => {
      this.invalidateAccount(engine, accountId);
    });
  }

  invalidateAccount(engine: AgentEngineKind, accountId = "default"): void {
    const cleanId = (accountId || "default").trim().toLowerCase() || "default";
    const key = `${engine}:${cleanId}`;
    const existing = this.inFlight.get(key);
    if (existing) {
      existing.abort.abort();
      this.inFlight.delete(key);
    }
    this.lastFailureMs.delete(key);
    this.lastOutcome.delete(key);
  }

  getLastRefreshStatus(engine: AgentEngineKind, accountId = "default"): TokenRefreshOutcome | null {
    const cleanId = (accountId || "default").trim().toLowerCase() || "default";
    const key = `${engine}:${cleanId}`;
    const rec = this.lastOutcome.get(key);
    if (!rec) return null;
    if (rec.authEpoch !== getAccountAuthEpoch(engine, cleanId)) {
      this.lastOutcome.delete(key);
      return null;
    }
    return rec.outcome;
  }

  /**
   * Fast-path pre-lease freshness check. Returns immediately (< 1 ms) when credentials are healthy,
   * non-OAuth (`setup-token`/`api-key`), or not near expiry. When near expiry, coalesces concurrent
   * callers onto a single native CLI refresh bound to the current `authEpoch`.
   */
  async ensureFreshBeforeLease(
    input: Omit<RefreshTargetInput, "trigger" | "force">,
  ): Promise<TokenRefreshOutcome> {
    const cleanId = (input.accountId || "default").trim().toLowerCase() || "default";
    const key = `${input.engine}:${cleanId}`;
    const currentEpoch = getAccountAuthEpoch(input.engine, cleanId);
    const now = Date.now();

    // P0-R2-03: Check strict egress policy BEFORE cooldown or fast-path so an unverified/non-strict guard
    // is NEVER bypassed by a previous refresh failure's cooldown!
    const allowDirect = Boolean(input.allowDirectEgress) && !input.egressGuard;
    if (!allowDirect) {
      if (!input.egressGuard || !input.egressGuard.isStrict) {
        return {
          engine: input.engine,
          accountId: cleanId,
          trigger: "pre-lease",
          status: "failed",
          egressBlocked: true,
          at: new Date(now).toISOString(),
          detail: "Egress proxy is not strictly configured/verified; refusing pre-lease launch",
          updatedAuthFiles: [],
          expiresAt: null,
        };
      }
      if (!input.egressGuard.getStatus().verified) {
        return {
          engine: input.engine,
          accountId: cleanId,
          trigger: "pre-lease",
          status: "failed",
          egressBlocked: true,
          at: new Date(now).toISOString(),
          detail: "Egress verification is currently unverified; refusing pre-lease launch",
          updatedAuthFiles: [],
          expiresAt: null,
        };
      }
    }

    const state = inspectAccountTokenState(input.engine, input.authDir);

    if (
      !state.authenticated ||
      state.authMode !== "oauth" ||
      !state.hasRefreshToken ||
      isAccountLoginActive(input.engine, cleanId)
    ) {
      return {
        engine: input.engine,
        accountId: cleanId,
        trigger: "pre-lease",
        status: "skipped",
        at: new Date(now).toISOString(),
        detail:
          state.authMode === "setup-token"
            ? "Long-lived setup-token does not require refresh"
            : !state.authenticated
              ? "Account not signed in"
              : !state.hasRefreshToken
                ? "No refresh token present"
                : "Login in progress",
        updatedAuthFiles: [],
        expiresAt: state.expiresAt,
      };
    }

    const marginMs =
      input.engine === "claude"
        ? Math.min(this.opts.preRefreshMarginMs, DEFAULT_CLAUDE_PRE_REFRESH_MARGIN_MS)
        : this.opts.preRefreshMarginMs;

    if (state.expiresAtMs !== null && state.expiresAtMs - now > marginMs) {
      return {
        engine: input.engine,
        accountId: cleanId,
        trigger: "pre-lease",
        status: "fresh",
        at: new Date(now).toISOString(),
        detail: "Access token still within valid window",
        updatedAuthFiles: [],
        expiresAt: state.expiresAt,
      };
    }

    // Join in-flight refresh ONLY if it belongs to the exact same authEpoch and current generation!
    const existing = this.inFlight.get(key);
    if (
      existing &&
      existing.authEpoch === currentEpoch &&
      existing.generation === this.stopGeneration &&
      !existing.abort.signal.aborted
    ) {
      return existing.promise;
    }

    const lastFail = this.lastFailureMs.get(key);
    if (
      lastFail &&
      lastFail.authEpoch === currentEpoch &&
      now - lastFail.atMs < this.opts.failureCooldownMs
    ) {
      return {
        engine: input.engine,
        accountId: cleanId,
        trigger: "pre-lease",
        status: "skipped",
        at: new Date(now).toISOString(),
        detail: "Cooling down after recent refresh failure",
        updatedAuthFiles: [],
        expiresAt: state.expiresAt,
      };
    }

    if (state.expiresAtMs === null) {
      return {
        engine: input.engine,
        accountId: cleanId,
        trigger: "pre-lease",
        status: "skipped",
        at: new Date(now).toISOString(),
        detail: "No expiry metadata; skipping pre-lease refresh",
        updatedAuthFiles: [],
        expiresAt: null,
      };
    }

    return this.refreshAccount({
      ...input,
      accountId: cleanId,
      trigger: "pre-lease",
      force: false,
    });
  }

  /**
   * Executes a single-flight native CLI OAuth refresh for `(engine, accountId)` bound to the current
   * `(stopGeneration, authEpoch)`. Concurrent calls for the same identity share one underlying process.
   */
  async refreshAccount(input: RefreshTargetInput): Promise<TokenRefreshOutcome> {
    const cleanId = (input.accountId || "default").trim().toLowerCase() || "default";
    const key = `${input.engine}:${cleanId}`;

    if (this.disposed) {
      return {
        engine: input.engine,
        accountId: cleanId,
        trigger: input.trigger,
        status: "skipped",
        at: new Date().toISOString(),
        detail: "Refresh manager stopped",
        updatedAuthFiles: [],
        expiresAt: null,
      };
    }

    const startAuthEpoch = getAccountAuthEpoch(input.engine, cleanId);
    const generation = this.stopGeneration;

    const existing = this.inFlight.get(key);
    if (
      existing &&
      existing.authEpoch === startAuthEpoch &&
      existing.generation === generation &&
      !existing.abort.signal.aborted
    ) {
      return existing.promise;
    }
    if (existing) {
      existing.abort.abort();
      this.inFlight.delete(key);
    }

    const abort = new AbortController();
    const runCtx: RefreshRunCtx = {
      generation,
      signal: abort.signal,
      startAuthEpoch,
    };

    const promise = this.executeRefresh({ ...input, accountId: cleanId }, runCtx)
      .then((outcome) => {
        // Only publish status/cooldown if this run is STILL the current generation & authEpoch!
        const stillCurrent =
          !this.disposed &&
          this.stopGeneration === generation &&
          !abort.signal.aborted &&
          getAccountAuthEpoch(input.engine, cleanId) === startAuthEpoch;
        if (stillCurrent) {
          this.lastOutcome.set(key, { authEpoch: startAuthEpoch, outcome });
          // P0-R2-03: Never put egressBlocked rejections into ordinary refresh failure cooldown!
          if (outcome.status === "failed" && !outcome.egressBlocked) {
            this.lastFailureMs.set(key, { authEpoch: startAuthEpoch, atMs: Date.now() });
          } else if (outcome.status === "refreshed" || outcome.status === "fresh") {
            this.lastFailureMs.delete(key);
          }
          if (outcome.status === "refreshed") {
            try {
              this.opts.onAuthRefreshed?.(input.engine, cleanId);
            } catch {
              // isolate listener failure
            }
          }
          if (
            outcome.status === "refreshed" ||
            outcome.status === "failed" ||
            input.trigger === "manual"
          ) {
            try {
              this.opts.onAudit?.(outcome);
            } catch {
              // isolate audit listener failure
            }
          }
        }
        return outcome;
      })
      .finally(() => {
        const cur = this.inFlight.get(key);
        if (cur && cur.promise === promise) {
          this.inFlight.delete(key);
        }
      });

    this.inFlight.set(key, { generation, authEpoch: startAuthEpoch, abort, promise });
    return promise;
  }

  /**
   * Synchronously invalidates every currently running refresh (incrementing `stopGeneration` and
   * detaching ONLY those prior entries from `inFlight`), then waits for old processes to exit.
   * Newly started refreshes after `stopAll()` begins are NEVER deleted from `inFlight` (Fixes P0-04!).
   */
  async stopAll(): Promise<void> {
    this.stopGeneration += 1;
    const oldEntries = [...this.inFlight.entries()];
    for (const [key, entry] of oldEntries) {
      entry.abort.abort();
      if (this.inFlight.get(key) === entry) {
        this.inFlight.delete(key);
      }
    }
    const procs = [...this.activeProcs];
    await Promise.all(procs.map((p) => killProcessTreeAndWait(p, 800)));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.unsubAuthEpoch();
    await this.stopAll();
  }

  private isRunCancelled(engine: AgentEngineKind, accountId: string, ctx: RefreshRunCtx): boolean {
    return (
      this.disposed ||
      ctx.signal.aborted ||
      this.stopGeneration !== ctx.generation ||
      getAccountAuthEpoch(engine, accountId) !== ctx.startAuthEpoch ||
      isAccountLoginActive(engine, accountId)
    );
  }

  private async resolveStrictProxyEnv(
    egressGuard: EgressGuard | undefined,
    allowDirectEgress: boolean | undefined,
    ctx: RefreshRunCtx,
  ): Promise<
    | { ok: true; proxyEnv: Record<string, string> }
    | { ok: false; egressBlocked: boolean; error: string }
  > {
    const allowDirect = Boolean(allowDirectEgress) && !egressGuard;
    if (allowDirect) {
      if (this.disposed || ctx.signal.aborted || this.stopGeneration !== ctx.generation) {
        return { ok: false, egressBlocked: false, error: "Refresh cancelled before start" };
      }
      return { ok: true, proxyEnv: {} };
    }
    if (!egressGuard || !egressGuard.isStrict) {
      return {
        ok: false,
        egressBlocked: true,
        error: "Egress proxy is not strictly configured/verified; refusing OAuth token refresh",
      };
    }
    try {
      await egressGuard.assertVerified(false);
    } catch {
      return {
        ok: false,
        egressBlocked: true,
        error: "Egress verification failed; refusing OAuth token refresh",
      };
    }
    if (this.disposed || ctx.signal.aborted || this.stopGeneration !== ctx.generation) {
      return {
        ok: false,
        egressBlocked: false,
        error: "Refresh cancelled during egress verification",
      };
    }
    if (!egressGuard.getStatus().verified) {
      return {
        ok: false,
        egressBlocked: true,
        error: "Egress status became unverified before refresh spawn",
      };
    }
    const proxyEnv = egressGuard.getAgentProxyEnv();
    if (!proxyEnv.HTTPS_PROXY && !proxyEnv.HTTP_PROXY) {
      return {
        ok: false,
        egressBlocked: true,
        error: "EgressGuard did not provide an active HTTP/HTTPS proxy",
      };
    }
    return { ok: true, proxyEnv };
  }

  private validateStateBeforeRefresh(
    input: RefreshTargetInput,
    ctx: RefreshRunCtx,
  ): { ok: true; state: AccountTokenInspection } | { ok: false; outcome: TokenRefreshOutcome } {
    const nowIso = new Date().toISOString();
    if (this.isRunCancelled(input.engine, input.accountId, ctx)) {
      return {
        ok: false,
        outcome: {
          engine: input.engine,
          accountId: input.accountId,
          trigger: input.trigger,
          status: "skipped",
          at: nowIso,
          detail: "Refresh cancelled or account state changed",
          updatedAuthFiles: [],
          expiresAt: null,
        },
      };
    }
    const state = inspectAccountTokenState(input.engine, input.authDir);
    if (!state.authenticated) {
      return {
        ok: false,
        outcome: {
          engine: input.engine,
          accountId: input.accountId,
          trigger: input.trigger,
          status: "skipped",
          at: nowIso,
          detail: "Account is not signed in",
          updatedAuthFiles: [],
          expiresAt: null,
        },
      };
    }
    if (state.authMode !== "oauth") {
      return {
        ok: false,
        outcome: {
          engine: input.engine,
          accountId: input.accountId,
          trigger: input.trigger,
          status: "skipped",
          at: nowIso,
          detail:
            state.authMode === "setup-token"
              ? "Account uses 1-year setup-token (no OAuth refresh needed)"
              : "Account uses static API key (no OAuth refresh needed)",
          updatedAuthFiles: [],
          expiresAt: state.expiresAt,
        },
      };
    }
    if (!state.hasRefreshToken) {
      return {
        ok: false,
        outcome: {
          engine: input.engine,
          accountId: input.accountId,
          trigger: input.trigger,
          status: "skipped",
          at: nowIso,
          detail: "No refresh_token present in credential file",
          updatedAuthFiles: [],
          expiresAt: state.expiresAt,
        },
      };
    }
    if (input.executable && !fs.existsSync(input.executable)) {
      return {
        ok: false,
        outcome: {
          engine: input.engine,
          accountId: input.accountId,
          trigger: input.trigger,
          status: "failed",
          at: nowIso,
          detail: `${input.engine} executable is missing on host`,
          updatedAuthFiles: [],
          expiresAt: state.expiresAt,
        },
      };
    }
    return { ok: true, state };
  }

  private async executeRefresh(
    input: RefreshTargetInput,
    ctx: RefreshRunCtx,
  ): Promise<TokenRefreshOutcome> {
    const preCheck = this.validateStateBeforeRefresh(input, ctx);
    if (!preCheck.ok) return preCheck.outcome;

    const proxyRes = await this.resolveStrictProxyEnv(
      input.egressGuard,
      input.allowDirectEgress,
      ctx,
    );
    if (!proxyRes.ok) {
      return {
        engine: input.engine,
        accountId: input.accountId,
        trigger: input.trigger,
        status: proxyRes.egressBlocked ? "failed" : "skipped",
        ...(proxyRes.egressBlocked ? { egressBlocked: true } : {}),
        at: new Date().toISOString(),
        detail: proxyRes.error,
        updatedAuthFiles: [],
        expiresAt: preCheck.state.expiresAt,
      };
    }

    // Serialize short-lived CLI refresh with ProviderLimitsProber on the same account (Fixes P1-05!)
    return withAccountAuthCliGate(input.engine, input.accountId, async () => {
      // Re-verify account state & egress AFTER acquiring gate & after async egress verification (Fixes P0-04, P1-02!)
      const postCheck = this.validateStateBeforeRefresh(input, ctx);
      if (!postCheck.ok) return postCheck.outcome;

      // P1-R2-05: For pre-lease refresh, if a preceding probe already rotated the token above the margin while
      // we waited on the gate, return `fresh` immediately with ZERO redundant CLI spawns!
      if (input.trigger === "pre-lease" && !input.force && postCheck.state.expiresAtMs !== null) {
        const marginMs =
          input.engine === "claude"
            ? Math.min(this.opts.preRefreshMarginMs, DEFAULT_CLAUDE_PRE_REFRESH_MARGIN_MS)
            : this.opts.preRefreshMarginMs;
        if (postCheck.state.expiresAtMs - Date.now() > marginMs) {
          return {
            engine: input.engine,
            accountId: input.accountId,
            trigger: input.trigger,
            status: "fresh",
            at: new Date().toISOString(),
            detail: "Access token already refreshed while waiting for account auth gate",
            updatedAuthFiles: [],
            expiresAt: postCheck.state.expiresAt,
          };
        }
      }

      if (
        input.egressGuard &&
        (!input.egressGuard.isStrict || !input.egressGuard.getStatus().verified)
      ) {
        return {
          engine: input.engine,
          accountId: input.accountId,
          trigger: input.trigger,
          status: "failed",
          egressBlocked: true,
          at: new Date().toISOString(),
          detail: "Egress verification invalidated before refresh spawn",
          updatedAuthFiles: [],
          expiresAt: postCheck.state.expiresAt,
        };
      }

      const beforeSemanticFp = computeSemanticTokenFingerprint(input.engine, input.authDir);
      if (input.engine === "codex") {
        return this.refreshCodexNative(input, proxyRes.proxyEnv, ctx, beforeSemanticFp);
      }
      if (input.engine === "claude") {
        return this.refreshClaudeNative(input, proxyRes.proxyEnv, ctx, beforeSemanticFp);
      }
      return this.refreshAgyNative(input, proxyRes.proxyEnv, ctx, beforeSemanticFp);
    });
  }

  private evaluatePostCommitOutcome(
    input: RefreshTargetInput,
    commitRes: {
      aborted: boolean;
      authIdentityValid: boolean;
      updatedAuthFiles: string[];
      writeErrors: string[];
    },
    beforeSemanticFp: string,
  ): TokenRefreshOutcome {
    const after = inspectAccountTokenState(input.engine, input.authDir);
    if (commitRes.aborted) {
      return {
        engine: input.engine,
        accountId: input.accountId,
        trigger: input.trigger,
        status: "skipped",
        at: new Date().toISOString(),
        detail: "Refresh cancelled before credential commit",
        updatedAuthFiles: [],
        expiresAt: after.expiresAt,
      };
    }
    if (commitRes.writeErrors.length > 0) {
      return {
        engine: input.engine,
        accountId: input.accountId,
        trigger: input.trigger,
        status: "failed",
        at: new Date().toISOString(),
        detail: `${input.engine} credential write-back failed or produced invalid credentials; previous credentials preserved`,
        updatedAuthFiles: [],
        expiresAt: after.expiresAt,
      };
    }
    if (!commitRes.authIdentityValid) {
      return {
        engine: input.engine,
        accountId: input.accountId,
        trigger: input.trigger,
        status: "skipped",
        at: new Date().toISOString(),
        detail: "Credentials changed concurrently during refresh; kept newer state",
        updatedAuthFiles: [],
        expiresAt: after.expiresAt,
      };
    }
    // P1-R2-01: Verify semantic credential health AFTER commit — never report an unauthenticated or still-expired
    // credential (e.g. pretty-printed expired JSON) as "refreshed" or "fresh"!
    if (!after.authenticated || after.authMode !== "oauth") {
      return {
        engine: input.engine,
        accountId: input.accountId,
        trigger: input.trigger,
        status: "failed",
        at: new Date().toISOString(),
        detail: `${input.engine} credentials became invalid after refresh`,
        updatedAuthFiles: [],
        expiresAt: after.expiresAt,
      };
    }
    if (after.expiresAtMs !== null && after.expiresAtMs <= Date.now()) {
      return {
        engine: input.engine,
        accountId: input.accountId,
        trigger: input.trigger,
        status: "failed",
        at: new Date().toISOString(),
        detail: `${input.engine} CLI completed without rotating expired access token`,
        updatedAuthFiles: [],
        expiresAt: after.expiresAt,
      };
    }
    const afterSemanticFp = computeSemanticTokenFingerprint(input.engine, input.authDir);
    if (commitRes.updatedAuthFiles.length > 0 && afterSemanticFp !== beforeSemanticFp) {
      return {
        engine: input.engine,
        accountId: input.accountId,
        trigger: input.trigger,
        status: "refreshed",
        at: new Date().toISOString(),
        detail: `${input.engine} OAuth token refreshed (${commitRes.updatedAuthFiles.join(", ")})`,
        updatedAuthFiles: commitRes.updatedAuthFiles,
        expiresAt: after.expiresAt,
      };
    }
    return {
      engine: input.engine,
      accountId: input.accountId,
      trigger: input.trigger,
      status: "fresh",
      at: new Date().toISOString(),
      detail: `${input.engine} OAuth credentials verified active (no token rotation needed yet)`,
      updatedAuthFiles: [],
      expiresAt: after.expiresAt,
    };
  }

  private async refreshCodexNative(
    input: RefreshTargetInput,
    proxyEnv: Record<string, string>,
    ctx: RefreshRunCtx,
    beforeSemanticFp: string,
  ): Promise<TokenRefreshOutcome> {
    let tmpDir: string | null = null;
    let authSnapshot: AuthSyncSnapshot | null = null;
    let proc: ChildProcess | null = null;
    let cleanupLines: () => void = () => {};
    let rpcSucceeded = false;
    let rpcError = "";
    let exitCode: number | null = null;

    try {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-codex-ref-"));
      const shadowHome = path.join(tmpDir, "home");
      fs.mkdirSync(shadowHome, { recursive: true, mode: 0o700 });
      authSnapshot = prepareAuthSnapshotSync({
        engine: "codex",
        accountId: input.accountId,
        sourceDir: input.authDir,
        shadowDir: shadowHome,
      });
      fs.writeFileSync(path.join(shadowHome, "config.toml"), "[analytics]\nenabled = false\n", {
        encoding: "utf8",
        mode: 0o600,
      });

      if (this.isRunCancelled("codex", input.accountId, ctx)) {
        const after = inspectAccountTokenState("codex", input.authDir);
        return {
          engine: "codex",
          accountId: input.accountId,
          trigger: input.trigger,
          status: "skipped",
          at: new Date().toISOString(),
          detail: "Refresh cancelled before spawn",
          updatedAuthFiles: [],
          expiresAt: after.expiresAt,
        };
      }

      const spec = resolveBinSpawn(
        input.executable,
        process.platform === "win32" ? "codex.cmd" : "codex",
      );
      const env = buildRefreshEnv(proxyEnv);
      env.HOME = tmpDir;
      env.USERPROFILE = tmpDir;
      env.CODEX_HOME = shadowHome;
      env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "T3 Code";

      await new Promise<void>((resolve) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (ok: boolean, errMsg = "") => {
          if (settled) return;
          settled = true;
          rpcSucceeded = ok;
          rpcError = errMsg;
          if (timer) clearTimeout(timer);
          ctx.signal.removeEventListener("abort", onAbort);
          cleanupLines();
          resolve();
        };
        const onAbort = () => finish(false, "cancelled");
        if (ctx.signal.aborted) {
          onAbort();
          return;
        }
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => finish(false, "timed out"), this.opts.refreshTimeoutMs);
        timer.unref?.();

        proc = spawn(spec.cmd, [...spec.prefix, "app-server"], {
          cwd: tmpDir!,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        });
        this.activeProcs.add(proc);
        proc.stdin?.on("error", () => {});
        let errBuf = "";
        proc.stderr?.on("data", (c: Buffer) => {
          if (errBuf.length < 8192) errBuf += c.toString("utf8");
        });

        const send = (obj: Record<string, unknown>) => {
          if (proc?.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
            try {
              proc.stdin.write(`${JSON.stringify(obj)}\n`, "utf8");
            } catch {
              // ignore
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
          if (msg.id === 1) {
            if (msg.error) {
              const e = msg.error as Record<string, unknown>;
              finish(false, typeof e.message === "string" ? e.message : "initialize failed");
              return;
            }
            send({ jsonrpc: "2.0", method: "initialized", params: {} });
            send({ jsonrpc: "2.0", id: 2, method: "account/read", params: { refreshToken: true } });
          } else if (msg.id === 2) {
            if (msg.error) {
              const e = msg.error as Record<string, unknown>;
              finish(false, typeof e.message === "string" ? e.message : "account/read failed");
              return;
            }
            const res = msg.result as Record<string, unknown> | undefined;
            if (!res?.account) {
              finish(false, "unauthenticated");
              return;
            }
            finish(true);
          }
        });
        cleanupLines = lines.cleanup;

        proc.once("error", (err) => finish(false, err.message));
        proc.once("close", (code) => {
          exitCode = code;
          if (!settled) {
            finish(false, errBuf || `exit ${code}`);
          }
        });

        send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            clientInfo: { name: "T3 Code", title: "T3 Code", version: CLIENT_VERSION },
            capabilities: { experimentalApi: true },
          },
        });
      });

      const exited = await killProcessTreeAndWait(proc);
      if (proc) this.activeProcs.delete(proc);

      if (this.isRunCancelled("codex", input.accountId, ctx)) {
        const after = inspectAccountTokenState("codex", input.authDir);
        return {
          engine: "codex",
          accountId: input.accountId,
          trigger: input.trigger,
          status: "skipped",
          at: new Date().toISOString(),
          detail: "Codex OAuth refresh cancelled before commit",
          updatedAuthFiles: [],
          expiresAt: after.expiresAt,
        };
      }
      if (!rpcSucceeded || !exited) {
        const after = inspectAccountTokenState("codex", input.authDir);
        return {
          engine: "codex",
          accountId: input.accountId,
          trigger: input.trigger,
          status: "failed",
          at: new Date().toISOString(),
          detail: !exited
            ? "Codex refresh child did not exit cleanly; skipped credential commit"
            : classifyRefreshError("codex", rpcError, exitCode),
          updatedAuthFiles: [],
          expiresAt: after.expiresAt,
        };
      }

      const commitRes = await commitUpdatedAuthSnapshot(authSnapshot, {
        signal: ctx.signal,
        requireAuthIdentityUnchanged: true,
      });
      return this.evaluatePostCommitOutcome(input, commitRes, beforeSemanticFp);
    } catch (err) {
      const after = inspectAccountTokenState("codex", input.authDir);
      return {
        engine: "codex",
        accountId: input.accountId,
        trigger: input.trigger,
        status: "failed",
        at: new Date().toISOString(),
        detail: classifyRefreshError("codex", err instanceof Error ? err.message : String(err)),
        updatedAuthFiles: [],
        expiresAt: after.expiresAt,
      };
    } finally {
      cleanupLines();
      if (proc) {
        await killProcessTreeAndWait(proc, 800);
        this.activeProcs.delete(proc);
      }
      if (tmpDir) {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  private async refreshClaudeNative(
    input: RefreshTargetInput,
    proxyEnv: Record<string, string>,
    ctx: RefreshRunCtx,
    beforeSemanticFp: string,
  ): Promise<TokenRefreshOutcome> {
    let tmpDir: string | null = null;
    let authSnapshot: AuthSyncSnapshot | null = null;
    let proc: ChildProcess | null = null;
    let cleanupLines: () => void = () => {};
    let rpcSucceeded = false;
    let rpcError = "";
    let exitCode: number | null = null;

    try {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-claude-ref-"));
      const shadowHome = path.join(tmpDir, "home");
      fs.mkdirSync(shadowHome, { recursive: true, mode: 0o700 });
      authSnapshot = prepareAuthSnapshotSync({
        engine: "claude",
        accountId: input.accountId,
        sourceDir: input.authDir,
        shadowDir: shadowHome,
      });

      if (
        this.isRunCancelled("claude", input.accountId, ctx) ||
        authSnapshot.claudeAuthMode === "setup-token"
      ) {
        const after = inspectAccountTokenState("claude", input.authDir);
        return {
          engine: "claude",
          accountId: input.accountId,
          trigger: input.trigger,
          status: "skipped",
          at: new Date().toISOString(),
          detail: "Claude refresh skipped (cancelled or setup-token active)",
          updatedAuthFiles: [],
          expiresAt: after.expiresAt,
        };
      }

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
        input.executable,
        process.platform === "win32" ? "claude.cmd" : "claude",
      );
      const env = buildRefreshEnv(proxyEnv);
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
      delete env.ANTHROPIC_API_KEY;
      env.HOME = tmpDir;
      env.USERPROFILE = tmpDir;
      env.CLAUDE_CONFIG_DIR = shadowHome;
      env.CLAUDE_CODE_ENTRYPOINT = "t3-code";
      env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
      env.CLAUDE_CODE_AUTO_CONNECT_IDE = "0";
      env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL = "1";
      env.DISABLE_AUTOUPDATER = "1";

      await new Promise<void>((resolve) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (ok: boolean, errMsg = "") => {
          if (settled) return;
          settled = true;
          rpcSucceeded = ok;
          rpcError = errMsg;
          if (timer) clearTimeout(timer);
          ctx.signal.removeEventListener("abort", onAbort);
          cleanupLines();
          resolve();
        };
        const onAbort = () => finish(false, "cancelled");
        if (ctx.signal.aborted) {
          onAbort();
          return;
        }
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => finish(false, "timed out"), this.opts.refreshTimeoutMs);
        timer.unref?.();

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
        this.activeProcs.add(proc);
        proc.stdin?.on("error", () => {});
        let errBuf = "";
        proc.stderr?.on("data", (c: Buffer) => {
          if (errBuf.length < 8192) errBuf += c.toString("utf8");
        });

        const initReqId = `init_${crypto.randomBytes(4).toString("hex")}`;
        const usageReqId = `usage_${crypto.randomBytes(4).toString("hex")}`;
        const send = (obj: Record<string, unknown>) => {
          if (proc?.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
            try {
              proc.stdin.write(`${JSON.stringify(obj)}\n`, "utf8");
            } catch {
              // ignore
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
            if (resp.request_id === initReqId) {
              if (resp.subtype === "error" || resp.error) {
                finish(false, typeof resp.error === "string" ? resp.error : "initialize failed");
                return;
              }
              send({
                type: "control_request",
                request_id: usageReqId,
                request: { subtype: "get_usage", skipBehaviors: true },
              });
            } else if (resp.request_id === usageReqId) {
              if (resp.subtype === "error" || resp.error) {
                finish(false, typeof resp.error === "string" ? resp.error : "get_usage failed");
                return;
              }
              finish(true);
            }
          }
        });
        cleanupLines = lines.cleanup;

        proc.once("error", (err) => finish(false, err.message));
        proc.once("close", (code) => {
          exitCode = code;
          if (!settled) {
            finish(false, errBuf || `exit ${code}`);
          }
        });

        send({
          type: "control_request",
          request_id: initReqId,
          request: { subtype: "initialize" },
        });
      });

      const exited = await killProcessTreeAndWait(proc);
      if (proc) this.activeProcs.delete(proc);

      if (this.isRunCancelled("claude", input.accountId, ctx)) {
        const after = inspectAccountTokenState("claude", input.authDir);
        return {
          engine: "claude",
          accountId: input.accountId,
          trigger: input.trigger,
          status: "skipped",
          at: new Date().toISOString(),
          detail: "Claude OAuth refresh cancelled before commit",
          updatedAuthFiles: [],
          expiresAt: after.expiresAt,
        };
      }
      if (!rpcSucceeded || !exited) {
        const after = inspectAccountTokenState("claude", input.authDir);
        return {
          engine: "claude",
          accountId: input.accountId,
          trigger: input.trigger,
          status: "failed",
          at: new Date().toISOString(),
          detail: !exited
            ? "Claude refresh child did not exit cleanly; skipped credential commit"
            : classifyRefreshError("claude", rpcError, exitCode),
          updatedAuthFiles: [],
          expiresAt: after.expiresAt,
        };
      }

      const commitRes = await commitUpdatedAuthSnapshot(authSnapshot, {
        signal: ctx.signal,
        requireAuthIdentityUnchanged: true,
      });
      return this.evaluatePostCommitOutcome(input, commitRes, beforeSemanticFp);
    } catch (err) {
      const after = inspectAccountTokenState("claude", input.authDir);
      return {
        engine: "claude",
        accountId: input.accountId,
        trigger: input.trigger,
        status: "failed",
        at: new Date().toISOString(),
        detail: classifyRefreshError("claude", err instanceof Error ? err.message : String(err)),
        updatedAuthFiles: [],
        expiresAt: after.expiresAt,
      };
    } finally {
      cleanupLines();
      if (proc) {
        await killProcessTreeAndWait(proc, 800);
        this.activeProcs.delete(proc);
      }
      if (tmpDir) {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  private async refreshAgyNative(
    input: RefreshTargetInput,
    proxyEnv: Record<string, string>,
    ctx: RefreshRunCtx,
    beforeSemanticFp: string,
  ): Promise<TokenRefreshOutcome> {
    const activeToken = resolveActiveAgyCredential(input.authDir);
    if (!activeToken) {
      return {
        engine: "agy",
        accountId: input.accountId,
        trigger: input.trigger,
        status: "skipped",
        at: new Date().toISOString(),
        detail: "Antigravity account is not signed in",
        updatedAuthFiles: [],
        expiresAt: null,
      };
    }

    let tmpDir: string | null = null;
    let proc: ChildProcess | null = null;
    let srcTokenSha256 = "";
    let shadowCliTokenPath = "";
    let exitCode: number | null = null;

    try {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-agy-ref-"));
      const shadowGeminiDir = path.join(tmpDir, ".gemini");
      const shadowCliDir = path.join(shadowGeminiDir, "antigravity-cli");
      shadowCliTokenPath = path.join(shadowCliDir, activeToken.tokenName);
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
      const instIdSrc = path.join(input.authDir, "installation_id");
      if (isRegularNonSymlinkFile(instIdSrc)) {
        try {
          if (fs.statSync(instIdSrc).size <= 256) {
            fs.copyFileSync(instIdSrc, path.join(shadowGeminiDir, "installation_id"));
          }
        } catch {
          // best-effort
        }
      }

      if (this.isRunCancelled("agy", input.accountId, ctx)) {
        const after = inspectAccountTokenState("agy", input.authDir);
        return {
          engine: "agy",
          accountId: input.accountId,
          trigger: input.trigger,
          status: "skipped",
          at: new Date().toISOString(),
          detail: "Antigravity refresh cancelled before spawn",
          updatedAuthFiles: [],
          expiresAt: after.expiresAt,
        };
      }

      const spec = resolveBinSpawn(input.executable, "agy");
      const env = buildRefreshEnv(proxyEnv);
      delete env.ALL_PROXY;
      delete env.all_proxy;
      env.HOME = tmpDir;
      env.USERPROFILE = tmpDir;
      env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
      env.AGY_ACP_FORCE_FILE_STORAGE = "1";
      env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
      env.SSL_CERT_FILE = env.SSL_CERT_FILE || "/etc/ssl/certs/ca-certificates.crt";

      let succeeded = false;
      let errMsg = "";
      await new Promise<void>((resolve) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (ok: boolean, msg = "") => {
          if (settled) return;
          settled = true;
          succeeded = ok;
          errMsg = msg;
          if (timer) clearTimeout(timer);
          ctx.signal.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => finish(false, "cancelled");
        if (ctx.signal.aborted) {
          onAbort();
          return;
        }
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => finish(false, "timed out"), this.opts.refreshTimeoutMs);
        timer.unref?.();

        proc = spawn(spec.cmd, [...spec.prefix, "usage", "--json"], {
          cwd: tmpDir!,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
        });
        this.activeProcs.add(proc);
        let out = "";
        let errBuf = "";
        proc.stdout?.on("data", (c: Buffer) => {
          if (out.length < 256 * 1024) out += c.toString("utf8");
        });
        proc.stderr?.on("data", (c: Buffer) => {
          if (errBuf.length < 8192) errBuf += c.toString("utf8");
        });
        proc.once("error", (err) => finish(false, err.message));
        proc.once("close", (code) => {
          exitCode = code;
          if (settled) return;
          if (code !== 0 || !out.trim()) {
            finish(false, errBuf || `exit ${code}`);
            return;
          }
          try {
            const parsed = JSON.parse(out.trim()) as { status?: unknown };
            if (parsed.status === "SUCCESS") {
              finish(true);
              return;
            }
            finish(false, "non-success usage response");
          } catch {
            finish(false, "invalid json usage response");
          }
        });
      });

      const exited = await killProcessTreeAndWait(proc);
      if (proc) this.activeProcs.delete(proc);

      if (this.isRunCancelled("agy", input.accountId, ctx)) {
        const after = inspectAccountTokenState("agy", input.authDir);
        return {
          engine: "agy",
          accountId: input.accountId,
          trigger: input.trigger,
          status: "skipped",
          at: new Date().toISOString(),
          detail: "Antigravity OAuth refresh cancelled before commit",
          updatedAuthFiles: [],
          expiresAt: after.expiresAt,
        };
      }
      if (!succeeded || !exited) {
        const after = inspectAccountTokenState("agy", input.authDir);
        return {
          engine: "agy",
          accountId: input.accountId,
          trigger: input.trigger,
          status: "failed",
          at: new Date().toISOString(),
          detail: !exited
            ? "Antigravity refresh child did not exit cleanly; skipped credential commit"
            : classifyRefreshError("agy", errMsg, exitCode),
          updatedAuthFiles: [],
          expiresAt: after.expiresAt,
        };
      }

      // Single-file strict CAS commit back to `activeToken.srcTokenPath` (distinguish invalid candidate vs unchanged!)
      let nextBuf: Buffer | null = null;
      let candidateInvalid = false;
      try {
        const st = fs.lstatSync(shadowCliTokenPath);
        if (!st.isSymbolicLink() && st.isFile() && st.size >= 16 && st.size <= 512 * 1024) {
          const candBuf = fs.readFileSync(shadowCliTokenPath);
          const candHash = crypto.createHash("sha256").update(candBuf).digest("hex");
          if (candHash !== srcTokenSha256) {
            const parsed = JSON.parse(candBuf.toString("utf8")) as unknown;
            if (isValidAgyCredentialPayload(parsed)) {
              nextBuf = candBuf;
            } else {
              candidateInvalid = true;
            }
          }
        } else {
          candidateInvalid = true;
        }
      } catch {
        candidateInvalid = true;
      }

      if (candidateInvalid) {
        const after = inspectAccountTokenState("agy", input.authDir);
        return {
          engine: "agy",
          accountId: input.accountId,
          trigger: input.trigger,
          status: "failed",
          at: new Date().toISOString(),
          detail:
            "Antigravity CLI produced malformed credential file; preserved source credentials",
          updatedAuthFiles: [],
          expiresAt: after.expiresAt,
        };
      }

      let writeErr = "";
      const commitOutcome = await withAccountAuthLock("agy", input.accountId, () => {
        if (this.isRunCancelled("agy", input.accountId, ctx)) {
          return "aborted" as const;
        }
        const curActive = resolveActiveAgyCredential(input.authDir);
        if (
          !curActive ||
          curActive.srcTokenPath !== activeToken.srcTokenPath ||
          curActive.hasSourceUnifiedMarker !== activeToken.hasSourceUnifiedMarker
        ) {
          return "conflict" as const;
        }
        if (!isRegularNonSymlinkFile(activeToken.srcTokenPath)) return "conflict" as const;
        const curHash = crypto
          .createHash("sha256")
          .update(fs.readFileSync(activeToken.srcTokenPath))
          .digest("hex");
        if (curHash !== srcTokenSha256) return "conflict" as const;
        if (!nextBuf) return "fresh" as const;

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
        } catch (err) {
          writeErr = redactSecrets(err instanceof Error ? err.message : String(err));
          return "write_error" as const;
        } finally {
          if (!renamed) {
            try {
              if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
            } catch {
              // ignore
            }
          }
        }
        return "refreshed" as const;
      });

      return this.evaluatePostCommitOutcome(
        input,
        {
          aborted: commitOutcome === "aborted",
          authIdentityValid: commitOutcome !== "conflict" && commitOutcome !== "write_error",
          updatedAuthFiles: commitOutcome === "refreshed" ? [activeToken.tokenName] : [],
          writeErrors: commitOutcome === "write_error" ? [writeErr || "rename failed"] : [],
        },
        beforeSemanticFp,
      );
    } catch (err) {
      const after = inspectAccountTokenState("agy", input.authDir);
      return {
        engine: "agy",
        accountId: input.accountId,
        trigger: input.trigger,
        status: "failed",
        at: new Date().toISOString(),
        detail: classifyRefreshError("agy", err instanceof Error ? err.message : String(err)),
        updatedAuthFiles: [],
        expiresAt: after.expiresAt,
      };
    } finally {
      if (proc) {
        await killProcessTreeAndWait(proc, 800);
        this.activeProcs.delete(proc);
      }
      if (tmpDir) {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}
