import * as crypto from "node:crypto";
import * as readline from "node:readline";
import type { WorkspaceRpcResponse, WorkspaceToolName } from "../protocol/types.ts";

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
/** Per-process random tag so sibling/restarted MCP bridge instances never collide on JSON-RPC ids */
const BRIDGE_INSTANCE_ID = crypto.randomBytes(4).toString("hex");
let localCallSeq = 0;

interface McpToolDef {
  name: WorkspaceToolName;
  description: string;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint?: boolean;
  };
  inputSchema: Record<string, unknown>;
}

const TOOLS: ReadonlyArray<McpToolDef> = [
  {
    name: "workspace_info",
    description: `Inspect the user's machine environment (OS: ${CLIENT_PLATFORM}, default shell: ${CLIENT_SHELL}, current project directory, runtimeMode, filesystemScope, available tools like git/python/rg).`,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "workspace_list_dir",
    description:
      "List files and subdirectories on the user's machine. Accepts relative paths from the current project ('.', 'src') or native absolute paths (e.g. 'C:\\\\Users', 'D:\\\\data'). Skips .git/node_modules unless includeIgnored=true.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        maxEntries: { type: "integer" },
        includeIgnored: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "workspace_stat",
    description: "Check existence, kind (file/dir/symlink), size, mtime, and version of a relative or absolute path.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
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
      "Safely delete a file or directory by moving it to the machine's local recycle folder (recoverable; never permanently destroys files).",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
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
      "Read a text file (relative or absolute path) with line numbers, EOL info (lf/crlf/mixed), and version token. Defaults to strict UTF-8; pass encoding='gb18030' or 'utf-16le' for non-UTF-8 Windows files.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "integer" },
        endLine: { type: "integer" },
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
    description:
      "Create or overwrite a UTF-8 text file atomically on the bound client workspace. Preserves EOL/BOM when overwriting; pass expectedVersion ('NONE' for exclusive create, or version from workspace_read_file) to prevent concurrent overwrite.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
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
    description:
      "Exact text replacement on the bound client workspace (bandwidth-efficient). Matches across CRLF/LF transparently while keeping every untouched line's original EOL and BOM intact.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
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
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_glob",
    description: "Find files matching a glob pattern directly on the client machine without transferring contents.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        maxResults: { type: "integer" },
        includeIgnored: { type: "boolean" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_grep",
    description:
      "Search text in a directory OR a single file directly on the client machine and return only matching lines.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
        caseInsensitive: { type: "boolean" },
        fixedString: { type: "boolean" },
        maxResults: { type: "integer" },
        includeIgnored: { type: "boolean" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace_exec",
    description: `Run a command directly on the client machine (${CLIENT_PLATFORM}, default shell: ${CLIENT_SHELL}). Supports shell commands OR direct argv array (e.g. ["python", "train.py"]) to avoid quoting issues, plus background=true for long jobs.`,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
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
    name: "workspace_task_control",
    description:
      "List, check status, read sliced log output ('output' from offset or 'tail' for latest bytes), or kill tasks started by workspace_exec.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "status", "output", "tail", "kill"] },
        taskId: { type: "string" },
        offsetBytes: { type: "integer" },
        maxBytes: { type: "integer" },
      },
      required: ["action"],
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

const inFlightRequests = new Map<string, { ctrl: AbortController; opId: string }>();
const pendingCancelNotifications = new Set<Promise<void>>();

function trackCancelNotification(p: Promise<void>): void {
  pendingCancelNotifications.add(p);
  void p.finally(() => {
    pendingCancelNotifications.delete(p);
  });
}

function notifyHostCancel(opId: string, reason: string): Promise<void> {
  if (!CALLBACK_URL || !CALLBACK_SECRET) return Promise.resolve();
  const cancelUrl = CALLBACK_URL.replace(/\/rpc$/, "/rpc/cancel");
  return fetch(cancelUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-t3rw-secret": CALLBACK_SECRET,
      "x-t3rw-lease": LEASE_ID,
    },
    body: JSON.stringify({ opId, reason }),
  })
    .then(() => undefined)
    .catch(() => undefined);
}

async function invokeHostCallback(
  tool: WorkspaceToolName,
  args: Record<string, unknown>,
  opId: string,
  meta: { nativeThreadId?: string },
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
  const resp = await fetch(CALLBACK_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-t3rw-secret": CALLBACK_SECRET,
      "x-t3rw-lease": LEASE_ID,
    },
    body: JSON.stringify({
      tool,
      args,
      opId,
      ...(meta.nativeThreadId ? { nativeThreadId: meta.nativeThreadId } : {}),
    }),
    signal,
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    return {
      type: "ws.rpc.res",
      rpcId: opId,
      opId,
      ok: false,
      errorCode: "CLIENT_DISCONNECTED",
      errorMessage: `Host bridge HTTP ${resp.status}: ${text || resp.statusText}`,
    };
  }
  return (await resp.json()) as WorkspaceRpcResponse;
}

