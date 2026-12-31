import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as EffectAcpErrors from "effect-acp/errors";

export const ACP_BUSY_PROMPT_RETRY_INTERVAL: Duration.Input = "1 second";
export const ACP_PERMISSION_PROMPT_EMPTY_WAIT_LIMIT_MILLIS = 15_000;

// Antigravity rejects a concurrent session/prompt while the running prompt is waiting on a
// permission or question RPC (for example, during a remote auto-approval network round-trip).
const ACP_PERMISSION_BLOCKED_PROMPT_ERROR =
  /\bthe running prompt is waiting for a permission or question answer\b/iu;

// pi-agent-core agents (oh-my-pi) end a turn while background work runs and reject
// prompts until it finishes; the prompt is resent rather than failing the turn.
export function isAgentBusyPromptError(error: EffectAcpErrors.AcpError): boolean {
  return (
    error._tag === "AcpRequestError" && error.errorMessage.startsWith("Agent is already processing")
  );
}

export function isPermissionBlockedPromptError(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const candidate = cause as { readonly _tag?: unknown; readonly errorMessage?: unknown };
  return (
    candidate._tag === "AcpRequestError" &&
    typeof candidate.errorMessage === "string" &&
    ACP_PERMISSION_BLOCKED_PROMPT_ERROR.test(candidate.errorMessage)
  );
}

function permissionRetryDelayMillis(attempt: number): number {
  if (attempt <= 0) return 250;
  if (attempt === 1) return 500;
  return 1_000;
}

export type PromptNodeState<SettledStatus> =
  | { readonly _tag: "running" }
  | { readonly _tag: "parked"; readonly settle: Effect.Effect<void> }
  | { readonly _tag: "settled"; readonly status: SettledStatus }
  | { readonly _tag: "abandoned" };

export type RestoredPromptOwner<SettledStatus> = {
  readonly id: number;
  readonly state: Exclude<PromptNodeState<SettledStatus>, { readonly _tag: "abandoned" }>;
};

export interface PromptOwnership<SettledStatus> {
  readonly register: (options?: { readonly primary?: boolean }) => {
    readonly id: number;
    readonly parentId: number;
  };
  readonly seedSettledRoot: (status: SettledStatus) => void;
  readonly isOwner: (id: number) => boolean;
  readonly reclaimOwner: (id: number) => void;
  readonly markPrimaryResolved: () => void;
  readonly isPrimaryAwaitingOutcome: () => boolean;
  readonly activeCount: () => number;
  readonly markSettled: (id: number, status: SettledStatus) => void;
  readonly parkSettlement: (id: number, settle: Effect.Effect<void>) => void;
  readonly markAbandoned: (id: number) => boolean;
  readonly restorePreviousOwner: (
    id: number,
    options?: { readonly preserveParked?: boolean },
  ) => RestoredPromptOwner<SettledStatus> | undefined;
  readonly consumeParkedOwner: () => Effect.Effect<void> | undefined;
  readonly clear: () => void;
}

/**
 * Tracks per-prompt lifecycle and parent ownership across chained mid-turn steers so an
 * unaccepted steer hands settlement back to the nearest still-valid ancestor with that
 * ancestor's own settled or parked state intact.
 */
