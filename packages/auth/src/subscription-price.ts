import type { BillingInterval } from "@northwind/billing";
import type Stripe from "stripe";

type SubscriptionPrice = Pick<Stripe.Price, "currency" | "type" | "recurring" | "unit_amount">;

export function subscriptionUnitAmount(price: SubscriptionPrice, interval: BillingInterval): number {
  if (price.type !== "recurring" || price.recurring?.interval !== interval || price.recurring.interval_count !== 1) {
    throw new Error(`Stripe ${interval} price has a mismatched recurring interval`);
  }
  if (price.recurring.usage_type !== "licensed") {
    throw new Error(`Stripe ${interval} price must use licensed recurring billing`);
  }
  if (price.unit_amount === null || price.unit_amount <= 0) {
    throw new Error(`Stripe ${interval} price must have a positive fixed unit amount`);
  }
  if (price.currency !== "usd") throw new Error(`Stripe ${interval} price must use USD`);
  return price.unit_amount;
}
