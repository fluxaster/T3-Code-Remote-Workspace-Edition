import * as fs from "node:fs";
import * as path from "node:path";
import { integer, utf8Start } from "../outputBudget.ts";
import { isActiveTaskStatus } from "../shared/taskStatus.ts";
import { openLogSlot, verifyLogSlot } from "./taskLogSlot.ts";

/**
 * Strips PowerShell `#< CLIXML` stderr noise and ANSI CSI escape sequences so Agent error logs stay clean and token-efficient.
 */
export function cleanTerminalOutputNoise(raw: string): string {
  let text = raw;
  if (text.includes("#< CLIXML") || text.includes("<Objs Version=")) {
    // Extract readable text lines from CLIXML <S S="...">...</S> tags when present
    text = text.replace(/#<\s*CLIXML\r?\n?/g, "");
    text = text.replace(/<Objs\b[^>]*>[\s\S]*?<\/Objs>/g, (block) => {
      const lines: string[] = [];
      const re = /<S\b[^>]*>([\s\S]*?)<\/S>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(block)) !== null) {
        const decoded = m[1]!
          .replace(/_x000D__x000A_/g, "\n")
          .replace(/_x000A_/g, "\n")
          .replace(/_x000D_/g, "")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&amp;/g, "&")
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'");
        if (decoded.trim()) lines.push(decoded);
      }
      return lines.join("");
    });
  }
  // Strip ANSI CSI / OSC escape sequences (color codes, cursor movement, window title)
  text = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  return text;
}

function computeGb18030SafeEnd(buf: Buffer): number {
  let i = 0;
  const len = buf.length;
  while (i < len) {
    const b1 = buf[i]!;
    if (b1 < 0x80) {
      i += 1;
      continue;
    }
    if (b1 >= 0x81 && b1 <= 0xfe) {
      if (i + 1 >= len) return i; // incomplete 2-byte/4-byte lead
      const b2 = buf[i + 1]!;
      if (b2 >= 0x40 && b2 <= 0xfe && b2 !== 0x7f) {
        i += 2;
        continue;
      }
      if (b2 >= 0x30 && b2 <= 0x39) {
        if (i + 3 >= len) return i; // incomplete 4-byte GB18030 sequence
        i += 4;
        continue;
      }
    }
    i += 1;
  }
  return len;
}

function computeUtf8SafeEnd(buf: Buffer, start = 0): number {
  let end = buf.length;
  if (end <= start) return start;
  let probe = end - 1;
  let contCount = 0;
  while (probe >= start && (buf[probe]! & 0xc0) === 0x80) {
    contCount++;
    probe--;
  }
  if (probe >= start) {
    const lead = buf[probe]!;
    let expectedLen = 1;
    if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    if (contCount + 1 < expectedLen) {
      end = probe;
    }
  }
  return end;
}

/**
 * Safely decodes a UTF-8 (or Windows GB18030) byte slice and reports the exact consumed byte range [start, end),
 * so paged output cursors NEVER drop or split multi-byte Chinese characters across chunk boundaries!
 */
