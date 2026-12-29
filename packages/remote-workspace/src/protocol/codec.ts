import * as zlib from "node:zlib";
import {
  normalizeCodexAutoCompactWindow,
  type RemoteProviderLimitsRequest,
  type TrafficStatsSnapshot,
  type WireMessage,
} from "./types.ts";

/**
 * Binary envelope:
 *   byte 0: flags (0x00 = raw UTF-8 JSON, 0x01 = raw deflate compressed UTF-8 JSON)
 *   byte 1..N: payload
 * Strict 16 MiB cap on both raw and inflated frames to protect host memory.
 */
const FLAG_RAW = 0x00;
const FLAG_DEFLATE = 0x01;
const COMPRESS_THRESHOLD_BYTES = 512;
const HIGH_COMPRESS_THRESHOLD_BYTES = 16 * 1024;
export const MAX_WIRE_FRAME_BYTES = 16 * 1024 * 1024;

const KNOWN_MESSAGE_TYPES = new Set<string>([
  "hello",
  "hello.ack",
  "hello.error",
  "thread.open",
  "thread.open.ack",
  "turn.start",
  "turn.steer",
  "turn.interrupt",
  "thread.close",
  "approval.decision",
  "control.ack",
  "host.event",
  "event.ack",
  "lease.expired",
  "ws.rpc.req",
  "ws.rpc.res",
  "ws.rpc.cancel",
  "ws.approval.state",
  "ws.media.transfer",
  "ws.media.ack",
  "ws.hook.exec",
  "ws.hook.res",
  "ws.hook.cancel",
  "t3mcp.http.req",
  "t3mcp.http.interaction",
  "t3mcp.http.credit",
  "t3mcp.http.res",
  "t3mcp.http.head",
  "t3mcp.http.chunk",
  "t3mcp.http.end",
  "t3mcp.http.abort",
  "codex.proxy.open",
  "codex.proxy.open.ack",
  "codex.proxy.close",
  "codex.rpc.request",
  "codex.rpc.response",
  "codex.rpc.notify",
  "codex.rpc.server_request",
  "codex.rpc.server_response",
  "codex.rpc.server_response_ack",
  "codex.rpc.terminated",
  "claude.proxy.open",
  "claude.proxy.open.ack",
  "claude.proxy.close",
  "claude.stdio.in",
  "claude.stdio.out",
  "claude.proxy.terminated",
  "agy.proxy.open",
  "agy.proxy.open.ack",
  "agy.proxy.close",
  "agy.stdio.in",
  "agy.stdio.out",
  "agy.proxy.terminated",
  "ping",
  "pong",
]);

export class TrafficMeter {
  private stats: TrafficStatsSnapshot = {
    txRawBytes: 0,
    txWireBytes: 0,
    rxRawBytes: 0,
    rxWireBytes: 0,
    txFrames: 0,
    rxFrames: 0,
    compressedFrames: 0,
    rpcCalls: 0,
    rpcBytesOut: 0,
    rpcBytesIn: 0,
  };

  recordTx(rawBytes: number, wireBytes: number, compressed: boolean, isRpc = false): void {
    this.stats.txRawBytes += rawBytes;
    this.stats.txWireBytes += wireBytes;
    this.stats.txFrames += 1;
    if (compressed) this.stats.compressedFrames += 1;
    if (isRpc) this.stats.rpcBytesOut += wireBytes;
  }

  recordRx(rawBytes: number, wireBytes: number, isRpc = false): void {
    this.stats.rxRawBytes += rawBytes;
    this.stats.rxWireBytes += wireBytes;
    this.stats.rxFrames += 1;
    if (isRpc) this.stats.rpcBytesIn += wireBytes;
  }

  recordRpcCall(): void {
    this.stats.rpcCalls += 1;
  }

  snapshot(): TrafficStatsSnapshot {
    return { ...this.stats };
  }
}

/** Provider limits use the sync HTTP endpoint, including on older hosts. */
export function encodeProviderLimitsQuery(opts: RemoteProviderLimitsRequest = {}): string {
  const query = new URLSearchParams();
  if (opts.engine) query.set("engine", opts.engine);
  if (opts.accountId) query.set("accountId", opts.accountId);
  if (opts.resolveDefault) query.set("resolveDefault", "1");
  if (opts.fresh ?? opts.refresh) {
    query.set("refresh", "1");
    if (opts.recoverFromFailedAt) query.set("recoverFromFailedAt", opts.recoverFromFailedAt);
  }
  return query.size ? `?${query}` : "";
}

