import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import type { UsageRefreshOptions } from "./snapshot.ts";

interface ReadRequest<Failure> {
  options: UsageRefreshOptions;
  waiters: number;
  readonly done: Deferred.Deferred<void, Failure>;
  worker?: Fiber.Fiber<void, Failure>;
}

/** The provider owns the work. Interrupting a single waiter never drops another caller's upgrade. */
export const makeUsageRefreshQueue = Effect.fn("UsageRefreshQueue.make")(function* <Failure>(
  read: (begin: Effect.Effect<UsageRefreshOptions>) => Effect.Effect<void, Failure>,
) {
  const scope = yield* Effect.scope;
  const serial = yield* Semaphore.make(1);
  let closed = false;
  let active: ReadRequest<Failure> | undefined;
  let pending: ReadRequest<Failure> | undefined;

  const reset = Effect.uninterruptible(
    Effect.gen(function* () {
      const previous = [pending, active];
      pending = undefined;
      active = undefined;
      for (const request of previous) {
        if (!request) continue;
        if (request.worker) yield* Fiber.interrupt(request.worker);
        yield* Deferred.succeed(request.done, undefined);
      }
    }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
    }).pipe(Effect.andThen(reset)),
  );

  function join(request: ReadRequest<Failure>) {
    request.waiters++;
    return Deferred.await(request.done).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          request.waiters--;
          if (request.waiters || Deferred.isDoneUnsafe(request.done)) return Effect.void;
          if (pending === request) pending = undefined;
          if (active === request) active = undefined;
          return request.worker ? Fiber.interrupt(request.worker) : Effect.void;
        }),
      ),
    );
  }

  const start = Effect.fn("UsageRefreshQueue.start")(function* (options: UsageRefreshOptions) {
    if (closed) return Effect.void;
    if (pending) {
      if (options.recoverFromFailedAt || (options.fresh && !pending.options.fresh)) {
        pending.options = options;
      }
      return join(pending);
    }
    // An ordinary fresh read can still return the failed Host cache.
    if (
      active &&
      (!options.fresh || active.options.fresh) &&
      (!options.recoverFromFailedAt ||
        active.options.recoverFromFailedAt === options.recoverFromFailedAt)
    ) {
      return join(active);
    }

    const request: ReadRequest<Failure> = { options, done: Deferred.makeUnsafe(), waiters: 0 };
    pending = request;
    // Consume the strongest request only after the provider's own write lock has been acquired.
    const begin = Effect.suspend(() => {
      if (pending !== request) return Effect.interrupt;
      pending = undefined;
      active = request;
      return Effect.succeed(request.options);
    });
    const finish = (exit: Exit.Exit<void, Failure>) => {
      if (pending === request) pending = undefined;
      if (active === request) active = undefined;
      const result = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? Exit.void : exit;
      return Deferred.done(request.done, result);
    };
    const worker = yield* serial
      .withPermits(1)(read(begin))
      .pipe(
        Effect.interruptible,
        Effect.onExit(finish),
        Effect.forkIn(scope, { startImmediately: true }),
      );
    request.worker = worker;
    // A closed scope can interrupt a fiber before it installs its exit handler.
    const immediate = worker.pollUnsafe();
    if (immediate) yield* finish(immediate);
    return join(request);
  }, Effect.uninterruptible);

  return { start, reset };
});
