import {
  CommandId,
  MessageId,
  OrchestratorMcpFailure,
  type OrchestrationV2ConversationMessage,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { assertSameLink } from "./linkOrigin.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { assertTargetWithinLimits, unavailable } from "./threadAccess.ts";

const NOTIFY_WAIT_MS = 24 * 60 * 60 * 1_000;
const MAX_REPORT_BODY_CHARS = 24_000;
const MAX_DELIVERED_KEYS = 512;

export interface NotifyParentInput {
  readonly enabled?: boolean | undefined;
  readonly summary?: string | undefined;
}

export interface NotifyParentResult {
  readonly armed: boolean;
  readonly parentThreadId: ThreadId;
  readonly runId: RunId;
}

export interface AttachedParentNotifierOptions {
  readonly onSettled?: (runId: RunId) => Effect.Effect<void>;
}

interface ArmedNotification {
  readonly childThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  parentThreadId: ThreadId;
  summary: string | undefined;
  scope: McpInvocationContext.McpThreadInvocationScope;
  cancelled: boolean;
  readonly outcome: Deferred.Deferred<"delivered" | "not_delivered">;
  fiber: Fiber.Fiber<void, never> | undefined;
}

interface RunLockEntry {
  readonly semaphore: Semaphore.Semaphore;
  pending: number;
}

const deliveryKey = (parentThreadId: ThreadId, childThreadId: ThreadId, runId: RunId) =>
  `${parentThreadId}:${childThreadId}:${runId}`;

export class AttachedParentNotifier extends Context.Service<
  AttachedParentNotifier,
  {
    readonly configure: (
      scope: McpInvocationContext.McpThreadInvocationScope,
      input: NotifyParentInput,
      expectedActiveRunId: RunId | null,
    ) => Effect.Effect<
      NotifyParentResult,
      OrchestratorMcpFailure,
      ThreadManagement.ThreadManagementService
    >;
    /**
     * Coordinates with `notifyOnCompletion` on the same `(parentThreadId, childThreadId, runId)`:
     * if `t3_notify_parent` is armed or already delivered for that exact target, awaits its rich
     * delivery and returns `true` so callers skip sending a duplicate bare status notice.
     */
    readonly waitForRichDelivery: (input: {
      readonly parentThreadId: ThreadId;
      readonly childThreadId: ThreadId;
      readonly runId: RunId;
    }) => Effect.Effect<boolean>;
  }
>()("t3/mcp/AttachedParentNotifier") {}

const extractRunReply = (
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "role" | "runId" | "text">>,
  runId: RunId,
): string => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined || message.role !== "assistant" || message.runId !== runId) {
      continue;
    }
    const trimmed = message.text.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "";
};

const clipBody = (body: string, childThreadId: ThreadId): string => {
  if (body.length <= MAX_REPORT_BODY_CHARS) return body;
  const kept = Array.from(body).slice(0, MAX_REPORT_BODY_CHARS).join("");
  return `${kept}\n\n...(truncated; read full reply with t3_thread_read({ threadId: ${JSON.stringify(childThreadId)} }))`;
};

const formatWakeMessage = (input: {
  readonly childLink: string;
  readonly childThreadId: ThreadId;
  readonly summary: string | undefined;
  readonly reply: string;
}): string => {
  const parts: Array<string> = [`Attached session ${input.childLink} completed its turn.`];
  if (input.summary) {
    parts.push(`Summary:\n${input.summary}`);
  }
  if (input.reply) {
    parts.push(clipBody(input.reply, input.childThreadId));
  } else if (!input.summary) {
    parts.push(
      `Read details with t3_thread_read({ threadId: ${JSON.stringify(input.childThreadId)} }).`,
    );
  }
  return parts.join("\n\n");
};