export function encodeWireMessage(
  msg: WireMessage,
  opts?: { compress?: boolean; meter?: TrafficMeter },
): Buffer {
  const jsonBuf = Buffer.from(JSON.stringify(msg), "utf8");
  // Account for 1-byte wire envelope flag so emitted frames NEVER exceed MAX_WIRE_FRAME_BYTES! (Fixes P1-11!)
  if (jsonBuf.length + 1 > MAX_WIRE_FRAME_BYTES) {
    throw new Error(`Outgoing message exceeds max frame size (${MAX_WIRE_FRAME_BYTES} bytes)`);
  }
  const isRpc = msg.type === "ws.rpc.req" || msg.type === "ws.rpc.res";
  const allowCompress = opts?.compress !== false && jsonBuf.length >= COMPRESS_THRESHOLD_BYTES;

  if (allowCompress) {
    const level = jsonBuf.length >= HIGH_COMPRESS_THRESHOLD_BYTES ? 4 : zlib.constants.Z_BEST_SPEED;
    const deflated = zlib.deflateRawSync(jsonBuf, { level });
    if (deflated.length + 1 < jsonBuf.length) {
      const frame = Buffer.allocUnsafe(deflated.length + 1);
      frame[0] = FLAG_DEFLATE;
      deflated.copy(frame, 1);
      opts?.meter?.recordTx(jsonBuf.length, frame.length, true, isRpc);
      return frame;
    }
  }

  const frame = Buffer.allocUnsafe(jsonBuf.length + 1);
  frame[0] = FLAG_RAW;
  jsonBuf.copy(frame, 1);
  opts?.meter?.recordTx(jsonBuf.length, frame.length, false, isRpc);
  return frame;
}

export function decodeWireMessage(
  data: Buffer | ArrayBuffer | Buffer[] | string,
  meter?: TrafficMeter,
): WireMessage {
  let buf: Buffer;
  if (typeof data === "string") {
    buf = Buffer.from(data, "utf8");
    if (buf.length > MAX_WIRE_FRAME_BYTES) {
      throw new Error("Incoming text frame exceeds limit");
    }
    const parsed = validateWireObject(JSON.parse(data));
    const isRpc = parsed.type === "ws.rpc.req" || parsed.type === "ws.rpc.res";
    meter?.recordRx(buf.length, buf.length, isRpc);
    return parsed;
  } else if (Buffer.isBuffer(data)) {
    buf = data;
  } else if (Array.isArray(data)) {
    buf = Buffer.concat(data);
  } else {
    buf = Buffer.from(data);
  }

  if (buf.length < 2) {
    throw new Error("Wire frame too short");
  }
  if (buf.length > MAX_WIRE_FRAME_BYTES) {
    throw new Error("Incoming wire frame exceeds max size");
  }

  const flag = buf[0];
  const payload = buf.subarray(1);
  let jsonBuf: Buffer;
  if (flag === FLAG_RAW) {
    jsonBuf = payload;
  } else if (flag === FLAG_DEFLATE) {
    jsonBuf = zlib.inflateRawSync(payload, { maxOutputLength: MAX_WIRE_FRAME_BYTES });
  } else if (flag === 0x7b /* '{' plain JSON fallback */) {
    jsonBuf = buf;
  } else {
    throw new Error(`Unsupported wire frame flag: 0x${flag?.toString(16)}`);
  }

  const parsed = validateWireObject(JSON.parse(jsonBuf.toString("utf8")));
  const isRpc = parsed.type === "ws.rpc.req" || parsed.type === "ws.rpc.res";
  meter?.recordRx(jsonBuf.length, buf.length, isRpc);
  return parsed;
}

function reqStr(obj: Record<string, unknown>, field: string, type: string): void {
  if (typeof obj[field] !== "string" || obj[field].length === 0) {
    throw new Error(`Wire message "${type}" missing required string field "${field}"`);
  }
}

