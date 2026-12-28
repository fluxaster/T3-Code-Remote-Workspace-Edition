import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { EolStyle } from "../protocol/types.ts";
import {
  integer,
  pageBytes,
  readRange,
  rowWindow,
  truncateUtf8Safe,
  utf8Start,
} from "../outputBudget.ts";
import { optimizeImageForWire } from "./imageOptimize.ts";
import { imageDimensions } from "./imageDimensions.ts";
import {
  grepMatch,
  RipgrepError,
  RipgrepPipeError,
  searchRipgrep,
  type GrepMatch,
} from "./searchMatches.ts";
import {
  type ResolvedWorkspacePath,
  type WorkspacePathMapper,
  isProtectedSystemOrDriveRoot,
  toLongWindowsPath,
} from "./pathMapper.ts";

export type { GrepMatch } from "./searchMatches.ts";
export { truncateUtf8Safe } from "../outputBudget.ts";

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

const EXTERNAL_ROOT_IGNORED_DIRS = new Set([
  "Windows",
  "windows",
  "$Recycle.Bin",
  "$RECYCLE.BIN",
  "System Volume Information",
  "ProgramData",
  "AppData",
  "Recovery",
  "PerfLogs",
  "proc",
  "sys",
  "dev",
]);

const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  ".pytest_cache",
  ".mypy_cache",
  ".next",
  ".nuxt",
  "dist",
  "build",
  "target",
  ".turbo",
]);

// Align stream threshold with MAX_EDIT_FILE_BYTES (8 MiB) so every editable file uses the SAME v1 content hash!
const STREAM_READ_THRESHOLD_BYTES = 8 * 1024 * 1024;
const MAX_EDIT_FILE_BYTES = 8 * 1024 * 1024;
const MAX_DIFF_PREVIEW_BYTES = 8 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_RAW_IMAGE_INPUT_BYTES = 16 * 1024 * 1024;

export class WorkspaceFileError extends Error {
  readonly code:
    | "NOT_FOUND"
    | "VERSION_CONFLICT"
    | "MATCH_NOT_FOUND"
    | "AMBIGUOUS_MATCH"
    | "BINARY_FILE"
    | "ENCODING_ERROR"
    | "FILE_TOO_LARGE"
    | "PATH_INVALID"
    | "EXEC_CANCELLED"
    | "INTERNAL_ERROR";
  readonly conflict?: {
    currentVersion: string;
    currentEol: EolStyle;
    diffPreview?: string;
  };

  constructor(
    code: WorkspaceFileError["code"],
    message: string,
    conflict?: WorkspaceFileError["conflict"],
  ) {
    super(message);
    this.name = "WorkspaceFileError";
    this.code = code;
    if (conflict !== undefined) {
      this.conflict = conflict;
    }
  }
}

// Register the entire path set synchronously. Each writer waits for earlier
// readers and writers, each reader only for earlier writers on that path.
type PathLock = { writer?: Promise<void>; readers: Set<Promise<void>> };
const fileLocks = new Map<string, PathLock>();

async function withFileLock<T>(
  target: string | readonly string[],
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const cancelled = () =>
    new WorkspaceFileError("EXEC_CANCELLED", "Operation aborted while waiting for file lock");
  if (signal?.aborted) throw cancelled();
  const targets = new Set(typeof target === "string" ? [target] : target);
  const keys = new Set(targets);
  for (const key of targets) {
    let current = key;
    while (path.dirname(current) !== current) {
      current = path.dirname(current);
      keys.add(current);
    }
  }

  const blockers = new Set<Promise<void>>();
  const held: Array<[string, PathLock]> = [];
  let release!: () => void;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  for (const key of [...keys].sort()) {
    const lock: PathLock = fileLocks.get(key) ?? { readers: new Set() };
    fileLocks.set(key, lock);
    held.push([key, lock]);
    if (lock.writer) blockers.add(lock.writer);
    if (targets.has(key)) {
      for (const reader of lock.readers) blockers.add(reader);
      lock.readers.clear();
      lock.writer = done;
    } else {
      lock.readers.add(done);
    }
  }
  const unlock = () => {
    for (const [key, lock] of held) {
      if (lock.writer === done) delete lock.writer;
      lock.readers.delete(done);
      if (!lock.writer && !lock.readers.size) fileLocks.delete(key);
    }
    release();
  };
  const ready = Promise.all(blockers);
  let abort!: () => void;
  try {
    if (signal) {
      await Promise.race([
        ready,
        new Promise<never>((_, reject) => {
          abort = () => reject(cancelled());
          signal.addEventListener("abort", abort, { once: true });
        }),
      ]);
    } else {
      await ready;
    }
  } catch (error) {
    // A cancelled writer still forms a barrier for its successors.
    void ready.then(unlock);
    throw error;
  } finally {
    if (signal) signal.removeEventListener("abort", abort);
  }
  try {
    if (signal?.aborted) throw cancelled();
    return await fn();
  } finally {
    unlock();
  }
}

function verifyEntry(mapper: WorkspacePathMapper, input: string, key: string): void {
  const current = mapper.resolveEntry(input, {
    requireWritable: true,
    checkNoReadOnlyDescendants: true,
  });
  if (current.canonicalKey !== key) {
    throw new WorkspaceFileError("PATH_INVALID", "Entry path changed while waiting for the lock");
  }
}

export function computeBufferVersion(buf: Buffer): string {
  const hash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
  return `v1:${buf.length}:${hash}`;
}

export function isProbablyBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  if (sampleLen === 0) return false;
  // Detect UTF-16 BOM explicitly so we don't misclassify it as generic binary silently
  if (
    sampleLen >= 2 &&
    ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))
  ) {
    return true;
  }
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i]!;
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32)) {
      suspicious++;
    }
  }
  return suspicious / sampleLen > 0.15;
}

/**
 * Strictly validates UTF-8 (no silent U+FFFD replacement corruption on GBK files!).
 */
export function decodeStrictUtf8(
  buf: Buffer,
  virtualPath: string,
): {
  hasBom: boolean;
  text: string;
  eol: EolStyle;
} {
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const body = hasBom ? buf.subarray(3) : buf;
  let text: string;
  try {
    text = utf8FatalDecoder.decode(body);
  } catch {
    throw new WorkspaceFileError(
      "ENCODING_ERROR",
      `File "${virtualPath}" is not valid UTF-8 (possibly GBK/UTF-16). Pass encoding="gb18030" or encoding="utf-16le" to read it safely without corrupting characters.`,
    );
  }
  return { hasBom, text, eol: detectEolFromText(text) };
}

function decodeWithExplicitEncoding(
  buf: Buffer,
  encoding: "gb18030" | "gbk" | "utf-16le",
  virtualPath: string,
): { hasBom: boolean; text: string; eol: EolStyle } {
  const hasBom = encoding === "utf-16le" && buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
  const body = hasBom ? buf.subarray(2) : buf;
  try {
    const decoder = new TextDecoder(encoding === "gbk" ? "gb18030" : encoding, { fatal: false });
    const text = decoder.decode(body);
    return { hasBom, text, eol: detectEolFromText(text) };
  } catch {
    throw new WorkspaceFileError(
      "ENCODING_ERROR",
      `Failed to decode "${virtualPath}" with encoding "${encoding}".`,
    );
  }
}

export function detectEolAndBom(buf: Buffer): {
  hasBom: boolean;
  text: string;
  eol: EolStyle;
} {
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const text = (hasBom ? buf.subarray(3) : buf).toString("utf8");
  return { hasBom, text, eol: detectEolFromText(text) };
}

function detectEolFromText(text: string): EolStyle {
  let crlf = 0;
  let lfOnly = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
      else lfOnly++;
    }
  }
  if (crlf > 0 && lfOnly === 0) return "crlf";
  if (lfOnly > 0 && crlf === 0) return "lf";
  if (crlf > 0 && lfOnly > 0) return "mixed";
  return "none";
}

export function normalizeToLf(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function verifyEncodedSize(buffer: Buffer): void {
  if (buffer.length > MAX_EDIT_FILE_BYTES) {
    throw new WorkspaceFileError(
      "FILE_TOO_LARGE",
      `Encoded file (${buffer.length} bytes including line endings and BOM) exceeds ${MAX_EDIT_FILE_BYTES} bytes`,
    );
  }
}

export function applyEolAndBom(lfText: string, eol: EolStyle, hasBom: boolean): Buffer {
  const normalized = normalizeToLf(lfText);
  const finalText = eol === "crlf" ? normalized.replace(/\n/g, "\r\n") : normalized;
  const body = Buffer.from(finalText, "utf8");
  if (!hasBom) return body;
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]);
}

/**
 * Maps LF-normalized indices back to exact original string offsets so mixed-EOL files
 * keep EVERY untouched line's original line ending intact!
 */
function replaceInOriginalPreservingUntouchedEols(
  original: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
): { updated: string; replacements: number; matchedEol: EolStyle } {
  // Build lfNormalized + index map: lfToOrig[i] = start index in `original` corresponding to lfNormalized[i]
  const lfChars: string[] = [];
  const lfToOrig: number[] = [];
  for (let i = 0; i < original.length; i++) {
    const c = original.charCodeAt(i);
    if (c === 13 && i + 1 < original.length && original.charCodeAt(i + 1) === 10) {
      lfChars.push("\n");
      lfToOrig.push(i);
      i++; // consume \n paired with \r
    } else {
      lfChars.push(original[i]!);
      lfToOrig.push(i);
    }
  }
  lfToOrig.push(original.length);
  const lfOriginal = lfChars.join("");
  const lfOld = normalizeToLf(oldText);
  const lfNew = normalizeToLf(newText);

  const matchRanges: Array<{ origStart: number; origEnd: number }> = [];
  let pos = 0;
  while (true) {
    const idx = lfOriginal.indexOf(lfOld, pos);
    if (idx === -1) break;
    const origStart = lfToOrig[idx]!;
    const origEnd = lfToOrig[idx + lfOld.length]!;
    matchRanges.push({ origStart, origEnd });
    pos = idx + lfOld.length;
  }

  if (matchRanges.length === 0) {
    return { updated: original, replacements: 0, matchedEol: detectEolFromText(original) };
  }
  if (matchRanges.length > 1 && !replaceAll) {
    return {
      updated: original,
      replacements: matchRanges.length,
      matchedEol: detectEolFromText(original),
    };
  }

  const fileEol = detectEolFromText(original);
  const parts: string[] = [];
  let cursor = 0;
  for (const r of matchRanges) {
    parts.push(original.slice(cursor, r.origStart));
    // Preserve the local EOL of the matched region (or fallback to file's dominant EOL)
    const matchedSlice = original.slice(r.origStart, r.origEnd);
    const localEol = detectEolFromText(matchedSlice);
    const useCrlf = localEol === "crlf" || (localEol === "none" && fileEol === "crlf");
    const renderedNew = useCrlf ? lfNew.replace(/\n/g, "\r\n") : lfNew;
    parts.push(renderedNew);
    cursor = r.origEnd;
  }
  parts.push(original.slice(cursor));
  const updated = parts.join("");
  return { updated, replacements: matchRanges.length, matchedEol: detectEolFromText(updated) };
}

