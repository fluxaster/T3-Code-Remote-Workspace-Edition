import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  createPromptOwnership,
  isPermissionBlockedPromptError,
  makePromptRetrySignal,
  sendPromptWhenIdle,
} from "./promptRetry.ts";

const PERMISSION_BLOCKED_MESSAGE =
  "Can't add this prompt to session e7add9b4-45dd-41f2-8794-83b64c04d374: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again";

describe("promptRetry", () => {
  it("recognizes Antigravity permission-blocked AcpRequestError and ignores unrelated errors", () => {
    assert.isTrue(
      isPermissionBlockedPromptError(
        EffectAcpErrors.AcpRequestError.internalError(PERMISSION_BLOCKED_MESSAGE),
      ),
    );
    assert.isFalse(
      isPermissionBlockedPromptError(
        EffectAcpErrors.AcpRequestError.internalError("Agent is already processing."),
      ),
    );
    assert.isFalse(isPermissionBlockedPromptError(new Error(PERMISSION_BLOCKED_MESSAGE)));
  });

  it.effect("retries an in-flight permission-blocked prompt after 250ms and succeeds", () =>
    Effect.gen(function* () {
      const signal = yield* makePromptRetrySignal();
      let calls = 0;
      const firstRejected = yield* Deferred.make<void>();
      const fiber = yield* sendPromptWhenIdle(
        { interrupted: false, finalized: false },
        () =>
          Effect.suspend(() => {
            calls += 1;
            if (calls === 1) {
              return Deferred.succeed(firstRejected, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    EffectAcpErrors.AcpRequestError.internalError(PERMISSION_BLOCKED_MESSAGE),
                  ),
                ),
              );
            }
            return Effect.succeed("ok");
          }),
        { signal, hasOpenClientRequests: () => Effect.succeed(false) },
      ).pipe(Effect.forkChild);

      yield* Deferred.await(firstRejected);
      assert.equal(calls, 1);
      yield* TestClock.adjust("250 millis");
      assert.equal(yield* Fiber.join(fiber), "ok");
      assert.equal(calls, 2);
    }),
  );

  it.effect(
    "parks without sending RPCs while client permission requests are open, then retries immediately on clear",
    () =>
      Effect.gen(function* () {
        const signal = yield* makePromptRetrySignal();
        let openRequests = true;
        let calls = 0;
        const firstRejected = yield* Deferred.make<void>();
        const fiber = yield* sendPromptWhenIdle(
          { interrupted: false, finalized: false },
          () =>
            Effect.suspend(() => {
              calls += 1;
              if (calls === 1) {
                return Deferred.succeed(firstRejected, undefined).pipe(
                  Effect.andThen(
                    Effect.fail(
                      EffectAcpErrors.AcpRequestError.internalError(PERMISSION_BLOCKED_MESSAGE),
                    ),
                  ),
                );
              }
              return Effect.succeed("delivered");
            }),
          { signal, hasOpenClientRequests: () => Effect.sync(() => openRequests) },
        ).pipe(Effect.forkChild);

        yield* Deferred.await(firstRejected);
        // Even across a full hour of user think time, zero extra RPCs are sent.
        yield* TestClock.adjust("1 hour");
        assert.equal(calls, 1);

        openRequests = false;
        yield* signal.notify;
        assert.equal(yield* Fiber.join(fiber), "delivered");
        assert.equal(calls, 2);
      }),
  );

  it.effect(
    "holds off instead of sending a doomed RPC if a client request arrives during backoff sleep",
    () =>
      Effect.gen(function* () {
        const signal = yield* makePromptRetrySignal();
        let openRequests = false;
        let calls = 0;
        const firstRejected = yield* Deferred.make<void>();
        const fiber = yield* sendPromptWhenIdle(
          { interrupted: false, finalized: false },
          () =>
            Effect.suspend(() => {
              calls += 1;
              if (calls === 1) {
                return Deferred.succeed(firstRejected, undefined).pipe(
                  Effect.andThen(
                    Effect.fail(
                      EffectAcpErrors.AcpRequestError.internalError(PERMISSION_BLOCKED_MESSAGE),
                    ),
                  ),
                );
              }
              return Effect.succeed("delivered-after-approval");
            }),
          { signal, hasOpenClientRequests: () => Effect.sync(() => openRequests) },
        ).pipe(Effect.forkChild);

        yield* Deferred.await(firstRejected);
        // Permission request arrives from remote host during the 250ms backoff window.
        openRequests = true;
        yield* TestClock.adjust("250 millis");
        yield* TestClock.adjust("10 minutes");
        assert.equal(calls, 1);

        openRequests = false;
        yield* signal.notify;
        assert.equal(yield* Fiber.join(fiber), "delivered-after-approval");
        assert.equal(calls, 2);
      }),
  );

  it.effect("stops retrying after the 15s empty-wait ceiling when no client request exists", () =>
    Effect.gen(function* () {
      const signal = yield* makePromptRetrySignal();
      let calls = 0;
      const fiber = yield* sendPromptWhenIdle(
        { interrupted: false, finalized: false },
        () =>
          Effect.suspend(() => {
            calls += 1;
            return Effect.fail(
              EffectAcpErrors.AcpRequestError.internalError(PERMISSION_BLOCKED_MESSAGE),
            );
          }),
        { signal, hasOpenClientRequests: () => Effect.succeed(false) },
      ).pipe(Effect.forkChild);

      yield* TestClock.adjust("20 seconds");
      const exit = yield* Fiber.await(fiber);
      assert.isTrue(Exit.isFailure(exit));
      // 1 initial + 16 bounded backoff retries before hitting the 15,000ms deadline.
      assert.equal(calls, 17);
    }),
  );

  it.effect(
    "counts RPC latency toward the 15s empty-wait ceiling and launches no RPC at or after deadline",
    () =>
      Effect.gen(function* () {
        const signal = yield* makePromptRetrySignal();
        let calls = 0;
        let finished = false;
        const fiber = yield* sendPromptWhenIdle(
          { interrupted: false, finalized: false },
          () =>
            Effect.sleep("228 millis").pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  calls += 1;
                  return Effect.fail(
                    EffectAcpErrors.AcpRequestError.internalError(PERMISSION_BLOCKED_MESSAGE),
                  );
                }),
              ),
            ),
          { signal, hasOpenClientRequests: () => Effect.succeed(false) },
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              finished = true;
            }),
          ),
          Effect.forkChild,
        );

        // First rejection happens at 228ms; deadline is 15,228ms. Must finish by 15,228ms with no extra RPC.
        yield* TestClock.adjust("15228 millis");
        assert.isTrue(finished);
        const exit = yield* Fiber.await(fiber);
        assert.isTrue(Exit.isFailure(exit));
        assert.isBelow(calls, 15);
      }),
  );

  it("PromptOwnership preserves ancestor settled status across chained steers and decrements activeCount once per abandoned prompt", () => {
    const ownership = createPromptOwnership<"completed" | "failed" | "cancelled" | null>();
    const a = ownership.register();
    ownership.markSettled(a.id, "completed");
    const b = ownership.register();
    const c = ownership.register();
    assert.equal(ownership.activeCount(), 3);

    assert.isTrue(ownership.markAbandoned(b.id));
    assert.isFalse(ownership.markAbandoned(b.id));
    assert.equal(ownership.activeCount(), 2);

    const restored = ownership.restorePreviousOwner(c.id);
    assert.equal(ownership.activeCount(), 1);
    assert.deepEqual(restored, { id: a.id, state: { _tag: "settled", status: "completed" } });
    assert.isTrue(ownership.isOwner(a.id));
  });

  it.effect("wakes immediately without waiting for backoff when interrupted or superseded", () =>
    Effect.gen(function* () {
      const signal = yield* makePromptRetrySignal();
      const turn = { interrupted: false, finalized: false };
      let calls = 0;
      const firstRejected = yield* Deferred.make<void>();
      const fiber = yield* sendPromptWhenIdle(
        turn,
        () =>
          Effect.suspend(() => {
            calls += 1;
            return Deferred.succeed(firstRejected, undefined).pipe(
              Effect.andThen(
                Effect.fail(
                  EffectAcpErrors.AcpRequestError.internalError(PERMISSION_BLOCKED_MESSAGE),
                ),
              ),
            );
          }),
        { signal, hasOpenClientRequests: () => Effect.succeed(false) },
      ).pipe(Effect.forkChild);

      yield* Deferred.await(firstRejected);
      turn.interrupted = true;
      yield* signal.notify;
      const exit = yield* Fiber.await(fiber);
      assert.isTrue(Exit.isFailure(exit));
      assert.equal(calls, 1);
    }),
  );
});
