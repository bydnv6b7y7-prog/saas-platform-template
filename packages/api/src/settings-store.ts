import { and, db, desc, eq, sql } from "@northwind/db";
import { runtimeSettings, runtimeSettingsAudit } from "@northwind/db/schema/runtime-settings";
import { TRPCError } from "@trpc/server";
import type { z } from "zod";

import { normalizeAuditReason, recordAdminAudit } from "./audit-log";

export type SettingsSnapshot<T> = {
  values: T;
  revision: number;
  source: "database" | "default";
  updatedAt: string | null;
  updatedBy: string | null;
};

/** One Admin-editable group of runtime settings. The platform owns "operations"; products register their own scopes. */
export type SettingsDefinition<S extends z.ZodObject> = {
  scope: string;
  schema: S;
  /** Values that apply until the first Admin save. */
  defaults: Readonly<z.infer<S>>;
};

type SettingsRow = typeof runtimeSettings.$inferSelect;

/** Inject a dedicated database for integration tests. No process cache or partial overrides. */
export function createSettingsStore<S extends z.ZodObject>(
  database: typeof db,
  { scope, schema, defaults }: SettingsDefinition<S>,
) {
  type Values = z.infer<S>;
  const snapshot = (row: SettingsRow | undefined): SettingsSnapshot<Values> => row ? {
    values: schema.parse(row.values),
    revision: row.revision,
    source: "database",
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
  } : {
    values: schema.parse(defaults),
    revision: 0,
    source: "default",
    updatedAt: null,
    updatedBy: null,
  };

  return {
    async read(): Promise<SettingsSnapshot<Values>> {
      const [row] = await database.select().from(runtimeSettings).where(eq(runtimeSettings.scope, scope));
      return snapshot(row);
    },

    async update(input: {
      expectedRevision: number;
      values: Values;
      actorId: string;
      reason?: string;
    }): Promise<SettingsSnapshot<Values>> {
      const values = schema.parse(input.values) as Record<string, unknown>;
      const reason = normalizeAuditReason(input.reason);
      return database.transaction(async (transaction) => {
        // Transaction-scoped per-scope lock covers the absent-row case as well as updates.
        await transaction.execute(sql`select pg_advisory_xact_lock(812, hashtext(${scope}))`);
        const [row] = await transaction.select().from(runtimeSettings).where(eq(runtimeSettings.scope, scope));
        const current = snapshot(row);
        if (current.revision !== input.expectedRevision) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Settings changed. Reload the latest values before saving.",
          });
        }
        const before = current.values as Record<string, unknown>;
        if (Object.keys(values).every((key) => values[key] === before[key])) return current;

        const revision = current.revision + 1;
        const updatedAt = new Date();
        const next = { values, revision, updatedAt, updatedBy: input.actorId };
        await transaction.insert(runtimeSettings).values({ scope, ...next })
          .onConflictDoUpdate({ target: runtimeSettings.scope, set: next });
        await transaction.insert(runtimeSettingsAudit).values({
          scope,
          revision,
          actorId: input.actorId,
          reason,
          createdAt: updatedAt,
          before,
          after: values,
        });
        await recordAdminAudit(transaction, {
          actorId: input.actorId,
          resourceType: "runtime_settings",
          resourceId: scope,
          action: "update",
          reason,
          before,
          after: values,
          metadata: { revision },
          createdAt: updatedAt,
        });
        return snapshot({ scope, ...next });
      });
    },

    async rollback(input: {
      expectedRevision: number;
      targetRevision: number;
      actorId: string;
      reason?: string;
    }): Promise<SettingsSnapshot<Values>> {
      const reason = normalizeAuditReason(input.reason);
      return database.transaction(async (transaction) => {
        await transaction.execute(sql`select pg_advisory_xact_lock(812, hashtext(${scope}))`);
        const [row] = await transaction.select().from(runtimeSettings).where(eq(runtimeSettings.scope, scope));
        const current = snapshot(row);
        if (current.revision !== input.expectedRevision) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Settings changed. Reload the latest values before rolling back.",
          });
        }
        const [targetAudit] = await transaction
          .select()
          .from(runtimeSettingsAudit)
          .where(
            and(
              eq(runtimeSettingsAudit.scope, scope),
              eq(runtimeSettingsAudit.revision, input.targetRevision),
            ),
          );
        if (!targetAudit) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Revision ${input.targetRevision} does not exist.`,
          });
        }
        const values = schema.parse(targetAudit.after) as Record<string, unknown>;
        const before = current.values as Record<string, unknown>;
        if (Object.keys(values).every((key) => values[key] === before[key])) return current;

        const revision = current.revision + 1;
        const updatedAt = new Date();
        const next = { values, revision, updatedAt, updatedBy: input.actorId };
        await transaction.insert(runtimeSettings).values({ scope, ...next })
          .onConflictDoUpdate({ target: runtimeSettings.scope, set: next });
        await transaction.insert(runtimeSettingsAudit).values({
          scope,
          revision,
          actorId: input.actorId,
          reason: reason ?? `Rolled back to revision ${input.targetRevision}`,
          createdAt: updatedAt,
          before,
          after: values,
        });
        await recordAdminAudit(transaction, {
          actorId: input.actorId,
          resourceType: "runtime_settings",
          resourceId: scope,
          action: "rollback",
          reason: reason ?? `Rolled back to revision ${input.targetRevision}`,
          before,
          after: values,
          metadata: { revision, targetRevision: input.targetRevision },
          createdAt: updatedAt,
        });
        return snapshot({ scope, ...next });
      });
    },

    async history() {
      const rows = await database.select().from(runtimeSettingsAudit)
        .where(eq(runtimeSettingsAudit.scope, scope))
        .orderBy(desc(runtimeSettingsAudit.revision)).limit(20);
      return rows.map((row) => ({
        revision: row.revision,
        actorId: row.actorId,
        createdAt: row.createdAt.toISOString(),
        before: schema.parse(row.before) as Values,
        after: schema.parse(row.after) as Values,
        ...(row.reason ? { reason: row.reason } : {}),
      }));
    },
  };
}

export type SettingsStore<S extends z.ZodObject> = ReturnType<typeof createSettingsStore<S>>;
