/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers, t3code/prefer-effect-fn -- Bridges non-Effect WebSocket remote workspace client into Effect adapters. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  RemoteWorkspaceClient as BundledRemoteWorkspaceClient,
  WorkspacePathMapper as BundledWorkspacePathMapper,
  fetchRemoteAccounts as bundledFetchRemoteAccounts,
  fetchRemoteProviderLimits as bundledFetchRemoteProviderLimits,
  type AgentEngineKind,
  type SessionPurpose,
} from "@t3tools/remote-workspace/client";

import {
  resolveProviderRemoteExecutionMode,
  settingsSecretLiteral,
  type CodexSettings,
  type RemoteLocalMcpEngine,
  type RemoteLocalMcpServerConfig,
  type RuntimeMode as T3RuntimeMode,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexError from "effect-codex-app-server/errors";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../../config.ts";
import {
  CODEX_DRIVER_KIND,
  type CodexAppServerClientFactoryShape,
  type CodexAppServerClientOpenInput,
} from "./CodexAdapterSupport.ts";
import { makeCodexAppServerProtocolLogger } from "./CodexAdapter.ts";

// Minimal runtime types for @t3tools/remote-workspace bridge.

type RemoteRuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";
export type RemoteFilesystemScope = "follow-runtime-mode" | "workspace-only";

/**
 * Fiber-local flag set by remote Driver `snapshot.refreshUsage({ fresh: true })` so manual user
 * refreshes bypass the Host's 90s limits cache while automatic background refreshes reuse it (P1-03).
 */
export const RemoteUsageForceRefresh = Context.Reference<boolean>("t3/remote/UsageForceRefresh", {
  defaultValue: () => false,
});

let activeRemoteFilesystemScope: RemoteFilesystemScope = "follow-runtime-mode";
const remoteFilesystemScopeListeners = new Set<(scope: RemoteFilesystemScope) => void>();
let activeRemoteLocalMcpServers: ReadonlyArray<RemoteLocalMcpServerConfig> = [];

export function setActiveRemoteLocalMcpServers(
  servers: ReadonlyArray<RemoteLocalMcpServerConfig> | undefined,
): void {
  activeRemoteLocalMcpServers = Array.isArray(servers) ? servers : [];
}

export type LocalMcpTargetSpecLike =
  | {
      readonly transport?: "http";
      readonly url: string;
      readonly headers?: Record<string, string>;
    }
  | {
      readonly transport: "stdio";
      readonly command: string;
      readonly args?: ReadonlyArray<string>;
      readonly env?: Record<string, string>;
      readonly cwd?: string;
    };

export function getActiveLocalMcpTargetsForDriver(
  driver: RemoteLocalMcpEngine,
): Record<string, LocalMcpTargetSpecLike> {
  const out: Record<string, LocalMcpTargetSpecLike> = {};
  for (const item of activeRemoteLocalMcpServers) {
    if (!item || !item.enabled) continue;
    if (!item.engines.includes(driver)) continue;
    const slug = item.slug
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 31);
    if (!slug || !/^[a-z0-9]/.test(slug)) continue;
    const routeId = `local-${slug}`;
    if (item.transport === "stdio") {
      const cmd = item.command?.trim() ?? "";
      if (!cmd) continue;
      out[routeId] = {
        transport: "stdio",
        command: cmd,
        ...(item.args && item.args.length > 0 ? { args: [...item.args] } : {}),
        ...(item.env && Object.keys(item.env).length > 0 ? { env: { ...item.env } } : {}),
        ...(item.cwd?.trim() ? { cwd: item.cwd.trim() } : {}),
      };
    } else {
      const url = item.url?.trim() ?? "";
      if (!url) continue;
      out[routeId] = {
        transport: "http",
        url,
        ...(item.headers && Object.keys(item.headers).length > 0
          ? { headers: { ...item.headers } }
          : {}),
      };
    }
  }
  return out;
}

export function getActiveRemoteFilesystemScope(): RemoteFilesystemScope {
  return activeRemoteFilesystemScope;
}

export function subscribeRemoteFilesystemScopeChanges(
  listener: (scope: RemoteFilesystemScope) => void,
): () => void {
  remoteFilesystemScopeListeners.add(listener);
  return () => {
    remoteFilesystemScopeListeners.delete(listener);
  };
}

export function setActiveRemoteFilesystemScope(scope: RemoteFilesystemScope | undefined): void {
  const next: RemoteFilesystemScope =
    scope === "workspace-only" ? "workspace-only" : "follow-runtime-mode";
  activeRemoteFilesystemScope = next;
  for (const entryPromise of clientPool.values()) {
    void entryPromise
      .then((entry) => {
        if (entry.client.updateFilesystemScope) {
          entry.client.updateFilesystemScope(next);
        } else {
          entry.client.bridge?.updateFilesystemScope?.(next);
        }
      })
      .catch(() => {});
  }
  for (const listener of remoteFilesystemScopeListeners) {
    try {
      listener(next);
    } catch {
      // isolate listener errors
    }
  }
}

export function normalizeRemoteWorkspaceWsUrlSafe(rawUrl: string): string {
  try {
    return normalizeRemoteWorkspaceWsUrl(rawUrl);
  } catch {
    return rawUrl.trim();
  }
}

interface RemoteApprovalReq {
  threadId: string;
  leaseId: string;
  leaseGeneration?: number;
  opId?: string;
  workspaceDir: string;
  tool: string;
  args: Record<string, unknown>;
  clientDisplayPath?: string;
  isOutsideWorkspace?: boolean;
  canAcceptForSession?: boolean;
  subagentThreadId?: string;
  signal: AbortSignal;
}

type RemoteApprovalHandler = (
  req: RemoteApprovalReq,
) => Promise<"accept" | "acceptForSession" | "decline">;

interface RemoteCodexProxyHandleLike {
  readonly threadId: string;
  readonly workspaceId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly primaryDir: string;
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  onNotification(listener: (method: string, params: unknown) => void): () => void;
  onServerRequest(
    listener: (req: { serverRequestId: string; method: string; params: unknown }) => void,
  ): () => void;
  respondServerRequest(serverRequestId: string, result: unknown): void;
  respondServerRequestError(
    serverRequestId: string,
    error: { code: number; message: string; data?: unknown },
  ): void;
  onTerminated(listener: (info: { code: number | null; reason: string }) => void): () => void;
  close(killBackground?: boolean): Promise<void>;
}

