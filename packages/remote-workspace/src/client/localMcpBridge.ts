import * as crypto from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { terminateProxyProcessTree } from "../shared/processTree.ts";
import type { LocalStdioMcpTargetSpec } from "../protocol/types.ts";

const MAX_STDIO_LINE_BYTES = 8 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 60_000;

interface PendingStdioRpc {
  originalIdKey: string;
  resolve: (responseObj: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

class LocalStdioMcpSession {
  readonly sessionId = `lmcp_${crypto.randomBytes(8).toString("hex")}`;
  private readonly spec: LocalStdioMcpTargetSpec;
  private readonly fallbackCwd: string;
  private readonly onDead: () => void;
  private proc: ChildProcess | null = null;
  private procGeneration = 0;
  private readonly pending = new Map<string, PendingStdioRpc>();
  /** Maps original JSON-RPC requestId -> most recent active wireId for cancellation forwarding (Fixes P2-07) */
  private readonly originalToWireIds = new Map<string, Set<string>>();
  private dead = false;
  private exited = false;
  private treeKilled = false;
  private cleanup?: Promise<void>;
  private retry?: NodeJS.Timeout;
  private retryMs = 500;
  private stderrTail = "";

  constructor(spec: LocalStdioMcpTargetSpec, fallbackCwd: string, onDead: () => void) {
    this.spec = spec;
    this.fallbackCwd = fallbackCwd;
    this.onDead = onDead;
  }

  get isDead(): boolean {
    return this.dead;
  }

  get exitCleanup(): Promise<void> | undefined {
    return this.exited ? this.cleanup : undefined;
  }

  private markDead(reason: string): void {
    if (this.dead) return;
    this.dead = true;
    this.rejectAllPending(new Error(reason));
    this.reap();
  }

  private reap(): void {
    if (this.cleanup) return;
    clearTimeout(this.retry);
    const proc = this.proc;
    if (!proc) {
      this.onDead();
      return;
    }
    this.cleanup = terminateProxyProcessTree({
      proc,
      isExited: () => this.exited,
      treeKillConfirmed: this.treeKilled,
    })
      .then((result) => {
        if (this.proc !== proc) return;
        this.treeKilled = result.treeKilled;
        if (result.treeKilled && result.exited) {
          this.proc = null;
          this.onDead();
        }
      })
      .catch((error: unknown) => {
        console.warn("[localMcp] process cleanup failed", (error as Error).name);
      })
      .finally(() => {
        delete this.cleanup;
        if (this.proc !== proc) return;
        this.retry = setTimeout(() => this.reap(), this.retryMs);
        this.retry.unref();
        this.retryMs = Math.min(this.retryMs * 2, 30_000);
      });
  }

  private ensureStarted(): ChildProcess {
    if (this.dead) {
      throw new Error("Local stdio MCP session has terminated; re-initialize required");
    }
    if (this.proc) {
      if (this.proc.exitCode != null || this.proc.signalCode != null || this.proc.killed) {
        throw new Error("Local stdio MCP session is closing");
      }
      return this.proc;
    }

    const command = this.spec.command.trim();
    if (!command) {
      throw new Error("Local stdio MCP command is empty");
    }
    const args = Array.isArray(this.spec.args) ? this.spec.args.map(String) : [];
    const cwd = this.spec.cwd?.trim() || this.fallbackCwd;
    const env: NodeJS.ProcessEnv = { ...process.env, ...(this.spec.env ?? {}) };

    // On Windows, bare shims like `npx` / `uvx` / `.cmd` need cmd.exe resolution; reject shell metacharacters in command name
    const useWinCmd =
      process.platform === "win32" &&
      !/\.exe$/i.test(command) &&
      ((!command.includes("\\") && !command.includes("/")) || /\.(cmd|bat)$/i.test(command));

    if (useWinCmd && /[&|<>^%\r\n]/.test(command)) {
      throw new Error("Invalid characters in local stdio MCP command");
    }

    const myGen = ++this.procGeneration;
    const proc = useWinCmd
      ? spawn(
          process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe",
          ["/d", "/s", "/c", command, ...args],
          {
            cwd,
            env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          },
        )
      : spawn(command, args, {
          cwd,
          env,
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });

    this.proc = proc;
    this.stderrTail = "";

    // P1-01: Attach error handlers to ALL stdio streams so async EPIPE never crashes the host Node process!
    const onStreamError = (streamName: string, err: Error) => {
      if (this.procGeneration !== myGen) return;
      this.markDead(`Local stdio MCP ${streamName} error (${command}): ${err.message}`);
    };
    proc.stdin?.on("error", (err) => onStreamError("stdin", err));
    proc.stdout?.on("error", (err) => onStreamError("stdout", err));
    proc.stderr?.on("error", (err) => onStreamError("stderr", err));

    // P2-13: Streaming byte-bounded line framer (rejects oversized lines BEFORE buffering past 8 MiB!)
    let lineChunks: Buffer[] = [];
    let lineBytes = 0;
    const processLineBuffer = (buf: Buffer) => {
      const line = buf.toString("utf8").replace(/\r$/, "").trim();
      if (!line) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        // Ignore non-JSON diagnostic lines emitted by noisy MCP servers
        return;
      }
      this.handleStdoutMessage(parsed);
    };

    proc.stdout?.on("data", (chunk: Buffer) => {
      if (this.procGeneration !== myGen || this.dead) return;
      let offset = 0;
      while (offset < chunk.length) {
        const nlIdx = chunk.indexOf(0x0a, offset);
        if (nlIdx === -1) {
          const rest = chunk.subarray(offset);
          lineBytes += rest.length;
          if (lineBytes > MAX_STDIO_LINE_BYTES) {
            lineChunks = [];
            lineBytes = 0;
            this.markDead(
              `Local stdio MCP stdout line exceeded ${MAX_STDIO_LINE_BYTES} bytes limit`,
            );
            return;
          }
          lineChunks.push(rest);
          return;
        }
        const part = chunk.subarray(offset, nlIdx);
        lineBytes += part.length;
        if (lineBytes > MAX_STDIO_LINE_BYTES) {
          lineChunks = [];
          lineBytes = 0;
          this.markDead(`Local stdio MCP stdout line exceeded ${MAX_STDIO_LINE_BYTES} bytes limit`);
          return;
        }
        const full = lineChunks.length > 0 ? Buffer.concat([...lineChunks, part]) : part;
        lineChunks = [];
        lineBytes = 0;
        processLineBuffer(full);
        offset = nlIdx + 1;
      }
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      if (this.procGeneration !== myGen) return;
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-2048);
    });

    proc.on("error", (err) => {
      if (this.procGeneration !== myGen) return;
      this.markDead(`Local stdio MCP spawn error (${command}): ${err.message}`);
    });

    // P1-06: Use `close` (after stdout/stderr drain) and bind process lifetime 1:1 with MCP session lifetime!
    proc.on("close", (code, signal) => {
      if (this.procGeneration !== myGen) return;
      this.exited = true;
      if (this.dead) this.reap();
      if (lineChunks.length > 0 && lineBytes <= MAX_STDIO_LINE_BYTES) {
        processLineBuffer(Buffer.concat(lineChunks));
        lineChunks = [];
        lineBytes = 0;
      }
      const tail = this.stderrTail.trim();
      const suffix = tail ? ` | stderr: ${tail.slice(-300)}` : "";
      this.markDead(
        `Local stdio MCP closed (code=${code ?? "null"}, signal=${signal ?? "none"})${suffix}`,
      );
    });

    return proc;
  }

