import { auth, stripeBilling } from "@northwind/auth";
import type Stripe from "@northwind/auth/stripe-sdk";
import { db, eq, pool } from "@northwind/db";
import {
  createPrepaidStore,
  POINT_SCALE,
  PrepaidError,
  type PrepaidOrder,
  type PrepaidRefund,
  type PrepaidStore,
} from "@northwind/db/prepaid";
import { user } from "@northwind/db/schema/auth";
import { env } from "@northwind/env/server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { captureRequestError, logError } from "../logging";
import { prepaidAccountMatches, getPrepaidConfig, prepaidMutationAllowed } from "./prepaid-config";

const prefix = "/api/billing/prepaid";
const orderMetadata = "prepaidOrderId";
const refundMetadata = "prepaidRefundId";
const stripeIdempotencyWindowMs = 23 * 60 * 60 * 1000;
const missingRefundGraceMs = 72 * 60 * 60 * 1000;
const checkoutBody = z.object({ requestId: z.uuid(), packVersion: z.string().min(1).max(128) }).strict();
const refundBody = z
  .object({ requestId: z.uuid(), orderId: z.uuid(), amountCents: z.int().positive().max(99_999_999) })
  .strict();
const reconcileBody = z.object({ orderId: z.uuid() }).strict();

interface PaymentDependencies {
  getUser(headers: Headers): Promise<{ id: string; customerId: string | null } | null>;
  stripe(): Stripe | null;
  livemode(): boolean | null;
  store(): PrepaidStore;
  webhookSecret(): string | undefined;
  getConfig: typeof getPrepaidConfig;
  webOrigin(): string;
  allowed(request: Request): boolean;
}

const defaults: PaymentDependencies = {
  async getUser(headers) {
    const session = await auth.api.getSession({ headers });
    if (!session || session.session.impersonatedBy) return null;
    const [account] = await db
      .select({ id: user.id, customerId: user.stripeCustomerId })
      .from(user)
      .where(eq(user.id, session.user.id));
    return account ?? null;
  },
  stripe: () => stripeBilling.client,
  livemode: () => stripeBilling.livemode,
  store: () => createPrepaidStore(pool, stripeBilling.livemode === true),
  webhookSecret: () => env.PREPAID_STRIPE_WEBHOOK_SECRET,
  getConfig: getPrepaidConfig,
  webOrigin: () => new URL(env.CORS_ORIGIN).origin,
  allowed: prepaidMutationAllowed,
};

function objectId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : (value?.id ?? null);
}

function refundState(refund: Stripe.Refund): PrepaidRefund["state"] {
  if (refund.status === "succeeded") return "succeeded";
  if (refund.status === "canceled" || refund.status === "failed") return "failed";
  return "pending";
}

function assertReceipt(ok: unknown): asserts ok {
  if (!ok) throw new Error("Stripe prepaid receipt conflicts with the local order");
}

