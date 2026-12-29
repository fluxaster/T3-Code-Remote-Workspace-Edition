import {
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

import {
  HTML_RENDER_TOOL_NAME,
  readHtmlRenderReference,
  type HtmlRenderReference,
} from "./htmlRender.ts";
import {
  claudeMcpToolName,
  MCP_APP_OUTPUT_KEY,
  readMcpAppReference,
  type McpAppReference,
} from "./mcpApp.ts";
import { mediaMimeType } from "./mediaPreview.ts";
import { resolveT3McpToolId } from "./t3McpToolPresentation.ts";

export const SEND_TO_USER_TOOL_NAME = "send_to_user";
const HOME_WIDGET_SET_TOOL_NAME = "t3_widget_set";
// 4,000 UTF-16 units stay inside MAX_PARSED_BYTES even as 3-byte characters.
export const SEND_TO_USER_MAX_LENGTH = 4_000;

const MAX_PARSED_BYTES = 16_384;
// A text-only MCP result can include a long command log before its task identifiers.
const MAX_CORRELATION_JSON_LENGTH = 1024 * 1024;
const MAX_METADATA_BYTES = 8_192;
const MAX_ID_LENGTH = 256;
const MAX_THREADS = 100;
const MAX_PULL_REQUEST_ITEMS = 100;
const MAX_CONTENT_BLOCKS = 32;
const MAX_ENVELOPE_DEPTH = 4;
const MAX_ENVELOPE_NODES = 128;
const encoder = new TextEncoder();
const NON_ASCII = /[\u0080-\uffff]/;
const JSON_ENVELOPE_START = /^[\t\n\r ]*[{["]/;
// Antigravity's terminal tool prefixes an `acp-mcp-call` result's stdout with timestamps and exit status.
const TERMINAL_OUTPUT_MARKER = "\nCommand output:\n";

interface ResultReadBudget {
  remainingBytes: number;
  remainingNodes: number;
  exceeded: boolean;
  allowLargeObject?: boolean;
}

interface ResultEnvelope {
  data?: Record<PropertyKey, unknown>;
  failed: boolean;
  identifiers?: ResultIdentifiers;
}

const RESULT_ID_KEYS = [
  "threadId",
  "messageId",
  "taskId",
  "scheduledTaskId",
  "subagentId",
  "opId",
] as const;
type ResultIdentifiers = Partial<Record<(typeof RESULT_ID_KEYS)[number] | "status", string>>;

interface CompactToolOutput extends ResultIdentifiers {
  isError?: true;
  totalMediaCount?: number;
  truncatedMediaCount?: number;
  mediaIndex?: ReadonlyArray<ToolOutputMediaMetadata>;
  mediaIndexOmitted?: true;
  htmlRender?: HtmlRenderReference;
  [MCP_APP_OUTPUT_KEY]?: McpAppReference;
  thread?: { threadId: string; title?: string; link?: string };
  threads?: Array<{ threadId?: string; status?: "rolled_back" }>;
  linkedCount?: number;
  unlinkedCount?: number;
  created?: boolean;
  state?: "open" | "closed" | "merged";
  guides?: Array<{ outcome: "started" | "running" | "failed" }>;
  checks?: Array<{ rerun: boolean }>;
  sentMessage?: string;
  homeWidgetId?: string;
}

function resultFailed(value: Record<PropertyKey, unknown>): boolean {
  return (
    value.isError === true ||
    value.is_error === true ||
    value._tag === "OrchestratorMcpFailure" ||
    value.error != null
  );
}

function resultIdentifiers(data: Record<PropertyKey, unknown>) {
  const fields: ResultIdentifiers = {};
  for (const key of RESULT_ID_KEYS) {
    const id = boundedId(data[key]);
    if (id !== undefined) fields[key] = id;
  }
  if (typeof data.status === "string" && /^[a-z][a-z0-9_-]{0,63}$/i.test(data.status)) {
    fields.status = data.status;
  }
  return fields;
}

function standaloneIdentifiers(data: Record<PropertyKey, unknown>) {
  const ids = resultIdentifiers(data);
  // Batch creation counts are meaningful only with the complete threads array.
  if (Array.isArray(data.threads)) {
    delete ids.threadId;
    delete ids.status;
  }
  return ids;
}

function parseResultJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function nonEmptyStructuredContent(value: unknown): unknown {
  if (typeof value === "string" && !value.trim()) return undefined;
  if (Array.isArray(value) && value.length === 0) return undefined;
  if (Predicate.isObject(value) && Object.keys(value).length === 0) return undefined;
  return value;
}

function readResult(value: unknown, budget: ResultReadBudget, depth = 0): ResultEnvelope {
  if (depth > MAX_ENVELOPE_DEPTH || budget.remainingNodes-- <= 0) {
    budget.exceeded = true;
    return { failed: false };
  }
  if (typeof value === "string") {
    const bytes =
      value.length <= budget.remainingBytes && NON_ASCII.test(value)
        ? encoder.encode(value).byteLength
        : value.length;
    if (bytes > budget.remainingBytes) {
      // Only one oversized object, never recursively interpreting its log or resource bodies.
      if (
        budget.allowLargeObject &&
        depth < MAX_ENVELOPE_DEPTH &&
        bytes > MAX_PARSED_BYTES &&
        value.length <= MAX_CORRELATION_JSON_LENGTH &&
        /^[\t\n\r ]*\{/.test(value)
      ) {
        budget.allowLargeObject = false;
        const parsed = parseResultJson(value);
        if (Predicate.isObject(parsed)) {
          return { identifiers: standaloneIdentifiers(parsed), failed: resultFailed(parsed) };
        }
      }
      budget.exceeded = true;
      return { failed: false };
    }
    budget.remainingBytes -= bytes;
    if (!JSON_ENVELOPE_START.test(value)) return { failed: false };
    return readResult(parseResultJson(value), budget, depth + 1);
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_CONTENT_BLOCKS) {
      budget.exceeded = true;
      return { failed: false };
    }
    let first: ResultEnvelope | undefined;
    let failed = false;
    for (const block of value) {
      const text = Predicate.isObject(block) ? block.text : undefined;
      const result = readResult(
        Predicate.isObject(text) ? (text.text ?? text) : text,
        budget,
        depth + 1,
      );
      if (result.data || result.identifiers) first ??= result;
      failed ||= result.failed;
      if (budget.exceeded) break;
    }
    return { ...first, failed };
  }
  if (!Predicate.isObject(value)) return { failed: false };
  const failed = resultFailed(value);
  const terminal = typeof value.output === "string" ? value.output : "";
  const marker = terminal.indexOf(TERMINAL_OUTPUT_MARKER);
  const content =
    nonEmptyStructuredContent(value.structuredContent) ??
    value.content ??
    (value.type === "text" ? value.text : undefined) ??
    (marker === -1 ? undefined : terminal.slice(marker + TERMINAL_OUTPUT_MARKER.length));
  if (content !== undefined) {
    const nested = readResult(content, budget, depth + 1);
    const ids = standaloneIdentifiers(value);
    return {
      ...nested,
      ...(Object.keys(ids).length ? { identifiers: { ...nested.identifiers, ...ids } } : {}),
      failed: failed || nested.failed,
    };
  }
  return { data: value, failed };
}

function boundedId(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_ID_LENGTH || value.trim() === "") {
    return undefined;
  }
  return Array.from(value).join("");
}

// All or nothing: a partial list would make the summary report wrong counts.
function readEntries<T>(
  value: unknown,
  read: (entry: { readonly [key: string]: unknown }) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_PULL_REQUEST_ITEMS) return undefined;
  const entries: T[] = [];
  for (const entry of value) {
    const compact = Predicate.isObject(entry) ? read(entry) : undefined;
    if (compact === undefined) return undefined;
    entries.push(compact);
  }
  return entries;
}

export function compactDynamicToolOutput(
  value: unknown,
  toolName?: string | null,
): CompactToolOutput | undefined {
  const readsThread = resolveT3McpToolId(toolName) === "t3_thread_read";
  const budget: ResultReadBudget = {
    // Thread-read pages can exceed the generic envelope budget before JSON escaping.
    remainingBytes: readsThread ? 128 * 1024 : MAX_PARSED_BYTES,
    remainingNodes: MAX_ENVELOPE_NODES,
    exceeded: false,
    allowLargeObject: true,
  };
  const result = readResult(value, budget);
  const data = budget.exceeded ? undefined : result.data;
  const output: CompactToolOutput = {
    ...(data && resultIdentifiers(data)),
    ...result.identifiers,
  };
  if (result.failed) output.isError = true;
  if (
    Array.isArray(value) ||
    (Predicate.isObject(value) &&
      (value.content !== undefined ||
        value.type !== undefined ||
        value.totalMediaCount !== undefined))
  ) {
    const media = collectMedia(value, 0, MAX_METADATA_BYTES);
    if (media.totalMediaCount > 0) {
      output.totalMediaCount = media.totalMediaCount;
      output.truncatedMediaCount = media.truncatedMediaCount;
      if (media.mediaIndexOmitted) output.mediaIndexOmitted = true;
      else output.mediaIndex = media.mediaIndex;
    }
  }
  if (data !== undefined) {
    for (const key of ["linkedCount", "unlinkedCount"] as const) {
      const count = data[key];
      if (typeof count === "number" && Number.isSafeInteger(count)) output[key] = count;
    }
    if (typeof data.created === "boolean") output.created = data.created;
    if (data.state === "open" || data.state === "closed" || data.state === "merged") {
      output.state = data.state;
    }
    const guides = readEntries(data.guides, (entry) =>
      entry.outcome === "started" || entry.outcome === "running" || entry.outcome === "failed"
        ? ({ outcome: entry.outcome } as const)
        : undefined,
    );
    if (guides !== undefined) output.guides = guides;
    const checks = readEntries(data.checks, (entry) =>
      typeof entry.rerun === "boolean" ? { rerun: entry.rerun } : undefined,
    );
    if (checks !== undefined) output.checks = checks;
    if (
      typeof data.sentMessage === "string" &&
      data.sentMessage.trim() !== "" &&
      data.sentMessage.length <= SEND_TO_USER_MAX_LENGTH
    ) {
      output.sentMessage = data.sentMessage;
    }
    // The wire carries this compact form, which clients compact again.
    const homeWidgetId = boundedId(
      Predicate.isObject(data.widget) ? data.widget.id : data.homeWidgetId,
    );
    if (homeWidgetId !== undefined) output.homeWidgetId = homeWidgetId;
    const htmlRender = readHtmlRenderReference(data.htmlRender);
    if (htmlRender !== undefined) output.htmlRender = htmlRender;
    const mcpApp = readMcpAppReference(data[MCP_APP_OUTPUT_KEY]);
    if (mcpApp !== undefined) output[MCP_APP_OUTPUT_KEY] = mcpApp;
    const thread = Predicate.isObject(data.thread) ? data.thread : undefined;
    const nestedThreadId = boundedId(thread?.threadId);
    if (nestedThreadId !== undefined) {
      output.thread = { threadId: nestedThreadId };
      if (readsThread && !result.failed && thread !== undefined) {
        const title = typeof thread.title === "string" ? thread.title.trim() : "";
        if (title.length > 0 && title.length <= 1024) output.thread.title = title;
        if (typeof thread.link === "string" && thread.link.length <= 2048) {
          output.thread.link = thread.link;
        }
      }
    }

    if (Array.isArray(data.threads)) {
      let complete = data.threads.length <= MAX_THREADS;
      const threads: NonNullable<CompactToolOutput["threads"]> = [];
      if (complete) {
        for (const entry of data.threads) {
          if (!Predicate.isObject(entry)) {
            complete = false;
            break;
          }
          const threadId = boundedId(entry.threadId);
          const rolledBack = entry.status === "rolled_back";
          if (threadId === undefined && !rolledBack) {
            complete = false;
            break;
          }
          threads.push({
            ...(threadId === undefined ? {} : { threadId }),
            ...(rolledBack ? { status: "rolled_back" as const } : {}),
          });
        }
      }
      if (complete) output.threads = threads;
      else {
        // Partial batches or top-level ids make the summary parser report a false creation count.
        delete output.threadId;
        delete output.status;
      }
    }
  }
  if (Object.keys(output).length === 0) return undefined;
  const oversized = () => encoder.encode(JSON.stringify(output)).byteLength > MAX_METADATA_BYTES;
  if (!oversized()) {
    return output;
  }
  if (output.mediaIndex) {
    delete output.mediaIndex;
    output.mediaIndexOmitted = true;
    if (!oversized()) return output;
  }
  if (output.threads) {
    delete output.threads;
    delete output.threadId;
    delete output.status;
  }
  delete output.guides;
  delete output.checks;
  const app = output[MCP_APP_OUTPUT_KEY];
  if (app?.csp !== undefined && oversized()) {
    const { csp: _csp, ...rest } = app;
    output[MCP_APP_OUTPUT_KEY] = rest;
  }
  if (oversized()) delete output[MCP_APP_OUTPUT_KEY];
  if (readsThread && output.thread && oversized()) {
    output.thread = { threadId: output.thread.threadId };
  }
  return Object.keys(output).length === 0 ? undefined : output;
}

// OpenCode 2 Code Mode reports a script's nested T3 tool calls as one item with the script's result.
const OPENCODE_CODE_MODE_TOOL_NAME = "execute";

export function htmlRenderFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): HtmlRenderReference | undefined {
  if (
    item.toolName !== OPENCODE_CODE_MODE_TOOL_NAME &&
    resolveT3McpToolId(item.toolName) !== HTML_RENDER_TOOL_NAME
  ) {
    return undefined;
  }
  const output = compactDynamicToolOutput(item.output);
  return output?.isError ? undefined : output?.htmlRender;
}

/** The text `send_to_user` showed the user, which clients render as the agent's own words. */
export function sentMessageFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): string | undefined {
  if (
    item.toolName !== OPENCODE_CODE_MODE_TOOL_NAME &&
    resolveT3McpToolId(item.toolName) !== SEND_TO_USER_TOOL_NAME
  ) {
    return undefined;
  }
  const output = compactDynamicToolOutput(item.output);
  return output?.isError ? undefined : output?.sentMessage;
}

