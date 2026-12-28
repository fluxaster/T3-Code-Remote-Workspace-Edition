import * as http from "node:http";
import * as net from "node:net";
import * as tls from "node:tls";

export interface EgressGuardOptions {
  /** Upstream proxy URL, e.g. socks5h://127.0.0.1:1080 or http://127.0.0.1:7890 */
  proxyUrl?: string;
  /**
   * Hard fail-closed expected public exit IP (e.g. "203.0.113.10").
   * When set, EgressGuard refuses to start or authorize any Agent process unless
   * live verification through `proxyUrl` returns this EXACT IP.
   */
  requireExitIp?: string;
  /** Re-verification TTL in milliseconds (default 180s) */
  verifyTtlMs?: number;
  /** Background keep-alive re-verification interval in milliseconds (default 60s; 0 disables) */
  backgroundCheckIntervalMs?: number;
  /** Verification timeout per probe endpoint in milliseconds (default 8000ms) */
  verifyTimeoutMs?: number;
  /** Bidirectional idle timeout for bridge tunnels in milliseconds (default 30 min) */
  socketIdleTimeoutMs?: number;
  /** Override probe endpoints (default ipify + icanhazip + AWS checkip + ifconfig.me) */
  checkEndpoints?: ReadonlyArray<{ host: string; port: number; path: string }>;
  /** Optional custom verifier for deterministic unit tests */
  customVerifier?: (httpProxyUrl: string) => Promise<string>;
  /** Callback invoked when background monitoring detects exit IP drift or sustained proxy failure (Fixes P0-01!) */
  onEgressViolation?: (reason: string) => void;
  /** Callback invoked when a transient unreachable probe occurs below the violation threshold */
  onEgressWarning?: (reason: string) => void;
  /** Consecutive unreachable/timeout probes required before firing onEgressViolation (default 3; IP drift ALWAYS fires immediately) */
  maxConsecutiveUnreachableProbes?: number;
  /** Delay before quick re-probe after a transient unreachable probe in background monitor (default 5000ms) */
  unreachableRetryDelayMs?: number;
}

export interface EgressStatus {
  enabled: boolean;
  /** Redacted proxy address (never exposes username/password credentials — Fixes P1-03!) */
  proxyUrl: string | null;
  httpBridgeUrl: string | null;
  requireExitIp: string | null;
  verified: boolean;
  /** True when a previously verified proxy has aged past verifyTtlMs and awaits re-check */
  stale: boolean;
  /** True when recent transient unreachable probe(s) occurred below the violation threshold */
  degraded: boolean;
  /** Number of consecutive unreachable/timeout probes since last verified response */
  consecutiveUnreachable: number;
  lastVerifiedIp: string | null;
  lastVerifiedAtMs: number | null;
  lastError?: string | null;
}

interface ParsedProxy {
  protocol: "socks5" | "http";
  host: string;
  port: number;
  username?: string;
  password?: string;
  rawUrl: string;
  redactedUrl: string;
}

const DEFAULT_CHECK_ENDPOINTS: ReadonlyArray<{ host: string; port: number; path: string }> = [
  { host: "api.ipify.org", port: 443, path: "/" },
  { host: "icanhazip.com", port: 443, path: "/" },
  { host: "checkip.amazonaws.com", port: 443, path: "/" },
  { host: "ifconfig.me", port: 443, path: "/ip" },
];

const STRICT_PORT_RE = /^\d{1,5}$/;

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function parseProxyUrl(raw: string): ParsedProxy {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid egress proxy URL");
  }
  const proto = parsed.protocol.toLowerCase();
  const cleanHost = stripIpv6Brackets(parsed.hostname);
  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  if (username !== undefined && Buffer.byteLength(username, "utf8") > 255) {
    throw new Error("Egress proxy username exceeds RFC 1929 255-byte limit");
  }
  if (password !== undefined && Buffer.byteLength(password, "utf8") > 255) {
    throw new Error("Egress proxy password exceeds RFC 1929 255-byte limit");
  }

  if (proto === "socks5:" || proto === "socks5h:") {
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 1080;
    if (!cleanHost || !Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error("Invalid SOCKS5 proxy host/port");
    }
    return {
      protocol: "socks5",
      host: cleanHost,
      port,
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      rawUrl: trimmed,
      redactedUrl: `${proto}//${formatHostForUrl(cleanHost)}:${port}`,
    };
  }
  if (proto === "http:") {
    // URL("http://localhost:80").port is "" in WHATWG URL spec! Default port for http: MUST be 80 (Fixes P1-02!).
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
    if (!cleanHost || !Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error("Invalid HTTP proxy host/port");
    }
    return {
      protocol: "http",
      host: cleanHost,
      port,
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      rawUrl: trimmed,
      redactedUrl: `http://${formatHostForUrl(cleanHost)}:${port}`,
    };
  }
  throw new Error(
    `Unsupported egress proxy protocol "${parsed.protocol}" (expected socks5h://, socks5://, or http://)`,
  );
}

function parseConnectAuthority(authority: string): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx < 0 || trimmed[closeIdx + 1] !== ":") return null;
    const host = trimmed.slice(1, closeIdx);
    const portStr = trimmed.slice(closeIdx + 2);
    if (!STRICT_PORT_RE.test(portStr)) return null;
    const port = Number.parseInt(portStr, 10);
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host, port };
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx <= 0) return null;
  const host = trimmed.slice(0, colonIdx);
  const portStr = trimmed.slice(colonIdx + 1);
  if (!STRICT_PORT_RE.test(portStr)) return null;
  const port = Number.parseInt(portStr, 10);
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

/**
 * Encodes a target address into RFC 1928 ATYP + DST.ADDR bytes:
 *  - IPv4 literal -> ATYP 0x01 (4 bytes)
 *  - IPv6 literal -> ATYP 0x04 (16 bytes)
 *  - Domain name  -> ATYP 0x03 (remote DNS resolution on SOCKS5 exit, zero local DNS leak)
 */
