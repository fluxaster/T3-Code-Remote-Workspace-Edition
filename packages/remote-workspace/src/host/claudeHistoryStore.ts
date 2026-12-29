import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import {
  computePersistentWorkspaceDir,
  ownedWorkspaceDirectories,
  writeWorkspaceOwnerMetadata,
} from "./persistentWorkspace.ts";
export { writeWorkspaceOwnerMetadata } from "./persistentWorkspace.ts";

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

interface HistoryDiagnostic {
  reason:
    | "missing_parent"
    | "cycle"
    | "corrupt_record"
    | "invalid_parent"
    | "ambiguous_parent"
    | "empty";
  line?: number;
  messageId?: string;
  missingNodeId?: string;
}

export class IncompleteHistoryError extends Error {
  readonly diagnostic: HistoryDiagnostic;
  readonly code = "HISTORY_INCOMPLETE";

  constructor(diagnostic: HistoryDiagnostic) {
    super(
      `HISTORY_INCOMPLETE: ${diagnostic.reason}` +
        (diagnostic.missingNodeId ? ` (missing ${diagnostic.missingNodeId})` : "") +
        (diagnostic.line !== undefined ? ` at line ${diagnostic.line}` : ""),
    );
    this.diagnostic = diagnostic;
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
    if (
      !fs.lstatSync(wsDir, { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(projectsRoot, { throwIfNoEntry: false })?.isDirectory()
    )
      return;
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

  // Prefer the workspace selected by the same resolver as the active session.
  if (scope.workspaceKey && scope.workspaceKey.trim()) {
    const cleanKey = scope.workspaceKey.trim();
    const wsDir = computePersistentWorkspaceDir({
      workspaceRootDir: root,
      engine: "claude",
      accountId: cleanAccount,
      deviceId: scope.deviceId,
      workspaceKey: cleanKey,
    });
    if (
      fs.lstatSync(wsDir, { throwIfNoEntry: false })?.isDirectory() &&
      fs.lstatSync(path.join(wsDir, "claude_projects"), { throwIfNoEntry: false })?.isDirectory()
    ) {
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
  for (const entry of ownedWorkspaceDirectories({
    workspaceRootDir: root,
    accountId: cleanAccount,
    engine: "claude",
    deviceId: scope.deviceId,
  }))
    addProjectsRoot(entry.dir);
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

type TranscriptKind = "session" | "subagent";

function parseRecord(
  line: string,
  lineNumber: number,
  kind: TranscriptKind,
): RawTranscriptRecord | undefined {
  if (!line.trim()) return;
  const corrupt = () => new IncompleteHistoryError({ reason: "corrupt_record", line: lineNumber });
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw corrupt();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw corrupt();
  const raw = parsed as Record<string, unknown>;
  // Standalone subagent rows can have a parent tool ID instead of a UUID.
  if (
    kind === "session" &&
    (raw.type === "user" || raw.type === "assistant") &&
    raw.isSidechain !== true &&
    (typeof raw.uuid !== "string" ||
      !raw.uuid ||
      !raw.message ||
      typeof raw.message !== "object" ||
      Array.isArray(raw.message))
  )
    throw corrupt();
  return { raw };
}

function readJsonlRecords(
  filePath: string,
  kind: TranscriptKind = "session",
): RawTranscriptRecord[] {
  const records: RawTranscriptRecord[] = [];
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const record = parseRecord(line, index + 1, kind);
    if (record) records.push(record);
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

const parentFields = ["parentUuid", "logicalParentUuid"] as const;

/** Validate all dependencies of the chosen head. Iterative traversal also
 * covers logical-only and mixed cycles in arbitrarily deep transcripts. */
function validatedChain(
  records: readonly RawTranscriptRecord[],
  upToMessageId?: string,
): RawTranscriptRecord[] {
  const byUuid = new Map<string, RawTranscriptRecord>();
  let latest: string | undefined;
  for (const rec of records) {
    const id = rec.raw.uuid;
    if (typeof id !== "string" || !id) continue;
    const previous = byUuid.get(id);
    if (previous && parentFields.some((field) => previous.raw[field] !== rec.raw[field])) {
      throw new IncompleteHistoryError({ reason: "ambiguous_parent", messageId: id });
    }
    byUuid.set(id, rec);
    if (isConversationRecord(rec.raw)) latest = id;
  }
  const head = upToMessageId || latest;
  if (!head) throw new IncompleteHistoryError({ reason: "empty" });
  if (!byUuid.has(head))
    throw new Error(`Message "${head}" was not found in Claude session transcript.`);

  const visiting = new Set<string>();
  const parents = new Map<string, string[]>();
  const stack = [head];
  while (stack.length) {
    const id = stack[stack.length - 1]!;
    if (visiting.has(id)) {
      visiting.delete(id);
      stack.pop();
      continue;
    }
    if (parents.has(id)) {
      stack.pop();
      continue;
    }
    visiting.add(id);
    const refs: string[] = [];
    const { raw } = byUuid.get(id)!;
    for (const field of parentFields) {
      const parent = raw[field];
      if (parent == null || parent === "") continue;
      if (typeof parent !== "string") {
        throw new IncompleteHistoryError({ reason: "invalid_parent", messageId: id });
      }
      if (!byUuid.has(parent)) {
        throw new IncompleteHistoryError({
          reason: "missing_parent",
          messageId: id,
          missingNodeId: parent,
        });
      }
      if (visiting.has(parent))
        throw new IncompleteHistoryError({ reason: "cycle", messageId: parent });
      refs.push(parent);
      if (!parents.has(parent)) stack.push(parent);
    }
    parents.set(id, refs);
  }

  // Physical ancestry defines the branch. The logical parent can skip back
  // within that branch or serve as the only link at a compaction boundary.
  const selected = new Map<string, RawTranscriptRecord>();
  for (let id: string | undefined = head; id; id = parents.get(id)?.[0])
    selected.set(id, byUuid.get(id)!);
  for (const id of selected.keys()) {
    for (const parent of parents.get(id)!) {
      if (!selected.has(parent)) {
        throw new IncompleteHistoryError({
          reason: "missing_parent",
          messageId: id,
          missingNodeId: parent,
        });
      }
    }
  }
  const chain = [...selected.values()].reverse();
  if (!chain.some((rec) => isConversationRecord(rec.raw)))
    throw new IncompleteHistoryError({ reason: "empty" });
  return chain;
}

async function readJsonlRecordsAsync(filePath: string): Promise<RawTranscriptRecord[]> {
  const records: RawTranscriptRecord[] = [];
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let processed = 0;
  try {
    for await (const line of rl) {
      const record = parseRecord(line, processed + 1, "session");
      if (record) records.push(record);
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
  const chain = validatedChain(records);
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
    const stat = fs.lstatSync(cand, { throwIfNoEntry: false });
    if (stat?.isFile() && !stat.isSymbolicLink()) {
      records = readJsonlRecords(cand, "subagent");
      break;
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
  const selected = validatedChain(readJsonlRecords(found.filePath), options?.upToMessageId);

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
    for (const field of parentFields) {
      const parent = rec.raw[field];
      if (typeof parent !== "string" || !parent) continue;
      const mapped = uuidMap.get(parent);
      if (!mapped)
        throw new IncompleteHistoryError({
          reason: "missing_parent",
          messageId: oldUuid,
          missingNodeId: parent,
        });
      cloned[field] = mapped;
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
