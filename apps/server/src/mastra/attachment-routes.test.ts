import { describe, expect, test } from "bun:test";
import { ASSISTANT_ATTACHMENT_PATH_PREFIX } from "@northwind/product/assistant-contracts";

import { createAssistantAttachmentApp } from "./attachment-routes";

const validId = "550e8400-e29b-41d4-a716-446655440000";

describe("assistant attachment preview route", () => {
  test("requires an authenticated session", async () => {
    const app = createAssistantAttachmentApp({
      getSession: async () => null,
      getViewUrl: async () => "https://r2.example.test/signed",
    });

    const response = await app.request(`${ASSISTANT_ATTACHMENT_PATH_PREFIX}/${validId}`);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "unauthorized" } });
  });

  test("rejects malformed attachment IDs before touching storage", async () => {
    let called = false;
    const app = createAssistantAttachmentApp({
      getSession: async () => ({ user: { id: "user-1" } }),
      getViewUrl: async () => {
        called = true;
        return null;
      },
    });

    const response = await app.request(`${ASSISTANT_ATTACHMENT_PATH_PREFIX}/not-a-uuid`);
    expect(response.status).toBe(400);
    expect(called).toBe(false);
  });

  test("returns 404 for missing or foreign attachments", async () => {
    const app = createAssistantAttachmentApp({
      getSession: async () => ({ user: { id: "user-1" } }),
      getViewUrl: async () => null,
    });

    const response = await app.request(`${ASSISTANT_ATTACHMENT_PATH_PREFIX}/${validId}`);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "attachment_not_found" } });
  });

  test("redirects owned confirmed attachments to a short-lived presigned URL without buffering bytes", async () => {
    const signedUrl = "https://bucket.r2.cloudflarestorage.com/assistant-attachment/dev/2026-12/550e8400.png?X-Amz-Signature=abc";
    let received: [string, string] | null = null;
    const app = createAssistantAttachmentApp({
      getSession: async () => ({ user: { id: "user-1" } }),
      getViewUrl: async (userId, id) => {
        received = [userId, id];
        return signedUrl;
      },
    });

    const response = await app.request(`${ASSISTANT_ATTACHMENT_PATH_PREFIX}/${validId}`);
    expect(received).toEqual(["user-1", validId]);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(signedUrl);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cross-origin-resource-policy")).toBe("same-site");
    expect(await response.text()).toBe("");
  });

  test("fails closed with 503 when auth or storage lookup fails", async () => {
    const authDown = createAssistantAttachmentApp({
      getSession: async () => {
        throw new Error("auth down");
      },
    });
    expect((await authDown.request(`${ASSISTANT_ATTACHMENT_PATH_PREFIX}/${validId}`)).status).toBe(503);

    const storageDown = createAssistantAttachmentApp({
      getSession: async () => ({ user: { id: "user-1" } }),
      getViewUrl: async () => {
        throw new Error("db down");
      },
    });
    expect((await storageDown.request(`${ASSISTANT_ATTACHMENT_PATH_PREFIX}/${validId}`)).status).toBe(503);
  });
});
