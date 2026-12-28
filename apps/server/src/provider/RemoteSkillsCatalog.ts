// oxlint-disable effecttsgo/node-builtin-import -- Synchronous local skill & CLI config discovery helper.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { RemoteLocalMcpServerConfig, ServerProviderSkill } from "@t3tools/contracts";
import { discoverLocalSkillsForEngine } from "@t3tools/remote-workspace/client";

import { normalizeRemoteWorkspaceWsUrl } from "../remote/remoteWorkspaceConfig.ts";

export interface RemoteSharedSkillMeta {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly engines: ReadonlyArray<"codex" | "claude" | "agy">;
  readonly updatedAt: string;
}

export interface RemoteSharedMcpMeta {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly url: string;
  readonly engines: ReadonlyArray<"codex" | "claude" | "agy">;
  readonly updatedAt: string;
}

export interface RemoteSharedCatalogResult {
  readonly hostId: string;
  readonly hostName: string;
  readonly allowLocalMcpBridge: boolean;
  readonly skills: ReadonlyArray<RemoteSharedSkillMeta>;
  readonly mcps: ReadonlyArray<RemoteSharedMcpMeta>;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const MAX_SKILL_FRONTMATTER_BYTES = 16 * 1024;
const MAX_SKILLS_PER_SCAN = 200;

function parseSimpleFrontmatter(raw: string): { name?: string; description?: string } {
  const m = FRONTMATTER_RE.exec(raw);
  if (!m) return {};
  const body = m[1] ?? "";
  let name: string | undefined;
  let description: string | undefined;
  for (const line of body.split(/\r?\n/)) {
    const kv = /^\s*(name|description)\s*:\s*(.+?)\s*$/i.exec(line);
    if (!kv) continue;
    let val = kv[2]!.trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim();
    }
    if (!val) continue;
    if (kv[1]!.toLowerCase() === "name" && !name) name = val;
    if (kv[1]!.toLowerCase() === "description" && !description) description = val;
  }
  return { ...(name ? { name } : {}), ...(description ? { description } : {}) };
}

function scanSkillRoot(
  rootDir: string,
  scope: "project" | "user",
  seenNames: Set<string>,
  out: ServerProviderSkill[],
): void {
  if (!rootDir || !NodeFS.existsSync(rootDir)) return;
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (out.length >= MAX_SKILLS_PER_SCAN) break;
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    const skillDir = NodePath.join(rootDir, ent.name);
    const skillFile = NodePath.join(skillDir, "SKILL.md");
    try {
      if (!NodeFS.existsSync(skillFile)) continue;
      const st = NodeFS.statSync(skillFile);
      if (!st.isFile()) continue;
      const fd = NodeFS.openSync(skillFile, "r");
      let head = "";
      try {
        const buf = Buffer.alloc(Math.min(st.size, MAX_SKILL_FRONTMATTER_BYTES));
        const n = NodeFS.readSync(fd, buf, 0, buf.length, 0);
        head = buf.subarray(0, n).toString("utf8");
      } finally {
        NodeFS.closeSync(fd);
      }
      const fm = parseSimpleFrontmatter(head);
      const name = (fm.name || ent.name).trim();
      if (!name) continue;
      const dedupKey = `${scope}:${name.toLowerCase()}`;
      if (seenNames.has(dedupKey) || seenNames.has(`any:${name.toLowerCase()}`)) continue;
      seenNames.add(dedupKey);
      seenNames.add(`any:${name.toLowerCase()}`);
      out.push({
        name,
        ...(fm.description ? { description: fm.description } : {}),
        path: skillFile,
        scope,
        enabled: true,
        displayName: name,
      });
    } catch {
      // ignore unreadable skill folder
    }
  }
}

/**
 * Discovers local Codex skills on the user's computer WITHOUT spawning a local `codex` binary:
 * scans project `<cwd>/.agents/skills`, `<cwd>/.codex/skills` (walking up to Git root) and
 * user-level `~/.agents/skills`, `~/.codex/skills` (or custom `homePath/skills`).
 */