export function createPromptOwnership<SettledStatus>(): PromptOwnership<SettledStatus> {
  interface Node {
    readonly id: number;
    readonly parentId: number;
    readonly counted: boolean;
    state: PromptNodeState<SettledStatus>;
  }
  const nodes = new Map<number, Node>();
  let nextId = 0;
  let ownerId = 0;
  let count = 0;
  let primaryResolved = true;

  const markAbandoned = (id: number): boolean => {
    const node = nodes.get(id);
    if (node === undefined || node.state._tag === "abandoned") return false;
    node.state = { _tag: "abandoned" };
    if (node.counted) {
      count = Math.max(0, count - 1);
    }
    return true;
  };

  return {
    register: (options) => {
      const id = ++nextId;
      const parentId = ownerId;
      nodes.set(id, { id, parentId, counted: true, state: { _tag: "running" } });
      ownerId = id;
      count += 1;
      if (options?.primary === true) {
        primaryResolved = false;
      }
      return { id, parentId };
    },
    seedSettledRoot: (status) => {
      const id = ++nextId;
      nodes.set(id, { id, parentId: 0, counted: false, state: { _tag: "settled", status } });
      ownerId = id;
    },
    isOwner: (id) => ownerId === id,
    reclaimOwner: (id) => {
      const node = nodes.get(id);
      if (node !== undefined && node.state._tag === "running") {
        ownerId = id;
      }
    },
    markPrimaryResolved: () => {
      primaryResolved = true;
    },
    isPrimaryAwaitingOutcome: () => !primaryResolved,
    activeCount: () => count,
    markSettled: (id, status) => {
      const node = nodes.get(id);
      if (node !== undefined && node.state._tag !== "abandoned") {
        node.state = { _tag: "settled", status };
      }
    },
    parkSettlement: (id, settle) => {
      const node = nodes.get(id);
      if (node !== undefined && node.state._tag === "running") {
        node.state = { _tag: "parked", settle };
      }
    },
    markAbandoned,
    restorePreviousOwner: (id, options) => {
      markAbandoned(id);
      const start = nodes.get(id);
      let cursor = start?.parentId ?? 0;
      while (cursor > 0) {
        const candidate = nodes.get(cursor);
        if (candidate === undefined) return undefined;
        if (candidate.state._tag !== "abandoned") {
          ownerId = candidate.id;
          const state = candidate.state;
          if (state._tag === "parked" && options?.preserveParked !== true) {
            candidate.state = { _tag: "running" };
          }
          return { id: candidate.id, state };
        }
        cursor = candidate.parentId;
      }
      return undefined;
    },
    consumeParkedOwner: () => {
      const current = nodes.get(ownerId);
      if (current === undefined || current.state._tag !== "parked") return undefined;
      const settle = current.state.settle;
      current.state = { _tag: "running" };
      return settle;
    },
    clear: () => {
      primaryResolved = true;
      for (const node of nodes.values()) {
        if (node.state._tag === "parked") {
          node.state = { _tag: "abandoned" };
        }
      }
    },
  };
}

export interface PromptRetrySignal {
  readonly notify: Effect.Effect<void>;
  readonly awaitUntil: (predicate: Effect.Effect<boolean>) => Effect.Effect<void>;
}

/**
 * Lock-free condition waiter for ACP prompt retries.
 * Captures the current Deferred before evaluating the predicate so concurrent notifications
 * cannot be missed, rotates and resolves the waiter in one atomic sync step, and parks with
 * zero polling while waiting on open client requests.
 */
export const makePromptRetrySignal = Effect.fn("AcpPromptRetry.makeSignal")(function* () {
  let waiter = yield* Deferred.make<void>();
  const notify = Effect.sync(() => {
    const current = waiter;
    waiter = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(current, Exit.void);
  });
  const awaitUntil = Effect.fnUntraced(function* (predicate: Effect.Effect<boolean>) {
    while (true) {
      const current = waiter;
      if (yield* predicate) return;
      yield* Deferred.await(current);
    }
  });
  return { notify, awaitUntil } satisfies PromptRetrySignal;
});

export interface SendPromptWhenIdleOptions {
  readonly superseded?: () => boolean;
  readonly hasOpenClientRequests?: () => Effect.Effect<boolean>;
  readonly signal?: PromptRetrySignal;
  readonly onRetryStateChange?: (retrying: boolean) => void;
  readonly onAttemptStart?: () => void;
}

