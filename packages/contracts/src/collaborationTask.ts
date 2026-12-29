import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { CollaborationArtifacts } from "./collaborationArtifacts.ts";
import { CollaborationFailure } from "./collaborationError.ts";
import { ProviderRequestKind } from "./providerPolicy.ts";
import { hasOnlyPairedSurrogates } from "./threadMetadataMcp.ts";

export const CollaborationClientRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(256))
  .check(
    Schema.makeFilter((value) =>
      hasOnlyPairedSurrogates(value)
        ? true
        : "clientRequestId must contain valid paired Unicode surrogates.",
    ),
  )
  .annotate({ description: "Idempotency key for retries of this call." });

export const RemoteStopState = Schema.Literals([
  "not_requested",
  "requested",
  "confirmed",
  "rejected",
  "unreachable",
  "unconfirmed",
]);
export type RemoteStopState = typeof RemoteStopState.Type;

export const TaskOwnershipState = Schema.Struct({
  owner: Schema.Literals(["parent", "user"]),
  generation: NonNegativeInt,
});
export type TaskOwnershipState = typeof TaskOwnershipState.Type;

export const CollaborationRequestStatus = Schema.Literals([
  "pending",
  "resolved",
  "expired",
  "cancelled",
]);
export type CollaborationRequestStatus = typeof CollaborationRequestStatus.Type;

export const PendingRequestSummary = Schema.Struct({
  requestId: RuntimeRequestId,
  kind: Schema.Literals(["approval", "question", "user_input"]),
  status: Schema.optional(CollaborationRequestStatus),
  requestKind: Schema.optional(ProviderRequestKind),
  environmentId: Schema.optional(EnvironmentId),
  threadId: Schema.optional(ThreadId),
  runId: Schema.optional(Schema.NullOr(RunId)),
  summary: Schema.optional(Schema.String),
  createdAt: Schema.optional(IsoDateTime),
  expiresAt: Schema.optional(IsoDateTime),
});
export type PendingRequestSummary = typeof PendingRequestSummary.Type;

export const OrchestrationV2DelegatedCompletionTaskDeliveryState = Schema.Literals([
  "pending",
  "claimed",
  "acknowledged",
  "delivered",
  "disposed",
]);
export type OrchestrationV2DelegatedCompletionTaskDeliveryState =
  typeof OrchestrationV2DelegatedCompletionTaskDeliveryState.Type;

export const CollaborationDeliveryState = Schema.Union([
  OrchestrationV2DelegatedCompletionTaskDeliveryState,
  Schema.Literals(["not_submitted", "accepted", "failed", "unconfirmed", "unknown"]),
]);
export type CollaborationDeliveryState = typeof CollaborationDeliveryState.Type;

export const collaborationTaskResultFields = {
  artifacts: Schema.optional(CollaborationArtifacts),
  partial: Schema.optional(Schema.Boolean),
  failure: Schema.optional(CollaborationFailure),
  remoteStopState: Schema.optional(RemoteStopState),
  pendingRequests: Schema.optional(Schema.Array(PendingRequestSummary)),
  ownership: Schema.optional(TaskOwnershipState),
  deliveryState: Schema.optional(CollaborationDeliveryState),
  resultId: Schema.optional(TrimmedNonEmptyString),
  nextCursor: Schema.optional(Schema.NullOr(Schema.Union([TrimmedNonEmptyString, NonNegativeInt]))),
};
