import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";

class CodexStartUnconfirmedError extends Schema.TaggedError<CodexStartUnconfirmedError>()(
  "CodexStartUnconfirmedError",
  {},
) {
  readonly outcomeUnconfirmed = true;
  override get message() {
    return "Codex turn/start outcome is unconfirmed. The request was not resubmitted.";
  }
}

const isStartUnconfirmed = Schema.is(CodexStartUnconfirmedError);

interface Lease {
  readonly leaseId: string;
  readonly leaseGeneration: number;
}

interface Start<Input> {
  readonly turnInput: Input;
  readonly attemptId: string;
  readonly threadId: string;
  readonly lease: Lease | undefined;
  readonly done: Deferred.Deferred<void>;
  readonly hasPrompt?: boolean;
  readonly clientId?: string;
}

interface NativeTurn {
  readonly id: string;
  readonly startedAt?: number | null;
  readonly status: string;
  readonly items: ReadonlyArray<{ readonly type: string; readonly clientId?: string | null }>;
}

export function outcomeUnconfirmed(error: unknown, depth = 0): boolean {
  if (depth > 8 || !error || typeof error !== "object") return false;
  if ("outcomeUnconfirmed" in error && error.outcomeUnconfirmed === true) return true;
  if ("data" in error && outcomeUnconfirmed(error.data, depth + 1)) return true;
  if ("cause" in error && outcomeUnconfirmed(error.cause, depth + 1)) return true;
  return false;
}

export function interruptOrCompleted<A, E, R>(
  request: Effect.Effect<A, E, R>,
  completion: Deferred.Deferred<void>,
) {
  // An unknown RPC outcome still goes through the caller's bounded terminal wait.
  return request.pipe(
    Effect.asVoid,
    Effect.catchIf(outcomeUnconfirmed, () => Effect.void),
    Effect.raceFirst(Deferred.await(completion)),
  );
}

