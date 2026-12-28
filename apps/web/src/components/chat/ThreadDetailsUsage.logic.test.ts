import {
  createHostQuotaReader,
  createHostQuotaStore,
  type HostQuotaState,
} from "@t3tools/client-runtime/state/remote-quota";
import { remoteHostEndpoint } from "@t3tools/shared/remoteWorkspace";
import { buildRemoteSyncUrl } from "@t3tools/client-runtime/state/remoteSyncHttp";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { usageLimitsClock } from "@t3tools/client-runtime/clock";
import { mSource } from "gt-react";
import { createUsageLimitsRefreshPolicy } from "@t3tools/client-runtime/state/usage-limits-refresh-policy";
import {
  collectLimitNotices,
  formatResetsIn,
  usageLimitsStatus,
} from "@t3tools/shared/usageLimitsCopy";

import {
  poolSources,
  resolveAllThreadDetailsProviderLimits,
  resolveThreadDetailsLimits,
  resolveProviderLimitSummaries,
  usageRingSegments,
  usageReadLabel,
  usageReadStatus,
  shouldFetchRemoteHostQuota,
} from "@t3tools/client-runtime/state/provider-limit-summary";
import { resolveThreadDetailsUsageRenderOrder } from "./ThreadDetailsUsage.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("claudeAgent");

function limitsAt(usedPercent: number): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent,
        windowDurationMins: 300,
        resetsAt: "2026-10-30T13:17:00.000Z",
      },
    ],
  };
}

const unsupported: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported" },
};

