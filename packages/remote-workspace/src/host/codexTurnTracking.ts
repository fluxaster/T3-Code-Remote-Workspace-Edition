import {
  attributeStep,
  CodexCallEvidence,
  codexSnapshot,
  readNum,
  subtractSnapshot,
} from "./codexCallUsage.ts";
import { codexChildDeclaration, CodexChildTurns } from "./codexChildTurns.ts";
import {
  codexBaselineKey,
  CODEX_BASELINE_LIMIT,
  type CodexParentContext,
} from "./quotaLedgerFormat.ts";
import type { UsageAmendment } from "./usageLedgerJournal.ts";
import { CodexStepTracker } from "./turnPerformance.ts";
import type { AdminStore } from "./adminStore.ts";
import type { TurnSettlement } from "./turnState.ts";
import {
  MAX_TURN_ITEMS,
  MAX_TURN_RESPONSE_CHARS,
  TERMINAL_CODEX_TURN_STATUSES,
  type ActiveLease,
  type ActiveTurnTracker,
  type BufferedCodexTurnSlot,
  type CodexCumulativeSnapshot,
  type RecentCompletedCodexTurn,
} from "./serverTypes.ts";

import { codexRpcFailure, hasCodexWork, isCodexWorkItem } from "./codexStartRecovery.ts";
export { codexOutcomeUnconfirmed } from "./codexStartRecovery.ts";

export type CodexState = Pick<
  ActiveLease,
  | "engine"
  | "accountId"
  | "activeTurn"
  | "pendingCodexTurn"
  | "codexProxy"
  | "codexResumeStateByThread"
  | "deferredHistoricalCodexTurnIds"
  | "evictedCodexSubagents"
  | "historicalCodexTurnIds"
  | "lastCodexCumulativeByThread"
  | "recentCompletedCodexTurns"
  | "resumedCodexThreads"
  | "settledCodexTurnIds"
  | "unattributedCodexTurnBuffer"
  | "codexChildOwners"
> & { runner?: { readonly providerThreadId: string } } & (
    | Pick<
        ActiveLease,
        | "deviceId"
        | "stableWorkspaceKey"
        | "keyId"
        | "keyName"
        | "clientId"
        | "deviceName"
        | "clientIp"
        | "threadId"
        | "leaseId"
      >
    | { deviceId?: never }
  );

// Neither a silent read nor a pending ACK may let a notification claim the start slot.
function awaitingStart(turn: ActiveTurnTracker | undefined): boolean {
  return (
    !!turn &&
    !turn.flushed &&
    (turn.codexSubmission === "preparing" || turn.codexSubmission === "submitting")
  );
}

// Standalone meters have no lease and never stage a baseline review.
function parentContext(lease: CodexState, parent: string): CodexParentContext {
  const turn = lease.activeTurn;
  if (lease.deviceId === undefined || !turn || turn.billableTurnId !== parent) {
    throw new Error("Missing active Codex billing identity");
  }
  const { keyName, clientId, deviceName, clientIp, accountId, threadId, leaseId } = lease;
  return {
    keyId: lease.keyId ?? `dev_${clientId}`,
    deviceId: lease.deviceId,
    workspaceKey: lease.stableWorkspaceKey,
    startedAt: new Date(turn.startedAtMs).toISOString(),
    details: { keyName, clientId, deviceName, clientIp, accountId, threadId, leaseId },
  };
}

export interface CodexTurnTrackingHost<State extends CodexState = ActiveLease> {
  readonly adminStore: Pick<
    AdminStore,
    | "amendUsageRecord"
    | "amendUsageRecordsBatch"
    | "cancelBillableTurn"
    | "recordCodexAnchor"
    | "codexBaselineStatus"
    | "stageCodexChild"
    | "codexCheckpoint"
  >;
  readonly codexCumulativeBaselineByNativeThread: Map<string, CodexCumulativeSnapshot>;
  syncCodexMirror(keys: readonly string[]): void;
  startLeaseTurn(
    lease: State,
    prompt: string,
    model?: string,
    agyPromptRpcId?: string | number,
    agySessionId?: string,
    primaryThreadId?: string,
    requireInflightMarker?: boolean,
  ): ActiveTurnTracker;
  flushLeaseTurn(
    lease: State,
    status?: "ok" | "error" | "interrupted",
    override?: TurnSettlement,
    explicitTurn?: ActiveTurnTracker,
  ): void;
  setLeaseItemText(lease: State, itemId: string, text: string): void;
  appendLeaseResponse(lease: State, chunk: string, itemId?: string): void;
}

export class CodexTurnTracker<State extends CodexState = ActiveLease> {
  constructor(private readonly host: CodexTurnTrackingHost<State>) {}

  private children(lease: State): CodexChildTurns {
    return (lease.codexChildOwners ??= new CodexChildTurns((batch) =>
      this.host.adminStore.amendUsageRecordsBatch(batch),
    ));
  }

  private replayReadyChildren(lease: State): void {
    if (!lease.codexChildOwners) return;
    for (const frame of lease.codexChildOwners.ready(lease)) {
      this.observeCodexNotification(lease, frame.method, frame.params, {
        childObservedAt: frame.observedAt,
      });
    }
  }

  private observeWatermark(key: string, snapshot: CodexCumulativeSnapshot): boolean {
    const observations = this.host.codexCumulativeBaselineByNativeThread;
    const prior = observations.get(key);
    if (
      prior &&
      prior.input === snapshot.input &&
      prior.output === snapshot.output &&
      prior.cached === snapshot.cached &&
      prior.total === snapshot.total
    )
      return false;
    observations.delete(key);
    if (observations.size >= CODEX_BASELINE_LIMIT)
      observations.delete(observations.keys().next().value!);
    observations.set(key, { ...snapshot });
    return true;
  }

  /** Historical snapshots have no charge. They still need a durable resume boundary. */
  private checkpointAnchor(key: string, snapshot: CodexCumulativeSnapshot): void {
    try {
      this.host.adminStore.recordCodexAnchor({ [key]: snapshot });
    } catch (error) {
      console.warn("[host] Codex resume checkpoint pending", (error as NodeJS.ErrnoException).code);
    }
    this.host.syncCodexMirror([key]);
  }

  readCurrentCodexThreadBaseline(
    lease: State,
    threadId: string | undefined,
  ): CodexCumulativeSnapshot {
    const key = threadId || lease.codexProxy?.primaryProviderThreadId || "root";
    const tid = threadId || lease.codexProxy?.primaryProviderThreadId;
    const persistentKey = tid ? codexBaselineKey(lease.accountId, tid) : null;
    const snap =
      (persistentKey
        ? this.host.codexCumulativeBaselineByNativeThread.get(persistentKey)
        : undefined) ?? lease.lastCodexCumulativeByThread?.get(key);
    return snap
      ? { input: snap.input, output: snap.output, cached: snap.cached, total: snap.total }
      : { input: 0, output: 0, cached: 0, total: 0 };
  }

  hasKnownCodexThreadBaseline(lease: State, threadId: string | undefined): boolean {
    const tid = threadId || lease.codexProxy?.primaryProviderThreadId;
    const key = tid || "root";
    const persistentKey = tid ? codexBaselineKey(lease.accountId, tid) : null;
    return (
      (persistentKey
        ? this.host.codexCumulativeBaselineByNativeThread.has(persistentKey)
        : false) || Boolean(lease.lastCodexCumulativeByThread?.has(key))
    );
  }

  /**
   * P2-R14-01: Unified bounded-capacity eviction for `codexResumeStateByThread` & `resumedCodexThreads` (cap 256),
   * protecting active/pending/primary and in-flight resume threads.
   */
  ensureCodexResumeStateCapacity(lease: State, incomingThreadId: string): void {
    const map = lease.codexResumeStateByThread;
    if (!map || map.has(incomingThreadId) || map.size < 256) return;
    const activeTid = lease.activeTurn?.primaryThreadId;
    const pendingTid = lease.pendingCodexTurn?.primaryThreadId;
    const primaryTid = lease.codexProxy?.primaryProviderThreadId;
    let victimKey: string | undefined;
    for (const [k, st] of map.entries()) {
      if (st.inFlight === 0 && k !== activeTid && k !== pendingTid && k !== primaryTid) {
        victimKey = k;
        break;
      }
    }
    if (victimKey === undefined) {
      for (const [k, st] of map.entries()) {
        if (st.inFlight === 0) {
          victimKey = k;
          break;
        }
      }
    }
    if (victimKey === undefined) {
      victimKey = map.keys().next().value;
    }
    if (victimKey !== undefined) {
      map.delete(victimKey);
      lease.resumedCodexThreads?.delete(victimKey);
    }
  }

  /**
   * P2-R14-01: Unified bounded-capacity write for per-lease `lastCodexCumulativeByThread` (cap 64),
   * protecting primary and active threads.
   */
  setLeaseCodexCumulativeBaseline(
    lease: State,
    threadKey: string,
    snap: CodexCumulativeSnapshot,
  ): void {
    if (!lease.lastCodexCumulativeByThread) {
      lease.lastCodexCumulativeByThread = new Map();
    }
    const map = lease.lastCodexCumulativeByThread;
    if (!map.has(threadKey) && map.size >= 64) {
      const primaryKey =
        lease.activeTurn?.primaryThreadId || lease.codexProxy?.primaryProviderThreadId || "root";
      const activeKey = lease.activeTurn?.primaryThreadId;
      let victimKey: string | undefined;
      for (const k of map.keys()) {
        if (k !== primaryKey && k !== activeKey) {
          victimKey = k;
          break;
        }
      }
      if (victimKey === undefined) {
        victimKey = map.keys().next().value;
      }
      if (victimKey !== undefined) {
        map.delete(victimKey);
      }
    }
    map.set(threadKey, snap);
  }

  /**
   * P1-R14-01: Distinguishes genuine Codex subagent thread metadata (`source.subAgent != null` or non-empty `parentThreadId`)
   * from independent threads (including ordinary threads and saved forked threads with `forkedFromId`).
   */
  isCodexSubagentThreadMetadata(threadObj: Record<string, unknown> | null): boolean {
    if (!threadObj) return false;
    if (
      typeof threadObj.parentThreadId === "string" &&
      threadObj.parentThreadId.trim().length > 0
    ) {
      return true;
    }
    if (
      typeof threadObj.parent_thread_id === "string" &&
      threadObj.parent_thread_id.trim().length > 0
    ) {
      return true;
    }
    const src = threadObj.source;
    if (src && typeof src === "object" && !Array.isArray(src)) {
      const srcObj = src as Record<string, unknown>;
      if ("subAgent" in srcObj && srcObj.subAgent != null) return true;
      if ("sub_agent" in srcObj && srcObj.sub_agent != null) return true;
    }
    return false;
  }

  beginCodexThreadResume(lease: State, threadId: string): void {
    if (!lease.codexResumeStateByThread) lease.codexResumeStateByThread = new Map();
    const prev = lease.codexResumeStateByThread.get(threadId);
    if (prev) {
      prev.inFlight += 1;
    } else {
      this.ensureCodexResumeStateCapacity(lease, threadId);
      lease.codexResumeStateByThread.set(threadId, {
        inFlight: 1,
        confirmed: Boolean(lease.resumedCodexThreads?.has(threadId)),
      });
    }
    if (!lease.resumedCodexThreads) lease.resumedCodexThreads = new Set();
    lease.resumedCodexThreads.add(threadId);
  }

  confirmCodexThreadResume(
    lease: State,
    threadId: string,
    opts?: { isForkedThread?: boolean; awaitingNewTurn?: boolean },
  ): void {
    if (!lease.codexResumeStateByThread) lease.codexResumeStateByThread = new Map();
    const prev = lease.codexResumeStateByThread.get(threadId);
    const shouldAwaitNewTurn = opts?.awaitingNewTurn ?? Boolean(opts?.isForkedThread);
    if (prev) {
      prev.inFlight = Math.max(0, prev.inFlight - 1);
      prev.confirmed = true;
      if (opts?.isForkedThread) {
        prev.isForkedThread = true;
      }
      if (shouldAwaitNewTurn) {
        prev.forkedAwaitingNewTurn = true;
      }
    } else {
      this.ensureCodexResumeStateCapacity(lease, threadId);
      lease.codexResumeStateByThread.set(threadId, {
        inFlight: 0,
        confirmed: true,
        ...(opts?.isForkedThread ? { isForkedThread: true } : {}),
        ...(shouldAwaitNewTurn ? { forkedAwaitingNewTurn: true } : {}),
      });
    }
    if (!lease.resumedCodexThreads) lease.resumedCodexThreads = new Set();
    lease.resumedCodexThreads.add(threadId);
  }

  clearForkedCodexThreadAwaitingNewTurn(lease: State, threadId: string | undefined): void {
    if (!threadId) return;
    const st = lease.codexResumeStateByThread?.get(threadId);
    if (st && st.forkedAwaitingNewTurn) {
      delete st.forkedAwaitingNewTurn;
    }
  }

  rollbackCodexThreadResume(lease: State, threadId: string): void {
    const prev = lease.codexResumeStateByThread?.get(threadId);
    if (prev) {
      prev.inFlight = Math.max(0, prev.inFlight - 1);
      if (prev.inFlight === 0 && !prev.confirmed && !prev.isForkedThread) {
        lease.codexResumeStateByThread!.delete(threadId);
        lease.resumedCodexThreads?.delete(threadId);
      }
    } else {
      lease.resumedCodexThreads?.delete(threadId);
    }
  }

  isCodexThreadColdResumed(lease: State, threadId: string | undefined): boolean {
    if (!threadId) return false;
    if (
      this.host.adminStore.codexBaselineStatus(codexBaselineKey(lease.accountId, threadId)) ===
      "cold"
    )
      return true;
    const st = lease.codexResumeStateByThread?.get(threadId);
    if (st) return st.inFlight > 0 || st.confirmed;
    return Boolean(lease.resumedCodexThreads?.has(threadId));
  }

  consumeCodexThreadResume(lease: State, threadId: string): void {
    const st = lease.codexResumeStateByThread?.get(threadId);
    if (st?.isForkedThread) {
      // P1-R13-01: Keep `isForkedThread` (and `forkedAwaitingNewTurn` until its own turn starts) so a forked
      // thread on the same proxy handle NEVER degrades into `isSubagent` after its first baseline sync!
      st.inFlight = 0;
      st.confirmed = false;
    } else {
      lease.codexResumeStateByThread?.delete(threadId);
    }
    lease.resumedCodexThreads?.delete(threadId);
  }

  /**
   * P0-R6-01 + P0-R7-02 + P0-R8-02 + P0-R11-01 + P1-R12-01:
   * Idempotently records ONLY explicitly terminal historical turn IDs from a `thread/resume` or `thread/fork` response.
   */
  recordTerminalHistoricalCodexTurns(lease: State, rObj: Record<string, unknown>): void {
    const threadObj =
      rObj.thread && typeof rObj.thread === "object"
        ? (rObj.thread as Record<string, unknown>)
        : null;
    const histTurns = Array.isArray(threadObj?.turns)
      ? threadObj.turns
      : Array.isArray(rObj.turns)
        ? rObj.turns
        : null;
    if (!histTurns || histTurns.length === 0) return;
    const deferHistory = this.hasAwaitingCodexRpcConfirm(lease);
    for (const ht of histTurns) {
      if (!ht || typeof ht !== "object") continue;
      const hObj = ht as Record<string, unknown>;
      const hid = hObj.id;
      const hStatus = typeof hObj.status === "string" ? hObj.status.trim().toLowerCase() : "";
      if (
        typeof hid === "string" &&
        hid &&
        TERMINAL_CODEX_TURN_STATUSES.has(hStatus) &&
        hid !== lease.activeTurn?.nativeTurnId &&
        hid !== lease.pendingCodexTurn?.nativeTurnId &&
        !lease.recentCompletedCodexTurns?.some((r) => r.nativeTurnId === hid)
      ) {
        if (deferHistory) {
          this.recordDeferredHistoricalCodexTurnId(lease, hid);
        } else {
          this.addHistoricalCodexTurnId(lease, hid);
        }
      }
    }
  }

  /**
   * P0-R11-01 + P1-R12-01 + P1-R14-01: Idempotently registers a forked thread's independent identity & terminal history.
   * Invoked synchronously from `CodexProxySession.forwardRequest(..., { onResultSync })` before Promise resolution.
   */
  registerForkedCodexThread(lease: State, result: unknown): void {
    const rObj = result && typeof result === "object" ? (result as Record<string, unknown>) : null;
    if (!rObj) return;
    const forkThreadObj =
      rObj.thread && typeof rObj.thread === "object"
        ? (rObj.thread as Record<string, unknown>)
        : null;
    const forkedThreadId =
      typeof forkThreadObj?.id === "string" && forkThreadObj.id
        ? forkThreadObj.id
        : typeof rObj.threadId === "string" && rObj.threadId
          ? rObj.threadId
          : "";
    if (forkedThreadId && !this.isCodexSubagentThreadMetadata(forkThreadObj)) {
      this.confirmCodexThreadResume(lease, forkedThreadId, {
        isForkedThread: true,
        awaitingNewTurn: true,
      });
    }
    this.recordTerminalHistoricalCodexTurns(lease, rObj);
  }

