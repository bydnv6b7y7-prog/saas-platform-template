import type { BetterAuthPlugin } from "better-auth";
import { deleteSessionCookie } from "better-auth/cookies";
import { APIError, createAuthEndpoint, sensitiveSessionMiddleware } from "better-auth/api";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { createHash } from "node:crypto";
import { z } from "zod";

import { adminAuditLog } from "@northwind/db/schema/admin-audit";
import { cleanupReview } from "@northwind/db/schema/admin-reporting";
import { adminAccess, lockAdminPair, type AdminUserAuditEntry } from "./admin";
import { pausePersonalAnalytics, releaseAnalyticsPause } from "./analytics";
import { db } from "@northwind/db";
import { session, subscription, user, verification } from "@northwind/db/schema/auth";
import { usageBuckets } from "@northwind/db/schema/usage";
import { deletionReceipt } from "./admin-user-contract";
import type { DeletePerson } from "./posthog-deletion";
export { createPostHogPersonDeleter } from "./posthog-deletion";

import type { SendEmail } from "./email";
import { cancellationKey, checkoutProof, openCheckoutReference } from "./stripe-deletion";
import type { StripeBillingService } from "./stripe-billing";
import { BRAND_NAME, IDENTIFIER_PREFIX } from "@northwind/env/brand";

/**
 * Self-service account deletion (App Store guideline 5.1.1(v)) and the shared
 * routine behind admin removal. The user-row delete is the only atomic commit
 * point; every external side effect (Stripe, conversations, PostHog, email)
 * is best-effort so cleanup failures never keep a deleted account alive.
 */

export type DeletedAccountFacts = {
  userId: string;
  stripeCancelled: string[];
  stripeCancelFailures: string[];
  posthogDeletionRequested: boolean;
  posthogState: "unconfigured" | "failed" | "queued" | "unmatched";
  conversationCleanup: "done" | "skipped" | "failed";
  emailSent: boolean;
};

export type AccountDeletionDeps = {
  stripe: Pick<StripeBillingService, "configured" | "cancelSubscriptionAtPeriodEnd">;
  sendEmail: SendEmail | null;
  secret: string;
  posthogProject?: string;
  deletePostHogPerson: DeletePerson | null;
  /** Overrides the shared database client (isolated test databases). */
  db?: AccountDeletionDatabase;
};

export type AccountDeletionService = {
  deleteUserAccount: (userId: string, audit?: AdminUserAuditEntry, sessionId?: string) => Promise<DeletedAccountFacts>;
  plugin: BetterAuthPlugin;
};

/**
 * Structural subset of the drizzle client (bun-sql and node-postgres
 * instances differ only in generic query-result typing).
 */
export type AccountDeletionDatabase = Pick<
  typeof db,
  "select" | "delete" | "transaction" | "update"
>;

class AccountDeletionError extends Error {
  readonly code = "USER_NOT_FOUND";

  constructor(userId: string) {
    super(`User ${userId} does not exist.`);
    this.name = "AccountDeletionError";
  }
}

type ConversationHooks = {
  deleteConversationHistory: (userId: string) => Promise<void>;
};

// Registered by the server process (apps/server); mirrors appStoreBilling.onEvent.
let conversationHooks: ConversationHooks | undefined;

export function registerAccountDeletionHooks(hooks: ConversationHooks): void {
  conversationHooks = hooks;
}

/**
 * Pseudonymous usage subject hash. Kept byte-identical to
 * packages/api/src/usage.ts `privacyHash`; packages/auth may not import
 * packages/api (scripts/check-platform-boundaries.ts).
 */
export function usageSubjectHash(userId: string, secret: string): string {
  return createHash("sha256").update(`${secret}:${userId}`).digest("hex");
}

export function verificationIdentifiersForEmail(email: string): string[] {
  const identity = createHash("sha256").update(email).digest("hex");
  return [
    `email-verification-otp-${email}`,
    `${IDENTIFIER_PREFIX}:email-otp:operation:${identity}`,
    `${IDENTIFIER_PREFIX}:email-otp:cooldown:${identity}`,
  ];
}

const ACTIVE_STRIPE_STATUSES = ["active", "trialing", "past_due", "incomplete", "unpaid", "paused"] as const;

