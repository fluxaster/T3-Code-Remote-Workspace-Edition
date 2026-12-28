import {
  resolveIdleCompaction,
  resolveIdleCompactionMinTokens,
  type ModelSelection,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2ProviderThread,
  type ServerProvider,
  type ServerSettings,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import {
  CLAUDE_AUTO_COMPACT_RESERVE_TOKENS,
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  COMPACTION_SUGGESTION_MIN_TOKENS,
  claudeAutoCompactThreshold,
  isClaudeResumeCompactionQuestion,
} from "@t3tools/shared/claudeCompaction";
import * as DateTime from "effect/DateTime";

import { resolvePendingHandoff } from "../handoff.ts";
import type { ThreadStructure, ThreadStructureTurnItem } from "./models.ts";

// Fallback TTL: Claude's 1h cache plus slack.
const CLAUDE_RESUME_COMPACTION_FALLBACK_MS = 70 * 60_000;

// A typed `/compact`, with or without instructions, is already the compaction. Queueing a
// bare one ahead of it would run an uninstructed compaction first and charge for two.
export const COMPACT_COMMAND_PATTERN = /^\/compact(?:\s|$)/i;

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

type NullableContextWindowUsage = {
  readonly [Key in keyof ThreadTokenUsageSnapshot]: undefined extends ThreadTokenUsageSnapshot[Key]
    ? Exclude<ThreadTokenUsageSnapshot[Key], undefined> | null
    : ThreadTokenUsageSnapshot[Key];
};

export interface ContextBounds {
  readonly windowSource?: "confirmed" | "estimated";
  readonly maxTokens: number | null;
  readonly autoCompactThreshold: number | null;
  readonly thresholdSource: "reported" | "configured" | "model" | "unknown";
  readonly claudeReserveTokens: number | null;
}

export function resolvePromptCacheHitPercent(
  inputTokens: number | null | undefined,
  cachedInputTokens: number | null | undefined,
): number | null {
  if (
    inputTokens == null ||
    !Number.isFinite(inputTokens) ||
    inputTokens <= 0 ||
    cachedInputTokens == null ||
    !Number.isFinite(cachedInputTokens) ||
    cachedInputTokens < 0 ||
    cachedInputTokens > inputTokens
  )
    return null;
  return Math.round((cachedInputTokens / inputTokens) * 100);
}

interface BoundOptions {
  readonly thresholdFromRemoteWindow?: boolean | undefined;
  readonly previousConfirmedRemoteThreshold?: number | null | undefined;
  readonly owner?: ContextUsageOwner | undefined;
  readonly fallbackAutoCompactThreshold?: number | null | undefined;
  readonly claudeWindow?: string | null | undefined;
  readonly previousMaxTokens?: number | null | undefined;
  readonly catalogMaxTokens?: number | null | undefined;
  readonly previousReportedThreshold?: number | null | undefined;
}

function positive(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

export function resolveContextBounds(
  input: BoundOptions & {
    readonly liveUsage?: OrchestrationV2ProviderTurnTokenUsage | null | undefined;
    readonly contextUsage?: ThreadTokenUsageSnapshot | null | undefined;
  },
): ContextBounds {
  const { liveUsage, contextUsage } = input;
  const maxTokens =
    positive(liveUsage?.maxTokens) ??
    positive(input.previousMaxTokens) ??
    positive(contextUsage?.maxTokens) ??
    positive(input.catalogMaxTokens);
  const validThreshold = (value: number | null | undefined) =>
    maxTokens === null || (value != null && value < maxTokens) ? positive(value) : null;
  if (contextUsage?.compactsAutomatically === false || input.claudeWindow === null) {
    return {
      maxTokens,
      autoCompactThreshold: null,
      thresholdSource: "unknown",
      claudeReserveTokens: null,
    };
  }
  const remoteWindow =
    input.thresholdFromRemoteWindow === true || liveUsage?.thresholdFromRemoteWindow === true;
  const estimated = liveUsage?.autoCompactThresholdEstimated === true;
  const confirmedThreshold =
    (remoteWindow ? validThreshold(liveUsage?.autoCompactThreshold) : null) ??
    validThreshold(input.previousConfirmedRemoteThreshold);
  if (confirmedThreshold !== null) {
    return {
      maxTokens,
      autoCompactThreshold: confirmedThreshold,
      thresholdSource: "reported",
      windowSource: "confirmed",
      claudeReserveTokens:
        estimated || input.previousConfirmedRemoteThreshold != null
          ? CLAUDE_AUTO_COMPACT_RESERVE_TOKENS
          : null,
    };
  }
  const reported =
    (estimated ? null : validThreshold(liveUsage?.autoCompactThreshold)) ??
    validThreshold(input.previousReportedThreshold) ??
    validThreshold(contextUsage?.autoCompactThreshold);
  if (reported !== null) {
    return {
      maxTokens,
      autoCompactThreshold: reported,
      thresholdSource: "reported",
      claudeReserveTokens: null,
    };
  }
  if (input.claudeWindow !== undefined) {
    const useModelLimit =
      input.claudeWindow === "" || (maxTokens !== null && Number(input.claudeWindow) >= maxTokens);
    const window = useModelLimit ? String(maxTokens ?? "") : input.claudeWindow;
    const threshold = claudeAutoCompactThreshold(window, null).autoCompactThreshold ?? null;
    return {
      maxTokens,
      autoCompactThreshold: threshold,
      thresholdSource: threshold === null ? "unknown" : useModelLimit ? "model" : "configured",
      ...(threshold === null ? {} : { windowSource: "estimated" as const }),
      claudeReserveTokens: threshold !== null ? CLAUDE_AUTO_COMPACT_RESERVE_TOKENS : null,
    };
  }
  const configured = validThreshold(
    input.fallbackAutoCompactThreshold === undefined && estimated
      ? liveUsage?.autoCompactThreshold
      : input.fallbackAutoCompactThreshold,
  );
  return {
    maxTokens,
    autoCompactThreshold: configured,
    thresholdSource: configured !== null ? "configured" : "unknown",
    claudeReserveTokens: null,
  };
}

export interface ContextUsageOwner {
  readonly providerThreadId: string;
  readonly nativeId: string | null;
  readonly model: string;
  readonly turnId: string;
}

export type ContextWindowSnapshot = NullableContextWindowUsage & {
  readonly owner?: ContextUsageOwner | undefined;
  readonly thresholdSource?: ContextBounds["thresholdSource"];
  readonly claudeReserveTokens?: number | null;
  readonly remainingTokens: number | null;
  readonly usedPercentage: number | null;
  readonly remainingPercentage: number | null;
  readonly updatedAt: string;
};

/** Provider turns outside rewound runs, whose usage describes context the conversation dropped. */
export function keptProviderTurns(
  projection: Pick<ThreadStructure, "providerTurns" | "runs" | "attempts">,
): ThreadStructure["providerTurns"] {
  const rolledBackRuns = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  if (rolledBackRuns.size === 0) return projection.providerTurns;
  const discardedAttempts = new Set(
    projection.attempts
      .filter((attempt) => rolledBackRuns.has(attempt.runId))
      .map((attempt) => attempt.id),
  );
  return projection.providerTurns.filter(
    (turn) => turn.runAttemptId === null || !discardedAttempts.has(turn.runAttemptId),
  );
}

/**
 * Newest report by timestamp among the active provider thread's turns, since a provider switch leaves
 * the previous provider's report behind. Without an active provider thread, every turn is a candidate.
 */
export function latestProviderTurnTokenUsage(
  turns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "providerThreadId" | "tokenUsage">>,
  projection?: Pick<ThreadStructure, "thread" | "contextTransfers"> | null,
  providerThread?: Pick<OrchestrationV2ProviderThread, "id" | "contextUsage"> | null,
): OrchestrationV2ProviderTurnTokenUsage | null {
  let latest: OrchestrationV2ProviderTurnTokenUsage | null = null;
  let latestMs = 0;
  for (const { providerThreadId, tokenUsage } of turns) {
    if (tokenUsage === undefined) continue;
    if (providerThread != null && providerThreadId !== providerThread.id) continue;
    const ms = Date.parse(tokenUsage.updatedAt);
    // Ties go to the later entry, since live upserts append.
    if (latest === null || ms >= latestMs) {
      latest = tokenUsage;
      latestMs = ms;
    }
  }
  if (latest !== null || projection == null || providerThread?.contextUsage != null) return latest;
  const forkedFrom = projection.thread.forkedFrom;
  if (forkedFrom?.type !== "run") return null;
  return (
    projection.contextTransfers.find(
      (transfer) =>
        transfer.type === "fork" &&
        transfer.targetThreadId === projection.thread.id &&
        transfer.sourceThreadId === forkedFrom.threadId &&
        transfer.sourcePoint.runId === forkedFrom.runId &&
        transfer.sourceProviderInstanceId === projection.thread.modelSelection.instanceId &&
        (transfer.status === "pending" || transfer.resolution?.strategy === "native_fork"),
    )?.sourceTokenUsage ?? null
  );
}

type CompactionItem = Extract<ThreadStructureTurnItem, { readonly type: "compaction" }>;

// A retired provider thread's items say nothing about the active conversation.
function isRetiredProviderThreadItem(
  item: CompactionItem,
  providerThread: Pick<OrchestrationV2ProviderThread, "id"> | null | undefined,
): boolean {
  return (
    providerThread != null &&
    item.providerThreadId != null &&
    item.providerThreadId !== providerThread.id
  );
}

function usageSnapshot(
  usage: Omit<ThreadTokenUsageSnapshot, "maxTokens"> & {
    readonly maxTokens?: number | null | undefined;
  },
  bounds: ContextBounds,
  updatedAt: string,
  owner?: ContextUsageOwner,
): ContextWindowSnapshot {
  const usedTokens = Math.max(0, usage.usedTokens);
  const { maxTokens } = bounds;
  const usedPercentage = maxTokens === null ? null : Math.min(100, (usedTokens / maxTokens) * 100);
  return {
    ...bounds,
    owner,
    usedTokens,
    totalProcessedTokens: asFiniteNumber(usage.totalProcessedTokens),
    remainingTokens: maxTokens === null ? null : Math.max(0, Math.round(maxTokens - usedTokens)),
    usedPercentage,
    remainingPercentage: usedPercentage === null ? null : 100 - usedPercentage,
    inputTokens: asFiniteNumber(usage.inputTokens),
    cachedInputTokens: asFiniteNumber(usage.cachedInputTokens),
    outputTokens: asFiniteNumber(usage.outputTokens),
    reasoningOutputTokens: asFiniteNumber(usage.reasoningOutputTokens),
    lastUsedTokens: asFiniteNumber(usage.lastUsedTokens),
    lastInputTokens: asFiniteNumber(usage.lastInputTokens),
    lastCachedInputTokens: asFiniteNumber(usage.lastCachedInputTokens),
    lastOutputTokens: asFiniteNumber(usage.lastOutputTokens),
    lastReasoningOutputTokens: asFiniteNumber(usage.lastReasoningOutputTokens),
    toolUses: asFiniteNumber(usage.toolUses),
    durationMs: asFiniteNumber(usage.durationMs),
    compactsAutomatically: usage.compactsAutomatically ?? null,
    cost: usage.cost ?? null,
    updatedAt,
  };
}

export function deriveLatestContextWindowSnapshot(
  entries: ReadonlyArray<{ readonly item: ThreadStructureTurnItem }>,
  liveUsage?: OrchestrationV2ProviderTurnTokenUsage | null,
  providerThread?: Pick<OrchestrationV2ProviderThread, "id" | "contextUsage" | "updatedAt"> | null,
  options?: BoundOptions,
): ContextWindowSnapshot | null {
  const contextUsage = providerThread?.contextUsage;
  const bounds = resolveContextBounds({ ...options, liveUsage, contextUsage });
  const latest = entries.findLast(
    (entry): entry is { readonly item: CompactionItem } =>
      entry.item.type === "compaction" &&
      entry.item.status === "completed" &&
      !isRetiredProviderThreadItem(entry.item, providerThread),
  )?.item;
  const usageUpdatedAt = liveUsage?.updatedAt ?? contextUsage?.sampledAt ?? null;
  if (latest !== undefined) {
    const compactedAt = DateTime.formatIso(latest.completedAt ?? latest.updatedAt);
    // A report in the same millisecond already describes the compacted context.
    if (usageUpdatedAt === null || Date.parse(compactedAt) > Date.parse(usageUpdatedAt)) {
      const usedTokens = asFiniteNumber(latest.afterTokenCount);
      if (usedTokens === null || usedTokens < 0) return null;
      return usageSnapshot(
        {
          usedTokens,
          totalProcessedTokens: latest.beforeTokenCount ?? undefined,
          compactsAutomatically: true,
        },
        bounds,
        compactedAt,
        options?.owner,
      );
    }
  }
  if (liveUsage != null) {
    return usageSnapshot(
      {
        ...liveUsage,
        compactsAutomatically: contextUsage?.compactsAutomatically ?? true,
      },
      bounds,
      liveUsage.updatedAt,
      options?.owner,
    );
  }
  return contextUsage != null && usageUpdatedAt !== null
    ? usageSnapshot(contextUsage, bounds, usageUpdatedAt, options?.owner)
    : null;
}

export function hasDismissedResumeCompaction(
  activities: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
): boolean {
  return activities.some((activity) => {
    if (activity.kind !== "user-input.resolved") return false;
    const payload = activity.payload;
    if (!payload || typeof payload !== "object") return false;
    const answers = (payload as { readonly answers?: unknown }).answers;
    if (!answers || typeof answers !== "object" || Array.isArray(answers)) return false;

    return Object.entries(answers).some(
      ([question, answer]) =>
        isClaudeResumeCompactionQuestion(question) &&
        answer === CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
    );
  });
}

export function matchingPromptCacheExpiresAt(
  contextWindow: Pick<ContextWindowSnapshot, "updatedAt">,
  liveUsage:
    | Pick<OrchestrationV2ProviderTurnTokenUsage, "updatedAt" | "promptCacheExpiresAt">
    | null
    | undefined,
): string | undefined {
  if (liveUsage == null || liveUsage.updatedAt !== contextWindow.updatedAt) {
    return undefined;
  }
  return liveUsage.promptCacheExpiresAt;
}

export function resumeCompactionAvailableAtMs(input: {
  readonly provider: string | null | undefined;
  readonly usedTokens: number | null | undefined;
  readonly updatedAt: string | null | undefined;
  readonly promptCacheExpiresAt?: string | null | undefined;
  readonly promptCacheTtlMs?: number | undefined;
  readonly minContextTokens?: number | undefined;
}): number | null {
  const minContextTokens = input.minContextTokens ?? COMPACTION_SUGGESTION_MIN_TOKENS;
  if (input.provider !== "claudeAgent" || (input.usedTokens ?? 0) < minContextTokens) {
    return null;
  }

  const expiresAt = Date.parse(input.promptCacheExpiresAt ?? "");
  if (Number.isFinite(expiresAt)) {
    return expiresAt;
  }

  const updatedAt = Date.parse(input.updatedAt ?? "");
  if (!Number.isFinite(updatedAt)) return null;
  return updatedAt + (input.promptCacheTtlMs ?? CLAUDE_RESUME_COMPACTION_FALLBACK_MS);
}

export function shouldOfferResumeCompaction(input: {
  readonly provider: string | null | undefined;
  readonly usedTokens: number | null | undefined;
  readonly updatedAt: string | null | undefined;
  readonly promptCacheExpiresAt?: string | null | undefined;
  readonly promptCacheTtlMs?: number | undefined;
  readonly minContextTokens?: number | undefined;
  readonly now: string;
}): boolean {
  const availableAt = resumeCompactionAvailableAtMs(input);
  const now = Date.parse(input.now);
  return availableAt !== null && Number.isFinite(now) && now >= availableAt;
}

/**
 * The tokens a plain send into an idle thread compacts first, as web's composer does under
 * "When you return", or null when it sends as is. Web reads the same state for its "Compact and
 * send" button. A send that hands off to another conversation starts that one fresh, so only the
 * resumed one counts.
 */
export function compactBeforeSendTokens(input: {
  readonly projection: Pick<
    ThreadStructure,
    | "thread"
    | "contextTransfers"
    | "providerThreads"
    | "providerTurns"
    | "runtimeRequests"
    | "runs"
    | "attempts"
    | "visibleTurnItems"
  >;
  readonly visibleTurnItems: ReadonlyArray<{ readonly item: ThreadStructureTurnItem }>;
  readonly selection: ModelSelection;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: Pick<
    ServerSettings,
    "providerInstances" | "compactIdleThreads" | "idleCompaction"
  > & {
    readonly idleCompactionMinTokens?: string | undefined;
  };
  readonly text: string;
  readonly threadIdle: boolean;
  readonly now: string;
}): number | null {
  const { projection } = input;
  const provider = input.providers.find((entry) => entry.instanceId === input.selection.instanceId);
  if (
    provider === undefined ||
    !input.threadIdle ||
    COMPACT_COMMAND_PATTERN.test(input.text) ||
    resolveIdleCompaction(input.settings, provider.instanceId) === "off" ||
    !provider.slashCommands.some((command) => command.name === "compact") ||
    resolvePendingHandoff(projection, input.selection, input.providers) !== null ||
    projection.runtimeRequests.some((request) => request.status === "pending") ||
    projection.runs.some((run) => run.status === "queued" && run.queueHeld === true) ||
    (!input.visibleTurnItems.some(
      ({ item }) =>
        item.type === "user_message" &&
        (item.text.trim().toLowerCase() !== "/compact" || item.attachments.length > 0),
    ) &&
      !projection.runs.some(
        (run) =>
          run.status !== "rolled_back" &&
          run.startedAt !== null &&
          !input.visibleTurnItems.some(
            ({ item }) => item.type === "user_message" && item.runId === run.id,
          ),
      )) ||
    hasDismissedResumeCompaction(
      projection.runtimeRequests
        .filter((request) => request.kind === "user_input" && request.status === "resolved")
        .map((request) => ({ kind: "user-input.resolved", payload: { answers: request.answers } })),
    )
  ) {
    return null;
  }
  const activeProviderThreadId = projection.thread.activeProviderThreadId;
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === activeProviderThreadId,
  );
  const liveUsage = latestProviderTurnTokenUsage(
    keptProviderTurns(projection).filter(
      (turn) => turn.providerThreadId === activeProviderThreadId,
    ),
    input.selection.instanceId === projection.thread.modelSelection.instanceId ? projection : null,
    providerThread,
  );
  const contextWindow = deriveLatestContextWindowSnapshot(
    input.visibleTurnItems,
    liveUsage,
    providerThread,
  );
  return contextWindow !== null &&
    shouldOfferResumeCompaction({
      provider: provider.driver,
      usedTokens: contextWindow.usedTokens,
      updatedAt: contextWindow.updatedAt,
      promptCacheExpiresAt: matchingPromptCacheExpiresAt(contextWindow, liveUsage),
      promptCacheTtlMs: liveUsage?.promptCacheTtlMs,
      minContextTokens: resolveIdleCompactionMinTokens(input.settings, provider.instanceId),
      now: input.now,
    })
    ? contextWindow.usedTokens
    : null;
}
