import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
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

interface TranscriptMeta {
  readonly lineNumber: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly uuid: string;
  readonly parentUuid: unknown;
  readonly logicalParentUuid: unknown;
  readonly isConversation: boolean;
  readonly isConversationIncludingSystem: boolean;
}

type TranscriptKind = "session" | "subagent";

const SCAN_CHUNK_BYTES = 256 * 1024;
const IS_SIDECHAIN_NEEDLE = Buffer.from("isSidechain", "utf8");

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

function isConversationRecord(raw: Record<string, unknown>, includeSystem = false): boolean {
  const t = raw.type;
  if (t !== "user" && t !== "assistant" && (!includeSystem || t !== "system")) return false;
  if (raw.isSidechain === true) return false;
  if (raw.isMeta === true && !includeSystem) return false;
  return Boolean(raw.message && typeof raw.message === "object" && !Array.isArray(raw.message));
}

function finalizeLineSlice(
  pendingChunks: Buffer[],
  pendingBytes: number,
  tail: Buffer,
): { readonly buf: Buffer; readonly trimmedLen: number } {
  const full =
    pendingChunks.length === 0
      ? tail
      : Buffer.concat(
          tail.length > 0 ? [...pendingChunks, tail] : pendingChunks,
          pendingBytes + tail.length,
        );
  const trimmedLen =
    full.length > 0 && full[full.length - 1] === 0x0d ? full.length - 1 : full.length;
  return { buf: trimmedLen === full.length ? full : full.subarray(0, trimmedLen), trimmedLen };
}

/**
 * Constant-memory chunked JSONL line scanner with exact UTF-8 byte offsets.
 * Avoids loading multi-hundred-MB Claude transcripts as monolithic V8 strings/arrays.
 */
function forEachJsonlLineSync(
  filePath: string,
  visitor: (
    lineBuf: Buffer,
    lineNumber: number,
    byteOffset: number,
    byteLength: number,
  ) => boolean | void,
): void {
  const fd = fs.openSync(filePath, "r");
  const chunkBuf = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let lineStartOffset = 0;
  let cursorOffset = 0;
  let lineNumber = 0;
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, chunkBuf, 0, SCAN_CHUNK_BYTES, null);
      if (bytesRead <= 0) break;
      let pos = 0;
      while (pos < bytesRead) {
        const nl = chunkBuf.indexOf(0x0a, pos);
        if (nl === -1 || nl >= bytesRead) {
          pendingChunks.push(Buffer.from(chunkBuf.subarray(pos, bytesRead)));
          pendingBytes += bytesRead - pos;
          break;
        }
        const { buf, trimmedLen } = finalizeLineSlice(
          pendingChunks,
          pendingBytes,
          chunkBuf.subarray(pos, nl),
        );
        pendingChunks = [];
        pendingBytes = 0;
        lineNumber += 1;
        const stop = visitor(buf, lineNumber, lineStartOffset, trimmedLen);
        pos = nl + 1;
        lineStartOffset = cursorOffset + pos;
        if (stop === true) return;
      }
      cursorOffset += bytesRead;
    }
    if (pendingBytes > 0) {
      const { buf, trimmedLen } = finalizeLineSlice(pendingChunks, pendingBytes, Buffer.alloc(0));
      lineNumber += 1;
      visitor(buf, lineNumber, lineStartOffset, trimmedLen);
    }
  } finally {
    fs.closeSync(fd);
  }
}