/** The thread-owned file `preview_recording_stop` stored for the agent. */
export function previewRecordingIdFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): string | undefined {
  if (resolveT3McpToolId(item.toolName) !== "preview_recording_stop") return undefined;
  const budget: ResultReadBudget = {
    remainingBytes: MAX_PARSED_BYTES,
    remainingNodes: MAX_ENVELOPE_NODES,
    exceeded: false,
  };
  const result = readResult(item.output, budget);
  return result.failed || budget.exceeded ? undefined : boundedId(result.data?.id);
}

/**
 * Compact structured result a T3 MCP tool carries on its turn item.
 * Preserves every metadata field clients, summaries, and attachment retention read.
 */
export function compactT3McpToolOutput(
  toolName: string | null | undefined,
  value: unknown,
): Record<string, unknown> | undefined {
  const resolved = resolveT3McpToolId(toolName);
  if (resolved === null) return undefined;
  const compact = compactDynamicToolOutput(value, resolved);
  if (resolved === "preview_recording_stop" && !compact?.isError) {
    const recordingId = previewRecordingIdFromToolItem({ toolName: resolved, output: value });
    if (recordingId !== undefined) {
      return { ...compact, id: recordingId };
    }
  }
  return compact === undefined ? undefined : { ...compact };
}

/** Accept app references only when server and tool match the item, so tools cannot impersonate another app source. */
export function mcpAppFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): McpAppReference | undefined {
  // Valid MCP app tool names always carry a server qualifier (`server.tool` or `mcp__server__tool`).
  const toolName = item.toolName;
  if (
    item.output == null ||
    !toolName ||
    (!toolName.includes(".") && !toolName.startsWith("mcp__"))
  ) {
    return undefined;
  }
  const app = compactDynamicToolOutput(item.output)?.[MCP_APP_OUTPUT_KEY];
  return app !== undefined &&
    (toolName === `${app.server}.${app.tool}` ||
      toolName === claudeMcpToolName(app.server, app.tool))
    ? app
    : undefined;
}

