import * as crypto from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { terminateProxyProcessTree } from "../shared/processTree.ts";
import type { LocalStdioMcpTargetSpec } from "../protocol/types.ts";

import { MCP_RESPONSE_BYTES, mcpTimeoutMs } from "../protocol/mcpHttp.ts";
import { McpDeadline } from "../shared/mcpDeadline.ts";
import { LocalMcpRpc, type McpInteraction } from "./localMcpRpc.ts";
import { localMcpProgram, McpStartupError } from "./localMcpProgram.ts";

class LocalStdioMcpSession {
  readonly sessionId = `lmcp_${crypto.randomBytes(8).toString("hex")}`;
  private readonly spec: LocalStdioMcpTargetSpec;
  private readonly fallbackCwd: string;
  private readonly onDead: () => void;
  private proc: ChildProcess | null = null;
  private procGeneration = 0;
  private readonly rpc = new LocalMcpRpc(
    async (frame) => {
      if (!this.proc || this.dead) throw new Error("Local MCP process is unavailable");
      await this.writeLineAsync(this.proc, JSON.stringify(frame));
    },
    (error) => this.markDead(`Local MCP reply failed: ${error.message}`),
  );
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
    this.rpc.close(new Error(reason));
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

    const { command, args, cwd, env } = localMcpProgram(this.spec, this.fallbackCwd);
    const myGen = ++this.procGeneration;
    let proc: ChildProcess;
    try {
      proc = spawn(command, args, {
        cwd,
        env,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      throw new McpStartupError("MCP_START_FAILED", command, (error as Error).message);
    }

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

    // Bound the line before decoding or parsing a large JSON result.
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
      this.rpc.receive(parsed);
    };

    proc.stdout?.on("data", (chunk: Buffer) => {
      if (this.procGeneration !== myGen || this.dead) return;
      let offset = 0;
      while (offset < chunk.length) {
        const nlIdx = chunk.indexOf(0x0a, offset);
        if (nlIdx === -1) {
          const rest = chunk.subarray(offset);
          lineBytes += rest.length;
          if (lineBytes > MCP_RESPONSE_BYTES) {
            lineChunks = [];
            lineBytes = 0;
            this.markDead(`Local stdio MCP stdout line exceeded ${MCP_RESPONSE_BYTES} bytes limit`);
            return;
          }
          lineChunks.push(rest);
          return;
        }
        const part = chunk.subarray(offset, nlIdx);
        lineBytes += part.length;
        if (lineBytes > MCP_RESPONSE_BYTES) {
          lineChunks = [];
          lineBytes = 0;
          this.markDead(`Local stdio MCP stdout line exceeded ${MCP_RESPONSE_BYTES} bytes limit`);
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
      const startup = new McpStartupError("MCP_START_FAILED", command, err.message);
      this.rpc.close(startup);
      this.markDead(startup.message);
    });

    // P1-06: Use `close` (after stdout/stderr drain) and bind process lifetime 1:1 with MCP session lifetime!
    proc.on("close", (code, signal) => {
      if (this.procGeneration !== myGen) return;
      this.exited = true;
      if (this.dead) this.reap();
      if (!this.dead && lineChunks.length > 0 && lineBytes <= MCP_RESPONSE_BYTES) {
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

  async handleHttpRequest(
    input: McpInteraction & {
      method: string;
      bodyBuffer?: Buffer;
      signal?: AbortSignal;
    },
  ): Promise<{
    ok: boolean;
    status: number;
    headers: Record<string, string>;
    body?: string;
    error?: string;
  }> {
    input.signal?.throwIfAborted();
    const method = input.method.toUpperCase();
    if (method === "GET") {
      const { onServerMessage, onStreamOpen, signal } = input;
      if (
        this.proc &&
        signal &&
        onServerMessage &&
        onStreamOpen &&
        this.rpc.supportsStream(input.protocolVersion)
      ) {
        await this.rpc.subscribe(
          (frame) => onServerMessage(frame, this.sessionId),
          signal,
          () => onStreamOpen(this.sessionId),
          input.deadline,
        );
        return { ok: true, status: 200, headers: { "mcp-session-id": this.sessionId } };
      }
      return {
        ok: false,
        status: 405,
        headers: { "content-type": "application/json", "mcp-session-id": this.sessionId },
        body: JSON.stringify({
          error: "This MCP session requires a POST request or an initialized SSE stream",
        }),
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

    const events = input.onServerMessage;
    const sendOne = (frame: Record<string, unknown>) => {
      if (typeof frame.method === "string") this.ensureStarted();
      return this.rpc.invoke(
        frame,
        events ? (msg) => events(msg, this.sessionId) : undefined,
        input.signal,
        input.protocolVersion,
        input.deadline,
      );
    };
    try {
      if (Array.isArray(payload)) {
        const results = await Promise.all(
          payload
            .filter((item): item is Record<string, unknown> =>
              Boolean(item && typeof item === "object"),
            )
            .map(sendOne),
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

      const result = await sendOne(payload as Record<string, unknown>);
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
      if (err instanceof McpStartupError) {
        this.close();
        return {
          ok: false,
          status: 503,
          headers: { "content-type": "application/json" },
          error: err.message,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32002,
              message: err.message,
              data: { code: err.code, path: err.path },
            },
          }),
        };
      }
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

  async handleHttpRequest(
    input: McpInteraction & {
      leaseId: string;
      routeId: string;
      spec: LocalStdioMcpTargetSpec;
      fallbackCwd: string;
      method: string;
      mcpSessionId?: string;
      bodyBuffer?: Buffer;
      signal?: AbortSignal;
    },
  ): Promise<{
    ok: boolean;
    status: number;
    headers: Record<string, string>;
    body?: string;
    error?: string;
  }> {
    input.signal?.throwIfAborted();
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
    if (input.method.toUpperCase() === "GET" && !incomingSessId) {
      return {
        ok: false,
        status: 405,
        headers: session ? { "mcp-session-id": session.sessionId } : {},
        error: "Initialize the MCP session before opening a stream",
      };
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

    if (input.deadline || input.method.toUpperCase() !== "POST")
      return session.handleHttpRequest(input);
    const deadline = new McpDeadline(mcpTimeoutMs(input.routeId, input.spec.timeout));
    try {
      return await session.handleHttpRequest({ ...input, deadline });
    } finally {
      deadline.stop();
    }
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
