import {
  canonicalJsonDigest,
  CommandId,
  ContextTransferId,
  isDelegatedAppThread,
  OrchestrationV2Actor,
  OrchestrationV2AppThread,
  type OrchestrationV2Command,
  OrchestrationV2ContextSourcePoint,
  OrchestrationV2ContextTransfer,
  OrchestrationV2CreationSource,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  sideChatContextThreadId,
  ThreadGroup,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { TaskPolicyError } from "./TaskOwnershipPolicy.ts";
import type { ProjectionStoreV2 } from "./ProjectionStore.ts";

type ForkCommand = Extract<OrchestrationV2Command, { type: "thread.fork" }>;

// The client may allocate fresh command, target and transfer IDs on retry. The receipt
// owns the first target and the transfer retains the input fingerprint after event pruning.
export function forkCommandWithReceipt(command: ForkCommand): ForkCommand {
  if (command.clientRequestId === undefined) return command;
  const key = canonicalJsonDigest([command.createdBy, command.clientRequestId]);
  return { ...command, commandId: CommandId.make(`command:fork-request:${key}`) };
}

function forkTransferId(input: {
  readonly clientRequestId: string;
  readonly sourceThreadId: ThreadId;
  readonly sourcePoint: ForkCommand["sourcePoint"] | OrchestrationV2ContextSourcePoint;
  readonly title?: string | undefined;
  readonly sideChat?: boolean | undefined;
  readonly createdBy: OrchestrationV2Actor;
}) {
  const digest = canonicalJsonDigest([
    input.sourceThreadId,
    input.createdBy,
    input.clientRequestId,
    input.sourcePoint,
    input.title,
    input.sideChat === true,
  ]);
  return ContextTransferId.make(`context-transfer:fork-request:${digest}`);
}

export const verifyForkReplay = Effect.fn("ThreadForkService.verifyForkReplay")(function* (
  command: ForkCommand,
  targetThreadId: ThreadId,
  store: Pick<ProjectionStoreV2["Service"], "getThreadRecords">,
) {
  if (command.clientRequestId === undefined) return;
  const id = forkTransferId({ ...command, clientRequestId: command.clientRequestId });
  const { contextTransfers } = yield* store.getThreadRecords(targetThreadId, ["contextTransfers"]);
  if (
    !contextTransfers.some(
      (transfer) =>
        transfer.id === id &&
        transfer.type === "fork" &&
        transfer.sourceThreadId === command.sourceThreadId &&
        transfer.targetThreadId === targetThreadId,
    )
  )
    return yield* new TaskPolicyError({
      reasonCode: "IDEMPOTENCY_CONFLICT",
      stage: "thread.fork",
      commitState: "not_submitted",
      retryable: false,
      message: "IDEMPOTENCY_CONFLICT. This clientRequestId already identifies a different fork.",
    });
});

export interface ThreadForkPlanV2 {
  readonly targetThread: OrchestrationV2AppThread;
  readonly transfer: OrchestrationV2ContextTransfer;
}

export class ThreadForkPlanError extends Schema.TaggedError<ThreadForkPlanError>()(
  "ThreadForkPlanError",
  {
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** waiting means provider-finished with checkpoint capture pending. */
export function isForkableSourceRunStatus(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "completed" ||
    status === "waiting" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled"
  );
}

export function forkableSourceRunStatusError(
  run: Pick<OrchestrationV2Run, "id" | "status">,
): string {
  return `Fork source run ${run.id} is ${run.status}; in-progress and rolled-back runs cannot be forked.`;
}

export interface ThreadForkServiceV2Shape {
  readonly plan: (input: {
    readonly clientRequestId?: string | undefined;
    readonly requestedSourcePoint?: ForkCommand["sourcePoint"];
    readonly sourceProjection: Pick<OrchestrationV2ThreadProjection, "thread">;
    /** Null only for a side chat whose parent has no stable run yet. */
    readonly sourceRun: OrchestrationV2Run | null;
    readonly sourceProviderThread: OrchestrationV2ProviderThread | undefined;
    readonly sourceTokenUsage?: OrchestrationV2ProviderTurnTokenUsage | undefined;
    readonly canonicalSourcePoint: OrchestrationV2ContextSourcePoint;
    readonly transferId: ContextTransferId;
    readonly targetThreadId: ThreadId;
    readonly title?: string;
    readonly sideChat?: boolean;
    /** The group the fork joins: its source's, or one made for both. Not for a side chat. */
    readonly group?: ThreadGroup;
    readonly createdBy: OrchestrationV2Actor;
    readonly creationSource: OrchestrationV2CreationSource;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<ThreadForkPlanV2, ThreadForkPlanError>;
}

export class ThreadForkServiceV2 extends Context.Service<
  ThreadForkServiceV2,
  ThreadForkServiceV2Shape
>()("t3/orchestration-v2/ThreadForkService/ThreadForkServiceV2") {}

export const layer: Layer.Layer<ThreadForkServiceV2> = Layer.succeed(
  ThreadForkServiceV2,
  ThreadForkServiceV2.of({
    plan: Effect.fn("ThreadForkService.plan")(function* (input) {
      const { sourceRun } = input;
      const sourceLineage = input.sourceProjection.thread.lineage;
      // A task a linked environment delegated here is a subagent of a remote thread.
      if (
        input.sideChat &&
        (sourceLineage.sideChat || isDelegatedAppThread(input.sourceProjection.thread))
      ) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: sourceLineage.sideChat
            ? "A side chat cannot start another side chat."
            : "A subagent cannot start a side chat.",
        });
      }
      if (sourceRun !== null && !isForkableSourceRunStatus(sourceRun.status)) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: forkableSourceRunStatusError(sourceRun),
        });
      }
      // The remote parent delegated the source thread, not its forks.
      // Nor is a fork a step of the run its source was one of, or part of its move.
      const {
        delegatedFrom: _delegatedFrom,
        workflowRun: _workflowRun,
        handoff: _handoff,
        movedSubagentBranches: _movedSubagentBranches,
        // The source's rewind is not the fork's to wait on.
        rollbackRequestId: _rollbackRequestId,
        // A side chat or a hidden fork joins no group, and no fork does while Thread groups is off.
        group: _group,
        // Attached parent topology belongs to the source thread, never its forks or side chats.
        attachedParentThreadId: _attachedParentThreadId,
        ...inherited
      } = input.sourceProjection.thread;
      const contextThreadId = input.sideChat ? null : sideChatContextThreadId(sourceLineage);
      const targetThread: OrchestrationV2AppThread = {
        ...inherited,
        ...(input.group === undefined ? {} : { group: input.group }),
        // PR context follows the conversation; watches and review ownership stay with the source.
        pullRequests: input.sourceProjection.thread.pullRequests?.map(
          ({ watch: _watch, endedWatch: _endedWatch, reviewTarget: _reviewTarget, ...link }) =>
            link,
        ),
        createdBy: input.createdBy,
        creationSource: input.creationSource,
        id: input.targetThreadId,
        title: input.title ?? `${input.sourceProjection.thread.title} fork`,
        // The source's title job and rename stay with the source thread.
        titleRegeneration: null,
        lastTitleRegeneration: null,
        titleRenamed: false,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: input.sourceProjection.thread.id,
          relationshipToParent: "fork",
          rootThreadId: sourceLineage.rootThreadId,
          ...(contextThreadId === null ? {} : { sideChatContextThreadId: contextThreadId }),
          ...(input.sideChat ? { sideChat: true } : {}),
        },
        forkedFrom:
          sourceRun === null
            ? null
            : { type: "run", threadId: input.sourceProjection.thread.id, runId: sourceRun.id },
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        unsettledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastSnoozeWakeAt: null,
        limitRecovery: null,
        rollbackFailure: null,
        rollbackUnrestored: null,
        pinnedAt: null,
        pinOrderKey: null,
        activeOrderKey: null,
        activeOrderAt: null,
        autoSettleDisabledAt: null,
        // A guest link belongs to the thread it was made for.
        guestShare: null,
        lastVisitedAt: null,
        // A fork is a new thread; it does not inherit how often the source was opened.
        opens: null,
        deletedAt: null,
      };
      const transfer: OrchestrationV2ContextTransfer = {
        id:
          input.clientRequestId === undefined
            ? input.transferId
            : forkTransferId({
                ...input,
                sourceThreadId: input.sourceProjection.thread.id,
                clientRequestId: input.clientRequestId,
                sourcePoint: input.requestedSourcePoint ?? input.canonicalSourcePoint,
              }),
        type: "fork",
        sourceThreadId: input.sourceProjection.thread.id,
        targetThreadId: input.targetThreadId,
        sourcePoint: input.canonicalSourcePoint,
        basePoint: null,
        sourceProviderInstanceId:
          sourceRun?.providerInstanceId ?? input.sourceProjection.thread.providerInstanceId,
        // Only native forks retain this context; portable handoffs rebuild it.
        sourceTokenUsage:
          (sourceRun?.status === "completed" || sourceRun?.status === "waiting") &&
          input.sourceProviderThread?.nativeThreadRef?.strength === "strong"
            ? input.sourceTokenUsage
            : undefined,
        targetProviderInstanceId: null,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: input.createdBy,
        error:
          input.sourceProviderThread?.nativeThreadRef?.strength === "strong"
            ? null
            : "Source provider thread does not expose a strong native thread ref.",
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
        consumedAt: null,
      };
      return { targetThread, transfer };
    }),
  }),
);
