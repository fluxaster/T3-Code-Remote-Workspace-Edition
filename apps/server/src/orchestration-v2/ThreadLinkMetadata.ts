import type { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const readThreadLinkMetadata = Effect.fn("ProjectionStore.readThreadLinkMetadata")(
  function* (
    sql: SqlClient.SqlClient,
    threadIds: ReadonlyArray<ThreadId>,
    includeArchivedAt?: boolean,
  ) {
    if (threadIds.length === 0) return {};
    const rows = yield* sql<{
      readonly thread_id: ThreadId;
      readonly title: string;
      readonly project_id: ProjectId;
      readonly archived_at: string | null;
    }>`
    SELECT thread_id, title, project_id, archived_at
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND thread_id IN ${sql.in(threadIds)}
  `;
    return Object.fromEntries(
      rows.map((row) => [
        row.thread_id,
        {
          title: row.title,
          projectId: row.project_id,
          ...(includeArchivedAt ? { archivedAt: row.archived_at } : {}),
        },
      ]),
    );
  },
);
