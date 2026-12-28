import {
  providerTurnSource,
  resolveClaudeCompactWindow,
  resolveCodexAutoCompactThreshold,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2ProviderTurn,
  type RunId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveModelContextWindowTokens } from "@t3tools/shared/model";
import { isUserInteractiveTurnForUsageRefresh } from "@t3tools/shared/remoteWorkspace";
import * as DateTime from "effect/DateTime";

import {
  deriveLatestContextWindowSnapshot,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
  resolveContextBounds,
} from "./contextWindow.ts";
import type { ThreadStructure, ThreadStructureTurnItem } from "./models.ts";

export interface ThreadThroughputTelemetry {
  readonly isWorking: boolean;
  readonly sampleKey: string;
  readonly workStartedAtMs: number;
  readonly latestTurnId: string;
  readonly latestTurnOutputTokens: number;
  readonly latestTurnDurationMs: number | null;
  readonly waitingForTool?: boolean;
  readonly elapsedMs?: number;
}

interface ConversationUsageInput {
  readonly projection: ThreadStructure | null;
  readonly environmentId: EnvironmentId;
  readonly activeRunId: RunId | null | undefined;
  readonly isWorking: boolean;
  readonly workStartedAt: string | null;
  readonly settings: Pick<ServerSettings, "providerInstances">;
  readonly providers?: readonly Pick<ServerProvider, "instanceId" | "models">[];
  readonly entries: ReadonlyArray<{ readonly item: ThreadStructureTurnItem }>;
}

function modelIdentity(turn: OrchestrationV2ProviderTurn, selection: ModelSelection) {
  return JSON.stringify([
    turn.model ?? selection.model,
    selection.options?.filter((option) =>
      /context|window|1m|effort|thinking|reasoning/i.test(option.id),
    ) ?? [],
  ]);
}

function currentConversation(projection: ThreadStructure) {
  const { thread } = projection;
  const providerThread = projection.providerThreads.find(
    (entry) =>
      entry.id === thread.activeProviderThreadId &&
      (entry.appThreadId == null || entry.appThreadId === thread.id),
  );
  const nativeId = providerThread?.nativeThreadRef?.nativeId;
  const attempts = new Map(projection.attempts.map((attempt) => [attempt.id, attempt]));
  const runs = new Map(projection.runs.map((run) => [run.id, run]));
  const kept = keptProviderTurns(projection);
  const roots = [];
  let generationChanged =
    kept.length !== projection.providerTurns.length &&
    projection.runs.some(
      (run) => run.status === "rolled_back" && run.providerThreadId === providerThread?.id,
    );
  let newest = null;
  for (const turn of kept) {
    if (!providerThread || turn.providerThreadId !== providerThread.id) continue;
    const attempt = turn.runAttemptId !== null ? attempts.get(turn.runAttemptId) : undefined;
    const run = attempt && runs.get(attempt.runId);
    if (turn.promptDropped) continue;
    if (
      attempt &&
      (attempt.rootNodeId !== turn.nodeId ||
        attempt.status === "superseded" ||
        (attempt.providerThreadId != null && attempt.providerThreadId !== turn.providerThreadId) ||
        attempt.providerInstanceId !== providerThread.providerInstanceId ||
        (run?.activeAttemptId != null && run.activeAttemptId !== attempt.id))
    )
      continue;
    if (!attempt || !run || providerThread.ownerNodeId != null) continue;
    const turnNativeId = turn.nativeThreadRef?.nativeId ?? attempt?.nativeThreadId;
    if (nativeId != null && turnNativeId != null && nativeId !== turnNativeId) {
      generationChanged = true;
      continue;
    }
    const entry = {
      turn,
      model: modelIdentity(turn, run.modelSelection),
      selection: run.modelSelection,
      runId: run.id,
      nativeId: turnNativeId ?? nativeId,
    };
    roots.push(entry);
    if (newest === null || turn.ordinal >= newest.turn.ordinal) newest = entry;
  }
  let boundary = -1;
  for (const entry of roots) {
    if (entry.model !== newest?.model || entry.nativeId !== newest.nativeId) {
      generationChanged = true;
      boundary = Math.max(boundary, entry.turn.ordinal);
    }
  }
  const currentTurns = roots.filter(({ turn }) => turn.ordinal > boundary);
  const owner = newest && {
    providerThreadId: newest.turn.providerThreadId,
    nativeId: newest.nativeId ?? null,
    model: newest.model,
    turnId: newest.turn.id,
  };
  // ACP publishes usage on the provider thread, independently of per-turn counters.
  const sample = providerThread?.contextUsage;
  const sampledAt = Date.parse(sample?.sampledAt ?? "");
  const currentModel = newest?.turn.model ?? newest?.selection.model;
  const foreignSample =
    sample?.sampledModel != null && currentModel != null && sample.sampledModel !== currentModel;
  const freshContext =
    providerThread &&
    sample &&
    newest?.turn.startedAt &&
    sampledAt >= DateTime.toEpochMillis(newest.turn.startedAt) &&
    sample.sampledTurnId === newest.turn.id &&
    sample.sampledModel === currentModel &&
    !projection.runs.some(
      (run) =>
        run.status === "rolled_back" &&
        run.providerThreadId === providerThread.id &&
        run.ordinal >= (providerThread.lastRunOrdinal ?? 0),
    );
  return {
    providerThread:
      providerThread && (foreignSample || (generationChanged && !freshContext))
        ? { ...providerThread, contextUsage: null }
        : providerThread,
    owner: newest?.turn.tokenUsage || freshContext ? owner : null,
    turns: currentTurns.map(({ turn }) => turn),
    newest,
    generationChanged,
  };
}

