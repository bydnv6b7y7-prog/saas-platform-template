import {
  canStartCheckout,
  withAdminAccess,
  withAppleAccess,
} from "@northwind/billing";
import { and, db, eq, isNull } from "@northwind/db";
import { registrationFact } from "@northwind/db/schema/admin-reporting";
import { withAdminTransactions, type AdminWrite } from "./admin-transaction";
import * as schema from "@northwind/db/schema/auth";
import { APPLE_APPLICATION } from "@northwind/env/apple-application";
import { resolvePostHogDeletionConfig } from "@northwind/env/posthog";
import { env } from "@northwind/env/server";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware, getAuthoritativeSessionFromCtx } from "better-auth/api";

import { adminAccess, createAdminAccess } from "./admin";
import { appStoreBilling } from "./app-store-billing";
export { appStoreBilling } from "./app-store-billing";
import {
  createAccountDeletion,
  createPostHogPersonDeleter,
} from "./account-deletion";
import { createSocialProviderConfiguration } from "./social-providers";
import {
  createStripeBilling,
  type StripeBillingService,
} from "./stripe-billing";
import { getUserBillingStatus as readUserBillingStatus } from "./subscription-status";
import { serverAnalytics, signupAuthMethodFromContext } from "./analytics";
import { createEmailSender } from "./email";
import { createEmailVerificationOptions } from "./email-verification";

const cloudflareEmailSender = createEmailSender(env);
/** The one configured sender, shared with product notifications such as app feedback. */
export const sendPlatformEmail = cloudflareEmailSender;
const emailVerificationOptions = createEmailVerificationOptions(cloudflareEmailSender);

const socialAuth = createSocialProviderConfiguration({
  googleClientId: env.GOOGLE_CLIENT_ID,
  googleIosClientId: env.GOOGLE_IOS_CLIENT_ID,
  googleClientSecret: env.GOOGLE_CLIENT_SECRET,
  githubClientId: env.GITHUB_CLIENT_ID,
  githubClientSecret: env.GITHUB_CLIENT_SECRET,
  appleClientId: env.APPLE_CLIENT_ID,
  appleAppBundleIdentifier: APPLE_APPLICATION.bundleId,
  appleTeamId: env.APPLE_TEAM_ID,
  appleKeyId: env.APPLE_KEY_ID,
  applePrivateKeyBase64: env.APPLE_PRIVATE_KEY_BASE64,
});

export const enabledSocialProviderIds = socialAuth.enabledProviderIds;

export const stripeBilling: StripeBillingService = createStripeBilling({
  NODE_ENV: env.NODE_ENV,
  DEPLOY_STAGE: env.DEPLOY_STAGE,
  STRIPE_REPORT_ACCOUNT_ID: env.STRIPE_REPORT_ACCOUNT_ID,
  STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET: env.STRIPE_WEBHOOK_SECRET,
  STRIPE_PRICE_PRO_MONTHLY: env.STRIPE_PRICE_PRO_MONTHLY,
  STRIPE_PRICE_PRO_YEARLY: env.STRIPE_PRICE_PRO_YEARLY,
  SUBSCRIPTION_MONTHLY_POINTS: env.SUBSCRIPTION_MONTHLY_POINTS,
});

const postHogDeletion = resolvePostHogDeletionConfig(env);
const accountDeletion = createAccountDeletion({
  stripe: stripeBilling,
  sendEmail: cloudflareEmailSender,
  secret: env.BETTER_AUTH_SECRET,
  posthogProject: postHogDeletion.configured ? postHogDeletion.projectId : undefined,
  deletePostHogPerson: postHogDeletion.configured
    ? createPostHogPersonDeleter(postHogDeletion)
    : null,
});

export async function getUserBillingStatus(userId: string) {
  const [stripe, apple] = await Promise.all([
    readUserBillingStatus(userId, stripeBilling),
    appStoreBilling.service && appStoreBilling.environments.includes("Production")
      ? appStoreBilling.service.status(userId, "Production") : null,
  ]);
  return withAppleAccess(stripe, apple);
}

