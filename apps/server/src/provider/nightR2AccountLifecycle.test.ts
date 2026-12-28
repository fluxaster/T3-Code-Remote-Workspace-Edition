// oxlint-disable effecttsgo/node-builtin-import -- Exercise the Host HTTP protocol on loopback.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import { makeFakeAcpRuntime } from "@t3tools/provider-acp/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import { makeRemoteAgyChildProcessSpawner } from "../orchestration-v2/Adapters/RemoteAgyProcess.ts";
import { resolveRemoteWorkspaceConfig } from "../remote/remoteWorkspaceConfig.ts";
import {
  makeRemoteWorkspaceRuntime,
  remoteSessionAccount,
  type RemoteAgyProxyHandleLike,
} from "../remote/remoteWorkspaceRuntime.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeAntigravityTextGeneration } from "../textGeneration/AntigravityTextGeneration.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { AntigravityDriver } from "./Drivers/AntigravityDriver.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";

const layer = Layer.mergeAll(
  ProviderHostLive.layer,
  AntigravityInstallation.AntigravityInstallation.layer,
).pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-account-lifecycle-" })),
  Layer.provideMerge(
    BackgroundPolicy.layer.pipe(
      Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected HTTP request")),
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const email = "shared@example.test";
const instanceId = ProviderInstanceId.make("agy-lifecycle");
const modelSelection = { instanceId, model: "gemini-test" };
const configOptions = [
  {
    category: "model",
    id: "model",
    type: "select",
    name: "Model",
    currentValue: modelSelection.model,
    options: [{ value: modelSelection.model, name: "Test" }],
  },
] as const;
const sessionId = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
const accountB = remoteSessionAccount({ resolvedAccountId: "b", resolvedAccountEmail: email })!;

const fixture = Effect.fn("AccountLifecycle.fixture")(function* () {
  const state = {
    allowed: true,
    current: "a",
    legacy: false,
    delayAuth: false,
    hangClose: false,
    closed: 0,
    listeners: 0,
  };
  const requests: string[] = [];
  const nextDefaults: string[] = [];
  const authenticating = Promise.withResolvers<void>();
  const failAuth = Promise.withResolvers<void>();
  const server = NodeHttp.createServer((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    response.setHeader("Content-Type", "application/json");
    if (url.pathname === "/api/sync/accounts") {
      requests.push("accounts");
      const accounts = ["agy", "claude", "codex"].flatMap((engine) =>
        ["a", "b"].map((accountId) => ({
          engine,
          accountId,
          email,
          enabled: true,
          isDefault: accountId === state.current,
        })),
      );
      response.end(JSON.stringify({ ok: true, accounts }));
      return;
    }
    if (url.pathname !== "/api/sync/provider-limits") {
      response.writeHead(404).end();
      return;
    }
    const requested = url.searchParams.get("accountId") ?? state.current;
    requests.push(`limits:${requested}`);
    const next = nextDefaults.shift();
    if (next) state.current = next;
    const snapshot = {
      engine: url.searchParams.get("engine"),
      accountId: state.legacy ? "a" : requested,
      email,
      checkedAt: "2026-12-29T01:00:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: state.legacy ? 97 : requested === "b" ? 79 : 23,
        },
      ],
    };
    response.end(
      JSON.stringify(state.legacy ? { ok: true, limits: [snapshot] } : { ok: true, snapshot }),
    );
  });
  yield* Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        }),
    ),
  );
  const address = server.address();
  if (!address || typeof address === "string") return yield* Effect.die("No loopback port");
  const settings = {
    ...AntigravityDriver.defaultConfig(),
    enabled: true,
    remoteExecutionMode: "remote" as const,
    remoteWorkspaceUrl: `ws://127.0.0.1:${address.port}/ws`,
    remoteDeviceId: "fixture",
    remotePairingToken: "test-token",
    remoteSyncLocalSkills: false,
  };
  class Host {
    isConnected = true;
    remoteHostName = "fixture";
    capabilities = {
      platform: "linux",
      engines: [{ kind: "agy" as const, available: true, proxyEnforced: true, version: "1.5.22" }],
    };
    async connect() {
      return { hostName: this.remoteHostName, capabilities: this.capabilities };
    }
    async disconnect() {
      this.isConnected = false;
    }
    async openClaudeProxy(): Promise<never> {
      throw new Error("Unexpected Claude session");
    }
    async openCodexProxy(): Promise<never> {
      throw new Error("Unexpected Codex session");
    }
    async openAgyProxy({
      accountId = state.current,
      primaryDir,
      threadId,
    }: {
      accountId?: string;
      primaryDir: string;
      threadId?: string;
    }): Promise<RemoteAgyProxyHandleLike> {
      let stdout: ((line: string) => void) | undefined;
      const listen = () => {
        state.listeners++;
        return () => {
          state.listeners--;
        };
      };
      return {
        threadId: threadId!,
        primaryDir,
        leaseGeneration: 1,
        leaseId: "lease",
        workspaceId: "workspace",
        endStdin() {},
        onStdoutLine(listener) {
          stdout = listener;
          return listen();
        },
        onStderrLine: listen,
        onTerminated: listen,
        writeLine(line) {
          const { id, method } = JSON.parse(line) as { id?: number; method: string };
          if (id === undefined) return;
          const reply = (payload: object) =>
            stdout!(JSON.stringify({ jsonrpc: "2.0", id, ...payload }));
          if (method === "initialize") {
            reply({
              result: {
                protocolVersion: 1,
                agentCapabilities: {},
                agentInfo: { name: "fake-agy", version: "1.5.22" },
                authMethods: [{ id: "oauth-personal", name: "Google" }],
              },
            });
          } else if (method === "authenticate" || method === "auth/login") {
            if (accountId === "a" && state.delayAuth) {
              authenticating.resolve();
              void failAuth.promise.then(() =>
                reply({ error: { code: -32000, message: "Authentication required" } }),
              );
            } else reply({ result: {} });
          } else if (method === "session/new" || method === "session/set_config_option") {
            reply({ result: { sessionId, configOptions } });
          } else reply({ error: { code: -32601, message: method } });
        },
        async close() {
          state.closed++;
          if (state.hangClose) await new Promise<never>(() => {});
        },
      };
    }
  }
  const runtime = makeRemoteWorkspaceRuntime(undefined, async () => ({
    RemoteWorkspaceClient: Host,
  }));
  yield* Effect.addFinalizer(() => Effect.promise(runtime.close));
  return { settings, runtime, state, requests, authenticating, failAuth, nextDefaults };
});

