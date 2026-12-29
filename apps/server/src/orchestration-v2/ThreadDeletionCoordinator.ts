import {
  CommandId,
  isListedThreadLineage,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { ProjectionStoreV2 } from "./ProjectionStore.ts";
import type { ThreadCommandExecutor } from "./ThreadCommandExecutor.ts";
import { planThreadDeletion } from "./ThreadDeletion.ts";
import {
  blocksParentRemoval,
  parentRemovalFailure,
  TaskPolicyError,
} from "./TaskOwnershipPolicy.ts";

type Delete = Extract<OrchestrationV2Command, { type: "thread.delete" }>;

export function createThreadDeletionCoordinator(
  projections: ProjectionStoreV2["Service"],
  locks: ThreadCommandExecutor["Service"],
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
  sql?: SqlClient.SqlClient,
) {
  const checkLaunches = Effect.fn("ThreadDeletion.checkLaunches")(function* (
    parentThreadId: ThreadId,
    operation: "archive" | "delete",
  ) {
    if (!sql) return;
    const pending = yield* Effect.gen(function* () {
      // Peer storage is created lazily on the first link operation.
      const tables =
        yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'peer_delegation_intents'`;
      if (!tables.length) return false;
      const rows = yield* sql`SELECT 1 FROM peer_delegation_intents
        WHERE parent_thread_id = ${parentThreadId} AND state <> 'registered'
          AND remote_stop_state <> 'confirmed' LIMIT 1`;
      return rows.length > 0;
    }).pipe(
      Effect.mapError(
        (cause) =>
          new TaskPolicyError({
            parentThreadId,
            cause,
            reasonCode: "HISTORY_PERSISTENCE_DEGRADED",
            stage: `thread.${operation}`,
            message: "Unable to verify pending peer launches.",
            commitState: "not_submitted",
            retryable: true,
          }),
      ),
    );
    if (pending)
      return yield* new TaskPolicyError({
        parentThreadId,
        reasonCode: "TARGET_BUSY",
        stage: `thread.${operation}`,
        message: "A linked task is awaiting registration or stop confirmation.",
        commitState: "not_submitted",
        retryable: true,
      });
  });
  const liveSideChats = Effect.fn("ThreadDeletion.liveSideChats")(function* (threadId: ThreadId) {
    const { contextTransfers } = yield* projections
      .getThreadRecords(threadId, ["contextTransfers"])
      .pipe(
        Effect.catchTags({
          ProjectionStoreThreadNotFoundError: () => Effect.succeed({ contextTransfers: [] }),
        }),
      );
    const children = new Set<ThreadId>();
    for (const transfer of contextTransfers) {
      if (transfer.type !== "fork" || transfer.sourceThreadId !== threadId) continue;
      const child = yield* projections.findThread(transfer.targetThreadId);
      if (child?.lineage.sideChat && child.deletedAt === null && child.id !== threadId)
        children.add(child.id);
    }
    return Array.from(children).sort();
  });

  const family = Effect.fn("ThreadDeletion.family")(function* (
    threadId: ThreadId,
    deleting: boolean,
  ) {
    const queue = [threadId, ...(yield* liveSideChats(threadId))];
    if (!deleting) return { cascade: queue.slice(1), attached: [] };
    const nested = yield* projections.listLiveNestedThreads(threadId);
    const children = new Map<ThreadId, ThreadId[]>();
    for (const child of nested) {
      if (!child.parentThreadId) continue;
      const siblings = children.get(child.parentThreadId) ?? [];
      siblings.push(child.threadId);
      children.set(child.parentThreadId, siblings);
    }
    const removed = new Set(queue);
    const survivors = new Set<ThreadId>();
    for (let index = 0; index < queue.length; index++) {
      const parent = queue[index]!;
      for (const child of children.get(parent)?.sort() ?? []) {
        if (removed.has(child)) continue;
        removed.add(child);
        queue.push(child);
      }
      for (const child of yield* projections.listLiveAttachedChildThreadIds(parent)) {
        survivors.add(child);
      }
    }
    return {
      cascade: queue.slice(1),
      attached: Array.from(survivors)
        .filter((id) => !removed.has(id))
        .sort(),
    };
  });

  // Hold the topology lock outside this call. Parent before descendants matches fork and subagent intake.
  function withParticipants<A, E, R>(
    threadId: ThreadId,
    deleting: boolean,
    use: (cascade: ThreadId[], attached: ThreadId[]) => Effect.Effect<A, E, R>,
  ) {
    return locks.withLock(
      threadId,
      Effect.gen(function* () {
        const { cascade, attached } = yield* family(threadId, deleting);
        return yield* [...cascade, ...attached].reduceRight(
          (locked, id) => locks.withLock(id, locked),
          use(cascade, attached),
        );
      }),
    );
  }

  const plan = Effect.fn("ThreadDeletion.plan")(function* (
    command: Delete,
    cascade: readonly ThreadId[],
    attached: readonly ThreadId[],
    now: DateTime.Utc,
  ) {
    if (command.onlyIfUnused) {
      const usage = yield* projections.getThreadRecords(command.threadId, ["runs", "messages"]);
      if (usage.runs.length || usage.messages.length) return { events: [], effects: [] };
    }
    const threadIds = [command.threadId, ...cascade];
    const plans = yield* Effect.forEach(threadIds, (threadId) =>
      Effect.gen(function* () {
        const projection = yield* projections.getThreadRecords(
          threadId,
          [
            "runs",
            "attempts",
            "nodes",
            "providerTurns",
            "runtimeRequests",
            "subagents",
            "providerSessions",
          ],
          { recentCommandRuns: { keepRunIds: [] }, runtimeRequestStatuses: ["pending"] },
        );
        yield* checkLaunches(threadId, "delete");
        const blocking = projection.subagents.find(blocksParentRemoval);
        if (blocking) return yield* parentRemovalFailure(blocking, "delete");
        // A takeover ends the delegation, but the child is still in the deletion cascade.
        for (const task of projection.subagents) {
          const childId = task.childThreadId;
          if (childId === null || task.ownership?.owner !== "user" || !cascade.includes(childId))
            continue;
          const child = yield* projections.getThreadRecords(childId, ["runs"], {
            runStatuses: ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
          });
          if (child.runs.length) return yield* parentRemovalFailure(task, "delete");
        }
        return yield* planThreadDeletion({
          command:
            threadId === command.threadId
              ? command
              : {
                  ...command,
                  threadId,
                  commandId: CommandId.make(`${command.commandId}:cascade:${threadId}`),
                },
          projection,
          attachmentIds: yield* projections.getThreadAttachmentIds(threadId),
          now,
          idAllocator,
        });
      }),
    );
    const events: OrchestrationV2DomainEvent[] = plans.flatMap((entry) => entry.events);
    const removed = new Set(threadIds);
    for (const childId of attached) {
      const child = yield* projections.findThread(childId);
      let parentId = child?.attachedParentThreadId ?? null;
      if (!child || child.deletedAt !== null || !parentId || !removed.has(parentId)) continue;
      const seen = new Set([childId]);
      while (parentId) {
        if (seen.has(parentId)) {
          parentId = null;
          break;
        }
        seen.add(parentId);
        const parent: OrchestrationV2AppThread | null = yield* projections.findThread(parentId);
        if (
          parent &&
          !removed.has(parentId) &&
          parent.deletedAt === null &&
          isListedThreadLineage(parent.lineage)
        )
          break;
        parentId = parent?.attachedParentThreadId ?? null;
      }
      events.push({
        id: yield* idAllocator.allocate.event({ threadId: childId, commandId: command.commandId }),
        type: "thread.tags-updated",
        threadId: childId,
        providerInstanceId: child.providerInstanceId,
        occurredAt: now,
        payload: { ...child, attachedParentThreadId: parentId },
      });
    }
    return {
      events,
      effects: plans.flatMap((entry) => entry.effects),
      cancelUnsettledEffects: {
        threadIds,
        effectTypes: [
          "provider-runtime.continue",
          "thread-title.generate",
          "provider-turn.start",
          "provider-turn.restart",
          "provider-thread.rollback",
        ] as const,
        reason: "Thread deleted.",
      },
    };
  });
  return { withParticipants, plan, checkLaunches };
}