export interface RemoteClaudeProxyHandleLike {
  readonly threadId: string;
  readonly workspaceId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly primaryDir: string;
  writeLine(line: string): void;
  endStdin(): void;
  onStdoutLine(listener: (line: string) => void): () => void;
  onStderrLine(listener: (line: string) => void): () => void;
  onTerminated(listener: (info: { code: number | null; reason: string }) => void): () => void;
  close(killBackground?: boolean): Promise<void>;
}

export interface RemoteAgyProxyHandleLike {
  readonly threadId: string;
  readonly workspaceId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly primaryDir: string;
  writeLine(line: string): void;
  endStdin(): void;
  onStdoutLine(listener: (line: string) => void): () => void;
  onStderrLine(listener: (line: string) => void): () => void;
  onTerminated(listener: (info: { code: number | null; reason: string }) => void): () => void;
  close(killBackground?: boolean): Promise<void>;
}

interface RemoteWorkspaceClientLike {
  readonly isConnected: boolean;
  readonly remoteHostName: string;
  updateFilesystemScope?: (scope: RemoteFilesystemScope, threadId?: string) => void;
  readonly bridge?: {
    updateRuntimeMode?: (threadId: string, mode: RemoteRuntimeMode) => void;
    updateFilesystemScope?: (scope: RemoteFilesystemScope) => void;
  };
  readonly capabilities: {
    readonly platform: string;
    readonly engines: ReadonlyArray<{
      readonly kind: "codex" | "claude" | "agy";
      readonly available: boolean;
      readonly proxyEnforced?: boolean;
      readonly version?: string;
      readonly reason?: string;
    }>;
  } | null;
  connect(): Promise<{
    hostName: string;
    capabilities: {
      platform: string;
      engines: ReadonlyArray<{
        kind: "codex" | "claude" | "agy";
        available: boolean;
        proxyEnforced?: boolean;
        readonly version?: string;
        reason?: string;
      }>;
    };
  }>;
  openCodexProxy(input: {
    threadId?: string;
    primaryDir: string;
    extraRoots?: ReadonlyArray<{ id: string; dir: string; readOnly?: boolean }>;
    accountId?: string;
    runtimeMode?: RemoteRuntimeMode;
    filesystemScope?: RemoteFilesystemScope;
    purpose?: SessionPurpose;
    allowWorkspaceTools?: boolean;
    projectInstructions?: string;
    autoDiscoverInstructions?: boolean;
    allowedAttachmentDirs?: ReadonlyArray<string>;
    localMcpTargets?: Record<string, LocalMcpTargetSpecLike>;
  }): Promise<RemoteCodexProxyHandleLike>;
  openClaudeProxy(input: {
    threadId?: string;
    primaryDir: string;
    extraRoots?: ReadonlyArray<{ id: string; dir: string; readOnly?: boolean }>;
    accountId?: string;
    runtimeMode?: RemoteRuntimeMode;
    filesystemScope?: RemoteFilesystemScope;
    purpose?: SessionPurpose;
    allowWorkspaceTools?: boolean;
    projectInstructions?: string;
    autoDiscoverInstructions?: boolean;
    requestedArgs?: ReadonlyArray<string>;
    t3McpTargets?: Record<string, { url: string; headers?: Record<string, string> }>;
    localMcpTargets?: Record<string, LocalMcpTargetSpecLike>;
  }): Promise<RemoteClaudeProxyHandleLike>;
  openAgyProxy(input: {
    threadId?: string;
    primaryDir: string;
    extraRoots?: ReadonlyArray<{ id: string; dir: string; readOnly?: boolean }>;
    accountId?: string;
    runtimeMode?: RemoteRuntimeMode;
    filesystemScope?: RemoteFilesystemScope;
    purpose?: SessionPurpose;
    allowWorkspaceTools?: boolean;
    projectInstructions?: string;
    autoDiscoverInstructions?: boolean;
    mode?: "acp" | "login";
    localMcpTargets?: Record<string, LocalMcpTargetSpecLike>;
  }): Promise<RemoteAgyProxyHandleLike>;
  disconnect(): Promise<void>;
}

export interface WorkspacePathMapperLike {
  resolve(inputPath: string): {
    readonly canonicalKey: string;
    readonly requestedNativePath: string;
  };
  resolveEntry(inputPath: string): {
    readonly canonicalKey: string;
    readonly requestedNativePath: string;
  };
}

interface RemoteWorkspaceModule {
  RemoteWorkspaceClient: new (opts: {
    serverUrl: string;
    accessKey?: string;
    deviceId: string;
    deviceName?: string;
    token: string;
    onApprovalRequired?: RemoteApprovalHandler;
    autoReconnect?: boolean;
  }) => RemoteWorkspaceClientLike;
  WorkspacePathMapper?: new (
    primaryDir: string,
    extraRoots?: ReadonlyArray<{ id: string; dir: string; readOnly?: boolean }>,
    options?: { allowFullFilesystem?: boolean },
  ) => WorkspacePathMapperLike;
}

const BUNDLED_REMOTE_WORKSPACE_MODULE: RemoteWorkspaceModule = {
  RemoteWorkspaceClient:
    BundledRemoteWorkspaceClient as unknown as RemoteWorkspaceModule["RemoteWorkspaceClient"],
  WorkspacePathMapper: BundledWorkspacePathMapper as unknown as NonNullable<
    RemoteWorkspaceModule["WorkspacePathMapper"]
  >,
};

let cachedRemoteModule: Promise<RemoteWorkspaceModule> | null = null;

async function loadRemoteWorkspaceModule(): Promise<RemoteWorkspaceModule> {
  const envPath = process.env.T3_REMOTE_WORKSPACE_MODULE?.trim();
  if (!envPath) {
    return BUNDLED_REMOTE_WORKSPACE_MODULE;
  }
  if (cachedRemoteModule) return cachedRemoteModule;
  const loader = (async () => {
    const spec = envPath.startsWith("file://")
      ? envPath
      : NodeURL.pathToFileURL(NodePath.resolve(envPath)).href;
    return (await import(spec)) as RemoteWorkspaceModule;
  })();
  cachedRemoteModule = loader;
  loader.catch(() => {
    if (cachedRemoteModule === loader) {
      cachedRemoteModule = null;
    }
  });
  return loader;
}

