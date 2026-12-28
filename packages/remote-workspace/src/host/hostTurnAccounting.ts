import { optionalFields } from "../optionalFields.ts";
import { newTurn, rememberCodexTurn, type TurnSettlement } from "./turnState.ts";
import * as crypto from "node:crypto";
import type { AgentEventPayload } from "../protocol/types.ts";
import type { AdminStore } from "./adminStore.ts";
import { addRpcInterval, claudeAgentId, settleRpcTime } from "./turnPerformance.ts";
import {
  ClaudeCalls,
  ClaudeUsageTracking,
  claudeTermination,
  inspectClaudeInput,
  type ClaudeInput,
} from "./claudeUsageTracking.ts";
import { withCallPricing } from "./pricing.ts";
import type { ProviderLimitsProber } from "./providerLimits.ts";
import {
  MAX_TURN_ITEMS,
  MAX_TURN_RESPONSE_CHARS,
  MAX_TURN_TOOLS,
  type ActiveLease,
  type ActiveTurnTracker,
  type CodexCumulativeSnapshot,
} from "./serverTypes.ts";

import {
  AgyTurnAccounting,
  findAgyPrompt,
  retainAgyPrompt,
  releaseAgyPrompt,
} from "./agyTurnAccounting.ts";

export interface HostTurnAccountingHost {
  readonly adminStore: AdminStore;
  readonly limitsProber: ProviderLimitsProber;
  syncCodexMirror(keys: readonly string[]): void;
  readCurrentCodexThreadBaseline(lease: ActiveLease, threadId?: string): CodexCumulativeSnapshot;
  initCodexTurnCumulativeBounds(lease: ActiveLease, turn: ActiveTurnTracker): void;
}

function assignClaudeCalls(turn: ActiveTurnTracker, calls: ClaudeCalls): void {
  turn.claudeCalls = calls;
  if (calls.contextTokens !== undefined) turn.contextTokens = calls.contextTokens;
  else delete turn.contextTokens;
  if (calls.model) turn.model = calls.model;
  Object.assign(turn, calls.totals());
}

function assignClaudeInputs(turn: ActiveTurnTracker, inputs: ClaudeInput[]): void {
  if (!inputs.length) return;
  turn.startedAtMs = inputs[0]!.arrivedAtMs;
  turn.timingPartial = false;
  if (inputs.some((input) => input.captureTranscript === false)) turn.captureTranscript = false;
  turn.prompt = turn.captureTranscript
    ? inputs
        .map((input) => input.prompt)
        .join("\n")
        .slice(0, 65536)
    : "";
}

export class HostTurnAccounting {
  private readonly agy = new AgyTurnAccounting(this);
  constructor(private readonly host: HostTurnAccountingHost) {}

  createTurnTracker(
    lease: ActiveLease,
    prompt: string,
    model = "",
    agyPromptRpcId?: string | number,
    agySessionId?: string,
    primaryThreadId?: string,
    requireInflightMarker = true,
  ): ActiveTurnTracker {
    if (agySessionId && agyPromptRpcId !== undefined) {
      const existing = findAgyPrompt(lease, agyPromptRpcId, agySessionId);
      if (existing) return existing;
    }
    // P1-05: Snapshot privacy switch at turn creation — never buffer text when recording is off!
    const captureTranscript = this.host.adminStore.getSwitches().recordConversationTranscripts;
    const billableTurnId = `bt_${crypto.randomBytes(6).toString("hex")}`;
    const keyId = lease.keyId ?? `dev_${lease.clientId}`;
    // P0-R5-01: When starting a client-initiated turn, fail immediately if inflight marker cannot be persisted!
    if (requireInflightMarker) {
      this.host.adminStore.beginBillableTurn(billableTurnId, keyId);
    } else {
      try {
        this.host.adminStore.beginBillableTurn(billableTurnId, keyId);
      } catch {
        // Passive observer fallback (turn already running upstream)
      }
    }
    return newTurn(
      billableTurnId,
      captureTranscript,
      prompt,
      model,
      requireInflightMarker,
      primaryThreadId,
      agyPromptRpcId,
      agySessionId,
    );
  }