const MIN_RATE_SAMPLE_MS = 150;

export function tokenGenerationRate(tokens: number, durationMs: number | null) {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < MIN_RATE_SAMPLE_MS)
    return null;
  const rate = (tokens * 1000) / durationMs;
  return rate > 0 && rate <= 5000 ? rate : null;
}

type TimeRange = readonly [start: number, end: number];

function mergeRanges(ranges: TimeRange[]) {
  ranges.sort(([left], [right]) => left - right);
  const merged: TimeRange[] = [];
  for (const [start, end] of ranges) {
    const previous = merged.at(-1);
    if (!previous || start > previous[1]) merged.push([start, end]);
    else if (end > previous[1]) merged[merged.length - 1] = [previous[0], end];
  }
  return merged;
}

function completeGenerationMs(
  start: number,
  end: number,
  output: TimeRange[],
  waits: readonly TimeRange[],
) {
  // Tool timestamps identify waits, but cannot establish that all other time was generation.
  if (output.length === 0) return null;
  const spans = mergeRanges(output);
  const work: TimeRange[] = [];
  let cursor = start;
  for (const [from, to] of waits) {
    if (from > cursor) work.push([cursor, from]);
    cursor = to;
  }
  if (end > cursor) work.push([cursor, end]);
  let active = 0;
  let index = 0;
  for (const [from, to] of work) {
    while (index < spans.length && spans[index]![1] <= from) index++;
    const span = spans[index];
    if (!span || span[0] >= to) return null;
    const next = spans[index + 1];
    if (next && next[0] < to) return null;
    const measured = Math.min(span[1], to) - Math.max(span[0], from);
    // A lone fragment must not stand in for the missing generations before or after a tool.
    if (to - from - measured > measured) return null;
    active += measured;
  }
  return active >= MIN_RATE_SAMPLE_MS ? active : null;
}

