import type {
  EnvironmentId,
  ProjectId,
  ProviderInstanceConfig,
  ServerProvider,
  ServerProviderUsageFailure,
  ServerSettings,
  WsServerRefreshProvidersRpc,
} from "@t3tools/contracts";
import {
  isProviderCheckPlaceholder,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import {
  explicitRemoteAccountId,
  isRemoteExecution,
  remoteInstanceHost,
  remoteUsageAccessAllowed,
  remoteUsageAccount,
  remoteUsageIdentity,
  remoteUsageReady,
} from "@t3tools/shared/remoteWorkspace";
import { usageWindowExpired } from "@t3tools/shared/usageLimits";
import { Atom, type AtomRegistry } from "effect/reactivity";

export { remoteUsageIdentity };

export const REMOTE_USAGE_FOCUS_REFRESH_STALE_MS = 5 * 60_000;
export const USAGE_FAILURE_RETRY_MS = 15_000;
export const USAGE_ECHO_GRACE_MS = 10_000;
const SNAPSHOT_HANDOFF_MS = 2_000;

export interface UsageEnvironment {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null;
  readonly connected: boolean;
  readonly settings: ServerSettings | undefined;
  readonly providers: readonly ServerProvider[];
  readonly readConfig?: () => Pick<UsageEnvironment, "providers" | "settings"> | null;
}

export interface UsageRefreshTarget {
  readonly cooldownKey: string;
  readonly binding?: {
    readonly key: string;
    readonly account: readonly (string | undefined)[];
  };
  readonly checkedAt?: string | undefined;
  readonly readVersion?: () => string | undefined;
  readonly failed?: boolean;
  readonly failureOrigin?: ServerProviderUsageFailure["origin"];
  readonly windows?: NonNullable<ServerProvider["usageLimits"]>["windows"] | undefined;
}

export type RemoteUsageFocusRefreshCandidate = UsageRefreshTarget & {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
};

type Intent = "focus" | "visit" | "manual" | "recovery";

type Request =
  | {
      readonly phase: "refreshing";
      readonly intent: Intent;
      readonly fresh: boolean;
      readonly done: Promise<unknown>;
    }
  | { readonly phase: "failed"; readonly retryAfter: number; readonly version?: string | undefined }
  | {
      readonly phase: "recovering";
      readonly retryAfter: number;
      readonly from: string | undefined;
      readonly binding: UsageRefreshTarget["binding"];
      readonly failedAt?: string | undefined;
    }
  | {
      readonly phase: "ready";
      readonly fresh: boolean;
      readonly at: number;
      readonly version: string | undefined;
      readonly handoff?: {
        readonly binding?: UsageRefreshTarget["binding"];
        readonly from: string | undefined;
        readonly until: number;
        readonly foreground: number;
      };
    };

export function focusRefreshCooldownKey(
  environmentId: EnvironmentId,
  provider: ServerProvider,
  settings: ServerSettings | undefined,
): string {
  const identity = remoteUsageIdentity(
    environmentId,
    provider,
    settings?.providerInstances[provider.instanceId],
  );
  const credential = provider.usageLimits?.credentialFingerprint;
  return credential ? JSON.stringify([identity, credential]) : identity;
}

function isRemoteUsageEntry(entry: ProviderInstanceConfig) {
  return (
    (entry.driver === "claudeAgent" ||
      entry.driver === "codex" ||
      entry.driver === "antigravity") &&
    isRemoteExecution(entry.config)
  );
}

export function isRemoteUsageProvider(
  provider: ServerProvider,
  settings: ServerSettings | undefined,
) {
  const entry = settings?.providerInstances[provider.instanceId];
  return entry?.driver === provider.driver && isRemoteUsageEntry(entry);
}

function pendingChecks(environment: UsageEnvironment, previous?: ReadonlySet<ProviderInstanceId>) {
  const initializing = new Set<ProviderInstanceId>();
  const providers = new Map(
    environment.providers.map((provider) => [provider.instanceId, provider]),
  );
  for (const [id, entry] of Object.entries(environment.settings?.providerInstances ?? {})) {
    const instanceId = ProviderInstanceId.make(id);
    if (previous && !previous.has(instanceId)) continue;
    if (!isRemoteUsageEntry(entry) || !enabledInProject(environment, instanceId)) continue;
    const provider = providers.get(instanceId);
    if (!provider || (provider.enabled && isAwaitingInitialRemoteCheck(provider)))
      initializing.add(instanceId);
  }
  return initializing;
}

export function enabledInProject(
  { settings, projectId }: Pick<UsageEnvironment, "settings" | "projectId">,
  instanceId: ProviderInstanceId,
) {
  return (
    !settings?.providerInstances[instanceId] ||
    resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId)
  );
}

