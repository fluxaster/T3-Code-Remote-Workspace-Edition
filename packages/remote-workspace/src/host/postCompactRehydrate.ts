import { isActiveTaskStatus } from "../shared/taskStatus.ts";
import { shouldTrackWorkspaceFileForRehydrate } from "../shared/rehydrateFiles.ts";
export { shouldTrackWorkspaceFileForRehydrate };
import type { RuntimeMode } from "../protocol/types.ts";

/**
 * Reserved Host-internal hookId for Claude Code `SessionStart` (`matcher: "compact"`).
 * Starts with `__` so it can NEVER collide with client-supplied `hk_0..hk_N` descriptors
 * (which must start with `[a-z0-9]`).
 */
export const POST_COMPACT_REHYDRATE_HOOK_ID = "__t3_post_compact_rehydrate__";

export const MAX_REHYDRATE_TRACKED_FILES = 16;
export const MAX_REHYDRATE_INJECT_FILES = 5;
export const MAX_REHYDRATE_ATTEMPTS = 12;
export const MAX_REHYDRATE_LINES_PER_FILE = 120;
export const MAX_REHYDRATE_BYTES_PER_FILE = 4_500;
/** Strictly below Claude Code's 10,000-character hook additionalContext cap (Fixes P1-01) */
export const MAX_REHYDRATE_TOTAL_CHARS = 9_500;
export const MAX_REHYDRATE_TOTAL_BYTES = 28_000;
export const POST_COMPACT_REHYDRATE_BUDGET_MS = 10_000;

export type SupportedTextEncoding = "utf-8" | "gb18030" | "gbk" | "utf-16le";

export interface RecentWorkspaceFileEntry {
  /** Exact path argument previously accepted by the client workspace tool */
  path: string;
  /** Canonical dedup key */
  key: string;
  /** Highest-priority action seen for this file (edit/write never downgraded by later read) */
  action: "read" | "edit" | "write";
  lastTouchedMs: number;
  /** Monotonic sequence tie-breaker for same-millisecond touches (Fixes P2-04) */
  touchSeq: number;
  readCount: number;
  editCount: number;
  /** Optional focused line range remembered from the latest ranged workspace_read_file */
  startLine?: number;
  endLine?: number;
  /** Optional explicit text encoding preserved from latest successful read (Fixes P2-03) */
  encoding?: SupportedTextEncoding;
}

function normalizeWorkspaceTrackKey(rawPath: string): string {
  const unified = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
  // Case-insensitive dedup for Windows drive paths; preserve exact case for POSIX paths
  return /^[a-z]:\//i.test(unified) ? unified.toLowerCase() : unified;
}

function normalizeTextEncoding(raw: unknown): SupportedTextEncoding | undefined {
  if (raw === "utf-8" || raw === "gb18030" || raw === "gbk" || raw === "utf-16le") {
    return raw;
  }
  return undefined;
}

/**
 * Host-side pre-filter to avoid unnecessary RPCs for obvious outside-workspace absolute paths
 * in non-full-access modes. Authoritative enforcement ALSO happens on the client via
 * `silentIfApprovalRequired: true` (Fixes P1-04).
 */
export function isSafeAutoRehydrateReadPath(rawPath: string, runtimeMode: RuntimeMode): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return false;
  if (runtimeMode === "full-access") return true;
  if (trimmed.startsWith("@")) return true;
  if (/^[a-z]:[\\/]/i.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\\\")) {
    return false;
  }
  const parts = trimmed.replace(/\\/g, "/").split("/");
  if (parts.includes("..")) return false;
  return true;
}

/**
 * Defensive verification that a `SessionStart` hook payload actually came from compaction
 * (`source === "compact"`), ensuring zero accidental injection on startup/resume/clear!
 */
