import { readFileSync, writeFileSync } from "node:fs";

export const INTEGRATIONS = ["email", "stripe", "posthog"] as const;
export type Integration = (typeof INTEGRATIONS)[number];

/**
 * DEPLOY_STAGE picks the Stripe key mode a deployment accepts (production = Live, staging = Test).
 * REQUIRED_INTEGRATIONS lists integrations whose absence must stop a release; any other integration
 * is simply left off when its whole variable group is empty.
 */
export function parseDeployPolicy(env: Record<string, string | undefined>) {
  const stage = (env.DEPLOY_STAGE?.trim() || "production") as "production" | "staging";
  if (stage !== "production" && stage !== "staging") throw new Error("DEPLOY_STAGE must be production or staging");
  const listed = (env.REQUIRED_INTEGRATIONS ?? "email").split(",").map((value) => value.trim()).filter(Boolean);
  const unknown = listed.filter((value) => !(INTEGRATIONS as readonly string[]).includes(value));
  if (unknown.length) throw new Error(`REQUIRED_INTEGRATIONS has unknown entries: ${unknown.join(", ")} (allowed: ${INTEGRATIONS.join(", ")})`);
  return { stage, required: new Set(listed as Integration[]) };
}

/** Later lines replace earlier lines with the same key, keeping the first position. */
export function mergeEnvLines(base: string[], overrides: string[]): string[] {
  const key = (line: string) => line.slice(0, line.indexOf("="));
  const replaced = new Map(overrides.map((line) => [key(line), line]));
  const merged = base.map((line) => replaced.get(key(line)) ?? line);
  const present = new Set(base.map(key));
  return [...merged, ...overrides.filter((line) => !present.has(key(line)))];
}

/** Sets KEY=value in a dotenv file, replacing an existing line or appending one. */
export function setEnvFileValue(path: string, key: string, value: string): void {
  if (/[\r\n]/.test(value)) throw new Error(`${key} must be a single-line value`);
  const current = readFileSync(path, "utf8");
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, "m");
  writeFileSync(path, pattern.test(current) ? current.replace(pattern, () => line) : `${current.trimEnd()}\n${line}\n`);
}

type EnvRecord = Record<string, string | undefined>;

/**
 * Resolves production AI, auth secret, and operational settings without silently
 * inheriting local development credentials from `apps/server/.env`.
 */
export function resolveProductionProvisionEnv(productionEnv: EnvRecord, localEnv: EnvRecord) {
  const prod = (key: string) => productionEnv[key]?.trim() ?? "";
  const operational = (key: string, fallback: string) =>
    productionEnv[key]?.trim() || localEnv[key]?.trim() || fallback;

  return {
    betterAuthSecret: prod("BETTER_AUTH_SECRET"),
    copilotModelProvider: prod("COPILOT_MODEL_PROVIDER") || "openai-compatible",
    copilotModel: prod("COPILOT_MODEL"),
    deepseekApiKey: prod("DEEPSEEK_API_KEY"),
    openrouterApiKey: prod("OPENROUTER_API_KEY"),
    llmApiKey: prod("LLM_API_KEY"),
    llmBaseUrl: prod("LLM_BASE_URL"),
    llmModel: prod("LLM_MODEL"),
    metricsToken: prod("METRICS_TOKEN"),
    logLevel: operational("LOG_LEVEL", "info"),
    httpLogSampleRate: operational("HTTP_LOG_SAMPLE_RATE", "0.1"),
    httpSlowRequestMs: operational("HTTP_SLOW_REQUEST_MS", "1000"),
    mastraTraceRetentionDays: operational("MASTRA_TRACE_RETENTION_DAYS", "14"),
    assistantContextTokenLimit: operational("ASSISTANT_CONTEXT_TOKEN_LIMIT", "32000"),
  };
}

/**
 * Builds the config-check view for `doctor --deploy`: keeps production-only secrets,
 * billing flags, and analytics tokens strictly isolated from `apps/server/.env`.
 */
export function buildProductionDoctorConfigEnv(productionEnv: EnvRecord, localEnv: EnvRecord): EnvRecord {
  return {
    ...localEnv,
    ...productionEnv,
    BETTER_AUTH_SECRET: productionEnv.BETTER_AUTH_SECRET,
    APP_STORE_ENABLED: productionEnv.APP_STORE_ENABLED,
    APP_STORE_ISSUER_ID: productionEnv.APP_STORE_ISSUER_ID,
    APP_STORE_KEY_ID: productionEnv.APP_STORE_KEY_ID,
    APP_STORE_PRIVATE_KEY_BASE64: productionEnv.APP_STORE_PRIVATE_KEY_BASE64,
    POSTHOG_PROJECT_TOKEN: productionEnv.POSTHOG_PROJECT_TOKEN,
    POSTHOG_ENDPOINT_API_KEY: productionEnv.POSTHOG_ENDPOINT_API_KEY,
    POSTHOG_ENDPOINT_PROJECT_ID: productionEnv.POSTHOG_ENDPOINT_PROJECT_ID,
    POSTHOG_PERSONAL_API_KEY: productionEnv.POSTHOG_PERSONAL_API_KEY,
    POSTHOG_PROJECT_ID: productionEnv.POSTHOG_PROJECT_ID,
    STRIPE_REPORT_ACCOUNT_ID: productionEnv.STRIPE_REPORT_ACCOUNT_ID,
    APPLE_REPORT_VENDOR: productionEnv.APPLE_REPORT_VENDOR,
    APPLE_REPORT_PRODUCTS: productionEnv.APPLE_REPORT_PRODUCTS,
  };
}
