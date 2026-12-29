import { expect, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { makeTracker } from "./WaitCycleTracker.ts";

const endpoint = (id: string) => ({
  threadId: ThreadId.make(id),
  runId: RunId.make(`run:${id}`),
  environmentId: EnvironmentId.make("local"),
});

it.effect(
  "refuses self, reciprocal and three-way waits, keeping independent runs and parallel callers separate",
  () =>
    Effect.gen(function* () {
      const waits = makeTracker();
      const source = endpoint("source");
      const middle = endpoint("middle");
      const target = endpoint("target");
      const block = Deferred.make<void>();
      const waiting = yield* block;
      const edge = waits.around(
        source,
        middle,
        Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const first = yield* edge.pipe(Effect.forkChild);
      yield* Deferred.await(waiting);
      const duplicate = yield* Deferred.make<void>();
      const second = yield* waits
        .around(
          source,
          middle,
          Deferred.succeed(duplicate, undefined).pipe(Effect.andThen(Effect.never)),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(duplicate);
      yield* Fiber.interrupt(first);
      expect((yield* waits.around(source, source, Effect.never).pipe(Effect.flip)).reasonCode).toBe(
        "WAIT_SELF",
      );
      expect((yield* waits.around(middle, source, Effect.never).pipe(Effect.flip)).reasonCode).toBe(
        "WAIT_CYCLE_DETECTED",
      );
      const cycle = yield* waits
        .around(middle, target, waits.around(target, source, Effect.never))
        .pipe(Effect.flip);
      expect(cycle.reasonCode).toBe("WAIT_CYCLE_DETECTED");
      expect(cycle.nextActions?.length).toBeGreaterThan(0);
      yield* waits.around(middle, { ...source, runId: RunId.make("previous") }, Effect.void);
      yield* waits.around(
        middle,
        { ...source, environmentId: EnvironmentId.make("other") },
        Effect.void,
      );
      yield* Fiber.interrupt(second);
      yield* waits.around(middle, source, Effect.void);
      const timeout = yield* edge.pipe(Effect.timeoutOption(100), Effect.forkChild);
      yield* TestClock.adjust(100);
      yield* Fiber.join(timeout);
      yield* waits.around(middle, source, Effect.void);
    }),
);
