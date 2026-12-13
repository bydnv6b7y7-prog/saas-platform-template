import { z } from "zod";

export const SALES_ZONE = "America/Los_Angeles";
export const GROWTH_ZONE = "UTC";
export type ReportZone = typeof SALES_ZONE | typeof GROWTH_ZONE;

const times = {
  [SALES_ZONE]: new Intl.DateTimeFormat("en-CA", { timeZone: SALES_ZONE, dateStyle: "short" }),
  [GROWTH_ZONE]: new Intl.DateTimeFormat("en-CA", { timeZone: GROWTH_ZONE, dateStyle: "short" }),
};
export function reportDay(at: Date, zone: ReportZone) {
  const parts = Object.fromEntries(times[zone].formatToParts(at).map(({ type, value }) => [type, value]));
  return [parts.year, parts.month?.padStart(2, "0"), parts.day?.padStart(2, "0")].join("-");
}

const dayMs = 86_400_000;
export function shiftDay(day: string, count: number) {
  return new Date(Date.parse(day) + count * dayMs).toISOString().slice(0, 10);
}

/** Pacific midnight is either 07:00Z or 08:00Z. Resolve each boundary separately across DST. */
export function dayStart(day: string, zone: ReportZone) {
  const date = new Date(day);
  if (zone === SALES_ZONE) {
    date.setUTCHours(7);
    if (reportDay(date, zone) !== day) date.setUTCHours(8);
  }
  return date;
}

export const salesChannels = ["subscription", "pack", "apple"] as const;
export const channelNames = { subscription: "Stripe subscriptions", pack: "Stripe packs", apple: "App Store" } as const;
export type SalesChannel = typeof salesChannels[number];
export const reportPeriod = z.enum(["7d", "30d", "90d"]);
export type ReportPeriod = z.infer<typeof reportPeriod>;
export const currencyCode = z.string().regex(/^[A-Z]{3}$/);
export const productCode = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/);
const date = z.iso.date().min(10).refine((day) => day >= "2000-01-01", "Unsupported date.");
const rangeFields = { from: date.optional(), to: date.optional(), period: reportPeriod.optional() };
const filters = {
  currency: currencyCode.optional(),
  channel: z.enum(salesChannels).optional(),
  product: productCode.optional(),
};
export type RangeInput = { from?: string; to?: string; period?: ReportPeriod };

function validateRange(input: RangeInput, zone: ReportZone, ctx: z.RefinementCtx) {
  const fail = (message: string) => ctx.addIssue({ code: "custom", message });
  if (input.from === undefined && input.to === undefined) return;
  if (!input.from || !input.to || input.period) return fail("Choose one preset or specify both dates.");
  if (input.from > input.to) return fail("Start date must be on or before the end date.");
  if (input.to >= reportDay(new Date(), zone)) return fail("Only completed report days are available.");
  if (Date.parse(input.to) - Date.parse(input.from) >= 90 * dayMs) return fail("Choose up to 90 days.");
}
export const salesInput = z.strictObject({ ...rangeFields, ...filters })
  .superRefine((input, ctx) => validateRange(input, SALES_ZONE, ctx));
export const transactionsInput = z.strictObject({
  ...rangeFields, ...filters,
  page: z.number().int().min(1).max(10000).optional(),
  day: date.optional(),
}).superRefine((input, ctx) => {
  validateRange(input, SALES_ZONE, ctx);
  if (!input.day || (input.from && !date.safeParse(input.from).success) || (input.to && !date.safeParse(input.to).success)) return;
  const range = reportRange(input, SALES_ZONE);
  if (input.day && (input.day < range.from || input.day > range.to)) {
    ctx.addIssue({ code: "custom", message: "Choose a day within the report." });
  }
});
export const overviewInput = z.strictObject(rangeFields)
  .superRefine((input, ctx) => validateRange(input, SALES_ZONE, ctx));
export const growthInput = z.strictObject(rangeFields)
  .superRefine((input, ctx) => validateRange(input, GROWTH_ZONE, ctx));
export type SalesInput = z.infer<typeof salesInput>;
export type TransactionsInput = z.infer<typeof transactionsInput>;

export function reportRange(input: RangeInput, zone: ReportZone, at = new Date()) {
  const today = reportDay(at, zone);
  const to = input.to ?? shiftDay(today, -1);
  const from = input.from ?? shiftDay(today, -Number.parseInt(input.period ?? "30d", 10));
  const days = Math.floor((Date.parse(to) - Date.parse(from)) / dayMs) + 1;
  return { from, to, zone, days, start: dayStart(from, zone), end: dayStart(shiftDay(to, 1), zone) };
}

export function reportDays(range: { days: number; from: string }) {
  return Array.from({ length: range.days }, (_, index) => shiftDay(range.from, index));
}
