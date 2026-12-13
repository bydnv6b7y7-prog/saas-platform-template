import { describe, expect, it } from "bun:test";
import {
  DEFAULT_FEATURE_FLAG_RULES,
  featureFlagCreateInputSchema,
} from "@northwind/env/feature-flags";
import { ErrorCode, OpenFeature, StandardResolutionReasons } from "@openfeature/server-sdk";

import {
  compareSemver,
  evaluateFeatureFlagRecord,
  PostgresFeatureFlagProvider,
  rolloutBucket,
  type FeatureFlagSnapshot,
} from "./feature-flags";

function makeFlag(overrides: Partial<FeatureFlagSnapshot> = {}): FeatureFlagSnapshot {
  return {
    key: "assistant.voice_mode",
    name: "Voice Mode",
    description: "Controls voice assistant input",
    valueType: "boolean",
    enabled: true,
    onValue: true,
    offValue: false,
    rules: { ...DEFAULT_FEATURE_FLAG_RULES },
    archived: false,
    revision: 1,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    updatedBy: "admin-1",
    ...overrides,
  };
}

describe("feature flag contract validation", () => {
  it("accepts valid typed flags and rejects mismatched value types or bad keys", () => {
    expect(
      featureFlagCreateInputSchema.safeParse({
        key: "billing.new_checkout",
        name: "New Checkout",
        valueType: "boolean",
        enabled: false,
        onValue: true,
        offValue: false,
      }).success,
    ).toBe(true);

    expect(
      featureFlagCreateInputSchema.safeParse({
        key: "Invalid Key!",
        name: "Bad",
        valueType: "boolean",
        enabled: true,
        onValue: true,
        offValue: false,
      }).success,
    ).toBe(false);

    expect(
      featureFlagCreateInputSchema.safeParse({
        key: "quota.multiplier",
        name: "Multiplier",
        valueType: "number",
        enabled: true,
        onValue: "not-a-number",
        offValue: 1,
      }).success,
    ).toBe(false);

    expect(
      featureFlagCreateInputSchema.safeParse({
        key: "ios.feature",
        name: "iOS Gate",
        valueType: "boolean",
        enabled: true,
        onValue: true,
        offValue: false,
        rules: {
          ...DEFAULT_FEATURE_FLAG_RULES,
          minAppVersion: "v1.2",
        },
      }).success,
    ).toBe(false);
  });
});

describe("feature flag deterministic evaluation", () => {
  it("enforces kill-switch and archive precedence above allowlists", () => {
    const disabled = makeFlag({
      enabled: false,
      rules: { ...DEFAULT_FEATURE_FLAG_RULES, allowUserIds: ["vip-1"] },
    });
    expect(evaluateFeatureFlagRecord(disabled, { targetingKey: "vip-1" })).toEqual({
      matched: false,
      value: false,
      variant: "off",
      reason: StandardResolutionReasons.DISABLED,
    });

    const archived = makeFlag({
      enabled: true,
      archived: true,
      rules: { ...DEFAULT_FEATURE_FLAG_RULES, allowUserIds: ["vip-1"] },
    });
    expect(evaluateFeatureFlagRecord(archived, { targetingKey: "vip-1" }).value).toBe(false);
  });

  it("applies denyUserIds before allowUserIds and allowUserIds before plan/platform/rollout gates", () => {
    const flag = makeFlag({
      rules: {
        allowUserIds: ["user-allow", "user-both"],
        denyUserIds: ["user-both"],
        allowedPlans: ["pro"],
        allowedPlatforms: ["ios"],
        minAppVersion: "2.0.0",
        rolloutPercentage: 0,
      },
    });
    expect(
      evaluateFeatureFlagRecord(flag, { targetingKey: "user-both", plan: "pro", platform: "ios", appVersion: "3.0.0" })
        .value,
    ).toBe(false);
    expect(
      evaluateFeatureFlagRecord(flag, { targetingKey: "user-allow", plan: "free", platform: "web" })
        .value,
    ).toBe(true);
    expect(
      evaluateFeatureFlagRecord(flag, { targetingKey: "user-other", plan: "pro", platform: "ios", appVersion: "2.0.0" })
        .value,
    ).toBe(false);
  });

  it("compares semantic versions numerically rather than lexicographically", () => {
    expect(compareSemver("1.10.0", "1.9.0")).toBeGreaterThan(0);
    expect(compareSemver("1.9.9", "1.10.0")).toBeLessThan(0);
    expect(compareSemver("2.0.0", "2.0.0")).toBe(0);

    const flag = makeFlag({
      rules: { ...DEFAULT_FEATURE_FLAG_RULES, minAppVersion: "1.10.0" },
    });
    expect(evaluateFeatureFlagRecord(flag, { appVersion: "1.9.5" }).value).toBe(false);
    expect(evaluateFeatureFlagRecord(flag, { appVersion: "1.10.0" }).value).toBe(true);
    expect(evaluateFeatureFlagRecord(flag, { appVersion: "1.11.0" }).value).toBe(true);
    expect(evaluateFeatureFlagRecord(flag, {}).value).toBe(false);
  });

  it("fails closed for partial rollouts without a targetingKey and hashes stably with one", () => {
    const flag = makeFlag({
      rules: { ...DEFAULT_FEATURE_FLAG_RULES, rolloutPercentage: 50 },
    });
    expect(evaluateFeatureFlagRecord(flag, {}).value).toBe(false);

    const bucketA = rolloutBucket(flag.key, "user-42");
    expect(bucketA).toBe(rolloutBucket(flag.key, "user-42"));
    expect(evaluateFeatureFlagRecord(flag, { targetingKey: "user-42" }).value).toBe(
      bucketA < 50,
    );
  });
});

