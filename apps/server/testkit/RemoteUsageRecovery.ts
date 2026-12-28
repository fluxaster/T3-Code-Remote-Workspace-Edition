import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  WsServerRefreshProvidersRpc,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { expect, vi } from "vite-plus/test";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  createUsageLimitsRefreshPolicy,
  focusRefreshCooldownKey,
  refreshRemoteUsage,
  type DispatchUsageRefresh,
  type UsageEnvironment,
} from "../../../packages/client-runtime/src/state/usageLimitsRefreshPolicy.ts";
import * as AccountAuth from "../../../packages/remote-workspace/src/host/accountAuthSync.ts";
import { EgressGuard } from "../../../packages/remote-workspace/src/host/egressGuard.ts";
import { loadLimitsBridge } from "../src/orchestration-v2/Adapters/remoteWorkspaceTestHost.ts";
import { ProviderLimitsProber } from "../../../packages/remote-workspace/src/host/providerLimits.ts";
import type {
  AgentEngineKind,
  RemoteProviderLimitsSnapshot,
} from "@t3tools/remote-workspace/client";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import * as InstanceRegistry from "../src/provider/ProviderInstanceRegistry.ts";
import * as InstanceMutator from "../src/provider/ProviderInstanceRegistryMutator.ts";
import { refreshUsageLimits } from "../src/usage/refreshUsageLimits.ts";

const engines = ["agy", "claude", "codex"] as const;
const decodeRefresh = Schema.decodeSync(WsServerRefreshProvidersRpc.payloadSchema);

export const registerUsageDrivers = Effect.fnUntraced(function* (
  drivers: readonly ProviderInstance[],
) {
  const changes = yield* PubSub.unbounded<void>();
  const { mutator } = yield* InstanceRegistry.makeProviderInstanceRegistry<never>({
    drivers: [],
    configMap: {},
  }).pipe(
    Effect.provide(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })),
  );
  return yield* ProviderRegistry.ProviderRegistry.pipe(
    Effect.provide(ProviderRegistry.layer),
    Effect.provideService(InstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (id) => Effect.succeed(drivers.find((driver) => driver.instanceId === id)),
      listInstances: Effect.succeed(drivers),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.fromPubSub(changes),
      subscribeChanges: PubSub.subscribe(changes),
    }),
    Effect.provideService(InstanceMutator.ProviderInstanceRegistryMutator, mutator),
  );
});