  startLeaseTurn(
    lease: ActiveLease,
    prompt: string,
    model = "",
    agyPromptRpcId?: string | number,
    agySessionId?: string,
    primaryThreadId?: string,
    requireInflightMarker = true,
  ): ActiveTurnTracker {
    // Flush any previous unsettled activeTurn before starting a new one so billableTurnId markers NEVER leak!
    if (lease.activeTurn && !lease.activeTurn.flushed) {
      lease.activeTurn.endReason ??= "superseded";
      this.flushLeaseTurn(lease, "interrupted");
    }
    const tracker = this.createTurnTracker(
      lease,
      prompt,
      model,
      agyPromptRpcId,
      agySessionId,
      primaryThreadId,
      requireInflightMarker,
    );
    this.host.initCodexTurnCumulativeBounds(lease, tracker);
    if (agySessionId) (lease.agyActiveTurnsBySession ??= new Map()).set(agySessionId, tracker);
    lease.activeTurn = tracker;
    return tracker;
  }

  beginTurnRpc(turn: ActiveTurnTracker | undefined, rpcKey: string, startMs: number): void {
    if (!turn || turn.flushed) return;
    turn.activeRpcStarts.set(rpcKey, startMs);
  }

  endTurnRpc(turn: ActiveTurnTracker | undefined, rpcKey: string): void {
    if (!turn) return;
    turn.activeRpcStarts.delete(rpcKey);
  }

  /**
   * P2-09 + P2-05: Unified turn-level RPC timing & interval accumulator shared by standard tools AND
   * `workspace_save_media`. Incrementally merges overlapping intervals and ONLY settles earliest
   * disjoint intervals into `settledToolRpcWallMs` when >500 disjoint intervals occur AND their end
   * is `<= minActiveStartMs` (so concurrent long in-flight RPCs never double-count!).
   */
  recordTurnRpcMetrics(
    turn: ActiveTurnTracker | undefined,
    rpcStartMs: number,
    rpcEndMs: number,
    clientExecMs: number | null,
    transportMs: number | null,
    payloadBytes: number,
  ): void {
    if (!turn || turn.flushed) return;
    const start = Math.min(rpcStartMs, rpcEndMs);
    const end = Math.max(rpcStartMs, rpcEndMs);
    const totalMs = Math.max(0, end - start);
    turn.toolRpcCount += 1;
    turn.toolRpcSumMs += totalMs;
    if (clientExecMs !== null) turn.toolClientExecMs += clientExecMs;
    if (transportMs !== null) turn.toolTransportMs += transportMs;
    turn.toolPayloadBytes += Math.max(0, payloadBytes);

    addRpcInterval(turn, start, end);
  }

  /** P1-R2-05 + P1-R3-03 + P2-R8-01 + P2-R9-01 + P2-R9-02: Replaces or sets an item's authoritative text under 128 KiB budget, recomputing per-item truncation cleanly! */
  setLeaseItemText(lease: ActiveLease, itemId: string, text: string): void {
    const turn = lease.activeTurn;
    if (!turn || !text || !turn.captureTranscript) return;
    if (!turn.authoritativeItemIds) turn.authoritativeItemIds = new Set();
    turn.authoritativeItemIds.add(itemId);
    const prev = turn.itemTexts.get(itemId);
    if (prev === undefined && turn.itemTexts.size >= MAX_TURN_ITEMS) {
      turn.itemCountOverflow = true;
      return;
    }
    const prevLen = prev?.length ?? 0;
    const usedExcludingThis = turn.itemTextLen - prevLen + turn.responseLen;
    const available = MAX_TURN_RESPONSE_CHARS - usedExcludingThis;
    if (available <= 0) {
      if (!turn.itemTruncatedIds) turn.itemTruncatedIds = new Set();
      turn.itemTruncatedIds.add(itemId);
      return;
    }
    if (text.length > available) {
      if (!turn.itemTruncatedIds) turn.itemTruncatedIds = new Set();
      turn.itemTruncatedIds.add(itemId);
    } else {
      // P2-R9-01: Authoritative full text fits completely -> clear any earlier delta truncation flag for this itemId!
      turn.itemTruncatedIds?.delete(itemId);
    }
    const bounded = text.length > available ? text.slice(0, available) : text;
    turn.itemTexts.set(itemId, bounded);
    turn.itemTextLen = turn.itemTextLen - prevLen + bounded.length;
    turn.lastResponseKey = itemId;
  }

