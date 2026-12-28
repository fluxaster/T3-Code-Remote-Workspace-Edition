import {
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  type OrchestrationV2ProviderTurn,
  type ServerProvider,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AnalyticsService from "./AnalyticsService.ts";
import { modelLabel } from "./ProviderDimensions.ts";
import {
  ProviderTurnAnalytics,
  RequestUsageLedger,
  layer,
  providerTurnProperties,
  type ProviderTurnAnalyticsContext,
  type ProviderTurnSegment,
} from "./ProviderUsageAnalytics.ts";

const makeServerProvider = (driver: string, models: ReadonlyArray<string>): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-06-01T12:00:00.000Z",
  models: models.map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
  })),
  slashCommands: [],
  skills: [],
});

const providers: ReadonlyArray<ServerProvider> = [
  makeServerProvider("codex", ["gpt-6-sol"]),
  makeServerProvider("claudeAgent", ["claude-opus-5-5"]),
];
const label = (driver: string, model: string) => modelLabel(providers, driver, model);

const at = (ms: number) => DateTime.makeUnsafe(ms);
const complete = (
  input: number,
  output: number,
  extra: Partial<Extract<TurnTokenUsage, { readonly usageStatus: "complete" }>> = {},
): TurnTokenUsage => ({
  usageStatus: "complete",
  usageScope: "main_agent",
  hasSubagents: false,
  inputTokens: input,
  outputTokens: output,
  ...extra,
});

const turn = (id: string, usage: TurnTokenUsage): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(id),
  providerThreadId: ProviderThreadId.make("provider-thread"),
  nodeId: NodeId.make(`node:${id}`),
  runAttemptId: null,
  nativeTurnRef: null,
  ordinal: 1,
  status: "completed",
  startedAt: at(1_000),
  completedAt: at(4_000),
  turnTokenUsage: usage,
});

const context = (runId: string, segment: ProviderTurnSegment): ProviderTurnAnalyticsContext => ({
  runId: RunId.make(runId),
  modelSelection: {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6-sol",
    options: [
      { id: "reasoningEffort", value: "xhigh" },
      { id: "serviceTier", value: "priority" },
    ],
  },
  runtimeMode: "full-access",
  interactionMode: "default",
  origin: { createdBy: "user", creationSource: "web", scheduled: false, subagent: false },
  segment,
});

const settled = (runId: string) => ({
  runId: RunId.make(runId),
  status: "completed" as const,
  completedAt: at(9_000),
  childrenRunning: false,
});

describe("provider usage reporting", () => {
  it("counts a continuation and a child once, even with a replay and a late child", () => {
    const ledger = new RequestUsageLedger();
    const root = context("run-a", "initial");
    ledger.start(RunId.make("run-a"), "codex", root);
    const first = {
      driver: "codex",
      context: root,
      providerTurn: turn("root", complete(100, 10, { models: ["gpt-6-sol"] })),
    };
    ledger.add(first);
    ledger.add(first);
    ledger.add({
      driver: "codex",
      context: context("run-a", "continuation"),
      providerTurn: turn("goal", complete(50, 5, { models: ["gpt-6-sol"] })),
    });
    ledger.add({
      driver: "codex",
      context: context("run-a", "native_child"),
      providerTurn: turn("child", complete(20, 2)),
    });
    const firstRequest = ledger.settle(settled("run-a"), label);
    ledger.add({
      driver: "codex",
      context: context("run-a", "native_child"),
      providerTurn: turn("late-child", complete(7, 1)),
    });
    expect(ledger.settle(settled("run-a"), label)).toBeUndefined();
    ledger.start(RunId.make("run-b"), "codex", context("run-b", "initial"));
    const emptyRequest = ledger.settle(settled("run-b"), label);
    // The whole payload: no run, turn, or thread ids, prompts, or raw model names.
    expect(firstRequest).toEqual({
      reportVersion: 2,
      provider: "codex",
      requestKind: "user",
      terminalStatus: "completed",
      lifecycleObserved: true,
      model: "gpt-6-sol",
      effort: "xhigh",
      serviceTier: "fast",
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
      scheduled: false,
      subagent: false,
      providerTurns: 2,
      continuations: 1,
      steeringRestarts: 0,
      usageStatus: "complete",
      inputTokens: 150,
      outputTokens: 15,
      nativeChildTurns: 1,
      childUsageStatus: "complete",
      childInputTokens: 20,
      childOutputTokens: 2,
      durationMs: 8_000,
    });
    expect(emptyRequest).toMatchObject({ providerTurns: 0, usageStatus: "unavailable" });
  });

  it.effect("keeps reporting disabled for remote workspace turns", () => {
    const recorded: string[] = [];
    const sink = Layer.succeed(
      AnalyticsService.AnalyticsService,
      AnalyticsService.AnalyticsService.of({
        record: (event) =>
          Effect.sync(() => {
            recorded.push(event);
            return true;
          }),
        flush: Effect.void,
        recordOwners: () => Effect.void,
      }),
    );
    return Effect.gen(function* () {
      const analytics = yield* ProviderTurnAnalytics;
      const root = context("run-a", "initial");
      yield* analytics.runStarted({ runId: RunId.make("run-a"), driver: "codex", context: root });
      yield* analytics.turnCompleted({
        driver: "codex",
        context: root,
        providerTurn: turn("root", complete(100, 10)),
      });
      yield* analytics.runSettled(settled("run-a"));
      expect(recorded).toEqual([]);
    }).pipe(Effect.provide(Layer.merge(layer, sink)));
  });

  it("reports catalog models by slug, custom models by driver, and closed efforts only", () => {
    const routed = (model: string, variant: string) =>
      providerTurnProperties(
        {
          driver: "opencode",
          context: {
            modelSelection: {
              instanceId: ProviderInstanceId.make("opencode"),
              model,
              options: [{ id: "variant", value: variant }],
            },
          },
          providerTurn: turn("t", complete(1, 1, { models: [model] })),
        },
        label,
      );
    expect(routed("my-proxy/claude-opus-5-5", "high")).toMatchObject({
      model: "claude-opus-5-5",
      observedModel: "claude-opus-5-5",
      effort: "high",
    });
    const local = routed("ollama/acme-internal", "secret-variant");
    expect(local).toMatchObject({
      model: "custom:opencode",
      observedModel: "custom:opencode",
    });
    expect(local).not.toHaveProperty("effort");
  });
});
