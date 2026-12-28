import { CodexTurnTracker, type CodexState } from "./codexTurnTracking.ts";
import { codexChildDeclaration } from "./codexChildTurns.ts";
import { newTurn, rememberCodexTurn } from "./turnState.ts";
import type { ActiveTurnTracker } from "./serverTypes.ts";
import type { UsageAmendment } from "./usageLedgerJournal.ts";

export interface CodexRunnerMeter {
  begin?(turnId: string, threadId: string, model: string): void;
  observe(method: string, params: Record<string, unknown>): void;
  current(): ActiveTurnTracker | undefined;
  complete?(status: "completed" | "interrupted" | "failed"): void;
}

/** Consumers running an app-server without a Host use the same accounting engine in memory. */
export class StandaloneCodexMeter implements CodexRunnerMeter {
  private readonly state: CodexState;
  private readonly tracker: CodexTurnTracker<CodexState>;
  private readonly corrected: (amendments: readonly UsageAmendment[]) => void;

  constructor(accountId: string, corrected: (amendments: readonly UsageAmendment[]) => void) {
    this.state = { engine: "codex", accountId };
    this.corrected = corrected;
    this.tracker = new CodexTurnTracker<CodexState>({
      adminStore: {
        amendUsageRecordsBatch: (items) => this.amend(items),
        amendUsageRecord: (item) => this.amend([item]),
        recordCodexAnchor() {},
        codexBaselineStatus: () => "ready",
        codexCheckpoint: () => undefined,
        stageCodexChild() {
          throw new Error("Standalone meter has no pending baselines");
        },
        cancelBillableTurn: () => {
          delete this.state.activeTurn;
        },
      },
      codexCumulativeBaselineByNativeThread: new Map(),
      syncCodexMirror() {},
      startLeaseTurn: () => {
        throw new Error("Codex notification arrived without a running turn");
      },
      flushLeaseTurn: () => {
        throw new Error("Runner completion must be bound to the logical turn");
      },
      setLeaseItemText() {},
      appendLeaseResponse() {},
    });
  }

  private amend(items: readonly UsageAmendment[]) {
    this.corrected(items);
    return { ok: true, durable: true };
  }

  begin(turnId: string, threadId: string, model: string): void {
    const turn = newTurn(turnId, false, "", model, false, threadId);
    this.state.runner = { providerThreadId: threadId };
    this.state.activeTurn = turn;
    this.tracker.initCodexTurnCumulativeBounds(this.state, turn);
  }

  current() {
    return this.state.activeTurn;
  }

  observe(method: string, params: Record<string, unknown>): void {
    if (
      !this.current() &&
      method !== "thread/tokenUsage/updated" &&
      method !== "thread/started" &&
      !codexChildDeclaration(params) &&
      params.threadId === this.state.runner?.providerThreadId
    )
      return;
    this.tracker.observeCodexNotification(this.state, method, params);
  }

  complete(status: "completed" | "interrupted" | "failed"): void {
    const turn = this.current();
    if (!turn) return;
    turn.flushed = true;
    const thread = turn.primaryThreadId;
    const now = Date.now();
    const receipt = { id: turn.billableTurnId!, day: new Date(now).toISOString().slice(0, 10) };
    rememberCodexTurn(
      this.state,
      turn,
      thread,
      this.tracker.readCurrentCodexThreadBaseline(this.state, thread),
      status === "completed" ? "ok" : status === "failed" ? "error" : "interrupted",
      "",
      receipt,
      now,
    );
    delete this.state.activeTurn;
  }
}
