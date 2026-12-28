import {
  defaultInstanceIdForDriver,
  resolveProviderRemoteExecutionMode,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { tryNormalizeRemoteWorkspaceWsUrl as normalizeRemoteHostWsUrlBrowser } from "@t3tools/shared/remoteWorkspace";
import {
  applyProviderInstancePatch,
  type ProviderInstanceFieldDelta,
  type ProviderInstancePatch,
  type ProviderInstanceTopLevelDelta,
} from "./providerInstanceSaveQueue";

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
  /** Drivers enabled at the device level (excluding project-only overrides, R23-P1-03). */
  readonly deviceEnabledDrivers: Record<RemoteHostSupportedDriver, boolean>;
  /** Default driver slots that are device-disabled and active solely via project overrides (R23-P1-03). */
  readonly projectOnlyDefaultDrivers: Record<RemoteHostSupportedDriver, boolean>;
  /** All effectively-enabled remote instances (including project-override-only instances). */
  readonly remoteInstanceIds: ReadonlyArray<ProviderInstanceId>;
  /** Preferred device-enabled remote instance for /api/remote-sync/* calls (matches server resolveRemoteSyncTarget, R23-P2-01). */
  readonly syncTargetInstanceId: ProviderInstanceId | null;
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

export { normalizeRemoteHostWsUrlBrowser };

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

export type ProjectProviderOverrideMap = Readonly<
  Record<
    string,
    {
      readonly providerInstances?: Readonly<
        Record<string, { readonly enabled?: boolean | undefined }>
      >;
    }
  >
>;

export function readUnifiedRemoteHostSummary(
  providerInstances: Readonly<Record<string, ProviderInstanceConfig>> | undefined,
  projectSettingsOverrides?: ProjectProviderOverrideMap,
): UnifiedRemoteHostSummary {
  const enabledDrivers: Record<RemoteHostSupportedDriver, boolean> = {
    codex: false,
    claudeAgent: false,
    antigravity: false,
  };
  const deviceEnabledDrivers: Record<RemoteHostSupportedDriver, boolean> = {
    codex: false,
    claudeAgent: false,
    antigravity: false,
  };
  const projectOnlyDefaultDrivers: Record<RemoteHostSupportedDriver, boolean> = {
    codex: false,
    claudeAgent: false,
    antigravity: false,
  };
  const savedKeyByDriver: Partial<Record<RemoteHostSupportedDriver, unknown>> = {};
  const savedUrlByDriver: Partial<Record<RemoteHostSupportedDriver, string>> = {};
  const remoteInstanceIds: ProviderInstanceId[] = [];
  const deviceEnabledCandidates: Array<{
    readonly instanceId: ProviderInstanceId;
    readonly normalizedWsUrl: string | null;
    readonly isDefault: boolean;
  }> = [];
  let firstUrl = "";
  let firstNormalizedWsUrl: string | null = null;
  let firstSavedUrl = "";
  let firstDeviceId = "";
  let firstSavedDeviceId = "";
  let connectedCount = 0;

  // R22-P1-01: Include instances enabled via any project-level override even if device-disabled.
  const projectEnabledIds = new Set<string>();
  for (const override of Object.values(projectSettingsOverrides ?? {})) {
    for (const [instanceId, instOverride] of Object.entries(override.providerInstances ?? {})) {
      if (instOverride?.enabled === true) {
        projectEnabledIds.add(instanceId);
      }
    }
  }

  const handledDefaultIds = new Set<string>();

  for (const driver of REMOTE_HOST_SUPPORTED_DRIVERS) {
    const instanceId = defaultRemoteTargetInstanceId(driver);
    const inst = providerInstances?.[instanceId];
    // R22-P2-01: Only treat as this driver's default slot when actual driver matches (custom ID collisions go to extra loop).
    if (!inst || inst.driver !== driver) continue;
    handledDefaultIds.add(instanceId);
    const cfg = inst.config as Record<string, unknown> | undefined;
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
    const deviceEnabled = inst.enabled !== false;
    const projectEnabled = projectEnabledIds.has(instanceId);
    // R24-P1-02: Project-only identity is orthogonal to whether the instance is currently remote or local!
    if (!deviceEnabled && projectEnabled) {
      projectOnlyDefaultDrivers[driver] = true;
    }
    const effectivelyEnabled = deviceEnabled || projectEnabled;
    const isRemote =
      effectivelyEnabled &&
      resolveProviderRemoteExecutionMode(
        cfg as { remoteExecutionMode?: string; remoteWorkspaceUrl?: string } | undefined,
      ) === "remote" &&
      url.length > 0;
    if (isRemote) {
      enabledDrivers[driver] = true;
      if (deviceEnabled) {
        deviceEnabledDrivers[driver] = true;
        deviceEnabledCandidates.push({
          instanceId,
          normalizedWsUrl: normalizedSavedWs,
          isDefault: true,
        });
      }
      connectedCount += 1;
      remoteInstanceIds.push(instanceId);
      if (!firstUrl) {
        firstUrl = formatRemoteHostDisplayUrl(url);
        firstNormalizedWsUrl = normalizedSavedWs;
      }
      if (!firstDeviceId && devId) firstDeviceId = devId;
    }
  }

  // P0-07 / R22-P1-01 / R22-P2-01: Track ALL additional (and ID-colliding) effectively-enabled remote instances.
  for (const [instanceId, inst] of Object.entries(providerInstances ?? {})) {
    if (handledDefaultIds.has(instanceId)) continue;
    if (!inst) continue;
    const deviceEnabled = inst.enabled !== false;
    const effectivelyEnabled = deviceEnabled || projectEnabledIds.has(instanceId);
    if (!effectivelyEnabled) continue;
    if (!REMOTE_HOST_SUPPORTED_DRIVERS.includes(inst.driver as RemoteHostSupportedDriver)) continue;
    const cfg = inst.config as Record<string, unknown> | undefined;
    const url = readConfigString(cfg, "remoteWorkspaceUrl");
    const normalizedWs = url ? normalizeRemoteHostWsUrlBrowser(url) : null;
    const isRemote =
      resolveProviderRemoteExecutionMode(
        cfg as { remoteExecutionMode?: string; remoteWorkspaceUrl?: string } | undefined,
      ) === "remote" && url.length > 0;
    if (isRemote) {
      connectedCount += 1;
      remoteInstanceIds.push(instanceId as ProviderInstanceId);
      if (deviceEnabled) {
        deviceEnabledCandidates.push({
          instanceId: instanceId as ProviderInstanceId,
          normalizedWsUrl: normalizedWs,
          isDefault: false,
        });
      }
      if (!firstUrl) {
        firstUrl = formatRemoteHostDisplayUrl(url);
        firstNormalizedWsUrl = normalizedWs;
      }
    }
  }

  // R24-P0-01: Strictly require a device-enabled remote instance pointing at the SAME normalized Host URL
  // (NEVER fall back to a different independent Host's instance!).
  const sameHostDeviceEnabled = firstNormalizedWsUrl
    ? deviceEnabledCandidates.find((c) => c.normalizedWsUrl === firstNormalizedWsUrl)
    : undefined;
  const syncTargetInstanceId = sameHostDeviceEnabled?.instanceId ?? null;

  return {
    url: firstUrl || firstSavedUrl,
    deviceId: firstDeviceId || firstSavedDeviceId,
    hasSavedKey: Object.keys(savedKeyByDriver).length > 0,
    savedKeyByDriver,
    savedUrlByDriver,
    enabledDrivers,
    deviceEnabledDrivers,
    projectOnlyDefaultDrivers,
    remoteInstanceIds,
    syncTargetInstanceId,
    connectedCount,
  };
}

/**
 * Builds an explicit field-level patch containing ONLY the remote-host properties owned by the
 * shared host Connect/Disconnect action (R20-P1-01). Unrelated fields (`usageAccess`, `autoCompactWindow`,
 * `displayName`, `accentColor`, `environment`) are never copied from stale snapshots.
 */
export function buildRemoteHostInstancePatch(input: {
  readonly enableRemote: boolean;
  readonly normalizedWsUrl: string;
  readonly deviceId: string;
  readonly accessKeyValue: unknown;
  readonly accountId?: string;
  readonly displayName?: string;
  readonly disableInstance?: boolean;
  readonly preserveCredentials?: boolean;
  /** R23-P1-03: When true, omit top-level `enabled` so a device-disabled project-only instance is NOT promoted globally. */
  readonly preserveDeviceEnabled?: boolean;
}): ProviderInstancePatch {
  const topLevel: ProviderInstanceTopLevelDelta[] = [];
  const config: ProviderInstanceFieldDelta[] = [];

  if (input.enableRemote) {
    if (input.preserveDeviceEnabled !== true) {
      topLevel.push({ key: "enabled", hasKey: true, value: true });
    }
    const trimmedName = input.displayName?.trim();
    if (trimmedName) {
      topLevel.push({ key: "displayName", hasKey: true, value: trimmedName });
    }
    config.push(
      { key: "remoteExecutionMode", hasKey: true, value: "remote" },
      { key: "remoteWorkspaceUrl", hasKey: true, value: input.normalizedWsUrl },
      {
        key: "remoteDeviceId",
        hasKey: Boolean(input.deviceId),
        value: input.deviceId || undefined,
      },
      { key: "remotePairingToken", hasKey: true, value: input.accessKeyValue },
    );
    if (input.accountId !== undefined) {
      const cleanAcct = input.accountId.trim().toLowerCase();
      config.push({
        key: "remoteAccountId",
        hasKey: Boolean(cleanAcct),
        value: cleanAcct || undefined,
      });
    }
    return { topLevel, config };
  }

  if (input.disableInstance === true) {
    topLevel.push({ key: "enabled", hasKey: true, value: false });
  }
  config.push({ key: "remoteExecutionMode", hasKey: true, value: "local" });
  if (!input.preserveCredentials) {
    config.push(
      { key: "remoteWorkspaceUrl", hasKey: false, value: undefined },
      { key: "remoteDeviceId", hasKey: false, value: undefined },
      { key: "remotePairingToken", hasKey: false, value: undefined },
    );
  }
  return { topLevel, config };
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
  const base: ProviderInstanceConfig = input.existing ?? {
    driver: input.driver as ProviderDriverKind,
  };
  return applyProviderInstancePatch(
    base,
    buildRemoteHostInstancePatch({
      enableRemote: input.enableRemote,
      normalizedWsUrl: input.normalizedWsUrl,
      deviceId: input.deviceId,
      accessKeyValue: input.accessKeyValue,
      ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
      ...(input.preserveCredentials !== undefined
        ? { preserveCredentials: input.preserveCredentials }
        : {}),
    }),
  );
}

export interface PlannedRemoteHostPatchTarget {
  readonly instanceId: ProviderInstanceId;
  readonly driver: RemoteHostSupportedDriver;
  readonly isDefault: boolean;
  readonly intent: "connect" | "disconnect";
  readonly patch: ProviderInstancePatch;
  /** Non-empty ONLY when this disconnect target was included solely due to an unconfirmed in-flight project enable (R23-P1-01). */
  readonly pendingEnablePromises?: ReadonlyArray<Promise<boolean>>;
}

function normalizedInstanceRemoteWsUrl(inst: ProviderInstanceConfig | undefined): string | null {
  const cfg = inst?.config as Record<string, unknown> | undefined;
  const raw = readConfigString(cfg, "remoteWorkspaceUrl");
  return raw ? normalizeRemoteHostWsUrlBrowser(raw) : null;
}

/**
 * Shared disconnect target planner used by both `handleDisconnectAll` and the unchecked-driver branch
 * of `handleApply` (R23-P1-01 + R23-P1-02 + R22-P2-01).
 */
export function planRemoteHostDisconnectTargets(input: {
  readonly serverInstances: Readonly<Record<string, ProviderInstanceConfig>> | undefined;
  readonly effectiveInstances: Readonly<Record<string, ProviderInstanceConfig>>;
  readonly serverSummary: UnifiedRemoteHostSummary;
  readonly effectiveSummary: UnifiedRemoteHostSummary;
  readonly pendingOnlyProjectEnablePromises?: ReadonlyMap<string, ReadonlyArray<Promise<boolean>>>;
  /** Optional driver filter (used when unchecking specific driver(s) in Connect & Apply). */
  readonly onlyDrivers?: ReadonlySet<RemoteHostSupportedDriver>;
  /** Optional normalized host WS URL allowlist (preserves independent extra accounts pointing at another host). */
  readonly matchingHostWsUrls?: ReadonlySet<string>;
}): ReadonlyArray<PlannedRemoteHostPatchTarget> {
  const targetIds = new Set<ProviderInstanceId>([
    ...input.serverSummary.remoteInstanceIds,
    ...input.effectiveSummary.remoteInstanceIds,
  ]);
  for (const driver of REMOTE_HOST_SUPPORTED_DRIVERS) {
    if (
      input.serverSummary.enabledDrivers[driver] ||
      input.effectiveSummary.enabledDrivers[driver]
    ) {
      targetIds.add(defaultRemoteTargetInstanceId(driver));
    }
  }

  const targets: PlannedRemoteHostPatchTarget[] = [];
  for (const instanceId of targetIds) {
    const existing = input.effectiveInstances[instanceId] ?? input.serverInstances?.[instanceId];
    if (!existing) continue;
    const driver = existing.driver as RemoteHostSupportedDriver;
    if (!REMOTE_HOST_SUPPORTED_DRIVERS.includes(driver)) continue;
    if (input.onlyDrivers && !input.onlyDrivers.has(driver)) continue;
    const isDefault = instanceId === defaultRemoteTargetInstanceId(driver);

    // R24-P1-03: Apply host-scope isolation uniformly to BOTH default and extra instances whenever
    // `matchingHostWsUrls` is specified (Connect & Apply), while Disconnect All omits it for full disconnect.
    if (input.matchingHostWsUrls && input.matchingHostWsUrls.size > 0) {
      const instWs = normalizedInstanceRemoteWsUrl(existing);
      if (instWs && !input.matchingHostWsUrls.has(instWs)) {
        continue;
      }
    }

    const deviceEnabled = existing.enabled !== false;
    const pendingPromises = !deviceEnabled
      ? input.pendingOnlyProjectEnablePromises?.get(instanceId)
      : undefined;

    const patch = buildRemoteHostInstancePatch({
      enableRemote: false,
      normalizedWsUrl: "",
      deviceId: "",
      accessKeyValue: "",
      disableInstance: !isDefault,
      preserveCredentials: true,
    });
    targets.push({
      instanceId,
      driver,
      isDefault,
      intent: "disconnect",
      patch,
      ...(pendingPromises && pendingPromises.length > 0
        ? { pendingEnablePromises: pendingPromises }
        : {}),
    });
  }
  return targets;
}

/**
 * Shared Connect & Apply planner unifying default connect patches (preserving device-disabled
 * project-only instances, R23-P1-03 / R24-P1-02) and unchecked-driver disconnects with uniform
 * host isolation across default and extra accounts (R23-P1-02 / R24-P1-03).
 */
export function planRemoteHostApplyTargets(input: {
  readonly serverInstances: Readonly<Record<string, ProviderInstanceConfig>> | undefined;
  readonly effectiveInstances: Readonly<Record<string, ProviderInstanceConfig>>;
  readonly serverSummary: UnifiedRemoteHostSummary;
  readonly effectiveSummary: UnifiedRemoteHostSummary;
  readonly pendingOnlyProjectEnablePromises?: ReadonlyMap<string, ReadonlyArray<Promise<boolean>>>;
  readonly selectedDrivers: Record<RemoteHostSupportedDriver, boolean>;
  /** Drivers explicitly unchecked by the user (distinguishes explicit uncheck from initially-unchecked extra accounts, R24-P1-03). */
  readonly explicitlyUncheckedDrivers?: ReadonlySet<RemoteHostSupportedDriver>;
  readonly normalizedWsUrl: string;
  readonly trimmedKey: string;
  readonly decodedKey: DecodedBrowserAccessKey | null;
}): {
  readonly targets: ReadonlyArray<PlannedRemoteHostPatchTarget>;
  readonly conflictingDrivers: ReadonlyArray<RemoteHostSupportedDriver>;
} {
  const targets: PlannedRemoteHostPatchTarget[] = [];
  const conflictingDrivers: RemoteHostSupportedDriver[] = [];
  const uncheckedDrivers = new Set<RemoteHostSupportedDriver>();

  for (const driver of REMOTE_HOST_SUPPORTED_DRIVERS) {
    if (!input.selectedDrivers[driver]) {
      const wasActiveDefault =
        input.serverSummary.enabledDrivers[driver] || input.effectiveSummary.enabledDrivers[driver];
      if (wasActiveDefault || input.explicitlyUncheckedDrivers?.has(driver)) {
        uncheckedDrivers.add(driver);
      }
      continue;
    }
    const instanceId = defaultRemoteTargetInstanceId(driver);
    const existingServer = input.serverInstances?.[instanceId];
    const existingEffective = input.effectiveInstances[instanceId];
    if (
      (existingServer && existingServer.driver !== driver) ||
      (existingEffective && existingEffective.driver !== driver)
    ) {
      conflictingDrivers.push(driver);
      continue;
    }
    const keyToStore = input.trimmedKey
      ? input.trimmedKey
      : (input.serverSummary.savedKeyByDriver[driver] ??
        input.effectiveSummary.savedKeyByDriver[driver]);
    const nextDeviceId =
      input.decodedKey?.kind === "api-key"
        ? ""
        : input.decodedKey?.kind === "device-key"
          ? input.decodedKey.deviceId
          : input.serverSummary.deviceId || input.effectiveSummary.deviceId;
    // R23-P1-03 / R24-P1-02: Preserve device-disabled state when the driver has project-only identity.
    const preserveDeviceEnabled =
      input.serverSummary.projectOnlyDefaultDrivers[driver] ||
      input.effectiveSummary.projectOnlyDefaultDrivers[driver];
    const patch = buildRemoteHostInstancePatch({
      enableRemote: true,
      normalizedWsUrl: input.normalizedWsUrl,
      deviceId: nextDeviceId,
      accessKeyValue: keyToStore,
      preserveCredentials: true,
      preserveDeviceEnabled,
    });
    targets.push({ instanceId, driver, isDefault: true, intent: "connect", patch });
  }

  if (uncheckedDrivers.size > 0) {
    const matchingHostWsUrls = new Set<string>([input.normalizedWsUrl]);
    const prevServerWs = input.serverSummary.url
      ? normalizeRemoteHostWsUrlBrowser(input.serverSummary.url)
      : null;
    const prevEffectiveWs = input.effectiveSummary.url
      ? normalizeRemoteHostWsUrlBrowser(input.effectiveSummary.url)
      : null;
    if (prevServerWs) matchingHostWsUrls.add(prevServerWs);
    if (prevEffectiveWs) matchingHostWsUrls.add(prevEffectiveWs);

    const disconnectTargets = planRemoteHostDisconnectTargets({
      serverInstances: input.serverInstances,
      effectiveInstances: input.effectiveInstances,
      serverSummary: input.serverSummary,
      effectiveSummary: input.effectiveSummary,
      ...(input.pendingOnlyProjectEnablePromises
        ? { pendingOnlyProjectEnablePromises: input.pendingOnlyProjectEnablePromises }
        : {}),
      onlyDrivers: uncheckedDrivers,
      matchingHostWsUrls,
    });
    targets.push(...disconnectTargets);
  }

  return { targets, conflictingDrivers };
}

/**
 * Builds an environment-scoped remote-sync HTTP URL with query parameters kept strictly separate
 * from `pathname` (R25-P0-01 / R25-P1-02). Never falls back to primary for non-primary environments.
 */
export function buildEnvironmentRemoteSyncUrl(input: {
  readonly httpBaseUrl: string | null;
  readonly isPrimary: boolean;
  readonly pathname: string;
  readonly query?: Readonly<Record<string, string | undefined>>;
  readonly resolvePrimaryUrl: (pathname: string, query?: Record<string, string>) => string;
}): string | null {
  const cleanQuery: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.query ?? {})) {
    if (typeof value === "string" && value.length > 0) {
      cleanQuery[key] = value;
    }
  }
  const hasQuery = Object.keys(cleanQuery).length > 0;
  if (input.httpBaseUrl) {
    const url = new URL(input.pathname, input.httpBaseUrl);
    for (const [key, value] of Object.entries(cleanQuery)) {
      url.searchParams.set(key, value);
    }
    return url.toString();
  }
  if (input.isPrimary) {
    return input.resolvePrimaryUrl(input.pathname, hasQuery ? cleanQuery : undefined);
  }
  return null;
}