function buildCompactDiff(oldText: string, newText: string, maxLines = 40): string {
  const oldLines = normalizeToLf(oldText).split("\n");
  const newLines = normalizeToLf(newText).split("\n");
  const out: string[] = [];
  const maxLen = Math.max(oldLines.length, newLines.length);
  let shown = 0;
  let bytes = 0;
  for (let i = 0; i < maxLen; i++) {
    const a = oldLines[i];
    const b = newLines[i];
    if (a === b) continue;
    const pushLine = (prefix: string, line: string): boolean => {
      const clipped = truncateUtf8Safe(`${prefix}${i + 1}: ${line}`, 400).text;
      const len = Buffer.byteLength(clipped, "utf8") + 1;
      if (shown >= maxLines || bytes + len > MAX_DIFF_PREVIEW_BYTES) {
        out.push("... (diff preview truncated)");
        return false;
      }
      out.push(clipped);
      bytes += len;
      shown++;
      return true;
    };
    if (a !== undefined && !pushLine("-", a)) break;
    if (b !== undefined && !pushLine("+", b)) break;
  }
  return out.join("\n");
}

async function renameWithRetry(src: string, dst: string, signal?: AbortSignal): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (signal?.aborted) {
      throw new WorkspaceFileError("EXEC_CANCELLED", "Operation aborted before rename");
    }
    try {
      await fs.promises.rename(src, dst);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 4) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function linkNoClobberWithRetry(
  src: string,
  dst: string,
  signal?: AbortSignal,
): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (signal?.aborted) {
      throw new WorkspaceFileError("EXEC_CANCELLED", "Operation aborted before publish");
    }
    try {
      await fs.promises.link(src, dst);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === "EBUSY" || code === "EACCES") && attempt < 3) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function isLinkUnsupportedError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS" || code === "EXDEV";
}

function cannotPublishLink(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return isLinkUnsupportedError(error) || code === "EPERM" || code === "EINVAL";
}

function buildConflictBackupPath(ioPath: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${ioPath}.t3-conflict-${stamp}-${crypto.randomBytes(3).toString("hex")}.bak`;
}

function resolveReplacedHistoryDir(): string {
  const base =
    process.env.T3_REMOTE_TRASH_DIR?.trim() || path.join(os.homedir(), ".t3-remote-trash");
  return path.join(base, "replaced-history");
}

const REPLACED_HISTORY_PREFIX = "t3rw-hist-";
const REPLACED_HISTORY_MANIFEST = ".t3rw-manifest.json";
const MAX_REPLACED_HISTORY_FILES = 60;
const historyManifestLocks = new Map<string, Promise<void>>();
const pendingHistoryRegistrations = new Map<string, ReplacedHistoryEntry[]>();
const pendingHistoryEvictions = new Map<string, ReplacedHistoryEntry[]>();

async function withHistoryDirLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const key = process.platform === "win32" ? path.resolve(dir).toLowerCase() : path.resolve(dir);
  const prev = historyManifestLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  historyManifestLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (historyManifestLocks.get(key) === chained) {
      historyManifestLocks.delete(key);
    }
  }
}

interface ReplacedHistoryEntry {
  readonly name: string;
  readonly dev: string;
  readonly ino: string;
  /** In-memory only: set when eviction isolated the file into the private `.t3rw-evicting` subdir and a transient I/O error deferred completion. */
  readonly alreadyStaged?: boolean;
  /** In-memory only: original filename in `historyDir` so a later retry that discovers an identity mismatch restores cleanly. */
  readonly originalName?: string;
  /** In-memory only (P2-R7-01): set when a mismatched external file was already linked back to `originalName`, and only removing the duplicate staging hardlink encountered a transient error. */
  readonly unlinkDuplicateStageOnly?: boolean;
}

const EVICT_STAGING_SUBDIR = ".t3rw-evicting";

/**
 * Safely evicts one archived file ONLY if the exact file object isolated into our private
 * same-volume `.t3rw-evicting/` staging directory matches the recorded 64-bit `(dev, ino)` identity
 * (P0-R5-01 + P2-R5-01 + P2-R7-01).
 *
 * Strictly distinguishes three `lstat` outcomes:
 * - `matched`: `unlink(stagePath)`; transient unlink errors stay in the retry queue without touching `targetPath`.
 * - `mismatched`: restore the unexpected external file to its original name without clobbering; if removing
 *   the duplicate staging hardlink fails transiently (`EBUSY`), retry unlinking ONLY after verifying both
 *   `origPath` and `stagePath` still point to the exact same `(dev, ino)` object!
 * - `transient_error` (e.g. `EIO`/`EBUSY`): keep in retry queue with `alreadyStaged: true` & `originalName` intact!
 */
async function evictVerifiedHistoryEntry(
  historyDir: string,
  entry: ReplacedHistoryEntry,
): Promise<{ done: true } | { done: false; retryEntry: ReplacedHistoryEntry }> {
  if (entry.name.includes("/") || entry.name.includes("\\") || entry.ino === "0") {
    return { done: true };
  }
  const origName = entry.originalName ?? entry.name;
  const origPath = path.join(historyDir, origName);
  const stagingDir = path.join(historyDir, EVICT_STAGING_SUBDIR);
  let stageName = entry.name;
  let stagePath = entry.alreadyStaged ? path.join(stagingDir, entry.name) : origPath;

  // P2-R7-01: Retry path when mismatched external file was already restored to `origPath` and only duplicate hardlink cleanup remained.
  if (entry.unlinkDuplicateStageOnly && entry.alreadyStaged) {
    try {
      const [stageSt, origSt] = await Promise.all([
        fs.promises.lstat(stagePath, { bigint: true }),
        fs.promises.lstat(origPath, { bigint: true }),
      ]);
      if (
        stageSt.isFile() &&
        origSt.isFile() &&
        stageSt.dev === origSt.dev &&
        stageSt.ino === origSt.ino &&
        stageSt.ino !== 0n
      ) {
        try {
          await fs.promises.unlink(stagePath);
          return { done: true };
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { done: true };
          return { done: false, retryEntry: entry };
        }
      }
      // Target no longer shares the same object as stagePath — do not delete external file!
      return { done: true };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return { done: true };
      return { done: false, retryEntry: entry };
    }
  }

  if (!entry.alreadyStaged) {
    try {
      await fs.promises.mkdir(stagingDir, { recursive: true });
    } catch {
      return { done: false, retryEntry: entry };
    }
    stageName = `.t3rw-evict.${process.pid}.${crypto.randomBytes(5).toString("hex")}.tmp`;
    stagePath = path.join(stagingDir, stageName);
    try {
      await fs.promises.rename(origPath, stagePath);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return { done: true }; // already renamed/removed by user
      return { done: false, retryEntry: entry };
    }
  }

  let statOutcome: "matched" | "mismatched" | "transient_error";
  try {
    const st = await fs.promises.lstat(stagePath, { bigint: true });
    const isMatch =
      st.isFile() && String(st.dev) === entry.dev && String(st.ino) === entry.ino && st.ino !== 0n;
    statOutcome = isMatch ? "matched" : "mismatched";
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { done: true };
    statOutcome = "transient_error";
  }

  if (statOutcome === "transient_error") {
    return {
      done: false,
      retryEntry: {
        name: stageName,
        dev: entry.dev,
        ino: entry.ino,
        alreadyStaged: true,
        originalName: origName,
      },
    };
  }

  if (statOutcome === "matched") {
    try {
      await fs.promises.unlink(stagePath);
      return { done: true };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { done: true };
      return {
        done: false,
        retryEntry: {
          name: stageName,
          dev: entry.dev,
          ino: entry.ino,
          alreadyStaged: true,
          originalName: origName,
        },
      };
    }
  }

  // Confirmed identity mismatch! Restore the unexpected file to its original path without clobbering.
  try {
    await linkNoClobberWithRetry(stagePath, origPath);
    try {
      await fs.promises.unlink(stagePath);
    } catch (unlinkErr: unknown) {
      if ((unlinkErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
        // P2-R7-01: Keep bounded retry to remove duplicate staging hardlink once lock releases!
        return {
          done: false,
          retryEntry: {
            name: stageName,
            dev: entry.dev,
            ino: entry.ino,
            alreadyStaged: true,
            originalName: origName,
            unlinkDuplicateStageOnly: true,
          },
        };
      }
    }
  } catch {
    const preserved = buildConflictBackupPath(origPath);
    await renameWithRetry(stagePath, preserved).catch(() => {});
  }
  return { done: true };
}

/**
 * P0-R3-01 + P0-R3-02 + P0-R4-01 + P0-R5-01 + P2-R4-01 + P2-R5-01:
 * Records the exact archived filename AND pre-captured 64-bit `(dev, ino)` identity in an ordered
 * FIFO manifest (`.t3rw-manifest.json`), with bounded retry queues for transient manifest/unlink
 * failures and isolate-before-unlink eviction so concurrent replacements are NEVER deleted!
 */
async function recordAndPruneHistoryManifest(
  historyDir: string,
  newEntry: ReplacedHistoryEntry,
): Promise<void> {
  const maxPendingQueue = MAX_REPLACED_HISTORY_FILES * 4;
  await withHistoryDirLock(historyDir, async () => {
    const dirKey =
      process.platform === "win32"
        ? path.resolve(historyDir).toLowerCase()
        : path.resolve(historyDir);
    const queuedRegs = pendingHistoryRegistrations.get(dirKey) ?? [];
    const batchToRegister = [...queuedRegs, newEntry];

    const manifestPath = path.join(historyDir, REPLACED_HISTORY_MANIFEST);
    let list: ReplacedHistoryEntry[] = [];
    try {
      const raw = await fs.promises.readFile(manifestPath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      // P2-R5-01: If top-level JSON is not an array, preserve the existing manifest untouched!
      if (!Array.isArray(parsed)) {
        pendingHistoryRegistrations.set(dirKey, batchToRegister.slice(-maxPendingQueue));
        return;
      }
      // Conservatively ignore legacy string-only entries that lack verifiable file identity (P0-R4-01)
      list = parsed
        .filter(
          (item): item is ReplacedHistoryEntry =>
            typeof item === "object" &&
            item !== null &&
            typeof (item as ReplacedHistoryEntry).name === "string" &&
            (item as ReplacedHistoryEntry).name.length > 0 &&
            typeof (item as ReplacedHistoryEntry).dev === "string" &&
            typeof (item as ReplacedHistoryEntry).ino === "string" &&
            (item as ReplacedHistoryEntry).ino !== "0",
        )
        .map((item) => ({ name: item.name, dev: item.dev, ino: item.ino }));
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        // P2-R4-01 + P2-R5-01: Keep pending registrations so a later save reconciles them cleanly!
        pendingHistoryRegistrations.set(dirKey, batchToRegister.slice(-maxPendingQueue));
        return;
      }
      list = [];
    }

    const existingNames = new Set(list.map((e) => e.name));
    for (const item of batchToRegister) {
      if (!existingNames.has(item.name)) {
        list.push({ name: item.name, dev: item.dev, ino: item.ino });
        existingNames.add(item.name);
      }
    }

    const evicted: ReplacedHistoryEntry[] = [...(pendingHistoryEvictions.get(dirKey) ?? [])];
    while (list.length > MAX_REPLACED_HISTORY_FILES) {
      const oldest = list.shift();
      if (oldest) evicted.push(oldest);
    }

    // Persist updated manifest BEFORE unlinking evicted files so a manifest write failure never leaves dangling deletions!
    const tmpManifest = path.join(
      historyDir,
      `.t3rw-manifest.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
    );
    try {
      await fs.promises.writeFile(tmpManifest, JSON.stringify(list), "utf8");
      await fs.promises.rename(tmpManifest, manifestPath);
      pendingHistoryRegistrations.delete(dirKey);
    } catch {
      await fs.promises.unlink(tmpManifest).catch(() => {});
      pendingHistoryRegistrations.set(dirKey, batchToRegister.slice(-maxPendingQueue));
      return;
    }

    const stillPendingEvict: ReplacedHistoryEntry[] = [];
    for (const entry of evicted) {
      const res = await evictVerifiedHistoryEntry(historyDir, entry);
      if (!res.done) {
        stillPendingEvict.push(res.retryEntry);
      }
    }
    if (stillPendingEvict.length > 0) {
      pendingHistoryEvictions.set(dirKey, stillPendingEvict.slice(-maxPendingQueue));
    } else {
      pendingHistoryEvictions.delete(dirKey);
    }
  });
}

