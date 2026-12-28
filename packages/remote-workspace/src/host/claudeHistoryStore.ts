import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { computePersistentWorkspaceDir } from "./accountAuthSync.ts";

export interface ClaudeHistoryScope {
  readonly workspaceRootDir: string;
  readonly accountId: string;
  readonly deviceId: string;
  readonly workspaceKey?: string | undefined;
}

export interface ClaudeHistoryMessageItem {
  readonly type: string;
  readonly uuid: string;
  readonly isQueuedCommand?: unknown;
  readonly message: {
    readonly content: unknown;
    readonly model?: unknown;
  };
}

export interface ClaudeSubagentMessageItem {
  readonly type: string;
  readonly parent_tool_use_id: string | null;
  readonly message: unknown;
}

export interface ClaudeForkSessionResult {
  readonly sessionId: string;
  readonly headMessageId?: string;
}

export type ClaudeHistoryRequest =
  | {
      readonly method: "getSessionMessages";
      readonly sessionId: string;
      readonly options?: {
        readonly dir?: string;
        readonly includeSystemMessages?: boolean;
        readonly limit?: number;
      };
    }
  | {
      readonly method: "getSubagentMessages";
      readonly sessionId: string;
      readonly options: {
        readonly agentId: string;
        readonly dir?: string;
        readonly limit?: number;
      };
    }
  | {
      readonly method: "forkSession";
      readonly sessionId: string;
      readonly options?: {
        readonly dir?: string;
        readonly upToMessageId?: string;
        readonly title?: string;
      };
    };

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function assertSafeId(label: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || !SAFE_ID_RE.test(trimmed)) {
    throw new Error(`Invalid Claude history ${label}`);
  }
  return trimmed;
}

/**
 * Records non-secret ownership metadata inside a persistent workspace directory so
 * session-ID-only history lookups (e.g. moved project fork) stay strictly scoped to
 * the authenticated `(engine, accountId, deviceId)`.
 */
export function writeWorkspaceOwnerMetadata(
  workspaceBaseDir: string,
  meta: {
    readonly engine: string;
    readonly accountId: string;
    readonly deviceId: string;
    readonly workspaceKey: string;
  },
): void {
  try {
    fs.mkdirSync(workspaceBaseDir, { recursive: true, mode: 0o700 });
    const ownerFile = path.join(workspaceBaseDir, ".owner.json");
    const payload = JSON.stringify({
      engine: meta.engine,
      accountId: meta.accountId.trim().toLowerCase() || "default",
      deviceId: meta.deviceId,
      workspaceKey: meta.workspaceKey,
    });
    fs.writeFileSync(ownerFile, payload, { encoding: "utf8", mode: 0o600 });
  } catch {
    // best-effort metadata
  }
}

