import type {
  ProviderUsageLimitsUpdate,
  ServerProvider,
  ServerProviderUsageFailure,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { planUsageWindows, usageLimitsAt, usageWindowExpired } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

export function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
}

/** A queued retry loses its eligibility as soon as another read replaces the failed snapshot. */
export function matchesUsageFailure(
  limits: ServerProviderUsageLimits | undefined,
  failedAt: string,
) {
  return (
    limits?.unavailable?.reason === "probeFailed" &&
    limits.unavailable.failure?.origin === "host" &&
    limits.unavailable.failure.checkedAt === failedAt &&
    !limits.needsUsageAccess
  );
}

function sortWindows(
  windows: Iterable<ServerProviderUsageWindow>,
): ReadonlyArray<ServerProviderUsageWindow> {
  return [...windows].toSorted(
    (left, right) =>
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id),
  );
}

export function makeUsageLimits(input: {
  readonly checkedAt: string;
  readonly windows: Iterable<ServerProviderUsageWindow>;
}): ServerProviderUsageLimits {
  return { checkedAt: input.checkedAt, windows: sortWindows(input.windows) };
}

export function makeUnavailableUsageLimits(input: {
  readonly checkedAt: string;
  readonly reason: NonNullable<ServerProviderUsageLimits["unavailable"]>["reason"];
  readonly failureOrigin?: ServerProviderUsageFailure["origin"];
  readonly message?: string;
}): ServerProviderUsageLimits {
  return {
    checkedAt: input.checkedAt,
    windows: [],
    unavailable: {
      reason: input.reason,
      ...(input.failureOrigin
        ? { failure: { origin: input.failureOrigin, checkedAt: input.checkedAt } }
        : {}),
      ...(input.message ? { message: input.message } : {}),
    },
  };
}

// A token tick advances the display timestamp for the whole snapshot. Keep
// the actual probe and window times server-side, including across metadata refreshes.
const probes = new WeakMap<
  ServerProviderUsageLimits["windows"],
  ServerProviderUsageLimits | null
>();
const updateTimes = new WeakMap<ServerProviderUsageWindow, string>();
// Retained bars can be identical to the next stream ticks. Count confirmations, not deltas.
const pendingWindows = new WeakMap<ServerProviderUsageLimits, ReadonlySet<string>>();
// A usage or health check can omit the workspace id. Its windows are fresh, but
// the retained id still dates from the last probe that supplied it.
const retainedWorkspaceTime = new WeakMap<ServerProviderUsageLimits["windows"], string>();
// A fallback credential can report its own limits after a workspace confirmed no budgets.
export const workspaceUsage = new WeakMap<ServerProviderUsageLimits, ServerProviderUsageLimits>();

export type UsageReport = ServerProvider & { readonly partial?: boolean };

function probeOf(limits: ServerProviderUsageLimits) {
  const original = probes.get(limits.windows);
  return original === undefined ? limits : original;
}

// A probe can confirm a streamed refill without changing any displayed field.
export function usageProbeTime(provider: ServerProvider, field: "usage" | "workspace" = "usage") {
  const limits = provider.usageLimits;
  if (!limits) return;
  const probe = probeOf(limits);
  if (!probe) return;
  return field === "workspace"
    ? (retainedWorkspaceTime.get(probe.windows) ?? probe.checkedAt)
    : probe.checkedAt;
}

export function usageReports(provider: ServerProvider): UsageReport[] {
  const limits = provider.usageLimits;
  if (!limits) return [provider];
  const probe = probes.get(limits.windows);
  if (probe === undefined) return [provider];
  const reports: UsageReport[] = probe ? [{ ...provider, usageLimits: probe }] : [];
  for (const [checkedAt, windows] of Map.groupBy(
    planUsageWindows(provider.driver, limits.windows),
    (w) => updateTimes.get(w),
  )) {
    if (checkedAt && (!probe || checkedAt > probe.checkedAt))
      reports.push({ ...provider, partial: true, usageLimits: { checkedAt, windows } });
  }
  return reports;
}

export const codexCoreWindows = ["primary", "secondary"] as const;
const claudeCoreWindows = ["five_hour", "seven_day"] as const;

export type StreamUsageUpdate = ProviderUsageLimitsUpdate & {
  readonly confirmations?: ReadonlyArray<ServerProviderUsageWindow>;
};

