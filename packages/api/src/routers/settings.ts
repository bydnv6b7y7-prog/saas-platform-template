import { adminAccess } from "@northwind/auth/admin";
import { db } from "@northwind/db";
import { z } from "zod";

import { ADMIN_AUDIT_REASON_MAX_LENGTH } from "../audit-log";
import { requireAdminPermission, router } from "../index";
import { createSettingsStore, type SettingsDefinition } from "../settings-store";

/** Admin overview / update / rollback / history for one settings scope; mount it under `config.<name>`. */
export function createSettingsRouter<S extends z.ZodObject>(
  definition: SettingsDefinition<S>,
  store = createSettingsStore(db, definition),
) {
  return router({
    overview: requireAdminPermission({ runtimeSettings: ["read"] }).query(async ({ ctx }) => {
      const current = await store.read();
      return {
        ...current, updatedBy: adminAccess.capabilities(ctx.session.user).editSettings ? current.updatedBy : null,
        defaults: definition.defaults as z.infer<S>,
      };
    }),
    update: requireAdminPermission({ runtimeSettings: ["write"] })
      .input(z.strictObject({
        expectedRevision: z.number().int().min(0).max(2_147_483_646),
        values: definition.schema as unknown as z.ZodType<z.infer<S>, z.infer<S>>,
        reason: z.string().trim().max(ADMIN_AUDIT_REASON_MAX_LENGTH).optional(),
      }))
      .mutation(({ ctx, input }) => store.update({
        expectedRevision: input.expectedRevision,
        values: input.values,
        reason: input.reason,
        actorId: ctx.session.user.id,
      })),
    rollback: requireAdminPermission({ runtimeSettings: ["write"] })
      .input(z.strictObject({
        expectedRevision: z.number().int().min(1).max(2_147_483_646),
        targetRevision: z.number().int().min(1).max(2_147_483_646),
        reason: z.string().trim().max(ADMIN_AUDIT_REASON_MAX_LENGTH).optional(),
      }))
      .mutation(({ ctx, input }) => store.rollback({
        expectedRevision: input.expectedRevision,
        targetRevision: input.targetRevision,
        reason: input.reason,
        actorId: ctx.session.user.id,
      })),
    history: requireAdminPermission({ runtimeSettings: ["read"] }).query(async ({ ctx }) => {
      const history = await store.history();
      return adminAccess.capabilities(ctx.session.user).editSettings ? history
        : history.map((entry) => ({ ...entry, actorId: "", reason: undefined }));
    }),
  });
}
