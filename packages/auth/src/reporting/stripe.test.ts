import { describe, expect, test } from "bun:test";
import type Stripe from "stripe";
import { stripeAmount, stripeEntries } from "./stripe";

const charge = {
  id: "ch_1", livemode: true, status: "succeeded", captured: true, created: 1735710000,
  amount: 1499, amount_captured: 1499, currency: "usd", balance_transaction: { created: 1735710040 },
} as Stripe.Charge;
const classification = { product: "pro-monthly", channel: "subscription", userId: null, purchase: "initial" } as const;
const failed = { id: "re_1", charge: "ch_1", amount: 429, currency: "usd", status: "failed",
  balance_transaction: { created: 1735710050 }, failure_balance_transaction: { created: 1736780050 } } as Stripe.Refund;

describe("Stripe sales presentation", () => {
  test("a failed or pending refund never debits customers, only a prior success can be reversed", () => {
    for (const status of ["pending", "canceled", "failed"] as const) {
      const items = stripeEntries("acct_1", charge, classification, [{ ...failed, status }]);
      expect(items.map((entry) => entry.kind)).toEqual(["sale"]);
    }
    const reversed = stripeEntries("acct_1", charge, classification, [failed], new Set(["re_1"]));
    expect(reversed.map((entry) => entry.kind)).toEqual(["sale", "reversal"]);
    expect(reversed[1]).toMatchObject({ amount: "4.29", reference: "re_1/reversal", original: "ch_1" });
    expect(reversed[1]?.day).not.toBe(reversed[0]?.day);
    expect(stripeEntries("acct_1", charge, classification, [{ ...failed, status: "succeeded" }])[1]?.kind).toBe("refund");
  });
  test("separates integration, local payment and settlement amounts, failing closed for unsupported partial captures", () => {
    const local = { ...charge, presentment_details: { presentment_currency: "cad", presentment_amount: 2045 } };
    expect(stripeAmount(local)).toEqual({ currency: "CAD", amount: "20.45" });
    expect(stripeAmount(local, failed)).toBeNull();
    expect(stripeAmount({ ...local, amount_captured: 400 })).toBeNull();
    expect(stripeAmount({ ...charge, amount_captured: 400 })).toEqual({ currency: "USD", amount: "4.00" });
    expect(stripeAmount({ ...charge, currency: "jpy" })).toEqual({ currency: "JPY", amount: "1499" });
    expect(stripeEntries("acct_1", { ...charge, livemode: false }, classification, [])).toEqual([]);
    expect(stripeEntries("acct_1", { ...charge, captured: false }, classification, [])).toEqual([]);
  });
});
