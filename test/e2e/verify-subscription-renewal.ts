// Real hosted Stripe Checkout, signed CLI deliveries, Test Clock renewal, and a normal signed-in assistant run.
// Requires an isolated Stripe sandbox, an empty local *_test database and a DeepSeek key.
import assert from "node:assert/strict";
import { stripeSecretMode } from "@northwind/env/stripe";
import { ASSISTANT_AGENT_ID } from "@northwind/product/assistant-contracts";
import Stripe from "../../packages/auth/src/stripe-sdk";
import { createPrepaidStore, POINT_SCALE } from "../../packages/db/src/prepaid";
import { confirmSandboxCheckout } from "./stripe-test-checkout";

const key = process.env.E2E_STRIPE_SECRET_KEY;
const database = new URL(process.env.PREPAID_TEST_DATABASE_URL ?? "file:///missing");
assert(key && stripeSecretMode(key) === "test", "Provide a server-side Stripe sandbox key (sk_test_ or an authorized rk_test_)");
assert(
  ["localhost", "127.0.0.1"].includes(database.hostname) && database.pathname.endsWith("_test"),
  "Use a disposable local *_test database",
);
assert(process.env.DEEPSEEK_API_KEY, "Provide a DeepSeek API key for one real assistant answer");
const stripe = new Stripe(key);
const monthlyPoints = 800n;
const monthlyCents = 2_000;
const annualCents = 20_000;
const cliEnv = { ...process.env, STRIPE_API_KEY: key };
const secretCommand = Bun.spawn(["stripe", "listen", "--print-secret"], {
  env: cliEnv,
  stdout: "pipe",
  stderr: "ignore",
});
const secret = (await new Response(secretCommand.stdout).text()).match(/whsec_[a-zA-Z0-9]+/)?.[0];
assert((await secretCommand.exited) === 0 && secret, "The Stripe CLI must be able to forward sandbox events");

async function eventually<T>(
  reason: string,
  check: () => Promise<T | false>,
  timeoutMs = 90_000,
): Promise<T> {
  const until = Date.now() + timeoutMs;
  do {
    const value = await check();
    if (value !== false) return value;
    await Bun.sleep(timeoutMs > 90_000 ? 2500 : 600);
  } while (Date.now() < until);
  throw new Error(reason);
}

// Short-cycle mode uses a genuine, short sandbox trial to exercise the Stripe scheduler on wall time.
const shortCycle = process.argv.includes("--short-cycle");
const now = new Date();
let first = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1) / 1000;
let renewal = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
await using cleanup = new AsyncDisposableStack();
const clock = shortCycle
  ? null
  : await stripe.testHelpers.testClocks.create({
      frozen_time: first,
      name: "Subscription monthly points test",
    });
if (clock)
  cleanup.defer(async () => {
    await stripe.testHelpers.testClocks.del(clock.id);
  });
const product = await stripe.products.create({ name: "Subscription renewal integration test" });
cleanup.defer(async () => {
  await stripe.products.update(product.id, { active: false });
});
const prices: Stripe.Price[] = [];
for (const interval of ["month", "year"] as const) {
  const price = await stripe.prices.create({
    product: product.id,
    recurring: { interval },
    currency: "usd",
    unit_amount: interval === "month" ? monthlyCents : annualCents,
  });
  prices.push(price);
  cleanup.defer(async () => {
    await stripe.prices.update(price.id, { active: false });
  });
}
const customer = await stripe.customers.create({ test_clock: clock?.id, email: "renewal@example.com" });
if (!clock)
  cleanup.defer(async () => {
    await stripe.customers.del(customer.id);
  });
