import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as AttachedParentNotifier from "./AttachedParentNotifier.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const envId = EnvironmentId.make("environment:test");
const projectId = ProjectId.make("project:test");
const parentId = ThreadId.make("thread:parent");
const childId = ThreadId.make("thread:child");
const standaloneId = ThreadId.make("thread:standalone");
const runId = RunId.make("run:child-1");
const otherRunId = RunId.make("run:child-2");
const providerInstanceId = ProviderInstanceId.make("codex");

const makeScope = (threadId: ThreadId): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId: envId,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: `thread:${threadId}`,
  thread: {
    threadId,
    providerSessionId: "session-1",
    providerInstanceId,
  },
  client: undefined,
});

const makeRunFixture = (
  status: OrchestrationV2Run["status"],
  id: RunId = runId,
): OrchestrationV2Run => ({
  id,
  threadId: childId,
  ordinal: 1,
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
  providerThreadId: null,
  userMessageId: MessageId.make("msg:user-1"),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: EPOCH,
  startedAt: EPOCH,
  completedAt: EPOCH,
  checkpointId: null,
  contextHandoffId: null,
});

const makeHarness = (options?: {
  readonly parentRuntimeMode?: "approval-required" | "auto" | "full-access";
  readonly childRuntimeMode?: "approval-required" | "auto" | "full-access";
  readonly onParentShellRead?: () => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const waitGate = yield* Deferred.make<{
      readonly timedOut: boolean;
      readonly run: OrchestrationV2Run;
      readonly resultRun?: OrchestrationV2Run;
    }>();
    const waitStarted = yield* Deferred.make<void>();
    const watcherSettled = yield* Deferred.make<RunId>();
    const dispatches: Array<OrchestrationV2Command> = [];
    const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
      [
        parentId,
        {
          ...liveThreadShell(parentId, {
            runtimeMode: options?.parentRuntimeMode ?? "full-access",
            interactionMode: "default",
            activeRunId: null,
          }),
          projectId,
          title: "Main Planning Session",
        },
      ],
      [
        childId,
        {
          ...liveThreadShell(childId, {
            runtimeMode: options?.childRuntimeMode ?? "full-access",
            interactionMode: "default",
            activeRunId: runId,
          }),
          projectId,
          title: "Attached Review Worker",
          attachedParentThreadId: parentId,
        },
      ],
      [
        standaloneId,
        {
          ...liveThreadShell(standaloneId, {
            runtimeMode: "full-access",
            interactionMode: "default",
            activeRunId: runId,
          }),
          projectId,
          title: "Standalone Session",
        },
      ],
    ]);
    const messages: Array<OrchestrationV2ConversationMessage> = [
      {
        id: MessageId.make("msg:assistant-1"),
        threadId: childId,
        runId,
        nodeId: null,
        role: "assistant",
        text: "Checking the diff first...",
        streaming: false,
        attachments: [],
        createdBy: "agent",
        creationSource: "provider",
        createdAt: EPOCH,
        updatedAt: EPOCH,
      },
      {
        id: MessageId.make("msg:assistant-2"),
        threadId: childId,
        runId,
        nodeId: null,
        role: "assistant",
        text: "Final conclusion: all 3 checks passed and patch is ready.",
        streaming: false,
        attachments: [],
        createdBy: "agent",
        creationSource: "provider",
        createdAt: EPOCH,
        updatedAt: EPOCH,
      },
    ];

    const threads = {
      getThreadShell: (id: ThreadId) =>
        (id === parentId && options?.onParentShellRead
          ? options.onParentShellRead()
          : Effect.void
        ).pipe(Effect.andThen(Effect.sync(() => shells.get(id) ?? null))),
      waitForThread: () =>
        Deferred.succeed(waitStarted, undefined).pipe(
          Effect.andThen(Deferred.await(waitGate)),
          Effect.map(({ timedOut, run, resultRun }) => ({
            timedOut,
            run,
            resultRun: resultRun ?? run,
          })),
        ),
      getThreadRecords: () => Effect.succeed({ messages }),
      dispatch: (command: OrchestrationV2Command) =>
        Effect.sync(() => {
          dispatches.push(command);
          return { sequence: dispatches.length, replayed: false, storedEvents: [] };
        }),
    } as unknown as ThreadManagement.ThreadManagementService["Service"];

    const layer = AttachedParentNotifier.makeLayer({
      onSettled: (settledRunId) =>
        Deferred.succeed(watcherSettled, settledRunId).pipe(Effect.asVoid),
    }).pipe(Layer.provideMerge(Layer.succeed(ThreadManagement.ThreadManagementService, threads)));
    return { shells, dispatches, waitGate, waitStarted, watcherSettled, layer };
  });

