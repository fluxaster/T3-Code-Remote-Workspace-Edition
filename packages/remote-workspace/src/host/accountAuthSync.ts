import * as crypto from "node:crypto";
import * as os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentEngineKind, SessionPurpose } from "../protocol/types.ts";
import { computePersistentWorkspaceDir } from "./persistentWorkspace.ts";
export { computePersistentWorkspaceDir, normalizeWorkspaceKey } from "./persistentWorkspace.ts";

/**
 * Per-(engine, accountId) coordinator managing:
 *  1) Serialized mutex for credential mutations (`withAccountAuthLock`)
 *  2) Monotonic `authEpoch` incremented on admin import, manual login, or account delete so
 *     older session snapshots NEVER clobber newer credentials (Fixes P1-01!)
 *  3) Bidirectional exclusive login claim shared by BOTH Admin Console `EngineLoginManager`
 *     AND remote client `agy --login` sessions (Fixes P1-02!)
 */
const accountAuthLocks = new Map<string, Promise<void>>();
const accountMutationLocks = new Map<string, Promise<void>>();
const accountAuthEpochs = new Map<string, number>();
const accountCancelEpochs = new Map<string, number>();
const activeAccountLogins = new Map<string, string>();
const authEpochListeners = new Set<
  (engine: AgentEngineKind, accountId: string, epoch: number) => void
>();

export function onAccountAuthEpochBumped(
  listener: (engine: AgentEngineKind, accountId: string, epoch: number) => void,
): () => void {
  authEpochListeners.add(listener);
  return () => {
    authEpochListeners.delete(listener);
  };
}

function acctKey(engine: AgentEngineKind, accountId: string): string {
  return `${engine}:${(accountId || "default").trim().toLowerCase() || "default"}`;
}

export function getAccountAuthEpoch(engine: AgentEngineKind, accountId: string): number {
  return accountAuthEpochs.get(acctKey(engine, accountId)) ?? 0;
}

export function bumpAccountAuthEpoch(engine: AgentEngineKind, accountId: string): number {
  const cleanId = (accountId || "default").trim().toLowerCase() || "default";
  const key = acctKey(engine, cleanId);
  const next = (accountAuthEpochs.get(key) ?? 0) + 1;
  accountAuthEpochs.set(key, next);
  for (const listener of [...authEpochListeners]) {
    try {
      listener(engine, cleanId, next);
    } catch {
      // isolate listener failures
    }
  }
  return next;
}

export function getAccountCancelEpoch(engine: AgentEngineKind, accountId: string): number {
  return accountCancelEpochs.get(acctKey(engine, accountId)) ?? 0;
}

export function bumpAccountCancelEpoch(engine: AgentEngineKind, accountId: string): number {
  const key = acctKey(engine, accountId);
  const next = (accountCancelEpochs.get(key) ?? 0) + 1;
  accountCancelEpochs.set(key, next);
  return next;
}

export async function withAccountMutationLock<T>(
  engine: AgentEngineKind,
  accountId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = acctKey(engine, accountId);
  const prev = accountMutationLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.then(() => next);
  accountMutationLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (accountMutationLocks.get(key) === chained) {
      accountMutationLocks.delete(key);
    }
  }
}

export function isAccountLoginActive(engine: AgentEngineKind, accountId: string): boolean {
  return activeAccountLogins.has(acctKey(engine, accountId));
}

export function tryAcquireAccountLogin(
  engine: AgentEngineKind,
  accountId: string,
  ownerTag: string,
): boolean {
  const key = acctKey(engine, accountId);
  if (activeAccountLogins.has(key)) return false;
  activeAccountLogins.set(key, ownerTag);
  return true;
}

export function releaseAccountLogin(
  engine: AgentEngineKind,
  accountId: string,
  ownerTag: string,
): void {
  const key = acctKey(engine, accountId);
  if (activeAccountLogins.get(key) === ownerTag) {
    activeAccountLogins.delete(key);
  }
}

// Login publishes through withAccountAuthLock too. Use the same account key across
// processes even when the caller has no authDir (e.g. staged OAuth login).
async function acquireClaudeLock(key: string): Promise<() => void> {
  const root = path.join(os.tmpdir(), "t3-claude-locks-" + (process.getuid?.() ?? "user"));
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const lock = path.join(root, sha256Buf(Buffer.from(key)) + ".lock");
  const started = Date.now();
  const owner = `${process.pid}.${started}.${crypto.randomUUID()}`;
  const staged = fs.mkdtempSync(lock + ".");
  // Publish the exclusive file inside a nonempty directory. Reclamation unlinks
  // only the dead owner's unique file, never a successor at the same lock path.
  const release = (dir: string, name: string) => {
    fs.unlinkSync(path.join(dir, name));
    try {
      fs.rmdirSync(dir);
    } catch (err) {
      // Between unlink and rmdir a contender can remove the empty directory
      // or install its own nonempty generation. Never remove its contents.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY") throw err;
    }
  };
  let acquired = false;
  try {
    fs.writeFileSync(path.join(staged, owner), JSON.stringify({ pid: process.pid, started }), {
      flag: "wx",
      mode: 0o600,
    });
    for (;;) {
      try {
        fs.renameSync(staged, lock);
        acquired = true;
        return () => release(lock, owner);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM" && code !== "EACCES")
          throw err;
      }
      if (Date.now() - started > 15_000) throw new Error("Claude auth publication lock timeout");
      try {
        const [file] = fs.readdirSync(lock);
        const match = file?.match(/^(\d+)\.(\d+)\.[a-f0-9-]+$/);
        if (!file) fs.rmdirSync(lock);
        else if (match && Date.now() - Number(match[2]) > 1000) {
          try {
            process.kill(Number(match[1]), 0);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ESRCH") release(lock, file);
            else if (code !== "EPERM") throw error;
          }
        }
      } catch (err) {
        // Another contender may already have reclaimed this exact generation.
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTEMPTY") throw err;
      }
      await delay(20 + Math.random() * 25);
    }
  } finally {
    if (!acquired) fs.rmSync(staged, { recursive: true });
  }
}

export async function withAccountAuthLock<T>(
  engine: AgentEngineKind,
  accountId: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const key = acctKey(engine, accountId);
  const prev = accountAuthLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  accountAuthLocks.set(key, chained);
  await prev;
  try {
    const unlock = engine === "claude" ? await acquireClaudeLock(key) : undefined;
    try {
      return await fn();
    } finally {
      unlock?.();
    }
  } finally {
    release();
    if (accountAuthLocks.get(key) === chained) {
      accountAuthLocks.delete(key);
    }
  }
}

export interface AuthFileSnapshotEntry {
  readonly relPath: string;
  readonly srcSha256: string;
  readonly srcIdentityDigest?: string;
  readonly srcMtimeMs: number;
  readonly claudeBase?: { version: string; fields: Record<string, unknown> };
  readonly existedAtStart: boolean;
  /** Identity checks also cover originals too large to seed the CLI's working copy. */
  readonly copiedToShadow: boolean;
}

export interface AuthSyncSnapshot {
  readonly engine: AgentEngineKind;
  readonly accountId: string;
  readonly authEpoch: number;
  readonly sourceDir: string;
  readonly shadowDir: string;
  /** Recorded Claude mode at snapshot start so setup-token mode NEVER writes back standard OAuth files (Fixes P1-03). */
  readonly claudeAuthMode?: "setup-token" | "oauth" | "none";
  readonly agyActive?: ActiveAgyCredential;
  readonly agyCli?: boolean;
  readonly entries: Map<string, AuthFileSnapshotEntry>;
}

const CODEX_AUTH_FILES = [
  "auth.json",
  "installation_id",
  "models_cache.json",
  "version.json",
] as const;
const CLAUDE_AUTH_FILES = [
  ".credentials.json",
  "credentials.json",
  ".claude.json",
  "settings.json",
] as const;

export const CLAUDE_SETUP_TOKEN_FILE = "oauth-token.json";
const CLAUDE_SETUP_TOKEN_RE = /^sk-ant-oat01-[A-Za-z0-9_-]{20,256}$/;
const CLAUDE_SETUP_TOKEN_GLOBAL_RE = /sk-ant-oat01-[A-Za-z0-9_-]{12,256}/g;
const CLAUDE_SETUP_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Shared per-(engine, accountId) execution gate serializing short-lived CLI operations
 * (OAuth refresh & provider usage probes) so two processes never race on the same rotating refresh token.
 */
const accountCliGates = new Map<string, Promise<void>>();