function turnTiming(
  entries: ConversationUsageInput["entries"],
  nodes: ThreadStructure["nodes"],
  turn: OrchestrationV2ProviderTurn,
  runId: RunId,
  startMs: number,
  endMs: number | undefined,
  reportedMs: number,
) {
  const generating: TimeRange[] = [];
  const tools = new Map<string, TimeRange | null>();
  let untimedWait = false;
  let untimedOutput = false;

  function record(item: ThreadStructureTurnItem | ThreadStructure["nodes"][number]) {
    if (item.runId != null && item.runId !== runId) return;
    if (item.providerTurnId != null ? item.providerTurnId !== turn.id : item.runId !== runId)
      return;
    if (item.providerThreadId != null && item.providerThreadId !== turn.providerThreadId) return;
    const type = "type" in item ? item.type : item.kind;
    if (type === "subagent") return;
    if ("deferredWork" in item && item.deferredWork) untimedWait = true;
    const output =
      type === "reasoning" ||
      type === "proposed_plan" ||
      ("type" in item && item.type === "assistant_message" && item.delivery !== "async");
    const wait =
      type === "tool_call" ||
      type === "command_execution" ||
      type === "dynamic_tool" ||
      type === "file_change" ||
      type === "web_search" ||
      type === "file_search" ||
      type === "approval_request" ||
      type === "user_input_request";
    if (!output && !wait) return;
    const start = item.startedAt && DateTime.toEpochMillis(item.startedAt);
    const end = item.completedAt && DateTime.toEpochMillis(item.completedAt);
    if ((end != null && end < startMs) || (endMs != null && start != null && start > endMs)) return;
    const range: TimeRange | null =
      start != null && end != null && end > start
        ? [Math.max(start, startMs), Math.min(end, endMs ?? end)]
        : null;
    if (output) {
      if (range) generating.push(range);
      else untimedOutput = true;
    } else {
      const key = "nodeId" in item ? (item.nodeId ?? item.id) : item.id;
      if (!tools.get(key)) tools.set(key, range);
    }
  }

  for (const { item } of entries) record(item);
  // A collapsed timeline can still carry the execution node and its original timestamps.
  for (const node of nodes) {
    if (node.kind === "tool_call" && node.status !== "rolled_back") record(node);
  }
  const waiting: TimeRange[] = [];
  for (const range of tools.values()) {
    if (range) waiting.push(range);
    else untimedWait = true;
  }
  // A tool wrapping a parallel child can overlap the parent's entire response.
  const waits = mergeRanges(waiting);
  const waited = waits.reduce((total, [start, end]) => total + end - start, 0);
  const parallel = turn.turnTokenUsage?.hasSubagents === true;
  const missingWait = untimedWait && !parallel;
  if (endMs === undefined) {
    return {
      workStartedAtMs: parallel ? startMs : startMs + waited,
      latestTurnDurationMs: null,
      waitingForTool:
        !!missingWait || (waited > 0 && turn.turnTokenUsage?.usageStatus !== "complete"),
    };
  }
  const incomplete = turn.turnTokenUsage && turn.turnTokenUsage.usageStatus !== "complete";
  const uncounted = !turn.turnTokenUsage && generating.some(([, end]) => end > reportedMs);
  const measured =
    missingWait || untimedOutput || incomplete || uncounted || turn.status !== "completed"
      ? null
      : completeGenerationMs(startMs, endMs, generating, parallel ? [] : waits);
  return {
    workStartedAtMs: startMs,
    elapsedMs: endMs - startMs,
    latestTurnDurationMs: measured !== null && measured > 0 ? measured : null,
    waitingForTool:
      Boolean(missingWait || waited > 0) && (measured === null || measured < MIN_RATE_SAMPLE_MS),
  };
}