function decodeUtf8SliceClean(
  buf: Buffer,
  active: boolean,
): { text: string; start: number; end: number } {
  if (buf.length === 0) return { text: "", start: 0, end: 0 };

  if (process.platform === "win32") {
    // P1-16: Test strict UTF-8 on RAW buffer starting at 0 FIRST (do NOT strip leading 0x80..0xBF bytes first,
    // because GB18030 lead bytes 0x81..0xBF share the 0x80..0xBF bit pattern with UTF-8 continuation bytes!).
    const rawUtf8End = computeUtf8SafeEnd(buf, 0);
    // Two or three bytes of a partial UTF-8 character may also be valid GB18030.
    // Wait for the next process write before resolving that ambiguity.
    if (active && rawUtf8End === 0) return { text: "", start: 0, end: 0 };
    if (rawUtf8End > 0) {
      try {
        const strictText = new TextDecoder("utf-8", { fatal: true }).decode(
          buf.subarray(0, rawUtf8End),
        );
        return { text: strictText, start: 0, end: rawUtf8End };
      } catch {
        // Not valid UTF-8 from byte 0 — decode as GB18030 from byte 0 with exact 2/4-byte boundary preservation
      }
    }
    try {
      const gbEnd = computeGb18030SafeEnd(buf);
      if (gbEnd > 0) {
        const gbSlice = buf.subarray(0, gbEnd);
        return {
          text: new TextDecoder("gb18030", { fatal: false }).decode(gbSlice),
          start: 0,
          end: gbEnd,
        };
      }
      // Single trailing incomplete GB18030 lead byte (e.g. 1-byte slice): wait for next read if caller buffers,
      // or decode as replacement if at EOF
      return { text: "", start: 0, end: 0 };
    } catch {
      // fall through to UTF-8 fallback
    }
  }

  let start = 0;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start++;
  }
  const end = computeUtf8SafeEnd(buf, start);
  const slice = buf.subarray(start, end);
  return { text: slice.toString("utf8"), start, end };
}

export interface TaskLog {
  /** Retained head log (startup context) + two fixed rolling tail slots (zero Windows rename! Fixes P0-11) */
  headFilePath: string;
  tailSlotPaths: [string, string];
  activeTailSlot: 0 | 1;
  tailPrevPath: string;
  tailCurPath: string;
  headFd: number | null;
  tailCurFd: number | null;
  headBytes: number;
  tailPrevBytes: number;
  tailCurBytes: number;
  droppedPrefixBytes: number;
  totalOutputBytes: number;
  diskLogCapped: boolean;
  logDegraded?: string;
  /** Logical beginning of the current slot, even if the previous slot was damaged. */
  tailCurStart?: number;
  /** Absent only in legacy manifests. The preceding slot has generation N - 1. */
  tailGeneration?: number;
  memory?: MemoryLog;
}

const HEAD_MEMORY_BYTES = 8 * 1024;
const TAIL_MEMORY_BYTES = 24 * 1024;

/** Fixed-size copies, never subarrays that keep an arbitrarily large stdout chunk alive. */
class MemoryLog {
  private readonly head = Buffer.alloc(HEAD_MEMORY_BYTES);
  private readonly ring = Buffer.alloc(TAIL_MEMORY_BYTES);
  private size = 0;

  append(data: Buffer): void {
    if (this.size < this.head.length) data.copy(this.head, this.size);
    const from = Math.max(0, data.length - this.ring.length);
    const position = (this.size + from) % this.ring.length;
    const copied = data.copy(this.ring, position, from);
    if (from + copied < data.length) data.copy(this.ring, 0, from + copied);
    this.size += data.length;
  }

  ranges(): LogRange[] {
    const length = Math.min(this.size, this.ring.length);
    const begin = this.size - length;
    const split = begin % this.ring.length;
    return [
      { start: 0, length: Math.min(this.size, this.head.length), buffer: this.head },
      { start: begin, length: length - split, buffer: this.ring.subarray(split) },
      { start: this.size - split, length: split, buffer: this.ring },
    ];
  }
}

export function logPaths(
  directory: string,
  id: string,
): Pick<TaskLog, "headFilePath" | "tailSlotPaths"> {
  return {
    headFilePath: path.join(directory, id + ".head.log"),
    tailSlotPaths: [
      path.join(directory, id + ".tail.0.log"),
      path.join(directory, id + ".tail.1.log"),
    ],
  };
}

function ioDescription(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? String(error);
}

export function degrade(log: TaskLog, operation: string, error: unknown): void {
  log.logDegraded ??= `${operation}: ${ioDescription(error)}`;
}

function closeSlot(log: TaskLog, field: "headFd" | "tailCurFd"): void {
  const fd = log[field];
  if (fd === null) return;
  log[field] = null;
  try {
    fs.closeSync(fd);
  } catch (error) {
    degrade(log, "close " + field, error);
  }
}

