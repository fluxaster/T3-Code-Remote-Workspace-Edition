import type { ProviderSettingsFieldModel } from "./ProviderSettingsForm";
import { normalizeRemoteHostWsUrlBrowser } from "./RemoteWorkspaceHostSection.logic";

export type ProviderSettingsGroupId =
  | "execution"
  | "remoteConnection"
  | "localCli"
  | "contextCompaction"
  | "localExtensions"
  | "general";

export interface ProviderSettingsFieldGroup {
  readonly id: ProviderSettingsGroupId;
  readonly fields: ReadonlyArray<ProviderSettingsFieldModel>;
  /** True when the unified Remote Workspace Host above is configured and this instance has no per-instance overrides. */
  readonly collapsibleRemoteOverride?: boolean;
  readonly hasRemoteOverrideValues?: boolean;
}

const EXECUTION_FIELD_KEYS = new Set(["remoteExecutionMode"]);

export const REMOTE_CONNECTION_FIELD_KEYS = new Set([
  "remoteWorkspaceUrl",
  "remotePairingToken",
  "remoteDeviceId",
  "remoteAccountId",
]);

const LOCAL_CLI_FIELD_KEYS = new Set([
  "binaryPath",
  "homePath",
  "shadowHomePath",
  "launchArgs",
  "authMethod",
  "apiKey",
  "gcpProject",
  "gcpLocation",
]);

const CONTEXT_COMPACTION_FIELD_KEYS = new Set([
  "autoCompactWindow",
  "idleCompaction",
  "idleCompactionMinTokens",
]);

const LOCAL_EXTENSIONS_FIELD_KEYS = new Set([
  "remoteSyncLocalSkills",
  "remoteLocalSkillsPath",
  "remoteBridgeLocalHooks",
]);

const GROUP_ORDER: ReadonlyArray<ProviderSettingsGroupId> = [
  "execution",
  "remoteConnection",
  "localCli",
  "contextCompaction",
  "localExtensions",
  "general",
];

function hasConfiguredOverrideValue(config: unknown, key: string): boolean {
  if (config === null || typeof config !== "object") return false;
  const raw = (config as Record<string, unknown>)[key];
  if (typeof raw === "string") return raw.trim().length > 0;
  if (raw !== null && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (obj.valueRedacted === true) return true;
    if (typeof obj.value === "string" && obj.value.trim().length > 0) return true;
    if (typeof obj.provider === "string" && obj.provider.trim().length > 0) return true;
    if (typeof obj.secretProviderId === "string" && obj.secretProviderId.trim().length > 0) {
      return true;
    }
  }
  return false;
}

export function hasConfiguredRemoteConnectionOverrides(config: unknown): boolean {
  for (const key of REMOTE_CONNECTION_FIELD_KEYS) {
    if (hasConfiguredOverrideValue(config, key)) return true;
  }
  return false;
}

function resolveGroupIdForField(key: string): ProviderSettingsGroupId {
  if (EXECUTION_FIELD_KEYS.has(key)) return "execution";
  if (REMOTE_CONNECTION_FIELD_KEYS.has(key)) return "remoteConnection";
  if (LOCAL_CLI_FIELD_KEYS.has(key)) return "localCli";
  if (CONTEXT_COMPACTION_FIELD_KEYS.has(key)) return "contextCompaction";
  if (LOCAL_EXTENSIONS_FIELD_KEYS.has(key)) return "localExtensions";
  return "general";
}

/**
 * Partitions visible provider settings fields into structured subsections for providers that
 * support execution-mode switching or compaction settings. Returns `null` for simple drivers
 * (OpenCode, Cursor, Gemini, ACP, source control) so they keep compact flat rendering.
 */
function normalizeRemoteHostUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return normalizeRemoteHostWsUrlBrowser(trimmed);
}

export function groupProviderSettingsFields(
  fields: ReadonlyArray<ProviderSettingsFieldModel>,
  config: unknown,
  options?: {
    readonly hasUnifiedRemoteHost?: boolean | undefined;
    readonly unifiedRemoteHostUrl?: string | undefined;
  },
): ReadonlyArray<ProviderSettingsFieldGroup> | null {
  const supportsGroupedLayout = fields.some(
    (field) => EXECUTION_FIELD_KEYS.has(field.key) || CONTEXT_COMPACTION_FIELD_KEYS.has(field.key),
  );
  if (!supportsGroupedLayout) {
    return null;
  }

  const buckets = new Map<ProviderSettingsGroupId, ProviderSettingsFieldModel[]>();
  for (const field of fields) {
    const groupId = resolveGroupIdForField(field.key);
    const existing = buckets.get(groupId);
    if (existing) {
      existing.push(field);
    } else {
      buckets.set(groupId, [field]);
    }
  }

  const hasRemoteOverrideValues = hasConfiguredRemoteConnectionOverrides(config);
  const instanceHostUrl =
    config !== null && typeof config === "object"
      ? normalizeRemoteHostUrl((config as Record<string, unknown>).remoteWorkspaceUrl)
      : null;
  const unifiedHostUrl = normalizeRemoteHostUrl(options?.unifiedRemoteHostUrl);
  const hasRemoteToken = hasConfiguredOverrideValue(config, "remotePairingToken");
  const matchesUnifiedHost =
    Boolean(options?.hasUnifiedRemoteHost) &&
    unifiedHostUrl !== null &&
    instanceHostUrl !== null &&
    hasRemoteToken &&
    instanceHostUrl === unifiedHostUrl;
  const groups: ProviderSettingsFieldGroup[] = [];
  for (const id of GROUP_ORDER) {
    const groupFields = buckets.get(id);
    if (!groupFields || groupFields.length === 0) continue;
    if (id === "remoteConnection") {
      groups.push({
        id,
        fields: groupFields,
        hasRemoteOverrideValues,
        collapsibleRemoteOverride: matchesUnifiedHost,
      });
    } else {
      groups.push({ id, fields: groupFields });
    }
  }

  return groups;
}
