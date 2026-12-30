/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- The remote client pool also serves synchronous and Promise-based provider SDKs. */
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import type { UsageAccount, UsageRefreshOptions } from "@t3tools/provider-core/server/snapshot";
import { createRemoteUsage } from "./remoteUsage.ts";
import {
  makeApprovalBoundary,
  isRemoteApprovalDecision,
  RemoteApprovalError,
  type ApprovalRpc,
  type RemoteApprovalDecision,
} from "./remoteApprovalOutcome.ts";
import type * as Scope from "effect/Scope";
import {
  type AgentEngineKind,
  type RemoteProviderLimitsSnapshot,
  type RemoteAccountSummary,
  type LocalHookCommandSpec,
  type LocalHookDescriptor,
  type LocalSkillPayload,
  type SessionPurpose,
} from "@t3tools/remote-workspace/client";
import {
  ProviderApprovalDecision,
  ServerProviderSlashCommand,
  type CodexSettings,
  type RemoteLocalMcpEngine,
  type RemoteLocalMcpServerConfig,
  type RuntimeMode as T3RuntimeMode,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  REMOTE_API_KEY_PREFIX,
  resolveRemoteWorkspaceConfig,
  type ResolvedRemoteWorkspaceConfig,
} from "./remoteWorkspaceConfig.ts";

type RemoteRuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";
export type RemoteFilesystemScope = "follow-runtime-mode" | "workspace-only";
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
export interface RemoteApprovalReq {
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
  allowedDecisions?: ReadonlyArray<ProviderApprovalDecision>;
  subagentThreadId?: string;
  signal: AbortSignal;
}

export type RemoteApprovalHandler = (req: RemoteApprovalReq) => Promise<RemoteApprovalDecision>;

export function permitsSessionApproval(req: RemoteApprovalReq) {
  return (
    req.canAcceptForSession !== false &&
    !req.isOutsideWorkspace &&
    !req.subagentThreadId &&
    (req.allowedDecisions === undefined || req.allowedDecisions.includes("acceptForSession"))
  );
}

const isProviderApprovalDecision = Schema.is(ProviderApprovalDecision);

export function allowedRemoteDecisions(
  req: RemoteApprovalReq,
): ReadonlyArray<ProviderApprovalDecision> {
  const canRemember = permitsSessionApproval(req);
  if (req.allowedDecisions !== undefined) {
    return req.allowedDecisions.filter(
      (decision) =>
        isProviderApprovalDecision(decision) && (decision !== "acceptForSession" || canRemember),
    );
  }
  return canRemember && req.canAcceptForSession
    ? ["accept", "acceptForSession", "decline"]
    : ["accept", "decline"];
}

export interface RemoteClaudeMcpTarget {
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly timeout?: number;
}

