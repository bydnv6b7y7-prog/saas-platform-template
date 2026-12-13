import { describe, expect, test } from "bun:test";
import { UploadRefused, type UserStoragePurpose } from "@northwind/api/user-objects";
import { ASSISTANT_ATTACHMENT_PATH_PREFIX } from "@northwind/product/assistant-contracts";

import { createAssistantAttachmentApp } from "../mastra/attachment-routes";
import { createRestUploadApp, type RestUploadDeps } from "./upload-routes";

const validId = "550e8400-e29b-41d4-a716-446655440000";
const trustedOrigin = "http://127.0.0.1:3000";

const testPurpose: UserStoragePurpose = {
  name: "test-attachment",
  types: {
    "image/png": { extension: "png", magic: [0x89, 0x50, 0x4e, 0x47] },
  },
  maxBytes: 1024 * 1024,
  uploadSeconds: 600,
  viewSeconds: 600,
  quota: {
    free: { objects: 3, bytes: 3 * 1024 * 1024 },
    pro: { objects: 50, bytes: 50 * 1024 * 1024 },
  },
};

function makeUploadApp(overrides: Partial<RestUploadDeps> = {}, includeViewUrl = true) {
  return createRestUploadApp({
    basePath: "/api/test/attachments",
    purpose: testPurpose,
    tag: "Test",
    resourceName: "TestAttachment",
    includeViewUrl,
    overrides: {
      getSession: async () => ({ user: { id: "user-1" } }),
      resolvePlan: async () => "free",
      allowedOrigins: () => [trustedOrigin],
      store: {
        usage: async () => ({
          objects: 1,
          bytes: 512,
          limit: testPurpose.quota.free,
          plan: "free",
          available: true,
        }),
        reserve: async () => ({
          id: validId,
          url: "https://r2.example.test/signed-put",
          headers: { "Content-Type": "image/png", "Content-Length": "512" },
          expiresAt: new Date("2026-12-12T00:10:00.000Z"),
        }),
        confirm: async () => ({
          id: validId,
          contentType: "image/png",
          byteLength: 512,
        }),
        viewUrl: async () => "https://r2.example.test/signed-get",
      },
      ...overrides,
    },
  });
}

describe("REST upload routes", () => {
  test("requires authentication on usage, reserve, confirm, and view-url", async () => {
    const app = makeUploadApp({ getSession: async () => null });

    expect((await app.request("/api/test/attachments/usage")).status).toBe(401);
    expect(
      (
        await app.request("/api/test/attachments/uploads", {
          method: "POST",
          headers: { origin: trustedOrigin, "content-type": "application/json" },
          body: JSON.stringify({ contentType: "image/png", byteLength: 512 }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request(`/api/test/attachments/${validId}/confirm`, {
          method: "POST",
          headers: { origin: trustedOrigin },
        })
      ).status,
    ).toBe(401);
    expect((await app.request(`/api/test/attachments/${validId}/view-url`)).status).toBe(401);
  });

  test("rejects missing, untrusted, or cross-site origins on mutating upload routes", async () => {
    const app = makeUploadApp();

    const noOrigin = await app.request("/api/test/attachments/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contentType: "image/png", byteLength: 512 }),
    });
    expect(noOrigin.status).toBe(403);
    expect(await noOrigin.json()).toMatchObject({ error: { code: "untrusted_origin" } });

    const foreignOrigin = await app.request(`/api/test/attachments/${validId}/confirm`, {
      method: "POST",
      headers: { origin: "https://evil.example.test" },
    });
    expect(foreignOrigin.status).toBe(403);

    const crossSite = await app.request("/api/test/attachments/uploads", {
      method: "POST",
      headers: {
        origin: trustedOrigin,
        "sec-fetch-site": "cross-site",
        "content-type": "application/json",
      },
      body: JSON.stringify({ contentType: "image/png", byteLength: 512 }),
    });
    expect(crossSite.status).toBe(403);
  });

  test("reserves, confirms, and views uploads and maps UploadRefused reasons to exact HTTP codes", async () => {
    const app = makeUploadApp();

    const usageRes = await app.request("/api/test/attachments/usage");
    expect(usageRes.status).toBe(200);
    expect(await usageRes.json()).toMatchObject({ objects: 1, bytes: 512, available: true });

    const reserveRes = await app.request("/api/test/attachments/uploads", {
      method: "POST",
      headers: { origin: trustedOrigin, "content-type": "application/json" },
      body: JSON.stringify({ contentType: "image/png", byteLength: 512 }),
    });
    expect(reserveRes.status).toBe(201);
    expect(await reserveRes.json()).toEqual({
      id: validId,
      url: "https://r2.example.test/signed-put",
      headers: { "Content-Type": "image/png", "Content-Length": "512" },
      expiresAt: "2026-12-12T00:10:00.000Z",
    });

    const confirmRes = await app.request(`/api/test/attachments/${validId}/confirm`, {
      method: "POST",
      headers: { origin: trustedOrigin },
    });
    expect(confirmRes.status).toBe(200);
    expect(await confirmRes.json()).toEqual({
      id: validId,
      contentType: "image/png",
      byteLength: 512,
    });

    const viewRes = await app.request(`/api/test/attachments/${validId}/view-url`);
    expect(viewRes.status).toBe(200);
    expect(await viewRes.json()).toEqual({ url: "https://r2.example.test/signed-get" });

    for (const [reason, expectedStatus] of [
      ["type", 400],
      ["size", 400],
      ["quota", 403],
      ["unavailable", 503],
    ] as const) {
      const refusedApp = makeUploadApp({
        store: {
          usage: async () => {
            throw new Error("unused");
          },
          reserve: async () => {
            throw new UploadRefused(reason);
          },
          confirm: async () => null,
          viewUrl: async () => null,
        },
      });
      const res = await refusedApp.request("/api/test/attachments/uploads", {
        method: "POST",
        headers: { origin: trustedOrigin, "content-type": "application/json" },
        body: JSON.stringify({ contentType: "image/png", byteLength: 512 }),
      });
      expect(res.status).toBe(expectedStatus);
    }
  });

  test("assistant attachment /usage route takes precedence over /{id} redirect route", async () => {
    const app = createAssistantAttachmentApp({
      getSession: async () => ({ user: { id: "user-1" } }),
      getViewUrl: async () => "https://r2.example.test/should-not-hit",
      uploadOverrides: {
        resolvePlan: async () => "pro",
        store: {
          usage: async () => ({
            objects: 2,
            bytes: 2048,
            limit: { objects: 300, bytes: 2 * 1024 * 1024 * 1024 },
            plan: "pro",
            available: true,
          }),
          reserve: async () => {
            throw new Error("unused");
          },
          confirm: async () => null,
          viewUrl: async () => null,
        },
      },
    });

    const res = await app.request(`${ASSISTANT_ATTACHMENT_PATH_PREFIX}/usage`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ objects: 2, plan: "pro", available: true });
  });
});