it.effect(
  "refuses standalone threads, lower-privilege attached children, and mismatched activeRunId at arm time",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          parentRuntimeMode: "full-access",
          childRuntimeMode: "approval-required",
        });
        const result = yield* Effect.gen(function* () {
          const notifier = yield* AttachedParentNotifier.AttachedParentNotifier;
          const standaloneErr = yield* notifier
            .configure(makeScope(standaloneId), { enabled: true }, runId)
            .pipe(Effect.flip);
          const escalationErr = yield* notifier
            .configure(makeScope(childId), { enabled: true }, runId)
            .pipe(Effect.flip);
          const switchedRunErr = yield* notifier
            .configure(makeScope(childId), { enabled: true }, otherRunId)
            .pipe(Effect.flip);
          return { standaloneErr, escalationErr, switchedRunErr };
        }).pipe(Effect.provide(harness.layer));

        expect(result.standaloneErr.code).toBe("invalid_request");
        expect(result.escalationErr.code).toBe("runtime_mode_escalation_denied");
        expect(result.escalationErr.message).toContain("Send to parent");
        expect(result.switchedRunErr.code).toBe("parent_not_active");
        expect(harness.dispatches).toHaveLength(0);
      }),
    ),
);

it.effect(
  "pushes completed reply + summary in both text and notification.detail (for Codex message references)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.gen(function* () {
          const notifier = yield* AttachedParentNotifier.AttachedParentNotifier;
          const first = yield* notifier.configure(
            makeScope(childId),
            { enabled: true, summary: "Initial summary" },
            runId,
          );
          expect(first).toEqual({ armed: true, parentThreadId: parentId, runId });
          yield* Deferred.await(harness.waitStarted);

          // Re-arming in the same turn updates summary in place without spawning a second delivery.
          const second = yield* notifier.configure(
            makeScope(childId),
            { enabled: true, summary: "Updated summary" },
            runId,
          );
          expect(second).toEqual({ armed: true, parentThreadId: parentId, runId });

          yield* Deferred.succeed(harness.waitGate, {
            timedOut: false,
            run: makeRunFixture("completed"),
          });
          yield* Deferred.await(harness.watcherSettled);
        }).pipe(Effect.provide(harness.layer));

        expect(harness.dispatches).toHaveLength(1);
        const sent = harness.dispatches[0]!;
        expect(sent.type).toBe("message.dispatch");
        if (sent.type === "message.dispatch") {
          expect(sent.threadId).toBe(parentId);
          expect(sent.senderThreadId).toBe(childId);
          expect(sent.commandId).toBe(
            `server:attached-parent-report:${parentId}:${childId}:${runId}`,
          );
          expect(sent.expectedAttachedParent).toEqual({
            childThreadId: childId,
            parentThreadId: parentId,
          });
          expect(sent.text).toContain("Updated summary");
          expect(sent.text).toContain("Final conclusion: all 3 checks passed and patch is ready.");
          expect(sent.text).not.toContain("Checking the diff first");
          expect(sent.notification?.sourceRunId).toBe(runId);
          // Codex message-reference mode reads notification.detail; must carry full reply + summary.
          expect(sent.notification?.detail).toBe(sent.text);
        }
      }),
    ),
);

it.effect(
  "serializes concurrent arm and cancel on the same runId so cancel always wins cleanly",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const parentReadStarted = yield* Deferred.make<void>();
        const releaseParentRead = yield* Deferred.make<void>();
        let pausedOnce = false;
        const harness = yield* makeHarness({
          onParentShellRead: () =>
            Effect.gen(function* () {
              if (pausedOnce) return;
              pausedOnce = true;
              yield* Deferred.succeed(parentReadStarted, undefined);
              yield* Deferred.await(releaseParentRead);
            }),
        });
        yield* Effect.gen(function* () {
          const notifier = yield* AttachedParentNotifier.AttachedParentNotifier;
          const armFiber = yield* Effect.forkChild(
            notifier.configure(makeScope(childId), { enabled: true }, runId),
          );
          yield* Deferred.await(parentReadStarted);
          const cancelFiber = yield* Effect.forkChild(
            notifier.configure(makeScope(childId), { enabled: false }, runId),
          );
          yield* Deferred.succeed(releaseParentRead, undefined);
          const armedResult = yield* Fiber.join(armFiber);
          const cancelResult = yield* Fiber.join(cancelFiber);
          expect(armedResult.armed).toBe(true);
          expect(cancelResult.armed).toBe(false);
          expect(
            yield* notifier.waitForRichDelivery({
              parentThreadId: parentId,
              childThreadId: childId,
              runId,
            }),
          ).toBe(false);
          yield* Deferred.succeed(harness.waitGate, {
            timedOut: false,
            run: makeRunFixture("completed"),
          });
        }).pipe(Effect.provide(harness.layer));

        expect(harness.dispatches).toHaveLength(0);
      }),
    ),
);

