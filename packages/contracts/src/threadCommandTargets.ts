import * as Schema from "effect/Schema";
import { TurnRecoveryTarget } from "./threadRecovery.ts";
import {
  CommandId,
  ProjectId,
  ProviderThreadId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** Maximum nesting depth for attached child sessions under a listed thread. */
export const MAX_ATTACHED_PARENT_DEPTH = 3;

export const OrchestrationV2DispatchExpectations = Schema.Struct({
  requireIdle: Schema.optional(Schema.Literal(true)),
  turnRecovery: Schema.optionalKey(TurnRecoveryTarget),
  expectedProviderThreadId: Schema.optional(Schema.NullOr(ProviderThreadId)),
  expectedProjectId: Schema.optional(ProjectId),
  expectedWorktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  expectedAttachedParent: Schema.optional(
    Schema.Struct({
      childThreadId: ThreadId,
      parentThreadId: ThreadId,
    }),
  ),
});
export type OrchestrationV2DispatchExpectations = typeof OrchestrationV2DispatchExpectations.Type;

type DispatchParticipant = {
  readonly id: ThreadId;
  readonly attachedParentThreadId?: ThreadId | null | undefined;
};

export function dispatchTargetSnapshot(
  target: DispatchParticipant & { readonly worktreePath: string | null },
  sender: DispatchParticipant | undefined,
) {
  const relation =
    sender?.attachedParentThreadId === target.id
      ? { childThreadId: sender.id, parentThreadId: target.id }
      : sender && target.attachedParentThreadId === sender.id
        ? { childThreadId: target.id, parentThreadId: sender.id }
        : undefined;
  return {
    expectedWorktreePath: target.worktreePath,
    ...(relation ? { expectedAttachedParent: relation } : {}),
  };
}

const workspaceTarget = {
  commandId: CommandId,
  threadId: ThreadId,
  projectId: ProjectId,
  expectedProjectId: ProjectId,
  expectedWorktreePath: Schema.NullOr(TrimmedNonEmptyString),
};

export const ThreadWorkspaceMove = Schema.Struct({
  type: Schema.Literal("thread.workspace.move"),
  ...workspaceTarget,
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
});

/** The project is rooted at the folder the thread already works in, so its cwd never changes. */
export const ThreadProjectAdoptFolder = Schema.Struct({
  type: Schema.Literal("thread.project.adopt-folder"),
  ...workspaceTarget,
});
