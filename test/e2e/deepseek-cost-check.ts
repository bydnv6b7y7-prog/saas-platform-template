// Official Flash prices verified on 2026-11-29. Keep this evidence separate from customer point pricing.
// USD https://api-docs.deepseek.com/quick_start/pricing/ · CNY https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
type BalanceInfo = { currency: "USD" | "CNY"; total_balance: string };
export type BalanceSnapshot = { balance_infos: BalanceInfo[] };

function isBalanceInfo(value: unknown): value is BalanceInfo {
  return (
    value !== null &&
    typeof value === "object" &&
    "currency" in value &&
    (value.currency === "USD" || value.currency === "CNY") &&
    "total_balance" in value &&
    typeof value.total_balance === "string" &&
    value.total_balance.length <= 48 &&
    /^-?\d+(?:\.\d+)?$/.test(value.total_balance)
  );
}

export async function observeDeepSeekBalance(key: string): Promise<BalanceSnapshot | null> {
  try {
    const response = await fetch("https://api.deepseek.com/user/balance", {
      headers: { Authorization: "Bearer " + key },
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const body: unknown = await response.json();
    if (!body || typeof body !== "object" || !("balance_infos" in body)) return null;
    const list = body.balance_infos;
    if (!Array.isArray(list) || list.length > 4 || !list.every(isBalanceInfo)) return null;
    return { balance_infos: list.map(({ currency, total_balance }) => ({ currency, total_balance })) };
  } catch {
    return null;
  }
}

function decimalUnits(value: string, scale: number): bigint {
  const [whole, fraction = ""] = value.replace(/^-/, "").split(".");
  return BigInt(whole + fraction.padEnd(scale, "0")) * (value.startsWith("-") ? -1n : 1n);
}

function formatNano(nano: bigint) {
  const digits = nano.toString().padStart(10, "0");
  const fractional = digits.slice(-9).replace(/0+$/, "");
  return digits.slice(0, -9) + (fractional ? "." + fractional : "");
}

export function reconcileDeepSeekCost(
  start: Date,
  end: Date,
  hit: number,
  miss: number,
  output: number,
  before: BalanceSnapshot | null,
  after: BalanceSnapshot | null,
) {
  if (![hit, miss, output].every((v) => Number.isSafeInteger(v) && v >= 0) || end < start)
    throw new Error("Invalid DeepSeek usage or timestamps");
  if ([start, end].some((date) => date.toISOString().slice(0, 10) !== "2026-11-29")) {
    return {
      status: "tariff_not_verified_for_call_date",
      from: start.toISOString(),
      through: end.toISOString(),
    };
  }
  // A rate of USD 0.003 per million tokens = 3 billionths of a USD per token.
  const rates = { USD: [3n, 150n, 600n], CNY: [20n, 1000n, 4000n] } as const;
  const currencies = Array.from(
    new Set([...(before?.balance_infos ?? []), ...(after?.balance_infos ?? [])].map((v) => v.currency)),
  );
  const applicable = currencies.length ? currencies : (["USD", "CNY"] as const);
  const estimates = applicable.map((currency) => {
    const [cached, uncached, out] = rates[currency];
    const expected = BigInt(hit) * cached + BigInt(miss) * uncached + BigInt(output) * out;
    const a = before?.balance_infos.find((v) => v.currency === currency)?.total_balance;
    const b = after?.balance_infos.find((v) => v.currency === currency)?.total_balance;
    let balanceObservation = "unavailable";
    if (a !== undefined && b !== undefined) {
      const scale = Math.max(9, a.split(".")[1]?.length ?? 0, b.split(".")[1]?.length ?? 0);
      const change = decimalUnits(a, scale) - decimalUnits(b, scale);
      balanceObservation =
        change === expected * 10n ** BigInt(scale - 9)
          ? "account_delta_matches_estimate"
          : change === 0n
            ? "no_visible_account_change"
            : "account_delta_differs";
    }
    return { currency, amount: formatNano(expected), balanceObservation };
  });
  return {
    status: "official_price_estimate",
    tariffDate: "2026-11-29",
    period: "off_peak",
    model: "DeepSeek Flash",
    currencyEvidence: currencies.length === 1 ? "account_currency" : "billing_currency_unconfirmed",
    estimates,
  };
}
