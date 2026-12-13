import { describe, expect, test } from "bun:test";
import { checkPostHogDeletion, createPostHogPersonDeleter } from "./posthog-deletion";

const config = { configured: true as const, host: "https://us.posthog.com", projectId: "42", personalApiKey: "fixture" };
const task = { reference: "member", personUuid: crypto.randomUUID(), createdAt: new Date("2025-01-01T00:00:00Z") };
const person = { uuid: task.personUuid, distinct_ids: [task.reference] };
const queued = { persons_found: 1, persons_queued_for_deletion: 1, events_queued_for_deletion: true, deletion_errors: [] };
const done = { person_uuid: task.personUuid, status: "completed", created_at: "2025-01-01T00:00:01Z", delete_verified_at: "2025-01-01T05:00:00Z" };

describe("PostHog deletion evidence", () => {
  test("persists the UUID before a bulk request, separate from completion", async () => {
    const operations: string[] = [];
    const remove = createPostHogPersonDeleter(config, async (url, init) => {
      if (init.method === "GET") {
        operations.push("lookup");
        expect(url.endsWith("/persons/?distinct_id=member")).toBeTrue();
        return Response.json({ results: [person] });
      }
      operations.push("queue");
      return Response.json(queued, { status: 202 });
    });
    expect(await remove(task.reference, async (id) => { operations.push(id); })).toBe("queued");
    expect(operations).toEqual(["lookup", task.personUuid, "queue"]);
    for (const response of [{ deletion_errors: [{}] }, { events_queued_for_deletion: false }, { persons_queued_for_deletion: 0 }]) {
      const invalid = createPostHogPersonDeleter(config, async () => Response.json({ ...queued, ...response }, { status: 202 }));
      await expect(invalid(task.reference)).rejects.toThrow();
    }
    const unmatched = createPostHogPersonDeleter(config, async () => Response.json({ results: [] }));
    expect(await unmatched(task.reference, async () => { throw new Error("unexpected"); })).toBe("unmatched");
  });
  test("requires a matching, current verified event deletion and no re-created profile", async () => {
    for (const record of [done, { ...done, status: "pending" }, { ...done, delete_verified_at: null },
      { ...done, created_at: "2024-01-01T00:00:00Z" }, { ...done, person_uuid: crypto.randomUUID() }]) {
      const valid = await checkPostHogDeletion(config, task, async (url) =>
        Response.json({ results: url.includes("deletion_status/") ? [record] : [] }));
      expect(valid).toBe(record === done);
    }
    const late = await checkPostHogDeletion(config, task, async (url) =>
      Response.json({ results: url.includes("deletion_status/") ? [done] : [person] }));
    expect(late).toBeFalse();
  });
});
