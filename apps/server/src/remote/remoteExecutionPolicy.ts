import type {
  ModelSelection,
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerSettings,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  isRemoteExecution,
  isRemoteSelection,
  remoteInstanceHost,
} from "@t3tools/shared/remoteWorkspace";

export { isRemoteExecution };
export { isUserInteractiveTurnForUsageRefresh } from "@t3tools/shared/remoteWorkspace";

export function remoteGenerationCandidates(
  settings: ServerSettings,
  selection: ModelSelection,
  instances: readonly ProviderInstance[],
): ReadonlyMap<ProviderInstanceId, ProviderInstance> | undefined {
  const selected = instances.find((item) => item.instanceId === selection.instanceId);
  if (!isRemoteSelection(settings, selection) && !selected?.isRemote) return undefined;

  const allowed = new Map<ProviderInstanceId, ProviderInstance>();
  const original = settings.providerInstances[selection.instanceId];
  const host = original && remoteInstanceHost(original);
  if (!host) return allowed;
  for (const instance of instances) {
    const entry = settings.providerInstances[instance.instanceId];
    if (
      instance.isRemote &&
      entry?.driver === instance.driverKind &&
      remoteInstanceHost(entry) === host
    ) {
      allowed.set(instance.instanceId, instance);
    }
  }
  return allowed;
}

export const remoteRefreshPolicy = {
  refreshOnInterval: false,
  refreshUsageOnSessionStart: false,
  refreshUsageOnHealthCheck: false,
} as const;

export function usesConfigSecret(entry: ProviderInstanceConfig, name: string): boolean {
  switch (entry.driver) {
    case "codex":
    case "claudeAgent":
    case "antigravity":
      return isRemoteExecution(entry.config) ? name !== "apiKey" : name !== "remotePairingToken";
    default:
      return true;
  }
}

/** Unscoped, non-fresh calls come from unattended widget and environment refreshes. */
export function allowsUsageRead(
  instance: Pick<ProviderInstance, "isRemote">,
  targeted: boolean,
  fresh: boolean,
) {
  return !instance.isRemote || targeted || fresh;
}
