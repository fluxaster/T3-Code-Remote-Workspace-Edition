import * as crypto from "node:crypto";
import * as readline from "node:readline";
import type { WorkspaceRpcResponse, WorkspaceToolName } from "../protocol/types.ts";
import { MAX_TASK_WAIT_MS, TASK_QUERY_ACTIONS, taskQueryWaitMs } from "../protocol/taskQuery.ts";
import {
  formatOperationStatus,
  formatToolResponse,
  type PresentedTool,
} from "./toolPresentation.ts";
import {
  formatV2026TaskHandle,
  McpTaskManager,
  McpTaskProtocolError,
  type LeaseMcpTaskRecordLike,
  type LeaseMcpTaskSummaryLike,
} from "./mcpTasks.ts";

/**
 * Session-scoped Stdio MCP Server spawned by Codex or Claude Code on Host S.
 * - Extracts native threadId/itemId from MCP `_meta` (Codex 0.179.0) for accurate subagent attribution & stable opId
 * - Returns native MCP `image` content blocks for `workspace_view_image`
 * - Supports `notifications/cancelled` with AbortController
 * - Drains write queue cleanly before exiting on stdin close
 */

const CALLBACK_URL = process.env.T3_RW_CALLBACK_URL ?? "";
const CALLBACK_SECRET = process.env.T3_RW_CALLBACK_SECRET ?? "";
const LEASE_ID = process.env.T3_RW_LEASE_ID ?? "";
const CLIENT_PLATFORM = process.env.T3_RW_CLIENT_PLATFORM ?? "unknown";
const CLIENT_SHELL = process.env.T3_RW_CLIENT_SHELL ?? "auto";
const INITIAL_SUPPORTS_TASK_QUERY_WAIT =
  process.env.T3_RW_SUPPORTS_TASK_QUERY_WAIT === "1"
    ? true
    : process.env.T3_RW_SUPPORTS_TASK_QUERY_WAIT === "0"
      ? false
      : undefined;
let leaseRegisteredOnce = false;
let leaseSupportsTaskQueryWait = INITIAL_SUPPORTS_TASK_QUERY_WAIT;
/** Per-process random tag so sibling/restarted MCP bridge instances never collide on JSON-RPC ids */
const BRIDGE_INSTANCE_ID = crypto.randomBytes(4).toString("hex");
let localCallSeq = 0;

interface McpToolDef {
  name: PresentedTool;
  description: string;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint?: boolean;
  };
  execution?: {
    taskSupport?: "forbidden" | "optional" | "required";
  };
  _meta?: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
}

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

type SupportedProtocolVersion = (typeof SUPPORTED_PROTOCOL_VERSIONS)[number];

let negotiatedProtocolVersion: SupportedProtocolVersion = "2025-11-25";

function rpcIdKey(id: unknown): string {
  if (typeof id === "number") return `n:${id}`;
  if (typeof id === "string") return `s:${id}`;
  return `o:${String(id)}`;
}

function hasV2026TasksExtension(params: Record<string, unknown>): boolean {
  const meta =
    params._meta && typeof params._meta === "object" && !Array.isArray(params._meta)
      ? (params._meta as Record<string, unknown>)
      : null;
  const clientCaps =
    meta?.["io.modelcontextprotocol/clientCapabilities"] &&
    typeof meta["io.modelcontextprotocol/clientCapabilities"] === "object" &&
    !Array.isArray(meta["io.modelcontextprotocol/clientCapabilities"])
      ? (meta["io.modelcontextprotocol/clientCapabilities"] as Record<string, unknown>)
      : null;
  const extensions =
    clientCaps?.extensions &&
    typeof clientCaps.extensions === "object" &&
    !Array.isArray(clientCaps.extensions)
      ? (clientCaps.extensions as Record<string, unknown>)
      : null;
  return Boolean(
    extensions && Object.prototype.hasOwnProperty.call(extensions, "io.modelcontextprotocol/tasks"),
  );
}

/**
 * P2-R2-02: Per-request MCP protocol version resolution per 2026-07-28 versioning spec.
 * - Rejects unknown explicit `_meta["io.modelcontextprotocol/protocolVersion"]` with `-32022` BEFORE execution;
 * - Recognizes `2026-07-28` per request even when optional `server/discover` was skipped!
 */
function resolveRequestProtocolVersion(
  params: Record<string, unknown>,
): { ok: true; version: SupportedProtocolVersion } | { ok: false; requested: string } {
  const meta =
    params._meta && typeof params._meta === "object" && !Array.isArray(params._meta)
      ? (params._meta as Record<string, unknown>)
      : null;
  const rawMetaVer = meta?.["io.modelcontextprotocol/protocolVersion"];
  if (typeof rawMetaVer === "string" && rawMetaVer.trim().length > 0) {
    const trimmed = rawMetaVer.trim();
    const matched = SUPPORTED_PROTOCOL_VERSIONS.find((v) => v === trimmed);
    if (!matched) {
      return { ok: false, requested: trimmed };
    }
    return { ok: true, version: matched };
  }
  if (hasV2026TasksExtension(params)) {
    return { ok: true, version: "2026-07-28" };
  }
  return { ok: true, version: negotiatedProtocolVersion };
}

