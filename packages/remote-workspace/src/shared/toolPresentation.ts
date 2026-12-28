import {
  integer,
  pageBytes,
  pageRows,
  readRange,
  truncateUtf8Safe,
  utf8Tail,
} from "../outputBudget.ts";
import type { WorkspaceRpcResponse, WorkspaceToolName } from "../protocol/types.ts";
import { isActiveTaskStatus } from "./taskStatus.ts";
import { taskQueryWaitMs } from "../protocol/taskQuery.ts";
import type { McpToolCallResult } from "../protocol/mcpResult.ts";

export type PresentedTool = WorkspaceToolName | "workspace_task_query" | "workspace_op_status";
type Fields = Record<string, unknown>;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

function record(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
}

function clipped(text: string, limit: number): string {
  if (bytes(text) <= limit) return text;
  return truncateUtf8Safe(text, limit - bytes("…")).text + "…";
}

function textResult(text: string, limit: number): McpToolCallResult {
  return { content: [{ type: "text", text: clipped(text, limit) }] };
}

function errorResult(res: WorkspaceRpcResponse): McpToolCallResult {
  const conflict = res.conflict;
  const version = record(res).version ?? record(res.result).version;
  const fields = {
    errorCode: res.errorCode ?? "INTERNAL_ERROR",
    opId: res.opId,
    ...(version !== undefined ? { version } : {}),
    ...(res.outcomeUnconfirmed !== undefined ? { outcomeUnconfirmed: res.outcomeUnconfirmed } : {}),
    ...(res.outcomeUnconfirmed ? { hint: "workspace_op_status" } : {}),
    ...(conflict
      ? { conflict: { currentVersion: conflict.currentVersion, currentEol: conflict.currentEol } }
      : {}),
  };
  const message = res.errorMessage ?? "Workspace tool failed";
  const encode = (length: number) =>
    JSON.stringify({ ...fields, errorMessage: clipped(message, length) });
  const budget = conflict || res.outcomeUnconfirmed ? 4096 : 1024;
  let length = Math.min(bytes(message), budget);
  let text = encode(length);
  // JSON escapes cost bytes too. Never cut a serialized object or its reconciliation fields.
  while (bytes(text) > budget && length > 3) {
    length = Math.max(3, length - Math.ceil((bytes(text) - budget) / 6));
    text = encode(length);
  }
  return { isError: true, content: [{ type: "text", text }] };
}

export function formatOperationStatus(status: Fields): McpToolCallResult {
  const response = record(status.response);
  const result = record(response.result);
  const full = JSON.stringify(status, (key, value) =>
    key === "diffPreview" || key === "imageContent" ? undefined : value,
  );
  const text =
    bytes(full) <= 32 * 1024
      ? full
      : JSON.stringify({
          ok: status.ok,
          status: status.status,
          opId: status.opId,
          errorCode: status.errorCode,
          response: {
            ok: response.ok,
            opId: response.opId,
            outcomeUnconfirmed: response.outcomeUnconfirmed,
            errorCode: response.errorCode,
            currentVersion: record(response.conflict).currentVersion,
            result: { version: result.version, taskId: result.taskId, status: result.status },
          },
          truncated: true,
        });
  return { ...(status.ok === false ? { isError: true } : {}), content: [{ type: "text", text }] };
}

function formatRead(result: Fields, args: Fields): McpToolCallResult {
  const limit = pageBytes("read", args.maxBytes);
  const { startLine, endLine } = readRange(result.startLine ?? args.startLine, args.endLine);
  const meta = [
    result.version,
    result.encoding && result.encoding !== "utf-8" ? result.encoding : "",
    result.eol && result.eol !== "lf" && result.eol !== "none" ? result.eol : "",
    result.hasBom ? "BOM" : "",
  ]
    .filter(Boolean)
    .join("  ");
  const path = clipped(
    String(result.path ?? args.path ?? ""),
    Math.max(12, limit - bytes(meta) - 136),
  );
  const header = (last: number) =>
    `${path}  L${startLine}-${last}/${result.totalLines ?? "?"}  ${meta}`;
  const content = String(result.content ?? "");
  if (!content && result.endLine === 0) return textResult(header(0), limit);
  const lines = content.split("\n");
  const count = Math.min(lines.length, endLine - startLine + 1);
  const shown: string[] = [];
  let used = 0;
  for (let index = 0; index < count; index++) {
    const number = startLine + index;
    const prefix = args.numbered === false ? "" : `${number}: `;
    const line = lines[index]!;
    const formatted = line.startsWith(prefix) ? line : prefix + line;
    const rowBytes = 1 + bytes(formatted);
    const more = index + 1 < lines.length || result.truncated === true;
    const fromSource = index + 1 === lines.length && result.truncated === true;
    const next = fromSource ? integer(result.nextLine, number + 1) : number + 1;
    const offset =
      fromSource && typeof result.nextOffsetBytes === "number"
        ? ` · nextOffsetBytes=${result.nextOffsetBytes}`
        : "";
    const suffix = more ? `\n[truncated · nextLine=${next}${offset}]` : "";
    if (bytes(header(number)) + used + rowBytes + bytes(suffix) > limit) {
      if (!shown.length) {
        const base = integer(args.offsetBytes);
        const marker = (position: number) =>
          `\n[truncated · nextLine=${number} · nextOffsetBytes=${position}]`;
        const lead = header(number) + "\n" + prefix;
        const room = limit - bytes(lead + marker(base + limit));
        const part = truncateUtf8Safe(formatted.slice(prefix.length), room).text;
        return textResult(lead + part + marker(base + bytes(part)), limit);
      }
      break;
    }
    shown.push(formatted);
    used += rowBytes;
    if (index + 1 === count) {
      return textResult(header(number) + "\n" + shown.join("\n") + suffix, limit);
    }
  }
  const next = startLine + shown.length;
  return textResult(
    header(next - 1) + "\n" + shown.join("\n") + `\n[truncated · nextLine=${next}]`,
    limit,
  );
}

