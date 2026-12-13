import { createHash } from "node:crypto";
import { and, db, desc, eq, ilike, or, sql } from "@northwind/db";
import {
  featureFlags,
  featureFlagsAudit,
  type FeatureFlagRules,
  type FeatureFlagValueType,
} from "@northwind/db/schema/feature-flags";
import {
  featureFlagCreateInputSchema,
  featureFlagRulesSchema,
  featureFlagUpdateInputSchema,
  type FeatureFlagCreateInput,
  type FeatureFlagPlan,
  type FeatureFlagPlatform,
  type FeatureFlagUpdateInput,
  type FeatureFlagValue,
} from "@northwind/env/feature-flags";
import {
  ErrorCode,
  OpenFeature,
  StandardResolutionReasons,
  type EvaluationContext,
  type JsonValue,
  type Provider,
  type ResolutionDetails,
} from "@openfeature/server-sdk";
import { TRPCError } from "@trpc/server";

import { normalizeAuditReason, recordAdminAudit } from "./audit-log";

export type FeatureFlagSnapshot = {
  key: string;
  name: string;
  description: string;
  valueType: FeatureFlagValueType;
  enabled: boolean;
  onValue: FeatureFlagValue;
  offValue: FeatureFlagValue;
  rules: FeatureFlagRules;
  archived: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
};

export type FeatureFlagEvaluationContext = {
  targetingKey?: string;
  plan?: FeatureFlagPlan;
  platform?: FeatureFlagPlatform;
  appVersion?: string;
};

export type FeatureFlagEvaluationResult = {
  matched: boolean;
  value: FeatureFlagValue;
  variant: "on" | "off";
  reason: string;
};

type FlagRow = typeof featureFlags.$inferSelect;

const FEATURE_FLAG_ADVISORY_LOCK_NS = 813;

function requireUnarchived(current: FeatureFlagSnapshot) {
  if (current.archived) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Restore the archived flag before enabling or rolling it back.",
    });
  }
}

function toSnapshot(row: FlagRow): FeatureFlagSnapshot {
  return {
    key: row.key,
    name: row.name,
    description: row.description,
    valueType: row.valueType,
    enabled: row.enabled,
    onValue: row.onValue as FeatureFlagValue,
    offValue: row.offValue as FeatureFlagValue,
    rules: featureFlagRulesSchema.parse(row.rules),
    archived: row.archived,
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
  };
}

function toAuditPayload(snapshot: FeatureFlagSnapshot): Record<string, unknown> {
  return {
    name: snapshot.name,
    description: snapshot.description,
    valueType: snapshot.valueType,
    enabled: snapshot.enabled,
    onValue: snapshot.onValue,
    offValue: snapshot.offValue,
    rules: snapshot.rules,
    archived: snapshot.archived,
  };
}

