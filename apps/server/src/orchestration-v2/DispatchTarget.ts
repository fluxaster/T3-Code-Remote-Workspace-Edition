import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { manualResumeRunId, resolveThreadRecoveryPlan } from "@t3tools/shared/threadRecovery";
import * as Effect from "effect/Effect";
import { isActiveRun } from "./CommandPolicy.ts";

type Message = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

export function hasDispatchExpectations(command: Message) {
  return (
    command.expectedProjectId !== undefined ||
    command.expectedWorktreePath !== undefined ||
    command.expectedAttachedParent !== undefined
  );
}

export const checkDispatchTarget = Effect.fn("checkDispatchTarget")(function* <E>(
  command: Message,
  find: (threadId: ThreadId) => Effect.Effect<OrchestrationV2AppThread | null, E>,
) {
  const { expectedProjectId, expectedWorktreePath, expectedAttachedParent: relation } = command;
  if (!hasDispatchExpectations(command)) return;
  const target = yield* find(command.threadId);
  if (!target || target.deletedAt !== null) return "The target thread no longer exists.";
  if (
    (expectedProjectId !== undefined && target.projectId !== expectedProjectId) ||
    (expectedWorktreePath !== undefined && target.worktreePath !== expectedWorktreePath)
  ) {
    return "The target thread moved to another workspace. Review its location before sending.";
  }
  if (!relation) return;
  const { childThreadId, parentThreadId } = relation;
  const toChild = command.threadId === childThreadId && command.senderThreadId === parentThreadId;
  const toParent = command.threadId === parentThreadId && command.senderThreadId === childThreadId;
  if (childThreadId === parentThreadId || (!toChild && !toParent)) {
    return "The expected parent and child must be the sender and target.";
  }
  const source = yield* find(toChild ? parentThreadId : childThreadId);
  if (
    !source ||
    source.deletedAt !== null ||
    (toChild ? target : source).attachedParentThreadId !== parentThreadId
  ) {
    return "The attachment between these threads changed. Review the target before sending.";
  }
});

export function dispatchPreconditionError(
  command: Message,
  projection: OrchestrationV2ThreadProjection,
) {
  const { thread } = projection;
  if (
    command.expectedProviderThreadId !== undefined &&
    command.expectedProviderThreadId !== thread.activeProviderThreadId
  ) {
    return "The active conversation changed before the command started.";
  }
  if (
    command.requireIdle &&
    (command.dispatchMode.type !== "start_immediately" ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      projection.runs.some((run) => isActiveRun(run) || run.status === "queued") ||
      projection.runtimeRequests.some((request) => request.status === "pending") ||
      (command.modelSelection !== undefined &&
        !modelSelectionsEqual(command.modelSelection, thread.modelSelection)))
  ) {
    return "This action requires an idle session with the same model.";
  }
  const recovery = command.turnRecovery;
  if (recovery !== undefined) {
    const plan = resolveThreadRecoveryPlan(projection);
    if (
      !command.requireIdle ||
      !command.modelSelection ||
      command.manualContinuationOfRunId !== plan.sourceRunId ||
      command.expectedProviderThreadId !== plan.provider?.id ||
      recovery.providerSessionId !== plan.provider?.providerSessionId ||
      recovery.failureItemId !== plan.failure?.id ||
      recovery.action !== plan.primary ||
      plan.blockedReason !== null ||
      command.text.length !== 0 ||
      command.attachments.length !== 0 ||
      command.context ||
      command.freshContext ||
      command.sourcePlanRef ||
      command.guestMessageId ||
      command.linkedSender ||
      command.senderThreadId ||
      command.notification ||
      command.idleCompaction ||
      command.restartContinuationOfRunId ||
      command.usageLimitContinuationOfRunId
    ) {
      return "This failure can no longer be recovered from that run.";
    }
    return null;
  }
  if (command.manualContinuationOfRunId === undefined) return null;
  if (
    command.dispatchMode.type !== "start_immediately" ||
    manualResumeRunId(projection) !== command.manualContinuationOfRunId ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    projection.runtimeRequests.some((request) => request.status === "pending")
  ) {
    return "This thread can no longer be resumed from that run.";
  }
  return null;
}

export function continuationFields(command: Message) {
  return {
    ...(command.restartContinuationOfRunId === undefined
      ? {}
      : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
    ...(command.manualContinuationOfRunId === undefined
      ? {}
      : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
    ...(command.turnRecovery ? { recoveryAction: command.turnRecovery.action } : {}),
    ...(command.usageLimitContinuationOfRunId === undefined
      ? {}
      : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
  };
}
