import {
  billingIntervals,
  paidPlans,
  parseSubscriptionMonthlyPoints,
  type BillingCatalog,
  type BillingInterval,
} from "@northwind/billing";
import { and, db, eq, pool } from "@northwind/db";
import { createPrepaidStore } from "@northwind/db/prepaid";
import { subscription, user } from "@northwind/db/schema/auth";
import { APIError } from "better-auth/api";
import { stripeSecretMode } from "@northwind/env/stripe";
import { stripe } from "@better-auth/stripe";
import Stripe from "stripe";

import { cancellationKey, reconcileDeletedCheckout } from "./stripe-deletion";
import { createStripeReporting } from "./reporting/stripe";
import { serverAnalytics } from "./analytics";
import { createSubscriptionCredits } from "./subscription-credits";
import { subscriptionUnitAmount } from "./subscription-price";

const STRIPE_API_VERSION = "2026-10-28.endive" as const;
const CATALOG_TTL_MS = 5 * 60 * 1_000;

type StripeBillingEnvironment = {
  NODE_ENV?: string;
  /** production (default) runs on Live keys only; staging on test keys only, so it can never charge anyone. */
  DEPLOY_STAGE?: string;
  STRIPE_REPORT_ACCOUNT_ID?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_PRO_MONTHLY?: string;
  STRIPE_PRICE_PRO_YEARLY?: string;
  SUBSCRIPTION_MONTHLY_POINTS?: string;
};

type ConfiguredStripeBilling = {
  configured: true;
  livemode: boolean;
  secretKey: string;
  webhookSecret: string;
  priceIds: Record<BillingInterval, string>;
};

type StripeBillingConfiguration =
  | { configured: false }
  | ConfiguredStripeBilling;

export type StripeBillingService = {
  configured: boolean;
  reporting?: ReturnType<typeof createStripeReporting>;
  client: Stripe | null;
  livemode: boolean | null;
  plugin: ReturnType<typeof stripe> | null;
  getCatalog: () => Promise<BillingCatalog>;
  reconcileSubscriptionCredits: (stripeSubscriptionId: string) => Promise<void>;
  cancelSubscriptionAtPeriodEnd: (stripeSubscriptionId: string) => Promise<void>;
};

const environmentKeys = [
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_PRICE_PRO_MONTHLY",
  "STRIPE_PRICE_PRO_YEARLY",
] as const;

export function resolveStripeBillingConfiguration(
  environment: StripeBillingEnvironment,
): StripeBillingConfiguration {
  const values = Object.fromEntries(
    environmentKeys.map((key) => [key, environment[key]?.trim() || undefined]),
  ) as Record<(typeof environmentKeys)[number], string | undefined>;
  const configuredKeys = environmentKeys.filter((key) => values[key]);

  if (configuredKeys.length === 0 && !environment.SUBSCRIPTION_MONTHLY_POINTS?.trim()) {
    return { configured: false };
  }

  const missing = environmentKeys.filter((key) => !values[key]);
  if (missing.length > 0) {
    throw new Error(`Incomplete Stripe billing configuration; missing ${missing.join(", ")}`);
  }

  const secretKey = values.STRIPE_SECRET_KEY!;
  const webhookSecret = values.STRIPE_WEBHOOK_SECRET!;
  const priceIds = {
    month: values.STRIPE_PRICE_PRO_MONTHLY!,
    year: values.STRIPE_PRICE_PRO_YEARLY!,
  };

  const secretMode = stripeSecretMode(secretKey);
  if (!secretMode) {
    throw new Error(
      "STRIPE_SECRET_KEY must be a Stripe secret, restricted, or claimable sandbox API key",
    );
  }
  if (environment.NODE_ENV === "production") {
    if (environment.DEPLOY_STAGE === "staging") {
      if (secretMode === "live") throw new Error("Staging billing requires a Stripe test or sandbox key, never a Live key");
    } else if (secretMode !== "live") {
      throw new Error("Production billing requires a Stripe Live secret key");
    }
  }
  if (!webhookSecret.startsWith("whsec_")) {
    throw new Error("STRIPE_WEBHOOK_SECRET must be a Stripe endpoint signing secret");
  }
  for (const [interval, priceId] of Object.entries(priceIds)) {
    if (!priceId.startsWith("price_")) {
      throw new Error(`Stripe ${interval} billing price must start with price_`);
    }
  }
  return {
    configured: true,
    livemode: secretMode === "live",
    secretKey,
    webhookSecret,
    priceIds,
  };
}

type CatalogPrice = Pick<
  Stripe.Price,
  "active" | "currency" | "id" | "product" | "recurring" | "type" | "unit_amount"
>;

export function buildBillingCatalog(
  prices: Record<BillingInterval, CatalogPrice>,
): Extract<BillingCatalog, { configured: true }> {
  const productIds = new Set<string>();
  const unitAmounts = {} as Record<BillingInterval, number>;

  for (const interval of billingIntervals) {
    const price = prices[interval];
    const productId =
      typeof price.product === "string" ? price.product : price.product.id;

    if (!price.active) throw new Error(`Stripe ${interval} price must be active`);
    productIds.add(productId);
    unitAmounts[interval] = subscriptionUnitAmount(price, interval);
  }

  if (productIds.size !== 1) {
    throw new Error("Stripe monthly and yearly prices must belong to one product");
  }
  return {
    configured: true,
    unitAmounts,
  };
}

