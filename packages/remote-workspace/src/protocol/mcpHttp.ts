import type { WireMessage } from "./types.ts";

export const MCP_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "mcp-method",
  "mcp-name",
  "last-event-id",
  "x-t3-direct-tools",
] as const;
export const MCP_RESPONSE_HEADERS = [
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "cache-control",
] as const;

// Tool schemas can mirror primitive arguments in Mcp-Param-{HTTP field token}.
const parameterHeader = /^mcp-param-[a-z0-9!#$%&'*+.^_\x60|~-]+$/;

export function mcpHeaders(
  input: Readonly<Record<string, unknown>>,
  direction: "request" | "response" = "request",
): Record<string, string> {
  const allowed: readonly string[] =
    direction === "request" ? MCP_REQUEST_HEADERS : MCP_RESPONSE_HEADERS;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(input)) {
    const key = name.toLowerCase();
    if (!allowed.includes(key) && !(direction === "request" && parameterHeader.test(key))) continue;
    if (typeof value === "string" && !/[\r\n]/.test(value)) out[key] = value;
  }
  return out;
}

export const MCP_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MCP_WINDOW_BYTES = 512 * 1024;
export const MCP_CHUNK_BYTES = 64 * 1024;
export const DEFAULT_LOCAL_MCP_TIMEOUT_MS = 1_800_000;
export const MCP_STREAM_TIMEOUT = {
  code: "MCP_STREAM_TIMEOUT",
  status: 504,
  message: "MCP response timed out",
} as const;

const modernVersion = "2026-07-28";
const versionKey = "io.modelcontextprotocol/protocolVersion";
type JsonObject = Record<string, unknown>;
type Bindings = Map<string, string>;
type Observer = (frame: WireMessage) => void;
type Inspection =
  | { ok: true; rpc: unknown; beginList?: () => Observer }
  | { ok: false; status: 400; headers: Record<string, string>; body: string };

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

function routingHeader(key: string): boolean {
  return (
    key === "mcp-method" ||
    key === "mcp-name" ||
    key === "mcp-protocol-version" ||
    key === "mcp-session-id" ||
    key.startsWith("mcp-param-")
  );
}

/** Static local settings may provide e.g. authorization, never RPC routing. */
export function mergeMcpHeaders(dynamic: Record<string, string>, local: Record<string, string>) {
  const headers = new Headers(dynamic);
  let conflict: string | undefined;
  for (const [name, value] of Object.entries(local)) {
    const key = name.toLowerCase();
    if (
      routingHeader(key) ||
      (headers.has(key) && (key === "last-event-id" || key === "x-t3-direct-tools"))
    ) {
      if (headers.has(key) && headers.get(key) !== value) conflict ??= key;
      continue;
    }
    headers.set(name, value);
  }
  return { headers, conflict };
}

function mismatch(id: unknown, header: string): Inspection {
  return {
    ok: false,
    status: 400,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: typeof id === "string" || typeof id === "number" ? id : null,
      error: { code: -32020, message: "HeaderMismatch", data: { header } },
    }),
  };
}

function mirrors(value: unknown, header: string | undefined): boolean {
  if (value == null) return header === undefined;
  if (
    header === undefined ||
    !(typeof value === "string" || typeof value === "boolean" || Number.isSafeInteger(value))
  ) {
    return false;
  }
  const text = String(value);
  // Compare canonical Base64 directly. Buffer's permissive decoder would
  // otherwise accept malformed padding or non-alphabet characters.
  if (header.startsWith("=?base64?") && header.endsWith("?=")) {
    return header === "=?base64?" + Buffer.from(text, "utf8").toString("base64") + "?=";
  }
  return text === header && /^[\x20-\x7e]*$/.test(header) && header.trim() === header;
}

function parameterMismatch(
  headers: Record<string, string>,
  args: JsonObject,
  declared?: Bindings | null,
) {
  if (declared === null) return "mcp-param-*";
  const supplied = Object.keys(headers).filter((key) => key.startsWith("mcp-param-"));
  if (declared) {
    for (const [header, key] of declared) {
      if (!mirrors(Object.hasOwn(args, key) ? args[key] : undefined, headers[header]))
        return header;
    }
    return supplied.find((header) => !declared.has(header));
  }
  if (!supplied.length) return;
  // Before discovery, only a unique same-name argument can serve as a mirror.
  const names = new Map<string, string | null>();
  for (const key of Object.keys(args)) {
    const folded = key.toLowerCase();
    names.set(folded, names.has(folded) ? null : key);
  }
  for (const header of supplied) {
    const key = names.get(header.slice("mcp-param-".length));
    if (key == null || !parameterHeader.test(header) || !mirrors(args[key], headers[header]))
      return header;
  }
}

/** One catalog per lease and route. A listing can be carried by either a
 * buffered response or streamed JSON/SSE. Keep names only, never arguments. */
export class McpToolHeaders {
  private readonly tools = new Map<string, Bindings | null>();
  private revision = 0;

  get(name: string) {
    return this.tools.get(name);
  }