export type AutoBackupBindingStatus =
  | "disabled"
  | "active"
  | "paused_incomplete"
  | "paused_mismatch"
  | "paused_ambiguous";

/** Mirrors server `resolveAutoBackupRemoteSyncTarget` so UI surfaces paused/mismatched bindings (R25-P2-02). */
export function resolveAutoBackupBindingStatus(input: {
  readonly autoBackupEnabled: boolean;
  readonly targetInstanceId: string;
  readonly targetHostUrl: string;
  readonly providerInstances: Readonly<Record<string, ProviderInstanceConfig>> | undefined;
}): AutoBackupBindingStatus {
  if (!input.autoBackupEnabled) return "disabled";
  const boundInstanceId = input.targetInstanceId.trim();
  const boundHostRaw = input.targetHostUrl.trim();
  const hasInstance = boundInstanceId.length > 0;
  const hasHost = boundHostRaw.length > 0;
  if (hasInstance !== hasHost) {
    return "paused_incomplete";
  }
  if (hasInstance && hasHost) {
    const boundHostWs = normalizeRemoteHostWsUrlBrowser(boundHostRaw);
    if (!boundHostWs) return "paused_mismatch";
    const inst = input.providerInstances?.[boundInstanceId];
    if (!inst || inst.enabled === false) return "paused_mismatch";
    const cfg = inst.config as Record<string, unknown> | undefined;
    if (
      resolveProviderRemoteExecutionMode(
        cfg as { remoteExecutionMode?: string; remoteWorkspaceUrl?: string } | undefined,
      ) !== "remote"
    ) {
      return "paused_mismatch";
    }
    const rawUrl = typeof cfg?.remoteWorkspaceUrl === "string" ? cfg.remoteWorkspaceUrl.trim() : "";
    const resolvedWs = rawUrl ? normalizeRemoteHostWsUrlBrowser(rawUrl) : null;
    if (!resolvedWs || resolvedWs !== boundHostWs) {
      return "paused_mismatch";
    }
    return "active";
  }

  const distinctHosts = new Set<string>();
  for (const inst of Object.values(input.providerInstances ?? {})) {
    if (!inst || inst.enabled === false) continue;
    const cfg = inst.config as Record<string, unknown> | undefined;
    if (
      resolveProviderRemoteExecutionMode(
        cfg as { remoteExecutionMode?: string; remoteWorkspaceUrl?: string } | undefined,
      ) !== "remote"
    ) {
      continue;
    }
    const rawUrl = typeof cfg?.remoteWorkspaceUrl === "string" ? cfg.remoteWorkspaceUrl.trim() : "";
    const ws = rawUrl ? normalizeRemoteHostWsUrlBrowser(rawUrl) : null;
    if (!ws) return "paused_ambiguous";
    distinctHosts.add(ws);
  }
  return distinctHosts.size === 1 ? "active" : "paused_ambiguous";
}

