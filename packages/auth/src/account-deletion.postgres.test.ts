import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { applyAllMigrations, connectTestDatabase } from "@northwind/db/testing";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { eq } from "drizzle-orm";

import * as authSchema from "@northwind/db/schema/auth";
import { usageBuckets } from "@northwind/db/schema/usage";
import { iapAccount, iapSubscription } from "@northwind/db/schema/iap";

import {
  createAccountDeletion,
  registerAccountDeletionHooks,
  usageSubjectHash,
} from "./account-deletion";
import { cleanupReview } from "@northwind/db/schema/admin-reporting";
import { reviewCleanup } from "./cleanup-review";
import { reconcileDeletedCheckout } from "./stripe-deletion";
import type Stripe from "stripe";
import { createAdminAccess } from "./admin";
import { createEmailVerificationOptions } from "./email-verification";
import type { EmailMessage, SendEmail } from "./email";

const url = process.env.ACCOUNT_DELETION_TEST_DATABASE_URL;
if (url) {
  const parsed = new URL(url);
  if (
    !["127.0.0.1", "localhost"].includes(parsed.hostname) ||
    parsed.pathname !== "/northwind_account_deletion_test"
  ) {
    throw new Error(
      "Use only the dedicated local northwind_account_deletion_test database",
    );
  }
}

