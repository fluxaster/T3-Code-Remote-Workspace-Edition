import {
  ChatImageAttachment,
  ChatFileAttachment,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "./chatAttachment.ts";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import type { CollaborationFailure } from "./collaborationError.ts";

export const ProviderApprovalPolicy = Schema.Literals([
  "untrusted",
  "on-failure",
  "on-request",
  "never",
]);
export type ProviderApprovalPolicy = typeof ProviderApprovalPolicy.Type;

export const ProviderSandboxMode = Schema.Literals([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type ProviderSandboxMode = typeof ProviderSandboxMode.Type;

export const RuntimeMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type RuntimeMode = typeof RuntimeMode.Type;
export const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";

export const ProviderInteractionMode = Schema.Literals(["default", "plan"]);
export type ProviderInteractionMode = typeof ProviderInteractionMode.Type;
export const DEFAULT_PROVIDER_INTERACTION_MODE: ProviderInteractionMode = "default";

/** RuntimeMode's wire literals are ordered from least to most permissive. */
export const runtimeModeRank = (mode: RuntimeMode) => RuntimeMode.literals.indexOf(mode);
export const interactionModeRank = (mode: ProviderInteractionMode) => (mode === "plan" ? 0 : 1);

export const compareRuntimeModes = (left: RuntimeMode, right: RuntimeMode) =>
  Math.sign(runtimeModeRank(left) - runtimeModeRank(right));

export const compareInteractionModes = (
  left: ProviderInteractionMode,
  right: ProviderInteractionMode,
) => interactionModeRank(left) - interactionModeRank(right);

export const isRuntimeModeEscalation = (mode: RuntimeMode, ceiling: RuntimeMode | undefined) =>
  ceiling !== undefined && compareRuntimeModes(mode, ceiling) > 0;

export const isRuntimeModeAbove = isRuntimeModeEscalation;

export const isInteractionModeEscalation = (
  mode: ProviderInteractionMode,
  ceiling: ProviderInteractionMode,
) => compareInteractionModes(mode, ceiling) > 0;

type RuntimeModeLimit = RuntimeMode | undefined;

/** Require a caller. Omitted task, link and organization ceilings impose no further limit. */
export function intersectRuntimeModes(
  caller: RuntimeMode,
  ...limits: RuntimeModeLimit[]
): RuntimeMode;
export function intersectRuntimeModes(
  modes: readonly [RuntimeMode, ...RuntimeModeLimit[]],
): RuntimeMode;
export function intersectRuntimeModes(
  first: RuntimeMode | readonly [RuntimeMode, ...RuntimeModeLimit[]],
  ...rest: RuntimeModeLimit[]
): RuntimeMode {
  const limits = typeof first === "string" ? rest : first;
  let ceiling = typeof first === "string" ? first : first[0];
  for (const limit of limits) {
    if (limit !== undefined && isRuntimeModeEscalation(ceiling, limit)) ceiling = limit;
  }
  return ceiling;
}

type PermissionModes = {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
};

function permissionRefusal<
  Reason extends
    | "PERMISSION_ESCALATION_BLOCKED"
    | "INTERACTION_MODE_BLOCKED"
    | "RUNTIME_MODE_UNSUPPORTED",
>(
  reasonCode: Reason,
  requestedMode: RuntimeMode | ProviderInteractionMode,
  effectiveCeiling: RuntimeMode | ProviderInteractionMode,
) {
  return {
    ok: false,
    reasonCode,
    stage: "permission",
    commitState: "not_submitted",
    retryable: false,
    requestedMode,
    effectiveCeiling,
  } as const satisfies CollaborationFailure & { readonly ok: false };
}

export function evaluatePermissionMonotonicity(
  ceiling: PermissionModes,
  requested: PermissionModes,
) {
  if (isRuntimeModeEscalation(requested.runtimeMode, ceiling.runtimeMode)) {
    return permissionRefusal(
      "PERMISSION_ESCALATION_BLOCKED",
      requested.runtimeMode,
      ceiling.runtimeMode,
    );
  }
  if (isInteractionModeEscalation(requested.interactionMode, ceiling.interactionMode)) {
    return permissionRefusal(
      "INTERACTION_MODE_BLOCKED",
      requested.interactionMode,
      ceiling.interactionMode,
    );
  }
  return { ok: true } as const;
}

export function resolveInheritedRuntimeMode(input: {
  readonly callerMode: RuntimeMode;
  readonly taskCeiling?: RuntimeMode | undefined;
  readonly peerCeiling?: RuntimeMode | undefined;
  readonly organizationCeiling?: RuntimeMode | undefined;
  readonly requestedMode?: RuntimeMode | "inherit" | undefined;
  readonly supportedRuntimeModes?: ReadonlyArray<RuntimeMode> | undefined;
}) {
  const effectiveCeiling = intersectRuntimeModes(
    input.callerMode,
    input.taskCeiling,
    input.peerCeiling,
    input.organizationCeiling,
  );
  const inherited = input.requestedMode === undefined || input.requestedMode === "inherit";
  const requested = inherited ? effectiveCeiling : input.requestedMode;
  if (isRuntimeModeEscalation(requested, effectiveCeiling)) {
    return permissionRefusal("PERMISSION_ESCALATION_BLOCKED", requested, effectiveCeiling);
  }
  const supported = input.supportedRuntimeModes;
  const runtimeMode = RuntimeMode.literals.findLast(
    (candidate) =>
      (inherited
        ? !isRuntimeModeEscalation(candidate, effectiveCeiling)
        : candidate === requested) &&
      (supported === undefined || supported.includes(candidate)),
  );
  if (runtimeMode === undefined) {
    return {
      ...permissionRefusal("RUNTIME_MODE_UNSUPPORTED", requested, effectiveCeiling),
      supportedRuntimeModes: supported,
    };
  }
  return { ok: true, runtimeMode, effectiveCeiling } as const;
}

export const ProviderRequestKind = Schema.Literals([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);
export type ProviderRequestKind = typeof ProviderRequestKind.Type;

export const ProviderApprovalDecision = Schema.Literals([
  "accept",
  "acceptForSession",
  "acceptAlways",
  "decline",
  "cancel",
]);
export type ProviderApprovalDecision = typeof ProviderApprovalDecision.Type;

// Why an approval reached the user although the thread runs with full access:
// the user's own ask rule, or a check the provider enforces even when bypassed.
export const ProviderApprovalFullAccessOverride = Schema.Literals(["ask_rule", "provider_check"]);
export type ProviderApprovalFullAccessOverride = typeof ProviderApprovalFullAccessOverride.Type;

export const ProviderApprovalOption = Schema.Struct({
  decision: ProviderApprovalDecision,
  label: TrimmedNonEmptyString,
  warning: Schema.optional(TrimmedNonEmptyString),
  scope: Schema.optionalKey(Schema.Literal("project")),
});
export type ProviderApprovalOption = typeof ProviderApprovalOption.Type;

/**
 * What an approval to run a repository's push hooks names. Clients show it as the request's
 * details; the item's `prompt` stays the whole question in one sentence.
 */
export const ProviderApprovalPushHooks = Schema.Struct({
  branch: Schema.String,
  /** Hook files, relative to the checkout when they are in it. */
  files: Schema.Array(Schema.String),
  /** Hooks Git's configuration defines. */
  commands: Schema.Array(Schema.Struct({ name: Schema.String, command: Schema.String })),
});
export type ProviderApprovalPushHooks = typeof ProviderApprovalPushHooks.Type;

export const ProviderUserInputAnswers = Schema.Record(Schema.String, Schema.Unknown);
export type ProviderUserInputAnswers = typeof ProviderUserInputAnswers.Type;

export const UserInputAttachments = Schema.Record(
  Schema.String,
  Schema.Array(Schema.Union([ChatImageAttachment, ChatFileAttachment])).pipe(
    Schema.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
);
export type UserInputAttachments = typeof UserInputAttachments.Type;

export const UserInputAttachmentAnswerPayload = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  questionTextById: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  answers: ProviderUserInputAnswers,
  attachmentsByQuestionId: UserInputAttachments,
});
export type UserInputAttachmentAnswerPayload = typeof UserInputAttachmentAnswerPayload.Type;