const driverFixture = Effect.fn("AccountLifecycle.driver")(function* (allowed = true) {
  const host = yield* fixture();
  host.state.allowed = allowed;
  const service = yield* ServerSettings.ServerSettingsService;
  const base = yield* ProviderHost.ProviderHost;
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped();
  const instance = yield* AntigravityDriver.create({
    instanceId,
    displayName: "Remote Agy",
    enabled: true,
    environment: [],
    usageAccess: Effect.sync(() => host.state.allowed),
    config: host.settings,
  }).pipe(
    Effect.provideService(ServerSettings.ServerSettingsService, {
      ...service,
      remoteWorkspace: host.runtime,
    }),
    Effect.provideService(ProviderHost.ProviderHost, {
      ...base,
      paths: { ...base.paths, providerStatusCacheDir: cwd },
      shouldRunBackgroundWork: () => Effect.succeed(true),
    }),
  );
  const snapshot = instance.snapshot;
  yield* snapshot.refresh;
  const start = Effect.fn("AccountLifecycle.chat")(function* (name: string) {
    const threadId = ThreadId.make(name);
    const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd,
    });
    const session = yield* instance.orchestrationAdapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(name),
      modelSelection,
      runtimePolicy,
    });
    yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
  });
  const refresh = snapshot.refreshUsage!({ fresh: true });
  const checkB = Effect.gen(function* () {
    const { auth, usageLimits } = yield* snapshot.getSnapshot;
    expect(auth).toMatchObject(accountB);
    expect(usageLimits?.windows.map((window) => window.usedPercent)).toEqual([79]);
  });
  return { ...host, snapshot, start, refresh, checkB };
});