(url ? describe : describe.skip)(
  "account deletion / real PostgreSQL migrations",
  () => {
    if (!url) return;
    const { pool, db: database } = connectTestDatabase(url);
    const suffix = crypto.randomUUID();
    const password = "PostgresFixturePassword123!";
    const baseURL = "http://localhost:4299";
    const secret =
      "isolated-account-deletion-postgres-secret-with-32-chars";

    const stripeCancels: string[] = [];
    const stripeFailures = new Set<string>();
    const sentEmails: EmailMessage[] = [];
    const postHogDeletions: string[] = [];

    const sendEmail: SendEmail = async (message) => {
      sentEmails.push(message);
    };
    const deletion = createAccountDeletion({
      stripe: {
        configured: true,
        async cancelSubscriptionAtPeriodEnd(stripeSubscriptionId) {
          if (stripeFailures.has(stripeSubscriptionId)) {
            throw new Error("stripe unavailable");
          }
          stripeCancels.push(stripeSubscriptionId);
        },
      },
      sendEmail,
      secret,
      deletePostHogPerson: async (distinctId) => {
        postHogDeletions.push(distinctId);
        return "queued";
      },
      db: database,
    });

    const verification = createEmailVerificationOptions(async () => {});
    const auth = betterAuth({
      ...verification,
      database: drizzleAdapter(database, {
        provider: "pg",
        schema: authSchema,
      }),
      baseURL,
      secret,
      plugins: [
        createAdminAccess("", {
          onDeleteUser: deletion.deleteUserAccount,
        }).betterAuthPlugin(),
        deletion.plugin,
        ...verification.plugins,
      ],
      rateLimit: { enabled: false },
      logger: { disabled: true },
    });

    const call = (path: string, body?: object, cookie?: string) =>
      auth.handler(
        new Request(`${baseURL}/api/auth/${path}`, {
          method: body ? "POST" : "GET",
          headers: {
            "Content-Type": "application/json",
            Origin: baseURL,
            ...(cookie ? { Cookie: cookie } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );

    const signUpVerified = async (email: string) => {
      expect(
        (
          await call("sign-up/email", { email, password, name: "Fixture" })
        ).status,
      ).toBe(200);
      const [account] = await database
        .update(authSchema.user)
        .set({ emailVerified: true })
        .where(eq(authSchema.user.email, email))
        .returning();
      return account!;
    };

    const signIn = async (email: string) => {
      const response = await call("sign-in/email", { email, password });
      expect(response.status).toBe(200);
      const cookie = response.headers
        .getSetCookie()
        .find((value) => value.startsWith("better-auth.session_token="))
        ?.split(";")[0];
      expect(cookie).toBeTruthy();
      return cookie!;
    };

    const seedSubscription = async (userId: string, stripeSubscriptionId: string) => {
      await database.insert(authSchema.subscription).values({
        id: crypto.randomUUID(),
        plan: "pro",
        referenceId: userId,
        stripeCustomerId: `cus_${suffix}`,
        stripeSubscriptionId,
        status: "active",
      });
    };

    const seedIapRows = async (userId: string) => {
      const appAccountToken = crypto.randomUUID();
      await database.insert(iapAccount).values({
        id: crypto.randomUUID(),
        bundleId: iapBundleId,
        userId,
        appAccountToken,
      });
      await database.insert(iapSubscription).values({
        id: crypto.randomUUID(),
        bundleId: iapBundleId,
        environment: "Sandbox",
        originalTransactionId: `txn-${suffix}`,
        userId,
        claimedAt: new Date(),
      });
      return iapBundleId;
    };

    const emails = {
      checkout: `checkout-${suffix}@example.invalid`,
      operator: `operator-${suffix}@example.invalid`,
      selfService: `self-${suffix}@example.invalid`,
      stripeFailure: `stripe-fail-${suffix}@example.invalid`,
      adminTarget: `admin-target-${suffix}@example.invalid`,
    };
    const iapBundleId = `com.example.${suffix}`;

    beforeAll(async () => {
      await applyAllMigrations(pool);
    });

    afterAll(async () => {
      try {
        await database
          .delete(iapSubscription)
          .where(eq(iapSubscription.bundleId, iapBundleId));
        await database
          .delete(iapAccount)
          .where(eq(iapAccount.bundleId, iapBundleId));
        await database
          .delete(authSchema.subscription)
          .where(eq(authSchema.subscription.stripeCustomerId, `cus_${suffix}`));
        await database
          .delete(authSchema.user)
          .where(eq(authSchema.user.email, emails.operator));
      } finally {
        await pool.end();
      }
    });

    test("only verified, absent PostHog profiles close tasks and unresolved identifiers expire", async () => {
      const now = new Date();
      const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
      const uuid = crypto.randomUUID();
      const payload = { service: "posthog", state: "queued", project: "42", personUuid: uuid,
        createdAt: ago(2), reference: "erased-id" } as const;
      const [queued, mismatch, fresh, old] = await database.insert(cleanupReview).values([
        payload, { ...payload, project: "41" }, { ...payload, createdAt: now }, { ...payload, createdAt: ago(31) },
      ]).returning();
      const deps = {
        posthog: { configured: true, host: "https://example.invalid", projectId: "42", personalApiKey: "test-only" },
        stripe: null, live: null,
        request: async (url: string, init: RequestInit) => {
          expect(init.method).toBe("GET");
          expect(url).toContain("/environments/42/persons/");
          return Response.json({ results: url.includes("deletion_status") ? [{
            person_uuid: uuid, status: "completed", created_at: ago(2).toISOString(),
            delete_verified_at: ago(1).toISOString(),
          }] : [] });
        },
      } as const;
      expect(await reviewCleanup(database, deps, now)).toEqual({ verified: 1, expired: 1, failed: 0, pending: 2 });
      const state = async (id: string) => (await database.select().from(cleanupReview).where(eq(cleanupReview.id, id)))[0];
      expect(await state(queued!.id)).toMatchObject({ state: "verified", reference: "", project: null, personUuid: null });
      expect(await state(old!.id)).toMatchObject({ state: "expired", reference: "", project: null, personUuid: null });
      expect((await state(mismatch!.id))?.state).toBe("queued");
      expect((await state(fresh!.id))?.state).toBe("queued");
      expect((await reviewCleanup(database, deps, now)).verified).toBe(0);
      await reviewCleanup(database, deps, new Date(now.getTime() + 31 * 86_400_000));
      expect(await state(queued!.id)).toBeUndefined();
      for (const task of [mismatch, fresh, old]) await database.delete(cleanupReview).where(eq(cleanupReview.id, task!.id));
    });

    test("self-service deletion validates the typed email then removes the account end to end", async () => {
      const account = await signUpVerified(emails.selfService);
      const cookie = await signIn(emails.selfService);
      await seedSubscription(account.id, `sub_ok_${suffix}`);
      const bundleId = await seedIapRows(account.id);
      await database.insert(authSchema.verification).values({
        id: crypto.randomUUID(),
        identifier: `email-verification-otp-${emails.selfService}`,
        value: "fixture",
        expiresAt: new Date(Date.now() + 60_000),
      });
      await database.insert(usageBuckets).values({
        subjectHash: usageSubjectHash(account.id, secret),
        action: "assistant_request",
        windowSeconds: 60,
        bucketStartedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      });

      const mismatch = await call("account/delete", {
        email: "wrong@example.invalid",
      }, cookie);
      expect(mismatch.status).toBe(400);

      const deleted = await call("account/delete", {
        email: emails.selfService,
      }, cookie);
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toEqual({ success: true, scheduled: 1, unconfirmed: 0 });
      // The session cookie is cleared server-side.
      expect(
        deleted.headers
          .getSetCookie()
          .some((value) => value.includes("better-auth.session_token=")),
      ).toBe(true);

      expect(
        await database
          .select()
          .from(authSchema.user)
          .where(eq(authSchema.user.id, account.id)),
      ).toHaveLength(0);
      expect(
        await database
          .select()
          .from(authSchema.verification)
          .where(
            eq(
              authSchema.verification.identifier,
              `email-verification-otp-${emails.selfService}`,
            ),
          ),
      ).toHaveLength(0);
      expect(
        await database
          .select()
          .from(usageBuckets)
          .where(
            eq(
              usageBuckets.subjectHash,
              usageSubjectHash(account.id, secret),
            ),
          ),
      ).toHaveLength(0);
      // The Stripe ledger is retained and the IAP rows become tombstones.
      expect(
        await database
          .select()
          .from(authSchema.subscription)
          .where(
            eq(
              authSchema.subscription.stripeSubscriptionId,
              `sub_ok_${suffix}`,
            ),
          ),
      ).toHaveLength(1);
      const [iapSub] = await database
        .select()
        .from(iapSubscription)
        .where(eq(iapSubscription.bundleId, bundleId));
      expect(iapSub?.userId).toBeNull();
      expect(iapSub?.claimedAt).not.toBeNull();
      const [iapAcc] = await database
        .select()
        .from(iapAccount)
        .where(eq(iapAccount.bundleId, bundleId));
      expect(iapAcc?.userId).toBeNull();

      expect(stripeCancels).toEqual([`sub_ok_${suffix}`]);
      expect(sentEmails.at(-1)?.to).toBe(emails.selfService);
      expect(postHogDeletions).toEqual([account.id]);
      expect(await (await call("get-session", undefined, cookie)).json()).toBeNull();
    });

    test("stripe cancellation failures never block deletion", async () => {
      const account = await signUpVerified(emails.stripeFailure);
      const cookie = await signIn(emails.stripeFailure);
      await seedSubscription(account.id, `sub_fail_${suffix}`);
      stripeFailures.add(`sub_fail_${suffix}`);

      const response = await call("account/delete", {
        email: emails.stripeFailure,
      }, cookie);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, scheduled: 0, unconfirmed: 1 });
      expect(sentEmails.at(-1)?.text).toContain("could not be confirmed");
      expect((await pool.query("SELECT state FROM cleanup_review WHERE reference=$1", [`sub_fail_${suffix}`])).rows).toEqual([{ state: "failed" }]);
      expect(
        await database
          .select()
          .from(authSchema.user)
          .where(eq(authSchema.user.id, account.id)),
      ).toHaveLength(0);
      expect(
        await database
          .select()
          .from(authSchema.subscription)
          .where(
            eq(
              authSchema.subscription.stripeSubscriptionId,
              `sub_fail_${suffix}`,
            ),
          ),
      ).toHaveLength(1);
    });

    test("a delayed signed Checkout reconciles only an explicit deletion task and matching provider ownership", async () => {
      const target = await signUpVerified(emails.checkout);
      const local = crypto.randomUUID();
      const customer = "cus_" + suffix;
      await database.insert(authSchema.subscription).values({
        id: local, referenceId: target.id, plan: "pro", stripeCustomerId: customer, status: "incomplete",
      });
      const metadata = { referenceId: target.id, userId: target.id, subscriptionId: local };
      const remote = "sub_pending_" + suffix;
      const event = { livemode: true, type: "checkout.session.completed",
        data: { object: { object: "checkout.session", subscription: remote, metadata } } } as unknown as Stripe.Event;
      let providerCustomer = "cus_mismatch";
      let attempts = 0;
      const keys = new Set<string>();
      let unavailable = false;
      const api = { subscriptions: {
        retrieve: async (id: string) => {
          if (unavailable) throw new Error("offline");
          return { id, livemode: true, status: "active", customer: providerCustomer, metadata };
        },
        update: async (id: string, _params: unknown, options: { idempotencyKey: string }) => {
          attempts++;
          keys.add(options.idempotencyKey);
          return { id, livemode: true, customer: providerCustomer, cancel_at_period_end: true };
        },
      } } as unknown as Stripe;
      await reconcileDeletedCheckout(database, api, true, event);
      expect(attempts).toBe(0);
      const facts = await deletion.deleteUserAccount(target.id);
      expect(facts.stripeCancelFailures).toHaveLength(1);
      expect(facts.stripeCancelled).toHaveLength(0);
      await reconcileDeletedCheckout(database, api, true, event);
      expect(attempts).toBe(0);
      providerCustomer = customer;
      await reconcileDeletedCheckout(database, api, false, event);
      expect(attempts).toBe(0);
      await reconcileDeletedCheckout(database, api, true, event);
      await reconcileDeletedCheckout(database, api, true, event);
      expect(attempts).toBe(1);
      expect((await pool.query("SELECT 1 FROM cleanup_review WHERE reference = $1", ["checkout:" + local])).rowCount).toBe(0);
      // A different Checkout tab completes after the first one has been reconciled.
      const second = "sub_second_" + suffix;
      await database.update(authSchema.subscription).set({ stripeSubscriptionId: second }).where(eq(authSchema.subscription.id, local));
      const eventB = { ...event, data: { object: { object: "checkout.session", subscription: second, metadata } } } as unknown as Stripe.Event;
      unavailable = true;
      await expect(reconcileDeletedCheckout(database, api, true, eventB)).rejects.toThrow("Could not verify");
      expect((await pool.query("SELECT state FROM cleanup_review WHERE reference = $1", [second])).rows).toEqual([{ state: "failed" }]);
      unavailable = false;
      await reconcileDeletedCheckout(database, api, true, eventB);
      await reconcileDeletedCheckout(database, api, true, eventB);
      expect((await pool.query("SELECT state FROM cleanup_review WHERE reference = $1", [second])).rowCount).toBe(0);
      await reconcileDeletedCheckout(database, api, true, event);
      expect(attempts).toBe(2);
      expect(keys.size).toBe(2);
      await pool.query("UPDATE cleanup_review SET created_at=now()-interval '31 days' WHERE checkout_proof IS NOT NULL");
      const late = { ...event, data: { object: { object: "checkout.session", subscription: "sub_expired", metadata } } } as unknown as Stripe.Event;
      await reconcileDeletedCheckout(database, api, true, late);
      expect(attempts).toBe(2);
    });

    test("assistant erasure failure keeps a review reference after the account is gone", async () => {
      const target = await signUpVerified(`assistant-failed-${suffix}@example.test`);
      registerAccountDeletionHooks({ async deleteConversationHistory() {
        throw new Error("Assistant history storage is unavailable.");
      } });
      const facts = await deletion.deleteUserAccount(target.id);
      expect(facts.conversationCleanup).toBe("failed");
      expect((await pool.query('SELECT id FROM "user" WHERE id = $1', [target.id])).rowCount).toBe(0);
      expect((await pool.query(
        "SELECT state, resolved_at FROM cleanup_review WHERE service = 'assistant' AND reference = $1",
        [target.id],
      )).rows).toEqual([{ state: "failed", resolved_at: null }]);
    });

    test("admin removal runs the same routine with admin guards intact", async () => {
      const operator = await signUpVerified(emails.operator);
      await database
        .update(authSchema.user)
        .set({ role: "admin" })
        .where(eq(authSchema.user.id, operator.id));
      const operatorCookie = await signIn(emails.operator);

      const target = await signUpVerified(emails.adminTarget);
      await seedSubscription(target.id, `sub_admin_${suffix}`);

      // Guards: self-removal and unknown users are rejected before any work.
      expect(
        (
          await call(
            "admin/remove-user",
            { userId: operator.id },
            operatorCookie,
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await call(
            "admin/remove-user",
            { userId: crypto.randomUUID() },
            operatorCookie,
          )
        ).status,
      ).toBe(404);

      const erased: string[] = [];
      registerAccountDeletionHooks({ async deleteConversationHistory(id) {
        const record = await pool.query('SELECT id FROM "user" WHERE id = $1', [id]);
        if (record.rowCount) throw new Error("Account still exists");
        erased.push(id);
      } });
      await pool.query("ALTER TABLE admin_audit_log ADD CONSTRAINT reject_delete CHECK (action <> 'delete') NOT VALID");
      try {
        const failed = await call("admin/remove-user", { userId: target.id }, operatorCookie);
        expect(failed.status).toBe(500);
        expect(stripeCancels).not.toContain(`sub_admin_${suffix}`);
        expect(erased).toEqual([]);
        expect(postHogDeletions).not.toContain(target.id);
        expect((await pool.query('SELECT id FROM "user" WHERE id = $1', [target.id])).rowCount).toBe(1);
        expect((await pool.query("SELECT id FROM cleanup_review WHERE reference = $1", [target.id])).rowCount).toBe(0);
      } finally {
        await pool.query("ALTER TABLE admin_audit_log DROP CONSTRAINT reject_delete");
      }

      const removed = await call(
        "admin/remove-user",
        { userId: target.id },
        operatorCookie,
      );
      expect(removed.status).toBe(200);
      expect(await removed.json()).toMatchObject({ success: true, scheduled: 1, unconfirmed: 0 });
      expect(erased).toEqual([target.id]);
      const audit = await pool.query("SELECT actor_id, action, metadata FROM admin_audit_log WHERE resource_id = $1 ORDER BY action", [target.id]);
      expect(audit.rows).toEqual([
        { actor_id: operator.id, action: "delete", metadata: { outcome: "succeeded" } },
        { actor_id: operator.id, action: "deletion_cleanup", metadata: { scheduled: 1, unconfirmed: 0, posthog: "queued", assistant: "done" } },
      ]);
      expect((await pool.query("SELECT service, state FROM cleanup_review WHERE reference = $1", [target.id])).rows)
        .toEqual([{ service: "posthog", state: "queued" }]);
      expect(
        await database
          .select()
          .from(authSchema.user)
          .where(eq(authSchema.user.id, target.id)),
      ).toHaveLength(0);
      expect(stripeCancels).toContain(`sub_admin_${suffix}`);
      expect(sentEmails.at(-1)?.to).toBe(emails.adminTarget);
      // The operator session survives.
      expect(
        await (await call("get-session", undefined, operatorCookie)).json(),
      ).toMatchObject({ user: { id: operator.id } });
    });
  },
);
