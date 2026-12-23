import {
  defaultInstanceIdForDriver,
  resolveProviderRemoteExecutionMode,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
} from "@t3tools/contracts";

export const REMOTE_HOST_SUPPORTED_DRIVERS = ["codex", "claudeAgent", "antigravity"] as const;

export type RemoteHostSupportedDriver = (typeof REMOTE_HOST_SUPPORTED_DRIVERS)[number];

export interface DecodedBrowserAccessKey {
  readonly kind: "api-key" | "device-key";
  readonly deviceId: string;
  readonly token: string;
}

export interface UnifiedRemoteHostSummary {
  readonly url: string;
  readonly deviceId: string;
  readonly hasSavedKey: boolean;
  readonly savedKeyByDriver: Partial<Record<RemoteHostSupportedDriver, unknown>>;
  readonly savedUrlByDriver: Partial<Record<RemoteHostSupportedDriver, string>>;
  readonly enabledDrivers: Record<RemoteHostSupportedDriver, boolean>;
  readonly remoteInstanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly connectedCount: number;
}

const ACCESS_KEY_PREFIX = "t3k_";
const API_KEY_PREFIX = "t3sk_";

function decodeBase64UrlUtf8(encoded: string): string | null {
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const padded =
    encoded.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
  try {
    const binary = globalThis.atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

export function decodeRemoteAccessKeyBrowser(rawKey: string): DecodedBrowserAccessKey | null {
  const trimmed = rawKey.trim();
  if (trimmed.startsWith(API_KEY_PREFIX)) {
    if (trimmed.length < API_KEY_PREFIX.length + 16) return null;
    return { kind: "api-key", deviceId: "", token: trimmed };
  }
  if (!trimmed.startsWith(ACCESS_KEY_PREFIX)) return null;
  const jsonText = decodeBase64UrlUtf8(trimmed.slice(ACCESS_KEY_PREFIX.length));
  if (!jsonText) return null;
  try {
    const parsed = JSON.parse(jsonText) as { d?: unknown; t?: unknown };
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

export function normalizeRemoteHostWsUrlBrowser(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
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
    return null;
  }
  if (parsed.protocol === "https:") {
    parsed.protocol = "wss:";
  } else if (parsed.protocol === "http:") {
    parsed.protocol = "ws:";
  } else if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
    return null;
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
    return null;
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

export function formatRemoteHostDisplayUrl(wsUrl: string): string {
  const trimmed = wsUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "wss:") parsed.protocol = "https:";
    else if (parsed.protocol === "ws:") parsed.protocol = "http:";
    if (parsed.pathname === "/ws") {
      parsed.pathname = "";
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return trimmed;
  }
}

export function formatRemoteAdminConsoleUrl(rawUrl: string): string | null {
  const ws = normalizeRemoteHostWsUrlBrowser(rawUrl);
  if (!ws) return null;
  const base = formatRemoteHostDisplayUrl(ws);
  return base ? `${base}/admin` : null;
}

export function formatBytesCompact(sizeBytes: number): string {
  const n = Number(sizeBytes || 0);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function readConfigString(config: Record<string, unknown> | undefined, key: string): string {
  const value = config?.[key];
  return typeof value === "string" ? value.trim() : "";
}

function hasStoredSecretValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (obj.valueRedacted === true) return true;
    if (typeof obj.value === "string" && obj.value.trim().length > 0) return true;
    if (typeof obj.secretProviderId === "string" && obj.secretProviderId.trim().length > 0)
      return true;
  }
  return false;
}

export function defaultRemoteTargetInstanceId(
  driver: RemoteHostSupportedDriver,
): ProviderInstanceId {
  return defaultInstanceIdForDriver(driver as ProviderDriverKind);
}

export function engineKindToSupportedDriver(
  engine: "codex" | "claude" | "agy",
): RemoteHostSupportedDriver {
  if (engine === "codex") return "codex";
  if (engine === "claude") return "claudeAgent";
  return "antigravity";
}

export function remoteAccountInstanceId(
  engine: "codex" | "claude" | "agy",
  accountId: string,
): ProviderInstanceId {
  const driver = engineKindToSupportedDriver(engine);
  const clean = accountId.trim().toLowerCase() || "default";
  if (clean === "default") {
    return defaultRemoteTargetInstanceId(driver);
  }
  const slug = clean.replace(/[^a-z0-9_-]/g, "-");
  const prefix = engine === "codex" ? "codex" : engine === "claude" ? "claude" : "antigravity";
  return `${prefix}-remote-${slug}` as ProviderInstanceId;
}

export function readUnifiedRemoteHostSummary(
  providerInstances: Readonly<Record<string, ProviderInstanceConfig>> | undefined,
): UnifiedRemoteHostSummary {
  const enabledDrivers: Record<RemoteHostSupportedDriver, boolean> = {
    codex: false,
    claudeAgent: false,
    antigravity: false,
  };
  const savedKeyByDriver: Partial<Record<RemoteHostSupportedDriver, unknown>> = {};
  const savedUrlByDriver: Partial<Record<RemoteHostSupportedDriver, string>> = {};
  const remoteInstanceIds: ProviderInstanceId[] = [];
  let firstUrl = "";
  let firstSavedUrl = "";
  let firstDeviceId = "";
  let firstSavedDeviceId = "";
  let connectedCount = 0;

  for (const driver of REMOTE_HOST_SUPPORTED_DRIVERS) {
    const instanceId = defaultRemoteTargetInstanceId(driver);
    const inst = providerInstances?.[instanceId];
    const cfg = inst?.config as Record<string, unknown> | undefined;
    const url = readConfigString(cfg, "remoteWorkspaceUrl");
    const devId = readConfigString(cfg, "remoteDeviceId");
    const tokenVal = cfg?.remotePairingToken;
    const normalizedSavedWs = url ? normalizeRemoteHostWsUrlBrowser(url) : null;
    if (normalizedSavedWs) {
      savedUrlByDriver[driver] = normalizedSavedWs;
    }
    if (hasStoredSecretValue(tokenVal)) {
      savedKeyByDriver[driver] = tokenVal;
    }
    if (!firstSavedUrl && url.length > 0) {
      firstSavedUrl = formatRemoteHostDisplayUrl(url);
    }
    if (!firstSavedDeviceId && devId) {
      firstSavedDeviceId = devId;
    }
    const isRemote =
      inst?.enabled !== false &&
      resolveProviderRemoteExecutionMode(
        cfg as { remoteExecutionMode?: string; remoteWorkspaceUrl?: string } | undefined,
      ) === "remote" &&
      url.length > 0;
    if (isRemote) {
      enabledDrivers[driver] = true;
      connectedCount += 1;
      remoteInstanceIds.push(instanceId);
      if (!firstUrl) firstUrl = formatRemoteHostDisplayUrl(url);
      if (!firstDeviceId && devId) firstDeviceId = devId;
    }
  }

  // P0-07: Also track ALL additional synced multi-account remote instances so Disconnect All & connectedCount cover them!
  const defaultIds = new Set<string>(
    REMOTE_HOST_SUPPORTED_DRIVERS.map((d) => defaultRemoteTargetInstanceId(d)),
  );
  for (const [instanceId, inst] of Object.entries(providerInstances ?? {})) {
    if (defaultIds.has(instanceId)) continue;
    if (!inst || inst.enabled === false) continue;
    if (!REMOTE_HOST_SUPPORTED_DRIVERS.includes(inst.driver as RemoteHostSupportedDriver)) continue;
    const cfg = inst.config as Record<string, unknown> | undefined;
    const url = readConfigString(cfg, "remoteWorkspaceUrl");
    const isRemote =
      resolveProviderRemoteExecutionMode(
        cfg as { remoteExecutionMode?: string; remoteWorkspaceUrl?: string } | undefined,
      ) === "remote" && url.length > 0;
    if (isRemote) {
      connectedCount += 1;
      remoteInstanceIds.push(instanceId as ProviderInstanceId);
      if (!firstUrl) firstUrl = formatRemoteHostDisplayUrl(url);
    }
  }

  return {
    url: firstUrl || firstSavedUrl,
    deviceId: firstDeviceId || firstSavedDeviceId,
    hasSavedKey: Object.keys(savedKeyByDriver).length > 0,
    savedKeyByDriver,
    savedUrlByDriver,
    enabledDrivers,
    remoteInstanceIds,
    connectedCount,
  };
}

export function buildProviderInstanceForRemoteHost(input: {
  readonly driver: RemoteHostSupportedDriver;
  readonly existing: ProviderInstanceConfig | undefined;
  readonly enableRemote: boolean;
  readonly normalizedWsUrl: string;
  readonly deviceId: string;
  readonly accessKeyValue: unknown;
  readonly accountId?: string;
  readonly displayName?: string;
  readonly preserveCredentials?: boolean;
}): ProviderInstanceConfig {
  const baseConfig: Record<string, unknown> = {
    ...(input.existing?.config as Record<string, unknown> | undefined),
  };

  if (input.enableRemote) {
    baseConfig.remoteExecutionMode = "remote";
    baseConfig.remoteWorkspaceUrl = input.normalizedWsUrl;
    if (input.deviceId) {
      baseConfig.remoteDeviceId = input.deviceId;
    } else {
      delete baseConfig.remoteDeviceId;
    }
    if (input.accountId !== undefined) {
      const cleanAcct = input.accountId.trim().toLowerCase();
      if (cleanAcct) {
        baseConfig.remoteAccountId = cleanAcct;
      } else {
        delete baseConfig.remoteAccountId;
      }
    }
    baseConfig.remotePairingToken = input.accessKeyValue;
    const resolvedDisplayName = input.displayName?.trim() || input.existing?.displayName;
    return {
      driver: input.driver as ProviderDriverKind,
      enabled: true,
      ...(resolvedDisplayName ? { displayName: resolvedDisplayName } : {}),
      ...(input.existing?.accentColor ? { accentColor: input.existing.accentColor } : {}),
      ...(input.existing?.usageAccess ? { usageAccess: input.existing.usageAccess } : {}),
      ...(input.existing?.environment ? { environment: input.existing.environment } : {}),
      config: baseConfig,
    };
  }

  baseConfig.remoteExecutionMode = "local";
  if (!input.preserveCredentials) {
    delete baseConfig.remoteWorkspaceUrl;
    delete baseConfig.remoteDeviceId;
    delete baseConfig.remotePairingToken;
  }
  return {
    driver: input.driver as ProviderDriverKind,
    ...(input.existing?.enabled !== undefined ? { enabled: input.existing.enabled } : {}),
    ...(input.existing?.displayName ? { displayName: input.existing.displayName } : {}),
    ...(input.existing?.accentColor ? { accentColor: input.existing.accentColor } : {}),
    ...(input.existing?.usageAccess ? { usageAccess: input.existing.usageAccess } : {}),
    ...(input.existing?.environment ? { environment: input.existing.environment } : {}),
    config: baseConfig,
  };
}
