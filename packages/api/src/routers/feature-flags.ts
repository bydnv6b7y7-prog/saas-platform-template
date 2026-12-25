import { getUserBillingStatus } from "@northwind/auth";
import { adminAccess } from "@northwind/auth/admin";
import {
  featureFlagArchiveInputSchema,
  featureFlagClientContextSchema,
  featureFlagCreateInputSchema,
  featureFlagKeySchema,
  featureFlagPreviewInputSchema,
  featureFlagRollbackInputSchema,
  featureFlagToggleInputSchema,
  featureFlagUpdateInputSchema,
  type FeatureFlagValue,
} from "@northwind/env/feature-flags";
export type { FeatureFlagValue };
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import {
  evaluateFeatureFlagRecord,
  featureFlagsStore,
  type FeatureFlagsStore,
  type FeatureFlagSnapshot,
} from "../feature-flags";
import { publicProcedure, requireAdminPermission, router } from "../index";

function visibleFlag(flag: FeatureFlagSnapshot, canEdit: boolean): FeatureFlagSnapshot {
  if (canEdit) return flag;
  return {
    ...flag, updatedBy: "", rules: { ...flag.rules, allowUserIds: [], denyUserIds: [] },
  };
}

type FlagUser = { id: string; role?: string | null };

async function resolveUserPlan(user: FlagUser): Promise<"free" | "pro"> {
  if (adminAccess.allows(user)) return "pro";
  const status = await getUserBillingStatus(user.id);
  return status.accessSource !== "free" ? "pro" : "free";
}

/** Only an absent gate uses the product default. Archived gates keep their disabled value. */
export async function booleanGate(
  key: string, user: FlagUser, platform: "web" | "api", fallback: boolean,
) {
  const flag = await featureFlagsStore.get(key);
  if (!flag) return fallback;
  if (flag.valueType !== "boolean" || flag.offValue !== false) return false;
  const plan = await resolveUserPlan(user);
  return evaluateFeatureFlagRecord(flag, { targetingKey: user.id, plan, platform }).value === true;
}

export function createFeatureFlagsRouter(
  store: FeatureFlagsStore = featureFlagsStore,
  resolvePlan = resolveUserPlan,
  booleanGates: readonly string[] = [],
) {
  const validGate = (flag: { key: string; valueType: string; onValue: unknown; offValue: unknown }) =>
    !booleanGates.includes(flag.key) || (flag.valueType === "boolean" && flag.onValue === true && flag.offValue === false);
  const gateMessage = "This product gate requires Boolean with enabled value true and disabled value false.";
  return router({
    list: requireAdminPermission({ featureFlag: ["read"] })
      .input(
        z
          .strictObject({
            includeArchived: z.boolean().optional(),
            search: z.string().trim().max(128).optional(),
            enabled: z.boolean().optional(),
          })
          .optional(),
      )
      .query(async ({ ctx, input }) => {
        const edit = adminAccess.capabilities(ctx.session.user).editFlags;
        return (await store.list(input ?? {})).map((item) => visibleFlag(item, edit));
      }),

    get: requireAdminPermission({ featureFlag: ["read"] })
      .input(z.strictObject({ key: featureFlagKeySchema }))
      .query(async ({ input, ctx }) => {
        const flag = await store.get(input.key);
        if (!flag) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Feature flag "${input.key}" was not found.`,
          });
        }
        return visibleFlag(flag, adminAccess.capabilities(ctx.session.user).editFlags);
      }),

    create: requireAdminPermission({ featureFlag: ["write"] })
      .input(featureFlagCreateInputSchema.refine(validGate, gateMessage))
      .mutation(({ ctx, input }) =>
        store.create({ ...input, actorId: ctx.session.user.id }),
      ),

    update: requireAdminPermission({ featureFlag: ["write"] })
      .input(featureFlagUpdateInputSchema.refine(validGate, gateMessage))
      .mutation(({ ctx, input }) =>
        store.update({ ...input, actorId: ctx.session.user.id }),
      ),

    toggle: requireAdminPermission({ featureFlag: ["write"] })
      .input(featureFlagToggleInputSchema)
      .mutation(({ ctx, input }) =>
        store.toggle({ ...input, actorId: ctx.session.user.id }),
      ),

    archive: requireAdminPermission({ featureFlag: ["write"] })
      .input(featureFlagArchiveInputSchema)
      .mutation(({ ctx, input }) =>
        store.archive({ ...input, actorId: ctx.session.user.id }),
      ),

    rollback: requireAdminPermission({ featureFlag: ["write"] })
      .input(featureFlagRollbackInputSchema)
      .mutation(({ ctx, input }) =>
        store.rollback({ ...input, actorId: ctx.session.user.id }),
      ),

    history: requireAdminPermission({ featureFlag: ["read"] })
      .input(z.strictObject({ key: featureFlagKeySchema }))
      .query(async ({ ctx, input }) => {
        const history = await store.history(input.key);
        if (adminAccess.capabilities(ctx.session.user).editFlags) return history;
        return history.map((entry) => ({
          ...entry, actorId: "", reason: null, before: null, after: {},
        }));
      }),

    preview: requireAdminPermission({ featureFlag: ["write"] })
      .input(featureFlagPreviewInputSchema)
      .mutation(async ({ input }) => {
        const flag = await store.get(input.key);
        if (!flag) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Feature flag "${input.key}" was not found.`,
          });
        }
        const result = evaluateFeatureFlagRecord(flag, {
          targetingKey: input.userId || undefined,
          plan: input.plan,
          platform: input.platform,
          appVersion: input.appVersion,
        });
        return { ...result, revision: flag.revision };
      }),

    /**
     * Safe client-facing evaluation endpoint: returns ONLY evaluated values for non-archived
     * flags using the caller's authoritative server session & plan. Targeting rules and user
     * allowlists/denylists never leave the server.
     */
    evaluated: publicProcedure
      .input(featureFlagClientContextSchema.optional())
      .query(async ({ ctx, input }) => {
        const parsed = input ?? { platform: "web" as const };
        const user = ctx.session?.user;
        const plan = user ? await resolvePlan(user) : "free";
        const flags = await store.evaluateAll({
          targetingKey: user?.id,
          plan,
          platform: parsed.platform,
          appVersion: parsed.appVersion,
        });
        return { flags };
      }),
  });
}

export const featureFlagsRouter = createFeatureFlagsRouter();
