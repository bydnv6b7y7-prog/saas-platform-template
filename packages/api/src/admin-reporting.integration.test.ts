import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import type { Context } from "./context";
import type { ReportScope } from "./admin-reporting";
import type Stripe from "@northwind/auth/stripe-sdk";

const url = process.env.ADMIN_REPORT_TEST_DATABASE_URL;
if (url && (!["127.0.0.1", "localhost"].includes(new URL(url).hostname) ||
    new URL(url).pathname !== "/northwind_admin_report_test")) throw new Error("Requires a dedicated local reporting database");

if (!url || !process.env.ADMIN_REPORT_TEST_CHILD) {
  (url ? test : test.skip)("admin reporting / real PostgreSQL", async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", "test", import.meta.path], {
      env: {
        DATABASE_URL: url!, ADMIN_REPORT_TEST_DATABASE_URL: url!, ADMIN_REPORT_TEST_CHILD: "1",
        DOTENV_CONFIG_PATH: "/dev/null", SKIP_ENV_VALIDATION: "", NODE_ENV: "test", APP_STORE_ENABLED: "false", ADMIN_USER_IDS: "boot",
        BETTER_AUTH_SECRET: "test-only-admin-report-test-db-credentials", BETTER_AUTH_URL: "http://localhost:3000", CORS_ORIGIN: "http://localhost:3001",
      },
      stdout: "inherit", stderr: "inherit",
    });
    expect(await child.exited).toBe(0);
  }, 30000);
} else {
  if (process.env.DATABASE_URL !== url) throw new Error("Unsafe test URL");
  const { db, pool, closeDb } = await import("@northwind/db");
  const { applyAllMigrations } = await import("@northwind/db/testing");
  const { registrationFact, reportEntry } = await import("@northwind/db/schema/admin-reporting");
  const { importSubscriberReport, observeApplePayment } = await import("@northwind/auth/reporting/apple");
  const { savePayment, publishBatch } = await import("@northwind/auth/reporting/ledger");
  const { createStripeReporting } = await import("@northwind/auth/reporting/stripe");
  const { growthReport, integrationActivity, reportingBacklog, salesReport, transactionPage } = await import("./admin-reporting");
  const { router } = await import("./index");
  const { platformRouters } = await import("./routers/index");
  const caller = (role: string, impersonatedBy?: string) => router(platformRouters).createCaller({
    auth: null, ip: "test",
    session: { user: { id: role === "boot" ? "boot" : role, role: role === "boot" ? "user" : role },
      session: { id: "session-" + role, impersonatedBy } } as Context["session"],
  });
  const config = { vendor: "15", appId: "77", products: { "19": "pro.yearly", "21": "pro.monthly" } };
  const scope: ReportScope = { stripe: true, account: "acct_1", packs: true, production: true, apple: true, vendorApp: "15/77", app: "com.example" };
  const day = "2025-03-09";
  const filter = { from: day, to: day, currency: "USD" };
  const receipt = (rows: string[]) => gzipSync([
    "Event Date\tApp Apple ID\tSubscription Apple ID\tCustomer Price\tCustomer Currency\tRefund\tUnits\tSubscriber ID",
    ...rows.map((item) => `03/09/2025\t${item}\tprivate-value`),
  ].join("\r\n"));
  const initial = receipt(["77\t19\t20.99\tUSD\t\t1", "77\t21\t-4.99\tUSD\tYes\t0",
    "77\t21\t1.00\tUSD\tYes\t0", "77\t19\t12\tCAD\t\t1", "88\t19\t500\tUSD\t\t1"]);
  const charge = {
    id: "ch_1", livemode: true, amount: 1499, amount_captured: 1499, currency: "usd", status: "succeeded", captured: true,
    customer: "cus_1", payment_intent: "pi_1", created: 1741530000, balance_transaction: { created: 1741530000 },
  };
  const asStripe = {
    accounts: { retrieve: async () => ({ id: "acct_1" }) },
    charges: { retrieve: async () => charge },
    refunds: { list: () => [{ id: "re_1", charge: charge.id, amount: 300, status: "succeeded", currency: "usd",
      balance_transaction: { created: 1741531111 } }] },
    invoicePayments: { list: async () => ({ data: [{ invoice: "in_1", livemode: true, payment: { payment_intent: "pi_1" },
      currency: "usd", amount_paid: 1499 }] }) },
    invoices: { retrieve: async () => ({ livemode: true, customer: "cus_1", billing_reason: "subscription_create",
      parent: { subscription_details: { subscription: "sub_1", metadata: { referenceId: "member" } } },
      lines: { data: [{ amount: 1499, parent: { subscription_item_details: { subscription: "sub_1" } },
        pricing: { price_details: { price: "price_1" } } }] } }) },
    balanceTransactions: { list: () => [{ id: "bt_1", source: { object: "charge", id: charge.id } }] },
  } as unknown as Stripe;

  describe("reporting invariants", () => {
    beforeAll(async () => {
      await applyAllMigrations(pool);
      await applyAllMigrations(pool);
      await pool.query(`insert into "user" (id,name,email,role,stripe_customer_id) values
        ('member','Member','one@example.invalid','user','cus_1'), ('two','Two','two@example.invalid','user',null),
        ('boot','Bootstrap','root@example.invalid','user',null), ('operator','Operator','op@example.invalid','operator',null), ('support','Support','staff@example.invalid','support',null)`);
    });
    afterAll(closeDb);

    test("permission projections, active sessions only and target-safe revocation", async () => {
      await pool.query(`insert into session (id,token,user_id,expires_at,updated_at) values
        ('active','secret-token','member',now()+interval '1 hour',now()),('expired','old','member',now()-interval '1 hour',now()),
        ('session-operator','op-secret','operator',now()+interval '1 hour',now()),
        ('staff','staff-secret','support',now()+interval '1 hour',now())`);
      expect(await caller("user").adminReports.access()).toBeNull();
      for (const role of ["admin","boot"]) {
        expect(await caller(role).adminReports.access()).toMatchObject({ full: true, sales: true, transactions: true, growth: true });
        expect((await caller(role).adminReports.operations()).admin).toBeTruthy();
        expect((await caller(role).adminReports.subscriptions()).rows).toEqual([]);
      }
      for (const role of ["operator", "support"]) {
        expect((await caller(role).adminReports.operations()).admin).toBeNull();
        await expect(caller(role).adminReports.sales({})).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(caller(role).adminReports.entries({})).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(caller(role).adminReports.growth({})).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
      expect(await caller("admin", "boot").adminReports.access()).toBeNull();
      await expect(caller("admin", "boot").adminReports.sales({})).rejects.toMatchObject({ code: "FORBIDDEN" });
      const sessions = await caller("support").adminUsers.sessions({ userId: "member" });
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).not.toHaveProperty("token");
      const revoke = { userId: "member", sessionId: "active" };
      await expect(caller("support").adminUsers.revoke(revoke)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(caller("operator").adminUsers.revoke({ ...revoke, userId: "two" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(caller("operator").adminUsers.revoke({ userId: "support", sessionId: "staff" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await caller("operator").adminUsers.revoke(revoke)).toEqual({ success: true });
      await expect(caller("operator").adminUsers.revoke(revoke)).rejects.toMatchObject({ code: "NOT_FOUND" });
      const history = await caller("support").auditLog.list({});
      expect(history.total).toBe(1);
      expect(JSON.stringify(history)).not.toMatch(/secret|@example/);
      const page = await caller("operator").adminUsers.list({ page: 55, status: "active" });
      expect(page.page).toBe(0);
      expect(page.users.find((item) => item.id === "boot")?.permissions.ban).toBe(false);
      expect((await caller("support").adminUsers.detail({ userId: "member" })).billing.hasAccess).toBe(false);
    });

    test("operations shows only successful in-scope activity on or before the observation time", async () => {
      const bound = { ...scope, account: "acct_activity", vendorApp: "18/88", app: "example.activity" };
      const now = new Date("2025-04-01T12:00:00Z");
      const good = new Date("2025-03-31T10:00:00Z");
      await pool.query(`insert into report_batch (source, scope, day, digest, format, rows, active, imported_at) values
        ('stripe', 'acct_activity', '2025-03-29', 'ok', 'v1', 0, true, $1),
        ('stripe', 'acct_activity', '2025-03-30', 'old', 'v1', 0, false, $2),
        ('stripe', 'acct_activity', '2025-04-01', 'open', 'v1', 0, true, $2),
        ('stripe', 'acct_wrong', '2025-03-30', 'wrong', 'v1', 0, true, $2),
        ('apple', '18/88', '2025-03-30', 'future', 'v1', 0, true, '2025-04-02'),
        ('apple', '18/89', '2025-03-30', 'other', 'v1', 0, true, $2)`, [good, now]);
      for (const [bundle, environment, status, processed] of [
        [bound.app, "Production", "done", good], [bound.app, "Sandbox", "done", now],
        [bound.app, "Production", "dead", now], ["other.app", "Production", "done", now],
      ]) {
        await pool.query(`insert into iap_notification (id, bundle_id, environment, notification_uuid, type, status, processed_at)
          values (gen_random_uuid(), $1, $2, gen_random_uuid(), 'TEST', $3, $4)`, [bundle, environment, status, processed]);
      }
      expect(await integrationActivity(db, bound, now)).toEqual([
        { service: "stripe", at: good }, { service: "packs", at: null },
        { service: "apple", at: good }, { service: "appleReports", at: null },
      ]);
      expect(await integrationActivity(db, { ...bound, production: false }, now)).toEqual([]);
    });

    test("Apple Subscriber Report replay, zero-unit refunds, reversals and replacing an entire day", async () => {
      const imp = (file: Uint8Array) => importSubscriberReport(db, day, file, config);
      const loaded = await Promise.all([imp(initial), imp(initial)]);
      expect(loaded.filter((item) => item.changed)).toHaveLength(1);
      const partial = await salesReport(db, scope, filter);
      expect(partial.status).toBe("partial");
      expect(partial.totals).toBeNull();
      expect(partial.days[0]?.amounts?.net).toBe("17.00");
      expect(partial.currencies).toEqual(["CAD", "USD"]);
      expect((await salesReport(db, scope, { ...filter, channel: "apple" })).status).toBe("complete");
      const page = await transactionPage(db, scope, filter);
      expect(page.items).toHaveLength(3);
      expect(JSON.stringify(page)).not.toContain("private-value");
      await expect(imp(receipt(["77\t99\t2\tUSD\t\t1"]))).rejects.toThrow();
      expect((await salesReport(db, scope, filter)).days[0]?.amounts?.net).toBe("17.00");
      await imp(receipt(["77\t21\t-2.00\tUSD\tYes\t0"]));
      const corrected = await salesReport(db, scope, filter);
      expect(corrected.totals).toBeNull();
      expect(corrected.days[0]?.amounts?.net).toBe("-2.00");
      expect((await salesReport(db, scope, { ...filter, product: "pro.monthly" })).totals?.net).toBe("-2.00");
      expect((await salesReport(db, scope, { ...filter, product: "pro.yearly" })).totals?.net).toBe("0.00");
      expect((await transactionPage(db, scope, filter)).items).toHaveLength(1);
    });

    test("a later customer binding or missing invoice identity never attributes prior sales", async () => {
      for (const [index, metadata] of [{ referenceId: "member" }, {}, { userId: "member", referenceId: "two" }].entries()) {
        if (index === 1) await pool.query(`UPDATE "user" SET created_at = '2025-03-01' WHERE id='member'`);
        const id = "ch_unattributed_" + index;
        const adapter = {
          ...asStripe, charges: { retrieve: async () => ({ ...charge, id }) }, refunds: { list: () => [] },
          invoices: { retrieve: async () => ({
            ...await asStripe.invoices.retrieve("in_1"),
            parent: { subscription_details: { subscription: "sub_1", metadata } },
          }) },
        } as unknown as Stripe;
        const reporter = createStripeReporting(db, adapter, { month: "price_1", year: "price_2" });
        await reporter.onEvent({ livemode: true, type: "charge.succeeded", data: { object: { object: "charge", id } } } as Stripe.Event);
        const statement = await pool.query("DELETE FROM report_entry WHERE reference=$1 RETURNING kind, user_id, amount", [id]);
        expect(statement.rows).toEqual([{ kind: "sale", user_id: null, amount: "14.990000" }]);
      }
    });

    test("Stripe invoice linkage and refund replay do not double-count daily balance sync", async () => {
      const stripe = createStripeReporting(db, asStripe, { month: "price_1", year: "price_2" });
      const event = { livemode: true, type: "charge.succeeded", data: { object: { object: "charge", id: charge.id } } } as Stripe.Event;
      await pool.query(`UPDATE "user" SET created_at = '2025-03-09 10:00:00' WHERE id = 'member'`);
      await stripe.onEvent(event);
      await stripe.onEvent(event);
      await stripe.reconcile(day);
      const result = await salesReport(db, scope, filter);
      expect(result.status).toBe("complete");
      expect(result.totals).toMatchObject({ net: "9.99", subscription: "14.99", refund: "5.00", apple: "0.00" });
      expect((await transactionPage(db, scope, filter)).total).toBe(3);
      expect((await salesReport(db, { ...scope, production: false }, filter)).totals).toBeNull();
      expect((await salesReport(db, { ...scope, account: "acct_other" }, filter)).totals).toBeNull();
      for (const invalid of [{ product: "bogus" }, { currency: "ZZZ" }, { channel: "pack" as const, product: "pro.monthly" }]) {
        await expect(salesReport(db, scope, { ...filter, ...invalid })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(transactionPage(db, scope, { ...filter, ...invalid })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      }
      const week = await salesReport(db, scope, { from: "2025-03-03", to: day, currency: "USD" });
      expect(week).toMatchObject({ verified: 1, totals: null, status: "partial" });
      const uncovered = await reportingBacklog(db, scope, new Date("2025-03-10T12:00:00Z"));
      expect(uncovered).toHaveLength(12);
      expect(uncovered).toContainEqual({ day: "2025-03-08", source: "apple", issue: "missing" });
    });

    test("StoreKit is not sales, first purchase uses original ownership, deletion hides full conversion", async () => {
      const token = crypto.randomUUID();
      await pool.query("insert into iap_account (id, bundle_id, user_id, app_account_token, created_at) values (gen_random_uuid(), 'com.example','member',$1,'2025-03-01')", [token]);
      const transaction = { transactionId: "123", originalTransactionId: "123", environment: "Production" as const,
        subscriptionGroupId: "1", bundleId: scope.app, priceMilli: 4000, currency: "USD", productId: "pro.monthly",
        appAccountToken: token, purchaseAt: Date.parse("2025-03-09T14:00:00Z"), revokedAt: null, isUpgraded: false, expiresAt: null };
      await observeApplePayment(db, transaction, "restore");
      await observeApplePayment(db, transaction, "notification");
      await observeApplePayment(db, { ...transaction, transactionId: "124", environment: "Sandbox" }, "sync");
      expect(await db.$count(reportEntry)).toBe(4);
      expect((await salesReport(db, scope, filter)).totals?.net).toBe("9.99");
      const started = new Date("2025-03-09T10:00:00Z");
      await db.insert(registrationFact).values(["member","two"].map((userId) => ({
        userId, createdAt: started, origin: "self" as const, platform: "web" as const, method: "email", internal: false, live: true,
      })));
      const late = { source: "stripe", scope: "acct_1", reference: "late", channel: "pack", product: "points",
        occurredAt: new Date("2025-03-16T10:00:00Z"), day: "2025-03-16", kind: "sale", amount: "10", currency: "USD", live: true, userId: "two" } as const;
      await savePayment(db, late, false);
      const cohort = { from: day, to: day };
      expect(await growthReport(db, scope, cohort)).toMatchObject({ signups: 2, mature: 2, paid: 1, rate: null });
      const cardOnly = { ...scope, apple: false };
      for (let n = 8; n <= 16; n++) {
        if (n !== 9) await publishBatch(db, { source: "stripe", scope: "acct_1", day: `2025-03-${String(n).padStart(2, "0")}`, digest: "ok", format: "test", rows: n === 16 ? 1 : 0 }, n === 16 ? [late] : []);
      }
      expect(await growthReport(db, cardOnly, cohort)).toMatchObject({ mature: 2, paid: 1, rate: 0.5 });
      expect(await growthReport(db, cardOnly, cohort, new Date("2025-03-16T23:59:59Z"))).toMatchObject({ mature: 0, rate: null });
      // At 03:00Z the current Pacific day has not closed. A preset uses the last covered UTC cohort.
      expect(await growthReport(db, cardOnly, { period: "7d" }, new Date("2025-03-18T03:00:00Z")))
        .toMatchObject({ signups: 0, mature: 2, matureThrough: day, paid: 1, status: "pending" });
      await pool.query(`delete from "user" where id='member'`);
      expect(await growthReport(db, cardOnly, cohort)).toMatchObject({ signups: 2, detached: 1, rate: null });
    });

    test("retains a failed fulfillment through polling and replay, then clears it with a single credit", async () => {
      const { createPrepaidStore } = await import("@northwind/db/prepaid");
      const { overdueOrderQuery } = await import("./routers/admin-reports");
      const store = createPrepaidStore(pool, true);
      const order = await store.createOrder({ userId: "two", key: "waiting", currency: "usd", amountCents: 900, pointsAtomic: 100n });
      const payment = { id: order.id, currency: "usd", amountCents: 900, paymentIntentId: "pi_wait", sessionId: "cs_wait" };
      const queue = async () => (await db.execute(overdueOrderQuery(true))).rows;
      await expect(store.confirmPayment({ ...payment, amountCents: 100 })).rejects.toThrow();
      await store.confirmPayment(payment);
      expect((await store.findOrder(order.id))!.paid).toBe(false);
      expect(await queue()).toHaveLength(0);
      await pool.query(`update prepaid_order set confirmed_at=now()-interval '21 minutes', next_check_at=now() where id=$1`, [order.id]);
      await store.claimReconciliation(1);
      await store.confirmPayment(payment);
      await store.markCheckoutExpired(order.id);
      expect((await store.findOrder(order.id))!.checkoutExpired).toBe(false);
      expect(await queue()).toMatchObject([{ id: order.id, state: "uncredited", total: 1 }]);
      expect((await db.execute(overdueOrderQuery(false))).rows).toHaveLength(0);
      await Promise.all([store.fulfill(payment), store.fulfill(payment)]);
      expect(await queue()).toHaveLength(0);
      expect((await integrationActivity(db, scope)).find((item) => item.service === "packs")?.at).toBeInstanceOf(Date);
      expect((await pool.query("select 1 from prepaid_ledger where order_id=$1 and kind='grant'", [order.id])).rows).toHaveLength(1);
    });

    test("a first pack can settle without a Customer, conflicting Customer evidence never settles", async () => {
      const { createPrepaidStore } = await import("@northwind/db/prepaid");
      const store = createPrepaidStore(pool, true);
      const account = "acct_pack";
      const order = await store.createOrder({ userId: "two", key: "first-pack", currency: "usd",
        amountCents: 1499, pointsAtomic: 100n, customerId: null });
      const payment = { id: order.id, currency: "usd", amountCents: 1499, paymentIntentId: "pi_first", sessionId: "cs_first" };
      await store.confirmPayment(payment);
      await pool.query("update prepaid_order set created_at='2025-03-09 11:00:00Z' where id=$1", [order.id]);
      await pool.query(`update "user" set created_at='2025-03-09 10:00:00' where id='two'`);
      const guest = { ...charge, id: "ch_first", payment_intent: payment.paymentIntentId, customer: null as string | null };
      const reporter = createStripeReporting(db, {
        accounts: { retrieve: async () => ({ id: account }) },
        charges: { retrieve: async () => guest },
        refunds: { list: () => [] },
        balanceTransactions: { list: () => [{ id: "bt_first", source: { object: "charge", id: guest.id } }] },
        invoicePayments: { list: () => { throw new Error("Must not fall through to invoice classification"); } },
      } as unknown as Stripe, { month: "price_1", year: "price_2" });
      const event = { livemode: true, type: "charge.succeeded", data: { object: { object: "charge", id: guest.id } } } as Stripe.Event;
      const state = async () => (await pool.query("select kind, channel, user_id from report_entry where reference=$1", [guest.id])).rows;
      guest.customer = "cus_unexpected";
      await reporter.onEvent(event);
      expect(await state()).toEqual([{ kind: "gap", channel: "unknown", user_id: null }]);
      await expect(reporter.reconcile(day)).rejects.toThrow("local sales differ");
      guest.customer = null;
      await reporter.onEvent(event);
      await reporter.onEvent(event);
      await reporter.reconcile(day);
      expect(await state()).toEqual([{ kind: "sale", channel: "pack", user_id: "two" }]);
      expect(await salesReport(db, { ...scope, account, apple: false }, filter)).toMatchObject({
        status: "complete", totals: { net: "14.99", pack: "14.99" },
      });
    });

    test("a late webhook reopens a reconciled day, comparisons require two closed periods", async () => {
      const only = { ...scope, apple: false, account: "acct_late" };
      const sale = { source: "stripe", scope: only.account, live: true, original: "pi", reference: "ch",
        channel: "pack", product: "points", day: "2025-01-01", occurredAt: new Date("2025-01-01T17:00:00Z"),
        amount: "1.25", currency: "USD", kind: "sale" } as const;
      const batch = { source: "stripe", scope: only.account, day: sale.day, digest: "empty", rows: 0, format: "test" } as const;
      const dates = { from: sale.day, to: sale.day };
      await publishBatch(db, batch);
      expect(await salesReport(db, only, dates)).toMatchObject({ comparison: null, totals: { net: "0.00" } });
      await savePayment(db, sale, false);
      expect(await salesReport(db, only, dates)).toMatchObject({ status: "partial", comparison: null, totals: null });
      await expect(publishBatch(db, batch)).rejects.toThrow("local sales differ");
      const complete = { ...batch, digest: "late", rows: 1 };
      await publishBatch(db, complete, [sale]);
      expect((await publishBatch(db, complete, [sale])).changed).toBe(false);
      expect((await savePayment(db, sale, false))).toBe(false);
      await publishBatch(db, { ...batch, day: "2024-12-31" });
      expect(await salesReport(db, only, dates)).toMatchObject({
        status: "complete", totals: { net: "1.25" }, todayStripe: null,
        comparison: { from: "2024-12-31", to: "2024-12-31", net: "0.00", change: "1.25" },
      });
      const { reportDay, SALES_ZONE } = await import("@northwind/env/admin-reporting");
      const now = new Date();
      const today = reportDay(now, SALES_ZONE);
      await savePayment(db, { ...sale, day: today, occurredAt: now, amount: "5.75", reference: "today" }, false);
      expect(await salesReport(db, only, { period: "7d" })).toMatchObject({
        totals: null, todayStripe: { day: today, observed: { net: "5.75" } },
      });
      expect((await salesReport(db, only, { channel: "subscription" })).todayStripe?.observed).toBeNull();
      expect((await salesReport(db, only, dates)).todayStripe).toBeNull();
      await expect(publishBatch(db, { ...complete, digest: "wrong" }, [{ ...sale, amount: "2.00" }]))
        .rejects.toThrow("local sales differ");
      expect((await salesReport(db, only, dates)).totals).toBeNull();
    });
  });
}
