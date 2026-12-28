import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createUsageFocusIntent,
  createUsageLimitsVisit,
  createUsageLimitsRefreshPolicy,
  focusRefreshCooldownKey,
  isAwaitingInitialRemoteCheck,
  visibleRemoteUsageIds,
  refreshLimitsVisit,
  refreshRemoteUsage,
  refreshThreadLimits,
  REMOTE_USAGE_FOCUS_REFRESH_STALE_MS,
  selectStaleRemoteInstancesForFocusRefresh,
  usageRefreshSelectionKey,
  usageTarget,
  USAGE_ECHO_GRACE_MS,
  USAGE_FAILURE_RETRY_MS,
  type DispatchUsageRefresh,
  type UsageRefreshInput,
} from "@t3tools/client-runtime/state/usage-limits-refresh-policy";
import { createHostQuotaReader } from "@t3tools/client-runtime/state/remote-quota";
import {
  usageReadLabel,
  usageReadStatus,
} from "@t3tools/client-runtime/state/provider-limit-summary";
import { mSource } from "gt-react";

const envId = EnvironmentId.make("env-local");
const remoteClaudeId = ProviderInstanceId.make("claude-remote-1");
const localClaudeId = ProviderInstanceId.make("claude-local-1");
const remoteCodexId = ProviderInstanceId.make("codex-remote-1");
const localCodexId = ProviderInstanceId.make("codex-local-1");
const remoteAgyId = ProviderInstanceId.make("agy-remote-1");
const localAgyId = ProviderInstanceId.make("agy-local-1");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const AGY_DRIVER = ProviderDriverKind.make("antigravity");