  /** P1-R3-03 + P1-R5-02 + P2-R8-01 + P2-R9-01 + P2-R9-02: Appends delta chunk under 128 KiB budget; ignores late deltas for items already finalized by authoritative item/completed! */
  appendLeaseResponse(
    lease: ActiveLease,
    chunk: string,
    itemId?: string,
    explicitTurn?: ActiveTurnTracker,
  ): void {
    const turn = explicitTurn ?? lease.activeTurn;
    if (!turn || !chunk || !turn.captureTranscript) return;
    if (itemId && turn.authoritativeItemIds?.has(itemId)) {
      return;
    }
    let key: string;
    if (itemId) {
      key = itemId;
    } else if (turn.lastResponseKey && turn.lastResponseKey.startsWith("__plain_")) {
      key = turn.lastResponseKey;
    } else {
      key = `__plain_${++turn.plainSegmentSeq}`;
    }
    const prev = turn.itemTexts.get(key);
    if (prev === undefined && turn.itemTexts.size >= MAX_TURN_ITEMS) {
      turn.itemCountOverflow = true;
      return;
    }
    const remaining = MAX_TURN_RESPONSE_CHARS - (turn.itemTextLen + turn.responseLen);
    if (remaining <= 0) {
      if (!turn.itemTruncatedIds) turn.itemTruncatedIds = new Set();
      turn.itemTruncatedIds.add(key);
      return;
    }
    if (chunk.length > remaining) {
      if (!turn.itemTruncatedIds) turn.itemTruncatedIds = new Set();
      turn.itemTruncatedIds.add(key);
    }
    const piece = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
    turn.itemTexts.set(key, (prev ?? "") + piece);
    turn.itemTextLen += piece.length;
    turn.lastResponseKey = key;
  }

  recordTurnTool(lease: ActiveLease, toolName: string): void {
    if (!lease.activeTurn || !toolName) return;
    if (lease.activeTurn.tools.size < MAX_TURN_TOOLS) {
      lease.activeTurn.tools.add(toolName);
    }
  }