export async function withAccountAuthCliGate<T>(
  engine: AgentEngineKind,
  accountId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = acctKey(engine, accountId);
  const prev = accountCliGates.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.then(() => next);
  accountCliGates.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (accountCliGates.get(key) === chained) {
      accountCliGates.delete(key);
    }
  }
}

export interface ClaudeSetupTokenRecord {
  token: string;
  source: "setup-token" | "manual";
  createdAt: string;
  updatedAt: string;
  expiresAtHint: string;
}

export function isValidClaudeSetupToken(raw: string): boolean {
  return CLAUDE_SETUP_TOKEN_RE.test(raw.trim());
}

export function maskSecretToken(token: string): string {
  const clean = token.trim();
  if (clean.length <= 16) return "••••";
  if (clean.startsWith("sk-ant-oat01-")) {
    return `sk-ant-oat01-••••${clean.slice(-4)}`;
  }
  return `${clean.slice(0, 8)}••••${clean.slice(-4)}`;
}

export function redactClaudeSetupTokens(text: string): string {
  if (!text) return text;
  return text.replace(CLAUDE_SETUP_TOKEN_GLOBAL_RE, (m) => maskSecretToken(m));
}

/**
 * Comprehensive secret scrubber for logs, audit details, refresh status messages, and proxy stderr/stdout.
 * Masks Anthropic OAuth/API tokens, OpenAI keys/refresh tokens, Bearer headers, OAuth callback codes,
 * and proxy URLs containing embedded user:password credentials.
 */