export function isAwaitingInitialRemoteCheck(
  provider: Pick<
    ServerProvider,
    "status" | "version" | "usageLimits" | "auth" | "unavailableReason"
  > &
    Partial<Pick<ServerProvider, "installed">>,
): boolean {
  return (
    provider.status === "warning" &&
    !provider.installed &&
    provider.version === null &&
    provider.auth.status === "unknown" &&
    provider.unavailableReason == null
  );
}

function permitsRemoteUsage(
  provider: ServerProvider,
  settings: ServerSettings | undefined,
  projectId: ProjectId | null = null,
): boolean {
  const entry = settings?.providerInstances[provider.instanceId];
  return (
    entry !== undefined &&
    enabledInProject({ settings, projectId }, provider.instanceId) &&
    isRemoteUsageProvider(provider, settings) &&
    remoteUsageAccessAllowed(provider.driver, entry.usageAccess)
  );
}

export function canReadRemoteUsage(
  provider: ServerProvider,
  settings: ServerSettings | undefined,
  projectId: ProjectId | null = null,
) {
  return remoteUsageReady(provider) && permitsRemoteUsage(provider, settings, projectId);
}

/** A checking instance already has a row, but cannot enter the refresh queue yet. */
export function visibleRemoteUsageIds({ providers, settings, projectId }: UsageEnvironment) {
  return new Set(
    providers.flatMap((provider) =>
      provider.enabled &&
      (isProviderCheckPlaceholder(provider) || remoteUsageReady(provider)) &&
      permitsRemoteUsage(provider, settings, projectId)
        ? [provider.instanceId]
        : [],
    ),
  );
}

function canRequestRemoteUsage(
  provider: ServerProvider,
  environment: UsageEnvironment,
  manual: boolean,
) {
  const retryLogin =
    manual &&
    provider.enabled &&
    !provider.usageLimits?.needsUsageAccess &&
    provider.usageLimits?.unavailable?.remoteSignInRequired === true;
  return retryLogin
    ? permitsRemoteUsage(provider, environment.settings, environment.projectId)
    : canReadRemoteUsage(provider, environment.settings, environment.projectId);
}

export function threadSubscriptionProviders(environment: UsageEnvironment, manual = false) {
  const { settings } = environment;
  return environment.providers.filter((provider) => {
    if (isRemoteUsageProvider(provider, settings)) {
      return canRequestRemoteUsage(provider, environment, manual);
    }
    const entry = settings?.providerInstances[provider.instanceId];
    return (
      provider.usageLimits !== undefined &&
      entry?.usageAccess !== "denied" &&
      enabledInProject(environment, provider.instanceId) &&
      remoteUsageReady(provider)
    );
  });
}

function usageRevision(provider: ServerProvider) {
  const limits = provider.usageLimits;
  return limits?.unavailable?.failure?.checkedAt ?? limits?.checkedAt;
}

export function usageTarget(
  environment: UsageEnvironment,
  provider: ServerProvider,
): RemoteUsageFocusRefreshCandidate {
  const { environmentId, readConfig } = environment;
  const { instanceId } = provider;
  const cooldownKey = focusRefreshCooldownKey(environmentId, provider, environment.settings);
  const readVersion = () => {
    const snapshot = readConfig?.();
    const live = snapshot?.providers.find((entry) => entry.instanceId === instanceId);
    if (!live || focusRefreshCooldownKey(environmentId, live, snapshot?.settings) !== cooldownKey)
      return undefined;
    if (
      isRemoteUsageProvider(provider, environment.settings) &&
      !canReadRemoteUsage(live, snapshot?.settings, environment.projectId)
    )
      return undefined;
    return usageRevision(live);
  };
  return {
    environmentId,
    instanceId,
    cooldownKey,
    binding: {
      key: remoteUsageIdentity(
        environmentId,
        { ...provider, auth: { status: "unknown" } },
        environment.settings?.providerInstances[instanceId],
      ),
      account: [...remoteUsageAccount(provider.auth), provider.usageLimits?.credentialFingerprint],
    },
    ...(readConfig ? { readVersion } : {}),
    checkedAt: usageRevision(provider),
    windows: provider.usageLimits?.windows,
    ...(provider.usageLimits?.unavailable?.failure
      ? { failureOrigin: provider.usageLimits.unavailable.failure.origin }
      : {}),
    ...(provider.usageLimits?.unavailable?.reason === "probeFailed" ? { failed: true } : {}),
  };
}

