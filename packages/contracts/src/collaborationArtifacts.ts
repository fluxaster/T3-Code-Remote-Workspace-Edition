import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  EnvironmentId,
  MessageId,
  NodeId,
  NonNegativeInt,
  ProviderThreadId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import {
  AgentChatFileAttachment,
  ChatImageAttachment,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "./chatAttachment.ts";

export const CollaborationArtifactKind = Schema.Literals([
  "image",
  "video",
  "audio",
  "document",
  "file",
]);
export type CollaborationArtifactKind = typeof CollaborationArtifactKind.Type;

export const CollaborationArtifactReference = Schema.Struct({
  artifactId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  sourceThreadId: ThreadId,
  sourceRunId: Schema.optional(RunId),
  sourceItemId: Schema.optional(TurnItemId),
  sourceBlockIndex: Schema.optional(NonNegativeInt),
  sourceMessageId: Schema.optional(MessageId),
  toolOutputIndex: Schema.optional(NonNegativeInt),
  taskId: Schema.optional(NodeId),
  name: TrimmedNonEmptyString,
  mimeType: TrimmedNonEmptyString,
  kind: CollaborationArtifactKind,
  sizeBytes: Schema.optional(NonNegativeInt),
  sha256: Schema.optional(TrimmedNonEmptyString.check(Schema.isPattern(/^[a-f0-9]{64}$/i))),
  revision: Schema.optional(Schema.Union([TrimmedNonEmptyString, NonNegativeInt])),
  availability: Schema.Literals([
    "available",
    "pending",
    "unavailable",
    "missing",
    "expired",
    "access_denied",
    "unknown",
  ]),
  partial: Schema.optional(Schema.Boolean),
  deliveryMode: Schema.optional(
    Schema.Literals(["reference", "attachment", "inline", "copy", "link"]),
  ),
});
export type CollaborationArtifactReference = typeof CollaborationArtifactReference.Type;
export const CollaborationArtifacts = Schema.Array(CollaborationArtifactReference);
export type CollaborationArtifacts = typeof CollaborationArtifacts.Type;

/** The storage fields a tool can return before T3 adds the originating thread and run. */
export const CollaborationToolMedia = Schema.Struct({
  id: Schema.optional(TrimmedNonEmptyString),
  attachmentId: Schema.optional(TrimmedNonEmptyString),
  artifactId: Schema.optional(TrimmedNonEmptyString),
  name: Schema.optional(TrimmedNonEmptyString),
  mimeType: TrimmedNonEmptyString,
  sizeBytes: CollaborationArtifactReference.fields.sizeBytes,
  sha256: CollaborationArtifactReference.fields.sha256,
  revision: CollaborationArtifactReference.fields.revision,
  partial: CollaborationArtifactReference.fields.partial,
  deliveryMode: CollaborationArtifactReference.fields.deliveryMode,
  availability: Schema.optional(CollaborationArtifactReference.fields.availability),
});
export type CollaborationToolMedia = typeof CollaborationToolMedia.Type;

export const CollaborationSender = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.optional(Schema.String),
  link: Schema.optional(Schema.String),
});
export type CollaborationSender = typeof CollaborationSender.Type;

// Snapshot provenance is recursive and belongs to the stored attachment, outside MCP input schemas.
export const CollaborationAttachmentInput = Schema.Union([
  ChatImageAttachment.mapFields(Struct.omit(["source"])),
  AgentChatFileAttachment,
]);
export type CollaborationAttachmentInput = typeof CollaborationAttachmentInput.Type;
export const collaborationAttachmentFields = {
  attachments: Schema.optional(
    Schema.Array(CollaborationAttachmentInput).check(
      Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
    ),
  ),
  artifactRefs: Schema.optional(
    CollaborationArtifacts.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
};

export function collaborationArtifactKind(mimeType: string): CollaborationArtifactKind {
  const mime = mimeType.toLowerCase().split(";", 1)[0]!.trim();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (
    mime.startsWith("text/") ||
    /^application\/(?:pdf|msword|rtf|vnd\.(?:ms-|openxmlformats-|oasis\.opendocument))/.test(mime)
  ) {
    return "document";
  }
  return "file";
}

/** A stored attachment can appear on both the message and its turn item. Keep distinct sources and revisions. */
export function mergeCollaborationArtifacts(
  artifacts: CollaborationArtifacts,
): CollaborationArtifacts {
  const bySource = new Map<string, CollaborationArtifactReference>();
  for (const artifact of artifacts) {
    const key = JSON.stringify([
      artifact.environmentId,
      artifact.sourceThreadId,
      artifact.sourceRunId,
      artifact.artifactId,
      artifact.revision,
    ]);
    const previous = bySource.get(key);
    bySource.set(key, previous === undefined ? artifact : { ...previous, ...artifact });
  }
  return [...bySource.values()];
}

export const OrchestrationV2HistoricalMessage = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  artifacts: Schema.optional(CollaborationArtifacts),
  runStatus: Schema.optional(Schema.String),
  usageLimitResume: Schema.optional(Schema.Boolean),
  /** Set when the text is a compaction command: false when it was sent with attachments. */
  compactionCommand: Schema.optional(Schema.Boolean),
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  itemId: TurnItemId,
  providerThreadId: Schema.NullOr(ProviderThreadId),
  status: Schema.String,
  kind: Schema.String,
});
export type OrchestrationV2HistoricalMessage = typeof OrchestrationV2HistoricalMessage.Type;

export const CollaborationHistory = Schema.Struct({
  messages: Schema.Array(OrchestrationV2HistoricalMessage),
  /** Includes the media from items omitted by the text budget. */
  artifacts: Schema.optional(CollaborationArtifacts),
  coverage: Schema.String,
  omittedItems: NonNegativeInt,
  omittedItemIds: Schema.optional(Schema.Array(TurnItemId)),
});
export type CollaborationHistory = typeof CollaborationHistory.Type;
