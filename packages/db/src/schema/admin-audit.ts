import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const ADMIN_AUDIT_RESOURCE_TYPES = [
  "user",
  "feature_flag",
  "runtime_settings",
  "feedback",
] as const;

export type AdminAuditResourceType = (typeof ADMIN_AUDIT_RESOURCE_TYPES)[number];

/**
 * Unified append-only audit trail for every administrative write across users, feature flags,
 * runtime settings, and feedback. Actor IDs intentionally have no cascade FK so historical audit
 * records remain intact if an operator account is later deleted.
 */
export const adminAuditLog = pgTable(
  "admin_audit_log",
  {
    id: text("id").primaryKey(),
    actorId: text("actor_id").notNull(),
    resourceType: text("resource_type").$type<AdminAuditResourceType>().notNull(),
    resourceId: text("resource_id").notNull(),
    action: text("action").notNull(),
    reason: text("reason"),
    before: jsonb("before").$type<Record<string, unknown> | null>(),
    after: jsonb("after").$type<Record<string, unknown> | null>(),
    metadata: jsonb("metadata").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("admin_audit_log_created_at_idx").on(table.createdAt, table.id),
    index("admin_audit_log_resource_idx").on(table.resourceType, table.resourceId, table.createdAt),
    index("admin_audit_log_actor_idx").on(table.actorId, table.createdAt),
    check(
      "admin_audit_log_resource_type_check",
      sql`${table.resourceType} IN ('user', 'feature_flag', 'runtime_settings', 'feedback')`,
    ),
    check(
      "admin_audit_log_before_check",
      sql`${table.before} IS NULL OR jsonb_typeof(${table.before}) = 'object'`,
    ),
    check(
      "admin_audit_log_after_check",
      sql`${table.after} IS NULL OR jsonb_typeof(${table.after}) = 'object'`,
    ),
    check(
      "admin_audit_log_metadata_check",
      sql`${table.metadata} IS NULL OR jsonb_typeof(${table.metadata}) = 'object'`,
    ),
  ],
);
