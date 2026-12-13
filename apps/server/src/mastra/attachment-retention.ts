import { pool } from "@northwind/db";
import { assistantAttachments } from "@northwind/product/assistant-contracts";

/** Give confirmed uploads an hour to reach a run, including drafts abandoned on another device. */
export async function releaseExpiredAssistantDrafts(database = pool, batch = 200) {
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    const candidates = await client.query<{ id: string }>(
      `SELECT o.id FROM public.stored_object o
        WHERE o.purpose = $1 AND o.user_id IS NOT NULL AND o.released_at IS NULL
          AND o.confirmed_at < CURRENT_TIMESTAMP - INTERVAL '1 hour'
          AND NOT EXISTS (SELECT FROM mastra.attachment_run_refs f WHERE f.attachment_id = o.id)
        ORDER BY o.id LIMIT $2 FOR UPDATE OF o SKIP LOCKED`,
      [assistantAttachments.name, batch],
    );
    // Both run admission and the replay trigger lock the object before recording a reference.
    // Recheck with a fresh snapshot in case one committed as the first statement took the lock.
    const result = await client.query(
      `UPDATE public.stored_object o SET released_at = CURRENT_TIMESTAMP
        WHERE o.id = ANY($1::uuid[])
          AND NOT EXISTS (SELECT FROM mastra.attachment_run_refs f WHERE f.attachment_id = o.id)`,
      [candidates.rows.map(({ id }) => id)],
    );
    await client.query("COMMIT");
    return result.rowCount ?? 0;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