export const makeLayer = (options?: AttachedParentNotifierOptions) =>
  Layer.effect(
    AttachedParentNotifier,
    Effect.gen(function* () {
      const serviceScope = yield* Scope.Scope;
      const armed = new Map<RunId, ArmedNotification>();
      const delivered = new Set<string>();
      const runLocks = new Map<RunId, RunLockEntry>();

      const recordDelivered = (key: string) => {
        delivered.add(key);
        if (delivered.size > MAX_DELIVERED_KEYS) {
          const oldest = delivered.values().next().value;
          if (oldest !== undefined) delivered.delete(oldest);
        }
      };

      const withRunLock = <A, E, R>(runId: RunId, effect: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            let lock = runLocks.get(runId);
            if (lock === undefined) {
              lock = { semaphore: Semaphore.makeUnsafe(1), pending: 0 };
              runLocks.set(runId, lock);
            }
            lock.pending += 1;
            return lock;
          }),
          (lock) => lock.semaphore.withPermits(1)(effect),
          (lock) =>
            Effect.sync(() => {
              lock.pending -= 1;
              if (lock.pending === 0 && runLocks.get(runId) === lock) {
                runLocks.delete(runId);
              }
            }),
        );

      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          Array.from(armed.values()),
          (entry) => {
            entry.cancelled = true;
            return Deferred.succeed(entry.outcome, "not_delivered").pipe(
              Effect.andThen(
                entry.fiber === undefined ? Effect.void : Fiber.interrupt(entry.fiber),
              ),
            );
          },
          { discard: true },
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              armed.clear();
              delivered.clear();
            }),
          ),
        ),
      );

      const deliverWhenSettled = Effect.fn("AttachedParentNotifier.deliverWhenSettled")(
        function* (
          entry: ArmedNotification,
          threads: ThreadManagement.ThreadManagementService["Service"],
        ) {
          const waited = yield* threads.waitForThread({
            threadId: entry.childThreadId,
            runId: entry.runId,
            projectId: entry.projectId,
            timeoutMs: NOTIFY_WAIT_MS,
            untilDelegatedWorkSettled: false,
          });
          if (entry.cancelled || armed.get(entry.runId) !== entry || waited.timedOut) return;
          if (waited.run?.id !== entry.runId || waited.run.status !== "completed") return;

          const [latestChild, latestParent] = yield* Effect.all([
            threads.getThreadShell(entry.childThreadId),
            threads.getThreadShell(entry.parentThreadId),
          ]);
          if (entry.cancelled || armed.get(entry.runId) !== entry) return;
          if (
            latestChild === null ||
            latestChild.deletedAt !== null ||
            latestChild.archivedAt !== null ||
            latestChild.attachedParentThreadId !== entry.parentThreadId
          ) {
            return;
          }
          if (
            latestParent === null ||
            latestParent.deletedAt !== null ||
            latestParent.archivedAt !== null
          ) {
            return;
          }

          const childLimits = {
            runtimeMode: latestChild.runtimeMode,
            interactionMode: latestChild.interactionMode,
          } as const;
          yield* assertTargetWithinLimits(
            childLimits,
            latestParent,
            entry.scope.client,
            latestChild,
          );
          yield* assertSameLink({ scope: entry.scope, caller: latestChild }, latestParent);

          const records = yield* threads.getThreadRecords(entry.childThreadId, ["messages"], {
            messageRoles: ["assistant"],
            messageRunIds: [entry.runId],
          });
          if (entry.cancelled || armed.get(entry.runId) !== entry) return;
          const reply = extractRunReply(records.messages, entry.runId);
          const childLink = McpInvocationContext.threadLinkFor(
            entry.scope,
            entry.childThreadId,
            latestChild.title,
          );
          const text = formatWakeMessage({
            childLink,
            childThreadId: entry.childThreadId,
            summary: entry.summary,
            reply,
          });

          const key = deliveryKey(entry.parentThreadId, entry.childThreadId, entry.runId);
          const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
          yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`server:attached-parent-report:${key}`),
              threadId: entry.parentThreadId,
              messageId: MessageId.make(`message:attached-parent-report:${key}`),
              senderThreadId: entry.childThreadId,
              expectedAttachedParent: {
                childThreadId: entry.childThreadId,
                parentThreadId: entry.parentThreadId,
              },
              text,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              notification: {
                source: { kind: "system", launchedThreadId: entry.childThreadId },
                sourceRunId: entry.runId,
                outcome: "completed",
                summary: `Attached session ${latestChild.title} completed`,
                detail: text,
              },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(Effect.provideService(DispatchModeLimit, { ...childLimits, refused }));
          recordDelivered(key);
          yield* Deferred.succeed(entry.outcome, "delivered");
        },
        (effect, entry) =>
          effect.pipe(
            Effect.ensuring(
              Deferred.succeed(entry.outcome, "not_delivered").pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    if (armed.get(entry.runId) === entry) {
                      armed.delete(entry.runId);
                    }
                  }),
                ),
                Effect.andThen(options?.onSettled ? options.onSettled(entry.runId) : Effect.void),
              ),
            ),
            Effect.ignoreCause({ log: true }),
          ),
      );

      return AttachedParentNotifier.of({
        configure: Effect.fn("AttachedParentNotifier.configure")(
          function* (scope, input, expectedActiveRunId) {
            if (expectedActiveRunId === null) {
              return yield* new OrchestratorMcpFailure({
                code: "parent_not_active",
                message: "An active turn is required to arm parent notification.",
              });
            }
            return yield* withRunLock(
              expectedActiveRunId,
              Effect.gen(function* () {
                const threads = yield* ThreadManagement.ThreadManagementService;
                const caller = yield* threads
                  .getThreadShell(scope.thread.threadId)
                  .pipe(Effect.mapError(unavailable));
                if (caller === null || caller.deletedAt !== null) {
                  return yield* new OrchestratorMcpFailure({
                    code: "thread_not_found",
                    message: "The calling thread was not found.",
                  });
                }
                const parentThreadId = caller.attachedParentThreadId;
                if (parentThreadId == null) {
                  return yield* new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: "This thread has no attached parent session.",
                  });
                }
                if (caller.activeRunId !== expectedActiveRunId) {
                  return yield* new OrchestratorMcpFailure({
                    code: "parent_not_active",
                    message: "The active turn changed before parent notification could be updated.",
                  });
                }
                const runId = expectedActiveRunId;
                const enabled = input.enabled ?? true;
                if (!enabled) {
                  const existing = armed.get(runId);
                  if (existing !== undefined && existing.childThreadId === caller.id) {
                    existing.cancelled = true;
                    armed.delete(runId);
                    yield* Deferred.succeed(existing.outcome, "not_delivered");
                    if (existing.fiber !== undefined) {
                      yield* Fiber.interrupt(existing.fiber);
                    }
                  }
                  return { armed: false, parentThreadId, runId };
                }

                const parent = yield* threads
                  .getThreadShell(parentThreadId)
                  .pipe(Effect.mapError(unavailable));
                if (parent === null || parent.deletedAt !== null || parent.archivedAt !== null) {
                  return yield* new OrchestratorMcpFailure({
                    code: "thread_not_sendable",
                    message: "The attached parent session is unavailable or archived.",
                  });
                }
                yield* assertTargetWithinLimits(
                  { runtimeMode: caller.runtimeMode, interactionMode: caller.interactionMode },
                  parent,
                  scope.client,
                  caller,
                );
                yield* assertSameLink({ scope, caller }, parent);

                const existing = armed.get(runId);
                if (
                  existing !== undefined &&
                  existing.childThreadId === caller.id &&
                  !existing.cancelled
                ) {
                  existing.parentThreadId = parent.id;
                  existing.summary = input.summary;
                  existing.scope = scope;
                  return { armed: true, parentThreadId: parent.id, runId };
                }

                const outcome = yield* Deferred.make<"delivered" | "not_delivered">();
                const entry: ArmedNotification = {
                  childThreadId: caller.id,
                  projectId: caller.projectId,
                  runId,
                  parentThreadId: parent.id,
                  summary: input.summary,
                  scope,
                  cancelled: false,
                  outcome,
                  fiber: undefined,
                };
                armed.set(runId, entry);
                entry.fiber = yield* Effect.forkIn(
                  deliverWhenSettled(entry, threads),
                  serviceScope,
                );
                return { armed: true, parentThreadId: parent.id, runId };
              }),
            );
          },
        ),
        waitForRichDelivery: Effect.fn("AttachedParentNotifier.waitForRichDelivery")(function* ({
          parentThreadId,
          childThreadId,
          runId,
        }) {
          const key = deliveryKey(parentThreadId, childThreadId, runId);
          if (delivered.has(key)) return true;
          const entry = armed.get(runId);
          if (
            entry === undefined ||
            entry.cancelled ||
            entry.childThreadId !== childThreadId ||
            entry.parentThreadId !== parentThreadId
          ) {
            return delivered.has(key);
          }
          return (yield* Deferred.await(entry.outcome)) === "delivered";
        }),
      });
    }),
  );

export const layer = makeLayer();