export interface RemoteCodexProxyHandleLike {
  readonly resolvedAccountId?: string | undefined;
  readonly accountId?: string | undefined;
  readonly resolvedAccountEmail?: string | undefined;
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
  readonly resolvedAccountId?: string | undefined;
  readonly resolvedAccountEmail?: string | undefined;
  readonly threadId: string;
  readonly workspaceId: string;
  readonly leaseId: string;
  readonly leaseGeneration: number;
  readonly primaryDir: string;
  readonly effectiveAutoCompactWindow?: string | undefined;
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
  readonly bridge?: ApprovalRpc & {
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
      readonly slashCommands?: readonly unknown[];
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
    autoCompactWindow?: number;
    allowedAttachmentDirs?: ReadonlyArray<string>;
    localMcpTargets?: Record<string, LocalMcpTargetSpecLike>;
    localSkills?: ReadonlyArray<LocalSkillPayload>;
    localHooks?: {
      descriptors: ReadonlyArray<LocalHookDescriptor>;
      commandsById: Map<string, LocalHookCommandSpec>;
    };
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
    autoCompactWindow?: string;
    t3McpTargets?: Record<string, RemoteClaudeMcpTarget>;
    localMcpTargets?: Record<string, LocalMcpTargetSpecLike>;
    localSkills?: ReadonlyArray<LocalSkillPayload>;
    localHooks?: {
      descriptors: ReadonlyArray<LocalHookDescriptor>;
      commandsById: Map<string, LocalHookCommandSpec>;
    };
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
    localSkills?: ReadonlyArray<LocalSkillPayload>;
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
async function loadRemoteWorkspaceModule(): Promise<RemoteWorkspaceModule> {
  const envPath = process.env.T3_REMOTE_WORKSPACE_MODULE?.trim();
  if (envPath) {
    const spec = envPath.startsWith("file://")
      ? envPath
      : NodeURL.pathToFileURL(NodePath.resolve(envPath)).href;
    return (await import(spec)) as RemoteWorkspaceModule;
  }
  const bundled = await import("@t3tools/remote-workspace/client");
  return {
    RemoteWorkspaceClient:
      bundled.RemoteWorkspaceClient as unknown as RemoteWorkspaceModule["RemoteWorkspaceClient"],
    WorkspacePathMapper: bundled.WorkspacePathMapper as unknown as NonNullable<
      RemoteWorkspaceModule["WorkspacePathMapper"]
    >,
  };
}

const isSlashCommand = Schema.is(ServerProviderSlashCommand);

export async function probeRemoteEngineHost(
  settings: Parameters<typeof resolveRemoteWorkspaceConfig>[0],
  engine: AgentEngineKind,
  runtime: RemoteWorkspaceRuntime,
  signal?: AbortSignal,
) {
  const cfg = resolveRemoteWorkspaceConfig(settings, engine, runtime.stateDir);
  const pooled = await runtime.acquire(cfg, signal);
  try {
    const client = pooled.entry.client;
    const match = client.capabilities?.engines.find((item) => item.kind === engine);
    return {
      available: Boolean(match?.available),
      proxyEnforced: Boolean(match?.proxyEnforced),
      hostName: client.remoteHostName || cfg.serverUrl,
      slashCommands: Array.isArray(match?.slashCommands)
        ? match.slashCommands.filter(isSlashCommand)
        : [],
      ...(match?.version ? { version: match.version } : {}),
      ...(match?.reason ? { reason: match.reason } : {}),
    };
  } finally {
    pooled.release();
  }
}

function fingerprint(value: string) {
  return NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function remoteAccountAuth(accountId: string | undefined, email: string | undefined) {
  const profile = accountId?.trim().toLowerCase();
  return {
    ...(profile ? { remoteAccountFingerprint: fingerprint(profile) } : {}),
    ...(email?.trim() ? { email: email.trim() } : {}),
  };
}

export function remoteSessionAccount(
  handle: Pick<RemoteClaudeProxyHandleLike, "resolvedAccountId" | "resolvedAccountEmail">,
): UsageAccount | undefined {
  const account = remoteAccountAuth(handle.resolvedAccountId, handle.resolvedAccountEmail);
  return account.remoteAccountFingerprint
    ? { ...account, remoteAccountFingerprint: account.remoteAccountFingerprint }
    : undefined;
}

export const claudeSessionAccount = remoteSessionAccount;

// Both the limits read and a legacy Host's follow-up default lookup share one deadline.
function usageDeadline(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readUsageEndpoint(
  cfg: ResolvedRemoteWorkspaceConfig,
  endpoint: string,
  signal: AbortSignal,
) {
  const { deriveRemoteHostHttpBase, encodeRemoteAccessKey } =
    await import("@t3tools/remote-workspace/client");
  const bearer = cfg.token.startsWith(REMOTE_API_KEY_PREFIX)
    ? cfg.token
    : encodeRemoteAccessKey(cfg.deviceId, cfg.token);
  // oxlint-disable-next-line effecttsgo/global-fetch -- plain async runtime helper outside Effect HttpClient
  const response = await fetch(`${deriveRemoteHostHttpBase(cfg.serverUrl)}/api/sync/${endpoint}`, {
    signal,
    headers: {
      Authorization: `Bearer ${bearer}`,
      "X-T3RW-Client-Id": cfg.deviceId,
      "X-T3RW-Device-Name": encodeURIComponent(NodeOS.hostname()),
    },
  });
  const data = (await response.json()) as {
    ok?: boolean;
    error?: string;
    accounts?: RemoteAccountSummary[];
    limits?: RemoteProviderLimitsSnapshot[];
    snapshot?: RemoteProviderLimitsSnapshot;
  };
  if (!response.ok || !data.ok)
    throw new Error(data.error || `Remote usage request failed (HTTP ${response.status})`);
  return data;
}

async function fetchRemoteAccount(
  settings: {
    readonly remoteWorkspaceUrl: string;
    readonly remoteDeviceId: string;
    readonly remotePairingToken: CodexSettings["remotePairingToken"];
    readonly remoteAccountId?: string | undefined;
  },
  engine: AgentEngineKind,
  stateDir?: string,
  signal = usageDeadline(),
): Promise<{ readonly accountId: string; readonly email?: string } | undefined> {
  const cfg = resolveRemoteWorkspaceConfig(settings, engine, stateDir);
  const explicitAccountId = settings.remoteAccountId?.trim().toLowerCase() || undefined;
  const res = await readUsageEndpoint(cfg, "accounts", signal);
  if (!Array.isArray(res.accounts)) throw new Error("Missing remote accounts");
  const matching = res.accounts.filter((a) => a.engine === engine && a.enabled);
  const selected = matching.filter((item) =>
    explicitAccountId
      ? item.accountId.trim().toLowerCase() === explicitAccountId
      : item.isDefault === true,
  );
  const [picked] = selected;
  if (selected.length !== 1 || !picked?.accountId.trim()) return undefined;
  return { accountId: picked.accountId, ...(picked.email ? { email: picked.email } : {}) };
}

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
  recoverFromFailedAt?: string,
  signal = usageDeadline(),
): Promise<{
  readonly usageLimits: ServerProviderUsageLimits;
  readonly accountId?: string;
  readonly email?: string;
  readonly planLabel?: string;
}> {
  const cfg = resolveRemoteWorkspaceConfig(settings, engine, stateDir);
  const explicitAccountId = settings.remoteAccountId?.trim().toLowerCase() || undefined;
  const query = new URLSearchParams({ engine });
  if (explicitAccountId) query.set("accountId", explicitAccountId);
  else query.set("resolveDefault", "1");
  if (refresh) {
    query.set("refresh", "1");
    if (recoverFromFailedAt) query.set("recoverFromFailedAt", recoverFromFailedAt);
  }
  const res = await readUsageEndpoint(cfg, `provider-limits?${query}`, signal);
  return resolveRemoteLimitsResponse(
    { ...res, limits: res.limits ?? [] },
    engine,
    explicitAccountId,
    () => fetchRemoteAccount(settings, engine, stateDir, signal),
  );
}

export async function resolveRemoteLimitsResponse(
  res: {
    readonly snapshot?: RemoteProviderLimitsSnapshot | null | undefined;
    readonly limits: readonly RemoteProviderLimitsSnapshot[];
  },
  engine: AgentEngineKind,
  explicitAccountId: string | undefined,
  lookupDefault: () => ReturnType<typeof fetchRemoteAccount>,
) {
  const matches = (item: RemoteProviderLimitsSnapshot) =>
    item.engine === engine &&
    (!explicitAccountId || item.accountId.trim().toLowerCase() === explicitAccountId);
  if (res.snapshot && matches(res.snapshot)) return remoteLimitsFromSnapshot(res.snapshot);
  const candidates = res.limits.filter(matches);
  // A list-only Host may have just one cached reading, belonging to yesterday's default.
  const account = explicitAccountId ? undefined : await lookupDefault();
  const eligible = !explicitAccountId
    ? candidates.filter(
        (item) =>
          account &&
          item.accountId.trim().toLowerCase() === account.accountId.trim().toLowerCase() &&
          (!account.email ||
            !item.email ||
            item.email.trim().toLowerCase() === account.email.trim().toLowerCase()),
      )
    : candidates;
  const [snap] = eligible;
  if (snap && eligible.length === 1) {
    return remoteLimitsFromSnapshot(
      !snap.email && account?.email ? { ...snap, email: account.email } : snap,
    );
  }
  return {
    ...account,
    usageLimits: {
      checkedAt: new Date().toISOString(),
      windows: [],
      unavailable: {
        reason: "probeFailed" as const,
        message: `Remote Host returned no usage limits snapshot for ${engine}.`,
      },
    },
  };
}

export function remoteLimitsFromSnapshot(snap: RemoteProviderLimitsSnapshot) {
  const checkedAt = snap.checkedAt;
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
  // Older Hosts use the same "unavailable" code for reset and missing windows.
  const reset =
    snap.unavailableReason === "resetPending" ||
    (snap.unavailableReason === "unavailable" &&
      snap.unavailableMessage?.startsWith("Quota window reset while idle"));
  const remoteSignInRequired =
    snap.unavailableReason === "unauthenticated" ||
    snap.unavailableMessage?.endsWith("account is not signed in on Remote Host.");
  const unavailableReason =
    snap.unavailableReason === "unsupported" || remoteSignInRequired
      ? "unsupported"
      : reset
        ? "resetPending"
        : "probeFailed";
  // Core reports invalidation as a failed probe without a recovery grant.
  const authChanged =
    /^(?:Provider|Claude|Codex|Antigravity) account credentials changed while probing limits\.$/.test(
      snap.unavailableMessage ?? "",
    );
  const usageLimits: ServerProviderUsageLimits = {
    checkedAt,
    windows,
    ...(snap.unavailableReason || snap.unavailableMessage
      ? {
          unavailable: {
            reason: unavailableReason,
            ...(snap.unavailableReason === "probeFailed"
              ? {
                  failure: {
                    origin: authChanged ? ("authChanged" as const) : ("host" as const),
                    checkedAt,
                  },
                }
              : {}),
            ...(remoteSignInRequired
              ? { remoteSignInRequired: true as const }
              : snap.unavailableMessage
                ? { message: snap.unavailableMessage }
                : {}),
          },
        }
      : {}),
  };
  return {
    usageLimits,
    accountId: snap.accountId,
    ...(snap.email ? { email: snap.email } : {}),
    ...(snap.planLabel ? { planLabel: snap.planLabel } : {}),
  };
}

export function mapT3RuntimeMode(mode: T3RuntimeMode): RemoteRuntimeMode {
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

interface PooledClientEntry {
  client: RemoteWorkspaceClientLike;
  connecting?: Promise<unknown>;
  refCount: number;
  idleTimer: NodeJS.Timeout | undefined;
  approvalHandlersByThread: Map<string, RemoteApprovalHandler>;
  WorkspacePathMapper?: RemoteWorkspaceModule["WorkspacePathMapper"];
}

interface ClientPoolSlot {
  readonly ready: Promise<PooledClientEntry>;
  entry?: PooledClientEntry;
}

function poolKey(cfg: ResolvedRemoteWorkspaceConfig): string {
  const tokenHash = NodeCrypto.createHash("sha256").update(cfg.token, "utf8").digest("hex");
  return `${cfg.serverUrl}|${cfg.deviceId}|${tokenHash}`;
}

export function acquireRemoteResource<Resource, Failure>(
  acquire: (signal: AbortSignal) => Promise<Resource>,
  release: (resource: Resource) => void | Promise<void>,
  onError: (cause: unknown) => Failure,
): Effect.Effect<Resource, Failure, Scope.Scope> {
  return Effect.suspend(() => {
    let disposed = false;
    let acquired: { readonly resource: Resource } | undefined;
    const dispose = Effect.promise(async () => {
      if (disposed) return;
      disposed = true;
      if (acquired) await release(acquired.resource);
    });
    // A Promise can resolve after its waiting fiber has gone away, even before scope closure.
    return Effect.addFinalizer(() => dispose).pipe(
      Effect.andThen(
        Effect.tryPromise({
          try: async (signal) => {
            const resource = await acquire(signal);
            if (disposed) {
              await release(resource);
              throw new Error("Remote resource scope closed during acquisition.");
            }
            acquired = { resource };
            return resource;
          },
          catch: onError,
        }),
      ),
      Effect.onInterrupt(() => dispose),
    );
  });
}

export type RemoteWorkspaceRuntime = ReturnType<typeof makeRemoteWorkspaceRuntime>;

export const makeScopedRemoteWorkspaceRuntime = (stateDir: string | undefined) =>
  Effect.acquireRelease(
    Effect.sync(() => makeRemoteWorkspaceRuntime(stateDir)),
    (runtime) => Effect.promise(runtime.close),
  );

export function makeRemoteWorkspaceRuntime(
  stateDir: string | undefined,
  moduleLoader: () => Promise<RemoteWorkspaceModule> = loadRemoteWorkspaceModule,
  readSnapshot: typeof probeRemoteProviderLimitsSnapshot = probeRemoteProviderLimitsSnapshot,
  lookupAccount: typeof fetchRemoteAccount = fetchRemoteAccount,
) {
  let closing: Promise<void> | undefined;
  const clientPool = new Map<string, ClientPoolSlot>();
  let activeRemoteFilesystemScope: RemoteFilesystemScope = "follow-runtime-mode";
  const remoteFilesystemScopeListeners = new Set<(scope: RemoteFilesystemScope) => void>();
  let activeRemoteLocalMcpServers: ReadonlyArray<RemoteLocalMcpServerConfig> = [];

  function setActiveRemoteLocalMcpServers(
    servers: ReadonlyArray<RemoteLocalMcpServerConfig> | undefined,
  ): void {
    activeRemoteLocalMcpServers = Array.isArray(servers) ? servers : [];
  }

  function getActiveLocalMcpTargetsForDriver(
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

  function getActiveRemoteFilesystemScope(): RemoteFilesystemScope {
    return activeRemoteFilesystemScope;
  }

  function subscribeRemoteFilesystemScopeChanges(
    listener: (scope: RemoteFilesystemScope) => void,
  ): () => void {
    remoteFilesystemScopeListeners.add(listener);
    return () => {
      remoteFilesystemScopeListeners.delete(listener);
    };
  }

  function setActiveRemoteFilesystemScope(scope: RemoteFilesystemScope | undefined): void {
    const next: RemoteFilesystemScope =
      scope === "workspace-only" ? "workspace-only" : "follow-runtime-mode";
    if (closing || next === activeRemoteFilesystemScope) return;
    activeRemoteFilesystemScope = next;
    for (const [key, slot] of clientPool) {
      void slot.ready
        .then((entry) => {
          if (activeRemoteFilesystemScope !== next || clientPool.get(key) !== slot) return;
          if (entry.client.updateFilesystemScope) {
            entry.client.updateFilesystemScope(next);
          } else {
            entry.client.bridge?.updateFilesystemScope?.(next);
          }
        })
        .catch((error) => reportClientFailure("scope update", error));
    }
    for (const listener of remoteFilesystemScopeListeners) {
      try {
        listener(next);
      } catch (error) {
        reportClientFailure("scope notification", error);
      }
    }
  }
  function slotFor(key: string, cfg: ResolvedRemoteWorkspaceConfig) {
    const current = clientPool.get(key);
    if (current) return current;
    const created: ClientPoolSlot = {
      ready: moduleLoader().then((mod) => {
        if (closing) throw new Error("Remote workspace runtime is closed.");
        const approvalHandlersByThread = new Map<string, RemoteApprovalHandler>();
        const approvalBoundary = makeApprovalBoundary();
        const client = new mod.RemoteWorkspaceClient({
          serverUrl: cfg.serverUrl,
          ...(cfg.token.startsWith(REMOTE_API_KEY_PREFIX) ? { accessKey: cfg.token } : {}),
          deviceId: cfg.deviceId,
          deviceName: `T3 Code (${NodeOS.hostname()})`,
          token: cfg.token,
          autoReconnect: true,
          onApprovalRequired: async (req) => {
            try {
              if (req.signal.aborted)
                throw new RemoteApprovalError({ code: "OPERATION_CANCELLED" });
              const handler = approvalHandlersByThread.get(req.threadId);
              if (!handler) throw new RemoteApprovalError({ code: "APPROVAL_HANDLER_UNAVAILABLE" });
              const decision = await handler(req);
              if (req.signal.aborted || approvalHandlersByThread.get(req.threadId) !== handler) {
                throw new RemoteApprovalError({ code: "OPERATION_CANCELLED" });
              }
              if (
                !isRemoteApprovalDecision(decision) ||
                !allowedRemoteDecisions(req).includes(decision)
              ) {
                throw new RemoteApprovalError({ code: "APPROVAL_CALLBACK_FAILED" });
              }
              return decision;
            } catch (cause) {
              throw approvalBoundary.failure(cause);
            }
          },
        });
        approvalBoundary.attach(client.bridge);
        created.entry = {
          client,
          refCount: 0,
          idleTimer: undefined,
          approvalHandlersByThread,
          ...(mod.WorkspacePathMapper ? { WorkspacePathMapper: mod.WorkspacePathMapper } : {}),
        };
        return created.entry;
      }),
    };
    clientPool.set(key, created);
    created.ready.catch(() => {
      if (clientPool.get(key) === created) clientPool.delete(key);
    });
    return created;
  }

  async function acquire(cfg: ResolvedRemoteWorkspaceConfig, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (closing) throw new Error("Remote workspace runtime is closed.");
    const key = poolKey(cfg);
    const slot = slotFor(key, cfg);
    const entry = await slot.ready;
    if (closing) throw new Error("Remote workspace runtime closed during connection.");
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.refCount += 1;
    const handlers = new Set<() => void>();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      signal?.removeEventListener("abort", release);
      for (const unregister of handlers) unregister();
      entry.refCount -= 1;
      if (entry.refCount !== 0 || closing || clientPool.get(key) !== slot) return;
      entry.idleTimer = setTimeout(() => {
        if (entry.refCount === 0 && clientPool.get(key) === slot) {
          clientPool.delete(key);
          void entry.client.disconnect().catch((error) => reportClientFailure("disconnect", error));
        }
      }, 30_000);
      entry.idleTimer.unref?.();
    };
    const registerApproval = (id: string, handler: RemoteApprovalHandler) => {
      if (released || clientPool.get(key) !== slot)
        throw new Error("Remote client lease has expired.");
      const registration: RemoteApprovalHandler = (request) => handler(request);
      entry.approvalHandlersByThread.set(id, registration);
      const unregister = () => {
        if (entry.approvalHandlersByThread.get(id) === registration) {
          entry.approvalHandlersByThread.delete(id);
        }
        handlers.delete(unregister);
      };
      handlers.add(unregister);
      return unregister;
    };

    if (signal?.aborted) {
      release();
      signal.throwIfAborted();
    }
    signal?.addEventListener("abort", release, { once: true });
    try {
      if (!entry.client.isConnected) {
        entry.connecting ??= entry.client
          .connect()
          .then(async () => {
            // An in-flight connect can succeed after idle eviction or shutdown already disconnected it.
            if (clientPool.get(key) !== slot && entry.client.isConnected)
              await entry.client.disconnect();
          })
          .finally(() => {
            delete entry.connecting;
          });
        await entry.connecting;
      }
      if (clientPool.get(key) !== slot) throw new Error("Remote workspace connection expired.");
    } catch (error) {
      release();
      if (clientPool.get(key) === slot && entry.refCount === 0) {
        clientPool.delete(key);
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        await entry.client.disconnect().catch((error) => reportClientFailure("disconnect", error));
      }
      throw error;
    }
    signal?.throwIfAborted();
    return { entry, release, registerApproval };
  }

  const resolveAccount = (
    settings: Parameters<typeof fetchRemoteAccount>[0],
    engine: AgentEngineKind,
  ) =>
    Effect.tryPromise({
      try: (signal) => lookupAccount(settings, engine, stateDir, usageDeadline(signal)),
      catch: (error) => (error instanceof Error ? error.name : "UnknownError"),
    }).pipe(
      Effect.tapError((name) => Effect.logDebug("Remote account lookup failed", { name })),
      Effect.orElseSucceed(() => undefined),
    );

  type LimitSettings = Parameters<typeof probeRemoteProviderLimitsSnapshot>[0];
  // A driver owns one immutable settings object. Retain the raw Host ID only for its failed read.
  const failedDefaults = new WeakMap<
    LimitSettings,
    {
      engine: AgentEngineKind;
      checkedAt: string;
      accountId: string;
    }
  >();
  const readLimits = Effect.fn("RemoteWorkspaceRuntime.readLimits")(function* (
    settings: LimitSettings,
    engine: AgentEngineKind,
    options: UsageRefreshOptions = {},
  ) {
    const failed = failedDefaults.get(settings);
    const recovery = options.fresh ? options.recoverFromFailedAt : undefined;
    const target =
      failed && failed.engine === engine && failed.checkedAt === recovery
        ? { ...settings, remoteAccountId: failed.accountId }
        : settings;
    const outcome = yield* Effect.tryPromise({
      try: (signal) =>
        readSnapshot(
          target,
          engine,
          stateDir,
          options.fresh === true,
          recovery,
          usageDeadline(signal),
        ),
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(Effect.result);
    failedDefaults.delete(settings);
    if (outcome._tag === "Failure") {
      return {
        usageLimits: makeUnavailableUsageLimits({
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          reason: "probeFailed",
          failureOrigin: "transport",
          message: outcome.failure,
        }),
      };
    }
    const { usageLimits, accountId, email, planLabel } = outcome.success;
    if (
      !settings.remoteAccountId?.trim() &&
      accountId &&
      usageLimits.unavailable?.failure?.origin === "host"
    ) {
      failedDefaults.set(settings, {
        engine,
        accountId,
        checkedAt: usageLimits.unavailable.failure.checkedAt,
      });
    }
    const account = remoteAccountAuth(accountId, email);
    return {
      usageLimits,
      ...(account.remoteAccountFingerprint || account.email || planLabel
        ? { auth: { ...account, ...(planLabel ? { label: planLabel } : {}) } }
        : {}),
    };
  });

  const acquireScoped = <Failure>(
    cfg: ResolvedRemoteWorkspaceConfig,
    onError: (cause: unknown) => Failure,
  ) =>
    acquireRemoteResource(
      (signal) => acquire(cfg, signal),
      (lease) => lease.release(),
      onError,
    );

  const close = () => {
    if (closing) return closing;
    const slots = [...clientPool.values()];
    clientPool.clear();
    remoteFilesystemScopeListeners.clear();
    activeRemoteLocalMcpServers = [];
    // Do not wait for a pending module import. It checks for shutdown before constructing a client.
    closing = Promise.all(
      slots.map(async ({ entry }) => {
        if (!entry) return;
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        entry.approvalHandlersByThread.clear();
        await entry.client.disconnect();
      }),
    ).then(() => undefined);
    return closing;
  };
  return {
    stateDir,
    bindUsage: createRemoteUsage(fingerprint),
    acquire,
    acquireScoped,
    readLimits,
    resolveAccount,
    accountIdentity: (
      settings: Parameters<typeof fetchRemoteAccount>[0],
      engine: AgentEngineKind,
    ) =>
      resolveAccount(settings, engine).pipe(
        Effect.map((account) => remoteAccountAuth(account?.accountId, account?.email)),
      ),
    resolveCodexAccount: (settings: CodexSettings) => resolveAccount(settings, "codex"),
    close,
    getActiveLocalMcpTargetsForDriver,
    getActiveRemoteFilesystemScope,
    subscribeRemoteFilesystemScopeChanges,
    setActiveRemoteFilesystemScope,
    setActiveRemoteLocalMcpServers,
  };
}

export function reportClientFailure(operation: string, error: unknown) {
  Effect.runFork(
    Effect.logError(
      `Remote workspace ${operation} failed`,
      error instanceof Error ? error.name : "Unknown error",
    ),
  );
}

export function logRemoteHookTruncation(
  engine: string,
  stats:
    | { readonly discovered: number; readonly accepted: number; readonly truncated: number }
    | undefined,
) {
  if (stats && stats.truncated > 0) {
    Effect.runFork(Effect.logWarning("Remote hooks truncated", { engine, ...stats }));
  }
}
