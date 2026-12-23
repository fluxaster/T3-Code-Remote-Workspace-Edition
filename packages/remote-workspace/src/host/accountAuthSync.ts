import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentEngineKind, SessionPurpose } from "../protocol/types.ts";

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
const authEpochListeners = new Set<(engine: AgentEngineKind, accountId: string, epoch: number) => void>();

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
    return await fn();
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
  readonly srcMtimeMs: number;
  readonly existedAtStart: boolean;
}

export interface AuthSyncSnapshot {
  readonly engine: AgentEngineKind;
  readonly accountId: string;
  readonly authEpoch: number;
  readonly sourceDir: string;
  readonly shadowDir: string;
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

const CODEX_IDENTITY_FILES = ["auth.json"] as const;
const CLAUDE_IDENTITY_FILES = [".credentials.json", "credentials.json", ".claude.json"] as const;

function isIdentityCredentialFile(engine: AgentEngineKind, relPath: string): boolean {
  if (engine === "codex") return relPath === "auth.json";
  if (engine === "claude") {
    return (CLAUDE_IDENTITY_FILES as readonly string[]).includes(relPath);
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

function isZeroByteMarkerFile(relPath: string): boolean {
  return path.basename(relPath).toLowerCase() === "antigravity-oauth-token-unified-session";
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

function listAllowedAuthRelPaths(engine: AgentEngineKind, rootDir: string): string[] {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  if (engine === "codex") {
    return CODEX_AUTH_FILES.filter((f) => {
      const p = path.join(rootDir, f);
      try {
        const st = fs.lstatSync(p);
        return !st.isSymbolicLink() && st.isFile();
      } catch {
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
      } catch {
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
}): AuthSyncSnapshot {
  const accountId = (input.accountId || "default").trim().toLowerCase();
  const authEpoch = getAccountAuthEpoch(input.engine, accountId);
  const entries = new Map<string, AuthFileSnapshotEntry>();
  if (input.sourceDir && fs.existsSync(input.sourceDir)) {
    const relPaths = listAllowedAuthRelPaths(input.engine, input.sourceDir);
    for (const rel of relPaths) {
      const srcPath = path.join(input.sourceDir, rel);
      const dstPath = path.join(input.shadowDir, rel);
      try {
        const st = fs.lstatSync(srcPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > maxAllowedSyncFileBytes(rel)) continue;
        const buf = fs.readFileSync(srcPath);
        fs.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(dstPath, buf, { mode: 0o600 });
        try {
          fs.chmodSync(dstPath, 0o600);
        } catch {
          // best-effort on Windows
        }
        entries.set(rel, {
          relPath: rel,
          srcSha256: sha256Buf(buf),
          srcMtimeMs: st.mtimeMs,
          existedAtStart: true,
        });
      } catch {
        // ignore unreadable optional auth file
      }
    }
  }
  return {
    engine: input.engine,
    accountId,
    authEpoch,
    sourceDir: path.resolve(input.sourceDir),
    shadowDir: path.resolve(input.shadowDir),
    entries,
  };
}

export interface CommitAuthSnapshotOptions {
  /** Optional abort signal checked INSIDE the per-account mutex before writing anything. */
  signal?: AbortSignal;
  /** When true, verifies ALL core credential files remain unchanged before writing ANY file (including config/cache). */
  requireAuthIdentityUnchanged?: boolean;
}

export interface CommitAuthSnapshotResult {
  updatedFiles: string[];
  updatedAuthFiles: string[];
  skippedConflicts: string[];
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
 * - For files that existed at start: commits ONLY if source file still exists AND its SHA-256 still matches `srcSha256`.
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
      aborted: false,
      authIdentityValid: true,
    };
  }
  return withAccountAuthLock(snapshot.engine, snapshot.accountId, () => {
    const updatedFiles: string[] = [];
    const updatedAuthFiles: string[] = [];
    const skippedConflicts: string[] = [];
    if (options?.signal?.aborted) {
      return {
        updatedFiles,
        updatedAuthFiles,
        skippedConflicts: ["aborted"],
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
        aborted: false,
        authIdentityValid: false,
      };
    }
    if (!fs.existsSync(snapshot.sourceDir) || !fs.existsSync(snapshot.shadowDir)) {
      return {
        updatedFiles,
        updatedAuthFiles,
        skippedConflicts,
        aborted: false,
        authIdentityValid: !options?.requireAuthIdentityUnchanged,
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
    if (options?.requireAuthIdentityUnchanged && identityFilesToVerify.length > 0) {
      for (const rel of identityFilesToVerify) {
        const initial = snapshot.entries.get(rel);
        const srcPath = path.join(snapshot.sourceDir, rel);
        let srcExists = false;
        let curSrcHash = "";
        try {
          const curSt = fs.lstatSync(srcPath);
          if (curSt.isSymbolicLink() || !curSt.isFile()) {
            skippedConflicts.push(rel);
            continue;
          }
          srcExists = true;
          curSrcHash = sha256Buf(fs.readFileSync(srcPath));
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            skippedConflicts.push(rel);
            continue;
          }
          srcExists = false;
        }
        if (initial?.existedAtStart) {
          if (!srcExists || curSrcHash !== initial.srcSha256) {
            skippedConflicts.push(rel);
          } else {
            lockedIdentityHashes.set(rel, curSrcHash);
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
          aborted: false,
          authIdentityValid: false,
        };
      }
    }

    const candidateRelPaths = new Set<string>(snapshot.entries.keys());
    for (const rel of listAllowedAuthRelPaths(snapshot.engine, snapshot.shadowDir)) {
      candidateRelPaths.add(rel);
    }

    for (const rel of candidateRelPaths) {
      const shadowPath = path.join(snapshot.shadowDir, rel);
      const srcPath = path.join(snapshot.sourceDir, rel);
      let shadowSt: fs.Stats;
      let shadowBuf: Buffer;
      try {
        shadowSt = fs.lstatSync(shadowPath);
        if (shadowSt.isSymbolicLink() || !shadowSt.isFile()) continue;
        const minBytes = isZeroByteMarkerFile(rel) ? 0 : 16;
        if (shadowSt.size < minBytes || shadowSt.size > maxAllowedSyncFileBytes(rel)) continue;
        shadowBuf = fs.readFileSync(shadowPath);
      } catch {
        continue;
      }

      const shadowHash = sha256Buf(shadowBuf);
      const initial = snapshot.entries.get(rel);
      if (initial && initial.srcSha256 === shadowHash) {
        continue; // unchanged in this session
      }

      if (isLikelyJsonAuthFile(rel)) {
        try {
          const parsed = JSON.parse(shadowBuf.toString("utf8")) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        } catch {
          continue; // never commit malformed/truncated JSON
        }
      }

      let srcExists = false;
      let curSrcHash = "";
      try {
        const curSt = fs.lstatSync(srcPath);
        if (curSt.isSymbolicLink() || !curSt.isFile()) continue;
        srcExists = true;
        curSrcHash = sha256Buf(fs.readFileSync(srcPath));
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
            fs.writeFileSync(tmpPath, shadowBuf, { mode: 0o600, flag: "wx" });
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
          fs.writeFileSync(tmpPath, shadowBuf, { mode: 0o600, flag: "wx" });
          fs.renameSync(tmpPath, srcPath);
          renamed = true;
          try {
            fs.chmodSync(srcPath, 0o600);
          } catch {
            // best-effort on Windows
          }
          updatedFiles.push(rel);
          if (isIdentityCredentialFile(snapshot.engine, rel)) {
            updatedAuthFiles.push(rel);
            lockedIdentityHashes.set(rel, shadowHash);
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
      } catch {
        // non-fatal best-effort write-back
      }
    }
    const authIdentityValid = skippedConflicts.length === 0;
    const committedAuthFingerprint =
      authIdentityValid && updatedAuthFiles.length > 0
        ? buildCommittedAuthFingerprint(snapshot.engine, lockedIdentityHashes)
        : undefined;
    return {
      updatedFiles,
      updatedAuthFiles,
      skippedConflicts,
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
 * Single source of truth for computing the persistent workspace base directory
 * for `(engine, accountId, deviceId, workspaceKey)`. Shared by session creation
 * AND remote Claude history lookup so legacy workspaces always resolve identically!
 */
export function computePersistentWorkspaceDir(input: {
  workspaceRootDir: string;
  engine: AgentEngineKind;
  accountId: string;
  deviceId: string;
  workspaceKey: string;
}): string {
  const resolvedRoot = path.resolve(input.workspaceRootDir);
  const stableHash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        input.engine,
        (input.accountId || "default").trim().toLowerCase(),
        input.deviceId,
        input.workspaceKey || ".",
      ]),
    )
    .digest("hex")
    .slice(0, 20);
  return path.join(resolvedRoot, `ws_${stableHash}`);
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

/**
 * Formats platform-appropriate path guidance for Remote Workspace system instructions,
 * keeping dynamic policy checks delegated to `workspace_info`.
 */
export function buildPlatformWorkspaceGuidance(input: {
  platform: string;
  arch: string;
  defaultShell: string;
  shells: ReadonlyArray<string>;
  primaryPath: string;
  runtimeMode: string;
  filesystemScope?: string;
}): { envLine: string; pathGuidance: string } {
  const examplePaths =
    input.platform === "win32"
      ? "C:\\... or D:\\..."
      : input.platform === "darwin"
        ? "/Users/..."
        : "/home/... or /opt/...";
  const scope = input.filesystemScope ?? "follow-runtime-mode";
  const pathGuidance =
    scope === "workspace-only"
      ? `Filesystem access is currently restricted to ${input.primaryPath} (check \`workspace_info\` if settings change at runtime).`
      : input.runtimeMode === "full-access"
        ? `Use relative paths inside ${input.primaryPath}, or native ${input.platform} absolute paths (e.g. ${examplePaths}) with workspace_* tools. Call \`workspace_info\` if access scope changes during the session.`
        : `Use relative paths inside ${input.primaryPath}; native absolute paths outside ${input.primaryPath} will prompt for local approval (call \`workspace_info\` to confirm live scope/mode).`;
  const envLine = `Workspace environment: OS=${input.platform}/${input.arch}, defaultShell=${input.defaultShell}, availableShells=[${input.shells.join(", ")}], projectDir=${input.primaryPath}.`;
  return { envLine, pathGuidance };
}
