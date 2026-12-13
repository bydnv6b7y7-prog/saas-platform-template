import { createHash } from "node:crypto";
import { and, db, eq, inArray, sql } from "@northwind/db";
import { reportBatch, reportEntry } from "@northwind/db/schema/admin-reporting";
import { reportDay, SALES_ZONE } from "@northwind/env/admin-reporting";

import { serverAnalytics } from "../analytics";

export type Entry = typeof reportEntry.$inferInsert;
export type ReportDb = typeof db;
export const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

export function majorAmount(units: number, precision: number) {
  if (!Number.isSafeInteger(units) || units <= 0 || !Number.isInteger(precision) || precision < 0 || precision > 6) {
    throw new Error("Invalid payment amount");
  }
  if (!precision) return String(units);
  const digits = String(units).padStart(precision + 1, "0");
  return `${digits.slice(0, -precision)}.${digits.slice(-precision)}`;
}

export async function savePayment(
  database: ReportDb, entry: Entry, capture: boolean,
  purchaseType: "initial" | "renewal" | "unknown" = "unknown",
) {
  const { source, userId, channel, occurredAt, product, scope, reference } = entry;
  if (!occurredAt || source === "apple" || occurredAt.getTime() > Date.now() ||
    entry.day !== reportDay(occurredAt, SALES_ZONE)) throw new Error("Invalid payment time");
  const saved = await database.insert(reportEntry).values(entry)
    .onConflictDoUpdate({
      target: [reportEntry.source, reportEntry.scope, reportEntry.live, reportEntry.reference],
      // A late invoice may classify a charge previously missing its invoice link.
      // Ownership on settled entries is immutable, including a deletion tombstone.
      setWhere: sql`${reportEntry.kind} = 'gap' and excluded.kind <> 'gap'`,
      set: { channel, product, kind: entry.kind, amount: entry.amount, currency: entry.currency,
        reason: entry.reason ?? null, original: entry.original ?? null, userId: userId ?? null,
        day: entry.day, occurredAt, recordedAt: new Date() },
    }).returning({ reference: reportEntry.reference });
  if (capture && entry.live && entry.kind === "sale" && saved.length && userId && channel !== "unknown") {
    serverAnalytics.payment({
      userId, key: [source, scope, reference].join("/"), occurredAt,
      properties: { channel, product, event_source: source === "stripe" ? "stripe_webhook" : "app_store", purchase_type: purchaseType },
    });
  }
  return saved.length > 0;
}

// Compare immutable customer-facing values, excluding identity (which is erased on deletion).
export function movementEvidence(entry: Entry) {
  const amount = entry.amount?.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  return JSON.stringify([entry.reference, entry.original, entry.kind, entry.channel, entry.product,
    amount, entry.currency, entry.occurredAt?.toISOString()]);
}

export async function publishBatch(database: ReportDb, batch: typeof reportBatch.$inferInsert, entries: Entry[] = []) {
  const { source, scope, day } = batch;
  if (day >= reportDay(new Date(), SALES_ZONE)) throw new Error("Only completed sales days may be published");
  const receipt = await database.transaction(async (tx) => {
    // Serialize replacements on one report date, including the first insert.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${[source, scope, day].join("/")}, 0))`);
    const [current] = await tx.select().from(reportBatch).where(and(
      eq(reportBatch.source, source), eq(reportBatch.scope, scope), eq(reportBatch.day, day), eq(reportBatch.active, true),
    ));
    const stripeDay = and(eq(reportEntry.source, "stripe"), eq(reportEntry.live, true),
      eq(reportEntry.scope, scope), eq(reportEntry.day, day));
    if (source === "stripe") {
      const actual = await tx.select().from(reportEntry).where(stripeDay).for("update");
      const expected = entries.map(movementEvidence).sort();
      const observed = actual.map(movementEvidence).sort();
      if (entries.some((row) => row.kind === "gap" || row.scope !== scope || row.source !== source || row.day !== day || !row.live) ||
        expected.length !== observed.length || observed.some((value, index) => expected[index] !== value)) {
        // A previously closed day is no longer reconciled. Commit the invalidation before reporting the failure.
        if (current) await tx.update(reportBatch).set({ active: false }).where(eq(reportBatch.id, current.id));
        return null;
      }
    }
    if (current?.digest === batch.digest && current.format === batch.format) return { id: current.id, changed: false };
    if (current) {
      await tx.update(reportBatch).set({ active: false }).where(eq(reportBatch.id, current.id));
      if (source === "apple") await tx.delete(reportEntry).where(eq(reportEntry.batchId, current.id));
    }
    const [created] = await tx.insert(reportBatch).values(batch).returning({ id: reportBatch.id });
    for (let i = 0; i < entries.length; i += 500) {
      const chunk = entries.slice(i, i + 500);
      if (source === "stripe") {
        // Bind exactly the checked keys. A concurrent or late webhook remains unverified.
        await tx.update(reportEntry).set({ batchId: created!.id })
          .where(and(stripeDay, inArray(reportEntry.reference, chunk.map((item) => item.reference))));
        continue;
      }
      await tx.insert(reportEntry).values(chunk.map((row) => ({
        ...row, batchId: created!.id, scope, day, source, live: true,
      })));
    }
    return { id: created!.id, changed: true };
  });
  if (!receipt) throw new Error("Stripe movements and local sales differ. Review this day before publishing.");
  return receipt;
}