  observeList(id: unknown, continuation: boolean): Observer {
    const revision = continuation ? this.revision : ++this.revision;
    let sse = false;
    let accepted = false;
    let size = 0;
    const parts: Buffer[] = [];
    const finish = () => {
      if (size > MCP_RESPONSE_BYTES || revision !== this.revision) return;
      const text = Buffer.concat(parts).toString("utf8");
      const messages = sse
        ? text.split(/\r?\n\r?\n/).map((event) =>
            event
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n"),
          )
        : [text];
      for (const message of messages) {
        const response = object(parseJson(message));
        if (!response || response.id !== id) continue;
        const tools = object(response.result)?.tools;
        if (!Array.isArray(tools)) continue;
        if (!continuation) this.tools.clear();
        for (const item of tools) {
          const tool = object(item);
          if (typeof tool?.name !== "string") continue;
          const properties = object(object(tool.inputSchema)?.properties);
          const fields: Bindings = new Map();
          let valid = true;
          for (const [key, schema] of Object.entries(properties ?? {})) {
            const property = object(schema);
            if (!property || !Object.hasOwn(property, "x-mcp-header")) continue;
            const alias = property["x-mcp-header"];
            const header = typeof alias === "string" ? "mcp-param-" + alias.toLowerCase() : "";
            if (
              !parameterHeader.test(header) ||
              fields.has(header) ||
              !["integer", "string", "boolean"].includes(String(property.type))
            ) {
              valid = false;
              break;
            }
            fields.set(header, key);
          }
          this.tools.set(tool.name, valid ? fields : null);
        }
        break;
      }
    };
    return (frame) => {
      if (revision !== this.revision || size > MCP_RESPONSE_BYTES) return;
      if (frame.type === "t3mcp.http.head" || frame.type === "t3mcp.http.res") {
        if (!frame.ok || frame.status < 200 || frame.status >= 300) return;
        accepted = true;
        sse = frame.headers["content-type"]?.toLowerCase().includes("text/event-stream") === true;
      }
      if (!accepted) return;
      if (frame.type === "t3mcp.http.res" || frame.type === "t3mcp.http.chunk") {
        const data = Buffer.from(
          frame.type === "t3mcp.http.res" ? (frame.bodyBase64 ?? "") : frame.chunkBase64,
          "base64",
        );
        size += data.length;
        if (size <= MCP_RESPONSE_BYTES) parts.push(data);
        if (frame.type === "t3mcp.http.res") finish();
      } else if (frame.type === "t3mcp.http.end" && frame.ok) finish();
    };
  }
}

/** Validate before selecting a stream channel and again after local header
 * merging. Older clients without the modern envelope retain their transport. */
export function validateMcpRequest(
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  tools: McpToolHeaders,
  conflict?: string,
): Inspection {
  const rpc = method === "POST" && body?.length ? parseJson(body.toString("utf8")) : undefined;
  const request = object(rpc);
  const id = request?.id;
  if (conflict) return mismatch(id, conflict);
  if (method !== "POST") return { ok: true, rpc };
  const version = headers["mcp-protocol-version"];
  const params = object(request?.params);
  const bodyVersion = object(params?._meta)?.[versionKey];
  if (
    bodyVersion !== undefined &&
    (version !== undefined || bodyVersion === modernVersion) &&
    version !== bodyVersion
  ) {
    return mismatch(id, "mcp-protocol-version");
  }
  if (version !== modernVersion) return { ok: true, rpc };
  if (bodyVersion !== version) return mismatch(id, "mcp-protocol-version");
  const operation = request?.method;
  if (typeof operation !== "string" || !operation || headers["mcp-method"] !== operation)
    return mismatch(id, "mcp-method");
  let nameField: string | undefined;
  if (operation === "tools/call" || operation === "prompts/get") nameField = "name";
  else if (operation === "resources/read") nameField = "uri";
  else if (["tasks/get", "tasks/update", "tasks/cancel"].includes(operation)) nameField = "taskId";
  const name = nameField && params?.[nameField];
  if (
    nameField
      ? typeof name !== "string" || !mirrors(name, headers["mcp-name"])
      : headers["mcp-name"] !== undefined
  ) {
    return mismatch(id, "mcp-name");
  }
  const tool = operation === "tools/call";
  const badParam = parameterMismatch(
    headers,
    tool ? (object(params?.arguments) ?? {}) : {},
    tool && typeof name === "string" ? tools.get(name) : undefined,
  );
  if (badParam) return mismatch(id, badParam);
  if (operation === "tools/list") {
    // A request rejected by the stream limit must not invalidate an older
    // list response already in transit. Advance the revision on admission.
    const continuation = params?.cursor != null;
    return { ok: true, rpc, beginList: () => tools.observeList(id, continuation) };
  }
  return { ok: true, rpc };
}

export function mcpTimeoutMs(routeId: string, configured?: unknown, ceiling?: unknown): number {
  const fallback =
    routeId === "t3-code" || routeId === "t3-code-direct"
      ? 3_900_000
      : DEFAULT_LOCAL_MCP_TIMEOUT_MS;
  const timeout = mcpTimeoutField(configured).timeout ?? fallback;
  return Math.min(timeout, mcpTimeoutField(ceiling).timeout ?? timeout);
}

export function mcpTimeoutField(value: unknown): { timeout?: number } {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2_147_483_647
    ? { timeout: value }
    : {};
}

/** The CLI and the HTTP dispatcher read the same per-proxy route settings.
 * Dynamic reconfiguration updates only validated, explicitly supplied fields. */
export class McpRouteTimeouts {
  private readonly overrides = new Map<string, number>();

  constructor(options: {
    t3McpBridgeRoutes?: readonly string[];
    t3McpTimeouts?: Readonly<Record<string, number>>;
  }) {
    for (const route of options.t3McpBridgeRoutes ?? [])
      this.update(route, options.t3McpTimeouts?.[route]);
  }

  update(routeId: string, value: unknown): void {
    const { timeout } = mcpTimeoutField(value);
    if (timeout !== undefined) this.overrides.set(routeId, timeout);
  }

  get(routeId: string): number {
    return mcpTimeoutMs(routeId, this.overrides.get(routeId));
  }
}