export function createUsageLimitsRefreshPolicy(now: () => number) {
  const requests = new Map<string, Request>();
  const listeners = new Set<() => void>();
  const focusIntent = createUsageFocusIntent();
  let focused = false;
  let activation = 0;
  function snapshot() {
    const refreshing = new Set<string>();
    const recovering = new Set<string>();
    const failed = new Map<string, string | undefined>();
    let wakeAt = Infinity;
    for (const [key, state] of requests) {
      if (state.phase === "refreshing") {
        refreshing.add(key);
        if (state.intent === "recovery") recovering.add(key);
      }
      if (state.phase === "ready" && state.handoff) {
        refreshing.add(key);
        wakeAt = Math.min(wakeAt, state.handoff.until);
      }
      if (state.phase === "recovering") {
        recovering.add(key);
        wakeAt = Math.min(wakeAt, state.retryAfter);
      } else if (state.phase === "failed" && "version" in state) {
        failed.set(key, state.version);
      }
    }
    return { refreshing, recovering, failed, wakeAt };
  }
  let activity = snapshot();
  function notify() {
    activity = snapshot();
    for (const listener of listeners) listener();
  }
  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }
  function setFocused(next: boolean, resumed = false) {
    if (focused === next && !(resumed && next)) return;
    focused = next;
    if (focused) activation++;
    else {
      for (const [key, state] of requests) {
        if (state.phase === "recovering") {
          requests.set(key, { phase: "failed", retryAfter: state.retryAfter });
        }
      }
    }
    notify();
  }

  function shouldRefresh(target: UsageRefreshTarget, intent: Intent): boolean {
    const request = requests.get(target.cooldownKey);
    const time = now();
    if (request?.phase === "refreshing") return intent !== "visit" && !request.fresh;
    if (intent === "manual" || intent === "recovery") return true;
    if (request?.phase === "recovering") return false;
    if (request?.phase === "failed") return time >= request.retryAfter;
    const checkedAt = target.checkedAt === undefined ? Number.NaN : Date.parse(target.checkedAt);
    const expired = target.windows?.every((window) => usageWindowExpired(window, time)) === true;
    const recent = target.failed
      ? (expired || !!target.failureOrigin) && time - checkedAt < USAGE_FAILURE_RETRY_MS
      : !expired && time - checkedAt < REMOTE_USAGE_FOCUS_REFRESH_STALE_MS;
    if (recent && (intent === "focus" || "instanceId" in target)) return false;
    if (
      target.failed &&
      request?.phase === "ready" &&
      (request.version === undefined || checkedAt > Date.parse(request.version))
    )
      return true;
    if (request?.phase !== "ready" || time - request.at >= REMOTE_USAGE_FOCUS_REFRESH_STALE_MS)
      return true;
    if (intent === "focus") {
      // A real reset after the last success invalidates that cooldown. A stale echo does not.
      return (
        !request.fresh ||
        (expired &&
          target.windows?.some((window) => !usageWindowExpired(window, request.at)) === true)
      );
    }
    if (!request.fresh || !("instanceId" in target)) return false;
    const awaitingEcho =
      time - request.at < USAGE_ECHO_GRACE_MS &&
      (target.checkedAt === undefined ||
        request.version === target.checkedAt ||
        (request.version !== undefined && checkedAt <= Date.parse(request.version)));
    return !awaitingEcho && !recent;
  }

  async function run<Result>(
    target: UsageRefreshTarget,
    intent: Intent,
    refresh: () => Promise<Result>,
    succeeded: (result: Result) => boolean,
    probeFailure?: (result: Result) => boolean,
  ): Promise<Result | undefined> {
    const key = target.cooldownKey;
    const current = requests.get(key);
    if (current?.phase === "refreshing" && current.fresh && intent === "manual") {
      return (await current.done) as Result;
    }
    if (!shouldRefresh(target, intent)) return;
    const fresh = intent !== "visit" || "instanceId" in target;
    const done =
      current?.phase === "refreshing"
        ? current.done.then(
            () => refresh(),
            () => refresh(),
          )
        : Promise.resolve().then(refresh);
    const request = { phase: "refreshing" as const, intent, fresh, done };
    const startedIn = focused && intent === "focus" ? activation : 0;
    requests.set(key, request);
    notify();
    let success = false;
    let probeFailed = false;
    try {
      const result = await done;
      success = succeeded(result);
      probeFailed = !success && probeFailure?.(result) === true;
      return result;
    } finally {
      if (requests.get(key) === request) {
        const at = now();
        const version = target.readVersion?.() ?? target.checkedAt;
        const handoff = target.readVersion
          ? {
              from: target.checkedAt,
              until: at + SNAPSHOT_HANDOFF_MS,
              foreground: startedIn,
              binding: target.binding,
            }
          : undefined;
        const retryAfter = at + USAGE_FAILURE_RETRY_MS;
        if (success) {
          requests.set(key, {
            phase: "ready",
            fresh,
            at,
            version,
            ...(handoff ? { handoff } : {}),
          });
        } else if (probeFailed && startedIn && focused && activation === startedIn) {
          requests.set(key, {
            phase: "recovering",
            retryAfter,
            from: target.checkedAt,
            binding: target.binding,
            failedAt: version !== target.checkedAt ? version : undefined,
          });
        } else {
          // A transport failure has no provider echo. Keep its notice only for this revision.
          requests.set(key, {
            phase: "failed",
            retryAfter,
            ...(!probeFailed ? { version: target.checkedAt } : {}),
          });
        }
        for (const [id, state] of requests) {
          if (
            (state.phase === "failed" && state.retryAfter <= at) ||
            (state.phase === "ready" && state.at + REMOTE_USAGE_FOCUS_REFRESH_STALE_MS <= at)
          ) {
            requests.delete(id);
          }
        }
        notify();
      }
    }
  }
  function settle(environments: readonly UsageEnvironment[]) {
    const due: RemoteUsageFocusRefreshCandidate[] = [];
    if (!Number.isFinite(activity.wakeAt)) return due;
    const active = new Map<string, RemoteUsageFocusRefreshCandidate>();
    for (const environment of environments) {
      if (!environment.connected) continue;
      for (const provider of threadSubscriptionProviders(environment)) {
        const target = usageTarget(environment, provider);
        active.set(target.cooldownKey, target);
      }
    }
    const time = now();
    let changed = false;
    for (const [key, state] of requests) {
      const live = active.get(key);
      // A first Host reply can fill in a previously unknown profile or email. A changed
      // account, permission, host or configuration must never inherit the recovery.
      const before =
        state.phase === "recovering"
          ? state.binding
          : state.phase === "ready"
            ? state.handoff?.binding
            : undefined;
      if (!live && before) {
        const confirmed = Array.from(active.values()).find(
          ({ binding, failed, failureOrigin }) =>
            failed &&
            failureOrigin !== "authChanged" &&
            binding?.key === before.key &&
            before.account.every((part, index) => !part || part === binding.account[index]),
        );
        if (confirmed && !requests.has(confirmed.cooldownKey)) {
          requests.delete(key);
          requests.set(
            confirmed.cooldownKey,
            state.phase === "recovering" ? { ...state, binding: confirmed.binding } : state,
          );
          changed = true;
          continue;
        }
      }
      if (state.phase === "ready" && state.handoff) {
        const { handoff, ...ready } = state;
        const arrived = live?.checkedAt !== undefined && live.checkedAt !== handoff.from;
        if (live && !arrived && time < handoff.until) continue;
        // Older servers can acknowledge a failed read before the status reaches the client.
        if (
          arrived &&
          live.failed &&
          handoff.foreground &&
          focused &&
          handoff.foreground === activation
        ) {
          requests.set(key, {
            phase: "recovering",
            retryAfter: state.at + USAGE_FAILURE_RETRY_MS,
            from: handoff.from,
            binding: live.binding,
            failedAt: live.checkedAt,
          });
        } else {
          requests.set(key, ready);
        }
        changed = true;
      } else if (state.phase === "recovering") {
        // The RPC can settle while React is still rendering the retained good windows.
        const awaitingEcho = live && !live.failed && live.checkedAt === state.from;
        const sameFailure = live?.failed && (!state.failedAt || state.failedAt === live.checkedAt);
        const canRetry = live?.failureOrigin
          ? live.failureOrigin !== "authChanged"
          : !live?.windows?.some((window) => !usageWindowExpired(window, time));
        const waiting = focused && live && (awaitingEcho || (sameFailure && canRetry));
        if (waiting && time < state.retryAfter) {
          if (!state.failedAt && live.failed && live.checkedAt) {
            requests.set(key, { ...state, failedAt: live.checkedAt });
          }
          continue;
        }
        if (
          waiting &&
          live.failed &&
          (!live.readVersion || live.readVersion() === live.checkedAt)
        ) {
          due.push(live);
        }
        requests.set(key, { phase: "failed", retryAfter: state.retryAfter });
        changed = true;
      }
    }
    if (changed) notify();
    return due;
  }
  return {
    run,
    shouldRefresh,
    focusIntent,
    bindingSaved(input: SavedUsageBinding) {
      if (focusIntent.bindingSaved(input)) notify();
    },
    subscribe,
    activity: () => activity,
    nextWake: () => activity.wakeAt,
    settle,
    setFocused,
    foreground: () => (focused ? activation : 0),
    isRefreshing: (key: string | null) => key !== null && activity.refreshing.has(key),
  };
}

