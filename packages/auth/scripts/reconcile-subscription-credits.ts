import { stripeBilling } from "../src";
import { closeDb, rawQuery } from "@northwind/db";
import { env } from "@northwind/env/server";

async function main(args: string[]) {
  if (args.length === 2 && args[0] === "--subscription" && /^sub_[a-zA-Z0-9]+$/.test(args[1] ?? "")) {
    await stripeBilling.reconcileSubscriptionCredits(args[1]!);
    console.log("Reconciled one Stripe subscription.");
    return;
  }
  if (args.length !== 1 || args[0] !== "--all") {
    throw new Error("Pass --subscription sub_… or --all");
  }
  if (!stripeBilling.configured) throw new Error("Stripe billing is not configured");
  if (!env.SUBSCRIPTION_MONTHLY_POINTS) throw new Error("Monthly points are not configured");
  let cursor = "";
  let count = 0;
  let failures = 0;
  for (;;) {
    const { rows } = await rawQuery<{ id: string }>(`
      SELECT s.stripe_subscription_id AS id FROM subscription s
      JOIN "user" u ON u.id = s.reference_id AND u.stripe_customer_id = s.stripe_customer_id
      WHERE s.stripe_subscription_id > $1 ORDER BY s.stripe_subscription_id LIMIT 100`, [cursor]);
    if (!rows.length) break;
    for (const { id } of rows) {
      try {
        await stripeBilling.reconcileSubscriptionCredits(id);
        count++;
      } catch {
        failures++;
        console.error("Reconciliation failed for", id);
      }
      cursor = id;
    }
  }
  console.log("Reconciled Stripe subscriptions:", count);
  if (failures) throw new Error(`Failed subscriptions: ${failures}. Retry after correcting the reported records.`);
}

try {
  await main(process.argv.slice(2));
} finally {
  await closeDb();
}
