import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentEngineKind } from "../protocol/types.ts";

interface WorkspaceOwner {
  engine: string;
  accountId: string;
  deviceId: string;
  workspaceKey: string;
}
type WorkspaceScope = Pick<WorkspaceOwner, "accountId" | "deviceId"> & {
  engine: AgentEngineKind;
  workspaceRootDir: string;
};
const accountKey = (account: string) => account.trim().toLowerCase() || "default";

function isWindowsPath(key: string): boolean {
  return /^[a-z]:[\\/]/i.test(key) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(key);
}

/** Client paths travel to hosts with different path semantics. Preserve POSIX case. */
export function normalizeWorkspaceKey(raw: string): string {
  if (!isWindowsPath(raw)) return raw || ".";
  let normalized = path.win32.normalize(raw).toLowerCase();
  if (normalized.startsWith("\\\\?\\unc\\")) normalized = "\\\\" + normalized.slice(8);
  else if (/^\\\\\?\\[a-z]:\\/.test(normalized)) normalized = normalized.slice(4);
  const root = path.win32.parse(normalized).root;
  return normalized === root ? root : normalized.replace(/\\+$/, "");
}

function legacySpellings(raw: string) {
  const native = path.win32.normalize(raw);
  return new Set([raw, native, native.replace(/^[a-z]:/i, (drive) => drive.toUpperCase())]);
}

type OwnerScope = Pick<WorkspaceOwner, "engine" | "accountId" | "deviceId">;

function readOwnerKey(dir: string, scope: OwnerScope): string | undefined {
  const file = path.join(dir, ".owner.json");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 8192) return;
  let meta: Partial<WorkspaceOwner>;
  try {
    meta = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (
    meta?.engine === scope.engine &&
    meta.deviceId === scope.deviceId &&
    typeof meta.accountId === "string" &&
    accountKey(meta.accountId) === accountKey(scope.accountId) &&
    typeof meta.workspaceKey === "string"
  )
    return meta.workspaceKey;
}

/** The lease keeps the client spelling for display. Only the persistent
 * identity is folded. A prior release hashed the exact path in .owner.json. */
export function claudeBaselineKeys(
  owner: Pick<OwnerScope, "deviceId" | "accountId"> & {
    stableWorkspaceKey: string;
    retainedWorkspaceDir?: string | null;
  },
  session: string,
) {
  const raw = owner.stableWorkspaceKey;
  const canonical = normalizeWorkspaceKey(raw);
  const hash = (key: string) =>
    createHash("sha256")
      .update(JSON.stringify([owner.deviceId, key, owner.accountId, session]))
      .digest("hex");
  const variants = new Set<string>();
  if (isWindowsPath(raw)) {
    for (const spelling of legacySpellings(raw)) variants.add(spelling);
    if (owner.retainedWorkspaceDir) {
      const prior = readOwnerKey(owner.retainedWorkspaceDir, {
        deviceId: owner.deviceId,
        accountId: owner.accountId,
        engine: "claude",
      });
      if (prior && normalizeWorkspaceKey(prior) === canonical) variants.add(prior);
    }
  }
  variants.delete(canonical);
  return { key: hash(canonical), legacy: [...variants].map(hash) };
}

function directory(scope: WorkspaceScope, key: string): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([scope.engine, accountKey(scope.accountId), scope.deviceId, key]))
    .digest("hex")
    .slice(0, 20);
  return path.resolve(scope.workspaceRootDir, "ws_" + hash);
}

export function writeWorkspaceOwnerMetadata(workspaceBaseDir: string, owner: WorkspaceOwner): void {
  fs.mkdirSync(workspaceBaseDir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(
      path.join(workspaceBaseDir, ".owner.json"),
      JSON.stringify({
        engine: owner.engine,
        accountId: accountKey(owner.accountId),
        deviceId: owner.deviceId,
        workspaceKey: owner.workspaceKey,
      }),
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
  } catch (error) {
    // Preserve the original spelling on a directory created by an earlier release.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

// Call after the host has waited for any purge of this directory. An exact
// pre-metadata hit binds its spelling to this owner for subsequent case variants.
export function rememberLegacyWorkspace(
  resolvedDir: string,
  owner: WorkspaceOwner & { engine: AgentEngineKind },
): void {
  if (!isWindowsPath(owner.workspaceKey)) return;
  const canonical = directory(
    { ...owner, workspaceRootDir: path.dirname(resolvedDir) },
    normalizeWorkspaceKey(owner.workspaceKey),
  );
  if (resolvedDir === canonical || fs.existsSync(path.join(resolvedDir, ".owner.json"))) return;
  if (fs.lstatSync(resolvedDir, { throwIfNoEntry: false })?.isDirectory()) {
    writeWorkspaceOwnerMetadata(resolvedDir, owner);
  }
}

export function ownedWorkspaceDirectories(
  scope: WorkspaceScope,
): Array<{ dir: string; key: string }> {
  const root = path.resolve(scope.workspaceRootDir);
  if (!fs.existsSync(root)) return [];
  const result: Array<{ dir: string; key: string }> = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.startsWith("ws_")) continue;
    const dir = path.join(root, entry.name);
    const key = readOwnerKey(dir, scope);
    if (key !== undefined) result.push({ dir, key });
  }
  return result.sort((a, b) => a.dir.localeCompare(b.dir));
}

export function computePersistentWorkspaceDir(
  input: WorkspaceScope & { workspaceKey: string },
): string {
  const raw = input.workspaceKey || ".";
  const canonical = normalizeWorkspaceKey(raw);
  const primary = directory(input, canonical);
  if (!isWindowsPath(raw) || fs.lstatSync(primary, { throwIfNoEntry: false })?.isDirectory())
    return primary;

  // Before normalization, hashes included the exact client spelling. The owner
  // metadata recovers that spelling without guessing project names across accounts.
  const match = ownedWorkspaceDirectories(input).find(
    (entry) => normalizeWorkspaceKey(entry.key) === canonical,
  );
  if (match) return match.dir;
  for (const spelling of legacySpellings(raw)) {
    const legacy = directory(input, spelling);
    const stat = fs.lstatSync(legacy, { throwIfNoEntry: false });
    if (
      !stat?.isDirectory() ||
      stat.isSymbolicLink() ||
      fs.existsSync(path.join(legacy, ".owner.json"))
    )
      continue;
    return legacy;
  }
  return primary;
}