export type UsageLimitsRefreshPolicy = ReturnType<typeof createUsageLimitsRefreshPolicy>;

export const usageLimitsRefreshPolicyAtom = Atom.make(() =>
  createUsageLimitsRefreshPolicy(
    // oxlint-disable-next-line effecttsgo/global-date -- The registry owns a synchronous browser event policy.
    () => Date.now(),
  ),
).pipe(Atom.keepAlive);

export function selectStaleRemoteInstancesForFocusRefresh(input: {
  readonly environments: readonly UsageEnvironment[];
  readonly policy: UsageLimitsRefreshPolicy;
  readonly consume?: (environment: UsageEnvironment, provider: ServerProvider) => boolean;
}): RemoteUsageFocusRefreshCandidate[] {
  const targets: RemoteUsageFocusRefreshCandidate[] = [];
  for (const environment of input.environments) {
    if (!environment.connected) continue;
    for (const provider of environment.providers) {
      if (!canReadRemoteUsage(provider, environment.settings, environment.projectId)) continue;
      if (input.consume && !input.consume(environment, provider)) continue;
      const target = usageTarget(environment, provider);
      if (input.policy.shouldRefresh(target, "focus")) targets.push(target);
    }
  }
  return targets;
}

interface SavedUsageBinding {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly previous: ProviderInstanceConfig;
  readonly submitted: ProviderInstanceConfig;
  readonly confirmed: ProviderInstanceConfig;
  readonly previousConfigurationId: string | undefined;
}