it.effect(
  "waitForRichDelivery coordinates with notifyOnCompletion so rich delivery suppresses duplicate bare notice",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const covered = yield* Effect.gen(function* () {
          const notifier = yield* AttachedParentNotifier.AttachedParentNotifier;
          yield* notifier.configure(makeScope(childId), { enabled: true }, runId);
          yield* Deferred.await(harness.waitStarted);
          const launchWaitFiber = yield* Effect.forkChild(
            notifier.waitForRichDelivery({
              parentThreadId: parentId,
              childThreadId: childId,
              runId,
            }),
          );
          yield* Deferred.succeed(harness.waitGate, {
            timedOut: false,
            run: makeRunFixture("completed"),
          });
          const result = yield* Fiber.join(launchWaitFiber);
          yield* Deferred.await(harness.watcherSettled);
          return result;
        }).pipe(Effect.provide(harness.layer));

        expect(covered).toBe(true);
        expect(harness.dispatches).toHaveLength(1);
      }),
    ),
);

it.effect(
  "deterministically aborts delivery if detached, escalated, failed, or a different resultRun completed",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Case 1: detached mid-turn
        const detachedHarness = yield* makeHarness();
        yield* Effect.gen(function* () {
          const notifier = yield* AttachedParentNotifier.AttachedParentNotifier;
          yield* notifier.configure(makeScope(childId), { enabled: true }, runId);
          yield* Deferred.await(detachedHarness.waitStarted);
          detachedHarness.shells.set(childId, {
            ...detachedHarness.shells.get(childId)!,
            attachedParentThreadId: null,
          });
          yield* Deferred.succeed(detachedHarness.waitGate, {
            timedOut: false,
            run: makeRunFixture("completed"),
          });
          yield* Deferred.await(detachedHarness.watcherSettled);
        }).pipe(Effect.provide(detachedHarness.layer));
        expect(detachedHarness.dispatches).toHaveLength(0);

        // Case 2: parent raised to full-access while child is auto
        const escalatedHarness = yield* makeHarness({
          parentRuntimeMode: "auto",
          childRuntimeMode: "auto",
        });
        yield* Effect.gen(function* () {
          const notifier = yield* AttachedParentNotifier.AttachedParentNotifier;
          yield* notifier.configure(makeScope(childId), { enabled: true }, runId);
          yield* Deferred.await(escalatedHarness.waitStarted);
          escalatedHarness.shells.set(parentId, {
            ...escalatedHarness.shells.get(parentId)!,
            runtimeMode: "full-access",
          });
          yield* Deferred.succeed(escalatedHarness.waitGate, {
            timedOut: false,
            run: makeRunFixture("completed"),
          });
          yield* Deferred.await(escalatedHarness.watcherSettled);
        }).pipe(Effect.provide(escalatedHarness.layer));
        expect(escalatedHarness.dispatches).toHaveLength(0);

        // Case 3: original run failed even if a later resultRun completed
        const failedHarness = yield* makeHarness();
        yield* Effect.gen(function* () {
          const notifier = yield* AttachedParentNotifier.AttachedParentNotifier;
          yield* notifier.configure(makeScope(childId), { enabled: true }, runId);
          yield* Deferred.await(failedHarness.waitStarted);
          yield* Deferred.succeed(failedHarness.waitGate, {
            timedOut: false,
            run: makeRunFixture("failed", runId),
            resultRun: makeRunFixture("completed", otherRunId),
          });
          yield* Deferred.await(failedHarness.watcherSettled);
        }).pipe(Effect.provide(failedHarness.layer));
        expect(failedHarness.dispatches).toHaveLength(0);
      }),
    ),
);
