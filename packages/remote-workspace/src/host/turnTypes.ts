import type { ClaudeCalls } from "./claudeUsageTracking.ts";
import type { CodexCallEvidence, CodexCumulativeSnapshot } from "./codexCallUsage.ts";
import type { CodexStepTracker, RpcTiming, TurnEndReason } from "./turnPerformance.ts";

export type { CodexCumulativeSnapshot };

/** Per-lease receipt for absolute usage snapshots from Runner events. */
export interface RunnerSettlement {
  keyId: string;
  day: string;
  recordId: string | null;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

export interface ActiveTurnTracker extends RpcTiming {
  billableTurnId?: string;
  captureTranscript: boolean;
  flushed: boolean;
  prompt: string;
  responseParts: string[];
  responseLen: number;
  itemTexts: Map<string, string>;
  itemTextLen: number;
  plainSegmentSeq: number;
  lastResponseKey?: string;
  claudeCalls?: ClaudeCalls;
  codexSteps?: CodexStepTracker;
  codexPricingCalls?: CodexCallEvidence;
  codexCheckpoints?: Record<string, CodexCumulativeSnapshot>;
  logicalTurnId?: string;
  endReason?: TurnEndReason;
  timingPartial?: boolean;
  model: string;
  tools: Set<string>;
  toolRpcCount: number;
  toolRpcSumMs: number;
  toolClientExecMs: number;
  toolTransportMs: number;
  toolPayloadBytes: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  totalTokens: number;
  contextTokens?: number;
  /** P1-R8-03: Cumulative thread total-token high-water mark corresponding to `contextTokens` so out-of-order older frames never downgrade/overwrite context pricing */
  codexContextHighWaterTotal?: number;
  /** P2-R8-01 + P2-R9-01 + P2-R9-02: Per-item truncation & authoritative completion tracking (no space-padding hack) */
  itemTruncatedIds?: Set<string>;
  itemCountOverflow?: boolean;
  authoritativeItemIds?: Set<string>;
  primaryThreadId?: string;
  nativeTurnId?: string;
  /** P1-R2-03 + P0-R4-01 + P0-R5-01: Cumulative thread-token boundaries for out-of-order Codex turn reconciliation */
  codexStartCumulative?: CodexCumulativeSnapshot;
  codexEndCumulative?: CodexCumulativeSnapshot;
  codexBoundsUnconfirmed?: boolean;
  /** P0-R5-01: True when codexStartCumulative was only inferred from `total - last` on cold resume (may expand backward on earlier same-turn frames) */
  codexStartProvisional?: boolean;
  /** P0-R10-02: Pre-baseline `last-only` tokens already billed on this cold-resumed turn; deducted per dimension when a spanning cumulative interval covers them */
  codexColdPreTotalCredit?: CodexCumulativeSnapshot;
  /** P1-R11-01: Provisional cold-resume single-snapshot usage flag + actual work / usage-limit error evidence */
  codexColdSingleUsageProvisional?: boolean;
  codexHasActualWorkEvidence?: boolean;
  codexUsageFrameCount?: number;
  codexUsageLimitErrorSeen?: boolean;
  codexSubmission?: "preparing" | "submitting" | "not_submitted" | "confirmed" | "unconfirmed";
  codexStartRecovery?: import("./codexStartRecovery.ts").CodexStartRecovery;
  agyPromptRpcId?: string | number;
  agySessionId?: string;
}

export interface RecentCompletedCodexTurn {
  codexSteps?: CodexStepTracker;
  codexPricingCalls?: CodexCallEvidence;
  billableTurnId?: string;
  nativeTurnId?: string;
  readonly threadId?: string;
  readonly usageRecordId: string | null;
  readonly day: string;
  readonly keyId: string;
  readonly completedAtMs: number;
  /** P1-R2-03 + P0-R4-01 + P0-R5-01: Mutable cumulative token boundaries on the native thread curve for out-of-order late amendments */
  startCumulative: CodexCumulativeSnapshot;
  endCumulative: CodexCumulativeSnapshot;
  boundsUnconfirmed?: boolean;
  startProvisional?: boolean;
  /** P0-R10-02: Unconsumed cold-resume pre-baseline `last-only` overlap credit propagated across turn completion */
  coldPreTotalCredit?: CodexCumulativeSnapshot;
  /** P1-R11-01: True when this turn failed due to upstream usage/spend limit with 0 billed tokens and no actual work evidence */
  failedUsageLimitWithoutWork?: boolean;
  /** P1-R8-03: High-water cumulative total at which `contextTokens` was established for this turn */
  contextHighWaterTotal?: number;
}

export interface BufferedCodexTurnSlot {
  codexPricingCalls?: CodexCallEvidence;
  codexSteps?: CodexStepTracker;
  threadId?: string;
  turnId?: string;
  startedParams?: Record<string, unknown>;
  /** P0-R8-03 + P0-R9-03: Three-segment hybrid token accumulation + earliest total-only cold-resume anchor */
  hasPreTotalLastOnly: boolean;
  preTotalLastOnly: CodexCumulativeSnapshot;
  hasTotal: boolean;
  maxTotal: CodexCumulativeSnapshot;
  hasTotalWithLast: boolean;
  minStartFromLast: CodexCumulativeSnapshot;
  hasTotalOnlyAnchor: boolean;
  minTotalOnlyAnchor: CodexCumulativeSnapshot;
  hasPostTotalLastOnly: boolean;
  postTotalLastOnly: CodexCumulativeSnapshot;
  /** P0-R11-02: Synthetic `fill_to_context_window` total preserved separately from real token usage */
  contextWindowFillTotal?: number;
  /** P1-R11-01: Track non-user work evidence, distinct usage frame count, and usage-limit error notifications while buffered */
  hasActualWorkEvidence: boolean;
  usageFrameCount: number;
  usageLimitErrorSeen: boolean;
  /** P1-R8-03 + P1-R9-03 + P1-R10-02: Real per-frame contextTokens separated from synthetic spans with arrival seq for unified coordinate tie-breaking */
  contextSeq: number;
  preTotalContextTokens?: number;
  preTotalContextRelTotal?: number;
  preTotalContextSeq?: number;
  absContextTokens?: number;
  absContextHighWaterTotal?: number;
  absContextSeq?: number;
  tokenTemplateParams?: Record<string, unknown>;
  /** P2-R8-01 + P2-R9-01 + P2-R9-02 + P2-R10-01: Per-itemId merged transcript text, truncation & budget-independent authoritative completion tracking */
  itemTexts: Map<string, { text: string; authoritative: boolean }>;
  itemTextLen: number;
  plainSegmentSeq: number;
  lastItemKey?: string;
  itemTruncatedIds: Set<string>;
  itemCountOverflow: boolean;
  authoritativeItemIds: Set<string>;
  completedParams?: Record<string, unknown>;
}