function log(
  level: "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown> = {},
): void {
  const line = JSON.stringify({ level, event, ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
}

function deletionEmail(email: string, facts: DeletedAccountFacts) {
  const subject = `Your ${BRAND_NAME} account has been deleted`;
  const paragraphs = [
    subject,
    "Sign-in credentials and sessions were removed. Required billing records are retained.",
    facts.stripeCancelled.length ? `Card subscriptions scheduled to stop at period end — ${facts.stripeCancelled.length}.` : "",
    facts.stripeCancelFailures.length ? "Some card cancellations could not be confirmed. Contact support to prevent further renewals." : "",
    "If you subscribed through Apple, manage that subscription in the App Store to stop renewals.",
    "Contact support immediately if you did not request this deletion.",
  ].filter(Boolean);
  return { to: email, subject, text: paragraphs.join("\n\n"), html: paragraphs.map((line) => `<p>${line}</p>`).join("") };
}

export function createAccountDeletion(deps: AccountDeletionDeps): AccountDeletionService {
  const database = deps.db ?? db;

  async function deleteUserAccount(userId: string, audit?: AdminUserAuditEntry, sessionId?: string, confirmedEmail?: string): Promise<DeletedAccountFacts> {
    await pausePersonalAnalytics(userId);
    try {
      return await removeAccount(userId, audit, sessionId, confirmedEmail);
    } finally {
      releaseAnalyticsPause(userId);
    }
  }

  async function removeAccount(userId: string, audit?: AdminUserAuditEntry, sessionId?: string, confirmedEmail?: string): Promise<DeletedAccountFacts> {
    const facts: DeletedAccountFacts = {
      userId, stripeCancelled: [], stripeCancelFailures: [],
      posthogDeletionRequested: false, posthogState: "unconfigured",
      conversationCleanup: "skipped", emailSent: false,
    };
    const hooks = conversationHooks;
    // Commit all local state and minimal recovery references together. No Stripe
    // call or irreversible history cleanup is allowed before this commit.
    const { email, tasks } = await database.transaction(async (tx) => {
      const pair = await lockAdminPair(tx, audit?.actorId ?? userId, userId, sessionId);
      if (!pair) throw new AccountDeletionError(userId);
      const { actor, target } = pair;
      if (audit && (audit.resourceId !== userId || audit.action !== "delete" ||
        !adminAccess.targetPermissions(actor, target).delete)) {
        throw new APIError("FORBIDDEN", { message: "Access changed. Refresh and try again." });
      }
      if (confirmedEmail && confirmedEmail !== target.email.toLowerCase()) {
        throw new APIError("BAD_REQUEST", { message: "The email you entered does not match this account." });
      }
      const subscriptions = await tx.select({
        local: subscription.id, id: subscription.stripeSubscriptionId, status: subscription.status,
        customer: subscription.stripeCustomerId, stopping: subscription.cancelAtPeriodEnd,
      }).from(subscription).where(eq(subscription.referenceId, userId)).for("update");
      const tasks: (typeof cleanupReview.$inferInsert & { id: string })[] = [];
      for (const row of subscriptions) {
        const reference = !row.id || row.status === "incomplete" ? openCheckoutReference(row.local) : row.id;
        const proof = row.customer ? checkoutProof(row.local, userId, row.customer) : null;
        const needsStop = !row.stopping && ACTIVE_STRIPE_STATUSES.some((status) => row.status === status);
        if (!needsStop && !proof) continue;
        tasks.push({ id: crypto.randomUUID(), service: "stripe",
          state: needsStop ? "pending" : "verified", reference: needsStop ? reference : "",
          resolvedAt: needsStop ? null : new Date(), checkoutProof: proof,
          cancellationKey: row.id && !reference.startsWith("checkout:") ? cancellationKey(row.id) : null,
        });
      }
      if (hooks) tasks.push({ id: crypto.randomUUID(), service: "assistant", state: "pending", reference: userId });
      if (deps.deletePostHogPerson) tasks.push({ id: crypto.randomUUID(), service: "posthog", state: "pending", reference: userId, project: deps.posthogProject });
      if (tasks.length) await tx.insert(cleanupReview).values(tasks);
      await tx.delete(verification).where(inArray(verification.identifier, verificationIdentifiersForEmail(target.email)));
      await tx.delete(usageBuckets).where(eq(usageBuckets.subjectHash, usageSubjectHash(userId, deps.secret)));
      await tx.delete(session).where(eq(session.impersonatedBy, userId));
      await tx.delete(user).where(eq(user.id, userId));
      if (audit) await tx.insert(adminAuditLog).values({
        ...audit, id: crypto.randomUUID(), metadata: { outcome: "succeeded" },
        before: { role: target.role, emailVerified: target.emailVerified, banned: target.banned },
      });
      return { email: target.email, tasks };
    });

    for (const task of tasks) {
      if (task.resolvedAt) continue;
      if (task.service === "stripe" && task.reference.startsWith("checkout:")) {
        // No provider subscription to stop yet. A later signed event will reconcile this task.
        facts.stripeCancelFailures.push(task.reference);
        continue;
      }
      let state: typeof cleanupReview.$inferSelect.state = "failed";
      try {
        if (task.service === "stripe") {
          if (!deps.stripe.configured) throw new Error("Billing unavailable");
          await deps.stripe.cancelSubscriptionAtPeriodEnd(task.reference);
          facts.stripeCancelled.push(task.reference);
          state = "verified";
        } else if (task.service === "assistant" && hooks) {
          await hooks.deleteConversationHistory(userId);
          facts.conversationCleanup = "done";
          state = "verified";
        } else if (task.service === "posthog" && deps.deletePostHogPerson) {
          state = await deps.deletePostHogPerson(userId, async (personUuid) => {
            await database.update(cleanupReview).set({ personUuid }).where(eq(cleanupReview.id, task.id));
          });
          facts.posthogState = state;
          facts.posthogDeletionRequested = state === "queued";
        }
      } catch (error) {
        if (task.service === "stripe") facts.stripeCancelFailures.push(task.reference);
        if (task.service === "assistant") facts.conversationCleanup = "failed";
        if (task.service === "posthog") facts.posthogState = "failed";
        log("error", "account_deletion.cleanup_failed", {
          service: task.service, error: { errorName: error instanceof Error ? error.name : "UnknownError" },
        });
      }
      // A crash or failed state update leaves a pending task for reconciliation.
      await database.update(cleanupReview).set(state === "verified"
        ? { state, reference: "", resolvedAt: new Date() } : { state })
        .where(and(eq(cleanupReview.id, task.id), isNull(cleanupReview.resolvedAt)))
        .catch(() => log("error", "account_deletion.unconfirmed_task_update", { service: task.service }));
    }
    if (audit && tasks.length) {
      await database.transaction(async (tx) => {
        await tx.insert(adminAuditLog).values({
          id: crypto.randomUUID(), actorId: audit.actorId, resourceId: userId,
          resourceType: "user", action: "deletion_cleanup",
          metadata: { scheduled: facts.stripeCancelled.length, unconfirmed: facts.stripeCancelFailures.length,
            posthog: facts.posthogState, assistant: facts.conversationCleanup },
        });
      }).catch(() => log("error", "account_deletion.unconfirmed_cleanup_audit"));
    }

    // Confirmation email, best-effort, after the account is really gone.
    if (deps.sendEmail) {
      try {
        await deps.sendEmail(deletionEmail(email, facts));
        facts.emailSent = true;
      } catch {
        log("error", "account_deletion.email_send_failed");
      }
    }

    log("info", "account_deletion.completed", {
      stripeCancelled: facts.stripeCancelled.length,
      stripeCancelFailures: facts.stripeCancelFailures.length,
      posthogState: facts.posthogState,
      conversationCleanup: facts.conversationCleanup,
      emailSent: facts.emailSent,
    });
    return facts;
  }

  const plugin = {
    id: "account-deletion",
    version: "0.1.0",
    endpoints: {
      deleteAccount: createAuthEndpoint(
        "/account/delete",
        {
          method: "POST",
          // The typed email is UX confirmation; the server re-validates it
          // against the session so the gate is not client-only.
          body: z
            .object({
              email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
            })
            .strict(),
          use: [sensitiveSessionMiddleware],
        },
        async (ctx) => {
          ctx.setHeader("Cache-Control", "no-store");
          if ((ctx.context.session.session as { impersonatedBy?: string }).impersonatedBy) {
            throw new APIError("FORBIDDEN", { message: "Exit impersonation before deleting an account." });
          }
          if (ctx.body.email !== ctx.context.session.user.email.toLowerCase()) {
            throw new APIError("BAD_REQUEST", {
              code: "EMAIL_CONFIRMATION_MISMATCH",
              message: "The email you entered does not match this account.",
            });
          }
          let facts: DeletedAccountFacts;
          try {
            facts = await deleteUserAccount(ctx.context.session.user.id, undefined, ctx.context.session.session.id, ctx.body.email);
          } catch (error) {
            if (error instanceof AccountDeletionError) {
              throw new APIError("NOT_FOUND", {
                code: "USER_NOT_FOUND",
                message: "Account not found.",
              });
            }
            throw error;
          }
          deleteSessionCookie(ctx);
          return ctx.json(deletionReceipt(facts));
        },
      ),
    },
  } satisfies BetterAuthPlugin;

  return { deleteUserAccount, plugin };
}