const accepted: { type: string; id: string; payload: string; signature: string }[] = [];
let dispatch: (r: Request) => Promise<Response> = async () => new Response(null, { status: 503 });
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (r) => {
    const raw = await r.clone().text();
    const event = JSON.parse(raw);
    if (event.data?.object?.customer !== customer.id) return new Response(null, { status: 204 });
    const response = await dispatch(r);
    if (response.ok)
      accepted.push({
        type: event.type,
        id: event.data.object.id,
        payload: raw,
        signature: r.headers.get("stripe-signature")!,
      });
    return response;
  },
});
cleanup.defer(() => server.stop(true));
const base = server.url.origin;
const webhook = base + "/api/auth/stripe/webhook";
const model = "deepseek-flash";
Object.assign(process.env, {
  NODE_ENV: "test",
  APP_STORE_ENABLED: "false",
  DATABASE_URL: database.href,
  SKIP_ENV_VALIDATION: "",
  BETTER_AUTH_SECRET: "subscription-renewal-fixture-test-only-12345",
  BETTER_AUTH_URL: base,
  CORS_ORIGIN: base,
  STRIPE_SECRET_KEY: key,
  STRIPE_WEBHOOK_SECRET: secret,
  STRIPE_PRICE_PRO_MONTHLY: prices[0]!.id,
  STRIPE_PRICE_PRO_YEARLY: prices[1]!.id,
  SUBSCRIPTION_MONTHLY_POINTS: String(monthlyPoints),
  COPILOTKIT_TELEMETRY_DISABLED: "true",
  COPILOT_MODEL_PROVIDER: "deepseek",
  COPILOT_MODEL: model,
  PREPAID_TEXT_CATALOG: "",
});
const { pool, closeDb } = await import("../../packages/db/src/index");
cleanup.defer(closeDb);
const { auth } = await import("../../packages/auth/src/index");
dispatch = auth.handler;

const migrate = Bun.spawn(["bun", "--no-env-file", "packages/db/scripts/migrate-production.ts"], {
  env: { ...process.env, DATABASE_URL: database.href },
  stdout: "ignore",
  stderr: "inherit",
});
assert.equal(await migrate.exited, 0, "Apply the production schema migrations");
await import("../../apps/server/src/mastra/migrate");
const cli = Bun.spawn(
  [
    "stripe",
    "listen",
    "--events",
    "checkout.session.completed,customer.subscription.created,customer.subscription.updated,invoice.paid",
    "--forward-to",
    webhook,
  ],
  { env: cliEnv, stdout: "pipe", stderr: "pipe" },
);
cleanup.defer(async () => {
  cli.kill();
  await cli.exited;
});
const ready = Promise.withResolvers<void>();
// The CLI emits its signing secret in the startup line. Keep the transcript private.
async function drain(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let tail = "";
  for await (const chunk of stream) {
    tail = (tail + decoder.decode(chunk, { stream: true })).slice(-2048);
    if (tail.includes(secret!)) ready.resolve();
  }
}
void Promise.all([drain(cli.stdout), drain(cli.stderr)]);
await Promise.race([
  ready.promise,
  cli.exited.then(() => {
    throw new Error("Stripe CLI listener stopped");
  }),
  Bun.sleep(25_000).then(() => {
    throw new Error("Stripe CLI listener startup timed out");
  }),
]);
const email = "renewal-" + crypto.randomUUID() + "@example.com";
const password = crypto.randomUUID() + "a9!";
async function request(path: string, body: unknown, cookie?: string) {
  const response = await auth.handler(
    new Request(base + "/api/auth/" + path, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    }),
  );
  assert(
    response.ok,
    path + " returned " + response.status + (response.ok ? "" : " " + (await response.text()).slice(0, 240)),
  );
  return response;
}
await request("sign-up/email", { email, password, name: "Subscription renewal fixture" });
// Fixture setup binds an authenticated local owner to a Stripe Test Clock customer before starting hosted Checkout.
const user = (
  await pool.query(
    'UPDATE "user" SET email_verified=true, stripe_customer_id=$1 WHERE email=$2 RETURNING id',
    [customer.id, email],
  )
).rows[0].id as string;
const signIn = await request("sign-in/email", { email, password });
const cookie = signIn.headers
  .getSetCookie()
  .map((h) => h.split(";")[0])
  .join("; ");
