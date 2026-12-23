import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { EolStyle } from "../protocol/types.ts";
import {
  type ResolvedWorkspacePath,
  type WorkspacePathMapper,
  isProtectedSystemOrDriveRoot,
  toLongWindowsPath,
} from "./pathMapper.ts";
import { optimizeImageForWire } from "./imageOptimize.ts";

const execFileAsync = promisify(execFile);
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

const DEFAULT_MAX_READ_BYTES = 128 * 1024;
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
    this.conflict = conflict;
  }
}

// ---------- Per-file async mutex (eliminates concurrent same-version write/edit races) ----------

const fileLocks = new Map<string, Promise<void>>();

async function withFileLock<T>(
  canonicalKey: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new WorkspaceFileError("INTERNAL_ERROR", "Operation aborted before acquiring file lock");
  }
  const prev = fileLocks.get(canonicalKey) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  fileLocks.set(canonicalKey, chained);
  await prev;
  try {
    // Re-check AbortSignal AFTER waiting on file lock (fixes P0-B queued write after unbind!)
    if (signal?.aborted) {
      throw new WorkspaceFileError("INTERNAL_ERROR", "Operation aborted while waiting for file lock");
    }
    return await fn();
  } finally {
    release();
    if (fileLocks.get(canonicalKey) === chained) {
      fileLocks.delete(canonicalKey);
    }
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
export function decodeStrictUtf8(buf: Buffer, virtualPath: string): {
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
  const hasBom =
    encoding === "utf-16le" && buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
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

export function applyEolAndBom(lfText: string, eol: EolStyle, hasBom: boolean): Buffer {
  const normalized = normalizeToLf(lfText);
  const finalText = eol === "crlf" ? normalized.replace(/\n/g, "\r\n") : normalized;
  const body = Buffer.from(finalText, "utf8");
  if (!hasBom) return body;
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]);
}

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without splitting surrogate pairs or multi-byte chars.
 */