function reqNum(obj: Record<string, unknown>, field: string, type: string): void {
  if (typeof obj[field] !== "number" || !Number.isFinite(obj[field])) {
    throw new Error(`Wire message "${type}" missing required finite number field "${field}"`);
  }
}

const VALID_RUNTIME_MODES = new Set<string>([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
const VALID_ENGINES = new Set<string>(["codex", "claude"]);

function reqPosInt(obj: Record<string, unknown>, field: string, type: string): void {
  const v = obj[field];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
    throw new Error(`Wire message "${type}" requires positive integer field "${field}"`);
  }
}

function reqNonNegInt(obj: Record<string, unknown>, field: string, type: string): void {
  const v = obj[field];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    throw new Error(`Wire message "${type}" requires non-negative integer field "${field}"`);
  }
}

function validateApprovalPolicy(obj: Record<string, unknown>, type: string): void {
  const choices = obj.allowedDecisions;
  if (
    choices !== undefined &&
    (!Array.isArray(choices) ||
      !choices.length ||
      choices.some(
        (value) => value !== "accept" && value !== "acceptForSession" && value !== "decline",
      ))
  ) {
    throw new Error(`Invalid approval decisions on ${type}`);
  }
  if (obj.approvalTimeoutMs !== undefined) {
    reqPosInt(obj, "approvalTimeoutMs", type);
    if (Number(obj.approvalTimeoutMs) > 2_147_483_647) throw new Error("Invalid approval timeout");
  }
}

