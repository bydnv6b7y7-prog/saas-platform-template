import { z } from "zod";

export const FEATURE_FLAG_KEY_PATTERN = /^[a-z][a-z0-9_.-]{1,63}$/;
export const FEATURE_FLAG_SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
export const FEATURE_FLAG_MAX_TARGET_USERS = 500;
export const FEATURE_FLAG_REASON_MAX_LENGTH = 500;

export const featureFlagKeySchema = z
  .string()
  .trim()
  .regex(
    FEATURE_FLAG_KEY_PATTERN,
    "Use 2–64 lowercase letters, digits, dots, underscores, or hyphens starting with a letter.",
  );

export const featureFlagValueTypeSchema = z.enum([
  "boolean",
  "string",
  "number",
  "json",
]);
export type FeatureFlagValueType = z.infer<typeof featureFlagValueTypeSchema>;

export type FeatureFlagValue = boolean | string | number | Record<string, unknown>;

export const featureFlagPlanSchema = z.enum(["free", "pro"]);
export type FeatureFlagPlan = z.infer<typeof featureFlagPlanSchema>;

export const featureFlagPlatformSchema = z.enum(["web", "ios", "api"]);
export type FeatureFlagPlatform = z.infer<typeof featureFlagPlatformSchema>;

const uniqueTrimmedStringList = (maxItems: number, maxLength: number) =>
  z
    .array(z.string().trim().min(1).max(maxLength))
    .max(maxItems)
    .transform((items) => [...new Set(items)]);

export const featureFlagRulesSchema = z.strictObject({
  allowUserIds: uniqueTrimmedStringList(FEATURE_FLAG_MAX_TARGET_USERS, 128).default([]),
  denyUserIds: uniqueTrimmedStringList(FEATURE_FLAG_MAX_TARGET_USERS, 128).default([]),
  allowedPlans: z
    .array(featureFlagPlanSchema)
    .max(2)
    .transform((items) => [...new Set(items)])
    .default([]),
  allowedPlatforms: z
    .array(featureFlagPlatformSchema)
    .max(3)
    .transform((items) => [...new Set(items)])
    .default([]),
  minAppVersion: z
    .string()
    .trim()
    .regex(FEATURE_FLAG_SEMVER_PATTERN, "Use semantic version format like 1.2.0.")
    .nullable()
    .default(null),
  rolloutPercentage: z.number().int().min(0).max(100).default(100),
});

export type FeatureFlagRules = z.infer<typeof featureFlagRulesSchema>;

export const DEFAULT_FEATURE_FLAG_RULES: Readonly<FeatureFlagRules> = Object.freeze({
  allowUserIds: [],
  denyUserIds: [],
  allowedPlans: [],
  allowedPlatforms: [],
  minAppVersion: null,
  rolloutPercentage: 100,
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidFeatureFlagValue(
  valueType: FeatureFlagValueType,
  value: unknown,
): boolean {
  switch (valueType) {
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string" && value.length <= 4096;
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "json":
      if (!isPlainRecord(value)) return false;
      try {
        return JSON.stringify(value).length <= 16_384;
      } catch {
        return false;
      }
  }
}

export function defaultValuesForFlagType(valueType: FeatureFlagValueType): {
  onValue: FeatureFlagValue;
  offValue: FeatureFlagValue;
} {
  switch (valueType) {
    case "boolean":
      return { onValue: true, offValue: false };
    case "string":
      return { onValue: "enabled", offValue: "disabled" };
    case "number":
      return { onValue: 1, offValue: 0 };
    case "json":
      return { onValue: { enabled: true }, offValue: { enabled: false } };
  }
}

const optionalReasonSchema = z
  .string()
  .trim()
  .max(FEATURE_FLAG_REASON_MAX_LENGTH)
  .optional();

function refineFlagValuePair(
  value: { valueType: FeatureFlagValueType; onValue: unknown; offValue: unknown },
  ctx: z.RefinementCtx,
) {
  if (!isValidFeatureFlagValue(value.valueType, value.onValue)) {
    ctx.addIssue({
      code: "custom",
      path: ["onValue"],
      message: `Enabled value must be a valid ${value.valueType}.`,
    });
  }
  if (!isValidFeatureFlagValue(value.valueType, value.offValue)) {
    ctx.addIssue({
      code: "custom",
      path: ["offValue"],
      message: `Disabled value must be a valid ${value.valueType}.`,
    });
  }
}

export const featureFlagCreateInputSchema = z
  .strictObject({
    key: featureFlagKeySchema,
    name: z.string().trim().min(1, "Enter a feature name.").max(120),
    description: z.string().trim().max(500).default(""),
    valueType: featureFlagValueTypeSchema.default("boolean"),
    enabled: z.boolean().default(false),
    onValue: z.unknown(),
    offValue: z.unknown(),
    rules: featureFlagRulesSchema.default({
      allowUserIds: [],
      denyUserIds: [],
      allowedPlans: [],
      allowedPlatforms: [],
      minAppVersion: null,
      rolloutPercentage: 100,
    }),
    reason: optionalReasonSchema,
  })
  .superRefine(refineFlagValuePair);

export type FeatureFlagCreateInput = z.infer<typeof featureFlagCreateInputSchema>;

export const featureFlagUpdateInputSchema = z
  .strictObject({
    key: featureFlagKeySchema,
    expectedRevision: z.number().int().min(1).max(2_147_483_646),
    name: z.string().trim().min(1, "Enter a feature name.").max(120),
    description: z.string().trim().max(500).default(""),
    valueType: featureFlagValueTypeSchema,
    enabled: z.boolean(),
    onValue: z.unknown(),
    offValue: z.unknown(),
    rules: featureFlagRulesSchema,
    reason: optionalReasonSchema,
  })
  .superRefine(refineFlagValuePair);

export type FeatureFlagUpdateInput = z.infer<typeof featureFlagUpdateInputSchema>;

export const featureFlagToggleInputSchema = z.strictObject({
  key: featureFlagKeySchema,
  expectedRevision: z.number().int().min(1).max(2_147_483_646),
  enabled: z.boolean(),
  reason: optionalReasonSchema,
});

export const featureFlagArchiveInputSchema = z.strictObject({
  key: featureFlagKeySchema,
  expectedRevision: z.number().int().min(1).max(2_147_483_646),
  archived: z.boolean(),
  reason: optionalReasonSchema,
});

export const featureFlagRollbackInputSchema = z.strictObject({
  key: featureFlagKeySchema,
  expectedRevision: z.number().int().min(1).max(2_147_483_646),
  targetRevision: z.number().int().min(1).max(2_147_483_646),
  reason: optionalReasonSchema,
});

export const featureFlagPreviewInputSchema = z.strictObject({
  key: featureFlagKeySchema,
  userId: z.string().trim().max(128).optional(),
  plan: featureFlagPlanSchema.optional(),
  platform: featureFlagPlatformSchema.optional(),
  appVersion: z
    .string()
    .trim()
    .regex(FEATURE_FLAG_SEMVER_PATTERN, "Use semantic version format like 1.2.0.")
    .optional(),
});

export const featureFlagClientContextSchema = z.strictObject({
  platform: featureFlagPlatformSchema.default("web"),
  appVersion: z
    .string()
    .trim()
    .regex(FEATURE_FLAG_SEMVER_PATTERN)
    .optional(),
});
