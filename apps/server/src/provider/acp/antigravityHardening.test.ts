import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  AntigravitySettings,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
} from "@t3tools/contracts";
import * as Runtime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { defaultAcpInitializeResult, makeFakeAcpRuntime } from "@t3tools/provider-acp/testing";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Spawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { AcpRequestError } from "effect-acp/errors";
import { expect } from "vite-plus/test";
import { makeAntigravityAdapter } from "../../orchestration-v2/Adapters/AntigravityAdapter.ts";
import { makeAntigravityTextGeneration } from "../../textGeneration/AntigravityTextGeneration.ts";
import { makeAntigravityProvider } from "../AntigravityProvider.ts";
import { makeAntigravityAcpRuntime } from "./AntigravityAcpSupport.ts";

const sessionId = "2bfc9315-ad74-4cc6-88dd-b06c1eab4550";
const instanceId = ProviderInstanceId.make("agy-hardening");
const initializeResult = defaultAcpInitializeResult({
  agentInfo: { name: "Antigravity ACP Server", version: "1.5.22" },
  agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
});
const choice = (id: string, value: string, values: string[]) => ({
  id,
  name: id,
  type: "select" as const,
  currentValue: value,
  options: values.map((item) => ({ value: item, name: item })),
});
const model = (value: string) => ({
  ...choice("model", value, ["alpha", "beta"]),
  category: "model" as const,
});
const thought = (value: string) => choice("thought_level", value, ["low", "high"]);
const configOptions = [model("alpha"), thought("low")];

const mockAgent = Effect.fn("hardening.mockAgent")(function* (stall?: string, conflict = false) {
  const stdout = yield* Queue.unbounded<Uint8Array>();
  const started = yield* Deferred.make<void>();
  const killed = yield* Deferred.make<void>();
  const methods: string[] = [];
  const mcpLists: string[][] = [];
  const send = (body: object) =>
    Queue.offer(
      stdout,
      new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n"),
    );
  let current = "alpha";
  const stdin = Sink.forEach((bytes: Uint8Array) =>
    Effect.gen(function* () {
      for (const line of new TextDecoder().decode(bytes).trim().split("\n")) {
        const { method, id, params } = JSON.parse(line) as {
          method: string;
          id: number;
          params: { configId: string; value: string; mcpServers: { name: string }[] };
        };
        methods.push(method);
        if (method === stall) {
          yield* Deferred.succeed(started, undefined);
          continue;
        }
        switch (method) {
          case "initialize":
            yield* send({ id, result: initializeResult });
            break;
          case "session/new":
            mcpLists.push(params.mcpServers.map((server) => server.name));
            yield* send({ id, result: { sessionId, configOptions } });
            break;
          case "session/set_config_option": {
            if (params.configId === "model") current = params.value;
            const thinking = params.configId === "thought_level";
            if (thinking) {
              yield* send({
                method: "session/update",
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: "config_option_update",
                    configOptions: conflict ? [model(current), thought("low")] : [model(current)],
                  },
                },
              });
            }
            yield* send({
              id,
              result: { configOptions: thinking ? [thought(params.value)] : [model(current)] },
            });
            break;
          }
          case "session/prompt":
            yield* send({ id, result: { stopReason: "end_turn" } });
            break;
          default:
            if (id !== undefined) yield* send({ id, result: {} });
        }
      }
    }),
  );
  const spawner = Spawner.make(() =>
    Effect.succeed(
      Spawner.makeHandle({
        pid: Spawner.ProcessId(456789),
        exitCode: Effect.never,
        exitStatus: Effect.never,
        isRunning: Effect.succeed(true),
        kill: () => Deferred.succeed(killed, undefined).pipe(Effect.asVoid),
        stdin,
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      }),
    ),
  );
  return { spawner, methods, started, killed, mcpLists };
});