export function isCompactSessionStartPayload(rawPayloadJson: string): boolean {
  if (!rawPayloadJson || !rawPayloadJson.trim()) return false;
  try {
    const parsed = JSON.parse(rawPayloadJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    return parsed.source === "compact";
  } catch {
    return false;
  }
}

/**
 * Per-lease pure in-memory LRU tracker of recently touched workspace text files.
 * Zero disk I/O, zero tool schema changes, zero impact on non-compacted turns.
 */
export class LeaseFileActivityTracker {
  private readonly entries = new Map<string, RecentWorkspaceFileEntry>();
  private nextSeq = 1;

  recordTouch(
    tool: string,
    args: Record<string, unknown> | undefined,
    canonicalPath?: string,
    nowMs = Date.now(),
    resolvedEncoding?: unknown,
  ): void {
    if (
      tool !== "workspace_read_file" &&
      tool !== "workspace_edit_file" &&
      tool !== "workspace_write_file"
    ) {
      return;
    }
    const rawPath =
      (typeof canonicalPath === "string" && canonicalPath.trim() ? canonicalPath.trim() : "") ||
      (typeof args?.path === "string" ? args.path.trim() : "");
    if (!shouldTrackWorkspaceFileForRehydrate(rawPath)) return;

    const key = normalizeWorkspaceTrackKey(rawPath);
    const action: "read" | "edit" | "write" =
      tool === "workspace_edit_file" ? "edit" : tool === "workspace_write_file" ? "write" : "read";

    const startLine =
      tool === "workspace_read_file" &&
      typeof args?.startLine === "number" &&
      Number.isInteger(args.startLine) &&
      args.startLine >= 1
        ? args.startLine
        : undefined;
    const endLine =
      tool === "workspace_read_file" &&
      typeof args?.endLine === "number" &&
      Number.isInteger(args.endLine) &&
      args.endLine >= 1
        ? args.endLine
        : undefined;
    const encoding =
      normalizeTextEncoding(resolvedEncoding) ?? normalizeTextEncoding(args?.encoding);

    const seq = this.nextSeq++;
    const existing = this.entries.get(key);
    if (existing) {
      existing.path = rawPath;
      existing.lastTouchedMs = nowMs;
      existing.touchSeq = seq;
      if (encoding) existing.encoding = encoding;
      if (action === "read") {
        existing.readCount += 1;
        if (startLine !== undefined) {
          existing.startLine = startLine;
          if (endLine !== undefined) {
            existing.endLine = endLine;
          } else {
            delete existing.endLine;
          }
        } else {
          delete existing.startLine;
          delete existing.endLine;
        }
      } else {
        existing.action = action;
        existing.editCount += 1;
        delete existing.startLine;
        delete existing.endLine;
      }
      this.entries.delete(key);
      this.entries.set(key, existing);
    } else {
      const next: RecentWorkspaceFileEntry = {
        path: rawPath,
        key,
        action,
        lastTouchedMs: nowMs,
        touchSeq: seq,
        readCount: action === "read" ? 1 : 0,
        editCount: action === "read" ? 0 : 1,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(encoding ? { encoding } : {}),
      };
      this.entries.set(key, next);
    }

    while (this.entries.size > MAX_REHYDRATE_TRACKED_FILES) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  /** Newest first, with ranges frozen while asynchronous reads are in progress. */
  getRecentEntries(): RecentWorkspaceFileEntry[] {
    return [...this.entries.values()].reverse().map((entry) => ({ ...entry }));
  }

  /**
   * Returns tracked entries sorted with recently modified files first, then most recently touched
   * (using monotonic `touchSeq` as tie-breaker for same-millisecond records — Fixes P2-04).
   */
  getPrioritizedEntries(limit = MAX_REHYDRATE_TRACKED_FILES): RecentWorkspaceFileEntry[] {
    return this.getRecentEntries()
      .sort((a, b) => {
        const aMod = a.editCount > 0 ? 1 : 0;
        const bMod = b.editCount > 0 ? 1 : 0;
        if (aMod !== bMod) return bMod - aMod;
        if (b.lastTouchedMs !== a.lastTouchedMs) return b.lastTouchedMs - a.lastTouchedMs;
        return b.touchSeq - a.touchSeq;
      })
      .slice(0, limit);
  }
}

export interface RehydratedBackgroundTask {
  taskId: string;
  status: string;
  command: string;
  elapsedSec?: number;
  exitCode?: number | null;
  startedAtMs?: number;
  finishedAtMs?: number;
}

export interface RehydratedFileSnippet {
  path: string;
  action: "read" | "edit" | "write";
  editCount: number;
  startLine: number;
  endLine?: number;
  totalLines?: number;
  truncated?: boolean;
  content?: string;
  note?: string;
}

/**
 * Picks a Markdown code fence guaranteed to be strictly longer than any consecutive backtick run
 * inside `content` (Fixes P2-01).
 */
export function chooseSafeMarkdownFence(content: string): string {
  let maxRun = 0;
  let curRun = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 96 /* '`' */) {
      curRun += 1;
      if (curRun > maxRun) maxRun = curRun;
    } else {
      curRun = 0;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

function truncateByCharAndByteBudget(
  text: string,
  maxChars: number,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars && Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  if (maxChars <= 0 || maxBytes <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  let chars = 0;
  let bytes = 0;
  let cutIdx = 0;
  for (const ch of text) {
    const chChars = ch.length;
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (chars + chChars > maxChars || bytes + chBytes > maxBytes) break;
    chars += chChars;
    bytes += chBytes;
    cutIdx += chChars;
  }
  return { text: text.slice(0, cutIdx), truncated: true };
}

/**
 * Formats rehydrated workspace file anchors into a compact, high-signal `additionalContext` string
 * strictly bounded by BOTH `maxTotalChars` (default 9,500 — safely under Claude Code's 10,000-char
 * hook limit, Fixes P1-01) AND `maxTotalBytes` (default 28,000, Fixes P2-04).
 *
 * Uses fair multi-file quota allocation so all 5 active files receive meaningful snippets rather
 * than letting file #1 exhaust the entire budget.
 */
export function formatPostCompactRehydrateContext(opts: {
  allTracked: ReadonlyArray<RecentWorkspaceFileEntry>;
  snippets: ReadonlyArray<RehydratedFileSnippet>;
  activeTasks?: ReadonlyArray<RehydratedBackgroundTask>;
  maxTotalChars?: number;
  maxTotalBytes?: number;
}): string {
  const activeTasks = opts.activeTasks ?? [];
  if (opts.allTracked.length === 0 && activeTasks.length === 0) return "";
  const charBudget = Math.max(0, Math.min(opts.maxTotalChars ?? MAX_REHYDRATE_TOTAL_CHARS, 9_800));
  const byteBudget = Math.max(0, Math.min(opts.maxTotalBytes ?? MAX_REHYDRATE_TOTAL_BYTES, 32_000));

  const headerText = "<post-compact-rehydration>\n";
  const closingTag = "</post-compact-rehydration>";
  const closingChars = closingTag.length;
  const closingBytes = Buffer.byteLength(closingTag, "utf8");
  const minPayload = activeTasks.length ? 1 : 64;
  const minChars = headerText.length + closingChars + minPayload;
  const minBytes = Buffer.byteLength(headerText, "utf8") + closingBytes + minPayload;
  // P2-R2-03: Never exceed caller's small custom budget; return empty if minimum wrapper does not fit!
  if (charBudget < minChars || byteBudget < minBytes) {
    return "";
  }

  let body = headerText;
  // Reserve complete task IDs before the index and file content. Only completed
  // tasks compete for space left over after the file snippets.
  const running = activeTasks
    .filter((task) => isActiveTaskStatus(task.status))
    .sort((left, right) => (right.startedAtMs ?? 0) - (left.startedAtMs ?? 0));
  const appendTasks = (tasks: readonly RehydratedBackgroundTask[]) => {
    for (const [index, task] of tasks.entries()) {
      const elapsed =
        typeof task.elapsedSec === "number" && Number.isFinite(task.elapsedSec)
          ? `, ${Math.max(0, Math.round(task.elapsedSec))}s`
          : "";
      const exit = typeof task.exitCode === "number" ? `, exit=${task.exitCode}` : "";
      const id = `- ${task.taskId} [${task.status}${elapsed}${exit}]`;
      const charsLeft = charBudget - body.length - closingChars;
      const bytesLeft = byteBudget - Buffer.byteLength(body) - closingBytes;
      if (id.length + 1 > charsLeft || Buffer.byteLength(id) + 1 > bytesLeft) continue;
      const slots = tasks.length - index;
      const command = truncateByCharAndByteBudget(
        task.command.replace(/\s+/g, " ").trim(),
        Math.min(96, Math.floor(charsLeft / slots) - id.length - 3),
        Math.floor(bytesLeft / slots) - Buffer.byteLength(id) - 3,
      ).text;
      body += id + (command ? `: ${command}` : "") + "\n";
    }
  };
  appendTasks(running);
  const usedBytes = Buffer.byteLength(body);
  const listMaxChars =
    body.length + Math.min(1_600, Math.floor((charBudget - body.length - closingChars) / 4));
  const listMaxBytes =
    usedBytes + Math.min(4_000, Math.floor((byteBudget - usedBytes - closingBytes) / 4));

  for (const e of opts.allTracked.slice(0, 12)) {
    const tag = e.editCount > 0 ? `${e.action} x${e.editCount}` : "read";
    const line = `- ${e.path} [${tag}]\n`;
    if (
      body.length + line.length > listMaxChars ||
      Buffer.byteLength(body, "utf8") + Buffer.byteLength(line, "utf8") > listMaxBytes
    ) {
      break;
    }
    body += line;
  }

  // Divide the remaining budget fairly across actual file content before notes.
  const contentSnippets = opts.snippets.filter(
    (s) => typeof s.content === "string" && s.content.trim().length > 0,
  );
  const noteSnippets = opts.snippets.filter(
    (s) => !(typeof s.content === "string" && s.content.trim().length > 0) && Boolean(s.note),
  );

  let contentRemainingCount = contentSnippets.length;
  for (const sn of contentSnippets) {
    const usedChars = body.length;
    const usedBytes = Buffer.byteLength(body, "utf8");
    const availChars = charBudget - usedChars - closingChars;
    const availBytes = byteBudget - usedBytes - closingBytes;
    if (availChars < 96 || availBytes < 96) break;

    const tag = sn.editCount > 0 ? `${sn.action} x${sn.editCount}` : "read";
    const slotsLeft = Math.max(1, contentRemainingCount);
    contentRemainingCount -= 1;
    // Fair share per remaining file; unused budget from shorter files naturally rolls forward!
    const fairChars = Math.floor(availChars / slotsLeft);
    const fairBytes = Math.floor(availBytes / slotsLeft);

    const headerRange =
      sn.endLine !== undefined && sn.endLine >= sn.startLine
        ? `lines ${sn.startLine}-${sn.endLine}${sn.totalLines ? ` of ${sn.totalLines}` : ""}`
        : `from line ${sn.startLine}`;
    const trimmedContent = sn.content!.trimEnd();
    const fence = chooseSafeMarkdownFence(trimmedContent);
    const prefix = `\n### ${sn.path} (${tag}, ${headerRange})\n${fence}\n`;
    const suffixClean = `\n${fence}\n`;
    const suffixTrunc = `\n... [truncated for post-compact budget]\n${fence}\n`;

    const fullSuffix = sn.truncated ? suffixTrunc : suffixClean;
    const fullBlock = `${prefix}${trimmedContent}${fullSuffix}`;
    const fullChars = fullBlock.length;
    const fullBytes = Buffer.byteLength(fullBlock, "utf8");

    if (fullChars <= fairChars && fullBytes <= fairBytes) {
      body += fullBlock;
      continue;
    }

    const wrapperChars = prefix.length + suffixTrunc.length;
    const wrapperBytes = Buffer.byteLength(prefix + suffixTrunc, "utf8");
    const contentCharBudget = Math.min(fairChars, availChars) - wrapperChars;
    const contentByteBudget = Math.min(fairBytes, availBytes) - wrapperBytes;
    if (contentCharBudget < 32 || contentByteBudget < 32) {
      const compactNote = `\n### ${sn.path} (${tag}, ${headerRange}) — omitted for budget\n`;
      if (
        compactNote.length <= availChars &&
        Buffer.byteLength(compactNote, "utf8") <= availBytes
      ) {
        body += compactNote;
      }
      continue;
    }
    const cut = truncateByCharAndByteBudget(trimmedContent, contentCharBudget, contentByteBudget);
    const block = `${prefix}${cut.text}${cut.truncated || sn.truncated ? suffixTrunc : suffixClean}`;
    if (block.length <= availChars && Buffer.byteLength(block, "utf8") <= availBytes) {
      body += block;
    }
  }

  if (running.length < 8) {
    const recent = activeTasks
      .filter((task) => !isActiveTaskStatus(task.status))
      .sort((left, right) => (right.finishedAtMs ?? 0) - (left.finishedAtMs ?? 0));
    appendTasks(recent.slice(0, 8 - running.length));
  }

  // Append non-content notes only with remaining leftover budget (never displacing content snippets!)
  for (const sn of noteSnippets) {
    const usedChars = body.length;
    const usedBytes = Buffer.byteLength(body, "utf8");
    const availChars = charBudget - usedChars - closingChars;
    const availBytes = byteBudget - usedBytes - closingBytes;
    if (availChars < 48 || availBytes < 48) break;
    const tag = sn.editCount > 0 ? `${sn.action} x${sn.editCount}` : "read";
    const noteBlock = `\n### ${sn.path} (${tag}) — ${sn.note}\n`;
    if (noteBlock.length <= availChars && Buffer.byteLength(noteBlock, "utf8") <= availBytes) {
      body += noteBlock;
    }
  }

  const finalText = `${body}${closingTag}`;
  if (finalText.length <= charBudget && Buffer.byteLength(finalText, "utf8") <= byteBudget) {
    return finalText;
  }
  const safeBodyBudgetChars = Math.max(0, charBudget - closingChars);
  const safeBodyBudgetBytes = Math.max(0, byteBudget - closingBytes);
  const clipped = truncateByCharAndByteBudget(body, safeBodyBudgetChars, safeBodyBudgetBytes);
  return `${clipped.text}${closingTag}`;
}
