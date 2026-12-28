import { spawn } from "node:child_process";
import { terminateWindowsTree } from "../windowsProcessTree.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MAX_LOCAL_HOOKS_PER_LEASE,
  MAX_LOCAL_SKILL_BYTES,
  MAX_LOCAL_SKILLS_PER_LEASE,
  MAX_LOCAL_SKILLS_TOTAL_BYTES,
  type AgentEngineKind,
  type LocalHookDescriptor,
  type LocalSkillPayload,
  type RemoteHookEventName,
  type WorkspaceHookExecMessage,
  type WorkspaceHookResMessage,
} from "../protocol/types.ts";

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const SAFE_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const MAX_HOOK_OUTPUT_BYTES = 512 * 1024;
const ALLOWED_HOOK_EVENTS = new Set<RemoteHookEventName>([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "SubagentStart",
  "Stop",
]);

function expandHomeDir(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function parseFrontmatterMeta(raw: string): { name?: string; description?: string } {
  const m = FRONTMATTER_RE.exec(raw);
  if (!m) return {};
  let name: string | undefined;
  let description: string | undefined;
  for (const line of (m[1] ?? "").split(/\r?\n/)) {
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

function collectProjectRootsUpToGit(cwd: string | undefined, maxDepth = 6): string[] {
  if (!cwd || !cwd.trim()) return [];
  const resolved = path.resolve(cwd.trim());
  if (!fs.existsSync(resolved)) return [];
  const homeNorm =
    process.platform === "win32"
      ? path.resolve(os.homedir()).toLowerCase()
      : path.resolve(os.homedir());
  const out: string[] = [];
  let cur = resolved;
  for (let i = 0; i < maxDepth; i += 1) {
    const curNorm = process.platform === "win32" ? cur.toLowerCase() : cur;
    // Do not climb INTO os.homedir() as an ancestor "project" directory when cwd is a nested non-git folder
    if (i > 0 && curNorm === homeNorm) break;
    out.push(cur);
    if (fs.existsSync(path.join(cur, ".git"))) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return out;
}

function addSingleSkillFile(
  skillMdPath: string,
  scope: "project" | "user",
  state: {
    out: LocalSkillPayload[];
    seen: Set<string>;
    totalBytes: number;
  },
): void {
  if (state.out.length >= MAX_LOCAL_SKILLS_PER_LEASE) return;
  try {
    if (!fs.existsSync(skillMdPath)) return;
    const st = fs.statSync(skillMdPath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_LOCAL_SKILL_BYTES) return;
    const skillDir = path.dirname(skillMdPath);
    const slug = path.basename(skillDir);
    if (!slug || slug.startsWith(".") || !SAFE_SKILL_SLUG_RE.test(slug)) return;
    const slugKey = slug.toLowerCase();
    if (state.seen.has(slugKey)) return;
    const content = fs.readFileSync(skillMdPath, "utf8");
    if (!content.trim()) return;
    const byteLen = Buffer.byteLength(content, "utf8");
    if (byteLen > MAX_LOCAL_SKILL_BYTES) return;
    if (state.totalBytes + byteLen > MAX_LOCAL_SKILLS_TOTAL_BYTES) return;

    const fm = parseFrontmatterMeta(content);
    state.seen.add(slugKey);
    state.totalBytes += byteLen;
    state.out.push({
      slug,
      name: (fm.name || slug).slice(0, 128),
      ...(fm.description ? { description: fm.description.slice(0, 1024) } : {}),
      content,
      clientDir: skillDir.replaceAll("\\", "/"),
      scope,
    });
  } catch {
    // ignore unreadable skill file
  }
}

function scanSkillPath(
  targetPath: string,
  scope: "project" | "user",
  state: {
    out: LocalSkillPayload[];
    seen: Set<string>;
    totalBytes: number;
  },
): void {
  if (!targetPath || !fs.existsSync(targetPath)) return;
  let st: fs.Stats;
  try {
    st = fs.statSync(targetPath);
  } catch {
    return;
  }
  // Case 1: Manifest/path points directly to a SKILL.md file
  if (st.isFile()) {
    if (path.basename(targetPath).toLowerCase() === "skill.md") {
      addSingleSkillFile(targetPath, scope, state);
    }
    return;
  }
  if (!st.isDirectory()) return;

  // Case 2: Path itself is a single skill directory containing SKILL.md
  const directSkillMd = path.join(targetPath, "SKILL.md");
  if (fs.existsSync(directSkillMd)) {
    try {
      if (fs.statSync(directSkillMd).isFile()) {
        addSingleSkillFile(directSkillMd, scope, state);
        return;
      }
    } catch {
      // fall through
    }
  }

  // Case 3: Path is a collection directory of skill folders
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(targetPath, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const ent of entries) {
    if (state.out.length >= MAX_LOCAL_SKILLS_PER_LEASE) break;
    if (ent.name.startsWith(".")) continue; // skip .system, .git, hidden folders
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    if (!SAFE_SKILL_SLUG_RE.test(ent.name)) continue;
    addSingleSkillFile(path.join(targetPath, ent.name, "SKILL.md"), scope, state);
  }
}

// Strict priority matching native AntigravitySkills.ts
const PLUGIN_MANIFEST_CANDIDATES: ReadonlyArray<ReadonlyArray<string>> = [
  [".antigravity-plugin", "plugin.json"],
  [".gemini-plugin", "plugin.json"],
  ["plugin.json"],
];

function discoverEnabledGeminiPluginSkillDirs(geminiRoot: string): string[] {
  const pluginsRoot = path.join(geminiRoot, "config", "plugins");
  if (!fs.existsSync(pluginsRoot)) return [];

  // Read explicit plugin enabled/disabled flags from config/config.json
  const pluginEnabledPref = new Map<string, boolean>();
  try {
    const cfgPath = path.join(geminiRoot, "config", "config.json");
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
      const pluginsCfg =
        cfg.plugins && typeof cfg.plugins === "object" && !Array.isArray(cfg.plugins)
          ? (cfg.plugins as Record<string, unknown>)
          : null;
      if (pluginsCfg) {
        for (const [k, v] of Object.entries(pluginsCfg)) {
          if (typeof v === "boolean") {
            pluginEnabledPref.set(k, v);
          } else if (
            v &&
            typeof v === "object" &&
            typeof (v as Record<string, unknown>).enabled === "boolean"
          ) {
            pluginEnabledPref.set(k, Boolean((v as Record<string, unknown>).enabled));
          }
        }
      }
    }
  } catch {
    // ignore malformed config
  }

  const dirs: string[] = [];
  const seenDirs = new Set<string>();
  const pushTarget = (d: string) => {
    const key = process.platform === "win32" ? path.resolve(d).toLowerCase() : path.resolve(d);
    if (!seenDirs.has(key) && fs.existsSync(d)) {
      seenDirs.add(key);
      dirs.push(d);
    }
  };
  try {
    const entries = fs.readdirSync(pluginsRoot, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      if (ent.name.startsWith(".")) continue;
      const pref = pluginEnabledPref.get(ent.name);
      if (pref === false) continue;

      const pluginDir = path.join(pluginsRoot, ent.name);
      const manifestExtraPaths: string[] = [];
      let foundManifest = false;
      let skipPlugin = false;
      for (const segs of PLUGIN_MANIFEST_CANDIDATES) {
        const manifestPath = path.join(pluginDir, ...segs);
        if (!fs.existsSync(manifestPath)) continue;
        foundManifest = true;
        try {
          const parsed = JSON.parse(
            fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, ""),
          ) as Record<string, unknown>;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            skipPlugin = true;
            break;
          }
          if (parsed.disabled !== undefined && typeof parsed.disabled !== "boolean") {
            skipPlugin = true;
            break;
          }
          if (parsed.disabled === true && pref !== true) {
            skipPlugin = true;
            break;
          }
          const schemaVal = typeof parsed.$schema === "string" ? parsed.$schema : "";
          const isAgentPluginsSchema = schemaVal.startsWith("https://agent-plugins.org/schemas/");
          if (parsed.skills !== undefined && parsed.skills !== null) {
            const rawSkills = parsed.skills;
            const validSkills =
              typeof rawSkills === "string" ||
              (Array.isArray(rawSkills) && rawSkills.every((x) => typeof x === "string"));
            if (!validSkills) {
              skipPlugin = true;
              break;
            }
            if (!isAgentPluginsSchema) {
              const list = typeof rawSkills === "string" ? [rawSkills] : (rawSkills as string[]);
              for (const rel of list) {
                if (rel.trim()) manifestExtraPaths.push(path.resolve(pluginDir, rel.trim()));
              }
            }
          }
        } catch {
          // Match native AntigravitySkills.ts: malformed first manifest skips the plugin
          skipPlugin = true;
        }
        break;
      }
      if (!foundManifest || skipPlugin) continue;

      pushTarget(path.join(pluginDir, "skills"));
      for (const extra of manifestExtraPaths) {
        pushTarget(extra);
      }
    }
  } catch {
    // ignore
  }
  return dirs;
}

/**
 * Discovers personal & project skills strictly scoped to ONE engine (zero cross-engine mixing!).
 * Matches upstream T3 Code's per-provider isolation:
 *  - claude -> <cwd>/.claude/skills + <customSkillsDir || customHome/skills || ~/.claude/skills>
 *  - codex  -> <cwd>/.agents/skills + <cwd>/.codex/skills + ~/.agents/skills + <customSkillsDir || customHome/skills || ~/.codex/skills>
 *  - agy    -> <customSkillsDir || customHome/config/skills || ~/.gemini/config/skills> + ~/.gemini/antigravity-cli/skills + enabled plugins
 */
export function discoverLocalSkillsForEngine(
  engine: AgentEngineKind,
  opts?: {
    cwd?: string;
    customHome?: string;
    customSkillsDir?: string;
  },
): LocalSkillPayload[] {
  const userHome = os.homedir();
  const customHome = opts?.customHome?.trim() ? expandHomeDir(opts.customHome) : "";
  const customSkillsDir = opts?.customSkillsDir?.trim() ? expandHomeDir(opts.customSkillsDir) : "";
  const projectDirs = collectProjectRootsUpToGit(opts?.cwd);

  const roots: Array<{ dir: string; scope: "project" | "user" }> = [];
  if (engine === "claude") {
    for (const d of projectDirs) {
      roots.push({ dir: path.join(d, ".claude", "skills"), scope: "project" });
    }
    if (customSkillsDir) {
      roots.push({ dir: customSkillsDir, scope: "user" });
    } else if (customHome) {
      roots.push({ dir: path.join(customHome, "skills"), scope: "user" });
    } else {
      roots.push({ dir: path.join(userHome, ".claude", "skills"), scope: "user" });
    }
  } else if (engine === "codex") {
    for (const d of projectDirs) {
      roots.push({ dir: path.join(d, ".agents", "skills"), scope: "project" });
      roots.push({ dir: path.join(d, ".codex", "skills"), scope: "project" });
    }
    if (customSkillsDir) {
      roots.push({ dir: customSkillsDir, scope: "user" });
    } else {
      roots.push({ dir: path.join(userHome, ".agents", "skills"), scope: "user" });
      roots.push({
        dir: path.join(customHome || path.join(userHome, ".codex"), "skills"),
        scope: "user",
      });
    }
  } else {
    // agy (Antigravity): P2-14 include project-local `.gemini/skills` ahead of user/plugin skills
    for (const d of projectDirs) {
      roots.push({ dir: path.join(d, ".gemini", "skills"), scope: "project" });
    }
    const geminiRoot = customHome || path.join(userHome, ".gemini");
    if (customSkillsDir) {
      roots.push({ dir: customSkillsDir, scope: "user" });
    } else {
      roots.push({ dir: path.join(geminiRoot, "config", "skills"), scope: "user" });
      roots.push({ dir: path.join(geminiRoot, "antigravity-cli", "skills"), scope: "user" });
      for (const pluginSkillDir of discoverEnabledGeminiPluginSkillDirs(geminiRoot)) {
        roots.push({ dir: pluginSkillDir, scope: "user" });
      }
    }
  }

  const state = { out: [] as LocalSkillPayload[], seen: new Set<string>(), totalBytes: 0 };
  for (const r of roots) {
    scanSkillPath(r.dir, r.scope, state);
  }
  return state.out;
}

export interface LocalHookCommandSpec {
  hookId: string;
  event: RemoteHookEventName;
  command: string;
  timeoutMs: number;
  sourceFile: string;
}

export interface LocalHookDiscoveryStats {
  discovered: number;
  accepted: number;
  truncated: number;
}

function canonicalFileKey(filePath: string): string {
  try {
    const real = fs.realpathSync(filePath);
    return process.platform === "win32" ? real.toLowerCase() : real;
  } catch {
    const resolved = path.resolve(filePath);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }
}

function extractHooksFromJsonFile(
  filePath: string,
  state: {
    descriptors: LocalHookDescriptor[];
    commandsById: Map<string, LocalHookCommandSpec>;
    seq: number;
    discovered: number;
    truncated: number;
  },
): void {
  if (!filePath || !fs.existsSync(filePath)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const hooksObj = (parsed as Record<string, unknown>).hooks;
  if (!hooksObj || typeof hooksObj !== "object" || Array.isArray(hooksObj)) return;

  for (const [rawEvent, rawGroups] of Object.entries(hooksObj as Record<string, unknown>)) {
    if (!ALLOWED_HOOK_EVENTS.has(rawEvent as RemoteHookEventName)) continue;
    const event = rawEvent as RemoteHookEventName;
    if (!Array.isArray(rawGroups)) continue;
    for (const grp of rawGroups) {
      if (!grp || typeof grp !== "object" || Array.isArray(grp)) continue;
      const grpRec = grp as Record<string, unknown>;
      const matcher =
        typeof grpRec.matcher === "string" && grpRec.matcher.trim()
          ? grpRec.matcher.trim()
          : undefined;
      const hookList = Array.isArray(grpRec.hooks) ? grpRec.hooks : [];
      for (const h of hookList) {
        if (!h || typeof h !== "object" || Array.isArray(h)) continue;
        const hRec = h as Record<string, unknown>;
        if (hRec.type !== "command") continue;
        const rawCmd =
          process.platform === "win32" &&
          typeof hRec.commandWindows === "string" &&
          hRec.commandWindows.trim()
            ? hRec.commandWindows.trim()
            : typeof hRec.command === "string"
              ? hRec.command.trim()
              : "";
        if (!rawCmd) continue;
        state.discovered += 1;
        if (state.descriptors.length >= MAX_LOCAL_HOOKS_PER_LEASE) {
          state.truncated += 1;
          continue;
        }
        const timeoutSec =
          typeof hRec.timeout === "number" && Number.isFinite(hRec.timeout)
            ? Math.min(600, Math.max(1, Math.round(hRec.timeout)))
            : 30;
        const additionalContextLimit =
          typeof hRec.additionalContextLimit === "number" &&
          Number.isFinite(hRec.additionalContextLimit) &&
          hRec.additionalContextLimit > 0
            ? Math.min(64_000, Math.round(hRec.additionalContextLimit))
            : undefined;
        const hookId = `hk_${state.seq++}`;
        state.descriptors.push({
          hookId,
          event,
          ...(matcher ? { matcher } : {}),
          timeoutSec,
          ...(additionalContextLimit !== undefined ? { additionalContextLimit } : {}),
        });
        state.commandsById.set(hookId, {
          hookId,
          event,
          command: rawCmd,
          timeoutMs: timeoutSec * 1000,
          sourceFile: filePath,
        });
      }
    }
  }
}

/**
 * Discovers engine-native local hook configurations WITHOUT sending any command strings to Host.
 * Deduplicates canonical config file paths (e.g. when cwd === userHome) so hooks are never scanned twice.
 *  - claude -> <customHome || ~/.claude>/settings.json + <cwd>/.claude/settings.json
 *  - codex  -> <customHome || ~/.codex>/hooks.json + <cwd>/.codex/hooks.json
 *  - agy    -> none (Agy CLI does not use command hooks.json)
 */
export function discoverLocalHooksForEngine(
  engine: AgentEngineKind,
  opts?: {
    cwd?: string;
    customHome?: string;
  },
): {
  descriptors: LocalHookDescriptor[];
  commandsById: Map<string, LocalHookCommandSpec>;
  stats: LocalHookDiscoveryStats;
} {
  const state = {
    descriptors: [] as LocalHookDescriptor[],
    commandsById: new Map<string, LocalHookCommandSpec>(),
    seq: 0,
    discovered: 0,
    truncated: 0,
  };
  if (engine === "agy") {
    return {
      descriptors: [],
      commandsById: state.commandsById,
      stats: { discovered: 0, accepted: 0, truncated: 0 },
    };
  }

  const userHome = os.homedir();
  const customHome = opts?.customHome?.trim() ? expandHomeDir(opts.customHome) : "";
  const projectDirs = collectProjectRootsUpToGit(opts?.cwd);

  const files: string[] = [];
  if (engine === "claude") {
    files.push(path.join(customHome || path.join(userHome, ".claude"), "settings.json"));
    for (const d of projectDirs) {
      files.push(path.join(d, ".claude", "settings.json"));
    }
  } else if (engine === "codex") {
    files.push(path.join(customHome || path.join(userHome, ".codex"), "hooks.json"));
    for (const d of projectDirs) {
      files.push(path.join(d, ".codex", "hooks.json"));
    }
  }

  const seenFiles = new Set<string>();
  for (const f of files) {
    const key = canonicalFileKey(f);
    if (seenFiles.has(key)) continue;
    seenFiles.add(key);
    extractHooksFromJsonFile(f, state);
  }
  return {
    descriptors: state.descriptors,
    commandsById: state.commandsById,
    stats: {
      discovered: state.discovered,
      accepted: state.descriptors.length,
      truncated: state.truncated,
    },
  };
}

function enrichHookPayloadWithClientPaths(
  payloadJson: string,
  resolveClientPath?: (virtualPath: string) => string | undefined,
): string {
  if (!resolveClientPath || !payloadJson.trim()) return payloadJson;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return payloadJson;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return payloadJson;
  const obj = parsed as Record<string, unknown>;
  if (!obj.tool_input || typeof obj.tool_input !== "object" || Array.isArray(obj.tool_input)) {
    return payloadJson;
  }
  const ti = { ...(obj.tool_input as Record<string, unknown>) };
  const candidate =
    typeof ti.path === "string" && ti.path.trim()
      ? ti.path.trim()
      : typeof ti.file_path === "string" && ti.file_path.trim()
        ? ti.file_path.trim()
        : "";
  if (!candidate) return payloadJson;
  const resolved = resolveClientPath(candidate);
  if (!resolved) return payloadJson;
  ti.file_path = resolved;
  return JSON.stringify({ ...obj, tool_input: ti });
}

/**
 * Client-side zero-RCE hook executor:
 *  - ONLY executes commands registered locally for the active lease's opaque `hookId`.
 *  - NEVER accepts shell command strings from the remote Host.
 *  - Kills full child process trees (Linux/macOS detached process group + Windows taskkill /T /F)
 *    on timeout, HTTP abort (`ws.hook.cancel`), socket disconnect, lease generation rotation, or close.
 */
export class LocalHookExecutor {
  private readonly leases = new Map<
    string,
    {
      threadId: string;
      leaseGeneration: number;
      cwd: string;
      commandsById: Map<string, LocalHookCommandSpec>;
    }
  >();
  private readonly running = new Map<
    string,
    { leaseId: string; cancel: (reason: string) => void }
  >();
  private readonly activeProcesses = new Set<string>();
  private readonly activeCleanupWaiters = new Set<() => void>();

  getRunningCount(): number {
    return this.running.size;
  }

  getActiveProcessCount(): number {
    return this.activeProcesses.size;
  }

  /**
   * Bounded wait for in-flight hook child process trees to finish tearing down (used on explicit
   * client `disconnect()`, never on transient network drops).
   */
  waitForActiveProcesses(maxWaitMs = 1_500): Promise<void> {
    if (this.activeProcesses.size === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        this.activeCleanupWaiters.delete(check);
        resolve();
      };
      const check = () => {
        if (this.activeProcesses.size === 0) finish();
      };
      const t = setTimeout(finish, Math.max(50, maxWaitMs));
      this.activeCleanupWaiters.add(check);
    });
  }

  private notifyActiveProcessesChanged(): void {
    if (this.activeProcesses.size === 0 && this.activeCleanupWaiters.size > 0) {
      for (const fn of [...this.activeCleanupWaiters]) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    }
  }

  registerLeaseHooks(opts: {
    leaseId: string;
    threadId: string;
    leaseGeneration: number;
    cwd: string;
    commandsById: Map<string, LocalHookCommandSpec>;
  }): void {
    this.leases.set(opts.leaseId, {
      threadId: opts.threadId,
      leaseGeneration: opts.leaseGeneration,
      cwd: opts.cwd,
      commandsById: new Map(opts.commandsById),
    });
  }

  updateLeaseGeneration(leaseId: string, leaseGeneration: number): void {
    const entry = this.leases.get(leaseId);
    if (entry && leaseGeneration > entry.leaseGeneration) {
      entry.leaseGeneration = leaseGeneration;
      // Abort any in-flight hooks from the previous generation while KEEPING the command registry intact!
      this.abortRunningForLease(leaseId, "Lease generation rotated");
    }
  }

  /** Cancels all in-flight hooks for one lease WITHOUT dropping its registered command table (for reconnect/rotation). */
  abortRunningForLease(leaseId: string, reason = "Hook execution aborted"): void {
    for (const [reqId, proc] of [...this.running.entries()]) {
      if (proc.leaseId === leaseId) {
        this.running.delete(reqId);
        try {
          proc.cancel(reason);
        } catch {
          // ignore
        }
      }
    }
  }

  /** Cancels all in-flight hooks across all leases WITHOUT dropping registered command tables (for transient disconnect). */
  abortRunningAll(reason = "Socket disconnected"): void {
    for (const [reqId, proc] of [...this.running.entries()]) {
      this.running.delete(reqId);
      try {
        proc.cancel(reason);
      } catch {
        // ignore
      }
    }
  }

  cancelRequest(reqId: string, reason = "Cancelled by remote host"): void {
    const proc = this.running.get(reqId);
    if (!proc) return;
    this.running.delete(reqId);
    try {
      proc.cancel(reason);
    } catch {
      // ignore
    }
  }

  unregisterLease(leaseId: string): void {
    this.leases.delete(leaseId);
    this.abortRunningForLease(leaseId, "Lease unregistered");
  }

  abortAll(): void {
    this.leases.clear();
    this.abortRunningAll("Client aborted");
  }

  async execute(
    msg: WorkspaceHookExecMessage,
    opts?: { resolveClientPath?: (virtualPath: string) => string | undefined },
  ): Promise<WorkspaceHookResMessage> {
    const lease = this.leases.get(msg.leaseId);
    if (
      !lease ||
      lease.threadId !== msg.threadId ||
      lease.leaseGeneration !== msg.leaseGeneration
    ) {
      return {
        type: "ws.hook.res",
        reqId: msg.reqId,
        ok: false,
        exitCode: 0,
        stdout: "",
        stderr: "",
        errorMessage: "Hook lease is not registered or generation is stale",
      };
    }

    const spec = lease.commandsById.get(msg.hookId);
    if (!spec || spec.event !== msg.event) {
      return {
        type: "ws.hook.res",
        reqId: msg.reqId,
        ok: false,
        exitCode: 0,
        stdout: "",
        stderr: "",
        errorMessage: `Unknown or mismatched local hookId "${msg.hookId}" for event "${msg.event}"`,
      };
    }

    const timeoutMs = Math.min(Math.max(1_000, msg.timeoutMs), spec.timeoutMs, 600_000);
    const cwd = lease.cwd && fs.existsSync(lease.cwd) ? lease.cwd : os.homedir();
    const enrichedPayload = enrichHookPayloadWithClientPaths(
      msg.payloadJson ?? "",
      opts?.resolveClientPath,
    );

    return new Promise<WorkspaceHookResMessage>((resolve) => {
      let settled = false;
      let childClosed = false;
      let killRequested = false;
      let treeCleanupDone = false;
      let killEscalationTimer: NodeJS.Timeout | undefined;
      const isWin = process.platform === "win32";
      const child = isWin
        ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${spec.command}"`], {
            cwd,
            windowsHide: true,
            windowsVerbatimArguments: true,
            env: {
              ...process.env,
              PYTHONUTF8: "1",
              PYTHONIOENCODING: "utf-8",
            },
            stdio: ["pipe", "pipe", "pipe"],
          })
        : spawn("/bin/sh", ["-c", spec.command], {
            cwd,
            detached: true,
            env: {
              ...process.env,
              PYTHONUTF8: "1",
              PYTHONIOENCODING: "utf-8",
            },
            stdio: ["pipe", "pipe", "pipe"],
          });

      this.activeProcesses.add(msg.reqId);

      const maybeReleaseActive = () => {
        if (!killRequested && childClosed) {
          this.activeProcesses.delete(msg.reqId);
          this.notifyActiveProcessesChanged();
        } else if (killRequested && childClosed && treeCleanupDone) {
          this.activeProcesses.delete(msg.reqId);
          this.notifyActiveProcessesChanged();
        }
      };

      const finishTreeCleanup = () => {
        treeCleanupDone = true;
        if (killEscalationTimer) {
          clearTimeout(killEscalationTimer);
          killEscalationTimer = undefined;
        }
        maybeReleaseActive();
      };

      const killTree = () => {
        if (treeCleanupDone) return;
        const alreadyRequested = killRequested;
        killRequested = true;
        const pid = child.pid;

        // NOTE (Fixes P1-02): Do NOT short-circuit when `child.exitCode !== null`!
        // A direct parent process can exit while descendants still hold open pipes or keep running.
        if (isWin && pid) {
          if (alreadyRequested) return;
          void terminateWindowsTree(pid, 4_000)
            .catch((error: unknown) => {
              if ((error as { code?: unknown }).code === 128 || childClosed) return;
              console.warn(
                `[t3-local-hook] process tree termination failed for ${spec.hookId}: ${String(error)}`,
              );
              child.kill("SIGKILL");
            })
            .finally(finishTreeCleanup);
        } else if (!isWin && pid) {
          if (alreadyRequested) return;
          // Kill entire detached process group (-pid), independently escalating SIGTERM -> SIGKILL
          // even if direct child exits before descendants finish!
          let groupGone = false;
          try {
            process.kill(-pid, "SIGTERM");
          } catch (err: unknown) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (code === "ESRCH") {
              groupGone = true;
            } else {
              try {
                child.kill("SIGTERM");
              } catch {
                // ignore
              }
            }
          }
          if (groupGone) {
            finishTreeCleanup();
            return;
          }
          // Keep the Node event loop alive for this bounded 400ms SIGKILL escalation (NEVER unref!)
          // so explicit shutdown never skips killing surviving descendants (Fixes P1-02).
          killEscalationTimer = setTimeout(() => {
            let sigkillFailed = false;
            try {
              process.kill(-pid, "SIGKILL");
            } catch (err: unknown) {
              const code = (err as NodeJS.ErrnoException | undefined)?.code;
              if (code !== "ESRCH") {
                try {
                  child.kill("SIGKILL");
                } catch (childErr: unknown) {
                  const childCode = (childErr as NodeJS.ErrnoException | undefined)?.code;
                  if (childCode !== "ESRCH") {
                    sigkillFailed = true;
                    console.warn(
                      `[t3-local-hook] failed to SIGKILL process group -${pid} for ${spec.hookId}: ${childCode ?? String(childErr)}`,
                    );
                  }
                }
              }
            }
            // Regardless of kill failure (diagnostic already logged), mark cleanup settled so
            // delayed child `close` releases `activeProcesses` cleanly (Fixes P2-09).
            void sigkillFailed;
            finishTreeCleanup();
          }, 400);
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          finishTreeCleanup();
        }
      };

      const finish = (res: WorkspaceHookResMessage) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.running.delete(msg.reqId);
        resolve(res);
      };

      const markProcessExited = () => {
        childClosed = true;
        maybeReleaseActive();
      };

      this.running.set(msg.reqId, {
        leaseId: msg.leaseId,
        cancel: (reason: string) => {
          killTree();
          finish({
            type: "ws.hook.res",
            reqId: msg.reqId,
            ok: false,
            exitCode: 0,
            stdout: "",
            stderr: "",
            errorMessage: reason,
          });
        },
      });

      const outChunks: Buffer[] = [];
      let outBytes = 0;
      let outTruncated = false;
      const errChunks: Buffer[] = [];
      let errBytes = 0;
      let errTruncated = false;

      child.stdout?.on("data", (c: Buffer) => {
        if (outBytes >= MAX_HOOK_OUTPUT_BYTES) {
          outTruncated = true;
          return;
        }
        if (outBytes + c.length > MAX_HOOK_OUTPUT_BYTES) {
          const remain = MAX_HOOK_OUTPUT_BYTES - outBytes;
          if (remain > 0) {
            outChunks.push(c.subarray(0, remain));
            outBytes += remain;
          }
          outTruncated = true;
          return;
        }
        outChunks.push(c);
        outBytes += c.length;
      });
      child.stderr?.on("data", (c: Buffer) => {
        if (errBytes >= MAX_HOOK_OUTPUT_BYTES) {
          errTruncated = true;
          return;
        }
        if (errBytes + c.length > MAX_HOOK_OUTPUT_BYTES) {
          const remain = MAX_HOOK_OUTPUT_BYTES - errBytes;
          if (remain > 0) {
            errChunks.push(c.subarray(0, remain));
            errBytes += remain;
          }
          errTruncated = true;
          return;
        }
        errChunks.push(c);
        errBytes += c.length;
      });

      const timer = setTimeout(() => {
        killTree();
        finish({
          type: "ws.hook.res",
          reqId: msg.reqId,
          ok: false,
          exitCode: 0,
          stdout: Buffer.concat(outChunks, outBytes).toString("utf8"),
          stderr:
            Buffer.concat(errChunks, errBytes).toString("utf8") +
            `\n[t3-local-hook] timed out after ${timeoutMs}ms\n`,
          errorMessage: `Local hook ${spec.hookId} timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);
      timer.unref?.();

      child.once("error", (err) => {
        markProcessExited();
        finish({
          type: "ws.hook.res",
          reqId: msg.reqId,
          ok: false,
          exitCode: 0,
          stdout: "",
          stderr: err.message,
          errorMessage: err.message,
        });
      });

      child.once("close", (code) => {
        markProcessExited();
        const stdout = Buffer.concat(outChunks, outBytes).toString("utf8");
        let stderr = Buffer.concat(errChunks, errBytes).toString("utf8");
        if (outTruncated || errTruncated) {
          stderr += `\n[t3-local-hook] output truncated at ${MAX_HOOK_OUTPUT_BYTES} bytes\n`;
        }
        finish({
          type: "ws.hook.res",
          reqId: msg.reqId,
          ok: true,
          exitCode: typeof code === "number" ? code : 0,
          stdout,
          stderr,
        });
      });

      try {
        child.stdin?.on("error", () => {});
        child.stdin?.end(enrichedPayload, "utf8");
      } catch {
        // ignore broken pipe if hook exited early
      }
    });
  }
}