function bindingAddress(instance: ProviderInstanceConfig) {
  const config = instance.config as { remoteDeviceId?: string } | undefined;
  return JSON.stringify([
    instance.driver,
    remoteInstanceHost(instance),
    explicitRemoteAccountId(instance),
    config?.remoteDeviceId?.trim() ?? "",
  ]);
}

/** A visible window grants one opportunity per instance, even if its connection arrives later. */
export function createUsageFocusIntent() {
  const consumed = new Set<string>();
  const saved = new Map<string, { address: string; previousId: string | undefined }>();
  let active = false;
  function bindingSaved(input: SavedUsageBinding) {
    const { previous, submitted, confirmed, previousConfigurationId } = input;
    const secret = (instance: ProviderInstanceConfig) =>
      (instance.config as { remotePairingToken?: unknown } | undefined)?.remotePairingToken;
    if (
      bindingAddress(previous) === bindingAddress(submitted) &&
      JSON.stringify(secret(previous)) === JSON.stringify(secret(submitted))
    )
      return false;
    const key = JSON.stringify([input.environmentId, input.instanceId]);
    if (!isRemoteUsageEntry(confirmed)) return saved.delete(key);
    saved.set(key, { address: bindingAddress(confirmed), previousId: previousConfigurationId });
    return true;
  }
  function consume(
    environments: readonly UsageEnvironment[],
    entering: boolean,
    policy: UsageLimitsRefreshPolicy,
  ) {
    if (entering) {
      active = true;
      consumed.clear();
    }
    if (!active) return [];
    return selectStaleRemoteInstancesForFocusRefresh({
      environments,
      policy,
      consume(environment, provider) {
        const key = JSON.stringify([environment.environmentId, provider.instanceId]);
        const pending = saved.get(key);
        if (pending) {
          const instance = environment.settings?.providerInstances[provider.instanceId];
          if (
            !instance ||
            bindingAddress(instance) !== pending.address ||
            (pending.previousId !== undefined &&
              (!provider.remoteConfigurationId ||
                provider.remoteConfigurationId === pending.previousId))
          )
            return false;
          saved.delete(key);
        } else if (consumed.has(key)) return false;
        // Mark even a cache hit as consumed. Aging, clock ticks and reconnects are not focus events.
        consumed.add(key);
        return true;
      },
    });
  }
  return { consume, bindingSaved };
}

