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
  /** Override probe endpoints (default ipify + icanhazip) */
  checkEndpoints?: ReadonlyArray<{ host: string; port: number; path: string }>;
  /** Optional custom verifier for deterministic unit tests */
  customVerifier?: (httpProxyUrl: string) => Promise<string>;
  /** Callback invoked when background monitoring detects exit IP drift or proxy failure (Fixes P0-01!) */
  onEgressViolation?: (reason: string) => void;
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
      const v4 = addr.slice(lastColon + 1).split(".").map((p) => Number.parseInt(p, 10));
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

function decodeChunkedBody(raw: string): string {
  let out = "";
  let pos = 0;
  while (pos < raw.length) {
    const crlf = raw.indexOf("\r\n", pos);
    if (crlf < 0) break;
    const sizeHex = raw.slice(pos, crlf).split(";")[0]!.trim();
    const size = Number.parseInt(sizeHex, 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const start = crlf + 2;
    out += raw.slice(start, start + size);
    pos = start + size + 2;
  }
  return out;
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
      const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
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
        throw new Error(`SOCKS5 CONNECT rejected (REP=0x${hdr[1]!.toString(16)}) for ${targetHost}:${targetPort}`);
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
async function fetchHttpsTextViaSocks5(
  proxy: ParsedProxy,
  target: { host: string; port: number; path: string },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const startedAt = Date.now();
  const { socket: rawSocket, extraBytes } = await connectViaSocks5(
    proxy,
    target.host,
    target.port,
    timeoutMs,
    signal ? { signal } : undefined,
  );
  if (extraBytes.length > 0) {
    rawSocket.unshift(extraBytes);
  }
  const remainingMs = Math.max(500, timeoutMs - (Date.now() - startedAt));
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
      cleanup();
      if (err) reject(err);
      else resolve(val ?? "");
    };
    const timer = setTimeout(() => {
      finish(new Error(`Egress IP probe timed out (${target.host})`));
    }, remainingMs);

    tlsSocket = tls.connect({
      socket: rawSocket,
      servername: target.host,
      rejectUnauthorized: true,
    });
    let responseData = "";
    tlsSocket.on("secureConnect", () => {
      tlsSocket!.write(
        `GET ${target.path} HTTP/1.1\r\nHost: ${target.host}\r\nUser-Agent: t3-remote-egress-guard/1.0\r\nConnection: close\r\n\r\n`,
      );
    });
    tlsSocket.on("data", (chunk: Buffer) => {
      if (responseData.length < 32_768) {
        responseData += chunk.toString("utf8");
      }
    });
    tlsSocket.on("end", () => {
      const sep = responseData.indexOf("\r\n\r\n");
      if (sep < 0) {
        finish(new Error(`Malformed HTTP response from ${target.host}`));
        return;
      }
      const rawHeaders = responseData.slice(0, sep);
      const statusLine = rawHeaders.slice(0, rawHeaders.indexOf("\r\n"));
      if (!statusLine.includes(" 200 ")) {
        finish(new Error(`Unexpected probe HTTP status from ${target.host}: ${statusLine}`));
        return;
      }
      let body = responseData.slice(sep + 4);
      if (/^transfer-encoding:\s*chunked\b/im.test(rawHeaders)) {
        body = decodeChunkedBody(body);
      }
      finish(null, body.trim());
    });
    tlsSocket.on("error", (err) => finish(err));
    tlsSocket.on("close", () => {
      if (!settled) {
        finish(new Error(`TLS connection closed before completing response from ${target.host}`));
      }
    });
  });
}

/**
 * Fetches an HTTPS URL through an HTTP CONNECT proxy and returns trimmed body text.
 * Properly destroys BOTH rawSocket and tlsSocket on timeout and decodes chunked responses (Fixes P1-02!).
 */