function encodeSocks5Address(targetHost: string): Buffer {
  const clean = stripIpv6Brackets(targetHost.trim());
  const ipKind = net.isIP(clean);
  if (ipKind === 4) {
    const parts = clean.split(".").map((p) => Number.parseInt(p, 10));
    return Buffer.from([0x01, parts[0]!, parts[1]!, parts[2]!, parts[3]!]);
  }
  if (ipKind === 6) {
    // Expand IPv6 into 8 16-bit groups (supports :: compression and IPv4-mapped suffix)
    const out = Buffer.alloc(17);
    out[0] = 0x04;
    let addr = clean;
    const lastColon = addr.lastIndexOf(":");
    if (lastColon >= 0 && addr.slice(lastColon + 1).includes(".")) {
      const v4 = addr
        .slice(lastColon + 1)
        .split(".")
        .map((p) => Number.parseInt(p, 10));
      const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
      const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
      addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
    }
    const halves = addr.split("::");
    const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
    const right = halves.length > 1 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
    const missing = 8 - (left.length + right.length);
    const groups = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right];
    if (groups.length !== 8) {
      throw new Error(`Malformed IPv6 target address: ${targetHost}`);
    }
    for (let i = 0; i < 8; i++) {
      out.writeUInt16BE(Number.parseInt(groups[i]!, 16), 1 + i * 2);
    }
    return out;
  }
  const hostBuf = Buffer.from(clean, "utf8");
  if (hostBuf.length === 0 || hostBuf.length > 255) {
    throw new Error(`Invalid target hostname length for SOCKS5: ${targetHost}`);
  }
  return Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
}

export function normalizeIpAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const kind = net.isIP(trimmed);
  if (kind === 4) {
    return trimmed;
  }
  if (kind === 6) {
    let addr = trimmed.toLowerCase();
    const lastColon = addr.lastIndexOf(":");
    if (lastColon >= 0 && addr.slice(lastColon + 1).includes(".")) {
      const v4 = addr
        .slice(lastColon + 1)
        .split(".")
        .map((p) => Number.parseInt(p, 10));
      if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
      const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
      const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
      addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
    }
    const halves = addr.split("::");
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
    const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
    if (groups.length !== 8) return null;
    const expanded: string[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      expanded.push(Number.parseInt(g, 16).toString(16).padStart(4, "0"));
    }
    return expanded.join(":");
  }
  return null;
}

function decodeChunkedBodyStrict(raw: Buffer): Buffer {
  const parts: Buffer[] = [];
  let pos = 0;
  while (pos < raw.length) {
    const crlf = raw.indexOf("\r\n", pos);
    if (crlf < 0) {
      throw new Error("Truncated chunked HTTP response (missing chunk size CRLF)");
    }
    const sizeHex = raw.subarray(pos, crlf).toString("ascii").split(";")[0]!.trim();
    if (!/^[0-9a-fA-F]+$/.test(sizeHex)) {
      throw new Error("Malformed chunked HTTP response size");
    }
    const size = Number.parseInt(sizeHex, 16);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error("Invalid chunked HTTP response size");
    }
    const dataStart = crlf + 2;
    if (size === 0) {
      // Fixes P2-R3-01: Parse trailer lines strictly; stop at first empty CRLF and forbid trailing garbage!
      let cursor = dataStart;
      while (cursor < raw.length) {
        const lineEnd = raw.indexOf("\r\n", cursor);
        if (lineEnd < 0) {
          throw new Error("Truncated chunked HTTP response trailer");
        }
        if (lineEnd === cursor) {
          if (lineEnd + 2 !== raw.length) {
            throw new Error("Malformed chunked HTTP response: trailing data after terminal CRLF");
          }
          return Buffer.concat(parts);
        }
        const trailerLine = raw.subarray(cursor, lineEnd).toString("latin1");
        if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+:[^\r\n]*$/.test(trailerLine)) {
          throw new Error("Malformed chunked HTTP response trailer field");
        }
        cursor = lineEnd + 2;
      }
      throw new Error("Truncated chunked HTTP response (missing terminal CRLF)");
    }
    const dataEnd = dataStart + size;
    if (dataEnd + 2 > raw.length || raw[dataEnd] !== 0x0d || raw[dataEnd + 1] !== 0x0a) {
      throw new Error("Truncated chunked HTTP response (incomplete chunk payload)");
    }
    parts.push(raw.subarray(dataStart, dataEnd));
    pos = dataEnd + 2;
  }
  throw new Error("Truncated chunked HTTP response (missing 0-byte terminal chunk)");
}

export function parseHttpProbeBodyStrict(rawResp: Buffer, targetHost: string): string {
  const sep = rawResp.indexOf("\r\n\r\n");
  if (sep < 0) {
    throw new Error(`Malformed HTTP response from ${targetHost}`);
  }
  const rawHeaders = rawResp.subarray(0, sep).toString("latin1");
  const firstCrlf = rawHeaders.indexOf("\r\n");
  const statusLine = firstCrlf >= 0 ? rawHeaders.slice(0, firstCrlf) : rawHeaders;
  if (!/^HTTP\/1\.[01]\s+200\b/.test(statusLine)) {
    throw new Error(`Unexpected probe HTTP status from ${targetHost}: ${statusLine}`);
  }
  let bodyBuf = rawResp.subarray(sep + 4);
  if (/^transfer-encoding:\s*chunked\b/im.test(rawHeaders)) {
    bodyBuf = decodeChunkedBodyStrict(bodyBuf);
  } else {
    // Fixes P1-R2-02: Reject conflicting duplicate Content-Length headers and require EXACT body length match (no silent slicing!)
    const clMatches = [...rawHeaders.matchAll(/^content-length:\s*([^\r\n]+)$/gim)];
    if (clMatches.length > 0) {
      let expectedLen: number | null = null;
      for (const m of clMatches) {
        const valStr = m[1]!.trim();
        if (!/^\d+$/.test(valStr)) {
          throw new Error(`Invalid Content-Length header from ${targetHost}: ${valStr}`);
        }
        const parsedLen = Number.parseInt(valStr, 10);
        if (!Number.isSafeInteger(parsedLen) || parsedLen < 0) {
          throw new Error(`Out-of-range Content-Length header from ${targetHost}: ${valStr}`);
        }
        if (expectedLen !== null && expectedLen !== parsedLen) {
          throw new Error(`Conflicting Content-Length headers from ${targetHost}`);
        }
        expectedLen = parsedLen;
      }
      if (expectedLen !== null && bodyBuf.length !== expectedLen) {
        throw new Error(
          `Mismatched HTTP response length from ${targetHost} (Content-Length=${expectedLen}, actual=${bodyBuf.length})`,
        );
      }
    }
  }
  return bodyBuf.toString("utf8").trim();
}

/**
 * Buffered socket reader for deterministic SOCKS5 RFC 1928 handshake.
 */
class SocketByteReader {
  private buf: Buffer = Buffer.alloc(0);
  private ended = false;
  private err: Error | null = null;
  private waiters: Array<() => void> = [];
  private readonly onData: (chunk: Buffer) => void;
  private readonly onEnd: () => void;
  private readonly onError: (e: Error) => void;
  private readonly socket: net.Socket;