export function usageRefreshSelectionKey(
  environmentId: EnvironmentId,
  providers: readonly ServerProvider[],
  settings: ServerSettings | undefined,
  instanceId: ProviderInstanceId | undefined,
  excluded: readonly ProviderInstanceId[] | undefined,
): string {
  const skip = new Set(excluded);
  const keys = providers
    .filter(
      (provider) =>
        (instanceId === undefined || instanceId === provider.instanceId) &&
        !skip.has(provider.instanceId) &&
        isRemoteUsageProvider(provider, settings),
    )
    .map((provider) => focusRefreshCooldownKey(environmentId, provider, settings))
    .sort();
  return JSON.stringify([[...skip].sort(), keys]);
}

interface ProviderRefreshCommand {
  readonly environmentId: EnvironmentId;
  readonly input: typeof WsServerRefreshProvidersRpc.payloadSchema.Type;
}

export function providerRefreshConcurrency(
  configValueAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<UsageEnvironment, "providers" | "settings"> | null>,
) {
  return {
    mode: "singleFlight" as const,
    key: ({ environmentId, input }: ProviderRefreshCommand) =>
      JSON.stringify([
        environmentId,
        input.instanceId,
        input.cwd,
        input.fresh ?? false,
        input.recoverFromFailedAt,
        input.refreshModels ?? false,
        input.modelCatalogOnly ?? false,
        input.limitsOnly ?? false,
        input.reloadSecrets ?? false,
      ]),
    partition: (
      { environmentId, input }: ProviderRefreshCommand,
      registry: AtomRegistry.AtomRegistry,
    ) => {
      const config = input.limitsOnly ? registry.get(configValueAtom(environmentId)) : null;
      return usageRefreshSelectionKey(
        environmentId,
        config?.providers ?? [],
        config?.settings,
        input.instanceId,
        input.excludeInstanceIds,
      );
    },
  };
}

type RefreshResponse =
  | {
      readonly _tag: "Success";
      readonly value:
        | { readonly failedUsageInstanceIds?: readonly ProviderInstanceId[] }
        | undefined;
    }
  | { readonly _tag: "Failure" };

export function usageRefreshSucceeded(result: RefreshResponse): boolean {
  return result._tag === "Success" && !result.value?.failedUsageInstanceIds?.length;
}

export interface UsageRefreshInput {
  readonly limitsOnly: true;
  readonly recoverFromFailedAt?: string;
  readonly instanceId?: ProviderInstanceId;
  readonly excludeInstanceIds?: readonly ProviderInstanceId[];
  readonly fresh: boolean;
}

export type DispatchUsageRefresh = (request: {
  readonly environmentId: EnvironmentId;
  readonly input: UsageRefreshInput;
}) => Promise<RefreshResponse>;