async function fetchHttpsTextViaHttpProxy(
  httpProxyUrl: string,
  target: { host: string; port: number; path: string },
  timeoutMs: number,
): Promise<string> {
  const proxyParsed = new URL(httpProxyUrl);
  const proxyHost = stripIpv6Brackets(proxyParsed.hostname);
  const proxyPort = proxyParsed.port ? Number.parseInt(proxyParsed.port, 10) : 80;

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let activeRawSocket: net.Socket | null = null;
    let activeTlsSocket: tls.TLSSocket | null = null;

    const cleanupSockets = () => {
      try {
        activeTlsSocket?.destroy();
      } catch {
        // ignore
      }
      try {
        activeRawSocket?.destroy();
      } catch {
        // ignore
      }
      try {
        connectReq.destroy();
      } catch {
        // ignore
      }
    };

    const finish = (err: Error | null, val?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Always tear down TLS + raw proxy sockets on both success and failure to prevent FD leaks!
      cleanupSockets();
      if (err) {
        reject(err);
      } else {
        resolve(val ?? "");
      }
    };

    const timer = setTimeout(() => {
      finish(new Error(`Egress IP probe timed out (${target.host})`));
    }, timeoutMs);

    const headers: Record<string, string> = {
      Host: `${target.host}:${target.port}`,
    };
    if (proxyParsed.username || proxyParsed.password) {
      const creds = Buffer.from(
        `${decodeURIComponent(proxyParsed.username)}:${decodeURIComponent(proxyParsed.password)}`,
      ).toString("base64");
      headers["Proxy-Authorization"] = `Basic ${creds}`;
    }

    const connectReq = http.request({
      host: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: `${target.host}:${target.port}`,
      headers,
    });

    connectReq.on("connect", (res, rawSocket, head) => {
      activeRawSocket = rawSocket;
      if (settled) {
        cleanupSockets();
        return;
      }
      if (res.statusCode !== 200) {
        finish(new Error(`HTTP CONNECT proxy returned status ${res.statusCode}`));
        return;
      }
      if (head.length > 0) {
        rawSocket.unshift(head);
      }
      const tlsSocket = tls.connect({
        socket: rawSocket,
        servername: target.host,
        rejectUnauthorized: true,
      });
      activeTlsSocket = tlsSocket;

      let responseData = "";
      tlsSocket.on("secureConnect", () => {
        tlsSocket.write(
          `GET ${target.path} HTTP/1.1\r\nHost: ${target.host}\r\nUser-Agent: t3-remote-egress-guard/1.0\r\nConnection: close\r\n\r\n`,
        );
      });
      tlsSocket.on("data", (chunk: Buffer) => {
        if (responseData.length < 32_768) {
          responseData += chunk.toString("utf8");
        }
      });
      tlsSocket.on("end", () => {
        const sep = responseData.indexOf("\r\n\r\n");
        if (sep < 0) {
          finish(new Error(`Malformed HTTP response from ${target.host}`));
          return;
        }
        const rawHeaders = responseData.slice(0, sep);
        const statusLine = rawHeaders.slice(0, rawHeaders.indexOf("\r\n"));
        if (!statusLine.includes(" 200 ")) {
          finish(new Error(`Unexpected probe HTTP status from ${target.host}: ${statusLine}`));
          return;
        }
        let body = responseData.slice(sep + 4);
        if (/^transfer-encoding:\s*chunked\b/im.test(rawHeaders)) {
          body = decodeChunkedBody(body);
        }
        finish(null, body.trim());
      });
      tlsSocket.on("error", (err) => {
        finish(err);
      });
      tlsSocket.on("close", () => {
        if (!settled) {
          finish(new Error(`TLS connection closed before completing response from ${target.host}`));
        }
      });
    });

    connectReq.on("error", (err) => {
      finish(err);
    });
    connectReq.end();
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
  private readonly verifyTtlMs: number;
  private readonly backgroundCheckIntervalMs: number;
  private readonly verifyTimeoutMs: number;
  private readonly socketIdleTimeoutMs: number;
  private readonly checkEndpoints: ReadonlyArray<{ host: string; port: number; path: string }>;
  private readonly customVerifier: ((httpProxyUrl: string) => Promise<string>) | undefined;
  private readonly onEgressViolation: ((reason: string) => void) | undefined;

  private bridgeServer: http.Server | null = null;
  private readonly activeSockets = new Set<net.Socket>();
  private readonly pendingHandshakes = new Set<AbortController>();
  private reservedSocketSlots = 0;
  private httpBridgeUrl: string | null = null;
  private lastVerifiedIp: string | null = null;
  private lastVerifiedAtMs: number | null = null;
  private lastError: string | null = null;
  private verifyInFlight: Promise<string> | null = null;
  private backgroundTimer: NodeJS.Timeout | null = null;

  constructor(opts: EgressGuardOptions = {}) {
    this.requireExitIp = opts.requireExitIp?.trim() || null;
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
  }

  get isEnabled(): boolean {
    return this.parsedProxy !== null;
  }

  get isStrict(): boolean {
    return this.requireExitIp !== null;
  }

  getStatus(): EgressStatus {
    const ipMatches =
      this.lastVerifiedIp !== null &&
      (this.requireExitIp === null || this.lastVerifiedIp === this.requireExitIp);
    const ageOk =
      this.lastVerifiedAtMs !== null && Date.now() - this.lastVerifiedAtMs <= this.verifyTtlMs;
    const fresh = ipMatches && ageOk;
    const stale = ipMatches && !ageOk;
    return {
      enabled: this.parsedProxy !== null,
      proxyUrl: this.parsedProxy?.redactedUrl ?? null,
      // Always redact credentials from httpBridgeUrl as well when upstream is HTTP! (Fixes P1-R6-02!)
      httpBridgeUrl:
        this.parsedProxy?.protocol === "http" ? this.parsedProxy.redactedUrl : this.httpBridgeUrl,
      requireExitIp: this.requireExitIp,
      verified: this.parsedProxy !== null ? fresh : false,
      stale: this.parsedProxy !== null ? stale : false,
      lastVerifiedIp: this.lastVerifiedIp,
      lastVerifiedAtMs: this.lastVerifiedAtMs,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async start(): Promise<void> {
    if (!this.parsedProxy) return;

    if (this.parsedProxy.protocol === "http") {
      this.httpBridgeUrl = this.parsedProxy.rawUrl;
    } else if (!this.bridgeServer) {
      const upstreamProxy = this.parsedProxy;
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
              res.end(`SOCKS5 upstream error: ${err instanceof Error ? err.message : String(err)}`);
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
      this.bridgeServer = server;
      this.httpBridgeUrl = `http://127.0.0.1:${addr.port}`;
    }

    if (this.requireExitIp) {
      try {
        await this.assertVerified(true);
      } catch (err) {
        // Roll back listening bridge if initial strict verification fails (fixes P1-04).
        await this.stop();
        throw err;
      }
      this.startBackgroundMonitor();
    }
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
   */
  async assertVerified(force = false): Promise<string | null> {
    if (!this.parsedProxy) {
      if (this.requireExitIp) {
        throw new Error(`EGRESS_PROXY_REQUIRED: expected exit IP ${this.requireExitIp}`);
      }
      return null;
    }
    if (!this.httpBridgeUrl) {
      await this.start();
    }
    const now = Date.now();
    if (
      !force &&
      this.lastVerifiedIp &&
      this.lastVerifiedAtMs !== null &&
      now - this.lastVerifiedAtMs <= this.verifyTtlMs &&
      (!this.requireExitIp || this.lastVerifiedIp === this.requireExitIp)
    ) {
      return this.lastVerifiedIp;
    }

    if (this.verifyInFlight) {
      return this.verifyInFlight;
    }

    const run = (async () => {
      let observedIp: string | null = null;
      let lastErr: unknown = null;
      if (this.customVerifier) {
        try {
          observedIp = (await this.customVerifier(this.httpBridgeUrl!)).trim();
        } catch (err) {
          lastErr = err;
        }
      } else {
        for (const ep of this.checkEndpoints) {
          try {
            // Probe SOCKS5 directly so busy bridge traffic can never cause a false 503 egress violation (fixes P0-03).
            const raw =
              this.parsedProxy!.protocol === "socks5"
                ? await fetchHttpsTextViaSocks5(this.parsedProxy!, ep, this.verifyTimeoutMs)
                : await fetchHttpsTextViaHttpProxy(this.httpBridgeUrl!, ep, this.verifyTimeoutMs);
            const ip = raw.trim();
            if (ip && /^[0-9a-fA-F.:]+$/.test(ip)) {
              observedIp = ip;
              break;
            }
          } catch (err) {
            lastErr = err;
          }
        }
      }
      if (!observedIp) {
        this.lastVerifiedIp = null;
        this.lastVerifiedAtMs = null;
        this.lastError = lastErr instanceof Error ? lastErr.message : String(lastErr ?? "no valid IP");
        const errMsg = `EGRESS_PROXY_UNREACHABLE: Failed to verify exit IP via ${this.parsedProxy!.redactedUrl}: ${this.lastError}`;
        if (this.requireExitIp) this.onEgressViolation?.(errMsg);
        throw new Error(errMsg);
      }
      if (this.requireExitIp && observedIp !== this.requireExitIp) {
        this.lastVerifiedIp = null;
        this.lastVerifiedAtMs = null;
        this.lastError = `Observed exit IP ${observedIp} != required ${this.requireExitIp}`;
        const errMsg = `EGRESS_EXIT_IP_MISMATCH: Refusing to start agent — expected exit IP "${this.requireExitIp}" but proxy exited via "${observedIp}"!`;
        this.onEgressViolation?.(errMsg);
        throw new Error(errMsg);
      }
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
    if (this.backgroundTimer) {
      clearInterval(this.backgroundTimer);
      this.backgroundTimer = null;
    }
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
    if (this.bridgeServer) {
      const srv = this.bridgeServer;
      this.bridgeServer = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    this.httpBridgeUrl = null;
    this.lastVerifiedIp = null;
    this.lastVerifiedAtMs = null;
    this.lastError = null;
  }
}