export function applyUsageLimitsUpdate(input: {
  readonly previous: ServerProviderUsageLimits | undefined;
  readonly update: StreamUsageUpdate;
  readonly checkedAt: string;
}): ServerProviderUsageLimits | undefined {
  const { previous, update } = input;
  if (previous?.unavailable?.reason === "unsupported") return previous;
  const now = Date.parse(input.checkedAt);
  const current = previous && usageLimitsAt(previous, now);
  if (update.windows.length === 0) return current;
  const probe = previous ? probeOf(previous) : null;
  const merged = new Map(current?.windows.map((window) => [window.id, window] as const));
  const core =
    update.windows.some(
      ({ id }) => id === "individual" || codexCoreWindows.some((key) => key === id),
    ) || codexCoreWindows.some((key) => merged.has(key))
      ? codexCoreWindows
      : claudeCoreWindows;
  const pending =
    previous?.unavailable?.reason === "probeFailed"
      ? new Set<string>(pendingWindows.get(previous) ?? core)
      : undefined;
  // Codex repeats unchanged limits on token ticks; avoid allocating snapshots for no-ops.
  let changed = false;
  // A cached window can confirm availability or fill a gap, never refresh an existing value.
  for (const window of update.confirmations ?? []) {
    if (usageWindowExpired(window, now)) continue;
    if (pending?.delete(window.id)) changed = true;
    if (!merged.has(window.id)) {
      merged.set(window.id, window);
      changed = true;
    }
  }
  for (const window of update.windows) {
    if (usageWindowExpired(window, now)) continue;
    const existing = merged.get(window.id);
    const next: ServerProviderUsageWindow = {
      ...window,
      usedPercent: clampPercent(window.usedPercent),
      ...(window.resetsAt === undefined && existing?.resetsAt !== undefined
        ? { resetsAt: existing.resetsAt }
        : {}),
      ...(window.windowDurationMins === undefined && existing?.windowDurationMins !== undefined
        ? { windowDurationMins: existing.windowDurationMins }
        : {}),
    };
    if (existing && codexCoreWindows.some((id) => id === window.id)) {
      const lastRead = updateTimes.get(existing) ?? probe?.checkedAt;
      if (lastRead && now < Date.parse(lastRead)) continue;
      if (existing.resetsAt && next.resetsAt && next.resetsAt < existing.resetsAt) continue;
      // A lagging counter can still advance below the probe's value in the same period,
      // and an exhausted probe window without a reset timestamp must not revert until a new period.
      const samePeriod = existing.resetsAt !== undefined && next.resetsAt === existing.resetsAt;
      const unresetExhaustedProbe =
        existing.usedPercent >= 100 &&
        (existing.resetsAt === undefined ||
          next.resetsAt === undefined ||
          next.resetsAt === existing.resetsAt);
      if (
        probe?.windows.includes(existing) &&
        next.usedPercent < existing.usedPercent &&
        (samePeriod || unresetExhaustedProbe)
      ) {
        if (pending?.delete(window.id)) changed = true;
        continue;
      }
    }
    if (pending?.delete(window.id)) changed = true;
    if (existing === undefined || !usageWindowEquals(existing, next)) {
      updateTimes.set(next, input.checkedAt);
      merged.set(window.id, next);
      changed = true;
    }
  }
  if (!changed) return current;
  const hasCorePlanWindows = core.every((id) => merged.has(id));
  const unavailable =
    current === undefined
      ? hasCorePlanWindows
        ? undefined
        : { reason: "probeFailed" as const }
      : (current.unavailable?.reason === "resetPending" ||
            current.unavailable?.reason === "probeFailed") &&
          hasCorePlanWindows &&
          !pending?.size
        ? undefined
        : current.unavailable;
  const limits = makeUsageLimits({ checkedAt: input.checkedAt, windows: merged.values() });
  probes.set(limits.windows, probe);
  const result = {
    ...limits,
    ...(previous?.resetCredits !== undefined ? { resetCredits: previous.resetCredits } : {}),
    ...(previous?.zeroSpendCap ? { zeroSpendCap: true } : {}),
    ...(unavailable !== undefined ? { unavailable } : {}),
  };
  if (unavailable?.reason === "probeFailed") {
    pendingWindows.set(result, pending ?? new Set(core.filter((id) => !merged.has(id))));
  }
  return result;
}

