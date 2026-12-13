import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { adminReadinessFields } from "./admin-readiness";

const url = process.env.RESTORE_READINESS_TEST_DATABASE_URL;
const probe = readFileSync(new URL("../../../scripts/verify-restored-schema.sql", import.meta.url), "utf8");
const migrations = new URL("./migrations", import.meta.url).pathname;

test("the standalone recovery probe checks the same reporting fields as the API", () => {
  const fields = Array.from(probe.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g), ([, table, field]) => [table, field]);
  expect(fields).toEqual(adminReadinessFields.map(([table, field]) => [table, field]));
});

describe.skipIf(!url)("restore readiness for this release's actual migrations", () => {
  let pool: Pool;
  beforeAll(async () => {
    const target = new URL(url!);
    if (!["127.0.0.1", "localhost"].includes(target.hostname) || target.pathname !== "/northwind_restore_readiness_test") {
      throw new Error("Restore fixture requires its own local test database");
    }
    pool = new Pool({ connectionString: url });
    for (let run = 0; run < 2; run++) await migrate(drizzle(pool), { migrationsFolder: migrations });
  });
  afterAll(async () => { await pool?.end(); });

  test("empty installations and populated databases produce the observed user count", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      expect((await client.query(probe)).rows).toEqual([{ users: "0" }]);
      await client.query(`INSERT INTO public."user" (id, name, email) VALUES ('restore-test', 'Restore fixture', 'restore@example.test')`);
      expect((await client.query(probe)).rows).toEqual([{ users: "1" }]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test.each([
    "public.runtime_settings_audit DROP COLUMN reason",
    "mastra.ag_ui_runs DROP COLUMN owner_scope",
  ])("an incomplete schema cannot become ready after ALTER TABLE %s", async (change) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`ALTER TABLE ${change}`);
      expect((await client.query(probe)).rows).toEqual([]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test.each([
    "public.session",
    "public.stored_object",
    "public.feature_flags",
    "public.admin_audit_log",
    "public.feature_flags_audit",
    "public.registration_fact",
    "public.report_batch",
    "public.report_entry",
    "public.cleanup_review",
    "public.prepaid_ledger",
    "public.prepaid_subscription_grant",
    "mastra.ag_ui_events",
    "mastra.attachment_run_refs",
  ])("a backup missing %s cannot produce a passing report", async (relation) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`ALTER TABLE ${relation} RENAME TO withheld_restore_fixture`);
      expect((await client.query(probe)).rows).toEqual([]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
