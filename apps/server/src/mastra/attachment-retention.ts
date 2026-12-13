import { releaseExpiredDrafts } from "@northwind/api/user-objects";
import { db, sql } from "@northwind/db";
import { storedObject } from "@northwind/db/schema/stored-object";
import { assistantAttachments } from "@northwind/product/assistant-contracts";

export function releaseExpiredAssistantDrafts(database: typeof db = db) {
  return releaseExpiredDrafts(database, assistantAttachments,
    sql`SELECT FROM mastra.attachment_run_refs WHERE attachment_id = ${storedObject.id}`);
}