// The native CLI and transport are controlled. Verification, binding, backoff and
// one-shot admission run through the same Host implementation as the shipped client.
async function hostFixture(stateDir: string, now: () => number, verifyExit: boolean) {
  const HostWorkspaceBridge = await loadLimitsBridge();
  const state = {
    currentDefault: "fixture-a",
    online: true,
    upstream: null as number | null,
    exitAvailable: false,
  };
  const queries: URLSearchParams[] = [];
  const probes: AgentEngineKind[] = [];
  const requests: Array<{ engine: AgentEngineKind; stamp?: string }> = [];
  const prober = new ProviderLimitsProber();
  const metadata = vi.spyOn(prober, "getAccountEmail");
  const timeoutsWithoutEmail: AgentEngineKind[] = [];
  const exitIp = "192.0.2.1";
  const verify = vi.fn(async () => {
    if (!state.exitAvailable) throw new Error("Timed out verifying exit IP");
    return exitIp;
  });
  const guard = verifyExit
    ? new EgressGuard({
        proxyUrl: "http://127.0.0.1:1",
        requireExitIp: exitIp,
        customVerifier: verify,
        backgroundCheckIntervalMs: 0,
      })
    : undefined;
  const gate = AccountAuth.withAccountAuthCliGate;
  const native = vi
    .spyOn(AccountAuth, "withAccountAuthCliGate")
    .mockImplementation(async (engine, accountId) => {
      probes.push(engine);
      return {
        engine,
        accountId,
        email: "test@example.com",
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now())),
        ...(state.upstream === null
          ? { windows: [], unavailableReason: "probeFailed" }
          : {
              windows: [
                {
                  id: "five_hour",
                  kind: "session",
                  label: "Session",
                  usedPercent: state.upstream,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now() + 4 * 60 * 60_000)),
                },
              ],
            }),
      } satisfies RemoteProviderLimitsSnapshot;
    });
  function holdAuthGate() {
    // Even the new Host can fail to resolve safe metadata at the deadline.
    metadata.mockReturnValueOnce(undefined);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const lock = gate("claude", state.currentDefault, () => release.promise);
    native.mockImplementationOnce((engine, accountId, read) => {
      entered.resolve();
      return gate(engine, accountId, read);
    });
    return { waiting: entered.promise, release: release.resolve, lock };
  }
  const bridge = new HostWorkspaceBridge({
    hostId: "fixture",
    opts: { hostName: "fixture" },
    authenticateCredential: () => ({
      ok: true,
      kind: "api-key",
      ownerId: "fixture",
      keyId: "fixture",
      keyName: "fixture",
      clientId: "fixture",
      syncBucketKey: "fixture",
    }),
    adminStore: {
      getApiKeyById: () => ({
        defaultAccounts: {
          claude: state.currentDefault,
          codex: state.currentDefault,
          agy: state.currentDefault,
        },
      }),
    },
    listAuthorizedAccountsForKey: () =>
      engines.flatMap((engine) =>
        ["fixture-a", "fixture-b"].map((accountId) => ({
          engine,
          accountId,
          enabled: true,
          authenticated: true,
          label: "fixture",
        })),
      ),
    probeEngineAccountLimits: async (engine, accountId, options) => {
      requests.push({
        engine,
        ...(options.recoverFromFailedAt ? { stamp: options.recoverFromFailedAt } : {}),
      });
      const response = await prober.probe({
        engine,
        accountId,
        authDir: stateDir + "/empty-fixture",
        executable: undefined,
        egressGuard: guard,
        allowDirectEgress: !guard,
        ...options,
      });
      if (
        !response.email &&
        response.unavailableMessage?.startsWith("Timed out waiting for account auth gate")
      ) {
        timeoutsWithoutEmail.push(engine);
      }
      return response;
    },
  });
  const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    queries.push(url.searchParams);
    if (!state.online) throw new TypeError("Host unreachable before sending");
    if (url.pathname !== "/api/sync/provider-limits") throw new Error("Unexpected Host route");
    let status: number | undefined;
    let reply: Response | undefined;
    await bridge.handleClientSyncHttpInner(
      { method: init?.method, headers: Object.fromEntries(new Headers(init?.headers)) },
      {
        writeHead(code: number) {
          status = code;
        },
        end(body: string) {
          if (status === undefined) throw new Error("Missing response status");
          reply = new Response(body, { status });
        },
      },
      url.pathname,
      url,
    );
    if (!reply) throw new Error("Missing Host response");
    return reply;
  });
  return {
    probes,
    requests,
    queries,
    timeoutsWithoutEmail,
    state,
    guard,
    verify,
    holdAuthGate,
    close: async () => {
      transport.mockRestore();
      native.mockRestore();
      metadata.mockRestore();
      await prober.dispose();
      await guard?.stop();
    },
  };
}

export const recoveryCases = [
  "probe recovered",
  "probe failed twice",
  "egress timeout",
  "transport after expiry",
  "missing email",
  "missing email with history",
  "auth changed during recovery",
] as const;

