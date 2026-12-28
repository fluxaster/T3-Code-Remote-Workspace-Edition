import {
  EnvironmentId,
  type ProjectId,
  resolveProviderRemoteExecutionMode,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type ServerSettings,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  hubRoutes,
  instanceHubs,
  sortUsageWindows,
  planUsageWindows,
  providerLimitsFromReport,
  remainingPercent,
  windowLimitsModel,
  usageLimitsAt,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import {
  enabledInProject,
  isRemoteUsageProvider,
  type UsageLimitsRefreshPolicy,
} from "./usageLimitsRefreshPolicy.ts";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { msg, type M } from "gt-i18n";

export function usageReadStatus(
  limits: ServerProviderUsageLimits | null | undefined,
  activity: ReturnType<UsageLimitsRefreshPolicy["activity"]>,
  key: string,
) {
  if (limits?.needsUsageAccess || limits?.unavailable?.reason === "unsupported") return null;
  if (activity.recovering.has(key)) return "retrying";
  if (activity.refreshing.has(key)) return "refreshing";
  const failed =
    limits?.unavailable?.reason === "probeFailed" ||
    (activity.failed.has(key) && activity.failed.get(key) === limits?.checkedAt);
  return failed ? (limits?.windows.length ? "stale" : "unavailable") : null;
}

export function usageReadLabel(status: ReturnType<typeof usageReadStatus>, resolve: M) {
  switch (status) {
    case "retrying":
      return resolve(msg("Retrying…"));
    case "refreshing":
      return resolve(msg("Refreshing…"));
    case "stale":
      return resolve(msg("Data not updated"));
    case "unavailable":
      return resolve(msg("Unavailable"));
    case null:
      return null;
  }
}

export function usageWindowLabel(
  kind: ServerProviderUsageWindow["kind"],
  window: {
    readonly id: string;
    readonly label: string;
    readonly windowDurationMins?: number | undefined;
  } | null,
  resolve: M,
) {
  if (
    kind === "session" &&
    (!window ||
      window.id === "five_hour" ||
      (window.label === "Session" &&
        (!window.windowDurationMins || window.windowDurationMins === 300)))
  ) {
    return resolve(msg("Session (5h)"));
  }
  if (
    kind === "weekly" &&
    (!window ||
      window.id === "seven_day" ||
      (window.label === "Weekly" &&
        (!window.windowDurationMins || window.windowDurationMins === 10_080)))
  ) {
    return resolve(msg("Weekly (7d)"));
  }
  return window?.label ?? "";
}

export type ThreadDetailsLimits =
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] };

// collectLimitAccounts keys its input by environment; the card reads one, so any id serves.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  const report = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
  // The report can select a fresher instance of this same login.
  const fallbackOwn = provider.usageLimits && usageLimitsAt(provider.usageLimits, now);
  const fallbackWindows = fallbackOwn
    ? sortUsageWindows(provider.driver, fallbackOwn.windows)
    : undefined;
  const own =
    (report && providerLimitsFromReport(report, provider, providers, sources)) ??
    (fallbackOwn && fallbackWindows !== fallbackOwn.windows
      ? { ...fallbackOwn, windows: fallbackWindows! }
      : fallbackOwn);
  if (!own) return null;
  const hubs = instanceHubs(provider, sources);
  if (limitsNotice(own) === null || hubs.length === 0) return { kind: "instance", limits: own };
  // An instance sent to a hub reads no limits of its own; its hub pools the accounts it spends.
  return hubPool(provider.driver, model, providers, hubs, now) ?? { kind: "instance", limits: own };
}

export function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  if (providerInstanceId === null) return [];
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountLabel: account.label,
                window,
              }))
            : [],
        )
      : [],
  );
}

export function nextPoolReset(window: LimitPoolWindow, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return pools.length > 0 ? { kind: "pool", windows: pools.flatMap(displayLimitWindows) } : null;
}

export function poolSources(window: Pick<LimitPoolWindow, "members">) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}

export interface ThreadDetailsProviderLimitsEntry {
  readonly provider: ServerProvider;
  readonly isActive: boolean;
  readonly resolved: ThreadDetailsLimits | null;
  readonly quotas: ReturnType<typeof resolveThreadHttpQuotas>;
}

/**
 * Lists usage limits for the active provider first, followed by other enabled providers
 * with windows, actionable unavailable states, or HTTP quotas (deduplicated by `instanceId`).
 */