export function truncateUtf8Safe(input: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(input, "utf8") <= maxBytes) {
    return { text: input, truncated: false };
  }
  let bytes = 0;
  let endIdx = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    endIdx += ch.length;
  }
  return { text: input.slice(0, endIdx), truncated: true };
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
    return { updated: original, replacements: matchRanges.length, matchedEol: detectEolFromText(original) };
  }

  const fileEol = detectEolFromText(original);
  const parts: string[] = [];
  let cursor = 0;
  for (const r of matchRanges) {
    parts.push(original.slice(cursor, r.origStart));
    // Preserve the local EOL of the matched region (or fallback to file's dominant EOL)
    const matchedSlice = original.slice(r.origStart, r.origEnd);
    const localEol = detectEolFromText(matchedSlice);
    const useCrlf =
      localEol === "crlf" || (localEol === "none" && fileEol === "crlf");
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

async function atomicWriteBuffer(
  ioPath: string,
  data: Buffer,
  opts?: { expectedVersion?: string; virtualPath?: string; signal?: AbortSignal },
): Promise<void> {
  const dir = path.dirname(ioPath);
  if (opts?.signal?.aborted) {
    throw new WorkspaceFileError("INTERNAL_ERROR", "Operation aborted before staging write");
  }
  await fs.promises.mkdir(dir, { recursive: true });
  if (opts?.signal?.aborted) {
    throw new WorkspaceFileError("INTERNAL_ERROR", "Operation aborted after mkdir");
  }
  const tmpName = `.t3rw.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  try {
    await fs.promises.writeFile(tmpPath, data);
    let lastErr: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (opts?.signal?.aborted) {
        throw new WorkspaceFileError("INTERNAL_ERROR", "Operation aborted before atomic commit");
      }
      // Pre-rename external modification guard (fixes P0-H: detect VS Code save right before rename!)
      if (opts?.expectedVersion && opts.expectedVersion !== "NONE") {
        let curBuf: Buffer | null = null;
        try {
          curBuf = await fs.promises.readFile(ioPath);
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
        }
        // Re-check abort IMMEDIATELY after async re-read before rename! (Fixes P0-10!)
        if (opts?.signal?.aborted) {
          throw new WorkspaceFileError("INTERNAL_ERROR", "Operation aborted during commit re-read");
        }
        const curVer = curBuf ? computeBufferVersion(curBuf) : "NONE";
        if (curVer !== opts.expectedVersion) {
          throw new WorkspaceFileError(
            "VERSION_CONFLICT",
            `External modification detected on "${opts.virtualPath ?? ioPath}" right before commit (expected ${opts.expectedVersion}, found ${curVer}).`,
            { currentVersion: curVer, currentEol: curBuf ? detectEolAndBom(curBuf).eol : "none" },
          );
        }
      }
      if (opts?.signal?.aborted) {
        throw new WorkspaceFileError("INTERNAL_ERROR", "Operation aborted right before rename");
      }
      try {
        await fs.promises.rename(tmpPath, ioPath);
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
  input: { path?: string; maxEntries?: number; includeIgnored?: boolean },
): Promise<ListDirResult> {
  const resolved = mapper.resolve(input.path ?? ".");
  const maxEntries = Math.min(Math.max(input.maxEntries ?? 200, 1), 1000);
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
    if (entries.length >= maxEntries) {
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
        const st = await fs.promises.stat(toLongWindowsPath(path.join(resolved.nativePath, d.name)));
        size = st.size;
      } catch {
        // ignore transient stat error
      }
    }
    entries.push({ name: d.name, path: entryVirtual, kind, ...(size !== undefined ? { size } : {}) });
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
  input: { path: string },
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
}

export async function mkdirOp(
  mapper: WorkspacePathMapper,
  input: { path: string; signal?: AbortSignal },
): Promise<{ path: string; clientPath: string; created: boolean }> {
  if (input.signal?.aborted) {
    throw new WorkspaceFileError("INTERNAL_ERROR", "Mkdir aborted");
  }
  const resolved = mapper.resolve(input.path, { requireWritable: true });
  const existed = fs.existsSync(resolved.ioPath);
  if (input.signal?.aborted) {
    throw new WorkspaceFileError("INTERNAL_ERROR", "Mkdir aborted");
  }
  await fs.promises.mkdir(resolved.ioPath, { recursive: true });
  return { path: resolved.virtualPath, clientPath: resolved.nativePath, created: !existed };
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

  const lockKeys = [src.canonicalKey, dst.canonicalKey].sort();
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
          await fs.promises.link(stagedSrc, src.ioPath);
          await fs.promises.unlink(stagedSrc).catch(() => {});
          return true;
        } catch {
          // EEXIST (IDE saved new file!) or unsupported link -> leave stagedSrc intact and NEVER overwrite src!
          return false;
        }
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
        } else if (code === "EPERM" || code === "ENOTSUP" || code === "EINVAL") {
          const restored = await restoreStagedAtomic();
          throw new WorkspaceFileError(
            "VERSION_CONFLICT",
            restored
              ? `Atomic non-overwrite move is not supported on this filesystem (${code}) for ${dst.virtualPath}; pass overwrite=true to replace explicitly.`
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
            throw new WorkspaceFileError("INTERNAL_ERROR", "Cross-volume move aborted before commit");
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

  if (lockKeys[0] === lockKeys[1]) {
    return withFileLock(lockKeys[0]!, runMove, input.signal);
  }
  return withFileLock(
    lockKeys[0]!,
    () => withFileLock(lockKeys[1]!, runMove, input.signal),
    input.signal,
  );
}

/**
 * Safe deletion: operates on the directory ENTRY (never deletes a symlink's target file!),
 * refuses deleting directories containing read-only roots, and isolates cross-drive moves
 * via same-drive staging before copying to recycle folder (fixes P0-E!).
 */
export async function deleteOp(
  mapper: WorkspacePathMapper,
  input: { path: string; signal?: AbortSignal },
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
      if (input.signal?.aborted) {
        throw new WorkspaceFileError("INTERNAL_ERROR", "Delete aborted");
      }
      try {
        await fs.promises.lstat(resolved.ioPath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          throw new WorkspaceFileError("NOT_FOUND", `Path not found: ${resolved.virtualPath}`);
        }
        throw err;
      }
      const trashBase =
        process.platform === "win32" && fs.existsSync("D:\\")
          ? path.join("D:\\垃圾桶", "t3-remote-trash")
          : path.join(os.homedir(), ".t3-remote-trash");
      await fs.promises.mkdir(trashBase, { recursive: true });
      if (input.signal?.aborted) {
        throw new WorkspaceFileError("INTERNAL_ERROR", "Delete aborted before moving to trash");
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const baseName = path.basename(resolved.nativePath);
      const dest = path.join(trashBase, `${stamp}_${crypto.randomBytes(3).toString("hex")}_${baseName}`);
      try {
        await fs.promises.rename(resolved.ioPath, dest);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "EXDEV") {
          // Re-check abort BEFORE starting cross-drive staging/copy/remove! (Fixes P0-R4!)
          if (input.signal?.aborted) {
            throw new WorkspaceFileError("INTERNAL_ERROR", "Delete aborted before cross-drive staging");
          }
          // Cross-drive safe trash: first isolate atomically on source drive so concurrent writers stop!
          const staged = `${resolved.ioPath}.t3trash.${crypto.randomBytes(4).toString("hex")}`;
          await fs.promises.rename(resolved.ioPath, staged);
          try {
            if (input.signal?.aborted) {
              throw new WorkspaceFileError("INTERNAL_ERROR", "Delete aborted after staging; rolling back");
            }
            await fs.promises.cp(staged, dest, { recursive: true, verbatimSymlinks: true });
            if (input.signal?.aborted) {
              await fs.promises.rm(dest, { recursive: true, force: true }).catch(() => {});
              throw new WorkspaceFileError("INTERNAL_ERROR", "Delete aborted before finalizing cross-drive trash; rolling back");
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
  meta: { path: string; clientPath: string; mimeType: string; sizeBytes: number };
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
  content: string;
}

export async function readFileOp(
  mapper: WorkspacePathMapper,
  input: {
    path: string;
    startLine?: number;
    endLine?: number;
    maxBytes?: number;
    numbered?: boolean;
    encoding?: "utf-8" | "gb18030" | "gbk" | "utf-16le";
  },
): Promise<ReadFileResult> {
  const resolved = mapper.resolve(input.path);
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(resolved.ioPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new WorkspaceFileError("NOT_FOUND", `File not found: ${resolved.virtualPath}`);
    }
    throw err;
  }
  if (!st.isFile()) {
    throw new WorkspaceFileError("PATH_INVALID", `Path is not a file: ${resolved.virtualPath}`);
  }

  const startLine = Math.max(1, Math.floor(input.startLine ?? 1));
  const maxBytes = Math.min(Math.max(input.maxBytes ?? DEFAULT_MAX_READ_BYTES, 1024), 512 * 1024);

  // Streaming path for large files (> 8 MiB) so reading a 2GB CSV/log never OOMs Client A!
  // P2-01: Honor explicit encoding ("gb18030" / "gbk" / "utf-16le") in streaming path too!
  const requestedEncoding = input.encoding ?? "utf-8";
  if (st.size > STREAM_READ_THRESHOLD_BYTES) {
    const fd = await fs.promises.open(resolved.ioPath, "r");
    const probe = Buffer.alloc(Math.min(8192, st.size));
    try {
      await fd.read(probe, 0, probe.length, 0);
    } finally {
      await fd.close();
    }
    if (requestedEncoding === "utf-8" && isProbablyBinary(probe)) {
      throw new WorkspaceFileError(
        "BINARY_FILE",
        `File appears to be binary (${st.size} bytes): ${resolved.virtualPath}`,
      );
    }
    const requestedEnd = input.endLine ? Math.floor(input.endLine) : startLine + 500;
    const outLines: string[] = [];
    let bytesUsed = 0;
    let lineNo = 0;
    let actualEnd = startLine - 1;
    let truncated = false;

    const pushDecodedLine = (rawLine: string): boolean => {
      lineNo++;
      if (lineNo < startLine) return true;
      if (lineNo > requestedEnd) {
        truncated = true;
        return false;
      }
      const formatted = input.numbered === false ? rawLine : `${lineNo}: ${rawLine}`;
      const remainingBudget = maxBytes - bytesUsed;
      if (remainingBudget <= 0) {
        truncated = true;
        return false;
      }
      const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
      if (lineBytes > remainingBudget) {
        if (outLines.length === 0) {
          const clipped = truncateUtf8Safe(formatted, remainingBudget);
          outLines.push(clipped.text);
          actualEnd = lineNo;
        }
        truncated = true;
        return false;
      }
      outLines.push(formatted);
      bytesUsed += lineBytes;
      actualEnd = lineNo;
      return true;
    };

    if (requestedEncoding === "utf-8") {
      const stream = fs.createReadStream(resolved.ioPath, { encoding: "utf8" });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      try {
        for await (const rawLine of rl) {
          if (!pushDecodedLine(rawLine)) break;
        }
      } finally {
        rl.close();
        stream.destroy();
      }
    } else {
      const decoder = new TextDecoder(requestedEncoding === "gbk" ? "gb18030" : requestedEncoding, {
        fatal: false,
      });
      const stream = fs.createReadStream(resolved.ioPath, { highWaterMark: 64 * 1024 });
      let carry = "";
      let firstChunk = true;
      let stoppedEarly = false;
      const maxCarryChars = Math.max(maxBytes * 2, 64 * 1024);
      const processDecodedSegment = (decoded: string): boolean => {
        let searchFrom = 0;
        while (searchFrom < decoded.length) {
          const nlIdx = decoded.indexOf("\n", searchFrom);
          if (nlIdx === -1) {
            const tail = decoded.slice(searchFrom);
            const nextLineNo = lineNo + 1;
            if (nextLineNo < startLine) {
              // Skipping lines before startLine: never buffer giant single lines in memory!
              carry = tail.endsWith("\r") ? "\r" : "";
            } else {
              carry += tail;
              if (carry.length > maxCarryChars || Buffer.byteLength(carry, "utf8") > maxBytes) {
                const rawLine = carry.endsWith("\r") ? carry.slice(0, -1) : carry;
                carry = "";
                pushDecodedLine(rawLine);
                truncated = true;
                return false;
              }
            }
            return true;
          }
          const segment = decoded.slice(searchFrom, nlIdx);
          const nextLineNo = lineNo + 1;
          if (nextLineNo < startLine) {
            lineNo++;
            carry = "";
          } else {
            let fullLine = carry + segment;
            if (fullLine.endsWith("\r")) fullLine = fullLine.slice(0, -1);
            carry = "";
            if (!pushDecodedLine(fullLine)) {
              return false;
            }
          }
          searchFrom = nlIdx + 1;
        }
        return true;
      };
      try {
        for await (const rawChunk of stream) {
          let buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
          if (firstChunk) {
            firstChunk = false;
            if (requestedEncoding === "utf-16le" && buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
              buf = buf.subarray(2);
            }
          }
          const decoded = decoder.decode(buf, { stream: true });
          if (!processDecodedSegment(decoded)) {
            stoppedEarly = true;
            break;
          }
        }
        if (!stoppedEarly) {
          const flushed = decoder.decode();
          if (flushed.length > 0) {
            if (!processDecodedSegment(flushed)) {
              stoppedEarly = true;
            }
          }
          if (!stoppedEarly && carry.length > 0) {
            const finalLine = carry.endsWith("\r") ? carry.slice(0, -1) : carry;
            pushDecodedLine(finalLine);
          }
        }
      } finally {
        stream.destroy();
      }
    }

    const probeText =
      requestedEncoding === "utf-8"
        ? probe.toString("utf8")
        : new TextDecoder(requestedEncoding === "gbk" ? "gb18030" : requestedEncoding, { fatal: false }).decode(probe);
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
      startLine,
      endLine: outLines.length === 0 ? 0 : actualEnd,
      truncated,
      content: outLines.join("\n"),
    };
  }

  // Standard path (<= 8 MiB): strict UTF-8 by default, or explicit encoding ("gb18030" / "gbk" / "utf-16le")
  const buf = await fs.promises.readFile(resolved.ioPath);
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
  const lines = normalizeToLf(text).split("\n");
  const totalLines = lines.length;
  const requestedEnd = input.endLine ? Math.min(totalLines, Math.floor(input.endLine)) : totalLines;

  const outLines: string[] = [];
  let bytesUsed = 0;
  let actualEnd = startLine - 1;
  let truncated = false;

  for (let lineNo = startLine; lineNo <= requestedEnd; lineNo++) {
    const rawLine = lines[lineNo - 1] ?? "";
    const formatted = input.numbered === false ? rawLine : `${lineNo}: ${rawLine}`;
    const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
    const remainingBudget = maxBytes - bytesUsed;

    // Enforce maxBytes EVEN ON THE FIRST LINE (fixes 1 MiB single-line overflow bug!)
    if (lineBytes > remainingBudget) {
      if (outLines.length === 0) {
        const clipped = truncateUtf8Safe(formatted, remainingBudget);
        outLines.push(clipped.text);
        actualEnd = lineNo;
      }
      truncated = true;
      break;
    }
    outLines.push(formatted);
    bytesUsed += lineBytes;
    actualEnd = lineNo;
  }

  if (actualEnd < totalLines && requestedEnd === totalLines) {
    truncated = true;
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
    startLine,
    endLine: outLines.length === 0 ? 0 : actualEnd,
    truncated,
    content: outLines.join("\n"),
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

      // Default to exclusive creation (`wx`) whenever file didn't exist before (even if expectedVersion omitted!)
      // Prevents silently overwriting files concurrently created by IDE/Git! (Fixes P0-R3!)
      if (existingBuf === null) {
        await fs.promises.mkdir(path.dirname(resolved.ioPath), { recursive: true });
        if (input.signal?.aborted) {
          throw new WorkspaceFileError("INTERNAL_ERROR", "Exclusive write aborted before commit");
        }
        try {
          await fs.promises.writeFile(resolved.ioPath, outBuf, { flag: "wx" });
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
            throw new WorkspaceFileError(
              "VERSION_CONFLICT",
              `File was concurrently created before exclusive write: ${resolved.virtualPath}`,
            );
          }
          throw err;
        }
      } else {
        await atomicWriteBuffer(resolved.ioPath, outBuf, {
          expectedVersion: previousVersion,
          virtualPath: resolved.virtualPath,
          signal: input.signal,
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

      const body = Buffer.from(updated, "utf8");
      if (body.length > MAX_EDIT_FILE_BYTES) {
        throw new WorkspaceFileError(
          "FILE_TOO_LARGE",
          `Edited result (${body.length} bytes) exceeds safe text edit limit`,
        );
      }
      const outBuf = hasBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
      await atomicWriteBuffer(resolved.ioPath, outBuf, {
        expectedVersion: previousVersion,
        virtualPath: resolved.virtualPath,
        signal: input.signal,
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
    onFile: (relPosix: string, fullVirtual: string, nativeAbs: string) => Promise<boolean> | boolean;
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
    for (const d of entries) {
      if (d.isSymbolicLink()) continue;
      const relPosix = current.relPrefix ? `${current.relPrefix}/${d.name}` : d.name;
      const nativeAbs = path.join(current.nativeDir, d.name);
      if (d.isDirectory()) {
        if (!opts.includeIgnored && DEFAULT_IGNORED_DIRS.has(d.name)) continue;
        if (!opts.includeIgnored && !baseResolved.isInsideWorkspace && EXTERNAL_ROOT_IGNORED_DIRS.has(d.name)) {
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
  input: { pattern: string; path?: string; maxResults?: number; includeIgnored?: boolean },
): Promise<{ matches: string[]; truncated: boolean; visitedFiles: number }> {
  const baseResolved = mapper.resolve(input.path ?? ".");
  const maxResults = Math.min(Math.max(input.maxResults ?? 200, 1), 2000);
  const regex = globToRegExp(input.pattern, process.platform === "win32");
  const matches: string[] = [];
  let truncated = false;

  const { visitedFiles, stoppedEarly } = await walkWorkspaceFiles(baseResolved, {
    maxFilesVisited: 50_000,
    includeIgnored: Boolean(input.includeIgnored),
    onFile: (relPosix, fullVirtual) => {
      if (regex.test(relPosix) || regex.test(fullVirtual)) {
        matches.push(fullVirtual);
        if (matches.length >= maxResults) {
          truncated = true;
          return false;
        }
      }
      return true;
    },
  });

  if (stoppedEarly && matches.length < maxResults) truncated = true;
  matches.sort();
  return { matches, truncated, visitedFiles };
}

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
}

export async function grepFilesOp(
  mapper: WorkspacePathMapper,
  input: {
    pattern: string;
    path?: string;
    glob?: string;
    caseInsensitive?: boolean;
    fixedString?: boolean;
    maxResults?: number;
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
  const maxResults = Math.min(Math.max(input.maxResults ?? 100, 1), 1000);

  let targetStat: fs.Stats;
  try {
    targetStat = await fs.promises.stat(baseResolved.ioPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new WorkspaceFileError("NOT_FOUND", `Search target not found: ${baseResolved.virtualPath}`);
    }
    throw err;
  }

  // Fast path: native ripgrep with --with-filename (fixes single-file zero-result bug!)
  if (opts?.rgPath) {
    const args = [
      "--no-heading",
      "--with-filename",
      "--line-number",
      "--color=never",
      "--max-filesize=2M",
    ];
    if (input.caseInsensitive) args.push("-i");
    if (input.fixedString) args.push("-F");
    if (input.glob) args.push("-g", input.glob);
    if (input.includeIgnored) args.push("--no-ignore");
    args.push("--", input.pattern, baseResolved.nativePath);

    try {
      const { stdout } = await execFileAsync(opts.rgPath, args, {
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        timeout: 15_000,
      }).catch((err: { code?: number; stdout?: string; stderr?: string }) => {
        if (err.code === 1) return { stdout: "" };
        if (err.code === 2) {
          throw new WorkspaceFileError(
            "PATH_INVALID",
            `Search pattern error: ${(err.stderr ?? "").trim().slice(0, 300)}`,
          );
        }
        throw err;
      });

      const matches: GrepMatch[] = [];
      let truncated = false;
      for (const rawLine of stdout.split(/\r?\n/)) {
        if (!rawLine) continue;
        const startOffset = /^[a-zA-Z]:/.test(rawLine) ? 2 : 0;
        const c1 = rawLine.indexOf(":", startOffset);
        if (c1 === -1) continue;
        const c2 = rawLine.indexOf(":", c1 + 1);
        if (c2 === -1) continue;
        const filePart = rawLine.slice(0, c1);
        const lineNum = Number.parseInt(rawLine.slice(c1 + 1, c2), 10);
        const lineText = truncateUtf8Safe(rawLine.slice(c2 + 1), 400).text;
        const virt = mapper.toVirtualPath(filePart) ?? baseResolved.virtualPath;
        matches.push({ path: virt, line: Number.isFinite(lineNum) ? lineNum : 1, text: lineText });
        if (matches.length >= maxResults) {
          truncated = true;
          break;
        }
      }
      return { matches, truncated, engine: "rg" };
    } catch (err) {
      // Do NOT silently fall back to Node full scan on pattern syntax errors!
      if (err instanceof WorkspaceFileError) throw err;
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

  const matches: GrepMatch[] = [];
  let truncated = false;

  const scanOneFile = async (fullVirtual: string, nativeAbs: string): Promise<boolean> => {
    try {
      const st = await fs.promises.stat(toLongWindowsPath(nativeAbs));
      if (st.size > 2 * 1024 * 1024) return true;
      const buf = await fs.promises.readFile(toLongWindowsPath(nativeAbs));
      if (isProbablyBinary(buf)) return true;
      const lines = normalizeToLf(buf.toString("utf8")).split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (searchRe.test(line)) {
          matches.push({
            path: fullVirtual,
            line: i + 1,
            text: truncateUtf8Safe(line, 400).text,
          });
          if (matches.length >= maxResults) {
            truncated = true;
            return false;
          }
        }
      }
    } catch {
      // skip unreadable file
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

  if (stoppedEarly && matches.length < maxResults) truncated = true;
  return { matches, truncated, engine: "node", scannedFiles: visitedFiles };
}