export function compareSemver(left: string, right: string): number {
  const a = left.split(".").map((part) => Number.parseInt(part, 10));
  const b = right.split(".").map((part) => Number.parseInt(part, 10));
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Deterministic bucket in [0, 99] for percentage rollout using SHA-256(key:subject). */
export function rolloutBucket(flagKey: string, targetingKey: string): number {
  const digest = createHash("sha256").update(`${flagKey}:${targetingKey}`).digest();
  return digest.readUInt32BE(0) % 100;
}

/**
 * Pure, deterministic evaluation with explicit precedence:
 * 1. archived or disabled -> offValue (instant kill-switch)
 * 2. denyUserIds -> offValue
 * 3. allowUserIds -> onValue
 * 4. plan / platform / minAppVersion gates -> offValue when unmet
 * 5. rolloutPercentage -> deterministic hash bucket (fail-closed when targetingKey missing and < 100%)
 * 6. matched -> onValue
 */
export function evaluateFeatureFlagRecord(
  flag: Pick<
    FeatureFlagSnapshot,
    "key" | "enabled" | "archived" | "onValue" | "offValue" | "rules"
  >,
  context: FeatureFlagEvaluationContext,
): FeatureFlagEvaluationResult {
  if (flag.archived || !flag.enabled) {
    return {
      matched: false,
      value: flag.offValue,
      variant: "off",
      reason: StandardResolutionReasons.DISABLED,
    };
  }

  const subject = context.targetingKey?.trim() || undefined;
  const rules = flag.rules;

  if (subject && rules.denyUserIds.includes(subject)) {
    return {
      matched: false,
      value: flag.offValue,
      variant: "off",
      reason: StandardResolutionReasons.TARGETING_MATCH,
    };
  }

  if (subject && rules.allowUserIds.includes(subject)) {
    return {
      matched: true,
      value: flag.onValue,
      variant: "on",
      reason: StandardResolutionReasons.TARGETING_MATCH,
    };
  }

  if (rules.allowedPlans.length > 0) {
    if (!context.plan || !rules.allowedPlans.includes(context.plan)) {
      return {
        matched: false,
        value: flag.offValue,
        variant: "off",
        reason: StandardResolutionReasons.TARGETING_MATCH,
      };
    }
  }

  if (rules.allowedPlatforms.length > 0) {
    if (!context.platform || !rules.allowedPlatforms.includes(context.platform)) {
      return {
        matched: false,
        value: flag.offValue,
        variant: "off",
        reason: StandardResolutionReasons.TARGETING_MATCH,
      };
    }
  }

  if (rules.minAppVersion) {
    if (!context.appVersion || compareSemver(context.appVersion, rules.minAppVersion) < 0) {
      return {
        matched: false,
        value: flag.offValue,
        variant: "off",
        reason: StandardResolutionReasons.TARGETING_MATCH,
      };
    }
  }

  if (rules.rolloutPercentage <= 0) {
    return {
      matched: false,
      value: flag.offValue,
      variant: "off",
      reason: StandardResolutionReasons.SPLIT,
    };
  }

  if (rules.rolloutPercentage < 100) {
    if (!subject) {
      return {
        matched: false,
        value: flag.offValue,
        variant: "off",
        reason: StandardResolutionReasons.SPLIT,
      };
    }
    const bucket = rolloutBucket(flag.key, subject);
    const inRollout = bucket < rules.rolloutPercentage;
    return {
      matched: inRollout,
      value: inRollout ? flag.onValue : flag.offValue,
      variant: inRollout ? "on" : "off",
      reason: StandardResolutionReasons.SPLIT,
    };
  }

  return {
    matched: true,
    value: flag.onValue,
    variant: "on",
    reason: StandardResolutionReasons.STATIC,
  };
}

export function createFeatureFlagsStore(
  database: typeof db = db,
  options: { onChange?: (key: string) => void } = {},
) {
  const notify = (key: string) => {
    options.onChange?.(key);
  };

  return {
    async list(filters: {
      includeArchived?: boolean;
      search?: string;
      enabled?: boolean;
    } = {}): Promise<FeatureFlagSnapshot[]> {
      const conditions = [];
      if (!filters.includeArchived) {
        conditions.push(eq(featureFlags.archived, false));
      }
      if (typeof filters.enabled === "boolean") {
        conditions.push(eq(featureFlags.enabled, filters.enabled));
      }
      const trimmedSearch = filters.search?.trim();
      if (trimmedSearch) {
        const pattern = `%${trimmedSearch.replace(/[%_\\]/g, "\\$&")}%`;
        conditions.push(
          or(
            ilike(featureFlags.key, pattern),
            ilike(featureFlags.name, pattern),
            ilike(featureFlags.description, pattern),
          ),
        );
      }

      const rows = await database
        .select()
        .from(featureFlags)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(desc(featureFlags.updatedAt), featureFlags.key);
      return rows.map(toSnapshot);
    },

    async get(key: string): Promise<FeatureFlagSnapshot | null> {
      const [row] = await database
        .select()
        .from(featureFlags)
        .where(eq(featureFlags.key, key));
      return row ? toSnapshot(row) : null;
    },

    async create(
      input: FeatureFlagCreateInput & { actorId: string },
    ): Promise<FeatureFlagSnapshot> {
      const parsed = featureFlagCreateInputSchema.parse({
        key: input.key,
        name: input.name,
        description: input.description,
        valueType: input.valueType,
        enabled: input.enabled,
        onValue: input.onValue,
        offValue: input.offValue,
        rules: input.rules,
        reason: input.reason,
      });
      const reason = normalizeAuditReason(parsed.reason);

      const created = await database.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(${FEATURE_FLAG_ADVISORY_LOCK_NS}, hashtext(${parsed.key}))`,
        );
        const [existing] = await tx
          .select({ key: featureFlags.key })
          .from(featureFlags)
          .where(eq(featureFlags.key, parsed.key));
        if (existing) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `Feature flag "${parsed.key}" already exists.`,
          });
        }

        const now = new Date();
        const [row] = await tx
          .insert(featureFlags)
          .values({
            key: parsed.key,
            name: parsed.name,
            description: parsed.description,
            valueType: parsed.valueType,
            enabled: parsed.enabled,
            onValue: parsed.onValue,
            offValue: parsed.offValue,
            rules: parsed.rules,
            archived: false,
            revision: 1,
            createdAt: now,
            updatedAt: now,
            updatedBy: input.actorId,
          })
          .returning();
        const snap = toSnapshot(row!);
        const afterPayload = toAuditPayload(snap);

        await tx.insert(featureFlagsAudit).values({
          flagKey: snap.key,
          revision: 1,
          actorId: input.actorId,
          action: "create",
          reason,
          createdAt: now,
          before: null,
          after: afterPayload,
        });
        await recordAdminAudit(tx, {
          actorId: input.actorId,
          resourceType: "feature_flag",
          resourceId: snap.key,
          action: "create",
          reason,
          before: null,
          after: afterPayload,
          metadata: { revision: 1 },
          createdAt: now,
        });
        return snap;
      });

      notify(created.key);
      return created;
    },

    async update(
      input: FeatureFlagUpdateInput & { actorId: string },
    ): Promise<FeatureFlagSnapshot> {
      const parsed = featureFlagUpdateInputSchema.parse({
        key: input.key,
        expectedRevision: input.expectedRevision,
        name: input.name,
        description: input.description,
        valueType: input.valueType,
        enabled: input.enabled,
        onValue: input.onValue,
        offValue: input.offValue,
        rules: input.rules,
        reason: input.reason,
      });
      const reason = normalizeAuditReason(parsed.reason);

      const updated = await database.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(${FEATURE_FLAG_ADVISORY_LOCK_NS}, hashtext(${parsed.key}))`,
        );
        const [existingRow] = await tx
          .select()
          .from(featureFlags)
          .where(eq(featureFlags.key, parsed.key));
        if (!existingRow) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Feature flag "${parsed.key}" was not found.`,
          });
        }
        const current = toSnapshot(existingRow);
        if (current.revision !== parsed.expectedRevision) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Feature flag changed. Reload the latest values before saving.",
          });
        }

        if (parsed.enabled) requireUnarchived(current);
        const beforePayload = toAuditPayload(current);
        const nextCandidate = {
          name: parsed.name,
          description: parsed.description,
          valueType: parsed.valueType,
          enabled: parsed.enabled,
          onValue: parsed.onValue,
          offValue: parsed.offValue,
          rules: parsed.rules,
          archived: current.archived,
        };
        if (JSON.stringify(beforePayload) === JSON.stringify(nextCandidate)) {
          return current;
        }

        const revision = current.revision + 1;
        const now = new Date();
        const [row] = await tx
          .update(featureFlags)
          .set({
            ...nextCandidate,
            revision,
            updatedAt: now,
            updatedBy: input.actorId,
          })
          .where(eq(featureFlags.key, parsed.key))
          .returning();
        const snap = toSnapshot(row!);
        const afterPayload = toAuditPayload(snap);

        await tx.insert(featureFlagsAudit).values({
          flagKey: snap.key,
          revision,
          actorId: input.actorId,
          action: "update",
          reason,
          createdAt: now,
          before: beforePayload,
          after: afterPayload,
        });
        await recordAdminAudit(tx, {
          actorId: input.actorId,
          resourceType: "feature_flag",
          resourceId: snap.key,
          action: "update",
          reason,
          before: beforePayload,
          after: afterPayload,
          metadata: { revision },
          createdAt: now,
        });
        return snap;
      });

      notify(updated.key);
      return updated;
    },

    async toggle(input: {
      key: string;
      expectedRevision: number;
      enabled: boolean;
      reason?: string;
      actorId: string;
    }): Promise<FeatureFlagSnapshot> {
      const reason = normalizeAuditReason(input.reason);
      const toggled = await database.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(${FEATURE_FLAG_ADVISORY_LOCK_NS}, hashtext(${input.key}))`,
        );
        const [existingRow] = await tx
          .select()
          .from(featureFlags)
          .where(eq(featureFlags.key, input.key));
        if (!existingRow) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Feature flag "${input.key}" was not found.`,
          });
        }
        const current = toSnapshot(existingRow);
        if (current.revision !== input.expectedRevision) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Feature flag changed. Reload before toggling.",
          });
        }
        if (input.enabled) requireUnarchived(current);
        if (current.enabled === input.enabled) return current;

        const beforePayload = toAuditPayload(current);
        const revision = current.revision + 1;
        const now = new Date();
        const [row] = await tx
          .update(featureFlags)
          .set({
            enabled: input.enabled,
            revision,
            updatedAt: now,
            updatedBy: input.actorId,
          })
          .where(eq(featureFlags.key, input.key))
          .returning();
        const snap = toSnapshot(row!);
        const afterPayload = toAuditPayload(snap);

        await tx.insert(featureFlagsAudit).values({
          flagKey: snap.key,
          revision,
          actorId: input.actorId,
          action: "toggle",
          reason,
          createdAt: now,
          before: beforePayload,
          after: afterPayload,
        });
        await recordAdminAudit(tx, {
          actorId: input.actorId,
          resourceType: "feature_flag",
          resourceId: snap.key,
          action: "toggle",
          reason,
          before: beforePayload,
          after: afterPayload,
          metadata: { revision, enabled: input.enabled },
          createdAt: now,
        });
        return snap;
      });

      notify(toggled.key);
      return toggled;
    },

    async archive(input: {
      key: string;
      expectedRevision: number;
      archived: boolean;
      reason?: string;
      actorId: string;
    }): Promise<FeatureFlagSnapshot> {
      const reason = normalizeAuditReason(input.reason);
      const next = await database.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(${FEATURE_FLAG_ADVISORY_LOCK_NS}, hashtext(${input.key}))`,
        );
        const [existingRow] = await tx
          .select()
          .from(featureFlags)
          .where(eq(featureFlags.key, input.key));
        if (!existingRow) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Feature flag "${input.key}" was not found.`,
          });
        }
        const current = toSnapshot(existingRow);
        if (current.revision !== input.expectedRevision) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Feature flag changed. Reload before updating archive state.",
          });
        }
        if (current.archived === input.archived) return current;

        const beforePayload = toAuditPayload(current);
        const revision = current.revision + 1;
        const now = new Date();
        // Neither archiving nor restoring grants access. Enabling requires a separate change.
        const [row] = await tx
          .update(featureFlags)
          .set({
            archived: input.archived,
            enabled: false,
            revision,
            updatedAt: now,
            updatedBy: input.actorId,
          })
          .where(eq(featureFlags.key, input.key))
          .returning();
        const snap = toSnapshot(row!);
        const afterPayload = toAuditPayload(snap);
        const action = input.archived ? "archive" : "restore";

        await tx.insert(featureFlagsAudit).values({
          flagKey: snap.key,
          revision,
          actorId: input.actorId,
          action,
          reason,
          createdAt: now,
          before: beforePayload,
          after: afterPayload,
        });
        await recordAdminAudit(tx, {
          actorId: input.actorId,
          resourceType: "feature_flag",
          resourceId: snap.key,
          action,
          reason,
          before: beforePayload,
          after: afterPayload,
          metadata: { revision },
          createdAt: now,
        });
        return snap;
      });

      notify(next.key);
      return next;
    },

    async rollback(input: {
      key: string;
      expectedRevision: number;
      targetRevision: number;
      reason?: string;
      actorId: string;
    }): Promise<FeatureFlagSnapshot> {
      const reason = normalizeAuditReason(input.reason);
      const rolled = await database.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(${FEATURE_FLAG_ADVISORY_LOCK_NS}, hashtext(${input.key}))`,
        );
        const [existingRow] = await tx
          .select()
          .from(featureFlags)
          .where(eq(featureFlags.key, input.key));
        if (!existingRow) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Feature flag "${input.key}" was not found.`,
          });
        }
        const current = toSnapshot(existingRow);
        if (current.revision !== input.expectedRevision) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Feature flag changed. Reload before rolling back.",
          });
        }
        requireUnarchived(current);
        const [targetAudit] = await tx
          .select()
          .from(featureFlagsAudit)
          .where(
            and(
              eq(featureFlagsAudit.flagKey, input.key),
              eq(featureFlagsAudit.revision, input.targetRevision),
            ),
          );
        if (!targetAudit) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Revision ${input.targetRevision} does not exist.`,
          });
        }

        const targetState = targetAudit.after as {
          name: string;
          description: string;
          valueType: FeatureFlagValueType;
          enabled: boolean;
          onValue: unknown;
          offValue: unknown;
          rules: FeatureFlagRules;
          archived: boolean;
        };
        const parsedRules = featureFlagRulesSchema.parse(targetState.rules);
        const beforePayload = toAuditPayload(current);
        const revision = current.revision + 1;
        const now = new Date();
        const [row] = await tx
          .update(featureFlags)
          .set({
            name: targetState.name,
            description: targetState.description,
            valueType: targetState.valueType,
            enabled: targetState.enabled,
            onValue: targetState.onValue,
            offValue: targetState.offValue,
            rules: parsedRules,
            archived: targetState.archived,
            revision,
            updatedAt: now,
            updatedBy: input.actorId,
          })
          .where(eq(featureFlags.key, input.key))
          .returning();
        const snap = toSnapshot(row!);
        const afterPayload = toAuditPayload(snap);

        await tx.insert(featureFlagsAudit).values({
          flagKey: snap.key,
          revision,
          actorId: input.actorId,
          action: "rollback",
          reason,
          createdAt: now,
          before: beforePayload,
          after: afterPayload,
        });
        await recordAdminAudit(tx, {
          actorId: input.actorId,
          resourceType: "feature_flag",
          resourceId: snap.key,
          action: "rollback",
          reason,
          before: beforePayload,
          after: afterPayload,
          metadata: { revision, targetRevision: input.targetRevision },
          createdAt: now,
        });
        return snap;
      });

      notify(rolled.key);
      return rolled;
    },

    async history(key: string) {
      const rows = await database
        .select()
        .from(featureFlagsAudit)
        .where(eq(featureFlagsAudit.flagKey, key))
        .orderBy(desc(featureFlagsAudit.revision))
        .limit(30);
      return rows.map((row) => ({
        revision: row.revision,
        actorId: row.actorId,
        action: row.action,
        reason: row.reason ?? null,
        createdAt: row.createdAt.toISOString(),
        before: row.before ?? null,
        after: row.after,
      }));
    },

    async evaluateAll(context: FeatureFlagEvaluationContext): Promise<Record<string, FeatureFlagValue>> {
      const activeFlags = await database
        .select()
        .from(featureFlags)
        .where(eq(featureFlags.archived, false));
      const evaluated: Record<string, FeatureFlagValue> = {};
      for (const row of activeFlags) {
        const snap = toSnapshot(row);
        evaluated[snap.key] = evaluateFeatureFlagRecord(snap, context).value;
      }
      return evaluated;
    },
  };
}

