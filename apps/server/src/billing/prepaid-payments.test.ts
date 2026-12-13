import { describe, expect, test } from "bun:test";
import Stripe from "@northwind/auth/stripe-sdk";
import { POINT_SCALE, type PrepaidOrder, type PrepaidRefund, type PrepaidStore } from "@northwind/db/prepaid";
import { createPrepaidPaymentsApp, recoverPrepaidPayments } from "./prepaid-payments";

const secret = "whsec_local_fixture";
const origin = "https://web.example.test";
const orderId = "19e7e914-d82e-495d-ac47-06cf83627292";
const refundId = "51ee9241-0242-4f62-870f-e66dab69daa6";
const prefix = "/api/billing/prepaid";

function testPayments() {
  const order: PrepaidOrder = {
    id: orderId,
    checkoutExpired: false,
    userId: "alice",
    createdAt: new Date().toISOString(),
    currency: "usd",
    priceVersion: "pack",
    amountCents: 500,
    pointsAtomic: String(100n * POINT_SCALE),
    customerId: null,
    sessionId: "cs_test_1",
    paymentIntentId: null,
    paid: false,
    refundableCents: 0,
  };
  const refund: PrepaidRefund = {
    id: refundId,
    orderId,
    userId: "alice",
    amountCents: 200,
    paymentIntentId: "pi_1",
    createdAt: order.createdAt,
    stripeRefundId: null,
    state: "pending",
  };
  const receipt = {
    id: "cs_test_1",
    mode: "payment",
    status: "complete",
    payment_status: "unpaid",
    client_reference_id: orderId,
    metadata: { prepaidOrderId: orderId },
    livemode: false,
    currency: "usd",
    amount_total: 500,
    customer: null,
    payment_intent: "pi_1",
  };
  const remoteRefund = {
    id: "re_1",
    amount: 200,
    currency: "usd",
    status: "pending",
    payment_intent: "pi_1",
    metadata: { prepaidRefundId: refundId, prepaidOrderId: orderId },
  };
  let account = "alice";
  let createdOrders = 0;
  let refundPosts = 0;
  let grants = 0;
  let confirmations = 0;
  let refunds = [] as (typeof remoteRefund)[];
  let disputes: Record<string, unknown>[] = [];
  let failListing = false;
  let chargeDisputed: boolean | undefined;
  let knownDispute = false;
  let denyDisputeList = false;
  const adjustments: object[] = [];
  const store = {
    getOrder: async (owner: string, id: string) => (owner === order.userId && id === order.id ? order : null),
    getOrderByKey: async () => null,
    findOrder: async (id: string) => (id === orderId ? order : null),
    findOrderByIntent: async (id: string) => (order.paymentIntentId === id ? order : null),
    createOrder: async () => {
      createdOrders++;
      return order;
    },
    bindCheckout: async () => {},
    confirmPayment: async () => { confirmations++; },
    fulfill: async () => {
      if (!order.paid) grants++;
      order.paid = true;
      order.paymentIntentId = "pi_1";
    },
    getRefund: async () => refund,
    getRefundByStripeId: async (id: string) => (refund.stripeRefundId === id ? refund : null),
    hasKnownDispute: async () => knownDispute,
    reserveRefund: async () => refund,
    finishRefund: async (input: { stripeRefundId: string; state: PrepaidRefund["state"] }) => {
      refund.state = input.state;
      refund.stripeRefundId = input.stripeRefundId;
    },
    applyAdjustment: async (input: object) => {
      adjustments.push(input);
    },
    pendingRefunds: async () => (refund.state === "pending" ? [refund] : []),
    claimReconciliation: async () => [order],
  } as unknown as PrepaidStore;
  const stripe = new Stripe("sk_test_fixture", {
    httpClient: Stripe.createFetchHttpClient(async (url, init) => {
      const path = new URL(String(url)).pathname;
      const list = (data: unknown[]) => Response.json({ object: "list", url: path, data, has_more: false });
      if (path === "/v1/disputes")
        return denyDisputeList
          ? Response.json({ error: { message: "restricted key" } }, { status: 403 })
          : list(disputes);
      if (path === "/v1/refunds" && init?.method === "POST") {
        refundPosts++;
        expect(new Headers(init.headers).get("idempotency-key")).toBe("prepaid-refund-" + refund.id);
        refunds = [remoteRefund];
        return Response.json(remoteRefund);
      }
      if (path === "/v1/refunds")
        return failListing
          ? Response.json({ error: { message: "test fault" } }, { status: 403 })
          : list(refunds);
      if (path === "/v1/refunds/re_1") return Response.json(remoteRefund);
      if (path === "/v1/checkout/sessions/cs_test_1") return Response.json(receipt);
      if (path === "/v1/payment_intents/pi_1")
        return Response.json({
          id: "pi_1",
          livemode: false,
          currency: "usd",
          amount: 500,
          metadata: receipt.metadata,
          latest_charge: chargeDisputed === undefined ? null : { id: "ch_1", disputed: chargeDisputed },
        });
      throw Error("Unexpected Stripe request: " + path);
    }),
  });
  const app = createPrepaidPaymentsApp({
    stripe: () => stripe,
    store: () => store,
    getUser: async () => ({ id: account, customerId: null }),
    getConfig: () => ({ version: "pack", currency: "usd", packPoints: "100", packCents: 500, quotes: [] }),
    livemode: () => false,
    webhookSecret: () => secret,
    allowed: (request) => request.headers.get("origin") === origin,
    webOrigin: () => origin,
  });
  async function notify(type: string, object: object, changed: Record<string, unknown> = {}) {
    const body = JSON.stringify({
      id: "evt_fixture",
      object: "event",
      type,
      livemode: false,
      data: { object },
      ...changed,
    });
    const header = await stripe.webhooks.generateTestHeaderStringAsync({ payload: body, secret });
    return app.request(prefix + "/webhook", {
      method: "POST",
      headers: { "stripe-signature": header },
      body,
    });
  }
  const post = (route: string, input: object, requestOrigin = origin) =>
    app.request(prefix + "/" + route, {
      method: "POST",
      headers: { origin: requestOrigin, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  const recovery = () =>
    recoverPrepaidPayments({ stripe: () => stripe, store: () => store, livemode: () => false });
  return {
    app,
    order,
    refund,
    receipt,
    remoteRefund,
    post,
    notify,
    adjustments,
    restrictDisputes(disputed?: boolean, known = false) {
      chargeDisputed = disputed;
      knownDispute = known;
      denyDisputeList = true;
    },
    recovery,
    failListing: () => {
      failListing = true;
    },
    grants: () => grants,
    confirmations: () => confirmations,
    refundPosts: () => refundPosts,
    createdOrders: () => createdOrders,
    setAccount: (value: string) => {
      account = value;
    },
    setRefunds: (value: typeof refunds) => {
      refunds = value;
    },
    setDisputes: (value: typeof disputes) => {
      disputes = value;
    },
  };
}

describe("prepaid Stripe payment boundary", () => {
  test("remembers a verified payment before a failed adjustment read, without granting points", async () => {
    const f = testPayments();
    f.receipt.payment_status = "paid";
    f.failListing();
    expect((await f.notify("checkout.session.completed", f.receipt)).status).toBe(503);
    expect(f.confirmations()).toBe(1);
    expect(f.grants()).toBe(0);
  });

  test("an undisputed Charge proves a paid order on keys without dispute-list access", async () => {
    const f = testPayments();
    f.receipt.payment_status = "paid";
    f.restrictDisputes(false);
    expect((await f.notify("checkout.session.completed", f.receipt)).status).toBe(200);
    expect(f.grants()).toBe(1);
    for (const [flag, known] of [
      [true, false],
      [false, true],
      [undefined, false],
    ] as const) {
      const g = testPayments();
      g.receipt.payment_status = "paid";
      g.restrictDisputes(flag, known);
      expect((await g.notify("checkout.session.completed", g.receipt)).status).toBe(503);
      expect(g.grants()).toBe(0);
    }
  });

  test("a signed dispute holds the original lot even if the confirmation read is forbidden", async () => {
    const f = testPayments();
    f.order.paymentIntentId = "pi_1";
    f.restrictDisputes(false);
    expect(
      (
        await f.notify("charge.dispute.created", {
          id: "dp_2",
          object: "dispute",
          currency: "usd",
          payment_intent: "pi_1",
          livemode: false,
          status: "needs_response",
          amount: 100,
        })
      ).status,
    ).toBe(503);
    expect(f.adjustments).toContainEqual({
      orderId,
      paymentIntentId: "pi_1",
      externalId: "dp_2",
      kind: "dispute",
      amountCents: 100,
      state: "pending",
    });
  });

  test("an authoritative paid receipt grants once after an asynchronous payment, even when deliveries repeat", async () => {
    const f = testPayments();
    const untrusted = { ...f.receipt, payment_status: "paid" };
    expect((await f.notify("checkout.session.completed", untrusted)).status).toBe(200);
    expect(f.grants()).toBe(0);
    f.receipt.payment_status = "paid";
    expect((await f.notify("checkout.session.async_payment_succeeded", untrusted)).status).toBe(200);
    expect((await f.notify("checkout.session.completed", untrusted)).status).toBe(200);
    expect(f.grants()).toBe(1);
  });

  test("invalid signatures, wrong payment mode, mismatched money and mismatched customer cannot grant points", async () => {
    const f = testPayments();
    expect(
      (
        await f.app.request(prefix + "/webhook", {
          method: "POST",
          body: "{}",
          headers: { "stripe-signature": "bad" },
        })
      ).status,
    ).toBe(400);
    expect((await f.notify("checkout.session.completed", f.receipt, { livemode: true })).status).toBe(400);
    f.receipt.payment_status = "paid";
    f.receipt.amount_total = 499;
    expect((await f.notify("checkout.session.completed", f.receipt)).status).toBe(503);
    f.receipt.amount_total = 500;
    f.order.customerId = "cus_original";
    expect((await f.notify("checkout.session.completed", f.receipt)).status).toBe(503);
    expect(f.grants()).toBe(0);
  });

  test("Checkout requires current pack consent, refund operations require a same-origin authenticated owner", async () => {
    const f = testPayments();
    expect((await f.post("checkout", { requestId: crypto.randomUUID(), packVersion: "stale" })).status).toBe(
      409,
    );
    expect(f.createdOrders()).toBe(0);
    const request = { orderId, requestId: crypto.randomUUID(), amountCents: 200 };
    expect((await f.post("refund", request, "https://other.example")).status).toBe(403);
    f.setAccount("bob");
    expect((await f.post("refund", request)).status).toBe(404);
    expect(f.refundPosts()).toBe(0);
  });

  test("a refund posts once and a signed stale webhook resolves to Stripe's current result", async () => {
    const f = testPayments();
    f.order.paid = true;
    f.order.paymentIntentId = f.refund.paymentIntentId;
    const body = { orderId, requestId: crypto.randomUUID(), amountCents: 200 };
    expect(await (await f.post("refund", body)).json()).toMatchObject({ status: "pending" });
    expect(await (await f.post("refund", body)).json()).toMatchObject({ status: "pending" });
    f.remoteRefund.status = "succeeded";
    expect((await f.notify("refund.updated", { ...f.remoteRefund, status: "pending" })).status).toBe(200);
    expect(f.refund.state).toBe("succeeded");
    expect(f.refundPosts()).toBe(1);
  });

  test("a dashboard refund or dispute before Checkout fulfillment is attributed to its original order", async () => {
    const f = testPayments();
    f.setRefunds([
      { ...f.remoteRefund, metadata: {} as typeof f.remoteRefund.metadata, status: "succeeded" },
    ]);
    f.setDisputes([
      {
        id: "dp_1",
        amount: 100,
        status: "under_review",
        currency: "usd",
        livemode: false,
        payment_intent: "pi_1",
      },
    ]);
    expect((await f.notify("charge.refunded", { payment_intent: "pi_1" })).status).toBe(200);
    expect(f.adjustments).toEqual([
      {
        orderId,
        paymentIntentId: "pi_1",
        externalId: "dp_1",
        kind: "dispute",
        amountCents: 100,
        state: "pending",
      },
      {
        orderId,
        paymentIntentId: "pi_1",
        externalId: "re_1",
        kind: "refund",
        amountCents: 200,
        state: "succeeded",
      },
    ]);
    expect(f.order.paid).toBe(false);
  });

  test("a bound refund still resolves correctly after a dashboard edit removes its metadata", async () => {
    const f = testPayments();
    f.order.paid = true;
    f.order.paymentIntentId = f.refund.paymentIntentId;
    f.refund.stripeRefundId = f.remoteRefund.id;
    f.setRefunds([
      { ...f.remoteRefund, metadata: {} as typeof f.remoteRefund.metadata, status: "succeeded" },
    ]);
    expect((await f.notify("refund.updated", f.remoteRefund)).status).toBe(200);
    expect(f.refund.state).toBe("succeeded");
    expect(f.adjustments).toEqual([]);
  });

  test("background repair closes an abandoned refund after a complete remote read, with no new cash refund", async () => {
    const f = testPayments();
    f.order.paid = true;
    f.order.paymentIntentId = f.refund.paymentIntentId;
    f.receipt.payment_status = "paid";
    f.refund.createdAt = new Date(Date.now() - 73 * 3600_000).toISOString();
    await f.recovery();
    expect(f.refund.state).toBe("failed");
    expect(f.refundPosts()).toBe(0);
    f.setRefunds([{ ...f.remoteRefund, status: "succeeded" }]);
    await f.notify("refund.updated", f.remoteRefund);
    expect(f.adjustments).toContainEqual({
      orderId,
      paymentIntentId: "pi_1",
      externalId: "re_1",
      kind: "refund",
      amountCents: 200,
      state: "succeeded",
    });
  });

  test("a failed recovery read leaves an uncertain refund held", async () => {
    const f = testPayments();
    f.order.paid = true;
    f.order.paymentIntentId = f.refund.paymentIntentId;
    f.refund.createdAt = new Date(Date.now() - 73 * 3600_000).toISOString();
    f.failListing();
    const res = await f.post("refund", { orderId, requestId: crypto.randomUUID(), amountCents: 200 });
    expect(res.status).toBe(503);
    expect(f.refund.state).toBe("pending");
    expect(f.refundPosts()).toBe(0);
  });
});
