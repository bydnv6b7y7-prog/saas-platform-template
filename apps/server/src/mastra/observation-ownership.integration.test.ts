import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Agent } from "@mastra/core/agent";
import { createMockModel } from "@mastra/core/test-utils/llm-mock";
import { Memory } from "@mastra/memory";
import { PostgresStore } from "@mastra/pg";

const url = process.env.OBSERVATION_OWNERSHIP_TEST_DATABASE_URL;
if (
  url &&
  (!["localhost", "127.0.0.1"].includes(new URL(url).hostname) ||
    new URL(url).pathname !== "/northwind_observation_ownership_test")
) {
  throw new Error("Expected the dedicated local observation-ownership test database");
}

(url ? describe : describe.skip)("Mastra conversation ownership / PostgreSQL", () => {
  let storage: PostgresStore;
  const legacy = crypto.randomUUID();

  beforeAll(async () => {
    storage = new PostgresStore({
      id: "observation-ownership-test",
      connectionString: url!,
      schemaName: "mastra",
    });
    await storage.init();
    const domain = (await storage.getStore("memory"))!;
    await domain.initializeObservationalMemory({
      threadId: legacy,
      resourceId: "legacy-owner",
      scope: "thread",
      config: {},
    });
    for (let pass = 0; pass < 2; pass++) {
      const child = Bun.spawn([process.execPath, "--no-env-file", "run", "mastra:migrate"], {
        cwd: new URL("../../", import.meta.url).pathname,
        env: { ...process.env, DATABASE_URL: url!, DOTENV_CONFIG_PATH: "/dev/null" },
        stdout: "ignore",
        stderr: "inherit",
      });
      expect(await child.exited).toBe(0);
    }
    expect((await domain.getObservationalMemory(legacy, "legacy-owner"))?.threadId).toBe(legacy);
  });

  afterAll(async () => {
    await storage?.close();
  });

  test("a waiting rename rechecks ownership atomically", async () => {
    const { renameOwnedThread } = await import("./rename-owned-thread");
    const id = crypto.randomUUID();
    const memory = new Memory({ storage, options: { semanticRecall: false } });
    await memory.createThread({
      threadId: id,
      resourceId: "rename-a",
      title: "First",
      metadata: { retained: true },
    });
    const rename = (userId: string, title: string) =>
      renameOwnedThread(storage.pool, { id, userId, title });
    const writer = await storage.pool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query('UPDATE mastra.mastra_threads SET "resourceId" = $1 WHERE id = $2', [
        "rename-b",
        id,
      ]);
      const oldOwner = rename("rename-a", "Old title");
      let waiting = false;
      for (let i = 0; i < 80 && !waiting; i++) {
        const found = await storage.pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%UPDATE mastra.mastra_threads%'",
        );
        waiting = Boolean(found.rowCount);
        if (!waiting) await Bun.sleep(10);
      }
      expect(waiting).toBe(true);
      await writer.query("COMMIT");
      expect(await oldOwner).toBeNull();
      expect((await memory.getThreadById({ threadId: id }))?.title).toBe("First");
      const ok = await rename("rename-b", "New owner");
      expect(ok).toMatchObject({ id, title: "New owner", updatedAt: expect.any(Date) });
      expect((await memory.getThreadById({ threadId: id }))?.metadata).toEqual({
        retained: true,
      });
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
    }
  });

  test("accepts a first conversation, protects sibling and resource scopes, and rejects stale cross-owner writes", async () => {
    const actor = createMockModel({ mockText: "Received." });
    const observer = createMockModel({
      mockText: "<observations>\n* Remember Zurich.\n</observations>",
    });
    if (actor.specificationVersion !== "v2" || observer.specificationVersion !== "v2") {
      throw new Error("Expected v2 fixture models");
    }
    const memory = new Memory({
      storage,
      options: {
        semanticRecall: false,
        observationalMemory: {
          model: observer,
          observation: { messageTokens: 32, bufferTokens: false },
          reflection: { observationTokens: 2000 },
        },
      },
    });
    const agent = new Agent({
      id: "first-turn",
      name: "First turn",
      instructions: "Answer briefly.",
      model: actor,
      memory,
    });
    const thread = crypto.randomUUID();
    const sibling = crypto.randomUUID();
    const resource = "owner-a";
    const domain = (await storage.getStore("memory"))!;
    const initialize = (threadId: string | null, resourceId: string) =>
      domain.initializeObservationalMemory({
        threadId,
        resourceId,
        scope: threadId === null ? "resource" : "thread",
        config: {},
      });
    const query = async (text: string) => {
      const result = await agent.stream(text, { memory: { thread, resource } });
      expect(await result.text).toBe("Received.");
    };
    await query("The fixture office is in Zurich. ".repeat(64));
    await query("Where is the office?");
    await memory.settled({ threadId: thread });
    expect((await domain.getObservationalMemory(thread, resource))?.resourceId).toBe(resource);
    await memory.createThread({ threadId: sibling, resourceId: resource });
    const siblingRecord = await initialize(sibling, resource);
    const resourceRecord = await initialize(null, resource);
    // Delete at the database boundary so the FK enforces cascade across replicas.
    await storage.pool.query("DELETE FROM mastra.mastra_threads WHERE id = $1", [thread]);
    expect(await domain.getObservationalMemory(thread, resource)).toBeNull();
    await expect(initialize(thread, resource)).rejects.toThrow();
    await memory.createThread({ threadId: thread, resourceId: "owner-b" });
    await expect(initialize(thread, resource)).rejects.toThrow();
    expect(await domain.getObservationalMemory(thread, "owner-b")).toBeNull();
    expect((await initialize(thread, "owner-b")).resourceId).toBe("owner-b");
    expect((await domain.getObservationalMemory(sibling, resource))?.id).toBe(siblingRecord.id);
    expect((await domain.getObservationalMemory(null, resource))?.id).toBe(resourceRecord.id);
  });
});