  flushLeaseTurn(
    lease: ActiveLease,
    status: "ok" | "error" | "interrupted" = "ok",
    override?: TurnSettlement,
    explicitTurn?: ActiveTurnTracker,
  ): void {
    const turn = explicitTurn ?? lease.activeTurn;
    if (turn?.flushed) return;
    if (
      turn?.endReason === "superseded" &&
      status === "interrupted" &&
      !override &&
      retainAgyPrompt(lease, turn)
    )
      return;
    if (
      (status === "interrupted" || status === "error") &&
      !override &&
      !explicitTurn &&
      turn?.claudeCalls &&
      lease.claudeTracking
    ) {
      const { active, claimed } = lease.claudeTracking.interrupt(turn.claudeCalls);
      assignClaudeCalls(turn, active);
      for (const { input, calls } of claimed) {
        const part = this.createTurnTracker(
          lease,
          input.prompt,
          input.model,
          undefined,
          undefined,
          undefined,
          false,
        );
        assignClaudeInputs(part, [input]);
        assignClaudeCalls(part, calls);
        if (turn.endReason) part.endReason = turn.endReason;
        this.flushLeaseTurn(lease, status, undefined, part);
      }
    }
    turn?.codexStartRecovery?.stop();
    if (turn) turn.flushed = true;
    const now = Date.now();
    const inputTokens = Math.max(0, Math.floor(override?.inputTokens ?? turn?.inputTokens ?? 0));
    const outputTokens = Math.max(0, Math.floor(override?.outputTokens ?? turn?.outputTokens ?? 0));
    const cachedTokens = Math.max(0, Math.floor(override?.cachedTokens ?? turn?.cachedTokens ?? 0));
    const cacheWriteTokens = Math.max(
      0,
      Math.floor(override?.cacheWriteTokens ?? turn?.cacheWriteTokens ?? 0),
    );
    const cacheWrite1hTokens = Math.min(
      cacheWriteTokens,
      Math.max(0, Math.floor(override?.cacheWrite1hTokens ?? turn?.cacheWrite1hTokens ?? 0)),
    );
    const totalTokens = Math.max(
      0,
      Math.floor(override?.totalTokens ?? turn?.totalTokens ?? inputTokens + outputTokens),
    );
    const model = override?.model || turn?.model || lease.engine;
    let breakdown = override?.modelUsageBreakdown;
    if (!breakdown && turn?.codexPricingCalls && inputTokens + outputTokens > 0) {
      const totals = { model, inputTokens, outputTokens, cachedTokens };
      breakdown = turn.codexPricingCalls.breakdown(totals);
    }
    if (!breakdown && turn?.claudeCalls && !override) {
      const calls = turn.claudeCalls.parts();
      breakdown = withCallPricing("claude", calls, calls);
    }
    const captureAllowed = Boolean(
      turn?.captureTranscript && this.host.adminStore.getSwitches().recordConversationTranscripts,
    );
    const promptText = captureAllowed ? (turn?.prompt ?? "") : "";
    let assembledResponse = "";
    if (captureAllowed) {
      if (turn?.claudeCalls) {
        assembledResponse = turn.claudeCalls.transcript.text;
      } else if (turn && turn.itemTexts.size > 0) {
        assembledResponse = [...turn.itemTexts.values()].join("\n\n");
      } else if (turn && turn.responseParts.length > 0) {
        assembledResponse = turn.responseParts.join("");
      }
      if (override?.responseText && !assembledResponse) {
        assembledResponse = override.responseText;
      }
    }
    const durationMs = turn ? Math.max(0, now - turn.startedAtMs) : 0;
    const timingQuality = !turn ? "unavailable" : turn.timingPartial ? "partial" : "observed";
    const toolsUsed = turn ? [...turn.tools] : [];
    const { toolRpcWallMs, unfinishedRpcCount, unfinishedRpcSumMs } = settleRpcTime(turn, now);
    const toolRpcCount = (turn?.toolRpcCount ?? 0) + unfinishedRpcCount;
    const toolRpcSumMs = (turn?.toolRpcSumMs ?? 0) + unfinishedRpcSumMs;
    const toolClientExecMs = turn?.toolClientExecMs ?? 0;
    const toolTransportMs = turn?.toolTransportMs ?? 0;
    const toolPayloadBytes = turn?.toolPayloadBytes ?? 0;
    const stepSamples =
      override?.stepSamples ?? turn?.claudeCalls?.steps.samples() ?? turn?.codexSteps?.samples();
    const endReason =
      override?.endReason ??
      turn?.endReason ??
      (status === "ok" ? "completed" : status === "error" ? "provider_error" : "unknown");
    if (lease.activeTurn === turn) {
      delete lease.activeTurn;
    }
    if (turn?.agySessionId) releaseAgyPrompt(lease, turn);
    if (
      lease.activeTurn === undefined &&
      lease.agyActiveTurnsBySession &&
      lease.agyActiveTurnsBySession.size > 0
    ) {
      for (const nextTurn of lease.agyActiveTurnsBySession.values()) {
        if (!nextTurn.flushed) {
          lease.activeTurn = nextTurn;
          break;
        }
      }
    }

    if (!turn && totalTokens === 0 && !assembledResponse) return;

    const keyId = lease.keyId ?? `dev_${lease.clientId}`;
    this.host.limitsProber.markAccountActivity(lease.engine, lease.accountId);
    let recordedUsage: { id: string; day: string } | null = null;
    try {
      const rec = this.host.adminStore.recordUsage({
        keyId,
        keyName: lease.keyName,
        clientId: lease.clientId,
        deviceName: lease.deviceName,
        clientIp: lease.clientIp,
        engine: lease.engine,
        accountId: lease.accountId,
        model,
        threadId: lease.threadId,
        leaseId: lease.leaseId,
        inputTokens,
        outputTokens,
        cachedTokens,
        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
        ...(cacheWrite1hTokens > 0 ? { cacheWrite1hTokens } : {}),
        ...(breakdown?.length ? { modelUsageBreakdown: breakdown } : {}),
        totalTokens,
        ...(turn?.contextTokens !== undefined ? { contextTokens: turn.contextTokens } : {}),
        durationMs,
        ...(toolRpcCount > 0
          ? {
              toolRpcCount,
              toolRpcWallMs,
              toolRpcSumMs,
              toolClientExecMs,
              toolTransportMs,
              toolPayloadBytes,
            }
          : {}),
        status,
        endReason,
        unfinishedRpcCount,
        timingQuality,
        ...optionalFields({
          stepSamples,
          mainUsage: override?.mainUsage,
          usageScope: override?.usageScope,
          claudeCheckpoint: override?.checkpoint,
          codexCheckpoints: turn?.codexCheckpoints,
        }),
        ...(turn?.billableTurnId ? { billableTurnId: turn.billableTurnId } : {}),
      });
      if (rec) recordedUsage = { id: rec.id, day: rec.day };
    } catch (err) {
      // P1-R3-01: Preserve pre-generated usageRecordId & day even when ledger write threw so late amendments still link!
      if (err && typeof err === "object") {
        const e = err as { usageRecordId?: unknown; usageRecordDay?: unknown };
        if (
          typeof e.usageRecordId === "string" &&
          e.usageRecordId &&
          typeof e.usageRecordDay === "string" &&
          e.usageRecordDay
        ) {
          recordedUsage = { id: e.usageRecordId, day: e.usageRecordDay };
        }
      }
      // Non-fatal persistence error should never break engine event forwarding (P1-09);
      // inflight marker & idempotent pending delta (with targetCommitSeq + turnId + usageRecord) remain on disk!
    }
    // P1-11 + P1-03 + P1-R2-02 + P1-R2-03: Remember recently settled Codex turns INDEPENDENT of `recordUsageMetrics`,
    // record settled nativeTurnId to block duplicate turn/started & turn/completed, and snapshot cumulative boundaries!
    if (lease.engine === "codex" && turn) {
      const threadId =
        turn.primaryThreadId ||
        lease.codexProxy?.primaryProviderThreadId ||
        lease.runner?.providerThreadId;
      rememberCodexTurn(
        lease,
        turn,
        threadId,
        this.host.readCurrentCodexThreadBaseline(lease, threadId),
        status,
        keyId,
        recordedUsage,
        now,
      );
    }
    if (turn?.codexCheckpoints) this.host.syncCodexMirror(Object.keys(turn.codexCheckpoints));
    try {
      // P2-R9-01: Pass authentic responsePreview and explicit `truncated` boolean (no space padding!)
      const isResponseTruncated = Boolean(
        captureAllowed &&
        turn &&
        (turn.claudeCalls?.transcript.truncated ||
          turn.itemCountOverflow ||
          turn.itemTruncatedIds?.size),
      );
      this.host.adminStore.recordSessionTurn({
        ...(recordedUsage ? { usageRef: recordedUsage } : {}),
        timingQuality,
        keyId,
        keyName: lease.keyName,
        clientId: lease.clientId,
        deviceName: lease.deviceName,
        clientIp: lease.clientIp,
        engine: lease.engine,
        accountId: lease.accountId,
        model,
        threadId: lease.threadId,
        leaseId: lease.leaseId,
        promptPreview: promptText,
        responsePreview: assembledResponse,
        ...(isResponseTruncated ? { truncated: true } : {}),
        toolsUsed,
        inputTokens,
        outputTokens,
        cachedTokens,
        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
        ...(cacheWrite1hTokens > 0 ? { cacheWrite1hTokens } : {}),
        totalTokens,
        ...(turn?.contextTokens !== undefined ? { contextTokens: turn.contextTokens } : {}),
        durationMs,
        ...(toolRpcCount > 0
          ? {
              toolRpcCount,
              toolRpcWallMs,
              toolClientExecMs,
              toolTransportMs,
            }
          : {}),
        status,
        captureAllowed,
      });
    } catch {
      // Non-fatal
    }
  }

