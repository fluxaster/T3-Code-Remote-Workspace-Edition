import {
  CollaborationArtifacts,
  compareInteractionModes,
  intersectRuntimeModes,
  CollaborationFailure,
  evaluatePermissionMonotonicity,
  NonNegativeInt,
  OrchestrationV2ProviderFailure,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadRun,
  OrchestratorMcpThreadTimelineItem,
  OrchestratorMcpThreadWaitResult,
  PendingRequestSummary,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const extraResult = {
  failure: Schema.optional(Schema.Union([CollaborationFailure, OrchestrationV2ProviderFailure])),
  artifacts: Schema.optional(CollaborationArtifacts),
};

const requests = {
  pendingRequests: Schema.optional(Schema.Array(PendingRequestSummary)),
};

// Preserve extensions from newer peers when decoding the older thread_read / wait contracts.
export const PeerTimelineItem = Schema.Struct({
  ...OrchestratorMcpThreadTimelineItem.fields,
  ...extraResult,
  textLength: Schema.optional(NonNegativeInt),
  totalTextLength: Schema.optional(NonNegativeInt),
  textOffset: Schema.optional(NonNegativeInt),
});
export type PeerTimelineItem = typeof PeerTimelineItem.Type;

export const PeerThreadRead = Schema.Struct({
  ...OrchestratorMcpThreadReadResult.fields,
  ...requests,
  ...extraResult,
  thread: Schema.Struct({ ...OrchestratorMcpThreadReadResult.fields.thread.fields, ...requests }),
  items: Schema.Array(PeerTimelineItem),
  recentRuns: Schema.Array(Schema.Struct({ ...OrchestratorMcpThreadRun.fields, ...extraResult })),
});
export type PeerThreadRead = typeof PeerThreadRead.Type;

export const PeerThreadWait = Schema.Struct({
  ...OrchestratorMcpThreadWaitResult.fields,
  ...requests,
  ...extraResult,
});
export type PeerThreadWait = typeof PeerThreadWait.Type;

type Modes = {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
};

export function peerLimits(
  caller: Modes,
  organization: RuntimeMode | undefined,
  access: RuntimeMode | undefined,
  ...limits: readonly (Modes | undefined)[]
): Modes {
  return {
    runtimeMode: intersectRuntimeModes(
      caller.runtimeMode,
      organization,
      access,
      ...limits.map((mode) => mode?.runtimeMode),
    ),
    interactionMode: limits.reduce<ProviderInteractionMode>(
      (mode, limit) =>
        limit && compareInteractionModes(limit.interactionMode, mode) < 0
          ? limit.interactionMode
          : mode,
      caller.interactionMode,
    ),
  };
}

export const checkPeerModes = (ceiling: Modes, requested: Modes, label?: string) => {
  const permission = evaluatePermissionMonotonicity(ceiling, requested);
  if (permission.ok) return Effect.void;
  const { ok: _ok, ...details } = permission;
  const runtime = details.reasonCode === "PERMISSION_ESCALATION_BLOCKED";
  return Effect.fail(
    new OrchestratorMcpFailure({
      ...details,
      code: runtime ? "runtime_mode_escalation_denied" : "interaction_mode_escalation_denied",
      message:
        runtime && label !== undefined
          ? `Linked environment "${label}" was linked with ${ceiling.runtimeMode} access, so work there cannot run in ${requested.runtimeMode}. Omit runtimeMode to run it at a mode up to ${ceiling.runtimeMode}, or link it again with broader access.`
          : `Child ${runtime ? "runtime" : "interaction"} mode ${details.requestedMode} is broader than parent mode ${details.effectiveCeiling}.`,
    }),
  );
};

export const nestedDelegationDenied = new OrchestratorMcpFailure({
  code: "capability_denied",
  reasonCode: "NESTED_SUBAGENT_NOT_ALLOWED",
  stage: "permission",
  retryable: false,
  commitState: "not_submitted",
  message: "A delegated thread cannot launch another subagent.",
});