export function discoverLocalCodexSkills(cwd?: string, homePath?: string): ServerProviderSkill[] {
  const out: ServerProviderSkill[] = [];
  const seen = new Set<string>();

  if (cwd && cwd.trim()) {
    const resolvedCwd = NodePath.resolve(cwd);
    const projectDirs: string[] = [];
    let cur = resolvedCwd;
    for (let depth = 0; depth < 6; depth += 1) {
      projectDirs.push(cur);
      if (NodeFS.existsSync(NodePath.join(cur, ".git"))) break;
      const parent = NodePath.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    for (const dir of projectDirs) {
      scanSkillRoot(NodePath.join(dir, ".agents", "skills"), "project", seen, out);
      scanSkillRoot(NodePath.join(dir, ".codex", "skills"), "project", seen, out);
    }
  }

  const userHome = NodeOS.homedir();
  const userRoots = [
    NodePath.join(userHome, ".agents", "skills"),
    NodePath.join(userHome, ".codex", "skills"),
    ...(homePath?.trim() ? [NodePath.join(homePath.trim(), "skills")] : []),
  ];
  for (const r of userRoots) {
    scanSkillRoot(r, "user", seen, out);
  }

  return out;
}

function deriveHttpBase(wsOrHttpUrl: string): string {
  const ws = normalizeRemoteWorkspaceWsUrl(wsOrHttpUrl);
  const parsed = new URL(ws);
  parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
  parsed.pathname = parsed.pathname.replace(/\/ws\/?$/, "") || "/";
  return parsed.toString().replace(/\/+$/, "");
}

const sharedCatalogCache = new Map<
  string,
  { expiresAtMs: number; value: RemoteSharedCatalogResult }
>();

export async function fetchRemoteSharedCatalogForTarget(input: {
  readonly serverUrl: string;
  readonly accessKey: string;
  readonly clientId?: string;
  readonly engine?: "codex" | "claude" | "agy";
  readonly bypassCache?: boolean;
}): Promise<RemoteSharedCatalogResult> {
  const keyDigest = NodeCrypto.createHash("sha256").update(input.accessKey, "utf8").digest("hex");
  const cacheKey = `${input.serverUrl}::${keyDigest}::${input.clientId ?? ""}::${input.engine ?? "all"}`;
  const now = performance.now();
  if (!input.bypassCache) {
    const cached = sharedCatalogCache.get(cacheKey);
    if (cached && cached.expiresAtMs > now) return cached.value;
  }

  const base = deriveHttpBase(input.serverUrl);
  const suffix = input.engine ? `?engine=${encodeURIComponent(input.engine)}` : "";
  const headers: Record<string, string> = {
    Authorization: `Bearer ${input.accessKey}`,
  };
  if (input.clientId) headers["X-T3RW-Client-Id"] = input.clientId;

  // oxlint-disable-next-line effecttsgo/global-fetch -- The Host's Promise catalog API lacks a timeout signal. Bound discovery independently of the driver.
  const resp = await fetch(`${base}/api/sync/shared-catalog${suffix}`, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(4_500),
  });
  const data = (await resp.json()) as {
    ok?: boolean;
    hostId?: string;
    hostName?: string;
    allowLocalMcpBridge?: boolean;
    skills?: RemoteSharedSkillMeta[];
    mcps?: RemoteSharedMcpMeta[];
    error?: string;
  };
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  const result: RemoteSharedCatalogResult = {
    hostId: data.hostId ?? "",
    hostName: data.hostName ?? "",
    allowLocalMcpBridge: data.allowLocalMcpBridge !== false,
    skills: Array.isArray(data.skills) ? data.skills : [],
    mcps: Array.isArray(data.mcps) ? data.mcps : [],
  };
  if (sharedCatalogCache.size >= 64) {
    sharedCatalogCache.clear();
  }
  sharedCatalogCache.set(cacheKey, { expiresAtMs: now + 20_000, value: result });
  return result;
}

