import { describe, expect, it } from "vite-plus/test";

import { claudeProviderTurnTokenUsage, mergeClaudeStreamUsage } from "./ClaudeContextUsage.ts";

describe("Claude context counters", () => {
  it("uses inclusive input and keeps missing cache counters out of the ratio", () => {
    const at = "2026-06-01T00:00:00.000Z";
    const usage = { input_tokens: 32, cache_creation_input_tokens: 8, cache_read_input_tokens: 60 };
    expect(claudeProviderTurnTokenUsage(usage, null, at)).toMatchObject({
      usedTokens: 100,
      inputTokens: 100,
      cachedInputTokens: 60,
    });
    expect(
      claudeProviderTurnTokenUsage(
        mergeClaudeStreamUsage(usage, { cache_read_input_tokens: 0 }),
        null,
        at,
      ),
    ).toMatchObject({ inputTokens: 40, cachedInputTokens: 0 });
    for (const field of Object.keys(usage)) {
      const partial = mergeClaudeStreamUsage({}, { ...usage, [field]: null });
      const sample = claudeProviderTurnTokenUsage(partial, null, at);
      expect(sample.usedTokens).toBeGreaterThan(0);
      expect(sample.cachedInputTokens).toBeUndefined();
    }
  });
});