// Settings helpers

export interface ResolvedRemoteCodexConfig {
  readonly serverUrl: string;
  readonly deviceId: string;
  readonly token: string;
}

const REMOTE_ACCESS_KEY_PREFIX = "t3k_";
const REMOTE_API_KEY_PREFIX = "t3sk_";

let cachedPersistentClientId: string | null = null;

/**
 * Generates and persists a stable per-machine client ID (`win-<host>-<6hex>`) so multiple computers
 * can share ONE standard `t3sk_...` API Key simultaneously without colliding or kicking each other.
 */
export function getOrCreatePersistentRemoteClientId(explicitStateDir?: string): string {
  if (!explicitStateDir && cachedPersistentClientId) {
    return cachedPersistentClientId;
  }
  const baseDir = explicitStateDir || NodePath.join(NodeOS.homedir(), ".t3", "userdata");
  const idFile = NodePath.join(baseDir, "remote-client-id");
  try {
    if (NodeFS.existsSync(idFile)) {
      const existing = NodeFS.readFileSync(idFile, "utf8").trim();
      if (existing && /^[A-Za-z0-9_.-]{3,96}$/.test(existing)) {
        if (!explicitStateDir) cachedPersistentClientId = existing;
        return existing;
      }
    }
  } catch {
    // ignore read error and generate below
  }
  // oxlint-disable-next-line t3code/no-global-process-runtime -- pure sync client-id prefix helper outside Effect runtime
  const rawPlatform = NodeOS.platform();
  const plat = rawPlatform === "win32" ? "win" : rawPlatform === "darwin" ? "mac" : "lin";
  const hostSlug =
    NodeOS.hostname()
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 24) || "client";
  const generated = `${plat}-${hostSlug}-${NodeCrypto.randomBytes(3).toString("hex")}`;
  try {
    NodeFS.mkdirSync(baseDir, { recursive: true });
    NodeFS.writeFileSync(idFile, `${generated}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // non-fatal if directory is read-only
  }
  if (!explicitStateDir) cachedPersistentClientId = generated;
  return generated;
}

/**
 * Normalizes a user-facing Remote Workspace Host / Relay URL into a canonical `ws://` or `wss://` endpoint.
 * Accepts `https://remote.example.com:52018`, `wss://host/ws`, `http://127.0.0.1:18920`, or bare `host:port`.
 */
export function normalizeRemoteWorkspaceWsUrl(rawUrl: string): string {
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
    throw new Error(`Invalid remoteWorkspaceUrl "${rawUrl}"`);
  }

  if (parsed.protocol === "https:") {
    parsed.protocol = "wss:";
  } else if (parsed.protocol === "http:") {
    parsed.protocol = "ws:";
  } else if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
    throw new Error(
      `Invalid remoteWorkspaceUrl "${rawUrl}": must start with https://, wss://, http://, or ws://`,
    );
  }

  const hostNorm = parsed.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const isLoopback =
    hostNorm === "localhost" ||
    hostNorm === "::1" ||
    hostNorm === "0:0:0:0:0:0:0:1" ||
    /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(
      hostNorm,
    );
  if (parsed.protocol === "ws:" && !isLoopback) {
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

/**
 * Decodes:
 *  1) Standard multi-device API Key (`t3sk_...`) paired with this machine's persistent clientId
 *  2) Legacy single-device composite Access Key (`t3k_...`)
 *  3) Legacy `(deviceId, t3rw_...)` pair
 */
export function decodeRemoteAccessKeyInput(
  rawKey: string,
  fallbackDeviceId?: string,
  stateDir?: string,
): {
  readonly kind: "api-key" | "device-key" | "legacy";
  readonly deviceId: string;
  readonly token: string;
} | null {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(REMOTE_API_KEY_PREFIX)) {
    if (trimmed.length < REMOTE_API_KEY_PREFIX.length + 16) return null;
    const clientId = fallbackDeviceId?.trim() || getOrCreatePersistentRemoteClientId(stateDir);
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
  const deviceId = fallbackDeviceId?.trim() || getOrCreatePersistentRemoteClientId(stateDir);
  return { kind: "legacy", deviceId, token: trimmed };
}

export function resolveRemoteWorkspaceConfig(
  settings: {
    readonly remoteWorkspaceUrl: string;
    readonly remoteDeviceId: string;
    readonly remotePairingToken: CodexSettings["remotePairingToken"];
  },
  providerLabel: string,
): ResolvedRemoteCodexConfig {
  const serverUrl = normalizeRemoteWorkspaceWsUrl(settings.remoteWorkspaceUrl);
  const rawSecret = settingsSecretLiteral(settings.remotePairingToken).trim();
  if (!rawSecret) {
    throw new Error(
      `Remote access key is empty or unresolved. Configure Settings -> Providers -> Remote Workspace Host (or ${providerLabel}).`,
    );
  }
  const decoded = decodeRemoteAccessKeyInput(rawSecret, settings.remoteDeviceId);
  if (!decoded) {
    throw new Error(
      `Invalid Remote API key for ${providerLabel}. Paste a valid t3sk_... API key (or legacy t3k_... key) from your Remote Workspace Host.`,
    );
  }
  return { serverUrl, deviceId: decoded.deviceId, token: decoded.token };
}

export function isRemoteCodexSettings(
  settings:
    | (Pick<CodexSettings, "remoteWorkspaceUrl"> & {
        readonly remoteExecutionMode?: string | undefined;
      })
    | null
    | undefined,
): boolean {
  return (
    resolveProviderRemoteExecutionMode(settings) === "remote" &&
    Boolean(settings?.remoteWorkspaceUrl && settings.remoteWorkspaceUrl.trim().length > 0)
  );
}

export function resolveRemoteCodexConfig(settings: CodexSettings): ResolvedRemoteCodexConfig {
  return resolveRemoteWorkspaceConfig(settings, "Codex");
}

/**
 * Reads cached/local account email metadata directly from Remote Workspace Host
 * (`GET /api/sync/accounts`) with ZERO upstream CLI cold-starts (Fixes H3!).
 */
export async function fetchRemoteAccountEmail(
  settings: {
    readonly remoteWorkspaceUrl: string;
    readonly remoteDeviceId: string;
    readonly remotePairingToken: CodexSettings["remotePairingToken"];
    readonly remoteAccountId?: string | undefined;
  },
  engine: AgentEngineKind,
  stateDir?: string,
): Promise<string | undefined> {
  const cfg = resolveRemoteWorkspaceConfig(settings, engine);
  const rawSecret = settingsSecretLiteral(settings.remotePairingToken).trim();
  const decoded = decodeRemoteAccessKeyInput(rawSecret, settings.remoteDeviceId, stateDir);
  const accessKey = decoded?.kind === "api-key" ? decoded.token : rawSecret;
  const explicitAccountId = settings.remoteAccountId?.trim().toLowerCase() || undefined;
  const res = await bundledFetchRemoteAccounts({
    serverUrl: cfg.serverUrl,
    accessKey,
    clientId: cfg.deviceId,
    deviceName: NodeOS.hostname(),
  });
  const matching = res.accounts.filter((a) => a.engine === engine && a.enabled);
  const picked = explicitAccountId
    ? matching.find((a) => a.accountId.trim().toLowerCase() === explicitAccountId)
    : (matching.find((a) => a.isDefault) ??
      matching.find((a) => a.accountId.trim().toLowerCase() === "default"));
  return picked?.email?.trim() || undefined;
}

/**
 * Fetches live 5h/7d provider subscription limits directly from the Remote Workspace Host
 * (`GET /api/sync/provider-limits`) so native T3 Usage Limits & UsageLimitsPooled reflect real
 * 107 account quotas for Claude, Antigravity, and Codex accounts!
 */
export async function probeRemoteProviderLimitsSnapshot(
  settings: {
    readonly remoteWorkspaceUrl: string;
    readonly remoteDeviceId: string;
    readonly remotePairingToken: CodexSettings["remotePairingToken"];
    readonly remoteAccountId?: string | undefined;
  },
  engine: AgentEngineKind,
  stateDir?: string,
  refresh = false,
): Promise<{
  readonly usageLimits: ServerProviderUsageLimits;
  readonly email?: string;
  readonly planLabel?: string;
}> {
  const cfg = resolveRemoteWorkspaceConfig(settings, engine);
  const rawSecret = settingsSecretLiteral(settings.remotePairingToken).trim();
  const decoded = decodeRemoteAccessKeyInput(rawSecret, settings.remoteDeviceId, stateDir);
  const accessKey = decoded?.kind === "api-key" ? decoded.token : rawSecret;
  const explicitAccountId = settings.remoteAccountId?.trim().toLowerCase() || undefined;
  const res = await bundledFetchRemoteProviderLimits(
    {
      serverUrl: cfg.serverUrl,
      accessKey,
      clientId: cfg.deviceId,
      deviceName: NodeOS.hostname(),
    },
    {
      engine,
      ...(explicitAccountId ? { accountId: explicitAccountId } : { resolveDefault: true }),
      refresh,
    },
  );
  const snap =
    (res.snapshot &&
    res.snapshot.engine === engine &&
    (!explicitAccountId || res.snapshot.accountId === explicitAccountId)
      ? res.snapshot
      : undefined) ??
    res.limits.find(
      (item) =>
        item.engine === engine && (!explicitAccountId || item.accountId === explicitAccountId),
    );
  const checkedAt = snap?.checkedAt || new Date().toISOString();
  if (!snap) {
    return {
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message: `Remote Host returned no usage limits snapshot for ${engine}/${explicitAccountId ?? "default"}.`,
        },
      },
    };
  }
  const windows: ServerProviderUsageWindow[] = snap.windows.map((w) => ({
    id: w.id,
    kind: w.kind,
    label: w.label,
    usedPercent: Math.max(0, Math.min(100, w.usedPercent)),
    ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
    ...(typeof w.windowDurationMins === "number" && Number.isFinite(w.windowDurationMins)
      ? { windowDurationMins: Math.max(0, Math.floor(w.windowDurationMins)) }
      : {}),
  }));
  // Map both "unsupported" and "unauthenticated" to "unsupported" so resolveUsageLimitsAfterProbe
  // clears stale windows instead of keeping a previous account's quota bars on sign-out!
  const unavailableReason =
    snap.unavailableReason === "unsupported" || snap.unavailableReason === "unauthenticated"
      ? ("unsupported" as const)
      : ("probeFailed" as const);
  const usageLimits: ServerProviderUsageLimits = {
    checkedAt,
    windows,
    ...(windows.length === 0 && (snap.unavailableReason || snap.unavailableMessage)
      ? {
          unavailable: {
            reason: unavailableReason,
            ...(snap.unavailableMessage ? { message: snap.unavailableMessage } : {}),
          },
        }
      : {}),
  };
  return {
    usageLimits,
    ...(snap.email ? { email: snap.email } : {}),
    ...(snap.planLabel ? { planLabel: snap.planLabel } : {}),
  };
}

