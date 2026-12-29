import type { ServerResponse } from "node:http";
import {
  MCP_RESPONSE_BYTES,
  MCP_STREAM_TIMEOUT,
  mcpHeaders,
  mcpTimeoutMs,
} from "../protocol/mcpHttp.ts";
import { McpDeadline } from "../shared/mcpDeadline.ts";
import type {
  T3McpHttpRequestMessage,
  T3McpHttpResponseMessage,
  T3McpHttpHeadMessage,
  T3McpHttpChunkMessage,
  T3McpHttpEndMessage,
  T3McpHttpInteractionMessage,
  WireMessage,
} from "../protocol/types.ts";

type ResponseFrame =
  | T3McpHttpHeadMessage
  | T3McpHttpChunkMessage
  | T3McpHttpEndMessage
  | T3McpHttpResponseMessage;
type Channel = "normal" | "control";
const capacity = { normal: 16, control: 4 };

const controlMethods = new Set([
  "tasks/cancel",
  "tasks/get",
  "notifications/cancelled",
  "$/cancelrequest",
  "cancel",
  "interrupt",
  "serverrequest/resolved",
  "serverrequest/response",
  "respond_to_approval",
  "resolve_approval",
]);

function controlRoute(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const route = value
    .trim()
    .toLowerCase()
    .replace(/^(?:t3|workspace)_/, "");
  return (
    controlMethods.has(route) ||
    /^(?:task|thread)_(?:cancel|status|interrupt|stop)$/.test(route) ||
    /^approval(?:[./_](?:respond|response|resolve|callback|submit|answer|cancel))?$/.test(route)
  );
}

function controlFrame(
  frame: unknown,
  headers: Record<string, string>,
  controlPath: boolean,
): boolean {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return false;
  const rpc = frame as Record<string, unknown>;
  if (!rpc.method && rpc.id != null && ("result" in rpc || "error" in rpc)) return true;
  const method = rpc.method ?? headers["mcp-method"];
  if (method === "tools/call") {
    const params = rpc.params as Record<string, unknown> | undefined;
    return controlRoute(params?.name ?? headers["mcp-name"]);
  }
  return controlRoute(method) || (!method && (controlRoute(headers["mcp-name"]) || controlPath));
}

function channelFor(req: T3McpHttpRequestMessage, frames: unknown): Channel {
  if (req.method === "DELETE") return "control";
  const path = req.pathSuffix?.split("/").filter(Boolean) ?? [];
  const controlPath = controlRoute(path.at(-1)) || controlRoute(path.slice(-2).join("/"));
  if (req.method !== "POST") return controlPath ? "control" : "normal";
  if (req.bodyBase64) {
    if (frames === undefined) return "normal";
    const list = Array.isArray(frames) ? frames : [frames];
    return list.length && list.every((frame) => controlFrame(frame, req.headers, controlPath))
      ? "control"
      : "normal";
  }
  return controlFrame({}, req.headers, controlPath) ? "control" : "normal";
}

function failHttp(res: ServerResponse, status: number, code: string, message: string): void {
  if (res.writableEnded || res.destroyed) return;
  // A partial SSE event or JSON document cannot safely be followed by another value.
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: false, code, errorCode: code, error: message }));
}

interface StreamOptions {
  streams: Map<string, HostMcpStream>;
  res: ServerResponse;
  req: T3McpHttpRequestMessage;
  send: (message: WireMessage) => boolean;
  beginList?: () => (message: WireMessage) => void;
}

export function dispatchMcpStream(options: StreamOptions, rpc: unknown): void {
  const { streams, req, res, send } = options;
  const channel = channelFor(req, rpc);
  let used = 0;
  for (const stream of streams.values()) if (stream.channel === channel) used++;
  if (used >= capacity[channel]) {
    const code = channel === "normal" ? "MCP_STREAM_LIMIT_REACHED" : "HOST_BUSY";
    failHttp(
      res,
      429,
      code,
      `MCP ${channel} stream capacity reached. Retry after a request completes.`,
    );
    return;
  }
  if (res.destroyed || res.writableEnded) return;
  const stream = new HostMcpStream(options, channel);
  streams.set(req.reqId, stream);
  if (!send(req)) stream.abort("Failed to dispatch MCP request", 503, "HOST_BUSY", false);
}

/** This object owns all the callbacks of one HTTP exchange, including its drain listener. */
export class HostMcpStream {
  readonly channel: Channel;
  private readonly deadline: McpDeadline;
  private resumeExecution?: () => void;
  private readonly res: ServerResponse;
  private readonly send: StreamOptions["send"];
  private readonly observe: ((message: WireMessage) => void) | undefined;
  private readonly streams: StreamOptions["streams"];
  private readonly identity: { reqId: string; leaseId: string; leaseGeneration: number };
  private readonly window: number | undefined;
  readonly routeId: string;
  readonly leaseId: string;
  private received = 0;
  private written = 0;
  private credited = 0;
  private queue: Buffer[] = [];
  private blocked = false;
  private state: "head" | "streaming" | "ending" | "ended" = "head";