export function resolveAllThreadDetailsProviderLimits(
  activeProviderInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  pending?: ReadonlySet<ProviderInstanceId>,
): ReadonlyArray<ThreadDetailsProviderLimitsEntry> {
  const seen = new Set<ProviderInstanceId>();
  const entries: ThreadDetailsProviderLimitsEntry[] = [];

  if (activeProviderInstanceId !== null) {
    const activeProvider = providers.find((entry) => entry.instanceId === activeProviderInstanceId);
    if (activeProvider) {
      seen.add(activeProvider.instanceId);
      const resolved = resolveThreadDetailsLimits(
        activeProvider.instanceId,
        model,
        providers,
        sources,
        now,
      );
      const quotas = resolveThreadHttpQuotas(activeProvider.instanceId, sources);
      if (resolved !== null || quotas.length > 0 || pending?.has(activeProvider.instanceId)) {
        entries.push({ provider: activeProvider, isActive: true, resolved, quotas });
      }
    }
  }

  for (const candidate of providers) {
    if (seen.has(candidate.instanceId) || !candidate.enabled) continue;
    seen.add(candidate.instanceId);

    const hasOwnLimits =
      candidate.usageLimits !== undefined &&
      (candidate.usageLimits.windows.length > 0 ||
        candidate.usageLimits.unavailable !== undefined ||
        candidate.usageLimits.needsUsageAccess === true);
    const resolved = hasOwnLimits
      ? resolveThreadDetailsLimits(candidate.instanceId, null, providers, sources, now)
      : null;
    const quotas = resolveThreadHttpQuotas(candidate.instanceId, sources);
    if (resolved === null && quotas.length === 0 && !pending?.has(candidate.instanceId)) continue;

    // Omit secondary providers whose only status is a static "unsupported" placeholder.
    if (
      quotas.length === 0 &&
      resolved?.kind === "instance" &&
      resolved.limits.windows.length === 0 &&
      !resolved.limits.needsUsageAccess &&
      resolved.limits.unavailable?.reason === "unsupported" &&
      !resolved.limits.unavailable.remoteSignInRequired
    ) {
      continue;
    }

    entries.push({ provider: candidate, isActive: false, resolved, quotas });
  }

  return entries;
}

export function shouldFetchRemoteHostQuota(input: {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly environmentProviderInstances:
    | Readonly<Record<string, { readonly config?: unknown } | undefined>>
    | null
    | undefined;
  readonly provider: Pick<ServerProvider, "version" | "auth"> | undefined;
}): boolean {
  const activeInstanceConfig =
    input.providerInstanceId && input.environmentProviderInstances
      ? (input.environmentProviderInstances[input.providerInstanceId]?.config as
          | { remoteExecutionMode?: string; remoteWorkspaceUrl?: string }
          | undefined)
      : undefined;
  return resolveProviderRemoteExecutionMode(activeInstanceConfig) === "remote";
}

const drivers = ["claudeAgent", "codex", "antigravity"] as const;
type Driver = (typeof drivers)[number];

type LimitWindowSummary = {
  readonly id: string;
  readonly label: string;
  readonly windowDurationMins: number | undefined;
  readonly remaining: number;
  readonly resetsAt?: string | undefined;
};

export interface ProviderLimitSummary {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly driver: Driver;
  readonly provider: ServerProvider;
  readonly execution: "local" | "remote";
  readonly active: boolean;
  readonly session: LimitWindowSummary | null;
  readonly weekly: LimitWindowSummary | null;
  readonly other: readonly LimitWindowSummary[];
  readonly limits: ServerProviderUsageLimits | null;
  readonly state: "ready" | "expired" | "access" | "missing" | "failed";
}

type SummaryWindow = ServerProviderUsageWindow | LimitPoolWindow;

function appliesToModel(window: SummaryWindow, provider: ServerProvider, model: string | null) {
  if (model === null) return true;
  const source = "members" in window ? window.members[0]?.window : window;
  return windowLimitsModel(source ?? window, model, provider);
}

export function collapsedLimitSummary<
  T extends { reading: { window: SummaryWindow; left: number } },
>(limits: readonly T[], provider: ServerProvider, model: string | null) {
  const applicable = limits.filter(({ reading }) =>
    appliesToModel(reading.window, provider, model),
  );
  const weeks = applicable.filter(({ reading }) => reading.window.kind === "weekly");
  const weekly = model
    ? weeks.sort((left, right) => left.reading.left - right.reading.left)[0]
    : (weeks.find(({ reading }) => windowLimitsModel(reading.window, null)) ?? weeks[0]);
  const summary = weekly ? [weekly] : applicable.length > 3 ? applicable.slice(0, 2) : applicable;
  return { weekly, summary, overflow: (weekly ? weeks : applicable).length - summary.length };
}

