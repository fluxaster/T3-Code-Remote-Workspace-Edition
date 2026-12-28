import { MISSING_USAGE_VALUE } from "~/lib/contextWindow";
import { ProviderDriverKind } from "@t3tools/contracts";
import {
  resolveProviderLimitSummaries,
  usageReadLabel,
  usageReadStatus,
  usageWindowLabel,
  usageRingSegments,
  type ProviderLimitSummary,
} from "@t3tools/client-runtime/state/provider-limit-summary";
import {
  focusRefreshCooldownKey,
  refreshLimitsVisit,
} from "@t3tools/client-runtime/state/usage-limits-refresh-policy";
import { usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, RefreshCwIcon } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { usageLimitsClock } from "@t3tools/client-runtime/clock";
import { useUsageLimitsNow } from "~/hooks/useNowMinute";
import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { useThreadRouteRef } from "~/hooks/useThreadRouteTarget";
import { useQuietThreadShellSelector } from "~/state/entities";
import { useUsageLimitsRefreshPolicy } from "~/state/usageLimitsRefreshPolicy";
import { providerClients } from "../settings/providerDriverMeta";
import { providerTextColor } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { LimitResetTime } from "../usage/LimitResetTime";

function LimitRing({
  entries,
  showUsed,
}: {
  readonly entries: readonly ProviderLimitSummary[];
  readonly showUsed: boolean;
}) {
  const segments = usageRingSegments(entries);
  const radius = 7.5;
  const circumference = 2 * Math.PI * radius;
  const arc = circumference / (segments.length || 1);
  return (
    <svg
      viewBox="0 0 20 20"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      className="size-5 -rotate-90"
    >
      {!segments.length ? <circle cx="10" cy="10" r={radius} opacity=".32" /> : null}
      {segments.map(({ driver, remaining }, index) => {
        const length = segments.length === 1 ? arc : arc - circumference * 0.06;
        const fraction =
          remaining === null ? 0 : usageLimitDisplayPercent(remaining, showUsed) / 100;
        return (
          <g key={driver} transform={`rotate(${(index * 360) / segments.length} 10 10)`}>
            <circle
              cx="10"
              cy="10"
              r={radius}
              strokeDasharray={`${length} ${circumference}`}
              opacity=".24"
            />
            {fraction > 0 ? (
              <circle
                cx="10"
                cy="10"
                r={radius}
                stroke="currentColor"
                {...(remaining !== null && remaining <= 10
                  ? { className: "text-error-foreground" }
                  : providerTextColor(ProviderDriverKind.make(driver)))}
                strokeDasharray={`${length * fraction} ${circumference}`}
              />
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

function limitAccountName({ provider, driver }: ProviderLimitSummary) {
  return provider.displayName?.trim() || providerClients.get(provider.driver)?.label || driver;
}

function LimitAccount({
  entry,
  now,
  status,
  showUsed,
  environment,
  disambiguate,
}: {
  readonly disambiguate: boolean;
  readonly entry: ProviderLimitSummary;
  readonly now: number;
  readonly status: ReturnType<typeof usageReadStatus>;
  readonly showUsed: boolean;
  readonly environment: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const { session, weekly, other } = entry;
  const name = limitAccountName(entry);
  const title = disambiguate ? `${name} · ${entry.instanceId}` : name;
  const location =
    entry.execution === "remote" ? gt({ context: "machine location" })`Remote` : gt`Local`;
  const label = usageReadLabel(status, m);
  const progress = status === "retrying" || status === "refreshing" ? label : null;
  const notice =
    entry.state === "access"
      ? gt`Allow usage access to show this agent's limits.`
      : entry.state === "expired"
        ? gt`Expired`
        : (label ?? (entry.limits ? limitsNotice(entry.limits, m) : null));
  const line = (label: string, window: ProviderLimitSummary["session"]) => {
    const percent = window ? usageLimitDisplayPercent(window.remaining, showUsed) : null;
    return (
      <div key={window?.id ?? label} className="min-w-0">
        <div className="flex items-baseline justify-between gap-3">
          <span className="min-w-0 truncate text-muted-foreground">{label}</span>
          <span className={window && window.remaining <= 10 ? "text-error-foreground" : undefined}>
            {percent === null
              ? entry.state === "ready"
                ? gt`Not reported`
                : MISSING_USAGE_VALUE
              : `${percent}%`}
          </span>
        </div>
        <LimitResetTime resetsAt={window?.resetsAt} now={now} />
      </div>
    );
  };
  return (
    <section className="grid min-w-0 grid-cols-1 gap-1 border-t border-border/60 py-2.5">
      <div className="mb-0.5 flex items-center justify-between gap-2">
        <span className="min-w-0 font-medium wrap-anywhere">{title}</span>
        <span className="truncate text-2xs text-muted-foreground">
          {progress ?? (environment ? `${environment} · ${location}` : location)}
        </span>
      </div>
      {!progress && notice ? (
        <div
          role="status"
          className={
            status === "stale"
              ? "text-warning-foreground wrap-anywhere"
              : "text-muted-foreground wrap-anywhere"
          }
        >
          {notice}
        </div>
      ) : null}
      {session || weekly || (!notice && !progress) ? (
        <>
          {line(usageWindowLabel("session", session, m), session)}
          {line(usageWindowLabel("weekly", weekly, m), weekly)}
        </>
      ) : null}
      {other.map((window) => line(window.label, window))}
    </section>
  );
}

export function SidebarUsageRing({ onOpenUsage }: { readonly onOpenUsage: () => void }) {
  const gt = useGT();
  const { environments, policy, dispatch, presentations } = useUsageLimitsRefreshPolicy();
  const activity = useSyncExternalStore(policy.subscribe, policy.activity);
  const ref = useThreadRouteRef();
  const selection = useQuietThreadShellSelector(ref, (shell) => shell?.modelSelection);
  const projectId = useQuietThreadShellSelector(ref, (shell) => shell?.projectId);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const now = useUsageLimitsNow();
  const ordered = environments
    .map((environment) =>
      environment.environmentId === ref?.environmentId
        ? { ...environment, projectId: projectId ?? null }
        : environment,
    )
    .toSorted(
      (a, b) =>
        Number(b.environmentId === ref?.environmentId) -
        Number(a.environmentId === ref?.environmentId),
    );
  const entries = ordered.flatMap((environment) => {
    const active = environment.environmentId === ref?.environmentId;
    return resolveProviderLimitSummaries({
      ...environment,
      sources: presentations.get(environment.environmentId)?.serverConfig?.usageLimitSources ?? [],
      activeInstance: active ? (selection?.instanceId ?? null) : null,
      model: active ? (selection?.model ?? null) : null,
      now,
    });
  });
  const labels = new Map<string, number>();
  const environmentsWithLimits = new Set<ProviderLimitSummary["environmentId"]>();
  const keyOf = (entry: ProviderLimitSummary) =>
    JSON.stringify([entry.environmentId, limitAccountName(entry)]);
  for (const entry of entries) {
    const label = keyOf(entry);
    labels.set(label, (labels.get(label) ?? 0) + 1);
    environmentsWithLimits.add(entry.environmentId);
  }
  const targets = ordered.filter(
    (environment) =>
      environment.connected &&
      environment.settings &&
      environmentsWithLimits.has(environment.environmentId),
  );
  const settingsById = new Map(ordered.map((env) => [env.environmentId, env.settings]));
  const statuses = new Map<ProviderLimitSummary, ReturnType<typeof usageReadStatus>>();
  let refreshing = false;
  for (const entry of entries) {
    const key = focusRefreshCooldownKey(
      entry.environmentId,
      entry.provider,
      settingsById.get(entry.environmentId),
    );
    const status = usageReadStatus(entry.limits, activity, key);
    statuses.set(entry, status);
    if (activity.refreshing.has(key)) refreshing = true;
  }
  const identity = JSON.stringify(
    targets.map((env) =>
      env.providers.map((provider) =>
        focusRefreshCooldownKey(env.environmentId, provider, env.settings),
      ),
    ),
  );
  const [refresh, setRefresh] = useState<{ identity: string } | null>(null);
  const pending = refresh?.identity === identity || refreshing;
  const refreshLimits = async () => {
    const current = { identity };
    setRefresh(current);
    await Promise.all(
      targets.map((env) => refreshLimitsVisit(policy, dispatch, env, false)),
    ).finally(() => setRefresh((previous) => (previous === current ? null : previous)));
  };
  return (
    <SidebarMenuItem className="shrink-0">
      <Popover
        onOpenChange={(open) => {
          if (open) usageLimitsClock.refresh();
        }}
      >
        <PopoverTrigger
          openOnHover
          render={<SidebarMenuButton size="icon" aria-label={gt`Usage overview`} />}
        >
          <LimitRing entries={entries} showUsed={showUsed} />
        </PopoverTrigger>
        <PopoverPopup side="top" align="start" padding="compact" data-sidebar-usage="">
          <div className="w-70 max-w-[calc(100vw-3rem)] text-xs tabular-nums">
            <div className="flex items-center gap-1 pb-2">
              <div className="min-w-0 flex-1">
                <PopoverTitle>{gt`Usage overview`}</PopoverTitle>
              </div>
              <Button
                size="xs"
                variant="ghost"
                aria-pressed={showUsed}
                onClick={() => void updateClientSettings({ usageLimitsShowUsed: !showUsed })}
              >
                {showUsed
                  ? gt({ context: "consumed usage" })`Used`
                  : gt({ context: "remaining usage" })`Left`}
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Refresh limits`}
                disabled={pending || targets.length === 0}
                aria-busy={pending}
                onClick={() => void refreshLimits()}
              >
                <RefreshCwIcon />
              </Button>
            </div>
            {entries.length === 0 ? (
              <p className="py-3 text-muted-foreground">{gt`No limits reported.`}</p>
            ) : null}
            {entries.map((entry) => (
              <LimitAccount
                key={JSON.stringify([entry.environmentId, entry.instanceId])}
                entry={entry}
                now={now}
                status={statuses.get(entry) ?? null}
                disambiguate={labels.get(keyOf(entry)) !== 1}
                environment={
                  ordered.length > 1
                    ? (presentations.get(entry.environmentId)?.entry.target.label ??
                      entry.environmentId)
                    : null
                }
                showUsed={showUsed}
              />
            ))}
            <div className="grid border-t border-border/60 pt-2">
              <PopoverClose render={<Button variant="ghost" size="sm" />} onClick={onOpenUsage}>
                {gt`Open usage`}
                <ArrowUpRightIcon />
              </PopoverClose>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}
