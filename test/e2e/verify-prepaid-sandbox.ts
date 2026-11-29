// Real Stripe sandbox Checkout and refund, a real isolated PostgreSQL ledger, and deterministic model usage.
// Run with the variables documented in docs/token-billing-design.zh-CN.md.
import assert from "node:assert/strict";
import { confirmSandboxCheckout } from "./stripe-test-checkout";
import Stripe from "../../packages/auth/src/stripe-sdk";
import { applyMigrationsFor, connectTestDatabase } from "../../packages/db/src/testing";
import { createPrepaidStore, PREPAID_WALLET_TABLES, POINT_SCALE } from "../../packages/db/src/prepaid";
import { stripeSecretMode } from "@northwind/env/stripe";

const key = process.env.E2E_STRIPE_SECRET_KEY;
const url = new URL(process.env.PREPAID_TEST_DATABASE_URL ?? "file:///missing");
assert(key && stripeSecretMode(key) === "test", "A Stripe sandbox key is required");
assert(
  ["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname.endsWith("_test"),
  "Use an isolated local test database",
);
const origin = "http://127.0.0.1:3001";
Object.assign(process.env, {
  DATABASE_URL: url.href,
  NODE_ENV: "test",
  APP_STORE_ENABLED: "false",
  SKIP_ENV_VALIDATION: "",
  BETTER_AUTH_SECRET: "prepaid-isolated-test-only-secret-1234",
  BETTER_AUTH_URL: "http://127.0.0.1:3000",
  CORS_ORIGIN: origin,
});
const [{ createPrepaidPaymentsApp }, { createPrepaidTextApp }, { getPrepaidConfig }] = await Promise.all([
  import("../../apps/server/src/billing/prepaid-payments"),
  import("../../apps/server/src/billing/prepaid-text"),
  import("../../apps/server/src/billing/prepaid-config"),
]);
const stripe = new Stripe(key, { maxNetworkRetries: 0 });
const { pool } = connectTestDatabase(url.href);
const store = createPrepaidStore(pool, false);
const user = { id: crypto.randomUUID(), customerId: null };
const tariff = {
  provider: "deepseek",
  model: "test-model",
  responseModels: ["test-model"],
  inputRate: "100",
  cacheReadRate: "10",
  cacheWriteRate: "100",
  outputRate: "400",
  maxPoints: "2",
  maxOutputTokens: 512,
};
const catalog = getPrepaidConfig({
  PREPAID_TEXT_CATALOG: JSON.stringify({ packPoints: "100", packCents: 500, quotes: [tariff] }),
  DEEPSEEK_API_KEY: "fixture",
  OPENROUTER_API_KEY: undefined,
})!;
let calls = 0;
const payments = createPrepaidPaymentsApp({
  stripe: () => stripe,
  store: () => store,
  getConfig: () => catalog,
  livemode: () => false,
  webhookSecret: () => "whsec_local_test",
  getUser: async () => user,
  webOrigin: () => origin,
  allowed: (r) => r.headers.get("Origin") === origin,
});
const textApp = createPrepaidTextApp({
  store: () => store,
  config: () => catalog,
  providerKey: () => "fixture",
  getSession: async () => ({ user }),
  allowed: (r) => r.headers.get("Origin") === origin,
  allowDispatch: async () => true,
  fetcher: async () => {
    calls++;
    return Response.json({
      id: crypto.randomUUID(),
      model: "test-model",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Sandbox text answer" } }],
      usage: {
        prompt_tokens: 2000,
        completion_tokens: 500,
        total_tokens: 2500,
        prompt_cache_hit_tokens: 0,
        prompt_cache_miss_tokens: 2000,
      },
    });
  },
});
async function post(path: string, body: unknown) {
  const response = await (path === "text" ? textApp : payments).request("/api/billing/prepaid/" + path, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = (await response.json()) as Record<string, string>;
  assert(response.ok, path + " returned " + response.status + " " + (result.error ?? ""));
  return result;
}
try {
  const schema = await pool.query("SELECT to_regclass('prepaid_order') AS existing");
  if (!schema.rows[0]?.existing)
    await applyMigrationsFor(pool, PREPAID_WALLET_TABLES);
  const pay = await post("checkout", { requestId: crypto.randomUUID(), packVersion: catalog.version });
  assert(pay.url?.startsWith("https://checkout.stripe.com/"), "Expected hosted sandbox Checkout");
  const local = await store.getOrder(user.id, pay.orderId!);
  assert(local?.sessionId && local.sessionId.startsWith("cs_test_"));
  await confirmSandboxCheckout(key, local.sessionId, 500);
  assert.equal((await post("reconcile", { orderId: pay.orderId })).status, "paid");
  assert.equal((await store.summary(user.id)).availableAtomic, (100n * POINT_SCALE).toString());
  const question = {
    requestId: crypto.randomUUID(),
    quoteId: catalog.quotes[0]!.quoteId,
    prompt: "Text only",
  };
  const answer = await post("text", question);
  assert.equal(answer.chargedPoints, "0.4");
  assert.deepEqual(await post("text", question), answer);
  assert.equal(calls, 1);
  const request = { requestId: crypto.randomUUID(), orderId: pay.orderId, amountCents: 498 };
  assert.equal((await post("refund", request)).status, "succeeded");
  assert.equal((await post("refund", request)).status, "succeeded");
  await post("reconcile", { orderId: pay.orderId });
  const summary = await store.summary(user.id);
  assert.equal(summary.balanceAtomic, "0");
  assert.equal(summary.heldAtomic, "0");
  assert.equal(summary.refunds.filter((r) => r.state === "succeeded").length, 1);
  const order = await store.getOrder(user.id, pay.orderId!);
  assert(order?.paymentIntentId);
  const remoteRefunds = await stripe.refunds.list({ payment_intent: order.paymentIntentId });
  assert.equal(remoteRefunds.data.length, 1);
  const receipt = remoteRefunds.data[0]!;
  assert.equal(receipt.status, "succeeded");
  assert.equal(receipt.amount, 498);
  assert.equal(receipt.currency, "usd");
  console.log(
    "Stripe sandbox paid USD 5.00 → 100 points; text receipt 2,000/500 → 0.4 points; Stripe refunded USD 4.98 → 99.6 points; ending balance 0. Replays caused no extra charge or refund.",
  );
} finally {
  await pool.end();
}
