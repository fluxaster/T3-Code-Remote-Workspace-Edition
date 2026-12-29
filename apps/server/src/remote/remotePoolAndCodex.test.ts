/* oxlint-disable effecttsgo/node-builtin-import -- Loopback HTTP test fixture. */
import * as NodeHttp from "node:http";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as CodexClient from "effect-codex-app-server/client";
import { describe, expect, it } from "@effect/vitest";
import {
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  applyUsageLimitsUpdate,
  makeUnavailableUsageLimits,
  resolveUsageLimitsAfterProbe,
} from "@t3tools/provider-core/server/usageLimits";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import { makeUsageRefreshQueue } from "@t3tools/provider-core/server/usageRefreshQueue";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { ServerConfig } from "../config.ts";
import { makeCodexAdapter } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import {
  CODEX_DEFAULT_INSTANCE_ID,
  type CodexAppServerClientFactoryShape,
} from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import {
  codexRpcError,
  type FakeCodexClientController,
  makeFakeCodexClient,
} from "../orchestration-v2/Adapters/CodexFakeClient.ts";
import * as CodexSampleUsage from "../usage/CodexSampleUsage.ts";
import { createClaudeUsageSessions } from "../provider/Drivers/ClaudeUsageSession.ts";
import {
  accumulateCodexTurnTokenUsage,
  completeCodexTurnTokenUsage,
  makeCodexTurnTokenUsageState,
} from "../provider/CodexTurnTokenUsage.ts";
import { codexRateLimitsToLimits, codexRateLimitsToUpdate } from "../provider/codexUsageLimits.ts";
import { makeRemoteCodexStdio } from "./codexRemoteTransport.ts";
import { resolveAutoBackupRemoteSyncTarget } from "../remoteSync/RemoteSyncService.ts";
import { layerTest, resolveAutoBackupTarget, ServerSettingsService } from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { makeCodexStartCoordinator } from "./codexStartCoordinator.ts";
import { matchesRemoteUsageAccount } from "./remoteUsage.ts";
import {
  makeRemoteWorkspaceRuntime,
  remoteSessionAccount,
  type RemoteApprovalHandler,
} from "./remoteWorkspaceRuntime.ts";

const checkedAt = "2026-12-29T10:00:00.000Z";
const decodeCodexSettings = Schema.decodeEffect(CodexSettings);
const remote = {
  remoteExecutionMode: "remote" as const,
  remoteWorkspaceUrl: "ws://127.0.0.1:19876/ws",
  remoteDeviceId: "fixture",
  remotePairingToken: "t3sk_fixture_1234567890abcdef",
};

const openRecoveryHarness = Effect.fn("Test.openRecoveryHarness")(function* (
  clientFactory: CodexAppServerClientFactoryShape,
) {
  const serverConfig = yield* ProviderReplayHarness.makeReplayServerConfig("recover-start");
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const settingsService = yield* ServerSettingsService;
  let profile = "remote-a";
  const runtime = makeRemoteWorkspaceRuntime(undefined, undefined, undefined, async () => ({
    accountId: profile,
    email: "same@example.com",
  }));
  yield* Effect.addFinalizer(() => Effect.promise(runtime.close));
  const updates = yield* Deferred.make<boolean>();
  const adapter = yield* makeCodexAdapter({
    instanceId: CODEX_DEFAULT_INSTANCE_ID,
    settings: yield* decodeCodexSettings(remote),
    environment: {},
    clientFactory,
    onUsageLimits: ({ sourceAccount }) =>
      Deferred.succeed(
        updates,
        matchesRemoteUsageAccount(
          {
            status: "authenticated",
            ...remoteSessionAccount({
              resolvedAccountId: "remote-a",
              resolvedAccountEmail: "same@example.com",
            }),
          },
          sourceAccount,
        ),
      ).pipe(Effect.asVoid),
    digest: yield* Digest.Digest,
    fileSystem: yield* FileSystem.FileSystem,
    idAllocator,
    serverConfig,
    sampleUsage: yield* CodexSampleUsage.CodexSampleUsage.pipe(
      Effect.provide(CodexSampleUsage.layer),
      Effect.provideService(ServerConfig, serverConfig),
    ),
    continuationRequests: { offer: () => Effect.void },
  }).pipe(
    Effect.provideService(ServerSettingsService, {
      ...settingsService,
      remoteWorkspace: runtime,
    }),
  );
  const modelSelection = { instanceId: CODEX_DEFAULT_INSTANCE_ID, model: "gpt-5.4" };
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd: "/workspace",
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId: ThreadId.make("t"),
    providerSessionId: ProviderSessionId.make("s"),
    modelSelection,
    runtimePolicy,
  });
  const thread = yield* harness.ensureThread({
    threadId: harness.defaultThreadId,
    modelSelection,
    runtimePolicy,
  });
  return {
    harness,
    thread,
    idAllocator,
    updates,
    switchProfile: () => {
      profile = "remote-b";
    },
  };
});

