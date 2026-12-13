import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { applyAllMigrations } from "@northwind/db/testing";
import { NOTE_LIMITS } from "../notes";

const url = process.env.NOTES_TEST_DATABASE_URL;

describe.skipIf(!url)("shared REST and tRPC note quota (PostgreSQL)", () => {
  let pool: typeof import("@northwind/db").pool;
  let notes: typeof import("./notes");

  beforeAll(async () => {
    const target = new URL(url!);
    if (!["127.0.0.1", "localhost"].includes(target.hostname) || target.pathname !== "/northwind_notes_test") {
      throw new Error("Note quota test requires its own local test database");
    }
    process.env.DATABASE_URL = url!;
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
    const results = await Promise.allSettled([create("author", "web"), create("author", "api")]);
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
