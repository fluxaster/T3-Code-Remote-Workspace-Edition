import * as fs from "node:fs";
import * as path from "node:path";
import type { SharedSkillRecord } from "./adminStore.ts";
import {
  MAX_LOCAL_HOOKS_PER_LEASE,
  MAX_LOCAL_SKILL_BYTES,
  MAX_LOCAL_SKILLS_PER_LEASE,
  MAX_LOCAL_SKILLS_TOTAL_BYTES,
  type LocalHookDescriptor,
  type LocalSkillPayload,
  type RemoteHookEventName,
  type WorkspaceRootDescriptor,
} from "../protocol/types.ts";
import { formatSharedSkillMarkdown } from "./sharedCatalogMaterializer.ts";
import { POST_COMPACT_REHYDRATE_HOOK_ID } from "./postCompactRehydrate.ts";

const SAFE_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SAFE_HOOK_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;
const ALLOWED_HOOK_EVENTS = new Set<RemoteHookEventName>([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "SubagentStart",
  "Stop",
]);

export function sanitizeLocalSkills(
  rawSkills: ReadonlyArray<LocalSkillPayload> | undefined,
): LocalSkillPayload[] {
  if (!Array.isArray(rawSkills) || rawSkills.length === 0) return [];
  const out: LocalSkillPayload[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const item of rawSkills) {
    if (out.length >= MAX_LOCAL_SKILLS_PER_LEASE) break;
    if (!item || typeof item !== "object") continue;
    const slug = typeof item.slug === "string" ? item.slug.trim() : "";
    if (!slug || slug === "." || slug === ".." || !SAFE_SKILL_SLUG_RE.test(slug)) continue;
    const slugKey = slug.toLowerCase();
    if (seen.has(slugKey)) continue;
    const content = typeof item.content === "string" ? item.content : "";
    if (!content.trim()) continue;
    const contentBytes = Buffer.byteLength(content, "utf8");
    if (contentBytes > MAX_LOCAL_SKILL_BYTES) continue;
    if (totalBytes + contentBytes > MAX_LOCAL_SKILLS_TOTAL_BYTES) break;

    const name =
      typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 128) : slug;
    const description =
      typeof item.description === "string" && item.description.trim()
        ? item.description.trim().slice(0, 1024)
        : undefined;
    const clientDir =
      typeof item.clientDir === "string" && item.clientDir.trim() && item.clientDir.length <= 512
        ? item.clientDir.trim()
        : undefined;

    seen.add(slugKey);
    totalBytes += contentBytes;
    out.push({
      slug,
      name,
      ...(description ? { description } : {}),
      content,
      ...(clientDir ? { clientDir } : {}),
    });
  }

  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

function formatLocalSkillMarkdown(skill: LocalSkillPayload): string {
  const raw = skill.content.replace(/\r\n/g, "\n");
  const hintLine = skill.clientDir
    ? `> Local skill directory on workspace machine: \`${skill.clientDir.replace(/`/g, "")}\`\n\n`
    : "";
  const fmMatch = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
  if (fmMatch) {
    const fmBlock = fmMatch[0];
    const body = raw.slice(fmBlock.length).replace(/^\n+/, "");
    return `${fmBlock.trimEnd()}\n\n${hintLine}${body.trimEnd()}\n`;
  }
  const safeName = JSON.stringify(skill.name || skill.slug);
  const safeDesc = JSON.stringify(skill.description || skill.name || skill.slug);
  return `---\nname: ${safeName}\ndescription: ${safeDesc}\n---\n\n${hintLine}${raw.trimEnd()}\n`;
}

/**
 * Materializes both team-shared skills and client-synced per-engine local skills into isolated
 * lease sandbox skill directories. Personal local skills take precedence on slug collision so
 * each user's local engine customization stays intact without cross-engine contamination.
 */
