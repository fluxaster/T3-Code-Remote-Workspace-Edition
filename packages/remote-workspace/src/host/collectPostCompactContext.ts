import { randomBytes } from "node:crypto";
import type { WireMessage, WorkspaceRpcRequest, WorkspaceRpcResponse } from "../protocol/types.ts";
import { isActiveTaskStatus } from "../shared/taskStatus.ts";
import type { ActiveLease, ClientConnection } from "./serverTypes.ts";
import {
  formatPostCompactRehydrateContext,
  isSafeAutoRehydrateReadPath,
  MAX_REHYDRATE_ATTEMPTS,
  MAX_REHYDRATE_BYTES_PER_FILE,
  MAX_REHYDRATE_INJECT_FILES,
  MAX_REHYDRATE_LINES_PER_FILE,
  MAX_REHYDRATE_TOTAL_CHARS,
  POST_COMPACT_REHYDRATE_BUDGET_MS,
  type RecentWorkspaceFileEntry,
  type RehydratedBackgroundTask,
  type RehydratedFileSnippet,
} from "./postCompactRehydrate.ts";

interface WorkspaceTransport {
  getBoundConnection(lease: ActiveLease): ClientConnection | null;
  send(conn: ClientConnection, message: WireMessage): boolean;
}

type Read = Pick<WorkspaceRpcRequest, "args" | "silentIfApprovalRequired"> & {
  tool: "workspace_read_file" | "workspace_task_control";
};

function backgroundTasks(response: WorkspaceRpcResponse, leaseId: string, includeRecent: boolean) {
  const rows = (response.result as { tasks?: unknown } | undefined)?.tasks;
  const tasks: RehydratedBackgroundTask[] = [];
  if (!response.ok || !Array.isArray(rows)) return tasks;
  const now = Date.now();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const task = row as Record<string, unknown>;
    const { taskId, command, status, startedAtMs, finishedAtMs, exitCode } = task;
    if (
      task.background !== true ||
      task.leaseId !== leaseId ||
      typeof taskId !== "string" ||
      !taskId ||
      typeof status !== "string" ||
      typeof command !== "string" ||
      !command
    )
      continue;
    const recent =
      includeRecent && typeof finishedAtMs === "number" && now - finishedAtMs <= 5 * 60_000;
    if (!isActiveTaskStatus(status) && !recent) continue;
    const end = typeof finishedAtMs === "number" ? finishedAtMs : now;
    const duration = typeof startedAtMs === "number" ? end - startedAtMs : task.durationMs;
    tasks.push({
      taskId,
      command,
      status,
      ...(typeof duration === "number" ? { elapsedSec: duration / 1000 } : {}),
      ...(typeof startedAtMs === "number" ? { startedAtMs } : {}),
      ...(typeof finishedAtMs === "number" ? { finishedAtMs } : {}),
      ...(typeof exitCode === "number" || exitCode === null ? { exitCode } : {}),
    });
  }
  return tasks;
}

/** Snapshot one binding. These silent reverse RPCs bypass user-tool accounting
 * and never record themselves as new touches in the file tracker. */
