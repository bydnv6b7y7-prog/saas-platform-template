import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { assistantAccessForPlan } from "../billing/assistant-access";
import { ASSISTANT_AGENT_ID } from "@northwind/product/assistant-contracts";

import { COPILOT_RUNTIME_PATH } from "./constants";
import { createCopilotRuntimeApp } from "./copilot-runtime";

const limits = {
  assistantFreePer5Minutes: 5,
  assistantFreePerDay: 5,
  assistantProPer5Minutes: 10,
  assistantProPerDay: 100,
};

function runtimeApp(overrides: Record<string, unknown> = {}, downstream?: Hono) {
  const dependencies = {
    resolvePrincipal: async () => ({ id: "user-1" }),
    getAccess: async () => assistantAccessForPlan("free", limits),
    getModelStatus: () => ({
      provider: "openai-compatible" as const,
      model: "test-model",
      routerModelId: null,
      configured: true,
    }),
    reserveRun: async () => ({
      allowed: true as const,
      reservation: { windows: [] },
    }),
    releaseRun: async () => undefined,
    isPageToolContinuation: async () => false,
    ...overrides,
  };
  return createCopilotRuntimeApp(dependencies, downstream);
}

const runPath = `${COPILOT_RUNTIME_PATH}/agent/${ASSISTANT_AGENT_ID}/run`;
const acceptedRun = new Hono().post(runPath, (c) => c.json({ reached: true }));