export type FeatureFlagsStore = ReturnType<typeof createFeatureFlagsStore>;

function extractContext(context: EvaluationContext): FeatureFlagEvaluationContext {
  const plan =
    context.plan === "free" || context.plan === "pro" ? context.plan : undefined;
  const platform =
    context.platform === "web" || context.platform === "ios" || context.platform === "api"
      ? context.platform
      : undefined;
  const appVersion =
    typeof context.appVersion === "string" ? context.appVersion : undefined;
  return {
    targetingKey: typeof context.targetingKey === "string" ? context.targetingKey : undefined,
    plan,
    platform,
    appVersion,
  };
}

/**
 * OpenFeature server-side provider backed by PostgreSQL (`public.feature_flags`).
 * Uses a short bounded TTL cache (default 5s) with immediate invalidation on local admin writes.
 */
export class PostgresFeatureFlagProvider implements Provider {
  readonly metadata = {
    name: "northwind-postgres-feature-flags",
  } as const;
  readonly runsOn = "server" as const;

  private readonly cache = new Map<string, { expiresAt: number; value: FeatureFlagSnapshot | null }>();
  private readonly ttlMs: number;
  private readonly reader: Pick<FeatureFlagsStore, "get">;

  constructor(reader: Pick<FeatureFlagsStore, "get">, options: { cacheTtlMs?: number } = {}) {
    this.reader = reader;
    this.ttlMs = options.cacheTtlMs ?? 5_000;
  }

