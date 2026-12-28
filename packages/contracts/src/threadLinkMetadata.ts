import * as Schema from "effect/Schema";
import { ProjectId, ThreadId } from "./baseSchemas.ts";

export const OrchestrationV2GetThreadTitlesInput = Schema.Struct({
  threadIds: Schema.Array(ThreadId),
});

/** Titles of the requested threads that exist, archived ones included. Deleted and unknown ids are absent. */
export const OrchestrationV2ThreadTitles = Schema.Record(ThreadId, Schema.String);

export const OrchestrationV2ThreadLinkMetadata = Schema.Struct({
  title: Schema.String,
  projectId: Schema.NullOr(ProjectId),
  archivedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type OrchestrationV2ThreadLinkMetadata = typeof OrchestrationV2ThreadLinkMetadata.Type;

export const GetThreadLinkMetadataInput = Schema.Struct({
  ...OrchestrationV2GetThreadTitlesInput.fields,
  includeArchivedAt: Schema.optionalKey(Schema.Literal(true)),
});