function usageWindowEquals(a: ServerProviderUsageWindow, b: ServerProviderUsageWindow): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.label === b.label &&
    a.usedPercent === b.usedPercent &&
    (a.modelIds === b.modelIds ||
      (a.modelIds !== undefined &&
        b.modelIds !== undefined &&
        a.modelIds.length === b.modelIds.length &&
        a.modelIds.every((id, index) => id === b.modelIds?.[index]))) &&
    (a.providerIds === b.providerIds ||
      (a.providerIds !== undefined &&
        b.providerIds !== undefined &&
        a.providerIds.length === b.providerIds.length &&
        a.providerIds.every((id, index) => id === b.providerIds?.[index]))) &&
    a.resetsAt === b.resetsAt &&
    a.windowDurationMins === b.windowDurationMins
  );
}

export function resolveUsageLimitsAfterProbe(input: {
  readonly published: ServerProviderUsageLimits | undefined;
  readonly probed: ServerProviderUsageLimits | undefined;
  readonly retainedWorkspace?: ServerProvider | undefined;
  readonly now?: number;
}): ServerProviderUsageLimits | undefined {
  const { published, retainedWorkspace } = input;
  const now = input.now ?? Date.parse(input.probed?.checkedAt ?? input.published?.checkedAt ?? "");
  const probed = input.probed && usageLimitsAt(input.probed, now);
  if (probed?.unavailable?.failure?.origin === "authChanged") return probed;
  if (probed && retainedWorkspace?.auth.workspaceId) {
    retainedWorkspaceTime.set(
      probed.windows,
      usageProbeTime(retainedWorkspace, "workspace") ?? retainedWorkspace.checkedAt,
    );
  }
  if (!published || published.needsUsageAccess || published.unavailable?.reason === "unsupported")
    return probed;
  if (
    probed?.unavailable?.reason === "resetPending" ||
    probed?.unavailable?.reason === "probeFailed"
  ) {
    if (
      published.credentialFingerprint &&
      probed.credentialFingerprint &&
      published.credentialFingerprint !== probed.credentialFingerprint
    )
      return probed;
    const valid = usageLimitsAt(published, now);
    if (valid.windows.length === 0) return probed;
    if (valid.windows === published.windows && published.checkedAt > probed.checkedAt) return valid;
    const merged = new Map(valid.windows.map((window) => [window.id, window]));
    for (const window of probed.windows) merged.set(window.id, window);
    const windows = probed.windows.length > 0 ? sortWindows(merged.values()) : valid.windows;
    return { ...valid, windows, unavailable: probed.unavailable };
  }
  const previous = probes.get(published.windows);
  if (
    probed &&
    !probed.unavailable &&
    !probed.needsUsageAccess &&
    Date.parse(published.checkedAt) > Date.parse(probed.checkedAt)
  ) {
    // A tick during a probe only supersedes the windows it updated.
    if (
      previous !== undefined &&
      (!previous || previous.unavailable || previous.checkedAt < probed.checkedAt)
    ) {
      const merged = new Map(probed.windows.map((window) => [window.id, window]));
      for (const window of usageLimitsAt(published, now).windows) {
        if ((updateTimes.get(window) ?? "") > probed.checkedAt) merged.set(window.id, window);
      }
      const windows = sortWindows(merged.values());
      probes.set(windows, probed);
      return { ...probed, checkedAt: published.checkedAt, windows };
    }
    return usageLimitsAt(
      { ...probed, checkedAt: published.checkedAt, windows: published.windows },
      now,
    );
  }
  return probed;
}

/** What a provider reports when its limits need the user's usage access first. */
const needsUsageAccessLimits: Effect.Effect<ServerProviderUsageLimits> = Effect.map(
  DateTime.now,
  (now) => ({ checkedAt: DateTime.formatIso(now), windows: [], needsUsageAccess: true }),
);

/** Runs a limits read that opens the provider's own sign-in files only once the user allows usage access. */
export const withUsageAccess = <E, R>(
  usageAccess: Effect.Effect<boolean>,
  read: Effect.Effect<ServerProviderUsageLimits, E, R>,
): Effect.Effect<ServerProviderUsageLimits, E, R> =>
  Effect.flatMap(usageAccess, (allowed) => (allowed ? read : needsUsageAccessLimits));