  /**
   * P1-R14-01: Idempotently registers a `thread/resume` response synchronously before Promise resolution.
   * Independent threads (ordinary or saved forked threads) get `isForkedThread = true` (and `awaitingNewTurn = true`
   * when this lease has no tracked active/pending/completed turn for that thread yet), while genuine subagents
   * (`source.subAgent != null` or `parentThreadId`) are NOT marked as independent so subagent billing stays intact.
   */
  registerResumedCodexThread(lease: State, result: unknown, fallbackThreadId?: string): void {
    const rObj = result && typeof result === "object" ? (result as Record<string, unknown>) : null;
    const threadObj =
      rObj?.thread && typeof rObj.thread === "object"
        ? (rObj.thread as Record<string, unknown>)
        : null;
    const resumedThreadId =
      typeof threadObj?.id === "string" && threadObj.id
        ? threadObj.id
        : typeof rObj?.threadId === "string" && rObj.threadId
          ? rObj.threadId
          : fallbackThreadId || "";
    if (resumedThreadId) {
      if (this.isCodexSubagentThreadMetadata(threadObj)) {
        // Genuine subagent thread explicitly resumed: roll back cold-resume marker & keep subagent attribution intact!
        this.children(lease).declareThread(lease, resumedThreadId, threadObj!);
        this.replayReadyChildren(lease);
        this.rollbackCodexThreadResume(lease, resumedThreadId);
        if (fallbackThreadId && fallbackThreadId !== resumedThreadId) {
          this.rollbackCodexThreadResume(lease, fallbackThreadId);
        }
      } else {
        const hasOwnTrackedTurn = Boolean(
          (lease.activeTurn &&
            !lease.activeTurn.flushed &&
            lease.activeTurn.primaryThreadId === resumedThreadId) ||
          (lease.pendingCodexTurn &&
            !lease.pendingCodexTurn.flushed &&
            lease.pendingCodexTurn.primaryThreadId === resumedThreadId) ||
          lease.recentCompletedCodexTurns?.some((r) => r.threadId === resumedThreadId),
        );
        this.confirmCodexThreadResume(lease, resumedThreadId, {
          isForkedThread: true,
          awaitingNewTurn: !hasOwnTrackedTurn,
        });
        if (fallbackThreadId && fallbackThreadId !== resumedThreadId) {
          this.rollbackCodexThreadResume(lease, fallbackThreadId);
        }
      }
    }
    if (rObj) {
      this.recordTerminalHistoricalCodexTurns(lease, rObj);
    }
  }

  /**
   * P1-R14-01: Synchronously marks a brand-new independent thread created via `thread/start` as non-subagent
   * (without enabling cold-resume or `awaitingNewTurn`) so multiple independent threads on one proxy never collide.
   */
  registerStartedCodexThread(lease: State, result: unknown): void {
    const rObj = result && typeof result === "object" ? (result as Record<string, unknown>) : null;
    if (!rObj) return;
    const threadObj =
      rObj.thread && typeof rObj.thread === "object"
        ? (rObj.thread as Record<string, unknown>)
        : null;
    const startedThreadId =
      typeof threadObj?.id === "string" && threadObj.id
        ? threadObj.id
        : typeof rObj.threadId === "string" && rObj.threadId
          ? rObj.threadId
          : "";
    if (!startedThreadId) return;
    if (this.isCodexSubagentThreadMetadata(threadObj)) {
      this.children(lease).declareThread(lease, startedThreadId, threadObj!);
      this.replayReadyChildren(lease);
      return;
    }
    if (!lease.codexResumeStateByThread) lease.codexResumeStateByThread = new Map();
    const prev = lease.codexResumeStateByThread.get(startedThreadId);
    if (prev) {
      prev.isForkedThread = true;
      delete prev.forkedAwaitingNewTurn;
    } else {
      this.ensureCodexResumeStateCapacity(lease, startedThreadId);
      lease.codexResumeStateByThread.set(startedThreadId, {
        inFlight: 0,
        confirmed: false,
        isForkedThread: true,
      });
    }
  }

  initCodexTurnCumulativeBounds(lease: State, turn: ActiveTurnTracker): void {
    if (lease.engine !== "codex") return;
    const tid = turn.primaryThreadId || lease.codexProxy?.primaryProviderThreadId;
    const isColdUnconfirmed = Boolean(
      tid &&
      this.isCodexThreadColdResumed(lease, tid) &&
      !this.hasKnownCodexThreadBaseline(lease, tid),
    );
    if (!turn.codexStartCumulative) {
      const snap = this.readCurrentCodexThreadBaseline(lease, tid);
      turn.codexStartCumulative = { ...snap };
      turn.codexEndCumulative = { ...snap };
      if (isColdUnconfirmed) {
        turn.codexBoundsUnconfirmed = true;
        turn.codexStartProvisional = true;
      }
    } else if (
      isColdUnconfirmed &&
      turn.codexEndCumulative &&
      turn.codexEndCumulative.total === 0
    ) {
      turn.codexBoundsUnconfirmed = true;
      turn.codexStartProvisional = true;
    }
  }

  isSettledCodexTurnId(lease: State, turnId: string | undefined): boolean {
    if (!turnId) return false;
    if (lease.settledCodexTurnIds?.has(turnId)) return true;
    return Boolean(lease.recentCompletedCodexTurns?.some((t) => t.nativeTurnId === turnId));
  }

