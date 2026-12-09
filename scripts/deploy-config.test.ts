import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildProductionDoctorConfigEnv,
  mergeEnvLines,
  parseDeployPolicy,
  resolveProductionProvisionEnv,
  setEnvFileValue,
} from "./deploy-config";

describe("deploy configuration helpers", () => {
  test("defaults to production with only email required and rejects unknown values", () => {
    expect(parseDeployPolicy({})).toEqual({ stage: "production", required: new Set(["email"]) });
    expect(parseDeployPolicy({ DEPLOY_STAGE: "staging", REQUIRED_INTEGRATIONS: "email" }))
      .toEqual({ stage: "staging", required: new Set(["email"]) });
    expect(parseDeployPolicy({ REQUIRED_INTEGRATIONS: "" }).required.size).toBe(0);
    expect(() => parseDeployPolicy({ DEPLOY_STAGE: "prod" })).toThrow();
    expect(() => parseDeployPolicy({ REQUIRED_INTEGRATIONS: "email,sms" })).toThrow(/sms/);
  });

  test("worker overrides replace inherited keys instead of duplicating them", () => {
    expect(mergeEnvLines(["A=1", "INGEST_ENABLED=false", "B=2"], ["INGEST_ENABLED=true", "C=3"]))
      .toEqual(["A=1", "INGEST_ENABLED=true", "B=2", "C=3"]);
  });

  test("writes values back without touching other lines or interpreting replacement patterns", () => {
    const path = join(mkdtempSync(join(tmpdir(), "deploy-config-")), ".env");
    writeFileSync(path, "A=1\nSECRET=old\n");
    setEnvFileValue(path, "SECRET", "new$&value");
    setEnvFileValue(path, "ADDED", "x");
    expect(readFileSync(path, "utf8")).toBe("A=1\nSECRET=new$&value\nADDED=x\n");
    expect(() => setEnvFileValue(path, "BAD", "a\nb")).toThrow();
  });

  test("keeps production secrets and AI credentials isolated from local apps/server/.env while letting production override operational knobs", () => {
    const localEnv = {
      BETTER_AUTH_SECRET: "local-dev-secret-do-not-leak-to-prod",
      COPILOT_MODEL_PROVIDER: "deepseek",
      COPILOT_MODEL: "deepseek-local",
      DEEPSEEK_API_KEY: "sk-local-deepseek",
      OPENROUTER_API_KEY: "sk-local-openrouter",
      LLM_API_KEY: "sk-local-llm",
      LLM_BASE_URL: "http://127.0.0.1:11434/v1",
      LLM_MODEL: "local-llama",
      METRICS_TOKEN: "local-metrics-token",
      LOG_LEVEL: "debug",
      HTTP_LOG_SAMPLE_RATE: "1",
      HTTP_SLOW_REQUEST_MS: "250",
      MASTRA_TRACE_RETENTION_DAYS: "7",
      ASSISTANT_CONTEXT_TOKEN_LIMIT: "16000",
    };

    const resolved = resolveProductionProvisionEnv(
      {
        LOG_LEVEL: "warn",
        HTTP_SLOW_REQUEST_MS: "1500",
        MASTRA_TRACE_RETENTION_DAYS: "21",
      },
      localEnv,
    );

    expect(resolved.betterAuthSecret).toBe("");
    expect(resolved.copilotModelProvider).toBe("openai-compatible");
    expect(resolved.copilotModel).toBe("");
    expect(resolved.deepseekApiKey).toBe("");
    expect(resolved.openrouterApiKey).toBe("");
    expect(resolved.llmApiKey).toBe("");
    expect(resolved.llmBaseUrl).toBe("");
    expect(resolved.llmModel).toBe("");
    expect(resolved.metricsToken).toBe("");
    expect(resolved.logLevel).toBe("warn");
    expect(resolved.httpLogSampleRate).toBe("1");
    expect(resolved.httpSlowRequestMs).toBe("1500");
    expect(resolved.mastraTraceRetentionDays).toBe("21");
    expect(resolved.assistantContextTokenLimit).toBe("16000");
  });

  test("doctor production config view does not inherit local auth, App Store, or PostHog secrets", () => {
    const prodView = buildProductionDoctorConfigEnv(
      { ADMIN_USER_IDS: "prod-admin" },
      {
        BETTER_AUTH_SECRET: "local-secret-value-at-least-32-chars",
        APP_STORE_ENABLED: "false",
        APP_STORE_ISSUER_ID: "local-issuer",
        APP_STORE_KEY_ID: "local-key",
        APP_STORE_PRIVATE_KEY_BASE64: "local-p8",
        POSTHOG_PROJECT_TOKEN: "phc_local_token_123456789012345",
        GOOGLE_CLIENT_ID: "shared-google-id",
      },
    );

    expect(prodView.ADMIN_USER_IDS).toBe("prod-admin");
    expect(prodView.GOOGLE_CLIENT_ID).toBe("shared-google-id");
    expect(prodView.BETTER_AUTH_SECRET).toBeUndefined();
    expect(prodView.APP_STORE_ENABLED).toBeUndefined();
    expect(prodView.APP_STORE_ISSUER_ID).toBeUndefined();
    expect(prodView.APP_STORE_KEY_ID).toBeUndefined();
    expect(prodView.APP_STORE_PRIVATE_KEY_BASE64).toBeUndefined();
    expect(prodView.POSTHOG_PROJECT_TOKEN).toBeUndefined();
  });

  test("validate-release-config.sh rejects whitespace-only secrets and missing worker IDs when required", () => {
    const script = new URL("./validate-release-config.sh", import.meta.url).pathname;
    const baseEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GITHUB_REF: "refs/heads/main",
      DEPLOY_STAGE: "production",
      REQUIRED_INTEGRATIONS: "email",
      REQUIRE_WORKER: "false",
      IMAGE_NAMESPACE: "acme",
      VITE_BRAND_NAME: "Northwind",
      VITE_ENABLE_INDEXING: "false",
      VITE_SERVER_URL: "https://api.example.com",
      VITE_WEB_URL: "https://app.example.com",
      DOKPLOY_URL: "https://deploy.example.com",
      DOKPLOY_API_KEY: "dokploy-key",
      DOKPLOY_MIGRATION_APPLICATION_ID: "mig-1",
      DOKPLOY_SERVER_APPLICATION_ID: "srv-1",
      DOKPLOY_WEB_APPLICATION_ID: "web-1",
      DOCKER_REGISTRY_USERNAME: "user",
      DOCKER_REGISTRY_PASSWORD: "password",
      VITE_POSTHOG_HOST: "https://t.example.com",
      POSTHOG_HOST: "https://us.i.posthog.com",
      POSTHOG_BROWSER_DEFAULT: "https://t.example.com",
    };

    const ok = Bun.spawnSync(["bash", script], { env: baseEnv, stdout: "pipe", stderr: "pipe" });
    expect(ok.exitCode).toBe(0);

    const blankSecret = Bun.spawnSync(["bash", script], {
      env: { ...baseEnv, DOKPLOY_API_KEY: "   " },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(blankSecret.exitCode).toBe(1);
    expect(blankSecret.stdout.toString()).toContain("DOKPLOY_API_KEY");

    const missingWorker = Bun.spawnSync(["bash", script], {
      env: { ...baseEnv, REQUIRE_WORKER: "true" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(missingWorker.exitCode).toBe(1);
    expect(missingWorker.stdout.toString()).toContain("DOKPLOY_WORKER_APPLICATION_ID");

    const withWorker = Bun.spawnSync(["bash", script], {
      env: { ...baseEnv, REQUIRE_WORKER: "true", DOKPLOY_WORKER_APPLICATION_ID: "wrk-1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(withWorker.exitCode).toBe(0);
  });
});
