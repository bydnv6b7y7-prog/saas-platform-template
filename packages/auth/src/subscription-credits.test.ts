import { describe, expect, test } from "bun:test";
import { POINT_SCALE, type PaidSubscriptionPeriods } from "@northwind/db/prepaid";
import Stripe from "stripe";
import { createSubscriptionCredits, subscriptionCreditPeriods } from "./subscription-credits";

const ts = (iso: string) => Date.parse(iso) / 1_000;
const customer = "cus_owner";
const sub = "sub_owner";
const referenceId = "local-user";

function fixture() {
  const line = {
    id: "il_line", object: "line_item", livemode: false, amount: 12000, currency: "usd", quantity: 1,
    period: { start: ts("2028-01-31T12:15:00Z"), end: ts("2029-01-31T12:15:00Z") },
    pricing: { price_details: { price: "price_year" } },
    parent: { type: "subscription_item_details", subscription_item_details: { subscription: sub, proration: false } },
  };
  const invoice = {
    id: "in_first", livemode: false, customer, status: "paid", amount_remaining: 0,
    lines: { has_more: false, data: [line] },
    parent: { subscription_details: { subscription: sub, metadata: { referenceId, userId: referenceId } } },
  };
  const subscription = { id: sub, customer, livemode: false, ended_at: null as number | null, metadata: {} };
  const price = {
    id: "price_year", livemode: false, currency: "usd", type: "recurring", unit_amount: 12_000,
    recurring: { interval: "year", interval_count: 1, usage_type: "licensed" },
  };
  const calls: string[] = [];
  const fetchStripe = async (url: Parameters<typeof fetch>[0]) => {
    const path = new URL(url.toString()).pathname;
    calls.push(path);
    if (path === "/v1/invoices/in_first") return Response.json(invoice);
    if (path === "/v1/invoices/in_first/lines") return Response.json({ object: "list", has_more: false, data: [line] });
    if (path === "/v1/subscriptions/" + sub) return Response.json(subscription);
    if (path === "/v1/prices/price_year") return Response.json(price);
    if (path === "/v1/invoices") return Response.json({ object: "list", has_more: false, data: [invoice] });
    throw new Error("Unexpected Stripe route");
  };
  const stripe = new Stripe("sk_test_fixture", {
    httpClient: Stripe.createFetchHttpClient(Object.assign(fetchStripe, { preconnect: fetch.preconnect })),
  });
  const grants: PaidSubscriptionPeriods[] = [];
  const ends: Date[] = [];
  const service = createSubscriptionCredits({
    stripe, livemode: false, priceIds: { month: "price_month", year: "price_year" },
    monthlyPoints: { "pro-monthly": "100", "pro-yearly": "250" },
    findOwner: async (id) => id === customer ? referenceId : null,
    store: {
      async grantSubscriptionPeriods(input) { grants.push(input); },
      async endSubscriptionGrants(input) { ends.push(input.endsAt); },
    },
  });
  function event(type = "invoice.paid", object: unknown = { id: invoice.id }, livemode = false) {
    return service.onEvent({ type, livemode, data: { object } } as Stripe.Event);
  }
  return { line, invoice, subscription, price, calls, grants, ends, service, event };
}