  extractCodexTurnStartInfo(params: unknown): { prompt: string; model: string; threadId: string } {
    if (!params || typeof params !== "object") return { prompt: "", model: "", threadId: "" };
    const p = params as Record<string, unknown>;
    const model = typeof p.model === "string" ? p.model : "";
    const threadId = typeof p.threadId === "string" ? p.threadId : "";
    const parts: string[] = [];
    if (typeof p.input === "string") {
      parts.push(p.input);
    } else if (Array.isArray(p.input)) {
      for (const item of p.input) {
        if (typeof item === "string") parts.push(item);
        else if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>;
          if (typeof obj.text === "string") parts.push(obj.text);
          else if (obj.type === "image" || obj.type === "localImage") parts.push("[image]");
        }
      }
    }
    return { prompt: parts.join("\n").trim(), model, threadId };
  }

  addHistoricalCodexTurnId(lease: State, turnId: string | undefined): void {
    if (!turnId) return;
    if (
      turnId === lease.activeTurn?.nativeTurnId ||
      turnId === lease.pendingCodexTurn?.nativeTurnId ||
      lease.recentCompletedCodexTurns?.some((r) => r.nativeTurnId === turnId)
    ) {
      return;
    }
    if (!lease.historicalCodexTurnIds) lease.historicalCodexTurnIds = new Set();
    if (lease.historicalCodexTurnIds.has(turnId)) return;
    if (lease.historicalCodexTurnIds.size >= 512) {
      const oldest = lease.historicalCodexTurnIds.values().next().value;
      if (oldest !== undefined) lease.historicalCodexTurnIds.delete(oldest);
    }
    lease.historicalCodexTurnIds.add(turnId);
  }

  /**
   * P0-R8-01 + P0-R8-02 + P0-R9-02: Commits deferred `thread/resume` terminal IDs (excluding `confirmedTurnId`)
   * and records ALL discarded unclaimed buffered turn IDs that observed any substantive event (`started`,
   * `completed`, usage, or item text) into `historicalCodexTurnIds` so late fragments of competing turn H
   * can never re-spawn passive billing turns after A confirms or is rejected!
   */
  commitDeferredAndDiscardedHistoricalTurns(
    lease: State,
    confirmedTurnId: string | undefined,
    discardedSlots: ReadonlyArray<BufferedCodexTurnSlot>,
    _rejected: boolean,
  ): void {
    if (lease.deferredHistoricalCodexTurnIds) {
      for (const hid of lease.deferredHistoricalCodexTurnIds) {
        if (hid !== confirmedTurnId) {
          this.addHistoricalCodexTurnId(lease, hid);
        }
      }
      delete lease.deferredHistoricalCodexTurnIds;
    }
    for (const slot of discardedSlots) {
      if (!slot.turnId || slot.turnId === confirmedTurnId) continue;
      const observedSubstantive =
        slot.startedParams !== undefined ||
        slot.completedParams !== undefined ||
        slot.hasTotal ||
        slot.hasPreTotalLastOnly ||
        slot.hasPostTotalLastOnly ||
        slot.contextWindowFillTotal !== undefined ||
        slot.hasActualWorkEvidence ||
        slot.itemTexts.size > 0;
      if (observedSubstantive) {
        this.addHistoricalCodexTurnId(lease, slot.turnId);
      }
    }
  }

  private alreadyClaimed(lease: State, turn: ActiveTurnTracker, id: string): boolean {
    return (
      (lease.activeTurn !== turn && lease.activeTurn?.nativeTurnId === id) ||
      this.isSettledCodexTurnId(lease, id)
    );
  }

  resolveStart(
    lease: State,
    turn: ActiveTurnTracker,
    outcome: NonNullable<ActiveTurnTracker["codexSubmission"]>,
    nativeId?: string,
  ): void {
    if (turn.flushed || (lease.activeTurn !== turn && lease.pendingCodexTurn !== turn)) return;
    if (outcome === "preparing" || outcome === "submitting") {
      if (turn.codexSubmission === "preparing") turn.codexSubmission = outcome;
      return;
    }
    if (outcome === "not_submitted") {
      // A failure delivering a confirmed result cannot revoke its billing owner.
      if (turn.codexSubmission === "confirmed") return;
      turn.codexSubmission = outcome;
      turn.codexStartRecovery?.stop();
      delete turn.codexStartRecovery;
      if (lease.pendingCodexTurn === turn) delete lease.pendingCodexTurn;
      if (lease.activeTurn === turn) delete lease.activeTurn;
      if (turn.billableTurnId) this.host.adminStore.cancelBillableTurn(turn.billableTurnId);
      if (!this.hasUnconfirmedCodexTurn(lease)) {
        const discarded = [...(lease.unattributedCodexTurnBuffer?.values() ?? [])];
        delete lease.unattributedCodexTurnBuffer;
        this.commitDeferredAndDiscardedHistoricalTurns(lease, undefined, discarded, true);
      }
      return;
    }
    if (outcome === "unconfirmed" && !nativeId) {
      turn.codexSubmission = outcome;
      // Recovery probes deliberately ignore retired IDs. An actual reply
      // for this RPC is decisive evidence that the new claim must be revoked.
      lease.codexProxy?.rejectDuplicateLateStart?.((id) => {
        if (turn.nativeTurnId || !this.alreadyClaimed(lease, turn, id)) return false;
        this.resolveStart(lease, turn, "not_submitted");
        return true;
      });
      const candidates = [...(lease.unattributedCodexTurnBuffer?.values() ?? [])].filter(
        (slot) =>
          (!slot.threadId || !turn.primaryThreadId || slot.threadId === turn.primaryThreadId) &&
          (!slot.turnId ||
            (!this.alreadyClaimed(lease, turn, slot.turnId) &&
              !lease.historicalCodexTurnIds?.has(slot.turnId) &&
              !lease.deferredHistoricalCodexTurnIds?.has(slot.turnId))) &&
          (slot.startedParams ||
            slot.hasActualWorkEvidence ||
            slot.hasTotal ||
            slot.hasPreTotalLastOnly ||
            slot.hasPostTotalLastOnly ||
            slot.itemTexts.size),
      );
      const started = candidates.filter((slot) => slot.startedParams);
      const unique =
        started.length === 1 ? started[0] : candidates.length === 1 ? candidates[0] : undefined;
      if (!unique) return; // Leave the gate and the evidence available for a later identifying notification.
      nativeId = unique.turnId;
      turn.codexHasActualWorkEvidence = Boolean(
        unique.hasActualWorkEvidence || unique.itemTexts.size,
      );
    }
    if (nativeId && this.alreadyClaimed(lease, turn, nativeId)) {
      this.resolveStart(lease, turn, "not_submitted");
      if (outcome === "confirmed") {
        throw codexRpcFailure(
          { code: -32009, message: "TURN_ID_CONFLICT: Codex returned an already claimed turn ID" },
          "submitted",
        );
      }
      return;
    }
    turn.codexSubmission = outcome;
    if (nativeId) lease.historicalCodexTurnIds?.delete(nativeId);
    if (turn.primaryThreadId)
      this.clearForkedCodexThreadAwaitingNewTurn(lease, turn.primaryThreadId);
    if (lease.pendingCodexTurn === turn) {
      delete lease.pendingCodexTurn;
      if (lease.activeTurn && !lease.activeTurn.flushed) {
        lease.activeTurn.endReason = "superseded";
        this.host.flushLeaseTurn(lease, "interrupted");
      }
      lease.activeTurn = turn;
    }
    if (nativeId !== undefined) turn.nativeTurnId ??= nativeId;
    this.initCodexTurnCumulativeBounds(lease, turn);
    this.replayReadyChildren(lease);
    this.replayBufferedCodexTurn(lease, turn.nativeTurnId, turn.primaryThreadId);
  }

  recoverInterruptedStart(lease: State): void {
    for (const turn of [lease.activeTurn, lease.pendingCodexTurn]) {
      if (turn?.codexSubmission === "preparing") {
        this.resolveStart(lease, turn, "not_submitted");
      } else if (
        turn?.codexSubmission === "submitting" ||
        (turn?.codexSubmission === "unconfirmed" && !turn.nativeTurnId)
      ) {
        this.resolveStart(lease, turn, "unconfirmed");
      }
    }
  }

  hasAwaitingCodexRpcConfirm(lease: State): boolean {
    return awaitingStart(lease.activeTurn) || awaitingStart(lease.pendingCodexTurn);
  }

  hasUnconfirmedCodexTurn(lease: State): boolean {
    const activeUnconfirmed = Boolean(
      lease.activeTurn &&
      !lease.activeTurn.flushed &&
      (awaitingStart(lease.activeTurn) || !lease.activeTurn.nativeTurnId),
    );
    const pendingUnconfirmed = Boolean(
      lease.pendingCodexTurn &&
      !lease.pendingCodexTurn.flushed &&
      (awaitingStart(lease.pendingCodexTurn) || !lease.pendingCodexTurn.nativeTurnId),
    );
    return activeUnconfirmed || pendingUnconfirmed;
  }

  /**
   * P0-R11-02: Detects synthetic Codex `ContextWindowExceeded` window-fill `TokenCount` notifications
   * (`fill_to_context_window`: `modelContextWindow > 0`, `total.totalTokens === modelContextWindow`,
   * and all real token breakdowns on both `total` and `last` are zero).
   */
  isCodexContextWindowFillTokenUsage(tu: Record<string, unknown>): number | null {
    const modelCtxWin = readNum(tu, "modelContextWindow", "model_context_window");
    if (modelCtxWin <= 0) return null;
    const total = (tu.total ?? tu.total_token_usage) as Record<string, unknown> | undefined;
    if (!total || typeof total !== "object") return null;
    const totalTokens = readNum(total, "totalTokens", "total_tokens");
    if (totalTokens !== modelCtxWin) return null;
    const hasRealBreakdown = (obj: Record<string, unknown> | undefined): boolean => {
      if (!obj || typeof obj !== "object") return false;
      return (
        readNum(obj, "inputTokens", "input_tokens") > 0 ||
        readNum(obj, "outputTokens", "output_tokens") > 0 ||
        readNum(obj, "cachedInputTokens", "cached_input_tokens", "cachedTokens") > 0 ||
        readNum(obj, "reasoningOutputTokens", "reasoning_output_tokens") > 0 ||
        readNum(obj, "cacheWriteInputTokens", "cache_write_input_tokens") > 0
      );
    };
    const last = (tu.last ?? tu.last_token_usage) as Record<string, unknown> | undefined;
    if (hasRealBreakdown(total) || hasRealBreakdown(last)) return null;
    return modelCtxWin;
  }

  /**
   * P1-R11-01: Identifies Codex upstream usage/spend-limit error payloads (`usageLimitExceeded`,
   * `gatewaySpendLimitExceeded`, etc.) without false-matching unrelated errors like `internalServerError`.
   */
  isCodexUsageLimitError(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const obj = err as Record<string, unknown>;
    const normalize = (s: string): string =>
      s
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "");
    const isLimitTag = (s: string): boolean => {
      const n = normalize(s);
      return (
        n === "usagelimitexceeded" ||
        n === "usagelimitreached" ||
        n === "gatewayspendlimitexceeded" ||
        n === "spendlimitexceeded"
      );
    };
    const info = obj.codexErrorInfo ?? obj.codex_error_info;
    if (typeof info === "string") {
      return isLimitTag(info);
    }
    if (info && typeof info === "object") {
      const infoObj = info as Record<string, unknown>;
      for (const field of ["type", "code", "kind", "error"]) {
        if (typeof infoObj[field] === "string" && isLimitTag(infoObj[field] as string)) {
          return true;
        }
      }
      for (const k of Object.keys(infoObj)) {
        if (isLimitTag(k)) return true;
      }
      return false;
    }
    for (const field of ["type", "code"]) {
      if (typeof obj[field] === "string") {
        return isLimitTag(obj[field] as string);
      }
    }
    if (typeof obj.message === "string") {
      return /\b(?:usage[ _-]?limit|spend[ _-]?limit|gateway[ _-]?spend)\b/i.test(obj.message);
    }
    return false;
  }

  recordDeferredHistoricalCodexTurnId(lease: State, turnId: string | undefined): void {
    if (!turnId) return;
    if (
      turnId === lease.activeTurn?.nativeTurnId ||
      turnId === lease.pendingCodexTurn?.nativeTurnId ||
      lease.recentCompletedCodexTurns?.some((r) => r.nativeTurnId === turnId)
    ) {
      return;
    }
    if (!lease.deferredHistoricalCodexTurnIds) lease.deferredHistoricalCodexTurnIds = new Set();
    if (lease.deferredHistoricalCodexTurnIds.has(turnId)) return;
    if (lease.deferredHistoricalCodexTurnIds.size >= 512) {
      const oldest = lease.deferredHistoricalCodexTurnIds.values().next().value;
      if (oldest !== undefined) lease.deferredHistoricalCodexTurnIds.delete(oldest);
    }
    lease.deferredHistoricalCodexTurnIds.add(turnId);
  }

  /**
   * P1-R8-02 + P1-R9-01 + P1-R9-02 + P0-R10-03 + P1-R10-01: Resolves or admits a per-(threadId, turnId) buffer slot:
   * - Normalizes missing `threadId` from the unique primary thread BEFORE keying (prevents `nt::A` vs `::A` split!).
   * - When full (64 slots), compares incoming candidate priority against existing slots; for brand-new `turn/started`
   *   signals, allows rolling admission by evicting completed/oldest historical slots while sparing active Tier-1 slots.
   * - Records EVERY rejected or evicted substantive `turnId` into `deferredHistoricalCodexTurnIds` for post-RPC dedup!
   */
  getOrCreateCodexTurnBufferSlot(
    lease: State,
    threadId: string | undefined,
    turnId: string | undefined,
    incomingTier: number,
    incomingCumTotal: number,
    isNewStartSignal: boolean,
  ): BufferedCodexTurnSlot | null {
    if (!lease.unattributedCodexTurnBuffer) {
      lease.unattributedCodexTurnBuffer = new Map();
    }
    const buf = lease.unattributedCodexTurnBuffer;
    // P1-R9-01: Normalize missing `threadId` onto the uniquely known primary thread BEFORE creating/looking up slot key!
    const primaryTid =
      lease.activeTurn?.primaryThreadId ||
      lease.codexProxy?.primaryProviderThreadId ||
      lease.runner?.providerThreadId;
    const normThreadId = threadId ?? (turnId !== undefined ? primaryTid : undefined);
    const key = `${normThreadId ?? ""}::${turnId ?? ""}`;
    const existing = buf.get(key);
    if (existing) return existing;

    // P1-R9-01: If a slot for the same explicit `turnId` already exists without `threadId` (or with `threadId`), merge into it!
    if (turnId !== undefined) {
      if (normThreadId) {
        const orphanKey = `::${turnId}`;
        const orphan = buf.get(orphanKey);
        if (orphan) {
          buf.delete(orphanKey);
          orphan.threadId = normThreadId;
          buf.set(key, orphan);
          return orphan;
        }
      } else {
        for (const s of buf.values()) {
          if (s.turnId === turnId) return s;
        }
      }
    }

    // P1-R8-02 + P1-R9-02 + P0-R10-03 + P1-R10-01: Priority admission & eviction when 64-slot buffer is full!
    if (buf.size >= 64) {
      let victimKey: string | undefined;
      let victimTier = Number.POSITIVE_INFINITY;
      let victimCumTotal = Number.POSITIVE_INFINITY;
      // Track rolling-admission victims for brand-new `turn/started` signals (completed-only -> Tier 2 -> oldest Tier 1)
      let completedOnlyKey: string | undefined;
      let completedOnlyCum = Number.POSITIVE_INFINITY;
      let tier2Key: string | undefined;
      let tier2Cum = Number.POSITIVE_INFINITY;
      let oldestStartedOnlyKey: string | undefined;

      for (const [k, s] of buf.entries()) {
        const hasStart = s.startedParams !== undefined;
        const hasComp = s.completedParams !== undefined;
        const tier = hasStart && hasComp ? 2 : hasStart || hasComp ? 1 : 0;
        const cumTot = s.hasTotal ? s.maxTotal.total : 0;
        if (tier < victimTier || (tier === victimTier && cumTot < victimCumTotal)) {
          victimTier = tier;
          victimCumTotal = cumTot;
          victimKey = k;
        }
        if (!hasStart && hasComp && cumTot < completedOnlyCum) {
          completedOnlyCum = cumTot;
          completedOnlyKey = k;
        }
        if (tier === 2 && cumTot < tier2Cum) {
          tier2Cum = cumTot;
          tier2Key = k;
        }
        if (hasStart && !hasComp && oldestStartedOnlyKey === undefined) {
          oldestStartedOnlyKey = k;
        }
      }

      let chosenVictimKey: string | undefined;
      const normalAdmit =
        incomingTier > victimTier ||
        (incomingTier === victimTier && incomingCumTotal > victimCumTotal);
      if (normalAdmit) {
        chosenVictimKey = victimKey;
      } else if (isNewStartSignal) {
        // P1-R10-01: Preserve rolling capacity for a brand-new `turn/started` when buffer is saturated by historical slots!
        // Evict completed-only Tier-1 first, then completed Tier-2 (sparing active Tier-1 A in P1-R9-02!), else oldest started-only!
        chosenVictimKey = completedOnlyKey ?? tier2Key ?? oldestStartedOnlyKey;
      }

      if (chosenVictimKey === undefined) {
        // P0-R10-03: Even when rejecting a low-priority candidate, preserve its `turnId` in deferred history so late replays cannot bill!
        if (turnId !== undefined) {
          this.recordDeferredHistoricalCodexTurnId(lease, turnId);
        }
        return null;
      }
      const evicted = buf.get(chosenVictimKey);
      buf.delete(chosenVictimKey);
      // P0-R10-03: Preserve EVERY evicted substantive slot's `turnId` (not only completed ones!) in deferred history!
      if (evicted?.turnId) {
        this.recordDeferredHistoricalCodexTurnId(lease, evicted.turnId);
      }
    }
    const created: BufferedCodexTurnSlot = {
      ...(normThreadId !== undefined ? { threadId: normThreadId } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
      hasPreTotalLastOnly: false,
      preTotalLastOnly: { input: 0, output: 0, cached: 0, total: 0 },
      hasTotal: false,
      maxTotal: { input: 0, output: 0, cached: 0, total: 0 },
      hasTotalWithLast: false,
      minStartFromLast: { input: 0, output: 0, cached: 0, total: 0 },
      hasTotalOnlyAnchor: false,
      minTotalOnlyAnchor: { input: 0, output: 0, cached: 0, total: 0 },
      hasPostTotalLastOnly: false,
      postTotalLastOnly: { input: 0, output: 0, cached: 0, total: 0 },
      hasActualWorkEvidence: false,
      usageFrameCount: 0,
      usageLimitErrorSeen: false,
      contextSeq: 0,
      itemTexts: new Map(),
      itemTextLen: 0,
      plainSegmentSeq: 0,
      itemTruncatedIds: new Set(),
      itemCountOverflow: false,
      authoritativeItemIds: new Set(),
    };
    buf.set(key, created);
    return created;
  }

  /**
   * P0-R6-01 .. P2-R10-01: Buffers an unattributed primary-thread Codex notification keyed by `(normThreadId, turnId)`.
   */
  bufferUnattributedCodexEvent(
    lease: State,
    threadId: string | undefined,
    turnId: string | undefined,
    method: string,
    params: Record<string, unknown>,
  ): void {
    let incomingTier = 0;
    let incomingCumTotal = 0;
    const isNewStartSignal = method === "turn/started";
    if (method === "turn/started" || method === "turn/completed") {
      incomingTier = 1;
    } else if (method === "thread/tokenUsage/updated") {
      const tu0 = (params.tokenUsage ?? params.token_usage ?? params) as Record<string, unknown>;
      if (this.isCodexContextWindowFillTokenUsage(tu0) === null) {
        const tot0 = (tu0.total ?? tu0.total_token_usage) as Record<string, unknown> | undefined;
        if (tot0) {
          const cIn = readNum(tot0, "inputTokens", "input_tokens");
          const cOut = readNum(tot0, "outputTokens", "output_tokens");
          incomingCumTotal = Math.max(cIn + cOut, readNum(tot0, "totalTokens", "total_tokens"));
        }
      }
    }
    const slot = this.getOrCreateCodexTurnBufferSlot(
      lease,
      threadId,
      turnId,
      incomingTier,
      incomingCumTotal,
      isNewStartSignal,
    );
    if (!slot) return;
    if (
      (method === "item/agentMessage/delta" || method === "item/outputText/delta") &&
      threadId &&
      turnId &&
      typeof params.delta === "string" &&
      params.delta &&
      typeof params.itemId === "string"
    ) {
      const steps = (slot.codexSteps ??= new CodexStepTracker());
      steps.delta(
        threadId,
        turnId,
        params.itemId,
        "main",
        lease.pendingCodexTurn?.model || lease.activeTurn?.model || "",
        Date.now(),
      );
    }
    if (method === "turn/started") {
      if (!slot.startedParams) slot.startedParams = params;
      return;
    }
    if (method === "turn/completed") {
      slot.completedParams = params;
      return;
    }
    if (method === "error") {
      if (this.isCodexUsageLimitError(params.error ?? params)) {
        slot.usageLimitErrorSeen = true;
      }
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      const tu = (params.tokenUsage ?? params.token_usage ?? params) as Record<string, unknown>;
      // P0-R11-02: Preserve synthetic `fill_to_context_window` separately from real token usage accumulation!
      const fillWin = this.isCodexContextWindowFillTokenUsage(tu);
      if (fillWin !== null) {
        if (!slot.tokenTemplateParams) slot.tokenTemplateParams = params;
        slot.contextWindowFillTotal = Math.max(slot.contextWindowFillTotal ?? 0, fillWin);
        return;
      }
      slot.usageFrameCount += 1;
      slot.tokenTemplateParams = params;
      const total = (tu.total ?? tu.total_token_usage) as Record<string, unknown> | undefined;
      const last = (tu.last ?? tu.last_token_usage) as Record<string, unknown> | undefined;
      if (last)
        (slot.codexPricingCalls ??= new CodexCallEvidence()).observe(threadId || "", last, total);
      if (slot.codexSteps && threadId && turnId) {
        const before = slot.hasTotal
          ? slot.maxTotal.output + slot.postTotalLastOnly.output
          : this.readCurrentCodexThreadBaseline(lease, threadId).output +
            slot.preTotalLastOnly.output;
        const increment = total
          ? readNum(total, "outputTokens", "output_tokens") - before
          : readNum(last, "outputTokens", "output_tokens");
        attributeStep(slot.codexSteps, threadId, turnId, increment, last, total);
      }
      if (total) {
        const curIn = readNum(total, "inputTokens", "input_tokens");
        const curOut = readNum(total, "outputTokens", "output_tokens");
        const curCached = readNum(
          total,
          "cachedInputTokens",
          "cached_input_tokens",
          "cachedTokens",
        );
        const curTot = Math.max(curIn + curOut, readNum(total, "totalTokens", "total_tokens"));
        if (!slot.hasTotal) {
          slot.hasTotal = true;
          slot.maxTotal = { input: curIn, output: curOut, cached: curCached, total: curTot };
        } else {
          const prevMaxIn = slot.maxTotal.input;
          const prevMaxOut = slot.maxTotal.output;
          const prevMaxCached = slot.maxTotal.cached;
          const prevMaxTot = slot.maxTotal.total;
          slot.maxTotal.input = Math.max(prevMaxIn, curIn);
          slot.maxTotal.output = Math.max(prevMaxOut, curOut);
          slot.maxTotal.cached = Math.max(prevMaxCached, curCached);
          slot.maxTotal.total = Math.max(
            prevMaxTot,
            curTot,
            slot.maxTotal.input + slot.maxTotal.output,
          );
          // P0-R8-03: Any growth in cumulative high-water absorbs corresponding pending `postTotalLastOnly` deltas!
          if (slot.hasPostTotalLastOnly && slot.maxTotal.total > prevMaxTot) {
            const gIn = Math.max(0, slot.maxTotal.input - prevMaxIn);
            const gOut = Math.max(0, slot.maxTotal.output - prevMaxOut);
            const gCached = Math.max(0, slot.maxTotal.cached - prevMaxCached);
            const gTot = Math.max(0, slot.maxTotal.total - prevMaxTot);
            slot.postTotalLastOnly.input = Math.max(0, slot.postTotalLastOnly.input - gIn);
            slot.postTotalLastOnly.output = Math.max(0, slot.postTotalLastOnly.output - gOut);
            slot.postTotalLastOnly.cached = Math.max(0, slot.postTotalLastOnly.cached - gCached);
            slot.postTotalLastOnly.total = Math.max(
              slot.postTotalLastOnly.input + slot.postTotalLastOnly.output,
              Math.max(0, slot.postTotalLastOnly.total - gTot),
            );
            if (
              slot.postTotalLastOnly.input === 0 &&
              slot.postTotalLastOnly.output === 0 &&
              slot.postTotalLastOnly.cached === 0 &&
              slot.postTotalLastOnly.total === 0
            ) {
              slot.hasPostTotalLastOnly = false;
            }
          }
        }
        if (last) {
          const lIn = readNum(last, "inputTokens", "input_tokens");
          const lOut = readNum(last, "outputTokens", "output_tokens");
          const lCached = readNum(last, "cachedInputTokens", "cached_input_tokens", "cachedTokens");
          const lTot = Math.max(lIn + lOut, readNum(last, "totalTokens", "total_tokens"));
          const startIn = Math.max(0, curIn - lIn);
          const startOut = Math.max(0, curOut - lOut);
          const startCached = Math.max(0, curCached - lCached);
          const startTot = Math.max(0, curTot - lTot);
          if (!slot.hasTotalWithLast) {
            slot.hasTotalWithLast = true;
            slot.minStartFromLast = {
              input: startIn,
              output: startOut,
              cached: startCached,
              total: startTot,
            };
          } else {
            slot.minStartFromLast.input = Math.min(slot.minStartFromLast.input, startIn);
            slot.minStartFromLast.output = Math.min(slot.minStartFromLast.output, startOut);
            slot.minStartFromLast.cached = Math.min(slot.minStartFromLast.cached, startCached);
            slot.minStartFromLast.total = Math.min(slot.minStartFromLast.total, startTot);
          }
          // P1-R8-03 + P1-R9-03 + P1-R10-02: Record real single-frame `contextTokens` at its absolute cumulative coordinate!
          if (
            lIn > 0 &&
            (slot.absContextHighWaterTotal === undefined || curTot >= slot.absContextHighWaterTotal)
          ) {
            slot.absContextHighWaterTotal = curTot;
            slot.absContextTokens = lIn;
            slot.absContextSeq = ++slot.contextSeq;
          }
        } else {
          // P0-R9-03: Track earliest total-only anchor so cold-resume `U0 -> U` / `U0 -> T -> F` never loses the initial anchor!
          if (!slot.hasTotalOnlyAnchor) {
            slot.hasTotalOnlyAnchor = true;
            slot.minTotalOnlyAnchor = {
              input: curIn,
              output: curOut,
              cached: curCached,
              total: curTot,
            };
          } else {
            slot.minTotalOnlyAnchor.input = Math.min(slot.minTotalOnlyAnchor.input, curIn);
            slot.minTotalOnlyAnchor.output = Math.min(slot.minTotalOnlyAnchor.output, curOut);
            slot.minTotalOnlyAnchor.cached = Math.min(slot.minTotalOnlyAnchor.cached, curCached);
            slot.minTotalOnlyAnchor.total = Math.min(slot.minTotalOnlyAnchor.total, curTot);
          }
        }
      } else if (last) {
        const lIn = readNum(last, "inputTokens", "input_tokens");
        const lOut = readNum(last, "outputTokens", "output_tokens");
        const lCached = readNum(last, "cachedInputTokens", "cached_input_tokens", "cachedTokens");
        const lTot = Math.max(lIn + lOut, readNum(last, "totalTokens", "total_tokens"));
        if (!slot.hasTotal) {
          slot.hasPreTotalLastOnly = true;
          slot.preTotalLastOnly.input += lIn;
          slot.preTotalLastOnly.output += lOut;
          slot.preTotalLastOnly.cached += lCached;
          slot.preTotalLastOnly.total += lTot;
          // P1-R9-03 + P1-R10-02: Preserve single-frame `lIn` at relative progress coordinate with arrival seq!
          if (lIn > 0) {
            slot.preTotalContextTokens = lIn;
            slot.preTotalContextRelTotal = slot.preTotalLastOnly.total;
            slot.preTotalContextSeq = ++slot.contextSeq;
          }
        } else {
          slot.hasPostTotalLastOnly = true;
          slot.postTotalLastOnly.input += lIn;
          slot.postTotalLastOnly.output += lOut;
          slot.postTotalLastOnly.cached += lCached;
          slot.postTotalLastOnly.total += lTot;
          const effTot = slot.maxTotal.total + slot.postTotalLastOnly.total;
          if (
            lIn > 0 &&
            (slot.absContextHighWaterTotal === undefined || effTot >= slot.absContextHighWaterTotal)
          ) {
            slot.absContextHighWaterTotal = effTot;
            slot.absContextTokens = lIn;
            slot.absContextSeq = ++slot.contextSeq;
          }
        }
      }
      return;
    }
    // P2-R8-01 + P2-R9-01 + P2-R9-02 + P2-R10-01 + P1-R11-01: Merge text deltas by `itemId`, preserve authoritative completion identity even when budget is 0, and record non-user work evidence!
    if (isCodexWorkItem(method, params)) slot.hasActualWorkEvidence = true;
    if (method === "item/agentMessage/delta" || method === "item/outputText/delta") {
      const chunk = typeof params.delta === "string" ? params.delta : "";
      if (!chunk) return;
      const itemId = typeof params.itemId === "string" && params.itemId ? params.itemId : undefined;
      if (itemId && slot.authoritativeItemIds.has(itemId)) return;
      let key: string;
      if (itemId) {
        key = itemId;
      } else if (slot.lastItemKey && slot.lastItemKey.startsWith("__plain_")) {
        key = slot.lastItemKey;
      } else {
        key = `__plain_${++slot.plainSegmentSeq}`;
      }
      if (slot.authoritativeItemIds.has(key)) return;
      const prev = slot.itemTexts.get(key);
      if (prev?.authoritative) return;
      if (prev === undefined && slot.itemTexts.size >= MAX_TURN_ITEMS) {
        slot.itemCountOverflow = true;
        return;
      }
      const remaining = MAX_TURN_RESPONSE_CHARS - slot.itemTextLen;
      if (remaining <= 0) {
        slot.itemTruncatedIds.add(key);
        return;
      }
      if (chunk.length > remaining) {
        slot.itemTruncatedIds.add(key);
      }
      const piece = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
      slot.itemTexts.set(key, { text: (prev?.text ?? "") + piece, authoritative: false });
      slot.itemTextLen += piece.length;
      slot.lastItemKey = key;
      return;
    }
    if (method === "item/completed") {
      const item =
        params.item && typeof params.item === "object"
          ? (params.item as Record<string, unknown>)
          : null;
      if (
        item &&
        (item.type === "agentMessage" || item.type === "assistantMessage") &&
        typeof item.text === "string" &&
        item.text
      ) {
        const key =
          typeof item.id === "string" && item.id ? item.id : `item_${slot.itemTexts.size + 1}`;
        // P2-R10-01: Always record authoritative completion identity BEFORE checking item/char budget!
        slot.authoritativeItemIds.add(key);
        const prev = slot.itemTexts.get(key);
        if (prev === undefined && slot.itemTexts.size >= MAX_TURN_ITEMS) {
          slot.itemCountOverflow = true;
          return;
        }
        const prevLen = prev?.text.length ?? 0;
        const usedExcludingThis = slot.itemTextLen - prevLen;
        const available = MAX_TURN_RESPONSE_CHARS - usedExcludingThis;
        if (available <= 0) {
          slot.itemTruncatedIds.add(key);
          return;
        }
        if (item.text.length > available) {
          slot.itemTruncatedIds.add(key);
        } else {
          // P2-R9-01: Authoritative full text fits -> clear prior delta truncation flag for this itemId!
          slot.itemTruncatedIds.delete(key);
        }
        const bounded = item.text.length > available ? item.text.slice(0, available) : item.text;
        slot.itemTexts.set(key, { text: bounded, authoritative: true });
        slot.itemTextLen = usedExcludingThis + bounded.length;
        slot.lastItemKey = key;
      }
    }
  }

  replayBufferedCodexTurn(
    lease: State,
    confirmedTurnId: string | undefined,
    threadId: string | undefined,
  ): void {
    const buf = lease.unattributedCodexTurnBuffer;
    const resolvedThreadId =
      threadId || lease.activeTurn?.primaryThreadId || lease.codexProxy?.primaryProviderThreadId;
    if (!buf || buf.size === 0) {
      if (!this.hasUnconfirmedCodexTurn(lease)) {
        this.commitDeferredAndDiscardedHistoricalTurns(lease, confirmedTurnId, [], false);
      }
      return;
    }

    // P1-R8-01: Determine whether an exact-turnId usage slot or competing turn exists BEFORE matching identity-less slots!
    let hasExactMatchedUsageSlot = false;
    let hasCompetingTurn = Boolean(
      (lease.historicalCodexTurnIds && lease.historicalCodexTurnIds.size > 0) ||
      (lease.deferredHistoricalCodexTurnIds &&
        [...lease.deferredHistoricalCodexTurnIds].some((id) => id !== confirmedTurnId)),
    );
    for (const slot of buf.values()) {
      const threadMatches =
        !resolvedThreadId || !slot.threadId || slot.threadId === resolvedThreadId;
      if (confirmedTurnId !== undefined && slot.turnId === confirmedTurnId && threadMatches) {
        if (
          slot.hasTotal ||
          slot.hasPreTotalLastOnly ||
          slot.hasPostTotalLastOnly ||
          slot.contextWindowFillTotal !== undefined
        ) {
          hasExactMatchedUsageSlot = true;
        }
      } else if (slot.turnId !== undefined && slot.turnId !== confirmedTurnId) {
        hasCompetingTurn = true;
      }
    }

    const matchedSlots: BufferedCodexTurnSlot[] = [];
    const discardedSlots: BufferedCodexTurnSlot[] = [];
    for (const [key, slot] of [...buf.entries()]) {
      const threadMatches =
        !resolvedThreadId || !slot.threadId || slot.threadId === resolvedThreadId;
      const isExactTurn = confirmedTurnId !== undefined && slot.turnId === confirmedTurnId;
      const isAllowedWildcard =
        slot.turnId === undefined &&
        (confirmedTurnId === undefined || (!hasExactMatchedUsageSlot && !hasCompetingTurn));
      if (threadMatches && (isExactTurn || isAllowedWildcard)) {
        matchedSlots.push(slot);
        buf.delete(key);
      }
    }
    // P0-R8-01 + P0-R8-02 + P0-R9-02: Drop unclaimed slots once no unconfirmed Codex turn remains,
    // committing deferred & ALL substantive discarded turn IDs into `historicalCodexTurnIds` BEFORE replaying!
    if (!this.hasUnconfirmedCodexTurn(lease)) {
      for (const rem of buf.values()) {
        discardedSlots.push(rem);
      }
      delete lease.unattributedCodexTurnBuffer;
      this.commitDeferredAndDiscardedHistoricalTurns(lease, confirmedTurnId, discardedSlots, false);
    } else if (buf.size === 0) {
      delete lease.unattributedCodexTurnBuffer;
    }

    for (const slot of matchedSlots) {
      // P1-R8-01: Backfill missing `threadId` from uniquely confirmed primary thread so baseline & cold-resume match!
      const patchThread = (obj: Record<string, unknown>): Record<string, unknown> =>
        !obj.threadId && resolvedThreadId ? { ...obj, threadId: resolvedThreadId } : obj;

      if (slot.startedParams) {
        this.observeCodexNotification(lease, "turn/started", patchThread(slot.startedParams));
      }
      if (slot.codexPricingCalls && lease.activeTurn) {
        const evidence = (lease.activeTurn.codexPricingCalls ??= new CodexCallEvidence());
        evidence.absorb(slot.codexPricingCalls, resolvedThreadId || "root");
      }
      const outputBeforeReplay = lease.activeTurn?.outputTokens ?? 0;
      if (slot.tokenTemplateParams) {
        const baseParams: Record<string, unknown> = patchThread({ ...slot.tokenTemplateParams });
        delete baseParams.token_usage;
        // Snapshot absolute baseline BEFORE synthetic token replay so relative preTotal coordinates unify cleanly!
        const baselineBeforeReplay = this.readCurrentCodexThreadBaseline(
          lease,
          resolvedThreadId,
        ).total;
        const synthOpts = { suppressContextUpdate: true };

        // P0-R8-03 + P0-R9-03: Replay ordered segments (with synthetic context suppressed):
        //   1) preTotalLastOnly
        //   2) earliest total-only cold-resume anchor (when earlier than minStartFromLast or no `total+last` frame exists)
        //   3) cumulative [minStart, maxTotal]
        //   4) postTotalLastOnly
        if (slot.hasPreTotalLastOnly) {
          this.observeCodexNotification(
            lease,
            "thread/tokenUsage/updated",
            {
              ...baseParams,
              tokenUsage: {
                last: {
                  inputTokens: slot.preTotalLastOnly.input,
                  outputTokens: slot.preTotalLastOnly.output,
                  cachedInputTokens: slot.preTotalLastOnly.cached,
                  totalTokens: slot.preTotalLastOnly.total,
                },
              },
            },
            synthOpts,
          );
        }
        if (slot.hasTotal) {
          const totalObj = {
            inputTokens: slot.maxTotal.input,
            outputTokens: slot.maxTotal.output,
            cachedInputTokens: slot.maxTotal.cached,
            totalTokens: slot.maxTotal.total,
          };
          const anchorEarlierThanLastStart =
            slot.hasTotalOnlyAnchor &&
            (!slot.hasTotalWithLast ||
              slot.minTotalOnlyAnchor.input < slot.minStartFromLast.input ||
              slot.minTotalOnlyAnchor.output < slot.minStartFromLast.output ||
              slot.minTotalOnlyAnchor.cached < slot.minStartFromLast.cached ||
              slot.minTotalOnlyAnchor.total < slot.minStartFromLast.total);
          let replayedAnchorEqMax = false;
          if (anchorEarlierThanLastStart) {
            const a = slot.minTotalOnlyAnchor;
            this.observeCodexNotification(
              lease,
              "thread/tokenUsage/updated",
              {
                ...baseParams,
                tokenUsage: {
                  total: {
                    inputTokens: a.input,
                    outputTokens: a.output,
                    cachedInputTokens: a.cached,
                    totalTokens: a.total,
                  },
                },
              },
              synthOpts,
            );
            replayedAnchorEqMax =
              a.input === slot.maxTotal.input &&
              a.output === slot.maxTotal.output &&
              a.cached === slot.maxTotal.cached &&
              a.total === slot.maxTotal.total;
          }
          if (!replayedAnchorEqMax) {
            if (slot.hasTotalWithLast && !anchorEarlierThanLastStart) {
              const spanIn = Math.max(0, slot.maxTotal.input - slot.minStartFromLast.input);
              const spanOut = Math.max(0, slot.maxTotal.output - slot.minStartFromLast.output);
              const spanCached = Math.max(0, slot.maxTotal.cached - slot.minStartFromLast.cached);
              const spanTot = Math.max(
                spanIn + spanOut,
                Math.max(0, slot.maxTotal.total - slot.minStartFromLast.total),
              );
              this.observeCodexNotification(
                lease,
                "thread/tokenUsage/updated",
                {
                  ...baseParams,
                  tokenUsage: {
                    total: totalObj,
                    last: {
                      inputTokens: spanIn,
                      outputTokens: spanOut,
                      cachedInputTokens: spanCached,
                      totalTokens: spanTot,
                    },
                  },
                },
                synthOpts,
              );
            } else {
              this.observeCodexNotification(
                lease,
                "thread/tokenUsage/updated",
                {
                  ...baseParams,
                  tokenUsage: { total: totalObj },
                },
                synthOpts,
              );
            }
          }
        }
        if (slot.hasPostTotalLastOnly) {
          this.observeCodexNotification(
            lease,
            "thread/tokenUsage/updated",
            {
              ...baseParams,
              tokenUsage: {
                last: {
                  inputTokens: slot.postTotalLastOnly.input,
                  outputTokens: slot.postTotalLastOnly.output,
                  cachedInputTokens: slot.postTotalLastOnly.cached,
                  totalTokens: slot.postTotalLastOnly.total,
                },
              },
            },
            synthOpts,
          );
        }
        // P1-R8-03 + P1-R9-03 + P1-R10-02: Compare BOTH relative preTotal and absolute context candidates in ONE unified absolute coordinate!
        if (lease.activeTurn && !lease.activeTurn.flushed) {
          const hasAbsCand = slot.absContextTokens !== undefined && slot.absContextTokens > 0;
          const hasPreCand =
            slot.preTotalContextTokens !== undefined && slot.preTotalContextTokens > 0;
          let chosenCtx: number | undefined;
          let chosenAbsHw: number | undefined;
          if (hasAbsCand || hasPreCand) {
            const absHw = slot.absContextHighWaterTotal ?? baselineBeforeReplay;
            const relBase =
              baselineBeforeReplay > 0
                ? baselineBeforeReplay
                : slot.hasTotalOnlyAnchor
                  ? slot.minTotalOnlyAnchor.total
                  : slot.hasTotalWithLast
                    ? slot.minStartFromLast.total
                    : 0;
            const preAbsHw = relBase + (slot.preTotalContextRelTotal ?? 0);
            if (hasAbsCand && hasPreCand) {
              if (
                preAbsHw > absHw ||
                (preAbsHw === absHw && (slot.preTotalContextSeq ?? 0) > (slot.absContextSeq ?? 0))
              ) {
                chosenCtx = slot.preTotalContextTokens;
                chosenAbsHw = preAbsHw;
              } else {
                chosenCtx = slot.absContextTokens;
                chosenAbsHw = absHw;
              }
            } else if (hasAbsCand) {
              chosenCtx = slot.absContextTokens;
              chosenAbsHw = absHw;
            } else {
              chosenCtx = slot.preTotalContextTokens;
              chosenAbsHw = preAbsHw;
            }
          }
          if (chosenCtx !== undefined && chosenAbsHw !== undefined) {
            const turnHw = lease.activeTurn.codexContextHighWaterTotal ?? 0;
            if (chosenAbsHw >= turnHw) {
              lease.activeTurn.contextTokens = chosenCtx;
              lease.activeTurn.codexContextHighWaterTotal = chosenAbsHw;
            }
          }
        }
        // P0-R11-02: Replay synthetic window-fill baseline sync AFTER all real usage segments!
        if (slot.contextWindowFillTotal !== undefined) {
          this.observeCodexNotification(
            lease,
            "thread/tokenUsage/updated",
            {
              ...baseParams,
              tokenUsage: {
                modelContextWindow: slot.contextWindowFillTotal,
                total: {
                  inputTokens: 0,
                  outputTokens: 0,
                  cachedInputTokens: 0,
                  reasoningOutputTokens: 0,
                  totalTokens: slot.contextWindowFillTotal,
                },
                last: {
                  inputTokens: 0,
                  outputTokens: 0,
                  cachedInputTokens: 0,
                  reasoningOutputTokens: 0,
                  totalTokens: 0,
                },
              },
            },
            synthOpts,
          );
        }
      }
      if (slot.codexSteps && lease.activeTurn) {
        const live = (lease.activeTurn.codexSteps ??= new CodexStepTracker());
        live.absorb(slot.codexSteps, lease.activeTurn.outputTokens - outputBeforeReplay);
      }
      // P2-R8-01 + P2-R9-01 + P2-R9-02 + P2-R10-01 + P1-R11-01: Replay merged per-itemId transcript text, truncation, authoritative IDs & work/error evidence!
      for (const [key, entry] of slot.itemTexts.entries()) {
        if (entry.authoritative) {
          this.host.setLeaseItemText(lease, key, entry.text);
        } else if (key.startsWith("__plain_")) {
          this.host.appendLeaseResponse(lease, entry.text);
        } else {
          this.host.appendLeaseResponse(lease, entry.text, key);
        }
      }
      if (lease.activeTurn && !lease.activeTurn.flushed) {
        if (slot.hasActualWorkEvidence || slot.usageFrameCount >= 2 || slot.itemTexts.size > 0) {
          lease.activeTurn.codexHasActualWorkEvidence = true;
          lease.activeTurn.codexColdSingleUsageProvisional = false;
        }
        if (slot.usageLimitErrorSeen) {
          lease.activeTurn.codexUsageLimitErrorSeen = true;
        }
        if (slot.authoritativeItemIds.size > 0) {
          if (!lease.activeTurn.authoritativeItemIds)
            lease.activeTurn.authoritativeItemIds = new Set();
          for (const authId of slot.authoritativeItemIds) {
            lease.activeTurn.authoritativeItemIds.add(authId);
          }
        }
        if (slot.itemCountOverflow) {
          lease.activeTurn.itemCountOverflow = true;
        }
        if (slot.itemTruncatedIds.size > 0) {
          if (!lease.activeTurn.itemTruncatedIds) lease.activeTurn.itemTruncatedIds = new Set();
          for (const tidKey of slot.itemTruncatedIds) {
            lease.activeTurn.itemTruncatedIds.add(tidKey);
          }
        }
      }
      if (slot.completedParams) {
        this.observeCodexNotification(lease, "turn/completed", patchThread(slot.completedParams));
      }
    }
  }

  /**
   * P0-04: Monotonic per-thread cumulative delta accumulation, per-item text map,
   * and thread/turn attribution so subagents & repeated updates NEVER zero or mis-settle main turns!
   */
  observeCodexNotification(
    lease: State,
    method: string,
    params: unknown,
    opts?: { suppressContextUpdate?: boolean; childObservedAt?: number },
  ): void {
    const p = params && typeof params === "object" ? (params as Record<string, unknown>) : null;
    if (!p) return;

    const notifThreadId = typeof p.threadId === "string" && p.threadId ? p.threadId : undefined;
    const turnObj =
      p.turn && typeof p.turn === "object" ? (p.turn as Record<string, unknown>) : null;
    const notifTurnId =
      typeof p.turnId === "string"
        ? p.turnId
        : typeof turnObj?.id === "string"
          ? turnObj.id
          : undefined;
    const primaryTid =
      lease.activeTurn?.primaryThreadId ||
      lease.codexProxy?.primaryProviderThreadId ||
      lease.runner?.providerThreadId;
    const metadata = p.thread as Record<string, unknown> | undefined;
    if (
      method === "thread/started" &&
      metadata &&
      this.isCodexSubagentThreadMetadata(metadata) &&
      typeof metadata.id === "string"
    ) {
      this.children(lease).declareThread(lease, metadata.id, metadata);
      this.replayReadyChildren(lease);
    }
    const item = codexChildDeclaration(p);
    if (item) {
      this.children(lease).observeCall(lease, method, notifThreadId, notifTurnId, item);
      this.replayReadyChildren(lease);
    }
    const forkThreadState = notifThreadId
      ? lease.codexResumeStateByThread?.get(notifThreadId)
      : undefined;
    const isKnownForkedThread = Boolean(forkThreadState?.isForkedThread);
    // P1-R13-01: A registered forked thread (or the proxy's original primary thread) MUST NEVER be misclassified as a subagent!
    const isSubagent = Boolean(
      primaryTid &&
      notifThreadId &&
      notifThreadId !== primaryTid &&
      notifThreadId !== lease.codexProxy?.primaryProviderThreadId &&
      !isKnownForkedThread,
    );
    if (method === "thread/tokenUsage/updated" && (notifThreadId || primaryTid)) {
      const key = codexBaselineKey(lease.accountId, (notifThreadId || primaryTid)!);
      const pending = this.host.adminStore.codexBaselineStatus(key) === "pending";
      if (!isSubagent && pending) return;
      // Admin recovery may have committed a boundary while this lease stayed open.
      if (!pending && !this.host.codexCumulativeBaselineByNativeThread.has(key)) {
        const committed = this.host.adminStore.codexCheckpoint(key);
        if (committed) this.observeWatermark(key, committed);
      }
    }
    const childOwner =
      isSubagent && notifThreadId
        ? this.children(lease).claim(lease, notifThreadId, notifTurnId, p)
        : undefined;
    const childActive = Boolean(
      childOwner && lease.activeTurn?.billableTurnId === childOwner.billableTurnId,
    );
    if (isSubagent && notifThreadId) {
      if (!childOwner || (!childOwner.receipt && !childActive)) {
        this.children(lease).hold(notifThreadId, notifTurnId, method, p);
        return;
      }
      childOwner.start ??= this.readCurrentCodexThreadBaseline(lease, notifThreadId);
      if (opts?.childObservedAt === undefined) this.replayReadyChildren(lease);
    }
    // P0-R7-02: Exact match against an already-confirmed activeTurn ALWAYS takes precedence over historical filtering!
    const matchesConfirmedActiveTurn = Boolean(
      lease.activeTurn &&
      !lease.activeTurn.flushed &&
      notifTurnId &&
      lease.activeTurn.nativeTurnId === notifTurnId,
    );
    const isHistoricalTurn = Boolean(
      notifTurnId && !matchesConfirmedActiveTurn && lease.historicalCodexTurnIds?.has(notifTurnId),
    );

    const uncertain = lease.pendingCodexTurn ?? lease.activeTurn;
    if (
      !isSubagent &&
      !isHistoricalTurn &&
      !matchesConfirmedActiveTurn &&
      notifTurnId &&
      uncertain?.codexSubmission === "unconfirmed" &&
      !uncertain.nativeTurnId &&
      !this.isSettledCodexTurnId(lease, notifTurnId) &&
      !lease.deferredHistoricalCodexTurnIds?.has(notifTurnId) &&
      (!notifThreadId ||
        !uncertain.primaryThreadId ||
        notifThreadId === uncertain.primaryThreadId) &&
      (method === "turn/started" ||
        method === "thread/tokenUsage/updated" ||
        method.startsWith("item/") ||
        method === "turn/completed")
    ) {
      this.resolveStart(lease, uncertain, "unconfirmed", notifTurnId);
      if (uncertain.flushed && method !== "thread/tokenUsage/updated") return;
      if (method === "turn/started") return;
    }
    if (method === "turn/started" && !isSubagent) {
      // Unidentified or conflicting starts cannot reopen an execution slot
      // for which the original RPC outcome is still being reconciled.
      if (uncertain?.codexSubmission === "unconfirmed") return;
      // P1-R2-02 + P0-R6-01 + P0-R7-01 + P0-R7-02 + P1-R10-03:
      // While a `turn/start` RPC is awaiting confirmation, buffer candidate `turn/started` (even if `notifTurnId`
      // was previously in `historicalCodexTurnIds`, in case upstream explicitly re-confirms that ID!).
      if (this.isSettledCodexTurnId(lease, notifTurnId)) {
        return;
      }
      if (matchesConfirmedActiveTurn) {
        return;
      }
      if (this.hasAwaitingCodexRpcConfirm(lease)) {
        this.bufferUnattributedCodexEvent(lease, notifThreadId, notifTurnId, "turn/started", p);
        return;
      }
      if (isHistoricalTurn) {
        return;
      }
      // P1-02: If an overlapping turn/start was already confirmed or not awaiting RPC, claim `lease.pendingCodexTurn`
      if (lease.pendingCodexTurn && !lease.pendingCodexTurn.flushed) {
        if (lease.activeTurn && !lease.activeTurn.flushed) {
          lease.activeTurn.endReason = "superseded";
          this.host.flushLeaseTurn(lease, "interrupted");
        }
        const claimed = lease.pendingCodexTurn;
        delete lease.pendingCodexTurn;
        lease.activeTurn = claimed;
        claimed.codexSubmission = "confirmed";
        if (notifTurnId && !claimed.nativeTurnId) {
          claimed.nativeTurnId = notifTurnId;
        }
        if (notifThreadId && !claimed.primaryThreadId) {
          claimed.primaryThreadId = notifThreadId;
        }
        this.initCodexTurnCumulativeBounds(lease, claimed);
        this.replayReadyChildren(lease);
        this.replayBufferedCodexTurn(
          lease,
          claimed.nativeTurnId,
          claimed.primaryThreadId || primaryTid,
        );
        return;
      }
      if (!lease.activeTurn) {
        this.host.startLeaseTurn(
          lease,
          "",
          "codex",
          undefined,
          undefined,
          notifThreadId || primaryTid,
          false,
        );
      }
      lease.activeTurn!.codexSubmission = "confirmed";
      if (notifThreadId && !lease.activeTurn!.primaryThreadId) {
        lease.activeTurn!.primaryThreadId = notifThreadId;
      }
      this.initCodexTurnCumulativeBounds(lease, lease.activeTurn!);
      if (notifTurnId && !lease.activeTurn!.nativeTurnId) {
        lease.activeTurn!.nativeTurnId = notifTurnId;
      }
      this.replayReadyChildren(lease);
      this.replayBufferedCodexTurn(
        lease,
        lease.activeTurn!.nativeTurnId,
        lease.activeTurn!.primaryThreadId || primaryTid,
      );
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      // P1-R13-01: Before matching parent completed turns or creating passive trackers, intercept historical
      // `tokenUsage` replay emitted for a registered forked thread that has NOT started its own turn yet.
      // Sync that forked thread's own cumulative baseline only (0 billing, busy stays false, parent turns untouched!).
      const hasOwnTurnForNotifThread = Boolean(
        notifThreadId &&
        ((lease.activeTurn &&
          !lease.activeTurn.flushed &&
          lease.activeTurn.primaryThreadId === notifThreadId) ||
          (lease.pendingCodexTurn &&
            !lease.pendingCodexTurn.flushed &&
            lease.pendingCodexTurn.primaryThreadId === notifThreadId)),
      );
      if (
        notifThreadId &&
        forkThreadState?.isForkedThread &&
        forkThreadState.forkedAwaitingNewTurn &&
        !hasOwnTurnForNotifThread
      ) {
        const tuReplay = (p.tokenUsage ?? p.token_usage ?? p) as Record<string, unknown>;
        const fillWinReplay = this.isCodexContextWindowFillTokenUsage(tuReplay);
        const totalReplay = (tuReplay.total ?? tuReplay.total_token_usage) as
          | Record<string, unknown>
          | undefined;
        const readReplayNum = (
          obj: Record<string, unknown> | undefined,
          ...keys: string[]
        ): number => {
          if (!obj) return 0;
          for (const k of keys) {
            const v = obj[k];
            if (typeof v === "number" && Number.isFinite(v)) return Math.max(0, Math.floor(v));
          }
          return 0;
        };
        if (fillWinReplay !== null || totalReplay) {
          const nextSnap: CodexCumulativeSnapshot =
            fillWinReplay !== null
              ? { input: 0, output: 0, cached: 0, total: fillWinReplay }
              : (() => {
                  const rIn = readReplayNum(totalReplay, "inputTokens", "input_tokens");
                  const rOut = readReplayNum(totalReplay, "outputTokens", "output_tokens");
                  const rCached = readReplayNum(
                    totalReplay,
                    "cachedInputTokens",
                    "cached_input_tokens",
                    "cachedTokens",
                  );
                  const rTot = Math.max(
                    rIn + rOut,
                    readReplayNum(totalReplay, "totalTokens", "total_tokens"),
                  );
                  return { input: rIn, output: rOut, cached: rCached, total: rTot };
                })();
          this.setLeaseCodexCumulativeBaseline(lease, notifThreadId, nextSnap);
          const pKey = codexBaselineKey(lease.accountId, notifThreadId);
          if (this.observeWatermark(pKey, nextSnap)) this.checkpointAnchor(pKey, nextSnap);
          this.consumeCodexThreadResume(lease, notifThreadId);
        }
        return;
      }

      // P1-03: Check FIRST whether this notification belongs to a recently completed Codex turn
      // (even if a newer activeTurn B is already running!) so late deltas amend Turn A instead of leaking into Turn B!
      const findMatchedCompletedTurn = (): RecentCompletedCodexTurn | undefined => {
        const recent = lease.recentCompletedCodexTurns;
        if (!recent || recent.length === 0) return undefined;
        const nowMs = Date.now();
        // 1) Explicit nativeTurnId match (takes precedence even when another activeTurn is active!)
        // P1-R13-01: For non-subagent threads (e.g. a forked thread sharing a proxy handle), NEVER cross-match a parent thread's turn!
        if (notifTurnId && notifTurnId !== lease.activeTurn?.nativeTurnId) {
          for (let i = recent.length - 1; i >= 0; i -= 1) {
            const cand = recent[i]!;
            if (
              cand.nativeTurnId &&
              cand.nativeTurnId === notifTurnId &&
              (isSubagent || !notifThreadId || !cand.threadId || cand.threadId === notifThreadId)
            ) {
              return cand;
            }
          }
        }
        // 2) Different threadId matching a recently completed turn while activeTurn belongs to another thread
        if (
          lease.activeTurn &&
          !lease.activeTurn.flushed &&
          lease.activeTurn.primaryThreadId &&
          notifThreadId &&
          notifThreadId !== lease.activeTurn.primaryThreadId
        ) {
          for (let i = recent.length - 1; i >= 0; i -= 1) {
            const cand = recent[i]!;
            if (
              nowMs - cand.completedAtMs <= 120_000 &&
              cand.threadId === notifThreadId &&
              (!notifTurnId || !cand.nativeTurnId || cand.nativeTurnId === notifTurnId)
            ) {
              return cand;
            }
          }
        }
        // 3) No active turn currently running -> match most recent completed turn on same thread (or subagent) within 120s
        if (!lease.activeTurn || lease.activeTurn.flushed) {
          for (let i = recent.length - 1; i >= 0; i -= 1) {
            const cand = recent[i]!;
            if (
              nowMs - cand.completedAtMs <= 120_000 &&
              (!notifTurnId || !cand.nativeTurnId || isSubagent) &&
              (!notifThreadId || !cand.threadId || cand.threadId === notifThreadId || isSubagent)
            ) {
              return cand;
            }
          }
        }
        return undefined;
      };

      const matchedCompleted = isSubagent ? childOwner?.receipt : findMatchedCompletedTurn();
      // P1-R3-01 + P0-R6-01 + P0-R7-01 + P0-R7-02 + P1-R7-02: Guard primary-thread tokenUsage frames BEFORE mutating baselines or trackers!
      // - Confirmed activeTurn match always proceeds immediately (takes precedence over historicalCodexTurnIds).
      // - Terminal pre-resume historical turnIds are ignored (never billed as new turns).
      // - While any `turn/start` awaits confirmation, unattributed frames merge in-place by `(threadId, turnId)` until confirmed or rejected.
      if (!matchedCompleted && !isSubagent) {
        if (notifTurnId) {
          if (!matchesConfirmedActiveTurn) {
            // P1-R10-03: During an awaiting `turn/start` RPC, allow candidate historical IDs into the pending buffer
            // (never mutating trackers) so an explicit RPC confirmation of that ID can replay them cleanly!
            if (this.hasAwaitingCodexRpcConfirm(lease)) {
              this.bufferUnattributedCodexEvent(
                lease,
                notifThreadId,
                notifTurnId,
                "thread/tokenUsage/updated",
                p,
              );
              return;
            }
            if (isHistoricalTurn) {
              return;
            }
            if (this.hasUnconfirmedCodexTurn(lease)) {
              this.bufferUnattributedCodexEvent(
                lease,
                notifThreadId,
                notifTurnId,
                "thread/tokenUsage/updated",
                p,
              );
              return;
            }
            if (
              lease.activeTurn &&
              !lease.activeTurn.flushed &&
              lease.activeTurn.nativeTurnId &&
              lease.activeTurn.nativeTurnId !== notifTurnId
            ) {
              return;
            }
          }
        } else if (awaitingStart(lease.activeTurn ?? lease.pendingCodexTurn)) {
          this.bufferUnattributedCodexEvent(
            lease,
            notifThreadId,
            undefined,
            "thread/tokenUsage/updated",
            p,
          );
          return;
        }
      }
      const tu = (p.tokenUsage ?? p.token_usage ?? p) as Record<string, unknown>;
      const total = (tu.total ?? tu.total_token_usage) as Record<string, unknown> | undefined;
      const last = (tu.last ?? tu.last_token_usage) as Record<string, unknown> | undefined;
      const primaryKey = primaryTid || "root";
      // P1-R8-01: When `threadId` is omitted on a confirmed-turn or matched-completed frame, resolve from the known primary thread!
      const effectiveThreadId =
        notifThreadId ||
        (matchesConfirmedActiveTurn
          ? lease.activeTurn?.primaryThreadId || primaryTid
          : matchedCompleted?.threadId || undefined);
      const threadKey = effectiveThreadId || primaryKey;
      const persistentKey = effectiveThreadId
        ? codexBaselineKey(lease.accountId, effectiveThreadId)
        : null;
      if (
        childOwner &&
        persistentKey &&
        this.host.adminStore.codexBaselineStatus(persistentKey) === "pending"
      ) {
        if ((total || last) && this.isCodexContextWindowFillTokenUsage(tu) === null) {
          const receipt = childOwner.receipt;
          this.host.adminStore.stageCodexChild({
            key: persistentKey,
            parent: childOwner.billableTurnId,
            ...(notifTurnId ? { nativeId: notifTurnId } : {}),
            ...(childOwner.model ? { model: childOwner.model.name } : {}),
            ...(total ? { total: codexSnapshot(total) } : {}),
            ...(last ? { last: codexSnapshot(last) } : {}),
            ...(receipt
              ? {
                  receipt: {
                    recordId: receipt.usageRecordId,
                    keyId: receipt.keyId,
                    day: receipt.day,
                  },
                }
              : { recovery: parentContext(lease, childOwner.billableTurnId) }),
          });
        }
        return;
      }
      if (!lease.lastCodexCumulativeByThread) {
        lease.lastCodexCumulativeByThread = new Map();
      }
      // P1-R3-01 + P1-R4-01: Protect primary thread baseline permanently; track evicted subagents so reappearance re-baselines (delta=0)!
      if (
        !lease.lastCodexCumulativeByThread.has(threadKey) &&
        lease.lastCodexCumulativeByThread.size >= 64
      ) {
        if (!lease.evictedCodexSubagents) lease.evictedCodexSubagents = new Set();
        for (const k of lease.lastCodexCumulativeByThread.keys()) {
          if (k !== primaryKey) {
            lease.lastCodexCumulativeByThread.delete(k);
            if (lease.evictedCodexSubagents.size >= 1024) {
              const oldestEv = lease.evictedCodexSubagents.values().next().value;
              if (oldestEv !== undefined) lease.evictedCodexSubagents.delete(oldestEv);
            }
            lease.evictedCodexSubagents.add(k);
            break;
          }
        }
      }

      const hasKnownBaseline = () =>
        (persistentKey
          ? this.host.codexCumulativeBaselineByNativeThread.has(persistentKey)
          : false) || lease.lastCodexCumulativeByThread!.has(threadKey);
      const readBaseline = () =>
        // P1-07: Prefer shared persistent watermark FIRST so concurrent leases on the same native thread never double-count!
        (persistentKey
          ? this.host.codexCumulativeBaselineByNativeThread.get(persistentKey)
          : undefined) ??
        lease.lastCodexCumulativeByThread!.get(threadKey) ?? {
          input: 0,
          output: 0,
          cached: 0,
          total: 0,
        };
      const writeBaseline = (snapshot: CodexCumulativeSnapshot, anchor = false) => {
        lease.lastCodexCumulativeByThread!.set(threadKey, snapshot);
        if (!persistentKey || !this.observeWatermark(persistentKey, snapshot) || !anchor) return;
        if (!matchedCompleted && lease.activeTurn && !lease.activeTurn.flushed) {
          (lease.activeTurn.codexCheckpoints ??= {})[persistentKey] = { ...snapshot };
        } else {
          this.checkpointAnchor(persistentKey, snapshot);
        }
      };

      const lastCtx =
        last && !isSubagent && !opts?.suppressContextUpdate
          ? readNum(last, "inputTokens", "input_tokens")
          : 0;

      // P0-R11-02: Recognize Codex `ContextWindowExceeded` window-fill notification (`fill_to_context_window`),
      // syncing the thread cumulative baseline to `{0, 0, 0, modelContextWindow}` WITHOUT billing synthetic capacity!
      const fillWindowTotal = this.isCodexContextWindowFillTokenUsage(tu);
      if (fillWindowTotal !== null) {
        if (
          !isSubagent &&
          effectiveThreadId &&
          this.isCodexThreadColdResumed(lease, effectiveThreadId) &&
          !hasKnownBaseline()
        ) {
          this.consumeCodexThreadResume(lease, effectiveThreadId);
        }
        writeBaseline({ input: 0, output: 0, cached: 0, total: fillWindowTotal }, true);
        return;
      }

      // A first, unlabelled total outside any submitted turn is a history anchor.
      // There is no incremental sample or native turn to settle on this lease.
      if (
        total &&
        !last &&
        !notifTurnId &&
        !isSubagent &&
        !matchedCompleted &&
        !lease.activeTurn &&
        !lease.pendingCodexTurn &&
        !hasKnownBaseline()
      ) {
        const input = readNum(total, "inputTokens", "input_tokens");
        const output = readNum(total, "outputTokens", "output_tokens");
        const cached = readNum(total, "cachedInputTokens", "cached_input_tokens", "cachedTokens");
        writeBaseline(
          {
            input,
            output,
            cached,
            total: Math.max(input + output, readNum(total, "totalTokens", "total_tokens")),
          },
          true,
        );
        if (effectiveThreadId) this.consumeCodexThreadResume(lease, effectiveThreadId);
        return;
      }

      // P1-07: If a lease-evicted subagent still has a trusted shared watermark, clear the eviction marker
      // BEFORE branching so BOTH `total` and `last`-only notifications advance the shared watermark uniformly!
      if (
        lease.evictedCodexSubagents?.has(threadKey) &&
        persistentKey &&
        this.host.codexCumulativeBaselineByNativeThread.has(persistentKey)
      ) {
        lease.evictedCodexSubagents.delete(threadKey);
      }

      // Helper: find nearest confirmed predecessor's endCumulative on the same primary thread (lower bound for backward provisional expansion!)
      const findConfirmedPredecessorEnd = (
        beforeCompleted?: RecentCompletedCodexTurn,
      ): CodexCumulativeSnapshot => {
        const recentList = lease.recentCompletedCodexTurns ?? [];
        const upperIdx = beforeCompleted ? recentList.indexOf(beforeCompleted) : recentList.length;
        const limit = upperIdx >= 0 ? upperIdx : recentList.length;
        for (let idx = limit - 1; idx >= 0; idx -= 1) {
          const cand = recentList[idx]!;
          if ((!cand.threadId || cand.threadId === threadKey) && !cand.boundsUnconfirmed) {
            return { ...cand.endCumulative };
          }
        }
        return { input: 0, output: 0, cached: 0, total: 0 };
      };

      // P0-R3-01 + P0-R4-01 + P0-R5-01: Normalize first cumulative frame after cold `thread/resume` BEFORE late completed-turn reconciliation!
      // When `last` is present, initialize ONLY the frame's own target turn with `startProvisional = true` (leaving earlier
      // unconfirmed turns untouched AND allowing earlier frames of the SAME turn to expand `startCumulative` backward!).
      let coldResumedBase: CodexCumulativeSnapshot | undefined;
      const needsHistoryAnchor = isSubagent
        ? persistentKey && this.host.adminStore.codexBaselineStatus(persistentKey) === "cold"
        : this.isCodexThreadColdResumed(lease, effectiveThreadId);
      if (total && effectiveThreadId && !hasKnownBaseline() && needsHistoryAnchor) {
        const snapshot = codexSnapshot(total);
        const { input: curIn, output: curOut, cached: curCached, total: curTot } = snapshot;
        this.consumeCodexThreadResume(lease, effectiveThreadId);

        const hasLiveOrCompletedTurn = Boolean(
          matchedCompleted || (lease.activeTurn && !lease.activeTurn.flushed),
        );
        const histBase =
          last && hasLiveOrCompletedTurn
            ? subtractSnapshot(snapshot, codexSnapshot(last))
            : snapshot;

        const isZeroCum = (s: CodexCumulativeSnapshot | undefined): boolean =>
          !s || (s.input === 0 && s.output === 0 && s.cached === 0 && s.total === 0);

        if (!last || !hasLiveOrCompletedTurn) {
          // P0-R10-01: A total-only cold-resume snapshot MUST ONLY initialize its own target turn (leaving earlier
          // unconfirmed `recentCompletedCodexTurns` untouched!) AND keep `startProvisional = true` so subsequent
          // `last`-bearing frames on the same turn can still expand the start boundary backward!
          if (childOwner) {
            childOwner.start = { ...histBase };
          } else if (matchedCompleted) {
            if (matchedCompleted.boundsUnconfirmed || isZeroCum(matchedCompleted.endCumulative)) {
              matchedCompleted.startCumulative = { ...histBase };
              matchedCompleted.endCumulative = { ...histBase };
              matchedCompleted.boundsUnconfirmed = false;
              matchedCompleted.startProvisional = true;
            }
          } else if (
            lease.activeTurn &&
            !lease.activeTurn.flushed &&
            (!lease.activeTurn.primaryThreadId || lease.activeTurn.primaryThreadId === threadKey) &&
            (lease.activeTurn.codexBoundsUnconfirmed ||
              isZeroCum(lease.activeTurn.codexEndCumulative))
          ) {
            lease.activeTurn.codexStartCumulative = { ...histBase };
            lease.activeTurn.codexEndCumulative = { ...histBase };
            lease.activeTurn.codexBoundsUnconfirmed = false;
            lease.activeTurn.codexStartProvisional = true;
          }
          writeBaseline({ input: curIn, output: curOut, cached: curCached, total: curTot }, true);
          if (lease.activeTurn && !lease.activeTurn.flushed && lastCtx > 0) {
            lease.activeTurn.contextTokens = lastCtx;
          }
          return;
        }

        // P1-R11-01: If a cold-resumed turn already failed due to upstream usage/spend limit with 0 work evidence,
        // a late cold-resume snapshot establishes the cumulative baseline without billing stale historical `last`!
        if (!childOwner && matchedCompleted?.failedUsageLimitWithoutWork) {
          matchedCompleted.startCumulative = {
            input: curIn,
            output: curOut,
            cached: curCached,
            total: curTot,
          };
          matchedCompleted.endCumulative = {
            input: curIn,
            output: curOut,
            cached: curCached,
            total: curTot,
          };
          matchedCompleted.boundsUnconfirmed = false;
          matchedCompleted.startProvisional = false;
          writeBaseline({ input: curIn, output: curOut, cached: curCached, total: curTot }, true);
          return;
        }

        // P0-R4-01 + P0-R5-01 + P0-R10-02: `last` is present -> initialize ONLY the target turn's boundary as provisional!
        // If this turn already billed pre-baseline `last-only` tokens (`codexColdPreTotalCredit`), shift `startCumulative`
        // back by that credit so a subsequent late `U0` or earlier frame cannot double-bill the pre-total `last-only` segment!
        if (childOwner) {
          childOwner.start = { ...histBase };
        } else if (matchedCompleted) {
          if (matchedCompleted.boundsUnconfirmed || isZeroCum(matchedCompleted.endCumulative)) {
            const cr = matchedCompleted.coldPreTotalCredit;
            const adjStart: CodexCumulativeSnapshot = cr
              ? {
                  input: Math.max(0, histBase.input - cr.input),
                  output: Math.max(0, histBase.output - cr.output),
                  cached: Math.max(0, histBase.cached - cr.cached),
                  total: Math.max(0, histBase.total - cr.total),
                }
              : { ...histBase };
            matchedCompleted.startCumulative = adjStart;
            matchedCompleted.endCumulative = { ...histBase };
            matchedCompleted.boundsUnconfirmed = false;
            matchedCompleted.startProvisional = true;
            delete matchedCompleted.coldPreTotalCredit;
          }
        } else if (lease.activeTurn && !lease.activeTurn.flushed) {
          if (
            lease.activeTurn.codexBoundsUnconfirmed ||
            isZeroCum(lease.activeTurn.codexEndCumulative)
          ) {
            const cr = lease.activeTurn.codexColdPreTotalCredit;
            const adjStart: CodexCumulativeSnapshot = cr
              ? {
                  input: Math.max(0, histBase.input - cr.input),
                  output: Math.max(0, histBase.output - cr.output),
                  cached: Math.max(0, histBase.cached - cr.cached),
                  total: Math.max(0, histBase.total - cr.total),
                }
              : { ...histBase };
            lease.activeTurn.codexStartCumulative = adjStart;
            lease.activeTurn.codexEndCumulative = { ...histBase };
            lease.activeTurn.codexBoundsUnconfirmed = false;
            lease.activeTurn.codexStartProvisional = true;
            delete lease.activeTurn.codexColdPreTotalCredit;
          }
        }
        coldResumedBase = histBase;
      }

      // P1-R2-03 + P0-R2-01 + P0-R3-02 + P0-R4-01 + P0-R5-01 + P0-R10-01 + P0-R10-02:
      // Out-of-order late correction for a recently completed primary-thread Codex turn using per-turn cumulative boundaries!
      let pricingCall =
        matchedCompleted && !isSubagent && last && !opts?.suppressContextUpdate
          ? (matchedCompleted.codexPricingCalls ??= new CodexCallEvidence()).observe(
              threadKey,
              last,
              total,
            )
          : undefined;
      if (matchedCompleted && total && !isSubagent) {
        const curIn = readNum(total, "inputTokens", "input_tokens");
        const curOut = readNum(total, "outputTokens", "output_tokens");
        const curCached = readNum(
          total,
          "cachedInputTokens",
          "cached_input_tokens",
          "cachedTokens",
        );
        const curTot = Math.max(curIn + curOut, readNum(total, "totalTokens", "total_tokens"));

        // P0-R4-01 + P0-R5-01 + P0-R10-01: Recover unconfirmed turn's starting boundary; total-only snapshots ALSO stay provisional!
        if (matchedCompleted.boundsUnconfirmed) {
          if (last) {
            const lastIn = readNum(last, "inputTokens", "input_tokens");
            const lastOut = readNum(last, "outputTokens", "output_tokens");
            const lastCached = readNum(
              last,
              "cachedInputTokens",
              "cached_input_tokens",
              "cachedTokens",
            );
            const lastTot = Math.max(
              lastIn + lastOut,
              readNum(last, "totalTokens", "total_tokens"),
            );
            const floor = findConfirmedPredecessorEnd(matchedCompleted);
            const ownStart: CodexCumulativeSnapshot = {
              input: Math.max(floor.input, Math.max(0, curIn - lastIn)),
              output: Math.max(floor.output, Math.max(0, curOut - lastOut)),
              cached: Math.max(floor.cached, Math.max(0, curCached - lastCached)),
              total: Math.max(floor.total, Math.max(0, curTot - lastTot)),
            };
            matchedCompleted.startCumulative = { ...ownStart };
            matchedCompleted.endCumulative = { ...ownStart };
            matchedCompleted.startProvisional = true;
          } else {
            matchedCompleted.startCumulative = {
              input: curIn,
              output: curOut,
              cached: curCached,
              total: curTot,
            };
            matchedCompleted.endCumulative = {
              input: curIn,
              output: curOut,
              cached: curCached,
              total: curTot,
            };
            matchedCompleted.startProvisional = true;
          }
          matchedCompleted.boundsUnconfirmed = false;
        }

        // P0-R5-01 + P0-R10-02: Backward start-boundary expansion when a cold-resumed turn with provisional start receives
        // an earlier same-turn frame (either `total + last` or an earlier total-only anchor `U0`, bounded by predecessor end)!
        let backIn = 0;
        let backOut = 0;
        let backCached = 0;
        let backTot = 0;
        if (matchedCompleted.startProvisional) {
          const lastIn = last ? readNum(last, "inputTokens", "input_tokens") : 0;
          const lastOut = last ? readNum(last, "outputTokens", "output_tokens") : 0;
          const lastCached = last
            ? readNum(last, "cachedInputTokens", "cached_input_tokens", "cachedTokens")
            : 0;
          const lastTot = last
            ? Math.max(lastIn + lastOut, readNum(last, "totalTokens", "total_tokens"))
            : 0;
          const floor = findConfirmedPredecessorEnd(matchedCompleted);
          const candIn = Math.max(floor.input, Math.max(0, curIn - lastIn));
          const candOut = Math.max(floor.output, Math.max(0, curOut - lastOut));
          const candCached = Math.max(floor.cached, Math.max(0, curCached - lastCached));
          const candTot = Math.max(floor.total, Math.max(0, curTot - lastTot));
          const oldStart = matchedCompleted.startCumulative;
          const newStart: CodexCumulativeSnapshot = {
            input: Math.min(oldStart.input, candIn),
            output: Math.min(oldStart.output, candOut),
            cached: Math.min(oldStart.cached, candCached),
            total: Math.min(oldStart.total, candTot),
          };
          backIn = oldStart.input - newStart.input;
          backOut = oldStart.output - newStart.output;
          backCached = oldStart.cached - newStart.cached;
          backTot = Math.max(backIn + backOut, oldStart.total - newStart.total);
          if (backIn > 0 || backOut > 0 || backCached > 0 || backTot > 0) {
            matchedCompleted.startCumulative = { ...newStart };
          }
        }

        const oldEnd: CodexCumulativeSnapshot = { ...matchedCompleted.endCumulative };
        const newEnd: CodexCumulativeSnapshot = {
          input: Math.max(oldEnd.input, curIn),
          output: Math.max(oldEnd.output, curOut),
          cached: Math.max(oldEnd.cached, curCached),
          total: Math.max(
            oldEnd.total,
            curTot,
            Math.max(oldEnd.input, curIn) + Math.max(oldEnd.output, curOut),
          ),
        };
        const fwdIn = newEnd.input - oldEnd.input;
        const fwdOut = newEnd.output - oldEnd.output;
        const fwdCached = newEnd.cached - oldEnd.cached;
        const fwdTot = Math.max(fwdIn + fwdOut, newEnd.total - oldEnd.total);

        let deltaAIn = backIn + fwdIn;
        let deltaAOut = backOut + fwdOut;
        let deltaACached = backCached + fwdCached;
        let deltaATot = backTot + fwdTot;
        // P0-R10-02: Deduct any unconsumed pre-baseline `last-only` overlap credit on this completed turn per dimension!
        if (
          matchedCompleted.coldPreTotalCredit &&
          (deltaAIn > 0 || deltaAOut > 0 || deltaACached > 0 || deltaATot > 0)
        ) {
          const cr = matchedCompleted.coldPreTotalCredit;
          const ovIn = Math.min(deltaAIn, cr.input);
          const ovOut = Math.min(deltaAOut, cr.output);
          const ovCached = Math.min(deltaACached, cr.cached);
          const ovTot = Math.min(deltaATot, Math.max(ovIn + ovOut, cr.total));
          deltaAIn -= ovIn;
          deltaAOut -= ovOut;
          deltaACached -= ovCached;
          deltaATot = Math.max(deltaAIn + deltaAOut, deltaATot - ovTot);
          cr.input -= ovIn;
          cr.output -= ovOut;
          cr.cached -= ovCached;
          cr.total = Math.max(cr.input + cr.output, cr.total - ovTot);
          if (cr.input === 0 && cr.output === 0 && cr.cached === 0 && cr.total === 0) {
            delete matchedCompleted.coldPreTotalCredit;
          }
        }
        // P1-R8-03: Only update `contextTokens` on a completed turn when `curTot` meets/exceeds `contextHighWaterTotal`!
        const shouldUpdateCompletedCtx =
          lastCtx > 0 &&
          (matchedCompleted.contextHighWaterTotal === undefined ||
            curTot >= matchedCompleted.contextHighWaterTotal);
        if (shouldUpdateCompletedCtx) {
          matchedCompleted.contextHighWaterTotal = curTot;
        }

        if (deltaAIn > 0 || deltaAOut > 0 || deltaACached > 0 || deltaATot > 0 || pricingCall) {
          matchedCompleted.endCumulative = { ...newEnd };
          const stepSample = attributeStep(
            matchedCompleted.codexSteps,
            notifThreadId,
            notifTurnId,
            deltaAOut,
            last,
            total,
          );
          const batchAmendments: UsageAmendment[] = [
            {
              recordId: matchedCompleted.usageRecordId,
              day: matchedCompleted.day,
              keyId: matchedCompleted.keyId,
              deltaInputTokens: deltaAIn,
              ...(persistentKey ? { codexCheckpoints: { [persistentKey]: newEnd } } : {}),
              deltaOutputTokens: deltaAOut,
              deltaCachedTokens: deltaACached,
              deltaTotalTokens: deltaATot,
              ...(stepSample ? { stepSample } : {}),
              ...(pricingCall ? { pricingCall } : {}),
              ...(shouldUpdateCompletedCtx ? { contextTokens: lastCtx } : {}),
            },
          ];

          const matchedThreadKey = matchedCompleted.threadId || primaryKey;
          const computeOverlap = (
            sStart: CodexCumulativeSnapshot,
            sEnd: CodexCumulativeSnapshot,
          ): CodexCumulativeSnapshot => {
            const ovIn = Math.max(
              0,
              Math.min(newEnd.input, sEnd.input) - Math.max(oldEnd.input, sStart.input),
            );
            const ovOut = Math.max(
              0,
              Math.min(newEnd.output, sEnd.output) - Math.max(oldEnd.output, sStart.output),
            );
            const ovCached = Math.max(
              0,
              Math.min(newEnd.cached, sEnd.cached) - Math.max(oldEnd.cached, sStart.cached),
            );
            const rawOvTot = Math.max(
              0,
              Math.min(newEnd.total, sEnd.total) - Math.max(oldEnd.total, sStart.total),
            );
            const maxTotAvail = Math.max(0, sEnd.total - sStart.total);
            const ovTot = Math.min(maxTotAvail, Math.max(rawOvTot, ovIn + ovOut));
            return { input: ovIn, output: ovOut, cached: ovCached, total: ovTot };
          };
          const shiftBounds = (
            sStart: CodexCumulativeSnapshot,
            sEnd: CodexCumulativeSnapshot,
          ): boolean => {
            const anchored =
              newEnd.input >= sStart.input &&
              newEnd.output >= sStart.output &&
              newEnd.cached >= sStart.cached &&
              newEnd.total >= sStart.total;
            sStart.input = Math.max(sStart.input, newEnd.input);
            sStart.output = Math.max(sStart.output, newEnd.output);
            sStart.cached = Math.max(sStart.cached, newEnd.cached);
            sStart.total = Math.max(sStart.total, newEnd.total);
            sEnd.input = Math.max(sEnd.input, sStart.input);
            sEnd.output = Math.max(sEnd.output, sStart.output);
            sEnd.cached = Math.max(sEnd.cached, sStart.cached);
            sEnd.total = Math.max(sEnd.total, sStart.total);
            return anchored;
          };

          if (fwdIn > 0 || fwdOut > 0 || fwdCached > 0 || fwdTot > 0) {
            const recentList = lease.recentCompletedCodexTurns ?? [];
            const matchedIdx = recentList.indexOf(matchedCompleted);
            if (matchedIdx >= 0) {
              for (let j = matchedIdx + 1; j < recentList.length; j += 1) {
                const succ = recentList[j]!;
                const succThreadKey = succ.threadId || primaryKey;
                if (succThreadKey !== matchedThreadKey) continue;
                const ov = succ.boundsUnconfirmed
                  ? { input: 0, output: 0, cached: 0, total: 0 }
                  : computeOverlap(succ.startCumulative, succ.endCumulative);
                const anchored = shiftBounds(succ.startCumulative, succ.endCumulative);
                succ.boundsUnconfirmed = false;
                if (anchored) succ.startProvisional = false;
                if (ov.input > 0 || ov.output > 0 || ov.cached > 0 || ov.total > 0) {
                  batchAmendments.push({
                    recordId: succ.usageRecordId,
                    day: succ.day,
                    keyId: succ.keyId,
                    deltaInputTokens: -ov.input,
                    deltaOutputTokens: -ov.output,
                    deltaCachedTokens: -ov.cached,
                    deltaTotalTokens: -ov.total,
                  });
                }
              }
            }
            if (lease.activeTurn && !lease.activeTurn.flushed) {
              const activeThreadKey = lease.activeTurn.primaryThreadId || primaryKey;
              if (activeThreadKey === matchedThreadKey) {
                if (!lease.activeTurn.codexStartCumulative) {
                  lease.activeTurn.codexStartCumulative = { ...oldEnd };
                  lease.activeTurn.codexEndCumulative = { ...oldEnd };
                }
                const sStart = lease.activeTurn.codexStartCumulative;
                const sEnd = lease.activeTurn.codexEndCumulative!;
                const ov = lease.activeTurn.codexBoundsUnconfirmed
                  ? { input: 0, output: 0, cached: 0, total: 0 }
                  : computeOverlap(sStart, sEnd);
                const anchored = shiftBounds(sStart, sEnd);
                lease.activeTurn.codexBoundsUnconfirmed = false;
                if (anchored) lease.activeTurn.codexStartProvisional = false;
                if (ov.input > 0 || ov.output > 0 || ov.cached > 0 || ov.total > 0) {
                  lease.activeTurn.inputTokens = Math.max(
                    0,
                    lease.activeTurn.inputTokens - ov.input,
                  );
                  lease.activeTurn.outputTokens = Math.max(
                    0,
                    lease.activeTurn.outputTokens - ov.output,
                  );
                  lease.activeTurn.cachedTokens = Math.max(
                    0,
                    lease.activeTurn.cachedTokens - ov.cached,
                  );
                  lease.activeTurn.totalTokens = Math.max(
                    0,
                    lease.activeTurn.totalTokens - ov.total,
                  );
                }
              }
            }
          }

          // The amendment owns newEnd. The live watermark may already include an unsettled successor.
          this.host.adminStore.amendUsageRecordsBatch(batchAmendments);
          if (persistentKey) this.host.syncCodexMirror([persistentKey]);

          const prev = readBaseline();
          const mergedSnap: CodexCumulativeSnapshot = {
            input: Math.max(prev.input, newEnd.input),
            output: Math.max(prev.output, newEnd.output),
            cached: Math.max(prev.cached, newEnd.cached),
            total: Math.max(
              prev.total,
              newEnd.total,
              Math.max(prev.input, newEnd.input) + Math.max(prev.output, newEnd.output),
            ),
          };
          writeBaseline(mergedSnap);
        } else if (coldResumedBase) {
          writeBaseline(newEnd, true);
        }
        return;
      }

      let dIn = 0;
      let dOut = 0;
      let dCached = 0;
      let dTot = 0;
      let frameCurTot: number | undefined;
      let turnPrevSnap: CodexCumulativeSnapshot | undefined;
      let turnNextSnap: CodexCumulativeSnapshot | undefined;

      if (total) {
        // Strictly monotonic cumulative delta across lease boundaries & Host restarts
        const curIn = readNum(total, "inputTokens", "input_tokens");
        const curOut = readNum(total, "outputTokens", "output_tokens");
        const curCached = readNum(
          total,
          "cachedInputTokens",
          "cached_input_tokens",
          "cachedTokens",
        );
        const curTot = Math.max(curIn + curOut, readNum(total, "totalTokens", "total_tokens"));
        frameCurTot = curTot;
        if (
          !lease.lastCodexCumulativeByThread.has(threadKey) &&
          lease.evictedCodexSubagents?.has(threadKey)
        ) {
          lease.evictedCodexSubagents.delete(threadKey);
          const sharedPrev = persistentKey
            ? this.host.codexCumulativeBaselineByNativeThread.get(persistentKey)
            : undefined;
          if (!sharedPrev) {
            // Truly evicted from BOTH per-lease and shared 4096-entry watermark maps: zero-delta re-baseline
            writeBaseline({ input: curIn, output: curOut, cached: curCached, total: curTot }, true);
            if (lease.activeTurn && lastCtx > 0) lease.activeTurn.contextTokens = lastCtx;
            return;
          }
          // Shared watermark still exists: fall through to normal monotonic delta so real new usage is counted and stale replays bill 0!
        }
        if (coldResumedBase) {
          // P0-R3-01: First cumulative frame on a cold-resumed active turn -> bill ONLY `last`, NEVER historical `total`!
          writeBaseline({ input: curIn, output: curOut, cached: curCached, total: curTot });
          dIn = Math.max(0, curIn - coldResumedBase.input);
          dOut = Math.max(0, curOut - coldResumedBase.output);
          dCached = Math.max(0, curCached - coldResumedBase.cached);
          dTot = Math.max(dIn + dOut, Math.max(0, curTot - coldResumedBase.total));
          turnPrevSnap = { ...coldResumedBase };
          turnNextSnap = { input: curIn, output: curOut, cached: curCached, total: curTot };
        } else {
          const prev = readBaseline();
          dIn = Math.max(0, curIn - prev.input);
          dOut = Math.max(0, curOut - prev.output);
          dCached = Math.max(0, curCached - prev.cached);
          dTot = Math.max(dIn + dOut, Math.max(0, curTot - prev.total));
          const nextSnap: CodexCumulativeSnapshot = {
            input: Math.max(prev.input, curIn),
            output: Math.max(prev.output, curOut),
            cached: Math.max(prev.cached, curCached),
            total: Math.max(prev.total, curTot, prev.input + dIn + prev.output + dOut),
          };
          turnPrevSnap = { ...prev };
          turnNextSnap = { ...nextSnap };
          writeBaseline(nextSnap);
          // P0-R5-01 + P0-R10-02: If active turn has a provisional cold-resume start boundary and an earlier same-turn frame
          // arrives (with `last` OR as an earlier total-only anchor `U0`), expand `codexStartCumulative` backward (bounded by
          // nearest confirmed predecessor end) without lowering thread high-water mark!
          if (
            !matchedCompleted &&
            !isSubagent &&
            lease.activeTurn &&
            !lease.activeTurn.flushed &&
            lease.activeTurn.codexStartProvisional &&
            lease.activeTurn.codexStartCumulative
          ) {
            const lastIn = last ? readNum(last, "inputTokens", "input_tokens") : 0;
            const lastOut = last ? readNum(last, "outputTokens", "output_tokens") : 0;
            const lastCached = last
              ? readNum(last, "cachedInputTokens", "cached_input_tokens", "cachedTokens")
              : 0;
            const lastTot = last
              ? Math.max(lastIn + lastOut, readNum(last, "totalTokens", "total_tokens"))
              : 0;
            const floor = findConfirmedPredecessorEnd(undefined);
            const candIn = Math.max(floor.input, Math.max(0, curIn - lastIn));
            const candOut = Math.max(floor.output, Math.max(0, curOut - lastOut));
            const candCached = Math.max(floor.cached, Math.max(0, curCached - lastCached));
            const candTot = Math.max(floor.total, Math.max(0, curTot - lastTot));
            const oldStart = lease.activeTurn.codexStartCumulative;
            const newStart: CodexCumulativeSnapshot = {
              input: Math.min(oldStart.input, candIn),
              output: Math.min(oldStart.output, candOut),
              cached: Math.min(oldStart.cached, candCached),
              total: Math.min(oldStart.total, candTot),
            };
            const backIn = oldStart.input - newStart.input;
            const backOut = oldStart.output - newStart.output;
            const backCached = oldStart.cached - newStart.cached;
            const backTot = Math.max(backIn + backOut, oldStart.total - newStart.total);
            if (backIn > 0 || backOut > 0 || backCached > 0 || backTot > 0) {
              lease.activeTurn.codexStartCumulative = { ...newStart };
              dIn += backIn;
              dOut += backOut;
              dCached += backCached;
              dTot += backTot;
            }
          }
          // P0-R10-02: Deduct any unconsumed pre-baseline `last-only` overlap credit on this active turn per dimension!
          if (
            !matchedCompleted &&
            !isSubagent &&
            lease.activeTurn &&
            !lease.activeTurn.flushed &&
            lease.activeTurn.codexColdPreTotalCredit &&
            (dIn > 0 || dOut > 0 || dCached > 0 || dTot > 0)
          ) {
            const cr = lease.activeTurn.codexColdPreTotalCredit;
            const ovIn = Math.min(dIn, cr.input);
            const ovOut = Math.min(dOut, cr.output);
            const ovCached = Math.min(dCached, cr.cached);
            const ovTot = Math.min(dTot, Math.max(ovIn + ovOut, cr.total));
            dIn -= ovIn;
            dOut -= ovOut;
            dCached -= ovCached;
            dTot = Math.max(dIn + dOut, dTot - ovTot);
            cr.input -= ovIn;
            cr.output -= ovOut;
            cr.cached -= ovCached;
            cr.total = Math.max(cr.input + cr.output, cr.total - ovTot);
            if (cr.input === 0 && cr.output === 0 && cr.cached === 0 && cr.total === 0) {
              delete lease.activeTurn.codexColdPreTotalCredit;
            }
          }
        }
      } else if (last) {
        dIn = readNum(last, "inputTokens", "input_tokens");
        dOut = readNum(last, "outputTokens", "output_tokens");
        dCached = readNum(last, "cachedInputTokens", "cached_input_tokens", "cachedTokens");
        dTot = Math.max(dIn + dOut, readNum(last, "totalTokens", "total_tokens"));
        // P1-07 + P0-R9-01 + P0-R10-02: Do NOT publish a partial `last` as a full cumulative watermark on a cold-resumed thread
        // still waiting for its first `total`; record the billed pre-total credit so a late covering `[U0, F]` never double-bills it!
        const awaitingColdTotal = Boolean(
          effectiveThreadId &&
          this.isCodexThreadColdResumed(lease, effectiveThreadId) &&
          !hasKnownBaseline(),
        );
        if (!lease.evictedCodexSubagents?.has(threadKey) && !awaitingColdTotal) {
          const prev = readBaseline();
          const nextSnap: CodexCumulativeSnapshot = {
            input: prev.input + dIn,
            output: prev.output + dOut,
            cached: prev.cached + dCached,
            total: prev.total + dTot,
          };
          turnPrevSnap = { ...prev };
          turnNextSnap = { ...nextSnap };
          writeBaseline(nextSnap);
        } else if (
          awaitingColdTotal &&
          !isSubagent &&
          !matchedCompleted &&
          lease.activeTurn &&
          !lease.activeTurn.flushed
        ) {
          if (!lease.activeTurn.codexColdPreTotalCredit) {
            lease.activeTurn.codexColdPreTotalCredit = {
              input: dIn,
              output: dOut,
              cached: dCached,
              total: dTot,
            };
          } else {
            lease.activeTurn.codexColdPreTotalCredit.input += dIn;
            lease.activeTurn.codexColdPreTotalCredit.output += dOut;
            lease.activeTurn.codexColdPreTotalCredit.cached += dCached;
            lease.activeTurn.codexColdPreTotalCredit.total += dTot;
          }
        }
      }

      let transfers: UsageAmendment[] = [];
      if (childOwner && turnNextSnap) {
        const actual = total
          ? {
              input: readNum(total, "inputTokens", "input_tokens"),
              output: readNum(total, "outputTokens", "output_tokens"),
              cached: readNum(total, "cachedInputTokens", "cached_input_tokens", "cachedTokens"),
              total: frameCurTot!,
            }
          : turnNextSnap;
        const increment = { input: dIn, output: dOut, cached: dCached, total: dTot };
        transfers = lease.codexChildOwners!.reconcile(lease, childOwner, actual, increment);
        ({ input: dIn, output: dOut, cached: dCached, total: dTot } = increment);
        turnNextSnap = childOwner.end;
      }

      // Subagent or last-only late usage delta matching a recently completed Codex turn.
      if (matchedCompleted) {
        const effCompTot =
          frameCurTot ??
          turnNextSnap?.total ??
          (matchedCompleted.contextHighWaterTotal ?? matchedCompleted.endCumulative.total) + dTot;
        const shouldUpdateCompCtx =
          lastCtx > 0 &&
          (matchedCompleted.contextHighWaterTotal === undefined ||
            effCompTot >= matchedCompleted.contextHighWaterTotal);
        if (shouldUpdateCompCtx) {
          matchedCompleted.contextHighWaterTotal = effCompTot;
        }
        if (dIn > 0 || dOut > 0 || dCached > 0 || dTot > 0) {
          if (!isSubagent && turnNextSnap) {
            matchedCompleted.endCumulative = {
              input: Math.max(matchedCompleted.endCumulative.input, turnNextSnap.input),
              output: Math.max(matchedCompleted.endCumulative.output, turnNextSnap.output),
              cached: Math.max(matchedCompleted.endCumulative.cached, turnNextSnap.cached),
              total: Math.max(matchedCompleted.endCumulative.total, turnNextSnap.total),
            };
          }
          if (isSubagent) {
            pricingCall = (matchedCompleted.codexPricingCalls ??=
              new CodexCallEvidence()).observeChild(
              threadKey,
              childOwner?.model?.name,
              dIn,
              dOut,
              dCached,
              last,
              notifTurnId,
            );
          }
          const stepSample = attributeStep(
            matchedCompleted.codexSteps,
            notifThreadId,
            notifTurnId,
            dOut,
            last,
            total,
          );
          const amendment: UsageAmendment = {
            recordId: matchedCompleted.usageRecordId,
            day: matchedCompleted.day,
            keyId: matchedCompleted.keyId,
            deltaInputTokens: dIn,
            deltaOutputTokens: dOut,
            deltaCachedTokens: dCached,
            deltaTotalTokens: dTot,
            ...(persistentKey && turnNextSnap
              ? { codexCheckpoints: { [persistentKey]: turnNextSnap } }
              : {}),
            ...(stepSample ? { stepSample } : {}),
            ...(pricingCall ? { pricingCall } : {}),
            ...(shouldUpdateCompCtx ? { contextTokens: lastCtx } : {}),
          };
          if (transfers.length)
            this.host.adminStore.amendUsageRecordsBatch([amendment, ...transfers]);
          else this.host.adminStore.amendUsageRecord(amendment);
          if (persistentKey && turnNextSnap) this.host.syncCodexMirror([persistentKey]);
        }
        return;
      }

      // P1-07: Do NOT create a phantom activeTurn on zero-delta historical replays (prevents stuck isLeaseBusy() and empty turns!)
      if (!lease.activeTurn && dIn === 0 && dOut === 0 && dCached === 0 && dTot === 0) {
        return;
      }
      if (!lease.activeTurn) {
        if (
          lease.pendingCodexTurn &&
          !lease.pendingCodexTurn.flushed &&
          !awaitingStart(lease.pendingCodexTurn)
        ) {
          const claimed = lease.pendingCodexTurn;
          delete lease.pendingCodexTurn;
          lease.activeTurn = claimed;
          if (notifTurnId && !claimed.nativeTurnId) claimed.nativeTurnId = notifTurnId;
        } else {
          // No recent completed turn matched on this lease, yet positive new usage arrived (e.g. passive/resumed upstream turn):
          // attach a passive tracker so genuine usage is never silently dropped.
          this.host.startLeaseTurn(
            lease,
            "",
            "codex",
            undefined,
            undefined,
            effectiveThreadId || primaryTid,
            false,
          );
        }
      }
      const turn = lease.activeTurn!;
      if (persistentKey && turnNextSnap && (dTot || dIn || dOut || dCached || coldResumedBase)) {
        (turn.codexCheckpoints ??= {})[persistentKey] = { ...turnNextSnap };
      }
      if (!isSubagent) {
        turn.codexUsageFrameCount = (turn.codexUsageFrameCount ?? 0) + 1;
        if (
          coldResumedBase &&
          turn.codexUsageFrameCount === 1 &&
          !turn.codexHasActualWorkEvidence &&
          turn.totalTokens === 0 &&
          turn.toolRpcCount === 0 &&
          turn.tools.size === 0
        ) {
          // P1-R11-01: First cold-resume full usage snapshot on an active turn with no work evidence yet is provisional
          // until confirmed by real output/tool evidence or non-usage-limit turn completion!
          turn.codexColdSingleUsageProvisional = true;
        } else if (turn.codexUsageFrameCount >= 2 || turn.codexHasActualWorkEvidence) {
          turn.codexColdSingleUsageProvisional = false;
        }
      }
      if (!isSubagent && turnPrevSnap && turnNextSnap) {
        if (!turn.codexStartCumulative || turn.codexBoundsUnconfirmed) {
          turn.codexStartCumulative = { ...turnPrevSnap };
        }
        const prevEnd = turn.codexBoundsUnconfirmed
          ? turn.codexStartCumulative
          : (turn.codexEndCumulative ?? turn.codexStartCumulative);
        turn.codexEndCumulative = {
          input: Math.max(prevEnd.input, turnNextSnap.input),
          output: Math.max(prevEnd.output, turnNextSnap.output),
          cached: Math.max(prevEnd.cached, turnNextSnap.cached),
          total: Math.max(prevEnd.total, turnNextSnap.total),
        };
        turn.codexBoundsUnconfirmed = false;
      }
      // P1-R8-03: Update `contextTokens` ONLY when this frame reaches/exceeds the cumulative high-water mark!
      if (lastCtx > 0) {
        const effTurnTot =
          frameCurTot ?? turnNextSnap?.total ?? (turn.codexContextHighWaterTotal ?? 0) + dTot;
        if (
          turn.codexContextHighWaterTotal === undefined ||
          effTurnTot >= turn.codexContextHighWaterTotal
        ) {
          turn.contextTokens = lastCtx;
          turn.codexContextHighWaterTotal = effTurnTot;
        }
      }
      if (isSubagent && (dIn || dOut || dCached)) {
        (turn.codexPricingCalls ??= new CodexCallEvidence()).observeChild(
          threadKey,
          childOwner?.model?.name,
          dIn,
          dOut,
          dCached,
          last,
          notifTurnId,
        );
      } else if (!isSubagent && last && !opts?.suppressContextUpdate) {
        (turn.codexPricingCalls ??= new CodexCallEvidence()).observe(threadKey, last, total);
      }
      if (!opts?.suppressContextUpdate)
        attributeStep(turn.codexSteps, notifThreadId, notifTurnId, dOut, last, total);
      turn.inputTokens += dIn;
      turn.outputTokens += dOut;
      turn.cachedTokens += dCached;
      turn.totalTokens += dTot;
      this.resumeProxyStream(lease, turn);
      return;
    }

    if (isSubagent) {
      const parent = childActive ? lease.activeTurn : childOwner?.receipt;
      if (
        parent &&
        notifThreadId &&
        notifTurnId &&
        (method === "item/agentMessage/delta" || method === "item/outputText/delta") &&
        (opts?.childObservedAt !== undefined || (typeof p.delta === "string" && p.delta)) &&
        typeof p.itemId === "string"
      ) {
        const steps = (parent.codexSteps ??= new CodexStepTracker());
        steps.delta(
          notifThreadId,
          notifTurnId,
          p.itemId,
          "subagent",
          typeof p.model === "string" ? p.model : (childOwner?.model?.name ?? ""),
          opts?.childObservedAt ?? Date.now(),
        );
      }
      // Do NOT let subagent messages overwrite or settle the primary turn! (Fixes P0-04!)
      return;
    }

    // P1-R2-02 + P0-R7-02 + P1-R7-03 + P1-R10-03:
    // Filter settled turns immediately; while a `turn/start` RPC awaits confirmation, allow candidate `item/*` and
    // `turn/completed` (even for IDs previously in `historicalCodexTurnIds`) to enter pending buffer until RPC resolves!
    if (this.isSettledCodexTurnId(lease, notifTurnId)) {
      return;
    }

    if (!matchesConfirmedActiveTurn) {
      const shouldBufferLifecycle =
        notifTurnId !== undefined
          ? this.hasAwaitingCodexRpcConfirm(lease)
          : awaitingStart(lease.activeTurn ?? lease.pendingCodexTurn);
      if (shouldBufferLifecycle) {
        const isWorkItem = isCodexWorkItem(method, p);
        if (
          method === "turn/completed" ||
          method === "error" ||
          method === "item/agentMessage/delta" ||
          method === "item/outputText/delta" ||
          method === "item/completed" ||
          isWorkItem
        ) {
          this.bufferUnattributedCodexEvent(lease, notifThreadId, notifTurnId, method, p);
        }
        return;
      }
      if (isHistoricalTurn) {
        return;
      }
      if (
        lease.activeTurn?.nativeTurnId &&
        notifTurnId &&
        lease.activeTurn.nativeTurnId !== notifTurnId
      ) {
        // Ignore stale item/completion notifications belonging to a different turnId
        return;
      }
    }

    if (method === "error") {
      if (
        lease.activeTurn &&
        !lease.activeTurn.flushed &&
        this.isCodexUsageLimitError(p.error ?? p)
      ) {
        lease.activeTurn.codexUsageLimitErrorSeen = true;
      }
      return;
    }

    if (isCodexWorkItem(method, p) && lease.activeTurn && !lease.activeTurn.flushed) {
      lease.activeTurn.codexHasActualWorkEvidence = true;
      lease.activeTurn.codexColdSingleUsageProvisional = false;
      this.resumeProxyStream(lease, lease.activeTurn);
    }

    if (method === "item/agentMessage/delta" || method === "item/outputText/delta") {
      if (typeof p.delta === "string") {
        const itemId = typeof p.itemId === "string" ? p.itemId : undefined;
        if (p.delta && itemId && notifThreadId && notifTurnId && lease.activeTurn) {
          const steps = (lease.activeTurn.codexSteps ??= new CodexStepTracker());
          steps.delta(
            notifThreadId,
            notifTurnId,
            itemId,
            "main",
            lease.activeTurn.model,
            Date.now(),
          );
        }
        if (!lease.runner) this.host.appendLeaseResponse(lease, p.delta, itemId);
      }
      return;
    }

    if (method === "item/completed") {
      const item =
        p.item && typeof p.item === "object" ? (p.item as Record<string, unknown>) : null;
      if (
        item &&
        (item.type === "agentMessage" || item.type === "assistantMessage") &&
        typeof item.text === "string" &&
        item.text
      ) {
        if (!lease.activeTurn)
          this.host.startLeaseTurn(lease, "", "codex", undefined, undefined, primaryTid, false);
        const itemId =
          typeof item.id === "string" ? item.id : `item_${lease.activeTurn!.itemTexts.size + 1}`;
        if (!lease.runner) this.host.setLeaseItemText(lease, itemId, item.text);
      }
      return;
    }

    if (method === "turn/completed") {
      if (
        !lease.activeTurn &&
        lease.pendingCodexTurn &&
        !lease.pendingCodexTurn.flushed &&
        notifTurnId
      ) {
        const claimed = lease.pendingCodexTurn;
        delete lease.pendingCodexTurn;
        lease.activeTurn = claimed;
        claimed.codexSubmission = "confirmed";
        claimed.nativeTurnId = notifTurnId;
        if (notifThreadId && !claimed.primaryThreadId) claimed.primaryThreadId = notifThreadId;
        this.initCodexTurnCumulativeBounds(lease, claimed);
        this.replayBufferedCodexTurn(lease, notifTurnId, claimed.primaryThreadId || primaryTid);
      } else if (
        lease.activeTurn &&
        !lease.activeTurn.flushed &&
        !lease.activeTurn.nativeTurnId &&
        notifTurnId
      ) {
        lease.activeTurn.codexSubmission = "confirmed";
        lease.activeTurn.nativeTurnId = notifTurnId;
        this.replayBufferedCodexTurn(
          lease,
          notifTurnId,
          lease.activeTurn.primaryThreadId || primaryTid,
        );
      }
      const rawStatus =
        typeof turnObj?.status === "string"
          ? turnObj.status
          : typeof p.status === "string"
            ? p.status
            : "completed";
      const status: "ok" | "error" | "interrupted" =
        rawStatus === "interrupted" || rawStatus === "cancelled"
          ? "interrupted"
          : rawStatus === "failed" || rawStatus === "error"
            ? "error"
            : "ok";
      const model = typeof turnObj?.model === "string" ? turnObj.model : undefined;
      const isUsageLimitFailure =
        status === "error" &&
        (this.isCodexUsageLimitError(turnObj?.error ?? p.error) ||
          Boolean(lease.activeTurn?.codexUsageLimitErrorSeen));
      if (isUsageLimitFailure && lease.activeTurn && !lease.activeTurn.flushed) {
        lease.activeTurn.codexUsageLimitErrorSeen = true;
        if (
          lease.activeTurn.codexColdSingleUsageProvisional &&
          !lease.activeTurn.codexHasActualWorkEvidence &&
          lease.activeTurn.toolRpcCount === 0 &&
          lease.activeTurn.tools.size === 0
        ) {
          // P1-R11-01: Cold-resume turn failed with upstream usage/spend limit without any actual model output or tool
          // evidence — preserve the established cumulative baseline and revoke the stale historical `last` delta!
          lease.activeTurn.inputTokens = 0;
          lease.activeTurn.outputTokens = 0;
          lease.activeTurn.cachedTokens = 0;
          lease.activeTurn.totalTokens = 0;
          delete lease.activeTurn.contextTokens;
          delete lease.activeTurn.codexContextHighWaterTotal;
          if (lease.activeTurn.codexEndCumulative) {
            lease.activeTurn.codexStartCumulative = { ...lease.activeTurn.codexEndCumulative };
            lease.activeTurn.codexStartProvisional = false;
          }
          lease.activeTurn.codexColdSingleUsageProvisional = false;
        }
      }
      if (lease.activeTurn) {
        lease.activeTurn.endReason =
          status === "ok" ? "completed" : status === "error" ? "provider_error" : "user_interrupt";
      }
      this.host.flushLeaseTurn(lease, status, model !== undefined ? { model } : {});
    }
  }

  private resumeProxyStream(lease: State, turn: ActiveTurnTracker): void {
    if (!lease.codexProxy || !turn.codexStartRecovery || !hasCodexWork(turn)) return;
    turn.codexStartRecovery.stop();
    delete turn.codexStartRecovery;
  }
}
