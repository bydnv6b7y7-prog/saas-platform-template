import { expect, test } from "bun:test";
import { formatPrepaidPoints, parsePrepaidPack, selectSubscriptionTariff } from "@northwind/billing/prepaid";
import { getPrepaidConfig, prepaidAccountMatches } from "./prepaid-config";

const tariff = {
  provider: "deepseek",
  model: "test",
  responseModels: ["test"],
  inputRate: "100",
  cacheReadRate: "10",
  cacheWriteRate: "100",
  outputRate: "400",
  maxPoints: "2",
  maxOutputTokens: 128,
};
function settings(quote = tariff, price = 500) {
  return {
    PREPAID_TEXT_CATALOG: JSON.stringify({ packCents: price, packPoints: "100", quotes: [quote] }),
    DEEPSEEK_API_KEY: "test",
    OPENROUTER_API_KEY: undefined,
  };
}

test("a published model tariff and pack each have a content-bound consent identifier", () => {
  const config = getPrepaidConfig(settings())!;
  expect(getPrepaidConfig(settings({ ...tariff, outputRate: "500" }))!.quotes[0]!.quoteId).not.toBe(
    config.quotes[0]!.quoteId,
  );
  expect(getPrepaidConfig(settings(tariff, 600))!.version).not.toBe(config.version);
  expect(getPrepaidConfig({ ...settings(), DEEPSEEK_API_KEY: undefined })).toBeNull();
  expect(() => getPrepaidConfig(settings({ ...tariff, inputRate: "0.0000001" }))).toThrow();
  expect(formatPrepaidPoints("1000000000001")).toBe("1.000000000001");
  expect(formatPrepaidPoints("0")).toBe("0");
});

test("an old tab cannot use its displayed account with a new session", () => {
  const previous = new Request("https://example.org", { headers: { "X-Prepaid-Account": "old-account" } });
  expect(prepaidAccountMatches(previous, "current-account")).toBe(false);
  expect(prepaidAccountMatches(previous, "old-account")).toBe(true);
});

test("subscriptions use the approved provider rates without enabling point pack sales", () => {
  const deepseek = { provider: "deepseek", model: "deepseek-flash", configured: true };
  const openrouter = { provider: "openrouter", model: "openai/gpt-4o-mini", configured: true };
  const rates = { inputRate: "100", cacheWriteRate: "100", outputRate: "400", maxPoints: "16", maxOutputTokens: 1024 };
  expect(getPrepaidConfig({ ...settings(), PREPAID_TEXT_CATALOG: undefined })).toBeNull();
  expect(selectSubscriptionTariff(deepseek, null)).toMatchObject({ ...rates, cacheReadRate: "10" });
  expect(selectSubscriptionTariff(openrouter, null)).toMatchObject({ ...rates, cacheReadRate: "50" });
  expect(() => selectSubscriptionTariff({ ...deepseek, configured: false }, null)).toThrow();
  const pack = parsePrepaidPack(settings().PREPAID_TEXT_CATALOG);
  expect(selectSubscriptionTariff({ ...deepseek, model: "test" }, pack)).toMatchObject(tariff);
  expect(() => selectSubscriptionTariff(openrouter, pack)).toThrow();
  expect(() => parsePrepaidPack(JSON.stringify({ ...pack, quotes: [tariff, tariff] }))).toThrow(/Duplicate/);
});