/** One coordinator per app-server session. Only the proxy's verified replay can advance a lease. */
export function makeCodexStartCoordinator<Input extends { readonly attemptId: string }>(
  lease?: Lease,
  retire?: (error: CodexStartUnconfirmedError) => Effect.Effect<unknown>,
) {
  const lanes = new Map<
    string,
    {
      readonly lock: Semaphore.Semaphore;
      readonly registered: Set<string>;
      pending?: Start<Input>;
      interrupted?: Start<Input>;
    }
  >();

  function laneFor(threadId: string) {
    let lane = lanes.get(threadId);
    if (!lane) {
      lane = { lock: Semaphore.makeUnsafe(1), registered: new Set() };
      lanes.set(threadId, lane);
    }
    return lane;
  }

  function arm(threadId: string, turnInput: Input, hasPrompt?: boolean, clientId?: string) {
    const lane = laneFor(threadId);
    if (lane.pending) throw new Error("Concurrent Codex start on the same thread");
    delete lane.interrupted;
    const start: Start<Input> = {
      threadId,
      turnInput,
      attemptId: turnInput.attemptId,
      lease: lease && { leaseId: lease.leaseId, leaseGeneration: lease.leaseGeneration },
      done: Deferred.makeUnsafe(),
      ...(hasPrompt === undefined ? {} : { hasPrompt }),
      ...(clientId === undefined ? {} : { clientId }),
    };
    lane.pending = start;
    return start;
  }

  function matches(start: Start<Input>, turnId: string) {
    const lane = lanes.get(start.threadId);
    return (
      lane?.pending === start &&
      start.attemptId === start.turnInput.attemptId &&
      !lane.registered.has(turnId) &&
      (!start.lease ||
        (lease?.leaseId === start.lease.leaseId &&
          lease.leaseGeneration >= start.lease.leaseGeneration))
    );
  }

  const registered = Effect.fn("CodexStartCoordinator.registered")(function* (
    threadId: string,
    turnInput: Input,
    turnId: string,
  ) {
    const lane = laneFor(threadId);
    lane.registered.add(turnId);
    if (lane.interrupted?.turnInput === turnInput) delete lane.interrupted;
    const start = lane.pending;
    if (start?.turnInput !== turnInput) return;
    delete lane.pending;
    yield* Deferred.succeed(start.done, undefined);
  });

  function run<A, E, R>(threadId: string, turnInput: Input, work: Effect.Effect<A, E, R>) {
    const lane = laneFor(threadId);
    return lane.lock.withPermits(1)(
      Effect.gen(function* () {
        if (lane.pending) yield* Deferred.await(lane.pending.done);
        return yield* work.pipe(
          Effect.onExit((exit) => {
            const start = lane.pending;
            if (start?.turnInput !== turnInput || Exit.isSuccess(exit)) return Effect.void;
            delete lane.pending;
            const release = Deferred.succeed(start.done, undefined);
            const cause = Cause.squash(exit.cause);
            if (
              retire &&
              start.hasPrompt !== undefined &&
              lane.interrupted !== start &&
              (Exit.hasInterrupts(exit) || outcomeUnconfirmed(cause))
            ) {
              return retire(
                isStartUnconfirmed(cause) ? cause : new CodexStartUnconfirmedError(),
              ).pipe(Effect.ensuring(release));
            }
            return release;
          }),
        );
      }),
    );
  }

  function notification(
    threadId: string,
    turnId: string,
    attemptId?: string,
    items?: NativeTurn["items"],
  ) {
    const lane = lanes.get(threadId);
    if (lane?.registered.has(turnId)) return "duplicate";
    const start = lane?.pending ?? lane?.interrupted;
    if (!start) return undefined;
    const clientId = items?.find((item) => item.type === "userMessage")?.clientId;
    if (
      attemptId !== start.attemptId ||
      (clientId && start.clientId && clientId !== start.clientId)
    )
      return "duplicate";
    return lane?.interrupted === start || matches(start, turnId) ? start : "duplicate";
  }

  // A local Stop may overtake turn/started. Keep attribution for Stop, never a lock or a read target.
  function interruptLocalRequest(start: Start<Input>) {
    return Effect.sync(() => {
      const lane = lanes.get(start.threadId);
      if (lane?.pending === start) lane.interrupted = start;
    });
  }

  function bind<A, E, R>(
    permit: Semaphore.Semaphore,
    register: (
      start: Start<Input>,
      turn: Pick<NativeTurn, "id" | "startedAt" | "status">,
    ) => Effect.Effect<A, E, R>,
    completed: (event: CodexSchema.V2TurnCompletedNotification) => Effect.Effect<void>,
  ) {
    const accept = (start: Start<Input>, turn: Pick<NativeTurn, "id" | "startedAt" | "status">) =>
      permit.withPermits(1)(
        Effect.suspend(() =>
          matches(start, turn.id)
            ? register(start, turn).pipe(Effect.as(true))
            : Effect.succeed(false),
        ),
      );
    const fromRead = (
      start: Start<Input> | undefined,
      thread: Pick<CodexSchema.V2ThreadReadResponse["thread"], "id" | "turns">,
    ) =>
      reconcile(start, thread, (pending, turn) =>
        accept(pending, turn).pipe(
          Effect.flatMap((accepted) =>
            accepted && turn.status !== "inProgress"
              ? completed({ threadId: thread.id, turn })
              : Effect.void,
          ),
        ),
      );
    return { accept, fromRead };
  }

  function reconcile<T extends NativeTurn, A, E, R>(
    start: Start<Input> | undefined,
    thread: { readonly id: string; readonly turns: readonly T[] },
    register: (start: Start<Input>, turn: T) => Effect.Effect<A, E, R>,
  ) {
    return Effect.suspend(() => {
      if (!start || thread.id !== start.threadId) return Effect.void;
      const candidates = thread.turns.filter((turn) => {
        const clientId = turn.items.find((item) => item.type === "userMessage")?.clientId;
        if (clientId && start.clientId) return clientId === start.clientId;
        return turn.status === "inProgress";
      });
      const turn = candidates.length === 1 ? candidates[0] : undefined;
      if (!turn || !matches(start, turn.id)) return Effect.void;
      return register(start, turn).pipe(Effect.asVoid);
    });
  }

  function recover<T extends NativeTurn, E, F, R>(
    start: Start<Input>,
    read: Effect.Effect<
      { readonly thread: { readonly id: string; readonly turns: readonly T[] } },
      E
    >,
    onRead: (thread: {
      readonly id: string;
      readonly turns: readonly T[];
    }) => Effect.Effect<void, F, R>,
    terminated: Effect.Effect<never, E>,
  ) {
    const unconfirmed = () => Effect.fail(new CodexStartUnconfirmedError());
    const confirmed = Deferred.await(start.done);
    // Reconnect can expose an empty or stale snapshot before the turn becomes visible.
    // Race replay against reads and backoff, never against processing a recovered terminal.
    return Effect.gen(function* () {
      for (let attempt = 0; attempt < 6; attempt++) {
        if (attempt > 0) yield* confirmed.pipe(Effect.timeoutOption(250 * 2 ** (attempt - 1)));
        if (Deferred.isDoneUnsafe(start.done)) return;
        const snapshot = yield* read.pipe(
          Effect.timeout("5 seconds"),
          Effect.catch(() => Effect.logWarning("Codex thread read failed during start recovery")),
          Effect.raceFirst(confirmed),
        );
        if (snapshot) yield* onRead(snapshot.thread);
        if (Deferred.isDoneUnsafe(start.done)) return;
      }
      return yield* unconfirmed();
    }).pipe(
      Effect.raceFirst(terminated),
      Effect.timeoutOrElse({ duration: "30 seconds", orElse: unconfirmed }),
    );
  }

  return {
    arm,
    run,
    registered,
    matches,
    notification,
    interruptLocalRequest,
    notificationAttempt: (threadId: string) => {
      const lane = lanes.get(threadId);
      return (lane?.pending ?? lane?.interrupted)?.attemptId;
    },
    bind,
    recover,
    pending: (threadId: string) => lanes.get(threadId)?.pending,
  };
}
