import {
  type CommandId,
  type MessageId,
  type OrchestrationV2AppThread,
  type RunId,
  type ThreadRecoveryAction,
  type ReconnectThreadSessionInput,
  type ReconnectThreadSessionResult,
  ReconnectThreadSessionError,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  recoveryBusy,
  recoveryTarget,
  resolveThreadRecoveryPlan,
} from "@t3tools/shared/threadRecovery";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ServerSettingsService } from "../serverSettings.ts";
import { DispatchModeLimit, exceededDispatchModeLimit } from "./DispatchModeLimit.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import type { ProviderSessionManagerV2Shape } from "./ProviderSessionManager.ts";
import type { RuntimePolicyV2Shape } from "./RuntimePolicy.ts";
import type { ThreadManagementServiceShape } from "./ThreadManagementService.ts";
import type { ThreadCommandExecutor } from "./ThreadCommandExecutor.ts";

type Reconnect = Effect.Effect<ReconnectThreadSessionResult, ReconnectThreadSessionError>;
const superseded = { status: "superseded" } as const;
const encodeKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.NullOr(Schema.String))),
);

export function makeThreadRecoveryService<E>(deps: {
  readonly projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords">;
  readonly sessions: Pick<
    ProviderSessionManagerV2Shape,
    | "get"
    | "isLive"
    | "open"
    | "releaseUnlessBusy"
    | "otherWorkingThreads"
    | "forgetLoadedProviderThread"
  >;
  readonly runtimePolicy: RuntimePolicyV2Shape;
  readonly threadDispatch: Pick<ThreadCommandExecutor["Service"], "withLock">;
  readonly serverSettings: Pick<ServerSettingsService["Service"], "getSettings">;
  readonly pendingRollback: (thread: OrchestrationV2AppThread) => Effect.Effect<unknown, E>;
}) {
  const { sessions, projectionStore, runtimePolicy, threadDispatch } = deps;
  const flights = new Map<string, Reconnect>();
  const receipts = new Map<string, ReconnectThreadSessionResult>();
  const reconnect = Effect.fn("ThreadRecoveryService.reconnect")(function* (
    input: ReconnectThreadSessionInput,
    receiptKey: string,
  ) {
    const { threadId, providerThreadId, expectedProviderSessionId: providerSessionId } = input;
    const read = () =>
      projectionStore.getThreadRecords(threadId, [
        "runs",
        "runtimeRequests",
        "providerThreads",
        "providerSessions",
      ]);
    const current = (records: Effect.Success<ReturnType<typeof read>>) => {
      const { thread } = records;
      const provider = records.providerThreads.find((row) => row.id === providerThreadId);
      if (
        !provider ||
        provider.id !== thread.activeProviderThreadId ||
        provider.providerSessionId !== providerSessionId ||
        provider.providerInstanceId !== thread.modelSelection.instanceId ||
        provider.appThreadId !== threadId ||
        provider.ownerNodeId !== null ||
        provider.pendingBackgroundTasks?.length ||
        provider.goal?.status === "active" ||
        thread.archivedAt ||
        thread.deletedAt ||
        recoveryBusy(records) ||
        (latestExecutedRun(records.runs)?.id ?? null) !== input.expectedRunId
      )
        return null;
      return provider;
    };
    const records = yield* read();
    const providerThread = current(records);
    const { thread } = records;
    if (!providerThread || (yield* deps.pendingRollback(thread))) return superseded;
    const limit = yield* DispatchModeLimit;
    const settings = yield* deps.serverSettings.getSettings;
    if (
      (limit && exceededDispatchModeLimit(limit, thread)) ||
      !resolveProjectProviderInstanceEnabled(
        settings,
        thread.projectId,
        providerThread.providerInstanceId,
      )
    ) {
      return yield* new ReconnectThreadSessionError({ threadId });
    }
    const nativeId = providerThread.nativeThreadRef?.nativeId;
    if (!providerSessionId || !nativeId) return { status: "deferred" } as const;
    const previous = receipts.get(receiptKey);
    if (previous)
      return previous.status !== "connected" || (yield* sessions.isLive(providerSessionId))
        ? previous
        : superseded;
    const { modelSelection } = thread;
    const policy = yield* runtimePolicy.resolve({ thread, modelSelection });
    const stored = records.providerSessions.find((session) => session.id === providerSessionId);
    const live = Option.getOrUndefined(yield* sessions.get(providerSessionId));
    if (live) {
      const work = live.hasPendingBackgroundWorkForThread?.(providerThread, {
        includeSubagents: true,
      });
      if (work && (yield* work)) return superseded;
      const others = yield* sessions.otherWorkingThreads({ threadId, providerSessionId });
      // The thread may share an agent process even when every other conversation is idle.
      if (!live.providerSession.capabilities.sessions.supportsMultipleProviderThreadsPerSession) {
        if (
          others.length ||
          (live.hasPendingBackgroundWork && (yield* live.hasPendingBackgroundWork))
        ) {
          return superseded;
        }
        const released = yield* sessions.releaseUnlessBusy({
          providerSessionId,
          ownProviderThreadIds: [],
          throughRunOrdinal: 0,
          reason: "runtime_error",
          keepIf: sessions.isLive(providerSessionId, live).pipe(Effect.map((same) => !same)),
        });
        if (!released || (yield* sessions.isLive(providerSessionId))) return superseded;
      }
    }
    if (current(yield* read())?.nativeThreadRef?.nativeId !== nativeId) return superseded;
    const runtime = yield* sessions.open({
      threadId,
      providerSessionId,
      modelSelection,
      runtimePolicy: policy,
      expectedDriver: providerThread.driver,
      initialNativeThreadId: nativeId,
      ...(stored ? { resumeFromSession: stored } : {}),
      ...(providerThread.nativeMetadata?.itemIdentityVersion === 2
        ? { initialProviderItemIdentityVersion: 2 as const }
        : {}),
    });
    const target = { threadId, providerThread, modelSelection, runtimePolicy: policy };
    if (
      !(yield* sessions.isLive(providerSessionId, runtime)) ||
      current(yield* read())?.nativeThreadRef?.nativeId !== nativeId
    )
      return superseded;
    yield* sessions.forgetLoadedProviderThread({ ...target, providerSessionId });
    const loaded = yield* runtime.resumeThread(target);
    if (
      loaded.id !== providerThreadId ||
      loaded.providerSessionId !== providerSessionId ||
      loaded.nativeThreadRef?.nativeId !== nativeId ||
      loaded.status !== "idle" ||
      current(yield* read())?.nativeThreadRef?.nativeId !== nativeId ||
      !(yield* sessions.isLive(providerSessionId, runtime))
    )
      return superseded;
    return runtime.providerSession.capabilities.threads.confirmsConnectionOnResume === true
      ? ({ status: "connected" } as const)
      : ({ status: "deferred" } as const);
  });

  return Effect.fn("ThreadRecoveryService.reconnectSession")(function* (
    input: ReconnectThreadSessionInput,
  ) {
    const limit = yield* DispatchModeLimit;
    const key = encodeKey([
      input.threadId,
      input.providerThreadId,
      input.expectedProviderSessionId,
      input.expectedRunId,
      limit?.runtimeMode ?? null,
      limit?.interactionMode ?? null,
    ]);
    const receiptKey = encodeKey([key, input.commandId]);
    const pending = flights.get(key);
    if (pending) return yield* pending;
    const task: Reconnect = threadDispatch
      .withLock(input.threadId, reconnect(input, receiptKey))
      .pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (receipts.size >= 128) {
              const oldest = receipts.keys().next();
              if (!oldest.done) receipts.delete(oldest.value);
            }
            receipts.set(receiptKey, result);
          }),
        ),
        Effect.tapError((error) =>
          Effect.logWarning("Provider session reconnect failed", {
            error: error instanceof Error ? error.name : "Provider failure",
          }),
        ),
        Effect.mapError(() => new ReconnectThreadSessionError({ threadId: input.threadId })),
      );
    const cached = yield* Effect.cached(task);
    const active = flights.get(key);
    if (active) return yield* active;
    flights.set(key, cached);
    return yield* cached.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (flights.get(key) === cached) flights.delete(key);
        }),
      ),
    );
  });
}

