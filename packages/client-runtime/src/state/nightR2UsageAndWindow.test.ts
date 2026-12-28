import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import { collectProviderUsageLimits } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveConversationUsage, tokenGenerationRate } from "./conversationUsage.ts";
import type { ThreadStructure } from "./models.ts";
import { resolveThreadDetailsLimits } from "./providerLimitSummary.ts";

const time = "2026-12-20T00:00:00.000Z";
const now = Date.parse(time);

function provider(
  name: string,
  percent: number,
  fingerprint?: string,
  host?: string,
): ServerProvider {
  const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(now - (100 - percent) * 1000));
  return {
    instanceId: ProviderInstanceId.make(name),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    models: [],
    slashCommands: [],
    skills: [],
    ...(host ? { remoteConfigurationId: host } : {}),
    auth: {
      status: "authenticated",
      email: "same@example.test",
      ...(fingerprint ? { remoteAccountFingerprint: fingerprint } : {}),
    },
    checkedAt,
    usageLimits: {
      checkedAt,
      windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: percent }],
    },
  };
}

describe("Codex account ownership", () => {
  it.each([
    ["other", "host"],
    ["profile", "other-host"],
  ])("separates profile %s on %s", (fingerprint, host) => {
    const first = provider("a", 20, "profile", "host");
    const providers = [first, provider("b", 99, fingerprint, host)];
    const report = collectProviderUsageLimits(first.instanceId, providers, [], now);
    const own = report?.accounts.find((entry) => entry.instanceId === first.instanceId);
    expect(own?.limits.windows[0]?.usedPercent).toBe(20);
    expect(resolveThreadDetailsLimits(first.instanceId, null, providers, [], now)).toEqual({
      kind: "instance",
      limits: own?.limits,
    });
  });
  it("still deduplicates local logins by email", () => {
    const local = provider("local", 20);
    const providers = [local, provider("new", 30)];
    const accounts = collectProviderUsageLimits(local.instanceId, providers, [], now)?.accounts;
    expect(accounts).toHaveLength(1);
    expect(accounts?.[0]?.limits.windows[0]?.usedPercent).toBe(30);
    expect(resolveThreadDetailsLimits(local.instanceId, null, providers, [], now)).toEqual({
      kind: "instance",
      limits: accounts?.[0]?.limits,
    });
  });
});

function sample(
  driver: "antigravity" | "claudeAgent",
  contextUsage?: ThreadTokenUsageSnapshot,
  window = "750000",
  threshold?: number,
  confirmedRemote = true,
) {
  const instanceId = ProviderInstanceId.make("remote");
  const models = driver === "antigravity" ? ["alpha", "beta"] : ["claude"];
  const selection = { instanceId, model: models.at(-1)! };
  const projection = {
    thread: { id: "chat", activeProviderThreadId: "p", modelSelection: selection },
    providerThreads: [
      {
        providerInstanceId: instanceId,
        id: "p",
        nativeThreadRef: { nativeId: "root" },
        updatedAt: DateTime.makeUnsafe(now + 5000),
        nativeMetadata: { modelSelection: selection },
        contextUsage,
      },
    ],
    runs: models.map((model) => ({
      id: model,
      modelSelection: { instanceId, model },
      activeAttemptId: model,
      providerThreadId: "p",
      status: "completed",
    })),
    attempts: models.map((model) => ({
      id: model,
      runId: model,
      rootNodeId: "root",
      providerInstanceId: instanceId,
    })),
    providerTurns: models.map((model, ordinal) => ({
      id: model,
      model,
      ordinal,
      runAttemptId: model,
      nodeId: "root",
      providerThreadId: "p",
      startedAt: DateTime.makeUnsafe(now - 1000),
      completedAt: DateTime.makeUnsafe(now),
      status: "completed",
      turnTokenUsage: {
        usageStatus: "complete",
        inputTokens: 1000,
        cachedInputTokens: 800,
        outputTokens: 100,
      },
      ...(driver === "claudeAgent"
        ? {
            tokenUsage: {
              usedTokens: 1000,
              maxTokens: 1_000_000,
              updatedAt: time,
              ...(threshold
                ? {
                    autoCompactThreshold: threshold,
                    autoCompactThresholdEstimated: true,
                    ...(confirmedRemote ? { thresholdFromRemoteWindow: true as const } : {}),
                  }
                : {}),
            },
          }
        : {}),
    })),
    nodes: [],
    messages: [],
  } as unknown as ThreadStructure;
  return deriveConversationUsage({
    projection,
    environmentId: EnvironmentId.make("local"),
    entries: [
      {
        item: {
          type: "assistant_message",
          runId: selection.model,
          providerTurnId: selection.model,
          startedAt: DateTime.makeUnsafe(now - 1000),
          completedAt: DateTime.makeUnsafe(now),
        } as unknown as ThreadStructure["turnItems"][number],
      },
    ],
    isWorking: false,
    activeRunId: null,
    workStartedAt: null,
    settings: {
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make(driver),
          enabled: true,
          config: {
            remoteExecutionMode: "remote",
            remoteWorkspaceUrl: "http://127.0.0.1:4192",
            autoCompactWindow: window,
          },
        },
      },
    },
  });
}

describe("context sampling", () => {
  const old = { usedTokens: 9000, maxTokens: 100_000 };
  it("ignores legacy alpha readings even if beta metadata was updated later", () => {
    expect(sample("antigravity", old).snapshot).toBeNull();
  });
  it("requires a matching turn, time and model before adding cache totals", () => {
    const fresh = { ...old, sampledAt: time, sampledTurnId: "beta", sampledModel: "beta" };
    for (const stale of [
      { sampledTurnId: "alpha" },
      { sampledModel: "alpha" },
      { sampledAt: DateTime.formatIso(DateTime.makeUnsafe(now - 5000)) },
    ]) {
      expect(sample("antigravity", { ...fresh, ...stale }).snapshot).toBeNull();
    }
  });
  it("restores beta cache and throughput when its own context arrives", () => {
    const { snapshot, telemetry } = sample("antigravity", {
      usedTokens: 24_000,
      maxTokens: 128_000,
      sampledAt: time,
      sampledTurnId: "beta",
      sampledModel: "beta",
    });
    expect(snapshot).toMatchObject({
      usedTokens: 24_000,
      updatedAt: time,
      inputTokens: 1000,
      cachedInputTokens: 800,
    });
    expect(
      tokenGenerationRate(telemetry!.latestTurnOutputTokens, telemetry!.latestTurnDurationMs),
    ).toBe(100);
  });
});

describe("Claude remote window", () => {
  it("prefers the current Host window over the request, reserving 33k once", () => {
    expect(sample("claudeAgent", undefined, "750000", 467_000).bounds).toMatchObject({
      autoCompactThreshold: 467_000,
      windowSource: "confirmed",
      thresholdSource: "reported",
      claudeReserveTokens: 33_000,
    });
  });
  it("recomputes legacy unconfirmed estimates from current settings", () => {
    for (const [window, threshold] of [
      ["750000", 717_000],
      ["600000", 567_000],
      ["", 967_000],
    ] as const) {
      expect(sample("claudeAgent", undefined, window, 717_000, false).bounds).toMatchObject({
        autoCompactThreshold: threshold,
        windowSource: "estimated",
        thresholdSource: window ? "configured" : "model",
      });
    }
  });
});