  constructor(socket: net.Socket) {
    this.socket = socket;
    this.onData = (chunk: Buffer) => {
      this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
      this.wakeAll();
    };
    this.onEnd = () => {
      this.ended = true;
      this.wakeAll();
    };
    this.onError = (e: Error) => {
      this.err = e;
      this.wakeAll();
    };
    socket.on("data", this.onData);
    socket.on("end", this.onEnd);
    socket.on("close", this.onEnd);
    socket.on("error", this.onError);
  }

  private wakeAll(): void {
    const list = this.waiters;
    this.waiters = [];
    for (const w of list) w();
  }

  async readExact(n: number, deadlineMs: number): Promise<Buffer> {
    while (this.buf.length < n) {
      if (this.err) throw this.err;
      if (this.ended) throw new Error("SOCKS5 upstream closed unexpectedly during handshake");
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) throw new Error("SOCKS5 handshake timeout");
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== onWake);
          reject(new Error("SOCKS5 handshake timeout"));
        }, remaining);
        const onWake = () => {
          clearTimeout(timer);
          resolve();
        };
        this.waiters.push(onWake);
      });
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  detach(): Buffer {
    this.socket.off("data", this.onData);
    this.socket.off("end", this.onEnd);
    this.socket.off("close", this.onEnd);
    this.socket.off("error", this.onError);
    const leftover = this.buf;
    this.buf = Buffer.alloc(0);
    return leftover;
  }
}

/**
 * Connects to `targetHost:targetPort` through an upstream SOCKS5 proxy using RFC 1928 ATYP
 * (0x01 IPv4, 0x04 IPv6, 0x03 domain name resolved remotely at exit).
 */
export async function connectViaSocks5(
  proxy: ParsedProxy,
  targetHost: string,
  targetPort: number,
  timeoutMs = 10_000,
  opts?: {
    readonly signal?: AbortSignal;
    readonly onSocketCreated?: (socket: net.Socket) => void;
  },
): Promise<{ socket: net.Socket; extraBytes: Buffer }> {
  if (opts?.signal?.aborted) {
    throw new Error("SOCKS5 connect aborted");
  }
  const addrBuf = encodeSocks5Address(targetHost);
  const deadlineMs = Date.now() + timeoutMs;

  const socket = net.createConnection({ host: proxy.host, port: proxy.port });
  opts?.onSocketCreated?.(socket);

  const onAbort = () => {
    socket.destroy(new Error("SOCKS5 connect aborted"));
  };
  opts?.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await new Promise<void>((resolve, reject) => {
      const remaining = Math.max(1, deadlineMs - Date.now());
      const timer = setTimeout(() => {
        cleanupConnect();
        socket.destroy();
        reject(new Error(`SOCKS5 connect timeout (${proxy.redactedUrl})`));
      }, remaining);
      const onConnect = () => {
        cleanupConnect();
        resolve();
      };
      const onError = (err: Error) => {
        cleanupConnect();
        reject(err);
      };
      const cleanupConnect = () => {
        clearTimeout(timer);
        socket.off("connect", onConnect);
        socket.off("error", onError);
      };
      socket.once("connect", onConnect);
      socket.once("error", onError);
    });

    const reader = new SocketByteReader(socket);
    try {
      const hasAuth = Boolean(proxy.username !== undefined && proxy.password !== undefined);
      const greeting = hasAuth
        ? Buffer.from([0x05, 0x02, 0x00, 0x02])
        : Buffer.from([0x05, 0x01, 0x00]);
      socket.write(greeting);

      const methodReply = await reader.readExact(2, deadlineMs);
      if (methodReply[0] !== 0x05) {
        throw new Error(`Invalid SOCKS5 version reply: ${methodReply[0]}`);
      }
      const chosenMethod = methodReply[1];
      if (chosenMethod === 0xff) {
        throw new Error("SOCKS5 proxy rejected authentication methods");
      }
      if (chosenMethod === 0x02) {
        if (!hasAuth) throw new Error("SOCKS5 proxy requires username/password authentication");
        const uBuf = Buffer.from(proxy.username!, "utf8");
        const pBuf = Buffer.from(proxy.password!, "utf8");
        if (uBuf.length > 255 || pBuf.length > 255) {
          throw new Error("SOCKS5 credentials exceed 255 bytes");
        }
        const authReq = Buffer.concat([
          Buffer.from([0x01, uBuf.length]),
          uBuf,
          Buffer.from([pBuf.length]),
          pBuf,
        ]);
        socket.write(authReq);
        const authReply = await reader.readExact(2, deadlineMs);
        if (authReply[1] !== 0x00) {
          throw new Error(`SOCKS5 authentication failed (status=${authReply[1]})`);
        }
      } else if (chosenMethod !== 0x00) {
        throw new Error(`Unsupported SOCKS5 auth method selected: ${chosenMethod}`);
      }

      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(targetPort, 0);
      const reqBuf = Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]);
      socket.write(reqBuf);

      const hdr = await reader.readExact(4, deadlineMs);
      if (hdr[0] !== 0x05) {
        throw new Error(`Invalid SOCKS5 connect reply version: ${hdr[0]}`);
      }
      if (hdr[1] !== 0x00) {
        throw new Error(
          `SOCKS5 CONNECT rejected (REP=0x${hdr[1]!.toString(16)}) for ${targetHost}:${targetPort}`,
        );
      }
      const atyp = hdr[3];
      if (atyp === 0x01) {
        await reader.readExact(6, deadlineMs);
      } else if (atyp === 0x03) {
        const lenBuf = await reader.readExact(1, deadlineMs);
        await reader.readExact(lenBuf[0]! + 2, deadlineMs);
      } else if (atyp === 0x04) {
        await reader.readExact(18, deadlineMs);
      } else {
        throw new Error(`Unknown SOCKS5 reply ATYP: ${atyp}`);
      }

      const extraBytes = reader.detach();
      return { socket, extraBytes };
    } catch (err) {
      reader.detach();
      socket.destroy();
      throw err;
    }
  } finally {
    opts?.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Fetches an HTTPS URL directly through an upstream SOCKS5 proxy without consuming bridge capacity.
 */
async function connectViaHttpProxy(
  proxy: ParsedProxy,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ socket: net.Socket; extraBytes: Buffer }> {
  return new Promise<{ socket: net.Socket; extraBytes: Buffer }>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("HTTP CONNECT aborted"));
      return;
    }
    let settled = false;
    const headers: Record<string, string> = {
      Host: `${formatHostForUrl(targetHost)}:${targetPort}`,
    };
    if (proxy.username !== undefined || proxy.password !== undefined) {
      const creds = Buffer.from(`${proxy.username ?? ""}:${proxy.password ?? ""}`, "utf8").toString(
        "base64",
      );
      headers["Proxy-Authorization"] = `Basic ${creds}`;
    }
    const connectReq = http.request({
      host: proxy.host,
      port: proxy.port,
      method: "CONNECT",
      path: `${formatHostForUrl(targetHost)}:${targetPort}`,
      headers,
    });
    const finish = (err: Error | null, res?: { socket: net.Socket; extraBytes: Buffer }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (err) {
        try {
          connectReq.destroy();
        } catch {
          // ignore
        }
        reject(err);
      } else {
        resolve(res!);
      }
    };
    const onAbort = () => finish(new Error("HTTP CONNECT aborted"));
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => {
        finish(new Error(`HTTP CONNECT timed out (${targetHost}:${targetPort})`));
      },
      Math.max(1, timeoutMs),
    );
    connectReq.on("connect", (res, rawSocket, head) => {
      if (settled) {
        rawSocket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        rawSocket.destroy();
        finish(new Error(`HTTP CONNECT proxy returned status ${res.statusCode ?? 0}`));
        return;
      }
      finish(null, { socket: rawSocket, extraBytes: head });
    });
    connectReq.on("error", (err) => finish(err));
    connectReq.end();
  });
}

