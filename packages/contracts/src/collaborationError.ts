import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const CollaborationReasonCode = Schema.Literals([
  "MODEL_NOT_FOUND",
  "MODEL_UNSUPPORTED_VERSION",
  "PROVIDER_NOT_CONFIGURED",
  "PROVIDER_DISABLED",
  "PROVIDER_NOT_INSTALLED",
  "PROVIDER_UNAVAILABLE",
  "TARGET_UNREACHABLE",
  "HOST_BUSY",
  "DEVICE_CAPACITY_REACHED",
  "HOST_CAPACITY_REACHED",
  "MCP_STREAM_LIMIT_REACHED",
  "AUTH_UNAUTHENTICATED",
  "CREDENTIAL_EXPIRED",
  "ACCOUNT_ERROR",
  "QUOTA_EXHAUSTED",
  "RATE_LIMITED",
  "PERMISSION_ESCALATION_BLOCKED",
  "RUNTIME_MODE_UNSUPPORTED",
  "INTERACTION_MODE_BLOCKED",
  "NESTED_SUBAGENT_NOT_ALLOWED",
  "APPROVAL_REQUIRED",
  "APPROVAL_REJECTED",
  "APPROVAL_CANCELLED",
  "APPROVAL_EXPIRED",
  "APPROVAL_UNAVAILABLE",
  "APPROVAL_CALLBACK_FAILED",
  "APPROVAL_DELIVERY_UNCONFIRMED",
  "ELICITATION_UNSUPPORTED",
  "THREAD_NOT_FOUND",
  "THREAD_ARCHIVED",
  "THREAD_DELETED",
  "THREAD_CLOSED",
  "THREAD_READ_ONLY",
  "THREAD_NOT_STEERABLE",
  "TARGET_BUSY",
  "TARGET_AWAITING_INPUT",
  "FORK_SOURCE_NOT_READY",
  "MERGE_TARGET_UNRELATED",
  "MERGE_PENDING",
  "WAIT_SELF",
  "WAIT_CYCLE_DETECTED",
  "TASK_ALREADY_FINISHED",
  "TASK_OWNERSHIP_CHANGED",
  "TASK_TAKEN_OVER",
  "STALE_TASK_VERSION",
  "STOP_UNCONFIRMED",
  "DELIVERY_UNCONFIRMED",
  "IDEMPOTENCY_CONFLICT",
  "RESULT_TOO_LARGE",
  "RESULT_INCOMPLETE",
  "ARTIFACT_NOT_FOUND",
  "ARTIFACT_ACCESS_DENIED",
  "ARTIFACT_CHANGED",
  "MEDIA_UNSUPPORTED",
  "MEDIA_TOO_LARGE",
  "MEDIA_CHECKSUM_MISMATCH",
  "VERSION_CONFLICT",
  "WORKTREE_PREPARATION_FAILED",
  "HISTORY_INCOMPLETE",
  "HISTORY_PERSISTENCE_DEGRADED",
]);
export type CollaborationReasonCode = typeof CollaborationReasonCode.Type;

export const CollaborationCommitState = Schema.Literals(["not_submitted", "accepted", "unknown"]);
export type CollaborationCommitState = typeof CollaborationCommitState.Type;

const PermissionMode = Schema.Union([RuntimeMode, ProviderInteractionMode]);
const failureDetails = {
  resetAt: Schema.optional(IsoDateTime),
  retryAfterMs: Schema.optional(NonNegativeInt),
  requestedMode: Schema.optional(PermissionMode),
  effectiveCeiling: Schema.optional(PermissionMode),
  supportedRuntimeModes: Schema.optional(Schema.Array(RuntimeMode)),
  partialResultAvailable: Schema.optional(Schema.Boolean),
  nextActions: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
};

export const CollaborationFailure = Schema.Struct({
  reasonCode: CollaborationReasonCode,
  stage: TrimmedNonEmptyString,
  commitState: CollaborationCommitState,
  retryable: Schema.Boolean,
  message: Schema.optional(Schema.String),
  ...failureDetails,
});
export type CollaborationFailure = typeof CollaborationFailure.Type;