// A superset of every needle below, so most outputs are rejected by this single scan.
const FAILURE_HINT =
  /enoent|no such|no files found|not found|commandnotfound|not recognized|cannot (?:find path|be found)|exit/i;

/** Some providers report completion even when command output describes a failure. */
export function toolOutputIndicatesFailure(text: string): boolean {
  return (
    FAILURE_HINT.test(text) &&
    (/file not found|no files found|enoent|no such file|commandnotfoundexception|command not found|is not recognized as the name of a cmdlet|a parameter cannot be found that matches parameter name/i.test(
      text,
    ) ||
      (/cannot find path/i.test(text) && /because it does not exist/i.test(text)) ||
      (/is not recognized/i.test(text) && /the term '/i.test(text)) ||
      /exit(?:ed)? with exit code\s+[1-9]\d*/i.test(text) ||
      /^[ \t]*(?:(?:command|process)[ \t]+)?exit(?:ed)? with code[ \t]+[1-9]\d*\.?[ \t]*\r?$/im.test(
        text,
      ) ||
      /exit code\s*[:\s]\s*[1-9]\d*\b/i.test(text))
  );
}

/** Whether a command failed. A reported exit code outranks text in its output. */
export function commandIndicatesFailure(command: {
  readonly exitCode?: number | undefined;
  readonly outputIndicatesFailure?: boolean | undefined;
  readonly output?: string | undefined;
}): boolean {
  if (command.exitCode !== undefined) return command.exitCode !== 0;
  const output = command.output ?? "";
  // Exit markers print last, so check the tail as well as the head.
  return (
    command.outputIndicatesFailure === true ||
    toolOutputIndicatesFailure(output.slice(0, 32_768)) ||
    (output.length > 32_768 && toolOutputIndicatesFailure(output.slice(-32_768)))
  );
}

export interface ToolOutputImage {
  readonly mimeType: string;
  readonly data?: string;
}

const MEDIA_ID_KEYS = ["id", "attachmentId", "artifactId"] as const;
type MediaIds = Partial<Record<(typeof MEDIA_ID_KEYS)[number], string>>;

export interface ToolOutputMedia extends Readonly<MediaIds> {
  readonly type: "image" | "audio" | "video" | "resource" | "resource_link";
  readonly kind: "image" | "audio" | "video" | "document" | "text";
  readonly mimeType?: string;
  readonly uri?: string;
  readonly name?: string;
  readonly title?: string;
  readonly description?: string;
  readonly sizeBytes?: number;
  readonly data?: string;
  readonly text?: string;
}

export interface ToolOutputMediaMetadata extends Omit<ToolOutputMedia, "data" | "text"> {
  /** Position in the original content, including intervening text blocks. */
  readonly blockIndex: number;
}

export interface ToolOutputMediaResult {
  readonly previews: ReadonlyArray<ToolOutputMedia>;
  readonly mediaIndex: ReadonlyArray<ToolOutputMediaMetadata>;
  readonly totalMediaCount: number;
  readonly truncatedMediaCount: number;
  /** A compact snapshot without the index still carries the original counts. */
  readonly mediaIndexOmitted?: true;
}

function normalizedMimeType(value: unknown): string | undefined {
  return typeof value === "string"
    ? value.split(";", 1)[0]?.trim().toLowerCase() || undefined
    : undefined;
}

function resourceMimeType(path: unknown): string | undefined {
  if (typeof path !== "string" || !path) return undefined;
  return /\.pdf(?:[?#]|$)/i.test(path) ? "application/pdf" : (mediaMimeType(path) ?? undefined);
}

function resourceMediaKind(
  mimeType: string | undefined,
  hasText: boolean,
): ToolOutputMedia["kind"] {
  if (mimeType?.startsWith("image/")) return "image";
  if (mimeType?.startsWith("audio/")) return "audio";
  if (mimeType?.startsWith("video/")) return "video";
  return hasText || mimeType?.startsWith("text/") ? "text" : "document";
}

function mediaDetails(
  block: Record<PropertyKey, unknown>,
  source: Record<PropertyKey, unknown> = block,
) {
  const identifiers: MediaIds = {};
  for (const key of MEDIA_ID_KEYS) {
    const id = boundedId(source[key] ?? block[key]);
    if (id !== undefined) identifiers[key] = id;
  }
  const name = source.name ?? block.name;
  const title = source.title ?? block.title;
  const description = source.description ?? block.description;
  const size = source.sizeBytes ?? source.size ?? block.sizeBytes ?? block.size;
  return {
    ...identifiers,
    ...(typeof name === "string" ? { name } : {}),
    ...(typeof title === "string" ? { title } : {}),
    ...(typeof description === "string" ? { description } : {}),
    ...(typeof size === "number" && Number.isSafeInteger(size) && size >= 0
      ? { sizeBytes: size }
      : {}),
  };
}

/** Resource URIs identify content. Resolving or loading one is up to the caller. */
export function readToolOutputMedia(block: unknown): ToolOutputMedia | null {
  if (!Predicate.isObject(block)) return null;
  const type = block.type;
  if (type === "image" || type === "audio" || type === "video") {
    const source = Predicate.isObject(block.source) ? block.source : undefined;
    if (source !== undefined && source.type !== "base64") return null;
    const mimeType = normalizedMimeType(source === undefined ? block.mimeType : source.media_type);
    if (!mimeType?.startsWith(`${type}/`)) return null;
    const data = source === undefined ? (block.data ?? block.blob) : source.data;
    return {
      type,
      kind: type,
      mimeType,
      ...mediaDetails(block, source),
      ...(typeof data === "string" ? { data } : {}),
    };
  }
  if (type !== "resource" && type !== "resource_link") return null;
  const resource = type === "resource" ? block.resource : block;
  if (!Predicate.isObject(resource)) return null;
  const uri = typeof resource.uri === "string" ? resource.uri.trim() : undefined;
  const data = type === "resource" && typeof resource.blob === "string" ? resource.blob : undefined;
  const text = type === "resource" && typeof resource.text === "string" ? resource.text : undefined;
  if (
    !uri &&
    data === undefined &&
    text === undefined &&
    (type === "resource_link" || !normalizedMimeType(resource.mimeType))
  )
    return null;
  const details = mediaDetails(block, resource);
  const mimeType =
    normalizedMimeType(resource.mimeType ?? block.mimeType) ??
    (text !== undefined ? "text/plain" : (resourceMimeType(uri) ?? resourceMimeType(details.name)));
  return {
    type,
    kind: resourceMediaKind(mimeType, text !== undefined || resource.kind === "text"),
    ...(mimeType ? { mimeType } : {}),
    ...(uri ? { uri } : {}),
    ...details,
    ...(data === undefined ? {} : { data }),
    ...(text === undefined ? {} : { text }),
  };
}

/** Only byte-backed raster images and their markers belong to the inline image asset index. */
function isInlineImage(media: ToolOutputMedia | null): media is ToolOutputMedia & ToolOutputImage {
  return (
    media?.kind === "image" &&
    media.type !== "resource_link" &&
    media.text === undefined &&
    media.mimeType !== undefined &&
    isProviderSendTurnSupportedImageMimeType(media.mimeType)
  );
}

export function readToolOutputImage(block: unknown): ToolOutputImage | null {
  const media = readToolOutputMedia(block);
  if (!isInlineImage(media)) return null;
  const image = { mimeType: media.mimeType };
  return media.data === undefined ? image : { ...image, data: media.data };
}

function outputBlocks(value: unknown): ReadonlyArray<unknown> {
  if (Array.isArray(value)) return value;
  if (Predicate.isObject(value)) {
    if (Array.isArray(value.content)) return value.content;
    if (Predicate.isObject(value.content) && value.content.type !== undefined)
      return [value.content];
  }
  return [value];
}

export const MAX_TOOL_OUTPUT_IMAGES = 8;

function mediaMetadata(media: ToolOutputMedia, blockIndex: number): ToolOutputMediaMetadata {
  const { data: _data, text: _text, ...metadata } = media;
  return { blockIndex, ...metadata };
}

function omittedMediaIndex(count: number): ToolOutputMediaResult {
  return {
    totalMediaCount: count,
    truncatedMediaCount: Math.max(0, count - MAX_TOOL_OUTPUT_IMAGES),
    mediaIndexOmitted: true,
    mediaIndex: [],
    previews: [],
  };
}

function collectMedia(
  value: unknown,
  offset: number,
  maxIndexBytes?: number,
): ToolOutputMediaResult {
  const record = Predicate.isObject(value) && value.content === undefined ? value : undefined;
  const count = record?.totalMediaCount;
  const projected = typeof count === "number" && Number.isSafeInteger(count) && count > 0;
  if (projected && record?.mediaIndexOmitted === true) return omittedMediaIndex(count);

  // Compact outputs may be projected again. Re-read only known fields and original positions.
  const retained =
    projected && Array.isArray(record?.mediaIndex)
      ? { count, blocks: record.mediaIndex }
      : undefined;
  const blocks = retained?.blocks ?? outputBlocks(value);
  const mediaIndex: ToolOutputMediaMetadata[] = [];
  const previews: ToolOutputMedia[] = [];
  let totalMediaCount = 0;
  let remaining = maxIndexBytes;
  for (let index = 0; index < blocks.length; index++) {
    const block: unknown = blocks[index];
    let blockIndex = index;
    let source = block;
    if (retained) {
      if (
        !Predicate.isObject(block) ||
        typeof block.blockIndex !== "number" ||
        !Number.isSafeInteger(block.blockIndex) ||
        block.blockIndex <= (mediaIndex.at(-1)?.blockIndex ?? -1)
      ) {
        return omittedMediaIndex(retained.count);
      }
      blockIndex = block.blockIndex;
      if (block.type === "resource") source = { type: "resource", resource: block };
    }
    const media = readToolOutputMedia(source);
    if (!media) continue;
    if (
      remaining === undefined &&
      totalMediaCount >= offset &&
      previews.length < MAX_TOOL_OUTPUT_IMAGES
    ) {
      previews.push(media);
    }
    totalMediaCount++;
    if (remaining === 0) continue;
    const metadata = mediaMetadata(media, blockIndex);
    // Keep counting when the complete index will not fit in the snapshot.
    if (remaining !== undefined) {
      const available = remaining;
      const tooLong = Object.values(metadata).some(
        (field) => typeof field === "string" && field.length > available,
      );
      if (tooLong) {
        remaining = 0;
        continue;
      }
      remaining = Math.max(0, remaining - encoder.encode(JSON.stringify(metadata)).byteLength - 1);
      if (!remaining) continue;
    }
    mediaIndex.push(metadata);
  }
  if (retained && totalMediaCount !== retained.count) return omittedMediaIndex(retained.count);
  if (remaining === 0) return omittedMediaIndex(totalMediaCount);
  return {
    previews,
    mediaIndex,
    totalMediaCount,
    truncatedMediaCount: Math.max(0, totalMediaCount - offset - MAX_TOOL_OUTPUT_IMAGES),
  };
}

/** The preview window can advance without changing the indices of the original blocks. */
export function toolOutputMedia(value: unknown, offset = 0): ToolOutputMediaResult {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("Invalid media offset");
  return collectMedia(value, offset);
}

export const MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH =
  Math.ceil(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES / 3) * 4;

function* inlineImageEntries(value: unknown) {
  for (const block of outputBlocks(value)) {
    const image = readToolOutputImage(block);
    if (!image) continue;
    const resource =
      Predicate.isObject(block) && block.type === "resource" ? block.resource : undefined;
    const owner = Predicate.isObject(resource) && resource.type === "image" ? resource : block;
    yield { owner, image };
  }
}

/** Storage checks owners by identity. Keep later pages within the original eight-image byte budget. */
export function toolOutputImageBlocks(value: unknown): ReadonlyArray<unknown> {
  const blocks: unknown[] = [];
  let remaining = MAX_TOOL_OUTPUT_IMAGES * MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH;
  for (const { owner, image } of inlineImageEntries(value)) {
    const length = image.data?.length ?? 0;
    if (blocks.length >= MAX_TOOL_OUTPUT_IMAGES && (length === 0 || length > remaining)) continue;
    blocks.push(owner);
    remaining -= Math.min(length, MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH);
    if (blocks.length === PROVIDER_SEND_TURN_MAX_ATTACHMENTS || remaining <= 0) break;
  }
  return blocks;
}

/** Order defines the shared tool-output-image asset index. */
export function toolOutputImages(value: unknown): ReadonlyArray<ToolOutputImage> {
  const previews: ToolOutputImage[] = [];
  for (const { image } of inlineImageEntries(value)) {
    previews.push(image);
    if (previews.length === MAX_TOOL_OUTPUT_IMAGES) break;
  }
  return previews;
}

// Storage retains bytes by the identity of the exact `type: "image"` object that owns them.
// Mark the blob owner without copying its bytes or changing the outer MCP resource block.
function markEmbeddedImage(block: unknown): unknown {
  if (
    !Predicate.isObject(block) ||
    block.type !== "resource" ||
    !Predicate.isObject(block.resource)
  ) {
    return block;
  }
  const resource = block.resource;
  if (typeof resource.blob !== "string" || resource.type !== undefined) return block;
  const image = readToolOutputImage(block);
  if (image === null) return block;
  return {
    ...block,
    resource: { ...resource, type: "image", mimeType: resource.mimeType ?? image.mimeType },
  };
}

function mcpContentBlocks(content: unknown): unknown {
  if (!Array.isArray(content)) return markEmbeddedImage(content);
  let marked: unknown[] | undefined;
  for (let index = 0; index < content.length; index++) {
    const block = markEmbeddedImage(content[index]);
    if (block !== content[index]) {
      marked ??= content.slice();
      marked[index] = block;
    }
  }
  return marked ?? content;
}

export function mcpToolResultOutput(result: {
  readonly content?: unknown;
  readonly structuredContent?: unknown;
}): unknown {
  const structuredContent = nonEmptyStructuredContent(result.structuredContent);
  const content = mcpContentBlocks(result.content);
  if (
    structuredContent != null &&
    outputBlocks(content).some((block) => readToolOutputMedia(block) !== null)
  ) {
    return { content, structuredContent };
  }
  return structuredContent ?? content;
}

export function omitToolOutputImageData(value: unknown): unknown {
  const omit = (block: unknown) => {
    const media = readToolOutputMedia(block);
    if (!isInlineImage(media) || media.data === undefined) return block;
    if (
      Predicate.isObject(block) &&
      block.type === "resource" &&
      Predicate.isObject(block.resource)
    ) {
      const { blob: _blob, ...resource } = block.resource;
      return { ...block, resource };
    }
    const { data: _data, kind: _kind, ...marker } = media;
    return marker;
  };
  if (Array.isArray(value)) return value.map(omit);
  if (Predicate.isObject(value) && Array.isArray(value.content)) {
    return { ...value, content: value.content.map(omit) };
  }
  if (Predicate.isObject(value) && Predicate.isObject(value.content)) {
    const content = omit(value.content);
    if (content !== value.content) return { ...value, content };
  }
  return omit(value);
}

/** The widget `t3_widget_set` saved, which clients show as a card the user can place. */
export function homeWidgetIdFromToolItem(item: {
  readonly toolName: string | null | undefined;
  readonly output?: unknown;
}): string | undefined {
  if (
    item.toolName !== OPENCODE_CODE_MODE_TOOL_NAME &&
    resolveT3McpToolId(item.toolName) !== HOME_WIDGET_SET_TOOL_NAME
  ) {
    return undefined;
  }
  const output = compactDynamicToolOutput(item.output);
  return output?.isError ? undefined : output?.homeWidgetId;
}
