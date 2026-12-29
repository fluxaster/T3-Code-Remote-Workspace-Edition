export function isCodexWorkItem(method: string, params: Record<string, unknown>): boolean {
  const item = params.item as { type?: unknown } | undefined;
  const type = item?.type ?? params.itemType;
  return method.startsWith("item/") && type !== "userMessage" && type !== "user_message";
}

export function hasCodexWork(turn?: {
  totalTokens: number;
  codexHasActualWorkEvidence?: boolean;
}): boolean {
  return Boolean(turn && (turn.totalTokens > 0 || turn.codexHasActualWorkEvidence));
}

/** Work alone cannot retire a lost start. Only complete a known turn whose
 * usage has been observed on the event stream, never a historical sibling. */
export function confirmsCodexTerminal(
  nativeId: string | undefined,
  found: { id: string; status: string },
  turn?: { totalTokens: number; codexUsageFrameCount?: number },
): boolean {
  return (
    found.id === nativeId &&
    !!turn &&
    (turn.totalTokens > 0 || !!turn.codexUsageFrameCount) &&
    ["completed", "interrupted", "cancelled", "failed", "error"].includes(found.status)
  );
}

type Submission = "not_submitted" | "submitted" | "outcome_unconfirmed";

/** Keep the same evidence on the local error and its JSON-RPC data payload. */
export function codexRpcFailure(error: unknown, submission: Submission) {
  const cause = error as { code?: unknown; message?: unknown } | null;
  const data = { submission, outcomeUnconfirmed: submission === "outcome_unconfirmed" };
  return {
    code: typeof cause?.code === "number" ? cause.code : -32000,
    message: typeof cause?.message === "string" ? cause.message : String(error),
    ...data,
    data,
  };
}

export function codexOutcomeUnconfirmed(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const failure = error as {
    submission?: Submission;
    outcomeUnconfirmed?: boolean;
    data?: { submission?: Submission; outcomeUnconfirmed?: boolean };
    code?: string | number;
    message?: string;
  };
  if (typeof failure.outcomeUnconfirmed === "boolean") return failure.outcomeUnconfirmed;
  if (typeof failure.data?.outcomeUnconfirmed === "boolean") return failure.data.outcomeUnconfirmed;
  const submission = failure.submission ?? failure.data?.submission;
  if (submission === "not_submitted" || submission === "submitted") return false;
  if (submission === "outcome_unconfirmed") return true;
  if (typeof failure.code === "number" && failure.code <= -32600 && failure.code >= -32602)
    return false;
  return (
    /^(?:EPIPE|ECONNRESET|ETIMEDOUT|ENOTCONN)$/.test(String(failure.code)) ||
    /\b(?:timeout|timed out|disconnect(?:ed)?|closed|exited)\b/i.test(failure.message ?? "")
  );
}

/** Probe a submitted turn without replaying the request. The deadline runs
 * independently of the probes, including when the transport stops replying. */
export class CodexStartRecovery {
  private readonly onStop?: (() => void) | undefined;
  private readonly timers: NodeJS.Timeout[] = [];
  private stopped = false;

  constructor(expire: () => void, check?: () => Promise<void>, onStop?: (() => void) | undefined) {
    this.onStop = onStop;
    if (check) {
      for (const delay of [15_000, 60_000]) {
        this.timers.push(
          setTimeout(() => {
            if (!this.stopped)
              void check().catch((error: unknown) => {
                if (!this.stopped)
                  console.warn("[codex] turn status check failed", (error as Error).name);
              });
          }, delay).unref(),
        );
      }
    }
    this.timers.push(
      setTimeout(() => {
        if (this.stopped) return;
        this.stop();
        expire();
      }, 120_000).unref(),
    );
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.length = 0;
    this.onStop?.();
  }
}

/** Only a matching thread and an unambiguous new turn may resolve a lost reply. */
export function identifySubmittedTurn(
  response: unknown,
  threadId: string,
  nativeId: string,
  retired: { has(id: string): boolean },
) {
  const thread = (response as { thread?: { id?: string; turns?: unknown[] } } | undefined)?.thread;
  if (thread?.id !== threadId || !Array.isArray(thread.turns)) return;
  const candidates = thread.turns.filter((value): value is { id: string; status: string } => {
    const turn = value as { id?: string; status?: string } | null;
    return (
      typeof turn?.id === "string" &&
      !!turn.id &&
      typeof turn.status === "string" &&
      (nativeId ? turn.id === nativeId : !retired.has(turn.id))
    );
  });
  return candidates.length === 1 ? candidates[0] : undefined;
}