function collectScopedClaudeProjectDirs(scope: ClaudeHistoryScope): string[] {
  const root = path.resolve(scope.workspaceRootDir);
  if (!root || !fs.existsSync(root)) return [];
  const cleanAccount = (scope.accountId || "default").trim().toLowerCase() || "default";
  const dirs: string[] = [];
  const seen = new Set<string>();

  const addProjectsRoot = (wsDir: string) => {
    const projectsRoot = path.join(wsDir, "claude_projects");
    if (!fs.existsSync(projectsRoot)) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(projectsRoot, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
      const full = path.join(projectsRoot, ent.name);
      if (!seen.has(full)) {
        seen.add(full);
        dirs.push(full);
      }
    }
  };

  // 1. Exact workspaceKey match first using the SINGLE shared hash formula from accountAuthSync.ts
  //    (fixes P1-02 legacy workspaces without .owner.json, and backfills .owner.json on verified hit!)
  if (scope.workspaceKey && scope.workspaceKey.trim()) {
    const cleanKey = scope.workspaceKey.trim();
    const wsDir = computePersistentWorkspaceDir({
      workspaceRootDir: root,
      engine: "claude",
      accountId: cleanAccount,
      deviceId: scope.deviceId,
      workspaceKey: cleanKey,
    });
    if (fs.existsSync(path.join(wsDir, "claude_projects"))) {
      const ownerFile = path.join(wsDir, ".owner.json");
      if (!fs.existsSync(ownerFile)) {
        writeWorkspaceOwnerMetadata(wsDir, {
          engine: "claude",
          accountId: cleanAccount,
          deviceId: scope.deviceId,
          workspaceKey: cleanKey,
        });
      }
      addProjectsRoot(wsDir);
    }
  }

  // 2. Scoped fallback across workspaces owned by the EXACT same (claude, accountId, deviceId)
  let wsEnts: fs.Dirent[];
  try {
    wsEnts = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return dirs;
  }
  for (const ent of wsEnts) {
    if (ent.isSymbolicLink() || !ent.isDirectory() || !ent.name.startsWith("ws_")) continue;
    const wsDir = path.join(root, ent.name);
    const ownerFile = path.join(wsDir, ".owner.json");
    try {
      const st = fs.lstatSync(ownerFile);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 8192) continue;
      const parsed = JSON.parse(fs.readFileSync(ownerFile, "utf8")) as Record<string, unknown>;
      if (
        parsed.engine === "claude" &&
        typeof parsed.accountId === "string" &&
        parsed.accountId.trim().toLowerCase() === cleanAccount &&
        parsed.deviceId === scope.deviceId
      ) {
        addProjectsRoot(wsDir);
      }
    } catch {
      // ignore unowned/malformed dirs
    }
  }
  return dirs;
}

function findSessionTranscriptFile(
  scope: ClaudeHistoryScope,
  sessionId: string,
): { filePath: string; projectDir: string } | null {
  const safeId = assertSafeId("sessionId", sessionId);
  const projectDirs = collectScopedClaudeProjectDirs(scope);
  for (const dir of projectDirs) {
    const candidate = path.join(dir, `${safeId}.jsonl`);
    try {
      const st = fs.lstatSync(candidate);
      if (!st.isSymbolicLink() && st.isFile()) {
        return { filePath: candidate, projectDir: dir };
      }
    } catch {
      // continue searching
    }
  }
  return null;
}

interface RawTranscriptRecord {
  readonly raw: Record<string, unknown>;
}

function readJsonlRecords(filePath: string): RawTranscriptRecord[] {
  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.split(/\r?\n/);
  const records: RawTranscriptRecord[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        records.push({ raw: parsed as Record<string, unknown> });
      }
    } catch {
      // skip partial/corrupt trailing line
    }
  }
  return records;
}

function isConversationRecord(raw: Record<string, unknown>, includeSystem = false): boolean {
  const t = raw.type;
  if (t !== "user" && t !== "assistant" && (!includeSystem || t !== "system")) return false;
  if (raw.isSidechain === true) return false;
  if (raw.isMeta === true && !includeSystem) return false;
  return Boolean(raw.message && typeof raw.message === "object" && !Array.isArray(raw.message));
}

function extractLinearChain(
  records: ReadonlyArray<RawTranscriptRecord>,
  upToMessageId?: string,
): RawTranscriptRecord[] {
  const byUuid = new Map<string, RawTranscriptRecord>();
  const orderedWithUuid: RawTranscriptRecord[] = [];
  for (const rec of records) {
    const uuid = typeof rec.raw.uuid === "string" ? rec.raw.uuid : "";
    if (uuid) {
      byUuid.set(uuid, rec);
      orderedWithUuid.push(rec);
    }
  }
  if (orderedWithUuid.length === 0) return [];

  let leaf: RawTranscriptRecord | undefined;
  if (upToMessageId) {
    leaf = byUuid.get(upToMessageId);
    if (!leaf) {
      throw new Error(`Message "${upToMessageId}" was not found in Claude session transcript.`);
    }
  } else {
    // Pick the latest non-sidechain conversation record (falling back to latest uuid record)
    for (let i = orderedWithUuid.length - 1; i >= 0; i--) {
      if (isConversationRecord(orderedWithUuid[i]!.raw, false)) {
        leaf = orderedWithUuid[i];
        break;
      }
    }
    leaf ??= orderedWithUuid[orderedWithUuid.length - 1];
  }
  if (!leaf) return [];

  const chain: RawTranscriptRecord[] = [];
  const visited = new Set<string>();
  let cur: RawTranscriptRecord | undefined = leaf;
  while (cur) {
    const uuid = typeof cur.raw.uuid === "string" ? cur.raw.uuid : "";
    if (uuid && visited.has(uuid)) break;
    if (uuid) visited.add(uuid);
    chain.push(cur);
    const parentId: string =
      typeof cur.raw.parentUuid === "string" && cur.raw.parentUuid
        ? cur.raw.parentUuid
        : typeof cur.raw.logicalParentUuid === "string" && cur.raw.logicalParentUuid
          ? cur.raw.logicalParentUuid
          : "";
    cur = parentId ? byUuid.get(parentId) : undefined;
  }
  chain.reverse();
  return chain;
}