export function mapSharedSkillsToProviderSkills(
  shared: ReadonlyArray<RemoteSharedSkillMeta>,
): ServerProviderSkill[] {
  return shared.map((s) => ({
    name: s.slug,
    displayName: `${s.name} [Team]`,
    ...(s.description ? { description: s.description } : {}),
    path: `/remote-shared/skills/${s.slug}/SKILL.md`,
    scope: "system",
    enabled: true,
  }));
}

/**
 * Unified engine-scoped local skill discovery shared by BOTH remote Drivers (UI picker) and
 * remote Adapters (session sync), ensuring 100% consistency for `remoteSyncLocalSkills`,
 * `remoteLocalSkillsPath`, custom home override, directory priority, limits, and slug identity.
 */
export function discoverRemoteLocalSkillsForProvider(
  engine: "codex" | "claude" | "agy",
  opts: {
    readonly cwd?: string;
    readonly syncLocalSkills?: boolean;
    readonly customHome?: string;
    readonly customSkillsDir?: string;
  },
): ServerProviderSkill[] {
  if (opts.syncLocalSkills === false) {
    return [];
  }
  const discovered = discoverLocalSkillsForEngine(engine, {
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.customHome ? { customHome: opts.customHome } : {}),
    ...(opts.customSkillsDir ? { customSkillsDir: opts.customSkillsDir } : {}),
  });
  return discovered.map((s) => ({
    name: s.slug,
    displayName: s.name || s.slug,
    ...(s.description ? { description: s.description } : {}),
    path: s.clientDir ? NodePath.join(s.clientDir, "SKILL.md") : s.slug,
    scope: s.scope ?? ("user" as const),
    enabled: true,
  }));
}

