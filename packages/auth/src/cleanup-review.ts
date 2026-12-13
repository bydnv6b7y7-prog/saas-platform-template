import { and, eq, isNull, lt, ne, type db } from "@northwind/db";
import { cleanupReview } from "@northwind/db/schema/admin-reporting";
import { subscription } from "@northwind/db/schema/auth";
import type { PostHogDeletionConfiguration } from "@northwind/env/posthog";
import type Stripe from "stripe";

import { cancellationKey, checkoutProof } from "./stripe-deletion";
import { checkPostHogDeletion } from "./posthog-deletion";

const day = 86_400_000;
type Dependencies = {
  posthog: PostHogDeletionConfiguration;
  stripe: Pick<Stripe, "subscriptions"> | null;
  live: boolean | null;
  request?: Parameters<typeof checkPostHogDeletion>[2];
};

/** Read provider evidence only. Never retry a payment, cancellation or erasure. */
export async function reviewCleanup(database: typeof db, deps: Dependencies, now = new Date()) {
  const counts = { verified: 0, pending: 0, failed: 0, expired: 0 };
  const cutoff = new Date(now.getTime() - 30 * day);
  const expired = await database.update(cleanupReview)
    .set({ reference: "", personUuid: null, project: null, checkoutProof: null, cancellationKey: null, state: "expired" })
    .where(and(isNull(cleanupReview.resolvedAt), ne(cleanupReview.state, "expired"), lt(cleanupReview.createdAt, cutoff)))
    .returning({ id: cleanupReview.id });
  counts.expired = expired.length;
  await database.delete(cleanupReview).where(lt(cleanupReview.resolvedAt, cutoff));
  const tasks = await database.select().from(cleanupReview).where(and(
    isNull(cleanupReview.resolvedAt), ne(cleanupReview.state, "expired"),
  ));
  for (const task of tasks) {
    try {
      let verified = false;
      if (task.service === "posthog" && task.personUuid && deps.posthog.configured &&
        deps.posthog.projectId === task.project && task.createdAt.getTime() + day <= now.getTime()) {
        verified = await checkPostHogDeletion(deps.posthog, {
          reference: task.reference, personUuid: task.personUuid, createdAt: task.createdAt,
        }, deps.request);
      } else if (task.service === "stripe" && deps.stripe) {
        const local = task.reference.startsWith("checkout:");
        const [order] = await database.select().from(subscription).where(local
          ? eq(subscription.id, task.reference.slice("checkout:".length))
          : eq(subscription.stripeSubscriptionId, task.reference));
        const remote = local ? order?.stripeSubscriptionId : task.reference;
        if (remote && (local || task.cancellationKey === cancellationKey(remote))) {
          const current = await deps.stripe.subscriptions.retrieve(remote);
          const customer = typeof current.customer === "string" ? current.customer : current.customer.id;
          const { subscriptionId, referenceId, userId } = current.metadata ?? {};
          // A newer Checkout can replace the remote ID on the Better Auth row.
          const proof = subscriptionId && referenceId && referenceId === userId &&
            (await database.select({ id: cleanupReview.id }).from(cleanupReview).where(
              eq(cleanupReview.checkoutProof, checkoutProof(subscriptionId, referenceId, customer)),
            ))[0];
          verified = current.id === remote && current.livemode === deps.live &&
            (customer === order?.stripeCustomerId || !!proof) &&
            (current.cancel_at_period_end || current.status === "canceled" || current.status === "incomplete_expired");
        }
      }
      if (!verified) { counts.pending++; continue; }
      const result = await database.update(cleanupReview)
        .set({ reference: "", personUuid: null, project: null, state: "verified", resolvedAt: now })
        .where(and(eq(cleanupReview.id, task.id), isNull(cleanupReview.resolvedAt), eq(cleanupReview.reference, task.reference)))
        .returning({ id: cleanupReview.id });
      counts.verified += result.length;
    } catch {
      counts.failed++;
    }
  }
  return counts;
}
