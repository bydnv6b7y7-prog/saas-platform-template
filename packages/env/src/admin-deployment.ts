import { z } from "zod";
import { APPLE_APPLICATION } from "./apple-application";
import { productCode } from "./admin-reporting";
import { platformServerSchema as schema } from "./platform-server-schema";

const settings = z.object({
  STRIPE_REPORT_ACCOUNT_ID: schema.STRIPE_REPORT_ACCOUNT_ID,
  APPLE_REPORT_VENDOR: schema.APPLE_REPORT_VENDOR,
  APPLE_REPORT_PRODUCTS: schema.APPLE_REPORT_PRODUCTS,
  POSTHOG_ENDPOINT_API_KEY: schema.POSTHOG_ENDPOINT_API_KEY,
  POSTHOG_ENDPOINT_PROJECT_ID: schema.POSTHOG_ENDPOINT_PROJECT_ID,
  POSTHOG_PERSONAL_API_KEY: schema.POSTHOG_PERSONAL_API_KEY,
  POSTHOG_PROJECT_ID: schema.POSTHOG_PROJECT_ID,
});

export const reportId = z.string().regex(/^[1-9]\d{0,19}$/);

export function appleProductMap(mapping: string, allowed: readonly string[]) {
  let products;
  try {
    products = z.record(reportId, productCode).parse(JSON.parse(mapping));
  } catch {
    throw new Error("Invalid APPLE_REPORT_PRODUCTS mapping");
  }
  if (!Object.keys(products).length || Object.values(products).some((id) => !allowed.includes(id))) {
    throw new Error("Map each Apple report ID to a configured subscription product");
  }
  return products;
}

/** Server only. App Store Connect download keys stay on the separate job runner. */
export function reportingDeploymentLines(values: Record<string, string | undefined>) {
  const selected = Object.fromEntries(Object.keys(settings.shape).map((key) => {
    const value = values[key];
    if (value && /[\r\n]/.test(value)) throw new Error(`${key} must be a single line`);
    return [key, value?.trim() || undefined];
  }));
  const parsed = settings.safeParse(selected);
  if (!parsed.success) throw new Error(`Invalid reporting settings: ${parsed.error.issues.map((i) => i.path[0]).join(", ")}`);
  const v = parsed.data;
  if (!!v.APPLE_REPORT_PRODUCTS !== !!v.APPLE_REPORT_VENDOR) throw new Error("Supply both Apple reporting settings");
  if (v.APPLE_REPORT_PRODUCTS) {
    reportId.parse(v.APPLE_REPORT_VENDOR);
    v.APPLE_REPORT_PRODUCTS = JSON.stringify(appleProductMap(v.APPLE_REPORT_PRODUCTS, APPLE_APPLICATION.products.map((p) => p.productId)));
  }
  if (!!v.POSTHOG_ENDPOINT_API_KEY !== !!v.POSTHOG_ENDPOINT_PROJECT_ID ||
    !!v.POSTHOG_PERSONAL_API_KEY !== !!v.POSTHOG_PROJECT_ID) throw new Error("Pair each PostHog key with a project ID");
  if (v.POSTHOG_ENDPOINT_API_KEY && (!values.POSTHOG_PROJECT_TOKEN?.trim() ||
    v.POSTHOG_ENDPOINT_API_KEY === v.POSTHOG_PERSONAL_API_KEY ||
    (v.POSTHOG_PROJECT_ID && v.POSTHOG_ENDPOINT_PROJECT_ID !== v.POSTHOG_PROJECT_ID))) {
    throw new Error("PostHog requires a project token and separate read and delete keys for the same project");
  }
  return Object.entries(v).flatMap(([key, value]) => value ? [`${key}=${value}`] : []);
}
