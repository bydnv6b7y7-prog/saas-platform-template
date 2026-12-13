import { and, db, desc, eq, ilike, or, sql } from "@northwind/db";
import {
  ADMIN_AUDIT_RESOURCE_TYPES,
  adminAuditLog,
  type AdminAuditResourceType,
} from "@northwind/db/schema/admin-audit";
import { z } from "zod";

// Never return raw settings, flags, free text, identities or session material through history.
function auditFields(input: Record<string, unknown> | null | undefined) {
  if (!input) return null;
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (["enabled", "archived", "banned", "emailVerified"].includes(key) && typeof value === "boolean") safe[key] = value;
    if (["revision", "restoredFrom", "scheduled", "unconfirmed"].includes(key) && Number.isSafeInteger(value)) safe[key] = value;
    if (key === "role" && typeof value === "string" && /^(admin|user|support|operator)$/.test(value)) safe[key] = value;
    if (key === "status" && (value === "new" || value === "done")) safe[key] = value;
    if (key === "outcome" && (value === "succeeded" || value === "denied" || value === "failed")) safe[key] = value;
    if (key === "assistant" && (value === "done" || value === "skipped" || value === "failed")) safe[key] = value;
    if (key === "posthog" && (value === "unconfigured" || value === "queued" || value === "unmatched" || value === "failed")) safe[key] = value;
    if (key === "banExpires" && typeof value === "string" && z.iso.datetime().safeParse(value).success) safe[key] = value;
  }
  return Object.keys(safe).length ? safe : null;
}

export const ADMIN_AUDIT_REASON_MAX_LENGTH = 500;

export const adminAuditResourceTypeSchema = z.enum(ADMIN_AUDIT_RESOURCE_TYPES);

export const adminAuditListInputSchema = z.strictObject({
  resourceType: adminAuditResourceTypeSchema.optional(),
  resourceId: z.string().trim().min(1).max(160).optional(),
  actorId: z.string().trim().min(1).max(160).optional(),
  action: z.string().trim().min(1).max(64).optional(),
  search: z.string().trim().max(128).optional(),
  page: z.number().int().min(0).max(10_000).default(0),
  pageSize: z.number().int().min(1).max(100).default(25),
});

export type AdminAuditListInput = z.infer<typeof adminAuditListInputSchema>;

export type AdminAuditRecordInput = {
  actorId: string;
  resourceType: AdminAuditResourceType;
  resourceId: string;
  action: string;
  reason?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
  createdAt?: Date;
};

type AuditDatabase = Pick<typeof db, "insert" | "select">;

export function normalizeAuditReason(reason: string | null | undefined): string | null {
  const trimmed = reason?.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, ADMIN_AUDIT_REASON_MAX_LENGTH);
}

/**
 * Insert one immutable entry into `admin_audit_log`. Accepts either `db` or an active
 * Drizzle transaction so state changes and their audit trail commit or roll back atomically.
 */
export async function recordAdminAudit(
  database: Pick<typeof db, "insert">,
  input: AdminAuditRecordInput,
): Promise<string> {
  const id = crypto.randomUUID();
  await database.insert(adminAuditLog).values({
    id,
    actorId: input.actorId,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    action: input.action,
    reason: null,
    before: auditFields(input.before),
    after: auditFields(input.after),
    metadata: auditFields(input.metadata),
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
  });
  return id;
}

export async function listAdminAuditLogs(
  database: AuditDatabase,
  rawInput: Partial<AdminAuditListInput> = {},
) {
  const input = adminAuditListInputSchema.parse(rawInput);
  const conditions = [];

  if (input.resourceType) {
    conditions.push(eq(adminAuditLog.resourceType, input.resourceType));
  }
  if (input.resourceId) {
    conditions.push(eq(adminAuditLog.resourceId, input.resourceId));
  }
  if (input.actorId) {
    conditions.push(eq(adminAuditLog.actorId, input.actorId));
  }
  if (input.action) {
    conditions.push(eq(adminAuditLog.action, input.action));
  }
  if (input.search) {
    const pattern = `%${input.search.replace(/[%_\\]/g, "\\$&")}%`;
    conditions.push(
      or(
        ilike(adminAuditLog.resourceId, pattern),
        ilike(adminAuditLog.action, pattern),
        ilike(adminAuditLog.actorId, pattern),
      ),
    );
  }

  const where = conditions.length ? and(...conditions) : undefined;

  const [countRow] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(adminAuditLog)
    .where(where);
  const total = countRow?.count ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / input.pageSize));
  const page = Math.min(input.page, pageCount - 1);
  const offset = page * input.pageSize;

  const rows = await database
    .select({
      id: adminAuditLog.id,
      actorId: adminAuditLog.actorId,
      resourceType: adminAuditLog.resourceType,
      resourceId: adminAuditLog.resourceId,
      action: adminAuditLog.action,
      before: adminAuditLog.before,
      after: adminAuditLog.after,
      metadata: adminAuditLog.metadata,
      createdAt: adminAuditLog.createdAt,
    })
    .from(adminAuditLog)
    .where(where)
    .orderBy(desc(adminAuditLog.createdAt), desc(adminAuditLog.id))
    .limit(input.pageSize)
    .offset(offset);

  return {
    items: rows.map((row) => ({
      id: row.id,
      actorId: row.actorId,
      actorEmail: null,
      actorName: null,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
      action: row.action,
      reason: null,
      before: auditFields(row.before),
      after: auditFields(row.after),
      metadata: auditFields(row.metadata),
      createdAt: row.createdAt.toISOString(),
    })),
    total,
    page,
    pageSize: input.pageSize,
    pageCount,
    hasPreviousPage: page > 0,
    hasNextPage: page + 1 < pageCount,
  };
}
