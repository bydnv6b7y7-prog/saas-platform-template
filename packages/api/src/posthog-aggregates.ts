import { GROWTH_ZONE, growthInput, reportDay, reportRange, shiftDay, type RangeInput } from "@northwind/env/admin-reporting";
import { POSTHOG_UI_HOST } from "@northwind/env/posthog";
import { z } from "zod";

export type ProductAction = { event: string; version: number };
type ReadConfig = {
  POSTHOG_ENDPOINT_PROJECT_ID?: string;
  POSTHOG_ENDPOINT_API_KEY?: string;
  POSTHOG_PERSONAL_API_KEY?: string;
  POSTHOG_PROJECT_ID?: string;
  POSTHOG_PROJECT_TOKEN?: string;
};
const metrics = [
  "visitors_7d", "activation_24h", "dau", "wau", "mau", "d1", "d7", "d30",
  "pricing_to_checkout", "checkout_then_paid", "ios_paywall_to_purchase", "ios_purchase_then_paid",
  "direct", "search", "social", "referral", "unknown",
] as const;
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const row = z.tuple([z.enum(metrics), count, count.nullable(), z.iso.date(), z.iso.date(), z.iso.date(), z.string(), count]);
const responseSchema = z.object({ results: z.array(row).max(metrics.length), hasMore: z.literal(false).optional() });
type Metric = typeof metrics[number];
const windows: Partial<Record<Metric, number>> = {
  visitors_7d: 7, activation_24h: 1, d1: 1, d7: 7, d30: 30,
  pricing_to_checkout: 7, checkout_then_paid: 7, ios_paywall_to_purchase: 7, ios_purchase_then_paid: 7,
};
export type BehaviorMetric = {
  metric: Metric; count: number; denominator: number | null; through: string; cohortThrough: string | null;
};
type Report = {
  state: "disabled" | "misconfigured" | "unavailable" | "pending" | "ready" | "stale";
  metrics: BehaviorMetric[];
  action: ProductAction | null;
};
const cache = new Map<string, { expires: number; report: Report }>();

export function endpointState(config: ReadConfig) {
  const { POSTHOG_ENDPOINT_API_KEY: key, POSTHOG_ENDPOINT_PROJECT_ID: project } = config;
  if (!key && !project) return "disabled";
  if (!key || !project || !/^\d{1,12}$/.test(project) || !config.POSTHOG_PROJECT_TOKEN ||
      key === config.POSTHOG_PERSONAL_API_KEY || (config.POSTHOG_PROJECT_ID && config.POSTHOG_PROJECT_ID !== project)) {
    return "misconfigured";
  }
  return "configured";
}

/** Only the server constructs the endpoint and variables. Reject partial or mixed-scope rows. */
export async function behaviorReport(
  config: ReadConfig, action: ProductAction | null, input: RangeInput,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<Report> {
  const range = reportRange(growthInput.parse(input), GROWTH_ZONE);
  const state = endpointState(config);
  const empty = { metrics: [], action };
  if (!action) return { ...empty, state: "disabled" };
  if (state !== "configured") return { ...empty, state };
  const key = config.POSTHOG_ENDPOINT_API_KEY!;
  const project = config.POSTHOG_ENDPOINT_PROJECT_ID!;
  const variables = { from_day: range.from, to_day: range.to, core_event: action.event, definition: action.version };
  const cacheKey = JSON.stringify([project, variables]);
  const cached = cache.get(cacheKey);
  if (request === fetch && cached && cached.expires > Date.now()) return cached.report;
  try {
    const response = await request(`${POSTHOG_UI_HOST}/api/environments/${project}/endpoints/admin_growth_v1/run/`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ variables, limit: metrics.length + 1 }),
    });
    if (!response.ok) throw new Error("Endpoint unavailable");
    const { results } = responseSchema.parse(await response.json());
    const seen = new Set<string>();
    const values: BehaviorMetric[] = [];
    const today = reportDay(new Date(), GROWTH_ZONE);
    for (const [metric, n, d, from, to, through, event, version] of results) {
      const wait = windows[metric];
      if (seen.has(metric) || from !== range.from || to !== range.to || through >= today ||
          (d !== null && n > d) || (wait === undefined) !== (d === null) ||
          event !== action.event || version !== action.version) {
        throw new Error("Unexpected aggregate scope");
      }
      seen.add(metric);
      // 'through' is the last covered UTC day, not the last cohort day.
      // An immature or stale window must never become a zero or fresh rate.
      if (through < from || (wait && shiftDay(from, wait) > through)) continue;
      const cohortThrough = wait ? [to, shiftDay(through, -wait)].sort()[0]! : null;
      values.push({ metric, count: n, denominator: d, through, cohortThrough });
    }
    const report: Report = {
      metrics: values, action, state: !values.length ? "pending" : values.some((r) => r.through < range.to) ? "stale" : "ready",
    };
    if (request === fetch) {
      if (cache.size >= 64) cache.delete(cache.keys().next().value!);
      cache.set(cacheKey, { expires: Date.now() + 60000, report });
    }
    return report;
  } catch {
    return { ...empty, state: "unavailable" };
  }
}
