import { randomUUID } from "node:crypto";
import { DEFAULT_LOCAL_MCP_TIMEOUT_MS } from "../protocol/mcpHttp.ts";
import { McpDeadline, MCP_INTERACTION_TIMEOUT_MS } from "../shared/mcpDeadline.ts";

type Rpc = Record<string, unknown>;
type Id = string | number;
type Sink = (frame: Rpc) => void | Promise<void>;
export interface McpInteraction {
  deadline?: McpDeadline;
  protocolVersion?: string;
  onStreamOpen?: (sessionId: string) => Promise<void>;
  onServerMessage?: (frame: Rpc, sessionId: string) => void | Promise<void>;
}
type Caller = {
  id: Id;
  wireId: string;
  progressToken: unknown;
  events: Sink | undefined;
  protocolVersion: string | undefined;
  deadline: McpDeadline;
  resolve: (frame: Rpc) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
};
type Question = {
  id: Id;
  externalId: string;
  caller: Caller | undefined;
  events: Sink;
  resume?: () => void;
  timer?: NodeJS.Timeout;
};

const isId = (value: unknown): value is Id =>
  typeof value === "string" || typeof value === "number";
function object(value: unknown): Rpc | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Rpc) : undefined;
}
function failure(id: Id | null, code: string, message: string, rpcCode = -32000): Rpc {
  return { jsonrpc: "2.0", id, error: { code: rpcCode, message, data: { code } } };
}

/** A stdio session has two independent request namespaces, even when native IDs collide. */
export class LocalMcpRpc {
  private readonly write: (frame: Rpc) => Promise<void>;
  private readonly onWriteFailure: (error: Error) => void;
  private readonly calls = new Map<string, Caller>();
  private readonly byOriginal = new Map<Id, Set<Caller>>();
  private readonly questions = new Map<string, Question>();
  private readonly byServer = new Map<Id, Question>();
  private readonly subscriptions = new Map<
    Sink,
    { unsubscribe: () => void; deadline: McpDeadline | undefined }
  >();
  private capabilities?: Rpc;
  private version?: string;

  constructor(write: (frame: Rpc) => Promise<void>, onWriteFailure: (error: Error) => void) {
    this.write = write;
    this.onWriteFailure = onWriteFailure;
  }

  private send(frame: Rpc): void {
    void this.write(frame).catch(this.onWriteFailure);
  }

  async subscribe(
    events: Sink,
    signal: AbortSignal,
    open: () => Promise<void>,
    deadline?: McpDeadline,
  ): Promise<void> {
    signal.throwIfAborted();
    let finish!: () => void;
    const closed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const unsubscribe = () => {
      if (!this.subscriptions.delete(events)) return;
      signal.removeEventListener("abort", unsubscribe);
      for (const question of this.questions.values()) {
        if (question.events !== events) continue;
        this.retire(question);
        this.send(
          failure(question.id, "REQUEST_CANCELLED", "MCP event stream disconnected", -32800),
        );
      }
      finish();
    };
    this.subscriptions.set(events, { unsubscribe, deadline });
    signal.addEventListener("abort", unsubscribe, { once: true });
    try {
      await open();
      await closed;
    } finally {
      unsubscribe();
    }
  }

  private retire(question: Question): void {
    clearTimeout(question.timer);
    this.questions.delete(question.externalId);
    this.byServer.delete(question.id);
    question.resume?.();
  }