/**
 * P0-R1-01 + P0-R2-01 + P0-R3-01 + P0-R3-02 + P0-R5-01:
 * Captures the exact 64-bit `(dev, ino)` identity of `bakPath` BEFORE moving it into recovery
 * history via same-volume `rename()`, preserving the inode even if an external editor holds an
 * open handle and writes late data B!
 */
async function archiveReplacedBackup(bakPath: string, originalIoPath: string): Promise<void> {
  // P0-R5-01: Capture exact 64-bit file object identity BEFORE moving bakPath into historyDir!
  let bakIdentity: { dev: string; ino: string } | null = null;
  try {
    const bakStat = await fs.promises.lstat(bakPath, { bigint: true });
    if (bakStat.ino !== 0n) {
      bakIdentity = { dev: String(bakStat.dev), ino: String(bakStat.ino) };
    }
  } catch {
    bakIdentity = null;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeBase = path.basename(originalIoPath).replace(/[<>:"/\\|?*]/g, "_");
  const archiveName = `${REPLACED_HISTORY_PREFIX}${stamp}_${crypto.randomBytes(4).toString("hex")}_${safeBase}`;

  const primaryDir = resolveReplacedHistoryDir();
  try {
    await fs.promises.mkdir(primaryDir, { recursive: true });
    await fs.promises.rename(bakPath, path.join(primaryDir, archiveName));
    if (bakIdentity) {
      await recordAndPruneHistoryManifest(primaryDir, {
        name: archiveName,
        dev: bakIdentity.dev,
        ino: bakIdentity.ino,
      });
    }
    return;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EXDEV") {
      // Cross-volume: keep the original file object on its source volume via same-volume rename!
      const sourceRoot = path.parse(path.resolve(originalIoPath)).root;
      const sameVolDir = path.join(sourceRoot, ".t3-remote-trash", "replaced-history");
      try {
        await fs.promises.mkdir(sameVolDir, { recursive: true });
        await fs.promises.rename(bakPath, path.join(sameVolDir, archiveName));
        if (bakIdentity) {
          await recordAndPruneHistoryManifest(sameVolDir, {
            name: archiveName,
            dev: bakIdentity.dev,
            ino: bakIdentity.ino,
          });
        }
        return;
      } catch {
        // Source volume root not writable: preserve inode in-place as a readable conflict backup
        const preserved = buildConflictBackupPath(originalIoPath);
        await renameWithRetry(bakPath, preserved).catch(() => {});
        return;
      }
    }
    const preserved = buildConflictBackupPath(originalIoPath);
    await renameWithRetry(bakPath, preserved).catch(() => {});
  }
}

/**
 * Probes whether hard links are supported in `dir` BEFORE isolating the live target file (P1-R1-01).
 */
async function probeHardLinkInDir(dir: string, tmpPath: string): Promise<boolean> {
  const probePath = path.join(
    dir,
    `.t3rw.${process.pid}.${crypto.randomBytes(6).toString("hex")}.lnkprobe`,
  );
  try {
    await fs.promises.link(tmpPath, probePath);
  } catch (err: unknown) {
    if (cannotPublishLink(err)) return false;
    throw err;
  }
  await fs.promises.unlink(probePath);
  return true;
}

async function requireMoveLinks(source: string, target: string): Promise<void> {
  const sourceDir = path.dirname(source);
  const targetDir = path.dirname(target);
  const unsupported = (dir: string) =>
    new WorkspaceFileError(
      "INTERNAL_ERROR",
      `Atomic non-overwrite move requires hard link support in "${dir}". Original file left in place.`,
    );
  // Rollback uses a link on the source volume. Publication may use a different volume.
  if (!(await probeHardLinkInDir(sourceDir, source))) throw unsupported(sourceDir);
  if (sourceDir === targetDir) return;
  const temp = path.join(targetDir, `.t3rw.${crypto.randomBytes(12).toString("hex")}.tmp`);
  await fs.promises.writeFile(temp, "", { flag: "wx" });
  try {
    if (!(await probeHardLinkInDir(targetDir, temp))) throw unsupported(targetDir);
  } finally {
    await fs.promises.unlink(temp);
  }
}

/**
 * Publishes a brand-new file atomically without leaving partial files on ENOSPC/error (P1-01)
 * and without clobbering or deleting a file concurrently created at `ioPath` (P0-R1-03).
 */
async function publishNewFileNoClobber(
  ioPath: string,
  data: Buffer,
  opts?: { virtualPath?: string; signal?: AbortSignal },
): Promise<void> {
  const dir = path.dirname(ioPath);
  if (opts?.signal?.aborted) {
    throw new WorkspaceFileError("EXEC_CANCELLED", "Exclusive write aborted before staging");
  }
  await fs.promises.mkdir(dir, { recursive: true });
  if (opts?.signal?.aborted) {
    throw new WorkspaceFileError("EXEC_CANCELLED", "Exclusive write aborted after mkdir");
  }
  const tmpPath = path.join(
    dir,
    `.t3rw.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await fs.promises.writeFile(tmpPath, data);
    if (opts?.signal?.aborted) {
      throw new WorkspaceFileError("EXEC_CANCELLED", "Exclusive write aborted before publish");
    }
    try {
      await linkNoClobberWithRetry(tmpPath, ioPath, opts?.signal);
      return;
    } catch (err: unknown) {
      if (err instanceof WorkspaceFileError) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        throw new WorkspaceFileError(
          "VERSION_CONFLICT",
          `File was concurrently created before exclusive write: ${opts?.virtualPath ?? ioPath}`,
        );
      }
      // P0-R2-02 + P2-R2-01: Do NOT fall back to writing directly to `ioPath` via `wx` (which can leave
      // partial writes on ENOSPC or race with external replacements during error cleanup).
      if (isLinkUnsupportedError(err) || code === "EPERM") {
        throw new WorkspaceFileError(
          "INTERNAL_ERROR",
          `Filesystem for "${opts?.virtualPath ?? ioPath}" does not support atomic no-clobber link publishing for new files.`,
        );
      }
      throw err;
    }
  } finally {
    await fs.promises.unlink(tmpPath).catch(() => {});
  }
}

async function atomicWriteBuffer(
  ioPath: string,
  data: Buffer,
  opts?: { expectedVersion?: string; virtualPath?: string; signal?: AbortSignal },
): Promise<void> {
  const dir = path.dirname(ioPath);
  if (opts?.signal?.aborted) {
    throw new WorkspaceFileError("EXEC_CANCELLED", "Operation aborted before staging write");
  }
  await fs.promises.mkdir(dir, { recursive: true });
  if (opts?.signal?.aborted) {
    throw new WorkspaceFileError("EXEC_CANCELLED", "Operation aborted after mkdir");
  }
  const tmpName = `.t3rw.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  try {
    await fs.promises.writeFile(tmpPath, data);
    if (opts?.signal?.aborted) {
      throw new WorkspaceFileError("EXEC_CANCELLED", "Operation aborted before atomic commit");
    }

    // P0-01 + P0-R1-01 + P0-R1-02 + P1-R1-01:
    // 1. Pre-probe hard-link support BEFORE moving the live file so unsupported filesystems never
    //    leave the target path missing or fall back to an unsafe overwrite rename().
    // 2. Isolate the old target into a same-dir backup, verify its version, publish via atomic
    //    no-clobber link(tmpPath, ioPath), and move the replaced backup into bounded recovery history
    //    (preserving the inode for any non-cooperative editor still holding an open handle!).
    if (opts?.expectedVersion && opts.expectedVersion !== "NONE") {
      let preBuf: Buffer | null = null;
      try {
        preBuf = await fs.promises.readFile(ioPath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      }
      if (opts?.signal?.aborted) {
        throw new WorkspaceFileError("EXEC_CANCELLED", "Operation aborted during commit re-read");
      }
      const preVer = preBuf ? computeBufferVersion(preBuf) : "NONE";
      if (preVer !== opts.expectedVersion) {
        throw new WorkspaceFileError(
          "VERSION_CONFLICT",
          `External modification detected on "${opts.virtualPath ?? ioPath}" right before commit (expected ${opts.expectedVersion}, found ${preVer}).`,
          { currentVersion: preVer, currentEol: preBuf ? detectEolAndBom(preBuf).eol : "none" },
        );
      }

      const canHardLink = await probeHardLinkInDir(dir, tmpPath);
      if (!canHardLink) {
        throw new WorkspaceFileError(
          "INTERNAL_ERROR",
          `Filesystem for "${opts.virtualPath ?? ioPath}" does not support atomic no-clobber link publishing; refusing unsafe overwrite rename to protect concurrent edits.`,
        );
      }

      if (opts?.signal?.aborted) {
        throw new WorkspaceFileError("EXEC_CANCELLED", "Operation aborted before isolating target");
      }

      const bakPath = path.join(
        dir,
        `.t3rw.${process.pid}.${crypto.randomBytes(6).toString("hex")}.bak`,
      );
      let isolated = false;
      try {
        await renameWithRetry(ioPath, bakPath, opts?.signal);
        isolated = true;
      } catch (err: unknown) {
        if (err instanceof WorkspaceFileError) throw err;
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          throw new WorkspaceFileError(
            "VERSION_CONFLICT",
            `File "${opts.virtualPath ?? ioPath}" was removed right before commit.`,
            { currentVersion: "NONE", currentEol: "none" },
          );
        }
        throw err;
      }

      const preserveBakWithTruthfulPath = async (): Promise<string> => {
        const preservedPath = buildConflictBackupPath(ioPath);
        try {
          await renameWithRetry(bakPath, preservedPath);
          return preservedPath;
        } catch {
          // Never claim preservedPath if rename failed — report the actual existing bakPath!
          return bakPath;
        }
      };

      const restoreBackupNoClobber = async (
        conflictReason: string,
        conflictMeta?: { currentVersion: string; currentEol: EolStyle },
      ): Promise<never> => {
        try {
          await linkNoClobberWithRetry(bakPath, ioPath);
          await fs.promises.unlink(bakPath).catch(() => {});
          isolated = false;
          throw new WorkspaceFileError("VERSION_CONFLICT", conflictReason, conflictMeta);
        } catch (rbErr: unknown) {
          if (rbErr instanceof WorkspaceFileError) throw rbErr;
          const actualBackupPath = await preserveBakWithTruthfulPath();
          isolated = false;
          throw new WorkspaceFileError(
            "VERSION_CONFLICT",
            `${conflictReason} Could not restore directly to "${opts.virtualPath ?? ioPath}"; replaced version preserved at "${actualBackupPath}".`,
            conflictMeta,
          );
        }
      };

      try {
        const bakBuf = await fs.promises.readFile(bakPath);
        const bakVer = computeBufferVersion(bakBuf);
        if (bakVer !== opts.expectedVersion) {
          await restoreBackupNoClobber(
            `External modification detected on "${opts.virtualPath ?? ioPath}" during atomic swap (expected ${opts.expectedVersion}, found ${bakVer}). External save preserved.`,
            { currentVersion: bakVer, currentEol: detectEolAndBom(bakBuf).eol },
          );
        }

        if (opts?.signal?.aborted) {
          // Restore untouched original version A cleanly before reporting EXEC_CANCELLED (P2-R1-01)
          try {
            await linkNoClobberWithRetry(bakPath, ioPath);
            await fs.promises.unlink(bakPath).catch(() => {});
            isolated = false;
          } catch {
            const actualBackupPath = await preserveBakWithTruthfulPath();
            isolated = false;
            throw new WorkspaceFileError(
              "EXEC_CANCELLED",
              `Write cancelled before publish; original version preserved at "${actualBackupPath}".`,
            );
          }
          throw new WorkspaceFileError("EXEC_CANCELLED", "Operation aborted before final publish");
        }

        try {
          await linkNoClobberWithRetry(tmpPath, ioPath, opts?.signal);
        } catch (pubErr: unknown) {
          const code = (pubErr as NodeJS.ErrnoException)?.code;
          if (code === "EEXIST") {
            // An external save landed at ioPath right after we isolated old version A!
            // Leave the newly saved B untouched at ioPath and archive old A safely.
            await archiveReplacedBackup(bakPath, ioPath);
            isolated = false;
            let liveBuf: Buffer | null = null;
            try {
              liveBuf = await fs.promises.readFile(ioPath);
            } catch {
              // ignore
            }
            const liveVer = liveBuf ? computeBufferVersion(liveBuf) : undefined;
            throw new WorkspaceFileError(
              "VERSION_CONFLICT",
              `External modification landed at "${opts.virtualPath ?? ioPath}" during commit; external version left intact.`,
              liveVer
                ? {
                    currentVersion: liveVer,
                    currentEol: liveBuf ? detectEolAndBom(liveBuf).eol : "none",
                  }
                : undefined,
            );
          }
          throw pubErr;
        }

        // Publish succeeded! Retain replaced backup in bounded recovery history instead of immediate unlink (P0-R1-01).
        isolated = false;
        await archiveReplacedBackup(bakPath, ioPath);
        return;
      } catch (err: unknown) {
        if (isolated) {
          try {
            await linkNoClobberWithRetry(bakPath, ioPath);
            await fs.promises.unlink(bakPath).catch(() => {});
          } catch {
            const actualBackupPath = await preserveBakWithTruthfulPath();
            if (err instanceof WorkspaceFileError) {
              throw new WorkspaceFileError(
                err.code,
                `${err.message} Original version preserved at "${actualBackupPath}".`,
                err.conflict,
              );
            }
            throw new WorkspaceFileError(
              "INTERNAL_ERROR",
              `Atomic publish failed (${err instanceof Error ? err.message : String(err)}); original version preserved at "${actualBackupPath}".`,
            );
          }
        }
        throw err;
      }
    }

    if (opts?.signal?.aborted) {
      throw new WorkspaceFileError("EXEC_CANCELLED", "Operation aborted right before rename");
    }
    await renameWithRetry(tmpPath, ioPath, opts?.signal);
  } finally {
    await fs.promises.unlink(tmpPath).catch(() => {});
  }
}

// ---------- Directory & Metadata Ops ----------

export interface ListDirResult {
  path: string;
  clientPath: string;
  entries: Array<{
    name: string;
    path: string;
    kind: "file" | "dir" | "symlink" | "other";
    size?: number;
  }>;
  truncated: boolean;
}

export async function listDirOp(
  mapper: WorkspacePathMapper,
  input: {
    path?: string;
    offset?: number;
    maxEntries?: number;
    maxBytes?: number;
    includeIgnored?: boolean;
  },
): Promise<ListDirResult> {
  const resolved = mapper.resolve(input.path ?? ".");
  const select = rowWindow("list", input.maxEntries, input);
  const includeIgnored = Boolean(input.includeIgnored);

  let dirents: fs.Dirent[];
  try {
    dirents = await fs.promises.readdir(resolved.ioPath, { withFileTypes: true });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new WorkspaceFileError("NOT_FOUND", `Directory not found: ${resolved.virtualPath}`);
    }
    throw err;
  }

  dirents.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const entries: ListDirResult["entries"] = [];
  let truncated = false;

  for (const d of dirents) {
    if (!includeIgnored && d.isDirectory() && DEFAULT_IGNORED_DIRS.has(d.name)) {
      continue;
    }
    const decision = select(d.name);
    if (decision === "skip") continue;
    if (decision === "full") {
      truncated = true;
      break;
    }
    const entryVirtual =
      resolved.virtualPath === "."
        ? d.name
        : resolved.virtualPath.endsWith("/")
          ? `${resolved.virtualPath}${d.name}`
          : `${resolved.virtualPath}/${d.name}`;
    let kind: "file" | "dir" | "symlink" | "other" = "other";
    let size: number | undefined;
    if (d.isSymbolicLink()) kind = "symlink";
    else if (d.isDirectory()) kind = "dir";
    else if (d.isFile()) {
      kind = "file";
      try {
        const st = await fs.promises.stat(
          toLongWindowsPath(path.join(resolved.nativePath, d.name)),
        );
        size = st.size;
      } catch {
        // ignore transient stat error
      }
    }
    entries.push({
      name: d.name,
      path: entryVirtual,
      kind,
      ...(size !== undefined ? { size } : {}),
    });
  }

  return {
    path: resolved.virtualPath,
    clientPath: resolved.nativePath,
    entries,
    truncated,
  };
}

export async function statOp(
  mapper: WorkspacePathMapper,
  input: { path: string; signal?: AbortSignal },
): Promise<{
  exists: boolean;
  path: string;
  clientPath: string;
  kind?: "file" | "dir" | "symlink" | "other";
  sizeBytes?: number;
  mtimeMs?: number;
  version?: string;
}> {
  const resolved = mapper.resolve(input.path);
  // P1-R3-01: Share per-file coordination with atomicWriteBuffer so concurrent stat never observes
  // transient `exists: false` while a write/edit is swapping the target file!
  return withFileLock(
    resolved.canonicalKey,
    async () => {
      mapper.reverify(resolved);
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(resolved.ioPath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          return { exists: false, path: resolved.virtualPath, clientPath: resolved.nativePath };
        }
        throw err;
      }
      const kind = st.isSymbolicLink()
        ? "symlink"
        : st.isDirectory()
          ? "dir"
          : st.isFile()
            ? "file"
            : "other";
      let version: string | undefined;
      if (kind === "file" && st.size <= STREAM_READ_THRESHOLD_BYTES) {
        try {
          version = computeBufferVersion(await fs.promises.readFile(resolved.ioPath));
        } catch {
          // ignore
        }
      }
      return {
        exists: true,
        path: resolved.virtualPath,
        clientPath: resolved.nativePath,
        kind,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        ...(version ? { version } : {}),
      };
    },
    input.signal,
  );
}

export async function mkdirOp(
  mapper: WorkspacePathMapper,
  input: { path: string; signal?: AbortSignal },
): Promise<{ path: string; clientPath: string; created: boolean }> {
  if (input.signal?.aborted) {
    throw new WorkspaceFileError("INTERNAL_ERROR", "Mkdir aborted");
  }
  const resolved = mapper.resolve(input.path, { requireWritable: true });
  return withFileLock(
    resolved.canonicalKey,
    async () => {
      mapper.reverify(resolved, { requireWritable: true });
      const existed = fs.existsSync(resolved.ioPath);
      await fs.promises.mkdir(resolved.ioPath, { recursive: true });
      return { path: resolved.virtualPath, clientPath: resolved.nativePath, created: !existed };
    },
    input.signal,
  );
}

export async function moveOp(
  mapper: WorkspacePathMapper,
  input: { from: string; to: string; overwrite?: boolean; signal?: AbortSignal },
): Promise<{ from: string; to: string; clientPath: string }> {
  // Use resolveEntry so moving a symlink moves the link entry itself AND checks no read-only descendants! (P0-E)
  const src = mapper.resolveEntry(input.from, {
    requireWritable: true,
    checkNoReadOnlyDescendants: true,
  });
  const dst = mapper.resolveEntry(input.to, {
    requireWritable: true,
    checkNoReadOnlyDescendants: true,
  });

  const lockKeys = [src.canonicalKey, dst.canonicalKey];
  if (
    src.relativePosix === "" ||
    dst.relativePosix === "" ||
    isProtectedSystemOrDriveRoot(src.nativePath) ||
    isProtectedSystemOrDriveRoot(dst.nativePath)
  ) {
    throw new WorkspaceFileError(
      "PATH_INVALID",
      "Refusing to move or overwrite a workspace root, drive root, or protected system directory",
    );
  }
  const runMove = async () => {
    verifyEntry(mapper, input.from, src.canonicalKey);
    verifyEntry(mapper, input.to, dst.canonicalKey);
    if (input.signal?.aborted) {
      throw new WorkspaceFileError("INTERNAL_ERROR", "Move aborted");
    }
    let srcStat: fs.Stats;
    try {
      srcStat = await fs.promises.lstat(src.ioPath);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new WorkspaceFileError("NOT_FOUND", `Source path not found: ${src.virtualPath}`);
      }
      throw err;
    }
    const dstTargetPath = dst.requestedNativePath;
    const dstTargetIo = toLongWindowsPath(dstTargetPath);
    const isCaseOnlyRename =
      process.platform === "win32" &&
      src.canonicalKey === dst.canonicalKey &&
      src.nativePath !== dstTargetPath;

    const checkDstExists = async (): Promise<boolean> => {
      try {
        await fs.promises.lstat(dstTargetIo);
        return true;
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
        throw err;
      }
    };

    if (!isCaseOnlyRename && !input.overwrite && (await checkDstExists())) {
      throw new WorkspaceFileError(
        "VERSION_CONFLICT",
        `Destination already exists: ${dst.virtualPath} (pass overwrite=true to replace)`,
      );
    }

    await fs.promises.mkdir(path.dirname(dstTargetIo), { recursive: true });
    if (input.signal?.aborted) {
      throw new WorkspaceFileError("INTERNAL_ERROR", "Move aborted before rename");
    }
    if (!isCaseOnlyRename && !input.overwrite && (await checkDstExists())) {
      throw new WorkspaceFileError(
        "VERSION_CONFLICT",
        `Destination appeared concurrently before move: ${dst.virtualPath} (pass overwrite=true to replace)`,
      );
    }
    // Re-check abort IMMEDIATELY before final filesystem commit! (Fixes P0-07!)
    if (input.signal?.aborted) {
      throw new WorkspaceFileError("INTERNAL_ERROR", "Move aborted immediately before commit");
    }
    if (!input.overwrite && srcStat.isFile()) {
      await requireMoveLinks(src.ioPath, dstTargetIo);
      if (input.signal?.aborted) {
        throw new WorkspaceFileError("EXEC_CANCELLED", "Move aborted before staging");
      }
      // Transactional no-clobber file move — covers BOTH normal moves AND Windows case-only renames!
      // (Fixes P0-R6-02, P0-03 & P0-R8-02!)
      // 1) Atomically isolate src -> stagedSrc in source dir (for case-only rename, frees the case-insensitive name too!)
      // 2) Atomically commit stagedSrc -> dstTargetIo via link() (fails with EEXIST if dst or src was recreated concurrently!)
      // 3) Unlink ONLY stagedSrc AFTER commit succeeds (separated from commit try/catch so cleanup failure NEVER rolls back a committed move!)
      // 4) On rollback, also use atomic non-clobbering link(stagedSrc, src) + unlink(stagedSrc) so IDE saves are NEVER overwritten!
      const stagedSrc = `${src.ioPath}.t3mv.${crypto.randomBytes(4).toString("hex")}`;
      await fs.promises.rename(src.ioPath, stagedSrc);
      const restoreStagedAtomic = async (): Promise<boolean> => {
        try {
          try {
            await fs.promises.link(stagedSrc, src.ioPath);
          } catch (restoreError) {
            if (!cannotPublishLink(restoreError)) throw restoreError;
            // The mount may have changed after a successful probe. Exclusive
            // copy protects an editor's concurrent save even during rollback.
            await fs.promises.copyFile(stagedSrc, src.ioPath, fs.constants.COPYFILE_EXCL);
          }
        } catch (restoreError) {
          const code = (restoreError as NodeJS.ErrnoException)?.code;
          if (code === "EEXIST") return false;
          throw new WorkspaceFileError(
            "INTERNAL_ERROR",
            `Move rollback failed (${code ?? String(restoreError)}). Original preserved at "${stagedSrc}".`,
          );
        }
        await fs.promises.unlink(stagedSrc);
        return true;
      };

      let committed = false;
      try {
        if (input.signal?.aborted) {
          const restored = await restoreStagedAtomic();
          throw new WorkspaceFileError(
            "INTERNAL_ERROR",
            restored
              ? "Move aborted after staging; original restored"
              : `Move aborted after staging and source path was recreated concurrently. New file preserved at "${src.nativePath}"; original preserved at "${stagedSrc}".`,
          );
        }
        await fs.promises.link(stagedSrc, dstTargetIo);
        committed = true;
      } catch (linkErr: unknown) {
        if (linkErr instanceof WorkspaceFileError) throw linkErr;
        const code = (linkErr as NodeJS.ErrnoException)?.code;
        if (code === "EXDEV") {
          // Cross-volume file move (e.g. D:\ -> C:\): stream-copy to unique temp file on destination volume,
          // then atomically link into dstTargetIo (EEXIST safe!), then clean up temp & stagedSrc! (Fixes P0-08!)
          const stagedDst = `${dstTargetIo}.t3mv-dst.${crypto.randomBytes(4).toString("hex")}`;
          try {
            if (input.signal?.aborted) {
              const restored = await restoreStagedAtomic();
              throw new WorkspaceFileError(
                "INTERNAL_ERROR",
                restored
                  ? "Cross-volume move aborted before copy; original restored"
                  : `Cross-volume move aborted; original preserved at "${stagedSrc}".`,
              );
            }
            await fs.promises.copyFile(stagedSrc, stagedDst);
            if (input.signal?.aborted) {
              await fs.promises.unlink(stagedDst).catch(() => {});
              const restored = await restoreStagedAtomic();
              throw new WorkspaceFileError(
                "INTERNAL_ERROR",
                restored
                  ? "Cross-volume move aborted before commit; original restored"
                  : `Cross-volume move aborted; original preserved at "${stagedSrc}".`,
              );
            }
            await fs.promises.link(stagedDst, dstTargetIo);
            committed = true;
            await fs.promises.unlink(stagedDst).catch(() => {});
          } catch (cpErr: unknown) {
            await fs.promises.unlink(stagedDst).catch(() => {});
            if (cpErr instanceof WorkspaceFileError) throw cpErr;
            const restored = await restoreStagedAtomic();
            if ((cpErr as NodeJS.ErrnoException)?.code === "EEXIST") {
              throw new WorkspaceFileError(
                "VERSION_CONFLICT",
                restored
                  ? `Destination created concurrently before cross-volume move: ${dst.virtualPath} (pass overwrite=true to replace)`
                  : `Destination already exists (${dst.virtualPath}) and original preserved at "${stagedSrc}".`,
              );
            }
            throw cpErr;
          }
        } else if (code === "EEXIST") {
          const restored = await restoreStagedAtomic();
          throw new WorkspaceFileError(
            "VERSION_CONFLICT",
            restored
              ? `Destination created concurrently before atomic move: ${dst.virtualPath} (pass overwrite=true to replace)`
              : `Destination already exists (${dst.virtualPath}) AND source was concurrently recreated at "${src.nativePath}". Original preserved at "${stagedSrc}".`,
          );
        } else if (cannotPublishLink(linkErr)) {
          const restored = await restoreStagedAtomic();
          throw new WorkspaceFileError(
            restored ? "INTERNAL_ERROR" : "VERSION_CONFLICT",
            restored
              ? `Hard link publication failed (${code}) for ${dst.virtualPath}. Original restored.`
              : `Atomic non-overwrite move failed (${code}) and source was concurrently recreated at "${src.nativePath}"; original preserved at "${stagedSrc}".`,
          );
        } else {
          await restoreStagedAtomic();
          throw linkErr;
        }
      }

      if (committed) {
        // Post-commit cleanup is separated so unlink failure NEVER rolls back or misreports the committed move!
        await fs.promises.unlink(stagedSrc).catch(() => {});
      }
    } else if (isCaseOnlyRename) {
      // Directories (cannot hard-link) or explicit overwrite=true case-only renames
      const tmp = `${src.ioPath}.t3case.${crypto.randomBytes(4).toString("hex")}`;
      await fs.promises.rename(src.ioPath, tmp);
      try {
        await fs.promises.rename(tmp, dstTargetIo);
      } catch (err) {
        const occupied = await fs.promises.lstat(src.ioPath).then(
          () => true,
          (stErr: NodeJS.ErrnoException) => stErr.code !== "ENOENT",
        );
        if (!occupied) {
          await fs.promises.rename(tmp, src.ioPath).catch(() => {});
        }
        throw err;
      }
    } else {
      try {
        await fs.promises.rename(src.ioPath, dstTargetIo);
      } catch (renErr: unknown) {
        if ((renErr as NodeJS.ErrnoException)?.code !== "EXDEV") throw renErr;
        if (!input.overwrite && (await checkDstExists())) {
          throw new WorkspaceFileError(
            "VERSION_CONFLICT",
            `Destination already exists: ${dst.virtualPath} (pass overwrite=true to replace)`,
          );
        }
        // P0-08: Two-phase cross-volume staged move so concurrent writes to src path NEVER get lost!
        // 1) Atomically isolate src -> stagedSrc on source volume
        // 2) Copy stagedSrc -> stagedDst on destination volume
        // 3) Atomically commit stagedDst -> dstTargetIo (backing up existing dst if overwrite=true)
        // 4) Remove backupDst & stagedSrc ONLY after commit succeeds
        const stagedSrc = `${src.ioPath}.t3mv-src.${crypto.randomBytes(4).toString("hex")}`;
        const stagedDst = `${dstTargetIo}.t3mv-dst.${crypto.randomBytes(4).toString("hex")}`;
        const backupDst = `${dstTargetIo}.t3mv-bak.${crypto.randomBytes(4).toString("hex")}`;
        await fs.promises.rename(src.ioPath, stagedSrc);
        const restoreSrc = async () => {
          const occupied = await fs.promises.lstat(src.ioPath).then(
            () => true,
            (e: NodeJS.ErrnoException) => e.code !== "ENOENT",
          );
          if (!occupied) {
            await fs.promises.rename(stagedSrc, src.ioPath).catch(() => {});
          }
        };
        let backedUpDst = false;
        let committed = false;
        try {
          if (srcStat.isFile()) {
            await fs.promises.copyFile(stagedSrc, stagedDst);
          } else {
            await fs.promises.cp(stagedSrc, stagedDst, {
              recursive: true,
              force: true,
              verbatimSymlinks: true,
            });
          }
          if (input.signal?.aborted) {
            throw new WorkspaceFileError(
              "INTERNAL_ERROR",
              "Cross-volume move aborted before commit",
            );
          }
          if (!input.overwrite && (await checkDstExists())) {
            throw new WorkspaceFileError(
              "VERSION_CONFLICT",
              `Destination appeared concurrently before cross-volume move: ${dst.virtualPath}`,
            );
          }
          if (input.overwrite && (await checkDstExists())) {
            await fs.promises.rename(dstTargetIo, backupDst);
            backedUpDst = true;
          }
          await fs.promises.rename(stagedDst, dstTargetIo);
          committed = true;
        } catch (cpErr) {
          await fs.promises.rm(stagedDst, { recursive: true, force: true }).catch(() => {});
          if (backedUpDst) {
            await fs.promises.rename(backupDst, dstTargetIo).catch(() => {});
          }
          await restoreSrc();
          throw cpErr;
        }
        if (committed) {
          if (backedUpDst) {
            await fs.promises.rm(backupDst, { recursive: true, force: true }).catch(() => {});
          }
          await fs.promises.rm(stagedSrc, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
    return { from: src.virtualPath, to: dst.virtualPath, clientPath: dstTargetPath };
  };

  return withFileLock(lockKeys, runMove, input.signal);
}

/**
 * Safe deletion: operates on the directory ENTRY (never deletes a symlink's target file!),
 * refuses deleting directories containing read-only roots, and isolates cross-drive moves
 * via same-drive staging before copying to recycle folder (fixes P0-E!).
 */
export async function deleteOp(
  mapper: WorkspacePathMapper,
  input: { path: string; signal?: AbortSignal; trashDir?: string },
): Promise<{ path: string; movedToTrash: string }> {
  const resolved = mapper.resolveEntry(input.path, {
    requireWritable: true,
    checkNoReadOnlyDescendants: true,
  });
  if (resolved.relativePosix === "" || isProtectedSystemOrDriveRoot(resolved.nativePath)) {
    throw new WorkspaceFileError(
      "PATH_INVALID",
      "Refusing to delete a workspace root, drive root, or protected system directory",
    );
  }
  return withFileLock(
    resolved.canonicalKey,
    async () => {
      verifyEntry(mapper, input.path, resolved.canonicalKey);
      if (input.signal?.aborted) {
        throw new WorkspaceFileError("EXEC_CANCELLED", "Delete aborted");
      }
      try {
        await fs.promises.lstat(resolved.ioPath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          throw new WorkspaceFileError("NOT_FOUND", `Path not found: ${resolved.virtualPath}`);
        }
        throw err;
      }
      // P2-15: Keep public default portable under current user home; allow explicit client/env override.
      const configuredTrash = input.trashDir?.trim() || process.env.T3_REMOTE_TRASH_DIR?.trim();
      const trashBase = configuredTrash || path.join(os.homedir(), ".t3-remote-trash");
      await fs.promises.mkdir(trashBase, { recursive: true });
      if (input.signal?.aborted) {
        throw new WorkspaceFileError("INTERNAL_ERROR", "Delete aborted before moving to trash");
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const baseName = path.basename(resolved.nativePath);
      const dest = path.join(
        trashBase,
        `${stamp}_${crypto.randomBytes(3).toString("hex")}_${baseName}`,
      );
      try {
        await fs.promises.rename(resolved.ioPath, dest);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "EXDEV") {
          // Re-check abort BEFORE starting cross-drive staging/copy/remove! (Fixes P0-R4!)
          if (input.signal?.aborted) {
            throw new WorkspaceFileError(
              "INTERNAL_ERROR",
              "Delete aborted before cross-drive staging",
            );
          }
          // Cross-drive safe trash: first isolate atomically on source drive so concurrent writers stop!
          const staged = `${resolved.ioPath}.t3trash.${crypto.randomBytes(4).toString("hex")}`;
          await fs.promises.rename(resolved.ioPath, staged);
          try {
            if (input.signal?.aborted) {
              throw new WorkspaceFileError(
                "INTERNAL_ERROR",
                "Delete aborted after staging; rolling back",
              );
            }
            await fs.promises.cp(staged, dest, { recursive: true, verbatimSymlinks: true });
            if (input.signal?.aborted) {
              await fs.promises.rm(dest, { recursive: true, force: true }).catch(() => {});
              throw new WorkspaceFileError(
                "INTERNAL_ERROR",
                "Delete aborted before finalizing cross-drive trash; rolling back",
              );
            }
            await fs.promises.rm(staged, { recursive: true, force: true });
          } catch (copyErr) {
            // Atomic no-clobber rollback for files via link()+unlink() so concurrent IDE saves are NEVER overwritten! (Fixes P0-03!)
            const stagedStat = await fs.promises.lstat(staged).catch(() => null);
            if (stagedStat?.isFile()) {
              try {
                await fs.promises.link(staged, resolved.ioPath);
                await fs.promises.unlink(staged).catch(() => {});
                throw copyErr;
              } catch (rbErr: unknown) {
                if (rbErr === copyErr) throw copyErr;
                throw new WorkspaceFileError(
                  "VERSION_CONFLICT",
                  `Cross-drive delete aborted/failed and original path was recreated concurrently. Original untouched at "${resolved.nativePath}"; staged backup preserved at "${staged}".`,
                );
              }
            }
            let occupied = false;
            try {
              await fs.promises.lstat(resolved.ioPath);
              occupied = true;
            } catch (stErr: unknown) {
              if ((stErr as NodeJS.ErrnoException)?.code !== "ENOENT") occupied = true;
            }
            if (occupied) {
              throw new WorkspaceFileError(
                "VERSION_CONFLICT",
                `Cross-drive delete aborted/failed and original path was recreated concurrently. Original untouched at "${resolved.nativePath}"; staged backup preserved at "${staged}".`,
              );
            }
            await fs.promises.rename(staged, resolved.ioPath).catch(() => {});
            throw copyErr;
          }
        } else {
          throw err;
        }
      }
      return { path: resolved.virtualPath, movedToTrash: dest };
    },
    input.signal,
  );
}

// ---------- Image Viewing (native MCP image content) ----------

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export async function viewImageOp(
  mapper: WorkspacePathMapper,
  input: { path: string },
): Promise<{
  meta: {
    path: string;
    clientPath: string;
    mimeType: string;
    sizeBytes: number;
    width?: number;
    height?: number;
  };
  imageContent: { mimeType: string; base64Data: string };
}> {
  const resolved = mapper.resolve(input.path);
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(resolved.ioPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new WorkspaceFileError("NOT_FOUND", `Image not found: ${resolved.virtualPath}`);
    }
    throw err;
  }
  if (!st.isFile()) {
    throw new WorkspaceFileError("PATH_INVALID", `Path is not a file: ${resolved.virtualPath}`);
  }
  if (st.size > MAX_RAW_IMAGE_INPUT_BYTES) {
    throw new WorkspaceFileError(
      "FILE_TOO_LARGE",
      `Image exceeds ${MAX_RAW_IMAGE_INPUT_BYTES} byte raw input cap (${st.size} bytes): ${resolved.virtualPath}`,
    );
  }
  const ext = path.extname(resolved.nativePath).toLowerCase();
  const mimeType = IMAGE_MIME_BY_EXT[ext];
  if (!mimeType) {
    throw new WorkspaceFileError(
      "BINARY_FILE",
      `Unsupported image extension "${ext}". Supported: png, jpg, jpeg, webp, gif.`,
    );
  }
  const rawBuf = await fs.promises.readFile(resolved.ioPath);
  // Auto-downscale & compress large screenshots on local Windows client before sending over tunnel!
  // Pass stripped nativePath (not \\?\ ioPath) so .NET GDI+ Image.FromFile handles long/standard paths cleanly.
  const opt = await optimizeImageForWire(resolved.nativePath, rawBuf, mimeType);
  if (opt.buffer.length > MAX_IMAGE_BYTES) {
    throw new WorkspaceFileError(
      "FILE_TOO_LARGE",
      `Image exceeds ${MAX_IMAGE_BYTES} byte transfer cap even after compression (${opt.buffer.length} bytes): ${resolved.virtualPath}`,
    );
  }
  return {
    meta: {
      path: resolved.virtualPath,
      clientPath: resolved.nativePath,
      mimeType: opt.mimeType,
      sizeBytes: opt.buffer.length,
      ...imageDimensions(opt.buffer, opt.mimeType),
    },
    imageContent: {
      mimeType: opt.mimeType,
      base64Data: opt.buffer.toString("base64"),
    },
  };
}

// ---------- Text Read / Write / Edit (streaming large reads, strict UTF-8, CAS lock) ----------

export interface ReadFileResult {
  path: string;
  clientPath: string;
  version: string;
  encoding?: string;
  eol: EolStyle;
  hasBom: boolean;
  sizeBytes: number;
  totalLines: number | null;
  startLine: number;
  endLine: number;
  truncated: boolean;
  nextLine?: number;
  nextOffsetBytes?: number;
  content: string;
}

export async function readFileOp(
  mapper: WorkspacePathMapper,
  input: {
    path: string;
    startLine?: number;
    endLine?: number;
    /** Byte position within startLine, in the UTF-8 representation of its decoded text. */
    offsetBytes?: number;
    maxBytes?: number;
    numbered?: boolean;
    encoding?: "utf-8" | "gb18030" | "gbk" | "utf-16le";
    signal?: AbortSignal;
  },
): Promise<ReadFileResult> {
  const throwIfAborted = () => {
    if (input.signal?.aborted) {
      throw new WorkspaceFileError("EXEC_CANCELLED", "File read cancelled");
    }
  };
  throwIfAborted();
  const resolved = mapper.resolve(input.path);
  const { startLine, endLine: requestedEnd } = readRange(input.startLine, input.endLine);
  const maxBytes = pageBytes("read", input.maxBytes);
  const offset = integer(input.offsetBytes);
  let skipBytes = offset;
  let actualEnd = 0;
  let bytesUsed = 0;
  let nextLine: number | undefined;
  let nextOffsetBytes: number | undefined;
  const outLines: string[] = [];

  // Skip as streaming chunks arrive, so a multi-megabyte offset does not grow carry.
  const skipPrefix = (piece: string): string => {
    if (!skipBytes) return piece;
    const buf = Buffer.from(piece);
    if (skipBytes >= buf.length) {
      skipBytes -= buf.length;
      return "";
    }
    if (utf8Start(buf, skipBytes) !== skipBytes) {
      throw new WorkspaceFileError("PATH_INVALID", "offsetBytes splits a UTF-8 character");
    }
    const rest = buf.toString("utf8", skipBytes);
    skipBytes = 0;
    return rest;
  };
  const pushLine = (lineNo: number, rawLine: string): boolean => {
    if (lineNo < startLine) return true;
    if (skipBytes > 0)
      throw new WorkspaceFileError("PATH_INVALID", "offsetBytes exceeds the selected line");
    if (lineNo > requestedEnd) {
      nextLine = lineNo;
      return false;
    }
    const prefix = input.numbered === false ? "" : `${lineNo}: `;
    const available = maxBytes - bytesUsed - (outLines.length ? 1 : 0) - prefix.length;
    if (Buffer.byteLength(rawLine) > available) {
      nextLine = lineNo;
      if (!outLines.length) {
        const clipped = truncateUtf8Safe(rawLine, available).text;
        outLines.push(prefix + clipped);
        actualEnd = lineNo;
        nextOffsetBytes = offset + Buffer.byteLength(clipped);
      }
      return false;
    }
    bytesUsed += (outLines.length ? 1 : 0) + prefix.length + Buffer.byteLength(rawLine);
    outLines.push(prefix + rawLine);
    actualEnd = lineNo;
    return true;
  };
  const page = () => ({
    startLine,
    endLine: actualEnd,
    truncated: nextLine !== undefined,
    ...(nextLine !== undefined ? { nextLine } : {}),
    ...(nextOffsetBytes !== undefined ? { nextOffsetBytes } : {}),
    content: outLines.join("\n"),
  });
  const requestedEncoding = input.encoding ?? "utf-8";

  // P1-R3-01: Acquire the per-file coordination lock for stat + small-file read OR large-file fd open!
  // - Small files (<= 8 MiB) complete reading inside the lock, eliminating read-before-write races.
  // - Large files (> 8 MiB) open a stable fd inside the lock, then release the lock before streaming
  //   so long scans never starve subsequent writes while remaining immune to target path swaps!
  const snapshot = await withFileLock(
    resolved.canonicalKey,
    async (): Promise<
      | { kind: "small"; st: fs.Stats; buf: Buffer }
      | { kind: "large"; st: fs.Stats; fd: fs.promises.FileHandle; probe: Buffer }
    > => {
      mapper.reverify(resolved);
      throwIfAborted();
      let st: fs.Stats;
      try {
        st = await fs.promises.stat(resolved.ioPath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          throw new WorkspaceFileError("NOT_FOUND", `File not found: ${resolved.virtualPath}`);
        }
        throw err;
      }
      throwIfAborted();
      if (!st.isFile()) {
        throw new WorkspaceFileError("PATH_INVALID", `Path is not a file: ${resolved.virtualPath}`);
      }
      if (st.size > STREAM_READ_THRESHOLD_BYTES) {
        const fd = await fs.promises.open(resolved.ioPath, "r");
        const probe = Buffer.alloc(Math.min(8192, st.size));
        try {
          throwIfAborted();
          await fd.read(probe, 0, probe.length, 0);
          throwIfAborted();
        } catch (err) {
          await fd.close().catch(() => {});
          throw err;
        }
        return { kind: "large", st, fd, probe };
      }
      let buf: Buffer;
      try {
        buf = await fs.promises.readFile(resolved.ioPath, { signal: input.signal });
      } catch (err: unknown) {
        if (input.signal?.aborted || (err as { name?: string })?.name === "AbortError") {
          throw new WorkspaceFileError("EXEC_CANCELLED", "File read cancelled");
        }
        throw err;
      }
      throwIfAborted();
      return { kind: "small", st, buf };
    },
    input.signal,
  );

  // Streaming path for large files (> 8 MiB) so reading a 2GB CSV/log never OOMs Client A!
  // P2-01: Honor explicit encoding ("gb18030" / "gbk" / "utf-16le") in streaming path too!
  if (snapshot.kind === "large") {
    const { st, fd, probe } = snapshot;
    // P1-R4-01: Enforce single close ownership of the FileHandle so Node 24 never double-closes
    // and triggers EBADF! Until handed off to the ReadStream, outer `finally` owns `fd.close()`;
    // once the stream is created with `autoClose: true`, the stream exclusively owns closing `fd`.
    let fdOwnedByStream = false;
    try {
      throwIfAborted();
      if (requestedEncoding === "utf-8" && isProbablyBinary(probe)) {
        throw new WorkspaceFileError(
          "BINARY_FILE",
          `File appears to be binary (${st.size} bytes): ${resolved.virtualPath}`,
        );
      }
      let lineNo = 0;

      // P1-18: Unify UTF-8 and non-UTF-8 large-file streaming on the bounded 64 KiB chunked TextDecoder loop.
      throwIfAborted();
      const decoder = new TextDecoder(requestedEncoding === "gbk" ? "gb18030" : requestedEncoding, {
        fatal: requestedEncoding === "utf-8",
        ignoreBOM: false,
      });
      const hasFileHandleStream =
        typeof (fd as unknown as { createReadStream?: unknown }).createReadStream === "function";
      const hasNumericFd = typeof fd.fd === "number" && fd.fd >= 0;
      const stream = hasFileHandleStream
        ? fs.createReadStream(resolved.ioPath, {
            fd,
            start: 0,
            autoClose: true,
            highWaterMark: 64 * 1024,
          })
        : hasNumericFd
          ? fs.createReadStream(resolved.ioPath, {
              fd: fd.fd,
              start: 0,
              autoClose: true,
              highWaterMark: 64 * 1024,
            })
          : fs.createReadStream(resolved.ioPath, { highWaterMark: 64 * 1024 });
      if (hasFileHandleStream || hasNumericFd) {
        fdOwnedByStream = true;
      }
      const onAbort = () => {
        stream.destroy();
      };
      input.signal?.addEventListener("abort", onAbort, { once: true });
      let carry = "";
      let pendingCr = false;
      let firstChunk = true;
      let stoppedEarly = false;
      const emitCompletedLine = (rawLine: string) => pushLine(++lineNo, rawLine);
      // P2-R1-02: Incremental LF / CRLF / standalone-CR line splitter preserving cross-chunk CRLF boundaries.
      const processDecodedSegment = (decoded: string): boolean => {
        let i = 0;
        const len = decoded.length;
        if (pendingCr && len > 0) {
          pendingCr = false;
          if (decoded.charCodeAt(0) === 0x0a) {
            i = 1; // Previous chunk ended with \r and this chunk starts with \n -> single CRLF
          }
          const rawLine = carry;
          carry = "";
          if (!emitCompletedLine(rawLine)) return false;
        }
        let segStart = i;
        while (i < len) {
          const ch = decoded.charCodeAt(i);
          if (ch === 0x0a || ch === 0x0d) {
            const piece = decoded.slice(segStart, i);
            const nextLineNo = lineNo + 1;
            if (ch === 0x0d && i + 1 === len) {
              // Defer trailing \r at chunk end until next chunk or EOF tells us if \n follows
              if (nextLineNo >= startLine) {
                carry += skipPrefix(piece);
              }
              pendingCr = true;
              return true;
            }
            const fullLine = nextLineNo < startLine ? "" : carry + skipPrefix(piece);
            carry = "";
            if (ch === 0x0d && i + 1 < len && decoded.charCodeAt(i + 1) === 0x0a) {
              i += 2;
            } else {
              i += 1;
            }
            segStart = i;
            if (!emitCompletedLine(fullLine)) return false;
            continue;
          }
          i += 1;
        }
        if (segStart < len) {
          const tail = decoded.slice(segStart);
          const nextLineNo = lineNo + 1;
          if (nextLineNo >= startLine) {
            carry += skipPrefix(tail);
            if (Buffer.byteLength(carry) > maxBytes) {
              emitCompletedLine(carry);
              return false;
            }
          }
        }
        return true;
      };
      try {
        for await (const rawChunk of stream) {
          throwIfAborted();
          let buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
          if (firstChunk) {
            firstChunk = false;
            if (
              requestedEncoding === "utf-16le" &&
              buf.length >= 2 &&
              buf[0] === 0xff &&
              buf[1] === 0xfe
            ) {
              buf = buf.subarray(2);
            }
          }
          const decoded = decoder.decode(buf, { stream: true });
          if (!processDecodedSegment(decoded)) {
            stoppedEarly = true;
            break;
          }
        }
        throwIfAborted();
        if (!stoppedEarly) {
          const flushed = decoder.decode();
          if (flushed.length > 0) {
            if (!processDecodedSegment(flushed)) {
              stoppedEarly = true;
            }
          }
          if (!stoppedEarly && (pendingCr || carry.length > 0)) {
            pendingCr = false;
            const finalLine = carry;
            carry = "";
            emitCompletedLine(finalLine);
          }
        }
      } catch (err: unknown) {
        if (input.signal?.aborted) {
          throw new WorkspaceFileError("EXEC_CANCELLED", "File read cancelled");
        }
        if (requestedEncoding === "utf-8" && err instanceof TypeError) {
          throw new WorkspaceFileError(
            "ENCODING_ERROR",
            `File "${resolved.virtualPath}" is not valid UTF-8 (possibly GBK/GB18030 or UTF-16). Re-call workspace_read_file with encoding="gb18030" or "utf-16le".`,
          );
        }
        throw err;
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
        stream.destroy();
      }

      const probeText =
        requestedEncoding === "utf-8"
          ? probe.toString("utf8")
          : new TextDecoder(requestedEncoding === "gbk" ? "gb18030" : requestedEncoding, {
              fatal: false,
            }).decode(probe);
      const hasBom =
        requestedEncoding === "utf-16le"
          ? probe.length >= 2 && probe[0] === 0xff && probe[1] === 0xfe
          : probe.length >= 3 && probe[0] === 0xef && probe[1] === 0xbb && probe[2] === 0xbf;

      return {
        path: resolved.virtualPath,
        clientPath: resolved.nativePath,
        version: `stream:${st.size}:${Math.trunc(st.mtimeMs)}`,
        encoding: requestedEncoding,
        eol: detectEolFromText(probeText),
        hasBom,
        sizeBytes: st.size,
        totalLines: null,
        ...page(),
      };
    } finally {
      if (!fdOwnedByStream) {
        await fd.close().catch(() => {});
      }
    }
  }

  // Standard path (<= 8 MiB): strict UTF-8 by default, or explicit encoding ("gb18030" / "gbk" / "utf-16le")
  const { buf } = snapshot;
  if (requestedEncoding === "utf-8" && isProbablyBinary(buf)) {
    throw new WorkspaceFileError(
      "BINARY_FILE",
      `File appears to be binary or UTF-16 (${buf.length} bytes): ${resolved.virtualPath}. If it is UTF-16LE text, pass encoding="utf-16le".`,
    );
  }

  const version = computeBufferVersion(buf);
  const { hasBom, text, eol } =
    requestedEncoding === "utf-8"
      ? decodeStrictUtf8(buf, resolved.virtualPath)
      : decodeWithExplicitEncoding(buf, requestedEncoding, resolved.virtualPath);
  // P2-R3-02: Split LF, CRLF, and standalone CR consistently with large-file streaming reads.
  const lines = text.replace(/\r\n|\r/g, "\n").split("\n");
  const totalLines = lines.length;
  for (let lineNo = startLine; lineNo <= totalLines; lineNo++) {
    if (!pushLine(lineNo, skipPrefix(lines[lineNo - 1]!))) break;
  }

  return {
    path: resolved.virtualPath,
    clientPath: resolved.nativePath,
    version,
    encoding: requestedEncoding,
    eol,
    hasBom,
    sizeBytes: buf.length,
    totalLines,
    ...page(),
  };
}

export interface WriteFileResult {
  path: string;
  clientPath: string;
  created: boolean;
  previousVersion?: string;
  version: string;
  eol: EolStyle;
  sizeBytes: number;
  diffPreview: string;
}

export async function writeFileOp(
  mapper: WorkspacePathMapper,
  input: {
    path: string;
    content: string;
    expectedVersion?: string;
    eol?: "preserve" | "lf" | "crlf";
    signal?: AbortSignal;
  },
): Promise<WriteFileResult> {
  const resolved = mapper.resolve(input.path, { requireWritable: true });
  if (Buffer.byteLength(input.content, "utf8") > MAX_EDIT_FILE_BYTES) {
    throw new WorkspaceFileError(
      "FILE_TOO_LARGE",
      `Write payload exceeds ${MAX_EDIT_FILE_BYTES} byte safety limit`,
    );
  }

  return withFileLock(
    resolved.canonicalKey,
    async () => {
      mapper.reverify(resolved, { requireWritable: true });

      let existingBuf: Buffer | null = null;
      try {
        const st = await fs.promises.stat(resolved.ioPath);
        if (st.size > MAX_EDIT_FILE_BYTES) {
          throw new WorkspaceFileError(
            "FILE_TOO_LARGE",
            `Existing file exceeds safe text write limit (${st.size} bytes)`,
          );
        }
        existingBuf = await fs.promises.readFile(resolved.ioPath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      }

      let previousVersion: string | undefined;
      let existingText = "";
      const isBatchScript = /\.(bat|cmd)$/i.test(resolved.nativePath);
      let targetEol: EolStyle = isBatchScript ? "crlf" : "lf";
      let hasBom = false;

      if (existingBuf !== null) {
        if (isProbablyBinary(existingBuf)) {
          throw new WorkspaceFileError(
            "BINARY_FILE",
            `Refusing to overwrite existing binary file with text tool: ${resolved.virtualPath}`,
          );
        }
        previousVersion = computeBufferVersion(existingBuf);
        const detected = decodeStrictUtf8(existingBuf, resolved.virtualPath);
        existingText = detected.text;
        hasBom = detected.hasBom;
        if (detected.eol === "crlf" || detected.eol === "lf") {
          targetEol = detected.eol;
        } else if (detected.eol === "mixed" && (!input.eol || input.eol === "preserve")) {
          // Preserve exact content line endings if caller passed mixed endings, or avoid silent CRLF normalization
          targetEol = "mixed";
        }
        if (input.expectedVersion && input.expectedVersion !== previousVersion) {
          throw new WorkspaceFileError(
            "VERSION_CONFLICT",
            `File "${resolved.virtualPath}" changed on client since version ${input.expectedVersion} (current: ${previousVersion}). Re-read before overwriting.`,
            {
              currentVersion: previousVersion,
              currentEol: detected.eol,
              diffPreview: buildCompactDiff(existingText, input.content),
            },
          );
        }
      } else if (input.expectedVersion && input.expectedVersion !== "NONE") {
        throw new WorkspaceFileError(
          "VERSION_CONFLICT",
          `Expected existing version ${input.expectedVersion}, but file does not exist: ${resolved.virtualPath}`,
          { currentVersion: "NONE", currentEol: "none" },
        );
      }

      if (input.eol === "lf") targetEol = "lf";
      else if (input.eol === "crlf") targetEol = "crlf";

      const outBuf =
        targetEol === "mixed"
          ? hasBom
            ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(input.content, "utf8")])
            : Buffer.from(input.content, "utf8")
          : applyEolAndBom(input.content, targetEol, hasBom);

      verifyEncodedSize(outBuf);

      // P1-01: Stage new file to unique temp file and publish atomically via no-clobber link()
      // so ENOSPC / mid-write failure never leaves a partial file at the final path!
      if (existingBuf === null) {
        await publishNewFileNoClobber(resolved.ioPath, outBuf, {
          virtualPath: resolved.virtualPath,
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } else {
        await atomicWriteBuffer(resolved.ioPath, outBuf, {
          ...(previousVersion ? { expectedVersion: previousVersion } : {}),
          virtualPath: resolved.virtualPath,
          ...(input.signal ? { signal: input.signal } : {}),
        });
      }

      const newVersion = computeBufferVersion(outBuf);
      return {
        path: resolved.virtualPath,
        clientPath: resolved.nativePath,
        created: existingBuf === null,
        ...(previousVersion ? { previousVersion } : {}),
        version: newVersion,
        eol: targetEol,
        sizeBytes: outBuf.length,
        diffPreview: buildCompactDiff(existingText, input.content),
      };
    },
    input.signal,
  );
}

export interface EditFileResult {
  path: string;
  clientPath: string;
  previousVersion: string;
  version: string;
  eol: EolStyle;
  replacements: number;
  diffPreview: string;
}

export async function editFileOp(
  mapper: WorkspacePathMapper,
  input: {
    path: string;
    oldText: string;
    newText: string;
    replaceAll?: boolean;
    expectedVersion?: string;
    signal?: AbortSignal;
  },
): Promise<EditFileResult> {
  const resolved = mapper.resolve(input.path, { requireWritable: true });
  if (input.oldText.length === 0) {
    throw new WorkspaceFileError("PATH_INVALID", "oldText must not be empty");
  }

  return withFileLock(
    resolved.canonicalKey,
    async () => {
      mapper.reverify(resolved, { requireWritable: true });

      let st: fs.Stats;
      try {
        st = await fs.promises.stat(resolved.ioPath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          throw new WorkspaceFileError("NOT_FOUND", `File not found: ${resolved.virtualPath}`);
        }
        throw err;
      }
      if (st.size > MAX_EDIT_FILE_BYTES) {
        throw new WorkspaceFileError(
          "FILE_TOO_LARGE",
          `File (${st.size} bytes) exceeds safe text edit limit (${MAX_EDIT_FILE_BYTES} bytes)`,
        );
      }

      const buf = await fs.promises.readFile(resolved.ioPath);
      if (isProbablyBinary(buf)) {
        throw new WorkspaceFileError(
          "BINARY_FILE",
          `Cannot text-edit binary file: ${resolved.virtualPath}`,
        );
      }

      const previousVersion = computeBufferVersion(buf);
      const { hasBom, text, eol } = decodeStrictUtf8(buf, resolved.virtualPath);

      if (input.expectedVersion && input.expectedVersion !== previousVersion) {
        throw new WorkspaceFileError(
          "VERSION_CONFLICT",
          `File "${resolved.virtualPath}" was modified on client (expected ${input.expectedVersion}, current ${previousVersion}). Re-read before editing.`,
          { currentVersion: previousVersion, currentEol: eol },
        );
      }

      const { updated, replacements, matchedEol } = replaceInOriginalPreservingUntouchedEols(
        text,
        input.oldText,
        input.newText,
        Boolean(input.replaceAll),
      );

      if (replacements === 0) {
        throw new WorkspaceFileError(
          "MATCH_NOT_FOUND",
          `oldText not found in "${resolved.virtualPath}". Re-read the file to verify exact lines.`,
          { currentVersion: previousVersion, currentEol: eol },
        );
      }
      if (replacements > 1 && !input.replaceAll) {
        throw new WorkspaceFileError(
          "AMBIGUOUS_MATCH",
          `oldText matched ${replacements} times in "${resolved.virtualPath}". Provide more surrounding context or set replaceAll=true.`,
          { currentVersion: previousVersion, currentEol: eol },
        );
      }

      const outBuf = Buffer.from(hasBom ? "\ufeff" + updated : updated, "utf8");
      verifyEncodedSize(outBuf);
      await atomicWriteBuffer(resolved.ioPath, outBuf, {
        expectedVersion: previousVersion,
        virtualPath: resolved.virtualPath,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const newVersion = computeBufferVersion(outBuf);

      return {
        path: resolved.virtualPath,
        clientPath: resolved.nativePath,
        previousVersion,
        version: newVersion,
        eol: matchedEol,
        replacements,
        diffPreview: buildCompactDiff(text, updated),
      };
    },
    input.signal,
  );
}

// ---------- Local Fast Glob & Grep (supports BOTH single files and directories!) ----------

function globToRegExp(pattern: string, caseInsensitive: boolean): RegExp {
  const clean = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  let re = "^";
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i]!;
    if (ch === "*") {
      if (clean[i + 1] === "*") {
        if (clean[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if (ch === "{") {
      const close = clean.indexOf("}", i);
      if (close !== -1) {
        const alts = clean
          .slice(i + 1, close)
          .split(",")
          .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
        re += `(?:${alts.join("|")})`;
        i = close + 1;
      } else {
        re += "\\{";
        i += 1;
      }
    } else if (/[.+^$()|[\]\\]/.test(ch)) {
      re += "\\" + ch;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re, caseInsensitive ? "i" : "");
}

async function walkWorkspaceFiles(
  baseResolved: ResolvedWorkspacePath,
  opts: {
    maxFilesVisited: number;
    includeIgnored: boolean;
    onFile: (
      relPosix: string,
      fullVirtual: string,
      nativeAbs: string,
    ) => Promise<boolean> | boolean;
  },
): Promise<{ visitedFiles: number; stoppedEarly: boolean }> {
  let visitedFiles = 0;
  let stoppedEarly = false;
  const queue: Array<{ nativeDir: string; relPrefix: string }> = [
    { nativeDir: baseResolved.nativePath, relPrefix: "" },
  ];
  let qIdx = 0;

  while (qIdx < queue.length && !stoppedEarly) {
    const current = queue[qIdx++]!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(toLongWindowsPath(current.nativeDir), {
        withFileTypes: true,
      });
    } catch {
      continue;
    }
    // Cursor requests repeat the walk, so traversal order must be stable across pages.
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const d of entries) {
      if (d.isSymbolicLink()) continue;
      const relPosix = current.relPrefix ? `${current.relPrefix}/${d.name}` : d.name;
      const nativeAbs = path.join(current.nativeDir, d.name);
      if (d.isDirectory()) {
        if (!opts.includeIgnored && DEFAULT_IGNORED_DIRS.has(d.name)) continue;
        if (
          !opts.includeIgnored &&
          !baseResolved.isInsideWorkspace &&
          EXTERNAL_ROOT_IGNORED_DIRS.has(d.name)
        ) {
          continue;
        }
        queue.push({ nativeDir: nativeAbs, relPrefix: relPosix });
      } else if (d.isFile()) {
        visitedFiles++;
        if (visitedFiles > opts.maxFilesVisited) {
          stoppedEarly = true;
          break;
        }
        const fullVirtual =
          baseResolved.virtualPath === "."
            ? relPosix
            : baseResolved.virtualPath.endsWith("/")
              ? `${baseResolved.virtualPath}${relPosix}`
              : `${baseResolved.virtualPath}/${relPosix}`;
        const keepGoing = await opts.onFile(relPosix, fullVirtual, nativeAbs);
        if (!keepGoing) {
          stoppedEarly = true;
          break;
        }
      }
    }
  }

  return { visitedFiles, stoppedEarly };
}

export async function globFilesOp(
  mapper: WorkspacePathMapper,
  input: {
    pattern: string;
    path?: string;
    offset?: number;
    maxResults?: number;
    maxBytes?: number;
    includeIgnored?: boolean;
  },
): Promise<{ matches: string[]; truncated: boolean; visitedFiles: number }> {
  const baseResolved = mapper.resolve(input.path ?? ".");
  const select = rowWindow("glob", input.maxResults, input);
  const regex = globToRegExp(input.pattern, process.platform === "win32");
  const matches: string[] = [];

  const { visitedFiles, stoppedEarly } = await walkWorkspaceFiles(baseResolved, {
    maxFilesVisited: 50_000,
    includeIgnored: Boolean(input.includeIgnored),
    onFile: (relPosix, fullVirtual) => {
      if (regex.test(relPosix) || regex.test(fullVirtual)) {
        const decision = select(fullVirtual);
        if (decision === "full") return false;
        if (decision === "take") matches.push(fullVirtual);
      }
      return true;
    },
  });

  return { matches, truncated: stoppedEarly, visitedFiles };
}

export async function grepFilesOp(
  mapper: WorkspacePathMapper,
  input: {
    pattern: string;
    path?: string;
    glob?: string;
    caseInsensitive?: boolean;
    fixedString?: boolean;
    offset?: number;
    filesOnly?: boolean;
    maxResults?: number;
    maxBytes?: number;
    includeIgnored?: boolean;
  },
  opts?: { rgPath?: string | null },
): Promise<{
  matches: GrepMatch[];
  truncated: boolean;
  engine: "rg" | "node";
  scannedFiles?: number;
}> {
  const baseResolved = mapper.resolve(input.path ?? ".");
  const select = rowWindow("grep", input.maxResults, input);
  const pageLimit = pageBytes("grep", input.maxBytes);
  const matches: GrepMatch[] = [];
  let truncated = false;
  const visit = (file: string, line: number, text: Buffer, start: number, end: number) => {
    const match = input.filesOnly
      ? { path: file, line, text: "" }
      : grepMatch(file, line, text, start, end, pageLimit);
    const decision = select(file, match.text);
    if (decision === "take") matches.push(match);
    truncated = decision === "full";
    return !truncated;
  };

  let targetStat: fs.Stats;
  try {
    targetStat = await fs.promises.stat(baseResolved.ioPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new WorkspaceFileError(
        "NOT_FOUND",
        `Search target not found: ${baseResolved.virtualPath}`,
      );
    }
    throw err;
  }

  if (opts?.rgPath) {
    const args: string[] = [];
    if (input.caseInsensitive) args.push("-i");
    if (input.fixedString) args.push("-F");
    if (input.glob) args.push("-g", input.glob);
    if (input.includeIgnored) args.push("--no-ignore");
    if (input.filesOnly) args.push("--max-count=1");
    args.push("--", input.pattern, baseResolved.nativePath);
    try {
      await searchRipgrep(opts.rgPath, args, (file, line, text, start, end) =>
        visit(mapper.toVirtualPath(file) ?? baseResolved.virtualPath, line, text, start, end),
      );
      return { matches, truncated, engine: "rg" };
    } catch (err) {
      if (err instanceof RipgrepPipeError)
        throw new WorkspaceFileError("INTERNAL_ERROR", err.message);
      if (err instanceof RipgrepError) throw new WorkspaceFileError("PATH_INVALID", err.message);
      // A missing optional binary can use Node. A real search error must be visible.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  // Pure Node fallback — handles BOTH single file AND directory targets accurately!
  const fileRegex = input.glob ? globToRegExp(input.glob, process.platform === "win32") : null;
  const escaped = input.fixedString
    ? input.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    : input.pattern;
  let searchRe: RegExp;
  try {
    searchRe = new RegExp(escaped, input.caseInsensitive ? "i" : "");
  } catch (err: unknown) {
    throw new WorkspaceFileError(
      "PATH_INVALID",
      `Invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const scanOneFile = async (fullVirtual: string, nativeAbs: string): Promise<boolean> => {
    let buf: Buffer;
    try {
      const st = await fs.promises.stat(toLongWindowsPath(nativeAbs));
      if (st.size > 2 * 1024 * 1024) return true;
      buf = await fs.promises.readFile(toLongWindowsPath(nativeAbs));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (targetStat.isDirectory() && (code === "ENOENT" || code === "EACCES" || code === "EPERM"))
        return true;
      throw err;
    }
    if (isProbablyBinary(buf)) return true;
    const lines = normalizeToLf(buf.toString("utf8")).split("\n");
    for (const [index, line] of lines.entries()) {
      const match = searchRe.exec(line);
      if (!match) continue;
      const start = Buffer.byteLength(line.slice(0, match.index));
      if (
        !visit(
          fullVirtual,
          index + 1,
          Buffer.from(line),
          start,
          start + Buffer.byteLength(match[0]),
        )
      )
        return false;
      if (input.filesOnly) break;
    }
    return true;
  };

  if (targetStat.isFile()) {
    await scanOneFile(baseResolved.virtualPath, baseResolved.nativePath);
    return { matches, truncated, engine: "node", scannedFiles: 1 };
  }

  const { visitedFiles, stoppedEarly } = await walkWorkspaceFiles(baseResolved, {
    maxFilesVisited: 25_000,
    includeIgnored: Boolean(input.includeIgnored),
    onFile: async (relPosix, fullVirtual, nativeAbs) => {
      if (fileRegex && !fileRegex.test(relPosix) && !fileRegex.test(fullVirtual)) {
        return true;
      }
      return scanOneFile(fullVirtual, nativeAbs);
    },
  });

  if (stoppedEarly) truncated = true;
  return { matches, truncated, engine: "node", scannedFiles: visitedFiles };
}