export function sendPromptWhenIdle<A>(
  turn: { readonly interrupted: boolean; readonly finalized: boolean },
  prompt: () => Effect.Effect<A, EffectAcpErrors.AcpError>,
  options?: SendPromptWhenIdleOptions,
): Effect.Effect<A, EffectAcpErrors.AcpError> {
  // A Stop or a prompt-steer can land during the wait, so both are rechecked before each resend.
  const stopped = () => turn.interrupted || turn.finalized || (options?.superseded?.() ?? false);
  const hasOpenClientRequests = options?.hasOpenClientRequests ?? (() => Effect.succeed(false));
  const signal = options?.signal;
  const setRetrying = (retrying: boolean) => {
    options?.onRetryStateChange?.(retrying);
  };

  const sleepOrStopped = (delay: Duration.Input): Effect.Effect<void> =>
    signal === undefined
      ? Effect.sleep(delay)
      : signal.awaitUntil(Effect.sync(stopped)).pipe(
          Effect.timeoutOrElse({
            duration: delay,
            orElse: () => Effect.void,
          }),
        );

  const waitUntilClientRequestsClear = (): Effect.Effect<void> =>
    signal !== undefined
      ? signal.awaitUntil(
          Effect.gen(function* () {
            if (stopped()) return true;
            return !(yield* hasOpenClientRequests());
          }),
        )
      : Effect.gen(function* () {
          while (!stopped() && (yield* hasOpenClientRequests())) {
            yield* Effect.sleep("250 millis");
          }
        });

  const waitForPermissionClear: (
    error: EffectAcpErrors.AcpError,
    emptyWaitDeadlineMillis: number | undefined,
    emptyAttempt: number,
  ) => Effect.Effect<A, EffectAcpErrors.AcpError> = Effect.fnUntraced(function* (
    error: EffectAcpErrors.AcpError,
    emptyWaitDeadlineMillis: number | undefined,
    emptyAttempt: number,
  ) {
    setRetrying(true);
    if (stopped()) return yield* error;
    if (yield* hasOpenClientRequests()) {
      yield* waitUntilClientRequestsClear();
      if (stopped()) return yield* error;
      return yield* attemptPrompt(undefined, 0);
    }
    const now = yield* Clock.currentTimeMillis;
    const deadline = emptyWaitDeadlineMillis ?? now + ACP_PERMISSION_PROMPT_EMPTY_WAIT_LIMIT_MILLIS;
    const remainingMillis = deadline - now;
    if (remainingMillis <= 0) return yield* error;
    const delayMillis = Math.min(permissionRetryDelayMillis(emptyAttempt), remainingMillis);
    yield* sleepOrStopped(Duration.millis(delayMillis));
    if (stopped()) return yield* error;
    if (yield* hasOpenClientRequests()) {
      return yield* waitForPermissionClear(error, undefined, 0);
    }
    if ((yield* Clock.currentTimeMillis) >= deadline) return yield* error;
    return yield* attemptPrompt(deadline, emptyAttempt + 1);
  });

  const attemptPrompt = (
    emptyWaitDeadlineMillis: number | undefined,
    emptyAttempt: number,
  ): Effect.Effect<A, EffectAcpErrors.AcpError> =>
    Effect.sync(() => {
      options?.onAttemptStart?.();
    }).pipe(
      Effect.andThen(prompt()),
      Effect.catchIf(
        (error) => isAgentBusyPromptError(error) && !stopped(),
        (error) =>
          Effect.sync(() => setRetrying(true)).pipe(
            Effect.andThen(sleepOrStopped(ACP_BUSY_PROMPT_RETRY_INTERVAL)),
            Effect.andThen(
              Effect.suspend(() => (stopped() ? Effect.fail(error) : attemptPrompt(undefined, 0))),
            ),
          ),
      ),
      Effect.catchIf(
        (error) => isPermissionBlockedPromptError(error) && !stopped(),
        (error) => waitForPermissionClear(error, emptyWaitDeadlineMillis, emptyAttempt),
      ),
    );

  return attemptPrompt(undefined, 0).pipe(Effect.ensuring(Effect.sync(() => setRetrying(false))));
}
