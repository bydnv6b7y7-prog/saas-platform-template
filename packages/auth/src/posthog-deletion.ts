import type { PostHogDeletionConfiguration } from "@northwind/env/posthog";
import { z } from "zod";

type Config = Extract<PostHogDeletionConfiguration, { configured: true }>;
type Requester = (url: string, init: RequestInit) => Promise<Response>;
type Remember = (uuid: string) => Promise<void>;
export type DeletePerson = (distinctId: string, remember?: Remember) => Promise<"queued" | "unmatched">;

async function persons(config: Config, request: Requester, suffix: string, body?: object) {
  const response = await request(config.host + "/api/environments/" + config.projectId + "/persons/" + suffix, {
    method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { Authorization: "Bearer " + config.personalApiKey, "Content-Type": "application/json" },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (response.status !== (body ? 202 : 200)) throw new Error("PostHog person deletion failed with " + response.status);
  return response.json();
}

async function personUuid(config: Config, request: Requester, id: string) {
  const { results } = z.object({
    next: z.null().optional(),
    results: z.array(z.object({ uuid: z.uuid(), distinct_ids: z.array(z.string()) })).max(1),
  }).parse(await persons(config, request, "?distinct_id=" + encodeURIComponent(id)));
  if (!results[0]) return null;
  if (!results[0].distinct_ids.includes(id)) throw new Error("Unknown person identity");
  return results[0].uuid;
}

export function createPostHogPersonDeleter(config: Config, request: Requester = fetch): DeletePerson {
  return async (distinctId, remember) => {
    if (remember) {
      const uuid = await personUuid(config, request, distinctId);
      if (!uuid) return "unmatched";
      // Save the status lookup key before the provider removes the person.
      await remember(uuid);
    }
    const result = z.object({
      persons_found: z.number().int().min(0).max(1),
      persons_queued_for_deletion: z.number().int().min(0).max(1),
      events_queued_for_deletion: z.boolean(),
      deletion_errors: z.array(z.unknown()).length(0),
    }).parse(await persons(config, request, "bulk/delete/", {
      distinct_ids: [distinctId], delete_events: true, delete_recordings: false,
    }));
    if (!result.persons_found) return "unmatched";
    if (result.persons_queued_for_deletion !== 1 || !result.events_queued_for_deletion) {
      throw new Error("PostHog did not queue every person and event");
    }
    return "queued";
  };
}

export async function checkPostHogDeletion(
  config: Config, task: { reference: string; personUuid: string; createdAt: Date }, request: Requester = fetch,
) {
  const uuid = z.uuid().parse(task.personUuid);
  const record = z.object({
    person_uuid: z.uuid(), created_at: z.iso.datetime({ offset: true }),
    status: z.enum(["pending", "completed"]), delete_verified_at: z.iso.datetime({ offset: true }).nullable(),
  });
  const { results } = z.object({ results: z.array(record), next: z.null().optional() }).parse(
    await persons(config, request, "deletion_status/?person_uuid=" + encodeURIComponent(uuid) + "&status=all"),
  );
  const relevant = results.filter((item) => item.person_uuid === uuid && Date.parse(item.created_at) >= task.createdAt.getTime());
  if (!relevant.length || !relevant.every((item) => item.status === "completed" && item.delete_verified_at &&
    Date.parse(item.delete_verified_at) >= Date.parse(item.created_at) && Date.parse(item.delete_verified_at) <= Date.now())) return false;
  // A late event may have re-created the profile after the original deletion.
  return (await personUuid(config, request, task.reference)) === null;
}