  private removeWireMapping(originalIdKey: string, wireId: string): void {
    const set = this.originalToWireIds.get(originalIdKey);
    if (!set) return;
    set.delete(wireId);
    if (set.size === 0) this.originalToWireIds.delete(originalIdKey);
  }

  private handleStdoutMessage(msg: unknown): void {
    if (Array.isArray(msg)) {
      for (const item of msg) this.handleStdoutMessage(item);
      return;
    }
    if (!msg || typeof msg !== "object") return;
    const rec = msg as Record<string, unknown>;
    if (rec.id === undefined || rec.id === null) return;
    const key = String(rec.id);
    const waiter = this.pending.get(key);
    if (!waiter) return;
    this.pending.delete(key);
    this.removeWireMapping(waiter.originalIdKey, key);
    clearTimeout(waiter.timer);
    waiter.resolve(rec);
  }

  private rejectAllPending(err: Error): void {
    for (const [key, waiter] of this.pending.entries()) {
      this.pending.delete(key);
      this.removeWireMapping(waiter.originalIdKey, key);
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.originalToWireIds.clear();
  }

  private writeLineAsync(proc: ChildProcess, payload: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!proc.stdin || proc.stdin.destroyed || proc.stdin.writableEnded) {
        reject(new Error("Local stdio MCP stdin is closed"));
        return;
      }
      try {
        proc.stdin.write(`${payload}\n`, "utf8", (err) => {
          if (err) reject(err);
          else resolve();
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private forwardCancellationToChild(proc: ChildProcess, wireId: string, reason: string): void {
    if (!proc.stdin || proc.stdin.destroyed || proc.stdin.writableEnded) return;
    const cancelNote = JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: wireId, reason },
    });
    void this.writeLineAsync(proc, cancelNote).catch(() => {});
  }

  private async sendOneJsonRpc(
    rpc: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<unknown | null> {
    const proc = this.ensureStarted();

    // Notification (no `id` field): translate notifications/cancelled requestId -> wireId (P2-07) & await write callback (P1-01)!
    if (rpc.id === undefined || rpc.id === null) {
      if (
        rpc.method === "notifications/cancelled" &&
        rpc.params &&
        typeof rpc.params === "object" &&
        !Array.isArray(rpc.params)
      ) {
        const params = rpc.params as Record<string, unknown>;
        if (params.requestId !== undefined && params.requestId !== null) {
          const mapped = this.originalToWireIds.get(String(params.requestId));
          if (mapped && mapped.size > 0) {
            for (const wireId of mapped) {
              await this.writeLineAsync(
                proc,
                JSON.stringify({ ...rpc, params: { ...params, requestId: wireId } }),
              );
            }
            return null;
          }
        }
      }
      await this.writeLineAsync(proc, JSON.stringify(rpc));
      return null;
    }

    const wireId = `lm_${crypto.randomBytes(6).toString("hex")}`;
    const originalId = rpc.id;
    const originalIdKey = String(originalId);
    const rewritten = { ...rpc, id: wireId };

    let wireSet = this.originalToWireIds.get(originalIdKey);
    if (!wireSet) {
      wireSet = new Set();
      this.originalToWireIds.set(originalIdKey, wireSet);
    }
    wireSet.add(wireId);

    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        const w = this.pending.get(wireId);
        if (!w) return;
        this.pending.delete(wireId);
        this.removeWireMapping(originalIdKey, wireId);
        clearTimeout(w.timer);
        this.forwardCancellationToChild(proc, wireId, "Aborted by remote host");
        reject(new Error("Local stdio MCP request aborted"));
      };
      const timer = setTimeout(() => {
        const w = this.pending.get(wireId);
        if (!w) return;
        this.pending.delete(wireId);
        this.removeWireMapping(originalIdKey, wireId);
        cleanup();
        this.forwardCancellationToChild(proc, wireId, "Request timed out");
        reject(
          new Error(`Local stdio MCP request timed out after ${Math.round(timeoutMs / 1000)}s`),
        );
      }, timeoutMs);

      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          this.removeWireMapping(originalIdKey, wireId);
          reject(new Error("Local stdio MCP request aborted"));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(wireId, {
        originalIdKey,
        resolve: (resp) => {
          cleanup();
          if (resp && typeof resp === "object" && !Array.isArray(resp)) {
            resolve({ ...(resp as Record<string, unknown>), id: originalId });
          } else {
            resolve(resp);
          }
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer,
      });

      void this.writeLineAsync(proc, JSON.stringify(rewritten)).catch((err) => {
        const w = this.pending.get(wireId);
        if (!w) return;
        this.pending.delete(wireId);
        this.removeWireMapping(originalIdKey, wireId);
        clearTimeout(w.timer);
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  async handleHttpRequest(input: {
    method: string;
    bodyBuffer?: Buffer;
    signal?: AbortSignal;
  }): Promise<{
    ok: boolean;
    status: number;
    headers: Record<string, string>;
    body?: string;
    error?: string;
  }> {
    const method = input.method.toUpperCase();
    if (method === "GET") {
      return {
        ok: false,
        status: 405,
        headers: { "content-type": "application/json", "mcp-session-id": this.sessionId },
        body: JSON.stringify({ error: "GET SSE stream not supported by local stdio MCP bridge" }),
      };
    }
    if (method === "DELETE") {
      this.close();
      return {
        ok: true,
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ok: true }),
      };
    }
    if (method !== "POST") {
      return {
        ok: false,
        status: 405,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ error: `Unsupported HTTP method ${method}` }),
      };
    }

    const rawText = input.bodyBuffer ? input.bodyBuffer.toString("utf8").trim() : "";
    if (!rawText) {
      return {
        ok: false,
        status: 400,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Empty MCP JSON-RPC body" },
        }),
      };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        status: 400,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Invalid JSON-RPC payload" },
        }),
      };
    }

    const baseHeaders = {
      "content-type": "application/json; charset=utf-8",
      "mcp-session-id": this.sessionId,
    };

    try {
      if (Array.isArray(payload)) {
        const results = await Promise.all(
          payload
            .filter((item): item is Record<string, unknown> =>
              Boolean(item && typeof item === "object"),
            )
            .map((item) => this.sendOneJsonRpc(item, input.signal)),
        );
        const nonNull = results.filter((r) => r !== null);
        if (nonNull.length === 0) {
          return { ok: true, status: 202, headers: { "mcp-session-id": this.sessionId }, body: "" };
        }
        return { ok: true, status: 200, headers: baseHeaders, body: JSON.stringify(nonNull) };
      }

      if (!payload || typeof payload !== "object") {
        return {
          ok: false,
          status: 400,
          headers: baseHeaders,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid JSON-RPC request object" },
          }),
        };
      }

      const result = await this.sendOneJsonRpc(payload as Record<string, unknown>, input.signal);
      if (result === null) {
        return { ok: true, status: 202, headers: { "mcp-session-id": this.sessionId }, body: "" };
      }
      return { ok: true, status: 200, headers: baseHeaders, body: JSON.stringify(result) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const id =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? ((payload as Record<string, unknown>).id ?? null)
          : null;
      return {
        ok: false,
        status: 502,
        headers: baseHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: msg },
        }),
        error: msg,
      };
    }
  }

  close(): void {
    if (this.dead) this.reap();
    else this.markDead("Local stdio MCP session closed");
  }
}