  private release(call: Caller, reason: string, closing = false): void {
    this.calls.delete(call.wireId);
    const same = this.byOriginal.get(call.id)!;
    same.delete(call);
    if (!same.size) this.byOriginal.delete(call.id);
    call.cleanup();
    for (const question of this.questions.values()) {
      if (question.caller !== call) continue;
      this.retire(question);
      if (!closing) this.send(failure(question.id, "REQUEST_CANCELLED", reason, -32800));
      this.publish(question.events, {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: question.externalId, reason },
      });
    }
  }

  close(error: Error): void {
    for (const call of this.calls.values()) {
      this.release(call, error.message, true);
      call.reject(error);
    }
    for (const question of this.questions.values()) {
      this.retire(question);
      this.publish(question.events, {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: question.externalId, reason: error.message },
      });
    }
    for (const stream of this.subscriptions.values()) stream.unsubscribe();
  }

  private cancel(call: Caller, reason: string, code: string): void {
    if (!this.calls.has(call.wireId)) return;
    this.release(call, reason);
    this.send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: call.wireId, reason },
    });
    call.resolve(failure(call.id, code, reason, -32800));
  }

  private publish(events: Sink, frame: Rpc, caller?: Caller): void {
    const failed = () => {
      this.subscriptions.get(events)?.unsubscribe();
      if (caller) this.cancel(caller, "MCP client stream unavailable", "MCP_STREAM_ABORTED");
    };
    try {
      void Promise.resolve(events(frame)).catch(failed);
    } catch {
      failed();
    }
  }

  // A stale explicit reference cannot fall through to an unrelated POST.
  // A session-owned question has no caller and survives every POST's release.
  private owner(params: Rpc): Caller | "expired" | "ambiguous" | undefined {
    const meta = object(params._meta);
    const related =
      meta?.["io.modelcontextprotocol/related-request-id"] ??
      params.relatedRequestId ??
      params.requestId;
    const progress = params.progressToken ?? meta?.progressToken;
    let candidates: Iterable<Caller> = this.calls.values();
    if (isId(related)) {
      if (typeof related === "string" && related.startsWith("lm_"))
        return this.calls.get(related) ?? "expired";
      const matches = this.byOriginal.get(related);
      if (!matches) return "expired";
      if (matches.size === 1) return matches.values().next().value;
      candidates = matches;
    }
    const matches = [...candidates].filter(
      (call) => progress == null || call.progressToken === progress,
    );
    if (matches.length === 1) return matches[0];
    if (this.subscriptions.size || !this.calls.size) return;
    return "ambiguous";
  }

  supportsStream(protocolVersion?: string): boolean {
    return (protocolVersion ?? this.version) !== "2026-07-28";
  }

  private supported(method: string, params: Rpc, call?: Caller): boolean {
    if (!this.supportsStream(call?.protocolVersion)) return false;
    if (method === "elicitation/create") {
      const modes = object(this.capabilities?.elicitation);
      if (!modes) return false;
      if (params.mode === "url") return !!object(modes.url);
      if (params.mode !== undefined && params.mode !== "form") return false;
      return !!object(modes.form) || Object.keys(modes).length === 0;
    }
    if (method === "sampling/createMessage") return !!object(this.capabilities?.sampling);
    if (method === "roots/list") return !!object(this.capabilities?.roots);
    return true;
  }

  receive(value: unknown): void {
    if (Array.isArray(value)) {
      for (const frame of value) this.receive(frame);
      return;
    }
    const frame = object(value);
    if (!frame) return;
    const { method, id } = frame;
    if (typeof method !== "string") {
      if (typeof id !== "string" || !("result" in frame || "error" in frame)) return;
      const call = this.calls.get(id);
      if (!call) return;
      this.release(call, "Parent request completed");
      call.resolve({ ...frame, id: call.id });
      return;
    }
    const params = object(frame.params) ?? {};
    if (!isId(id) && (method === "notifications/cancelled" || method === "$/cancelRequest")) {
      const requestId = params.requestId ?? params.id;
      if (!isId(requestId)) return;
      const question = this.byServer.get(requestId);
      if (!question) return;
      this.retire(question);
      this.publish(
        question.events,
        {
          ...frame,
          params: {
            ...params,
            requestId: question.externalId,
            ...("id" in params ? { id: question.externalId } : {}),
          },
        },
        question.caller,
      );
      return;
    }
    if (isId(id) && method === "ping") {
      this.send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    const caller = this.owner(params);
    if (caller === "expired") {
      if (isId(id)) this.send(failure(id, "REQUEST_CANCELLED", "Parent request completed", -32800));
      return;
    }
    if (caller === "ambiguous") {
      if (isId(id))
        this.send(
          failure(
            id,
            "MCP_REQUEST_OWNER_AMBIGUOUS",
            "MCP server request needs a unique related request ID, progress token or session event stream",
          ),
        );
      return;
    }
    const events = caller?.events ?? this.subscriptions.keys().next().value;
    const outward = caller ? this.mapRelatedId(frame, params, caller) : frame;
    if (!isId(id)) {
      if (events) this.publish(events, outward, caller);
      return;
    }
    if (!events || !this.supported(method, params, caller)) {
      const code =
        method === "elicitation/create"
          ? "ELICITATION_UNSUPPORTED"
          : "MCP_SERVER_REQUEST_UNSUPPORTED";
      const reason = `${code}: ${method} requires a client with the corresponding capability and an SSE response stream`;
      this.send(failure(id, code, reason, -32601));
      if (caller) {
        this.release(caller, reason);
        caller.resolve(failure(caller.id, code, reason, -32601));
      }
      return;
    }
    if (this.byServer.has(id)) return;
    const externalId = `lmcp_sr_${randomUUID()}`;
    const question: Question = { id, externalId, caller, events };
    this.questions.set(externalId, question);
    this.byServer.set(id, question);
    if (!caller) {
      question.timer = setTimeout(() => {
        this.retire(question);
        this.send(failure(id, "ELICITATION_EXPIRED", "MCP interaction expired", -32800));
        this.publish(events, {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: externalId, reason: "ELICITATION_EXPIRED" },
        });
      }, MCP_INTERACTION_TIMEOUT_MS);
    }
    const resumeCall = caller?.deadline.pause();
    const resumeStream = this.subscriptions.get(events)?.deadline?.pause();
    question.resume = () => {
      resumeCall?.();
      resumeStream?.();
    };
    this.publish(events, { ...outward, id: externalId }, caller);
  }

  private mapRelatedId(frame: Rpc, params: Rpc, caller: Caller): Rpc {
    const meta = object(params._meta);
    const key = "io.modelcontextprotocol/related-request-id";
    if (!meta && params.relatedRequestId !== caller.wireId && params.requestId !== caller.wireId)
      return frame;
    return {
      ...frame,
      params: {
        ...params,
        ...(params.relatedRequestId === caller.wireId ? { relatedRequestId: caller.id } : {}),
        ...(params.requestId === caller.wireId ? { requestId: caller.id } : {}),
        ...(meta?.[key] === caller.wireId ? { _meta: { ...meta, [key]: caller.id } } : {}),
      },
    };
  }

  async invoke(
    rpc: Rpc,
    events?: Sink,
    signal?: AbortSignal,
    protocolVersion?: string,
    deadline?: McpDeadline,
  ): Promise<Rpc | null> {
    signal?.throwIfAborted();
    const { method, id } = rpc;
    const params = object(rpc.params);
    if (typeof method !== "string") {
      if (
        typeof id !== "string" ||
        !("result" in rpc || "error" in rpc) ||
        ("result" in rpc && "error" in rpc)
      ) {
        return failure(
          isId(id) ? id : null,
          "INVALID_JSON_RPC",
          "Invalid JSON-RPC response",
          -32600,
        );
      }
      const question = this.questions.get(id);
      if (!question)
        return failure(id, "MCP_REQUEST_NOT_PENDING", "Unknown or completed MCP request", -32600);
      this.retire(question);
      await this.write({ ...rpc, id: question.id });
      return null;
    }
    if (!isId(id)) {
      if (method === "notifications/cancelled" || method === "$/cancelRequest") {
        const target = params?.requestId ?? params?.id;
        if (isId(target)) {
          const reason =
            typeof params?.reason === "string" ? params.reason : "MCP caller cancelled";
          for (const call of this.byOriginal.get(target) ?? [])
            this.cancel(call, reason, "REQUEST_CANCELLED");
          const question = typeof target === "string" ? this.questions.get(target) : undefined;
          if (question) {
            this.retire(question);
            await this.write(failure(question.id, "REQUEST_CANCELLED", reason, -32800));
          }
        }
      } else await this.write(rpc);
      return null;
    }
    if (method === "initialize") {
      this.capabilities = object(params?.capabilities) ?? {};
      if (typeof params?.protocolVersion === "string") this.version = params.protocolVersion;
    }

    const wireId = `lm_${randomUUID()}`;
    const budget = deadline ?? new McpDeadline(DEFAULT_LOCAL_MCP_TIMEOUT_MS);
    budget.signal.throwIfAborted();
    return new Promise<Rpc>((resolve, reject) => {
      const abort = () => this.cancel(call, "MCP caller disconnected", "REQUEST_CANCELLED");
      const expire = () =>
        this.cancel(call, "Local stdio MCP request timed out", budget.signal.reason.message);
      const call: Caller = {
        wireId,
        id,
        events,
        protocolVersion,
        resolve,
        reject,
        deadline: budget,
        progressToken: object(params?._meta)?.progressToken,
        cleanup: () => {
          signal?.removeEventListener("abort", abort);
          budget.signal.removeEventListener("abort", expire);
          if (!deadline) budget.stop();
        },
      };
      this.calls.set(wireId, call);
      const same = this.byOriginal.get(id) ?? new Set<Caller>();
      this.byOriginal.set(id, same.add(call));
      signal?.addEventListener("abort", abort, { once: true });
      budget.signal.addEventListener("abort", expire, { once: true });
      void this.write({ ...rpc, id: wireId }).catch((error) => {
        if (!this.calls.has(wireId)) return;
        this.release(call, "MCP write failed");
        reject(error);
      });
    });
  }
}