async function fetchHttpsTextOverProxy(
  proxy: ParsedProxy,
  target: { host: string; port: number; path: string },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const deadlineMs = Date.now() + Math.max(1, timeoutMs);
  if (signal?.aborted) {
    throw new Error(`Egress IP probe aborted (${target.host})`);
  }
  const connectRemaining = deadlineMs - Date.now();
  if (connectRemaining <= 0) {
    throw new Error(`Egress IP probe timed out (${target.host})`);
  }
  const { socket: rawSocket, extraBytes } =
    proxy.protocol === "socks5"
      ? await connectViaSocks5(
          proxy,
          target.host,
          target.port,
          connectRemaining,
          signal ? { signal } : undefined,
        )
      : await connectViaHttpProxy(proxy, target.host, target.port, connectRemaining, signal);

  if (extraBytes.length > 0) {
    rawSocket.unshift(extraBytes);
  }
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    rawSocket.destroy();
    throw new Error(`Egress IP probe timed out (${target.host})`);
  }

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let tlsSocket: tls.TLSSocket | null = null;
    const cleanup = () => {
      try {
        tlsSocket?.destroy();
      } catch {
        // ignore
      }
      try {
        rawSocket.destroy();
      } catch {
        // ignore
      }
    };
    const finish = (err: Error | null, val?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      cleanup();
      if (err) reject(err);
      else resolve(val ?? "");
    };
    const onAbort = () => finish(new Error(`Egress IP probe aborted (${target.host})`));
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      finish(new Error(`Egress IP probe timed out (${target.host})`));
    }, remainingMs);

    tlsSocket = tls.connect({
      socket: rawSocket,
      servername: target.host,
      rejectUnauthorized: true,
    });
    const chunks: Buffer[] = [];
    let totalLen = 0;
    tlsSocket.on("secureConnect", () => {
      tlsSocket!.write(
        `GET ${target.path} HTTP/1.1\r\nHost: ${target.host}\r\nUser-Agent: t3-remote-egress-guard/1.0\r\nConnection: close\r\n\r\n`,
      );
    });
    tlsSocket.on("data", (chunk: Buffer) => {
      if (totalLen + chunk.length <= 32_768) {
        chunks.push(chunk);
        totalLen += chunk.length;
      } else {
        finish(new Error(`Probe response from ${target.host} exceeded 32 KiB limit`));
      }
    });
    tlsSocket.on("end", () => {
      try {
        const body = parseHttpProbeBodyStrict(Buffer.concat(chunks, totalLen), target.host);
        finish(null, body);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
    tlsSocket.on("error", (err) => finish(err));
    tlsSocket.on("close", () => {
      if (!settled) {
        finish(new Error(`TLS connection closed before completing response from ${target.host}`));
      }
    });
  });
}

const MAX_BRIDGE_SOCKETS = 512;
const DEFAULT_BRIDGE_SOCKET_IDLE_TIMEOUT_MS = 30 * 60_000;
const DRAIN_AFTER_CLOSE_GRACE_MS = 5_000;

/**
 * Wires bidirectional teardown between a loopback client socket and its upstream SOCKS5 socket.
 * - Preserves full TCP half-close semantics: client FIN propagates to upstream without aborting
 *   a slow or streaming upstream response (fixes P0-01).
 * - Cleans up cleanly once upstream closes and buffered bytes drain to the client, or immediately
 *   on error / bidirectional idle timeout.
 */
function wireBidirectionalTunnel(
  clientSocket: net.Socket,
  upstream: net.Socket,
  idleTimeoutMs: number,
): void {
  let drainTimer: NodeJS.Timeout | null = null;
  const clearDrainTimer = () => {
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
  };
  const destroyBoth = () => {
    clearDrainTimer();
    if (!clientSocket.destroyed) clientSocket.destroy();
    if (!upstream.destroyed) upstream.destroy();
  };
  const finishPeerAfterClose = (peer: net.Socket) => {
    if (peer.destroyed) {
      clearDrainTimer();
      return;
    }
    if (peer.writableLength === 0) {
      clearDrainTimer();
      peer.destroy();
    } else {
      peer.end();
      if (!drainTimer) {
        drainTimer = setTimeout(destroyBoth, DRAIN_AFTER_CLOSE_GRACE_MS);
        drainTimer.unref();
      }
      peer.once("drain", () => {
        if (!peer.destroyed) {
          clearDrainTimer();
          peer.destroy();
        }
      });
    }
  };

  clientSocket.setTimeout(idleTimeoutMs, destroyBoth);
  upstream.setTimeout(idleTimeoutMs, destroyBoth);

  upstream.on("error", destroyBoth);
  clientSocket.on("error", destroyBoth);
  upstream.on("close", () => finishPeerAfterClose(clientSocket));
  clientSocket.on("close", () => finishPeerAfterClose(upstream));
}

/**
 * Mandatory Egress Guard for the Remote Workspace Host.
 * - Bridges SOCKS5 (e.g. socks5h://127.0.0.1:1080 -> expected exit IP) into a loopback
 *   HTTP-CONNECT proxy so Codex, Claude, and Antigravity route 100% of outbound traffic
 *   through the verified exit proxy (paired with systemd cgroup IPAddressDeny=any at OS layer!).
 * - Continuous background verification + fail-closed violation callback freezes live sessions
 *   immediately if the exit IP drifts or the upstream proxy fails!
 */