function makeProvider(
  overrides: Partial<ServerProvider> & { readonly instanceId: ProviderInstanceId },
): ServerProvider {
  const driver = overrides.driver ?? CLAUDE_DRIVER;
  return {
    provider: driver,
    driver,
    enabled: true,
    installed: true,
    version: "2.1.353",
    status: "ready",
    auth: { status: "authenticated", email: "user@example.com" },
    checkedAt: "2026-12-27T09:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  } as ServerProvider;
}

const mockSettings = {
  providerInstances: {
    [remoteClaudeId]: {
      driver: CLAUDE_DRIVER,
      config: {
        remoteExecutionMode: "remote",
        remoteWorkspaceUrl: "wss://host",
        remoteAccountId: "acct-a",
      },
    },
    [localClaudeId]: {
      driver: CLAUDE_DRIVER,
      config: { remoteExecutionMode: "local" },
    },
    [remoteCodexId]: {
      driver: CODEX_DRIVER,
      config: {
        remoteExecutionMode: "remote",
        remoteWorkspaceUrl: "wss://host",
        remoteAccountId: "default",
      },
    },
    [localCodexId]: {
      driver: CODEX_DRIVER,
      config: { remoteExecutionMode: "local" },
    },
    [remoteAgyId]: {
      driver: AGY_DRIVER,
      enabled: true,
      usageAccess: "allowed",
      config: {
        remoteExecutionMode: "remote",
        remoteWorkspaceUrl: "wss://host",
        remoteAccountId: "work",
      },
    },
    [localAgyId]: {
      driver: AGY_DRIVER,
      config: { remoteExecutionMode: "local" },
    },
  },
} as unknown as ServerSettings;

describe("selectStaleRemoteInstancesForFocusRefresh", () => {
  const baseCheckedAt = "2026-12-27T09:00:00.000Z";
  const baseMs = Date.parse(baseCheckedAt);
  const weekly = { id: "seven_day", label: "Weekly", kind: "weekly" as const, usedPercent: 30 };

  it("shares one manual read per eligible subscription and Host, including secondary providers", async () => {
    const policy = createUsageLimitsRefreshPolicy(() => baseMs);
    const provider = makeProvider({ instanceId: remoteClaudeId });
    const environment = {
      environmentId: envId,
      settings: mockSettings,
      connected: true,
      providers: [
        provider,
        makeProvider({ instanceId: remoteCodexId, driver: CODEX_DRIVER }),
        makeProvider({
          instanceId: remoteAgyId,
          driver: AGY_DRIVER,
          auth: { status: "unauthenticated" },
        }),
      ],
    };
    const calls: UsageRefreshInput[] = [];
    const subscription = Promise.withResolvers<void>();
    const host = Promise.withResolvers<{ ok: boolean }>();
    let hostCalls = 0;
    const reader = createHostQuotaReader(
      () => {},
      () => baseMs,
    );
    await reader.observe(
      {
        key: "fixture",
        host: "wss://host/ws",
        read: () => {
          hostCalls++;
          return host.promise;
        },
      },
      false,
      0,
    );
    const dispatch: DispatchUsageRefresh = async ({ input }) => {
      calls.push(input);
      await subscription.promise;
      return { _tag: "Success", value: undefined };
    };
    const click = () => refreshThreadLimits(policy, dispatch, environment, reader.refresh);
    const first = click();
    const second = click();
    host.resolve({ ok: false });
    await reader.refresh();
    expect(policy.isRefreshing(focusRefreshCooldownKey(envId, provider, mockSettings))).toBe(true);
    subscription.resolve();
    await Promise.all([first, second]);
    expect(hostCalls).toBe(1);
    expect(calls).toEqual(
      [remoteClaudeId, remoteCodexId].map((instanceId) => ({
        limitsOnly: true,
        fresh: true,
        instanceId,
      })),
    );
    expect(policy.isRefreshing(focusRefreshCooldownKey(envId, provider, mockSettings))).toBe(false);
    reader.disconnect();
  });

  it("reads project-only subscriptions without a device-level Host target", async () => {
    const policy = createUsageLimitsRefreshPolicy(() => baseMs);
    const projectId = ProjectId.make("project-only");
    const ids = [remoteClaudeId, remoteCodexId, remoteAgyId];
    const providers = ids.map((instanceId) =>
      makeProvider({ instanceId, driver: mockSettings.providerInstances[instanceId]!.driver }),
    );
    const settings = {
      ...mockSettings,
      providerInstances: Object.fromEntries(
        ids.map((id) => [id, { ...mockSettings.providerInstances[id]!, enabled: false }]),
      ),
      projectSettingsOverrides: {
        [projectId]: {
          providerInstances: Object.fromEntries(ids.map((id) => [id, { enabled: true }])),
        },
      },
    };
    const env = { environmentId: envId, projectId, settings, providers, connected: true };
    const focus = policy.focusIntent;
    expect(focus.consume([{ ...env, projectId: null }], true, policy)).toEqual([]);
    expect(focus.consume([env], false, policy).map((target) => target.instanceId)).toEqual(ids);
    const calls: UsageRefreshInput[] = [];
    await refreshThreadLimits(
      policy,
      async ({ input }) => {
        calls.push(input);
        return { _tag: "Success", value: undefined };
      },
      env,
    );
    expect(calls.map((call) => call.instanceId)).toEqual(ids);
  });

  it("waits for the saved account and the new live generation, ignoring rebuilds and metadata updates", () => {
    const policy = createUsageLimitsRefreshPolicy(() => baseMs);
    const provider = makeProvider({
      instanceId: remoteClaudeId,
      remoteConfigurationId: "a",
      usageLimits: { checkedAt: baseCheckedAt, windows: [weekly] },
    });
    const env = {
      environmentId: envId,
      settings: mockSettings,
      providers: [provider],
      connected: true,
    };
    const previous = mockSettings.providerInstances[remoteClaudeId]!;
    const changed = {
      ...previous,
      config: {
        remoteExecutionMode: "remote",
        remoteWorkspaceUrl: "wss://host",
        remoteAccountId: "acct-b",
      },
    };
    const settings = { ...mockSettings, providerInstances: { [remoteClaudeId]: changed } };
    const focus = policy.focusIntent;
    expect(focus.consume([env], true, policy)).toEqual([]);
    policy.bindingSaved({
      environmentId: envId,
      instanceId: remoteClaudeId,
      previous,
      submitted: changed,
      confirmed: changed,
      previousConfigurationId: "a",
    });
    expect(focus.consume([env], false, policy)).toEqual([]);
    expect(focus.consume([{ ...env, settings }], false, policy)).toEqual([]);
    const ready = makeProvider({ instanceId: remoteClaudeId, remoteConfigurationId: "b" });
    const live = { ...env, settings, providers: [ready] };
    expect(
      focus.consume([{ ...live, providers: [{ ...ready, installed: false }] }], false, policy),
    ).toEqual([]);
    expect(focus.consume([live], false, policy)).toHaveLength(1);
    expect(focus.consume([live], false, policy)).toEqual([]);
    const renamed = { ...changed, displayName: "renamed" };
    policy.bindingSaved({
      environmentId: envId,
      instanceId: remoteClaudeId,
      previous: changed,
      submitted: renamed,
      confirmed: renamed,
      previousConfigurationId: "b",
    });
    expect(focus.consume([{ ...live, connected: false }], false, policy)).toEqual([]);
    expect(
      focus.consume(
        [{ ...live, providers: [{ ...ready, remoteConfigurationId: "c" }] }],
        false,
        policy,
      ),
    ).toEqual([]);
    for (const patch of [
      { remoteWorkspaceUrl: "wss://new.example/ws" },
      { remoteDeviceId: "new-device" },
      { remotePairingToken: "fixture-rotated" },
    ]) {
      const submitted = { ...changed, config: { ...changed.config, ...patch } };
      policy.bindingSaved({
        environmentId: envId,
        instanceId: remoteClaudeId,
        previous: changed,
        submitted,
        confirmed: submitted,
        previousConfigurationId: "b",
      });
      const rebound = {
        ...live,
        settings: { ...settings, providerInstances: { [remoteClaudeId]: submitted } },
      };
      expect(focus.consume([rebound], false, policy)).toEqual([]);
      const reconnected = { ...rebound, providers: [{ ...ready, remoteConfigurationId: "c" }] };
      expect(focus.consume([reconnected], false, policy)).toHaveLength(1);
      expect(focus.consume([reconnected], false, policy)).toEqual([]);
    }
  });

  it("recovers once at 15 seconds only for an active transient failure with no reading", async () => {
    for (const outcome of [
      "success",
      "failure",
      "blur",
      "denied",
      "resolved",
      "replaced",
      "unsupported",
    ]) {
      let now = baseMs;
      let calls = 0;
      const policy = createUsageLimitsRefreshPolicy(() => now);
      const provider = makeProvider({ instanceId: remoteClaudeId });
      const env = {
        environmentId: envId,
        settings: mockSettings,
        providers: [provider],
        connected: true,
      };
      const dispatch: DispatchUsageRefresh = async ({ input }) => {
        calls++;
        expect(input.recoverFromFailedAt).toBe(calls === 2 ? baseCheckedAt : undefined);
        if (calls === 2) {
          const key = focusRefreshCooldownKey(envId, provider, mockSettings);
          expect(policy.activity().refreshing.has(key)).toBe(true);
          expect(usageReadStatus(undefined, policy.activity(), key)).toBe("retrying");
        }
        return {
          _tag: "Success",
          value: {
            failedUsageInstanceIds: outcome === "success" && calls === 2 ? [] : [remoteClaudeId],
          },
        };
      };
      policy.setFocused(true);
      const [initial] = policy.focusIntent.consume([env], true, policy);
      await refreshRemoteUsage(policy, dispatch, initial!, "focus");
      const failed = makeProvider({
        instanceId: remoteClaudeId,
        ...(outcome === "replaced" ? { remoteConfigurationId: "another" } : {}),
        ...(outcome === "denied" ? { auth: { status: "unauthenticated" } } : {}),
        usageLimits: {
          checkedAt: baseCheckedAt,
          windows: outcome === "resolved" ? [weekly] : [],
          unavailable: {
            reason: outcome === "unsupported" ? "unsupported" : "probeFailed",
            ...(outcome === "success" || outcome === "failure"
              ? { failure: { origin: "host" as const, checkedAt: baseCheckedAt } }
              : {}),
          },
        },
      });
      const current = { ...env, providers: [failed] };
      expect(policy.nextWake()).toBe(baseMs + USAGE_FAILURE_RETRY_MS);
      expect(policy.activity().recovering.has(initial!.cooldownKey)).toBe(true);
      if (outcome === "blur") policy.setFocused(false);
      now += USAGE_FAILURE_RETRY_MS - 1;
      expect(policy.settle([current])).toEqual([]);
      const label = () =>
        usageReadLabel(
          usageReadStatus(failed.usageLimits, policy.activity(), initial!.cooldownKey),
          mSource,
        );
      if (outcome === "success" || outcome === "failure") expect(label()).toBe("Retrying…");
      now++;
      for (const target of policy.settle([current])) {
        await refreshRemoteUsage(policy, dispatch, target, "recovery");
      }
      if (outcome === "failure") expect(label()).toBe("Unavailable");
      expect(calls).toBe(outcome === "success" || outcome === "failure" ? 2 : 1);
      expect(policy.activity().recovering.size).toBe(0);
      expect(policy.nextWake()).toBe(Infinity);
      now += 86_400_000;
      expect(policy.settle([current])).toEqual([]);
      expect(policy.focusIntent.consume([current], false, policy)).toEqual([]);
    }
  });

  it("follows the first confirmed identity through a failed echo without transferring an existing identity", async () => {
    for (const account of [undefined, "known"]) {
      let now = baseMs;
      const policy = createUsageLimitsRefreshPolicy(() => now);
      const original = makeProvider({
        instanceId: remoteClaudeId,
        auth: {
          status: "authenticated",
          ...(account ? { remoteAccountFingerprint: account } : {}),
        },
      });
      const environment = {
        environmentId: envId,
        connected: true,
        providers: [original],
        settings: mockSettings,
      };
      const next = makeProvider({
        instanceId: remoteClaudeId,
        auth: { status: "authenticated", remoteAccountFingerprint: "confirmed" },
        usageLimits: {
          checkedAt: baseCheckedAt,
          windows: [],
          unavailable: { reason: "probeFailed" },
        },
      });
      const updated = { ...environment, providers: [next] };
      policy.setFocused(true);
      const [initial] = policy.focusIntent.consume([environment], true, policy);
      await refreshRemoteUsage(
        policy,
        async () => ({
          _tag: "Success",
          value: { failedUsageInstanceIds: [remoteClaudeId] },
        }),
        initial!,
        "focus",
      );
      expect(policy.settle([updated])).toEqual([]);
      const key = focusRefreshCooldownKey(envId, next, mockSettings);
      expect(policy.activity().recovering.has(key)).toBe(account === undefined);
      now += USAGE_FAILURE_RETRY_MS;
      expect(policy.settle([updated]).map((target) => target.checkedAt)).toEqual(
        account === undefined ? [baseCheckedAt] : [],
      );
    }
  });

  it("holds loading through the RPC-to-snapshot gap and releases it on the matching echo or deadline", async () => {
    let now = baseMs;
    const policy = createUsageLimitsRefreshPolicy(() => now);
    const provider = makeProvider({
      instanceId: remoteClaudeId,
      usageLimits: {
        checkedAt: baseCheckedAt,
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    });
    const env = {
      environmentId: envId,
      settings: mockSettings,
      providers: [provider],
      connected: true,
      readConfig: () => ({ providers: [provider], settings: mockSettings }),
    };
    const target = usageTarget(env, provider);
    await policy.run(target, "manual", async () => true, Boolean);
    now += 400;
    policy.settle([env]);
    expect(policy.isRefreshing(target.cooldownKey)).toBe(true);
    policy.settle([
      {
        ...env,
        providers: [
          {
            ...provider,
            usageLimits: {
              checkedAt: new Date(now).toISOString(),
              windows: [weekly],
            },
          },
        ],
      },
    ]);
    expect(policy.isRefreshing(target.cooldownKey)).toBe(false);
    await policy.run(target, "manual", async () => true, Boolean);
    now = policy.nextWake();
    expect(Number.isFinite(now)).toBe(true);
    policy.settle([env]);
    expect(policy.isRefreshing(target.cooldownKey)).toBe(false);
  });

  it.each(["account", "failure"])(
    "cancels the first recovery when the confirmed %s changes",
    async (change) => {
      let now = baseMs;
      const policy = createUsageLimitsRefreshPolicy(() => now);
      const initial = makeProvider({
        instanceId: remoteClaudeId,
        auth: { status: "authenticated" },
      });
      const env = {
        environmentId: envId,
        settings: mockSettings,
        connected: true,
        providers: [initial],
      };
      const withFailure = (profile: string, checkedAt: string) => ({
        ...env,
        providers: [
          makeProvider({
            instanceId: remoteClaudeId,
            auth: { status: "authenticated", remoteAccountFingerprint: profile },
            usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
          }),
        ],
      });
      policy.setFocused(true);
      await refreshRemoteUsage(
        policy,
        async () => ({
          _tag: "Success",
          value: { failedUsageInstanceIds: [remoteClaudeId] },
        }),
        usageTarget(env, initial),
        "focus",
      );
      expect(policy.settle([withFailure("a", baseCheckedAt)])).toEqual([]);
      const replaced =
        change === "account"
          ? withFailure("b", baseCheckedAt)
          : withFailure("a", new Date(now + 1000).toISOString());
      now += USAGE_FAILURE_RETRY_MS;
      expect(policy.settle([replaced])).toEqual([]);
      expect(policy.activity().recovering.size).toBe(0);
    },
  );

  it("keeps loading when the RPC registry is ahead of the rendered snapshot and recovers a failed echo", async () => {
    let now = baseMs;
    const policy = createUsageLimitsRefreshPolicy(() => now);
    policy.setFocused(true);
    const provider = makeProvider({ instanceId: remoteClaudeId });
    const failed = makeProvider({
      instanceId: remoteClaudeId,
      usageLimits: {
        checkedAt: baseCheckedAt,
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    });
    const env = {
      environmentId: envId,
      settings: mockSettings,
      connected: true,
      providers: [provider],
      readConfig: () => ({ providers: [failed], settings: mockSettings }),
    };
    const target = usageTarget(env, provider);
    await refreshRemoteUsage(
      policy,
      async () => ({ _tag: "Success", value: undefined }),
      target,
      "focus",
    );
    policy.settle([env]);
    expect(policy.isRefreshing(target.cooldownKey)).toBe(true);
    const echo = { ...env, providers: [failed] };
    policy.settle([echo]);
    expect(policy.isRefreshing(target.cooldownKey)).toBe(false);
    now += USAGE_FAILURE_RETRY_MS;
    expect(policy.settle([echo])).toHaveLength(1);
    expect(policy.settle([echo])).toEqual([]);
    expect(policy.nextWake()).toBe(Infinity);
  });

  it("refreshes once on first visible readiness, then stays idle across 24 hours of updates", async () => {
    let now = baseMs;
    const policy = createUsageLimitsRefreshPolicy(() => now);
    const intent = createUsageFocusIntent();
    const providers = [
      makeProvider({ instanceId: remoteClaudeId }),
      makeProvider({
        instanceId: remoteCodexId,
        driver: CODEX_DRIVER,
        usageLimits: { checkedAt: baseCheckedAt, windows: [] },
      }),
      makeProvider({
        instanceId: remoteAgyId,
        driver: AGY_DRIVER,
        usageLimits: {
          checkedAt: baseCheckedAt,
          windows: [{ ...weekly, resetsAt: baseCheckedAt }],
        },
      }),
    ];
    const ready = { environmentId: envId, connected: true, providers, settings: mockSettings };
    expect(intent.consume([ready], false, policy)).toEqual([]);
    expect(intent.consume([], true, policy)).toEqual([]);
    expect(intent.consume([{ ...ready, connected: false }], false, policy)).toEqual([]);
    const first = intent.consume([ready], false, policy);
    expect(first.map((target) => target.instanceId)).toEqual([
      remoteClaudeId,
      remoteCodexId,
      remoteAgyId,
    ]);
    const gate = Promise.withResolvers<void>();
    const calls: UsageRefreshInput[] = [];
    const dispatch: DispatchUsageRefresh = async ({ input }) => {
      calls.push(input);
      await gate.promise;
      return { _tag: "Success", value: undefined };
    };
    const refreshes = first.flatMap((target) => [
      refreshRemoteUsage(policy, dispatch, target, "focus"),
      refreshRemoteUsage(policy, dispatch, target, "manual"),
    ]);
    expect(first.every(({ cooldownKey }) => policy.isRefreshing(cooldownKey))).toBe(true);
    gate.resolve();
    await Promise.all(refreshes);
    expect(first.some(({ cooldownKey }) => policy.isRefreshing(cooldownKey))).toBe(false);
    expect(calls).toEqual(
      providers.map(({ instanceId }) => ({ instanceId, limitsOnly: true, fresh: true })),
    );
    expect(intent.consume([ready], true, policy)).toEqual([]);
    for (let tick = 0; tick < 288; tick++) {
      now += 300_000;
      expect(intent.consume([{ ...ready, connected: tick % 12 !== 0 }], false, policy)).toEqual([]);
    }
    expect(calls).toHaveLength(3);
    expect(intent.consume([ready], true, policy)).toHaveLength(3);
  });

  it("honors partial expiry and checks a restored reading at five minutes on a real return", () => {
    let now = baseMs;
    const policy = createUsageLimitsRefreshPolicy(() => now);
    const intent = createUsageFocusIntent();
    const provider = makeProvider({
      instanceId: remoteClaudeId,
      usageLimits: {
        checkedAt: baseCheckedAt,
        windows: [
          { ...weekly, id: "five_hour", kind: "session", resetsAt: baseCheckedAt },
          { ...weekly, resetsAt: "2026-12-28T09:00:00.000Z" },
        ],
      },
    });
    const env = {
      environmentId: envId,
      providers: [provider],
      settings: mockSettings,
      connected: true,
    };
    expect(intent.consume([env], true, policy)).toEqual([]);
    now += REMOTE_USAGE_FOCUS_REFRESH_STALE_MS - 1;
    expect(intent.consume([env], true, policy)).toEqual([]);
    now++;
    expect(intent.consume([env], false, policy)).toEqual([]);
    expect(intent.consume([env], true, policy)).toHaveLength(1);
  });

  it("refreshes a newly reset window on return without probing at the reset time", async () => {
    let now = baseMs;
    const policy = createUsageLimitsRefreshPolicy(() => now);
    const provider = makeProvider({ instanceId: remoteClaudeId });
    const env = {
      environmentId: envId,
      providers: [provider],
      settings: mockSettings,
      connected: true,
    };
    const [target] = policy.focusIntent.consume([env], true, policy);
    await policy.run(target!, "focus", async () => true, Boolean);
    const updated = {
      ...provider,
      usageLimits: {
        checkedAt: baseCheckedAt,
        windows: [{ ...weekly, resetsAt: "2026-12-27T09:01:00.000Z" }],
      },
    };
    const loaded = { ...env, providers: [updated] };
    now += 60_000;
    expect(policy.focusIntent.consume([loaded], false, policy)).toEqual([]);
    expect(policy.focusIntent.consume([loaded], true, policy)).toHaveLength(1);
    expect(policy.focusIntent.consume([env], true, policy)).toEqual([]);
  });

  it("selects stale ready remote Claude, Codex, and Antigravity instances past the 5-minute threshold while excluding local instances", async () => {
    const remoteClaude = makeProvider({
      instanceId: remoteClaudeId,
      driver: CLAUDE_DRIVER,
      usageLimits: { checkedAt: baseCheckedAt, windows: [weekly] },
    });
    const localClaude = makeProvider({
      instanceId: localClaudeId,
      driver: CLAUDE_DRIVER,
      usageLimits: { checkedAt: baseCheckedAt, windows: [] },
    });
    const remoteCodex = makeProvider({
      instanceId: remoteCodexId,
      driver: CODEX_DRIVER,
      usageLimits: { checkedAt: baseCheckedAt, windows: [weekly] },
    });
    const localCodex = makeProvider({
      instanceId: localCodexId,
      driver: CODEX_DRIVER,
      usageLimits: { checkedAt: baseCheckedAt, windows: [] },
    });
    const remoteAgy = makeProvider({
      instanceId: remoteAgyId,
      driver: AGY_DRIVER,
      usageLimits: { checkedAt: baseCheckedAt, windows: [weekly] },
    });
    const localAgy = makeProvider({
      instanceId: localAgyId,
      driver: AGY_DRIVER,
      usageLimits: { checkedAt: baseCheckedAt, windows: [] },
    });
    const disabledRemoteCodex = makeProvider({
      instanceId: ProviderInstanceId.make("codex-remote-disabled"),
      driver: CODEX_DRIVER,
      enabled: false,
      version: "remote",
      usageLimits: { checkedAt: baseCheckedAt, windows: [] },
    });

    const allProviders = [
      remoteClaude,
      localClaude,
      remoteCodex,
      localCodex,
      remoteAgy,
      localAgy,
      disabledRemoteCodex,
    ];

    expect(
      selectStaleRemoteInstancesForFocusRefresh({
        environments: [
          {
            environmentId: envId,
            connected: true,
            settings: mockSettings,
            providers: allProviders,
          },
        ],
        policy: createUsageLimitsRefreshPolicy(
          () => baseMs + REMOTE_USAGE_FOCUS_REFRESH_STALE_MS - 1,
        ),
      }),
    ).toEqual([]);

    expect(
      selectStaleRemoteInstancesForFocusRefresh({
        environments: [
          {
            environmentId: envId,
            connected: true,
            settings: mockSettings,
            providers: allProviders,
          },
        ],
        policy: createUsageLimitsRefreshPolicy(() => baseMs + REMOTE_USAGE_FOCUS_REFRESH_STALE_MS),
      }),
    ).toMatchObject([
      {
        environmentId: envId,
        instanceId: remoteClaudeId,
        cooldownKey: focusRefreshCooldownKey(envId, remoteClaude, mockSettings),
        checkedAt: baseCheckedAt,
      },
      {
        environmentId: envId,
        instanceId: remoteCodexId,
        cooldownKey: focusRefreshCooldownKey(envId, remoteCodex, mockSettings),
        checkedAt: baseCheckedAt,
      },
      {
        environmentId: envId,
        instanceId: remoteAgyId,
        cooldownKey: focusRefreshCooldownKey(envId, remoteAgy, mockSettings),
        checkedAt: baseCheckedAt,
      },
    ]);

    // 5-minute per-instance cooldown throttles recently refreshed Codex while still refreshing stale Claude & Antigravity.
    const staleNow = baseMs + REMOTE_USAGE_FOCUS_REFRESH_STALE_MS + 30_000;
    const policy = createUsageLimitsRefreshPolicy(() => staleNow);
    await policy.run(
      { cooldownKey: focusRefreshCooldownKey(envId, remoteCodex, mockSettings) },
      "focus",
      async () => true,
      Boolean,
    );
    expect(
      selectStaleRemoteInstancesForFocusRefresh({
        environments: [
          {
            environmentId: envId,
            connected: true,
            settings: mockSettings,
            providers: allProviders,
          },
        ],
        policy,
      }).map((item) => item.instanceId),
    ).toEqual([remoteClaudeId, remoteAgyId]);
  });

  it("scopes cooldown by remoteAccountId even without email (R17-P2-07) and retries failures separately", async () => {
    const noEmailFailed = makeProvider({
      instanceId: remoteClaudeId,
      driver: CLAUDE_DRIVER,
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt: baseCheckedAt,
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    });
    const settingsAcctB = {
      providerInstances: {
        [remoteClaudeId]: {
          driver: CLAUDE_DRIVER,
          config: {
            remoteExecutionMode: "remote",
            remoteWorkspaceUrl: "wss://host",
            remoteAccountId: "acct-b",
          },
        },
      },
    } as unknown as ServerSettings;

    expect(
      selectStaleRemoteInstancesForFocusRefresh({
        environments: [
          {
            environmentId: envId,
            connected: true,
            settings: mockSettings,
            providers: [noEmailFailed],
          },
        ],
        policy: createUsageLimitsRefreshPolicy(() => baseMs + USAGE_FAILURE_RETRY_MS - 1),
      }),
    ).toEqual([]);

    // Past 5 min: switching from acct-a to acct-b without email gets a distinct cooldown key.
    const staleNow = baseMs + REMOTE_USAGE_FOCUS_REFRESH_STALE_MS + 10_000;
    const policy = createUsageLimitsRefreshPolicy(() => staleNow);
    await policy.run(
      { cooldownKey: focusRefreshCooldownKey(envId, noEmailFailed, mockSettings) },
      "focus",
      async () => true,
      Boolean,
    );
    expect(
      selectStaleRemoteInstancesForFocusRefresh({
        environments: [
          {
            environmentId: envId,
            connected: true,
            settings: settingsAcctB,
            providers: [noEmailFailed],
          },
        ],
        policy,
      }),
    ).toMatchObject([
      {
        environmentId: envId,
        instanceId: remoteClaudeId,
        cooldownKey: focusRefreshCooldownKey(envId, noEmailFailed, settingsAcctB),
        failed: true,
        checkedAt: baseCheckedAt,
      },
    ]);

    // Subpath host URL normalization matches runtime semantics and preserves path case (R18-P2-05).
    const subpathHttp = {
      providerInstances: {
        [remoteClaudeId]: {
          driver: CLAUDE_DRIVER,
          config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: "https://one.invalid/t3" },
        },
      },
    } as unknown as ServerSettings;
    const subpathWs = {
      providerInstances: {
        [remoteClaudeId]: {
          driver: CLAUDE_DRIVER,
          config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: "wss://one.invalid/t3/ws" },
        },
      },
    } as unknown as ServerSettings;
    const subpathUpper = {
      providerInstances: {
        [remoteClaudeId]: {
          driver: CLAUDE_DRIVER,
          config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: "wss://one.invalid/T3/ws" },
        },
      },
    } as unknown as ServerSettings;
    expect(focusRefreshCooldownKey(envId, noEmailFailed, subpathHttp)).toBe(
      focusRefreshCooldownKey(envId, noEmailFailed, subpathWs),
    );
    expect(focusRefreshCooldownKey(envId, noEmailFailed, subpathWs)).not.toBe(
      focusRefreshCooldownKey(envId, noEmailFailed, subpathUpper),
    );
  });

  it("keeps the configured Codex row through startup without making it eligible for a probe", () => {
    const ready = makeProvider({ instanceId: remoteCodexId, driver: CODEX_DRIVER });
    const pending = makeProvider({
      ...ready,
      status: "warning",
      installed: false,
      version: null,
      auth: { status: "unknown" },
      message: "Codex provider status has not been checked in this session yet.",
    });
    const env = {
      environmentId: envId,
      settings: mockSettings,
      connected: true,
      providers: [pending],
    };
    const policy = createUsageLimitsRefreshPolicy(() => baseMs);
    expect([...visibleRemoteUsageIds(env)]).toEqual([remoteCodexId]);
    expect(policy.focusIntent.consume([env], true, policy)).toEqual([]);
    const loaded = { ...env, providers: [ready] };
    expect(visibleRemoteUsageIds(loaded)).toEqual(visibleRemoteUsageIds(env));
    expect(policy.focusIntent.consume([loaded], false, policy)).toHaveLength(1);
  });

  it("distinguishes genuinely initializing placeholder snapshots from settled error/warning failures (R19-P0-01)", () => {
    expect(
      isAwaitingInitialRemoteCheck({
        status: "warning",
        version: null,
        usageLimits: undefined,
        auth: { status: "unknown" },
      }),
    ).toBe(true);

    // Host unreachable (status: error) or unavailable warning must NOT remain pending.
    expect(
      isAwaitingInitialRemoteCheck({
        status: "error",
        version: null,
        usageLimits: undefined,
        auth: { status: "unknown" },
      }),
    ).toBe(false);
    expect(
      isAwaitingInitialRemoteCheck({
        status: "warning",
        version: null,
        usageLimits: undefined,
        auth: { status: "unknown" },
        unavailableReason: "Remote engine unavailable",
      }),
    ).toBe(false);
  });

  it("skips duplicate automatic Limits refresh for remote Claude, Codex, and Antigravity freshly refreshed via focus return (R21-P2-03)", async () => {
    const freshCheckedAt = "2026-12-27T09:10:00.000Z";
    const freshMs = Date.parse(freshCheckedAt);
    const providers = [
      makeProvider({
        instanceId: remoteClaudeId,
        driver: CLAUDE_DRIVER,
        usageLimits: { checkedAt: freshCheckedAt, windows: [weekly] },
      }),
      makeProvider({
        instanceId: remoteCodexId,
        driver: CODEX_DRIVER,
        usageLimits: { checkedAt: freshCheckedAt, windows: [weekly] },
      }),
      makeProvider({
        instanceId: remoteAgyId,
        driver: AGY_DRIVER,
        usageLimits: { checkedAt: freshCheckedAt, windows: [weekly] },
      }),
    ];

    for (const provider of providers) {
      let now = freshMs;
      const policy = createUsageLimitsRefreshPolicy(() => now);
      const target = usageTarget(
        { environmentId: envId, settings: mockSettings, providers, connected: true },
        provider,
      );
      expect(
        await policy.run({ ...target, checkedAt: undefined }, "focus", async () => true, Boolean),
      ).toBe(true);
      now += 30_000;
      expect(policy.shouldRefresh(target, "visit")).toBe(false);
      now = freshMs + REMOTE_USAGE_FOCUS_REFRESH_STALE_MS;
      expect(policy.shouldRefresh(target, "visit")).toBe(true);
    }
  });

  it("stays idle for 24 hours and consumes one real return including a first-session warning and a cleared account", async () => {
    let time = baseMs;
    const policy = createUsageLimitsRefreshPolicy(() => time);
    const intent = createUsageFocusIntent();
    const providers = [
      makeProvider({
        instanceId: remoteClaudeId,
        usageLimits: { checkedAt: baseCheckedAt, windows: [] },
      }),
      makeProvider({
        instanceId: remoteCodexId,
        driver: CODEX_DRIVER,
        usageLimits: { checkedAt: baseCheckedAt, windows: [] },
      }),
      makeProvider({
        instanceId: remoteAgyId,
        driver: AGY_DRIVER,
        status: "warning",
        version: null,
        auth: { status: "unknown" },
      }),
    ];
    const env = { environmentId: envId, providers, connected: true, settings: mockSettings };
    for (let tick = 1; tick <= 288; tick++) {
      time += 300_000;
      expect(intent.consume([{ ...env, connected: tick % 12 !== 0 }], false, policy)).toEqual([]);
    }
    expect(intent.consume([{ ...env, connected: false }], true, policy)).toEqual([]);
    const returning = intent.consume([env], false, policy);
    expect(returning.map((item) => item.instanceId)).toEqual([
      remoteClaudeId,
      remoteCodexId,
      remoteAgyId,
    ]);
    const calls: UsageRefreshInput[] = [];
    const dispatch: DispatchUsageRefresh = async ({ input }) => {
      calls.push(input);
      return { _tag: "Success", value: undefined };
    };
    await Promise.all(
      returning.map((target) => refreshRemoteUsage(policy, dispatch, target, "focus")),
    );
    expect(calls.map((call) => call.fresh)).toEqual([true, true, true]);
    await refreshLimitsVisit(policy, dispatch, env, true);
    expect(calls).toHaveLength(4);
    expect(calls[3]?.instanceId).toBeUndefined();
    expect(calls[3]?.excludeInstanceIds).toHaveLength(3);
    expect(intent.consume([env], true, policy)).toEqual([]);
    const changed = makeProvider({
      instanceId: remoteAgyId,
      driver: AGY_DRIVER,
      auth: { status: "authenticated", email: "second@example.com" },
    });
    expect(intent.consume([{ ...env, providers: [changed] }], true, policy)).toHaveLength(1);
    for (const unavailable of [
      { ...changed, auth: { status: "unauthenticated" as const } },
      { ...changed, installed: false },
      {
        ...changed,
        usageLimits: { checkedAt: baseCheckedAt, windows: [], needsUsageAccess: true as const },
      },
    ]) {
      expect(intent.consume([{ ...env, providers: [unavailable] }], true, policy)).toEqual([]);
    }
    const denied = {
      ...mockSettings,
      providerInstances: {
        [remoteAgyId]: {
          ...mockSettings.providerInstances[remoteAgyId]!,
          usageAccess: "denied" as const,
        },
      },
    };
    expect(
      intent.consume([{ ...env, providers: [changed], settings: denied }], true, policy),
    ).toEqual([]);
  });

  it("keeps each configuration in flight independently and distinguishes failure backoff from an unreflected success", async () => {
    let now = baseMs + 600_000;
    const policy = createUsageLimitsRefreshPolicy(() => now);
    const provider = makeProvider({
      instanceId: remoteClaudeId,
      usageLimits: { checkedAt: baseCheckedAt, windows: [] },
    });
    const env = {
      environmentId: envId,
      settings: mockSettings,
      providers: [provider],
      connected: true,
    };
    const first = usageTarget(env, { ...provider, remoteConfigurationId: "first" });
    const second = usageTarget(env, { ...provider, remoteConfigurationId: "second" });
    expect(first.cooldownKey).not.toBe(second.cooldownKey);
    const gate = Promise.withResolvers<boolean>();
    const old = policy.run(first, "focus", async () => true, Boolean);
    const pending = policy.run(second, "focus", () => gate.promise, Boolean);
    await old;
    expect(policy.shouldRefresh(second, "visit")).toBe(false);
    expect(policy.shouldRefresh(first, "visit")).toBe(false);
    expect(policy.shouldRefresh({ ...first, checkedAt: "2026-12-27T08:58:00.000Z" }, "visit")).toBe(
      false,
    );
    now += USAGE_ECHO_GRACE_MS;
    expect(policy.shouldRefresh(first, "visit")).toBe(true);
    gate.resolve(false);
    await pending;
    expect(policy.shouldRefresh(second, "focus")).toBe(false);
    now += USAGE_FAILURE_RETRY_MS;
    expect(policy.shouldRefresh(second, "focus")).toBe(true);
    expect(policy.shouldRefresh(first, "focus")).toBe(false);
    const result = await refreshLimitsVisit(policy, async () => ({ _tag: "Failure" }), env, true);
    expect(result).toBe(false);
    now += USAGE_FAILURE_RETRY_MS;
    expect(policy.shouldRefresh(usageTarget(env, provider), "visit")).toBe(true);
    const key = (excluded: ProviderInstanceId[]) =>
      usageRefreshSelectionKey(envId, [provider], mockSettings, undefined, excluded);
    expect(key([remoteClaudeId])).not.toBe(key([remoteCodexId]));
    expect(key([remoteClaudeId, remoteCodexId])).toBe(
      key([remoteCodexId, remoteClaudeId, remoteClaudeId]),
    );
  });
  it("uses the version at acknowledgement and gives a later failure its own short backoff", async () => {
    let now = baseMs + 900_000;
    const policy = createUsageLimitsRefreshPolicy(() => now);
    const original = makeProvider({
      instanceId: remoteClaudeId,
      usageLimits: { checkedAt: baseCheckedAt, windows: [] },
    });
    let provider = original;
    const env = {
      environmentId: envId,
      settings: mockSettings,
      connected: true,
      providers: [original],
      readConfig: () => ({ providers: [provider], settings: mockSettings }),
    };
    const gate = Promise.withResolvers<boolean>();
    const refresh = policy.run(usageTarget(env, original), "focus", () => gate.promise, Boolean);
    provider = {
      ...original,
      usageLimits: { checkedAt: new Date(baseMs + 60_000).toISOString(), windows: [] },
    };
    gate.resolve(true);
    await refresh;
    expect(policy.shouldRefresh(usageTarget(env, provider), "visit")).toBe(false);
    const failed = usageTarget(env, {
      ...provider,
      usageLimits: {
        checkedAt: new Date(now).toISOString(),
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    });
    expect(policy.shouldRefresh(failed, "focus")).toBe(false);
    now += USAGE_FAILURE_RETRY_MS;
    expect(policy.shouldRefresh(failed, "focus")).toBe(true);
    expect(policy.shouldRefresh(usageTarget(env, provider), "visit")).toBe(true);
  });

  it("remembers a missing initial snapshot once and never re-arms a visit on an idle reconnect", async () => {
    let now = baseMs;
    const policy = createUsageLimitsRefreshPolicy(() => now);
    const visit = createUsageLimitsVisit();
    const focus = createUsageFocusIntent();
    const settings = {
      ...mockSettings,
      providerInstances: { [remoteAgyId]: mockSettings.providerInstances[remoteAgyId]! },
    };
    const missing = { environmentId: envId, settings, providers: [], connected: true };
    const checking = {
      ...missing,
      providers: [
        makeProvider({
          driver: AGY_DRIVER,
          instanceId: remoteAgyId,
          status: "warning",
          installed: false,
          version: null,
          auth: { status: "unknown" },
        }),
      ],
    };
    const ready = {
      ...missing,
      providers: [{ ...checking.providers[0]!, installed: true }],
    };
    const calls: UsageRefreshInput[] = [];
    const dispatch: DispatchUsageRefresh = async ({ input }) => {
      calls.push(input);
      return { _tag: "Success", value: undefined };
    };
    expect(focus.consume([missing], true, policy)).toEqual([]);
    expect(focus.consume([checking], false, policy)).toEqual([]);
    expect(focus.consume([ready], false, policy).map((target) => target.instanceId)).toEqual([
      remoteAgyId,
    ]);
    expect(focus.consume([ready], false, policy)).toEqual([]);
    await visit(policy, dispatch, missing, true, false);
    await visit(policy, dispatch, checking, true, false);
    const first = visit(policy, dispatch, ready, true, false);
    const second = visit(policy, dispatch, ready, true, false);
    await Promise.all([first, second]);
    expect(calls).toEqual([
      { limitsOnly: true, fresh: false, excludeInstanceIds: [remoteAgyId] },
      { limitsOnly: true, fresh: true, instanceId: remoteAgyId },
    ]);
    now += 86_400_000;
    for (const env of [missing, checking, ready]) await visit(policy, dispatch, env, true, false);
    expect(calls).toHaveLength(2);
    expect(focus.consume([ready], false, policy)).toEqual([]);
    expect(focus.consume([ready], true, policy)).toHaveLength(1);
  });

  it("ignores a late success for a replaced account and keeps a newer failed visit retryable", async () => {
    let now = baseMs;
    const policy = createUsageLimitsRefreshPolicy(() => now);
    const visit = createUsageLimitsVisit();
    const a = makeProvider({ instanceId: remoteClaudeId, remoteConfigurationId: "a" });
    const b = { ...a, remoteConfigurationId: "b" };
    const env = { environmentId: envId, providers: [a], connected: true, settings: mockSettings };
    const current = { ...env, providers: [b] };
    const gate = Promise.withResolvers<Awaited<ReturnType<DispatchUsageRefresh>>>();
    let calls = 0;
    const previous = visit(
      policy,
      async ({ input }) =>
        input.instanceId ? gate.promise : { _tag: "Success", value: undefined },
      env,
      true,
      false,
    );
    await visit(policy, async () => ({ _tag: "Failure" }), current, false, false);
    gate.resolve({ _tag: "Success", value: undefined });
    await previous;
    now += USAGE_FAILURE_RETRY_MS;
    await visit(
      policy,
      async () => {
        calls += 1;
        return { _tag: "Success", value: undefined };
      },
      current,
      true,
      true,
    );
    expect(calls).toBe(2);
  });
});
