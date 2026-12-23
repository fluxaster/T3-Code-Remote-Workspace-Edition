export const REMOTE_ACCESS_KEY_PREFIX = "t3k_";
export const REMOTE_API_KEY_PREFIX = "t3sk_";

export interface DecodedRemoteAccessKey {
  readonly kind: "api-key" | "device-key" | "legacy";
  readonly deviceId: string;
  readonly token: string;
}

export function isStandardApiKey(rawKey: string): boolean {
  const trimmed = rawKey.trim();
  return trimmed.startsWith(REMOTE_API_KEY_PREFIX) && trimmed.length >= REMOTE_API_KEY_PREFIX.length + 16;
}

/**
 * Encodes `(deviceId, token)` into a single self-contained user-facing Access Key (`t3k_...`)
 * so T3 Code users only ever paste ONE key instead of separate Device ID + Pairing Token fields.
 */
export function encodeRemoteAccessKey(deviceId: string, token: string): string {
  const cleanDeviceId = deviceId.trim();
  const cleanToken = token.trim();
  if (!cleanDeviceId || !cleanToken) {
    throw new Error("deviceId and token must be non-empty");
  }
  const payload = Buffer.from(
    JSON.stringify({ v: 1, d: cleanDeviceId, t: cleanToken }),
    "utf8",
  ).toString("base64url");
  return `${REMOTE_ACCESS_KEY_PREFIX}${payload}`;
}

/**
 * Decodes:
 *  1) Standard device-independent API key (`t3sk_...`) paired with caller's auto-generated clientId
 *  2) Legacy single-device composite Access Key (`t3k_...`) embedding `(deviceId, token)`
 *  3) Legacy raw token (`t3rw_...`) + `fallbackDeviceId`
 */
export function decodeRemoteAccessKey(
  rawKey: string,
  fallbackDeviceId?: string,
): DecodedRemoteAccessKey | null {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith(REMOTE_API_KEY_PREFIX)) {
    if (!isStandardApiKey(trimmed)) return null;
    const clientId = fallbackDeviceId?.trim() || "";
    return { kind: "api-key", deviceId: clientId, token: trimmed };
  }

  if (trimmed.startsWith(REMOTE_ACCESS_KEY_PREFIX)) {
    const encoded = trimmed.slice(REMOTE_ACCESS_KEY_PREFIX.length);
    if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as {
        d?: unknown;
        t?: unknown;
      };
      if (
        typeof parsed?.d === "string" &&
        parsed.d.trim().length > 0 &&
        typeof parsed?.t === "string" &&
        parsed.t.trim().length > 0
      ) {
        return { kind: "device-key", deviceId: parsed.d.trim(), token: parsed.t.trim() };
      }
      return null;
    } catch {
      return null;
    }
  }

  const fallback = fallbackDeviceId?.trim() ?? "";
  if (!fallback) return null;
  return { kind: "legacy", deviceId: fallback, token: trimmed };
}

/**
 * Extracts and decodes `Authorization: Bearer <t3sk_... | t3k_...>` from an HTTP upgrade / health request header.
 */
export function extractBearerAccessKey(
  authHeader: string | string[] | undefined,
  clientIdHeader?: string | string[] | undefined,
): DecodedRemoteAccessKey | null {
  const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (typeof raw !== "string") return null;
  const m = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  if (!m) return null;
  const cid = Array.isArray(clientIdHeader) ? clientIdHeader[0] : clientIdHeader;
  return decodeRemoteAccessKey(m[1]!, typeof cid === "string" ? cid : undefined);
}

/**
 * Normalizes a user-supplied Remote Workspace Host address into a canonical `ws://` or `wss://` endpoint.
 * Accepts:
 *  - `https://remote.example.com:52018`   -> `wss://remote.example.com:52018/ws`
 *  - `https://t3.example.com/relay`       -> `wss://t3.example.com/relay/ws`
 *  - `wss://remote.example.com:52018/ws`  -> `wss://remote.example.com:52018/ws`
 *  - `http://127.0.0.1:18920`             -> `ws://127.0.0.1:18920/ws`
 *  - `remote.example.com:52018`           -> `wss://remote.example.com:52018/ws`
 */
function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (clean === "localhost" || clean === "::1") return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  return Boolean(m && Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255);
}

/**
 * Normalizes a Remote Workspace Host / Relay URL into a canonical `ws://` or `wss://` endpoint.
 * Non-loopback endpoints require TLS (`https://` / `wss://`) unless `allowInsecureRemote` is explicitly enabled.
 */
export function normalizeRemoteHostWsUrl(
  rawUrl: string,
  options?: { allowInsecureRemote?: boolean },
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Remote workspace host URL is empty");
  }
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : /^localhost(?::|\/|$)|^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?::|\/|$)|^\[::1\](?::|\/|$)/i.test(
          trimmed,
        )
      ? `ws://${trimmed}`
      : `wss://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid Remote Workspace Host URL: "${rawUrl}"`);
  }

  if (parsed.protocol === "https:") {
    parsed.protocol = "wss:";
  } else if (parsed.protocol === "http:") {
    parsed.protocol = "ws:";
  } else if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
    throw new Error(`Unsupported Remote Workspace Host protocol "${parsed.protocol}" in "${rawUrl}"`);
  }

  if (parsed.protocol === "ws:" && !isLoopbackHost(parsed.hostname) && !options?.allowInsecureRemote) {
    throw new Error(
      `Refusing plaintext ws:// connection to non-loopback host "${parsed.hostname}"; use https:// or wss://.`,
    );
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (cleanPath === "" || cleanPath === "/") {
    parsed.pathname = "/ws";
  } else if (!cleanPath.endsWith("/ws")) {
    parsed.pathname = `${cleanPath}/ws`;
  } else {
    parsed.pathname = cleanPath;
  }
  parsed.hash = "";
  return parsed.toString();
}