export function closeTaskLog(log: TaskLog): void {
  closeSlot(log, "headFd");
  closeSlot(log, "tailCurFd");
}

export function createTaskLog(directory: string, taskId: string, unavailable?: Error): TaskLog {
  const paths = logPaths(directory, taskId);
  const log: TaskLog = {
    ...paths,
    activeTailSlot: 0,
    tailGeneration: 0,
    tailCurStart: 0,
    tailPrevPath: paths.tailSlotPaths[1],
    tailCurPath: paths.tailSlotPaths[0],
    headFd: null,
    tailCurFd: null,
    headBytes: 0,
    tailPrevBytes: 0,
    tailCurBytes: 0,
    droppedPrefixBytes: 0,
    totalOutputBytes: 0,
    diskLogCapped: false,
    memory: new MemoryLog(),
  };
  if (unavailable) degrade(log, "prepare log directory", unavailable);
  return log;
}

/** Publish the writer's identity before creating files visible to orphan cleanup. */
export function openTaskLog(log: TaskLog): void {
  if (log.logDegraded) return;
  try {
    log.headFd = fs.openSync(log.headFilePath, "wx", 0o600);
    log.tailCurFd = openLogSlot(log.tailCurPath, { generation: 0, start: 0 });
  } catch (error) {
    degrade(log, "create log", error);
    closeTaskLog(log);
  }
}

function rotate(log: TaskLog): void {
  const slot = log.activeTailSlot === 0 ? 1 : 0;
  const nextPath = log.tailSlotPaths[slot];
  if (log.tailGeneration === undefined || log.tailCurStart === undefined) {
    throw new Error("Missing writer slot position");
  }
  const generation = log.tailGeneration + 1;
  const start = log.tailCurStart + log.tailCurBytes;
  const fd = openLogSlot(nextPath, { generation, start });
  closeSlot(log, "tailCurFd");
  log.droppedPrefixBytes = log.tailCurStart;
  log.tailGeneration = generation;
  log.tailCurStart = start;
  log.diskLogCapped = log.droppedPrefixBytes > 0;
  log.tailPrevBytes = log.tailCurBytes;
  log.tailPrevPath = log.tailCurPath;
  log.activeTailSlot = slot;
  log.tailCurPath = nextPath;
  log.tailCurBytes = 0;
  log.tailCurFd = fd;
}

export interface SegmentLimits {
  headLimitBytes: number;
  tailSegmentBytes: number;
}

export function projectedGrowth(log: TaskLog, length: number, limits: SegmentLimits): number {
  const head = log.headFd === null ? 0 : Math.min(length, limits.headLimitBytes - log.headBytes);
  if (log.tailCurFd === null) return head;
  const slots = log.tailCurBytes + length;
  // At a rotation the previous slot is truncated only after the current
  // one fills. A long chunk can reach two full slots before ending smaller.
  const peak = Math.max(
    log.tailPrevBytes + Math.min(slots, limits.tailSegmentBytes),
    Math.min(slots, 2 * limits.tailSegmentBytes),
  );
  return head + peak - log.tailPrevBytes - log.tailCurBytes;
}

function writeChunk(fd: number, chunk: Buffer): number {
  const written = fs.writeSync(fd, chunk);
  if (written <= 0) throw new Error("zero-byte log write");
  return written;
}

export function appendTaskLog(log: TaskLog, data: Buffer, limits: SegmentLimits): void {
  log.memory?.append(data);
  log.totalOutputBytes += data.length;
  if (log.headFd !== null) {
    try {
      let offset = 0;
      while (offset < data.length && log.headBytes < limits.headLimitBytes) {
        const room = limits.headLimitBytes - log.headBytes;
        const written = writeChunk(log.headFd, data.subarray(offset, offset + room));
        log.headBytes += written;
        offset += written;
      }
      if (log.headBytes >= limits.headLimitBytes) closeSlot(log, "headFd");
    } catch (error) {
      degrade(log, "write head", error);
      closeSlot(log, "headFd");
    }
  }
  try {
    let offset = 0;
    while (offset < data.length && log.tailCurFd !== null) {
      if (log.tailCurBytes === limits.tailSegmentBytes) rotate(log);
      const room = limits.tailSegmentBytes - log.tailCurBytes;
      const written = writeChunk(log.tailCurFd, data.subarray(offset, offset + room));
      log.tailCurBytes += written;
      offset += written;
    }
  } catch (error) {
    degrade(log, "write tail", error);
    closeSlot(log, "tailCurFd");
  }
}