function formatToolResponse(res: WorkspaceRpcResponse): {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
} {
  if (!res.ok) {
    const payload = {
      errorCode: res.errorCode ?? "INTERNAL_ERROR",
      errorMessage: res.errorMessage ?? "Workspace tool failed",
      ...(res.conflict ? { conflict: res.conflict } : {}),
    };
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    };
  }
  const content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  > = [];
  if (res.imageContent) {
    content.push({
      type: "image",
      data: res.imageContent.base64Data,
      mimeType: res.imageContent.mimeType,
    });
  }
  let text: string;
  if (typeof res.result === "string") {
    text = res.result;
  } else if (
    res.result &&
    typeof res.result === "object" &&
    !Array.isArray(res.result) &&
    "content" in res.result &&
    "version" in res.result &&
    typeof (res.result as { content?: unknown }).content === "string"
  ) {
    // Raw unescaped output for workspace_read_file (saves tokens & prevents edit_file escape mistakes)
    const r = res.result as Record<string, unknown>;
    const meta = { ...r };
    delete meta.content;
    text = `${JSON.stringify(meta)}\n---\n${String(r.content)}`;
  } else if (
    res.result &&
    typeof res.result === "object" &&
    !Array.isArray(res.result) &&
    "output" in res.result &&
    "taskId" in res.result &&
    typeof (res.result as { output?: unknown }).output === "string"
  ) {
    // Raw unescaped output for workspace_exec
    const r = res.result as Record<string, unknown>;
    const meta = { ...r };
    delete meta.output;
    text = `${JSON.stringify(meta)}\n---\n${String(r.output)}`;
  } else {
    text = JSON.stringify(res.result ?? {}, null, 2);
  }
  content.push({ type: "text", text });
  return { content };
}

async function handleRequest(req: Record<string, unknown>): Promise<void> {
  const id = req.id;
  const method = String(req.method ?? "");
  const params = (req.params ?? {}) as Record<string, unknown>;

  if (method === "initialize") {
    sendJson({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "t3-remote-workspace", version: "0.2.0" },
      },
    });
    return;
  }

  if (method === "notifications/initialized") {
    return;
  }

  if (method === "notifications/cancelled") {
    const cancelId = String(params.requestId ?? "");
    const entry = inFlightRequests.get(cancelId);
    if (entry) {
      entry.ctrl.abort(new Error("Cancelled by upstream MCP client"));
      inFlightRequests.delete(cancelId);
      trackCancelNotification(notifyHostCancel(entry.opId, "Cancelled by upstream MCP client"));
    }
    return;
  }

  if (method === "ping") {
    sendJson({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    sendJson({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    const name = String(params.name ?? "") as WorkspaceToolName;
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    if (!TOOLS.some((t) => t.name === name)) {
      sendJson({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown workspace tool: ${name}` },
      });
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
        ? `r${String(id).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32)}`
        : `s${callSeq}`;
    const opId = explicitCallId
      ? `op_${LEASE_ID}_${threadTag}_${explicitCallId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)}_${BRIDGE_INSTANCE_ID}_${reqTag}`
      : nativeItemId
        ? `op_${LEASE_ID}_${threadTag}_${nativeItemId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)}_${BRIDGE_INSTANCE_ID}_${reqTag}_${callSeq}`
        : `op_${LEASE_ID}_${threadTag}_${BRIDGE_INSTANCE_ID}_${reqTag}_${callSeq}`;

    const reqKey = String(id ?? opId);
    const ctrl = new AbortController();
    inFlightRequests.set(reqKey, { ctrl, opId });
    try {
      const rpcRes = await invokeHostCallback(name, args, opId, { nativeThreadId }, ctrl.signal);
      sendJson({ jsonrpc: "2.0", id, result: formatToolResponse(rpcRes) });
    } catch (err: unknown) {
      const cancelled = ctrl.signal.aborted;
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                errorCode: cancelled ? "EXEC_CANCELLED" : "CLIENT_DISCONNECTED",
                errorMessage: err instanceof Error ? err.message : String(err),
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
  for (const entry of inFlightRequests.values()) {
    entry.ctrl.abort(new Error("MCP stdin closed"));
    trackCancelNotification(notifyHostCancel(entry.opId, "MCP stdin closed"));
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
