import type { OrchestrationV2AppThread, OrchestrationV2DomainEvent } from "@t3tools/contracts";
import type { SqlClient } from "effect/sql/SqlClient";
import type { Statement } from "effect/sql/Statement";

export function parseEncodedPayload(json: string): Record<string, unknown> {
  return JSON.parse(json) as Record<string, unknown>;
}

export function stringField(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];
  return typeof value === "string" ? value : String(value);
}

export function nullableStringField(
  payload: Record<string, unknown>,
  field: string,
): string | null {
  const value = payload[field];
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "string" ? value : String(value);
}

export function appendThreadWrites(
  sql: SqlClient,
  writes: Array<Statement<unknown>>,
  event: Extract<OrchestrationV2DomainEvent, { readonly payload: OrchestrationV2AppThread }>,
  payloadJson: string,
) {
  const payload = parseEncodedPayload(payloadJson);
  const settledAt = nullableStringField(payload, "settledAt");
  if (
    event.type === "thread.settled" &&
    event.payload.settledOverride === "settled" &&
    event.payload.worktreePath !== null &&
    settledAt !== null
  ) {
    // Queued with the settlement so a stop before its event is handled still runs the
    // settle script on restart. A re-emitted settlement keeps its settledAt and is skipped.
    writes.push(sql`
      INSERT INTO pending_settle_scripts (thread_id, settled_at)
      SELECT ${event.threadId}, ${settledAt}
      WHERE NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${event.threadId}
          AND json_extract(payload_json, '$.settledAt') = ${settledAt}
      )
      ON CONFLICT (thread_id) DO UPDATE SET settled_at = excluded.settled_at
    `);
  }
  if (event.type === "thread.metadata-updated") {
    // A queued settle script tears down the worktree it was settled in. Dropped with
    // the move, so neither a restart nor a held retry runs it in the new folder.
    writes.push(sql`
      DELETE FROM pending_settle_scripts
      WHERE thread_id = ${event.threadId}
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads
          WHERE thread_id = ${event.threadId}
            AND json_extract(payload_json, '$.worktreePath') IS NOT ${event.payload.worktreePath}
        )
    `);
  }
  writes.push(sql`
  INSERT INTO orchestration_v2_projection_threads (
    thread_id,
    project_id,
    title,
    default_provider,
    provider_instance_id,
    runtime_mode,
    interaction_mode,
    active_provider_thread_id,
    created_at,
    updated_at,
    archived_at,
    deleted_at,
    payload_json
  )
  VALUES (
    ${event.payload.id},
    ${event.payload.projectId},
    ${event.payload.title},
    ${event.payload.providerInstanceId},
    ${event.payload.providerInstanceId},
    ${event.payload.runtimeMode},
    ${event.payload.interactionMode},
    ${event.payload.activeProviderThreadId},
    ${stringField(payload, "createdAt")},
    ${stringField(payload, "updatedAt")},
    ${nullableStringField(payload, "archivedAt")},
    ${nullableStringField(payload, "deletedAt")},
    ${payloadJson}
  )
  ON CONFLICT(thread_id)
  DO UPDATE SET
    project_id = excluded.project_id,
    title = excluded.title,
    default_provider = excluded.default_provider,
    provider_instance_id = excluded.provider_instance_id,
    runtime_mode = excluded.runtime_mode,
    interaction_mode = excluded.interaction_mode,
    active_provider_thread_id = excluded.active_provider_thread_id,
    created_at = excluded.created_at,
    updated_at = excluded.updated_at,
    archived_at = excluded.archived_at,
    deleted_at = excluded.deleted_at,
    payload_json = excluded.payload_json
`);
  // EventSink applies committed events serially; retries retain the original membership.
  if (event.type === "thread.created" && event.payload.forkedFrom?.type === "run") {
    const fork = event.payload.forkedFrom;
    writes.push(sql`
      UPDATE orchestration_v2_projection_threads
      SET fork_run_ids_json = (
        SELECT json_group_array(run_id)
        FROM orchestration_v2_projection_runs
        WHERE thread_id = ${fork.threadId}
          AND ordinal <= (
            SELECT ordinal FROM orchestration_v2_projection_runs
            WHERE thread_id = ${fork.threadId} AND run_id = ${fork.runId}
          )
          AND status <> 'rolled_back'
      )
      WHERE thread_id = ${event.threadId} AND fork_run_ids_json IS NULL
    `);
  }
}
