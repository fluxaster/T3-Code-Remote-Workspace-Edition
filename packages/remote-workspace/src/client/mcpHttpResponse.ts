import {
  MCP_CHUNK_BYTES,
  MCP_RESPONSE_BYTES,
  MCP_RESPONSE_HEADERS,
  MCP_STREAM_TIMEOUT,
  MCP_WINDOW_BYTES,
} from "../protocol/mcpHttp.ts";
import type {
  T3McpHttpCreditMessage,
  T3McpHttpRequestMessage,
  WireMessage,
} from "../protocol/types.ts";

type HttpResult = {
  status: number;
  ok: boolean;
  headers?: Record<string, string>;
  body?: string;
  error?: string;
};

/** A single producer per HTTP exchange. Never suspend the connection's WS message loop. */
export class McpHttpResponse {
  private readonly request: T3McpHttpRequestMessage;
  readonly streaming: boolean;
  private readonly send: (message: WireMessage) => Promise<void>;
  readonly controller = new AbortController();
  readonly leaseId: string;
  private readonly window: number | undefined;
  private sent = 0;
  private consumed = 0;
  private wake?: () => void;
  private head = false;
  private ended = false;
  private queuedEventBytes = 0;
  private events = Promise.resolve();

  constructor(
    request: T3McpHttpRequestMessage,
    streaming: boolean,
    send: (message: WireMessage) => Promise<void>,
  ) {
    this.request = request;
    this.streaming = streaming;
    this.send = send;
    this.leaseId = request.leaseId;
    if (request.responseWindowBytes)
      this.window = Math.min(MCP_WINDOW_BYTES, request.responseWindowBytes);
    this.controller.signal.addEventListener("abort", () => this.wake?.(), { once: true });
  }

  matchesLease(leaseId?: string, generation?: number): boolean {
    return (
      (leaseId === undefined || leaseId === this.leaseId) &&
      (generation === undefined || generation === this.request.leaseGeneration)
    );
  }

  interaction(waiting: boolean): void {
    // Hosts that send an execution budget understand interaction transitions.
    if (this.ended || this.controller.signal.aborted || this.request.timeoutMs === undefined)
      return;
    const { reqId, leaseId, leaseGeneration } = this.request;
    void this.send({
      type: "t3mcp.http.interaction",
      reqId,
      leaseId,
      leaseGeneration,
      waiting,
    }).catch((error) => this.controller.abort(error));
  }

  expire(): void {
    if (this.ended || this.controller.signal.aborted) return;
    const { message, status, code } = MCP_STREAM_TIMEOUT;
    const failure = this.head
      ? this.end(message)
      : this.buffered(
          {
            status,
            ok: false,
            headers: { "content-type": "application/json" },
          },
          Buffer.from(JSON.stringify({ ok: false, code, errorCode: code, error: message })),
        );
    this.controller.abort();
    void failure.catch((error) => process.emitWarning(error));
  }

  credit(frame: T3McpHttpCreditMessage): void {
    if (
      !this.matchesLease(frame.leaseId, frame.leaseGeneration) ||
      frame.reqId !== this.request.reqId ||
      frame.consumedBytes <= this.consumed ||
      frame.consumedBytes > this.sent
    )
      return;
    this.consumed = frame.consumedBytes;
    this.wake?.();
  }

  private async start(status: number, ok: boolean, headers: Record<string, string>): Promise<void> {
    this.controller.signal.throwIfAborted();
    this.head = true;
    await this.send({ type: "t3mcp.http.head", reqId: this.request.reqId, status, ok, headers });
  }

  private async write(data: Buffer): Promise<void> {
    if (this.sent + data.length > MCP_RESPONSE_BYTES)
      throw new Error("MCP response exceeded 16 MiB");
    const slice = Math.min(
      MCP_CHUNK_BYTES,
      this.window ? Math.max(1, Math.floor(this.window / 2)) : MCP_CHUNK_BYTES,
    );
    for (let offset = 0; offset < data.length; offset += slice) {
      const part = data.subarray(offset, offset + slice);
      while (this.window && this.sent + part.length - this.consumed > this.window) {
        this.controller.signal.throwIfAborted();
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        delete this.wake;
      }
      this.controller.signal.throwIfAborted();
      this.sent += part.length;
      await this.send({
        type: "t3mcp.http.chunk",
        reqId: this.request.reqId,
        chunkBase64: part.toString("base64"),
      });
    }
  }

  async openEvents(sessionId: string): Promise<void> {
    if (!this.head)
      await this.start(200, true, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "mcp-session-id": sessionId,
      });
  }

  /** Stdio can emit multiple messages during a single stdout read. Preserve that order. */
  event(frame: unknown, sessionId: string): Promise<void> {
    const data = Buffer.from(`event: message\ndata: ${JSON.stringify(frame)}\n\n`);
    this.queuedEventBytes += data.length;
    if (this.queuedEventBytes + this.sent > MCP_RESPONSE_BYTES) {
      this.queuedEventBytes -= data.length;
      return Promise.reject(new Error("MCP event queue exceeded 16 MiB"));
    }
    this.events = this.events.then(async () => {
      this.queuedEventBytes -= data.length;
      await this.openEvents(sessionId);
      await this.write(data);
    });
    return this.events;
  }

  async local(result: HttpResult): Promise<void> {
    await this.events;
    const headers = result.headers ?? {};
    if (this.head) {
      if (result.body) await this.event(JSON.parse(result.body), headers["mcp-session-id"]!);
      await this.end();
    } else if (this.streaming && result.body && Buffer.byteLength(result.body) > MCP_CHUNK_BYTES) {
      await this.start(result.status, result.ok, headers);
      await this.write(Buffer.from(result.body));
      await this.end();
    } else {
      await this.buffered(result, result.body ? Buffer.from(result.body) : undefined);
    }
  }

  async http(response: Response): Promise<void> {
    const headers: Record<string, string> = {};
    for (const name of MCP_RESPONSE_HEADERS) {
      const value = response.headers.get(name);
      if (value) headers[name] = value;
    }
    if (this.streaming) await this.start(response.status, response.ok, headers);
    const parts: Buffer[] = [];
    let size = 0;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          this.controller.signal.throwIfAborted();
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          if (this.streaming) await this.write(chunk);
          else {
            size += chunk.length;
            if (size > MCP_RESPONSE_BYTES) throw new Error("MCP response exceeded 16 MiB");
            parts.push(chunk);
          }
        }
      } catch (error) {
        await reader.cancel(error);
        throw error;
      } finally {
        reader.releaseLock();
      }
    }
    if (this.streaming) await this.end();
    else
      await this.buffered(
        { ok: response.ok, status: response.status, headers },
        Buffer.concat(parts),
      );
  }

  private async buffered(result: HttpResult, body?: Buffer): Promise<void> {
    this.controller.signal.throwIfAborted();
    await this.send({
      type: "t3mcp.http.res",
      reqId: this.request.reqId,
      ok: result.ok,
      status: result.status,
      headers: result.headers ?? {},
      ...(body ? { bodyBase64: body.toString("base64") } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
    this.ended = true;
  }

  private async end(error?: string): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    await this.send({
      type: "t3mcp.http.end",
      reqId: this.request.reqId,
      ok: !error,
      ...(error ? { error } : {}),
    });
  }

  async fail(error: unknown): Promise<void> {
    if (this.ended || this.controller.signal.aborted) return;
    const message = error instanceof Error ? error.message : String(error);
    if (this.head) await this.end(message);
    else
      await this.buffered({
        status: 502,
        ok: false,
        headers: { "content-type": "application/json" },
        error: message,
      });
  }
}