export function deriveThreadThroughput(input: {
  readonly entries: ConversationUsageInput["entries"];
  readonly nodes: ThreadStructure["nodes"];
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly isWorking: boolean;
  readonly activeRunId: RunId | null | undefined;
  readonly workStartedAt: string | null;
  readonly current: ReturnType<typeof currentConversation>["newest"];
}): ThreadThroughputTelemetry | null {
  const { current, isWorking } = input;
  if (!current) return null;
  const { turn, runId } = current;
  // A context sample may count only the latest model call. The ledger covers the main agent's turn.
  const output =
    turn.turnTokenUsage?.usageStatus === "complete"
      ? turn.turnTokenUsage.outputTokens
      : turn.tokenUsage?.outputTokens;
  if (
    output == null ||
    !Number.isFinite(output) ||
    output <= 0 ||
    !turn.startedAt ||
    turn.turnTokenUsage?.localCommand ||
    (!turn.tokenUsage && !turn.completedAt)
  )
    return null;
  const startMs = DateTime.toEpochMillis(turn.startedAt);
  const endMs = turn.completedAt ? DateTime.toEpochMillis(turn.completedAt) : undefined;
  const reportedMs = turn.tokenUsage ? Date.parse(turn.tokenUsage.updatedAt) : endMs!;
  if (!Number.isFinite(reportedMs) || reportedMs < startMs) return null;
  if (isWorking) {
    if (
      turn.status !== "running" ||
      endMs != null ||
      runId !== input.activeRunId ||
      (input.workStartedAt !== null && reportedMs < Date.parse(input.workStartedAt))
    )
      return null;
  } else if (endMs == null || endMs <= startMs) return null;
  return {
    isWorking,
    sampleKey: JSON.stringify([
      input.environmentId,
      input.threadId,
      turn.providerThreadId,
      current.selection.instanceId,
      current.model,
      current.nativeId,
      turn.runAttemptId,
      turn.id,
    ]),
    latestTurnId: turn.id,
    latestTurnOutputTokens: output,
    ...turnTiming(input.entries, input.nodes, turn, runId, startMs, endMs, reportedMs),
  };
}

function interactiveRunActive(input: ConversationUsageInput) {
  const { projection, activeRunId, isWorking } = input;
  if (!isWorking || !activeRunId || !projection) return false;
  const run = projection.runs.find((candidate) => candidate.id === activeRunId);
  if (!run) return false;
  const message = projection.messages.findLast((candidate) => candidate.id === run.userMessageId);
  return (
    message !== undefined &&
    isUserInteractiveTurnForUsageRefresh(providerTurnSource(message, projection.thread, run))
  );
}