const makeWire = Effect.fn("hardening.makeWire")(function* (stall?: string, conflict = false) {
  const { spawner, methods, started, killed } = yield* mockAgent(stall, conflict);
  const runtime = yield* Runtime.make({
    cwd: process.cwd(),
    spawn: { command: "fake-agy", args: [] },
    clientInfo: { name: "test", version: "1" },
    authenticateEagerly: true,
    authMethodId: "test",
    authenticateTimeout: 80,
    configWriteTimeout: 80,
    cancelBehavior: "wait-for-prompt",
  }).pipe(Effect.provideService(Spawner.ChildProcessSpawner, spawner));
  return { runtime, methods, started, killed };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("Antigravity wire", (it) => {
  it.effect("filters profile MCP servers on initial and subsequent session/new requests", () =>
    Effect.gen(function* () {
      const { spawner, mcpLists } = yield* mockAgent();
      const mcpServers = ["t3-code", "echoes", "other"].map((name) => ({
        name,
        command: name,
        args: [],
        env: [],
      }));
      const runtime = yield* makeAntigravityAcpRuntime({
        cwd: process.cwd(),
        childProcessSpawner: spawner,
        spawn: { command: "fake-agy", args: [] },
        mcpServers,
        profileMcpNames: ["echoes"],
      });
      yield* runtime.start();
      yield* runtime.newSession({ mcpServers });
      expect(mcpLists).toEqual([
        ["t3-code", "other"],
        ["t3-code", "other"],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["authenticate", "session/set_config_option", "session/set_model"])(
    "retires a stalled %s and releases queued writes",
    (method) =>
      Effect.gen(function* () {
        const { runtime, started, killed } = yield* makeWire(method);
        if (method !== "authenticate") yield* runtime.start();
        const request =
          method === "authenticate"
            ? runtime.start().pipe(Effect.asVoid)
            : method === "session/set_model"
              ? runtime.setSessionModel("beta").pipe(Effect.asVoid)
              : runtime.setModel("beta");
        const first = yield* request.pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(started);
        const queued =
          method === "authenticate"
            ? runtime.start().pipe(Effect.asVoid)
            : runtime.setModel("alpha");
        const second = yield* queued.pipe(
          Effect.flip,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust(81);
        expect(yield* Fiber.join(first)).toMatchObject({ _tag: "AcpTransportError", method });
        expect(yield* Fiber.join(second)).toMatchObject({ _tag: "AcpTransportError", method });
        expect(yield* runtime.getConfigOptions).toEqual([]);
        yield* Deferred.await(killed);
        expect(yield* runtime.cancel.pipe(Effect.flip)).toMatchObject({ method });
      }).pipe(Effect.scoped),
  );

  it.effect("retains both fields through 24 interleaved model notifications", () =>
    Effect.gen(function* () {
      const { runtime, methods } = yield* makeWire();
      yield* runtime.start();
      for (let index = 0; index < 24; index++) {
        const next = index % 2 ? "alpha" : "beta";
        const level = index % 2 ? "low" : "high";
        yield* runtime.setModel(next);
        yield* runtime.setConfigOption("thought_level", level);
        expect((yield* runtime.getConfigOptions).map((option) => option.currentValue)).toEqual([
          next,
          level,
        ]);
      }
      expect(methods.filter((method) => method === "session/set_config_option")).toHaveLength(48);
    }).pipe(Effect.scoped),
  );

  it.effect("rechecks a conflicting thinking notification even when the cached value matches", () =>
    Effect.gen(function* () {
      const { runtime, methods } = yield* makeWire(undefined, true);
      yield* runtime.start();
      yield* runtime.setConfigOption("thought_level", "high");
      yield* runtime.setConfigOption("thought_level", "high");
      expect(methods.filter((method) => method === "session/set_config_option")).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("drops an early stop before dispatch and leaves the next prompt usable", () =>
    Effect.gen(function* () {
      const { runtime, methods } = yield* makeWire();
      yield* runtime.start();
      const dispatched = yield* Deferred.make<void>();
      const request = { prompt: [{ type: "text" as const, text: "test" }] };
      let stopped = false;
      const ready = yield* Deferred.make<void>();
      const pending = yield* Deferred.await(ready).pipe(
        Effect.andThen(runtime.prompt(request, { dispatched, stopped: () => stopped })),
        Effect.forkChild({ startImmediately: true }),
      );
      stopped = true;
      yield* runtime.cancelPrompt!(dispatched);
      yield* Deferred.succeed(ready, undefined);
      expect((yield* Fiber.join(pending)).stopReason).toBe("cancelled");
      expect(methods).not.toContain("session/prompt");
      expect(methods).not.toContain("session/cancel");
      expect((yield* runtime.prompt(request)).stopReason).toBe("end_turn");
    }).pipe(Effect.scoped),
  );

  it.effect("sends cancel after dispatch and retires a silent prompt in 15 seconds", () =>
    Effect.gen(function* () {
      const { runtime, methods, started, killed } = yield* makeWire("session/prompt");
      yield* runtime.start();
      const dispatched = yield* Deferred.make<void>();
      yield* runtime
        .prompt({ prompt: [{ type: "text", text: "test" }] }, { dispatched })
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const stop = yield* runtime.cancelPrompt!(dispatched).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("15 seconds");
      expect(yield* Fiber.join(stop)).toMatchObject({ method: "session/cancel" });
      yield* Deferred.await(killed);
      expect(methods.slice(-2)).toEqual(["session/prompt", "session/cancel"]);
    }).pipe(Effect.scoped),
  );

  const title = {
    cwd: process.cwd(),
    modelSelection: { instanceId, model: "alpha" },
    message: "hello",
  };
  it.effect("charges time waiting for the process and cold startup to the same deadline", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const service = yield* makeAntigravityTextGeneration({
        profileDirectory: process.cwd(),
        isRemote: true,
        withProcess: (_stop, task) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Effect.sleep(60)),
            Effect.andThen(task),
          ),
        makeRuntime: () => Effect.never,
      });
      const result = yield* service
        .generateBranchName({ ...title, responseTimeout: "100 millis" })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(entered);
      yield* TestClock.adjust(101);
      expect((yield* Fiber.join(result)).detail).toContain("timed out");
    }),
  );

  it.effect.each([
    { code: 429, category: "quota" },
    { code: -32000, category: "auth" },
    { code: 403, category: "permission" },
  ])("preserves refusal $code as $category", ({ code, category }) =>
    Effect.gen(function* () {
      const service = yield* makeAntigravityTextGeneration({
        profileDirectory: process.cwd(),
        isRemote: true,
        withProcess: (_stop, task) => task,
        makeRuntime: () => Effect.fail(new AcpRequestError({ code, errorMessage: "refused" })),
      });
      const error = yield* service.generateThreadTitle(title).pipe(Effect.flip);
      expect(error.cause).toMatchObject({ category });
      expect(error.detail).toMatch(/unauthorized|forbidden|quota/i);
    }),
  );
});

const decodeAntigravitySettings = Schema.decodeEffect(AntigravitySettings);

it.effect("clears email-less quota on account rotation and rejects late session starts", () =>
  Effect.gen(function* () {
    const reads: string[] = [];
    const provider = yield* makeAntigravityProvider(
      yield* decodeAntigravitySettings({ enabled: true }),
      {
        stampIdentity: (draft) =>
          Effect.succeed({ ...draft, instanceId, driver: ProviderDriverKind.make("antigravity") }),
        probe: Effect.succeed(initializeResult),
        supportsTextGeneration: Effect.succeed(true),
        usageAccess: Effect.succeed(true),
        refreshOnInterval: false,
        refreshUsageOnHealthCheck: false,
        refreshUsageOnSessionStart: false,
        probeUsage: (_request, account) =>
          Effect.sync(() => {
            reads.push(account!.accountId);
            return {
              checkedAt: "2026-10-09T12:00:00.000Z",
              windows: [
                { id: "week", kind: "weekly" as const, label: "Week", usedPercent: account!.order },
              ],
            };
          }),
      },
    );
    const started = {
      sessionId,
      initializeResult,
      sessionSetupResult: { sessionId, configOptions },
      modelConfigId: "model",
    };
    const first = { accountId: "one", remoteAccountFingerprint: "fingerprint-one", order: 1 };
    const second = { accountId: "two", remoteAccountFingerprint: "fingerprint-two", order: 2 };
    yield* provider.onSessionStarted(started, undefined, { account: first });
    yield* provider.snapshot.refreshUsage({ fresh: true });
    expect((yield* provider.snapshot.getSnapshot).usageLimits?.windows[0]?.usedPercent).toBe(1);
    yield* provider.onSessionStarted(started, undefined, { account: second });
    expect((yield* provider.snapshot.getSnapshot).usageLimits).toBeUndefined();
    yield* provider.onSessionStarted(started, undefined, { account: first });
    expect(provider.isActiveAccount(first)).toBe(false);
    yield* provider.snapshot.refreshUsage({ fresh: true });
    const snapshot = yield* provider.snapshot.getSnapshot;
    expect(snapshot.auth.remoteAccountFingerprint).toBe(second.remoteAccountFingerprint);
    expect(snapshot.usageLimits?.windows[0]?.usedPercent).toBe(2);
    expect(reads).toEqual(["one", "two"]);
  }).pipe(Effect.provide(AdapterHarness.testLayer())),
);

it.effect("keeps remote children unknown on resume and ignores unconfirmed compact", () =>
  Effect.gen(function* () {
    const ops: string[] = [];
    const completed: string[] = [];
    const adapter = yield* makeAntigravityAdapter({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      isRemote: true,
      profileDirectory: process.cwd(),
      withProcess: (_stop, task) => task,
      defaultModel: Effect.undefined,
      onAccountTurnCompleted: (account) =>
        Effect.sync(() => void completed.push(account.accountId)),
      makeRuntime: (input) =>
        Effect.gen(function* () {
          input.onRemoteAccount?.({
            accountId: "allocated",
            remoteAccountFingerprint: "fp",
            order: 1,
          });
          const fake = yield* makeFakeAcpRuntime({
            sessionId,
            initializeResult,
            configOptions,
            onStart: (controller) =>
              controller.emitAvailableCommands([{ name: "compact", description: "compact" }]).pipe(
                Effect.as({
                  sessionId,
                  initializeResult,
                  sessionSetupResult: { sessionId, configOptions },
                  modelConfigId: "model",
                }),
              ),
            onCancel: () => Effect.sync(() => void ops.push("cancel")),
            onPrompt: (_payload, _options, controller) =>
              Effect.gen(function* () {
                ops.push("prompt");
                if (ops.length === 1)
                  yield* controller.emitSessionUpdate({
                    sessionUpdate: "usage_update",
                    used: 9000,
                    size: 100000,
                  });
                if (ops.length === 3)
                  yield* controller.emitSessionUpdate({
                    sessionUpdate: "usage_update",
                    used: 2000,
                    size: 100000,
                  });
                if (ops.length === 4)
                  yield* controller.emitSessionUpdate({
                    sessionUpdate: "compaction_update",
                    compactionId: "confirmed",
                    status: "completed",
                  });
                return { stopReason: "end_turn" as const };
              }),
          });
          return fake.attach(input);
        }),
    });
    const harness = yield* AdapterHarness.open(adapter, {
      initialNativeThreadId: sessionId,
      model: "alpha",
    });
    const thread = yield* harness.ensureThread();
    yield* thread.turn("resume", { restartContinuationOfRunId: RunId.make("interrupted") });
    expect(ops).toEqual(["prompt"]);
    expect(thread.currentProviderThread().contextUsage?.usedTokens).toBe(9000);
    const compact = yield* thread.compact();
    expect((yield* compact.awaitTerminal()).status).toBe("completed");
    expect(harness.turnItems(compact).filter((item) => item.type === "compaction")).toEqual([]);
    expect(thread.currentProviderThread().contextUsage?.usedTokens).toBe(9000);
    expect(completed).toEqual(["allocated"]);
    const reduced = yield* thread.compact();
    yield* reduced.awaitTerminal();
    expect(
      harness
        .turnItems(reduced)
        .some((item) => item.type === "compaction" && item.status === "completed"),
    ).toBe(true);
    expect(thread.currentProviderThread().contextUsage?.usedTokens).toBe(2000);
    const confirmed = yield* thread.compact();
    yield* confirmed.awaitTerminal();
    expect(
      harness
        .turnItems(confirmed)
        .some((item) => item.type === "compaction" && item.status === "completed"),
    ).toBe(true);
  }).pipe(Effect.provide(AdapterHarness.testLayer())),
);
