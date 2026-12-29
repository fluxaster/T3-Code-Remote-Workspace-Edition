import {
  CollaborationFailure,
  CollaborationReasonCode,
  OrchestrationV2ProviderFailure,
  OrchestratorMcpFailure,
  optionalCollaborationFailureFields,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TaskPolicy from "../orchestration-v2/TaskOwnershipPolicy.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import { classifyRefusal, providerFailure } from "../peer/PeerErrorMapper.ts";

type Code = OrchestratorMcpFailure["code"];
const isFailure = Schema.is(OrchestratorMcpFailure);
const isReason = Schema.is(CollaborationReasonCode);
const encodeFailure = Schema.encodeSync(CollaborationFailure);
const FailureFields = Schema.Struct(optionalCollaborationFailureFields);
const partialFailure = Schema.decodeUnknownOption(FailureFields);
const isCode = Schema.is(OrchestratorMcpFailure.fields.code);
const asFailure = Schema.decodeUnknownOption(CollaborationFailure);
const asProviderFailure = Schema.decodeUnknownOption(OrchestrationV2ProviderFailure);
export const isThreadManagementError = Schema.is(Threads.ThreadManagementError);

const reasonsByTag: Readonly<Record<string, CollaborationReasonCode>> = {
  ThreadManagementDurableRunProjectionError: "DELIVERY_UNCONFIRMED",
  AttachmentSendConflictError: "IDEMPOTENCY_CONFLICT",
  ThreadManagementThreadNotFoundError: "THREAD_NOT_FOUND",
  ThreadManagementThreadArchivedError: "THREAD_ARCHIVED",
  ThreadManagementNoSteerableRunError: "THREAD_NOT_STEERABLE",
  ThreadManagementThreadNotInterruptibleError: "THREAD_CLOSED",
  ThreadManagementWorktreeRestoreError: "WORKTREE_PREPARATION_FAILED",
  ThreadManagementProviderInstanceDisabledError: "PROVIDER_DISABLED",
  OrchestratorThreadAboveModeLimitError: "PERMISSION_ESCALATION_BLOCKED",
  OrchestratorSteerBlockedByQuestionError: "TARGET_AWAITING_INPUT",
  OrchestratorThreadMovedError: "THREAD_CLOSED",
  OrchestratorSubagentThreadReadOnlyError: "THREAD_READ_ONLY",
  OrchestratorRuntimeModeAboveCeilingError: "PERMISSION_ESCALATION_BLOCKED",
  OrchestratorProviderSelectionBusyError: "TARGET_BUSY",
  OrchestratorCommandIdConflictError: "IDEMPOTENCY_CONFLICT",
};

const legacyReasons: Partial<Record<Code, CollaborationReasonCode>> = {
  parent_not_active: "THREAD_CLOSED",
  thread_not_interruptible: "THREAD_CLOSED",
  task_not_found: "THREAD_NOT_FOUND",
};

// Use these public diagnostics only where older senders provide no typed discriminator.
function legacyReason(code: Code, message: string) {
  if (code === "orchestration_error" || code === "provider_unavailable") {
    if (/^No stable source run was found for fork|^Cannot fork .*run/i.test(message))
      return "FORK_SOURCE_NOT_READY";
    if (/^This command was already used for a different message/.test(message))
      return "IDEMPOTENCY_CONFLICT";
    if (/\bhost[_ ]busy\b/i.test(message)) return "HOST_BUSY";
    if (/\b(?:account[_ ](?:error|disabled|suspended)|billing[_ ]error)\b/i.test(message))
      return "ACCOUNT_ERROR";
    if (/\b(?:target[_ ]unreachable|econnrefused|ehostunreach)\b/i.test(message))
      return "TARGET_UNREACHABLE";
  }
  return (
    legacyReasons[code] ?? classifyRefusal(new OrchestratorMcpFailure({ code, message })).reasonCode
  );
}

const retryable = new Set<CollaborationReasonCode>([
  "HOST_BUSY",
  "PROVIDER_UNAVAILABLE",
  "TARGET_UNREACHABLE",
  "RATE_LIMITED",
  "QUOTA_EXHAUSTED",
  "TARGET_BUSY",
  "APPROVAL_UNAVAILABLE",
]);

export function failure(
  code: Code,
  message: string,
  reasonCode?: CollaborationReasonCode,
  details: typeof FailureFields.Type = {},
) {
  const reason = reasonCode ?? details.reasonCode ?? legacyReason(code, message);
  if (reason === undefined) return new OrchestratorMcpFailure({ code, message });
  return new OrchestratorMcpFailure({
    ...details,
    stage: details.stage ?? "mcp",
    commitState:
      details.commitState ??
      (reason === "DELIVERY_UNCONFIRMED" || reason === "STOP_UNCONFIRMED"
        ? "unknown"
        : "not_submitted"),
    retryable: details.retryable ?? retryable.has(reason),
    reasonCode: reason,
    code,
    message,
  });
}

export function providerReason(provider: ServerProvider | undefined): CollaborationReasonCode {
  if (!provider) return "PROVIDER_NOT_CONFIGURED";
  if (!provider.enabled || provider.status === "disabled") return "PROVIDER_DISABLED";
  if (!provider.installed) return "PROVIDER_NOT_INSTALLED";
  if (provider.auth.status === "unauthenticated") return "AUTH_UNAUTHENTICATED";
  return legacyReason("provider_unavailable", provider.message ?? "") ?? "PROVIDER_UNAVAILABLE";
}

export function providerUnavailable(provider: ServerProvider, message: string) {
  const reason = providerReason(provider);
  const resetAt =
    reason === "QUOTA_EXHAUSTED"
      ? provider.usageLimits?.windows.find((window) => window.usedPercent >= 100 && window.resetsAt)
          ?.resetsAt
      : undefined;
  return failure("provider_unavailable", message, reason, {
    stage: "provider",
    ...(resetAt ? { resetAt } : {}),
  });
}

// Unwrap only typed collaboration fields. A nested platform cause can contain private data.
export function collaborationError(
  cause: unknown,
  code: Code = "orchestration_error",
  message = "The operation could not be completed.",
  fallback?: CollaborationReasonCode,
): OrchestratorMcpFailure {
  let current = cause;
  let reason = fallback;
  const visited = new Set<object>();
  while (typeof current === "object" && current !== null && !visited.has(current)) {
    visited.add(current);
    if (isFailure(current)) {
      if (current.reasonCode !== undefined) return current;
      return failure(
        current.code,
        current.message,
        reason,
        Option.getOrUndefined(partialFailure(current)),
      );
    }
    if (TaskPolicy.isTaskPolicyError(current)) {
      const { parentEnvironmentId, parentThreadId, taskId } = current;
      return Object.assign(
        failure(code, current.message, current.reasonCode, encodeFailure(current)),
        {
          parentEnvironmentId,
          parentThreadId,
          taskId,
        },
      );
    }
    const legacyCode = "code" in current && isCode(current.code) ? current.code : code;
    const structured = Option.getOrUndefined(asFailure(current));
    const provider = Option.getOrUndefined(asProviderFailure(current));
    const details = structured ?? (provider && providerFailure(provider));
    if (details)
      return failure(legacyCode, details.message ?? message, details.reasonCode, details);
    if ("reasonCode" in current && isReason(current.reasonCode)) {
      return failure(
        legacyCode,
        "message" in current && typeof current.message === "string" ? current.message : message,
        current.reasonCode,
        Option.getOrUndefined(partialFailure(current)),
      );
    }
    if (
      "code" in current &&
      typeof current.code === "string" &&
      isReason(current.code) &&
      current.code !== "APPROVAL_REJECTED"
    ) {
      return failure(code, message, current.code, Option.getOrUndefined(partialFailure(current)));
    }
    if ("_tag" in current && typeof current._tag === "string") {
      reason = reasonsByTag[current._tag] ?? reason;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return failure(code, message, reason);
}

export function threadManagementFailure(error: unknown) {
  if (!isThreadManagementError(error)) {
    return collaborationError(
      error,
      "orchestration_error",
      error instanceof Error ? error.message : String(error),
    );
  }
  switch (error._tag) {
    case "ThreadManagementThreadNotFoundError":
      return collaborationError(error, "thread_not_found", error.message);
    case "ThreadManagementRunNotFoundError":
      return collaborationError(error, "run_not_found", error.message);
    case "ThreadManagementThreadArchivedError":
    case "ThreadManagementWorktreeRestoreError":
      return collaborationError(error, "thread_not_sendable", error.message);
    case "ThreadManagementNoSteerableRunError":
      return collaborationError(
        error,
        "thread_not_sendable",
        `${error.message} Send with mode: "auto" or "queue" to start a new turn there.`,
      );
    case "ThreadManagementThreadNotInterruptibleError":
      return collaborationError(error, "thread_not_interruptible", error.message);
    case "ThreadManagementDurableRunProjectionError":
      return failure("orchestration_error", error.message, "DELIVERY_UNCONFIRMED", {
        commitState: "accepted",
        stage: "receipt",
        retryable: true,
      });
    case "ThreadManagementProviderInstanceDisabledError":
    case "ThreadManagementRunOutputRejectedError":
      return collaborationError(error, "invalid_request", error.message);
    default:
      return collaborationError(error, "orchestration_error", error.message);
  }
}
