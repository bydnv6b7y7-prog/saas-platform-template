import { test, expect } from "bun:test";
import { reconcileDeepSeekCost } from "./deepseek-cost-check";

test("real-receipt cost check uses the account currency and keeps account-level balances distinct", () => {
  const t = new Date("2026-11-29T05:00:00Z");
  const report = reconcileDeepSeekCost(
    t,
    t,
    800,
    200,
    100,
    { balance_infos: [{ currency: "USD", total_balance: "12.1000000" }] },
    { balance_infos: [{ currency: "USD", total_balance: "12.0999076" }] },
  );
  expect(report.estimates).toEqual([
    { currency: "USD", amount: "0.0000924", balanceObservation: "account_delta_matches_estimate" },
  ]);
  const withoutBalance = reconcileDeepSeekCost(t, t, 800, 200, 100, null, null);
  expect(withoutBalance.estimates?.[1]?.amount).toBe("0.000616");
  expect(withoutBalance.currencyEvidence).toBe("billing_currency_unconfirmed");
  expect(reconcileDeepSeekCost(t, new Date("2026-11-30T00:00:00Z"), 800, 200, 100, null, null).status).toBe(
    "tariff_not_verified_for_call_date",
  );
});