export function createStripeBilling(
  environment: StripeBillingEnvironment,
): StripeBillingService {
  const configuration = resolveStripeBillingConfiguration(environment);

  if (!configuration.configured) {
    return {
      configured: false as const,
      client: null,
      livemode: null,
      plugin: null,
      getCatalog: async (): Promise<BillingCatalog> => ({ configured: false }),
      async reconcileSubscriptionCredits() { throw new Error("Stripe billing is not configured"); },
      // Callers gate on `configured`; this stub keeps the service total.
      cancelSubscriptionAtPeriodEnd: async (): Promise<void> => {
        throw new Error("Stripe billing is not configured");
      },
    };
  }

  const stripeClient = new Stripe(configuration.secretKey, {
    apiVersion: STRIPE_API_VERSION,
    maxNetworkRetries: 2,
    timeout: 20_000,
  });
  const plans = billingIntervals.map((interval) => ({
    name: paidPlans[interval].id,
    priceId: configuration.priceIds[interval],
  }));
  const monthlyPoints = parseSubscriptionMonthlyPoints(environment.SUBSCRIPTION_MONTHLY_POINTS);
  const credits = createSubscriptionCredits({
    stripe: stripeClient,
    livemode: configuration.livemode,
    priceIds: configuration.priceIds,
    monthlyPoints,
    store: createPrepaidStore(pool, configuration.livemode),
    async findOwner(customerId) {
      const [account] = await db.select({ id: user.id }).from(user).where(eq(user.stripeCustomerId, customerId));
      return account?.id ?? null;
    },
  });
  const reporting = configuration.livemode
    ? createStripeReporting(db, stripeClient, configuration.priceIds, environment.STRIPE_REPORT_ACCOUNT_ID) : undefined;
  const plugin = stripe({
    stripeClient,
    stripeWebhookSecret: configuration.webhookSecret,
    async onEvent(event) {
      await reconcileDeletedCheckout(db, stripeClient, configuration.livemode, event)
        .catch(() => {
          // Stripe can retry an unconfirmed stop. Do not surface SDK details.
          throw new Error("stripe.deleted_checkout_needs_review");
        });
      await credits.onEvent(event);
      // Reporting failures never retry fulfillment. The day reconciliation recovers missed observations.
      void reporting?.onEvent(event).catch(() => console.error("stripe.reporting_observation_failed"));
    },
    subscription: {
      enabled: true,
      plans,
      async getCheckoutSessionParams({ user: account, subscription: row }) {
        // Better Auth has created or reused its local subscription by this point.
        // Serializing against deletion ensures the checkout is either covered by
        // the deletion proof or stopped before a Stripe session is created.
        const [owner] = await db.select({ id: user.id }).from(user)
          .innerJoin(subscription, eq(subscription.referenceId, user.id))
          .where(and(eq(user.id, account.id), eq(subscription.id, row.id))).for("update", { of: user });
        if (!owner) throw new APIError("FORBIDDEN", { message: "Sign in to start checkout." });
        return {};
      },
      ...serverAnalytics.subscriptionCallbacks,
    },
  });

  let cachedCatalog: { expiresAt: number; value: BillingCatalog } | null = null;
  let pendingCatalog: Promise<BillingCatalog> | null = null;

  const loadCatalog = async (): Promise<BillingCatalog> => {
    const [month, year] = await Promise.all([
      stripeClient.prices.retrieve(configuration.priceIds.month),
      stripeClient.prices.retrieve(configuration.priceIds.year),
    ]);
    const catalog = buildBillingCatalog({ month, year });
    return monthlyPoints ? { ...catalog, monthlyPoints } : catalog;
  };

  return {
    configured: true as const,
    client: stripeClient,
    reporting,
    livemode: configuration.livemode,
    plugin,
    reconcileSubscriptionCredits: credits.reconcile,
    async cancelSubscriptionAtPeriodEnd(
      stripeSubscriptionId: string,
    ): Promise<void> {
      const confirmed = await stripeClient.subscriptions.update(stripeSubscriptionId, {
        cancel_at_period_end: true,
      }, { idempotencyKey: cancellationKey(stripeSubscriptionId) });
      if (confirmed.id !== stripeSubscriptionId || confirmed.livemode !== configuration.livemode ||
        (!confirmed.cancel_at_period_end && confirmed.status !== "canceled")) throw new Error("Stripe cancellation not confirmed");
    },
    async getCatalog(): Promise<BillingCatalog> {
      const now = Date.now();
      if (cachedCatalog && cachedCatalog.expiresAt > now) return cachedCatalog.value;
      if (pendingCatalog) return pendingCatalog;

      pendingCatalog = loadCatalog()
        .then((value) => {
          cachedCatalog = { value, expiresAt: Date.now() + CATALOG_TTL_MS };
          return value;
        })
        .finally(() => {
          pendingCatalog = null;
        });
      return pendingCatalog;
    },
  };
}
