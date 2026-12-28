import { compactionAvailability } from "@t3tools/client-runtime/state/compaction-availability";
import {
  deriveLatestContextWindowSnapshot,
  type ContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import { hasAvailableCompactionProvider } from "./compaction.logic";
import {
  formatComposerContextIndicatorText,
  resolveComposerContextIndicatorMetrics,
} from "./ComposerContextIndicator";

function makeSnapshot(overrides: Partial<ContextWindowSnapshot> = {}): ContextWindowSnapshot {
  return {
    usedTokens: 128_000,
    maxTokens: 1_000_000,
    remainingTokens: 872_000,
    usedPercentage: 12.8,
    remainingPercentage: 87.2,
    inputTokens: 100_000,
    cachedInputTokens: 60_000,
    outputTokens: 28_000,
    autoCompactThreshold: 800_000,
    updatedAt: "2026-03-01T10:00:00.000Z",
    ...overrides,
  } as ContextWindowSnapshot;
}

describe("ComposerContextIndicator", () => {
  it("enables immediate compaction on remote Claude Opus 5.6 with the default window", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("remote-claude"),
      model: "claude-opus-5-6",
    };
    const provider: ServerProvider = {
      instanceId: selection.instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      installed: true,
      enabled: true,
      version: "remote",
      remoteConfigurationId: "fixture",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-30T12:00:00.000Z",
      models: [
        { slug: selection.model, name: "Claude Opus 5.6", isCustom: false, capabilities: null },
      ],
      skills: [],
      slashCommands: [{ name: "compact" }, { name: "review" }],
    };
    const supported = hasAvailableCompactionProvider({
      providers: deriveProviderInstanceEntries([provider]),
      driverKind: provider.driver,
      instanceId: selection.instanceId,
      lockedInstanceId: selection.instanceId,
    });
    const result = compactionAvailability({
      supported,
      activeModel: selection,
      selectedModel: selection,
      idle: true,
      workspaceReady: true,
      blocked: false,
      unavailable: false,
      canOperate: true,
      pendingRequest: false,
      hasConversation: true,
      switchingContext: false,
      supportsRequireIdle: true,
    });
    expect(result.immediate).toEqual({ available: true });
    const usage = deriveLatestContextWindowSnapshot(
      [],
      {
        usedTokens: 120_000,
        maxTokens: 1_000_000,
        updatedAt: provider.checkedAt,
      },
      null,
      { claudeWindow: "" },
    );
    expect(resolveComposerContextIndicatorMetrics(usage!).autoCompactThreshold).toBe(967_000);
  });

  it("computes percentage, circular progress fraction, tone thresholds, and cache hit ratio", () => {
    const low = resolveComposerContextIndicatorMetrics(makeSnapshot());
    expect(low.usedPercent).toBe(13);
    expect(low.tone).toBe("default");
    expect(low.cacheHitPercent).toBe(60);
    expect(low.ringFraction).toBeCloseTo(0.128, 3);

    const warning = resolveComposerContextIndicatorMetrics(
      makeSnapshot({ usedTokens: 820_000, usedPercentage: 82 }),
    );
    expect(warning.usedPercent).toBe(82);
    expect(warning.tone).toBe("warning");

    const error = resolveComposerContextIndicatorMetrics(
      makeSnapshot({ usedTokens: 930_000, usedPercentage: 93 }),
    );
    expect(error.usedPercent).toBe(93);
    expect(error.tone).toBe("error");

    const unbounded = resolveComposerContextIndicatorMetrics(
      makeSnapshot({ maxTokens: null, usedPercentage: null, usedTokens: 24_500 }),
    );
    expect(unbounded.usedPercent).toBeNull();
    expect(unbounded.tone).toBe("default");
    expect(unbounded.ringFraction).toBe(0);
  });

  it("formats compact primary percentage and detailed token labels across low, high, and unbounded snapshots", () => {
    const low = formatComposerContextIndicatorText(
      resolveComposerContextIndicatorMetrics(
        makeSnapshot({ usedTokens: 128_000, maxTokens: 1_000_000, usedPercentage: 12.8 }),
      ),
      "en-US",
    );
    expect(low.primaryText).toBe("13%");
    expect(low.detailText).toBe("128k/1m");

    const tiny = formatComposerContextIndicatorText(
      resolveComposerContextIndicatorMetrics(
        makeSnapshot({ usedTokens: 5_000, maxTokens: 1_000_000, usedPercentage: 0.5 }),
      ),
      "en-US",
    );
    expect(tiny.primaryText).toBe("1%");
    expect(tiny.detailText).toBe("5k/1m");

    const unbounded = formatComposerContextIndicatorText(
      resolveComposerContextIndicatorMetrics(
        makeSnapshot({ usedTokens: 24_500, maxTokens: null, usedPercentage: null }),
      ),
      "en-US",
    );
    expect(unbounded.primaryText).toBe("25k");
    expect(unbounded.detailText).toBeNull();
  });

  it("P2-R4-05: hides cache hit percentage when numerator or denominator is missing while preserving explicit 0%", () => {
    const missingCached = resolveComposerContextIndicatorMetrics(
      makeSnapshot({ inputTokens: 100_000, cachedInputTokens: null }),
    );
    expect(missingCached.cacheHitPercent).toBeNull();

    const missingInput = resolveComposerContextIndicatorMetrics(
      makeSnapshot({ inputTokens: null, cachedInputTokens: 60_000 }),
    );
    expect(missingInput.cacheHitPercent).toBeNull();

    const zeroInput = resolveComposerContextIndicatorMetrics(
      makeSnapshot({ inputTokens: 0, cachedInputTokens: 0 }),
    );
    expect(zeroInput.cacheHitPercent).toBeNull();

    const explicitZeroCached = resolveComposerContextIndicatorMetrics(
      makeSnapshot({ inputTokens: 100_000, cachedInputTokens: 0 }),
    );
    expect(explicitZeroCached.cacheHitPercent).toBe(0);
    for (const [cachedInputTokens, expected] of [
      [60, 60],
      [100, 100],
      [120, null],
    ] as const) {
      expect(
        resolveComposerContextIndicatorMetrics(
          makeSnapshot({ inputTokens: 100, cachedInputTokens }),
        ).cacheHitPercent,
      ).toBe(expected);
    }
  });
});