function mapT3RuntimeMode(mode: T3RuntimeMode): RemoteRuntimeMode {
  switch (mode) {
    case "full-access":
      return "full-access";
    case "auto-accept-edits":
      return "auto-accept-edits";
    case "auto":
      return "auto";
    default:
      return "approval-required";
  }
}

// Race-free shared per-device connection pool

interface PooledClientEntry {
  client: RemoteWorkspaceClientLike;
  refCount: number;
  idleTimer: NodeJS.Timeout | undefined;
  approvalHandlersByThread: Map<string, RemoteApprovalHandler>;
  WorkspacePathMapper?: RemoteWorkspaceModule["WorkspacePathMapper"];
}

/**
 * Stores a shared creation Promise synchronously BEFORE the first `await` so 20 concurrent
 * first-time acquires for the same (url, deviceId, token) produce EXACTLY ONE underlying client!
 */
const clientPool = new Map<string, Promise<PooledClientEntry>>();

function poolKey(cfg: ResolvedRemoteCodexConfig): string {
  const tokenHash = NodeCrypto.createHash("sha256").update(cfg.token, "utf8").digest("hex");
  return `${cfg.serverUrl}|${cfg.deviceId}|${tokenHash}`;
}

export async function acquirePooledRemoteClient(
  cfg: ResolvedRemoteCodexConfig,
  moduleLoader: () => Promise<RemoteWorkspaceModule> = loadRemoteWorkspaceModule,
): Promise<{
  entry: PooledClientEntry;
  release: () => void;
}> {
  const key = poolKey(cfg);
  let entryPromise = clientPool.get(key);
  if (!entryPromise) {
    const createdPromise = (async (): Promise<PooledClientEntry> => {
      const mod = await moduleLoader();
      const approvalHandlersByThread = new Map<string, RemoteApprovalHandler>();
      const client = new mod.RemoteWorkspaceClient({
        serverUrl: cfg.serverUrl,
        ...(cfg.token.startsWith(REMOTE_API_KEY_PREFIX) ? { accessKey: cfg.token } : {}),
        deviceId: cfg.deviceId,
        deviceName: `T3 Code (${NodeOS.hostname()})`,
        token: cfg.token,
        autoReconnect: true,
        onApprovalRequired: async (req) => {
          const handler = approvalHandlersByThread.get(req.threadId);
          if (!handler) return "decline";
          return handler(req);
        },
      });
      return {
        client,
        refCount: 0,
        idleTimer: undefined,
        approvalHandlersByThread,
        ...(mod.WorkspacePathMapper ? { WorkspacePathMapper: mod.WorkspacePathMapper } : {}),
      };
    })();
    clientPool.set(key, createdPromise);
    entryPromise = createdPromise;
    createdPromise.catch(() => {
      if (clientPool.get(key) === createdPromise) {
        clientPool.delete(key);
      }
    });
  }

  const capturedPromise = entryPromise;
  const entry = await capturedPromise;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  entry.refCount += 1;

  try {
    if (!entry.client.isConnected) {
      await entry.client.connect();
    }
  } catch (err) {
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount === 0 && clientPool.get(key) === capturedPromise) {
      clientPool.delete(key);
      await entry.client.disconnect().catch(() => {});
    }
    throw err;
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount === 0) {
      entry.idleTimer = setTimeout(() => {
        if (entry.refCount === 0 && clientPool.get(key) === capturedPromise) {
          clientPool.delete(key);
          void entry.client.disconnect().catch(() => {});
        }
      }, 30_000);
      entry.idleTimer.unref?.();
    }
  };

  return { entry, release };
}

