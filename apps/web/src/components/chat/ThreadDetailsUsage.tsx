import {
  AuthProvidersManageScope,
  isProviderCheckPlaceholder,
  resolveProviderInstanceEnabled,
  type EnvironmentId,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  type LimitPace,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice, usageLimitsStatus } from "@t3tools/shared/usageLimitsCopy";
import { formatDuration as formatWorkDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { Link } from "@tanstack/react-router";
import { groupBy } from "effect/Array";
import * as Schema from "effect/Schema";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, RefreshCwIcon, TrendingUpIcon } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";

import { hostQuotaStoreAtom } from "@t3tools/client-runtime/state/remote-quota";
import {
  enabledInProject,
  isRemoteUsageProvider,
  refreshThreadLimits,
  focusRefreshCooldownKey,
  threadSubscriptionProviders,
  visibleRemoteUsageIds,
} from "@t3tools/client-runtime/state/usage-limits-refresh-policy";
import {
  remoteHostEndpoint,
  remoteInstanceHost,
  remoteUsageIdentity,
} from "@t3tools/shared/remoteWorkspace";
import { useUsageLimitsRefreshPolicy } from "../../state/usageLimitsRefreshPolicy";
import { callEnvironmentRemoteSyncApi } from "../../state/remoteSyncHttp";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { useUsageLimitsNow } from "../../hooks/useNowMinute";
import { useEnvironmentHttpBaseUrl, usePrimaryEnvironmentId } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import {
  resolvePromptCacheHitPercent,
  type ContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";
import type { ThreadThroughputTelemetry } from "@t3tools/client-runtime/state/conversation-usage";
import { useTokenThroughput } from "./useTokenThroughput";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens, MISSING_USAGE_VALUE } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { UsageAccessDialog } from "../usage/UsageAccessDialog";
import { LimitResetTime } from "../usage/LimitResetTime";
import { AccountChip, accountInitials } from "../usage/UsageLimitsPooled";
import { selectUsageLimitsMetric } from "../usage/usagePagePreferences";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { RemoteLimitStatusRow } from "./RemoteLimitStatusRow";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_CHEVRON_CLASS } from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  nextPoolReset,
  poolSources,
  resolveAllThreadDetailsProviderLimits,
  shouldFetchRemoteHostQuota,
  usageReadLabel,
  usageReadStatus,
  usageWindowLabel,
} from "@t3tools/client-runtime/state/provider-limit-summary";

const LegacyCollapsedLimitGroups = Schema.Array(Schema.String);
const isLegacyCollapsed = Schema.is(LegacyCollapsedLimitGroups);
const CollapsedLimitGroups = Schema.Union([
  LegacyCollapsedLimitGroups,
  Schema.Record(Schema.String, Schema.Boolean),
]);

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly isWorking: boolean;
  readonly telemetry?: ThreadThroughputTelemetry | null | undefined;
}

export type UsageTone = "error" | "warning" | null;

function limitTone(left: number, ahead: boolean): UsageTone {
  if (left <= 10) return "error";
  if (left <= 20 || ahead) return "warning";
  return null;
}

