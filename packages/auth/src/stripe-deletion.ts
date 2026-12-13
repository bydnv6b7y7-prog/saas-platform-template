import { createHash } from "node:crypto";
import { and, eq, gt, isNull, type db } from "@northwind/db";
import { subscription, user } from "@northwind/db/schema/auth";
import { cleanupReview } from "@northwind/db/schema/admin-reporting";
import type Stripe from "stripe";

export const openCheckoutReference = (localId: string) => "checkout:" + localId;
export const checkoutProof = (local: string, owner: string, customer: string) =>
  createHash("sha256").update(JSON.stringify([local, owner, customer])).digest("hex");
export const cancellationKey = (remote: string) =>
  "deleted-subscription-" + createHash("sha256").update(remote).digest("hex");
const idOf = (item: string | { id: string } | null | undefined) => typeof item === "string" ? item : item?.id;

/** A signed event may complete another Checkout using the same Better Auth
 * row. Bind authority to the deleted owner and customer, never the last remote
 * ID on that mutable row. Each remote subscription gets its own receipt.
 */
export async function reconcileDeletedCheckout(
  database: typeof db, stripe: Pick<Stripe, "subscriptions">, live: boolean, event: Stripe.Event,
) {
  if (event.livemode !== live || event.account) return;
  const object = event.data.object;
  const details = object.object === "invoice" ? object.parent?.subscription_details : null;
  const metadata = object.object === "subscription" || object.object === "checkout.session"
    ? object.metadata : details?.metadata;
  const remote = object.object === "subscription" ? object.id : object.object === "checkout.session" ?
    idOf(object.subscription) : idOf(details?.subscription);
  if (!remote || !metadata?.subscriptionId || !metadata.referenceId || metadata.referenceId !== metadata.userId) return;
  const local = metadata.subscriptionId;
  const [row] = await database.select({ customer: subscription.stripeCustomerId }).from(subscription)
    .leftJoin(user, eq(user.id, subscription.referenceId)).where(and(
      eq(subscription.id, local), eq(subscription.referenceId, metadata.referenceId), isNull(user.id),
    ));
  if (!row?.customer) return;
  const [proof] = await database.select({ id: cleanupReview.id }).from(cleanupReview).where(and(
    eq(cleanupReview.service, "stripe"), gt(cleanupReview.createdAt, new Date(Date.now() - 30 * 86_400_000)),
    eq(cleanupReview.checkoutProof, checkoutProof(local, metadata.referenceId, row.customer)),
  ));
  if (!proof) return;

  const key = cancellationKey(remote);
  const [prior] = await database.select().from(cleanupReview).where(eq(cleanupReview.cancellationKey, key));
  if (prior?.resolvedAt) return;
  let current: Stripe.Subscription;
  try {
    current = await stripe.subscriptions.retrieve(remote);
  } catch {
    if (!prior) await database.insert(cleanupReview)
      .values({ service: "stripe", reference: remote, state: "failed", cancellationKey: key })
      .onConflictDoNothing({ target: cleanupReview.cancellationKey });
    throw new Error("Could not verify the deleted account's subscription");
  }
  if (current.livemode !== live || current.id !== remote || idOf(current.customer) !== row.customer ||
    current.metadata?.subscriptionId !== local || current.metadata.userId !== metadata.userId ||
    current.metadata.referenceId !== metadata.referenceId || current.status === "incomplete") return;
  const [receipt] = prior ? [prior] : await database.insert(cleanupReview)
    .values({ service: "stripe", reference: remote, state: "pending", cancellationKey: key })
    .onConflictDoNothing({ target: cleanupReview.cancellationKey }).returning();
  if (!receipt) return;
  try {
    if (!current.cancel_at_period_end && current.status !== "canceled" && current.status !== "incomplete_expired") {
      const response = await stripe.subscriptions.update(remote, { cancel_at_period_end: true }, { idempotencyKey: key });
      if (response.id !== remote || response.livemode !== live || idOf(response.customer) !== row.customer ||
        (!response.cancel_at_period_end && response.status !== "canceled")) {
        throw new Error("Checkout cancellation not confirmed");
      }
    }
    await database.transaction(async (tx) => {
      const done = { state: "verified" as const, reference: "", resolvedAt: new Date() };
      await tx.update(cleanupReview).set(done).where(and(eq(cleanupReview.id, receipt.id), isNull(cleanupReview.resolvedAt)));
      await tx.update(cleanupReview).set(done).where(and(eq(cleanupReview.id, proof.id),
        eq(cleanupReview.reference, openCheckoutReference(local)), isNull(cleanupReview.resolvedAt)));
    });
  } catch (error) {
    await database.update(cleanupReview).set({ state: "failed" })
      .where(and(eq(cleanupReview.id, receipt.id), isNull(cleanupReview.resolvedAt)));
    throw error;
  }
}