function summarizeWindows(
  provider: ServerProvider,
  resolved: ThreadDetailsLimits | null,
  model: string | null,
  now: number,
) {
  const limits = resolved?.kind === "instance" ? resolved.limits : null;
  const windows =
    resolved?.kind === "pool"
      ? resolved.windows
      : planUsageWindows(provider.driver, limits?.windows ?? []);
  const rows: Array<LimitWindowSummary & { kind: ServerProviderUsageWindow["kind"] }> = [];
  for (const window of windows) {
    const source = "members" in window ? window.members[0]?.window : window;
    if (!appliesToModel(window, provider, model)) continue;
    const duration = source?.windowDurationMins;
    const kind =
      duration === 300
        ? "session"
        : duration === 10_080
          ? "weekly"
          : window.id === "five_hour"
            ? "session"
            : window.id === "seven_day"
              ? "weekly"
              : window.kind;
    rows.push({
      kind,
      windowDurationMins: duration,
      id: window.id,
      label: window.label,
      resetsAt:
        "members" in window ? nextPoolReset(window, now)?.member.window.resetsAt : window.resetsAt,
      remaining:
        "members" in window ? Math.round(window.remainingPercent) : remainingPercent(window),
    });
  }
  function select(kind: "weekly" | "session") {
    const matching = rows.filter((window) => window.kind === kind);
    if (!matching.length) return null;
    if (!model) return matching.find((window) => windowLimitsModel(window, null)) ?? matching[0]!;
    return matching.reduce((a, b) => (a.remaining <= b.remaining ? a : b));
  }
  const session = select("session");
  const weekly = select("weekly");
  const other = rows.filter((row) => row !== session && row !== weekly);
  const state: ProviderLimitSummary["state"] = limits?.needsUsageAccess
    ? "access"
    : limits?.unavailable?.reason === "probeFailed"
      ? "failed"
      : rows.length
        ? "ready"
        : limits?.unavailable?.reason === "resetPending"
          ? "expired"
          : "missing";
  return { session, weekly, other, limits, state };
}

export function resolveProviderLimitSummaries(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly settings: ServerSettings | undefined;
  readonly activeInstance: ProviderInstanceId | null;
  readonly model: string | null;
  readonly now: number;
}): readonly ProviderLimitSummary[] {
  const seen = new Set<ProviderInstanceId>();
  const entries: ProviderLimitSummary[] = [];
  for (const provider of input.providers) {
    const { instanceId } = provider;
    const driver = drivers.find((name) => name === provider.driver);
    if (!driver || !provider.enabled || seen.has(instanceId)) continue;
    const instance = input.settings?.providerInstances[instanceId];
    if (!enabledInProject(input, instanceId)) continue;
    seen.add(instanceId);
    const active = instanceId === input.activeInstance;
    const model = active ? input.model : null;
    const resolved = resolveThreadDetailsLimits(
      instanceId,
      model,
      input.providers,
      input.sources,
      input.now,
    );
    const denied = instance?.usageAccess === "denied" || provider.usageLimits?.needsUsageAccess;
    const summary = summarizeWindows(provider, denied ? null : resolved, model, input.now);
    entries.push({
      environmentId: input.environmentId,
      instanceId,
      driver,
      provider,
      active,
      execution: isRemoteUsageProvider(provider, input.settings) ? "remote" : "local",
      ...summary,
      state: denied ? "access" : summary.state,
    });
  }
  return entries.sort(
    (left, right) =>
      Number(right.active) - Number(left.active) ||
      drivers.indexOf(left.driver) - drivers.indexOf(right.driver),
  );
}

export function usageRingSegments(summaries: readonly ProviderLimitSummary[]) {
  const byDriver = new Map<Driver, ProviderLimitSummary>();
  for (const entry of summaries) {
    const previous = byDriver.get(entry.driver);
    if (
      !previous ||
      entry.active ||
      (!previous.active &&
        !previous.session &&
        !previous.weekly &&
        previous.other.length === 0 &&
        (entry.session || entry.weekly || entry.other.length > 0))
    ) {
      byDriver.set(entry.driver, entry);
    }
  }
  return Array.from(byDriver.values(), ({ driver, session, weekly, other }) => {
    const windows = [session, weekly].filter((window) => window !== null);
    const remaining = windows.length
      ? Math.min(...windows.map((window) => window.remaining))
      : (other[0]?.remaining ?? null);
    return { driver, remaining };
  });
}