export function redactSecrets(text: string): string {
  if (!text) return text;
  return redactClaudeSetupTokens(text)
    .replace(/\bsk-ant-[A-Za-z0-9_-]{12,256}\b/g, "sk-ant-••••")
    .replace(/\bsk-[A-Za-z0-9_-]{20,256}\b/g, "sk-••••")
    .replace(/\brt\.[A-Za-z0-9._-]{16,256}\b/g, "rt.••••")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1••••")
    .replace(
      /("(?:refresh_token|access_token|id_token|refreshToken|accessToken|idToken|client_secret|clientSecret|api_key|apiKey|oauth_token|oauthToken)"\s*:\s*")[^"]+(")/gi,
      "$1••••$2",
    )
    .replace(
      /\b((?:refresh_token|access_token|id_token|refreshToken|accessToken|idToken|client_secret|clientSecret|api_key|apiKey)\s*[:=]\s*)[^\s"'&,;)}\]]+/gi,
      "$1••••",
    )
    .replace(
      /([?&](?:code|refresh_token|access_token|id_token|client_secret|token|api_key)=)[^&\s"'<>]+/gi,
      "$1••••",
    )
    .replace(/\b([A-Za-z0-9_-]{16,})#([A-Za-z0-9_-]{16,})\b/g, "••••#••••")
    .replace(/((?:https?|socks5h?):\/\/[^:@/\s]+:)[^@/\s]+@/gi, "$1••••@");
}

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

export function readClaudeSetupToken(
  authDir: string | undefined,
  options?: { readonly strict?: boolean },
): ClaudeSetupTokenRecord | null {
  if (!authDir) return null;
  const tokenFile = path.join(authDir, CLAUDE_SETUP_TOKEN_FILE);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(tokenFile);
  } catch (err) {
    if (options?.strict && (err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null;
  try {
    if (st.size < 20 || st.size > 16 * 1024) return null;
    const rawText = fs.readFileSync(tokenFile, "utf8");
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
    if (!isValidClaudeSetupToken(token)) return null;
    const createdAt =
      typeof parsed.createdAt === "string" && Number.isFinite(Date.parse(parsed.createdAt))
        ? parsed.createdAt
        : st.mtime.toISOString();
    const updatedAt =
      typeof parsed.updatedAt === "string" && Number.isFinite(Date.parse(parsed.updatedAt))
        ? parsed.updatedAt
        : st.mtime.toISOString();
    const expiresAtHint =
      typeof parsed.expiresAtHint === "string" && Number.isFinite(Date.parse(parsed.expiresAtHint))
        ? parsed.expiresAtHint
        : new Date(Date.parse(createdAt) + CLAUDE_SETUP_TOKEN_TTL_MS).toISOString();
    const source: "setup-token" | "manual" =
      parsed.source === "setup-token" ? "setup-token" : "manual";
    return { token, source, createdAt, updatedAt, expiresAtHint };
  } catch (err) {
    if (options?.strict && !(err instanceof SyntaxError)) {
      throw err;
    }
    return null;
  }
}

export async function writeClaudeSetupToken(input: {
  authDir: string;
  accountId: string;
  token: string;
  source: "setup-token" | "manual";
  clearStandardOAuth?: boolean;
  /** Optional synchronous predicate verified INSIDE `withAccountAuthLock` right before committing. */
  guard?: () => boolean;
}): Promise<ClaudeSetupTokenRecord | null> {
  const cleanAccountId = (input.accountId || "default").trim().toLowerCase() || "default";
  const cleanToken = input.token.trim();
  if (!isValidClaudeSetupToken(cleanToken)) {
    throw new Error(
      "Invalid Claude setup-token format (expected sk-ant-oat01-... token generated by `claude setup-token`)",
    );
  }
  return withAccountAuthLock("claude", cleanAccountId, () => {
    if (input.guard && !input.guard()) {
      return null;
    }
    fs.mkdirSync(input.authDir, { recursive: true, mode: 0o700 });
    const nowIso = new Date().toISOString();
    const expiresAtHint = new Date(Date.now() + CLAUDE_SETUP_TOKEN_TTL_MS).toISOString();
    const rec: ClaudeSetupTokenRecord = {
      token: cleanToken,
      source: input.source,
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAtHint,
    };
    const dst = path.join(input.authDir, CLAUDE_SETUP_TOKEN_FILE);
    const prevSetupBuf = isRegularNonSymlinkFile(dst) ? fs.readFileSync(dst) : null;
    const removedBackups: Array<{ filePath: string; buf: Buffer }> = [];
    const tmp = `${dst}.tmp.${crypto.randomBytes(6).toString("hex")}`;
    let renamed = false;
    let diskMutated = false;

    const atomicRestoreFile = (filePath: string, data: Buffer) => {
      const rbTmp = `${filePath}.rb.${crypto.randomBytes(6).toString("hex")}`;
      let rbRen = false;
      try {
        fs.writeFileSync(rbTmp, data, { mode: 0o600, flag: "wx" });
        fs.renameSync(rbTmp, filePath);
        rbRen = true;
      } finally {
        if (!rbRen) {
          try {
            if (fs.existsSync(rbTmp)) fs.unlinkSync(rbTmp);
          } catch {
            // ignore
          }
        }
      }
    };

    const rollback = () => {
      try {
        if (prevSetupBuf) {
          atomicRestoreFile(dst, prevSetupBuf);
        } else if (isRegularNonSymlinkFile(dst)) {
          fs.unlinkSync(dst);
        }
      } catch {
        // best-effort rollback
      }
      for (const b of removedBackups) {
        try {
          atomicRestoreFile(b.filePath, b.buf);
        } catch {
          // best-effort rollback
        }
      }
    };

    try {
      fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      fs.renameSync(tmp, dst);
      renamed = true;
      diskMutated = true;
      try {
        fs.chmodSync(dst, 0o600);
      } catch {
        // best-effort on Windows
      }

      if (input.clearStandardOAuth !== false) {
        for (const stale of [".credentials.json", "credentials.json"]) {
          const p = path.join(input.authDir, stale);
          if (isRegularNonSymlinkFile(p)) {
            const oldBuf = fs.readFileSync(p);
            fs.unlinkSync(p);
            removedBackups.push({ filePath: p, buf: oldBuf });
          }
        }
        const claudeJsonPath = path.join(input.authDir, ".claude.json");
        if (isRegularNonSymlinkFile(claudeJsonPath)) {
          const stat = fs.lstatSync(claudeJsonPath);
          if (stat.size > maxAllowedSyncFileBytes(claudeJsonPath))
            throw new Error("Claude metadata exceeds limit");
          const origClaudeJsonBuf = fs.readFileSync(claudeJsonPath);
          const version = fileVersion(stat, origClaudeJsonBuf);
          let parsed: Record<string, unknown> | null = null;
          try {
            const p = JSON.parse(origClaudeJsonBuf.toString("utf8")) as unknown;
            if (p && typeof p === "object" && !Array.isArray(p)) {
              parsed = p as Record<string, unknown>;
            }
          } catch {
            // Non-JSON .claude.json contains no structured oauthAccount metadata
            parsed = null;
          }
          if (parsed && "oauthAccount" in parsed) {
            delete parsed.oauthAccount;
            const cTmp = claudeJsonPath + ".tmp." + crypto.randomUUID();
            let cRen = false;
            try {
              fs.writeFileSync(cTmp, JSON.stringify(parsed), {
                mode: 0o600,
                flag: "wx",
                flush: true,
              });
              if (currentVersion(claudeJsonPath) !== version)
                throw new Error("Claude metadata publication conflict");
              fs.renameSync(cTmp, claudeJsonPath);
              cRen = true;
            } finally {
              if (!cRen) {
                try {
                  if (fs.existsSync(cTmp)) fs.unlinkSync(cTmp);
                } catch {
                  // ignore
                }
              }
            }
          }
        }
      }
      bumpAccountAuthEpoch("claude", cleanAccountId);
      return rec;
    } catch (err) {
      if (diskMutated) {
        rollback();
        bumpAccountAuthEpoch("claude", cleanAccountId);
      }
      throw err;
    } finally {
      if (!renamed) {
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {
          // ignore
        }
      }
    }
  });
}

export async function clearClaudeSetupToken(
  authDir: string | undefined,
  accountId: string,
  options?: { guard?: () => boolean },
): Promise<boolean> {
  if (!authDir) return false;
  const cleanAccountId = (accountId || "default").trim().toLowerCase() || "default";
  return withAccountAuthLock("claude", cleanAccountId, () => {
    if (options?.guard && !options.guard()) {
      return false;
    }
    const dst = path.join(authDir, CLAUDE_SETUP_TOKEN_FILE);
    let removed = false;
    if (isRegularNonSymlinkFile(dst)) {
      fs.unlinkSync(dst);
      removed = true;
    }
    if (removed) {
      bumpAccountAuthEpoch("claude", cleanAccountId);
    }
    return removed;
  });
}

const AGY_UNIFIED_TOKEN = "antigravity-oauth-token-unified";
export const AGY_UNIFIED_MARKER = `${AGY_UNIFIED_TOKEN}-session`;

export function agyTokenPriority(unified: boolean): readonly string[] {
  const legacy = "antigravity-oauth-token";
  const fallback = "unified-oauth-token";
  return unified ? [AGY_UNIFIED_TOKEN, legacy, fallback] : [legacy, AGY_UNIFIED_TOKEN, fallback];
}

export interface ActiveAgyCredential {
  srcTokenPath: string;
  tokenName: string;
  /** True iff the real source directory currently contains the unified session marker file. */
  hasSourceUnifiedMarker: boolean;
  /** True when the ephemeral shadow CLI directory needs the unified marker to read `tokenName`. */
  needsShadowUnifiedMarker: boolean;
}

/**
 * Shared active Antigravity credential resolver (matches native `antigravityUsageLimits.ts`):
 * strictly searches `antigravity-acp/` first (then flat `authDir`), NEVER `antigravity-cli/`.
 */
export function resolveActiveAgyCredential(authDir: string): ActiveAgyCredential | null {
  if (!authDir || !fs.existsSync(authDir)) return null;
  const acpSrcDir = path.join(authDir, "antigravity-acp");
  for (const dir of [acpSrcDir, authDir]) {
    if (!fs.existsSync(dir)) continue;
    const hasSourceUnifiedMarker = isRegularNonSymlinkFile(path.join(dir, AGY_UNIFIED_MARKER));
    for (const tokenName of agyTokenPriority(hasSourceUnifiedMarker)) {
      const srcTokenPath = path.join(dir, tokenName);
      if (isRegularNonSymlinkFile(srcTokenPath)) {
        return {
          srcTokenPath,
          tokenName,
          hasSourceUnifiedMarker,
          needsShadowUnifiedMarker: tokenName === AGY_UNIFIED_TOKEN,
        };
      }
    }
  }
  return null;
}

const parseExpiryMs = (raw: unknown): number | null => {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const n = Number(raw);
    if (Number.isFinite(n)) return n > 1e12 ? n : n * 1000;
    const d = Date.parse(raw);
    if (Number.isFinite(d)) return d;
  }
  return null;
};
const parseJwtExpMs = (jwt: unknown): number | null => {
  if (typeof jwt !== "string") return null;
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    return typeof payload.exp === "number" && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
};

/** Resolve aliases and nested OAuth envelopes identically for login, refresh and publication. */
export function parseAgyCredential(value: unknown, nowMs = Date.now()) {
  const containers: Record<string, unknown>[] = [];
  const seen = new Set<object>();
  function enqueue(item: unknown) {
    if (!item || typeof item !== "object" || Array.isArray(item) || seen.has(item)) return;
    seen.add(item);
    containers.push(item as Record<string, unknown>);
  }
  enqueue(value);
  let expiresAt: number | null = null;
  for (const item of containers) {
    for (const key of ["token", "tokens", "oauth", "credentials"]) enqueue(item[key]);
    expiresAt ??= parseExpiryMs(
      item.expiry ?? item.expires_at ?? item.expiresAt ?? item.expiry_date ?? item.expiryDate,
    );
  }
  function field(...keys: string[]): string {
    for (const item of containers) {
      for (const key of keys) {
        const raw = item[key];
        if (typeof raw === "string" && raw.trim()) return raw.trim();
      }
    }
    return "";
  }
  const access = field("access_token", "accessToken", "token");
  const refresh = field("refresh_token", "refreshToken");
  const id = field("id_token", "idToken");
  expiresAt ??= parseJwtExpMs(access) ?? parseJwtExpMs(id);
  const expired = expiresAt !== null && expiresAt <= nowMs;
  return {
    email: field("id_token_email", "email"),
    subject: field("sub", "account_id", "accountId", "user_id", "userId"),
    access,
    refresh,
    id,
    expiresAt,
    expired,
    valid: Boolean(refresh || ((access || id) && !expired)),
  };
}

export function isValidAgyCredentialPayload(parsed: unknown): boolean {
  return parseAgyCredential(parsed).valid;
}

/** A cache follows the account. A write still requires the exact file version. */
export function agyAccountFingerprint(active: ActiveAgyCredential, buf: Buffer): string {
  const prefix = `agy:${active.srcTokenPath}|m=${Number(active.hasSourceUnifiedMarker)}|`;
  try {
    const payload: unknown = JSON.parse(buf.toString("utf8"));
    const { email, subject, refresh, access, id } = parseAgyCredential(payload);
    const normalizedEmail = email.toLowerCase();
    if (access || refresh || id) {
      const identity =
        normalizedEmail || subject
          ? { email: normalizedEmail, subject }
          : refresh
            ? { refresh }
            : { access, id };
      return prefix + sha256Buf(Buffer.from(JSON.stringify(identity)));
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return prefix + "invalid:" + sha256Buf(buf);
}

function validAgyReplacement(source: unknown, candidate: unknown): boolean {
  const now = Date.now();
  const after = parseAgyCredential(candidate, now);
  if (!after.valid) return false;
  const before = parseAgyCredential(source, now);
  // A refreshable account may log in, but a rotation must not downgrade a live access token.
  if (after.expired && before.access && !before.expired) return false;
  if (!before.access && !before.refresh && !before.id) return true;
  return (
    (!before.email || before.email.toLowerCase() === after.email.toLowerCase()) &&
    (!before.subject || before.subject === after.subject) &&
    (!before.access || !!after.access) &&
    (!before.refresh || !!after.refresh)
  );
}

function agyRelativePath(sourceDir: string, active: ActiveAgyCredential): string {
  return path.relative(sourceDir, active.srcTokenPath).split(path.sep).join("/");
}

/** The usage CLI reads antigravity-cli. Only its original ACP source can receive a rotation. */
export function prepareAgyCliSnapshot(
  accountId: string,
  sourceDir: string,
  geminiDir: string,
  active: ActiveAgyCredential,
): AuthSyncSnapshot {
  const shadowDir = path.join(geminiDir, "antigravity-cli");
  fs.mkdirSync(shadowDir, { recursive: true, mode: 0o700 });
  const source = fs.readFileSync(active.srcTokenPath);
  fs.writeFileSync(path.join(shadowDir, active.tokenName), source, { mode: 0o600 });
  if (active.needsShadowUnifiedMarker) {
    fs.writeFileSync(path.join(shadowDir, AGY_UNIFIED_MARKER), "", { mode: 0o600 });
  }
  const installation = path.join(sourceDir, "installation_id");
  if (isRegularNonSymlinkFile(installation) && fs.statSync(installation).size <= 256) {
    fs.copyFileSync(installation, path.join(geminiDir, "installation_id"));
  }
  const rel = agyRelativePath(sourceDir, active);
  return {
    engine: "agy",
    accountId,
    sourceDir,
    shadowDir,
    agyActive: active,
    agyCli: true,
    authEpoch: getAccountAuthEpoch("agy", accountId),
    entries: new Map([
      [
        rel,
        {
          relPath: rel,
          srcSha256: sha256Buf(source),
          srcIdentityDigest: agyAccountFingerprint(active, source),
          srcMtimeMs: fs.statSync(active.srcTokenPath).mtimeMs,
          existedAtStart: true,
          copiedToShadow: true,
        },
      ],
    ]),
  };
}

const CODEX_IDENTITY_FILES = ["auth.json"] as const;
const CLAUDE_IDENTITY_FILES = [".credentials.json", "credentials.json", ".claude.json"] as const;
const CLAUDE_OAUTH_CREDENTIAL_FILES = [".credentials.json", "credentials.json"] as const;

/**
 * Stable account-identity digest for Claude's `.claude.json`.
 * `.claude.json` mixes account identity (`oauthAccount`, `primaryApiKey`) with volatile runtime state
 * (`numStartups`, `tipsHistory`, `projects`, `cachedStatsigGates`, etc.) rewritten by every active Claude CLI.
 * Hashing only canonical identity fields prevents live sessions from falsely tripping "credentials changed"
 * during concurrent limits probes while still immediately detecting real account switches or corruption.
 */
export function computeClaudeJsonIdentityDigest(buf: Buffer): string {
  try {
    const parsed = JSON.parse(buf.toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return `raw:${sha256Buf(buf)}`;
    }
    const obj = parsed as Record<string, unknown>;
    const oauth =
      obj.oauthAccount && typeof obj.oauthAccount === "object" && !Array.isArray(obj.oauthAccount)
        ? (obj.oauthAccount as Record<string, unknown>)
        : null;
    const identity = {
      accountUuid: typeof oauth?.accountUuid === "string" ? oauth.accountUuid : null,
      emailAddress: typeof oauth?.emailAddress === "string" ? oauth.emailAddress : null,
      organizationUuid: typeof oauth?.organizationUuid === "string" ? oauth.organizationUuid : null,
      organizationName: typeof oauth?.organizationName === "string" ? oauth.organizationName : null,
      billingType: typeof oauth?.billingType === "string" ? oauth.billingType : null,
      primaryApiKey: typeof obj.primaryApiKey === "string" ? obj.primaryApiKey : null,
    };
    return `id:${sha256Buf(Buffer.from(JSON.stringify(identity), "utf8"))}`;
  } catch {
    return `raw:${sha256Buf(buf)}`;
  }
}

function computeIdentityFileDigest(engine: AgentEngineKind, relPath: string, buf: Buffer): string {
  if (engine === "claude" && relPath === ".claude.json") {
    return computeClaudeJsonIdentityDigest(buf);
  }
  return sha256Buf(buf);
}

function isIdentityCredentialFile(engine: AgentEngineKind, relPath: string): boolean {
  if (engine === "codex") return relPath === "auth.json";
  if (engine === "claude") {
    // Only true OAuth credential files count as rotated auth credentials; .claude.json is settings/metadata (Fixes P1-04).
    return (CLAUDE_OAUTH_CREDENTIAL_FILES as readonly string[]).includes(relPath);
  }
  const base = path.basename(relPath).toLowerCase();
  return /(?:oauth|token|cred|auth)/i.test(base) || isZeroByteMarkerFile(base);
}

function buildCommittedAuthFingerprint(
  engine: AgentEngineKind,
  identityHashes: ReadonlyMap<string, string>,
): string | undefined {
  if (engine === "codex") {
    const h = identityHashes.get("auth.json");
    return h ? `codex:${h}` : "codex:none";
  }
  if (engine === "claude") {
    const parts: string[] = [];
    for (const name of CLAUDE_IDENTITY_FILES) {
      const h = identityHashes.get(name);
      if (h) parts.push(`${name}=${h}`);
    }
    return parts.length > 0 ? `claude:${parts.join("|")}` : "claude:none";
  }
  return undefined;
}

const AGY_EXCLUDED_DIRS = new Set([
  "accounts",
  "conversations",
  "brain",
  "annotations",
  "tmp",
  "cache",
  "logs",
  "sessions",
]);

function isAllowedAgyAuthFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  const parts = norm.split("/");
  if (parts.length > 2) return false;
  // P0-01: Keep session auth sync scoped strictly to root + `antigravity-acp/` (NEVER sync `antigravity-cli/`,
  // which `agy usage` reads transiently, preventing stale CLI copies from ever rolling back fresh ACP logins!)
  if (parts.length === 2 && parts[0] !== "antigravity-acp") {
    return false;
  }
  const base = parts[parts.length - 1] ?? "";
  if (!base || /\.(?:db|sqlite|sqlite3|wal|shm|log|lock|tmp)$/i.test(base)) {
    return false;
  }
  return (
    /(?:oauth|token|cred|auth|account)/i.test(base) ||
    /\.tok$/i.test(base) ||
    base === "installation_id" ||
    base === "state.json" ||
    base === "settings.json" ||
    base === "config.json" ||
    base === "google_accounts.json"
  );
}

function sha256Buf(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function fileVersion(st: fs.Stats, bytes: Buffer): string {
  return [st.dev, st.ino, st.mtimeMs, st.size, sha256Buf(bytes)].join("/");
}

function currentVersion(file: string): string | undefined {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (!st.isFile() || st.size > maxAllowedSyncFileBytes(file)) return "invalid";
  return fileVersion(st, fs.readFileSync(file));
}

const claudeCounters = ["counter", "numStartups", "numSessions", "sessionCount"] as const;
const claudeSessionKeys = ["lastSessionId", "lastSessionTimestamp"] as const;

function claudeRuntimeFields(buf: Buffer): Record<string, unknown> {
  let obj: unknown;
  try {
    obj = JSON.parse(buf.toString("utf8"));
  } catch (err) {
    if (err instanceof SyntaxError) return {};
    throw err;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  return Object.fromEntries(
    [...claudeCounters, ...claudeSessionKeys].map((key) => [
      key,
      (obj as Record<string, unknown>)[key],
    ]),
  );
}

function publishClaudeMetadata(
  file: string,
  initial: AuthFileSnapshotEntry | undefined,
  shadow: Buffer,
  verifyIdentity: () => boolean,
): "unchanged" | "conflict" | "updated" {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  const limit = maxAllowedSyncFileBytes(file);
  if (Boolean(stat) !== Boolean(initial) || (stat && (!stat.isFile() || stat.size > limit)))
    return "conflict";
  const bytes = stat ? fs.readFileSync(file) : undefined;
  if (
    bytes &&
    (bytes.length > limit ||
      computeClaudeJsonIdentityDigest(bytes) !== initial?.srcIdentityDigest ||
      computeClaudeJsonIdentityDigest(shadow) !== initial?.srcIdentityDigest)
  )
    return "conflict";
  const version = stat && bytes ? fileVersion(stat, bytes) : undefined;
  // Only rebase on a version published by a cooperating chat. An interrupted
  // publication leaves a mismatching receipt and subsequent writers fail closed.
  const receipt = file + ".t3-version";
  if (
    version !== initial?.claudeBase?.version &&
    (!isRegularNonSymlinkFile(receipt) || fs.readFileSync(receipt, "utf8") !== version)
  )
    return "conflict";
  const disk = bytes ? (JSON.parse(bytes.toString("utf8")) as Record<string, unknown>) : {};
  if (!disk || typeof disk !== "object" || Array.isArray(disk)) return "conflict";
  const base = initial?.claudeBase?.fields ?? {};
  const next = claudeRuntimeFields(shadow);
  let changed = false;
  for (const key of claudeCounters) {
    const value = next[key];
    if (value === undefined || value === base[key]) continue;
    const before = base[key] ?? 0;
    const current = disk[key] ?? 0;
    if (
      typeof value !== "number" ||
      typeof before !== "number" ||
      typeof current !== "number" ||
      ![value, before, current].every(Number.isSafeInteger) ||
      value < before ||
      current < before ||
      !Number.isSafeInteger(current + (value - before))
    )
      return "conflict";
    disk[key] = current + (value - before);
    changed = true;
  }
  for (const key of claudeSessionKeys) {
    const value = next[key];
    if (value === undefined || value === base[key] || value === disk[key]) continue;
    if (
      disk[key] !== base[key] ||
      !(
        (typeof value === "string" && value.length <= 128) ||
        (key === "lastSessionTimestamp" && Number.isSafeInteger(value))
      )
    )
      return "conflict";
    disk[key] = value;
    changed = true;
  }
  if (!changed) return "unchanged";
  const payload = Buffer.from(JSON.stringify(disk));
  if (payload.length > limit) return "conflict";
  const tmp = file + ".sync." + crypto.randomUUID() + ".tmp";
  const marker = tmp + ".version";
  try {
    fs.writeFileSync(tmp, payload, { flag: "wx", mode: 0o600, flush: true });
    fs.writeFileSync(marker, fileVersion(fs.statSync(tmp), payload), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    if (!verifyIdentity() || currentVersion(file) !== version) return "conflict";
    if (version) fs.renameSync(tmp, file);
    else {
      try {
        fs.linkSync(tmp, file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") return "conflict";
        throw err;
      }
    }
    fs.renameSync(marker, receipt);
    return "updated";
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmSync(marker, { force: true });
  }
}

export interface CodexAuthWriteback {
  status: "unchanged" | "committed" | "stale" | "conflict" | "failed";
  updated: number;
  conflicts: number;
  errors: number;
}

/** Only non-sensitive counts leave the account synchronization boundary. */
export async function commitCodexChat(snapshot: AuthSyncSnapshot): Promise<CodexAuthWriteback> {
  let result: CommitAuthSnapshotResult;
  try {
    result = await commitUpdatedAuthSnapshot(snapshot, { requireAuthIdentityUnchanged: true });
  } catch {
    return { status: "failed", updated: 0, conflicts: 0, errors: 1 };
  }
  const updated = result.updatedAuthFiles.length;
  const conflicts = result.skippedConflicts.length;
  const errors = result.writeErrors.length;
  const stale = result.aborted || result.skippedConflicts.includes("auth_epoch_changed");
  const status = errors
    ? "failed"
    : stale
      ? "stale"
      : conflicts
        ? "conflict"
        : !result.authIdentityValid
          ? "stale"
          : updated
            ? "committed"
            : "unchanged";
  return { status, updated, conflicts, errors };
}

/** Bind a single writeback to the snapshot that initialized this CLI process. */
export function prepareCodexChat(
  sourceDir: string,
  shadowDir: string,
  accountId: string,
  report?: (result: CodexAuthWriteback) => void,
): () => Promise<void> {
  const snapshot = prepareAuthSnapshotSync({
    sourceDir,
    shadowDir,
    accountId,
    engine: "codex",
    strictIdentityFiles: true,
  });
  let committed: Promise<void> | undefined;
  return () =>
    (committed ??= commitCodexChat(snapshot).then((result) => {
      if (report) report(result);
      else if (result.status !== "unchanged") console.warn("[codex] auth_writeback", result);
    }));
}

export async function commitClaudeChat(snapshot: AuthSyncSnapshot | null): Promise<void> {
  // Chat sessions must never overwrite shared `.claude.json` (which external Claude CLIs may mutate
  // concurrently without holding our lock); only commit refreshed OAuth credential files.
  const result = await commitUpdatedAuthSnapshot(snapshot, {
    requireAuthIdentityUnchanged: true,
    onlyIdentityCredentials: true,
  });
  if (result.skippedConflicts.length) console.warn("Claude sync conflict", result.skippedConflicts);
  if (result.writeErrors.length) throw new Error(redactSecrets(result.writeErrors.join("; ")));
}

function isZeroByteMarkerFile(relPath: string): boolean {
  return path.basename(relPath).toLowerCase() === AGY_UNIFIED_MARKER;
}

function maxAllowedSyncFileBytes(relPath: string): number {
  const base = path.basename(relPath).toLowerCase();
  return base === "models_cache.json" ? 4 * 1024 * 1024 : 512 * 1024;
}

function isLikelyJsonAuthFile(relPath: string): boolean {
  const base = path.basename(relPath).toLowerCase();
  if (isZeroByteMarkerFile(base)) return false;
  return base.endsWith(".json") || base.includes("oauth-token");
}

function listAllowedAuthRelPaths(
  engine: AgentEngineKind,
  rootDir: string,
  strictIdentityFiles = false,
): string[] {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  if (engine === "codex") {
    return CODEX_AUTH_FILES.filter((f) => {
      const p = path.join(rootDir, f);
      try {
        const st = fs.lstatSync(p);
        return !st.isSymbolicLink() && st.isFile();
      } catch (err) {
        if (
          strictIdentityFiles &&
          isIdentityCredentialFile(engine, f) &&
          (err as NodeJS.ErrnoException)?.code !== "ENOENT"
        ) {
          throw err;
        }
        return false;
      }
    });
  }
  if (engine === "claude") {
    return CLAUDE_AUTH_FILES.filter((f) => {
      const p = path.join(rootDir, f);
      try {
        const st = fs.lstatSync(p);
        return !st.isSymbolicLink() && st.isFile();
      } catch (err) {
        if (
          strictIdentityFiles &&
          isIdentityCredentialFile(engine, f) &&
          (err as NodeJS.ErrnoException)?.code !== "ENOENT"
        ) {
          throw err;
        }
        return false;
      }
    });
  }
  const out: string[] = [];
  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (depth > 1) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (depth === 0 && !AGY_EXCLUDED_DIRS.has(ent.name) && ent.name === "antigravity-acp") {
          walk(path.join(dir, ent.name), ent.name, depth + 1);
        }
        continue;
      }
      if (!ent.isFile()) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (isAllowedAgyAuthFile(rel)) {
        out.push(rel);
      }
    }
  };
  walk(rootDir, "", 0);
  out.sort();
  return out;
}

/**
 * Copies ONLY allowlisted credential files from `sourceDir` into `shadowDir` (0600)
 * and records SHA-256 + `authEpoch` so refreshed OAuth tokens can be committed via strict CAS.
 */
export function prepareAuthSnapshotSync(input: {
  engine: AgentEngineKind;
  accountId: string;
  sourceDir: string;
  shadowDir: string;
  /** When true, read/write failures on core identity credential files throw instead of silently skipping (Fixes P1-R4-02!). */
  strictIdentityFiles?: boolean;
}): AuthSyncSnapshot {
  const accountId = (input.accountId || "default").trim().toLowerCase();
  const authEpoch = getAccountAuthEpoch(input.engine, accountId);
  const entries = new Map<string, AuthFileSnapshotEntry>();
  let claudeAuthMode: "setup-token" | "oauth" | "none" | undefined;
  const strict = input.strictIdentityFiles === true;
  if (input.engine === "claude") {
    if (readClaudeSetupToken(input.sourceDir, { strict })) {
      claudeAuthMode = "setup-token";
    } else if (
      input.sourceDir &&
      CLAUDE_OAUTH_CREDENTIAL_FILES.some((f) => {
        const p = path.join(input.sourceDir, f);
        try {
          const st = fs.lstatSync(p);
          return !st.isSymbolicLink() && st.isFile();
        } catch (err) {
          if (strict && (err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw err;
          }
          return false;
        }
      })
    ) {
      claudeAuthMode = "oauth";
    } else {
      claudeAuthMode = "none";
    }
  }
  const agyActive =
    input.engine === "agy" && input.sourceDir
      ? resolveActiveAgyCredential(path.resolve(input.sourceDir))
      : null;
  if (input.sourceDir && fs.existsSync(input.sourceDir)) {
    const relPaths = listAllowedAuthRelPaths(input.engine, input.sourceDir, strict).filter(
      (rel) => {
        // Never copy standard OAuth credential files into a setup-token sandbox (Fixes P1-03).
        if (
          claudeAuthMode === "setup-token" &&
          (CLAUDE_OAUTH_CREDENTIAL_FILES as readonly string[]).includes(rel)
        ) {
          return false;
        }
        return true;
      },
    );
    for (const rel of relPaths) {
      const srcPath = path.join(input.sourceDir, rel);
      const dstPath = path.join(input.shadowDir, rel);
      try {
        const st = fs.lstatSync(srcPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const limit = maxAllowedSyncFileBytes(rel);
        if (st.size > limit && !(input.engine === "claude" && rel === ".claude.json")) continue;
        const buf = fs.readFileSync(srcPath);
        const copiedToShadow = buf.length <= limit;
        if (copiedToShadow) {
          fs.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
          fs.writeFileSync(dstPath, buf, { mode: 0o600 });
          try {
            fs.chmodSync(dstPath, 0o600);
          } catch {
            // best-effort on Windows
          }
        }
        entries.set(rel, {
          relPath: rel,
          srcSha256: sha256Buf(buf),
          srcIdentityDigest:
            agyActive?.srcTokenPath === path.resolve(srcPath)
              ? agyAccountFingerprint(agyActive, buf)
              : computeIdentityFileDigest(input.engine, rel, buf),
          ...(rel === ".claude.json" && copiedToShadow
            ? {
                claudeBase: { version: fileVersion(st, buf), fields: claudeRuntimeFields(buf) },
              }
            : {}),
          srcMtimeMs: st.mtimeMs,
          existedAtStart: true,
          copiedToShadow,
        });
      } catch (err) {
        if (input.strictIdentityFiles && isIdentityCredentialFile(input.engine, rel)) {
          throw err;
        }
        // ignore unreadable optional auth file
      }
    }
  }
  return {
    ...(agyActive ? { agyActive } : {}),
    engine: input.engine,
    accountId,
    authEpoch,
    sourceDir: path.resolve(input.sourceDir),
    shadowDir: path.resolve(input.shadowDir),
    ...(claudeAuthMode ? { claudeAuthMode } : {}),
    entries,
  };
}

export interface CommitAuthSnapshotOptions {
  /** Optional abort signal checked INSIDE the per-account mutex before writing anything. */
  signal?: AbortSignal;
  /** When true, verifies ALL core credential files remain unchanged before writing ANY file (including config/cache). */
  requireAuthIdentityUnchanged?: boolean;
  /** When true (e.g. read-only limits probes), commit only actual credential files and skip volatile metadata files like `.claude.json`. */
  onlyIdentityCredentials?: boolean;
}

export interface CommitAuthSnapshotResult {
  updatedFiles: string[];
  updatedAuthFiles: string[];
  skippedConflicts: string[];
  /** Explicit I/O errors encountered when writing credential/auth files (never silently swallowed). */
  writeErrors: string[];
  aborted: boolean;
  authIdentityValid: boolean;
  /** Exact post-commit fingerprint computed from locked in-memory hashes when auth files were legitimately refreshed. */
  committedAuthFingerprint?: string;
}

/**
 * Atomically commits refreshed credential files from `shadowDir` back to `sourceDir`
 * using STRICT Compare-And-Swap (CAS) under the per-account mutex (Fixes P1-01, P1-R4-01, P1-R4-02):
 * - Aborts immediately INSIDE the lock if `signal.aborted`, `authEpoch` changed, or a login is active.
 * - Verifies ALL core credential files match their starting snapshot before writing any file (preventing
 *   non-credential config/cache updates from masking concurrent account switches).
 * - Whole-file replacements require the original SHA-256. Claude runtime deltas
 *   may also merge on a verified, same-account publication by another chat.
 * - For newly created files (absent at start): commits ONLY if source file STILL does not exist!
 * - NEVER relies on `mtime` heuristics (which can let an older session clobber a newer login).
 */
export async function commitUpdatedAuthSnapshot(
  snapshot: AuthSyncSnapshot | null | undefined,
  options?: CommitAuthSnapshotOptions,
): Promise<CommitAuthSnapshotResult> {
  if (!snapshot || !snapshot.sourceDir || !snapshot.shadowDir) {
    return {
      updatedFiles: [],
      updatedAuthFiles: [],
      skippedConflicts: [],
      writeErrors: [],
      aborted: false,
      authIdentityValid: true,
    };
  }
  return withAccountAuthLock(snapshot.engine, snapshot.accountId, () => {
    const updatedFiles: string[] = [];
    const updatedAuthFiles: string[] = [];
    const skippedConflicts: string[] = [];
    const writeErrors: string[] = [];
    if (options?.signal?.aborted) {
      return {
        updatedFiles,
        updatedAuthFiles,
        skippedConflicts: ["aborted"],
        writeErrors,
        aborted: true,
        authIdentityValid: false,
      };
    }
    if (
      getAccountAuthEpoch(snapshot.engine, snapshot.accountId) !== snapshot.authEpoch ||
      isAccountLoginActive(snapshot.engine, snapshot.accountId)
    ) {
      return {
        updatedFiles,
        updatedAuthFiles,
        skippedConflicts: ["auth_epoch_changed"],
        writeErrors,
        aborted: false,
        authIdentityValid: false,
      };
    }
    if (!fs.existsSync(snapshot.sourceDir) || !fs.existsSync(snapshot.shadowDir)) {
      return {
        updatedFiles,
        updatedAuthFiles,
        skippedConflicts,
        writeErrors,
        aborted: false,
        authIdentityValid: !options?.requireAuthIdentityUnchanged,
      };
    }

    const claudeIsSetupToken =
      snapshot.engine === "claude" &&
      (snapshot.claudeAuthMode === "setup-token" ||
        readClaudeSetupToken(snapshot.sourceDir) !== null);
    if (
      snapshot.engine === "claude" &&
      snapshot.claudeAuthMode !== undefined &&
      (snapshot.claudeAuthMode === "setup-token") !==
        (readClaudeSetupToken(snapshot.sourceDir) !== null)
    ) {
      return {
        updatedFiles,
        updatedAuthFiles,
        skippedConflicts: ["claude_auth_mode_changed"],
        writeErrors,
        aborted: false,
        authIdentityValid: false,
      };
    }

    // P1-R4-01: Verify ALL core identity credential files match their start-of-probe state BEFORE
    // committing ANY file (including models_cache.json / settings.json) so config updates can never
    // mask a concurrent account switch or leak old-account config into a new account!
    const lockedIdentityHashes = new Map<string, string>();
    const identityFilesToVerify: readonly string[] =
      snapshot.engine === "codex"
        ? CODEX_IDENTITY_FILES
        : snapshot.engine === "claude"
          ? CLAUDE_IDENTITY_FILES
          : [];
    if (
      (options?.requireAuthIdentityUnchanged || snapshot.engine === "claude") &&
      identityFilesToVerify.length > 0
    ) {
      for (const rel of identityFilesToVerify) {
        const initial = snapshot.entries.get(rel);
        const srcPath = path.join(snapshot.sourceDir, rel);
        let srcExists = false;
        let curSrcDigest = "";
        try {
          const curSt = fs.lstatSync(srcPath);
          if (curSt.isSymbolicLink() || !curSt.isFile()) {
            skippedConflicts.push(rel);
            continue;
          }
          srcExists = true;
          curSrcDigest = computeIdentityFileDigest(snapshot.engine, rel, fs.readFileSync(srcPath));
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            skippedConflicts.push(rel);
            continue;
          }
          srcExists = false;
        }
        const initialDigest = initial?.srcIdentityDigest ?? initial?.srcSha256;
        if (initial?.existedAtStart) {
          if (!srcExists || curSrcDigest !== initialDigest) {
            skippedConflicts.push(rel);
          } else {
            lockedIdentityHashes.set(rel, curSrcDigest);
          }
        } else if (srcExists) {
          skippedConflicts.push(rel);
        }
      }
      if (skippedConflicts.length > 0) {
        return {
          updatedFiles,
          updatedAuthFiles,
          skippedConflicts,
          writeErrors,
          aborted: false,
          authIdentityValid: false,
        };
      }
    }

    const active = snapshot.agyActive;
    const singleAgy =
      snapshot.engine === "agy" && (snapshot.agyCli || options?.onlyIdentityCredentials);
    const candidateRelPaths = new Set<string>();
    if (singleAgy) {
      const current = resolveActiveAgyCredential(snapshot.sourceDir);
      const initial = active && snapshot.entries.get(agyRelativePath(snapshot.sourceDir, active));
      if (
        !active ||
        !initial ||
        !current ||
        current.srcTokenPath !== active.srcTokenPath ||
        current.hasSourceUnifiedMarker !== active.hasSourceUnifiedMarker
      ) {
        return {
          updatedFiles,
          updatedAuthFiles,
          skippedConflicts: ["agy_active_changed"],
          writeErrors,
          aborted: false,
          authIdentityValid: false,
        };
      }
      const bytes = fs.readFileSync(current.srcTokenPath);
      if (sha256Buf(bytes) !== initial.srcSha256) {
        // A concurrent same-account refresh wins. Never overwrite it with the older shadow.
        const sameAccount = initial.srcIdentityDigest === agyAccountFingerprint(current, bytes);
        return {
          updatedFiles,
          updatedAuthFiles,
          skippedConflicts: sameAccount ? [] : [initial.relPath],
          writeErrors,
          aborted: false,
          authIdentityValid: sameAccount,
        };
      }
      candidateRelPaths.add(initial.relPath);
    } else {
      for (const rel of snapshot.entries.keys()) candidateRelPaths.add(rel);
      for (const rel of listAllowedAuthRelPaths(snapshot.engine, snapshot.shadowDir))
        candidateRelPaths.add(rel);
    }

    for (const rel of candidateRelPaths) {
      const initial = snapshot.entries.get(rel);
      if (initial && !initial.copiedToShadow) {
        if (
          !options?.onlyIdentityCredentials &&
          rel === ".claude.json" &&
          isRegularNonSymlinkFile(path.join(snapshot.shadowDir, rel))
        )
          skippedConflicts.push(rel);
        continue;
      }
      if (options?.onlyIdentityCredentials && !isIdentityCredentialFile(snapshot.engine, rel)) {
        continue;
      }
      // P1-03: In setup-token mode, NEVER write back standard OAuth credential files (prevents dual-credential state!)
      if (
        claudeIsSetupToken &&
        ((CLAUDE_OAUTH_CREDENTIAL_FILES as readonly string[]).includes(rel) ||
          rel === ".claude.json")
      ) {
        continue;
      }
      const shadowPath = path.join(snapshot.shadowDir, snapshot.agyCli ? path.basename(rel) : rel);
      const srcPath = path.join(snapshot.sourceDir, rel);
      const codexIdentity = snapshot.engine === "codex" && isIdentityCredentialFile("codex", rel);
      let shadowSt: fs.Stats;
      let shadowBuf: Buffer;
      try {
        shadowSt = fs.lstatSync(shadowPath);
        if (shadowSt.isSymbolicLink() || !shadowSt.isFile()) {
          if (codexIdentity || singleAgy) writeErrors.push("Invalid credential file");
          continue;
        }
        // Compare even tiny Codex files with the captured bytes before validating a changed document.
        const minBytes =
          isZeroByteMarkerFile(rel) || codexIdentity
            ? 0
            : singleAgy || rel === ".claude.json"
              ? 1
              : 16;
        if (shadowSt.size < minBytes || shadowSt.size > maxAllowedSyncFileBytes(rel)) {
          if (codexIdentity || singleAgy) writeErrors.push("Invalid credential size");
          continue;
        }
        shadowBuf = fs.readFileSync(shadowPath);
      } catch {
        if (codexIdentity || singleAgy) writeErrors.push("Cannot read credential");
        continue;
      }

      const shadowHash = sha256Buf(shadowBuf);
      if (initial && initial.srcSha256 === shadowHash) {
        continue; // unchanged in this session
      }

      if (snapshot.engine === "claude" && rel === ".claude.json") {
        try {
          const outcome = publishClaudeMetadata(
            srcPath,
            initial,
            shadowBuf,
            () =>
              !options?.signal?.aborted &&
              getAccountAuthEpoch("claude", snapshot.accountId) === snapshot.authEpoch &&
              readClaudeSetupToken(snapshot.sourceDir) === null &&
              CLAUDE_OAUTH_CREDENTIAL_FILES.every((name) => {
                const file = path.join(snapshot.sourceDir, name);
                const stat = fs.lstatSync(file, { throwIfNoEntry: false });
                const expected = lockedIdentityHashes.get(name);
                return stat
                  ? stat.isFile() && sha256Buf(fs.readFileSync(file)) === expected
                  : expected === undefined;
              }),
          );
          if (outcome === "updated") updatedFiles.push(rel);
          if (outcome === "conflict") skippedConflicts.push(rel);
        } catch (err) {
          writeErrors.push(rel + ": " + (err instanceof Error ? err.message : String(err)));
        }
        continue;
      }

      let srcExists = false;
      let curSrcHash = "";
      let version: string | undefined;
      try {
        const curSt = fs.lstatSync(srcPath);
        if (curSt.isSymbolicLink() || !curSt.isFile()) continue;
        srcExists = true;
        const bytes = fs.readFileSync(srcPath);
        curSrcHash = sha256Buf(bytes);
        if (snapshot.engine === "claude") version = fileVersion(curSt, bytes);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          // NEVER treat EACCES / EIO / EBUSY as "file does not exist"!
          skippedConflicts.push(rel);
          continue;
        }
        srcExists = false;
      }

      if (initial?.existedAtStart) {
        // Strict CAS: source file must still exist AND still match our starting snapshot hash
        if (!srcExists || curSrcHash !== initial.srcSha256) {
          skippedConflicts.push(rel);
          continue;
        }
      } else {
        // File did NOT exist when this session started: refuse to overwrite if admin/other session created it!
        if (srcExists) {
          skippedConflicts.push(rel);
          continue;
        }
      }

      if (srcExists && curSrcHash === shadowHash) {
        continue;
      }

      const agyToken =
        snapshot.engine === "agy" &&
        isIdentityCredentialFile("agy", rel) &&
        !isZeroByteMarkerFile(rel);
      if (isLikelyJsonAuthFile(rel) || agyToken) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(shadowBuf.toString("utf8")) as unknown;
        } catch {
          if (isIdentityCredentialFile(snapshot.engine, rel)) {
            writeErrors.push(`${rel}: malformed JSON`);
          }
          continue; // never commit malformed/truncated JSON
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          if (isIdentityCredentialFile(snapshot.engine, rel)) {
            writeErrors.push(`${rel}: non-object JSON`);
          }
          continue;
        }
        // P1-R2-01 + P1-R3-01: Validate engine-specific core credential completeness AND prevent degraded or
        // already-expired shadow credentials from overwriting healthy source credentials!
        let srcParsed: Record<string, unknown> | null = null;
        if (srcExists) {
          try {
            const sp = JSON.parse(fs.readFileSync(srcPath, "utf8")) as unknown;
            if (sp && typeof sp === "object" && !Array.isArray(sp)) {
              srcParsed = sp as Record<string, unknown>;
            }
          } catch {
            srcParsed = null;
          }
        }
        if (agyToken && !validAgyReplacement(srcParsed, parsed)) {
          writeErrors.push(`${rel}: invalid or incomplete Agy OAuth credential`);
          continue;
        }
        const nowMs = Date.now();

        if (snapshot.engine === "codex" && rel === "auth.json") {
          const rec = parsed as Record<string, unknown>;
          const tok =
            rec.tokens && typeof rec.tokens === "object" && !Array.isArray(rec.tokens)
              ? (rec.tokens as Record<string, unknown>)
              : null;
          const shAccess = typeof tok?.access_token === "string" ? tok.access_token.trim() : "";
          const shRefresh = typeof tok?.refresh_token === "string" ? tok.refresh_token.trim() : "";
          const shId = typeof tok?.id_token === "string" ? tok.id_token.trim() : "";
          const hasApiKey =
            typeof rec.OPENAI_API_KEY === "string" && rec.OPENAI_API_KEY.trim().length > 0;
          if (!shAccess && !shRefresh && !shId && !hasApiKey) {
            writeErrors.push(`${rel}: missing Codex token fields`);
            continue;
          }
          const srcTok =
            srcParsed?.tokens &&
            typeof srcParsed.tokens === "object" &&
            !Array.isArray(srcParsed.tokens)
              ? (srcParsed.tokens as Record<string, unknown>)
              : null;
          const srcAccess =
            typeof srcTok?.access_token === "string" ? srcTok.access_token.trim() : "";
          const srcRefresh =
            typeof srcTok?.refresh_token === "string" ? srcTok.refresh_token.trim() : "";
          if (srcAccess && !shAccess) {
            writeErrors.push(`${rel}: candidate dropped Codex access_token`);
            continue;
          }
          if (srcRefresh && !shRefresh) {
            writeErrors.push(`${rel}: candidate dropped Codex refresh_token`);
            continue;
          }
          const srcExp = parseJwtExpMs(srcAccess);
          const shExp = parseJwtExpMs(shAccess);
          if (srcExp !== null && srcExp > nowMs && shExp !== null && shExp <= nowMs) {
            writeErrors.push(`${rel}: refusing expired Codex candidate over healthy source`);
            continue;
          }
        } else if (
          snapshot.engine === "claude" &&
          (CLAUDE_OAUTH_CREDENTIAL_FILES as readonly string[]).includes(rel)
        ) {
          const extractClaudeOauth = (
            obj: Record<string, unknown> | null,
          ): Record<string, unknown> | null => {
            if (!obj) return null;
            return (
              (obj.claudeAiOauth &&
              typeof obj.claudeAiOauth === "object" &&
              !Array.isArray(obj.claudeAiOauth)
                ? (obj.claudeAiOauth as Record<string, unknown>)
                : null) ??
              (obj.oauth && typeof obj.oauth === "object" && !Array.isArray(obj.oauth)
                ? (obj.oauth as Record<string, unknown>)
                : null) ??
              obj
            );
          };
          const oauth = extractClaudeOauth(parsed as Record<string, unknown>);
          const shAccess =
            (typeof oauth?.accessToken === "string" ? oauth.accessToken.trim() : "") ||
            (typeof oauth?.access_token === "string" ? oauth.access_token.trim() : "");
          const shRefresh =
            (typeof oauth?.refreshToken === "string" ? oauth.refreshToken.trim() : "") ||
            (typeof oauth?.refresh_token === "string" ? oauth.refresh_token.trim() : "");
          if (!shAccess) {
            writeErrors.push(`${rel}: missing Claude OAuth accessToken`);
            continue;
          }
          const srcOauth = extractClaudeOauth(srcParsed);
          const srcRefresh =
            (typeof srcOauth?.refreshToken === "string" ? srcOauth.refreshToken.trim() : "") ||
            (typeof srcOauth?.refresh_token === "string" ? srcOauth.refresh_token.trim() : "");
          if (srcRefresh && !shRefresh) {
            writeErrors.push(`${rel}: candidate dropped Claude OAuth refreshToken`);
            continue;
          }
          const srcExp = parseExpiryMs(srcOauth?.expiresAt ?? srcOauth?.expires_at);
          const shExp = parseExpiryMs(oauth?.expiresAt ?? oauth?.expires_at);
          if (srcExp !== null && srcExp > nowMs && (shExp === null || shExp <= nowMs)) {
            writeErrors.push(
              `${rel}: refusing expired/missing-expiry Claude candidate over healthy source`,
            );
            continue;
          }
        }
      }

      // Write back into sourceDir:
      // - For brand-new files (`!existedAtStart`), stage full content into temp file first, then publish
      //   atomically WITHOUT overwriting (`linkSync`) so neither ENOSPC nor concurrent creation can corrupt target!
      // - For existing files (`existedAtStart`), use atomic temp-file + renameSync.
      try {
        fs.mkdirSync(path.dirname(srcPath), { recursive: true, mode: 0o700 });
        const tmpPath = `${srcPath}.sync.${crypto.randomBytes(6).toString("hex")}.tmp`;
        if (!initial?.existedAtStart) {
          let linked = false;
          try {
            fs.writeFileSync(tmpPath, shadowBuf, { mode: 0o600, flag: "wx", flush: true });
            try {
              fs.linkSync(tmpPath, srcPath);
              linked = true;
            } catch {
              // P2-01: Never fall back to unlinking or directly writing `srcPath` without ownership;
              // record conflict and clean up only our own temp file in finally!
              skippedConflicts.push(rel);
            }
            if (linked) {
              try {
                fs.chmodSync(srcPath, 0o600);
              } catch {
                // best-effort on Windows
              }
              updatedFiles.push(rel);
              snapshot.entries.set(rel, {
                relPath: rel,
                existedAtStart: true,
                srcSha256: shadowHash,
                srcIdentityDigest: computeIdentityFileDigest(snapshot.engine, rel, shadowBuf),
                srcMtimeMs:
                  fs.lstatSync(srcPath, { throwIfNoEntry: false })?.mtimeMs ?? shadowSt.mtimeMs,
                copiedToShadow: true,
              });
              if (isIdentityCredentialFile(snapshot.engine, rel)) {
                updatedAuthFiles.push(rel);
                lockedIdentityHashes.set(rel, shadowHash);
              }
            }
          } catch {
            skippedConflicts.push(rel);
          } finally {
            try {
              if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
            } catch {
              // ignore
            }
          }
          continue;
        }
        let renamed = false;
        try {
          fs.writeFileSync(tmpPath, shadowBuf, { mode: 0o600, flag: "wx", flush: true });
          if (version && currentVersion(srcPath) !== version) {
            skippedConflicts.push(rel);
            continue;
          }
          fs.renameSync(tmpPath, srcPath);
          renamed = true;
          try {
            fs.chmodSync(srcPath, 0o600);
          } catch {
            // best-effort on Windows
          }
          updatedFiles.push(rel);
          snapshot.entries.set(rel, {
            relPath: rel,
            existedAtStart: true,
            srcSha256: shadowHash,
            srcIdentityDigest: computeIdentityFileDigest(snapshot.engine, rel, shadowBuf),
            srcMtimeMs:
              fs.lstatSync(srcPath, { throwIfNoEntry: false })?.mtimeMs ?? shadowSt.mtimeMs,
            copiedToShadow: true,
          });
          if (isIdentityCredentialFile(snapshot.engine, rel)) {
            updatedAuthFiles.push(rel);
            lockedIdentityHashes.set(
              rel,
              active && singleAgy ? agyAccountFingerprint(active, shadowBuf) : shadowHash,
            );
          }
        } finally {
          if (!renamed) {
            try {
              if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
            } catch {
              // ignore
            }
          }
        }
      } catch (err) {
        writeErrors.push(`${rel}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const authIdentityValid = skippedConflicts.length === 0 && writeErrors.length === 0;
    const committedAuthFingerprint =
      authIdentityValid && updatedAuthFiles.length > 0
        ? singleAgy
          ? lockedIdentityHashes.get(updatedAuthFiles[0]!)
          : buildCommittedAuthFingerprint(snapshot.engine, lockedIdentityHashes)
        : undefined;
    return {
      updatedFiles,
      updatedAuthFiles,
      skippedConflicts,
      writeErrors,
      aborted: false,
      authIdentityValid,
      ...(committedAuthFingerprint ? { committedAuthFingerprint } : {}),
    };
  });
}

/**
 * Single source of truth for computing the project workspace key from client roots.
 * Used identically by Host pre-reservation AND all three Proxy sessions (Codex, Claude, Agy)
 * so Host `retainedWorkspaceDir` ALWAYS equals Proxy `persistentWorkspaceDir`!
 */
export function resolvePrimaryWorkspaceKey(
  roots: ReadonlyArray<{ id: string; clientDisplayPath?: string; displayName?: string }>,
): string {
  const primaryRoot = roots.find((r) => r.id === ".") ?? roots[0];
  return primaryRoot?.clientDisplayPath || primaryRoot?.displayName || ".";
}

/**
 * Resolves a safe, absolute, isolated working directory path (Fixes P2-07 relative `--data-dir` symlink bug!).
 * - Ephemeral sessions (privacy mode, probes, login) live strictly inside `sandboxBaseDir/work`
 * - Persistent sessions live inside Host's private `path.resolve(workspaceRootDir)/ws_<hash>/work`
 */
export function resolveSessionWorkspaceLayout(input: {
  sandboxBaseDir: string;
  workspaceRootDir?: string;
  persistNativeHistory: boolean;
  engine: AgentEngineKind;
  accountId: string;
  deviceId: string;
  workspaceKey: string;
  threadId: string;
  purpose?: SessionPurpose;
}): {
  persistent: boolean;
  workspaceBaseDir: string;
  workCwd: string;
} {
  const resolvedSandbox = path.resolve(input.sandboxBaseDir);
  const tid = input.threadId || "default";
  if (
    !input.persistNativeHistory ||
    !input.workspaceRootDir ||
    (input.purpose !== undefined && input.purpose !== "chat") ||
    tid.startsWith("probe_") ||
    tid.startsWith("login_")
  ) {
    return {
      persistent: false,
      workspaceBaseDir: resolvedSandbox,
      workCwd: path.join(resolvedSandbox, "work"),
    };
  }
  const workspaceBaseDir = computePersistentWorkspaceDir({
    workspaceRootDir: input.workspaceRootDir,
    engine: input.engine,
    accountId: input.accountId,
    deviceId: input.deviceId,
    workspaceKey: input.workspaceKey,
  });
  return {
    persistent: true,
    workspaceBaseDir,
    workCwd: path.join(workspaceBaseDir, "work"),
  };
}

export { buildPlatformWorkspaceGuidance } from "./workspacePrompt.ts";