// A scoped caller supplies the failed run. Provider and failure identifiers stay server-side.
export const recoverFailedRun = Effect.fn("ThreadRecoveryService.recoverFailedRun")(function* (
  service: Pick<
    ThreadManagementServiceShape,
    "getThreadProjection" | "dispatch" | "reconnectThreadSession" | "hasAcceptedReceipt"
  >,
  input: {
    readonly thread: Pick<OrchestrationV2AppThread, "id" | "projectId" | "worktreePath">;
    readonly commandId: CommandId;
    readonly messageId: MessageId;
    readonly runId: RunId;
    readonly action: ThreadRecoveryAction;
  },
) {
  const { commandId, messageId, runId, action } = input;
  const threadId = input.thread.id;
  const projection = yield* service.getThreadProjection(threadId);
  const { thread } = projection;
  if (
    thread.projectId !== input.thread.projectId ||
    thread.worktreePath !== input.thread.worktreePath ||
    thread.archivedAt ||
    thread.deletedAt
  )
    return superseded;
  if (action !== "reconnect" && (yield* service.hasAcceptedReceipt(commandId))) {
    const accepted = projection.runs.find(
      (run) =>
        run.userMessageId === messageId &&
        run.manualContinuationOfRunId === runId &&
        run.recoveryAction === action,
    );
    return accepted ? ({ status: "started", runId: accepted.id } as const) : superseded;
  }
  const plan = resolveThreadRecoveryPlan(projection);
  if (plan.sourceRunId !== runId) return superseded;
  const target = recoveryTarget(plan, action);
  if (!target) return superseded;
  if (target.action === "reconnect") {
    return yield* service.reconnectThreadSession({ threadId, commandId, ...target.input });
  }
  const result = yield* service.dispatch({
    type: "message.dispatch",
    threadId,
    commandId,
    messageId,
    createdBy: "agent",
    creationSource: "mcp",
    text: "",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    modelSelection: thread.modelSelection,
    expectedProjectId: thread.projectId,
    expectedWorktreePath: thread.worktreePath,
    ...target.input,
  });
  const created = result.storedEvents.find(
    (entry) =>
      entry.commandId === commandId &&
      entry.event.threadId === threadId &&
      entry.event.type === "run.created" &&
      entry.event.payload.userMessageId === messageId &&
      entry.event.payload.manualContinuationOfRunId === runId &&
      entry.event.payload.recoveryAction === action,
  )?.event;
  return result.delivery === "started" && created?.type === "run.created"
    ? ({ status: "started", runId: created.payload.id } as const)
    : ({ status: "unconfirmed" } as const);
});
