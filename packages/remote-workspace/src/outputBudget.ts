/** Shared by client pagination and the MCP boundary. All sizes are UTF-8 bytes. */
export const outputLimits = {
  read: { rows: 400, maxRows: 1000, bytes: 24 * 1024, maxBytes: 40 * 1024 },
  list: { rows: 100, maxRows: 500, bytes: 8 * 1024, maxBytes: 24 * 1024 },
  glob: { rows: 100, maxRows: 500, bytes: 8 * 1024, maxBytes: 24 * 1024 },
  grep: { rows: 50, maxRows: 200, bytes: 12 * 1024, maxBytes: 32 * 1024 },
  exec: { bytes: 16 * 1024, maxBytes: 28 * 1024 },
  task: { bytes: 16 * 1024, maxBytes: 32 * 1024 },
} as const;

export function integer(value: unknown, otherwise = 0): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value)))
    : otherwise;
}

export function pageBytes(kind: keyof typeof outputLimits, requested?: unknown): number {
  const limits = outputLimits[kind];
  return Math.min(limits.maxBytes, Math.max(256, integer(requested, limits.bytes)));
}

export function pageRows(kind: "list" | "glob" | "grep", requested?: unknown): number {
  const limits = outputLimits[kind];
  return Math.min(limits.maxRows, Math.max(1, integer(requested, limits.rows)));
}

/** Bound raw client rows before transport. MCP then budgets separators, labels
 * and its continuation marker. Always allow the first row to make progress. */
export function rowWindow(
  kind: "list" | "glob" | "grep",
  requested: unknown,
  input: {
    offset?: number;
    maxBytes?: number;
  },
) {
  let skip = integer(input.offset);
  const maxRows = pageRows(kind, requested);
  const maxBytes = pageBytes(kind, input.maxBytes);
  let usedBytes = 0;
  let rows = 0;
  return (key: string, text = ""): "skip" | "take" | "full" => {
    if (skip > 0) {
      skip--;
      return "skip";
    }
    const size = Buffer.byteLength(key) + Buffer.byteLength(text) + (rows ? 1 : 0);
    if (rows >= maxRows || (rows > 0 && usedBytes + size > maxBytes)) return "full";
    usedBytes += size;
    rows++;
    return "take";
  };
}

export function readRange(start: unknown, end: unknown): { startLine: number; endLine: number } {
  const { rows, maxRows } = outputLimits.read;
  const startLine = Math.max(1, integer(start, 1));
  const last = integer(end, startLine + rows - 1);
  return { startLine, endLine: Math.max(startLine, Math.min(last, startLine + maxRows - 1)) };
}

export function truncateUtf8Safe(
  input: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(input) <= maxBytes) return { text: input, truncated: false };
  let bytes = 0;
  let end = 0;
  for (const char of input) {
    bytes += Buffer.byteLength(char);
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return { text: input.slice(0, end), truncated: true };
}

/** Advance an offset inside a UTF-8 continuation to the next complete character. */
export function utf8Start(buffer: Buffer, offset: number): number {
  let start = Math.max(0, offset);
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
  return start;
}

export function utf8Tail(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text);
  return buffer.subarray(utf8Start(buffer, buffer.length - maxBytes)).toString();
}