describe("Copilot runtime request boundary", () => {
  test("only canonical app operations enter the SDK, with static suggestions supplied by the UI", async () => {
    let dispatched = 0;
    const downstream = new Hono().all("*", (c) => { dispatched++; return c.body(null, 204); });
    const app = runtimeApp({}, downstream);
    for (const path of [`${runPath}/`, `${COPILOT_RUNTIME_PATH}/unused`, runPath.replace("/run", "/suggest")]) {
      expect((await app.request(`http://localhost${path}`, { method: "POST" })).status).toBe(404);
    }
    expect(dispatched).toBe(0);
    expect((await app.request(`http://localhost${runPath}`, { method: "POST" })).status).toBe(204);
    expect(dispatched).toBe(1);
  });

  test("maps an authentication outage to an explicit fail-closed response", async () => {
    const app = runtimeApp({
      resolvePrincipal: async () => {
        throw new Error("database unavailable");
      },
    });

    const response = await app.request(`http://localhost${COPILOT_RUNTIME_PATH}/info`);

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "auth_unavailable" });
  });

  test("does not enter billing or runtime work without a session", async () => {
    let accessRead = false;
    const app = runtimeApp({
      resolvePrincipal: async () => null,
      getAccess: async () => {
        accessRead = true;
        return assistantAccessForPlan("free", limits);
      },
    });

    const response = await app.request(`http://localhost${COPILOT_RUNTIME_PATH}/info`);

    expect(response.status).toBe(401);
    expect(accessRead).toBe(false);
  });

  test("passes the authenticated principal to entitlement resolution", async () => {
    let receivedPrincipal: unknown;
    const app = runtimeApp({
      resolvePrincipal: async () => ({ id: "admin-1", role: "admin" }),
      getAccess: async (principal: unknown) => {
        receivedPrincipal = principal;
        return {
          plan: "pro",
          accessSource: "admin",
          limits: { per5Minutes: 10, perDay: 100 },
        };
      },
    });

    const response = await app.request(`http://localhost${COPILOT_RUNTIME_PATH}/info`);

    expect(response.status).toBe(200);
    expect(receivedPrincipal).toEqual({ id: "admin-1", role: "admin" });
  });

  test("advertises assistant tools with OpenBot run guidance disabled", async () => {
    const response = await runtimeApp().request(`http://localhost${COPILOT_RUNTIME_PATH}/info`);
    expect(response.status).toBe(200);
    const { agents } = await response.json();
    const capabilities = agents[ASSISTANT_AGENT_ID].capabilities;
    expect(capabilities.tools.supported).toBe(true);
    expect(Object.keys(capabilities.custom ?? {})).not.toContain("openbot.runGuidance");
  });

  test("keeps quota persistence failures separate from downstream failures", async () => {
    const app = runtimeApp({
      reserveRun: async () => {
        throw new Error("quota store unavailable");
      },
    });

    const response = await app.request(`http://localhost${runPath}`, {
      method: "POST",
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: "assistant_unavailable",
      message: "Assistant usage could not be recorded.",
    });
  });

  for (const status of [400, 500] as const) {
    test(`refunds a reservation when downstream setup returns ${status}`, async () => {
      let refunds = 0;
      const downstream = new Hono().all("*", (c) =>
        c.json({ error: "runtime did not start" }, status),
      );
      const app = runtimeApp(
        {
          releaseRun: async () => {
            refunds += 1;
          },
        },
        downstream,
      );

      const response = await app.request(`http://localhost${runPath}`, {
        method: "POST",
      });

      expect(response.status).toBe(status);
      expect(refunds).toBe(1);
    });
  }

  test("does not refund a successfully handed-off run", async () => {
    let refunds = 0;
    const app = runtimeApp({
      releaseRun: async () => {
        refunds += 1;
      },
    }, acceptedRun);

    const response = await app.request(`http://localhost${runPath}`, {
      method: "POST",
    });

    expect(response.status).toBe(200);
    expect(refunds).toBe(0);
  });

  test("does not charge the verified follow-up for a frontend page tool", async () => {
    let reservations = 0;
    const app = runtimeApp({
      isPageToolContinuation: async () => true,
      reserveRun: async () => {
        reservations += 1;
        return {
          allowed: true as const,
          reservation: { windows: [] },
        };
      },
    }, acceptedRun);

    const response = await app.request(`http://localhost${runPath}`, {
      method: "POST",
    });

    expect(response.status).toBe(200);
    expect(reservations).toBe(0);
  });

  test("rejects inline base64 and unverified external attachments before consuming quota", async () => {
    let reservations = 0;
    const app = runtimeApp(
      {
        reserveRun: async () => {
          reservations += 1;
          return { allowed: true as const, reservation: { windows: [] } };
        },
      },
      acceptedRun,
    );

    const makeBody = (part: unknown) =>
      JSON.stringify({
        threadId: "thread-1",
        runId: "run-1",
        state: {},
        tools: [],
        context: [],
        forwardedProps: {},
        messages: [{ id: "m-1", role: "user", content: [part] }],
      });

    const rawDataRes = await app.request(`http://localhost${runPath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: makeBody({
        type: "image",
        source: { type: "data", value: "iVBORw0KGgo=", mimeType: "image/png" },
      }),
    });
    expect(rawDataRes.status).toBe(400);
    expect(await rawDataRes.json()).toMatchObject({ error: "inline_attachments_unsupported" });

    const dataUriRes = await app.request(`http://localhost${runPath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: makeBody({
        type: "image",
        source: { type: "url", value: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png" },
      }),
    });
    expect(dataUriRes.status).toBe(400);
    expect(await dataUriRes.json()).toMatchObject({ error: "inline_attachments_unsupported" });

    const externalRes = await app.request(`http://localhost${runPath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: makeBody({
        type: "document",
        source: {
          type: "url",
          value: "https://evil.example.test/api/assistant/attachments/550e8400-e29b-41d4-a716-446655440000",
          mimeType: "application/pdf",
        },
      }),
    });
    expect(externalRes.status).toBe(400);
    expect(await externalRes.json()).toMatchObject({ error: "unsupported_attachment" });
    expect(reservations).toBe(0);

    const validRes = await app.request(`http://localhost${runPath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: makeBody({
        type: "image",
        source: {
          type: "url",
          value: "/api/assistant/attachments/550e8400-e29b-41d4-a716-446655440000",
          mimeType: "image/png",
        },
      }),
    });
    expect(validRes.status).toBe(200);
    expect(reservations).toBe(1);
  });
});