function createAuth(write?: AdminWrite) {
  const database = write?.tx ?? db;
  return betterAuth({
    ...emailVerificationOptions,
    database: drizzleAdapter(database, {
      provider: "pg",

      schema: schema,
    }),
    trustedOrigins: [
      env.CORS_ORIGIN,
      ...(enabledSocialProviderIds.includes("apple") ? ["https://appleid.apple.com"] : []),
    ],
    databaseHooks: {
      user: {
        create: {
          after: async (user, context) => {
            const authMethod = signupAuthMethodFromContext(context);
            const managed = context?.path === "/admin/create-user";
            const internal = adminAccess.canAccessPanel(user);
            const live = env.NODE_ENV === "production" && env.DEPLOY_STAGE === "production";
            const headers = context?.request?.headers ?? context?.headers;
            const platform = !authMethod ? "unknown" : context?.path === "/sign-in/social" ? "native"
              : context?.path === "/callback/:id" || headers?.get("origin") === env.CORS_ORIGIN ? "web" : "unknown";
            // A browser signal is observational only. OAuth callbacks without
            // evidence at creation remain outside the activation denominator.
            const analyticsEligible = live && !internal && authMethod === "email" && platform === "web" &&
              !!env.POSTHOG_PROJECT_TOKEN && headers?.get("x-analytics-sample") === "web";
            await database.insert(registrationFact).values({
              userId: user.id, createdAt: user.createdAt, verifiedAt: user.emailVerified ? user.createdAt : null,
              origin: managed ? "managed" : authMethod ? "self" : "unknown",
              method: authMethod, internal, live, platform, analyticsEligible,
            }).onConflictDoNothing();
            if (!authMethod || managed || internal || !live) return;
            serverAnalytics.captureUserSignedUp({
              authMethod, platform, analyticsEligible,
              createdAt: user.createdAt,
              userId: user.id,
            });
          },
        },
        update: {
          after: async (user) => {
            if (user.emailVerified) await database.update(registrationFact).set({ verifiedAt: new Date() })
              .where(and(eq(registrationFact.userId, user.id), isNull(registrationFact.verifiedAt)));
          },
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (context) => {
        if (!stripeBilling.configured || context.path !== "/subscription/upgrade") return;
        const session = await getAuthoritativeSessionFromCtx(context);
        if (!session) return;
        if ((session.session as { impersonatedBy?: string }).impersonatedBy) {
          throw new APIError("FORBIDDEN", { message: "Exit impersonation before changing billing or account security." });
        }
        const billingStatus = await getUserBillingStatus(session.user.id);
        const status = adminAccess.allows(session.user)
          ? withAdminAccess(billingStatus)
          : billingStatus;
        if (!canStartCheckout(status)) {
          throw new APIError("BAD_REQUEST", {
            message:
              status.accessSource === "admin"
                ? "Administrator accounts already include Pro access"
                : status.apple?.active ? "Manage your existing subscription in the App Store."
                : "Manage the existing subscription from the billing portal",
          });
        }
      }),
    },
    rateLimit: {
      ...emailVerificationOptions.rateLimit,
      customRules: {
        ...emailVerificationOptions.rateLimit.customRules,
        "/subscription/upgrade": { window: 60, max: 10 },
        "/subscription/billing-portal": { window: 60, max: 10 },
        "/account/delete": { window: 60, max: 5 },
        "/stripe/webhook": false,
      },
    },
    socialProviders: socialAuth.providers,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    plugins: [
      createAdminAccess(env.ADMIN_USER_IDS, {
        onDeleteUser: accountDeletion.deleteUserAccount,
        onLock: write?.lock ?? (async () => { throw new APIError("FORBIDDEN"); }),
        onAudit: write?.audit ?? (async () => { throw new APIError("FORBIDDEN"); }),
      }).betterAuthPlugin(),
      accountDeletion.plugin,
      ...(stripeBilling.plugin ? [stripeBilling.plugin] : []),
      ...(appStoreBilling.plugin ? [appStoreBilling.plugin] : []),
      ...emailVerificationOptions.plugins,
    ],
  });
}

type AppAuth = Pick<ReturnType<typeof createAuth>, "handler"> & {
  api: Pick<ReturnType<typeof createAuth>["api"], "getSession" | "runAppStoreMaintenance">;
};

const shared = createAuth();
export const auth: AppAuth = {
  api: shared.api,
  handler: withAdminTransactions(db, shared.handler, (write) => createAuth(write).handler),
};

export function shutdownAnalytics(): Promise<void> {
  return serverAnalytics.shutdown();
}