describe("subscription monthly credits", () => {
  test("pays the local customer by the approved annual price and pins all twelve windows", async () => {
    const f = fixture();
    await f.event();
    expect(f.grants[0]).toMatchObject({
      userId: referenceId, customerId: customer, invoiceId: f.invoice.id,
      plan: "pro-yearly", priceId: "price_year", subscriptionId: sub,
    });
    const months = f.grants[0]!.periods;
    expect(months).toHaveLength(12);
    expect(months[0]).toEqual({
      start: new Date("2028-01-31T12:15Z"), end: new Date("2028-02-29T12:15Z"), pointsAtomic: 250n * POINT_SCALE,
    });
    expect(months[1]!.end).toEqual(new Date("2028-03-31T12:15Z"));
    expect(months[11]!.end).toEqual(new Date("2029-01-31T12:15Z"));
    for (let i = 1; i < months.length; i++) expect(months[i - 1]!.end).toEqual(months[i]!.start);
  });

  test("monthly renewals use the exact line period across calendar clamping", () => {
    const start = ts("2027-02-28T03:00Z");
    const end = ts("2027-03-31T03:00Z");
    expect(subscriptionCreditPeriods("month", { start, end }, 1n)).toEqual([
      { start: new Date(start * 1000), end: new Date(end * 1000), pointsAtomic: 1n },
    ]);
    expect(() => subscriptionCreditPeriods("month", { start: end, end: start }, 1n)).toThrow();
    expect(() => subscriptionCreditPeriods("month", { start, end: end + 86400 }, 1n)).toThrow();
  });

  test("reads additional pages when the invoice embeds a partial line list", async () => {
    const f = fixture();
    f.invoice.lines = { has_more: true, data: [] };
    await f.event();
    expect(f.calls).toContain("/v1/invoices/in_first/lines");
    expect(f.grants.length).toBe(1);
  });

  test("a failed, open, trial, unrelated-price or prorated invoice never funds a month", async () => {
    const f = fixture();
    await f.event("invoice.payment_failed");
    expect(f.calls).toEqual([]);
    f.invoice.status = "open";
    await f.event();
    f.invoice.status = "paid";
    f.line.amount = 0;
    await f.event();
    f.line.amount = 100;
    f.line.pricing.price_details.price = "price_elsewhere";
    await f.event();
    f.line.pricing.price_details.price = "price_year";
    f.line.parent.subscription_item_details.proration = true;
    await f.event();
    expect(f.grants).toEqual([]);
  });

  test("rejects conflicting owner, subscription, mode, and ambiguous eligible lines", async () => {
    const f = fixture();
    await expect(f.event("invoice.paid", {}, true)).rejects.toThrow("mode mismatch");
    f.invoice.parent.subscription_details.metadata.referenceId = "someone-else";
    await expect(f.event()).rejects.toThrow("owner");
    f.invoice.parent.subscription_details.metadata.referenceId = referenceId;
    f.line.parent.subscription_item_details.subscription = "sub_other";
    await expect(f.event()).rejects.toThrow("invoice line");
    f.line.parent.subscription_item_details.subscription = sub;
    f.invoice.lines.data.push({ ...f.line, id: "il_extra" });
    await expect(f.event()).rejects.toThrow("multiple eligible");
    expect(f.grants).toEqual([]);
  });

  test("a configured annual ID pointing at a real monthly Stripe price cannot grant annual-tier points", async () => {
    const f = fixture();
    f.price.recurring.interval = "month";
    await expect(f.event()).rejects.toThrow("mismatched recurring interval");
    expect(f.grants).toEqual([]);
    f.price.recurring.interval = "year";
    await f.event();
    await f.event();
    expect(f.calls.filter((path) => path === "/v1/prices/price_year")).toHaveLength(2);
  });

  test("an arrears-billed metered price cannot issue prepaid subscription credits", async () => {
    const f = fixture();
    f.price.recurring.usage_type = "metered";
    await expect(f.event()).rejects.toThrow("licensed");
    expect(f.grants).toEqual([]);
  });

  test("uses the authenticated customer even when a delayed event carries stale object data", async () => {
    const f = fixture();
    f.invoice.customer = "cus_elsewhere";
    await f.event("invoice.paid", { id: f.invoice.id, customer });
    expect(f.grants).toEqual([]);
  });

  test("portal end-of-period scheduling preserves service until actual termination", async () => {
    const f = fixture();
    await f.event("customer.subscription.updated", { ...f.subscription, cancel_at_period_end: true });
    expect(f.ends).toEqual([]);
    f.subscription.ended_at = ts("2028-04-12T15:00Z");
    await f.event("customer.subscription.deleted", f.subscription);
    expect(f.ends).toEqual([new Date("2028-04-12T15:00Z")]);
  });

  test("reconciliation reuses the paid invoice identity and records missed termination", async () => {
    const f = fixture();
    await f.event();
    await f.service.reconcile(sub);
    expect(f.grants[0]).toEqual(f.grants[1]);
    f.subscription.ended_at = ts("2028-04-12T15:00Z");
    await f.service.reconcile(sub);
    expect(f.ends).toEqual([new Date("2028-04-12T15:00Z")]);
    expect(f.grants).toHaveLength(2);
  });
});