export function ThreadDetailsUsage({
  environmentId,
  projectId,
  providerInstanceId,
  model,
  sources,
  isWorking,
  cwd,
}: Omit<ThreadDetailsUsageInput, "contextWindow" | "telemetry"> & {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly cwd: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { policy, dispatch, environments } = useUsageLimitsRefreshPolicy();
  const current = environments.find((entry) => entry.environmentId === environmentId);
  const environment = current && { ...current, projectId };
  const providers = resolveProvidersForCwd(
    environment?.providers ?? EMPTY_SERVER_PROVIDERS,
    cwd,
  ).filter((provider) => !environment || enabledInProject(environment, provider.instanceId));
  const subscriptions = environment ? threadSubscriptionProviders(environment) : [];
  const remoteIds = environment && visibleRemoteUsageIds(environment);
  const providerInstances = environment?.settings?.providerInstances;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const limitsRef = useRef<HTMLDivElement>(null);
  const now = useUsageLimitsNow();
  const providerEntries = resolveAllThreadDetailsProviderLimits(
    providerInstanceId,
    model,
    providers,
    sources,
    now,
    remoteIds,
  );
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const isRemoteProvider = shouldFetchRemoteHostQuota({
    providerInstanceId,
    environmentProviderInstances: providerInstances,
    provider,
  });
  const instance = providerInstanceId ? providerInstances?.[providerInstanceId] : undefined;
  const host =
    isRemoteProvider && instance && resolveProviderInstanceEnabled(instance)
      ? remoteHostEndpoint(remoteInstanceHost(instance))
      : null;
  // A limits response can add the plan's email. It does not change the Host key's quota.
  const key =
    host && provider
      ? remoteUsageIdentity(environmentId, { ...provider, auth: { status: "unknown" } }, instance)
      : null;
  const activation = useSyncExternalStore(policy.subscribe, policy.foreground);
  const activity = useSyncExternalStore(policy.subscribe, policy.activity);
  const usageKey = (entry: ServerProvider) =>
    focusRefreshCooldownKey(environmentId, entry, environment?.settings);
  const connected = environment?.connected === true;
  const reader = useAtomValue(hostQuotaStoreAtom(key));
  const quotaState = useSyncExternalStore(reader.subscribe, reader.snapshot);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize host telemetry on connection changes and completed turns.
  useEffect(() => {
    void reader.observe(
      key && host && providerInstanceId
        ? {
            key,
            host,
            read: (signal) =>
              callEnvironmentRemoteSyncApi(
                { environmentId, primaryEnvironmentId, httpBaseUrl: environmentHttpBaseUrl },
                "/api/remote-sync/quota",
                { signal, query: { instanceId: providerInstanceId } },
              ),
          }
        : null,
      isWorking,
      connected ? activation : 0,
    );
  }, [
    activation,
    connected,
    reader,
    key,
    host,
    providerInstanceId,
    environmentId,
    primaryEnvironmentId,
    environmentHttpBaseUrl,
    isWorking,
  ]);

  const currentQuota = quotaState?.key === key ? quotaState : null;
  const busy =
    subscriptions.some((entry) => activity.refreshing.has(usageKey(entry))) ||
    currentQuota?.status === "loading";
  const canRefresh = !!key || subscriptions.length > 0;
  const refreshLimits = () => {
    if (environment) {
      void refreshThreadLimits(policy, dispatch, environment, key ? reader.refresh : undefined);
    }
  };
  const remoteQuotaEntry = currentQuota?.reading;
  const remoteQuota = remoteQuotaEntry?.quota ?? null;
  const remoteQuotaStale = currentQuota?.status === "failed";
  const remoteQuotaUpdatedLabel = remoteQuotaEntry
    ? new Date(remoteQuotaEntry.updatedAtMs).toLocaleTimeString(locale, {
        hour: "2-digit",
        minute: "2-digit",
      })
    : null;
  const providerSections = providerEntries.map((entry) => {
    const entryLimits = entry.resolved?.kind === "instance" ? entry.resolved.limits : undefined;
    const entryNotice = entryLimits && limitsNotice(entryLimits, m);
    const entryWindows =
      entry.resolved?.kind === "pool"
        ? entry.resolved.windows
        : entryNotice
          ? []
          : (entryLimits?.windows ?? []);
    const entryRows = [
      ...entryWindows.map((window) => ({
        key: `${window.kind}:${window.id}`,
        window,
        accountLabel: undefined,
        driver: "members" in window ? window.members[0]?.account.driver : entry.provider.driver,
        provider: entry.provider,
      })),
      ...entry.quotas.map((quota) => ({
        ...quota,
        driver: entry.provider.driver,
        provider: entry.provider,
      })),
    ];
    const sectionGroups = Object.entries(
      groupBy(entryRows, ({ provider: entryProvider, driver, accountLabel }) =>
        JSON.stringify([entryProvider.instanceId, driver, accountLabel]),
      ),
    ).map(([key, group]) => {
      const groupLimits = group.map(({ key: rowKey, window }) => ({
        key: rowKey,
        reading: limitReading(window, now, showUsed),
      }));
      // Only native Claude windows use seven_day to distinguish the general allowance.
      const { driver, accountLabel, provider: groupProvider } = group[0];
      const weeklyLimits = groupLimits.filter(
        ({ reading }) =>
          reading.window.kind === "weekly" &&
          (accountLabel !== undefined ||
            driver !== "claudeAgent" ||
            reading.window.id === "seven_day"),
      );
      return { key, group, groupProvider, limits: groupLimits, weeklyLimits };
    });
    return {
      entry,
      limits: entryLimits,
      notice: entryLimits && usageLimitsStatus(entryLimits, m),
      rows: entryRows,
      groups: sectionGroups,
    };
  });
  const rows = providerSections.flatMap((section) => section.rows);
  const groups = providerSections.flatMap((section) => section.groups);
  const [saved, setCollapsed] = useLocalStorage(
    `t3code:thread-details:collapsed-limits:${JSON.stringify([environmentId, providerInstanceId])}`,
    {},
    CollapsedLimitGroups,
  );
  function collapsedGroups(value: typeof saved) {
    if (!isLegacyCollapsed(value)) return value;
    // The old array implicitly marked every other visible group as open.
    return Object.fromEntries([
      ...groups.map(({ key }) => [key, false] as const),
      ...value.map((key) => [key, true] as const),
    ]);
  }
  const collapsed = collapsedGroups(saved);
  if (providerSections.length === 0 && !canRefresh) return null;
  const hasCompactNoticeOnly =
    rows.length === 0 || providerSections.some((section) => section.limits?.needsUsageAccess);

  const todayTokens = Number(remoteQuota?.todayTokens ?? 0) || 0;
  const monthTokens = Number(remoteQuota?.monthTokens ?? 0) || 0;
  const todayRequests = Number(remoteQuota?.todayRequests ?? 0) || 0;
  const monthRequests = Number(remoteQuota?.monthRequests ?? 0) || 0;
  const dailyTokenLimit = Number(remoteQuota?.dailyTokenLimit ?? 0) || 0;
  const monthlyTokenLimit = Number(remoteQuota?.monthlyTokenLimit ?? 0) || 0;
  const activeSessions = Number(remoteQuota?.activeSessions ?? 0) || 0;
  const maxConcurrentSessions = Number(remoteQuota?.maxConcurrentSessions ?? 0) || 0;
  const hostAvgTps =
    typeof remoteQuota?.avgTokensPerSec === "number" && remoteQuota.avgTokensPerSec > 0
      ? remoteQuota.avgTokensPerSec
      : null;
  const hostCacheHitPct =
    typeof remoteQuota?.cacheHitRate === "number" && Number.isFinite(remoteQuota.cacheHitRate)
      ? Math.max(0, Math.min(100, Math.round(remoteQuota.cacheHitRate)))
      : null;

  const dailyPct =
    remoteQuota && dailyTokenLimit > 0
      ? Math.round(Math.min(100, (todayTokens / dailyTokenLimit) * 100))
      : null;
  const monthlyPct =
    remoteQuota && monthlyTokenLimit > 0
      ? Math.round(Math.min(100, (monthTokens / monthlyTokenLimit) * 100))
      : null;
  const quotaTone = (pct: number | null): UsageTone =>
    pct === null ? null : pct >= 90 ? "error" : pct >= 80 ? "warning" : null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title={gt`Usage limits`}
      showHeading={false}
      data-thread-details-compact-rows={hasCompactNoticeOnly ? true : undefined}
    >
      <div
        ref={limitsRef}
        className="@container/usage grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 gap-y-1 text-xs"
      >
        {providerSections.flatMap(
          ({ entry, limits: entryLimits, notice: entryNotice, groups: sectionGroups }) => {
            const providerLabel =
              entry.provider.displayName?.trim() ||
              providerClients.get(entry.provider.driver)?.label ||
              entry.provider.driver;
            const sectionNodes: ReactNode[] = [];
            const entryKey = usageKey(entry.provider);
            const readStatus = usageReadStatus(entryLimits, activity, entryKey);
            const readLabel = usageReadLabel(readStatus, m);
            const refreshing = readStatus === "refreshing" || readStatus === "retrying";
            if (entryLimits?.needsUsageAccess) {
              sectionNodes.push(
                <UsageAccessRow
                  key={`access:${entry.provider.instanceId}`}
                  environmentId={environmentId}
                  instanceId={entry.provider.instanceId}
                  providers={providers}
                />,
              );
            } else if (
              isRemoteUsageProvider(entry.provider, environment?.settings) &&
              sectionGroups.length === 0
            ) {
              const groupKey = JSON.stringify([
                entry.provider.instanceId,
                entry.provider.driver,
                undefined,
              ]);
              const expanded = !(collapsed[groupKey] ?? !entry.isActive);
              const status =
                readLabel ??
                (entryLimits?.unavailable?.remoteSignInRequired
                  ? entryNotice
                  : !entryLimits
                    ? isProviderCheckPlaceholder(entry.provider)
                      ? gt`Pending`
                      : MISSING_USAGE_VALUE
                    : entryLimits.unavailable?.reason === "resetPending"
                      ? gt`Pending`
                      : gt`Unavailable`);
              sectionNodes.push(
                <RemoteLimitStatusRow
                  key={groupKey}
                  expanded={expanded}
                  limits={entryLimits}
                  label={providerLabel}
                  status={status}
                  refreshing={readStatus === "refreshing"}
                  driver={entry.provider.driver}
                />,
              );
            } else if (entryNotice && sectionGroups.length === 0 && !refreshing) {
              sectionNodes.push(
                <UsageRow
                  key={`notice:${entry.provider.instanceId}`}
                  label={
                    entry.isActive
                      ? gt({ context: "usage limits row label" })`Limits`
                      : providerLabel
                  }
                  fill={null}
                  tone={null}
                  value={
                    entryLimits?.unavailable?.reason === "resetPending"
                      ? gt`Pending`
                      : gt`Unavailable`
                  }
                  description={[entryNotice]}
                  tooltip={<span className="text-foreground">{entryNotice}</span>}
                  opensUsage
                />,
              );
            }
            for (const {
              key,
              group,
              groupProvider,
              limits: groupLimits,
              weeklyLimits,
            } of sectionGroups) {
              const { driver, accountLabel, window: first } = group[0];
              const pool = "members" in first ? first : null;
              const label =
                (driver === groupProvider.driver && !pool && groupProvider.displayName?.trim()) ||
                (driver ? (providerClients.get(driver)?.label ?? driver) : gt`Usage limits`);
              const count = pool?.columns.length ?? 1;
              const [weekly] = weeklyLimits;
              const summary = weekly
                ? [weekly]
                : groupLimits.length > 3
                  ? groupLimits.slice(0, 2)
                  : groupLimits;
              const overflow = (weekly ? weeklyLimits : groupLimits).length - summary.length;
              const expanded = !(
                collapsed[key] ?? Boolean(weekly && !(entry.isActive && isRemoteProvider))
              );
              const summaryReset = summary[0]?.reading.resetsAt;
              sectionNodes.push(
                <Collapsible
                  key={key}
                  open={expanded}
                  onOpenChange={(open) =>
                    setCollapsed((current) => ({ ...collapsedGroups(current), [key]: !open }))
                  }
                  className="col-span-3 min-w-0"
                >
                  <CollapsibleTrigger
                    render={<ThreadDetailsControl multiline />}
                    className="group/limits"
                  >
                    {refreshing && !accountLabel ? (
                      <span
                        role="status"
                        className="inline-flex size-4 shrink-0 items-center justify-center"
                      >
                        <RefreshCwIcon aria-hidden className="size-3.5 motion-safe:animate-spin" />
                        <span className="sr-only">{readLabel}</span>
                      </span>
                    ) : driver ? (
                      <ProviderInstanceIcon
                        driverKind={driver}
                        displayName={label}
                        iconClassName="size-4"
                      />
                    ) : null}
                    <span className="flex min-w-0 flex-1 flex-col items-start">
                      <span className="flex w-full flex-wrap items-baseline gap-x-1.5">
                        <span className="whitespace-normal wrap-anywhere">{label}</span>
                        {weekly ? (
                          <span className="text-xs font-normal whitespace-normal text-muted-foreground wrap-anywhere group-aria-expanded/limits:hidden">
                            {usageWindowLabel("weekly", weekly.reading.window, m)}
                          </span>
                        ) : null}
                        {accountLabel ? (
                          <span className="truncate text-xs font-normal text-muted-foreground">
                            {accountLabel}
                          </span>
                        ) : count > 1 ? (
                          <span className="hidden truncate text-xs font-normal text-muted-foreground group-aria-expanded/limits:inline">
                            {m(
                              msg`${plural(
                                { count },
                                {
                                  one: part`${{ count }} account`,
                                  other: part`${{ count }} accounts`,
                                },
                              )}`,
                            )}
                          </span>
                        ) : null}
                      </span>
                      {!expanded && summaryReset ? (
                        <LimitResetTime resetsAt={summaryReset} now={now} />
                      ) : null}
                      {!accountLabel && readStatus === "stale" ? (
                        <span
                          role="status"
                          className="text-2xs font-normal whitespace-normal text-warning-foreground wrap-anywhere"
                        >
                          {readLabel}
                        </span>
                      ) : null}
                    </span>
                    <span className="ms-auto flex shrink-0 items-center gap-2">
                      <span
                        className={cn(
                          "flex items-center text-xs tabular-nums group-aria-expanded/limits:hidden",
                          weekly ? "gap-1.5" : "gap-3",
                        )}
                      >
                        {summary.map(({ key: itemKey, reading: { window, displayed, tone } }) => (
                          <span key={itemKey} className={limitValueColor(tone)}>
                            {!weekly && (
                              <span className="sr-only">
                                {usageWindowLabel(window.kind, window, m)}{" "}
                              </span>
                            )}
                            {displayed}%
                          </span>
                        ))}
                        {overflow > 0 ? (
                          <span className="text-muted-foreground">+{overflow}</span>
                        ) : null}
                      </span>
                      <span className="sr-only group-aria-expanded/limits:hidden">
                        {showUsed
                          ? gt({ context: "consumed usage" })`Used`
                          : gt({ context: "remaining usage" })`Left`}
                      </span>
                      <ChevronDownIcon
                        aria-hidden
                        className={cn(
                          THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                          "-rotate-90 transition-transform group-aria-expanded/limits:rotate-0 motion-reduce:transition-none rtl:group-aria-[expanded=false]/limits:rotate-90",
                        )}
                      />
                    </span>
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <div className="mx-px flex flex-wrap gap-x-3 gap-y-1 px-2.5 pt-0.5">
                      {groupLimits.flatMap(({ key: rowKey, reading }) => {
                        const { weeklyMembers } = reading;
                        const props = { anchor: limitsRef, now, showUsed, accountLabel };
                        if (!weeklyMembers) {
                          return <LimitRow key={rowKey} {...props} reading={reading} />;
                        }
                        return weeklyMembers.map((member) => (
                          <LimitRow
                            key={JSON.stringify([rowKey, member.account.key])}
                            {...props}
                            member={member}
                            reading={limitReading(member.window, now, showUsed)}
                          />
                        ));
                      })}
                    </div>
                  </CollapsiblePanel>
                </Collapsible>,
              );
            }
            return sectionNodes;
          },
        )}
        {canRefresh ? (
          <div className="col-span-3 flex min-h-6 items-center justify-end gap-2 px-2.5">
            {remoteQuotaStale && !busy ? (
              <span className="text-warning-foreground">{gt`Unavailable`}</span>
            ) : null}
            <Button
              size="micro"
              variant="outline"
              disabled={busy || !connected}
              aria-busy={busy}
              onClick={refreshLimits}
            >
              {busy ? gt`Refreshing…` : gt`Refresh limits`}
            </Button>
          </div>
        ) : null}
        {remoteQuota ? (
          <>
            <UsageRow
              label={gt`Daily quota`}
              fill={dailyPct}
              tone={quotaTone(dailyPct)}
              muted={dailyPct === null}
              value={
                dailyPct !== null
                  ? `${dailyPct}% · ${formatContextWindowTokens(todayTokens, locale)}/${formatContextWindowTokens(dailyTokenLimit, locale)}`
                  : `${formatContextWindowTokens(todayTokens, locale)} · ${gt`Unlimited`}`
              }
              tooltip={
                <>
                  <span className="text-foreground">
                    {gt`Remote Key: ${{ keyName: remoteQuota.keyName }}`}
                  </span>
                  <span className="text-muted-foreground">
                    {dailyTokenLimit > 0
                      ? gt`Today: ${{ used: todayTokens.toLocaleString(locale) }} / ${{ limit: dailyTokenLimit.toLocaleString(locale) }} tokens (${{ reqs: todayRequests }} reqs)`
                      : gt`Today: ${{ used: todayTokens.toLocaleString(locale) }} tokens (${{ reqs: todayRequests }} reqs · Unlimited)`}
                  </span>
                  <span className="text-muted-foreground">
                    {maxConcurrentSessions > 0
                      ? gt`Concurrency: ${{ active: activeSessions }} / ${{ max: maxConcurrentSessions }}`
                      : gt`Active sessions: ${{ active: activeSessions }}`}
                  </span>
                  {hostAvgTps !== null ? (
                    <span className="text-muted-foreground">
                      {gt`Host 24h avg speed: ${{ speed: hostAvgTps.toFixed(1) }} tok/s`}
                    </span>
                  ) : null}
                  {remoteQuotaUpdatedLabel ? (
                    <span className="text-muted-foreground">
                      {remoteQuotaStale ? `⚠ ${remoteQuotaUpdatedLabel}` : remoteQuotaUpdatedLabel}
                    </span>
                  ) : null}
                </>
              }
            />
            <UsageRow
              label={gt`Monthly quota`}
              fill={monthlyPct}
              tone={quotaTone(monthlyPct)}
              muted={monthlyPct === null}
              value={
                monthlyPct !== null
                  ? `${monthlyPct}% · ${formatContextWindowTokens(monthTokens, locale)}/${formatContextWindowTokens(monthlyTokenLimit, locale)}`
                  : `${formatContextWindowTokens(monthTokens, locale)} · ${gt`Unlimited`}`
              }
              tooltip={
                <>
                  <span className="text-foreground">
                    {gt`Remote Key: ${{ keyName: remoteQuota.keyName }}`}
                  </span>
                  <span className="text-muted-foreground">
                    {monthlyTokenLimit > 0
                      ? gt`This month: ${{ used: monthTokens.toLocaleString(locale) }} / ${{ limit: monthlyTokenLimit.toLocaleString(locale) }} tokens (${{ reqs: monthRequests }} reqs)`
                      : gt`This month: ${{ used: monthTokens.toLocaleString(locale) }} tokens (${{ reqs: monthRequests }} reqs · Unlimited)`}
                  </span>
                  {hostCacheHitPct !== null ? (
                    <span className="text-muted-foreground">
                      {gt`Host 24h cache hit: ${{ pct: hostCacheHitPct }}%`}
                    </span>
                  ) : null}
                </>
              }
            />
          </>
        ) : key ? (
          [gt`Daily quota`, gt`Monthly quota`].map((label) => (
            <UsageRow
              key={label}
              label={label}
              fill={null}
              tone={null}
              muted
              value={MISSING_USAGE_VALUE}
              tooltip={remoteQuotaStale ? gt`Unavailable` : gt`Refreshing…`}
            />
          ))
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

/** Limits that need T3 to read the agent's sign-in, which the user has not allowed yet. */
function UsageAccessRow({
  environmentId,
  instanceId,
  providers,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly providers: readonly ServerProvider[];
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const canAnswer = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  if (provider === undefined) return null;
  return (
    <>
      <div className="col-span-3 grid h-6 grid-cols-subgrid items-center px-2.5">
        <span className="text-muted-foreground">
          {gt({ context: "usage limits row label" })`Limits`}
        </span>
        <span className="col-span-2 text-end">
          {canAnswer ? (
            <Button size="micro" variant="outline" onClick={() => setOpen(true)}>
              {gt({ context: "allow reading an agent's usage limits" })`Set up`}
            </Button>
          ) : (
            <span className="text-muted-foreground">{gt`Unavailable`}</span>
          )}
        </span>
      </div>
      {open ? (
        <UsageAccessDialog
          prompts={[
            {
              environmentId,
              environmentLabel: "",
              instanceId,
              driver: provider.driver,
            },
          ]}
          onOpenChange={setOpen}
        />
      ) : null}
    </>
  );
}

/** The thread's context window, cache hit ratio, and live token throughput. */
export function ThreadDetailsContext({
  usage,
  telemetry,
}: {
  readonly usage: ContextWindowSnapshot;
  readonly telemetry?: ThreadThroughputTelemetry | null | undefined;
}) {
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const threshold = usage.autoCompactThreshold ?? null;
  const { inputTokens = null, cachedInputTokens = null, outputTokens = null } = usage;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const usedTokens = formatContextWindowTokens(usage.usedTokens, locale);

  const cacheHitPct = resolvePromptCacheHitPercent(inputTokens, cachedInputTokens);
  const isWorking = telemetry?.isWorking ?? false;
  const trackedOutput = telemetry?.latestTurnOutputTokens ?? null;
  const liveTokPerSec = useTokenThroughput(telemetry, true);

  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt`Context window`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="@container/usage grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 gap-y-0.5 text-xs">
        <UsageRow
          label={gt({ context: "context window row label" })`Context`}
          fill={used}
          tone={used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null}
          tick={tick}
          muted
          value={
            maxTokens !== null && used !== null
              ? `${used}% · ${usedTokens}/${formatContextWindowTokens(maxTokens, locale)}`
              : maxTokens !== null
                ? `${usedTokens} / ${formatContextWindowTokens(maxTokens, locale)}`
                : usedTokens
          }
          ariaValue={used !== null ? gt`${{ used }}% used` : gt`${{ usedTokens }} tokens used`}
          tooltip={
            <>
              <span className="text-foreground">
                {used !== null
                  ? gt`Context: ${{ used }}% used`
                  : gt`Context: ${{ usedTokens }} tokens used`}
              </span>
              {maxTokens !== null ? (
                <span className="text-muted-foreground">
                  {gt`${{ used: usage.usedTokens.toLocaleString(locale) }} of ${{ max: maxTokens.toLocaleString(locale) }} tokens`}
                </span>
              ) : null}
              {inputTokens !== null ? (
                <span className="text-muted-foreground">
                  {cachedInputTokens !== null && cachedInputTokens > 0
                    ? gt`Input: ${{ tokens: inputTokens.toLocaleString(locale) }}, ${{ cached: cachedInputTokens.toLocaleString(locale) }} cached`
                    : gt`Input: ${{ tokens: inputTokens.toLocaleString(locale) }}`}
                </span>
              ) : null}
              {outputTokens !== null ? (
                <span className="text-muted-foreground">
                  {gt`Output: ${{ tokens: outputTokens.toLocaleString(locale) }}`}
                </span>
              ) : null}
              {threshold !== null && threshold > 0 ? (
                <span className="text-muted-foreground">
                  {usage.thresholdSource === "configured" || usage.thresholdSource === "model" ? (
                    <>
                      {gt`Estimated threshold`} · {threshold.toLocaleString(locale)}
                    </>
                  ) : (
                    formatContextWindowCompactionMessage(threshold, m, locale)
                  )}
                </span>
              ) : null}
            </>
          }
        />
        {cacheHitPct !== null && cachedInputTokens !== null && inputTokens !== null ? (
          <UsageRow
            label={gt`Cache hit`}
            fill={cacheHitPct}
            tone={null}
            muted
            value={`${cacheHitPct}% · ${formatContextWindowTokens(cachedInputTokens, locale)}`}
            ariaValue={gt`${{ pct: cacheHitPct }}% cache hit`}
            tooltip={
              <>
                <span className="text-foreground">
                  {gt`Prompt cache hit: ${{ pct: cacheHitPct }}%`}
                </span>
                <span className="text-muted-foreground">
                  {gt`${{ cached: cachedInputTokens.toLocaleString(locale) }} cached of ${{ input: inputTokens.toLocaleString(locale) }} input tokens`}
                </span>
              </>
            }
          />
        ) : (
          <UsageRow
            label={gt`Cache hit`}
            fill={null}
            tone={null}
            muted
            value={MISSING_USAGE_VALUE}
            tooltip={gt`Usage unavailable`}
          />
        )}
        {telemetry ? (
          <UsageRow
            label={gt`Token speed`}
            fill={null}
            tone={null}
            muted
            value={
              liveTokPerSec !== null
                ? `${liveTokPerSec >= 100 ? Math.round(liveTokPerSec) : liveTokPerSec.toFixed(1)} tok/s`
                : !isWorking || telemetry.waitingForTool
                  ? MISSING_USAGE_VALUE
                  : gt`Streaming...`
            }
            tooltip={
              <>
                <span className="text-foreground">
                  {isWorking ? gt`Live generation speed` : gt`Last turn generation speed`}
                </span>
                {telemetry?.waitingForTool ? (
                  <div className="text-muted-foreground">
                    {telemetry.elapsedMs != null ? (
                      <div>
                        {m(
                          msg`Worked for ${{ duration: formatWorkDuration(telemetry.elapsedMs, m) }}`,
                        )}
                      </div>
                    ) : null}
                    <div className="ms-1 border-s ps-2">
                      {gt`Tool calls`} · {isWorking ? m(msg("Waiting")) : gt`waited`}
                      {!isWorking ? ` ${MISSING_USAGE_VALUE}` : null}
                    </div>
                  </div>
                ) : null}
                {trackedOutput !== null ? (
                  <span className="text-muted-foreground">
                    {gt`Output: ${{ tokens: trackedOutput.toLocaleString(locale) }} tokens`}
                  </span>
                ) : null}
              </>
            }
          />
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

function limitReading(
  window: ServerProviderUsageWindow | LimitPoolWindow,
  now: number,
  showUsed: boolean,
) {
  const pool = "members" in window ? window : null;
  const weeklyMembers =
    pool?.kind === "weekly" && pool.columns.length > 1
      ? pool.columns.filter((column) => column.window !== null)
      : null;
  let left = pool ? pool.remainingPercent : remainingPercent(window);
  if (weeklyMembers) {
    // The Usage page weights some plans by capacity. Here each reporting account counts once.
    const used = weeklyMembers.reduce((sum, member) => sum + member.window.usedPercent, 0);
    left = Math.round(100 - used / weeklyMembers.length);
  }
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const pace = pool ? pool.pace : paceOf(window, now);
  const timeLeft = pool ? pool.paceRemainingPercent : paceRemainingPercent(window, now);
  const next = pool && nextPoolReset(pool, now);
  // A pooled limit can be ahead on average but refill before it runs out.
  const untilReset = pool ? next && paceRemainingPercent(next.member.window, now) : timeLeft;
  const ahead =
    pace === "ahead" && left > 0 && untilReset !== null && left < untilReset && untilReset < 100;
  const tone = limitTone(left, ahead);
  const resetsAt = "members" in window ? next?.member.window.resetsAt : window.resetsAt;
  return {
    window,
    pool,
    weeklyMembers,
    left,
    displayed,
    pace,
    timeLeft,
    next,
    ahead,
    tone,
    resetsAt,
  };
}

function limitValueColor(tone: UsageTone) {
  return tone === "error"
    ? "text-error-foreground"
    : tone === "warning"
      ? "text-warning-foreground"
      : "text-foreground";
}

function LimitRow({
  anchor,
  reading,
  member,
  now,
  accountLabel,
  showUsed,
}: {
  readonly anchor: RefObject<HTMLDivElement | null>;
  readonly reading: ReturnType<typeof limitReading>;
  readonly member?: LimitPoolMember;
  readonly now: number;
  readonly accountLabel: string | undefined;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const { window, pool, left, displayed, pace, timeLeft, next, ahead, tone } = reading;
  const accounts = pool?.members.length ?? 1;
  const from = member ? poolSources({ members: [member] }) : pool && poolSources(pool);
  const name = member?.account.displayName ?? member?.account.email;
  const chip = name?.includes("@") ? name : null;
  const identity = chip ? gt`Account ${{ initials: accountInitials(chip) }}` : name;
  const sourceLabels = from
    ? [...from.hubs, ...(from.signedIn ? [gt`Signed-in accounts`] : [])]
    : [];
  const tick = timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed);
  const { resetsAt } = reading;
  const label = usageWindowLabel(window.kind, window, m);
  const resetAt = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  const reset =
    resetsAt && resetAt > now
      ? {
          duration: formatDuration(resetAt - now, m),
          time: formatUpcomingTimestamp(resetsAt, timestampFormat, now, undefined, m),
        }
      : null;
  const timing = [
    pace && timeLeft !== null
      ? `${m(PACE_LABEL[pace])} · ${gt`${{ timeLeft }}% of the window left`}`
      : null,
    reset
      ? accounts > 1 && next
        ? gt`+${{ percent: next.restoresPercent }}% in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
        : gt`Resets in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
      : null,
    sourceLabels.length > 0 ? gt`From ${{ sources: sourceLabels.join(", ") }}` : null,
  ].filter((detail) => detail !== null);
  const account = identity || accountLabel;
  const details = account ? [account, ...timing] : timing;
  const title = showUsed
    ? accounts > 1
      ? gt`${{ label }}: ${{ used: displayed }}% used across ${{ accounts }} accounts`
      : gt`${{ label }}: ${{ used: displayed }}% used`
    : accounts > 1
      ? gt`${{ label }}: ${{ left }}% left across ${{ accounts }} accounts`
      : gt`${{ label }}: ${{ left }}% left`;
  const ariaValue = showUsed ? gt`${{ used: displayed }}% used` : gt`${{ left }}% left`;
  const wide = member !== undefined || label.length > 12 || label.includes("·");
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/usage"
            search={{ metric: "limits" }}
            onClick={selectUsageLimitsMetric}
            // A description is only read on focus, so NVDA browse mode would skip these details.
            aria-label={[
              accounts > 1 ? title : gt`${{ label }}: ${{ value: ariaValue }}`,
              ...timing,
              ...(account ? [account] : []),
            ].join(". ")}
            className={cn(
              "relative isolate flex min-h-8 min-w-[min(7rem,100%)] grow flex-col justify-center rounded-md px-2 py-1 text-foreground/80 outline-none hover:text-foreground hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:bg-black/[0.06] data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:active:bg-white/[0.12] dark:data-popup-open:bg-white/[0.08]",
              wide ? "basis-full" : "basis-[45%]",
            )}
          />
        }
      >
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[inherit] bg-foreground/[0.035] dark:bg-foreground/[0.055]"
        >
          <span
            className={cn(
              "absolute inset-y-0 start-0",
              tone === "error"
                ? "bg-error/15"
                : tone === "warning"
                  ? "bg-warning/15"
                  : "bg-foreground/10",
            )}
            style={{ width: `${displayed}%` }}
          />
          {tick !== null ? (
            <span
              className="absolute inset-y-0 w-px border-y-5 border-foreground/50"
              style={{ insetInlineStart: `clamp(3px, ${tick}%, calc(100% - 4px))` }}
            />
          ) : null}
        </span>
        <span className="flex min-w-0 items-center justify-between gap-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="whitespace-normal wrap-anywhere">{label}</span>
            {chip ? (
              <AccountChip email={chip} />
            ) : name ? (
              <span className="truncate text-muted-foreground">{name}</span>
            ) : null}
          </span>
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-0.5 font-medium tabular-nums",
              limitValueColor(tone),
              tone && "light:brightness-85",
            )}
          >
            {ahead ? <TrendingUpIcon className="size-3" aria-hidden /> : null}
            {displayed}%
          </span>
        </span>
        <LimitResetTime resetsAt={resetsAt} now={now} />
      </TooltipTrigger>
      <TooltipPopup anchor={anchor} side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5 text-muted-foreground">
          <span className="text-foreground">{title}</span>
          {details.map((detail) => (
            <span key={detail}>{detail}</span>
          ))}
          <span>{gt`Open usage`}</span>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. With `opensUsage` it links to the usage page. */
export function UsageRow({
  label,
  fill,
  tone,
  tick = null,
  value,
  ariaValue = value,
  description = [],
  tooltip,
  muted = false,
  opensUsage = false,
}: {
  readonly label: string;
  /** Bar fill from 0 to 100. Null hides the bar. */
  readonly fill: number | null;
  readonly tone: UsageTone;
  /** A marker on the bar, from 0 to 100. */
  readonly tick?: number | null;
  readonly value: string;
  readonly ariaValue?: string;
  /** Tooltip details a screen reader reads after the value, as part of the row's name. */
  readonly description?: readonly string[];
  readonly tooltip: ReactNode;
  readonly muted?: boolean;
  readonly opensUsage?: boolean;
}) {
  const gt = useGT();
  // A description is only read on focus, so NVDA browse mode would skip these details.
  const rowProps = {
    "aria-label": [gt`${{ label }}: ${{ value: ariaValue }}`, ...description].join(". "),
    className: cn(
      "col-span-3 grid h-6 grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]",
      "@max-[14rem]/usage:grid-cols-[minmax(0,1fr)_auto] @max-[14rem]/usage:gap-x-1.5",
      opensUsage
        ? "group cursor-pointer active:bg-black/[0.06] dark:active:bg-white/[0.12]"
        : "cursor-default",
    ),
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          opensUsage ? (
            <Link
              to="/usage"
              search={{ metric: "limits" }}
              onClick={selectUsageLimitsMetric}
              {...rowProps}
            />
          ) : (
            <div tabIndex={0} {...rowProps} />
          )
        }
      >
        <span className="max-w-28 truncate text-muted-foreground group-hover:text-foreground">
          {label}
        </span>
        {fill !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20 forced-colors:outline @max-[14rem]/usage:hidden">
            {fill > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  "forced-colors:bg-[Highlight]",
                  tone === "error"
                    ? "bg-error"
                    : tone === "warning"
                      ? "bg-warning"
                      : muted
                        ? "bg-muted-foreground"
                        : "bg-foreground/80",
                )}
                style={{ width: `max(${fill}%, 6px)` }}
              />
            ) : null}
            {tick !== null ? (
              <span
                aria-hidden
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75"
                style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            // Text-only rows span the bar column so they never widen the shared value column.
            "text-end font-medium whitespace-nowrap tabular-nums",
            fill === null && "col-span-2 @max-[14rem]/usage:col-span-1",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : fill === null
                  ? "text-muted-foreground"
                  : "text-foreground/80",
          )}
        >
          {value}
        </span>
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">
          {tooltip}
          {opensUsage ? <span className="text-muted-foreground">{gt`Open usage`}</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