export class EgressGuard {
  private readonly parsedProxy: ParsedProxy | null;
  private readonly requireExitIp: string | null;
  private readonly requireExitIpNormalized: string | null;
  private readonly verifyTtlMs: number;
  private readonly backgroundCheckIntervalMs: number;
  private readonly verifyTimeoutMs: number;
  private readonly socketIdleTimeoutMs: number;
  private readonly checkEndpoints: ReadonlyArray<{ host: string; port: number; path: string }>;
  private readonly customVerifier: ((httpProxyUrl: string) => Promise<string>) | undefined;
  private readonly onEgressViolation: ((reason: string) => void) | undefined;
  private readonly onEgressWarning: ((reason: string) => void) | undefined;
  private readonly maxConsecutiveUnreachableProbes: number;
  private readonly unreachableRetryDelayMs: number;

  private bridgeServer: http.Server | null = null;
  private readonly activeSockets = new Set<net.Socket>();
  private readonly pendingHandshakes = new Set<AbortController>();
  private reservedSocketSlots = 0;
  private httpBridgeUrl: string | null = null;
  private lastVerifiedIp: string | null = null;
  private lastVerifiedAtMs: number | null = null;
  private lastError: string | null = null;
  private verifyInFlight: Promise<string> | null = null;
  private startInFlight: Promise<void> | null = null;
  private stopInFlight: Promise<void> | null = null;
  private running = false;
  private backgroundTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private consecutiveUnreachable = 0;
  private unreachableViolationTriggered = false;
  private lifecycleEpoch = 0;
  private stopAbortController: AbortController | null = null;

  constructor(opts: EgressGuardOptions = {}) {
    this.requireExitIp = opts.requireExitIp?.trim() || null;
    this.requireExitIpNormalized = this.requireExitIp
      ? normalizeIpAddress(this.requireExitIp)
      : null;
    this.parsedProxy = opts.proxyUrl?.trim() ? parseProxyUrl(opts.proxyUrl) : null;
    if (this.requireExitIp && !this.parsedProxy) {
      throw new Error(
        `EGRESS_PROXY_REQUIRED: requireExitIp="${this.requireExitIp}" requires a configured egress proxyUrl.`,
      );
    }
    this.verifyTtlMs = opts.verifyTtlMs ?? 180_000;
    this.backgroundCheckIntervalMs =
      opts.backgroundCheckIntervalMs ??
      (this.requireExitIp ? Math.max(15_000, Math.floor(this.verifyTtlMs / 3)) : 0);
    this.verifyTimeoutMs = opts.verifyTimeoutMs ?? 8_000;
    this.socketIdleTimeoutMs = opts.socketIdleTimeoutMs ?? DEFAULT_BRIDGE_SOCKET_IDLE_TIMEOUT_MS;
    this.checkEndpoints = opts.checkEndpoints ?? DEFAULT_CHECK_ENDPOINTS;
    this.customVerifier = opts.customVerifier;
    this.onEgressViolation = opts.onEgressViolation;
    this.onEgressWarning = opts.onEgressWarning;
    this.maxConsecutiveUnreachableProbes = Math.max(
      1,
      Math.floor(opts.maxConsecutiveUnreachableProbes ?? 3),
    );
    this.unreachableRetryDelayMs = Math.max(25, Math.floor(opts.unreachableRetryDelayMs ?? 5_000));
  }

  private matchesRequiredExitIp(ip: string): boolean {
    if (this.requireExitIp === null) return true;
    const norm = normalizeIpAddress(ip);
    if (this.requireExitIpNormalized && norm) {
      return norm === this.requireExitIpNormalized;
    }
    return ip === this.requireExitIp;
  }

  get isEnabled(): boolean {
    return this.parsedProxy !== null;
  }

  get isStrict(): boolean {
    return this.requireExitIp !== null;
  }

