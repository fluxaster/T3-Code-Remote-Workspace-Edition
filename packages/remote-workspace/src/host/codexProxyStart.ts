import { CodexStartRecovery, hasCodexWork, identifySubmittedTurn } from "./codexStartRecovery.ts";
import type { CodexTurnTracker } from "./codexTurnTracking.ts";
import type { ActiveLease, ActiveTurnTracker } from "./serverTypes.ts";

/** Serialize the RPC decisions. A failed reply releases this queue, while
 * the lease's unconfirmed tracker still owns the execution slot. */
export async function reserveCodexStart(lease: ActiveLease): Promise<() => void> {
  const previous = lease.codexTurnStartChain;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  lease.codexTurnStartChain = gate;
  await previous;
  return () => {
    if (lease.codexTurnStartChain === gate) delete lease.codexTurnStartChain;
    release();
  };
}

export function awaitingProxyOutcome(lease: ActiveLease): boolean {
  return [lease.activeTurn, lease.pendingCodexTurn].some(
    (turn) =>
      turn && !turn.flushed && (turn.codexSubmission === "unconfirmed" || turn.codexStartRecovery),
  );
}

/** Never replay turn/start. A late ACK or thread/read can identify a turn,
 * but only the event stream or an accounted terminal result retires recovery. */
export function recoverProxyStart(
  lease: ActiveLease,
  turn: ActiveTurnTracker,
  tracker: CodexTurnTracker,
  expire: () => void,
): void {
  const proxy = lease.codexProxy;
  const ownsSlot = () =>
    !lease.destroyed &&
    !turn.flushed &&
    lease.codexProxy === proxy &&
    (lease.activeTurn === turn || lease.pendingCodexTurn === turn);
  if (!proxy || !ownsSlot()) return;
  tracker.resolveStart(lease, turn, "unconfirmed");
  if (!ownsSlot() || turn.codexStartRecovery || hasCodexWork(turn)) return;

  const threadId = turn.primaryThreadId || proxy.primaryProviderThreadId;
  const retired = {
    has: (id: string) =>
      Boolean(
        lease.settledCodexTurnIds?.has(id) ||
        lease.historicalCodexTurnIds?.has(id) ||
        lease.deferredHistoricalCodexTurnIds?.has(id) ||
        (lease.activeTurn !== turn && lease.activeTurn?.nativeTurnId === id),
      ),
  };
  const current = (): boolean => ownsSlot() && turn.codexStartRecovery === recovery;
  const bind = (id: string) => {
    if (!current() || turn.nativeTurnId || retired.has(id)) return;
    tracker.resolveStart(lease, turn, "unconfirmed", id);
  };
  const check = async () => {
    if (!current() || !threadId) return;
    const result = await proxy.forwardRequest(
      "thread/read",
      { threadId, includeTurns: true },
      5000,
    );
    if (!current()) return;
    const found = identifySubmittedTurn(result, threadId, turn.nativeTurnId ?? "", retired);
    if (!found) return;
    if (found.status === "inProgress") bind(found.id);
    else if (turn.totalTokens && ["completed", "interrupted", "failed"].includes(found.status)) {
      tracker.observeCodexNotification(lease, "turn/completed", { threadId, turn: found });
    }
  };
  const release = proxy.observeLateStart?.(bind, () => {
    if (current() && turn.codexSubmission === "unconfirmed" && !hasCodexWork(turn)) {
      tracker.resolveStart(lease, turn, "not_submitted");
    }
  });
  const recovery = new CodexStartRecovery(
    () => {
      if (!current()) return;
      if (!hasCodexWork(turn)) return expire();
      delete turn.codexStartRecovery;
    },
    check,
    release,
  );
  turn.codexStartRecovery = recovery;
}
