import { spawn } from "node:child_process";
import { guardChildPipes } from "../shared/childPipes.ts";
import { truncateUtf8Safe, utf8Start } from "../outputBudget.ts";

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
  lineTruncated?: true;
}

/** Both engines supply offsets in the UTF-8 byte representation of this line. */
export function grepMatch(
  path: string,
  line: number,
  bytes: Buffer,
  start: number,
  end: number,
  pageLimit: number,
): GrepMatch {
  // Keep the hit even when a caller requests a page shorter than the normal
  // 400-byte snippet. Leave room for the filename, line number and cursor.
  const room = pageLimit - Buffer.byteLength(path) - String(line).length - 64;
  const hitBytes = Math.max(0, end - start);
  const limit = Math.min(400, pageLimit - 64, Math.max(16, room, hitBytes + 12));
  if (bytes.length <= limit) return { path, line, text: bytes.toString() };
  const size = limit - 2 * Buffer.byteLength("…");
  const before = Math.floor(Math.max(0, size - (end - start)) / 2);
  const from = utf8Start(bytes, Math.min(bytes.length - size, Math.max(0, start - before)));
  let to = Math.min(bytes.length, from + size);
  while (to < bytes.length && (bytes[to]! & 0xc0) === 0x80) to--;
  return {
    path,
    line,
    text: (from ? "…" : "") + bytes.toString("utf8", from, to) + (to < bytes.length ? "…" : ""),
    lineTruncated: true,
  };
}

type Data = { text: string } | { bytes: string };
function bufferOf(data: Data): Buffer {
  return "text" in data ? Buffer.from(data.text) : Buffer.from(data.bytes, "base64");
}

export class RipgrepError extends Error {}
export class RipgrepPipeError extends RipgrepError {}

/** Consume just the requested page. Match offsets work for drive letters, colons in
 * paths and multibyte lines without reinterpreting the rg pattern in JavaScript. */
export async function searchRipgrep(
  program: string,
  args: string[],
  visit: (path: string, line: number, text: Buffer, start: number, end: number) => boolean,
): Promise<void> {
  const child = spawn(
    program,
    ["--json", "--sort", "path", "--line-number", "--max-filesize=2M", ...args],
    {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let error: Error | undefined;
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    child.kill("SIGKILL");
  };
  const readLines = guardChildPipes(child, (stream, cause) => {
    error ??= new RipgrepPipeError(`ripgrep ${stream} read failed: ${cause.message}`, { cause });
    lines.close();
    stop();
  });
  const lines = readLines("stdout");
  const closed = new Promise<number | null>((resolve) => {
    child.on("error", (reason) => {
      error ??= reason;
    });
    child.once("close", resolve);
  });
  let diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    if (diagnostic.length < 1024) diagnostic += text.slice(0, 1024);
  });
  let pageComplete = false;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, 15_000);
  try {
    for await (const line of lines) {
      const event = JSON.parse(line) as {
        type: string;
        data: {
          path: Data;
          lines: Data;
          line_number: number;
          submatches: { start: number; end: number }[];
        };
      };
      if (event.type !== "match") continue;
      const { data } = event;
      const first = data.submatches[0];
      if (!first) throw new RipgrepError("Missing ripgrep match coordinates");
      let bytes = bufferOf(data.lines);
      if (bytes.at(-1) === 10) bytes = bytes.subarray(0, -1);
      if (bytes.at(-1) === 13) bytes = bytes.subarray(0, -1);
      if (!visit(bufferOf(data.path).toString(), data.line_number, bytes, first.start, first.end)) {
        pageComplete = true;
        break;
      }
    }
  } catch (cause) {
    throw error ?? cause;
  } finally {
    clearTimeout(timer);
    lines.close();
    if (pageComplete || !child.stdout.readableEnded) stop();
    child.stdout.resume();
    await closed;
  }
  if (error) throw error;
  if (timedOut) throw new RipgrepError("Search timed out");
  const code = await closed;
  if (!pageComplete && code !== 0 && code !== 1) {
    throw new RipgrepError(
      truncateUtf8Safe(diagnostic.trim(), 500).text || "ripgrep exited with code " + code,
    );
  }
}
