import {
  ProviderDriverKind,
  resolveProviderRemoteExecutionMode,
  type ProviderInstanceConfig,
  type ProviderTurnSource,
  type ServerProvider,
  type ServerSettings,
  type ModelSelection,
} from "@t3tools/contracts";

export function isRemoteExecution(config: unknown): boolean {
  return (
    resolveProviderRemoteExecutionMode(
      config as Parameters<typeof resolveProviderRemoteExecutionMode>[0],
    ) === "remote"
  );
}

export function isRemoteSelection(settings: ServerSettings, selection: ModelSelection): boolean {
  return isRemoteExecution(settings.providerInstances[selection.instanceId]?.config);
}

export function remoteEngineToDriverKind(engine: string): ProviderDriverKind | null {
  switch (engine) {
    case "codex":
      return ProviderDriverKind.make("codex");
    case "claude":
      return ProviderDriverKind.make("claudeAgent");
    case "agy":
      return ProviderDriverKind.make("antigravity");
    default:
      return null;
  }
}

export type RemoteAccountDefaults = ReadonlyMap<ProviderDriverKind, string>;

export function remoteAccountDefaults(
  accounts: readonly {
    readonly engine?: string;
    readonly accountId?: string;
    readonly isDefault?: boolean;
  }[],
): RemoteAccountDefaults {
  const defaults = new Map<ProviderDriverKind, string>();
  for (const account of accounts) {
    if (account.isDefault !== true || !account.engine) continue;
    const driver = remoteEngineToDriverKind(account.engine);
    const id = account.accountId?.trim().toLowerCase();
    if (driver && id) defaults.set(driver, id);
  }
  return defaults;
}

export function explicitRemoteAccountId(instance: ProviderInstanceConfig): string | undefined {
  const id = (instance.config as { remoteAccountId?: unknown } | undefined)?.remoteAccountId;
  return typeof id === "string" ? id.trim().toLowerCase() || undefined : undefined;
}

export function remoteAccountId(
  instance: ProviderInstanceConfig,
  defaults: RemoteAccountDefaults,
): string | undefined {
  return explicitRemoteAccountId(instance) ?? defaults.get(instance.driver);
}

export function remoteInstanceHost(instance: ProviderInstanceConfig): string | null {
  const config = instance.config as
    | {
        remoteExecutionMode?: string;
        remoteWorkspaceUrl?: string;
      }
    | undefined;
  if (!isRemoteExecution(config)) return null;
  const url = config?.remoteWorkspaceUrl;
  return typeof url === "string" ? tryNormalizeRemoteWorkspaceWsUrl(url) : null;
}

export function isUserInteractiveTurnForUsageRefresh(
  context: ProviderTurnSource | undefined,
): boolean {
  const origin = context?.origin;
  if (
    !origin ||
    origin.scheduled !== false ||
    origin.subagent !== false ||
    context?.restartContinuation
  )
    return false;
  return (
    origin.createdBy === "user" &&
    (origin.creationSource === "web" || origin.creationSource === "mobile")
  );
}

export function remoteUsageAccessAllowed(
  driver: ProviderDriverKind,
  access: ProviderInstanceConfig["usageAccess"],
) {
  return driver === "antigravity" ? access === "allowed" : access !== "denied";
}

export function remoteUsageReady(provider: ServerProvider): boolean {
  if (
    !provider.enabled ||
    !provider.installed ||
    provider.unavailableReason ||
    provider.auth.status === "unauthenticated" ||
    provider.usageLimits?.needsUsageAccess ||
    provider.usageLimits?.unavailable?.reason === "unsupported"
  )
    return false;
  return (
    provider.status === "ready" ||
    (provider.driver === "antigravity" && provider.status === "warning")
  );
}

export function remoteUsageAccount(
  auth: Pick<ServerProvider["auth"], "email" | "workspaceId" | "remoteAccountFingerprint">,
) {
  return [
    auth.email?.trim().toLowerCase(),
    auth.workspaceId?.trim(),
    auth.remoteAccountFingerprint,
  ] as const;
}

export function remoteUsageIdentity(
  environmentId: string,
  provider: Pick<ServerProvider, "instanceId" | "driver" | "auth" | "remoteConfigurationId">,
  instance: ProviderInstanceConfig | undefined,
): string {
  const host = instance && remoteInstanceHost(instance);
  return JSON.stringify([
    environmentId,
    provider.driver,
    provider.instanceId,
    remoteHostEndpoint(host),
    instance && explicitRemoteAccountId(instance),
    provider.remoteConfigurationId,
    ...remoteUsageAccount(provider.auth),
    instance?.usageAccess,
  ]);
}

export function remoteHostEndpoint(rawUrl: string | null | undefined): string | null {
  const host = rawUrl && tryNormalizeRemoteWorkspaceWsUrl(rawUrl);
  if (!host) return null;
  const url = new URL(host);
  return url.origin + url.pathname;
}

export function tryNormalizeRemoteWorkspaceWsUrl(rawUrl: string): string | null {
  try {
    return normalizeRemoteWorkspaceWsUrl(rawUrl);
  } catch {
    return null;
  }
}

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
    throw new Error("Invalid remoteWorkspaceUrl");
  }

  if (parsed.protocol === "https:") {
    parsed.protocol = "wss:";
  } else if (parsed.protocol === "http:") {
    parsed.protocol = "ws:";
  } else if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
    throw new Error("Invalid remoteWorkspaceUrl protocol. Use HTTPS, WSS, HTTP, or WS.");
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