export function refreshRemoteUsage(
  policy: UsageLimitsRefreshPolicy,
  dispatch: DispatchUsageRefresh,
  target: RemoteUsageFocusRefreshCandidate,
  intent: Intent,
) {
  return policy.run(
    target,
    intent,
    () =>
      dispatch({
        environmentId: target.environmentId,
        input: {
          limitsOnly: true,
          instanceId: target.instanceId,
          fresh: true,
          ...(intent === "recovery" && target.failureOrigin === "host" && target.checkedAt
            ? { recoverFromFailedAt: target.checkedAt }
            : {}),
        },
      }),
    usageRefreshSucceeded,
    (result) =>
      result._tag === "Success" &&
      result.value?.failedUsageInstanceIds?.includes(target.instanceId) === true,
  );
}

export async function refreshThreadLimits(
  policy: UsageLimitsRefreshPolicy,
  dispatch: DispatchUsageRefresh,
  environment: UsageEnvironment,
  refreshHost?: () => Promise<void>,
) {
  if (!environment.connected) return;
  await Promise.all([
    refreshHost?.(),
    ...threadSubscriptionProviders(environment, true).map((provider) =>
      refreshRemoteUsage(policy, dispatch, usageTarget(environment, provider), "manual"),
    ),
  ]);
}

export async function refreshLimitsVisit(
  policy: UsageLimitsRefreshPolicy,
  dispatch: DispatchUsageRefresh,
  environment: UsageEnvironment,
  automatic: boolean,
  delayed?: ReadonlySet<ProviderInstanceId>,
): Promise<boolean | undefined> {
  if (!environment.connected || !environment.settings) return false;
  const { environmentId, settings } = environment;
  const intent = automatic ? "visit" : "manual";
  const remote = environment.providers.filter((provider) =>
    isRemoteUsageProvider(provider, settings),
  );
  // Settings can precede provider snapshots. The unscoped call must never pick up a missing remote.
  const excludeInstanceIds = Object.entries(settings.providerInstances)
    .filter(([, entry]) => isRemoteUsageEntry(entry))
    .map(([id]) => ProviderInstanceId.make(id))
    .sort();
  const requests = remote
    .filter(
      (provider) =>
        (!delayed || delayed.has(provider.instanceId)) &&
        canRequestRemoteUsage(provider, environment, !automatic),
    )
    .map((provider) =>
      refreshRemoteUsage(policy, dispatch, usageTarget(environment, provider), intent),
    );
  // The unscoped call also refreshes stand-alone limit sources, even when every driver is remote.
  if (!delayed)
    requests.push(
      policy.run(
        { cooldownKey: JSON.stringify(["sources", environmentId, excludeInstanceIds]) },
        intent,
        () =>
          dispatch({
            environmentId,
            input: {
              limitsOnly: true,
              fresh: !automatic,
              ...(excludeInstanceIds.length ? { excludeInstanceIds } : {}),
            },
          }),
        usageRefreshSucceeded,
      ),
    );
  const results = await Promise.all(requests);
  if (results.every((result) => result === undefined)) return undefined;
  return results.every((result) => result === undefined || usageRefreshSucceeded(result));
}

/** A visit can wait for a provider's first status, but later reconnects must not rearm it. */
export function createUsageLimitsVisit() {
  interface Attempt {
    readonly waiting: ReadonlySet<ProviderInstanceId>;
    readonly done: Promise<boolean | undefined>;
    failed: boolean;
  }
  const attempts = new Map<EnvironmentId, Attempt>();
  return function refresh(
    policy: UsageLimitsRefreshPolicy,
    dispatch: DispatchUsageRefresh,
    environment: UsageEnvironment,
    automatic: boolean,
    retryFailed: boolean,
  ) {
    const id = environment.environmentId;
    const previous = attempts.get(id);
    const delayed = automatic && !(retryFailed && previous?.failed) ? previous?.waiting : undefined;
    if (delayed?.size === 0) return;
    const waiting = pendingChecks(environment, delayed);
    if (delayed && delayed.size === waiting.size) return;

    const request = refreshLimitsVisit(policy, dispatch, environment, automatic, delayed);
    const done =
      delayed && previous
        ? Promise.all([previous.done, request]).then(([first, second]) =>
            first === false ? false : (second ?? first),
          )
        : request;
    const attempt = { waiting, done, failed: previous?.failed ?? false };
    attempts.set(id, attempt);
    return done.then((ok) => {
      if (attempts.get(id) === attempt && ok !== undefined) attempt.failed = !ok;
    });
  };
}