/** The search engines already selected the text at the match's byte coordinates. */
function compactMatch(row: Fields, room: number): string {
  const location = `:${row.line}: `;
  const excerpt = clipped(String(row.text), room - bytes(location + "…"));
  const path = String(row.path);
  const pathRoom = room - bytes(location + excerpt);
  const shown =
    bytes(path) <= pathRoom ? path : "…" + utf8Tail(path, Math.max(0, pathRoom - bytes("…")));
  return shown + location + excerpt;
}

function formatRows(
  kind: "list" | "grep" | "glob",
  result: Fields,
  args: Fields,
): McpToolCallResult {
  const limit = pageBytes(kind, args.maxBytes);
  const count = pageRows(kind, kind === "list" ? args.maxEntries : args.maxResults);
  const offset = integer(args.offset);
  const raw = kind === "list" ? result.entries : result.matches;
  const rows = Array.isArray(raw) ? raw : [];
  const paths = new Set<string>();
  const out: string[] = [];
  let used = 0;
  let more = result.truncated === true;
  for (const value of rows) {
    const row = record(value);
    let line: string;
    if (kind === "list") {
      const name = String(row.name);
      if (row.kind === "dir") line = name + "/";
      else if (row.kind === "symlink") line = name + "@";
      else line = typeof row.size === "number" ? `${name}  ${row.size} B` : name;
    } else if (kind === "glob" || args.filesOnly) {
      line = typeof value === "string" ? value : String(row.path);
      if (paths.has(line)) continue;
      paths.add(line);
    } else {
      line = `${row.path}:${row.line}: ${row.text}`;
    }
    const size = bytes(line) + (out.length ? 1 : 0);
    if (out.length >= count || used + size > limit) {
      if (!more && rows.length === 1 && kind === "grep" && !args.filesOnly) {
        return textResult(compactMatch(row, limit), limit);
      }
      more = true;
      if (!out.length) out.push(line);
      break;
    }
    out.push(line);
    used += size;
  }
  if (more) {
    const suffix = () =>
      out.length ? `[truncated · nextOffset=${offset + out.length}]` : "[truncated]";
    while (out.length > 1 && used + 1 + bytes(suffix()) > limit) {
      used -= 1 + bytes(out.pop()!);
    }
    if (out.length === 1) {
      const room = limit - 1 - bytes(suffix());
      if (bytes(out[0]!) > room) {
        out[0] =
          kind === "grep" && !args.filesOnly
            ? compactMatch(record(rows[0]), room)
            : clipped(out[0]!, room);
      }
    }
    out.push(suffix());
  }
  return textResult(out.join("\n"), limit);
}