function ordersFrom(store: PrepaidStore, stripe: Stripe, livemode: boolean) {
  async function checkRefund(order: PrepaidOrder, intent: string, refund: Stripe.Refund) {
    assertReceipt(refund.currency === order.currency && objectId(refund.payment_intent) === intent);
    const operation = refund.metadata?.[refundMetadata];
    let local = await store.getRefundByStripeId(refund.id);
    if (!local && operation && z.uuid().safeParse(operation).success) {
      local = await store.getRefund(order.userId, operation);
    }
    if (local) {
      assertReceipt(
        local.orderId === order.id &&
          local.paymentIntentId === intent &&
          local.amountCents === refund.amount &&
          (!local.stripeRefundId || local.stripeRefundId === refund.id),
      );
      // A verified late refund can arrive after an unsubmitted operation was closed.
      // Its original reservation has been released, so recover it against this lot.
      if (local.state !== "failed" || local.stripeRefundId) {
        await store.finishRefund({ id: local.id, stripeRefundId: refund.id, state: refundState(refund) });
        return;
      }
    }
    await store.applyAdjustment({
      orderId: order.id,
      paymentIntentId: intent,
      externalId: refund.id,
      kind: "refund",
      amountCents: refund.amount,
      state: refundState(refund),
    });
  }

  async function needsDisputeList(order: PrepaidOrder, intent: string, payment?: Stripe.PaymentIntent) {
    if (await store.hasKnownDispute(order.id)) return true;
    const canonical =
      payment ?? (await stripe.paymentIntents.retrieve(intent, { expand: ["latest_charge"] }));
    assertReceipt(canonical.id === intent && canonical.livemode === livemode);
    const charge = canonical.latest_charge;
    // A missing/unexpanded Charge provides no evidence to skip a canonical dispute read.
    return !charge || typeof charge === "string" || charge.disputed !== false;
  }

  async function adjustments(
    order: PrepaidOrder,
    intent: string,
    forceDisputes = false,
    payment?: Stripe.PaymentIntent,
  ) {
    // Establish a dispute hold before releasing a failed refund on the same payment.
    if (forceDisputes || (await needsDisputeList(order, intent, payment))) {
      for await (const dispute of stripe.disputes.list({ payment_intent: intent, limit: 100 })) {
        assertReceipt(
          objectId(dispute.payment_intent) === intent &&
            dispute.currency === order.currency &&
            dispute.livemode === livemode,
        );
        const restored = ["won", "warning_closed", "prevented"].includes(dispute.status);
        await store.applyAdjustment({
          orderId: order.id,
          paymentIntentId: intent,
          externalId: dispute.id,
          kind: "dispute",
          amountCents: dispute.amount,
          state: dispute.status === "lost" ? "succeeded" : restored ? "failed" : "pending",
        });
      }
    }
    for await (const refund of stripe.refunds.list({ payment_intent: intent, limit: 100 })) {
      await checkRefund(order, intent, refund);
    }
  }

  async function session(order: PrepaidOrder, receipt: Stripe.Checkout.Session, reconcile: boolean) {
    assertReceipt(
      receipt.mode === "payment" &&
        receipt.livemode === livemode &&
        receipt.client_reference_id === order.id &&
        (order.sessionId === receipt.id || receipt.metadata?.[orderMetadata] === order.id) &&
        receipt.amount_total === order.amountCents &&
        receipt.currency === order.currency &&
        (!order.sessionId || order.sessionId === receipt.id) &&
        (!order.customerId || objectId(receipt.customer) === order.customerId),
    );
    await store.bindCheckout(order.userId, order.id, receipt.id);
    if (receipt.payment_status === "paid") {
      const intent = objectId(receipt.payment_intent);
      assertReceipt(
        intent &&
          receipt.status === "complete" &&
          (!order.paymentIntentId || order.paymentIntentId === intent),
      );
      const payment = {
        id: order.id,
        sessionId: receipt.id,
        paymentIntentId: intent,
        amountCents: order.amountCents,
        currency: order.currency,
        customerId: objectId(receipt.customer),
      };
      // A verified payment survives a failed adjustment read. Granting remains a
      // separate, idempotent transaction after refund and dispute checks.
      if (!order.paid) await store.confirmPayment(payment);
      if (!order.paid || reconcile)
        await adjustments(
          order,
          intent,
          false,
          typeof receipt.payment_intent === "object" && receipt.payment_intent
            ? receipt.payment_intent
            : undefined,
        );
      await store.fulfill(payment);
      return { orderId: order.id, status: "paid" as const, url: null };
    }
    let expired = receipt.status === "expired";
    const intent = objectId(receipt.payment_intent);
    if (reconcile && receipt.status === "complete" && intent) {
      // Delayed methods can complete Checkout before funds arrive or permanently fail.
      const payment = await stripe.paymentIntents.retrieve(intent);
      expired = payment.status === "canceled" || payment.status === "requires_payment_method";
    }
    if (expired) await store.markCheckoutExpired(order.id);
    return {
      orderId: order.id,
      status: expired
        ? ("expired" as const)
        : receipt.status === "complete"
          ? ("pending" as const)
          : ("open" as const),
      url: receipt.status === "open" ? receipt.url : null,
    };
  }

  async function issueRefund(order: PrepaidOrder, local: PrepaidRefund) {
    if (local.state !== "pending") return local;
    if (local.stripeRefundId) {
      const remote = await stripe.refunds.retrieve(local.stripeRefundId);
      await checkRefund(order, local.paymentIntentId, remote);
    } else {
      // A successful remote write can precede a process crash. Recover by operation metadata even after Stripe forgets the idempotency key.
      for await (const existing of stripe.refunds.list({
        payment_intent: local.paymentIntentId,
        limit: 100,
      })) {
        if (existing.metadata?.[refundMetadata] !== local.id) continue;
        await checkRefund(order, local.paymentIntentId, existing);
        return { ...local, state: refundState(existing) };
      }
      const age = Date.now() - Date.parse(local.createdAt);
      if (age >= missingRefundGraceMs) {
        // Only after the complete remote list succeeded; network errors never release funds.
        await store.finishRefund({ id: local.id, stripeRefundId: null, state: "failed" });
        return { ...local, state: "failed" as const };
      }
      if (age >= stripeIdempotencyWindowMs) return local;
      let remote: Stripe.Refund;
      try {
        remote = await stripe.refunds.create(
          {
            payment_intent: local.paymentIntentId,
            amount: local.amountCents,
            metadata: { [refundMetadata]: local.id, [orderMetadata]: order.id },
          },
          { idempotencyKey: "prepaid-refund-" + local.id },
        );
      } catch (error) {
        if (!(
          error &&
          typeof error === "object" &&
          "code" in error &&
          [
            "charge_already_refunded",
            "charge_disputed",
            "amount_too_large",
            "charge_for_pending_refund_disputed",
          ].includes(String(error.code))
        ))
          throw error;
        await adjustments(order, local.paymentIntentId);
        await store.finishRefund({ id: local.id, stripeRefundId: null, state: "failed" });
        return { ...local, state: "failed" as const };
      }
      await checkRefund(order, local.paymentIntentId, remote);
    }
    const result = await store.getRefund(order.userId, local.id);
    assertReceipt(result);
    return result;
  }

  async function webhook(event: Stripe.Event) {
    if (event.livemode !== livemode) throw new PrepaidError("invalid");
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.expired":
      case "checkout.session.async_payment_failed":
      case "checkout.session.async_payment_succeeded": {
        const id = event.data.object.client_reference_id ?? event.data.object.metadata?.[orderMetadata];
        if (!id || !z.uuid().safeParse(id).success) break;
        const order = await store.findOrder(id);
        if (order) {
          const receipt = await stripe.checkout.sessions.retrieve(event.data.object.id, {
            expand: ["payment_intent.latest_charge"],
          });
          await session(order, receipt, event.type === "checkout.session.async_payment_failed");
        }
        break;
      }
      case "refund.created":
      case "refund.failed":
      case "refund.updated":
      case "charge.refunded":
      case "charge.dispute.created":
      case "charge.dispute.updated":
      case "charge.dispute.closed":
      case "charge.dispute.funds_withdrawn":
      case "charge.dispute.funds_reinstated": {
        const intent = objectId(event.data.object.payment_intent);
        if (!intent) break;
        let order = await store.findOrderByIntent(intent);
        if (!order) {
          // Charge/refund notifications can arrive before the Checkout completion.
          const payment = await stripe.paymentIntents.retrieve(intent);
          const id = payment.metadata?.[orderMetadata];
          if (!id || !z.uuid().safeParse(id).success) break;
          order = await store.findOrder(id);
          if (!order) break;
          assertReceipt(
            payment.livemode === livemode &&
              payment.currency === order.currency &&
              payment.amount === order.amountCents &&
              (!order.customerId || objectId(payment.customer) === order.customerId),
          );
        }
        const observed = event.data.object;
        if (observed.object === "dispute") {
          assertReceipt(observed.livemode === livemode && observed.currency === order.currency);
          // Isolate the lot from a verified Stripe notification even if canonical lookup is temporarily unavailable.
          await store.applyAdjustment({
            orderId: order.id,
            paymentIntentId: intent,
            externalId: observed.id,
            kind: "dispute",
            amountCents: observed.amount,
            state: "pending",
          });
        }
        await adjustments(order, intent, event.type.startsWith("charge.dispute."));
        break;
      }
    }
  }
  async function reconcile(order: PrepaidOrder) {
    let sessionId = order.sessionId;
    if (!sessionId && order.paymentIntentId) {
      const sessions = await stripe.checkout.sessions.list({
        payment_intent: order.paymentIntentId,
        limit: 2,
      });
      sessionId = sessions.data.find((candidate) => candidate.client_reference_id === order.id)?.id ?? null;
    }
    if (!sessionId) return { orderId: order.id, status: "pending" as const, url: null };
    const result = await session(
      order,
      await stripe.checkout.sessions.retrieve(sessionId, { expand: ["payment_intent.latest_charge"] }),
      true,
    );
    for (const pending of await store.pendingRefunds(order.userId, order.id))
      await issueRefund(order, pending);
    return result;
  }
  return { session, issueRefund, webhook, reconcile };
}

