import {
  CollaborationFailure,
  type CollaborationReasonCode,
  optionalCollaborationFailureFields,
  OrchestratorMcpFailure,
  OrchestrationV2ProviderFailure,
  type PeerLinkError,
  providerFailureReasonCode,
  type RemoteStopState,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeFailure = Schema.decodeUnknownOption(
  Schema.Struct({
    ...optionalCollaborationFailureFields,
    code: OrchestratorMcpFailure.fields.code,
    message: Schema.String,
  }),
);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeProvider = Schema.decodeUnknownOption(OrchestrationV2ProviderFailure);
const decodeCollaboration = Schema.decodeUnknownOption(CollaborationFailure);

const legacyReasons: Partial<Record<OrchestratorMcpFailure["code"], CollaborationReasonCode>> = {
  capability_denied: "PERMISSION_ESCALATION_BLOCKED",
  runtime_mode_escalation_denied: "PERMISSION_ESCALATION_BLOCKED",
  interaction_mode_escalation_denied: "INTERACTION_MODE_BLOCKED",
  thread_not_found: "THREAD_NOT_FOUND",
  model_unavailable: "MODEL_NOT_FOUND",
  provider_unavailable: "PROVIDER_UNAVAILABLE",
  thread_not_sendable: "THREAD_NOT_STEERABLE",
  thread_credential_required: "AUTH_UNAUTHENTICATED",
};

export const peerFailure = (
  message: string,
  reasonCode: CollaborationReasonCode,
  stage: string,
  commitState: CollaborationFailure["commitState"],
  retryable: boolean,
  code: OrchestratorMcpFailure["code"] = "orchestration_error",
) => new OrchestratorMcpFailure({ code, message, reasonCode, stage, commitState, retryable });

export function linkFailure(error: PeerLinkError) {
  switch (error.reason) {
    case "storage":
      return peerFailure(
        error.message,
        "HISTORY_PERSISTENCE_DEGRADED",
        "link",
        "not_submitted",
        true,
      );
    case "expired":
      return peerFailure(
        error.message,
        "CREDENTIAL_EXPIRED",
        "link",
        "not_submitted",
        false,
        "capability_denied",
      );
    case "disabled":
    case "pairing_rejected":
      return peerFailure(
        error.message,
        "PERMISSION_ESCALATION_BLOCKED",
        "link",
        "not_submitted",
        false,
        "capability_denied",
      );
    case "incompatible":
      return peerFailure(
        error.message,
        "VERSION_CONFLICT",
        "link",
        "not_submitted",
        false,
        "capability_denied",
      );
    default:
      return peerFailure(
        error.message,
        "TARGET_UNREACHABLE",
        "link",
        "not_submitted",
        true,
        error.reason === "unknown_link" ? "invalid_request" : "orchestration_error",
      );
  }
}

const legacyLimit = (message: string) =>
  /\b(?:insufficient_quota|quota[_ ](?:exceeded|exhausted)|usage[_ ]limit(?:[_ ]reached)?)\b/i.test(
    message,
  )
    ? "QUOTA_EXHAUSTED"
    : /\b(?:rate[_ -]limit(?:ed|[_ ]exceeded)?|too many requests)\b/i.test(message)
      ? "RATE_LIMITED"
      : undefined;

export function classifyRefusal(error: OrchestratorMcpFailure) {
  const reasonCode =
    error.reasonCode ??
    (error.code === "provider_unavailable" || error.code === "orchestration_error"
      ? legacyLimit(error.message)
      : undefined) ??
    legacyReasons[error.code];
  if (reasonCode === undefined) return error;
  // An older peer may send a reason without a commit state after it has already created the child.
  const refused = legacyReasons[error.code] === reasonCode && error.code !== "provider_unavailable";
  return new OrchestratorMcpFailure({
    ...error,
    code: error.code,
    message: error.message,
    reasonCode,
    stage: error.stage ?? "peer",
    retryable: error.retryable ?? reasonCode === "RATE_LIMITED",
    commitState: error.commitState ?? (refused ? "not_submitted" : "unknown"),
  });
}

/** Old peers put the refusal in a text block. Newer versions can also send structuredContent. */
export function decodePeerRefusal(structured: unknown, text: string, rpcCode?: number) {
  for (const payload of [structured, Option.getOrUndefined(decodeJson(text))]) {
    const failure = decodeFailure(payload);
    if (Option.isSome(failure)) return classifyRefusal(new OrchestratorMcpFailure(failure.value));
    const details = decodeCollaboration(payload);
    if (Option.isSome(details)) {
      return new OrchestratorMcpFailure({
        ...details.value,
        code: "orchestration_error",
        message: details.value.message ?? text,
      });
    }
    const provider = decodeProvider(payload);
    if (Option.isSome(provider)) {
      const failure = providerFailure(provider.value);
      return new OrchestratorMcpFailure({
        ...failure,
        code: "provider_unavailable",
        message: provider.value.message,
      });
    }
  }
  const message = text || "The linked environment refused the call.";
  if (rpcCode !== undefined) {
    // JSON-RPC parse, request, method and parameter errors precede tool execution.
    if (rpcCode === -32700 || rpcCode === -32600 || rpcCode === -32601 || rpcCode === -32602) {
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message,
        stage: "rpc",
        commitState: "not_submitted",
        retryable: false,
      });
    }
    return peerFailure(message, "DELIVERY_UNCONFIRMED", "rpc", "unknown", false);
  }
  return classifyRefusal(new OrchestratorMcpFailure({ code: "orchestration_error", message }));
}

export function providerFailure(failure: OrchestrationV2ProviderFailure): CollaborationFailure {
  return {
    reasonCode: providerFailureReasonCode(failure),
    message: failure.message,
    stage: failure.stage ?? "provider",
    retryable: failure.retryable ?? false,
    commitState: failure.commitState ?? "accepted",
    ...(failure.resetAt == null ? {} : { resetAt: failure.resetAt }),
    ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
  };
}

export function failureDetails(
  error: OrchestratorMcpFailure,
  fallback: CollaborationReasonCode,
): CollaborationFailure {
  const { code: _code, _tag, ...details } = classifyRefusal(error);
  return {
    ...details,
    message: error.message,
    reasonCode: details.reasonCode ?? fallback,
    commitState: details.commitState ?? "unknown",
    retryable: details.retryable ?? false,
    stage: details.stage ?? "peer",
  };
}

export function stopFailureState(error: OrchestratorMcpFailure): RemoteStopState {
  const reason = classifyRefusal(error).reasonCode;
  if (reason === "TARGET_UNREACHABLE") return "unreachable";
  if (
    error.code === "capability_denied" ||
    reason === "PERMISSION_ESCALATION_BLOCKED" ||
    reason === "INTERACTION_MODE_BLOCKED" ||
    reason === "AUTH_UNAUTHENTICATED" ||
    reason === "CREDENTIAL_EXPIRED" ||
    reason === "THREAD_READ_ONLY"
  )
    return "rejected";
  return "unconfirmed";
}