describe("remote workspace leases", () => {
  it("preserves a live pooled lease through simultaneous 503s and reconnects it", async () => {
    let disconnects = 0;
    let connections = 0;
    let failing = false;
    class Client {
      isConnected = false;
      async connect() {
        connections++;
        if (failing) throw new Error("503 Service Unavailable");
        this.isConnected = true;
      }
      async disconnect() {
        disconnects++;
        this.isConnected = false;
      }
    }
    const runtime = makeRemoteWorkspaceRuntime(undefined, async () => ({
      RemoteWorkspaceClient: Client as never,
    }));
    const cfg = { serverUrl: remote.remoteWorkspaceUrl, token: "fixture", deviceId: "a" };
    try {
      const a = await runtime.acquire(cfg);
      const client = a.entry.client;
      if (!(client instanceof Client)) throw new Error("Expected the test client");
      client.isConnected = false;
      failing = true;
      const failed = await Promise.allSettled([runtime.acquire(cfg), runtime.acquire(cfg)]);
      expect(failed.map((item) => item.status)).toEqual(["rejected", "rejected"]);
      expect(a.entry.refCount).toBe(1);
      expect(disconnects).toBe(0);
      failing = false;
      const b = await runtime.acquire(cfg);
      expect(b.entry.client).toBe(client);
      expect(connections).toBe(3);
      a.release();
      b.release();
      failing = true;
      client.isConnected = false;
      await expect(runtime.acquire(cfg)).rejects.toThrow("503");
      expect(disconnects).toBe(1);
    } finally {
      await runtime.close();
    }
    expect(disconnects).toBe(1);
  });

  it.effect(
    "releases interrupted A before B and rejects replay for a previous attempt or lease",
    () =>
      Effect.gen(function* () {
        const lease = { leaseId: "L", leaseGeneration: 2 };
        const starts = makeCodexStartCoordinator(lease);
        const a = { attemptId: "A" };
        const b = { attemptId: "B" };
        const sent = yield* Deferred.make<void>();
        const first = yield* starts
          .run(
            "t",
            a,
            Effect.gen(function* () {
              starts.arm("t", a, true);
              yield* Deferred.succeed(sent, undefined);
              return yield* Effect.never;
            }),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(sent);
        const old = starts.pending("t")!;
        const second = yield* starts
          .run(
            "t",
            b,
            Effect.sync(() => starts.arm("t", b, true)),
          )
          .pipe(Effect.forkChild({ startImmediately: true }));
        expect(starts.pending("t")).toBe(old);
        lease.leaseGeneration = 1;
        expect(starts.notification("t", "one", "A")).toBe("duplicate");
        lease.leaseGeneration = 3;
        expect(starts.notification("t", "one", "A")).toBe(old);
        yield* Fiber.interrupt(first);
        const next = yield* Fiber.join(second);
        expect(starts.notification("t", "one", "A")).toBe("duplicate");
        expect(starts.matches(old, "two")).toBe(false);
        expect(starts.notification("t", "two", "A")).toBe("duplicate");
        expect(starts.notification("t", "two", "B")).toBe(next);
        yield* starts.registered("t", b, "two");
      }),
  );

  it.effect.each(["empty", "hung", "interrupt", "interrupt before reply"])(
    "retires an unconfirmed session and releases a queued start after %s recovery",
    (mode) =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        let reads = 0;
        let submissions = 0;
        const fake = yield* makeFakeCodexClient({
          onRequest(method, params, _controller, fallback) {
            if (method === "turn/start") {
              submissions++;
              if (mode === "interrupt before reply")
                return Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never));
              return Effect.fail(
                codexRpcError(method, -32000, "lost", { outcomeUnconfirmed: true }),
              );
            }
            if (method !== "thread/read" || !submissions) return fallback();
            reads++;
            return Deferred.succeed(reading, undefined).pipe(
              Effect.andThen(
                mode === "empty"
                  ? Effect.succeed({
                      thread: { id: (params as { threadId: string }).threadId, turns: [] },
                    })
                  : Effect.never,
              ),
            );
          },
        });
        const { harness, thread } = yield* openRecoveryHarness({
          open: () => Effect.succeed(fake.client),
        });
        const first = yield* thread.startTurn("first").pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(reading);
        const queued = yield* thread
          .startTurn("next")
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        if (mode.startsWith("interrupt")) yield* Fiber.interrupt(first);
        yield* TestClock.adjust("30 seconds");
        expect(first.pollUnsafe()).toBeDefined();
        expect(queued.pollUnsafe()).toBeDefined();
        yield* TestClock.adjust("5 minutes");
        if (!mode.startsWith("interrupt")) {
          expect(reads).toBeGreaterThan(1);
          expect(reads).toBeLessThanOrEqual(6);
          expect(yield* Fiber.join(first)).toMatchObject({ cause: { outcomeUnconfirmed: true } });
        }
        expect(yield* Fiber.join(queued)).toMatchObject({
          cause: { _tag: "CodexAppServerRetiredError" },
        });
        const stream = yield* harness.awaitStreamExit();
        if (!Exit.isFailure(stream)) throw new Error("Session did not retire");
        expect(Cause.squash(stream.cause)).toMatchObject({ cause: { outcomeUnconfirmed: true } });
        expect(submissions).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(AdapterHarness.testLayer(), layerTest()))),
  );

  it.effect.each(["completed", "read"])(
    "records a steer exactly once before terminal settlement via %s without item notifications",
    (mode) =>
      Effect.gen(function* () {
        const messageId = MessageId.make("steer");
        const prompt = MessageId.make("prompt");
        const turnId = "native";
        const receipt = (clientId: string) => ({
          type: "userMessage",
          id: clientId,
          clientId,
          content: [],
        });
        let threadId = "";
        const fake = yield* makeFakeCodexClient({
          onRequest(method, params, _controller, fallback) {
            if (method === "turn/start") {
              threadId = (params as { threadId: string }).threadId;
              return mode === "read"
                ? Effect.fail(codexRpcError(method, -32000, "lost", { outcomeUnconfirmed: true }))
                : Effect.succeed({ turn: { id: turnId, startedAt: 123 } });
            }
            if (method === "thread/read" && threadId) {
              return Effect.succeed({
                thread: {
                  id: threadId,
                  turns: [
                    {
                      id: turnId,
                      status: "completed",
                      startedAt: 123,
                      completedAt: 124,
                      items: [receipt(prompt), receipt(prompt)],
                    },
                  ],
                },
              });
            }
            return fallback();
          },
        });
        const { harness, thread } = yield* openRecoveryHarness({
          open: () => Effect.succeed(fake.client),
        });
        const turn = yield* thread.startTurn("prompt", {
          messageId: prompt,
          ...(mode === "read" ? { carriedSteerMessageIds: [messageId] } : {}),
        });
        if (mode === "completed") {
          yield* turn.awaitStarted();
          yield* turn.steer("more", { messageId, requeuedIfUnread: true });
          yield* fake.controller.completeTurn({
            threadId,
            turnId,
            items: [receipt(prompt), receipt(messageId), receipt(messageId)],
          });
        }
        yield* turn.awaitTerminal();
        expect(
          harness.eventsOf("steer.updated").filter((event) => event.status !== "pending"),
        ).toMatchObject([{ messageId, status: "completed" }]);
        expect(
          harness
            .events()
            .filter(
              (event) =>
                event.type === "turn.terminal" ||
                (event.type === "steer.updated" && event.status === "completed"),
            )
            .map((event) => event.type),
        ).toEqual(["steer.updated", "turn.terminal"]);
        expect(fake.controller.requests().filter((r) => r.method === "turn/start")).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(AdapterHarness.testLayer(), layerTest()))),
  );

  it.live(
    "routes a loopback approval to the turn recovered by thread/read after a lost reply",
    () =>
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeWS.WebSocketServer({ host: "127.0.0.1", port: 0 })),
          (hub) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  for (const socket of hub.clients) socket.terminate();
                  hub.close(() => resolve());
                }),
            ),
        );
        if (!server.address())
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                server.once("listening", resolve);
                server.once("error", reject);
              }),
          );
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("No WS port");
        const methods: string[] = [];
        let threadId = "";
        const turnId = "recovered-turn";
        const connected = Promise.withResolvers<NodeWS.WebSocket>();
        server.on("connection", (peer) => {
          peer.once("message", (data) => {
            const { method, params } = JSON.parse(data.toString()) as {
              method: string;
              params: { threadId: string; clientUserMessageId?: string };
            };
            methods.push(method);
            if (method === "turn/start") {
              threadId = params.threadId;
              peer.terminate();
              return;
            }
            peer.send(
              JSON.stringify({
                thread: {
                  id: threadId,
                  turns: [
                    {
                      id: turnId,
                      startedAt: 123,
                      status: "inProgress",
                      items: [{ type: "userMessage", clientId: "ws-prompt" }],
                    },
                  ],
                },
              }),
            );
            connected.resolve(peer);
          });
        });
        const ready = yield* Deferred.make<FakeCodexClientController>();
        const { thread, harness } = yield* openRecoveryHarness({
          open: () =>
            Effect.gen(function* () {
              let approve: RemoteApprovalHandler | undefined;
              const { stdio, terminationError } = yield* makeRemoteCodexStdio(
                {
                  threadId: "t",
                  workspaceId: "w",
                  leaseId: "L",
                  leaseGeneration: 1,
                  primaryDir: "/workspace",
                  notify() {},
                  onNotification: () => () => {},
                  onServerRequest: () => () => {},
                  onTerminated: () => () => {},
                  respondServerRequest() {},
                  respondServerRequestError() {},
                  close: async () => {},
                  request: (method, params) =>
                    new Promise((resolve, reject) => {
                      const socket = new NodeWS.WebSocket(`ws://127.0.0.1:${address.port}`);
                      socket.once("error", reject);
                      socket.once("open", () => socket.send(JSON.stringify({ method, params })));
                      socket.once("close", () =>
                        reject(
                          Object.assign(new Error("lost reply"), {
                            outcomeUnconfirmed: true,
                          }),
                        ),
                      );
                      socket.once("message", (data) => {
                        resolve(JSON.parse(data.toString()));
                        socket.on("message", (request) => {
                          if (!approve) throw new Error("Missing approval handler");
                          void approve({
                            threadId: "t",
                            leaseId: "L",
                            workspaceDir: "/workspace",
                            tool: request.toString(),
                            args: { argv: ["echo", "test"] },
                            signal: new AbortController().signal,
                          }).then(
                            (decision) => socket.send(decision),
                            (failure: unknown) => socket.send(JSON.stringify(failure)),
                          );
                        });
                      });
                    }),
                },
                {
                  registerApprovalHandler(handler) {
                    approve = handler;
                    return () => {
                      approve = undefined;
                    };
                  },
                },
              );
              const wire = yield* CodexClient.make(stdio, {}, terminationError);
              const fake = yield* makeFakeCodexClient({
                onRequest: (method, params, _controller, fallback) =>
                  method === "turn/start" || (method === "thread/read" && threadId)
                    ? wire.raw.request(method, params)
                    : fallback(),
              });
              yield* Deferred.succeed(ready, fake.controller);
              return { ...fake.client, handleServerRequest: wire.handleServerRequest };
            }),
        });
        const controller = yield* Deferred.await(ready);
        const turn = yield* thread.startTurn("prompt", { messageId: MessageId.make("ws-prompt") });
        yield* turn.awaitStarted();
        expect(methods).toEqual(["turn/start", "thread/read"]);
        const peer = yield* Effect.promise(() => connected.promise);
        const ask = () =>
          new Promise<string>((resolve) => {
            peer.once("message", (data) => resolve(data.toString()));
            peer.send("workspace_exec");
          });
        const response = ask();
        const request = yield* turn.awaitRequest();
        expect(request.providerTurnId).toBe(yield* turn.providerTurnId);
        yield* turn.respond({ requestId: request.id, decision: "accept" });
        expect(yield* Effect.promise(() => response)).toBe("accept");
        yield* controller.completeTurn({ threadId, turnId });
        yield* turn.awaitTerminal();
        expect(JSON.parse(yield* Effect.promise(ask))).toMatchObject({
          _tag: "RemoteApprovalError",
          code: "APPROVAL_ROUTE_UNAVAILABLE",
        });
        expect(
          harness
            .eventsOf("runtime_request.updated")
            .filter((event) => event.runtimeRequest.status === "pending"),
        ).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(AdapterHarness.testLayer(), layerTest()))),
  );

  it.effect.each(["replay", "read", "empty then read", "stale then read"])(
    "recovers an unconfirmed start by %s and stops it without an RPC reply",
    (mode) =>
      Effect.gen(function* () {
        const sent = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<string>();
        let nativeId = "";
        let lost = false;
        let reads = 0;
        const firstRead = yield* Deferred.make<void>();
        const fake = yield* makeFakeCodexClient({
          onRequest(method, params, controller, fallback) {
            if (method === "turn/start") {
              nativeId = (params as { threadId: string }).threadId;
              lost = true;
              return Deferred.succeed(sent, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    codexRpcError(method, -32000, "disconnected", { outcomeUnconfirmed: true }),
                  ),
                ),
              );
            }
            if (method === "thread/read" && lost) {
              if (mode === "replay") return Effect.never;
              if (mode.endsWith("then read") && ++reads === 1)
                return Deferred.succeed(firstRead, undefined).pipe(
                  Effect.as({
                    thread: {
                      id: nativeId,
                      turns:
                        mode === "empty then read"
                          ? []
                          : [{ id: "old", status: "completed", items: [] }],
                    },
                  }),
                );
              return Effect.succeed({
                thread: {
                  id: nativeId,
                  turns: [{ id: "native-a", status: "inProgress", startedAt: 123, items: [] }],
                },
              });
            }
            if (method === "turn/steer")
              return Effect.fail(
                codexRpcError(method, -32000, "lost reply", { outcomeUnconfirmed: true }),
              );
            if (method === "turn/interrupt") {
              const target = params as { threadId: string; turnId: string };
              return Deferred.succeed(interrupted, target.turnId).pipe(
                Effect.andThen(
                  controller.schedule(
                    controller.completeTurn({ ...target, status: "interrupted" }),
                  ),
                ),
                Effect.andThen(Effect.never),
              );
            }
            return fallback();
          },
        });
        const { harness, thread, idAllocator, updates, switchProfile } = yield* openRecoveryHarness(
          {
            open: ({ settings }) => {
              expect(settings.remoteAccountId).toBe("remote-a");
              return Effect.succeed(fake.client);
            },
          },
        );
        const starting = yield* thread.startTurn("a").pipe(Effect.forkChild);
        yield* Deferred.await(sent);
        if (mode === "replay")
          yield* fake.controller.emitTurnStarted({ threadId: nativeId, turnId: "native-a" });
        if (mode.endsWith("then read")) {
          yield* Deferred.await(firstRead);
          yield* TestClock.adjust("1 second");
          expect(reads).toBe(2);
        }
        const turn = yield* Fiber.join(starting);
        expect(fake.controller.requests().filter((r) => r.method === "turn/start")).toHaveLength(1);
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ProviderDriverKind.make("codex"),
          nativeTurnId: "native-a",
        });
        yield* turn.awaitStarted();
        switchProfile();
        yield* fake.controller.emitNotification("account/rateLimits/updated", {
          rateLimits: { limitId: "codex", primary: { usedPercent: 20, windowDurationMins: 300 } },
        });
        expect(yield* Deferred.await(updates)).toBe(true);
        const messageId = MessageId.make("late-steer");
        yield* turn.steer("more", { messageId, providerTurnId }).pipe(Effect.flip);
        yield* harness.awaitEventOf("steer.updated", (event) => event.status === "pending");
        expect(harness.eventsOf("steer.updated").map((event) => event.status)).toEqual(["pending"]);
        yield* fake.controller.emitItem({
          phase: "completed",
          threadId: nativeId,
          turnId: "native-a",
          item: { type: "userMessage", id: "item", clientId: messageId, content: [] },
        });
        yield* harness.awaitEventOf(
          "steer.updated",
          (event) => event.status === "completed" && event.atPromptStart === true,
        );
        yield* turn.interrupt({ providerTurnId });
        expect(yield* Deferred.await(interrupted)).toBe("native-a");
        expect(harness.terminals()).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(AdapterHarness.testLayer(), layerTest()))),
  );
});