  invalidateCache(key?: string): void {
    if (key) {
      this.cache.delete(key);
    } else {
      this.cache.clear();
    }
  }

  private async readFlag(flagKey: string): Promise<FeatureFlagSnapshot | null> {
    const now = Date.now();
    if (this.ttlMs > 0) {
      const cached = this.cache.get(flagKey);
      if (cached && cached.expiresAt > now) return cached.value;
    }
    const flag = await this.reader.get(flagKey);
    if (this.ttlMs > 0) {
      this.cache.set(flagKey, { expiresAt: now + this.ttlMs, value: flag });
    }
    return flag;
  }

  private async evaluateTyped<T>(
    flagKey: string,
    defaultValue: T,
    expectedType: FeatureFlagValueType,
    context: EvaluationContext,
  ): Promise<ResolutionDetails<T>> {
    const flag = await this.readFlag(flagKey);
    if (!flag) {
      return {
        value: defaultValue,
        reason: StandardResolutionReasons.DEFAULT,
        errorCode: ErrorCode.FLAG_NOT_FOUND,
        errorMessage: `Feature flag "${flagKey}" not found.`,
      };
    }
    if (flag.valueType !== expectedType) {
      return {
        value: defaultValue,
        reason: StandardResolutionReasons.ERROR,
        errorCode: ErrorCode.TYPE_MISMATCH,
        errorMessage: `Feature flag "${flagKey}" has type "${flag.valueType}", expected "${expectedType}".`,
      };
    }
    const result = evaluateFeatureFlagRecord(flag, extractContext(context));
    return {
      value: result.value as T,
      variant: result.variant,
      reason: result.reason,
      flagMetadata: {
        revision: flag.revision,
      },
    };
  }