function formatLog(kind: "exec" | "task", result: Fields, args: Fields): McpToolCallResult {
  const limit = pageBytes(kind, kind === "exec" ? args.maxOutputBytes : args.maxBytes);
  const status = String(result.status ?? "");
  const active = isActiveTaskStatus(status);
  const taskId = String(result.taskId ?? args.taskId ?? "");
  const seconds =
    typeof result.durationMs === "number" ? (result.durationMs / 1000).toFixed(2) + "s" : "";
  const start = integer(result.offsetBytes, integer(args.offsetBytes));
  const tail = args.action === "tail";
  const waiting = kind === "task" && taskQueryWaitMs(args.action, args.waitMs) > 0;
  const dropped = integer(result.droppedPrefixBytes);
  const skipped = !tail && start > integer(args.offsetBytes);
  const header = [
    active ? status : `exit=${result.exitCode ?? "unknown"}`,
    seconds,
    active || args.background ? `taskId=${taskId}` : "",
    !active && status && status !== "completed" ? status : "",
    result.outputIncomplete ? "outputIncomplete=true" : "",
    result.logDegraded ? "logDegraded=true" : "",
    typeof result.pipeError === "string" ? clipped(result.pipeError, 64) : "",
    skipped ? `offsetBytes=${start}` : "",
  ]
    .filter(Boolean)
    .join("  ");
  const output = String(result.output ?? "");
  const text = output ? header + "\n" + output : header;
  const end = integer(result.nextOffsetBytes, start + bytes(output));
  const firstAvailable = integer(result.firstAvailableOffsetBytes, dropped);
  // Logical total survives damage to the newest slot. A missing suffix is not a
  // readable page. Honor the client's hasMore even if historical total is larger.
  const forward =
    typeof result.hasMore === "boolean" ? result.hasMore : end < integer(result.totalOutputBytes);
  const more = tail
    ? start > (waiting ? integer(args.offsetBytes) : firstAvailable) ||
      (result.outputTruncated && !result.outputIncomplete)
    : forward || (result.outputTruncated && (output.length > 0 || active));
  const complete = waiting
    ? header + `  nextOffsetBytes=${end}` + (output ? "\n" + output : "")
    : text;
  if (!more && bytes(complete) <= limit) return textResult(complete, limit);
  const marker = (cursor: number) => `\n[truncated · taskId=${taskId} · nextOffsetBytes=${cursor}]`;
  // Snapshot tails point back to older pages. Waiting tails advance to the
  // observed end, so following the log doesn't replay the previous window.
  let cursor = tail && !waiting ? firstAvailable : end;
  const lead = header + (output ? "\n" : "");
  const room = Math.max(0, limit - bytes(lead + marker(Math.max(cursor, start + limit))));
  let body = output;
  if (bytes(output) > room) {
    body = tail ? utf8Tail(output, room) : truncateUtf8Safe(output, room).text;
    if (!tail) cursor = Math.min(end, start + bytes(body));
  }
  return textResult(lead + body + marker(cursor), limit);
}

function taskSummary(task: Fields): string {
  const exit = isActiveTaskStatus(String(task.status))
    ? ""
    : `  exit=${task.exitCode ?? "unknown"}`;
  const command = task.command ? "  " + String(task.command).replace(/\s+/g, " ") : "";
  const degraded = task.logDegraded ? "  logDegraded=true" : "";
  const incomplete = task.outputIncomplete ? "  outputIncomplete=true" : "";
  return `${task.taskId}  ${task.status}${exit}${incomplete}${degraded}${command}`;
}

export function formatToolResponse(
  tool: PresentedTool,
  res: WorkspaceRpcResponse,
  args: Fields = {},
): McpToolCallResult {
  if (!res.ok) return errorResult(res);
  const result = record(res.result);
  switch (tool) {
    case "workspace_read_file":
      return formatRead(result, args);
    case "workspace_write_file":
    case "workspace_edit_file": {
      const replaced =
        tool === "workspace_write_file" && typeof result.created === "boolean"
          ? Number(!result.created)
          : result.replacements;
      const replacements = typeof replaced === "number" ? `  replacements=${replaced}` : "";
      const version = result.version !== undefined ? `  version=${result.version}` : "";
      return textResult("OK" + replacements + version, 256);
    }
    case "workspace_list_dir":
      return formatRows("list", result, args);
    case "workspace_glob":
      return formatRows("glob", result, args);
    case "workspace_grep":
      return formatRows("grep", result, args);
    case "workspace_exec": {
      const formatted = formatLog("exec", result, args);
      return result.pipeError ? { ...formatted, isError: true } : formatted;
    }
    case "workspace_task_control":
    case "workspace_task_query": {
      if (typeof result.output === "string") return formatLog("task", result, args);
      const tasks = Array.isArray(result.tasks) ? result.tasks : [result];
      return textResult(
        tasks.map((task) => taskSummary(record(task))).join("\n"),
        pageBytes("task", args.maxBytes),
      );
    }
    case "workspace_view_image": {
      const image = res.imageContent;
      if (!image) return errorResult({ ...res, ok: false, errorMessage: "Missing image content" });
      const dimensions = result.width && result.height ? `  ${result.width}×${result.height}` : "";
      const meta = image.mimeType.replace(/^image\//, "") + dimensions;
      return {
        content: [
          { type: "image", data: image.base64Data, mimeType: image.mimeType },
          { type: "text", text: meta },
        ],
      };
    }
    case "workspace_op_status":
      return formatOperationStatus(result);
    default:
      return textResult(
        typeof res.result === "string" ? res.result : JSON.stringify(res.result ?? {}),
        16 * 1024,
      );
  }
}