interface LogRange {
  start: number;
  length: number;
  generation?: number;
  buffer?: Buffer;
  file?: string;
}

function rangesFor(log: TaskLog): LogRange[] {
  return [
    { start: 0, length: log.headBytes, file: log.headFilePath },
    {
      start: log.droppedPrefixBytes,
      length: log.tailPrevBytes,
      file: log.tailPrevPath,
      ...(log.tailGeneration === undefined ? {} : { generation: log.tailGeneration - 1 }),
    },
    {
      start: log.tailCurStart ?? log.droppedPrefixBytes + log.tailPrevBytes,
      length: log.tailCurBytes,
      file: log.tailCurPath,
      ...(log.tailGeneration === undefined ? {} : { generation: log.tailGeneration }),
    },
    ...(log.logDegraded && log.memory ? log.memory.ranges() : []),
  ]
    .filter((range) => range.length > 0)
    .sort((left, right) => left.start - right.start);
}

function readPart(range: LogRange, start: number, length: number): Buffer {
  const local = start - range.start;
  if (range.buffer) return range.buffer.subarray(local, local + length);
  const fd = fs.openSync(range.file!, "r");
  try {
    const data = Buffer.alloc(length);
    let position = 0;
    while (position < length) {
      const read = fs.readSync(fd, data, position, length - position, local + position);
      if (!read) throw new Error("short log read");
      position += read;
    }
    if (range.generation !== undefined) verifyLogSlot(range.file!, range.generation, range.start);
    return data;
  } finally {
    fs.closeSync(fd);
  }
}

/** Never concatenate across a missing interval. A resumed cursor can move forward
 * to a surviving slot but must never be renumbered relative to the retained tail. */
function readAvailable(
  log: TaskLog,
  offset: number,
  limit: number,
  tail: boolean,
  ranges = rangesFor(log),
): { start: number; end: number; first: number; data: Buffer } {
  let start = offset;
  let end = 0;
  let spanStart = 0;
  for (const range of ranges) {
    if (range.start > end) spanStart = range.start;
    end = Math.max(end, range.start + range.length);
  }
  if (tail) start = Math.max(spanStart, end - limit, Math.min(offset, end));
  else start = Math.min(start, end);
  const chunks: Buffer[] = [];
  let cursor = start;
  for (const range of ranges) {
    const rangeEnd = range.start + range.length;
    if (rangeEnd <= cursor) continue;
    if (cursor < range.start) {
      if (chunks.length) break;
      cursor = start = range.start;
    }
    const length = Math.min(rangeEnd, start + limit) - cursor;
    if (length <= 0) break;
    try {
      chunks.push(readPart(range, cursor, length));
    } catch (error) {
      if (!range.file) throw error;
      // A different writer can rotate between loading the manifest and reading
      // the slot. Recompute offsets from the surviving ranges, dropping this
      // file exactly once. At most the head and two slots can fail.
      degrade(log, "read log (output gap)", error);
      const available = log.memory?.ranges() ?? ranges.filter((other) => other !== range);
      return readAvailable(log, offset, limit, tail, available);
    }
    cursor += length;
    if (cursor === start + limit) break;
  }
  return { start, end, first: ranges[0]?.start ?? 0, data: Buffer.concat(chunks) };
}

export function logHealth(log: TaskLog) {
  return log.logDegraded ? { logDegraded: log.logDegraded, outputIncomplete: true } : {};
}

const WIRE_METADATA_BYTES = 192;

type ReadableTaskLog = TaskLog & { status: string; shell: string };