function validateWireObject(raw: unknown): WireMessage {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Wire message must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const type = obj.type;
  if (typeof type !== "string" || !KNOWN_MESSAGE_TYPES.has(type)) {
    throw new Error(`Unknown wire message type: ${String(type)}`);
  }

  switch (type) {
    case "hello":
      reqPosInt(obj, "protocolVersion", type);
      reqStr(obj, "deviceId", type);
      reqStr(obj, "token", type);
      if (
        !obj.capabilities ||
        typeof obj.capabilities !== "object" ||
        Array.isArray(obj.capabilities)
      ) {
        throw new Error('Wire message "hello" missing capabilities object');
      }
      if (obj.resume !== undefined) {
        if (!Array.isArray(obj.resume)) {
          throw new Error('Wire message "hello" resume field must be an array');
        }
        for (const item of obj.resume) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            throw new Error('Wire message "hello" resume entry must be an object');
          }
          const r = item as Record<string, unknown>;
          reqStr(r, "threadId", "hello.resume");
          reqStr(r, "workspaceId", "hello.resume");
          reqStr(r, "leaseId", "hello.resume");
          reqPosInt(r, "leaseGeneration", "hello.resume");
          reqNonNegInt(r, "lastAckSeq", "hello.resume");
        }
      }
      break;
    case "thread.open":
      reqStr(obj, "requestId", type);
      reqStr(obj, "threadId", type);
      reqStr(obj, "engine", type);
      if (!VALID_ENGINES.has(String(obj.engine))) {
        throw new Error(`Wire message "thread.open" invalid engine: ${String(obj.engine)}`);
      }
      reqStr(obj, "workspaceId", type);
      reqStr(obj, "runtimeMode", type);
      if (!VALID_RUNTIME_MODES.has(String(obj.runtimeMode))) {
        throw new Error(
          `Wire message "thread.open" invalid runtimeMode: ${String(obj.runtimeMode)}`,
        );
      }
      if (!Array.isArray(obj.roots)) {
        throw new Error('Wire message "thread.open" missing roots array');
      }
      break;
    case "turn.start":
      reqStr(obj, "requestId", type);
      reqStr(obj, "threadId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      reqStr(obj, "turnId", type);
      if (typeof obj.text !== "string") {
        throw new Error('Wire message "turn.start" missing string text');
      }
      break;
    case "turn.steer":
      reqStr(obj, "requestId", type);
      reqStr(obj, "threadId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      reqStr(obj, "turnId", type);
      if (typeof obj.text !== "string") {
        throw new Error('Wire message "turn.steer" missing string text');
      }
      break;
    case "turn.interrupt":
    case "thread.close":
    case "codex.proxy.close":
      reqStr(obj, "requestId", type);
      reqStr(obj, "threadId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      break;
    case "event.ack":
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      reqPosInt(obj, "seq", type);
      break;
    case "lease.expired":
      reqStr(obj, "threadId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      break;
    case "ws.rpc.req":
      validateApprovalPolicy(obj, type);
      reqStr(obj, "rpcId", type);
      reqStr(obj, "opId", type);
      reqStr(obj, "threadId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      reqStr(obj, "workspaceId", type);
      reqStr(obj, "tool", type);
      if (
        obj.args !== undefined &&
        (typeof obj.args !== "object" || obj.args === null || Array.isArray(obj.args))
      ) {
        throw new Error('Wire message "ws.rpc.req" args must be an object');
      }
      break;
    case "ws.rpc.res":
      reqStr(obj, "rpcId", type);
      reqStr(obj, "opId", type);
      if (typeof obj.ok !== "boolean") {
        throw new Error('Wire message "ws.rpc.res" missing boolean ok');
      }
      break;
    case "ws.approval.state":
      reqStr(obj, "requestId", type);
      if (obj.state !== "waiting" && obj.state !== "approved") {
        throw new Error('Wire message "ws.approval.state" invalid decision stage');
      }
      break;
    case "ws.rpc.cancel":
      reqStr(obj, "opId", type);
      reqStr(obj, "threadId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      break;
    case "t3mcp.http.req":
      reqStr(obj, "reqId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      reqStr(obj, "routeId", type);
      if (obj.responseWindowBytes !== undefined) reqPosInt(obj, "responseWindowBytes", type);
      if (obj.timeoutMs !== undefined) reqPosInt(obj, "timeoutMs", type);
      if (obj.method !== "GET" && obj.method !== "POST" && obj.method !== "DELETE") {
        throw new Error('Wire message "t3mcp.http.req" has invalid HTTP method');
      }
      break;
    case "t3mcp.http.interaction":
      reqStr(obj, "reqId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      if (typeof obj.waiting !== "boolean") throw new Error("Invalid MCP interaction state");
      break;
    case "t3mcp.http.credit":
      reqStr(obj, "reqId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      reqPosInt(obj, "consumedBytes", type);
      break;
    case "t3mcp.http.res":
      reqStr(obj, "reqId", type);
      if (typeof obj.ok !== "boolean" || typeof obj.status !== "number") {
        throw new Error('Wire message "t3mcp.http.res" missing ok/status');
      }
      break;
    case "t3mcp.http.head":
      reqStr(obj, "reqId", type);
      if (
        typeof obj.ok !== "boolean" ||
        typeof obj.status !== "number" ||
        !Number.isInteger(obj.status) ||
        obj.status < 100 ||
        obj.status > 599
      ) {
        throw new Error('Wire message "t3mcp.http.head" invalid ok/status');
      }
      if (obj.headers !== undefined) {
        if (!obj.headers || typeof obj.headers !== "object" || Array.isArray(obj.headers)) {
          throw new Error('Wire message "t3mcp.http.head" invalid headers');
        }
        for (const [hk, hv] of Object.entries(obj.headers as Record<string, unknown>)) {
          if (
            typeof hk !== "string" ||
            typeof hv !== "string" ||
            /[\r\n]/.test(hk) ||
            /[\r\n]/.test(hv)
          ) {
            throw new Error('Wire message "t3mcp.http.head" contains invalid header entry');
          }
        }
      }
      break;
    case "t3mcp.http.chunk":
      reqStr(obj, "reqId", type);
      reqStr(obj, "chunkBase64", type);
      break;
    case "t3mcp.http.end":
      reqStr(obj, "reqId", type);
      if (typeof obj.ok !== "boolean") {
        throw new Error('Wire message "t3mcp.http.end" missing boolean ok');
      }
      break;
    case "t3mcp.http.abort":
      reqStr(obj, "reqId", type);
      if (obj.leaseId !== undefined) reqStr(obj, "leaseId", type);
      if (obj.leaseGeneration !== undefined) reqPosInt(obj, "leaseGeneration", type);
      break;
    case "ws.media.transfer":
      reqStr(obj, "transferId", type);
      if (
        obj.phase !== "start" &&
        obj.phase !== "chunk" &&
        obj.phase !== "commit" &&
        obj.phase !== "abort"
      ) {
        throw new Error('Wire message "ws.media.transfer" invalid phase');
      }
      if (obj.phase === "start") {
        validateApprovalPolicy(obj, type);
        reqStr(obj, "threadId", type);
        reqStr(obj, "leaseId", type);
        reqPosInt(obj, "leaseGeneration", type);
        reqStr(obj, "workspaceId", type);
        reqStr(obj, "path", type);
        if (obj.opId !== undefined && (typeof obj.opId !== "string" || obj.opId.length === 0)) {
          throw new Error('Wire message "ws.media.transfer" start invalid opId');
        }
        if (
          obj.resourceFingerprint !== undefined &&
          (typeof obj.resourceFingerprint !== "string" ||
            obj.resourceFingerprint.length === 0 ||
            obj.resourceFingerprint.length > 128)
        ) {
          throw new Error('Wire message "ws.media.transfer" start invalid resourceFingerprint');
        }
        if (obj.overwrite !== undefined && typeof obj.overwrite !== "boolean") {
          throw new Error('Wire message "ws.media.transfer" start overwrite must be boolean');
        }
        if (obj.mimeType !== undefined && typeof obj.mimeType !== "string") {
          throw new Error('Wire message "ws.media.transfer" start mimeType must be string');
        }
        if (
          typeof obj.expectedBytes !== "number" ||
          !Number.isInteger(obj.expectedBytes) ||
          obj.expectedBytes <= 0 ||
          obj.expectedBytes > 120 * 1024 * 1024
        ) {
          throw new Error(
            'Wire message "ws.media.transfer" start requires valid expectedBytes > 0',
          );
        }
      } else if (obj.phase === "chunk") {
        reqStr(obj, "dataBase64", type);
        if (
          typeof obj.seq !== "number" ||
          !Number.isInteger(obj.seq) ||
          obj.seq < 0 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(String(obj.dataBase64)) ||
          String(obj.dataBase64).length % 4 !== 0
        ) {
          throw new Error('Wire message "ws.media.transfer" chunk missing valid seq or base64');
        }
      } else if (obj.phase === "commit") {
        if (
          typeof obj.expectedBytes !== "number" ||
          !Number.isInteger(obj.expectedBytes) ||
          obj.expectedBytes <= 0 ||
          obj.expectedBytes > 120 * 1024 * 1024
        ) {
          throw new Error(
            'Wire message "ws.media.transfer" commit requires valid expectedBytes > 0',
          );
        }
        if (typeof obj.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(obj.sha256)) {
          throw new Error('Wire message "ws.media.transfer" commit requires valid 64-hex sha256');
        }
      } else if (obj.phase === "abort") {
        if (obj.reason !== undefined && typeof obj.reason !== "string") {
          throw new Error('Wire message "ws.media.transfer" abort reason must be string');
        }
      }
      break;
    case "ws.media.ack":
      reqStr(obj, "transferId", type);
      if (typeof obj.ok !== "boolean") {
        throw new Error('Wire message "ws.media.ack" missing boolean ok');
      }
      if (obj.replayed !== undefined && typeof obj.replayed !== "boolean") {
        throw new Error('Wire message "ws.media.ack" invalid replayed flag');
      }
      break;
    case "ws.hook.exec":
      reqStr(obj, "reqId", type);
      reqStr(obj, "threadId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      reqStr(obj, "hookId", type);
      reqStr(obj, "event", type);
      reqStr(obj, "engine", type);
      if (typeof obj.payloadJson !== "string") {
        throw new Error('Wire message "ws.hook.exec" missing string payloadJson');
      }
      reqPosInt(obj, "timeoutMs", type);
      break;
    case "ws.hook.res":
      reqStr(obj, "reqId", type);
      if (typeof obj.ok !== "boolean") {
        throw new Error('Wire message "ws.hook.res" missing boolean ok');
      }
      if (typeof obj.exitCode !== "number" || !Number.isInteger(obj.exitCode)) {
        throw new Error('Wire message "ws.hook.res" missing integer exitCode');
      }
      if (typeof obj.stdout !== "string" || typeof obj.stderr !== "string") {
        throw new Error('Wire message "ws.hook.res" missing string stdout/stderr');
      }
      break;
    case "ws.hook.cancel":
      reqStr(obj, "reqId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      break;
    case "codex.proxy.open":
      reqStr(obj, "requestId", type);
      reqStr(obj, "threadId", type);
      reqStr(obj, "workspaceId", type);
      reqStr(obj, "runtimeMode", type);
      if (!VALID_RUNTIME_MODES.has(String(obj.runtimeMode))) {
        throw new Error(
          `Wire message "codex.proxy.open" invalid runtimeMode: ${String(obj.runtimeMode)}`,
        );
      }
      if (!Array.isArray(obj.roots)) {
        throw new Error('Wire message "codex.proxy.open" missing roots array');
      }
      if (
        obj.autoCompactWindow !== undefined &&
        normalizeCodexAutoCompactWindow(obj.autoCompactWindow) === undefined
      ) {
        throw new Error(
          'Wire message "codex.proxy.open" invalid autoCompactWindow (expected integer 100000..1000000)',
        );
      }
      break;
    case "codex.rpc.request":
      reqStr(obj, "rpcId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      reqStr(obj, "method", type);
      break;
    case "codex.rpc.response":
      reqStr(obj, "rpcId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      if (typeof obj.ok !== "boolean") {
        throw new Error('Wire message "codex.rpc.response" missing boolean ok');
      }
      break;
    case "codex.rpc.notify":
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      reqStr(obj, "method", type);
      if (obj.seq !== undefined) reqPosInt(obj, "seq", type);
      break;
    case "codex.rpc.server_request":
      reqPosInt(obj, "seq", type);
      reqStr(obj, "serverRequestId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      reqStr(obj, "method", type);
      break;
    case "codex.rpc.server_response":
      reqStr(obj, "serverRequestId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      if (typeof obj.ok !== "boolean") {
        throw new Error('Wire message "codex.rpc.server_response" missing boolean ok');
      }
      break;
    case "codex.rpc.server_response_ack":
      reqStr(obj, "serverRequestId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      break;
    case "codex.rpc.terminated":
      reqPosInt(obj, "seq", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      break;
    case "claude.proxy.open":
      reqStr(obj, "requestId", type);
      reqStr(obj, "threadId", type);
      reqStr(obj, "workspaceId", type);
      if (typeof obj.runtimeMode !== "string" || !VALID_RUNTIME_MODES.has(obj.runtimeMode)) {
        throw new Error('Wire message "claude.proxy.open" has invalid runtimeMode');
      }
      if (!Array.isArray(obj.roots)) {
        throw new Error('Wire message "claude.proxy.open" missing roots array');
      }
      break;
    case "claude.proxy.open.ack":
      reqStr(obj, "requestId", type);
      reqStr(obj, "threadId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      if (obj.accountId !== undefined) reqStr(obj, "accountId", type);
      if (obj.accountEmail !== undefined) reqStr(obj, "accountEmail", type);
      break;
    case "claude.proxy.close":
      reqStr(obj, "requestId", type);
      reqStr(obj, "threadId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      break;
    case "claude.stdio.in":
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      break;
    case "claude.stdio.out":
      reqPosInt(obj, "seq", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      if (obj.stream !== "stdout" && obj.stream !== "stderr") {
        throw new Error('Wire message "claude.stdio.out" has invalid stream');
      }
      if (typeof obj.line !== "string") {
        throw new Error('Wire message "claude.stdio.out" missing line string');
      }
      break;
    case "claude.proxy.terminated":
      reqPosInt(obj, "seq", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      break;
    case "agy.proxy.open":
      reqStr(obj, "requestId", type);
      reqStr(obj, "threadId", type);
      reqStr(obj, "workspaceId", type);
      if (typeof obj.runtimeMode !== "string" || !VALID_RUNTIME_MODES.has(obj.runtimeMode)) {
        throw new Error('Wire message "agy.proxy.open" has invalid runtimeMode');
      }
      if (!Array.isArray(obj.roots)) {
        throw new Error('Wire message "agy.proxy.open" missing roots array');
      }
      if (obj.mode !== undefined && obj.mode !== "acp" && obj.mode !== "login") {
        throw new Error('Wire message "agy.proxy.open" has invalid mode');
      }
      break;
    case "agy.proxy.open.ack":
      reqStr(obj, "requestId", type);
      reqStr(obj, "threadId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      break;
    case "agy.proxy.close":
      reqStr(obj, "requestId", type);
      reqStr(obj, "threadId", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      break;
    case "agy.stdio.in":
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      break;
    case "agy.stdio.out":
      reqPosInt(obj, "seq", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      if (obj.stream !== "stdout" && obj.stream !== "stderr") {
        throw new Error('Wire message "agy.stdio.out" has invalid stream');
      }
      if (typeof obj.line !== "string") {
        throw new Error('Wire message "agy.stdio.out" missing line string');
      }
      break;
    case "agy.proxy.terminated":
      reqPosInt(obj, "seq", type);
      reqStr(obj, "leaseId", type);
      reqPosInt(obj, "leaseGeneration", type);
      break;
    case "ping":
    case "pong":
      reqNum(obj, "ts", type);
      break;
    default:
      break;
  }

  return raw as WireMessage;
}

/**
 * Bounded sequence-indexed buffer with BOTH count cap AND byte cap for gapless reconnect replay.
 * Tracks eviction watermarks so reconnect can report `gapDetected` instead of silently dropping events!
 */
export class SequenceReplayBuffer<T extends { seq: number }> {
  private readonly items: Array<{ item: T; approxBytes: number }> = [];
  private readonly maxItems: number;
  private readonly maxBytes: number;
  private currentBytes = 0;
  private nextSeq = 1;
  private highestEvictedSeq = 0;

  constructor(maxItems = 1000, maxBytes = 2 * 1024 * 1024) {
    this.maxItems = maxItems;
    this.maxBytes = maxBytes;
  }

  allocateSeq(): number {
    return this.nextSeq++;
  }

  push(item: T): boolean {
    const approxBytes = Buffer.byteLength(JSON.stringify(item), "utf8");
    // Single oversized frame must NOT lodge in buffer indefinitely (Fixes P0-R6!)
    if (approxBytes > this.maxBytes) {
      if (item.seq > this.highestEvictedSeq) {
        this.highestEvictedSeq = item.seq;
      }
      return false;
    }
    this.items.push({ item, approxBytes });
    this.currentBytes += approxBytes;
    while (
      this.items.length > 0 &&
      (this.items.length > this.maxItems || this.currentBytes > this.maxBytes)
    ) {
      const removed = this.items.shift()!;
      this.currentBytes -= removed.approxBytes;
      if (removed.item.seq > this.highestEvictedSeq) {
        this.highestEvictedSeq = removed.item.seq;
      }
    }
    return true;
  }

  /** Capacity eviction must preserve the gap marker, unlike a confirmed ACK. */
  evictBefore(seq: number): void {
    while (this.items.length && this.items[0]!.item.seq < seq) {
      const removed = this.items.shift()!;
      this.currentBytes -= removed.approxBytes;
      this.highestEvictedSeq = Math.max(this.highestEvictedSeq, removed.item.seq);
    }
  }

  ackUpTo(seq: number): void {
    while (this.items.length > 0 && this.items[0]!.item.seq <= seq) {
      const removed = this.items.shift()!;
      this.currentBytes -= removed.approxBytes;
    }
  }

  since(lastAckSeq: number): T[] {
    return this.items.filter((e) => e.item.seq > lastAckSeq).map((e) => e.item);
  }

  sinceWithMeta(lastAckSeq: number): {
    items: T[];
    gapDetected: boolean;
    droppedBeforeSeq?: number;
  } {
    const items = this.since(lastAckSeq);
    const gapDetected = this.highestEvictedSeq > lastAckSeq;
    const earliest = this.items[0]?.item.seq ?? this.nextSeq;
    return {
      items,
      gapDetected,
      ...(gapDetected ? { droppedBeforeSeq: earliest } : {}),
    };
  }

  get currentSeq(): number {
    return this.nextSeq - 1;
  }

  get earliestAvailableSeq(): number {
    return this.items[0]?.item.seq ?? this.nextSeq;
  }

  get bufferedBytes(): number {
    return this.currentBytes;
  }
}
