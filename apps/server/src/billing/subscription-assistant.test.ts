import { describe, expect, test } from "bun:test";
import { env } from "@northwind/env/server";

import { checkSubscriptionRun } from "./subscription-assistant";
import type { AssistantAccess } from "./assistant-access";
import type { PrepaidQuote } from "./prepaid-config";

const access: AssistantAccess = { plan: "pro", accessSource: "subscription", limits: { per5Minutes: 9, perDay: 10 } };
const quote: PrepaidQuote = { provider: "openrouter", model: "example", responseModels: ["example"], quoteId: "quote",
  maxOutputTokens: 64, maxPoints: "1", inputRate: "10", cacheReadRate: "10", cacheWriteRate: "11", outputRate: "20" };
function request(content: unknown = "hi", headers: Record<string, string> = {}) {
  return new Request("http://localhost/run", { method: "POST",
    headers: { Origin: new URL(env.CORS_ORIGIN).origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ runId: "r", threadId: "t", tools: [], state: {}, context: [], forwardedProps: {},
      messages: [{ role: "user", id: "m", content }] }) });
}
function billing(enabled = true, active = true, points = "1") {
  return { enabled: () => enabled, quote: () => quote,
    wallet: () => ({ getSubscriptionAllowance: async () => active ? { availableAtomic: points, expiresAt: "2026-12-01T00:00:00Z" } : null }) };
}
describe("authenticated subscription assistant dispatch", () => {
  test("an exhausted paid account and an invoice ahead of the auth projection both stay metered", async () => {
    const free: AssistantAccess = { ...access, plan: "free", accessSource: "free" };
    for (const [a, active] of [[access, false], [free, true]] as const) {
      expect(await checkSubscriptionRun(request(), "u", a, billing(true, active, "0"))).toHaveProperty("status", 402);
    }
    expect(await checkSubscriptionRun(request(), "u", free, billing(true, true))).toMatchObject({ userId: "u", quote });
    expect(await checkSubscriptionRun(request(), "u", free, billing(true, false))).toBeNull();
    expect(await checkSubscriptionRun(request(), "u", access, billing(false))).toBeNull();
  });
  test("Apple Pro never creates a grant or bypasses an existing Stripe allowance", async () => {
    const apple: AssistantAccess = { ...access, accessSource: "apple" };
    expect(await checkSubscriptionRun(request(), "u", apple, billing(true, false))).toBeNull();
    expect(await checkSubscriptionRun(request(), "u", apple, billing(true, true, "0"))).toHaveProperty("status", 402);
    expect(await checkSubscriptionRun(request(), "u", apple, billing(true, true))).toMatchObject({ userId: "u", quote });
  });
  test("the paid execution key is scoped to the signed-in owner, thread and AG-UI run", async () => {
    const meter = await checkSubscriptionRun(request(), "u", access, billing());
    expect(meter).toEqual(await checkSubscriptionRun(request(), "u", access, billing()));
    expect(meter).not.toEqual(await checkSubscriptionRun(request(), "other", access, billing()));
  });
  test("questions from foreign origins, an outdated account or an image cannot dispatch paid model work", async () => {
    expect(await checkSubscriptionRun(request("hi", { Origin: "https://other.example" }), "u", access, billing())).toHaveProperty("status", 403);
    expect(await checkSubscriptionRun(request("hi", { "X-Prepaid-Account": "old" }), "u", access, billing())).toHaveProperty("status", 409);
    expect(await checkSubscriptionRun(request([{ type: "image", source: { type: "url", value: "https://images.example/photo" } }]), "u", access, billing())).toHaveProperty("status", 400);
  });
});
