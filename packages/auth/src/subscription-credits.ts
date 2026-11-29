import { billingIntervals, paidPlans, type BillingInterval } from "@northwind/billing";
import { POINT_SCALE, type PrepaidStore } from "@northwind/db/prepaid";
import type Stripe from "stripe";
import { subscriptionUnitAmount } from "./subscription-price";

type Plan = (typeof paidPlans)[BillingInterval]["id"];

type CreditDependencies = {
  stripe: Stripe;
  livemode: boolean;
  priceIds: Record<BillingInterval, string>;
  monthlyPoints: Record<Plan, string> | null;
  store: Pick<PrepaidStore, "grantSubscriptionPeriods" | "endSubscriptionGrants">;
  findOwner(customerId: string): Promise<string | null>;
};

function objectId(object: string | { id: string } | null | undefined) {
  return typeof object === "string" ? object : object?.id;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error("Stripe subscription credits: " + message);
}

function unixDate(seconds: number) {
  const date = new Date(seconds * 1_000);
  check(Number.isSafeInteger(seconds) && Number.isFinite(date.getTime()), "invalid service timestamp");
  return date;
}

// Calculate each boundary from the original anchor so Jan 31 -> Feb 28/29 -> Mar 31.
function monthAfter(start: Date, months: number) {
  const date = new Date(start);
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months + 1, 0);
  date.setUTCDate(Math.min(start.getUTCDate(), date.getUTCDate()));
  return date;
}

export function subscriptionCreditPeriods(
  interval: BillingInterval,
  service: { start: number; end: number },
  pointsAtomic: bigint,
) {
  const start = unixDate(service.start);
  const end = unixDate(service.end);
  const count = interval === "year" ? 12 : 1;
  // A Stripe monthly renewal can start Feb 28 and end Mar 31. Its invoice
  // boundaries take precedence over an anniversary reconstructed from Feb 28.
  const days = (end.getTime() - start.getTime()) / 86_400_000;
  check(days > 0 && days <= (count === 12 ? 366 : 31), "price interval and invoiced service period disagree");
  const periods = [];
  let from = start;
  for (let month = 1; month <= count; month++) {
    const next = month === count ? end : monthAfter(start, month);
    const until = next < end ? next : end;
    periods.push({ start: from, end: until, pointsAtomic });
    if (until.getTime() === end.getTime()) break;
    from = until;
  }
  return periods;
}

export function createSubscriptionCredits(deps: CreditDependencies) {
  const { stripe, store, livemode } = deps;
  check(deps.priceIds.month !== deps.priceIds.year, "monthly and annual price IDs must differ");
  const verifiedPrices = new Set<string>();

  async function verifyPrice(interval: BillingInterval) {
    const id = deps.priceIds[interval];
    if (verifiedPrices.has(id)) return;
    const price = await stripe.prices.retrieve(id);
    // Stripe price amounts and recurring intervals are immutable. Archived
    // prices still identify service that a delayed paid invoice already bought.
    check(price.id === id && price.livemode === livemode, "configured price identity or mode mismatch");
    subscriptionUnitAmount(price, interval);
    verifiedPrices.add(id);
  }

  async function owner(customerId: string, metadata?: Stripe.Metadata | null) {
    const id = await deps.findOwner(customerId);
    // Customer identity is committed before Better Auth creates Checkout. The
    // signed invoice snapshot can arrive before its local subscription projection.
    if (!id) return null;
    check((!metadata?.userId || metadata.userId === id) &&
      (!metadata?.referenceId || metadata.referenceId === id), "subscription owner does not match its customer");
    return id;
  }

  async function applyInvoice(invoice: Stripe.Invoice) {
    if (!deps.monthlyPoints) return;
    check(invoice.livemode === livemode, "invoice mode mismatch");
    const sub = invoice.parent?.subscription_details;
    const customerId = objectId(invoice.customer);
    const subscriptionId = objectId(sub?.subscription);
    if (!sub || !subscriptionId || !customerId || invoice.status !== "paid" || invoice.amount_remaining !== 0) return;
    const lines = invoice.lines.has_more
      ? stripe.invoices.listLineItems(invoice.id, { limit: 100 })
      : invoice.lines.data;
    let match: { line: Stripe.InvoiceLineItem; interval: BillingInterval } | undefined;
    for await (const line of lines) {
      const item = line.parent?.subscription_item_details;
      if (line.parent?.type !== "subscription_item_details" || !item || item.proration || line.amount <= 0) continue;
      const price = objectId(line.pricing?.price_details?.price);
      const interval = billingIntervals.find((candidate) => deps.priceIds[candidate] === price);
      if (!interval) continue;
      check(item.subscription === subscriptionId && line.livemode === livemode && line.currency === "usd",
        "invoice line does not match its subscription, currency or mode");
      check(!match, "multiple eligible subscription lines in one personal subscription invoice");
      match = { line, interval };
    }
    if (!match) return;
    const userId = await owner(customerId, sub.metadata);
    if (!userId) return;
    const { line, interval } = match;
    await verifyPrice(interval);
    const plan = paidPlans[interval].id;
    await store.grantSubscriptionPeriods({
      userId, customerId, subscriptionId, invoiceId: invoice.id, priceId: deps.priceIds[interval], plan,
      periods: subscriptionCreditPeriods(interval, line.period, BigInt(deps.monthlyPoints[plan]) * POINT_SCALE),
    });
  }

  async function end(subscription: Stripe.Subscription) {
    check(subscription.livemode === livemode, "subscription mode mismatch");
    if (subscription.ended_at == null) return;
    const customerId = objectId(subscription.customer);
    if (!customerId) return;
    // The ended subscription ID and customer are sufficient to truncate its
    // own rows, including when the old price was retired or metadata changed.
    const userId = await deps.findOwner(customerId);
    if (userId) await store.endSubscriptionGrants({
      userId, customerId, subscriptionId: subscription.id, endsAt: unixDate(subscription.ended_at),
    });
  }

  return {
    async onEvent(event: Stripe.Event) {
      if (event.type !== "invoice.paid" && event.type !== "customer.subscription.deleted") return;
      check(event.livemode === livemode, "event mode mismatch");
      if (event.type === "customer.subscription.deleted") {
        await end(event.data.object);
        return;
      }
      if (!deps.monthlyPoints) return;
      // The webhook destination may use an older API version. Retrieving the
      // invoice also lets a retry see its latest canonical payment state.
      await applyInvoice(await stripe.invoices.retrieve(event.data.object.id));
    },
    async reconcile(subscriptionId: string) {
      check(deps.monthlyPoints, "monthly points are not configured");
      const subscription = await stripe.subscriptions.retrieve(subscriptionId);
      check(subscription.livemode === livemode, "subscription mode mismatch");
      if (subscription.ended_at != null) {
        await end(subscription);
        return;
      }
      const customer = objectId(subscription.customer);
      if (!customer || !(await owner(customer, subscription.metadata))) return;
      // One annual invoice can cover the current month. Include older paid
      // invoices when the newest invoice contains only prorations or adjustments.
      const since = Math.floor(Date.now() / 1000) - 400 * 86_400;
      for await (const invoice of stripe.invoices.list({
        customer, subscription: subscriptionId, status: "paid", created: { gte: since }, limit: 100,
      })) {
        check(objectId(invoice.parent?.subscription_details?.subscription) === subscriptionId &&
          objectId(invoice.customer) === customer, "reconciliation returned unrelated invoice");
        await applyInvoice(invoice);
      }
    },
  };
}
