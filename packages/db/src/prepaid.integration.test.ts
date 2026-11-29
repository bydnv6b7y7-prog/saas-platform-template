import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Pool } from "pg";
import { createPrepaidStore, POINT_SCALE as P, PREPAID_WALLET_TABLES } from "./prepaid";
import { applyMigrationsFor } from "./testing";

const url = process.env.PREPAID_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite("prepaid text points / PostgreSQL", () => {
  if (
    url &&
    (!["localhost", "127.0.0.1", "postgres"].includes(new URL(url).hostname) ||
      new URL(url).pathname !== "/northwind_prepaid_test")
  )
    throw new Error("Use a dedicated local northwind_prepaid_test database");
  const pool = new Pool({ connectionString: url, max: 8 });
  const store = createPrepaidStore(pool, false),
    live = createPrepaidStore(pool, true);
  const userId = "alice";
  const order = (key: string, pointsAtomic = 10n * P, amountCents = 1000) =>
    store.createOrder({ userId, key, currency: "usd", amountCents, pointsAtomic, priceVersion: "v1" });
  const paid = async (key: string, units = 10n * P, cents = 1000) => {
    const o = await order(key, units, cents);
    await store.bindCheckout(userId, o.id, "cs_" + key);
    await store.fulfill({
      id: o.id,
      sessionId: "cs_" + key,
      paymentIntentId: "pi_" + key,
      currency: "usd",
      amountCents: cents,
    });
    return o.id;
  };
  const reserve = (key: string, maximum = 8n * P) =>
    store.reserveRun({ userId, key, digest: key, maxAtomic: maximum, quote: { model: "fixture" } });
  const settle = (id: string, amount: bigint, receiptKey = id) =>
    store.settleRun({
      userId,
      id,
      costAtomic: amount,
      answer: "persisted answer",
      receipt: { input_tokens: 23, output_tokens: 17 },
      receiptKey,
    });
  const refund = (orderId: string, key: string, amountCents: number) =>
    store.reserveRefund({ userId, orderId, key, amountCents });
  beforeAll(async () => {
    await applyMigrationsFor(pool, [...PREPAID_WALLET_TABLES, "user"]);
    await pool.query(`INSERT INTO "user"(id,name,email,stripe_customer_id) VALUES
      ('alice','Alice','alice@example.invalid','cus_alice'),('bob','Bob','bob@example.invalid','cus_bob')`);
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE " + PREPAID_WALLET_TABLES.join(", "));
  });
  afterAll(async () => {
    await pool.end();
  });

  const jan = new Date("2028-01-01T00:00:00Z");
  const feb = new Date("2028-02-01T00:00:00Z");
  const mar = new Date("2028-03-01T00:00:00Z");
  const subscription = {
    userId,
    customerId: "cus_alice",
    subscriptionId: "sub_alice",
    invoiceId: "in_jan",
    priceId: "price_pro",
    plan: "pro",
    periods: [{ start: jan, end: feb, pointsAtomic: 10n * P }],
  };

  test("paid invoice replay freezes the benefit and test/live ownership; renewal activates exactly at month end", async () => {
    let now = jan;
    const wallet = createPrepaidStore(pool, false, () => now);
    await Promise.all([wallet.grantSubscriptionPeriods(subscription), wallet.grantSubscriptionPeriods(subscription)]);
    await wallet.grantSubscriptionPeriods({
      ...subscription,
      periods: [{ start: jan, end: feb, pointsAtomic: 20n * P }],
    });
    await wallet.grantSubscriptionPeriods({
      ...subscription,
      invoiceId: "in_feb",
      periods: [{ start: feb, end: mar, pointsAtomic: 12n * P }],
    });
    expect((await wallet.summary(userId)).subscriptionAvailableAtomic).toBe(String(10n * P));
    expect((await wallet.summary("bob")).subscriptionGrants).toHaveLength(0);
    expect((await live.summary(userId)).subscriptionGrants).toHaveLength(0);
    await expect(
      wallet.grantSubscriptionPeriods({ ...subscription, userId: "bob", customerId: "cus_bob" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(wallet.grantSubscriptionPeriods({ ...subscription, customerId: "cus_bob" })).rejects.toMatchObject({
      code: "not_found",
    });
    now = feb;
    expect((await wallet.summary(userId)).subscriptionAvailableAtomic).toBe(String(12n * P));
    now = mar;
    expect(await wallet.getSubscriptionAllowance(userId)).toBeNull();
    expect((await wallet.summary(userId)).balanceAtomic).toBe("0");
  });

  test("allowance preflight aggregates active subscription credits and immediately ignores abandoned, expired holds", async () => {
    const wallet = createPrepaidStore(pool, false, () => jan);
    await paid("cash-only");
    expect(await wallet.getSubscriptionAllowance(userId)).toBeNull();
    await wallet.grantSubscriptionPeriods(subscription);
    const soon = new Date("2028-01-15T00:00:00Z");
    await wallet.grantSubscriptionPeriods({
      ...subscription,
      subscriptionId: "sub_short",
      invoiceId: "in_short",
      periods: [{ start: jan, end: soon, pointsAtomic: P }],
    });
    expect(await wallet.getSubscriptionAllowance(userId)).toEqual({
      availableAtomic: String(11n * P),
      expiresAt: soon.toISOString(),
    });
    const hold = await wallet.reserveRun({
      userId,
      key: "preflight",
      digest: "preflight",
      funding: "subscription",
      maxAtomic: P,
      quote: {},
    });
    expect(await wallet.getSubscriptionAllowance(userId)).toEqual({
      availableAtomic: String(10n * P),
      expiresAt: feb.toISOString(),
    });
    await pool.query("UPDATE prepaid_run SET deadline=now()-interval '1 second' WHERE id=$1", [hold.run.id]);
    expect(await wallet.getSubscriptionAllowance(userId)).toEqual({
      availableAtomic: String(11n * P),
      expiresAt: soon.toISOString(),
    });
    expect(await wallet.getSubscriptionAllowance("bob")).toBeNull();
    expect(await live.getSubscriptionAllowance(userId)).toBeNull();
  });

  test("an in-flight receipt debits its original period after expiry, leaving renewal and purchased points intact", async () => {
    let now = jan;
    const wallet = createPrepaidStore(pool, false, () => now);
    const o = await paid("cash");
    await wallet.grantSubscriptionPeriods({
      ...subscription,
      periods: [...subscription.periods, { start: feb, end: mar, pointsAtomic: 10n * P }],
    });
    const hold = await wallet.reserveRun({
      userId,
      key: "cross",
      digest: "cross",
      maxAtomic: 8n * P,
      quote: {},
      funding: "subscription",
    });
    now = feb;
    const pending = await wallet.summary(userId);
    expect(pending.availableAtomic).toBe(String(20n * P));
    expect(pending.heldAtomic).toBe(String(8n * P));
    expect((await wallet.activity(userId)).find((e) => e.kind === "subscription_expiration")?.amountAtomic).toBe(String(-2n * P));
    expect(pending.subscriptionGrants).toHaveLength(1);
    await wallet.settleRun({ userId, id: hold.run.id, costAtomic: 2n * P, answer: null, receipt: {} });
    const s = await wallet.summary(userId);
    expect((await wallet.activity(userId)).find((e) => e.kind === "subscription_expiration")?.amountAtomic).toBe(String(-8n * P));
    expect(s.orders.find((r) => r.id === o)?.refundableCents).toBe(1000);
    expect(s.availableAtomic).toBe(String(20n * P));
    // A request explicitly using the complete wallet spends expiring credits first.
    const mixed = await wallet.reserveRun({ userId, key: "mixed", digest: "mixed", maxAtomic: 15n * P, quote: {} });
    await wallet.settleRun({ userId, id: mixed.run.id, costAtomic: 12n * P, answer: null, receipt: {} });
    expect((await wallet.summary(userId)).availableAtomic).toBe(String(8n * P));
    expect((await wallet.getOrder(userId, o))?.refundableCents).toBe(800);
    await expect(
      wallet.reserveRun({ userId, key: "no-cash", digest: "sub", maxAtomic: P, quote: {}, funding: "subscription" }),
    ).rejects.toMatchObject({ code: "insufficient" });
  });

  test("new paid terms supersede old annual windows even with reversed webhooks; early termination is durable", async () => {
    let now = feb;
    const wallet = createPrepaidStore(pool, false, () => now);
    const replacementStart = new Date("2028-01-15T00:00:00Z");
    const replacementEnd = new Date("2028-02-15T00:00:00Z");
    const replacement = {
      ...subscription,
      invoiceId: "in_change",
      periods: [{ start: replacementStart, end: replacementEnd, pointsAtomic: 3n * P }],
    };
    await wallet.grantSubscriptionPeriods(replacement);
    await wallet.grantSubscriptionPeriods({
      ...subscription,
      periods: [...subscription.periods, { start: feb, end: mar, pointsAtomic: 10n * P }],
    });
    expect((await wallet.summary(userId)).subscriptionAvailableAtomic).toBe(String(3n * P));
    now = replacementEnd;
    expect(await wallet.getSubscriptionAllowance(userId)).toBeNull();
    const late = { ...subscription, subscriptionId: "sub_late", invoiceId: "in_late" };
    await wallet.endSubscriptionGrants({ ...late, endsAt: replacementStart });
    await wallet.grantSubscriptionPeriods(late);
    now = new Date("2028-01-16T00:00:00Z");
    expect((await wallet.summary(userId)).subscriptionAvailableAtomic).toBe(String(3n * P));
  });

  test("late terminations preserve already-admitted usage and release outstanding holds into expiry", async () => {
    const wallet = createPrepaidStore(pool, false, () => feb);
    await wallet.grantSubscriptionPeriods({
      ...subscription,
      periods: [...subscription.periods, { start: feb, end: mar, pointsAtomic: 10n * P }],
    });
    const req = { userId, maxAtomic: 3n * P, quote: {}, funding: "subscription" } as const;
    const accepted = await wallet.reserveRun({ ...req, key: "accepted", digest: "accepted" });
    await wallet.settleRun({ userId, id: accepted.run.id, costAtomic: 2n * P, answer: null, receipt: {} });
    const pending = await wallet.reserveRun({ ...req, key: "unfinished", digest: "unfinished" });
    await wallet.endSubscriptionGrants({ ...subscription, endsAt: new Date("2028-01-15T00:00Z") });
    const closed = await wallet.summary(userId);
    expect(closed.availableAtomic).toBe("0");
    expect(closed.heldAtomic).toBe(String(3n * P));
    expect((await wallet.activity(userId)).reduce((n, e) => n + BigInt(e.amountAtomic), 0n)).toBe(3n * P);
    await wallet.releaseRun(userId, pending.run.id);
    const released = await wallet.summary(userId);
    expect(released.heldAtomic).toBe("0");
    expect((await wallet.activity(userId)).reduce((n, e) => n + BigInt(e.amountAtomic), 0n)).toBe(0n);
  });

  test("subscription-only partial holds cannot overbook, can use the last fraction, and keep the same hold on replay", async () => {
    const wallet = createPrepaidStore(pool, false, () => jan);
    await wallet.grantSubscriptionPeriods(subscription);
    const req = {
      userId,
      key: "small",
      digest: "small",
      maxAtomic: 100n * P,
      quote: {},
      funding: "subscription",
      allowPartial: true,
    } as const;
    const results = await Promise.allSettled([
      wallet.reserveRun(req),
      wallet.reserveRun({ ...req, key: "concurrent" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const held = results.find((r) => r.status === "fulfilled")!.value;
    expect(held.reservedAtomic).toBe(String(10n * P));
    expect((await wallet.reserveRun({ ...req, key: held.run.key })).reservedAtomic).toBe(String(10n * P));
    await wallet.settleRun({ userId, id: held.run.id, costAtomic: 10n * P - 1n, answer: null, receipt: {} });
    const last = await wallet.reserveRun({ ...req, key: "last" });
    expect(last.reservedAtomic).toBe("1");
    expect(
      (await wallet.settleRun({ userId, id: last.run.id, costAtomic: P, answer: null, receipt: {} })).chargedAtomic,
    ).toBe("1");
    expect(await wallet.getSubscriptionAllowance(userId)).toEqual({
      availableAtomic: "0",
      expiresAt: feb.toISOString(),
    });
  });
  test("one paid order, one adopted receipt, one partial cash refund across repeats", async () => {
    const id = await paid("one");
    await Promise.all(
      [1, 2].map(() =>
        store.fulfill({ id, sessionId: "cs_one", paymentIntentId: "pi_one", currency: "usd", amountCents: 1000 }),
      ),
    );
    const hold = await reserve("turn");
    const replay = await reserve("turn");
    expect(replay).toEqual({ created: false, run: hold.run });
    await expect(
      store.reserveRun({ userId, key: "turn", digest: "other", maxAtomic: P, quote: {} }),
    ).rejects.toMatchObject({ code: "conflict" });
    const run = await settle(hold.run.id, (35n * P) / 10n);
    expect(run.answer).toBe("persisted answer");
    await settle(hold.run.id, (35n * P) / 10n);
    const before = await store.summary(userId);
    expect(before.availableAtomic).toBe(String((65n * P) / 10n));
    expect(before.orders[0]?.refundableCents).toBe(650);
    const f = await refund(id, "partial", 650);
    expect((await store.summary(userId)).availableAtomic).toBe("0");
    await Promise.all([1, 2].map(() => store.finishRefund({ id: f.id, stripeRefundId: "re_one", state: "succeeded" })));
    await store.finishRefund({ id: f.id, stripeRefundId: "re_one", state: "pending" });
    const summary = await store.summary(userId);
    expect(summary.balanceAtomic).toBe("0");
    expect((await store.activity(userId)).map((item) => item.kind).sort()).toEqual(["consumption", "grant", "refund"]);
    expect(await store.getOrder("bob", id)).toBeNull();
    expect(await store.getRun("bob", "turn")).toBeNull();
    expect(await store.getRefund("bob", f.id)).toBeNull();
    expect(await live.activity(userId)).toEqual([]);
  });

  test("only one concurrent reservation fits; FIFO pins the first lot even after another top-up", async () => {
    const a = await paid("a");
    const holds = await Promise.allSettled([reserve("x"), reserve("y")]);
    expect(holds.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await paid("b");
    await expect(refund(a, "too-much", 201)).rejects.toMatchObject({ code: "insufficient" });
    const f = await refund(a, "two", 200);
    const hold = holds.find((r) => r.status === "fulfilled")!.value;
    await settle(hold.run.id, 4n * P);
    await store.finishRefund({ id: f.id, stripeRefundId: "re_2", state: "succeeded" });
    expect((await store.getOrder(userId, a))?.refundableCents).toBe(400);
    expect((await store.summary(userId)).availableAtomic).toBe(String(14n * P));
  });

  test("cash refund holds are released on definitive failure and fractions telescope on repeated partial refunds", async () => {
    const id = await paid("fraction", 10n, 3);
    const failed = await refund(id, "fail", 1);
    await store.finishRefund({ id: failed.id, stripeRefundId: null, state: "failed" });
    for (const [n, remain] of [
      [1, 7],
      [2, 4],
      [3, 0],
    ] as const) {
      const f = await refund(id, "refund" + n, 1);
      await store.finishRefund({ id: f.id, stripeRefundId: "re_" + n, state: "succeeded" });
      expect((await store.summary(userId)).availableAtomic).toBe(String(remain));
    }
  });

  test("external refund reflected before fulfillment, and fractional mixed refund sources do not overdraw", async () => {
    const { id } = await order("external", 11n, 3);
    await store.applyAdjustment({
      orderId: id,
      paymentIntentId: "pi_external",
      externalId: "external-1",
      amountCents: 1,
      kind: "refund",
      state: "succeeded",
    });
    await paid("external", 11n, 3);
    expect((await store.summary(userId)).balanceAtomic).toBe("8");
    const f = await refund(id, "owned", 1);
    await store.finishRefund({ id: f.id, stripeRefundId: "re_ours", state: "succeeded" });
    expect((await store.summary(userId)).balanceAtomic).toBe("4");
    const last = await refund(id, "rest", 1);
    await store.finishRefund({ id: last.id, stripeRefundId: "re_last", state: "succeeded" });
    expect((await store.summary(userId)).balanceAtomic).toBe("0");
  });

  test("dispute cannot debit another lot, waits out in-flight usage and ignores stale notifications", async () => {
    const id = await paid("subject");
    const run = await reserve("adopt", 8n * P);
    await paid("spare");
    const event = {
      orderId: id,
      paymentIntentId: "pi_subject",
      externalId: "dp_1",
      kind: "dispute" as const,
      amountCents: 1000,
    };
    await store.applyAdjustment({ ...event, state: "pending" });
    await store.applyAdjustment({ ...event, state: "succeeded" });
    await expect(reserve("blocked", P)).rejects.toMatchObject({ code: "disputed" });
    await settle(run.run.id, 7n * P);
    expect((await store.summary(userId)).availableAtomic).toBe(String(10n * P));
    expect((await store.getOrder(userId, id))?.refundableCents).toBe(0);
    await store.applyAdjustment({ ...event, state: "pending" });
    await reserve("ok", P);
  });

  test("released reservations never recharge on a late response, bounded sweep is repeatable", async () => {
    await paid("one");
    const hold = await reserve("turn");
    await pool.query("UPDATE prepaid_run SET deadline=now()-interval '1 second' WHERE id=$1", [hold.run.id]);
    expect(await store.recoverExpiredRuns(1)).toBe(1);
    expect(await store.recoverExpiredRuns(1)).toBe(0);
    expect((await settle(hold.run.id, P)).state).toBe("released");
    expect((await store.summary(userId)).availableAtomic).toBe(String(10n * P));
  });

  test("server receipt cannot be adopted by another run, and charge is capped at the user's hold", async () => {
    await paid("one");
    const first = await reserve("first", P);
    expect((await settle(first.run.id, 5n * P, "same")).chargedAtomic).toBe(String(P));
    const second = await reserve("second", P);
    await expect(settle(second.run.id, P, "same")).rejects.toMatchObject({ code: "conflict" });
    await store.releaseRun(userId, second.run.id);
    expect((await store.summary(userId)).balanceAtomic).toBe(String(9n * P));
  });

  test("late Stripe reversals return only actual debits and stale loss notifications cannot claw them back", async () => {
    const id = await paid("late");
    expect(await store.hasKnownDispute(id)).toBe(false);
    await settle((await reserve("used", 7n * P)).run.id, 7n * P);
    const event = {
      orderId: id,
      paymentIntentId: "pi_late",
      externalId: "dp_late",
      kind: "dispute" as const,
      amountCents: 1000,
    };
    await store.applyAdjustment({ ...event, state: "succeeded" });
    expect((await store.summary(userId)).balanceAtomic).toBe("0");
    await store.applyAdjustment({ ...event, state: "failed" });
    expect(await store.hasKnownDispute(id)).toBe(true);
    expect(await live.hasKnownDispute(id)).toBe(false);
    await store.applyAdjustment({ ...event, state: "succeeded" });
    expect((await store.summary(userId)).balanceAtomic).toBe(String(3n * P));
    const f = await refund(id, "failed-after-success", 300);
    await store.finishRefund({ id: f.id, stripeRefundId: "re_late", state: "succeeded" });
    await store.finishRefund({ id: f.id, stripeRefundId: "re_late", state: "failed" });
    await store.finishRefund({ id: f.id, stripeRefundId: "re_late", state: "succeeded" });
    expect((await store.summary(userId)).balanceAtomic).toBe(String(3n * P));
  });

  test("the recent history window keeps older refundable lots and pending refunds available", async () => {
    const active = await paid("active");
    const refunding = await paid("refunding");
    const pending = await refund(refunding, "pending", 500);
    const expired = await order("expired");
    await store.markCheckoutExpired(expired.id);
    expect((await store.getOrder(userId, expired.id))?.checkoutExpired).toBe(true);
    await pool.query("UPDATE prepaid_order SET created_at=now()-interval '60 days' WHERE id IN ($1,$2)", [
      active,
      refunding,
    ]);
    await pool.query("UPDATE prepaid_refund SET created_at=now()-interval '60 days' WHERE id=$1", [pending.id]);
    for (let i = 0; i < 51; i++) await order("new" + i);
    const newer = await paid("recent");
    for (let i = 0; i < 21; i++) {
      const f = await refund(newer, "newerRefund" + i, 1);
      await store.finishRefund({ id: f.id, state: "failed", stripeRefundId: null });
    }
    const wallet = await store.summary(userId);
    expect(wallet.orders.find((o) => o.id === active)?.refundableCents).toBe(1000);
    expect(wallet.orders.find((o) => o.id === refunding)).toBeDefined();
    expect(wallet.refunds.find((f) => f.id === pending.id)?.state).toBe("pending");
  });

  test("reconciliation claims do not overlap, account closure erases answers even after a late callback", async () => {
    await paid("old");
    await pool.query("UPDATE prepaid_order SET next_check_at=now()");
    const checks = await Promise.all([store.claimReconciliation(1), store.claimReconciliation(1)]);
    expect(checks.flat()).toHaveLength(1);
    const completed = await reserve("first", P);
    await settle(completed.run.id, P);
    const underway = await reserve("second", P);
    await store.eraseAnswers(userId);
    expect((await store.getRun(userId, "first"))?.answer).toBeNull();
    expect((await settle(underway.run.id, P)).state).toBe("released");
    await expect(reserve("preauthenticated", P)).rejects.toMatchObject({ code: "not_found" });
    expect((await store.summary(userId)).balanceAtomic).toBe(String(9n * P));
  });
});