export function createPrepaidPaymentsApp(overrides: Partial<PaymentDependencies> = {}) {
  const deps = { ...defaults, ...overrides };
  const app = new Hono();
  app.use(prefix + "/*", bodyLimit({ maxSize: 512 * 1024 }));
  // Hono's error handler applies to the mounted child routes.
  app.onError((error, c) => {
    if (error instanceof PrepaidError) {
      const status = error.code === "not_found" ? 404 : error.code === "invalid" ? 400 : 409;
      return c.json({ error: error.code }, status);
    }
    captureRequestError(error, { operation: "prepaid_payment" });
    return c.json({ error: "payments_unavailable" }, 503);
  });

  for (const path of ["/checkout", "/refund", "/reconcile"] as const) {
    app.post(prefix + path, async (c) => {
      c.header("Cache-Control", "private, no-store");
      if (!deps.allowed(c.req.raw)) return c.json({ error: "origin_or_content_type" }, 403);
      const account = await deps.getUser(c.req.raw.headers);
      if (!account) return c.json({ error: "unauthorized" }, 401);
      if (!prepaidAccountMatches(c.req.raw, account.id)) return c.json({ error: "account_changed_reload" }, 409);
      const stripe = deps.stripe();
      const livemode = deps.livemode();
      if (!stripe || livemode === null) return c.json({ error: "payments_unavailable" }, 503);
      const body: unknown = await c.req.json().catch(() => null);
      const store = deps.store();
      const billing = ordersFrom(store, stripe, livemode);
      if (path === "/checkout") {
        const request = checkoutBody.safeParse(body);
        if (!request.success) return c.json({ error: "invalid_request" }, 400);
        const { requestId, packVersion } = request.data;
        let order = await store.getOrderByKey(account.id, requestId);
        if (order && order.priceVersion !== packVersion) return c.json({ error: "conflict" }, 409);
        if (order?.sessionId)
          return c.json(
            await billing.session(order, await stripe.checkout.sessions.retrieve(order.sessionId), false),
          );
        const config = deps.getConfig();
        if (!config || !deps.webhookSecret()) return c.json({ error: "sales_disabled" }, 503);
        if (!order) {
          if (packVersion !== config.version) return c.json({ error: "stale_pack" }, 409);
          order = await store.createOrder({
            userId: account.id,
            key: requestId,
            currency: config.currency,
            priceVersion: packVersion,
            amountCents: config.packCents,
            pointsAtomic: BigInt(config.packPoints) * POINT_SCALE,
            customerId: account.customerId,
          });
        }
        const createdAt = Date.parse(order.createdAt);
        if (Date.now() - createdAt >= stripeIdempotencyWindowMs)
          return c.json({ orderId: order.id, status: "expired", url: null });
        const back = new URL("/account/billing", deps.webOrigin());
        back.searchParams.set("prepaidOrder", order.id);
        const metadata = { [orderMetadata]: order.id };
        const remote = await stripe.checkout.sessions.create(
          {
            mode: "payment",
            client_reference_id: order.id,
            metadata,
            payment_intent_data: { metadata },
            adaptive_pricing: { enabled: false },
            ...(order.customerId ? { customer: order.customerId } : {}),
            line_items: [
              {
                quantity: 1,
                price_data: {
                  currency: order.currency,
                  unit_amount: order.amountCents,
                  product_data: {
                    name: (BigInt(order.pointsAtomic) / POINT_SCALE).toString() + " text credits",
                  },
                },
              },
            ],
            success_url: back.href,
            cancel_url: back.href,
          },
          { idempotencyKey: "prepaid-checkout-" + order.id },
        );
        return c.json(await billing.session(order, remote, false));
      }
      if (path === "/refund") {
        const request = refundBody.safeParse(body);
        if (!request.success) return c.json({ error: "invalid_request" }, 400);
        const { orderId, requestId, amountCents } = request.data;
        const order = await store.getOrder(account.id, orderId);
        if (!order) return c.json({ error: "not_found" }, 404);
        const local = await store.reserveRefund({ userId: account.id, orderId, amountCents, key: requestId });
        const refund = await billing.issueRefund(order, local);
        return c.json({ refundId: refund.id, status: refund.state });
      }
      const request = reconcileBody.safeParse(body);
      if (!request.success) return c.json({ error: "invalid_request" }, 400);
      const order = await store.getOrder(account.id, request.data.orderId);
      if (!order) return c.json({ error: "not_found" }, 404);
      return c.json(await billing.reconcile(order));
    });
  }

  app.post(prefix + "/webhook", async (c) => {
    const stripe = deps.stripe();
    const secret = deps.webhookSecret();
    const livemode = deps.livemode();
    if (!stripe || !secret || livemode === null) return c.json({ error: "payments_unavailable" }, 503);
    const signature = c.req.header("stripe-signature");
    if (!signature) return c.json({ error: "signature" }, 400);
    let event: Stripe.Event;
    try {
      event = await stripe.webhooks.constructEventAsync(await c.req.text(), signature, secret);
    } catch {
      return c.json({ error: "signature" }, 400);
    }
    await ordersFrom(deps.store(), stripe, livemode).webhook(event);
    if (stripe === stripeBilling.client) {
      void stripeBilling.reporting?.onEvent(event).catch(() => console.error("stripe.pack_reporting_observation_failed"));
    }
    return c.json({ received: true });
  });
  return app;
}

export const prepaidPaymentsApp = createPrepaidPaymentsApp();

/** Claiming schedules the next check in PostgreSQL before any external call. */
export async function recoverPrepaidPayments(overrides: Partial<PaymentDependencies> = {}, limit = 10) {
  const deps = { ...defaults, ...overrides };
  const stripe = deps.stripe();
  const livemode = deps.livemode();
  if (!stripe || livemode === null) return;
  const store = deps.store();
  const billing = ordersFrom(store, stripe, livemode);
  for (const order of await store.claimReconciliation(limit)) {
    try {
      await billing.reconcile(order);
    } catch (error) {
      logError("prepaid_payment_recovery", error, { orderId: order.id });
    }
  }
}