export function deriveConversationUsage(input: ConversationUsageInput) {
  const { projection, settings } = input;
  if (!projection)
    return {
      snapshot: null,
      bounds: resolveContextBounds({}),
      telemetry: null,
      liveUsage: null,
      interactive: false,
    };
  const { providerThread, turns, newest, generationChanged, owner } =
    currentConversation(projection);
  const instanceId =
    providerThread?.providerInstanceId ?? projection.thread.modelSelection.instanceId;
  const reports = turns.filter((turn) => turn.tokenUsage !== undefined);
  const latestReport = reports.length
    ? reports.reduce((latest, turn) => (turn.ordinal >= latest.ordinal ? turn : latest))
    : null;
  const liveUsage = latestProviderTurnTokenUsage(
    latestReport ? [latestReport] : [],
    generationChanged || newest !== null ? null : projection,
    providerThread,
  );
  let lastMax = -1;
  let lastThreshold = -1;
  let lastConfirmedRemoteThreshold = -1;
  let previousMaxTokens = null;
  let previousReportedThreshold = null;
  let previousConfirmedRemoteThreshold = null;
  for (const { tokenUsage, ordinal } of reports) {
    if (tokenUsage?.maxTokens && ordinal >= lastMax) {
      lastMax = ordinal;
      previousMaxTokens = tokenUsage.maxTokens;
    }
    if (
      tokenUsage?.autoCompactThreshold &&
      tokenUsage.thresholdFromRemoteWindow === true &&
      ordinal >= lastConfirmedRemoteThreshold
    ) {
      lastConfirmedRemoteThreshold = ordinal;
      previousConfirmedRemoteThreshold = tokenUsage.autoCompactThreshold;
    }
    if (
      tokenUsage?.autoCompactThreshold &&
      !tokenUsage.autoCompactThresholdEstimated &&
      ordinal >= lastThreshold
    ) {
      lastThreshold = ordinal;
      previousReportedThreshold = tokenUsage.autoCompactThreshold;
    }
  }
  const actualModel = newest?.turn.model ?? newest?.selection.model;
  const catalog =
    actualModel &&
    !liveUsage?.maxTokens &&
    !previousMaxTokens &&
    !providerThread?.contextUsage?.maxTokens
      ? input.providers
          ?.find((provider) => provider.instanceId === instanceId)
          ?.models.find((model) => model.slug === actualModel && !model.isCustom)
      : undefined;
  const catalogMaxTokens =
    catalog && newest?.selection.instanceId === instanceId
      ? resolveModelContextWindowTokens(catalog, newest.selection)
      : undefined;
  const previous = { previousMaxTokens, previousReportedThreshold, catalogMaxTokens };
  const { maxTokens } = resolveContextBounds({
    ...previous,
    liveUsage,
    contextUsage: providerThread?.contextUsage,
  });
  const driver = settings.providerInstances[instanceId]?.driver;
  const fallbackAutoCompactThreshold =
    driver === "codex"
      ? resolveCodexAutoCompactThreshold(settings, instanceId, maxTokens)
      : undefined;
  const retainedRuns = new Set(
    projection.runs.filter((run) => run.status !== "rolled_back").map((run) => run.id),
  );
  const currentTurnIds = new Set(turns.map((turn) => turn.id));
  const currentAttemptIds = new Set(turns.map((turn) => turn.runAttemptId));
  const currentRunIds = new Set(
    projection.attempts
      .filter((attempt) => currentAttemptIds.has(attempt.id))
      .map((attempt) => attempt.runId),
  );
  const entries = input.entries.filter(
    ({ item }) =>
      item.type === "compaction" &&
      (item.runId == null || retainedRuns.has(item.runId)) &&
      (providerThread !== undefined || item.providerThreadId == null) &&
      (!generationChanged ||
        (item.providerTurnId != null && currentTurnIds.has(item.providerTurnId)) ||
        (item.runId != null && currentRunIds.has(item.runId))),
  );
  const options = {
    ...previous,
    previousConfirmedRemoteThreshold:
      driver === "claudeAgent" ? previousConfirmedRemoteThreshold : null,
    owner: owner && latestReport ? { ...owner, turnId: latestReport.id } : (owner ?? undefined),
    fallbackAutoCompactThreshold,
    claudeWindow:
      driver === "claudeAgent" ? resolveClaudeCompactWindow(settings, instanceId) : undefined,
  };
  const bounds = resolveContextBounds({
    ...options,
    liveUsage,
    contextUsage: providerThread?.contextUsage,
  });
  const context = deriveLatestContextWindowSnapshot(entries, liveUsage, providerThread, options);
  const ledger = newest?.turn.turnTokenUsage;
  const currentReport =
    context != null &&
    newest != null &&
    context.owner?.turnId === newest.turn.id &&
    (newest.turn.tokenUsage
      ? context.updatedAt === newest.turn.tokenUsage.updatedAt
      : !liveUsage &&
        providerThread?.contextUsage != null &&
        context.updatedAt === providerThread.contextUsage.sampledAt);
  const snapshot =
    currentReport &&
    ledger?.usageStatus === "complete" &&
    !ledger.localCommand &&
    (driver === "antigravity" || context.inputTokens === null)
      ? {
          ...context,
          inputTokens: ledger.inputTokens,
          cachedInputTokens: ledger.cachedInputTokens ?? null,
          outputTokens: ledger.outputTokens,
        }
      : context;
  const telemetry = currentReport
    ? deriveThreadThroughput({
        ...input,
        nodes: projection.nodes,
        threadId: projection.thread.id,
        current: newest,
      })
    : null;
  return { snapshot, bounds, liveUsage, telemetry, interactive: interactiveRunActive(input) };
}