export function materializeEffectiveSkills(
  sharedSkills: ReadonlyArray<SharedSkillRecord> | undefined,
  localSkills: ReadonlyArray<LocalSkillPayload> | undefined,
  targetRoots: ReadonlyArray<string>,
): void {
  const sanitizedLocals = sanitizeLocalSkills(localSkills);
  const merged = new Map<string, { slug: string; markdown: string }>();

  for (const s of sharedSkills ?? []) {
    if (!s.enabled || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(s.slug)) continue;
    merged.set(s.slug.toLowerCase(), {
      slug: s.slug,
      markdown: formatSharedSkillMarkdown(s),
    });
  }
  for (const local of sanitizedLocals) {
    merged.set(local.slug.toLowerCase(), {
      slug: local.slug,
      markdown: formatLocalSkillMarkdown(local),
    });
  }

  const ordered = [...merged.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  const activeSlugs = new Set(ordered.map((e) => e.slug));

  for (const root of targetRoots) {
    if (ordered.length === 0) {
      if (fs.existsSync(root)) {
        try {
          for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
            fs.rmSync(path.join(root, ent.name), { recursive: true, force: true });
          }
        } catch {
          // best-effort prune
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
      // best-effort prune
    }

    for (const entry of ordered) {
      const skillDir = path.join(root, entry.slug);
      fs.mkdirSync(skillDir, { recursive: true, mode: 0o700 });
      const filePath = path.join(skillDir, "SKILL.md");
      const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
      fs.writeFileSync(tmpPath, entry.markdown, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
    }
  }
}

export function sanitizeLocalHookDescriptors(
  rawHooks: ReadonlyArray<LocalHookDescriptor> | undefined,
): LocalHookDescriptor[] {
  if (!Array.isArray(rawHooks) || rawHooks.length === 0) return [];
  const out: LocalHookDescriptor[] = [];
  const seen = new Set<string>();
  for (const h of rawHooks) {
    if (out.length >= MAX_LOCAL_HOOKS_PER_LEASE) break;
    if (!h || typeof h !== "object") continue;
    const hookId = typeof h.hookId === "string" ? h.hookId.trim() : "";
    if (!hookId || !SAFE_HOOK_ID_RE.test(hookId) || seen.has(hookId)) continue;
    if (!ALLOWED_HOOK_EVENTS.has(h.event)) continue;
    const matcher =
      typeof h.matcher === "string" && h.matcher.trim().length > 0 && h.matcher.length <= 256
        ? h.matcher.trim()
        : undefined;
    const timeoutSec =
      typeof h.timeoutSec === "number" && Number.isFinite(h.timeoutSec)
        ? Math.min(600, Math.max(1, Math.round(h.timeoutSec)))
        : 30;
    const additionalContextLimit =
      typeof h.additionalContextLimit === "number" &&
      Number.isFinite(h.additionalContextLimit) &&
      h.additionalContextLimit > 0
        ? Math.min(64_000, Math.round(h.additionalContextLimit))
        : undefined;
    seen.add(hookId);
    out.push({
      hookId,
      event: h.event,
      ...(matcher ? { matcher } : {}),
      timeoutSec,
      ...(additionalContextLimit !== undefined ? { additionalContextLimit } : {}),
    });
  }
  return out;
}

/**
 * Expands native file-edit / shell hook matchers (e.g. `Edit|Write|NotebookEdit`, `^(Edit|Write)$`,
 * `^apply_patch$`) by testing the compiled regex against exact canonical tool names and appending
 * strictly anchored remote MCP workspace tool aliases — preserving original anchors and avoiding
 * false matches (e.g. `^Edit-Preview$` or `workspace_edit_file_v2`).
 */
export function expandHookMatcherForRemoteWorkspace(
  event: RemoteHookEventName,
  rawMatcher?: string,
): string | undefined {
  if (!rawMatcher || !rawMatcher.trim()) return undefined;
  const trimmed = rawMatcher.trim();
  if (event !== "PreToolUse" && event !== "PostToolUse") {
    return trimmed;
  }
  let re: RegExp;
  try {
    re = new RegExp(trimmed);
  } catch {
    return trimmed;
  }
  const aliasSet = new Set<string>();
  const addAliases = (names: ReadonlyArray<string>) => {
    for (const n of names) {
      if (!re.test(n)) {
        aliasSet.add(n);
      }
    }
  };
  if (re.test("Edit")) {
    addAliases(["mcp__workspace__workspace_edit_file", "workspace_edit_file"]);
  }
  if (re.test("Write")) {
    addAliases(["mcp__workspace__workspace_write_file", "workspace_write_file"]);
  }
  if (re.test("Bash")) {
    addAliases(["mcp__workspace__workspace_exec", "workspace_exec"]);
  }
  if (re.test("apply_patch")) {
    addAliases([
      "mcp__workspace__workspace_edit_file",
      "workspace_edit_file",
      "mcp__workspace__workspace_write_file",
      "workspace_write_file",
    ]);
  }
  if (aliasSet.size === 0) return trimmed;
  return `(?:${trimmed})|^(?:${[...aliasSet].join("|")})$`;
}

function buildHookBridgeCommand(
  hookBridgeScriptPath: string,
  hookId: string,
  event: RemoteHookEventName,
  timeoutSec: number,
): string {
  // Quote executable & script path safely; hookId, event, and timeoutMs are strict allowlisted tokens.
  const q = (s: string) => `"${s.replace(/["\\]/g, "\\$&")}"`;
  const timeoutMs = Math.min(600_000, Math.max(1_000, Math.round(timeoutSec * 1000)));
  return `${q(process.execPath)} ${q(hookBridgeScriptPath)} ${hookId} ${event} ${timeoutMs}`;
}

/**
 * Materializes Claude Code remote hook bridge entries into an isolated per-lease settings file
 * (`targetSettingsPath`, e.g. `sandboxBaseDir/remote-hooks.json`, mode 0600) loaded via `--settings`.
 * NEVER mutates `shadowClaudeHome/settings.json` when `targetSettingsPath` is given, ensuring
 * `commitUpdatedAuthSnapshot()` NEVER writes ephemeral lease hooks back into persistent account config
 * and original account hooks remain 100% intact (Fixes P0-01!).
 */
export function materializeClaudeRemoteHooks(opts: {
  hooks: ReadonlyArray<LocalHookDescriptor>;
  shadowClaudeHome: string;
  hookBridgeScriptPath: string;
  enablePostCompactRehydrate?: boolean;
  /** Preferred isolated path outside shadowClaudeHome (loaded via Claude `--settings`) */
  targetSettingsPath?: string;
}): void {
  const safeHooks = sanitizeLocalHookDescriptors(opts.hooks);
  if (safeHooks.length === 0 && !opts.enablePostCompactRehydrate) return;

  const groupedByEvent: Record<
    string,
    Array<{
      matcher?: string;
      hooks: Array<{ type: "command"; command: string; timeout: number }>;
    }>
  > = {};

  for (const h of safeHooks) {
    const expandedMatcher = expandHookMatcherForRemoteWorkspace(h.event, h.matcher);
    const list = (groupedByEvent[h.event] ??= []);
    const existingGroup = list.find((g) => (g.matcher ?? "") === (expandedMatcher ?? ""));
    const timeoutSec = h.timeoutSec ?? 30;
    // Outer CLI timeout gets +10s headroom over inner local hook budget (Local <= Host +2s <= Bridge +4s <= CLI +10s)
    const cliTimeoutSec = timeoutSec + 10;
    const cmdEntry = {
      type: "command" as const,
      command: buildHookBridgeCommand(opts.hookBridgeScriptPath, h.hookId, h.event, timeoutSec),
      timeout: cliTimeoutSec,
    };
    if (existingGroup) {
      existingGroup.hooks.push(cmdEntry);
    } else {
      list.push({
        ...(expandedMatcher ? { matcher: expandedMatcher } : {}),
        hooks: [cmdEntry],
      });
    }
  }

  if (opts.enablePostCompactRehydrate) {
    const list = (groupedByEvent["SessionStart"] ??= []);
    const existingCompactGroup = list.find((g) => g.matcher === "compact");
    // Ordered budget: internal rehydrate 10s < Bridge arg 15s < Bridge timer 19s < CLI timeout 25s
    const rehydrateEntry = {
      type: "command" as const,
      command: buildHookBridgeCommand(
        opts.hookBridgeScriptPath,
        POST_COMPACT_REHYDRATE_HOOK_ID,
        "SessionStart",
        15,
      ),
      timeout: 25,
    };
    if (existingCompactGroup) {
      existingCompactGroup.hooks.push(rehydrateEntry);
    } else {
      list.push({
        matcher: "compact",
        hooks: [rehydrateEntry],
      });
    }
  }

  const outPath = opts.targetSettingsPath ?? path.join(opts.shadowClaudeHome, "settings.json");
  let merged: Record<string, unknown>;
  if (opts.targetSettingsPath) {
    // Dedicated session-only `--settings` file: only contains ephemeral remote hooks
    merged = { hooks: groupedByEvent };
  } else {
    let existing: Record<string, unknown> = {};
    try {
      if (fs.existsSync(outPath)) {
        const parsed = JSON.parse(fs.readFileSync(outPath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          existing = parsed as Record<string, unknown>;
        }
      }
    } catch {
      existing = {};
    }
    merged = {
      ...existing,
      hooks: groupedByEvent,
    };
  }
  const tmpPath = `${outPath}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(merged, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, outPath);
}

/**
 * Materializes Codex CLI remote hook bridge entries into `shadowCodexHome/hooks.json` (0600).
 */
export function materializeCodexRemoteHooks(opts: {
  hooks: ReadonlyArray<LocalHookDescriptor>;
  shadowCodexHome: string;
  hookBridgeScriptPath: string;
}): void {
  const safeHooks = sanitizeLocalHookDescriptors(opts.hooks);
  if (safeHooks.length === 0) return;

  const groupedByEvent: Record<
    string,
    Array<{
      matcher?: string;
      hooks: Array<{
        type: "command";
        command: string;
        timeout: number;
        additionalContextLimit?: number;
      }>;
    }>
  > = {};

  for (const h of safeHooks) {
    const expandedMatcher = expandHookMatcherForRemoteWorkspace(h.event, h.matcher);
    const list = (groupedByEvent[h.event] ??= []);
    const existingGroup = list.find((g) => (g.matcher ?? "") === (expandedMatcher ?? ""));
    const timeoutSec = h.timeoutSec ?? 30;
    // Outer CLI timeout gets +10s headroom over inner local hook budget (Local <= Host +2s <= Bridge +4s <= CLI +10s)
    const cliTimeoutSec = timeoutSec + 10;
    const cmdEntry = {
      type: "command" as const,
      command: buildHookBridgeCommand(opts.hookBridgeScriptPath, h.hookId, h.event, timeoutSec),
      timeout: cliTimeoutSec,
      ...(h.additionalContextLimit !== undefined
        ? { additionalContextLimit: h.additionalContextLimit }
        : {}),
    };
    if (existingGroup) {
      existingGroup.hooks.push(cmdEntry);
    } else {
      list.push({
        ...(expandedMatcher ? { matcher: expandedMatcher } : {}),
        hooks: [cmdEntry],
      });
    }
  }

  const hooksPath = path.join(opts.shadowCodexHome, "hooks.json");
  const tmpPath = `${hooksPath}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify({ hooks: groupedByEvent }, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, hooksPath);
}

function normalizePosixLikePath(raw: string): string {
  const s = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  return s || "/";
}

function joinClientPath(clientBase: string, relSubpath: string): string {
  if (!relSubpath) return clientBase;
  const usesBackslash = clientBase.includes("\\") && !clientBase.includes("/");
  const sep = usesBackslash ? "\\" : "/";
  const trimmedBase = clientBase.replace(/[\\/]+$/, "");
  const cleanRel = relSubpath.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep);
  return cleanRel ? `${trimmedBase}${sep}${cleanRel}` : trimmedBase;
}

/**
 * Normalizes a hook JSON payload captured on the Linux Host before forwarding it back to the
 * Windows/macOS client machine:
 *  - Rewrites Host sandbox `cwd` (including persistent `<dataDir>/workspaces/ws_<hash>/work` and
 *    subdirectories under it) back to the client's real primary workspace path.
 *  - Clears false `tool_target_is_remote` flag so local edit trackers (e.g. check-kit) recognize edits.
 *  - Populates `tool_input.file_path` from `tool_input.path` for workspace file-edit tools.
 */
export function normalizeHookPayloadForClient(
  rawPayloadJson: string,
  opts: {
    roots: ReadonlyArray<WorkspaceRootDescriptor>;
    sandboxPaths?: ReadonlyArray<string>;
  },
): string {
  const primary = opts.roots.find((r) => r.id === ".") ?? opts.roots[0];
  const clientCwd = primary?.clientDisplayPath?.trim() || "";
  if (!rawPayloadJson.trim()) {
    return clientCwd ? JSON.stringify({ cwd: clientCwd }) : "{}";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayloadJson);
  } catch {
    return rawPayloadJson;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return rawPayloadJson;
  }
  const obj = { ...(parsed as Record<string, unknown>) };

  // Rewrite host sandbox cwd (ephemeral /tmp OR persistent <dataDir>/workspaces/.../work + subdirs) to client real project path
  if (clientCwd) {
    const rawCwd = typeof obj.cwd === "string" ? obj.cwd.trim() : "";
    if (!rawCwd) {
      obj.cwd = clientCwd;
    } else {
      const normRaw = normalizePosixLikePath(rawCwd);
      let mapped: string | null = null;
      const sandboxCandidates = new Set<string>();
      for (const sp of opts.sandboxPaths ?? []) {
        if (!sp || !sp.trim()) continue;
        sandboxCandidates.add(normalizePosixLikePath(sp));
        try {
          if (fs.existsSync(sp)) {
            sandboxCandidates.add(normalizePosixLikePath(fs.realpathSync(sp)));
          }
        } catch {
          // ignore
        }
      }
      for (const sp of sandboxCandidates) {
        if (normRaw === sp) {
          mapped = clientCwd;
          break;
        }
        if (normRaw.startsWith(`${sp}/`)) {
          const rel = normRaw.slice(sp.length + 1);
          mapped = joinClientPath(clientCwd, rel);
          break;
        }
      }
      if (mapped === null) {
        const persistentMatch = /\/workspaces\/(?:g\d+\/)?ws_[a-z0-9_-]+\/work(?:\/(.*))?$/i.exec(
          normRaw,
        );
        if (persistentMatch) {
          mapped = persistentMatch[1] ? joinClientPath(clientCwd, persistentMatch[1]) : clientCwd;
        } else if (
          normRaw.startsWith("/tmp/t3-sessions/") ||
          normRaw.startsWith("/tmp/t3-rw-sessions/")
        ) {
          const m = /\/work\/(.+)$/.exec(normRaw);
          mapped = m && m[1] ? joinClientPath(clientCwd, m[1]) : clientCwd;
        }
      }
      if (mapped !== null) {
        obj.cwd = mapped;
      }
    }
  }

  // Ensure local edit hooks do not skip workspace tool edits as remote
  if (obj.tool_target_is_remote === true) {
    delete obj.tool_target_is_remote;
  }

  // Normalize workspace_edit_file / workspace_write_file tool_input so both `path` and `file_path` exist
  const toolName = typeof obj.tool_name === "string" ? obj.tool_name : "";
  if (
    /^(?:mcp__workspace__)?workspace_(?:edit|write)_file$/.test(toolName) &&
    obj.tool_input &&
    typeof obj.tool_input === "object" &&
    !Array.isArray(obj.tool_input)
  ) {
    const ti = { ...(obj.tool_input as Record<string, unknown>) };
    if (typeof ti.path === "string" && ti.path.trim() && typeof ti.file_path !== "string") {
      ti.file_path = ti.path.trim();
    }
    obj.tool_input = ti;
  }

  return JSON.stringify(obj);
}
