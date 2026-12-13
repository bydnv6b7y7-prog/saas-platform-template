import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

const atomic = (name: string) => numeric(name, { precision: 38, scale: 0 });
const created = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const prepaidOrder = pgTable(
  "prepaid_order",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id").notNull(),
    live: boolean("live").notNull(),
    requestKey: text("request_key").notNull(),
    priceVersion: text("price_version").notNull(),
    currency: text("currency").notNull(),
    amount: integer("amount_cents").notNull(),
    points: atomic("points").notNull(),
    customer: text("customer_id"),
    session: text("session_id"),
    intent: text("intent_id"),
    // Captured before any adjustment API calls. Only paidAt plus a grant means fulfillment.
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    nextCheck: timestamp("next_check_at", { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '5 minutes'`),
    createdAt: created(),
  },
  (t) => [
    index("prepaid_sync_due_idx").on(t.live, t.nextCheck),
    unique().on(t.live, t.userId, t.requestKey),
    unique().on(t.live, t.session),
    unique().on(t.live, t.intent),
    check("prepaid_order_value", sql`${t.points} > 0 AND ${t.amount} > 0`),
    index("prepaid_order_owner_idx").on(t.live, t.userId, t.paidAt),
  ],
);

export const prepaidRun = pgTable(
  "prepaid_run",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    live: boolean("live").notNull(),
    userId: text("user_id").notNull(),
    key: text("request_key").notNull(),
    digest: text("digest").notNull(),
    quote: jsonb("quote").notNull(),
    state: text("state").notNull().default("held"),
    maximum: atomic("maximum").notNull(),
    charged: atomic("charged").notNull().default("0"),
    answer: text("answer"),
    receipt: jsonb("receipt"),
    receiptKey: text("receipt_key"),
    createdAt: created(),
    deadline: timestamp("deadline", { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '24 hours'`),
  },
  (t) => [
    unique().on(t.live, t.userId, t.key),
    unique().on(t.live, t.receiptKey),
    check(
      "prepaid_run_values",
      sql`${t.maximum}>0 AND ${t.charged}>=0 AND ${t.charged}<=${t.maximum} AND ${t.state} IN ('held','released','settled')`,
    ),
    index("prepaid_run_deadline_idx")
      .on(t.deadline)
      .where(sql`state='held'`),
    index("prepaid_run_owner_idx").on(t.live, t.userId, t.createdAt),
  ],
);

export const prepaidRunLot = pgTable(
  "prepaid_run_lot",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => prepaidRun.id),
    orderId: uuid("order_id")
      .notNull()
      .references(() => prepaidOrder.id),
    units: atomic("units").notNull(),
    sequence: integer("sequence").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.orderId] }),
    check("prepaid_run_lot_positive", sql`${t.units}>0`),
    index("prepaid_run_lot_order_idx").on(t.orderId),
  ],
);

export const prepaidRefund = pgTable(
  "prepaid_refund",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => prepaidOrder.id),
    live: boolean("live").notNull(),
    userId: text("user_id").notNull(),
    key: text("request_key").notNull(),
    amount: integer("amount_cents").notNull(),
    units: atomic("units").notNull(),
    state: text("state").notNull().default("pending"),
    stripeId: text("stripe_id"),
    createdAt: created(),
  },
  (t) => [
    unique().on(t.live, t.userId, t.key),
    unique().on(t.live, t.stripeId),
    index("prepaid_refund_order_idx").on(t.orderId),
    check(
      "prepaid_refund_valid",
      sql`${t.amount}>0 AND ${t.units}>=0 AND ${t.state} IN ('pending','succeeded','failed')`,
    ),
  ],
);

