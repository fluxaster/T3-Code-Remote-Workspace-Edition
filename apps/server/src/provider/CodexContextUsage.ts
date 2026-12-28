import { parseAutoCompactWindow } from "@t3tools/contracts";
import type * as CodexSchema from "effect-codex-app-server/schema";

export function codexProviderTurnTokenUsage(
  tokenUsage: CodexSchema.V2ThreadTokenUsageUpdatedNotification["tokenUsage"],
  updatedAt: string,
  autoCompactWindow?: string | null,
) {
  const maxTokens = tokenUsage.modelContextWindow ?? null;
  const compactLimit = parseAutoCompactWindow(autoCompactWindow);
  const autoCompactThreshold =
    compactLimit !== null && (maxTokens === null || compactLimit < maxTokens)
      ? compactLimit
      : undefined;
  return {
    usedTokens: Math.max(0, tokenUsage.last.totalTokens),
    maxTokens,
    inputTokens: Math.max(0, tokenUsage.last.inputTokens),
    cachedInputTokens: Math.max(0, tokenUsage.last.cachedInputTokens),
    outputTokens: Math.max(0, tokenUsage.last.outputTokens),
    reasoningOutputTokens: Math.max(0, tokenUsage.last.reasoningOutputTokens),
    ...(autoCompactThreshold === undefined
      ? {}
      : { autoCompactThreshold, autoCompactThresholdEstimated: true as const }),
    updatedAt,
  };
}