describe("remote quota", () => {
  it("confirms both counters without replacing a probed exhausted week with a cached 20%", () => {
    const cached = {
      primary: { usedPercent: 12 },
      secondary: { usedPercent: 20, resetsAt: 1_800_000_000 },
    };
    const published = applyUsageLimitsUpdate({
      previous: undefined,
      checkedAt,
      update: codexRateLimitsToUpdate(cached)!,
    });
    const probed = codexRateLimitsToLimits({
      checkedAt: "2026-12-29T10:00:01.000Z",
      snapshot: { ...cached, secondary: { ...cached.secondary, usedPercent: 100 } },
    });
    const previous = resolveUsageLimitsAfterProbe({ published, probed });
    const tick = { ...cached, primary: { usedPercent: 13 } };
    const update = codexRateLimitsToUpdate(tick, cached)!;
    const at = "2026-12-29T10:00:02.000Z";
    const usageLimits = applyUsageLimitsUpdate({ previous, checkedAt: at, update });
    expect(usageLimits?.windows.map((w) => w.usedPercent)).toEqual([13, 100]);
    expect(
      exhaustedUsageWindow(
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: at,
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: usageLimits!,
        },
        Date.parse(at),
      )?.id,
    ).toBe("secondary");
    const failed = resolveUsageLimitsAfterProbe({
      published: previous,
      probed: makeUnavailableUsageLimits({ checkedAt: at, reason: "probeFailed" }),
    });
    const recovered = applyUsageLimitsUpdate({ previous: failed, checkedAt: at, update });
    expect(recovered?.unavailable).toBeUndefined();
    expect(recovered?.windows.map((w) => w.usedPercent)).toEqual([13, 100]);
    const lagging = codexRateLimitsToUpdate(
      { ...tick, secondary: { ...tick.secondary, usedPercent: 21 } },
      tick,
    )!;
    expect(applyUsageLimitsUpdate({ previous: usageLimits, checkedAt: at, update: lagging })).toBe(
      usageLimits,
    );
    const reset = codexRateLimitsToUpdate(
      {
        ...tick,
        secondary: { usedPercent: 2, resetsAt: 1_800_604_800 },
      },
      tick,
    )!;
    expect(
      applyUsageLimitsUpdate({ previous: usageLimits, checkedAt: at, update: reset })?.windows.map(
        (w) => w.usedPercent,
      ),
    ).toEqual([13, 2]);
  });

  it("rejects stale Codex profile events even when the email is unchanged", () => {
    const account = (id: string) =>
      remoteSessionAccount({ resolvedAccountId: id, resolvedAccountEmail: "same@example.com" })!;
    const current = { status: "authenticated" as const, ...account("B") };
    expect(matchesRemoteUsageAccount(current, account("A"))).toBe(false);
    expect(matchesRemoteUsageAccount(current, undefined)).toBe(false);
    expect(matchesRemoteUsageAccount(current, account("b"))).toBe(true);
  });

  it.effect("admits a delayed Claude ACK only for the exact current account", () =>
    Effect.gen(function* () {
      const account = { remoteAccountFingerprint: "A", email: "a@example.com" };
      let count = 0;
      const session = createClaudeUsageSessions({
        getSnapshot: Effect.succeed({
          auth: { status: "authenticated", ...account },
        } as ServerProvider),
        confirmUsageAccount: () => Effect.void,
        applyUsageLimits: () =>
          Effect.sync(() => {
            count++;
          }),
      });
      const other = yield* session;
      const same = yield* session;
      const newer = yield* session;
      yield* newer.confirm(account);
      yield* same.confirm(account);
      yield* other.confirm({ ...account, remoteAccountFingerprint: "B" });
      for (const reader of [newer, same, other]) yield* reader.report({ checkedAt, windows: [] });
      expect(count).toBe(2);
    }),
  );

  it("requires both Codex windows to clear a probe failure", () => {
    const failed = makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
    const primary = { usedPercent: 5 };
    const secondary = { usedPercent: 9 };
    const partial = applyUsageLimitsUpdate({
      previous: failed,
      checkedAt,
      update: codexRateLimitsToUpdate({ primary })!,
    });
    expect(partial?.unavailable?.reason).toBe("probeFailed");
    const recovered = applyUsageLimitsUpdate({
      previous: partial,
      checkedAt,
      update: codexRateLimitsToUpdate({ secondary })!,
    });
    expect(recovered?.unavailable).toBeUndefined();
    expect(recovered?.windows.map((window) => window.id)).toEqual(["primary", "secondary"]);
    const full = codexRateLimitsToUpdate({ primary, secondary }, { primary })!;
    expect(
      applyUsageLimitsUpdate({ previous: failed, checkedAt, update: full })?.unavailable,
    ).toBeUndefined();
  });

  it("never rewinds the cumulative baseline between turns", () => {
    const state = makeCodexTurnTokenUsageState();
    const counters = (inputTokens: number) => ({
      inputTokens,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: inputTokens,
    });
    const tick = (id: string, total: number) =>
      accumulateCodexTurnTokenUsage(state, id, {
        total: counters(total),
        last: counters(1),
        modelContextWindow: 200000,
      });
    state.activeTurnId = "A";
    tick("A", 100);
    completeCodexTurnTokenUsage(state, "A", true);
    tick("A", 30);
    state.activeTurnId = "B";
    tick("A", 40);
    tick("B", 112);
    expect(completeCodexTurnTokenUsage(state, "B", true).inputTokens).toBe(12);
  });

  it.live.each(["reset", "cancel"])("aborts the HTTP connection on %s", (mode) =>
    Effect.gen(function* () {
      const received = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const server = NodeHttp.createServer((_request, response) => {
        response.once("close", () => closed.resolve());
        received.resolve();
      });
      yield* Effect.promise(
        () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          server.close();
          server.closeAllConnections();
        }),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No loopback port");
      const runtime = makeRemoteWorkspaceRuntime(undefined);
      const settings = { ...remote, remoteWorkspaceUrl: `ws://127.0.0.1:${address.port}/ws` };
      const queue = yield* makeUsageRefreshQueue((begin) =>
        begin.pipe(
          Effect.flatMap((options) => runtime.readLimits(settings, "codex", options)),
          Effect.asVoid,
        ),
      );
      const wait = yield* queue.start({});
      yield* Effect.promise(() => received.promise);
      if (mode === "reset") {
        yield* queue.reset;
        yield* wait;
      } else {
        const waiter = yield* wait.pipe(Effect.forkChild({ startImmediately: true }));
        yield* Fiber.interrupt(waiter);
      }
      yield* Effect.promise(() => closed.promise);
    }).pipe(Effect.scoped),
  );
});