function resolveLegacyPrimaryRemoteHostWsUrl(
  providerInstances: Readonly<Record<string, ProviderInstanceConfig>> | undefined,
): string | null {
  if (!providerInstances) return null;
  for (const [, inst] of Object.entries(providerInstances)) {
    if (!inst || inst.enabled === false) continue;
    const cfg = inst.config as Record<string, unknown> | undefined;
    if (
      resolveProviderRemoteExecutionMode(
        cfg as { remoteExecutionMode?: string; remoteWorkspaceUrl?: string } | undefined,
      ) !== "remote"
    ) {
      continue;
    }
    const rawUrl = typeof cfg?.remoteWorkspaceUrl === "string" ? cfg.remoteWorkspaceUrl.trim() : "";
    const ws = rawUrl ? normalizeRemoteHostWsUrlBrowser(rawUrl) : null;
    if (ws) return ws;
  }
  return null;
}

function resolveUniqueActiveRemoteHostWsUrl(
  providerInstances: Readonly<Record<string, ProviderInstanceConfig>> | undefined,
): string | null {
  const distinctHosts = new Set<string>();
  for (const inst of Object.values(providerInstances ?? {})) {
    if (!inst || inst.enabled === false) continue;
    const cfg = inst.config as Record<string, unknown> | undefined;
    if (
      resolveProviderRemoteExecutionMode(
        cfg as { remoteExecutionMode?: string; remoteWorkspaceUrl?: string } | undefined,
      ) !== "remote"
    ) {
      continue;
    }
    const rawUrl = typeof cfg?.remoteWorkspaceUrl === "string" ? cfg.remoteWorkspaceUrl.trim() : "";
    const ws = rawUrl ? normalizeRemoteHostWsUrlBrowser(rawUrl) : null;
    if (!ws) return null;
    distinctHosts.add(ws);
  }
  if (distinctHosts.size !== 1) return null;
  return distinctHosts.values().next().value ?? null;
}

