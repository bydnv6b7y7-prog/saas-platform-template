import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { EventType } from "@ag-ui/client";
import { applyAllMigrations, connectTestDatabase } from "@northwind/db/testing";

import { PostgresAgentRunStore } from "./postgres-agent-run-store";
import { scopedAssistantThreadId } from "./user-scoped-runner";

const url = process.env.ATTACHMENT_RETENTION_TEST_DATABASE_URL;

describe.skipIf(!url)("assistant attachment reference-counted retention (PostgreSQL)", () => {
  let pool: ReturnType<typeof connectTestDatabase>["pool"];
  let store: PostgresAgentRunStore;

  beforeAll(async () => {
    const target = new URL(url!);
    if (
      !["127.0.0.1", "localhost"].includes(target.hostname) ||
      target.pathname !== "/northwind_attachment_retention_test"
    ) {
      throw new Error("Attachment retention test requires its own local test database");
    }
    pool = connectTestDatabase(url!).pool;
    await applyAllMigrations(pool);
    store = new PostgresAgentRunStore(pool);

    await pool.query(
      `INSERT INTO public."user" (id, name, email) VALUES
         ('user-a', 'User A', 'a@example.test'),
         ('user-b', 'User B', 'b@example.test')`,
    );
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function seedObject(input: {
    id: string;
    userId: string;
    purpose?: string;
    confirmed?: boolean;
  }) {
    await pool.query(
      `INSERT INTO public.stored_object (id, purpose, user_id, object_key, content_type, byte_length, confirmed_at)
       VALUES ($1, $2, $3, $4, 'image/png', 1024, $5)`,
      [
        input.id,
        input.purpose ?? "assistant-attachment",
        input.userId,
        `${input.purpose ?? "assistant-attachment"}/test/2026-12/${input.id}.png`,
        input.confirmed === false ? null : new Date("2026-12-09T00:00:00Z"),
      ],
    );
  }

  async function isReleased(id: string): Promise<boolean> {
    const { rows } = await pool.query<{ released: boolean }>(
      "SELECT released_at IS NOT NULL AS released FROM public.stored_object WHERE id = $1",
      [id],
    );
    return rows[0]?.released === true;
  }

  test("records only owned confirmed assistant-attachments and releases an object only when its last referencing thread is deleted", async () => {
    const onlyInThread1 = randomUUID();
    const sharedAcrossThreads = randomUUID();
    const foreignUsersObject = randomUUID();
    const unconfirmedObject = randomUUID();
    const noteObject = randomUUID();

    await seedObject({ id: onlyInThread1, userId: "user-a" });
    await seedObject({ id: sharedAcrossThreads, userId: "user-a" });
    await seedObject({ id: foreignUsersObject, userId: "user-b" });
    await seedObject({ id: unconfirmedObject, userId: "user-a", confirmed: false });
    await seedObject({ id: noteObject, userId: "user-a", purpose: "note-attachment" });

    const thread1 = scopedAssistantThreadId("user-a", "thread-1");
    const thread2 = scopedAssistantThreadId("user-a", "thread-2");

    const run1 = await store.startRun({
      canonicalThreadId: "thread-1",
      threadId: thread1,
      runId: "run-1",
      agentId: "assistant",
      ownerToken: randomUUID(),
      leaseMs: 15_000,
      userId: "user-a",
      attachmentIds: [
        onlyInThread1,
        sharedAcrossThreads,
        foreignUsersObject,
        unconfirmedObject,
        noteObject,
      ],
    });
    expect(run1).not.toBeNull();
    await store.finishRun({
      runRecordId: run1!.id,
      ownerToken: run1!.ownerToken,
      expectedStatus: "running",
      status: "completed",
    });

    const refs1 = await pool.query<{ attachment_id: string }>(
      "SELECT attachment_id::text FROM mastra.attachment_run_refs WHERE run_id = $1::bigint ORDER BY attachment_id",
      [run1!.id],
    );
    expect(refs1.rows.map((r) => r.attachment_id).sort()).toEqual(
      [onlyInThread1, sharedAcrossThreads].sort(),
    );

    const run2 = await store.startRun({
      canonicalThreadId: "thread-2",
      threadId: thread2,
      runId: "run-2",
      agentId: "assistant",
      ownerToken: randomUUID(),
      leaseMs: 15_000,
      userId: "user-a",
      attachmentIds: [sharedAcrossThreads],
    });
    expect(run2).not.toBeNull();
    await store.finishRun({
      runRecordId: run2!.id,
      ownerToken: run2!.ownerToken,
      expectedStatus: "running",
      status: "completed",
    });

    // Deleting thread 1 releases onlyInThread1, while sharedAcrossThreads stays live.
    const del1 = await store.deleteThreadHistory(thread1, {
      threadId: "thread-1",
      userId: "user-a",
      remove: async () => undefined,
    });
    expect(del1).toEqual({ active: false, deletedRunCount: 1 });
    expect(await isReleased(onlyInThread1)).toBe(true);
    expect(await isReleased(sharedAcrossThreads)).toBe(false);
    expect(await isReleased(foreignUsersObject)).toBe(false);
    expect(await isReleased(noteObject)).toBe(false);

    // Deleting thread 2 releases sharedAcrossThreads because no remaining run references it.
    const del2 = await store.deleteThreadHistory(thread2, {
      threadId: "thread-2",
      userId: "user-a",
      remove: async () => undefined,
    });
    expect(del2).toEqual({ active: false, deletedRunCount: 1 });
    expect(await isReleased(sharedAcrossThreads)).toBe(true);
  });

  test("records replay attachment references via the ag_ui_events trigger on RUN_STARTED", async () => {
    const triggerAttachment = randomUUID();
    await seedObject({ id: triggerAttachment, userId: "user-a" });

    const threadId = scopedAssistantThreadId("user-a", "thread-trigger");
    const run = await store.startRun({
      canonicalThreadId: "thread-trigger",
      threadId,
      runId: "run-trigger",
      agentId: "assistant",
      ownerToken: randomUUID(),
      leaseMs: 15_000,
    });
    expect(run).not.toBeNull();

    const appended = await store.appendEvent({
      runRecordId: run!.id,
      ownerToken: run!.ownerToken,
      sequence: 0,
      event: {
        type: EventType.RUN_STARTED,
        threadId: "thread-trigger",
        runId: "run-trigger",
        input: {
          threadId: "thread-trigger",
          runId: "run-trigger",
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
          messages: [
            {
              id: "u-1",
              role: "user",
              content: [
                {
                  type: "image",
                  source: {
                    type: "url",
                    value: `/api/assistant/attachments/${triggerAttachment}`,
                    mimeType: "image/png",
                  },
                },
              ],
            },
          ],
        },
      } as never,
    });
    expect(appended).toBe(true);

    await store.finishRun({
      runRecordId: run!.id,
      ownerToken: run!.ownerToken,
      expectedStatus: "running",
      status: "completed",
    });

    const del = await store.deleteThreadHistory(threadId, {
      threadId: "thread-trigger",
      userId: "user-a",
      remove: async () => undefined,
    });
    expect(del).toEqual({ active: false, deletedRunCount: 1 });
    expect(await isReleased(triggerAttachment)).toBe(true);
  });
});