async function readJsonlRecordsAsync(filePath: string): Promise<RawTranscriptRecord[]> {
  const records: RawTranscriptRecord[] = [];
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let processed = 0;
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (trimmed) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            records.push({ raw: parsed as Record<string, unknown> });
          }
        } catch {
          // skip partial/corrupt trailing line
        }
      }
      processed += 1;
      if ((processed & 255) === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return records;
}

function buildConversationMessages(
  records: ReadonlyArray<RawTranscriptRecord>,
  options?: { readonly includeSystemMessages?: boolean; readonly limit?: number },
): ClaudeHistoryMessageItem[] {
  const chain = extractLinearChain(records);
  const includeSystem = options?.includeSystemMessages === true;
  const out: ClaudeHistoryMessageItem[] = [];
  const maxItems =
    typeof options?.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : Number.POSITIVE_INFINITY;
  for (const rec of chain) {
    if (!isConversationRecord(rec.raw, includeSystem)) continue;
    const uuid = typeof rec.raw.uuid === "string" ? rec.raw.uuid : "";
    if (!uuid) continue;
    const msg = rec.raw.message as Record<string, unknown>;
    out.push({
      type: String(rec.raw.type),
      uuid,
      ...(rec.raw.isQueuedCommand !== undefined
        ? { isQueuedCommand: rec.raw.isQueuedCommand }
        : {}),
      message: {
        content: msg.content,
        ...(msg.model !== undefined ? { model: msg.model } : {}),
      },
    });
    if (out.length >= maxItems) break;
  }
  return out;
}

export function getRemoteClaudeSessionMessages(
  scope: ClaudeHistoryScope,
  sessionId: string,
  options?: { readonly includeSystemMessages?: boolean; readonly limit?: number },
): ClaudeHistoryMessageItem[] {
  const found = findSessionTranscriptFile(scope, sessionId);
  if (!found) return [];
  const records = readJsonlRecords(found.filePath);
  return buildConversationMessages(records, options);
}

/**
 * P2-17: Async non-blocking variant of `getRemoteClaudeSessionMessages` that streams JSONL lines
 * and yields periodically so large 20+ MB transcripts never stall the Host event loop / heartbeats.
 */
export async function getRemoteClaudeSessionMessagesAsync(
  scope: ClaudeHistoryScope,
  sessionId: string,
  options?: { readonly includeSystemMessages?: boolean; readonly limit?: number },
): Promise<ClaudeHistoryMessageItem[]> {
  const found = findSessionTranscriptFile(scope, sessionId);
  if (!found) return [];
  const records = await readJsonlRecordsAsync(found.filePath);
  return buildConversationMessages(records, options);
}