export async function collectPostCompactContext(
  host: WorkspaceTransport,
  lease: ActiveLease,
  signal: AbortSignal,
): Promise<{ context: string; isCurrent: () => boolean } | undefined> {
  const connection = host.getBoundConnection(lease);
  if (!connection) return;
  const { leaseGeneration, boundConnectionId, threadId, workspaceId, leaseId } = lease;
  const isCurrent = () =>
    !signal.aborted &&
    !lease.destroyed &&
    lease.leaseGeneration === leaseGeneration &&
    lease.boundConnectionId === boundConnectionId &&
    host.getBoundConnection(lease) === connection;
  if (!isCurrent()) return;
  const deadline = Date.now() + POST_COMPACT_REHYDRATE_BUDGET_MS;
  const runtimeMode = lease.runtimeMode ?? "approval-required";
  const silentFiles = connection.capabilities.supportsSilentRehydrate === true;
  const codex = lease.mode === "codex-proxy";
  const tracker = lease.fileActivityTracker;
  const entries = (codex ? tracker?.getRecentEntries() : tracker?.getPrioritizedEntries()) ?? [];
  const snippets: RehydratedFileSnippet[] = [];

  const request = (read: Read, limitMs: number): Promise<WorkspaceRpcResponse> => {
    const rpcId = "rpc_rehyd_" + randomBytes(8).toString("hex");
    const opId = "op_rehyd_" + randomBytes(8).toString("hex");
    const call: WorkspaceRpcRequest = {
      type: "ws.rpc.req",
      rpcId,
      opId,
      threadId,
      workspaceId,
      leaseId,
      leaseGeneration,
      ...read,
    };
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        connection.pendingRpcs.delete(rpcId);
      };
      const finish = (reply: WorkspaceRpcResponse) => {
        cleanup();
        resolve(reply);
      };
      const cancel = (reason: string) => {
        if (!connection.pendingRpcs.has(rpcId)) return;
        finish({
          type: "ws.rpc.res",
          rpcId,
          opId,
          ok: false,
          errorCode: "EXEC_CANCELLED",
          errorMessage: reason,
        });
        host.send(connection, {
          type: "ws.rpc.cancel",
          opId,
          threadId,
          leaseId,
          leaseGeneration,
          reason,
        });
      };
      const abort = () => cancel("Post-compact context request cancelled");
      const timer = setTimeout(
        () => cancel("Post-compact context request timed out"),
        Math.max(1, Math.min(limitMs, deadline - Date.now())),
      );
      signal.addEventListener("abort", abort, { once: true });
      connection.pendingRpcs.set(rpcId, { opId, leaseId, timer, resolve: finish });
      try {
        if (!host.send(connection, call)) {
          finish({
            type: "ws.rpc.res",
            rpcId,
            opId,
            ok: false,
            errorCode: "CLIENT_DISCONNECTED",
            errorMessage: "Failed to dispatch post-compact workspace request",
          });
        }
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  };

  async function readFiles() {
    let attempts = 0;
    let count = 0;
    let remaining = MAX_REHYDRATE_TOTAL_CHARS;
    const expandable: Array<{ index: number; entry: RecentWorkspaceFileEntry; bytes: number }> = [];
    const canRead = () =>
      isCurrent() && deadline - Date.now() >= 400 && attempts < MAX_REHYDRATE_ATTEMPTS;

    async function readOne(
      entry: RecentWorkspaceFileEntry,
      maxBytes: number,
    ): Promise<RehydratedFileSnippet | undefined> {
      const file = { path: entry.path, action: entry.action, editCount: entry.editCount };
      if (!silentFiles && (codex || runtimeMode !== "full-access")) {
        return {
          ...file,
          startLine: 1,
          note: "re-read on demand (client does not advertise silent rehydrate support)",
        };
      }
      if (!isSafeAutoRehydrateReadPath(entry.path, runtimeMode)) {
        return {
          ...file,
          startLine: 1,
          note: "outside workspace root (re-read on demand if needed)",
        };
      }

      const focus = entry.startLine ? Math.max(1, entry.startLine - 10) : 1;
      for (const startLine of focus > 1 ? [focus, 1] : [1]) {
        if (!canRead()) return;
        attempts++;
        const response = await request(
          {
            tool: "workspace_read_file",
            args: {
              path: entry.path,
              startLine,
              endLine: startLine + MAX_REHYDRATE_LINES_PER_FILE - 1,
              maxBytes,
              numbered: false,
              ...(entry.encoding ? { encoding: entry.encoding } : {}),
            },
            ...(silentFiles ? { silentIfApprovalRequired: true } : {}),
          },
          3_000,
        );
        if (!isCurrent()) return;
        if (!response.ok) {
          if (response.errorCode === "NOT_FOUND") {
            return { ...file, startLine: 1, note: "file no longer exists on disk" };
          }
          return;
        }
        const data = response.result as Record<string, unknown> | undefined;
        if (typeof data?.content !== "string") return;
        // A previously viewed region may now be beyond EOF. Try the head once.
        if (!data.content.trim()) continue;

        const first =
          typeof data.startLine === "number" && data.startLine >= 1 ? data.startLine : startLine;
        const content = data.content
          .split(/\r?\n/)
          .map((line, index) => `${first + index}: ${line}`)
          .join("\n");
        return {
          ...file,
          startLine: first,
          content,
          truncated: Boolean(data.truncated),
          ...(typeof data.endLine === "number" && data.endLine >= first
            ? { endLine: data.endLine }
            : {}),
          ...(typeof data.totalLines === "number" ? { totalLines: data.totalLines } : {}),
        };
      }
    }

    // Codex can read the open slots concurrently. Keep LRU order regardless
    // of response order. Claude needs each actual length for its hook cap.
    let next = 0;
    const base = Math.floor(MAX_REHYDRATE_TOTAL_CHARS / MAX_REHYDRATE_INJECT_FILES);
    while (next < entries.length && count < MAX_REHYDRATE_INJECT_FILES && canRead()) {
      const slots = Math.min(MAX_REHYDRATE_INJECT_FILES - count, entries.length - next);
      const maxBytes = codex
        ? MAX_REHYDRATE_BYTES_PER_FILE
        : Math.min(MAX_REHYDRATE_BYTES_PER_FILE, remaining - base * (slots - 1));
      const batch = entries.slice(next, next + (codex ? slots : 1));
      next += batch.length;
      const results = await Promise.all(batch.map((entry) => readOne(entry, maxBytes)));
      if (!isCurrent()) return;
      for (const [index, snippet] of results.entries()) {
        if (!snippet) continue;
        snippets.push(snippet);
        if (!snippet.content) continue;
        count++;
        if (!codex) {
          const bytes = Math.min(maxBytes, Buffer.byteLength(snippet.content));
          remaining -= bytes;
          if (snippet.truncated && maxBytes < MAX_REHYDRATE_BYTES_PER_FILE) {
            expandable.push({ index: snippets.length - 1, entry: batch[index]!, bytes });
          }
        }
      }
    }

    // Short or missing later files may leave space for an earlier edit. Read
    // one fresh range instead of joining fragments across filesystem versions.
    for (const { index, entry, bytes } of expandable) {
      if (!canRead() || remaining < 256) break;
      const limit = Math.min(MAX_REHYDRATE_BYTES_PER_FILE, bytes + remaining);
      if (limit <= bytes) continue;
      const expanded = await readOne(entry, limit);
      if (expanded?.content) {
        snippets[index] = expanded;
        remaining += bytes - Math.min(limit, Buffer.byteLength(expanded.content));
      }
    }
    if (expandable.length) {
      // The formatter rolls unused space forward, so emit short complete
      // ranges first. The file index keeps its original recent-edit order.
      const large = (file: RehydratedFileSnippet) =>
        Number(file.truncated || (file.content?.length ?? 0) >= base);
      snippets.sort((a, b) => large(a) - large(b));
    }
  }

  const list =
    connection.capabilities.supportsSilentTaskQuery === true
      ? request(
          {
            tool: "workspace_task_control",
            args: { action: "list" },
            silentIfApprovalRequired: true,
          },
          1_500,
        )
      : undefined;
  const [tasks] = await Promise.all([list, readFiles()]);
  if (!isCurrent()) return;
  const activeTasks = tasks ? backgroundTasks(tasks, leaseId, !codex) : [];
  const context = formatPostCompactRehydrateContext({
    allTracked: codex ? entries.slice(0, MAX_REHYDRATE_INJECT_FILES) : entries,
    snippets,
    activeTasks,
    // Conservative ceiling in bytes, including room for the Codex input envelope.
    ...(codex ? { maxTotalBytes: 11_800 } : {}),
  });
  return { context, isCurrent };
}
