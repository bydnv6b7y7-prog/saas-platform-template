import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { applyAllMigrations } from "@northwind/db/testing";
import { NOTE_LIMITS } from "../notes";

const url = process.env.NOTES_TEST_DATABASE_URL;

if (!url || process.env.NOTES_TEST_CHILD !== "1") {
  test.skipIf(!url)("shared REST and tRPC note quota (PostgreSQL)", async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", "test", import.meta.path], {
      env: {
        PATH: process.env.PATH, DATABASE_URL: url!, NOTES_TEST_DATABASE_URL: url!, NOTES_TEST_CHILD: "1",
        DOTENV_CONFIG_PATH: "/dev/null", SKIP_ENV_VALIDATION: "", NODE_ENV: "test",
        APP_STORE_ENABLED: "false", BETTER_AUTH_SECRET: crypto.randomUUID(),
        BETTER_AUTH_URL: "http://localhost:3000", CORS_ORIGIN: "http://localhost:3001",
      },
      stdout: "inherit", stderr: "inherit",
    });
    expect(await child.exited).toBe(0);
  });
} else describe("shared REST and tRPC note quota (PostgreSQL)", () => {
  let pool: typeof import("@northwind/db").pool;
  let notes: typeof import("./notes");

  beforeAll(async () => {
    const target = new URL(url!);
    if (!["127.0.0.1", "localhost"].includes(target.hostname) || target.pathname !== "/northwind_notes_test") {
      throw new Error("Note quota test requires its own local test database");
    }
    ({ pool } = await import("@northwind/db"));
    if (pool.options.connectionString !== url) throw new Error("Unexpected note quota database connection");
    await applyAllMigrations(pool);
    notes = await import("./notes");
    await pool.query(`INSERT INTO public."user" (id, name, email) VALUES
      ('author', 'Author', 'author@example.test'), ('other', 'Other', 'other@example.test')`);
    await pool.query(`INSERT INTO note (user_id, title) SELECT 'author', 'Note ' || i
      FROM generate_series(1, $1::int) i`, [NOTE_LIMITS.perUser - 1]);
  });

  afterAll(async () => { await pool?.end(); });

  test("only one channel can take the last slot and deleting a note opens that slot again", async () => {
    const create = (id: string, platform: "web" | "api") =>
      notes.createOwnedNote({ id }, { title: platform, body: "", attachmentId: null }, platform);
    // Hold writes until both calls have reached the database. With an unlocked count
    // both would see the free slot and block on INSERT, then both would commit.
    const blocker = await pool.connect();
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE note IN SHARE MODE");
    const saves = Promise.allSettled([create("author", "web"), create("author", "api")]);
    try {
      let blocked = false;
      for (let i = 0; i < 100 && !blocked; i++) {
        const locks = await pool.query(`SELECT count(*)::int AS total FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        blocked = locks.rows[0].total >= 2;
        if (!blocked) await Bun.sleep(10);
      }
      expect(blocked).toBe(true);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    const results = await saves;
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const failure = results.find((result) => result.status === "rejected");
    expect(failure?.reason).toBeInstanceOf(notes.NoteDomainError);
    expect(failure?.reason.reason).toBe("too_many_notes");
    const count = await pool.query("SELECT count(*)::int AS total FROM note WHERE user_id = 'author'");
    expect(count.rows[0].total).toBe(NOTE_LIMITS.perUser);
    await create("other", "api");
    expect(await notes.readNotes("other")).toHaveLength(1);
    const [latest] = await notes.readNotes("author");
    await notes.deleteOwnedNote("author", latest!.id);
    await create("author", "web");
    expect(await notes.readNotes("author")).toHaveLength(NOTE_LIMITS.perUser);
  });
});
