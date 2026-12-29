import {
  type EnvironmentId,
  type ModelSelection,
  type NodeId,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadListInput,
  OrchestratorMcpThreadListResult,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2RunStatus,
  ProviderDriverKind,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Tool from "effect/ai/Tool";

import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { failureDetails, peerFailure, stopFailureState } from "./PeerErrorMapper.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import type { Intent, Launch, Store } from "./RemoteDelegationState.ts";
import { followScope, stopRemote } from "./RemoteStop.ts";

const ListLaunches = Tool.make("t3_thread_list", {
  parameters: OrchestratorMcpThreadListInput,
  success: OrchestratorMcpThreadListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

const recordingError = peerFailure(
  "Unable to record the delegated task.",
  "HISTORY_PERSISTENCE_DEGRADED",
  "registration",
  "accepted",
  true,
);

const unknownLaunch = peerFailure(
  "The linked environment has not confirmed the launch.",
  "DELIVERY_UNCONFIRMED",
  "launch",
  "unknown",
  true,
);

type Receipt = {
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly status?: OrchestrationV2RunStatus | null;
  readonly modelSelection: ModelSelection;
};

function child(intent: Intent, receipt: Receipt): OrchestrationV2RemoteTaskChild {
  return {
    environmentId: intent.targetEnvironmentId,
    label: intent.label,
    threadId: receipt.threadId,
    title: intent.childTitle,
    ...(receipt.runId === null ? {} : { runId: receipt.runId }),
  };
}

export const make = Effect.fn("RemoteLaunch.make")(function* (
  hereId: EnvironmentId,
  store: Store,
  retry: Schedule.Schedule<unknown>,
  startTracking: (parent: ThreadId, task: NodeId) => Effect.Effect<void>,
) {
  const scope = yield* Scope.Scope;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const running = new Set<string>();
  const commands = yield* OrchestratorV2;
  const begin = Effect.fn("RemoteLaunch.begin")(
    function* (request: Launch) {
      const { thread } = yield* threads
        .getThreadRecords(request.parentThreadId, [])
        .pipe(
          Effect.mapError(() =>
            peerFailure(
              "Parent thread unavailable.",
              "THREAD_NOT_FOUND",
              "launch",
              "not_submitted",
              false,
            ),
          ),
        );
      if (thread.deletedAt !== null || thread.archivedAt !== null)
        return yield* peerFailure(
          "The calling thread is no longer active.",
          thread.deletedAt !== null ? "THREAD_DELETED" : "THREAD_ARCHIVED",
          "launch",
          "not_submitted",
          false,
          "parent_not_active",
        );
      return yield* store.begin(request);
    },
    (effect, request) => commands.withPeerLaunchReservation(request.parentThreadId, effect),
  );

  const findTask = (intent: Intent, remote: OrchestrationV2RemoteTaskChild) =>
    threads.getThreadRecords(intent.parentThreadId, ["subagents"]).pipe(
      Effect.map(
        ({ subagents }) =>
          subagents.find(
            (task) =>
              task.remoteChild?.environmentId === remote.environmentId &&
              task.remoteChild.threadId === remote.threadId &&
              task.runId === intent.parentRunId,
          )?.id,
      ),
      Effect.mapError(() => recordingError),
    );

  const registered = Effect.fn("RemoteLaunch.registered")(function* (
    intent: Intent,
    remoteChild: OrchestrationV2RemoteTaskChild,
    taskId: NodeId,
  ) {
    yield* store.register(intent, remoteChild, taskId);
    yield* startTracking(intent.parentThreadId, taskId);
    return { taskId };
  }, Effect.uninterruptible);

  const compensate = Effect.fn("RemoteLaunch.compensate")(function* (
    intent: Intent,
    remote: OrchestrationV2RemoteTaskChild,
  ) {
    const caller = followScope(
      hereId,
      {
        threadId: intent.parentThreadId,
        providerInstanceId: intent.providerInstanceId,
      },
      remote,
    );
    const stopped = yield* stopRemote(forwarding, caller, remote, intent.operationId, {
      wholeThread: true,
    }).pipe(Effect.result);
    if (Result.isSuccess(stopped)) {
      yield* store.updateIntent(intent, { remoteStopState: "confirmed", failure: undefined });
      return;
    }
    const state = stopFailureState(stopped.failure);
    yield* store.updateIntent(intent, {
      remoteStopState: state,
      failure: failureDetails(stopped.failure, "STOP_UNCONFIRMED"),
    });
    return yield* new OrchestratorMcpFailure({
      ...failureDetails(stopped.failure, "STOP_UNCONFIRMED"),
      code: stopped.failure.code,
      message: stopped.failure.message,
      stage: "remote.stop",
      commitState: "accepted",
      retryable: state !== "rejected",
    });
  });

  const register = Effect.fn("RemoteLaunch.register")(function* (
    intent: Intent,
    remoteChild: OrchestrationV2RemoteTaskChild,
    modelSelection: ModelSelection,
    completionWake = intent.completionWake,
  ) {
    if (intent.task === undefined) return yield* recordingError;
    const recorded = yield* threads
      .dispatch({
        type: "delegated_task.remote.request",
        commandId: intent.commandId,
        parentThreadId: intent.parentThreadId,
        parentRunId: intent.parentRunId,
        parentNodeId: intent.parentNodeId,
        task: intent.task,
        ...(intent.title === undefined ? {} : { title: intent.title }),
        driver: ProviderDriverKind.make("remote"),
        modelSelection,
        ...(intent.runtimeMode === undefined ? {} : { runtimeMode: intent.runtimeMode }),
        ...(intent.interactionMode === undefined
          ? {}
          : { interactionMode: intent.interactionMode }),
        remoteChild,
        completionWake,
      })
      .pipe(Effect.result);
    const event = Result.isSuccess(recorded)
      ? recorded.success.storedEvents.find(({ event }) => event.type === "subagent.updated")?.event
      : undefined;
    // A lost local receipt must not cause a stop of an already registered task.
    const taskId =
      event?.type === "subagent.updated" ? event.payload.id : yield* findTask(intent, remoteChild);
    if (taskId !== undefined) return yield* registered(intent, remoteChild, taskId);
    if (Result.isFailure(recorded))
      yield* Effect.logWarning("remote-delegation.record-failed", {
        parentThreadId: intent.parentThreadId,
        cause: recorded.failure,
      });
    const cancelling = yield* store.updateIntent(intent, {
      state: "cancel_requested",
      remoteChild,
      remoteStopState: "requested",
      failure: failureDetails(recordingError, "HISTORY_PERSISTENCE_DEGRADED"),
    });
    yield* compensate(cancelling, remoteChild);
    return yield* recordingError;
  });

  const lookup = Effect.fn("RemoteLaunch.lookup")(function* (intent: Intent) {
    const caller: McpThreadInvocationScope = {
      environmentId: hereId,
      requestNamespace: intent.requestNamespace,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
      client: undefined,
      thread: {
        threadId: intent.parentThreadId,
        providerInstanceId: intent.providerInstanceId,
        providerSessionId: intent.requestNamespace,
      },
    };
    // The link hashes the key with the original namespace exactly as it did on launch.
    const list = (archived: boolean) =>
      forwarding.call(caller, ListLaunches, intent.targetEnvironmentId, {
        projectId: intent.projectId,
        clientRequestId: intent.clientRequestId,
        archived,
        limit: 2,
      });
    const active = yield* list(false);
    const page = active.threads.length === 0 ? yield* list(true) : active;
    const [thread] = page.threads;
    if (thread === undefined && intent.remoteChild !== undefined) return intent.remoteChild;
    if (
      thread === undefined ||
      page.total !== 1 ||
      thread.projectId !== intent.projectId ||
      (intent.remoteChild !== undefined && thread.threadId !== intent.remoteChild.threadId) ||
      (thread.delegatedFrom != null &&
        (thread.delegatedFrom.threadId !== intent.parentThreadId ||
          thread.delegatedFrom.environmentId !== hereId))
    )
      return yield* unknownLaunch;
    if (intent.remoteChild !== undefined) return intent.remoteChild;
    const read = yield* forwarding.readThread(caller, intent.targetEnvironmentId, {
      threadId: thread.threadId,
      runLimit: 50,
      limit: 1,
    });
    if (read.thread.threadId !== thread.threadId) return yield* unknownLaunch;
    const original = read.recentRuns.find((run) => run.ordinal === 1);
    return child(intent, {
      threadId: thread.threadId,
      runId: original?.runId ?? thread.latestRunId,
      modelSelection: intent.modelSelection,
    });
  });

  const resume = Effect.fn("RemoteLaunch.resume")(function* (intent: Intent) {
    if (intent.state === "registered" && intent.taskId !== undefined)
      return { taskId: intent.taskId };
    if (intent.remoteStopState === "confirmed" || intent.remoteStopState === "rejected") {
      return yield* new OrchestratorMcpFailure({
        ...(intent.failure ?? failureDetails(recordingError, "STOP_UNCONFIRMED")),
        code: "orchestration_error",
        message: intent.failure?.message ?? recordingError.message,
        retryable: false,
      });
    }
    const remote = yield* lookup(intent);
    const existing = yield* findTask(intent, remote);
    if (existing !== undefined) return yield* registered(intent, remote, existing);
    if (intent.state === "cancel_requested") {
      yield* compensate(intent, remote);
      return yield* recordingError;
    }
    return yield* register(intent, remote, intent.modelSelection, "always");
  });

  const recover = (operationId: string) =>
    Effect.suspend(() => {
      if (running.has(operationId)) return Effect.void;
      running.add(operationId);
      return store
        .withOperation(
          operationId,
          Effect.gen(function* () {
            const intent = yield* store.find(operationId);
            if (
              intent === undefined ||
              intent.state === "registered" ||
              intent.remoteStopState === "confirmed" ||
              intent.remoteStopState === "rejected"
            )
              return;
            yield* resume(intent).pipe(
              Effect.catch((error) =>
                Effect.gen(function* () {
                  const current = yield* store.find(operationId);
                  if (
                    current === undefined ||
                    current.remoteStopState === "confirmed" ||
                    current.remoteStopState === "rejected"
                  )
                    return;
                  const rejected = stopFailureState(error) === "rejected";
                  yield* store.updateIntent(current, {
                    state:
                      current.state === "cancel_requested" ? current.state : "launch_unconfirmed",
                    ...(rejected ? { remoteStopState: "rejected" } : {}),
                    failure: failureDetails(error, "DELIVERY_UNCONFIRMED"),
                  });
                  if (!rejected) return yield* error;
                }),
              ),
            );
          }),
        )
        .pipe(
          Effect.retry(retry),
          Effect.ensuring(Effect.sync(() => running.delete(operationId))),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
    });

  const launch = Effect.fn("RemoteLaunch.launch")(
    function* (request: Launch, send: Effect.Effect<Receipt, OrchestratorMcpFailure>) {
      const { intent, fresh } = yield* begin(request);
      if (!fresh) return yield* resume(intent);
      const response = yield* send.pipe(
        Effect.onInterrupt(() =>
          store
            .updateIntent(intent, {
              state: "launch_unconfirmed",
              failure: failureDetails(unknownLaunch, "DELIVERY_UNCONFIRMED"),
            })
            .pipe(Effect.orDie),
        ),
        Effect.result,
      );
      if (Result.isFailure(response)) {
        const failure = response.failure;
        if (failure.commitState === "not_submitted") {
          yield* store.release(intent);
        } else {
          yield* store.updateIntent(intent, {
            state: "launch_unconfirmed",
            failure: failureDetails(failure, "DELIVERY_UNCONFIRMED"),
          });
        }
        return yield* failure;
      }
      const remoteChild = child(intent, response.success);
      const acknowledged = yield* store.updateIntent(intent, {
        remoteChild,
        launchStatus: response.success.status ?? undefined,
      });
      return yield* register(acknowledged, remoteChild, response.success.modelSelection);
    },
    (effect, request) =>
      store
        .withOperation(request.operationId, effect)
        .pipe(Effect.onError(() => recover(request.operationId))),
  );

  return { launch, recover };
});