export const prepaidAdjustment = pgTable(
  "prepaid_adjustment",
  {
    live: boolean("live").notNull(),
    externalId: text("external_id").notNull(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => prepaidOrder.id),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    kind: text("kind").notNull(),
    amount: integer("amount_cents").notNull(),
    state: text("state").notNull(),
    createdAt: created(),
  },
  (t) => [
    primaryKey({ columns: [t.live, t.externalId] }),
    index("prepaid_adjustment_order_idx").on(t.orderId),
    check(
      "prepaid_adjustment_valid",
      sql`${t.amount}>0 AND ${t.kind} IN ('dispute','refund') AND ${t.state} IN ('pending','succeeded','failed')`,
    ),
  ],
);

export const prepaidLedger = pgTable(
  "prepaid_ledger",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => prepaidOrder.id),
    kind: text("kind").notNull(),
    reference: text("reference").notNull(),
    units: atomic("units").notNull(),
    createdAt: created(),
  },
  (t) => [
    unique().on(t.orderId, t.kind, t.reference),
    check(
      "prepaid_ledger_values",
      sql`(${t.kind} IN ('grant','refund_return','adjustment_return') AND ${t.units}>0) OR (${t.kind} IN ('consumption','refund','adjustment') AND ${t.units}<0)`,
    ),
  ],
);

// A pseudonymous tombstone stops a request authenticated before deletion from adopting a new answer.
export const prepaidClosedWallet = pgTable(
  "prepaid_closed_wallet",
  {
    live: boolean("live").notNull(),
    ownerKey: text("owner_key").notNull(),
  },
  (t) => [primaryKey({ columns: [t.live, t.ownerKey] })],
);

// These grants carry service windows and an invoice reference. Cash refunds only apply to prepaid_order.
export const prepaidSubscriptionOwner = pgTable(
  "prepaid_subscription_owner",
  {
    live: boolean("live").notNull(),
    subscriptionId: text("subscription_id").notNull(),
    userId: text("user_id").notNull(),
    customerId: text("customer_id").notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.live, t.subscriptionId] }),
    index("prepaid_subscription_user_idx").on(t.live, t.userId),
  ],
);

export const prepaidSubscriptionGrant = pgTable(
  "prepaid_subscription_grant",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    live: boolean("live").notNull(),
    subscriptionId: text("subscription_id").notNull(),
    invoiceId: text("invoice_id").notNull(),
    invoiceStart: timestamp("invoice_starts_at", { withTimezone: true }).notNull(),
    priceId: text("price_id").notNull(),
    plan: text("plan").notNull(),
    start: timestamp("starts_at", { withTimezone: true }).notNull(),
    end: timestamp("expires_at", { withTimezone: true }).notNull(),
    points: atomic("points").notNull(),
    createdAt: created(),
  },
  (t) => [
    foreignKey({
      name: "prepaid_grant_owner_fk",
      columns: [t.live, t.subscriptionId],
      foreignColumns: [prepaidSubscriptionOwner.live, prepaidSubscriptionOwner.subscriptionId],
    }),
    unique("prepaid_grant_period_unique").on(t.live, t.subscriptionId, t.invoiceStart, t.start),
    unique("prepaid_grant_invoice_unique").on(t.live, t.invoiceId, t.start),
    check("prepaid_grant_window", sql`${t.points}>0 AND ${t.invoiceStart}<=${t.start} AND ${t.start}<${t.end}`),
  ],
);

export const prepaidSubscriptionAllocation = pgTable(
  "prepaid_subscription_allocation",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => prepaidRun.id),
    grantId: uuid("grant_id").notNull(),
    reserved: atomic("reserved").notNull(),
    charged: atomic("charged").notNull().default("0"),
    sequence: integer("sequence").notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.grantId] }),
    foreignKey({
      name: "prepaid_allocation_grant_fk",
      columns: [t.grantId],
      foreignColumns: [prepaidSubscriptionGrant.id],
    }),
    index("prepaid_allocation_grant_idx").on(t.grantId),
    check("prepaid_allocation_values", sql`${t.reserved}>0 AND ${t.charged}>=0 AND ${t.charged}<=${t.reserved}`),
  ],
);
