import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { applyAllMigrations } from "@northwind/db/testing";
import { NOTE_LIMITS, noteAttachments } from "../notes";

const url = process.env.NOTES_TEST_DATABASE_URL;

if (!url || process.env.NOTES_TEST_CHILD !== "1") {
  test.skipIf(!url)("shared REST and tRPC note quota (PostgreSQL)", async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", "test", import.meta.path], {
      env: {
        PATH: process.env.PATH, DATABASE_URL: url!, NOTES_TEST_DATABASE_URL: url!, NOTES_TEST_CHILD: "1",
        DOTENV_CONFIG_PATH: "/dev/null", SKIP_ENV_VALIDATION: "", NODE_ENV: "test",
        APP_STORE_ENABLED: "false", BETTER_AUTH_SECRET: crypto.randomUUID(),
        BETTER_AUTH_URL: "http://localhost:3000", CORS_ORIGIN: "http://localhost:3001",
        // The fixture starts with confirmed objects. No network access is needed.
        R2_ENDPOINT: "http://127.0.0.1:1", R2_BUCKET: "note-test", R2_ACCESS_KEY_ID: "test", R2_SECRET_ACCESS_KEY: "test",
      },
      stdout: "inherit", stderr: "inherit",
    });
    expect(await child.exited).toBe(0);
  }, 30_000);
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

  async function waitForBlockedWriters(expected: number) {
    for (let i = 0; i < 150; i++) {
      const locks = await pool.query(`SELECT count(*)::int AS total FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      if (locks.rows[0].total >= expected) return;
      await Bun.sleep(10);
    }
    throw new Error("Writers did not reach the lock barrier");
  }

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
      await waitForBlockedWriters(2);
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

  test("a pending note protects its upload and cleanup wins safely before binding", async () => {
    const { userObjects } = await import("@northwind/api/user-objects");
    const used = async () => (await userObjects.usage("other", noteAttachments, "free")).objects;
    const save = (attachmentId: string) => notes.createOwnedNote(
      { id: "other" }, { title: "Attachment", body: "", attachmentId }, "api",
    );
    const bound = crypto.randomUUID();
    const abandoned = crypto.randomUUID();
    const fresh = crypto.randomUUID();
    for (const id of [bound, abandoned, fresh]) {
      await pool.query(`INSERT INTO stored_object (id, user_id, object_key, purpose, content_type, byte_length, confirmed_at)
        VALUES ($1, 'other', $2, $3, 'image/png', 256, now() - $4::interval)`,
      [id, id, noteAttachments.name, id === fresh ? "5 minutes" : "2 hours"]);
    }
    expect(await used()).toBe(noteAttachments.quota.free.objects);
    const blocker = await pool.connect();
    try {
      // The save has locked the object but has not yet inserted the note.
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE note IN SHARE MODE");
      const saving = save(bound);
      await waitForBlockedWriters(1);
      expect(await notes.releaseExpiredNoteDrafts()).toBe(1);
      await blocker.query("ROLLBACK");
      await saving;
      expect(await used()).toBe(2);
      expect(await notes.releaseExpiredNoteDrafts()).toBe(0);

      // The upload is confirmed, but the save is still waiting for its quota lock.
      await blocker.query("UPDATE stored_object SET confirmed_at = now() - interval '2 hours' WHERE id = $1", [fresh]);
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(816, hashtext('other'))");
      const losing = save(fresh);
      await waitForBlockedWriters(1);
      expect(await notes.releaseExpiredNoteDrafts()).toBe(1);
      await blocker.query("ROLLBACK");
      await expect(losing).rejects.toMatchObject({ reason: "attachment_unavailable" });
      expect(await used()).toBe(1);
      const kept = await notes.readNotes("other");
      expect(kept.filter((item) => item.attachment).map((item) => item.attachment?.id)).toEqual([bound]);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
  });
});
