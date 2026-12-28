import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Spawner from "effect/process/ChildProcessSpawner";
import type { SessionConfigOption, SessionNotification } from "effect-acp/compat";

import * as Harness from "../../../provider-testing/src/adapterHarness.ts";
import { defaultAcpInitializeResult, makeFakeAcpRuntime } from "../testing.ts";
import * as Runtime from "./AcpSessionRuntime.ts";
import { bufferStartupMetadata, makeConfigMerge } from "./acpConfigMerge.ts";
import { AcpProviderCapabilities, makeAcpAdapter } from "./adapter.ts";

const option = (id: string, currentValue: string): SessionConfigOption => ({
  id,
  name: id,
  type: "select",
  currentValue,
  options: (id === "model" ? ["alpha", "beta"] : ["low", "high"]).map((value) => ({
    value,
    name: value,
  })),
});
const high = option("effort", "high");
const low = option("effort", "low");
const beta = option("model", "beta");
const alpha = option("model", "alpha");

it.effect("projects startup deltas and revalidates stale response fields over ACP", () =>
  Effect.gen(function* () {
    const output = yield* Queue.unbounded<Uint8Array>();
    const writes: string[] = [];
    const send = (body: object) =>
      Queue.offer(
        output,
        new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n"),
      );
    const patch = (field: SessionConfigOption) =>
      send({
        method: "session/update",
        params: {
          sessionId: "root",
          update: { sessionUpdate: "config_option_update", configOptions: [field] },
        },
      });
    const stdin = Sink.forEach((bytes: Uint8Array) =>
      Effect.gen(function* () {
        for (const line of new TextDecoder().decode(bytes).trim().split("\n")) {
          const { method, id, params } = JSON.parse(line) as {
            method: string;
            id: number;
            params: { configId: string };
          };
          if (method === "initialize") yield* send({ id, result: defaultAcpInitializeResult() });
          else if (method === "session/new") {
            yield* patch(high);
            yield* patch(beta);
            yield* send({ id, result: { sessionId: "root", configOptions: [alpha, low] } });
          } else if (method === "session/set_config_option") {
            writes.push(params.configId);
            yield* send({
              id,
              result: { configOptions: params.configId === "model" ? [alpha, low] : [high] },
            });
          } else if (id !== undefined) yield* send({ id, result: {} });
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
          kill: () => Effect.void,
          stdin,
          stdout: Stream.fromQueue(output),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      ),
    );
    const runtime = yield* Runtime.make({
      cwd: process.cwd(),
      spawn: { command: "fake-acp", args: [] },
      clientInfo: { name: "test", version: "1" },
    }).pipe(Effect.provideService(Spawner.ChildProcessSpawner, spawner));
    const startup = yield* runtime.start();
    assert.deepEqual(
      startup.sessionSetupResult.configOptions?.map((field) => field.currentValue),
      ["beta", "high"],
    );
    yield* runtime.setConfigOption("model", "alpha");
    assert.deepEqual(
      (yield* runtime.getConfigOptions).map((field) => field.currentValue),
      ["alpha", "high"],
    );
    yield* runtime.setConfigOption("effort", "high");
    assert.deepEqual(writes, ["model", "effort"]);
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

describe("ACP incremental configuration", () => {
  it("folds startup patches within a session before applying setup defaults", () => {
    const patch = (sessionId: string, field: SessionConfigOption): SessionNotification => ({
      sessionId,
      update: { sessionUpdate: "config_option_update", configOptions: [field] },
    });
    const buffered = [patch("root", high), patch("child", low), patch("root", beta)].reduce<
      readonly SessionNotification[]
    >(bufferStartupMetadata, []);
    const config = makeConfigMerge("root");
    let current: readonly SessionConfigOption[] = [alpha, low];
    for (const { sessionId, update } of buffered) {
      if (sessionId === config.sessionId && update.sessionUpdate === "config_option_update") {
        current = config.notify(current, update.configOptions);
      }
    }
    assert.deepEqual(current, [beta, high]);
  });

  it("retains confirmed effort across a stale model reply and rechecks the conflict", () => {
    const config = makeConfigMerge("root");
    const current = config.begin("effort", "high")([alpha, low], [high]);
    const reply = config.begin("model", "beta")(current, [beta, low]);
    assert.deepEqual(reply, [beta, high]);
    assert.isTrue(config.canSkip("model"));
    assert.isFalse(config.canSkip("effort"));
    assert.deepEqual(config.begin("effort", "high")(reply, [high]), [beta, high]);
    assert.isTrue(config.canSkip("effort"));
  });
});

const instanceId = ProviderInstanceId.make("test-agy");
type Update = SessionNotification["update"];
const usage = (used: number): Update => ({ sessionUpdate: "usage_update", used, size: 100_000 });
const progress: Update = {
  sessionUpdate: "compaction_update",
  compactionId: "one",
  status: "in_progress",
};
const summary: Update = {
  sessionUpdate: "compaction_summary_chunk",
  compactionId: "one",
  content: { type: "text", text: "draft" },
};
const completed: Update = { ...progress, status: "completed" };

const open = Effect.fn("test.openAgy")(function* (updates: readonly Update[], foreign = false) {
  const fake = yield* makeFakeAcpRuntime({
    sessionId: "root",
    configOptions: [{ ...alpha, category: "model" }],
    onPrompt: Effect.fn("test.prompt")(function* (_payload, _options, ctrl) {
      for (const update of ctrl.prompts().length === 1 ? [usage(9_000)] : updates) {
        yield* ctrl.emitSessionUpdate(
          update,
          foreign && ctrl.prompts().length > 1 && update.sessionUpdate === "usage_update"
            ? "other"
            : "root",
        );
      }
      return { stopReason: "end_turn" as const };
    }),
  });
  const adapter = yield* makeAcpAdapter({
    instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    flavor: {
      driver: ProviderDriverKind.make("antigravity"),
      capabilities: AcpProviderCapabilities,
      supportsCompaction: true,
      requireCompactionEvidence: true,
      makeRuntime: (input) => Effect.succeed(fake.attach(input)),
    },
  });
  const harness = yield* Harness.open(adapter, { model: "alpha" });
  const thread = yield* harness.ensureThread();
  yield* thread.turn("first");
  const reading = () =>
    harness.eventsOf("provider_thread.updated").at(-1)?.providerThread.contextUsage;
  assert.equal(reading()?.usedTokens, 9_000);
  return { thread, harness, reading };
});

describe("ACP compaction evidence", () => {
  it.effect.each([
    { name: "progress only", updates: [progress], expected: 9_000, success: false },
    { name: "summary only", updates: [summary], expected: 9_000, success: false },
    {
      name: "another session's drop",
      updates: [progress, usage(2_000)],
      expected: 9_000,
      success: false,
      foreign: true,
    },
    {
      name: "drop after progress",
      updates: [progress, usage(2_000)],
      expected: 2_000,
      success: true,
    },
    {
      name: "drop before completion",
      updates: [progress, usage(2_000), completed],
      expected: 2_000,
      success: true,
    },
    { name: "explicit completion", updates: [completed], expected: undefined, success: true },
    { name: "drop only", updates: [usage(2_000)], expected: 2_000, success: true },
  ])("$name", ({ updates, expected, success, foreign }) =>
    Effect.gen(function* () {
      const { thread, harness, reading } = yield* open(updates, foreign);
      const { turn } = yield* thread.turn("/compact");
      const items = harness
        .turnItems(turn)
        .filter((item) => item.type === "compaction" && item.status === "completed");
      assert.equal(items.length, success ? 1 : 0);
      if (success) assert.include(items[0], { beforeTokenCount: 9_000 });
      if (expected === 2_000) assert.include(items[0], { afterTokenCount: 2_000 });
      assert.equal(reading()?.usedTokens, expected);
    }).pipe(Effect.provide(Harness.testLayer())),
  );

  it.effect("does not restamp alpha context during a beta turn", () =>
    Effect.gen(function* () {
      const { thread, reading } = yield* open([]);
      assert.equal(reading()?.sampledModel, "alpha");
      assert.isDefined(reading()?.sampledTurnId);
      assert.isDefined(reading()?.sampledAt);
      yield* thread.turn("second", { modelSelection: { instanceId, model: "beta" } });
      assert.isNull(reading());
    }).pipe(Effect.provide(Harness.testLayer())),
  );
});