it.layer(layer)("remote account lifecycle", (it) => {
  it.effect("rejects a legacy single cached default on all three engines", () =>
    Effect.gen(function* () {
      const { settings, runtime, state, requests } = yield* fixture();
      state.legacy = true;
      for (const engine of ["claude", "codex", "agy"] as const) {
        state.current = "a";
        const current = yield* runtime.readLimits(settings, engine);
        expect(current.usageLimits.windows[0]?.usedPercent).toBe(97);
        requests.length = 0;
        state.current = "b";
        const result = yield* runtime.readLimits(settings, engine, { fresh: true });
        expect(requests.splice(0), engine).toEqual(["limits:b", "accounts"]);
        expect(result.auth, engine).toMatchObject(accountB);
        expect(result.usageLimits, engine).toMatchObject({
          windows: [],
          unavailable: { reason: "probeFailed" },
        });
      }
    }),
  );

  it.effect("drops Agy's published A windows when the legacy Host confirms B", () =>
    Effect.gen(function* () {
      const h = yield* driverFixture();
      h.state.legacy = true;
      yield* h.refresh;
      expect((yield* h.snapshot.getSnapshot).usageLimits?.windows[0]?.usedPercent).toBe(97);
      h.state.current = "b";
      yield* h.refresh;
      const next = yield* h.snapshot.getSnapshot;
      expect(next.auth).toMatchObject(accountB);
      expect(next.usageLimits).toMatchObject({
        windows: [],
        unavailable: { reason: "probeFailed" },
      });
    }),
  );

  it.effect("keeps B authenticated and refreshable when A fails authentication late", () =>
    Effect.gen(function* () {
      const h = yield* driverFixture();
      h.state.delayAuth = true;
      const old = yield* h.start("old").pipe(Effect.scoped, Effect.exit, Effect.forkScoped);
      yield* Effect.promise(() => h.authenticating.promise);
      h.state.current = "b";
      yield* h.start("new");
      yield* h.refresh;
      yield* h.checkB;
      h.failAuth.resolve();
      expect(Exit.isFailure(yield* Fiber.join(old))).toBe(true);
      expect(h.state.closed).toBe(1);
      expect((yield* h.snapshot.getSnapshot).auth.status).toBe("authenticated");
      yield* h.checkB;
      h.requests.length = 0;
      yield* h.refresh;
      expect(h.requests).toContain("limits:b");
      yield* h.checkB;
    }),
  );

  it.effect.each(["new chat", "no new chat"] as const)(
    "revalidates the default on grant with %s while denied",
    (scenario) =>
      Effect.gen(function* () {
        const h = yield* driverFixture();
        yield* h.start("first");
        yield* h.refresh;
        expect((yield* h.snapshot.getSnapshot).usageLimits?.windows[0]?.usedPercent).toBe(23);
        h.state.allowed = false;
        yield* h.refresh;
        h.state.current = "b";
        h.requests.length = 0;
        if (scenario === "new chat") yield* h.start("second");
        expect(h.requests.filter((entry) => entry.startsWith("limits"))).toEqual([]);
        h.state.allowed = true;
        h.requests.length = 0;
        yield* h.refresh;
        yield* h.checkB;
        expect(h.requests[0]).toBe("accounts");
        yield* h.refresh;
        expect(h.requests.filter((entry) => entry.startsWith("limits"))).toEqual([
          "limits:b",
          "limits:b",
        ]);
      }),
  );

  it.effect("publishes 79% on the first grant after a denied cold start", () =>
    Effect.gen(function* () {
      const h = yield* driverFixture(false);
      h.state.current = "b";
      h.state.allowed = true;
      h.requests.length = 0;
      yield* h.refresh;
      expect(h.requests[0]).toBe("accounts");
      expect(h.requests.filter((entry) => entry.startsWith("limits"))).toEqual(["limits:b"]);
      yield* h.checkB;
      yield* h.snapshot.refresh;
      yield* h.checkB;
    }),
  );

  it.effect("rereads the new default immediately when publication discards the old windows", () =>
    Effect.gen(function* () {
      const h = yield* driverFixture();
      const published = yield* h.snapshot.streamChanges.pipe(
        Stream.filter((value) => value.usageLimits?.windows[0]?.usedPercent === 79),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      h.nextDefaults.push("b");
      yield* h.refresh;
      yield* Fiber.join(published);
      expect(h.requests.filter((entry) => entry.startsWith("limits"))).toEqual([
        "limits:a",
        "limits:b",
      ]);
      yield* h.checkB;
    }),
  );

  it.effect.each(["cancel", "close", "cancel and close"] as const)(
    "returns at five seconds and releases the proxy with a hanging %s",
    (blocked) =>
      Effect.gen(function* () {
        const { runtime, state, settings } = yield* fixture();
        const lease = yield* Effect.promise(() =>
          runtime.acquire(resolveRemoteWorkspaceConfig(settings, "Antigravity", runtime.stateDir)),
        );
        yield* Effect.addFinalizer(() => Effect.sync(lease.release));
        state.hangClose = blocked !== "cancel";
        const prompted = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const fs = yield* FileSystem.FileSystem;
        const workspace = yield* Deferred.make<string>();
        const fake = yield* makeFakeAcpRuntime({
          sessionId,
          configOptions,
          onSetMode: () => Effect.succeed({}),
          onPrompt: (_, _options, controller) =>
            Deferred.succeed(prompted, undefined).pipe(
              Effect.andThen(Deferred.await(answer)),
              Effect.andThen(controller.emitText('{"branch":"test"}')),
              Effect.as({ stopReason: "end_turn" as const }),
            ),
          onCancel: () => Effect.never,
        });
        const runner = yield* makeAntigravityTextGeneration({
          isRemote: true,
          profileDirectory: ".",
          withProcess: (_, task) =>
            Effect.addFinalizer(() => Deferred.succeed(released, undefined)).pipe(
              Effect.andThen(task),
            ),
          makeRuntime: (cwd) =>
            Effect.gen(function* () {
              const spawner = makeRemoteAgyChildProcessSpawner({
                settings,
                cwd,
                remoteWorkspace: runtime,
                purpose: "text-generation",
              });
              yield* Deferred.succeed(workspace, cwd);
              yield* spawner.spawn(ChildProcess.make("remote-agy", ["acp"])).pipe(Effect.orDie);
              return fake.runtime;
            }),
        });
        const request = yield* runner
          .generateBranchName({
            cwd: ".",
            message: "Test",
            modelSelection,
            responseTimeout: "5 seconds",
          })
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Deferred.await(prompted).pipe(
          Effect.raceFirst(Fiber.join(request).pipe(Effect.flatMap(Effect.die))),
        );
        expect(lease.entry.refCount).toBe(2);
        yield* TestClock.adjust(4000);
        if (blocked === "close") yield* Deferred.succeed(answer, undefined);
        yield* TestClock.adjust(999);
        expect(state.closed).toBe(blocked === "close" ? 1 : 0);
        expect(request.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1);
        const timedOut = request.pollUnsafe();
        yield* TestClock.adjust("10 seconds");
        expect(timedOut).toBeDefined();
        expect((yield* Fiber.join(request)).detail).toContain("timed out");
        expect(fake.controller.cancels()).toBe(blocked === "close" ? 0 : 1);
        yield* Deferred.await(released);
        expect(yield* fs.exists(yield* Deferred.await(workspace))).toBe(false);
        expect(state.closed).toBe(1);
        expect(state.listeners).toBe(0);
        expect(lease.entry.refCount).toBe(1);
        expect(lease.entry.approvalHandlersByThread.size).toBe(0);
      }),
  );
});
