import type {
  OrchestrationV2Actor,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2CreationSource,
  OrchestrationV2Run,
} from "./orchestrationV2.ts";

export interface ProviderTurnOrigin {
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  readonly scheduled: boolean;
  readonly subagent: boolean;
}

export interface ProviderTurnSource {
  readonly origin?: ProviderTurnOrigin;
  readonly restartContinuation?: boolean;
}

export function providerTurnSource(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "scheduledTaskId"
  >,
  thread: Pick<OrchestrationV2AppThread, "lineage">,
  run: Pick<OrchestrationV2Run, "restartContinuationOfRunId">,
): ProviderTurnSource {
  return {
    origin: {
      createdBy: message.createdBy,
      creationSource: message.creationSource,
      scheduled: message.scheduledTaskId !== undefined,
      subagent: thread.lineage.relationshipToParent === "subagent",
    },
    ...(run.restartContinuationOfRunId !== undefined ? { restartContinuation: true } : {}),
  };
}
