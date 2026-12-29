import type { EnvironmentId, OrchestratorMcpFailure, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { failure, threadManagementFailure } from "./CollaborationErrorMapper.ts";

export interface Endpoint {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId?: RunId | null | undefined;
}
interface Edge {
  readonly source: Endpoint;
  readonly target: Endpoint;
}

// A peer can identify a thread without advertising the live run's id.
const matches = (left: Endpoint, right: Endpoint) =>
  left.environmentId === right.environmentId &&
  left.threadId === right.threadId &&
  (left.runId == null || right.runId == null || left.runId === right.runId);

const refusal = (self: boolean) =>
  failure(
    "invalid_request",
    self ? "This run would wait for itself." : "The wait would create a cycle.",
    self ? "WAIT_SELF" : "WAIT_CYCLE_DETECTED",
    {
      stage: "wait",
      nextActions: [
        "Return to the current turn and use the completion notification.",
        "Send a follow-up with t3_thread_send.",
      ],
    },
  );

export function makeTracker() {
  const edges = new Set<Edge>();
  function reaches(start: Endpoint, end: Endpoint) {
    const todo = [start];
    const visited = new Set<Edge>();
    while (todo.length) {
      const node = todo.pop()!;
      if (matches(node, end)) return true;
      for (const edge of edges) {
        if (visited.has(edge) || !matches(edge.source, node)) continue;
        visited.add(edge);
        todo.push(edge.target);
      }
    }
    return false;
  }
  const around = Effect.fn("WaitCycleTracker.around")(function* <A, E, R>(
    source: Endpoint,
    target: Endpoint,
    wait: Effect.Effect<A, E, R>,
  ) {
    const edge = { source, target };
    return yield* Effect.acquireUseRelease(
      Effect.suspend((): Effect.Effect<void, OrchestratorMcpFailure> => {
        if (matches(source, target)) return Effect.fail(refusal(true));
        if (reaches(target, source)) return Effect.fail(refusal(false));
        edges.add(edge);
        return Effect.void;
      }),
      () => wait,
      () =>
        Effect.sync(() => {
          edges.delete(edge);
        }),
    );
  });
  return { around };
}

export const make = Effect.gen(function* () {
  const threads = yield* Threads.ThreadManagementService;
  const graph = makeTracker();
  const track = Effect.fn("WaitCycleTracker.track")(function* <A, E, R>(
    source: Endpoint | undefined,
    target: Endpoint,
    wait: Effect.Effect<A, E, R>,
    cursor?: number,
  ) {
    if (!source) return yield* wait;
    const guarded = Effect.gen(function* () {
      if (!source.runId) return yield* wait;
      const afterSequence =
        cursor ??
        (yield* threads
          .getThreadEventSequence(source.threadId)
          .pipe(Effect.mapError(threadManagementFailure)));
      const closed = failure("parent_not_active", "The calling turn ended.", "THREAD_CLOSED");
      // The run may have ended since the caller snapshot. Subscribe from before this check.
      if (cursor === undefined) {
        const { runs } = yield* threads
          .getThreadRecords(source.threadId, ["runs"], { runIds: [source.runId] })
          .pipe(Effect.mapError(threadManagementFailure));
        if (!runs.some((run) => run.id === source.runId && Threads.isActiveRun(run)))
          return yield* closed;
      }
      const ended = threads
        .streamStoredEventsFrom({
          threadId: source.threadId,
          eventType: "run.updated",
          afterSequence,
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === source.runId &&
              Threads.isTerminalRunStatus(event.payload.status),
          ),
          Stream.runHead,
          Effect.mapError(threadManagementFailure),
          Effect.flatMap((event) => (Option.isNone(event) ? Effect.never : Effect.fail(closed))),
        );
      return yield* wait.pipe(Effect.raceFirst(ended));
    });
    return yield* graph.around(source, target, guarded);
  });
  return { track };
});
