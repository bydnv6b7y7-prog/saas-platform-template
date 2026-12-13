import { paidPlans, type BillingInterval } from "@northwind/billing";
import { and, eq, isNotNull, inArray } from "@northwind/db";
import { reportEntry } from "@northwind/db/schema/admin-reporting";
import { user } from "@northwind/db/schema/auth";
import { prepaidOrder } from "@northwind/db/schema/prepaid";
import { reportDay, reportRange, salesInput, SALES_ZONE } from "@northwind/env/admin-reporting";
import type Stripe from "stripe";
import { digest, majorAmount, movementEvidence, publishBatch, savePayment, type Entry, type ReportDb } from "./ledger";

const zeroDecimal = new Set("BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF UGX VND VUV XAF XOF XPF".split(" "));
const threeDecimal = new Set(["BHD", "JOD", "KWD", "OMR", "TND"]);
const id = (item: string | { id: string } | null | undefined) => typeof item === "string" ? item : item?.id;
const date = (seconds: number) => new Date(seconds * 1000);

type Classification = {
  channel: "subscription" | "pack" | "unknown";
  product: string;
  userId: string | null;
  purchase: "initial" | "renewal" | "unknown";
};
const unclassified: Classification = { channel: "unknown", product: "unknown", userId: null, purchase: "unknown" };

export function stripeAmount(charge: Stripe.Charge, refund?: Stripe.Refund) {
  const presentment = (refund ?? charge).presentment_details;
  // Stripe describes the charge's presentment amount as the intended amount.
  if (!refund && presentment && charge.amount !== charge.amount_captured) return null;
  if (refund && charge.presentment_details && !presentment) return null;
  const currency = (presentment?.presentment_currency ?? refund?.currency ?? charge.currency).toUpperCase();
  const value = presentment?.presentment_amount ?? refund?.amount ?? charge.amount_captured;
  if (!/^[A-Z]{3}$/.test(currency) || !Number.isSafeInteger(value) || value <= 0) return null;
  // Stripe's API still sends ISK and UGX with two digits and a zero fractional part.
  const scale = currency === "UGX" ? 2 : zeroDecimal.has(currency) ? 0 : threeDecimal.has(currency) ? 3 : 2;
  return { currency, amount: majorAmount(value, scale) };
}

function movementAt(movement: string | Stripe.BalanceTransaction | null | undefined) {
  return movement && typeof movement === "object" ? date(movement.created) : null;
}

/** All verified delivery paths reuse the charge/refund ID and original time. No catalog amounts. */
export function stripeEntries(
  account: string, charge: Stripe.Charge, classification: Classification, refunds: readonly Stripe.Refund[],
  effectiveRefunds: ReadonlySet<string> = new Set(),
): Entry[] {
  if (!charge.livemode || charge.status !== "succeeded" || !charge.captured || charge.amount_captured <= 0) return [];
  const { channel, userId, product, purchase } = classification;
  const capturedAt = movementAt(charge.balance_transaction);
  const paid = capturedAt ?? date(charge.created);
  const base = { source: "stripe" as const, scope: account, live: true, product, channel, userId };
  const money = stripeAmount(charge);
  const reason = !capturedAt ? "missing_capture_time" : !money ? "missing_presentment"
    : channel === "unknown" ? "unclassified" : null;
  const entries: Entry[] = [{
    ...base, ...money, reference: charge.id, original: id(charge.payment_intent) ?? null,
    occurredAt: paid, day: reportDay(paid, SALES_ZONE), kind: reason ? "gap" : "sale", reason: reason ?? purchase,
  }];
  for (const refund of refunds) {
    if (id(refund.charge) !== charge.id || refund.currency !== charge.currency) {
      throw new Error("Refund does not match this charge");
    }
    const effectiveAt = movementAt(refund.balance_transaction);
    const reversedAt = movementAt(refund.failure_balance_transaction);
    // A debit on the merchant balance is not evidence of a customer refund.
    // Only reverse a refund we previously observed as successful.
    const reverse = refund.status === "failed" && effectiveRefunds.has(refund.id);
    if (refund.status !== "succeeded" && !reverse) continue;
    const value = stripeAmount(charge, refund);
    const missing = !value || !money || value.currency !== money.currency || !effectiveAt || !!reason;
    const occurredAt = effectiveAt ?? date(refund.created);
    const adjustment = {
      ...base, ...value, original: charge.id, reason: missing ? "unverified_refund" : null,
      occurredAt, day: reportDay(occurredAt, SALES_ZONE),
    };
    if (reverse) {
      const at = reversedAt ?? occurredAt;
      entries.push({ ...adjustment, kind: missing || !reversedAt ? "gap" : "reversal", reference: `${refund.id}/reversal`,
        reason: !reversedAt ? "missing_reversal_time" : adjustment.reason, occurredAt: at, day: reportDay(at, SALES_ZONE) });
    } else {
      entries.push({ ...adjustment, reference: refund.id, kind: missing ? "gap" : "refund" });
    }
  }
  return entries;
}

