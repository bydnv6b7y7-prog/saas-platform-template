import { z } from "zod";
export { parseSubscriptionMonthlyPoints } from "./index";

const atomic = z.string().regex(/^\d+$/);
const decimal = z
  .string()
  .max(16)
  .regex(/^(0|[1-9]\d*)(\.\d{1,6})?$/);

export const prepaidTariffSchema = z.strictObject({
  provider: z.enum(["deepseek", "openrouter"]),
  model: z.string().trim().min(1).max(160),
  responseModels: z.array(z.string().trim().min(1).max(180)).min(1).max(40),
  inputRate: decimal,
  cacheReadRate: decimal,
  cacheWriteRate: decimal,
  outputRate: decimal,
  maxPoints: decimal.refine((value) => Number(value) > 0),
  maxOutputTokens: z.number().int().min(1).max(8192),
});
const quoteSchema = prepaidTariffSchema.extend({ quoteId: z.string().min(1) });
export type PrepaidQuote = z.infer<typeof quoteSchema>;
type Tariff = z.infer<typeof prepaidTariffSchema>;

function standardTariff(provider: Tariff["provider"], model: string, cacheReadRate: string): Tariff {
  return {
    provider,
    model,
    responseModels: [model],
    inputRate: "100",
    cacheReadRate,
    cacheWriteRate: "100",
    outputRate: "400",
    maxPoints: "16",
    maxOutputTokens: 1024,
  };
}

const subscriptionTariffs = [
  standardTariff("deepseek", "deepseek-flash", "10"),
  standardTariff("openrouter", "openai/gpt-4o-mini", "50"),
];

export const prepaidPackSchema = z.strictObject({
  packCents: z.number().int().min(50).max(99_999_999),
  packPoints: z.string().regex(/^[1-9]\d{0,8}$/),
  quotes: z.array(prepaidTariffSchema).min(1).max(32).refine(
    (quotes) => new Set(quotes.map((q) => q.provider + "/" + q.model)).size === quotes.length,
    "Duplicate prepaid model tariff",
  ),
});

export function parsePrepaidPack(raw?: string) {
  return raw?.trim() ? prepaidPackSchema.parse(JSON.parse(raw)) : null;
}

export function selectSubscriptionTariff(
  model: { provider: string; model: string; configured: boolean },
  pack: ReturnType<typeof parsePrepaidPack>,
) {
  const tariff = (pack?.quotes ?? subscriptionTariffs).find(
    (q) => q.provider === model.provider && q.model === model.model,
  );
  if (!model.configured || !tariff) {
    throw new Error("The subscription assistant requires a configured provider and matching model tariff");
  }
  return tariff;
}

export const prepaidCatalogSchema = prepaidPackSchema.extend({
  currency: z.literal("usd"),
  version: z.string(),
  quotes: z.array(quoteSchema),
});
export const prepaidStatusSchema = z.object({
  catalog: prepaidCatalogSchema.nullable(),
  subscriptionTariff: quoteSchema.nullish(),
  wallet: z
    .object({
      balanceAtomic: atomic,
      availableAtomic: atomic,
      heldAtomic: atomic,
      subscriptionGrants: z.array(z.object({
        plan: z.string(),
        start: z.iso.datetime(),
        end: z.iso.datetime(),
        pointsAtomic: atomic,
        availableAtomic: atomic,
      })).default([]),
      orders: z.array(
        z.object({
          id: z.uuid(),
          paid: z.boolean(),
          checkoutExpired: z.boolean(),
          amountCents: z.number().int(),
          pointsAtomic: atomic,
          refundableCents: z.number().int().nonnegative(),
        }),
      ),
      refunds: z.array(
        z.object({
          id: z.uuid(),
          orderId: z.uuid(),
          amountCents: z.number().int(),
          state: z.enum(["pending", "succeeded", "failed"]),
        }),
      ),
      runs: z.array(
        z.object({
          key: z.string(),
          state: z.enum(["held", "released", "settled"]),
          model: z.string().nullable(),
          waived: z.boolean(),
          tokens: z
            .object({
              input: z.number().int(),
              cacheRead: z.number().int(),
              cacheWrite: z.number().int(),
              output: z.number().int(),
            })
            .nullable(),
          answer: z.string().nullable(),
          chargedAtomic: atomic,
        }),
      ),
    })
    .nullable(),
});

export function formatPrepaidPoints(amountAtomic: string): string {
  const digits = amountAtomic.padStart(13, "0");
  const fraction = digits.slice(-12).replace(/0+$/, "");
  return digits.slice(0, -12) + (fraction ? "." + fraction : "");
}