export function mergeLocalAndSharedSkills(
  localSkills: ReadonlyArray<ServerProviderSkill>,
  sharedSkills: ReadonlyArray<ServerProviderSkill>,
): ServerProviderSkill[] {
  const out: ServerProviderSkill[] = [];
  const seen = new Set<string>();
  for (const s of localSkills) {
    const k = s.name.trim().toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  for (const s of sharedSkills) {
    const k = s.name.trim().toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

function sanitizeMcpSlug(raw: string): string {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 31);
  return s && /^[a-z0-9]/.test(s) ? s : "";
}

/**
 * Best-effort read-only discovery of local user MCP definitions from `~/.claude.json`,
 * `~/.gemini/settings.json`, and `~/.codex/config.toml` so users can one-click import them
 * into T3 Settings (credentials stay strictly on this computer).
 */
export function discoverLocalCliMcpConfigs(): RemoteLocalMcpServerConfig[] {
  const home = NodeOS.homedir();
  const discovered: RemoteLocalMcpServerConfig[] = [];
  const seenSlugs = new Set<string>();

  const pushEntry = (
    rawName: string,
    spec: Record<string, unknown>,
    defaultEngines: Array<"codex" | "claudeAgent" | "antigravity">,
  ) => {
    const slug = sanitizeMcpSlug(rawName);
    if (!slug || seenSlugs.has(slug) || slug === "workspace" || slug === "t3-code") return;
    const url = typeof spec.url === "string" ? spec.url.trim() : "";
    const command = typeof spec.command === "string" ? spec.command.trim() : "";
    if (url && /^https?:\/\//i.test(url)) {
      const headers: Record<string, string> = {};
      const rawH = spec.headers ?? spec.http_headers;
      if (rawH && typeof rawH === "object" && !Array.isArray(rawH)) {
        for (const [k, v] of Object.entries(rawH as Record<string, unknown>)) {
          if (typeof v === "string") headers[k] = v;
        }
      }
      seenSlugs.add(slug);
      discovered.push({
        id: `import_${slug}`,
        slug,
        name: rawName.trim() || slug,
        enabled: true,
        transport: "http",
        engines: defaultEngines,
        url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      });
      return;
    }
    if (command) {
      const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
      const env: Record<string, string> = {};
      if (spec.env && typeof spec.env === "object" && !Array.isArray(spec.env)) {
        for (const [k, v] of Object.entries(spec.env as Record<string, unknown>)) {
          if (typeof v === "string") env[k] = v;
        }
      }
      seenSlugs.add(slug);
      discovered.push({
        id: `import_${slug}`,
        slug,
        name: rawName.trim() || slug,
        enabled: true,
        transport: "stdio",
        engines: defaultEngines,
        command,
        ...(args.length > 0 ? { args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(typeof spec.cwd === "string" && spec.cwd.trim() ? { cwd: spec.cwd.trim() } : {}),
      });
    }
  };

  // 1. ~/.claude.json -> mcpServers
  for (const p of [
    NodePath.join(home, ".claude.json"),
    NodePath.join(home, ".claude", "settings.json"),
    NodePath.join(home, ".gemini", "settings.json"),
    NodePath.join(home, ".gemini", "antigravity", "mcp_config.json"),
  ]) {
    try {
      if (!NodeFS.existsSync(p)) continue;
      const parsed = JSON.parse(NodeFS.readFileSync(p, "utf8")) as Record<string, unknown>;
      const servers = parsed?.mcpServers;
      if (servers && typeof servers === "object" && !Array.isArray(servers)) {
        for (const [name, val] of Object.entries(servers as Record<string, unknown>)) {
          if (val && typeof val === "object" && !Array.isArray(val)) {
            pushEntry(name, val as Record<string, unknown>, [
              "codex",
              "claudeAgent",
              "antigravity",
            ]);
          }
        }
      }
    } catch {
      // ignore malformed local config
    }
  }

  // 2. ~/.codex/config.toml -> [mcp_servers.<name>]
  const codexTomlPath = NodePath.join(home, ".codex", "config.toml");
  try {
    if (NodeFS.existsSync(codexTomlPath)) {
      const raw = NodeFS.readFileSync(codexTomlPath, "utf8");
      let currentName = "";
      let currentSub = "";
      const map = new Map<string, Record<string, unknown>>();
      for (const line of raw.split(/\r?\n/)) {
        const sec = /^\s*\[([^\]]+)\]\s*$/.exec(line);
        if (sec) {
          const hdr = sec[1]!.trim();
          const m = /^mcp_servers\.([a-zA-Z0-9_-]+)(?:\.(env|http_headers))?$/.exec(hdr);
          if (m) {
            currentName = m[1]!;
            currentSub = m[2] ?? "";
            if (!map.has(currentName)) map.set(currentName, {});
          } else {
            currentName = "";
            currentSub = "";
          }
          continue;
        }
        if (!currentName) continue;
        const kv = /^\s*("?[a-zA-Z0-9_.-]+"?)\s*=\s*(.+?)\s*$/.exec(line);
        if (!kv) continue;
        const k = kv[1]!.replace(/^"|"$/g, "");
        let v: unknown = kv[2]!.trim();
        try {
          v = JSON.parse(String(v));
        } catch {
          v = String(v).replace(/^['"]|['"]$/g, "");
        }
        const entry = map.get(currentName)!;
        if (currentSub === "env" || currentSub === "http_headers") {
          const subObj = (entry[currentSub] as Record<string, string>) ?? {};
          subObj[k] = String(v);
          entry[currentSub] = subObj;
        } else {
          entry[k] = v;
        }
      }
      for (const [name, spec] of map.entries()) {
        pushEntry(name, spec, ["codex", "claudeAgent", "antigravity"]);
      }
    }
  } catch {
    // ignore unreadable config.toml
  }

  return discovered;
}