describe("OpenFeature PostgresFeatureFlagProvider", () => {
  it("resolves boolean, string, number, and object flags and handles cache invalidation & errors", async () => {
    const store = new Map<string, FeatureFlagSnapshot>([
      ["flag.bool", makeFlag({ key: "flag.bool", valueType: "boolean", enabled: true, onValue: true, offValue: false })],
      ["flag.str", makeFlag({ key: "flag.str", valueType: "string", enabled: true, onValue: "v2", offValue: "v1" })],
      ["flag.num", makeFlag({ key: "flag.num", valueType: "number", enabled: true, onValue: 42, offValue: 10 })],
      ["flag.obj", makeFlag({ key: "flag.obj", valueType: "json", enabled: true, onValue: { maxItems: 5 }, offValue: { maxItems: 1 } })],
    ]);
    let reads = 0;
    const provider = new PostgresFeatureFlagProvider(
      {
        async get(key) {
          reads += 1;
          return store.get(key) ?? null;
        },
      },
      { cacheTtlMs: 60_000 },
    );

    const domain = `test-domain-${crypto.randomUUID()}`;
    await OpenFeature.setProviderAndWait(domain, provider);
    const client = OpenFeature.getClient(domain);

    expect(await client.getBooleanValue("flag.bool", false)).toBe(true);
    expect(await client.getBooleanValue("flag.bool", false)).toBe(true);
    expect(reads).toBe(1); // served from TTL cache

    store.set("flag.bool", makeFlag({ key: "flag.bool", enabled: false, onValue: true, offValue: false }));
    provider.invalidateCache("flag.bool");
    expect(await client.getBooleanValue("flag.bool", true)).toBe(false);
    expect(reads).toBe(2);

    expect(await client.getStringValue("flag.str", "fallback")).toBe("v2");
    expect(await client.getNumberValue("flag.num", 0)).toBe(42);
    expect(await client.getObjectValue("flag.obj", { maxItems: 0 })).toEqual({ maxItems: 5 });

    const missing = await client.getBooleanDetails("flag.missing", false);
    expect(missing.value).toBe(false);
    expect(missing.errorCode).toBe(ErrorCode.FLAG_NOT_FOUND);

    const mismatch = await client.getNumberDetails("flag.str", 99);
    expect(mismatch.value).toBe(99);
    expect(mismatch.errorCode).toBe(ErrorCode.TYPE_MISMATCH);
  });
});
