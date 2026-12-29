import {
  EventId,
  type NodeId,
  type OrchestrationV2Subagent,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import { taskResultId } from "../orchestration-v2/TaskOwnershipPolicy.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { peerFailure } from "./PeerErrorMapper.ts";

export type TaskPatch = Partial<
  Pick<
    OrchestrationV2Subagent,
    | "model"
    | "modelSelection"
    | "providerInstanceId"
    | "executedModel"
    | "artifacts"
    | "pendingRequests"
    | "failure"
    | "partial"
    | "remoteStopState"
    | "nextCursor"
    | "remoteResultSource"
    | "result"
    | "status"
    | "deliveryState"
    | "progress"
  >
>;

// Ordinary remote commands own the lifecycle. The collaboration fields are written through
// the same event sink, under the parent's command lock and against the current projection.
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const provided = yield* Effect.serviceOption(EventSink.EventSinkV2);
  const sink = Option.isSome(provided)
    ? provided.value
    : Context.get(yield* Layer.build(RuntimeLayer.layerEventSink), EventSink.EventSinkV2);
  const executor = Context.get(
    yield* Layer.build(ThreadCommandExecutor.layer),
    ThreadCommandExecutor.ThreadCommandExecutor,
  );
  const random = yield* SecureRandom.SecureRandom;
  return Effect.fn("RemoteTaskProjection.patch")(
    function* (
      parent: ThreadId,
      taskId: NodeId,
      patch: (task: OrchestrationV2Subagent) => TaskPatch | undefined,
    ) {
      const {
        subagents: [task],
        turnItems,
      } = yield* threads.getThreadRecords(parent, ["subagents", "turnItems"], {
        subagentIds: [taskId],
        turnItemNodeIds: [taskId],
        turnItemTypes: ["subagent"],
      });
      if (task?.remoteChild === undefined || task.ownership?.owner === "user") return;
      const delta = patch(task);
      if (delta === undefined || Object.keys(delta).length === 0) return;
      const updated = { ...task, ...delta };
      const change =
        updated.result === null ? delta : { ...delta, resultId: taskResultId(updated) };
      const now = yield* DateTime.now;
      const common = {
        threadId: parent,
        nodeId: task.id,
        driver: task.driver,
        occurredAt: now,
        ...(task.runId === null ? {} : { runId: task.runId }),
        providerInstanceId: change.providerInstanceId ?? task.providerInstanceId,
      };
      const events: OrchestrationV2DomainEvent[] = [
        {
          ...common,
          id: EventId.make(`peer:${yield* random.uuidV4()}`),
          type: "subagent.updated",
          payload: { ...task, ...change, updatedAt: now },
        },
      ];
      const item = turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === task.id,
      );
      if (item?.type === "subagent") {
        const {
          model: _model,
          modelSelection: _selection,
          executedModel: _executed,
          remoteResultSource: _source,
          ...shared
        } = change;
        if (Object.keys(shared).length > 0)
          events.push({
            ...common,
            id: EventId.make(`peer:${yield* random.uuidV4()}`),
            type: "turn-item.updated",
            payload: { ...item, ...shared, updatedAt: now },
          });
      }
      const result = yield* sink.writeIfSubagentUnchanged({ expected: task, events });
      if (!result.committed)
        return yield* peerFailure(
          "The delegated task changed while synchronizing.",
          "STALE_TASK_VERSION",
          "sync",
          "unknown",
          true,
        );
    },
    (effect, parent) =>
      executor.withLock(parent, effect).pipe(
        Effect.catchIf(
          (error) => error._tag !== "OrchestratorMcpFailure",
          (cause) =>
            Effect.logError("peer.delegation.project", cause).pipe(
              Effect.andThen(
                Effect.fail(
                  peerFailure(
                    "Unable to synchronize the delegated task.",
                    "HISTORY_PERSISTENCE_DEGRADED",
                    "sync",
                    "unknown",
                    true,
                  ),
                ),
              ),
            ),
        ),
      ),
  );
});