  inspectClaudeStdinPrompt(line: string): ClaudeInput | null {
    return inspectClaudeInput(line, Date.now());
  }

  registerClaudeInput(lease: ActiveLease, input: ClaudeInput): boolean {
    const tracking = (lease.claudeTracking ??= new ClaudeUsageTracking(lease.claudeResumeId));
    const capture = this.host.adminStore.getSwitches().recordConversationTranscripts;
    const start = () => {
      const turn = this.startLeaseTurn(lease, input.prompt, input.model);
      turn.startedAtMs = input.arrivedAtMs;
    };
    return tracking.enqueue(
      input,
      capture,
      !lease.activeTurn || lease.activeTurn.flushed ? start : undefined,
    );
  }

  private promoteClaudeReply(
    lease: ActiveLease,
    tracking: ClaudeUsageTracking,
    remaining?: ClaudeCalls,
  ): void {
    const input = tracking.afterResult(remaining, Date.now());
    if (lease.activeTurn || !input) return;
    const turn = this.startLeaseTurn(
      lease,
      input.prompt,
      input.model,
      undefined,
      undefined,
      undefined,
      false,
    );
    assignClaudeInputs(turn, [input]);
    if (remaining) assignClaudeCalls(turn, remaining);
  }

  observeClaudeStdoutLine(lease: ActiveLease, line: string): void {
    if (!line.trimStart().startsWith("{")) return;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    const tracking = (lease.claudeTracking ??= new ClaudeUsageTracking(lease.claudeResumeId));
    if (tracking.isSettledFrame(frame)) return;
    tracking.expireWaiting(Date.now());
    const { capture, owners } = tracking.observeWork(frame, lease.activeTurn?.claudeCalls);
    const active = lease.activeTurn;
    const blocked = tracking.rejectBlockedInput(
      frame,
      Boolean(
        (active?.claudeCalls?.hasUnassignedWork ?? active?.totalTokens) ||
        active?.toolRpcCount ||
        active?.activeRpcStarts.size,
      ),
    );
    if (blocked) {
      if (blocked === "active") {
        if (active?.billableTurnId) this.host.adminStore.cancelBillableTurn(active.billableTurnId);
        delete lease.activeTurn;
        this.promoteClaudeReply(lease, tracking, active?.claudeCalls);
      }
      return;
    }
    const session =
      typeof frame.session_id === "string"
        ? frame.session_id
        : (tracking.sessionId ?? lease.claudeResumeId);
    if (session && !claudeAgentId(frame) && tracking.sessionId !== session) {
      const key = crypto
        .createHash("sha256")
        .update(
          JSON.stringify([lease.deviceId, lease.stableWorkspaceKey, lease.accountId, session]),
        )
        .digest("hex");
      tracking.setSession(session, key, this.host.adminStore.getClaudeBaseline(key));
    }
    if (
      frame.type === "assistant" ||
      frame.type === "stream_event" ||
      ["message_start", "message_stop", "message_delta", "content_block_delta"].includes(
        String(frame.type),
      )
    ) {
      if (
        !lease.activeTurn &&
        frame.type !== "assistant" &&
        frame.type !== "message_start" &&
        (frame.event as { type?: string } | undefined)?.type !== "message_start"
      )
        return;
      if (!lease.activeTurn) {
        const owner = tracking.claimReply(frame);
        const turn = this.startLeaseTurn(
          lease,
          owner?.prompt ?? "",
          owner?.model,
          undefined,
          undefined,
          undefined,
          false,
        );
        if (owner) assignClaudeInputs(turn, [owner]);
      }
      const turn = lease.activeTurn!;
      const calls = (turn.claudeCalls ??= new ClaudeCalls());
      if (calls.observe(frame, Date.now(), capture && turn.captureTranscript, owners)) {
        Object.assign(turn, calls.totals());
        if (!turn.model) turn.model = calls.model;
        if (calls.contextTokens) turn.contextTokens = calls.contextTokens;
      }
      return;
    }
    if (frame.type !== "result" || claudeAgentId(frame) || lease.activeTurn?.flushed) return;
    if (!lease.activeTurn && !tracking.head) return;
    const match = tracking.matchResult(frame, lease.activeTurn?.claudeCalls);
    if (!match) return;
    const first = match.inputs[0];
    const allCalls = lease.activeTurn?.claudeCalls ?? new ClaudeCalls();
    const { settled, remaining } = tracking.head
      ? allCalls.separate(match, frame)
      : { settled: allCalls, remaining: undefined };
    if (!match.includesActive && remaining && lease.activeTurn)
      assignClaudeCalls(lease.activeTurn, remaining);
    const turn =
      match.includesActive && lease.activeTurn
        ? lease.activeTurn
        : this.createTurnTracker(
            lease,
            first?.prompt ?? "",
            first?.model,
            undefined,
            undefined,
            undefined,
            false,
          );
    if (remaining) assignClaudeCalls(turn, settled);
    assignClaudeInputs(turn, match.inputs);
    const parsed = tracking.settle(frame, settled, turn.model, match);
    const { status, endReason } = claudeTermination(frame);
    this.flushLeaseTurn(
      lease,
      status,
      {
        ...parsed,
        model: parsed.model || "claude",
        endReason,
        ...(typeof frame.result === "string" ? { responseText: frame.result } : {}),
      },
      turn,
    );
    this.promoteClaudeReply(lease, tracking, remaining);
  }