  resolveBooleanEvaluation(
    flagKey: string,
    defaultValue: boolean,
    context: EvaluationContext,
  ): Promise<ResolutionDetails<boolean>> {
    return this.evaluateTyped(flagKey, defaultValue, "boolean", context);
  }

  resolveStringEvaluation(
    flagKey: string,
    defaultValue: string,
    context: EvaluationContext,
  ): Promise<ResolutionDetails<string>> {
    return this.evaluateTyped(flagKey, defaultValue, "string", context);
  }

  resolveNumberEvaluation(
    flagKey: string,
    defaultValue: number,
    context: EvaluationContext,
  ): Promise<ResolutionDetails<number>> {
    return this.evaluateTyped(flagKey, defaultValue, "number", context);
  }

  resolveObjectEvaluation<T extends JsonValue>(
    flagKey: string,
    defaultValue: T,
    context: EvaluationContext,
  ): Promise<ResolutionDetails<T>> {
    return this.evaluateTyped(flagKey, defaultValue, "json", context);
  }
}

let providerInstance: PostgresFeatureFlagProvider | null = null;

export const featureFlagsStore = createFeatureFlagsStore(db, {
  onChange: (key) => {
    providerInstance?.invalidateCache(key);
  },
});

export const featureFlagsProvider = new PostgresFeatureFlagProvider(featureFlagsStore);
providerInstance = featureFlagsProvider;

let openFeatureRegistered = false;

/** Vendor-neutral CNCF OpenFeature client backed by PostgreSQL feature flags. */
export function getFeatureFlagsClient(domain = "northwind-platform") {
  if (!openFeatureRegistered) {
    openFeatureRegistered = true;
    void OpenFeature.setProviderAndWait(domain, featureFlagsProvider);
  }
  return OpenFeature.getClient(domain);
}
