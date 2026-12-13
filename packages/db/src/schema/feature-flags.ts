import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

export const FEATURE_FLAG_VALUE_TYPES = ["boolean", "string", "number", "json"] as const;
export type FeatureFlagValueType = (typeof FEATURE_FLAG_VALUE_TYPES)[number];

export type FeatureFlagRules = {
  allowUserIds: string[];
  denyUserIds: string[];
  allowedPlans: ("free" | "pro")[];
  allowedPlatforms: ("web" | "ios" | "api")[];
  minAppVersion: string | null;
  rolloutPercentage: number;
};

/**
 * Authoritative PostgreSQL-backed feature flags and kill-switches.
 * Targeting rules never leave the server; clients receive evaluated values only.
 */
export const featureFlags = pgTable(
  "feature_flags",
  {
    key: text("key").primaryKey(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    valueType: text("value_type").$type<FeatureFlagValueType>().notNull().default("boolean"),
    enabled: boolean("enabled").notNull().default(false),
    onValue: jsonb("on_value").$type<unknown>().notNull(),
    offValue: jsonb("off_value").$type<unknown>().notNull(),
    rules: jsonb("rules").$type<FeatureFlagRules>().notNull(),
    archived: boolean("archived").notNull().default(false),
    revision: integer("revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    // Keep historical actor even if the operator account is later deleted.
    updatedBy: text("updated_by").notNull(),
  },
  (table) => [
    index("feature_flags_archived_updated_idx").on(table.archived, table.updatedAt),
    check("feature_flags_revision_check", sql`${table.revision} >= 1`),
    check(
      "feature_flags_value_type_check",
      sql`${table.valueType} IN ('boolean', 'string', 'number', 'json')`,
    ),
    check("feature_flags_rules_check", sql`jsonb_typeof(${table.rules}) = 'object'`),
  ],
);

export const featureFlagsAudit = pgTable(
  "feature_flags_audit",
  {
    flagKey: text("flag_key").notNull(),
    revision: integer("revision").notNull(),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    before: jsonb("before").$type<Record<string, unknown> | null>(),
    after: jsonb("after").$type<Record<string, unknown>>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.flagKey, table.revision] }),
    check("feature_flags_audit_revision_check", sql`${table.revision} >= 1`),
    check(
      "feature_flags_audit_before_check",
      sql`${table.before} IS NULL OR jsonb_typeof(${table.before}) = 'object'`,
    ),
    check("feature_flags_audit_after_check", sql`jsonb_typeof(${table.after}) = 'object'`),
  ],
);