assert(cookie);
const checkout = await (
  await request(
    "subscription/upgrade",
    { plan: "pro-monthly", successUrl: base, cancelUrl: base, disableRedirect: true },
    cookie,
  )
).json();
assert(checkout && typeof checkout === "object" && "url" in checkout && typeof checkout.url === "string");
const sessionId = checkout.url.match(/cs_test_[A-Za-z0-9]+/)?.[0];
assert(sessionId, "Expected a hosted sandbox Checkout session");
await confirmSandboxCheckout(key, sessionId, monthlyCents);
const checkoutSession = await stripe.checkout.sessions.retrieve(sessionId);
assert.equal(checkoutSession.payment_status, "paid");
assert.equal(checkoutSession.customer, customer.id);
assert(typeof checkoutSession.subscription === "string");
const subscriptionId = checkoutSession.subscription;
const firstInvoice = await stripe.invoices.retrieve(String(checkoutSession.invoice));
assert.equal(firstInvoice.billing_reason, "subscription_create");
const firstService = firstInvoice.lines.data[0]!.period;
first = firstService.start;
renewal = firstService.end;
const at = (s: number) => createPrepaidStore(pool, false, () => new Date(s * 1000));
const grantAtomic = String(monthlyPoints * POINT_SCALE);
await eventually(
  "First signed paid invoice did not fund the wallet",
  async () => (await at(first).summary(user)).subscriptionAvailableAtomic === grantAtomic,
);
assert.equal(
  (await at(renewal).summary(user)).subscriptionAvailableAtomic,
  "0",
  "First month's unused points expired",
);
console.log(
  "Hosted subscription Checkout paid and first month granted. The old balance expires at the renewal boundary.",
);
if (shortCycle) {
  const trialEnd = Math.floor(Date.now() / 1000) + 70;
  await stripe.subscriptions.update(subscriptionId, { trial_end: trialEnd, proration_behavior: "none" });
  console.log(
    "Stripe accepted a short trial; awaiting its automatically generated subscription_cycle invoice.",
  );
  const cycle = await eventually(
    "No automatic cycle invoice after the test trial",
    async () => {
      const list = await stripe.invoices.list({ subscription: subscriptionId });
      return list.data.find((i) => i.billing_reason === "subscription_cycle") || false;
    },
    8 * 60_000,
  );
  renewal = cycle.lines.data[0]!.period.start;
  // Stripe usually leaves new cycle invoices in draft for an hour. Finalize only this sandbox invoice.
  if (cycle.status === "draft") await stripe.invoices.finalizeInvoice(cycle.id, { auto_advance: true });
  const current = await stripe.invoices.retrieve(cycle.id);
  if (current.status === "open") await stripe.invoices.pay(current.id);
} else if (clock) {
  const advance = async (time: number) => {
    await stripe.testHelpers.testClocks.advance(clock.id, { frozen_time: time });
    await eventually(
      "Test Clock did not become ready",
      async () => (await stripe.testHelpers.testClocks.retrieve(clock.id)).status === "ready",
    );
  };
  await advance(renewal);
  await advance(renewal + 7200);
}
const invoices = await eventually("Stripe did not pay both invoices", async () => {
  const list = await stripe.invoices.list({ subscription: subscriptionId });
  return (
    list.data.filter((i) => i.status === "paid" && i.amount_paid === monthlyCents).length === 2 &&
    list.data.filter((i) => i.amount_paid === monthlyCents)
  );
});
const renewed = invoices.find((i) => i.billing_reason === "subscription_cycle");
assert(renewed && renewed.amount_paid === monthlyCents);
const paid = await eventually(
  "Missing verified renewal delivery",
  async () => accepted.find((e) => e.type === "invoice.paid" && e.id === renewed.id) || false,
);
assert.equal((await at(renewal).summary(user)).subscriptionAvailableAtomic, grantAtomic);
const again = await auth.handler(
  new Request(webhook, {
    method: "POST",
    body: paid.payload,
    headers: { "content-type": "application/json", "stripe-signature": paid.signature },
  }),
);
assert(again.ok, "Replaying the signed invoice should succeed");
const wallet = createPrepaidStore(pool, false);
assert.equal((await wallet.summary(user)).subscriptionAvailableAtomic, grantAtomic);

