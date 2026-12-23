import * as fs from "node:fs";
import * as path from "node:path";
import type { SharedSkillRecord } from "./adminStore.ts";
import {
  isAllowedMcpBridgeRouteId,
  isLocalCustomMcpRouteId,
  MAX_LOCAL_MCP_ROUTES_PER_LEASE,
} from "../protocol/types.ts";

/**
 * Ensures a Shared Skill markdown body has canonical YAML frontmatter whose `name` always matches
 * the catalog `slug` and includes `description`, preventing directory/frontmatter identity drift (P2-12).
 */
export function formatSharedSkillMarkdown(skill: SharedSkillRecord): string {
  const raw = skill.content.replace(/\r\n/g, "\n");
  const safeName = JSON.stringify(skill.slug);
  const safeDesc = JSON.stringify(skill.description || skill.name);
  const fmMatch = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
  if (fmMatch) {
    const body = raw.slice(fmMatch[0].length).replace(/^\n+/, "");
    // Strip existing name/description keys from user frontmatter and prepend canonical ones
    const keptLines = (fmMatch[1] ?? "")
      .split("\n")
      .filter((l) => !/^\s*(name|description)\s*:/i.test(l) && l.trim().length > 0);
    const fmLines = [`name: ${safeName}`, `description: ${safeDesc}`, ...keptLines];
    return `---\n${fmLines.join("\n")}\n---\n\n${body.trimEnd()}\n`;
  }
  return `---\nname: ${safeName}\ndescription: ${safeDesc}\n---\n\n${raw.trimEnd()}\n`;
}

/**
 * Materializes team-shared skills into one or more isolated sandbox/workspace directories
 * (0700 dirs, 0600 files), deterministically sorted by slug, and ALWAYS prunes stale/disabled/deleted
 * skill folders so persistent workspaces never retain revoked skills (even when `skills` is empty!).
 */
export function materializeSharedSkills(
  skills: ReadonlyArray<SharedSkillRecord> | undefined,
  targetRoots: ReadonlyArray<string>,
): void {
  const activeSkills = (skills ?? [])
    .filter((s) => s.enabled && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(s.slug))
    .slice()
    .sort((a, b) => a.slug.localeCompare(b.slug));
  const activeSlugs = new Set(activeSkills.map((s) => s.slug));

  for (const root of targetRoots) {
    if (activeSkills.length === 0) {
      // Prune all previously materialized managed skill subdirectories when no shared skills are active
      if (fs.existsSync(root)) {
        try {
          for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
            fs.rmSync(path.join(root, ent.name), { recursive: true, force: true });
          }
        } catch {
          // best-effort cleanup
        }
      }
      continue;
    }

    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    try {
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (!activeSlugs.has(ent.name)) {
          fs.rmSync(path.join(root, ent.name), { recursive: true, force: true });
        }
      }
    } catch {
      // best-effort prune of stale skills
    }

    for (const skill of activeSkills) {
      const skillDir = path.join(root, skill.slug);
      fs.mkdirSync(skillDir, { recursive: true, mode: 0o700 });
      const filePath = path.join(skillDir, "SKILL.md");
      const content = formatSharedSkillMarkdown(skill);
      const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
      fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
    }
  }
}

/**
 * Sanitizes client-requested MCP reverse-tunnel route IDs against protocol rules and admin policy.
 * Always keeps built-in `t3-code` / `t3-code-direct`, caps custom `local-*` routes at
 * MAX_LOCAL_MCP_ROUTES_PER_LEASE, and sorts deterministically to stabilize Prompt Cache prefixes.
 */
export function sanitizeAllowedMcpBridgeRoutes(
  requested: ReadonlyArray<string> | undefined,
  allowLocalCustom: boolean,
): string[] {
  if (!requested || requested.length === 0) return [];
  const builtins: string[] = [];
  const locals: string[] = [];
  const seen = new Set<string>();
  for (const raw of requested) {
    if (typeof raw !== "string") continue;
    const routeId = raw.trim();
    if (!isAllowedMcpBridgeRouteId(routeId) || seen.has(routeId)) continue;
    if (isLocalCustomMcpRouteId(routeId)) {
      if (!allowLocalCustom) continue;
      seen.add(routeId);
      locals.push(routeId);
    } else {
      seen.add(routeId);
      builtins.push(routeId);
    }
  }
  builtins.sort();
  locals.sort();
  return [...builtins, ...locals.slice(0, MAX_LOCAL_MCP_ROUTES_PER_LEASE)];
}
