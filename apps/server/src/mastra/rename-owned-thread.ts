import type { pool } from "@northwind/db";

import type { AssistantThreadRecord, AssistantThreadRouteDeps } from "./thread-routes";

export async function renameOwnedThread(
  db: Pick<typeof pool, "query">,
  { id, userId, title }: Parameters<AssistantThreadRouteDeps["renameOwnedThread"]>[0],
): Promise<AssistantThreadRecord | null> {
  // Recheck the owner in the write. PostgreSQL re-evaluates this predicate if a
  // concurrent update replaces the owner while the statement waits for the row.
  const { rows } = await db.query<AssistantThreadRecord>(
    `UPDATE mastra.mastra_threads
        SET title = $3,
            "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC',
            "updatedAtZ" = CURRENT_TIMESTAMP
      WHERE id = $1
        AND "resourceId" = $2
    RETURNING id,
              "resourceId",
              title,
              COALESCE("createdAtZ", "createdAt" AT TIME ZONE 'UTC') AS "createdAt",
              "updatedAtZ" AS "updatedAt"`,
    [id, userId, title],
  );
  return rows[0] ?? null;
}
