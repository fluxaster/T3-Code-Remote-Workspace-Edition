import { optionalFields } from "../optionalFields.ts";
import type {
  ActiveLease,
  ActiveTurnTracker,
  CodexCumulativeSnapshot,
  RecentCompletedCodexTurn,
} from "./serverTypes.ts";
import type { ModelUsageBreakdownItem } from "./pricing.ts";
import type { ClaudeCheckpoint } from "./claudeUsageTracking.ts";
import type { TurnUsageMetadata } from "../protocol/types.ts";

export type { RunnerUsage } from "./runnerTypes.ts";

export interface TurnSettlement extends TurnUsageMetadata {
  checkpoint?: ClaudeCheckpoint;
  model?: string;
  responseText?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite1hTokens?: number;
  modelUsageBreakdown?: ModelUsageBreakdownItem[];
  totalTokens?: number;
}

export function newTurn(
  billableTurnId: string,
  captureTranscript: boolean,
  prompt: string,
  model: string,
  requireInflightMarker: boolean,
  primaryThreadId?: string,
  agyPromptRpcId?: string | number,
  agySessionId?: string,
): ActiveTurnTracker {
  return {
    startedAtMs: Date.now(),
    billableTurnId,
    captureTranscript,
    flushed: false,
    prompt: captureTranscript ? prompt.slice(0, 64 * 1024) : "",
    responseParts: [],
    responseLen: 0,
    itemTexts: new Map<string, string>(),
    itemTextLen: 0,
    plainSegmentSeq: 0,
    timingPartial: !requireInflightMarker,
    model,
    tools: new Set<string>(),
    rpcIntervals: [],
    activeRpcStarts: new Map<string, number>(),
    settledToolRpcWallMs: 0,
    toolRpcCount: 0,
    toolRpcSumMs: 0,
    toolClientExecMs: 0,
    toolTransportMs: 0,
    toolPayloadBytes: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    totalTokens: 0,
    ...(primaryThreadId ? { primaryThreadId } : {}),
    ...(agyPromptRpcId !== undefined ? { agyPromptRpcId } : {}),
    ...(agySessionId ? { agySessionId } : {}),
  };
}

export function rememberCodexTurn(
  lease: Pick<
    ActiveLease,
    "settledCodexTurnIds" | "recentCompletedCodexTurns" | "codexChildOwners"
  >,
  turn: ActiveTurnTracker,
  resolvedTid: string | undefined,
  curBaseline: CodexCumulativeSnapshot,
  status: "ok" | "interrupted" | "error",
  keyId: string,
  recordedUsage: { id: string; day: string } | null,
  now: number,
): void {
  if (turn.nativeTurnId) {
    if (!lease.settledCodexTurnIds) lease.settledCodexTurnIds = new Set();
    if (lease.settledCodexTurnIds.size >= 256) {
      const oldestId = lease.settledCodexTurnIds.values().next().value;
      if (oldestId !== undefined) lease.settledCodexTurnIds.delete(oldestId);
    }
    lease.settledCodexTurnIds.add(turn.nativeTurnId);
  }
  const startCumulative = turn.codexStartCumulative
    ? { ...turn.codexStartCumulative }
    : { ...curBaseline };
  const endCumulative = turn.codexEndCumulative
    ? { ...turn.codexEndCumulative }
    : { ...startCumulative };
  const ctxHw =
    turn.codexContextHighWaterTotal ??
    (turn.contextTokens && turn.contextTokens > 0 ? endCumulative.total : undefined);
  if (!lease.recentCompletedCodexTurns) lease.recentCompletedCodexTurns = [];
  const receipt: RecentCompletedCodexTurn = {
    ...optionalFields({
      codexSteps: turn.codexSteps?.retire(),
      billableTurnId: turn.billableTurnId,
      codexPricingCalls: turn.codexPricingCalls,
    }),
    ...(turn.nativeTurnId ? { nativeTurnId: turn.nativeTurnId } : {}),
    ...(resolvedTid ? { threadId: resolvedTid } : {}),
    usageRecordId: recordedUsage?.id ?? null,
    day: recordedUsage?.day ?? new Date(now).toISOString().slice(0, 10),
    keyId,
    completedAtMs: now,
    startCumulative,
    endCumulative,
    ...(turn.codexBoundsUnconfirmed ? { boundsUnconfirmed: true } : {}),
    ...(turn.codexStartProvisional ? { startProvisional: true } : {}),
    ...(turn.codexColdPreTotalCredit
      ? { coldPreTotalCredit: { ...turn.codexColdPreTotalCredit } }
      : {}),
    ...(status === "error" &&
    turn.codexUsageLimitErrorSeen &&
    !turn.codexHasActualWorkEvidence &&
    turn.totalTokens === 0 &&
    turn.toolRpcCount === 0 &&
    turn.tools.size === 0
      ? { failedUsageLimitWithoutWork: true }
      : {}),
    ...(ctxHw !== undefined ? { contextHighWaterTotal: ctxHw } : {}),
  };
  lease.recentCompletedCodexTurns.push(receipt);
  lease.codexChildOwners?.settled(receipt);
  if (lease.recentCompletedCodexTurns.length > 16) {
    const older = lease.recentCompletedCodexTurns.shift()!;
    // Children may outlive the recent-turn window. Keep the parent's journal
    // identity, releasing the larger stream and call caches with the window.
    delete older.codexSteps;
    delete older.codexPricingCalls;
  }
}