const { mastra } = await import("../../apps/server/src/mastra/index");
cleanup.defer(() => mastra.shutdown());
const { copilotRuntimeApp } = await import("../../apps/server/src/mastra/copilot-runtime");
const run = {
  threadId: crypto.randomUUID(),
  runId: crypto.randomUUID(),
  messages: [{ id: crypto.randomUUID(), role: "user", content: "Reply only OK. Do not use tools." }],
  state: {},
  context: [],
  tools: [],
  forwardedProps: {},
};
const answer = await copilotRuntimeApp.request(
  base + "/api/copilotkit/agent/" + ASSISTANT_AGENT_ID + "/run",
  {
    method: "POST",
    headers: { cookie, origin: base, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(run),
  },
);
assert.equal(answer.status, 200);
const events = await answer.text();
assert(
  events.includes("RUN_FINISHED") && !events.includes("RUN_ERROR"),
  "The signed-in assistant must finish",
);
const after = await wallet.summary(user);
assert.equal(after.runs.length, 1, "One provider call and one posted debit");
const debit = after.runs[0]!;
assert.equal(debit.quote.source, "subscription_assistant");
const tokens = debit.receipt?.billableTokens as {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
};
assert(tokens && tokens.input + tokens.cacheRead > 0 && tokens.output > 0);
const charge =
  BigInt(tokens.input * 100 + tokens.cacheRead * 10 + tokens.cacheWrite * 100 + tokens.output * 400) *
  (POINT_SCALE / 1_000_000n);
assert.equal(debit.chargedAtomic, String(charge));
assert.equal(after.subscriptionAvailableAtomic, String(BigInt(grantAtomic) - charge));
assert.equal(after.subscriptionGrants.length, 1);
console.log(
  JSON.stringify({
    invoices: invoices.map((i) => ({ id: i.id, reason: i.billing_reason, paidCents: i.amount_paid })),
    cycle: shortCycle ? "automatic after shortened trial" : "test clock monthly renewal",
    verifiedRenewalWebhook: true,
    paidReplayGrants: 1,
    model,
    tokens,
    debitAtomic: String(charge),
    closingAtomic: after.subscriptionAvailableAtomic,
    expires: after.subscriptionGrants[0]!.end,
  }),
);

// Switch the same sandbox subscription to the annual price. Its single paid invoice funds 12 distinct service months.
const item = (await stripe.subscriptions.retrieve(subscriptionId)).items.data[0]!;
const annual = await stripe.subscriptions.update(subscriptionId, {
  items: [{ id: item.id, price: prices[1]!.id }],
  billing_cycle_anchor: { type: "now" },
  proration_behavior: "none",
  payment_behavior: "error_if_incomplete",
});
const annualInvoice = await stripe.invoices.retrieve(String(annual.latest_invoice));
assert.equal(annualInvoice.amount_paid, annualCents);
assert.equal(annualInvoice.status, "paid");
const year = annualInvoice.lines.data[0]!.period;
await eventually(
  "Annual paid invoice was not applied",
  async () => (await at(year.start).summary(user)).subscriptionAvailableAtomic === grantAtomic,
);
let month = year.start;
const deadlines: string[] = [];
while (month < year.end) {
  const state = await at(month).summary(user);
  assert.equal(state.subscriptionGrants.length, 1);
  assert.equal(state.subscriptionAvailableAtomic, grantAtomic);
  const grant = state.subscriptionGrants[0]!;
  assert.equal(grant.plan, "pro-yearly");
  assert.equal(Date.parse(grant.start) / 1000, month);
  deadlines.push(grant.end);
  month = Date.parse(grant.end) / 1000;
  assert(deadlines.length <= 12 && month > Date.parse(grant.start) / 1000);
}
assert.equal(month, year.end);
assert.equal(deadlines.length, 12);
assert.equal((await at(year.end).summary(user)).subscriptionAvailableAtomic, "0");
console.log(
  JSON.stringify({
    annualInvoice: annualInvoice.id,
    paidCents: annualInvoice.amount_paid,
    monthlyPoints: String(monthlyPoints),
    separateServiceMonths: deadlines.length,
    end: deadlines.at(-1),
  }),
);