// Formatting helpers for approval UI prompts

function formatCommandForApproval(args: Record<string, unknown>, tool: string): string {
  if (Array.isArray(args.argv) && args.argv.length > 0) {
    // Preserve exact argv token boundaries using shell-safe quoting so spaces inside args aren't ambiguous!
    return args.argv
      .map((arg) => {
        const s = String(arg);
        return /[\s"'\\]/.test(s) ? JSON.stringify(s) : s;
      })
      .join(" ");
  }
  if (typeof args.command === "string" && args.command.trim()) {
    return args.command;
  }
  return `${tool} ${JSON.stringify(args)}`;
}

function formatFileOpReason(req: RemoteApprovalReq): string {
  const subPrefix = req.subagentThreadId ? "[Subagent] " : "";
  const scopePrefix = req.isOutsideWorkspace ? "[Outside workspace] " : "";
  const target = req.clientDisplayPath ?? req.workspaceDir;
  switch (req.tool) {
    case "workspace_delete":
      return `${subPrefix}${scopePrefix}DELETE (move to trash): ${target}`;
    case "workspace_move":
      return `${subPrefix}${scopePrefix}MOVE${req.args.overwrite ? " (OVERWRITE)" : ""}: ${String(req.args.from ?? "")} -> ${String(req.args.to ?? "")}`;
    case "workspace_write_file":
      return `${subPrefix}${scopePrefix}WRITE file: ${target}`;
    case "workspace_edit_file":
      return `${subPrefix}${scopePrefix}EDIT file: ${target}`;
    case "workspace_mkdir":
      return `${subPrefix}${scopePrefix}CREATE directory: ${target}`;
    case "workspace_read_file":
    case "workspace_list_dir":
    case "workspace_stat":
    case "workspace_glob":
    case "workspace_grep":
    case "workspace_view_image":
      return `${subPrefix}${scopePrefix}READ (${req.tool}): ${target}`;
    default:
      return `${subPrefix}${scopePrefix}${req.tool} on ${target}`;
  }
}

// Virtual Stdio adapter bridging RemoteCodexProxyHandle and effect-codex-app-server

const textEncoder = new TextEncoder();

function makeRemoteCodexStdio(
  proxy: RemoteCodexProxyHandleLike,
  opts?: {
    registerApprovalHandler?: (handler: RemoteApprovalHandler) => () => void;
  },
): Effect.Effect<
  {
    readonly stdio: Stdio.Stdio;
    readonly terminationError: Effect.Effect<CodexError.CodexAppServerError>;
  },
  never,
  Scope.Scope
> {
  return Effect.gen(function* () {
    // Per-stdio TextDecoder instance (never share streaming decoder state across sessions!)
    const textDecoder = new TextDecoder();
    const incoming = yield* Queue.unbounded<Uint8Array, Cause.Done<void>>();
    let terminationInfo: { code: number | null; reason: string } = {
      code: 1,
      reason: "Remote Codex proxy session closed",
    };

    // Track active & settled native turns cleanly so late turn/start responses NEVER revive settled turns! (Fixes P0-07!)
    const activeTurnByNativeThread = new Map<string, string>();
    const settledNativeTurns = new Set<string>();
    const turnWaitersByNativeThread = new Map<string, Set<() => void>>();
    let primaryNativeThreadId: string | undefined;

    const pendingLocalApprovals = new Map<
      string,
      (decision: "accept" | "acceptForSession" | "decline") => void
    >();
    // Track finalized/cancelled local approval IDs so late user clicks NEVER leak into remote server_response! (Fixes P1-06!)
    const settledLocalApprovalIds = new Set<string>();
    const markLocalApprovalSettled = (id: string) => {
      settledLocalApprovalIds.add(id);
      if (settledLocalApprovalIds.size > 1000) {
        const oldest = settledLocalApprovalIds.values().next().value;
        if (oldest) settledLocalApprovalIds.delete(oldest);
      }
    };

    const registerActiveTurn = (tid: string, turnId: string) => {
      const turnKey = `${tid}:${turnId}`;
      if (settledNativeTurns.has(turnKey)) return;
      activeTurnByNativeThread.set(tid, turnId);
      const waiters = turnWaitersByNativeThread.get(tid);
      if (waiters) {
        for (const wake of waiters) wake();
        turnWaitersByNativeThread.delete(tid);
      }
    };

    const settleActiveTurn = (tid: string, turnId: string) => {
      const turnKey = `${tid}:${turnId}`;
      settledNativeTurns.add(turnKey);
      if (settledNativeTurns.size > 2000) {
        const oldest = settledNativeTurns.values().next().value;
        if (oldest) settledNativeTurns.delete(oldest);
      }
      if (activeTurnByNativeThread.get(tid) === turnId) {
        activeTurnByNativeThread.delete(tid);
      }
    };

    const waitForSubagentTurn = async (
      subTid: string,
      signal: AbortSignal,
    ): Promise<string | undefined> => {
      const immediate = activeTurnByNativeThread.get(subTid);
      if (immediate) return immediate;
      if (signal.aborted) return undefined;
      return new Promise<string | undefined>((resolve) => {
        let done = false;
        const finish = (val: string | undefined) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          const set = turnWaitersByNativeThread.get(subTid);
          set?.delete(onWake);
          if (set && set.size === 0) turnWaitersByNativeThread.delete(subTid);
          resolve(val);
        };
        const onWake = () => finish(activeTurnByNativeThread.get(subTid));
        const onAbort = () => finish(undefined);
        const timer = setTimeout(() => finish(activeTurnByNativeThread.get(subTid)), 500);
        let set = turnWaitersByNativeThread.get(subTid);
        if (!set) {
          set = new Set();
          turnWaitersByNativeThread.set(subTid, set);
        }
        set.add(onWake);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    };

    const pushLine = (obj: Record<string, unknown>) => {
      Queue.offerUnsafe(incoming, textEncoder.encode(`${JSON.stringify(obj)}\n`));
    };

    const unsubNotif = proxy.onNotification((method, params) => {
      if (params && typeof params === "object") {
        const p = params as Record<string, unknown>;
        const tid = typeof p.threadId === "string" ? p.threadId : undefined;
        const turn = p.turn as Record<string, unknown> | undefined;
        const turnId =
          typeof p.turnId === "string"
            ? p.turnId
            : typeof turn?.id === "string"
              ? turn.id
              : undefined;
        if (method === "turn/started" && tid && turnId) {
          if (!primaryNativeThreadId) primaryNativeThreadId = tid;
          registerActiveTurn(tid, turnId);
        } else if (method === "turn/completed" && tid && turnId) {
          settleActiveTurn(tid, turnId);
        }
      }
      pushLine({
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });

    const unsubServerReq = proxy.onServerRequest(({ serverRequestId, method, params }) => {
      pushLine({
        jsonrpc: "2.0",
        id: serverRequestId,
        method,
        ...(params !== undefined ? { params } : {}),
      });
    });

    const unsubTerm = proxy.onTerminated((info) => {
      terminationInfo = info;
      for (const [id, resolve] of pendingLocalApprovals.entries()) {
        markLocalApprovalSettled(id);
        resolve("decline");
      }
      pendingLocalApprovals.clear();
      Queue.endUnsafe(incoming);
    });

    const unsubApproval = opts?.registerApprovalHandler?.(async (req) => {
      if (req.signal.aborted) return "decline";

      // Strict attribution (Fixes P0-07!):
      // Subagent approvals MUST bind to that subagent's own active turn — NEVER fall back to root agent!
      let nativeThreadId: string | undefined;
      let nativeTurnId: string | undefined;
      if (req.subagentThreadId) {
        nativeThreadId = req.subagentThreadId;
        nativeTurnId = await waitForSubagentTurn(req.subagentThreadId, req.signal);
      } else {
        nativeThreadId = primaryNativeThreadId;
        nativeTurnId = nativeThreadId ? activeTurnByNativeThread.get(nativeThreadId) : undefined;
      }
      if (!nativeThreadId || !nativeTurnId || req.signal.aborted) {
        return "decline";
      }

      const localReqId = `local_appr_${NodeCrypto.randomBytes(8).toString("hex")}`;
      const isCommandLike = req.tool === "workspace_exec" || req.tool === "workspace_task_control";
      const targetDisplay = req.clientDisplayPath ?? req.workspaceDir;
      const subPrefix = req.subagentThreadId ? "[Subagent] " : "";

      return new Promise<"accept" | "acceptForSession" | "decline">((resolve) => {
        let settled = false;
        const finish = (decision: "accept" | "acceptForSession" | "decline") => {
          if (settled) return;
          settled = true;
          pendingLocalApprovals.delete(localReqId);
          markLocalApprovalSettled(localReqId);
          req.signal.removeEventListener("abort", onAbort);
          resolve(decision);
        };
        const onAbort = () => finish("decline");
        req.signal.addEventListener("abort", onAbort, { once: true });
        pendingLocalApprovals.set(localReqId, finish);

        if (isCommandLike) {
          const scopePrefix = req.isOutsideWorkspace ? "[Outside workspace] " : "";
          pushLine({
            jsonrpc: "2.0",
            id: localReqId,
            method: "item/commandExecution/requestApproval",
            params: {
              approvalId: localReqId,
              itemId: localReqId,
              threadId: nativeThreadId,
              turnId: nativeTurnId,
              startedAtMs: Date.now(),
              command: formatCommandForApproval(req.args, req.tool),
              cwd: targetDisplay,
              reason: `${subPrefix}${scopePrefix}Local workspace ${req.tool} on ${targetDisplay}`,
            },
          });
        } else {
          pushLine({
            jsonrpc: "2.0",
            id: localReqId,
            method: "item/fileChange/requestApproval",
            params: {
              itemId: localReqId,
              threadId: nativeThreadId,
              turnId: nativeTurnId,
              startedAtMs: Date.now(),
              reason: formatFileOpReason(req),
            },
          });
        }
      });
    });

    yield* Scope.addFinalizer(
      yield* Scope.Scope,
      Effect.sync(() => {
        unsubApproval?.();
        unsubNotif();
        unsubServerReq();
        unsubTerm();
        for (const [id, resolve] of pendingLocalApprovals.entries()) {
          markLocalApprovalSettled(id);
          resolve("decline");
        }
        pendingLocalApprovals.clear();
        Queue.endUnsafe(incoming);
      }),
    );

    let outgoingBuffer = "";
    const handleOutgoingLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      const id = parsed.id as string | number | undefined;
      const method = typeof parsed.method === "string" ? parsed.method : undefined;

      // 1) Client -> Host JSON-RPC Request
      if (id !== undefined && method) {
        void proxy
          .request(method, parsed.params)
          .then((result) => {
            if (result && typeof result === "object") {
              const r = result as Record<string, unknown>;
              if (method === "thread/start") {
                const tid = (r.thread as Record<string, unknown> | undefined)?.id;
                if (typeof tid === "string" && tid) {
                  // Always sync primaryNativeThreadId on new thread/start to match Host CodexProxySession (Fixes P0-R7 ②!)
                  primaryNativeThreadId = tid;
                }
              } else if (method === "thread/resume" && !primaryNativeThreadId) {
                const tid = (r.thread as Record<string, unknown> | undefined)?.id;
                if (typeof tid === "string" && tid) {
                  primaryNativeThreadId = tid;
                }
              } else if (method === "turn/start") {
                const reqParams = parsed.params as Record<string, unknown> | undefined;
                const tid =
                  typeof reqParams?.threadId === "string"
                    ? reqParams.threadId
                    : primaryNativeThreadId;
                const turnId = (r.turn as Record<string, unknown> | undefined)?.id;
                if (tid && typeof turnId === "string" && turnId) {
                  if (!primaryNativeThreadId) primaryNativeThreadId = tid;
                  registerActiveTurn(tid, turnId);
                }
              }
            }
            pushLine({ jsonrpc: "2.0", id, result: result ?? null });
          })
          .catch((err: unknown) => {
            const errObj =
              err && typeof err === "object"
                ? (err as { code?: number; message?: string; data?: unknown })
                : {};
            pushLine({
              jsonrpc: "2.0",
              id,
              error: {
                code: typeof errObj.code === "number" ? errObj.code : -32000,
                message:
                  typeof errObj.message === "string"
                    ? errObj.message
                    : err instanceof Error
                      ? err.message
                      : String(err),
                ...(errObj.data !== undefined ? { data: errObj.data } : {}),
              },
            });
          });
        return;
      }

      // 2) Client -> Host JSON-RPC Notification
      if (id === undefined && method) {
        try {
          proxy.notify(method, parsed.params);
        } catch {
          // ignore if closing
        }
        return;
      }

      // 3) Client -> Host Response to a Server Request
      if (id !== undefined && !method) {
        const idStr = String(id);
        // Intercept BOTH active AND already-settled local approvals so late replies NEVER reach 107! (Fixes P1-06!)
        if (idStr.startsWith("local_appr_") || settledLocalApprovalIds.has(idStr)) {
          const localResolver = pendingLocalApprovals.get(idStr);
          if (localResolver) {
            const resObj =
              parsed.result && typeof parsed.result === "object"
                ? (parsed.result as Record<string, unknown>)
                : undefined;
            const decisionRaw = resObj?.decision;
            if (decisionRaw === "accept") {
              localResolver("accept");
            } else if (decisionRaw === "acceptForSession") {
              localResolver("acceptForSession");
            } else {
              localResolver("decline");
            }
          }
          return;
        }
        if (parsed.error && typeof parsed.error === "object") {
          const errObj = parsed.error as { code?: number; message?: string; data?: unknown };
          proxy.respondServerRequestError(idStr, {
            code: typeof errObj.code === "number" ? errObj.code : -32000,
            message:
              typeof errObj.message === "string" ? errObj.message : "Client rejected request",
            ...(errObj.data !== undefined ? { data: errObj.data } : {}),
          });
        } else {
          proxy.respondServerRequest(idStr, parsed.result ?? {});
        }
      }
    };

    const stdio = Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.fromQueue(incoming),
      stdout: () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.sync(() => {
            outgoingBuffer +=
              typeof chunk === "string" ? chunk : textDecoder.decode(chunk, { stream: true });
            let nl = outgoingBuffer.indexOf("\n");
            while (nl !== -1) {
              const line = outgoingBuffer.slice(0, nl);
              outgoingBuffer = outgoingBuffer.slice(nl + 1);
              handleOutgoingLine(line);
              nl = outgoingBuffer.indexOf("\n");
            }
          }),
        ),
      stderr: () => Sink.drain,
    });

    const terminationError = Effect.sync(
      () =>
        new CodexError.CodexAppServerProcessExitedError({
          ...(terminationInfo.code !== null ? { code: terminationInfo.code } : {}),
          stderr: terminationInfo.reason,
        }),
    );

    return { stdio, terminationError };
  });
}