export function readTaskPage(
  task: ReadableTaskLog,
  requestedOffset: number,
  limit: number,
  tail: boolean,
  incremental = false,
) {
  // An ordinary tail is a snapshot. A waiting tail starts no earlier than its cursor.
  const offset = tail && !incremental ? 0 : integer(requestedOffset);
  const range = readAvailable(task, offset, limit, tail);
  const active = isActiveTaskStatus(task.status);
  let leading = 0;
  if ((tail || range.start > requestedOffset) && range.start > 0 && range.data.length) {
    // A tail window can start inside a UTF-8 character. Only trim when the rest
    // is valid UTF-8, so a GB18030 lead byte is not discarded unconditionally.
    const next = utf8Start(range.data, 0);
    if (next > 0 && next < range.data.length) {
      const rest = range.data.subarray(next, computeUtf8SafeEnd(range.data, next));
      if (rest.length && !rest.toString().includes("\ufffd")) leading = next;
    }
  }
  const raw = range.data.subarray(leading);
  const clean =
    task.shell === "pwsh" || task.shell === "powershell"
      ? cleanTerminalOutputNoise
      : (text: string) => text;
  let decoded = decodeUtf8SliceClean(raw, active);
  let output = clean(decoded.text);
  // A byte cursor refers to the original log, even when decoding a Windows code
  // page expands the text or PowerShell formatting removes control sequences.
  const textLimit = Math.max(4, limit - WIRE_METADATA_BYTES);
  if (Buffer.byteLength(output) !== decoded.end - decoded.start) {
    let length = raw.length;
    while (Buffer.byteLength(output) > textLimit && length > 1) {
      length = Math.max(1, Math.floor((length * textLimit) / Buffer.byteLength(output)));
      if (tail) leading = utf8Start(range.data, range.data.length - length);
      decoded = decodeUtf8SliceClean(
        tail ? range.data.subarray(leading) : raw.subarray(0, length),
        active,
      );
      output = clean(decoded.text);
    }
  }
  const offsetBytes = range.start + leading + decoded.start;
  let nextOffsetBytes = range.start + leading + decoded.end;
  if (!decoded.end && raw.length && !active) {
    nextOffsetBytes = range.start + range.data.length;
    output = clean(raw.toString());
  }
  const skipped = !tail && offsetBytes > requestedOffset;
  return {
    output,
    offsetBytes,
    nextOffsetBytes,
    ...(tail ? { firstAvailableOffsetBytes: range.first } : {}),
    totalOutputBytes: task.totalOutputBytes,
    droppedPrefixBytes: task.droppedPrefixBytes,
    hasMore: nextOffsetBytes < range.end && nextOffsetBytes > requestedOffset,
    ...(skipped ? { outputIncomplete: true } : {}),
    ...logHealth(task),
  };
}

export function previewTaskLog(task: ReadableTaskLog, limit: number) {
  const room = Math.max(16, limit - WIRE_METADATA_BYTES);
  const head = readTaskPage(task, 0, room, false);
  if (head.nextOffsetBytes === task.totalOutputBytes && head.offsetBytes === 0) {
    return { ...head, outputTruncated: false };
  }
  if (!task.logDegraded && !task.droppedPrefixBytes) {
    return { ...head, outputTruncated: true };
  }
  // A rotating or degraded log can have a gap. Preserve both the startup and
  // diagnostic tail, with a cursor addressing the end of the real head bytes.
  const first = readTaskPage(task, 0, Math.floor(room * 0.4), false);
  const last = readTaskPage(task, 0, Math.floor(room * 0.5), true);
  if (!first.output || first.offsetBytes >= last.offsetBytes) {
    return { ...last, nextOffsetBytes: first.offsetBytes, outputTruncated: true };
  }
  if (first.nextOffsetBytes >= last.offsetBytes) return { ...head, outputTruncated: true };
  return {
    ...first,
    output: first.output + "\n…\n" + last.output,
    outputTruncated: true,
    ...logHealth(task),
  };
}