export const checkUsageRecovery = Effect.fnUntraced(function* (
  all: readonly ProviderInstance[],
  stateDir: string,
  scenario: (typeof recoveryCases)[number],
) {
  const lockTimeout =
    scenario.startsWith("missing email") || scenario === "auth changed during recovery";
  const withHistory = lockTimeout && scenario !== "missing email";
  const drivers = lockTimeout ? all.filter((driver) => driver.driverKind === "claudeAgent") : all;
  const expected = lockTimeout ? ["claude"] : engines;
  const clock = yield* Clock.Clock;
  const now = () => clock.currentTimeMillisUnsafe();
  const registry = yield* registerUsageDrivers(drivers);
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: Object.fromEntries(
      drivers.map((driver) => [
        driver.instanceId,
        {
          driver: driver.driverKind,
          enabled: true,
          usageAccess: "allowed" as const,
          config: { remoteExecutionMode: "remote", remoteWorkspaceUrl: "wss://fixture.example/ws" },
        },
      ]),
    ),
  };
  const environment = Effect.map(registry.getProviders, (providers): UsageEnvironment => ({
    environmentId: EnvironmentId.make("fixture"),
    connected: true,
    providers,
    settings,
  }));
  const policy = createUsageLimitsRefreshPolicy(now);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const dispatch: DispatchUsageRefresh = async ({ input }) => {
    const decoded = decodeRefresh(input);
    const value = await runPromise(
      refreshUsageLimits(decoded, registry, {
        refresh: Effect.die("Unexpected standalone source refresh"),
      }),
    );
    return { _tag: "Success", value };
  };
  vi.useFakeTimers({ toFake: ["Date"], now: now() });
  yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
  const host = yield* Effect.promise(() =>
    hostFixture(stateDir, now, scenario === "egress timeout"),
  );
  yield* Effect.addFinalizer(() => Effect.promise(host.close));

  const advance = Effect.fnUntraced(function* (ms: number) {
    yield* TestClock.adjust(ms);
    vi.setSystemTime(now());
  });
  const focus = Effect.gen(function* () {
    policy.setFocused(true);
    const targets = policy.focusIntent.consume([yield* environment], true, policy);
    expect(targets).toHaveLength(expected.length);
    for (const target of targets) {
      yield* Effect.promise(() => refreshRemoteUsage(policy, dispatch, target, "focus"));
    }
  });
  const expectPercent = Effect.fnUntraced(function* (value: number | null) {
    const { providers } = yield* environment;
    expect(providers).toHaveLength(expected.length);
    for (const { usageLimits } of providers) {
      expect(usageLimits?.windows.map(({ usedPercent }) => usedPercent)).toEqual(
        value === null ? [] : [value],
      );
      expect(usageLimits?.unavailable?.reason).toBe(value === null ? "probeFailed" : undefined);
    }
  });
  const retry = Effect.fnUntraced(function* (origin: "host" | "transport") {
    const failed = yield* environment;
    const previous = host.queries.length;
    expect(policy.settle([failed])).toEqual([]);
    yield* advance(14_999);
    expect(policy.settle([failed])).toEqual([]);
    expect(policy.activity().recovering.size).toBe(expected.length);
    expect(host.queries).toHaveLength(previous);
    yield* advance(1);
    const due = policy.settle([failed]);
    expect(due).toHaveLength(expected.length);
    for (const target of due) {
      yield* Effect.promise(() => refreshRemoteUsage(policy, dispatch, target, "recovery"));
      const query = host.queries.at(-1)!;
      expect(query.get("refresh")).toBe("1");
      if (origin === "host") {
        expect(host.requests.at(-1)?.stamp).toBe(target.checkedAt);
        expect(query.get("accountId")).toBe("fixture-a");
        expect(query.has("resolveDefault")).toBe(false);
      } else {
        expect(query.has("recoverFromFailedAt")).toBe(false);
        expect(host.requests.at(-1)?.stamp).toBeUndefined();
      }
    }
    expect(host.queries).toHaveLength(previous + expected.length);
    expect(policy.activity().recovering.size).toBe(0);
  });

  if (withHistory) {
    host.state.upstream = 42;
    yield* focus;
    yield* expectPercent(42);
    policy.setFocused(false);
    yield* advance(6 * 60_000);
  }
  const initial = yield* environment;
  const baseline = host.probes.length;
  if (lockTimeout) {
    const gate = host.holdAuthGate();
    const reader = yield* Effect.forkChild(focus);
    yield* Effect.promise(() => gate.waiting);
    yield* advance(25_001);
    gate.release();
    yield* Effect.promise(() => gate.lock);
    yield* Fiber.join(reader);
    const failed = (yield* environment).providers[0]!;
    const original = initial.providers[0]!;
    expect(host.timeoutsWithoutEmail).toEqual(["claude"]);
    expect(failed.usageLimits?.unavailable?.message).toContain(
      "Timed out waiting for account auth gate",
    );
    expect(original.auth.email).toBe("test@example.com");
    expect(original.auth.remoteAccountFingerprint).toBeTruthy();
    expect(failed.auth.email).toBe(original.auth.email);
    expect(failed.auth.remoteAccountFingerprint).toBe(original.auth.remoteAccountFingerprint);
    expect(focusRefreshCooldownKey(initial.environmentId, failed, settings)).toBe(
      focusRefreshCooldownKey(initial.environmentId, original, settings),
    );
    expect(failed.usageLimits?.windows.map((window) => window.usedPercent)).toEqual(
      withHistory ? [42] : [],
    );
    if (withHistory) expect(failed.usageLimits?.checkedAt).toBe(original.usageLimits?.checkedAt);
    expect(host.probes).toHaveLength(baseline);
  } else {
    yield* focus;
    if (host.guard) {
      expect(host.verify).toHaveBeenCalledTimes(3);
      expect(host.probes).toHaveLength(0);
      host.state.exitAvailable = true;
      // Refill the verifier TTL between attempts. Recovery must still re-verify every engine.
      yield* Effect.promise(() => host.guard!.start());
      host.verify.mockClear();
    } else {
      expect(host.probes.toSorted()).toEqual(engines);
    }
  }
  expect(host.queries.every((q) => q.get("resolveDefault") === "1" && !q.has("accountId"))).toBe(
    true,
  );
  for (const provider of (yield* environment).providers) {
    expect(provider.usageLimits?.unavailable?.reason).toBe("probeFailed");
    expect(provider.usageLimits?.unavailable?.failure).toEqual({
      origin: "host",
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now())),
    });
  }
  const invalidated = scenario === "auth changed during recovery";
  if (invalidated) AccountAuth.bumpAccountAuthEpoch("claude", "fixture-a");
  const recovered = scenario !== "probe failed twice" && !invalidated;
  if (scenario !== "transport after expiry") host.state.currentDefault = "fixture-b";
  host.state.upstream = scenario === "probe failed twice" ? null : 42;
  const firstReads = host.probes.length;
  yield* retry("host");
  yield* expectPercent(recovered ? 42 : null);
  if (invalidated) {
    const [current] = (yield* environment).providers;
    expect(current?.usageLimits?.unavailable?.failure?.origin).toBe("authChanged");
    expect(current?.auth.remoteAccountFingerprint).toBeUndefined();
  }
  expect(host.probes.slice(firstReads).toSorted()).toEqual(invalidated ? [] : expected);
  if (host.guard) expect(host.verify).toHaveBeenCalledTimes(3);
  if (scenario === "transport after expiry") {
    policy.setFocused(false);
    yield* advance(4 * 60 * 60_000);
    host.state.online = false;
    yield* focus;
    expect(host.queries).toHaveLength(9);
    expect(host.requests).toHaveLength(6);
    expect(host.probes).toHaveLength(6);
    yield* expectPercent(null);
    for (const provider of (yield* environment).providers) {
      expect(provider.usageLimits?.unavailable?.failure?.origin).toBe("transport");
    }
    host.state.online = true;
    host.state.upstream = 53;
    yield* retry("transport");
    yield* expectPercent(53);
    expect(host.probes.slice(6).toSorted()).toEqual(engines);
    expect(host.requests).toHaveLength(9);
  }
  const counts = () => [
    host.queries.length,
    host.requests.length,
    host.probes.length,
    host.verify.mock.calls.length,
  ];
  const idle = counts();
  yield* advance(86_400_000);
  expect(policy.settle([yield* environment])).toEqual([]);
  expect(policy.focusIntent.consume([yield* environment], false, policy)).toEqual([]);
  expect(counts()).toEqual(idle);
});
