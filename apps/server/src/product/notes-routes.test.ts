import { describe, expect, test } from "bun:test";
import { NoteDomainError } from "@northwind/product/routers/notes";

import { createNotesRestApp, type NotesRouteDeps } from "./notes-routes";

const noteId = "550e8400-e29b-41d4-a716-446655440000";
const trustedOrigin = "http://127.0.0.1:3000";

function makeNotesApp(overrides: Partial<NotesRouteDeps> = {}) {
  return createNotesRestApp({
    getSession: async () => ({ user: { id: "user-1" } }),
    allowedOrigins: () => [trustedOrigin],
    list: async () => [
      {
        id: noteId,
        title: "First",
        body: "Body text",
        createdAt: new Date("2026-12-12T00:00:00.000Z"),
        attachment: null,
      },
    ],
    create: async () => ({ id: noteId }),
    remove: async () => undefined,
    ...overrides,
  });
}

describe("Notes REST + OpenAPI routes", () => {
  test("lists owned notes and requires auth", async () => {
    const anon = makeNotesApp({ getSession: async () => null });
    expect((await anon.request("/api/notes")).status).toBe(401);

    const app = makeNotesApp();
    const res = await app.request("/api/notes?limit=10");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      notes: [
        {
          id: noteId,
          title: "First",
          body: "Body text",
          createdAt: "2026-12-12T00:00:00.000Z",
          attachment: null,
        },
      ],
    });
  });

  test("enforces CSRF Origin check and maps domain errors on create/delete", async () => {
    const app = makeNotesApp();

    const noOriginCreate = await app.request("/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Hi", body: "", attachmentId: null }),
    });
    expect(noOriginCreate.status).toBe(403);

    const created = await app.request("/api/notes", {
      method: "POST",
      headers: { origin: trustedOrigin, "content-type": "application/json" },
      body: JSON.stringify({ title: "Hi", body: "Body", attachmentId: null }),
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ id: noteId });

    const capApp = makeNotesApp({
      create: async () => {
        throw new NoteDomainError("too_many_notes");
      },
    });
    const capRes = await capApp.request("/api/notes", {
      method: "POST",
      headers: { origin: trustedOrigin, "content-type": "application/json" },
      body: JSON.stringify({ title: "Hi", body: "", attachmentId: null }),
    });
    expect(capRes.status).toBe(403);
    expect(await capRes.json()).toMatchObject({ error: { code: "too_many_notes" } });

    const badAttachmentApp = makeNotesApp({
      create: async () => {
        throw new NoteDomainError("attachment_unavailable");
      },
    });
    const badAttachRes = await badAttachmentApp.request("/api/notes", {
      method: "POST",
      headers: { origin: trustedOrigin, "content-type": "application/json" },
      body: JSON.stringify({ title: "Hi", body: "", attachmentId: noteId }),
    });
    expect(badAttachRes.status).toBe(400);
    expect(await badAttachRes.json()).toMatchObject({
      error: { code: "attachment_unavailable" },
    });

    const delNoOrigin = await app.request(`/api/notes/${noteId}`, { method: "DELETE" });
    expect(delNoOrigin.status).toBe(403);

    const deleted = await app.request(`/api/notes/${noteId}`, {
      method: "DELETE",
      headers: { origin: trustedOrigin },
    });
    expect(deleted.status).toBe(204);

    const missingApp = makeNotesApp({
      remove: async () => {
        throw new NoteDomainError("not_found");
      },
    });
    const missingRes = await missingApp.request(`/api/notes/${noteId}`, {
      method: "DELETE",
      headers: { origin: trustedOrigin },
    });
    expect(missingRes.status).toBe(404);
  });
});