// Public T3 factory entrypoint

export const openRemoteCodexAppServerClient: (
  input: CodexAppServerClientOpenInput,
) => Effect.Effect<
  Effect.Success<ReturnType<CodexAppServerClientFactoryShape["open"]>>,
  ProviderAdapter.ProviderAdapterOpenSessionError,
  Scope.Scope | ProviderEventLoggers.ProviderEventLoggers
> = Effect.fn("RemoteCodexAdapter.open")(function* (input: CodexAppServerClientOpenInput) {
  const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
  const scope = yield* Scope.Scope;
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig);

  const primaryDir = input.runtimePolicy.cwd?.trim() || process.cwd();
  const extraRoots: Array<{ id: string; dir: string; readOnly?: boolean }> = (
    input.runtimePolicy.workspace?.extraRoots ?? []
  ).map((dir, index) => ({
    id: `@extra${index}`,
    dir,
    readOnly: false,
  }));
  const allowedAttachmentDirs =
    serverConfigOpt._tag === "Some" ? [serverConfigOpt.value.attachmentsDir] : [];
  if (serverConfigOpt._tag === "Some" && serverConfigOpt.value.attachmentsDir) {
    const attDir = serverConfigOpt.value.attachmentsDir;
    const prepared = yield* Effect.sync(() => {
      try {
        NodeFS.mkdirSync(attDir, { recursive: true });
        return true;
      } catch {
        return false;
      }
    });
    if (prepared) {
      extraRoots.push({ id: "@attachments", dir: attDir, readOnly: true });
    }
  }
  const filesystemScope = getActiveRemoteFilesystemScope();

  let openCancelled = false;
  const { proxy, entry } = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const cfg = resolveRemoteCodexConfig(input.settings);
        const pooled = await acquirePooledRemoteClient(cfg);
        if (openCancelled) {
          pooled.release();
          throw new Error("Codex proxy open cancelled");
        }
        try {
          const accountId = input.settings.remoteAccountId?.trim() || undefined;
          const localMcpTargets = getActiveLocalMcpTargetsForDriver("codex");
          const openedProxy = await pooled.entry.client.openCodexProxy({
            threadId: String(input.threadId),
            primaryDir,
            extraRoots,
            ...(accountId ? { accountId } : {}),
            runtimeMode: mapT3RuntimeMode(input.runtimePolicy.runtimeMode),
            filesystemScope,
            allowedAttachmentDirs,
            ...(Object.keys(localMcpTargets).length > 0 ? { localMcpTargets } : {}),
          });
          if (openCancelled) {
            void openedProxy.close(false).catch(() => {});
            pooled.release();
            throw new Error("Codex proxy open cancelled before completion");
          }
          return { proxy: openedProxy, entry: pooled.entry, release: pooled.release };
        } catch (err) {
          pooled.release();
          throw err;
        }
      },
      catch: (cause) =>
        new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver: CODEX_DRIVER_KIND,
          providerSessionId: input.providerSessionId,
          cause,
        }),
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          openCancelled = true;
        }),
      ),
    ),
    ({ proxy: opened, release: releasePool }) =>
      Effect.promise(() => opened.close(false).catch(() => {})).pipe(
        Effect.ensuring(Effect.sync(releasePool)),
      ),
  ).pipe(Scope.provide(scope));

  const { stdio, terminationError } = yield* makeRemoteCodexStdio(proxy, {
    registerApprovalHandler: (handler) => {
      const tid = String(input.threadId);
      entry.approvalHandlersByThread.set(tid, handler);
      return () => {
        if (entry.approvalHandlersByThread.get(tid) === handler) {
          entry.approvalHandlersByThread.delete(tid);
        }
      };
    },
  });

  const protocolLogger = makeCodexAppServerProtocolLogger({
    nativeEventLogger,
    providerSessionId: input.providerSessionId,
  });
  const clientOptions: CodexClient.CodexAppServerClientOptions =
    protocolLogger === undefined
      ? {}
      : {
          logIncoming: true,
          logOutgoing: true,
          logger: protocolLogger,
        };

  return yield* CodexClient.make(stdio, clientOptions, terminationError);
});