  constructor(options: StreamOptions, channel: Channel) {
    this.channel = channel;
    const { res, send, streams, req } = options;
    const { reqId, leaseId, leaseGeneration, routeId, responseWindowBytes } = req;
    this.identity = { reqId, leaseId, leaseGeneration };
    this.leaseId = leaseId;
    this.routeId = routeId;
    this.window = responseWindowBytes;
    this.res = res;
    this.send = send;
    this.observe = options.beginList?.();
    this.streams = streams;
    this.deadline = new McpDeadline(mcpTimeoutMs(routeId, req.timeoutMs));
    this.deadline.signal.addEventListener(
      "abort",
      () => {
        const { message, status, code } = MCP_STREAM_TIMEOUT;
        this.abort(message, status, code);
      },
      { once: true },
    );
    res.once("close", this.onClose);
    res.once("error", this.onClose);
  }

  get ended() {
    return this.state === "ended";
  }

  interaction(frame: T3McpHttpInteractionMessage): void {
    if (
      this.ended ||
      this.state === "ending" ||
      frame.reqId !== this.identity.reqId ||
      frame.leaseId !== this.leaseId ||
      frame.leaseGeneration !== this.identity.leaseGeneration
    )
      return;
    if (frame.waiting) this.resumeExecution ??= this.deadline.pause();
    else {
      this.resumeExecution?.();
      delete this.resumeExecution;
    }
  }

  private readonly onClose = () => this.abort("MCP consumer disconnected");

  private retire(): void {
    this.state = "ended";
    this.streams.delete(this.identity.reqId);
    this.deadline.stop();
    this.res.off("close", this.onClose);
    this.res.off("error", this.onClose);
    this.res.off("drain", this.onDrain);
    this.queue = [];
  }

  abort(reason: string, status = 503, code = "MCP_STREAM_ABORTED", notify = true): void {
    if (this.ended) return;
    this.retire();
    if (notify) this.send({ type: "t3mcp.http.abort", ...this.identity, reason });
    failHttp(this.res, status, code, reason);
  }

  receive(frame: ResponseFrame): void {
    if (this.ended || this.state === "ending" || this.res.destroyed || this.res.writableEnded)
      return;
    try {
      this.observe?.(frame);
      if (frame.type === "t3mcp.http.head" || frame.type === "t3mcp.http.res") {
        if (this.state !== "head") return;
        const headers = mcpHeaders(frame.headers ?? {}, "response");
        const status = frame.status || (frame.ok ? 200 : 502);
        if (frame.type === "t3mcp.http.res") {
          const body = frame.bodyBase64
            ? Buffer.from(frame.bodyBase64, "base64")
            : frame.error
              ? Buffer.from(JSON.stringify({ ok: false, error: frame.error }))
              : Buffer.alloc(0);
          if (body.length > MCP_RESPONSE_BYTES) {
            this.abort("MCP response exceeded its byte limit", 502, "MCP_RESPONSE_LIMIT", false);
            return;
          }
          this.res.writeHead(status, { ...headers, "content-length": String(body.length) });
          this.retire();
          this.res.end(body);
          return;
        }
        this.state = "streaming";
        this.res.writeHead(status, headers);
        this.res.flushHeaders();
        return;
      }
      if (this.state === "head") {
        this.abort("Invalid MCP stream framing before response head", 502, "MCP_INVALID_FRAME");
        return;
      }
      if (frame.type === "t3mcp.http.end") {
        if (!frame.ok)
          return this.abort(frame.error ?? "MCP stream failed", 502, "MCP_STREAM_FAILED", false);
        this.state = "ending";
        this.flush();
        return;
      }
      const data = Buffer.from(frame.chunkBase64, "base64");
      if (!data.length) return;
      this.received += data.length;
      if (
        this.received > MCP_RESPONSE_BYTES ||
        (this.window && this.received - this.credited > this.window)
      ) {
        this.abort("MCP stream exceeded its response budget", 502, "MCP_RESPONSE_LIMIT");
        return;
      }
      this.queue.push(data);
      this.flush();
    } catch {
      this.abort("MCP HTTP response write failed", 502, "MCP_WRITE_FAILED");
    }
  }

  private readonly onDrain = () => {
    this.blocked = false;
    try {
      this.flush();
    } catch {
      this.abort("MCP HTTP response drain failed", 502, "MCP_WRITE_FAILED");
    }
  };

  private flush(): void {
    if (this.blocked || this.ended) return;
    while (this.queue.length) {
      const data = this.queue.shift()!;
      this.written += data.length;
      if (!this.res.write(data)) {
        this.blocked = true;
        this.res.once("drain", this.onDrain);
        return;
      }
    }
    if (this.state === "ending") {
      this.retire();
      this.res.end();
    } else if (this.window && this.written - this.credited >= this.window / 2) {
      this.credited = this.written;
      if (
        !this.send({ type: "t3mcp.http.credit", ...this.identity, consumedBytes: this.credited })
      ) {
        this.abort("MCP stream credit delivery failed", 503, "HOST_BUSY", false);
      }
    }
  }
}
