import { auth, stripeBilling } from "@northwind/auth";
import { pool } from "@northwind/db";
import { createPrepaidStore } from "@northwind/db/prepaid";
import { env } from "@northwind/env/server";
import { Hono } from "hono";
import { captureRequestError, logError } from "../logging";
import { prepaidAccountMatches, getPrepaidConfig, getSubscriptionAssistantQuote } from "./prepaid-config";
import { recoverPrepaidPayments } from "./prepaid-payments";

export const prepaidStatusApp = new Hono().get("/api/billing/prepaid/status", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json({ error: "unauthorized" }, 401);
  if (!prepaidAccountMatches(c.req.raw, session.user.id))
    return c.json({ error: "account_changed_reload" }, 409);
  if (stripeBilling.livemode === null) return c.json({ wallet: null, catalog: null });
  try {
    let catalog: ReturnType<typeof getPrepaidConfig> = null;
    try {
      if (env.PREPAID_STRIPE_WEBHOOK_SECRET) catalog = getPrepaidConfig();
    } catch (error) {
      // A bad new price publication must still leave existing customers access to their funds.
      captureRequestError(error, { operation: "prepaid_catalog" });
    }
    const store = createPrepaidStore(pool, stripeBilling.livemode);
    const { balanceAtomic, availableAtomic, heldAtomic, orders, runs, refunds, subscriptionGrants } = await store.summary(
      session.user.id,
    );
    let subscriptionTariff;
    if (subscriptionGrants.length && env.SUBSCRIPTION_MONTHLY_POINTS) {
      try {
        subscriptionTariff = getSubscriptionAssistantQuote();
      } catch (error) {
        captureRequestError(error, { operation: "subscription_assistant_tariff" });
      }
    }
    return c.json({
      catalog,
      subscriptionTariff,
      wallet: {
        balanceAtomic,
        availableAtomic,
        heldAtomic,
        subscriptionGrants,
        orders: orders.map(({ id, paid, checkoutExpired, amountCents, pointsAtomic, refundableCents }) => ({
          id,
          paid,
          checkoutExpired,
          amountCents,
          pointsAtomic,
          refundableCents,
        })),
        refunds: refunds.map(({ id, orderId, amountCents, state }) => ({ id, orderId, amountCents, state })),
        runs: runs.map(({ key, state, answer, chargedAtomic, quote, receipt }) => ({
          key,
          state,
          answer,
          chargedAtomic,
          model: typeof quote.model === "string" ? quote.model : null,
          waived: receipt?.billingStatus === "waived",
          tokens: receipt?.billableTokens ?? null,
        })),
      },
    });
  } catch (error) {
    captureRequestError(error, { operation: "prepaid_wallet_status" });
    return c.json({ error: "wallet_unavailable" }, 503);
  }
});

export function startPrepaidRecovery() {
  const mode = stripeBilling.livemode;
  if (mode === null) return;
  let running: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    if (running) return;
    running = Promise.allSettled([
      createPrepaidStore(pool, mode).recoverExpiredRuns(),
      recoverPrepaidPayments(),
    ])
      .then((results) => {
        for (const result of results)
          if (result.status === "rejected") logError("prepaid_wallet_recovery", result.reason);
      })
      .finally(() => {
        running = undefined;
      });
  }, 60_000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