/**
 * Manages per-lease local stdio MCP sessions on the user's computer so private local MCP servers
 * can be exposed over the existing encrypted `t3mcp.http.*` reverse tunnel without credentials or
 * processes ever running on the Remote Workspace Host.
 */
export class LocalStdioMcpManager {
  private readonly sessions = new Map<string, LocalStdioMcpSession>();

  private keyOf(leaseId: string, routeId: string): string {
    return `${leaseId}::${routeId}`;
  }

  async handleHttpRequest(input: {
    leaseId: string;
    routeId: string;
    spec: LocalStdioMcpTargetSpec;
    fallbackCwd: string;
    method: string;
    mcpSessionId?: string;
    bodyBuffer?: Buffer;
    signal?: AbortSignal;
  }): Promise<{
    ok: boolean;
    status: number;
    headers: Record<string, string>;
    body?: string;
    error?: string;
  }> {
    const key = this.keyOf(input.leaseId, input.routeId);
    let session = this.sessions.get(key);

    // P1-06: If caller passed an `mcp-session-id` from a dead/restarted process, return HTTP 404
    // (standard MCP Streamable HTTP signal telling client to re-run `initialize`!).
    const incomingSessId = input.mcpSessionId?.trim();
    if (incomingSessId && (!session || session.isDead || session.sessionId !== incomingSessId)) {
      return {
        ok: false,
        status: 404,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "Local stdio MCP session expired; please re-initialize" },
        }),
        error: "MCP session expired",
      };
    }

    if (session?.exitCleanup) {
      await session.exitCleanup;
      session = this.sessions.get(key);
    }
    if (session?.isDead) {
      return { ok: false, status: 503, headers: {}, error: "Local stdio MCP cleanup pending" };
    }
    if (!session) {
      const created = new LocalStdioMcpSession(input.spec, input.fallbackCwd, () => {
        if (this.sessions.get(key) === created) {
          this.sessions.delete(key);
        }
      });
      this.sessions.set(key, created);
      session = created;
    }

    return session.handleHttpRequest({
      method: input.method,
      ...(input.bodyBuffer !== undefined ? { bodyBuffer: input.bodyBuffer } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }

  closeLease(leaseId: string): void {
    const prefix = `${leaseId}::`;
    for (const [k, s] of this.sessions.entries()) {
      if (k.startsWith(prefix)) {
        s.close();
      }
    }
  }

  closeAll(): void {
    for (const session of this.sessions.values()) session.close();
  }
}