const READ_ONLY_TASK_ACTIONS = new Set<string>(TASK_QUERY_ACTIONS);

function taskSchema(allowKill: boolean, supportsWait = false): Record<string, unknown> {
  const actions = [...READ_ONLY_TASK_ACTIONS];
  if (allowKill) actions.push("kill");
  return {
    type: "object",
    properties: {
      action: { type: "string", enum: actions },
      taskId: { type: "string" },
      offsetBytes: { type: "integer" },
      maxBytes: { type: "integer" },
      ...(supportsWait && !allowKill
        ? {
            waitMs: {
              type: "integer",
              minimum: 0,
              maximum: MAX_TASK_WAIT_MS,
              default: 0,
              description:
                "Wait for exit (status) or bytes beyond offsetBytes or exit (output/tail). Ignored for list.",
            },
          }
        : {}),
    },
    required: ["action"],
    additionalProperties: false,
  };
}

const TOOLS: ReadonlyArray<McpToolDef> = [
  {
    name: "workspace_info",
    description: `Inspect workspace environment (OS: ${CLIENT_PLATFORM}, default shell: ${CLIENT_SHELL}, project directory, runtimeMode, filesystemScope, available tools like git/python/rg).`,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    _meta: { "anthropic/alwaysLoad": false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "workspace_list_dir",
    description:
      "List files and subdirectories. Accepts relative paths from the current project ('.', 'src') or native absolute paths (e.g. 'C:\\\\Users', 'D:\\\\data'). Skips .git/node_modules unless includeIgnored=true.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    _meta: { "anthropic/alwaysLoad": false },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        maxEntries: { type: "integer" },
        offset: { type: "integer" },
        maxBytes: { type: "integer" },
        includeIgnored: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "workspace_stat",
    description:
      "Check existence, kind (file/dir/symlink), size, mtime, and version of a relative or absolute path.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    _meta: { "anthropic/alwaysLoad": false },
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_mkdir",
    description: "Create a directory (recursively) using a relative or absolute path.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    _meta: { "anthropic/alwaysLoad": false },
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_move",
    description:
      "Move or rename a file/directory (supports cross-drive moves and Windows case-only rename).",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    _meta: { "anthropic/alwaysLoad": false },
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string" },
        to: { type: "string" },
        overwrite: { type: "boolean" },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_delete",
    description:
      "Safely delete a file or directory by moving it to the recycle folder (recoverable).",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    _meta: { "anthropic/alwaysLoad": false },
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_read_file",
    description:
      "Read text with line numbers and version. offsetBytes counts UTF-8 bytes within startLine.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    _meta: { "anthropic/alwaysLoad": true },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "integer" },
        endLine: { type: "integer" },
        offsetBytes: { type: "integer" },
        maxBytes: { type: "integer" },
        numbered: { type: "boolean" },
        encoding: { type: "string", enum: ["utf-8", "gb18030", "gbk", "utf-16le"] },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_write_file",
    description: "Atomic UTF-8 write preserving EOL/BOM. expectedVersion=NONE creates exclusively.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    _meta: { "anthropic/alwaysLoad": true },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        expectedVersion: { type: "string" },
        eol: { type: "string", enum: ["preserve", "lf", "crlf"] },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_edit_file",
    description: "Exact replacement across LF/CRLF. Preserves untouched EOL and BOM.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    _meta: { "anthropic/alwaysLoad": true },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        oldText: { type: "string" },
        newText: { type: "string" },
        replaceAll: { type: "boolean" },
        expectedVersion: { type: "string" },
      },
      required: ["path", "oldText", "newText"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_view_image",
    description:
      "View an image file (png/jpg/jpeg/webp/gif, up to 16 MiB raw input; automatically downscaled/compressed) from a relative or absolute path directly as visual image content.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    _meta: { "anthropic/alwaysLoad": false },
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_save_media",
    description:
      "Save a cloud-generated media/audio resource (e.g. Sound `sediment://...` WAV or .dat) directly into the client workspace via the host egress. Pass only `sedimentUri` (from the tool's resource_link) and destination `path`; never pass signed download URLs.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    _meta: { "anthropic/alwaysLoad": false },
    inputSchema: {
      type: "object",
      properties: {
        sedimentUri: { type: "string" },
        path: { type: "string" },
        overwrite: { type: "boolean" },
      },
      required: ["sedimentUri", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_glob",
    description: "Find files matching a glob pattern.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    _meta: { "anthropic/alwaysLoad": true },
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        maxResults: { type: "integer" },
        offset: { type: "integer" },
        maxBytes: { type: "integer" },
        includeIgnored: { type: "boolean" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_grep",
    description: "Search a file or directory for matching lines or files.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    _meta: { "anthropic/alwaysLoad": true },
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
        caseInsensitive: { type: "boolean" },
        fixedString: { type: "boolean" },
        maxResults: { type: "integer" },
        offset: { type: "integer" },
        maxBytes: { type: "integer" },
        filesOnly: { type: "boolean" },
        includeIgnored: { type: "boolean" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_exec",
    description: `Run a command or argv (${CLIENT_PLATFORM}, ${CLIENT_SHELL}). Supports background and MCP tasks.`,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    execution: { taskSupport: "optional" },
    _meta: { "anthropic/alwaysLoad": true },
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        argv: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
        shell: { type: "string", enum: ["auto", "pwsh", "powershell", "bash", "cmd"] },
        timeoutMs: { type: "integer" },
        background: { type: "boolean" },
        maxOutputBytes: { type: "integer" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "workspace_task_query",
    description:
      "Read-only workspace_exec tasks. Returns immediately. Use output with offsetBytes=nextOffsetBytes for new logs, or tail for a snapshot.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    _meta: { "anthropic/alwaysLoad": false },
    inputSchema: taskSchema(false),
  },
  {
    name: "workspace_task_control",
    description:
      "List, check status, read sliced log output ('output' from offset or 'tail' for latest bytes), or kill tasks started by workspace_exec.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    _meta: { "anthropic/alwaysLoad": false },
    inputSchema: taskSchema(true),
  },
  {
    name: "workspace_op_status",
    description:
      "Read-only status lookup for a previously issued workspace operation by its opId (for example when a write/edit/move/delete/media tool returned outcomeUnconfirmed=true). Returns status ('committed', 'in_flight', 'unconfirmed', or 'not_found') and the original response when committed.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    _meta: { "anthropic/alwaysLoad": false },
    inputSchema: {
      type: "object",
      properties: {
        opId: { type: "string" },
      },
      required: ["opId"],
      additionalProperties: false,
    },
  },
];

let writeChain = Promise.resolve();
function sendJson(obj: unknown): void {
  const line = JSON.stringify(obj) + "\n";
  writeChain = writeChain.then(
    () =>
      new Promise<void>((resolve) => {
        if (process.stdout.write(line, "utf8")) {
          resolve();
        } else {
          process.stdout.once("drain", resolve);
        }
      }),
  );
}

const inFlightRequests = new Map<
  string,
  { ctrl: AbortController; opId: string; readOnlyStatusQuery?: boolean }
>();
const pendingCancelNotifications = new Set<Promise<void>>();

function trackCancelNotification(p: Promise<void>): void {
  pendingCancelNotifications.add(p);
  void p.finally(() => {
    pendingCancelNotifications.delete(p);
  });
}

async function postHostJson(
  url: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-t3rw-secret": CALLBACK_SECRET,
      "x-t3rw-lease": LEASE_ID,
    },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (resp.ok) leaseRegisteredOnce = true;
  return resp;
}

function notifyHostCancel(opId: string, reason: string): Promise<void> {
  if (!CALLBACK_URL || !CALLBACK_SECRET) return Promise.resolve();
  const cancelUrl = CALLBACK_URL.replace(/\/rpc$/, "/rpc/cancel");
  return postHostJson(cancelUrl, { opId, reason })
    .then(() => undefined)
    .catch(() => undefined);
}

async function invokeHostOpStatus(
  opId: string,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  if (!CALLBACK_URL || !CALLBACK_SECRET) {
    return {
      ok: false,
      errorCode: "CLIENT_DISCONNECTED",
      errorMessage: "MCP bridge missing callback configuration",
      opId,
    };
  }
  const statusUrl = CALLBACK_URL.replace(/\/rpc$/, "/rpc/op-status");
  const resp = await postHostJson(statusUrl, { opId }, signal);
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    return {
      ok: false,
      errorCode: resp.status === 403 ? "LEASE_STALE" : "INTERNAL_ERROR",
      errorMessage: `Host op-status HTTP ${resp.status}: ${text || resp.statusText}`,
      opId,
    };
  }
  return (await resp.json()) as Record<string, unknown>;
}

async function invokeHostMcpTasks(
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (!CALLBACK_URL || !CALLBACK_SECRET) {
    return {
      ok: false,
      errorCode: "CLIENT_DISCONNECTED",
      errorMessage: "MCP bridge missing callback configuration",
    };
  }
  const tasksUrl = CALLBACK_URL.replace(/\/rpc$/, "/rpc/mcp-tasks");
  try {
    const resp = await postHostJson(tasksUrl, payload, signal);
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      return {
        ok: false,
        errorCode: resp.status === 403 ? "LEASE_STALE" : "INTERNAL_ERROR",
        errorMessage: `Host mcp-tasks HTTP ${resp.status}: ${text || resp.statusText}`,
      };
    }
    return (await resp.json()) as Record<string, unknown>;
  } catch (err: unknown) {
    return {
      ok: false,
      errorCode: "CLIENT_DISCONNECTED",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

async function invokeHostCallback(
  tool: WorkspaceToolName,
  args: Record<string, unknown>,
  opId: string,
  meta: {
    nativeThreadId?: string;
    silentIfApprovalRequired?: boolean;
    requireSilentTaskTracking?: boolean;
    mcpTaskMeta?: {
      commandSummary: string;
      maxOutputBytes: number;
      ttlMs: number;
      createdAtMs: number;
    };
  },
  signal: AbortSignal,
): Promise<WorkspaceRpcResponse> {
  if (!CALLBACK_URL || !CALLBACK_SECRET) {
    return {
      type: "ws.rpc.res",
      rpcId: opId,
      opId,
      ok: false,
      errorCode: "CLIENT_DISCONNECTED",
      errorMessage: "MCP bridge missing callback configuration",
    };
  }
  const resp = await postHostJson(
    CALLBACK_URL,
    {
      tool,
      args,
      opId,
      ...(meta.nativeThreadId ? { nativeThreadId: meta.nativeThreadId } : {}),
      ...(meta.silentIfApprovalRequired ? { silentIfApprovalRequired: true } : {}),
      ...(meta.requireSilentTaskTracking ? { requireSilentTaskTracking: true } : {}),
      ...(meta.mcpTaskMeta ? { mcpTaskMeta: meta.mcpTaskMeta } : {}),
    },
    signal,
  );
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    // P1-02: Preserve Host 403 LEASE_STALE instead of rewriting it into transient CLIENT_DISCONNECTED!
    return {
      type: "ws.rpc.res",
      rpcId: opId,
      opId,
      ok: false,
      errorCode: resp.status === 403 ? "LEASE_STALE" : "CLIENT_DISCONNECTED",
      errorMessage: `Host bridge HTTP ${resp.status}: ${text || resp.statusText}`,
    };
  }
  return (await resp.json()) as WorkspaceRpcResponse;
}

/** P1-04: File-mutating tools whose outcome is unconfirmed if cancelled/timed out in flight */
const SIDE_EFFECT_FILE_TOOLS = new Set<WorkspaceToolName>([
  "workspace_write_file",
  "workspace_edit_file",
  "workspace_move",
  "workspace_delete",
  "workspace_mkdir",
]);

const taskManager = new McpTaskManager({
  leaseId: LEASE_ID,
  invokeRpc: (tool, args, opId, meta, signal) => invokeHostCallback(tool, args, opId, meta, signal),
  lookupOpStatus: (opId, signal) => invokeHostOpStatus(opId, signal),
  notifyCancelOp: (opId, reason) => {
    trackCancelNotification(notifyHostCancel(opId, reason));
  },
  ...(CALLBACK_URL && CALLBACK_SECRET
    ? {
        leaseTaskStore: {
          register: async (input) => {
            const res = await invokeHostMcpTasks({ action: "register", ...input });
            if (res.ok === true && res.task && typeof res.task === "object") {
              return { ok: true, task: res.task as LeaseMcpTaskRecordLike };
            }
            return {
              ok: false,
              ...(typeof res.errorCode === "string" ? { errorCode: res.errorCode } : {}),
              ...(typeof res.errorMessage === "string" ? { errorMessage: res.errorMessage } : {}),
              task: (res.task as LeaseMcpTaskRecordLike | null | undefined) ?? null,
            };
          },
          update: async (taskId, patch) => {
            const res = await invokeHostMcpTasks({ action: "update", taskId, patch });
            if (res.ok === true && res.task && typeof res.task === "object") {
              return { ok: true, task: res.task as LeaseMcpTaskRecordLike };
            }
            return {
              ok: false,
              ...(typeof res.errorCode === "string" ? { errorCode: res.errorCode } : {}),
              ...(typeof res.errorMessage === "string" ? { errorMessage: res.errorMessage } : {}),
              task: (res.task as LeaseMcpTaskRecordLike | null | undefined) ?? null,
            };
          },
          cancel: async (taskId, signal) => {
            const res = await invokeHostMcpTasks({ action: "cancel", taskId }, signal);
            if (res.ok === true && res.task && typeof res.task === "object") {
              return { ok: true, task: res.task as LeaseMcpTaskRecordLike };
            }
            return {
              ok: false,
              ...(typeof res.errorCode === "string" ? { errorCode: res.errorCode } : {}),
              ...(typeof res.errorMessage === "string" ? { errorMessage: res.errorMessage } : {}),
              task: (res.task as LeaseMcpTaskRecordLike | null | undefined) ?? null,
            };
          },
          get: async (taskId, signal) => {
            const res = await invokeHostMcpTasks({ action: "get", taskId }, signal);
            if (signal?.aborted) return null;
            if (res.ok !== true) {
              const errMsg =
                typeof res.errorMessage === "string" && res.errorMessage
                  ? res.errorMessage
                  : "Host lease task store unavailable";
              throw new McpTaskProtocolError(-32603, errMsg);
            }
            return (res.task as LeaseMcpTaskRecordLike | null | undefined) ?? null;
          },
          list: async (signal) => {
            const res = await invokeHostMcpTasks({ action: "list" }, signal);
            if (signal?.aborted) return [];
            if (res.ok !== true) {
              const errMsg =
                typeof res.errorMessage === "string" && res.errorMessage
                  ? res.errorMessage
                  : "Host lease task store unavailable";
              throw new McpTaskProtocolError(-32603, errMsg);
            }
            return Array.isArray(res.tasks) ? (res.tasks as LeaseMcpTaskSummaryLike[]) : [];
          },
        },
      }
    : {}),
  formatToolResponse: (res, maxOutputBytes) =>
    formatToolResponse("workspace_exec", res, { action: "tail", maxOutputBytes }),
  emitStatusNotification: (task) => {
    sendJson({
      jsonrpc: "2.0",
      method: "notifications/tasks/status",
      params: task,
    });
  },
});

async function handleRequest(req: Record<string, unknown>): Promise<void> {
  const id = req.id;
  const method = String(req.method ?? "");
  const params = (req.params ?? {}) as Record<string, unknown>;

  if (method === "notifications/initialized") {
    return;
  }

  if (method === "notifications/cancelled") {
    const cancelKey = rpcIdKey(params.requestId);
    const entry = inFlightRequests.get(cancelKey);
    if (entry) {
      entry.ctrl.abort(new Error("Cancelled by upstream MCP client"));
      inFlightRequests.delete(cancelKey);
      if (!entry.readOnlyStatusQuery) {
        trackCancelNotification(notifyHostCancel(entry.opId, "Cancelled by upstream MCP client"));
      }
    }
    return;
  }

  // P2-R2-02 + P2-R3-01: Per-request protocol version check BEFORE server/discover or any other method,
  // returning standard MCP 2026-07-28 `-32022` error data (`{ requested, supported }`)!
  const protoResolution = resolveRequestProtocolVersion(params);
  if (!protoResolution.ok) {
    if (id !== undefined && id !== null) {
      sendJson({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32022,
          message: `Unsupported MCP protocol version: ${protoResolution.requested}`,
          data: {
            requested: protoResolution.requested,
            supported: [...SUPPORTED_PROTOCOL_VERSIONS],
          },
        },
      });
    }
    return;
  }

  // P0-01 + P2-R2-01: Claude Code 2.1.323+ v2 MCP client runtime discovery (2026-07-28 + caching + standard serverInfo)!
  if (method === "server/discover") {
    negotiatedProtocolVersion = "2026-07-28";
    sendJson({
      jsonrpc: "2.0",
      id,
      result: {
        resultType: "complete",
        ttlMs: 0,
        cacheScope: "private",
        supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
        capabilities: {
          tools: {},
          extensions: {
            "io.modelcontextprotocol/tasks": {},
          },
        },
        _meta: {
          "io.modelcontextprotocol/serverInfo": { name: "t3-remote-workspace", version: "0.3.0" },
        },
      },
    });
    return;
  }

  if (method === "initialize") {
    const requested =
      typeof params.protocolVersion === "string" ? params.protocolVersion.trim() : "";
    // P2-01: Strictly negotiate against SUPPORTED_PROTOCOL_VERSIONS (never blindly echo unknown revisions).
    const matched = SUPPORTED_PROTOCOL_VERSIONS.find((v) => v === requested);
    negotiatedProtocolVersion = matched ?? "2025-11-25";
    const capabilities: Record<string, unknown> = { tools: {} };
    if (negotiatedProtocolVersion === "2026-07-28") {
      capabilities.extensions = { "io.modelcontextprotocol/tasks": {} };
    } else if (negotiatedProtocolVersion === "2025-11-25") {
      capabilities.tasks = {
        list: {},
        cancel: {},
        requests: {
          tools: { call: {} },
        },
      };
    }
    sendJson({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: negotiatedProtocolVersion,
        capabilities,
        serverInfo: { name: "t3-remote-workspace", version: "0.3.0" },
      },
    });
    return;
  }

  const reqProtocolVersion = protoResolution.version;
  const isV2026 = reqProtocolVersion === "2026-07-28";

  if (method === "ping") {
    sendJson({ jsonrpc: "2.0", id, result: isV2026 ? { resultType: "complete" } : {} });
    return;
  }

  if (method === "tools/list") {
    let tools = TOOLS;
    if (CALLBACK_URL && CALLBACK_SECRET) {
      const reqKey = rpcIdKey(id);
      const ctrl = new AbortController();
      inFlightRequests.set(reqKey, { ctrl, opId: reqKey, readOnlyStatusQuery: true });
      try {
        const caps = await invokeHostMcpTasks({ action: "capabilities" }, ctrl.signal);
        if (ctrl.signal.aborted) return;
        if (caps.ok === false) {
          const coldStart = caps.errorCode === "LEASE_STALE" && !leaseRegisteredOnce;
          const offline = caps.errorCode === "CLIENT_DISCONNECTED";
          if (leaseSupportsTaskQueryWait === undefined || (!coldStart && !offline)) {
            sendJson({ jsonrpc: "2.0", id, error: { code: -32603, message: caps.errorMessage } });
            return;
          }
        } else if (leaseSupportsTaskQueryWait === undefined) {
          if (typeof caps.supportsTaskQueryWait !== "boolean") {
            sendJson({
              jsonrpc: "2.0",
              id,
              error: { code: -32603, message: "Missing lease task capability snapshot" },
            });
            return;
          }
          leaseSupportsTaskQueryWait = caps.supportsTaskQueryWait;
        }
        if (leaseSupportsTaskQueryWait) {
          tools = TOOLS.map((tool) =>
            tool.name === "workspace_task_query"
              ? {
                  ...tool,
                  description: `Read-only workspace_exec tasks. Use status with waitMs up to ${MAX_TASK_WAIT_MS} for completion, or output/tail with offsetBytes=nextOffsetBytes for new logs. Without waitMs, return immediately.`,
                  inputSchema: taskSchema(false, true),
                }
              : tool,
          );
        }
      } finally {
        if (inFlightRequests.get(reqKey)?.ctrl === ctrl) inFlightRequests.delete(reqKey);
      }
    }
    const includeExecution =
      reqProtocolVersion === "2025-11-25" || reqProtocolVersion === "2026-07-28";
    const listedTools = includeExecution
      ? tools
      : tools.map(({ execution: _exec, ...rest }) => rest);
    sendJson({
      jsonrpc: "2.0",
      id,
      result: isV2026
        ? {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "private",
            tools: listedTools,
          }
        : { tools: listedTools },
    });
    return;
  }

  if (method === "tasks/list") {
    // P2-02 + P2-R2-03: Reject ANY supplied cursor (including empty string "" or null) when pagination is unused.
    if (params.cursor !== undefined) {
      sendJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Invalid tasks/list cursor" },
      });
      return;
    }
    // P2-R3-02: Track async tasks/list in inFlightRequests so notifications/cancelled suppresses late response!
    const reqKey = id !== undefined && id !== null ? rpcIdKey(id) : `task_list_${++localCallSeq}`;
    const ctrl = new AbortController();
    inFlightRequests.set(reqKey, { ctrl, opId: reqKey, readOnlyStatusQuery: true });
    try {
      const listRes = await taskManager.listTasksAsync(ctrl.signal);
      if (ctrl.signal.aborted) return;
      sendJson({
        jsonrpc: "2.0",
        id,
        result: isV2026 ? { resultType: "complete", ...listRes } : listRes,
      });
    } catch (err: unknown) {
      if (ctrl.signal.aborted) return;
      const code = err instanceof McpTaskProtocolError ? err.code : -32603;
      sendJson({
        jsonrpc: "2.0",
        id,
        error: { code, message: err instanceof Error ? err.message : String(err) },
      });
    } finally {
      inFlightRequests.delete(reqKey);
    }
    return;
  }

  if (method === "tasks/get") {
    const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
    if (!taskId) {
      sendJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "tasks/get requires taskId" },
      });
      return;
    }
    const reqKey = id !== undefined && id !== null ? rpcIdKey(id) : `task_get_${++localCallSeq}`;
    const ctrl = new AbortController();
    inFlightRequests.set(reqKey, { ctrl, opId: taskId, readOnlyStatusQuery: true });
    try {
      const found = await taskManager.getTask(taskId, ctrl.signal);
      if (ctrl.signal.aborted) return;
      if (!found) {
        sendJson({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown taskId: ${taskId}` },
        });
        return;
      }
      sendJson({ jsonrpc: "2.0", id, result: isV2026 ? found.v2026 : found.snapshot });
    } catch (err: unknown) {
      if (ctrl.signal.aborted) return;
      const code = err instanceof McpTaskProtocolError ? err.code : -32603;
      sendJson({
        jsonrpc: "2.0",
        id,
        error: { code, message: err instanceof Error ? err.message : String(err) },
      });
    } finally {
      inFlightRequests.delete(reqKey);
    }
    return;
  }

  if (method === "tasks/result") {
    const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
    if (!taskId) {
      sendJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "tasks/result requires taskId" },
      });
      return;
    }
    const reqKey = id !== undefined && id !== null ? rpcIdKey(id) : `task_result_${++localCallSeq}`;
    const ctrl = new AbortController();
    inFlightRequests.set(reqKey, { ctrl, opId: taskId, readOnlyStatusQuery: true });
    try {
      const res = await taskManager.getTaskResult(taskId, ctrl.signal);
      if (ctrl.signal.aborted) {
        // P2-02: Per MCP cancellation spec, omit response when cancelled via notifications/cancelled!
        return;
      }
      if (!res) {
        sendJson({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown taskId: ${taskId}` },
        });
        return;
      }
      sendJson({ jsonrpc: "2.0", id, result: isV2026 ? { resultType: "complete", ...res } : res });
    } catch (err: unknown) {
      if (ctrl.signal.aborted) {
        return;
      }
      const code = err instanceof McpTaskProtocolError ? err.code : -32603;
      sendJson({
        jsonrpc: "2.0",
        id,
        error: {
          code,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    } finally {
      inFlightRequests.delete(reqKey);
    }
    return;
  }

  if (method === "tasks/cancel") {
    const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
    if (!taskId) {
      sendJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "tasks/cancel requires taskId" },
      });
      return;
    }
    const reqKey = id !== undefined && id !== null ? rpcIdKey(id) : `task_cancel_${++localCallSeq}`;
    const ctrl = new AbortController();
    inFlightRequests.set(reqKey, { ctrl, opId: taskId, readOnlyStatusQuery: true });
    try {
      const snap = await taskManager.cancelTask(taskId, ctrl.signal);
      if (ctrl.signal.aborted) return;
      if (!snap) {
        sendJson({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown taskId: ${taskId}` },
        });
        return;
      }
      // P2-R2-03: 2026-07-28 cooperative cancellation returns an empty acknowledgement (`{ resultType: "complete" }`),
      // whereas 2025-11-25 returns the full task snapshot!
      sendJson({
        jsonrpc: "2.0",
        id,
        result: isV2026 ? { resultType: "complete" } : snap,
      });
    } catch (err: unknown) {
      if (ctrl.signal.aborted) return;
      const code = err instanceof McpTaskProtocolError ? err.code : -32603;
      sendJson({
        jsonrpc: "2.0",
        id,
        error: { code, message: err instanceof Error ? err.message : String(err) },
      });
    } finally {
      inFlightRequests.delete(reqKey);
    }
    return;
  }

  if (method === "tools/call") {
    const requestedName = String(params.name ?? "");
    let args = (params.arguments ?? {}) as Record<string, unknown>;
    const toolDef = TOOLS.find((tool) => tool.name === requestedName);
    if (!toolDef) {
      sendJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown workspace tool: ${requestedName}` },
      });
      return;
    }

    const name = toolDef.name;
    const v2025TaskMeta =
      params.task && typeof params.task === "object" && !Array.isArray(params.task)
        ? (params.task as Record<string, unknown>)
        : undefined;
    const v2026TasksCapable = hasV2026TasksExtension(params);
    if (
      v2025TaskMeta !== undefined &&
      toolDef.execution?.taskSupport !== "optional" &&
      toolDef.execution?.taskSupport !== "required"
    ) {
      // P2-02: Per MCP 2025-11-25 Tasks spec, return -32601 when tool does not support task augmentation.
      sendJson({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `Tool "${name}" does not support task-augmented execution`,
        },
      });
      return;
    }

    if (name === "workspace_task_query") {
      const action = typeof args.action === "string" ? args.action : "";
      if (!READ_ONLY_TASK_ACTIONS.has(action)) {
        sendJson({
          jsonrpc: "2.0",
          id,
          result: {
            ...(isV2026 ? { resultType: "complete" } : {}),
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  errorCode: "PATH_INVALID",
                  errorMessage: "workspace_task_query is read-only (list, status, output, tail).",
                }),
              },
            ],
          },
        });
        return;
      }
    }

    if (
      (name === "workspace_task_query" || name === "workspace_task_control") &&
      args.waitMs !== undefined
    ) {
      const waitMs =
        name === "workspace_task_query" ? taskQueryWaitMs(args.action, args.waitMs) : 0;
      args = { ...args };
      if (waitMs) args.waitMs = waitMs;
      else delete args.waitMs;
    }

    if (name === "workspace_op_status") {
      const targetOpId = typeof args.opId === "string" ? args.opId.trim() : "";
      if (!targetOpId) {
        sendJson({
          jsonrpc: "2.0",
          id,
          result: {
            ...(isV2026 ? { resultType: "complete" } : {}),
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  errorCode: "PATH_INVALID",
                  errorMessage: "workspace_op_status requires a non-empty string opId",
                }),
              },
            ],
          },
        });
        return;
      }
      const reqKey = id !== undefined && id !== null ? rpcIdKey(id) : `status_${++localCallSeq}`;
      const ctrl = new AbortController();
      inFlightRequests.set(reqKey, { ctrl, opId: targetOpId, readOnlyStatusQuery: true });
      try {
        const statusRes = await invokeHostOpStatus(targetOpId, ctrl.signal);
        if (ctrl.signal.aborted) return;
        sendJson({
          jsonrpc: "2.0",
          id,
          result: {
            ...(isV2026 ? { resultType: "complete" } : {}),
            ...formatOperationStatus(statusRes),
          },
        });
      } catch (err: unknown) {
        if (ctrl.signal.aborted) return;
        sendJson({
          jsonrpc: "2.0",
          id,
          result: {
            ...(isV2026 ? { resultType: "complete" } : {}),
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  errorCode: "CLIENT_DISCONNECTED",
                  errorMessage: err instanceof Error ? err.message : String(err),
                  opId: targetOpId,
                }),
              },
            ],
          },
        });
      } finally {
        inFlightRequests.delete(reqKey);
      }
      return;
    }

    // Extract Codex 0.179.0 `_meta` attribution (threadId, itemId, sessionId)
    const metaObj = (params._meta ?? {}) as Record<string, unknown>;
    const nativeThreadId =
      typeof metaObj.threadId === "string"
        ? metaObj.threadId
        : typeof metaObj["openai/threadId"] === "string"
          ? metaObj["openai/threadId"]
          : undefined;
    const nativeItemId =
      typeof metaObj.itemId === "string"
        ? metaObj.itemId
        : typeof metaObj["openai/itemId"] === "string"
          ? metaObj["openai/itemId"]
          : undefined;
    const explicitCallId =
      typeof metaObj.callId === "string"
        ? metaObj.callId
        : typeof metaObj.toolCallId === "string"
          ? metaObj.toolCallId
          : typeof metaObj["openai/callId"] === "string"
            ? metaObj["openai/callId"]
            : undefined;

    // P0 fix: Combine nativeThreadId + explicitCallId/nativeItemId + BRIDGE_INSTANCE_ID + JSON-RPC id + monotonic seq
    // so parallel/batch tool calls sharing the same parent itemId (or sibling subagent bridges with overlapping JSON-RPC ids)
    // NEVER collide with IDEMPOTENCY_MISMATCH!
    const threadTag = (nativeThreadId ?? "main").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 36);
    const callSeq = ++localCallSeq;
    const reqTag =
      id !== undefined && id !== null
        ? `r${String(id)
            .replace(/[^a-zA-Z0-9_-]/g, "_")
            .slice(0, 32)}`
        : `s${callSeq}`;
    const opId = explicitCallId
      ? `op_${LEASE_ID}_${threadTag}_${explicitCallId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)}_${BRIDGE_INSTANCE_ID}_${reqTag}`
      : nativeItemId
        ? `op_${LEASE_ID}_${threadTag}_${nativeItemId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)}_${BRIDGE_INSTANCE_ID}_${reqTag}_${callSeq}`
        : `op_${LEASE_ID}_${threadTag}_${BRIDGE_INSTANCE_ID}_${reqTag}_${callSeq}`;

    const reqKey = id !== undefined && id !== null ? rpcIdKey(id) : opId;
    const ctrl = new AbortController();
    const routedTool: WorkspaceToolName =
      name === "workspace_task_query" ? "workspace_task_control" : name;
    // P2-03: workspace_task_query dispatches a real Host RPC, so cancel its own RPC opId on cancel/EOF!
    inFlightRequests.set(reqKey, { ctrl, opId });
    const useV2026TaskMode =
      routedTool === "workspace_exec" &&
      v2025TaskMeta === undefined &&
      v2026TasksCapable &&
      args.background === true;
    const useV2025TaskMode = routedTool === "workspace_exec" && v2025TaskMeta !== undefined;
    try {
      if (useV2026TaskMode || useV2025TaskMode) {
        const snap = await taskManager.createExecTask({
          args,
          opId,
          ...(nativeThreadId ? { nativeThreadId } : {}),
          ...(v2025TaskMeta ? { taskMeta: v2025TaskMeta } : {}),
          emitNotifications: useV2025TaskMode,
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted) return;
        sendJson({
          jsonrpc: "2.0",
          id,
          result: useV2026TaskMode ? formatV2026TaskHandle(snap) : { task: snap },
        });
        return;
      }
      const rpcRes = await invokeHostCallback(
        routedTool,
        args,
        opId,
        nativeThreadId ? { nativeThreadId } : {},
        ctrl.signal,
      );
      if (ctrl.signal.aborted && !SIDE_EFFECT_FILE_TOOLS.has(routedTool)) {
        // P2-R2-03: Per MCP stdio cancellation spec, suppress late response for cancelled requests.
        return;
      }
      const formatted = formatToolResponse(toolDef.name, rpcRes, args);
      sendJson({
        jsonrpc: "2.0",
        id,
        result: isV2026 ? { resultType: "complete", ...formatted } : formatted,
      });
    } catch (err: unknown) {
      if (ctrl.signal.aborted && (useV2026TaskMode || useV2025TaskMode)) {
        return;
      }
      if (useV2026TaskMode || useV2025TaskMode) {
        const code = err instanceof McpTaskProtocolError ? err.code : -32603;
        sendJson({
          jsonrpc: "2.0",
          id,
          error: {
            code,
            message: err instanceof Error ? err.message : String(err),
          },
        });
        return;
      }
      const cancelled = ctrl.signal.aborted;
      const isSideEffectFileOp = SIDE_EFFECT_FILE_TOOLS.has(routedTool);
      if (cancelled && !isSideEffectFileOp) {
        // P2-R2-03: Suppress late error response for cancelled non-file-mutating requests (e.g. workspace_task_query).
        return;
      }
      const failure = formatToolResponse(toolDef.name, {
        type: "ws.rpc.res",
        rpcId: opId,
        opId,
        ok: false,
        errorCode: cancelled ? "EXEC_CANCELLED" : "CLIENT_DISCONNECTED",
        errorMessage: err instanceof Error ? err.message : String(err),
        ...(isSideEffectFileOp ? { outcomeUnconfirmed: true } : {}),
      });
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          ...(isV2026 ? { resultType: "complete" } : {}),
          ...failure,
        },
      });
    } finally {
      inFlightRequests.delete(reqKey);
    }
    return;
  }

  if (id !== undefined && id !== null) {
    sendJson({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported MCP method: ${method}` },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }
  void handleRequest(parsed);
});

rl.on("close", () => {
  taskManager.close();
  for (const entry of inFlightRequests.values()) {
    entry.ctrl.abort(new Error("MCP stdin closed"));
    if (!entry.readOnlyStatusQuery) {
      trackCancelNotification(notifyHostCancel(entry.opId, "MCP stdin closed"));
    }
  }
  inFlightRequests.clear();
  // Drain ALL cancel notifications (both earlier notifications/cancelled AND EOF cancels) before exit! (Fixes P0-R4!)
  void Promise.allSettled([
    writeChain,
    Promise.race([
      Promise.allSettled([...pendingCancelNotifications]),
      new Promise<void>((r) => setTimeout(r, 1500)),
    ]),
  ]).finally(() => process.exit(0));
});