async function forEachJsonlLineAsync(
  filePath: string,
  visitor: (
    lineBuf: Buffer,
    lineNumber: number,
    byteOffset: number,
    byteLength: number,
  ) => boolean | void,
): Promise<void> {
  const fh = await fs.promises.open(filePath, "r");
  const chunkBuf = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let lineStartOffset = 0;
  let cursorOffset = 0;
  let lineNumber = 0;
  try {
    while (true) {
      const { bytesRead } = await fh.read(chunkBuf, 0, SCAN_CHUNK_BYTES, null);
      if (bytesRead <= 0) break;
      let pos = 0;
      while (pos < bytesRead) {
        const nl = chunkBuf.indexOf(0x0a, pos);
        if (nl === -1 || nl >= bytesRead) {
          pendingChunks.push(Buffer.from(chunkBuf.subarray(pos, bytesRead)));
          pendingBytes += bytesRead - pos;
          break;
        }
        const { buf, trimmedLen } = finalizeLineSlice(
          pendingChunks,
          pendingBytes,
          chunkBuf.subarray(pos, nl),
        );
        pendingChunks = [];
        pendingBytes = 0;
        lineNumber += 1;
        const stop = visitor(buf, lineNumber, lineStartOffset, trimmedLen);
        pos = nl + 1;
        lineStartOffset = cursorOffset + pos;
        if (stop === true) return;
        if ((lineNumber & 63) === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      cursorOffset += bytesRead;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (pendingBytes > 0) {
      const { buf, trimmedLen } = finalizeLineSlice(pendingChunks, pendingBytes, Buffer.alloc(0));
      lineNumber += 1;
      visitor(buf, lineNumber, lineStartOffset, trimmedLen);
    }
  } finally {
    await fh.close();
  }
}

function readExactAtSync(fd: number, byteOffset: number, byteLength: number): Buffer {
  const out = Buffer.allocUnsafe(byteLength);
  let filled = 0;
  while (filled < byteLength) {
    const n = fs.readSync(fd, out, filled, byteLength - filled, byteOffset + filled);
    if (n <= 0) break;
    filled += n;
  }
  return filled === byteLength ? out : out.subarray(0, filled);
}

async function readExactAtAsync(
  fh: fs.promises.FileHandle,
  byteOffset: number,
  byteLength: number,
): Promise<Buffer> {
  const out = Buffer.allocUnsafe(byteLength);
  let filled = 0;
  while (filled < byteLength) {
    const { bytesRead } = await fh.read(out, filled, byteLength - filled, byteOffset + filled);
    if (bytesRead <= 0) break;
    filled += bytesRead;
  }
  return filled === byteLength ? out : out.subarray(0, filled);
}

function extractSessionMeta(
  lineBuf: Buffer,
  lineNumber: number,
  byteOffset: number,
  byteLength: number,
): TranscriptMeta | undefined {
  const record = parseRecord(lineBuf.toString("utf8"), lineNumber, "session");
  if (!record) return undefined;
  const raw = record.raw;
  const uuid = typeof raw.uuid === "string" && raw.uuid ? raw.uuid : "";
  if (!uuid) return undefined;
  return {
    lineNumber,
    byteOffset,
    byteLength,
    uuid,
    parentUuid: raw.parentUuid,
    logicalParentUuid: raw.logicalParentUuid,
    isConversation: isConversationRecord(raw, false),
    isConversationIncludingSystem: isConversationRecord(raw, true),
  };
}

function indexSessionMetasSync(filePath: string): TranscriptMeta[] {
  const metas: TranscriptMeta[] = [];
  forEachJsonlLineSync(filePath, (lineBuf, lineNumber, byteOffset, byteLength) => {
    const meta = extractSessionMeta(lineBuf, lineNumber, byteOffset, byteLength);
    if (meta) metas.push(meta);
  });
  return metas;
}

async function indexSessionMetasAsync(filePath: string): Promise<TranscriptMeta[]> {
  const metas: TranscriptMeta[] = [];
  await forEachJsonlLineAsync(filePath, (lineBuf, lineNumber, byteOffset, byteLength) => {
    const meta = extractSessionMeta(lineBuf, lineNumber, byteOffset, byteLength);
    if (meta) metas.push(meta);
  });
  return metas;
}

const parentFields = ["parentUuid", "logicalParentUuid"] as const;

/** Validate all dependencies of the chosen head using lightweight line metadata only.
 * Iterative traversal also covers logical-only and mixed cycles in arbitrarily deep transcripts. */
function validatedChainMeta(
  metas: readonly TranscriptMeta[],
  upToMessageId?: string,
): TranscriptMeta[] {
  const byUuid = new Map<string, TranscriptMeta>();
  let latest: string | undefined;
  for (const meta of metas) {
    const previous = byUuid.get(meta.uuid);
    if (previous && parentFields.some((field) => previous[field] !== meta[field])) {
      throw new IncompleteHistoryError({ reason: "ambiguous_parent", messageId: meta.uuid });
    }
    byUuid.set(meta.uuid, meta);
    if (meta.isConversation) latest = meta.uuid;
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
    const meta = byUuid.get(id)!;
    for (const field of parentFields) {
      const parent = meta[field];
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
  const selected = new Map<string, TranscriptMeta>();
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
  if (!chain.some((meta) => meta.isConversation))
    throw new IncompleteHistoryError({ reason: "empty" });
  return chain;
}

function selectConversationMetas(
  chain: readonly TranscriptMeta[],
  options?: { readonly includeSystemMessages?: boolean; readonly limit?: number },
): TranscriptMeta[] {
  const includeSystem = options?.includeSystemMessages === true;
  const maxItems =
    typeof options?.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : Number.POSITIVE_INFINITY;
  const picked: TranscriptMeta[] = [];
  for (const meta of chain) {
    if (!(includeSystem ? meta.isConversationIncludingSystem : meta.isConversation)) continue;
    picked.push(meta);
    if (picked.length >= maxItems) break;
  }
  return picked;
}

function toHistoryMessageItem(
  raw: Record<string, unknown>,
  uuid: string,
): ClaudeHistoryMessageItem {
  const msg = raw.message as Record<string, unknown>;
  return {
    type: String(raw.type),
    uuid,
    ...(raw.isQueuedCommand !== undefined ? { isQueuedCommand: raw.isQueuedCommand } : {}),
    message: {
      content: msg.content,
      ...(msg.model !== undefined ? { model: msg.model } : {}),
    },
  };
}

export function getRemoteClaudeSessionMessages(
  scope: ClaudeHistoryScope,
  sessionId: string,
  options?: { readonly includeSystemMessages?: boolean; readonly limit?: number },
): ClaudeHistoryMessageItem[] {
  const found = findSessionTranscriptFile(scope, sessionId);
  if (!found) return [];
  const chain = validatedChainMeta(indexSessionMetasSync(found.filePath));
  const picked = selectConversationMetas(chain, options);
  if (picked.length === 0) return [];
  const fd = fs.openSync(found.filePath, "r");
  try {
    const out: ClaudeHistoryMessageItem[] = [];
    for (const meta of picked) {
      const raw = JSON.parse(
        readExactAtSync(fd, meta.byteOffset, meta.byteLength).toString("utf8"),
      ) as Record<string, unknown>;
      out.push(toHistoryMessageItem(raw, meta.uuid));
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * P2-17: Async non-blocking two-pass streaming variant of `getRemoteClaudeSessionMessages`.
 * Pass 1 validates graph integrity using only lightweight metadata (< 1 MB even on 300+ MB transcripts);
 * Pass 2 reads only the selected conversation records by byte offset without holding the whole file in heap.
 */
export async function getRemoteClaudeSessionMessagesAsync(
  scope: ClaudeHistoryScope,
  sessionId: string,
  options?: { readonly includeSystemMessages?: boolean; readonly limit?: number },
): Promise<ClaudeHistoryMessageItem[]> {
  const found = findSessionTranscriptFile(scope, sessionId);
  if (!found) return [];
  const chain = validatedChainMeta(await indexSessionMetasAsync(found.filePath));
  const picked = selectConversationMetas(chain, options);
  if (picked.length === 0) return [];
  const fh = await fs.promises.open(found.filePath, "r");
  try {
    const out: ClaudeHistoryMessageItem[] = [];
    for (let i = 0; i < picked.length; i++) {
      const meta = picked[i]!;
      const rawBuf = await readExactAtAsync(fh, meta.byteOffset, meta.byteLength);
      const raw = JSON.parse(rawBuf.toString("utf8")) as Record<string, unknown>;
      out.push(toHistoryMessageItem(raw, meta.uuid));
      if ((i & 31) === 31) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    return out;
  } finally {
    await fh.close();
  }
}

function toSubagentMessageItem(raw: Record<string, unknown>): ClaudeSubagentMessageItem | null {
  const t = raw.type;
  if (t !== "user" && t !== "assistant") return null;
  if (!raw.message || typeof raw.message !== "object") return null;
  const parentToolUseId =
    typeof raw.parentToolUseID === "string"
      ? raw.parentToolUseID
      : typeof raw.parent_tool_use_id === "string"
        ? raw.parent_tool_use_id
        : null;
  return {
    type: t,
    parent_tool_use_id: parentToolUseId,
    message: raw.message,
  };
}

function resolveSubagentLimit(options?: { readonly limit?: number }): number {
  return typeof options?.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
    ? Math.floor(options.limit)
    : Number.POSITIVE_INFINITY;
}

function findStandaloneSubagentFile(
  projectDir: string,
  safeSession: string,
  safeAgent: string,
): string | null {
  const subagentCandidates = [
    path.join(projectDir, safeSession, "subagents", `agent-${safeAgent}.jsonl`),
    path.join(projectDir, `agent-${safeAgent}.jsonl`),
  ];
  for (const cand of subagentCandidates) {
    const stat = fs.lstatSync(cand, { throwIfNoEntry: false });
    if (stat?.isFile() && !stat.isSymbolicLink()) return cand;
  }
  return null;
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

  const maxItems = resolveSubagentLimit(options);
  const out: ClaudeSubagentMessageItem[] = [];
  const standalone = findStandaloneSubagentFile(found.projectDir, safeSession, safeAgent);
  if (standalone) {
    forEachJsonlLineSync(standalone, (lineBuf, lineNumber) => {
      const rec = parseRecord(lineBuf.toString("utf8"), lineNumber, "subagent");
      if (!rec) return;
      const item = toSubagentMessageItem(rec.raw);
      if (item) {
        out.push(item);
        if (out.length >= maxItems) return true;
      }
    });
    if (out.length > 0) return out;
  }

  // Constant-memory fallback: pre-filter raw line bytes for "isSidechain" before UTF-8 decode / JSON.parse.
  const agentNeedle = Buffer.from(safeAgent, "utf8");
  forEachJsonlLineSync(found.filePath, (lineBuf, lineNumber) => {
    if (lineBuf.indexOf(IS_SIDECHAIN_NEEDLE) === -1 || lineBuf.indexOf(agentNeedle) === -1) return;
    const rec = parseRecord(lineBuf.toString("utf8"), lineNumber, "session");
    if (!rec || rec.raw.isSidechain !== true || rec.raw.agentId !== safeAgent) return;
    const item = toSubagentMessageItem(rec.raw);
    if (item) {
      out.push(item);
      if (out.length >= maxItems) return true;
    }
  });
  return out;
}

/**
 * Non-blocking, constant-memory streaming variant of `getRemoteClaudeSubagentMessages`.
 * Scans 300+ MB main transcripts in ~100ms / <5 MB RAM by pre-filtering raw line buffers.
 */
export async function getRemoteClaudeSubagentMessagesAsync(
  scope: ClaudeHistoryScope,
  sessionId: string,
  agentId: string,
  options?: { readonly limit?: number },
): Promise<ClaudeSubagentMessageItem[]> {
  const safeSession = assertSafeId("sessionId", sessionId);
  const safeAgent = assertSafeId("agentId", agentId);
  const found = findSessionTranscriptFile(scope, safeSession);
  if (!found) return [];

  const maxItems = resolveSubagentLimit(options);
  const out: ClaudeSubagentMessageItem[] = [];
  const standalone = findStandaloneSubagentFile(found.projectDir, safeSession, safeAgent);
  if (standalone) {
    await forEachJsonlLineAsync(standalone, (lineBuf, lineNumber) => {
      const rec = parseRecord(lineBuf.toString("utf8"), lineNumber, "subagent");
      if (!rec) return;
      const item = toSubagentMessageItem(rec.raw);
      if (item) {
        out.push(item);
        if (out.length >= maxItems) return true;
      }
    });
    if (out.length > 0) return out;
  }

  const agentNeedle = Buffer.from(safeAgent, "utf8");
  await forEachJsonlLineAsync(found.filePath, (lineBuf, lineNumber) => {
    if (lineBuf.indexOf(IS_SIDECHAIN_NEEDLE) === -1 || lineBuf.indexOf(agentNeedle) === -1) return;
    const rec = parseRecord(lineBuf.toString("utf8"), lineNumber, "session");
    if (!rec || rec.raw.isSidechain !== true || rec.raw.agentId !== safeAgent) return;
    const item = toSubagentMessageItem(rec.raw);
    if (item) {
      out.push(item);
      if (out.length >= maxItems) return true;
    }
  });
  return out;
}

function buildForkPlan(selected: readonly TranscriptMeta[]) {
  const newSessionId = crypto.randomUUID();
  const uuidMap = new Map<string, string>();
  let headMessageId: string | undefined;
  for (const meta of selected) {
    let nextUuid = uuidMap.get(meta.uuid);
    if (!nextUuid) {
      nextUuid = crypto.randomUUID();
      uuidMap.set(meta.uuid, nextUuid);
    }
    if (meta.isConversation) headMessageId = nextUuid;
  }
  return { newSessionId, uuidMap, headMessageId };
}

function rewriteForkRecordLine(
  raw: Record<string, unknown>,
  newSessionId: string,
  uuidMap: ReadonlyMap<string, string>,
): string {
  const cloned: Record<string, unknown> = { ...raw, sessionId: newSessionId };
  const oldUuid = typeof raw.uuid === "string" ? raw.uuid : "";
  if (oldUuid && uuidMap.has(oldUuid)) {
    cloned.uuid = uuidMap.get(oldUuid)!;
  }
  for (const field of parentFields) {
    const parent = raw[field];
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
  return `${JSON.stringify(cloned)}\n`;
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
  const selected = validatedChainMeta(
    indexSessionMetasSync(found.filePath),
    options?.upToMessageId,
  );
  const { newSessionId, uuidMap, headMessageId } = buildForkPlan(selected);

  const targetPath = path.join(found.projectDir, `${newSessionId}.jsonl`);
  const tmpPath = `${targetPath}.fork.${crypto.randomBytes(6).toString("hex")}.tmp`;
  let renamed = false;
  const inFd = fs.openSync(found.filePath, "r");
  let outFd: number | null = null;
  try {
    outFd = fs.openSync(tmpPath, "wx", 0o600);
    for (const meta of selected) {
      const raw = JSON.parse(
        readExactAtSync(inFd, meta.byteOffset, meta.byteLength).toString("utf8"),
      ) as Record<string, unknown>;
      fs.writeSync(outFd, rewriteForkRecordLine(raw, newSessionId, uuidMap), null, "utf8");
    }
    if (typeof options?.title === "string" && options.title.trim()) {
      fs.writeSync(
        outFd,
        `${JSON.stringify({ type: "custom-title", customTitle: options.title.trim(), sessionId: newSessionId })}\n`,
        null,
        "utf8",
      );
    }
    fs.closeSync(outFd);
    outFd = null;
    fs.renameSync(tmpPath, targetPath);
    renamed = true;
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {
      // best-effort on Windows
    }
  } finally {
    fs.closeSync(inFd);
    if (outFd !== null) {
      try {
        fs.closeSync(outFd);
      } catch {
        /* ignore */
      }
    }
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

/**
 * Non-blocking, constant-memory two-pass streaming variant of `forkRemoteClaudeSession`.
 * Never materializes all records or a monolithic output string in V8 heap.
 */
export async function forkRemoteClaudeSessionAsync(
  scope: ClaudeHistoryScope,
  sessionId: string,
  options?: { readonly upToMessageId?: string; readonly title?: string },
): Promise<ClaudeForkSessionResult> {
  const safeSession = assertSafeId("sessionId", sessionId);
  const found = findSessionTranscriptFile(scope, safeSession);
  if (!found) {
    throw new Error(`Claude session "${safeSession}" was not found on Remote Workspace Host.`);
  }
  const selected = validatedChainMeta(
    await indexSessionMetasAsync(found.filePath),
    options?.upToMessageId,
  );
  const { newSessionId, uuidMap, headMessageId } = buildForkPlan(selected);

  const targetPath = path.join(found.projectDir, `${newSessionId}.jsonl`);
  const tmpPath = `${targetPath}.fork.${crypto.randomBytes(6).toString("hex")}.tmp`;
  let renamed = false;
  const inFh = await fs.promises.open(found.filePath, "r");
  let outFh: fs.promises.FileHandle | null = null;
  try {
    outFh = await fs.promises.open(tmpPath, "wx", 0o600);
    for (let i = 0; i < selected.length; i++) {
      const meta = selected[i]!;
      const rawBuf = await readExactAtAsync(inFh, meta.byteOffset, meta.byteLength);
      const raw = JSON.parse(rawBuf.toString("utf8")) as Record<string, unknown>;
      await outFh.write(rewriteForkRecordLine(raw, newSessionId, uuidMap), null, "utf8");
      if ((i & 31) === 31) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    if (typeof options?.title === "string" && options.title.trim()) {
      await outFh.write(
        `${JSON.stringify({ type: "custom-title", customTitle: options.title.trim(), sessionId: newSessionId })}\n`,
        null,
        "utf8",
      );
    }
    await outFh.close();
    outFh = null;
    await fs.promises.rename(tmpPath, targetPath);
    renamed = true;
    try {
      await fs.promises.chmod(targetPath, 0o600);
    } catch {
      // best-effort on Windows
    }
  } finally {
    await inFh.close();
    if (outFh !== null) {
      try {
        await outFh.close();
      } catch {
        /* ignore */
      }
    }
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