export function getRemoteClaudeSubagentMessages(
  scope: ClaudeHistoryScope,
  sessionId: string,
  agentId: string,
  options?: { readonly limit?: number },
): ClaudeSubagentMessageItem[] {
  const safeSession = assertSafeId("sessionId", sessionId);
  const safeAgent = assertSafeId("agentId", agentId);
  const found = findSessionTranscriptFile(scope, safeSession);
  if (!found) return [];

  const subagentCandidates = [
    path.join(found.projectDir, safeSession, "subagents", `agent-${safeAgent}.jsonl`),
    path.join(found.projectDir, `agent-${safeAgent}.jsonl`),
  ];
  let records: RawTranscriptRecord[] = [];
  for (const cand of subagentCandidates) {
    try {
      const st = fs.lstatSync(cand);
      if (!st.isSymbolicLink() && st.isFile()) {
        records = readJsonlRecords(cand);
        break;
      }
    } catch {
      // try next
    }
  }
  if (records.length === 0) {
    // Fallback: filter sidechain entries in the main session JSONL matching agentId
    records = readJsonlRecords(found.filePath).filter(
      (r) => r.raw.isSidechain === true && r.raw.agentId === safeAgent,
    );
  }

  const out: ClaudeSubagentMessageItem[] = [];
  for (const rec of records) {
    const t = rec.raw.type;
    if (t !== "user" && t !== "assistant") continue;
    if (!rec.raw.message || typeof rec.raw.message !== "object") continue;
    const parentToolUseId =
      typeof rec.raw.parentToolUseID === "string"
        ? rec.raw.parentToolUseID
        : typeof rec.raw.parent_tool_use_id === "string"
          ? rec.raw.parent_tool_use_id
          : null;
    out.push({
      type: t,
      parent_tool_use_id: parentToolUseId,
      message: rec.raw.message,
    });
  }
  if (typeof options?.limit === "number" && Number.isFinite(options.limit) && options.limit > 0) {
    return out.slice(0, Math.floor(options.limit));
  }
  return out;
}

export function forkRemoteClaudeSession(
  scope: ClaudeHistoryScope,
  sessionId: string,
  options?: { readonly upToMessageId?: string; readonly title?: string },
): ClaudeForkSessionResult {
  const safeSession = assertSafeId("sessionId", sessionId);
  const found = findSessionTranscriptFile(scope, safeSession);
  if (!found) {
    throw new Error(`Claude session "${safeSession}" was not found on Remote Workspace Host.`);
  }
  const records = readJsonlRecords(found.filePath);
  const selected = extractLinearChain(records, options?.upToMessageId);
  if (selected.length === 0) {
    throw new Error(`Claude session "${safeSession}" has no messages to fork.`);
  }

  const newSessionId = crypto.randomUUID();
  const uuidMap = new Map<string, string>();
  for (const rec of selected) {
    const oldUuid = typeof rec.raw.uuid === "string" ? rec.raw.uuid : "";
    if (oldUuid && !uuidMap.has(oldUuid)) {
      uuidMap.set(oldUuid, crypto.randomUUID());
    }
  }

  const lines: string[] = [];
  let headMessageId: string | undefined;
  for (const rec of selected) {
    const cloned: Record<string, unknown> = { ...rec.raw, sessionId: newSessionId };
    const oldUuid = typeof rec.raw.uuid === "string" ? rec.raw.uuid : "";
    if (oldUuid && uuidMap.has(oldUuid)) {
      const nextUuid = uuidMap.get(oldUuid)!;
      cloned.uuid = nextUuid;
      if (isConversationRecord(rec.raw, false)) {
        headMessageId = nextUuid;
      }
    }
    if (typeof rec.raw.parentUuid === "string" && rec.raw.parentUuid) {
      cloned.parentUuid = uuidMap.get(rec.raw.parentUuid) ?? null;
    }
    if (typeof rec.raw.logicalParentUuid === "string" && rec.raw.logicalParentUuid) {
      cloned.logicalParentUuid = uuidMap.get(rec.raw.logicalParentUuid) ?? null;
    }
    lines.push(JSON.stringify(cloned));
  }

  if (typeof options?.title === "string" && options.title.trim()) {
    lines.push(
      JSON.stringify({
        type: "custom-title",
        customTitle: options.title.trim(),
        sessionId: newSessionId,
      }),
    );
  }

  const targetPath = path.join(found.projectDir, `${newSessionId}.jsonl`);
  const tmpPath = `${targetPath}.fork.${crypto.randomBytes(6).toString("hex")}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(tmpPath, `${lines.join("\n")}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    fs.renameSync(tmpPath, targetPath);
    renamed = true;
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {
      // best-effort on Windows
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

  return {
    sessionId: newSessionId,
    ...(headMessageId ? { headMessageId } : {}),
  };
}
