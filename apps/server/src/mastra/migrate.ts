import "dotenv/config";

import { PostgresStore } from "@mastra/pg";

import { logInfo } from "../logging";
import { MASTRA_SCHEMA_NAME } from "./constants";
import { IDENTIFIER_PREFIX } from "@northwind/env/brand";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required for Mastra migration.");

const storage = new PostgresStore({
  id: `${IDENTIFIER_PREFIX}-mastra-migration`,
  connectionString,
  schemaName: MASTRA_SCHEMA_NAME,
});

try {
  await storage.init();
  // The SDK creates these tables. Install ownership only afterwards, including on existing installations.
  // NOT VALID preserves legacy rows while PostgreSQL enforces every new reference across API replicas.
  await storage.pool.query(`
    DO $migration$ BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended('mastra.observation-thread-owner', 0));
      CREATE UNIQUE INDEX IF NOT EXISTS mastra_thread_owner_key ON mastra.mastra_threads (id, "resourceId");
      CREATE INDEX IF NOT EXISTS mastra_observation_thread_owner_idx
        ON mastra.mastra_observational_memory ("threadId", "resourceId") WHERE "threadId" IS NOT NULL;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'mastra.mastra_observational_memory'::regclass
                     AND conname = 'mastra_observation_thread_owner_fk') THEN
        ALTER TABLE mastra.mastra_observational_memory
          ADD CONSTRAINT mastra_observation_thread_owner_present CHECK ("threadId" IS NULL OR "resourceId" IS NOT NULL) NOT VALID,
          ADD CONSTRAINT mastra_observation_thread_owner_fk FOREIGN KEY ("threadId", "resourceId")
            REFERENCES mastra.mastra_threads (id, "resourceId") ON DELETE CASCADE NOT VALID;
      END IF;
    END $migration$;
  `);
  logInfo("mastra_migration_completed", { schema: MASTRA_SCHEMA_NAME });
} finally {
  await storage.close();
}
