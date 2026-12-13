import { sql } from "drizzle-orm";
import { boolean, check, date, index, integer, numeric, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { user } from "./auth";

const instant = (name: string) => timestamp(name, { withTimezone: true });

/** Keep the anonymous cohort after deletion. A missing subject cannot be joined to payments. */
export const registrationFact = pgTable("registration_fact", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").unique().references(() => user.id, { onDelete: "set null" }),
  createdAt: instant("created_at").notNull(),
  verifiedAt: instant("verified_at"),
  live: boolean("live").notNull(),
  internal: boolean("internal").notNull(),
  analyticsEligible: boolean("analytics_eligible").notNull().default(false),
  origin: text("origin").$type<"self" | "managed" | "unknown">().notNull(),
  method: text("method"),
  platform: text("platform").$type<"web" | "native" | "unknown">().notNull(),
}, (t) => [
  index("registration_fact_cohort_idx").on(t.live, t.origin, t.createdAt),
  check("registration_fact_origin", sql`${t.origin} in ('self', 'managed', 'unknown')`),
]);

/** A coverage declaration belongs to exactly one account, upstream source and Pacific day.
 * Corrections supersede a batch without erasing its checksum or time. */
export const reportBatch = pgTable("report_batch", {
  id: uuid("id").primaryKey().defaultRandom(),
  source: text("source").$type<"stripe" | "apple">().notNull(),
  scope: text("scope").notNull(),
  day: date("day").notNull(),
  digest: text("digest").notNull(),
  format: text("format").notNull(),
  rows: integer("rows").notNull(),
  active: boolean("active").notNull().default(true),
  importedAt: instant("imported_at").defaultNow().notNull(),
}, (t) => [
  uniqueIndex("report_batch_active_day").on(t.source, t.scope, t.day).where(sql`${t.active}`),
]);

/** Positive major-unit magnitudes. Only report rows and Stripe charges affect sales.
 * Signed StoreKit transactions are a different projection used only for user attribution. */
export const reportEntry = pgTable("report_entry", {
  source: text("source").$type<"stripe" | "apple" | "storekit">().notNull(),
  scope: text("scope").notNull(),
  live: boolean("live").notNull(),
  reference: text("reference").notNull(),
  original: text("original"),
  channel: text("channel").$type<"subscription" | "pack" | "apple" | "unknown">().notNull(),
  product: text("product").notNull(),
  kind: text("kind").$type<"sale" | "refund" | "reversal" | "dispute" | "gap">().notNull(),
  amount: numeric("amount", { precision: 30, scale: 6 }),
  currency: text("currency"),
  day: date("day").notNull(),
  occurredAt: instant("occurred_at"),
  userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
  batchId: uuid("batch_id").references(() => reportBatch.id),
  reason: text("reason"),
  recordedAt: instant("recorded_at").defaultNow().notNull(),
}, (t) => [
  primaryKey({ columns: [t.source, t.scope, t.live, t.reference] }),
  index("report_entry_sales_idx").on(t.live, t.scope, t.day, t.channel, t.currency),
  index("report_entry_owner_idx").on(t.userId, t.occurredAt),
  index("report_entry_origin_idx").on(t.original),
  check("report_entry_amount", sql`${t.kind} = 'gap' or (${t.amount} is not null and ${t.amount} > 0 and ${t.currency} is not null and ${t.currency} ~ '^[A-Z]{3}$')`),
  check("report_entry_origin", sql`(${t.source} = 'apple' and ${t.userId} is null and ${t.batchId} is not null and ${t.occurredAt} is null)
    or (${t.source} in ('stripe', 'storekit') and ${t.occurredAt} is not null)`),
]);

/** Restricted external references, never returned in the support queue. */
export const cleanupReview = pgTable("cleanup_review", {
  id: uuid("id").primaryKey().defaultRandom(),
  service: text("service").$type<"stripe" | "posthog" | "assistant">().notNull(),
  reference: text("reference").notNull(),
  project: text("project"),
  personUuid: uuid("person_uuid"),
  // A local row may back multiple Checkout sessions. Separate the short-lived
  // evidence of deletion from idempotency for each real Stripe subscription.
  checkoutProof: text("checkout_proof").unique(),
  cancellationKey: text("cancellation_key").unique(),
  state: text("state").$type<"pending" | "failed" | "queued" | "unmatched" | "verified" | "expired">().notNull(),
  createdAt: instant("created_at").defaultNow().notNull(),
  resolvedAt: instant("resolved_at"),
}, (t) => [
  index("cleanup_review_open_idx").on(t.service, t.createdAt).where(sql`${t.resolvedAt} is null`),
]);
