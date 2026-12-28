import type { SDKAssistantMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeAutoCompactThreshold } from "@t3tools/shared/claudeCompaction";
import * as DateTime from "effect/DateTime";

interface ClaudeCacheCreation {
  readonly ephemeral_1h_input_tokens: number;
  readonly ephemeral_5m_input_tokens: number;
}

function claudePromptCacheTtlMs(
  cacheCreation: ClaudeCacheCreation | null | undefined,
): number | undefined {
  if (!cacheCreation) return undefined;
  if (cacheCreation.ephemeral_1h_input_tokens > 0) return 60 * 60_000;
  if (cacheCreation.ephemeral_5m_input_tokens > 0) return 5 * 60_000;
  return undefined;
}

export function optionalClaudeUsageTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

export function claudeMessageInputTokens(usage: {
  readonly input_tokens?: number | null | undefined;
  readonly cache_creation_input_tokens?: number | null | undefined;
  readonly cache_read_input_tokens?: number | null | undefined;
}): number {
  return (
    (optionalClaudeUsageTokenCount(usage.input_tokens) ?? 0) +
    (optionalClaudeUsageTokenCount(usage.cache_creation_input_tokens) ?? 0) +
    (optionalClaudeUsageTokenCount(usage.cache_read_input_tokens) ?? 0)
  );
}

export function claudeProviderTurnTokenUsage(
  usage: {
    readonly iterations?: SDKAssistantMessage["message"]["usage"]["iterations"] | undefined;
    readonly input_tokens?: number | null | undefined;
    readonly cache_creation_input_tokens?: number | null | undefined;
    readonly cache_read_input_tokens?: number | null | undefined;
    readonly cache_creation?: ClaudeCacheCreation | null | undefined;
    readonly output_tokens?: number | null | undefined;
  },
  maxTokens: number | null,
  updatedAt: string,
  autoCompactWindow = "",
  requestedAt?: DateTime.Utc,
) {
  // After an advisor call, the response totals can count the same context twice.
  const sample = usage.iterations?.findLast((iteration) => iteration.type === "message") ?? usage;
  const inputTokens = claudeMessageInputTokens(sample);
  const outputTokens = optionalClaudeUsageTokenCount(sample.output_tokens) ?? 0;
  // A partial prompt counter still measures occupancy, but cannot establish a cache ratio.
  const cachedInputTokens =
    optionalClaudeUsageTokenCount(sample.input_tokens) !== undefined &&
    optionalClaudeUsageTokenCount(sample.cache_creation_input_tokens) !== undefined
      ? optionalClaudeUsageTokenCount(sample.cache_read_input_tokens)
      : undefined;
  const promptCacheTtlMs = claudePromptCacheTtlMs(usage.cache_creation);
  // The cache lifetime starts with the request, not when its response ends.
  const promptCacheExpiresAt =
    promptCacheTtlMs === undefined || requestedAt === undefined
      ? undefined
      : DateTime.formatIso(DateTime.add(requestedAt, { milliseconds: promptCacheTtlMs }));
  return {
    usedTokens: inputTokens + outputTokens,
    maxTokens,
    inputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    outputTokens,
    reasoningOutputTokens: 0,
    ...(promptCacheTtlMs === undefined ? {} : { promptCacheTtlMs }),
    ...claudeAutoCompactThreshold(autoCompactWindow, maxTokens),
    ...(promptCacheExpiresAt === undefined ? {} : { promptCacheExpiresAt }),
    updatedAt,
  };
}

export type ClaudeMessageUsage = Parameters<typeof claudeProviderTurnTokenUsage>[0];

// message_delta usage is per-message cumulative; null or absent fields retain message_start values and zeros replace them.
export function mergeClaudeStreamUsage(
  current: ClaudeMessageUsage,
  delta: ClaudeMessageUsage,
): ClaudeMessageUsage {
  return {
    ...current,
    iterations: delta.iterations ?? current.iterations,
    input_tokens:
      optionalClaudeUsageTokenCount(delta.input_tokens) ??
      optionalClaudeUsageTokenCount(current.input_tokens) ??
      null,
    cache_creation_input_tokens:
      optionalClaudeUsageTokenCount(delta.cache_creation_input_tokens) ??
      optionalClaudeUsageTokenCount(current.cache_creation_input_tokens) ??
      null,
    cache_read_input_tokens:
      optionalClaudeUsageTokenCount(delta.cache_read_input_tokens) ??
      optionalClaudeUsageTokenCount(current.cache_read_input_tokens) ??
      null,
    output_tokens:
      optionalClaudeUsageTokenCount(delta.output_tokens) ??
      optionalClaudeUsageTokenCount(current.output_tokens) ??
      0,
  };
}