/**
 * Resolves whether the auto-backup paused banner should be shown (R28-P2-01):
 * - Host-level `syncEnabled === false` matches by normalized Host WS URL (not requiring matching instanceId).
 * - Legacy servers without `supportsRemoteCloudBackupTargetBinding` are NOT evaluated with multi-host
 *   binding pause rules (they keep uploading to the first enabled remote host unless that host disabled cloud sync).
 */
export function resolveAutoBackupPausedState(input: {
  readonly autoBackupEnabled: boolean;
  readonly supportsRemoteCloudBackupTargetBinding: boolean;
  readonly targetInstanceId: string;
  readonly targetHostUrl: string;
  readonly providerInstances: Readonly<Record<string, ProviderInstanceConfig>> | undefined;
  readonly viewedHostNormalizedWsUrl: string | null;
  readonly viewedHostSyncEnabled: boolean | null;
}): {
  readonly bindingStatus: AutoBackupBindingStatus;
  readonly isPaused: boolean;
} {
  if (!input.autoBackupEnabled) {
    return { bindingStatus: "disabled", isPaused: false };
  }

  if (!input.supportsRemoteCloudBackupTargetBinding) {
    const legacyHostWs = resolveLegacyPrimaryRemoteHostWsUrl(input.providerInstances);
    if (!legacyHostWs) {
      return { bindingStatus: "paused_mismatch", isPaused: true };
    }
    const isViewingLegacyHost =
      Boolean(input.viewedHostNormalizedWsUrl) && input.viewedHostNormalizedWsUrl === legacyHostWs;
    return {
      bindingStatus: "active",
      isPaused: isViewingLegacyHost && input.viewedHostSyncEnabled === false,
    };
  }

  const bindingStatus = resolveAutoBackupBindingStatus({
    autoBackupEnabled: input.autoBackupEnabled,
    targetInstanceId: input.targetInstanceId,
    targetHostUrl: input.targetHostUrl,
    providerInstances: input.providerInstances,
  });

  const boundHostRaw = input.targetHostUrl.trim();
  const boundHostWs = boundHostRaw
    ? normalizeRemoteHostWsUrlBrowser(boundHostRaw)
    : bindingStatus === "active"
      ? resolveUniqueActiveRemoteHostWsUrl(input.providerInstances)
      : null;
  const isViewingBoundHost =
    Boolean(input.viewedHostNormalizedWsUrl) &&
    Boolean(boundHostWs) &&
    input.viewedHostNormalizedWsUrl === boundHostWs;

  return {
    bindingStatus,
    isPaused:
      bindingStatus !== "active" || (isViewingBoundHost && input.viewedHostSyncEnabled === false),
  };
}

/**
 * Determines whether `handleApply` should manually bump `scopeTracker.gen` after a successful save (R28-P2-02).
 * When the target normalized Host URL or `syncScopeKey` changes (either already echoed or projected to echo),
 * the scope-key transition itself drives the single GET refresh, preventing duplicate GET batches.
 */
export function shouldManuallyBumpSyncScopeAfterApply(input: {
  readonly submittedScopeKey: string;
  readonly projectedScopeKey: string;
  readonly currentScopeKey: string;
  readonly submittedNormalizedWsUrl: string | null;
  readonly appliedNormalizedWsUrl: string;
}): boolean {
  if (input.submittedNormalizedWsUrl !== input.appliedNormalizedWsUrl) {
    return false;
  }
  if (input.projectedScopeKey !== input.submittedScopeKey) {
    return false;
  }
  return input.currentScopeKey === input.submittedScopeKey;
}
