import * as Schema from "effect/Schema";
import {
  CommandId,
  NonNegativeInt,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "./baseSchemas.ts";

export const MessageDeliveryReceipt = Schema.Struct({
  delivery: Schema.Literals(["started", "queued", "steered", "restarted"]),
  read: Schema.optionalKey(Schema.Boolean),
});
export type MessageDeliveryReceipt = typeof MessageDeliveryReceipt.Type;

export const OrchestrationV2DispatchCommandResult = Schema.Struct({
  sequence: NonNegativeInt,
  delivery: Schema.optionalKey(MessageDeliveryReceipt.fields.delivery),
  read: MessageDeliveryReceipt.fields.read,
  deliveryUnconfirmed: Schema.optionalKey(Schema.Literal(true)),
});
export type OrchestrationV2DispatchCommandResult = typeof OrchestrationV2DispatchCommandResult.Type;

export const ThreadRecoveryAction = Schema.Literals(["retry", "continue", "reconnect"]);
export type ThreadRecoveryAction = typeof ThreadRecoveryAction.Type;

export const TurnRecoveryTarget = Schema.Struct({
  action: Schema.Literals(["retry", "continue"]),
  failureItemId: TurnItemId,
  providerSessionId: Schema.NullOr(ProviderSessionId),
});
export type TurnRecoveryTarget = typeof TurnRecoveryTarget.Type;

export const ReconnectThreadSessionInput = Schema.Struct({
  commandId: CommandId,
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  expectedProviderSessionId: Schema.NullOr(ProviderSessionId),
  expectedRunId: Schema.NullOr(RunId),
});
export type ReconnectThreadSessionInput = typeof ReconnectThreadSessionInput.Type;

export const ReconnectThreadSessionResult = Schema.Struct({
  status: Schema.Literals(["connected", "deferred", "superseded"]),
});
export type ReconnectThreadSessionResult = typeof ReconnectThreadSessionResult.Type;

export class ReconnectThreadSessionError extends Schema.TaggedError<ReconnectThreadSessionError>()(
  "ReconnectThreadSessionError",
  { threadId: ThreadId },
) {
  override get message() {
    return "Could not reconnect the session.";
  }
}

export const OrchestrationV2ForceStopThreadInput = Schema.Struct({
  threadId: ThreadId,
  /** The run the user saw ignore Stop; Force stop refuses once a newer run has started. */
  runId: Schema.optionalKey(RunId),
});
export type OrchestrationV2ForceStopThreadInput = typeof OrchestrationV2ForceStopThreadInput.Type;

export const OrchestrationV2ForceStopThreadResult = Schema.Struct({
  /**
   * `killed`: its own agent processes were killed. `released`: its provider session was torn
   * down (killing the agent's process group) or handed to its newer run. `releasing`: teardown
   * continues on the server. `shared`: the agent process also works for `sharedWithThreadIds`,
   * so only this thread's turn was ended.
   */
  outcome: Schema.Literals(["killed", "released", "releasing", "shared"]),
  sharedWithThreadIds: Schema.Array(ThreadId),
});
export type OrchestrationV2ForceStopThreadResult = typeof OrchestrationV2ForceStopThreadResult.Type;

export class OrchestrationV2ForceStopThreadError extends Schema.TaggedError<OrchestrationV2ForceStopThreadError>()(
  "OrchestrationV2ForceStopThreadError",
  {
    threadId: ThreadId,
    /** `superseded`: a newer run started since the user asked; nothing was stopped. */
    reason: Schema.optional(Schema.Literal("superseded")),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "superseded"
      ? "A new turn started, so nothing was force stopped."
      : "Failed to force stop the agent.";
  }
}