/** Legacy errors keep their original code and message even when the peer has no structured data. */
export const optionalCollaborationFailureFields = {
  reasonCode: Schema.optional(CollaborationReasonCode),
  stage: Schema.optional(CollaborationFailure.fields.stage),
  commitState: Schema.optional(CollaborationCommitState),
  retryable: Schema.optional(CollaborationFailure.fields.retryable),
  ...failureDetails,
};

const approvalOutcomes = {
  required: "APPROVAL_REQUIRED",
  cancelled: "APPROVAL_CANCELLED",
  expired: "APPROVAL_EXPIRED",
  unavailable: "APPROVAL_UNAVAILABLE",
  callback_failed: "APPROVAL_CALLBACK_FAILED",
  delivery_unconfirmed: "APPROVAL_DELIVERY_UNCONFIRMED",
  elicitation_unsupported: "ELICITATION_UNSUPPORTED",
} as const satisfies Record<string, CollaborationReasonCode>;

/** An unanswered or automatically declined request carries no evidence of the user's decision. */
export function classifyApprovalFailure(
  input:
    | { readonly outcome: "declined"; readonly actor: "user" | "agent" | "system" | "unknown" }
    | { readonly outcome: keyof typeof approvalOutcomes },
) {
  if (input.outcome === "declined") {
    return input.actor === "user" ? "APPROVAL_REJECTED" : "APPROVAL_UNAVAILABLE";
  }
  return approvalOutcomes[input.outcome];
}

export const OrchestrationV2ProviderFailureClass = Schema.Literals([
  "usage_limit",
  "provider_error",
  "transport_error",
  "permission_error",
  "validation_error",
  "unknown",
]);
export type OrchestrationV2ProviderFailureClass = typeof OrchestrationV2ProviderFailureClass.Type;

const OrchestrationV2ProviderFailureMessage = TrimmedNonEmptyString.check(
  Schema.isMaxLength(4_096),
);
const OrchestrationV2ProviderFailureCode = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

export const GoogleAccountVerificationUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(4_096),
  Schema.isPattern(
    /^https:\/\/accounts\.google\.com\/(?:v3\/)?signin\/continue\?[^\s\p{Cc}\\#]+$/u,
  ),
);

/** Producers must redact credentials from diagnostic text before construction. */
export const OrchestrationV2ProviderFailure = Schema.Struct({
  ...optionalCollaborationFailureFields,
  class: OrchestrationV2ProviderFailureClass,
  message: OrchestrationV2ProviderFailureMessage,
  code: Schema.NullOr(OrchestrationV2ProviderFailureCode),
  retryable: Schema.NullOr(Schema.Boolean),
  resetAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  verificationUrl: Schema.optionalKey(GoogleAccountVerificationUrl),
});
export type OrchestrationV2ProviderFailure = typeof OrchestrationV2ProviderFailure.Type;

export const OrchestrationV2ProviderRetry = Schema.Struct({
  attempt: PositiveInt,
  maxAttempts: Schema.NullOr(PositiveInt),
  retryDelayMs: Schema.NullOr(NonNegativeInt),
});
export type OrchestrationV2ProviderRetry = typeof OrchestrationV2ProviderRetry.Type;

const isReasonCode = Schema.is(CollaborationReasonCode);

/** Native provider codes are not user decisions. Only an explicit collaboration reason can attest one. */
export function providerFailureReasonCode(
  failure: OrchestrationV2ProviderFailure,
): CollaborationReasonCode {
  if (failure.reasonCode !== undefined) return failure.reasonCode;
  const code = failure.code?.toUpperCase();
  if (isReasonCode(code) && code !== "APPROVAL_REJECTED") return code;
  switch (code) {
    case "RATE_LIMIT":
    case "RATE_LIMIT_EXCEEDED":
    case "TOO_MANY_REQUESTS":
    case "429":
      return "RATE_LIMITED";
    case "USAGE_LIMIT":
    case "USAGE_LIMIT_REACHED":
    case "INSUFFICIENT_QUOTA":
      return "QUOTA_EXHAUSTED";
    case "UNAUTHENTICATED":
    case "401":
      return "AUTH_UNAUTHENTICATED";
  }
  switch (failure.class) {
    case "usage_limit":
      return "QUOTA_EXHAUSTED";
    case "transport_error":
      return "TARGET_UNREACHABLE";
    case "provider_error":
      return "PROVIDER_UNAVAILABLE";
    default:
      return "RESULT_INCOMPLETE";
  }
}