/**
 * Opens a short-lived remote Codex App-Server client for provider status/model/account probing
 * WITHOUT requiring a local `codex` binary or local OpenAI credentials on Client B!
 */
export const withRemoteCodexAppServerClient = Effect.fn("RemoteCodex.withAppServerClient")(
  function* (
    settings: CodexSettings,
    cwd: string,
    options?: {
      readonly allowedAttachmentDirs?: ReadonlyArray<string>;
      readonly purpose?: SessionPurpose;
      readonly allowWorkspaceTools?: boolean;
    },
  ) {
    const scope = yield* Scope.Scope;
    const purpose: SessionPurpose = options?.purpose ?? "health-check";
    let openCancelled = false;
    const { proxy } = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          const cfg = resolveRemoteCodexConfig(settings);
          const pooled = await acquirePooledRemoteClient(cfg);
          if (openCancelled) {
            pooled.release();
            throw new Error("Remote Codex client open cancelled");
          }
          try {
            const accountId = settings.remoteAccountId?.trim() || undefined;
            const openedProxy = await pooled.entry.client.openCodexProxy({
              threadId: `probe_${NodeCrypto.randomBytes(6).toString("hex")}`,
              primaryDir: cwd || process.cwd(),
              ...(accountId ? { accountId } : {}),
              runtimeMode: "approval-required",
              purpose,
              ...(options?.allowWorkspaceTools !== undefined
                ? { allowWorkspaceTools: options.allowWorkspaceTools }
                : {}),
              autoDiscoverInstructions: false,
              ...(options?.allowedAttachmentDirs
                ? { allowedAttachmentDirs: options.allowedAttachmentDirs }
                : {}),
            });
            if (openCancelled) {
              void openedProxy.close(false).catch(() => {});
              pooled.release();
              throw new Error("Remote Codex client open cancelled before completion");
            }
            return { proxy: openedProxy, release: pooled.release };
          } catch (err) {
            pooled.release();
            throw err;
          }
        },
        catch: (cause) =>
          new CodexError.CodexAppServerProcessExitedError({
            code: 1,
            stderr: cause instanceof Error ? cause.message : String(cause),
          }),
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            openCancelled = true;
          }),
        ),
      ),
      ({ proxy: opened, release: releasePool }) =>
        Effect.promise(() => opened.close(false).catch(() => {})).pipe(
          Effect.ensuring(Effect.sync(releasePool)),
        ),
    ).pipe(Scope.provide(scope));

    const { stdio, terminationError } = yield* makeRemoteCodexStdio(proxy);
    const client = yield* CodexClient.make(stdio, {}, terminationError);
    const t3ClientVersion = yield* Effect.sync(() => {
      try {
        const pkgPath = NodePath.resolve(
          import.meta.dirname ?? process.cwd(),
          "..",
          "..",
          "..",
          "package.json",
        );
        if (NodeFS.existsSync(pkgPath)) {
          const parsed = JSON.parse(NodeFS.readFileSync(pkgPath, "utf8")) as { version?: unknown };
          if (typeof parsed.version === "string" && parsed.version.trim())
            return parsed.version.trim();
        }
      } catch {
        // fallback below
      }
      return "0.1.17";
    });
    const initialize = yield* client.request("initialize", {
      clientInfo: { name: "T3 Code", title: "T3 Code", version: t3ClientVersion },
      capabilities: { experimentalApi: true },
    });
    yield* client.notify("initialized", undefined);
    return { client, initialize };
  },
);