function claudeInstance(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "customEndpoint",
      label: "Custom API endpoint",
      endpoint: "http://127.0.0.1:8317",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

interface HubAccountInput {
  readonly id: string;
  readonly driver?: ProviderDriverKind;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function hub(
  label: string,
  accounts: readonly HubAccountInput[],
  origin = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claude,
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

function shown(
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string | null,
) {
  const resolved = resolveThreadDetailsLimits(
    instanceId,
    model,
    [claudeInstance(own)],
    sources,
    now,
  );
  if (resolved?.kind !== "pool") return resolved;
  return {
    kind: resolved.kind,
    rows: resolved.windows.map((window) => ({
      label: window.label,
      left: window.remainingPercent,
      accounts: window.members.length,
      from: poolSources(window),
    })),
  };
}

describe("resolveThreadDetailsLimits", () => {
  it("keeps the weekly reading when an exhausted session resets and never assumes a full refill", () => {
    const weekly = { id: "seven_day", kind: "weekly", label: "Week", usedPercent: 37 } as const;
    const spent = limitsAt(100).windows[0]!;
    const after = Date.parse(spent.resetsAt!);
    const snapshot = { checkedAt, windows: [spent, weekly] };
    const resolved = resolveThreadDetailsLimits(
      instanceId,
      null,
      [claudeInstance(snapshot)],
      [],
      after,
    );
    expect(resolved).toEqual({
      kind: "instance",
      limits: { checkedAt, windows: [weekly], unavailable: { reason: "resetPending" } },
    });
    expect(snapshot.windows).toHaveLength(2);
  });
  it("pools only the accounts the hub routes the model to, even of another driver", () => {
    const sources = [
      hub("Hub", [
        { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
        { id: "c.json", driver: codex, models: ["gpt-5.6-sol"], limits: limitsAt(30) },
      ]),
    ];
    expect(shown(unsupported, sources, "gpt-5.6-sol[1m]")).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 70, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
  });
});

describe("resolveAllThreadDetailsProviderLimits", () => {
  const codexId = ProviderInstanceId.make("codex");
  const claudeId = ProviderInstanceId.make("claudeAgent");
  const disabledId = ProviderInstanceId.make("gemini");

  const makeProvider = (
    id: ProviderInstanceId,
    driver: ProviderDriverKind,
    options: { enabled?: boolean; usageLimits?: ServerProviderUsageLimits } = {},
  ): ServerProvider => ({
    instanceId: id,
    driver,
    enabled: options.enabled ?? true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", type: "subscription", label: "Pro" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...(options.usageLimits ? { usageLimits: options.usageLimits } : {}),
  });

  it("shows active provider first and includes other enabled providers with usageLimits (e.g. Claude alongside Codex)", () => {
    const codexProvider = makeProvider(codexId, codex, { usageLimits: limitsAt(20) });
    const claudeProvider = makeProvider(claudeId, claude, {
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 26,
            windowDurationMins: 10080,
            resetsAt: "2026-11-05T00:00:00.000Z",
          },
        ],
      },
    });
    const disabledProvider = makeProvider(disabledId, ProviderDriverKind.make("gemini"), {
      enabled: false,
      usageLimits: limitsAt(50),
    });
    const unsupportedProvider = makeProvider(
      ProviderInstanceId.make("cursor"),
      ProviderDriverKind.make("cursor"),
      { enabled: true, usageLimits: unsupported },
    );

    const entries = resolveAllThreadDetailsProviderLimits(
      codexId,
      "gpt-5.4",
      [claudeProvider, codexProvider, disabledProvider, unsupportedProvider],
      [],
      now,
    );

    expect(entries.map((entry) => [entry.provider.instanceId, entry.isActive])).toEqual([
      [codexId, true],
      [claudeId, false],
    ]);
    expect(entries[1]?.resolved?.kind).toBe("instance");
  });

  it("deduplicates by instanceId and retains secondary providers with actionable unavailable state", () => {
    const codexProvider = makeProvider(codexId, codex, { usageLimits: limitsAt(15) });
    const claudeRateLimited = makeProvider(claudeId, claude, {
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    });

    const entries = resolveAllThreadDetailsProviderLimits(
      codexId,
      "gpt-5.4",
      [codexProvider, codexProvider, claudeRateLimited],
      [],
      now,
    );

    expect(entries.map((entry) => entry.provider.instanceId)).toEqual([codexId, claudeId]);
  });

  it("P2-R4-04: renders active healthy provider limits before secondary provider probeFailed notices", () => {
    const codexProvider = makeProvider(codexId, codex, { usageLimits: limitsAt(15) });
    const claudeProbeFailed = makeProvider(claudeId, claude, {
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    });

    const entries = resolveAllThreadDetailsProviderLimits(
      codexId,
      "gpt-5.4",
      [claudeProbeFailed, codexProvider],
      [],
      now,
    );

    expect(resolveThreadDetailsUsageRenderOrder(entries)).toEqual([
      { kind: "limits", instanceId: codexId },
      { kind: "notice", instanceId: claudeId },
    ]);
  });

  it("P2-R4-03: builds remote quota request URLs with real query parameters (never %3F in pathname)", () => {
    const withInstance = buildRemoteSyncUrl(
      "https://environment.example.com",
      "/api/remote-sync/quota",
      { instanceId: "codex1" },
    );
    const parsedWithInstance = new URL(withInstance);
    expect(parsedWithInstance.pathname).toBe("/api/remote-sync/quota");
    expect(parsedWithInstance.searchParams.get("instanceId")).toBe("codex1");
    expect(withInstance).not.toContain("%3F");

    const withoutInstance = buildRemoteSyncUrl(
      "https://remote.example.com/base",
      "/api/remote-sync/quota",
    );
    const parsedWithoutInstance = new URL(withoutInstance);
    expect(parsedWithoutInstance.pathname).toBe("/api/remote-sync/quota");
    expect(parsedWithoutInstance.search).toBe("");
  });

  it("P2-R5-01: decides remote Host quota fetch from the current environment's providerInstances across all 4 primary×current mode combinations ([1, 0, 1, 0])", () => {
    const codexProbe: Pick<ServerProvider, "version" | "auth"> = {
      version: "0.179.0",
      auth: { status: "authenticated", type: "subscription", label: "Plus" },
    };
    const makeInstances = (mode: "local" | "remote") => ({
      [codexId]: {
        config:
          mode === "remote"
            ? {
                remoteExecutionMode: "remote",
                remoteWorkspaceUrl: "https://host.example.com",
              }
            : { remoteExecutionMode: "local" },
      },
    });

    const matrix = [
      { primary: "local", current: "remote" },
      { primary: "remote", current: "local" },
      { primary: "remote", current: "remote" },
      { primary: "local", current: "local" },
    ] as const;

    const results = matrix.map(({ primary, current }) => {
      const settingsByEnv = {
        primary: makeInstances(primary),
        current: makeInstances(current),
      };
      // Reads current environment settings (never primary), matching useEnvironmentSettings(environmentId, ...).
      return shouldFetchRemoteHostQuota({
        providerInstanceId: codexId,
        environmentProviderInstances: settingsByEnv.current,
        provider: codexProbe,
      })
        ? 1
        : 0;
    });

    expect(results).toEqual([1, 0, 1, 0]);
    expect(
      shouldFetchRemoteHostQuota({
        providerInstanceId: codexId,
        environmentProviderInstances: makeInstances("local"),
        provider: { version: "remote", auth: { status: "authenticated", label: "Remote" } },
      }),
    ).toBe(false);
  });
});

describe("host quota refresh", () => {
  const quota = {
    keyId: "fixture",
    keyName: "quota",
    enforceQuotas: true,
    todayTokens: 100,
    monthTokens: 100,
    todayRequests: 1,
    monthRequests: 1,
    dailyTokenLimit: 500,
    monthlyTokenLimit: 1000,
    maxConcurrentSessions: 2,
    activeSessions: 1,
    globalTodayTokens: 100,
    globalMonthTokens: 100,
    globalDailyTokenLimit: 500,
    globalMonthlyTokenLimit: 1000,
    avgTokensPerSec: 1,
    lastTurnTps: 1,
    cacheHitRate: 10,
    lastTurnCacheHitRate: 10,
  };
  const host = "wss://a.example.com/ws";
  const ok = { ok: true, configured: true, hostUrl: "https://a.example.com", quota };

  it("keeps the last reading across a side-chat remount without opening an idle probe", async () => {
    let calls = 0;
    const store = createHostQuotaStore(() => now);
    const target = {
      key: "a",
      host,
      read: async () => {
        calls++;
        return ok;
      },
    };
    const close = store.subscribe(() => {});
    await store.observe(target, false, 1);
    const first = store.snapshot();
    expect(first?.reading?.quota).toEqual(quota);
    close();
    const leave = store.subscribe(() => {});
    expect(store.snapshot()).toBe(first);
    await store.observe(target, false, 1);
    expect(calls).toBe(1);
    const gate = Promise.withResolvers<typeof ok>();
    await store.observe({ ...target, read: () => gate.promise }, false, 1);
    const manual = store.refresh();
    expect(store.snapshot()).toMatchObject({ status: "loading", reading: first?.reading });
    leave();
    gate.resolve({ ...ok, quota: { ...quota, todayTokens: 999 } });
    await manual;
    expect(store.snapshot()?.reading).toBe(first?.reading);
  });

  it("shares an in-flight host read, stays quiet in the background and refreshes on a stale return", async () => {
    let time = now;
    let calls = 0;
    const reader = createHostQuotaReader(
      () => {},
      () => time,
    );
    const gate = Promise.withResolvers<typeof ok>();
    const target = {
      key: "a",
      host,
      read: () => {
        calls++;
        return gate.promise;
      },
    };
    await reader.observe(target, false, 0);
    expect(calls).toBe(0);
    const first = reader.observe(target, false, 1);
    const duplicate = reader.refresh();
    expect(calls).toBe(1);
    gate.resolve(ok);
    await Promise.all([first, duplicate]);
    time += 299_999;
    await reader.observe(target, false, 2);
    expect(calls).toBe(1);
    time++;
    await reader.observe(target, false, 3);
    expect(calls).toBe(2);
    time += 86_400_000;
    await reader.observe(target, false, 3);
    await reader.observe(target, true, 0);
    await reader.observe(target, false, 0);
    expect(calls).toBe(2);
    reader.disconnect();
  });

  it("drops a changed host or configuration immediately and discards late replies", async () => {
    const states: (HostQuotaState | null)[] = [];
    const reader = createHostQuotaReader(
      (state) => states.push(state),
      () => now,
    );
    expect(remoteHostEndpoint("HTTPS://A.EXAMPLE.COM/?session=private")).toBe(host);
    const first = { key: "a:1", host, read: async () => ok };
    await reader.observe(first, false);
    expect(states.at(-1)?.reading?.quota).toBe(quota);
    const gate = Promise.withResolvers<typeof ok>();
    const signals: AbortSignal[] = [];
    const stale = reader.observe(
      {
        ...first,
        key: "a:2",
        read: (signal) => {
          signals.push(signal);
          return gate.promise;
        },
      },
      false,
    );
    expect(states.at(-1)?.reading).toBeNull();
    const other = {
      key: "b:1",
      host: "wss://b.example.com/ws",
      read: async () => {
        throw new Error("offline");
      },
    };
    await reader.observe(other, false);
    expect(signals[0]?.aborted).toBe(true);
    gate.resolve(ok);
    await stale;
    expect(states.at(-1)).toMatchObject({ key: "b:1", reading: null, status: "failed" });
    await reader.observe({ ...other, key: "b:2", read: async () => ok }, false);
    expect(states.at(-1)?.reading).toBeNull();
    reader.disconnect();
  });

  it("reads on first open, turn end and manual refresh without streaming probes", async () => {
    const states: (HostQuotaState | null)[] = [];
    const reader = createHostQuotaReader(
      (state) => states.push(state),
      () => now,
    );
    let calls = 0;
    const target = {
      key: "a",
      host,
      read: async () => {
        calls++;
        return ok;
      },
    };
    await reader.observe(target, false);
    for (let token = 0; token < 20; token++) await reader.observe({ ...target }, true);
    expect(calls).toBe(1);
    await reader.observe(target, false);
    await reader.observe(target, false);
    expect(calls).toBe(2);
    await reader.refresh();
    expect(calls).toBe(3);
    await reader.observe(
      {
        ...target,
        read: async () => {
          throw new Error("offline");
        },
      },
      false,
    );
    await reader.refresh();
    expect(states.at(-1)).toMatchObject({ reading: { quota }, status: "failed" });
    reader.disconnect();
  });
});

describe("sidebar usage overview", () => {
  it("drops the 00:00:30 window from both views when the overview opens at 00:00:46", () => {
    const start = Date.parse("2026-10-30T00:00:00.000Z");
    vi.useFakeTimers({ now: start });
    const stop = usageLimitsClock.subscribe(vi.fn());
    try {
      const providers = [
        claudeInstance({
          checkedAt: new Date(start).toISOString(),
          windows: [
            { ...limitsAt(40).windows[0]!, resetsAt: "2026-10-30T00:00:30.000Z" },
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 51,
              resetsAt: "2026-10-30T19:10:00.000Z",
            },
          ],
        }),
      ];
      const countdowns = () => {
        const time = usageLimitsClock.getSnapshot();
        const details = resolveThreadDetailsLimits(instanceId, null, providers, [], time);
        const [overview] = resolveProviderLimitSummaries({
          environmentId: EnvironmentId.make("shared-clock"),
          providers,
          sources: [],
          now: time,
          settings: undefined,
          activeInstance: instanceId,
          model: null,
        });
        const direct = details?.kind === "instance" ? details.limits.windows : [];
        const resets = direct.map((row) => formatResetsIn(row, time));
        expect(
          [overview?.session, overview?.weekly].flatMap((row) =>
            row ? [formatResetsIn(row, time)] : [],
          ),
        ).toEqual(resets);
        return resets;
      };
      expect(countdowns()).toHaveLength(2);
      vi.setSystemTime(start + 46_000);
      usageLimitsClock.refresh();
      expect(countdowns()).toEqual(["resets in 19h 9m"]);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("keeps the same stale windows and notice per provider through recovery and a transport error", async () => {
    const policy = createUsageLimitsRefreshPolicy(() => now);
    const limits = {
      ...limitsAt(40),
      windows: [
        ...limitsAt(40).windows,
        { id: "seven_day", kind: "weekly" as const, usedPercent: 51, label: "Weekly" },
      ],
    };
    const agy = {
      ...claudeInstance({
        ...unsupported,
        unavailable: { reason: "unsupported", remoteSignInRequired: true },
      }),
      driver: ProviderDriverKind.make("antigravity"),
      instanceId: ProviderInstanceId.make("agy"),
    };
    const read = (snapshot: ServerProviderUsageLimits) => {
      const providers = [claudeInstance(snapshot), agy];
      const details = resolveAllThreadDetailsProviderLimits(instanceId, null, providers, [], now);
      const overview = resolveProviderLimitSummaries({
        environmentId: EnvironmentId.make("usage"),
        providers,
        sources: [],
        now,
        settings: undefined,
        activeInstance: instanceId,
        model: null,
      });
      expect(details.map((entry) => entry.provider.instanceId)).toEqual([
        instanceId,
        agy.instanceId,
      ]);
      expect(overview[0]).toMatchObject({ session: { remaining: 60 }, weekly: { remaining: 49 } });
      const states = details.map(({ provider, resolved }, index) => {
        const direct = resolved?.kind === "instance" ? resolved.limits : null;
        const status = (value: ServerProviderUsageLimits | null) =>
          usageReadStatus(value, policy.activity(), provider.instanceId);
        expect(status(direct)).toEqual(status(overview[index]!.limits));
        expect(direct?.checkedAt).toBe(overview[index]!.limits?.checkedAt);
        return usageReadLabel(status(direct), mSource);
      });
      return states;
    };
    expect(usageLimitsStatus(agy.usageLimits!)).toBe("Not signed in on the remote host.");
    const presentation = {
      entry: { target: { label: "Remote" } },
      serverConfig: { providers: [claudeInstance(limits), { ...agy, displayName: "Antigravity" }] },
    };
    expect(collectLimitNotices(new Map([[EnvironmentId.make("usage"), presentation]]))).toEqual([
      "Antigravity: Not signed in on the remote host.",
    ]);
    expect(read({ ...limits, unavailable: { reason: "probeFailed" } })).toEqual([
      "Data not updated",
      null,
    ]);
    expect(read(limits)).toEqual([null, null]);
    await policy.run({ cooldownKey: instanceId, checkedAt }, "manual", async () => false, Boolean);
    expect(read(limits)).toEqual(["Data not updated", null]);
    expect(read({ ...limits, checkedAt: "2026-10-30T12:00:01.000Z" })).toEqual([null, null]);
  });

  it.each([
    [240, "4h"],
    [239, "3h 59m"],
    [1150, "19h 10m"],
    [8640, "6d"],
    [9660, "6d 17h"],
  ] as const)("drops zero trailing units in a %i minute limit", (minutes, value) => {
    const resetsAt = new Date(now + minutes * 60_000).toISOString();
    expect(formatResetsIn({ resetsAt }, now)).toBe(`resets in ${value}`);
  });

  it("selects the active account's binding limit and keeps model, duration and environment boundaries", () => {
    const instance = (id: string, used: number) => ({
      ...claudeInstance(limitsAt(used)),
      instanceId: ProviderInstanceId.make(id),
    });
    const active = {
      ...instance("main", 10),
      usageLimits: {
        checkedAt,
        windows: [
          ...limitsAt(10).windows,
          { id: "seven_day", kind: "weekly" as const, usedPercent: 45, label: "Week" },
          { id: "seven_day_alpha", kind: "weekly" as const, usedPercent: 75, label: "Alpha" },
          { id: "seven_day_beta", kind: "weekly" as const, usedPercent: 100, label: "Beta" },
        ],
      },
    };
    const monthly = {
      ...instance("other", 80),
      driver: codex,
      usageLimits: {
        checkedAt,
        windows: [{ id: "primary", kind: "monthly" as const, usedPercent: 80, label: "Month" }],
      },
    };
    const expired = {
      ...instance("older", 0),
      driver: ProviderDriverKind.make("antigravity"),
      usageLimits: {
        checkedAt,
        windows: limitsAt(0).windows.map((window) => ({ ...window, resetsAt: checkedAt })),
      },
    };
    const resolve = (id: string, providers: ServerProvider[]) =>
      resolveProviderLimitSummaries({
        environmentId: EnvironmentId.make(id),
        providers,
        sources: [],
        now,
        settings: undefined,
        activeInstance: active.instanceId,
        model: "claude-alpha",
      });
    const entries = resolve("a", [instance("extra", 90), active, active, monthly, expired]);
    expect(entries.map((item) => item.instanceId)).toEqual(["main", "extra", "other", "older"]);
    expect(entries[0]?.weekly?.remaining).toBe(25);
    expect(entries[2]?.weekly).toBeNull();
    expect(entries[3]?.state).toBe("expired");
    expect(usageRingSegments(entries).map((entry) => entry.remaining)).toEqual([25, 20, null]);
    const missing = { ...instance("unconfigured", 0), usageLimits: undefined };
    expect(usageRingSegments(resolve("a", [missing, instance("remote", 15)]))[0]?.remaining).toBe(
      85,
    );
    expect(
      usageRingSegments(
        resolve("a", [{ ...missing, instanceId: active.instanceId }, instance("remote", 15)]),
      )[0]?.remaining,
    ).toBeNull();
    const other = resolve("b", [instance("main", 17)]);
    expect(other[0]?.session?.remaining).toBe(83);
    expect(entries[0]?.session?.remaining).toBe(90);
    expect(resolve("a", [{ ...active, enabled: false }])).toEqual([]);
  });
});