export function createStripeReporting(
  database: ReportDb, stripe: Stripe, priceIds: Record<BillingInterval, string>, expectedAccount?: string,
) {
  let identity: Promise<string> | undefined;
  function account() {
    identity ??= stripe.accounts.retrieve(null, {}, { timeout: 4000, maxNetworkRetries: 0 }).then((info) => {
      if (!info.id || (expectedAccount && info.id !== expectedAccount)) throw new Error("Unexpected reporting account");
      return info.id;
    }).catch((error) => { identity = undefined; throw error; });
    return identity;
  }

  async function classify(charge: Stripe.Charge): Promise<Classification> {
    const intent = id(charge.payment_intent);
    const customer = id(charge.customer) ?? null;
    if (!intent) return unclassified;
    const capturedAt = movementAt(charge.balance_transaction);
    const [order] = await database.select({
      amount: prepaidOrder.amount, currency: prepaidOrder.currency, userId: user.id, customer: prepaidOrder.customer,
      orderedAt: prepaidOrder.createdAt, registeredAt: user.createdAt,
    }).from(prepaidOrder).leftJoin(user, eq(prepaidOrder.userId, user.id)).where(and(
      eq(prepaidOrder.intent, intent), eq(prepaidOrder.live, true), isNotNull(prepaidOrder.confirmedAt),
    ));
    // A one-time Checkout can have no Stripe Customer. A confirmed local intent
    // uniquely identifies the pack. Never reclassify conflicting evidence as an invoice.
    if (order) {
      if (order.amount !== charge.amount_captured || order.currency !== charge.currency || order.customer !== customer) {
        return unclassified;
      }
      const proven = capturedAt && order.orderedAt <= capturedAt && order.registeredAt && order.registeredAt <= order.orderedAt;
      return { channel: "pack", product: "points", userId: proven ? order.userId : null, purchase: "initial" };
    }
    if (!customer) return unclassified;
    const linked = await stripe.invoicePayments.list({
      payment: { type: "payment_intent", payment_intent: intent }, status: "paid", limit: 2,
    });
    const link = linked.data[0];
    if (linked.has_more || linked.data.length !== 1 || !link?.livemode || link.currency !== charge.currency
      || link.amount_paid !== charge.amount_captured || id(link.payment.payment_intent) !== intent) return unclassified;
    const invoice = await stripe.invoices.retrieve(id(link.invoice)!);
    const parent = invoice.parent?.subscription_details;
    if (!invoice.livemode || id(invoice.customer) !== customer || !parent) return unclassified;
    const products = new Set<BillingInterval>();
    const lines = invoice.lines.has_more ? stripe.invoices.listLineItems(invoice.id, { limit: 100 }) : invoice.lines.data;
    for await (const line of lines) {
      if (line.amount <= 0) continue;
      const price = id(line.pricing?.price_details?.price);
      const interval = price === priceIds.month ? "month" : price === priceIds.year ? "year" : null;
      if (!interval || line.parent?.subscription_item_details?.subscription !== id(parent.subscription)) return unclassified;
      products.add(interval);
    }
    const [interval] = products;
    if (!interval || products.size !== 1) return unclassified;
    // A customer may have been reused. Require the immutable subscription
    // snapshot on the invoice, never a later customer association alone.
    const evidence = [parent.metadata?.referenceId, parent.metadata?.userId].filter((v) => v != null);
    const [owner] = await database.select({ id: user.id, createdAt: user.createdAt })
      .from(user).where(eq(user.stripeCustomerId, customer));
    const matched = owner && capturedAt && owner.createdAt <= capturedAt &&
      evidence.length > 0 && evidence.every((value) => value === owner.id);
    return { channel: "subscription", product: paidPlans[interval].id, userId: matched ? owner.id : null,
      purchase: invoice.billing_reason === "subscription_cycle" ? "renewal" : invoice.billing_reason === "subscription_create" ? "initial" : "unknown" };
  }

  async function recordCharge(chargeId: string, online: boolean) {
    const scope = await account();
    const charge = await stripe.charges.retrieve(chargeId, { expand: ["balance_transaction"] });
    if (!charge.livemode || charge.id !== chargeId || charge.status !== "succeeded" || !charge.captured) return [];
    const classification = await classify(charge);
    const refunds: Stripe.Refund[] = [];
    for await (const refund of stripe.refunds.list({
      charge: charge.id, limit: 100, expand: ["data.balance_transaction", "data.failure_balance_transaction"],
    })) refunds.push(refund);
    const failed = refunds.filter((item) => item.status === "failed").map((item) => item.id);
    const prior = failed.length ? await database.select().from(reportEntry)
      .where(and(eq(reportEntry.live, true), eq(reportEntry.source, "stripe"), eq(reportEntry.scope, scope),
        eq(reportEntry.kind, "refund"), eq(reportEntry.original, charge.id), inArray(reportEntry.reference, failed))) : [];
    const entries = stripeEntries(scope, charge, classification, refunds, new Set(prior.map((item) => item.reference)));
    if (charge.disputed) {
      for await (const dispute of stripe.disputes.list({ charge: chargeId, limit: 100 })) {
        if (dispute.status !== "lost" || !dispute.livemode || id(dispute.charge) !== chargeId) continue;
        const debit = dispute.balance_transactions.find((row) => row.amount < 0);
        const at = date(debit?.created ?? dispute.created);
        const ambiguous = !debit || !!charge.presentment_details || charge.amount_refunded > 0 || classification.channel === "unknown";
        entries.push({
          scope, source: "stripe", live: true, reference: dispute.id, original: chargeId,
          channel: classification.channel, product: classification.product, kind: ambiguous ? "gap" : "dispute",
          amount: stripeAmount({ ...charge, amount_captured: dispute.amount, currency: dispute.currency })?.amount,
          currency: dispute.currency.toUpperCase(), day: reportDay(at, SALES_ZONE), occurredAt: at, reason: ambiguous ? "review_dispute" : "lost",
        });
      }
    }
    for (const entry of entries) await savePayment(database, entry, online, classification.purchase);
    // A previously successful refund remains on its original day after a reversal.
    return [...entries, ...prior];
  }

  async function onEvent(event: Stripe.Event) {
    if (!event.livemode || event.account) return;
    const object = event.data.object;
    let charge: string | undefined;
    if (object.object === "charge") charge = object.id;
    if (object.object === "refund" || object.object === "dispute") charge = id(object.charge);
    if (object.object === "checkout.session" && object.payment_status === "paid" && id(object.payment_intent)) {
      charge = id((await stripe.paymentIntents.retrieve(id(object.payment_intent)!)).latest_charge);
    }
    if (object.object === "invoice" && event.type === "invoice.paid") {
      for await (const payment of stripe.invoicePayments.list({ invoice: object.id, status: "paid", limit: 100 })) {
        const intent = id(payment.payment.payment_intent);
        if (!intent) continue;
        const captured = id((await stripe.paymentIntents.retrieve(intent)).latest_charge);
        if (captured) await recordCharge(captured, true);
      }
    }
    if (charge) await recordCharge(charge, true);
  }

  async function reconcile(day: string) {
    const range = reportRange(salesInput.parse({ from: day, to: day }), SALES_ZONE);
    const scope = await account();
    const ids = new Set<string>();
    const movements: string[] = [];
    const created = { gte: range.start.getTime() / 1000, lt: range.end.getTime() / 1000 };
    for await (const item of stripe.balanceTransactions.list({ created, limit: 100, expand: ["data.source"] })) {
      const source = item.source;
      if (source && typeof source !== "string" && source.object === "charge") ids.add(source.id);
      else if (source && typeof source !== "string" && (source.object === "refund" || source.object === "dispute") && id(source.charge)) ids.add(id(source.charge)!);
      else if (["charge", "payment", "payment_refund", "refund", "refund_failure", "payment_reversal"].includes(item.type)) {
        throw new Error("Incomplete balance transaction linkage");
      } else continue;
      movements.push(item.id);
    }
    const entries: Entry[] = [];
    for (const charge of ids) entries.push(...await recordCharge(charge, false));
    const rows = entries.filter((entry) => entry.day === day);
    return publishBatch(database, { source: "stripe", scope, day, format: "stripe-balance-v1",
      rows: rows.length, digest: digest(JSON.stringify([movements.sort(), rows.map(movementEvidence).sort()])) }, rows);
  }
  return { account, onEvent, reconcile };
}