  observeAgyStdinModelRequest(lease: ActiveLease, line: string): string {
    return this.agy.rewriteOutgoingAgyLine(lease, line);
  }

  inspectAgyStdinPrompt(line: string) {
    return this.agy.inspectAgyStdinPrompt(line);
  }

  observeAgyStdoutLine(lease: ActiveLease, line: string): string | null {
    return this.agy.observeAndRewriteAgyStdoutLine(lease, line);
  }

  observeRunnerEvent(lease: ActiveLease, event: AgentEventPayload): void {
    if (
      "turnId" in event &&
      lease.activeTurn?.logicalTurnId &&
      event.turnId !== lease.activeTurn.logicalTurnId
    )
      return;
    if ("subagentThreadId" in event && event.subagentThreadId) {
      // Do not overwrite main turn text or prematurely settle on subagent events!
      return;
    }
    if (event.kind === "message.delta") {
      this.appendLeaseResponse(lease, event.delta, event.itemId);
      return;
    }
    if (event.kind === "message.completed") {
      if (!lease.activeTurn)
        this.startLeaseTurn(lease, "", lease.engine, undefined, undefined, undefined, false);
      this.setLeaseItemText(lease, event.itemId || "msg", event.text);
      return;
    }
    if (event.kind === "tool.started" && lease.activeTurn) {
      this.recordTurnTool(lease, event.toolName);
      return;
    }
    if (event.kind === "turn.completed") {
      if (
        event.endReason === "unreconciled" &&
        lease.activeTurn &&
        !lease.activeTurn.totalTokens &&
        !event.usage
      ) {
        const turn = lease.activeTurn;
        turn.codexStartRecovery?.stop();
        if (turn.billableTurnId) this.host.adminStore.markTurnUnreconciled(turn.billableTurnId);
        delete lease.activeTurn;
        return;
      }
      const status: "ok" | "error" | "interrupted" =
        event.status === "interrupted" ? "interrupted" : event.status === "failed" ? "error" : "ok";
      const breakdown = event.usage?.modelUsageBreakdown;
      const resolvedModel =
        event.usage?.model || (breakdown && breakdown.length > 0 ? breakdown[0]!.model : undefined);
      this.flushLeaseTurn(lease, status, {
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...optionalFields({
          endReason: event.endReason,
          stepSamples: event.usage?.stepSamples,
          usageScope: event.usage?.usageScope,
          mainUsage: event.usage?.mainUsage,
        }),
        inputTokens: event.usage?.inputTokens ?? 0,
        outputTokens: event.usage?.outputTokens ?? 0,
        cachedTokens: event.usage?.cachedInputTokens ?? 0,
        ...(event.usage?.cacheWriteTokens
          ? { cacheWriteTokens: event.usage.cacheWriteTokens }
          : {}),
        ...(event.usage?.cacheWrite1hTokens
          ? { cacheWrite1hTokens: event.usage.cacheWrite1hTokens }
          : {}),
        ...(breakdown && breakdown.length > 0 ? { modelUsageBreakdown: [...breakdown] } : {}),
        totalTokens: Math.max(
          lease.activeTurn?.totalTokens ?? 0,
          (event.usage?.inputTokens ?? 0) + (event.usage?.outputTokens ?? 0),
        ),
      });
    }
  }
}