it("uses the same binding rules for settings and scheduled backup", () => {
  const id = ProviderInstanceId.make("codex");
  const settings = (token: string, enabled = true): ServerSettings => ({
    ...DEFAULT_SERVER_SETTINGS,
    remoteCloudAutoBackupEnabled: true,
    remoteCloudAutoBackupTargetInstanceId: id,
    remoteCloudAutoBackupTargetHostUrl: remote.remoteWorkspaceUrl,
    providerInstances: {
      [id]: {
        driver: ProviderDriverKind.make("codex"),
        enabled,
        config: { ...remote, remotePairingToken: token },
      },
    },
  });
  const valid = settings(remote.remotePairingToken);
  expect(resolveAutoBackupTarget(valid).status).toBe("ready");
  expect(resolveAutoBackupRemoteSyncTarget(valid, ".")?.wsUrl).toBe(remote.remoteWorkspaceUrl);
  expect(resolveAutoBackupTarget(settings(SECRET_REDACTED)).status).toBe("ready");
  expect(resolveAutoBackupTarget(settings("t3sk_short")).status).toBe("missing_credentials");
  expect(resolveAutoBackupRemoteSyncTarget(settings(""), ".")).toBeNull();
  expect(resolveAutoBackupTarget(settings("", false)).status).toBe("host_disabled");
  expect(resolveAutoBackupTarget({ ...valid, remoteCloudAutoBackupEnabled: false }).status).toBe(
    "disabled",
  );
  expect(resolveAutoBackupTarget({ ...valid, remoteCloudAutoBackupTargetHostUrl: "" }).status).toBe(
    "incomplete_binding",
  );
  expect(
    resolveAutoBackupTarget({ ...valid, remoteCloudAutoBackupTargetHostUrl: "ws://localhost/ws" })
      .status,
  ).toBe("url_mismatch");
});