  getStatus(): EgressStatus {
    const ipMatches =
      this.lastVerifiedIp !== null && this.matchesRequiredExitIp(this.lastVerifiedIp);
    const ageOk =
      this.lastVerifiedAtMs !== null && Date.now() - this.lastVerifiedAtMs <= this.verifyTtlMs;
    const degraded =
      this.parsedProxy !== null &&
      ipMatches &&
      this.consecutiveUnreachable > 0 &&
      this.consecutiveUnreachable < this.maxConsecutiveUnreachableProbes;
    const healthy = ipMatches && ageOk && this.consecutiveUnreachable === 0;
    const stale = ipMatches && !ageOk && this.consecutiveUnreachable === 0;
    return {
      enabled: this.parsedProxy !== null,
      proxyUrl: this.parsedProxy?.redactedUrl ?? null,
      // Always redact credentials from httpBridgeUrl as well when upstream is HTTP! (Fixes P1-R6-02!)
      httpBridgeUrl:
        this.parsedProxy?.protocol === "http" ? this.parsedProxy.redactedUrl : this.httpBridgeUrl,
      requireExitIp: this.requireExitIp,
      verified: this.parsedProxy !== null ? healthy : false,
      stale: this.parsedProxy !== null ? stale : false,
      degraded,
      consecutiveUnreachable: this.consecutiveUnreachable,
      lastVerifiedIp: this.lastVerifiedIp,
      lastVerifiedAtMs: this.lastVerifiedAtMs,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async start(): Promise<void> {
    if (!this.parsedProxy) return;
    // Fixes P1-R3-02: Serialize start() after any pending stop() so bridge teardown never races new startup!
    if (this.stopInFlight) {
      await this.stopInFlight;
    }
    if (this.startInFlight) {
      return this.startInFlight;
    }

    if (!this.running || !this.stopAbortController || this.stopAbortController.signal.aborted) {
      this.lifecycleEpoch += 1;
      this.stopAbortController = new AbortController();
      this.running = true;
      this.consecutiveUnreachable = 0;
      this.unreachableViolationTriggered = false;
    }
    const epoch = this.lifecycleEpoch;
    const stopSignal = this.stopAbortController.signal;

    const runStart = (async () => {
      let createdServer: http.Server | null = null;
      if (this.parsedProxy!.protocol === "http") {
        this.httpBridgeUrl = this.parsedProxy!.rawUrl;
      } else if (!this.bridgeServer) {
        const upstreamProxy = this.parsedProxy!;
        const server = http.createServer((req, res) => {
          const clientSock = req.socket;
          const onEarlyClientError = () => {
            if (!clientSock.destroyed) clientSock.destroy();
          };
          clientSock.on("error", onEarlyClientError);

          this.pruneDestroyedSockets();
          if (this.activeSockets.size + this.reservedSocketSlots + 2 > MAX_BRIDGE_SOCKETS) {
            res.writeHead(503);
            res.end("Egress bridge socket limit reached");
            return;
          }
          if (!req.url) {
            res.writeHead(400);
            res.end("Bad Request");
            return;
          }
          let target: URL;
          try {
            target = new URL(req.url);
          } catch {
            res.writeHead(400);
            res.end("Invalid proxy URL");
            return;
          }
          const port = target.port ? Number.parseInt(target.port, 10) : 80;
          const ac = new AbortController();
          this.pendingHandshakes.add(ac);
          this.reservedSocketSlots += 2;
          let releasedReservation = false;
          const releaseReservation = () => {
            if (!releasedReservation) {
              releasedReservation = true;
              this.reservedSocketSlots = Math.max(0, this.reservedSocketSlots - 2);
            }
            this.pendingHandshakes.delete(ac);
          };
          const onClientClose = () => ac.abort();
          clientSock.once("close", onClientClose);
          this.trackSocket(clientSock);

          connectViaSocks5(upstreamProxy, target.hostname, port, 10_000, {
            signal: ac.signal,
            onSocketCreated: (s) => this.trackSocket(s),
          })
            .then(({ socket: upstream, extraBytes }) => {
              clientSock.off("close", onClientClose);
              releaseReservation();
              if (clientSock.destroyed || clientSock.closed) {
                upstream.destroy();
                return;
              }
              if (extraBytes.length > 0) upstream.unshift(extraBytes);
              upstream.setTimeout(this.socketIdleTimeoutMs, () => upstream.destroy());

              // Forward via standard Node http.request over the SOCKS5 socket so chunked/content-length framing stays RFC-compliant (fixes P1-02).
              const forwardHeaders: http.OutgoingHttpHeaders = {};
              for (const [k, v] of Object.entries(req.headers)) {
                const lower = k.toLowerCase();
                if (
                  lower === "proxy-connection" ||
                  lower === "proxy-authorization" ||
                  lower === "connection" ||
                  lower === "keep-alive" ||
                  lower === "host"
                ) {
                  continue;
                }
                if (v !== undefined) forwardHeaders[k] = v;
              }
              forwardHeaders.host = target.host;
              forwardHeaders.connection = "close";

              const proxyReq = http.request(
                {
                  method: req.method ?? "GET",
                  path: `${target.pathname}${target.search}`,
                  headers: forwardHeaders,
                  createConnection: () => upstream,
                },
                (proxyRes) => {
                  const resHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers };
                  delete resHeaders["proxy-connection"];
                  resHeaders.connection = "close";
                  res.writeHead(proxyRes.statusCode ?? 502, proxyRes.statusMessage, resHeaders);
                  proxyRes.pipe(res);
                  proxyRes.on("error", () => {
                    if (!res.writableEnded) res.destroy();
                  });
                },
              );
              proxyReq.on("error", (err) => {
                if (!res.headersSent) {
                  res.writeHead(502);
                  res.end(`Upstream HTTP error: ${err.message}`);
                } else if (!res.writableEnded) {
                  res.destroy();
                }
                if (!upstream.destroyed) upstream.destroy();
              });
              req.on("aborted", () => {
                proxyReq.destroy();
                if (!upstream.destroyed) upstream.destroy();
              });
              req.pipe(proxyReq);
            })
            .catch((err) => {
              clientSock.off("close", onClientClose);
              releaseReservation();
              if (!res.headersSent && !clientSock.destroyed) {
                res.writeHead(502);
                res.end(
                  `SOCKS5 upstream error: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            });
        });

        server.on("connect", (req, clientSocket, head) => {
          const clientSock = clientSocket as net.Socket;
          // Register error listener immediately so RST/errors during handshake can NEVER crash Host (fixes P0-02).
          const onEarlyClientError = () => {
            if (!clientSock.destroyed) clientSock.destroy();
          };
          clientSock.on("error", onEarlyClientError);

          this.pruneDestroyedSockets();
          if (this.activeSockets.size + this.reservedSocketSlots + 2 > MAX_BRIDGE_SOCKETS) {
            clientSock.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
            clientSock.destroy();
            return;
          }
          const parsedTarget = parseConnectAuthority(req.url ?? "");
          if (!parsedTarget) {
            clientSock.write("HTTP/1.1 400 Bad Request\r\n\r\n");
            clientSock.destroy();
            return;
          }
          const ac = new AbortController();
          this.pendingHandshakes.add(ac);
          this.reservedSocketSlots += 2;
          let releasedReservation = false;
          const releaseReservation = () => {
            if (!releasedReservation) {
              releasedReservation = true;
              this.reservedSocketSlots = Math.max(0, this.reservedSocketSlots - 2);
            }
            this.pendingHandshakes.delete(ac);
          };
          const onClientClose = () => ac.abort();
          clientSock.once("close", onClientClose);
          this.trackSocket(clientSock);

          connectViaSocks5(upstreamProxy, parsedTarget.host, parsedTarget.port, 10_000, {
            signal: ac.signal,
            onSocketCreated: (s) => this.trackSocket(s),
          })
            .then(({ socket: upstream, extraBytes }) => {
              clientSock.off("close", onClientClose);
              releaseReservation();
              if (clientSock.destroyed || clientSock.closed) {
                upstream.destroy();
                return;
              }
              clientSock.off("error", onEarlyClientError);
              clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
              if (head && head.length > 0) upstream.write(head);
              if (extraBytes.length > 0) clientSock.write(extraBytes);
              upstream.pipe(clientSock);
              clientSock.pipe(upstream);
              wireBidirectionalTunnel(clientSock, upstream, this.socketIdleTimeoutMs);
            })
            .catch((err) => {
              clientSock.off("close", onClientClose);
              releaseReservation();
              if (!clientSock.destroyed) {
                clientSock.write(
                  `HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\n\r\n${err instanceof Error ? err.message : String(err)}`,
                );
                clientSock.destroy();
              }
            });
        });

        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
          });
        });
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          await new Promise<void>((resolve) => server.close(() => resolve()));
          throw new Error("Failed to bind loopback HTTP-to-SOCKS5 egress bridge");
        }
        // Fixes P1-R2-01: If stop() or a newer generation happened while server.listen() was pending, close ONLY our local server!
        if (epoch !== this.lifecycleEpoch || stopSignal.aborted) {
          await new Promise<void>((resolve) => server.close(() => resolve()));
          throw new Error("EgressGuard stopped during startup");
        }
        createdServer = server;
        this.bridgeServer = server;
        this.httpBridgeUrl = `http://127.0.0.1:${addr.port}`;
      }

      if (this.requireExitIp) {
        try {
          await this.assertVerified(true);
        } catch (err) {
          // Fixes P1-R2-01: ONLY roll back if we still own the current lifecycle epoch; NEVER stop a newer generation!
          if (epoch === this.lifecycleEpoch) {
            await this.stop();
          } else if (createdServer && createdServer !== this.bridgeServer) {
            await new Promise<void>((resolve) => createdServer!.close(() => resolve()));
          }
          throw err;
        }
        if (epoch !== this.lifecycleEpoch || stopSignal.aborted) {
          throw new Error("EgressGuard stopped during startup");
        }
        this.startBackgroundMonitor();
      }
    })();

    this.startInFlight = runStart;
    try {
      await runStart;
    } finally {
      if (this.startInFlight === runStart) {
        this.startInFlight = null;
      }
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleTransientRetry(): void {
    if (!this.backgroundTimer || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.backgroundTimer) return;
      void this.assertVerified(true).catch(() => {});
    }, this.unreachableRetryDelayMs);
    this.retryTimer.unref();
  }

  private startBackgroundMonitor(): void {
    if (this.backgroundTimer || this.backgroundCheckIntervalMs <= 0) return;
    this.backgroundTimer = setInterval(() => {
      // onEgressViolation is invoked exactly once inside assertVerified() on strict failure (Fixes P1-03!)
      void this.assertVerified(true).catch(() => {});
    }, this.backgroundCheckIntervalMs);
    this.backgroundTimer.unref();
  }

  private pruneDestroyedSockets(): void {
    for (const sock of this.activeSockets) {
      if (sock.destroyed || sock.closed) {
        this.activeSockets.delete(sock);
      }
    }
  }

  private trackSocket(sock: net.Socket): void {
    if (sock.destroyed || sock.closed || this.activeSockets.has(sock)) return;
    this.activeSockets.add(sock);
    sock.once("close", () => {
      this.activeSockets.delete(sock);
    });
  }

  getActiveSocketCount(): number {
    this.pruneDestroyedSockets();
    return this.activeSockets.size;
  }

  /**
   * Verifies that outbound requests through the configured proxy exit via `requireExitIp`.
   * Fail-closed: throws if unreachable or if observed IP !== requireExitIp.
   * Never reuses stale/degraded cache for new operations (Fixes P0-01); stale probes after stop()
   * cannot mutate state (Fixes P1-01); sustained unreachable fires violation once per outage (Fixes P1-02).
   */
  async assertVerified(force = false): Promise<string | null> {
    if (!this.parsedProxy) {
      if (this.requireExitIp) {
        throw new Error(`EGRESS_PROXY_REQUIRED: expected exit IP ${this.requireExitIp}`);
      }
      return null;
    }
    // Fixes P1-R3-02: Refuse new verifications while stop() is tearing down the SOCKS5 bridge!
    if (this.stopInFlight) {
      throw new Error("EgressGuard is stopping");
    }
    if (!this.running || !this.httpBridgeUrl) {
      await this.start();
    }
    if (!this.running || this.stopInFlight || !this.httpBridgeUrl) {
      throw new Error("EgressGuard stopped during verification");
    }
    const now = Date.now();
    if (
      !force &&
      this.consecutiveUnreachable === 0 &&
      this.lastVerifiedIp &&
      this.lastVerifiedAtMs !== null &&
      now - this.lastVerifiedAtMs <= this.verifyTtlMs &&
      this.matchesRequiredExitIp(this.lastVerifiedIp)
    ) {
      return this.lastVerifiedIp;
    }

    if (this.verifyInFlight) {
      return this.verifyInFlight;
    }

    const epoch = this.lifecycleEpoch;
    const stopSignal = this.stopAbortController?.signal;
    const run = (async () => {
      let observedIp: string | null = null;
      let lastErr: unknown = null;
      if (this.customVerifier) {
        try {
          const raw = (await this.customVerifier(this.httpBridgeUrl!)).trim();
          const norm = normalizeIpAddress(raw);
          if (norm) {
            observedIp = raw;
          } else {
            lastErr = new Error(`Invalid IP returned by custom verifier: ${raw.slice(0, 64)}`);
          }
        } catch (err) {
          lastErr = err;
        }
      } else {
        for (const ep of this.checkEndpoints) {
          if (
            !this.running ||
            this.stopInFlight ||
            epoch !== this.lifecycleEpoch ||
            stopSignal?.aborted
          ) {
            throw new Error("EgressGuard stopped during verification");
          }
          try {
            // Probe upstream proxy directly (SOCKS5 or HTTP CONNECT with credentials) with strict HTTP parsing (Fixes P0-03 & P1-03).
            const raw = await fetchHttpsTextOverProxy(
              this.parsedProxy!,
              ep,
              this.verifyTimeoutMs,
              stopSignal,
            );
            const norm = normalizeIpAddress(raw);
            if (norm) {
              observedIp = raw.trim();
              break;
            }
            lastErr = new Error(`Invalid IP body from ${ep.host}`);
          } catch (err) {
            lastErr = err;
          }
        }
      }

      if (
        !this.running ||
        this.stopInFlight ||
        epoch !== this.lifecycleEpoch ||
        stopSignal?.aborted
      ) {
        throw new Error("EgressGuard stopped during verification");
      }

      if (!observedIp) {
        this.consecutiveUnreachable += 1;
        this.lastError =
          lastErr instanceof Error ? lastErr.message : String(lastErr ?? "no valid IP");
        const errMsg = `EGRESS_PROXY_UNREACHABLE: Failed to verify exit IP via ${this.parsedProxy!.redactedUrl}: ${this.lastError}`;
        if (this.requireExitIp) {
          if (this.consecutiveUnreachable >= this.maxConsecutiveUnreachableProbes) {
            this.clearRetryTimer();
            this.lastVerifiedIp = null;
            this.lastVerifiedAtMs = null;
            if (!this.unreachableViolationTriggered) {
              this.unreachableViolationTriggered = true;
              this.onEgressViolation?.(
                `${errMsg} (${this.consecutiveUnreachable} consecutive unreachable probes)`,
              );
            }
          } else {
            this.onEgressWarning?.(
              `${errMsg} (transient probe ${this.consecutiveUnreachable}/${this.maxConsecutiveUnreachableProbes}; keeping live sessions and scheduling re-check)`,
            );
            this.scheduleTransientRetry();
          }
        } else {
          this.lastVerifiedIp = null;
          this.lastVerifiedAtMs = null;
        }
        throw new Error(errMsg);
      }

      if (this.requireExitIp && !this.matchesRequiredExitIp(observedIp)) {
        this.consecutiveUnreachable = 0;
        this.unreachableViolationTriggered = false;
        this.clearRetryTimer();
        this.lastVerifiedIp = null;
        this.lastVerifiedAtMs = null;
        this.lastError = `Observed exit IP ${observedIp} != required ${this.requireExitIp}`;
        const errMsg = `EGRESS_EXIT_IP_MISMATCH: Refusing to start agent — expected exit IP "${this.requireExitIp}" but proxy exited via "${observedIp}"!`;
        this.onEgressViolation?.(errMsg);
        throw new Error(errMsg);
      }

      this.consecutiveUnreachable = 0;
      this.unreachableViolationTriggered = false;
      this.clearRetryTimer();
      this.lastVerifiedIp = observedIp;
      this.lastVerifiedAtMs = Date.now();
      this.lastError = null;
      return observedIp;
    })();

    this.verifyInFlight = run;
    try {
      return await run;
    } finally {
      if (this.verifyInFlight === run) {
        this.verifyInFlight = null;
      }
    }
  }

  /**
   * Opens a verified TLS socket to `targetHost:targetPort` strictly through the configured
   * upstream proxy (preserving HTTP proxy auth credentials and SOCKS5 remote DNS), with unified
   * deadline & AbortSignal teardown (Fixes P1-08).
   */
  async openVerifiedTlsSocket(
    targetHost: string,
    targetPort: number,
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<tls.TLSSocket> {
    if (!this.parsedProxy) {
      throw new Error("EGRESS_PROXY_REQUIRED: EgressGuard has no configured proxy");
    }
    const deadlineMs = Date.now() + Math.max(1, timeoutMs);
    if (signal?.aborted) {
      throw new Error("Egress TLS connect aborted");
    }
    // Fixes P1-R2-03: Race caller's deadline & AbortSignal against shared assertVerified() without cancelling shared probe!
    const verifyRemaining = deadlineMs - Date.now();
    if (verifyRemaining <= 0) {
      throw new Error("Egress verification timed out before tunnel connect");
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve();
      };
      const onAbort = () =>
        done(
          signal?.reason instanceof Error ? signal.reason : new Error("Egress TLS connect aborted"),
        );
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const timer = setTimeout(
        () => done(new Error("Egress verification timed out before tunnel connect")),
        verifyRemaining,
      );
      this.assertVerified().then(
        () => done(),
        (err) => done(err instanceof Error ? err : new Error(String(err))),
      );
    });
    if (signal?.aborted) {
      throw new Error("Egress TLS connect aborted");
    }
    const connectRemaining = deadlineMs - Date.now();
    if (connectRemaining <= 0) {
      throw new Error("Egress tunnel connect timed out");
    }
    const { socket: rawSocket, extraBytes } =
      this.parsedProxy.protocol === "socks5"
        ? await connectViaSocks5(
            this.parsedProxy,
            targetHost,
            targetPort,
            connectRemaining,
            signal ? { signal } : undefined,
          )
        : await connectViaHttpProxy(
            this.parsedProxy,
            targetHost,
            targetPort,
            connectRemaining,
            signal,
          );

    if (extraBytes.length > 0) {
      rawSocket.unshift(extraBytes);
    }
    const tlsRemaining = deadlineMs - Date.now();
    if (tlsRemaining <= 0 || signal?.aborted) {
      rawSocket.destroy();
      throw new Error(
        signal?.aborted ? "Egress TLS connect aborted" : "Egress TLS handshake timed out",
      );
    }

    return new Promise<tls.TLSSocket>((resolve, reject) => {
      let settled = false;
      const tlsSocket = tls.connect({
        socket: rawSocket,
        servername: targetHost,
        rejectUnauthorized: true,
      });
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        tlsSocket.off("secureConnect", onSecure);
        tlsSocket.off("error", onError);
        try {
          tlsSocket.destroy();
        } catch {
          // ignore
        }
        try {
          rawSocket.destroy();
        } catch {
          // ignore
        }
        reject(err);
      };
      const onSecure = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        tlsSocket.off("error", onError);
        resolve(tlsSocket);
      };
      const onError = (err: Error) => fail(err);
      const onAbort = () => fail(new Error("Egress TLS connect aborted"));
      const timer = setTimeout(
        () => fail(new Error("Egress TLS handshake timed out")),
        tlsRemaining,
      );
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      tlsSocket.once("secureConnect", onSecure);
      tlsSocket.once("error", onError);
    });
  }

  /**
   * Returns strict proxy environment overrides for child Agent processes (Codex CLI & Claude CLI).
   * Always sets NO_PROXY for loopback so MCP callbacks stay strictly local on the remote host.
   */
  getAgentProxyEnv(): Record<string, string> {
    if (!this.parsedProxy || !this.httpBridgeUrl) {
      return {};
    }
    const allProxy =
      this.parsedProxy.protocol === "socks5" ? this.parsedProxy.rawUrl : this.httpBridgeUrl;
    return {
      HTTP_PROXY: this.httpBridgeUrl,
      HTTPS_PROXY: this.httpBridgeUrl,
      ALL_PROXY: allProxy,
      http_proxy: this.httpBridgeUrl,
      https_proxy: this.httpBridgeUrl,
      all_proxy: allProxy,
      GRPC_PROXY_EXP: this.httpBridgeUrl,
      grpc_proxy: this.httpBridgeUrl,
      NO_PROXY: "127.0.0.1,localhost,::1",
      no_proxy: "127.0.0.1,localhost,::1",
    };
  }

  async stop(): Promise<void> {
    // Fixes P1-R3-02: Coalesce concurrent stops and clear ALL state SYNCHRONOUSLY before awaiting srv.close()!
    if (this.stopInFlight) {
      return this.stopInFlight;
    }
    this.lifecycleEpoch += 1;
    this.running = false;
    if (this.stopAbortController) {
      this.stopAbortController.abort();
      this.stopAbortController = null;
    }
    this.verifyInFlight = null;
    this.startInFlight = null;
    if (this.backgroundTimer) {
      clearInterval(this.backgroundTimer);
      this.backgroundTimer = null;
    }
    this.clearRetryTimer();
    this.consecutiveUnreachable = 0;
    this.unreachableViolationTriggered = false;
    this.httpBridgeUrl = null;
    this.lastVerifiedIp = null;
    this.lastVerifiedAtMs = null;
    this.lastError = null;
    for (const ac of [...this.pendingHandshakes]) {
      ac.abort();
    }
    this.pendingHandshakes.clear();
    this.reservedSocketSlots = 0;
    for (const sock of [...this.activeSockets]) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.activeSockets.clear();
    const srv = this.bridgeServer;
    this.bridgeServer = null;
    if (!srv) return;

    const doClose = new Promise<void>((resolve) => srv.close(() => resolve()));
    this.stopInFlight = doClose;
    try {
      await doClose;
    } finally {
      if (this.stopInFlight === doClose) {
        this.stopInFlight = null;
      }
    }
  }
}
