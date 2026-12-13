import { getUserBillingStatus, stripeBilling } from "@northwind/auth";
import { adminAccess, lockAdminPair } from "@northwind/auth/admin";
import { withAdminAccess } from "@northwind/billing";
import { adminUserRoleSchema } from "@northwind/auth/admin-user-contract";
import { env } from "@northwind/env/server";
import { createPrepaidStore } from "@northwind/db/prepaid";
import { and, db, desc, eq, gt, ilike, isNotNull, pool, sql } from "@northwind/db";
import { account, session, user } from "@northwind/db/schema/auth";
import { prepaidOrder, prepaidRun } from "@northwind/db/schema/prepaid";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { privacyHash, readUsage } from "../usage";
import { readOperationalSettings } from "../operational-settings";
import { listAdminAuditLogs, recordAdminAudit } from "../audit-log";
import { requireAdminPermission, router } from "../index";

const subject = z.string().trim().min(1).max(128);
const activeBan = sql<boolean>`coalesce(${user.banned},false) and (${user.banExpires} is null or ${user.banExpires} > now())`;

/** Read-only operational dossier for a user (safe billing summary, linked providers, wallet counts, recent audit). */
export const adminUsersRouter = router({
  // POST keeps search terms out of browser history, proxies and access logs.
  list: requireAdminPermission({ user: ["list"] }).input(z.strictObject({
    field: z.enum(["name", "email", "id"]).default("email"),
    search: z.string().trim().max(254).optional(),
    role: adminUserRoleSchema.optional(),
    status: z.enum(["banned", "active", "unverified"]).optional(),
    page: z.number().int().min(0).max(10000).default(0),
  })).mutation(async ({ ctx, input }) => {
    const where = and(
      input.search ? input.field === "id" ? eq(user.id, input.search)
        : ilike(user[input.field], `%${input.search.replace(/[%_\\]/g, "\\$&")}%`) : undefined,
      input.role ? eq(user.role, input.role) : undefined,
      input.status === "banned" ? activeBan : input.status === "active" ? sql`not (${activeBan})`
        : input.status === "unverified" ? eq(user.emailVerified, false) : undefined,
    );
    const total = await db.$count(user, where);
    const pageCount = Math.max(1, Math.ceil(total / 20));
    const page = Math.min(input.page, pageCount - 1);
    const records = await db.select({
      id: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified,
      role: user.role, banned: activeBan, banExpires: user.banExpires, createdAt: user.createdAt,
    }).from(user).where(where).orderBy(desc(user.createdAt), desc(user.id)).limit(20).offset(page * 20);
    return {
      users: records.map((row) => ({ ...row, permissions: adminAccess.targetPermissions(ctx.session.user, row) })),
      total, pageCount, page, hasPreviousPage: page > 0, hasNextPage: page + 1 < pageCount,
    };
  }),

  sessions: requireAdminPermission({ session: ["list"] }).input(z.strictObject({ userId: subject }))
    .query(({ input }) => db.select({
      id: session.id, createdAt: session.createdAt, expiresAt: session.expiresAt,
      impersonated: sql<boolean>`${session.impersonatedBy} is not null`,
    }).from(session).where(and(eq(session.userId, input.userId), gt(session.expiresAt, new Date())))
      .orderBy(desc(session.createdAt), desc(session.id)).limit(100)),

  revoke: requireAdminPermission({ session: ["revoke"] })
    .input(z.strictObject({ userId: subject, sessionId: subject }))
    .mutation(({ input, ctx }) => db.transaction(async (tx) => {
      const pair = await lockAdminPair(tx, ctx.session.user.id, input.userId, ctx.session.session.id);
      if (!pair || !adminAccess.targetPermissions(pair.actor, pair.target).revoke_session) {
        throw new TRPCError({ code: "FORBIDDEN" });
      }
      const { target } = pair;
      const [removed] = await tx.delete(session).where(and(
        eq(session.id, input.sessionId), eq(session.userId, target.id), gt(session.expiresAt, new Date()),
      )).returning({ id: session.id });
      if (!removed) throw new TRPCError({ code: "NOT_FOUND", message: "This session has already ended." });
      await recordAdminAudit(tx, {
        actorId: ctx.session.user.id, resourceType: "user", resourceId: target.id,
        action: "revoke_session", metadata: { outcome: "succeeded" },
      });
      return { success: true };
    })),

  detail: requireAdminPermission({ user: ["get"] })
    .input(z.strictObject({ userId: z.string().trim().min(1).max(128) }))
    .query(async ({ input, ctx }) => {
      const [record] = await db
        .select({
          id: user.id,
          name: user.name,
          email: user.email,
          emailVerified: user.emailVerified,
          role: user.role,
          banned: activeBan,
          banExpires: user.banExpires,
          createdAt: user.createdAt,
          updatedAt: user.updatedAt,
        })
        .from(user)
        .where(eq(user.id, input.userId));

      if (!record) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "User not found.",
        });
      }

      const live = stripeBilling.livemode;
      const [providerRows, sessionCountRow, paidOrdersRow, settledRunsRow, rawBilling, recentAudit] =
        await Promise.all([
          db
            .select({ providerId: account.providerId })
            .from(account)
            .where(eq(account.userId, record.id)),
          db
            .select({ count: sql<number>`count(*)::int` })
            .from(session)
            .where(and(eq(session.userId, record.id), gt(session.expiresAt, new Date()))),
          db
            .select({ count: sql<number>`count(*)::int` })
            .from(prepaidOrder)
            .where(and(eq(prepaidOrder.userId, record.id), live === null ? sql`false` : eq(prepaidOrder.live, live), isNotNull(prepaidOrder.paidAt))),
          db
            .select({ count: sql<number>`count(*)::int` })
            .from(prepaidRun)
            .where(and(eq(prepaidRun.userId, record.id), live === null ? sql`false` : eq(prepaidRun.live, live), eq(prepaidRun.state, "settled"))),
          getUserBillingStatus(record.id),
          listAdminAuditLogs(db, {
            resourceType: "user",
            resourceId: record.id,
            page: 0,
            pageSize: 10,
          }),
        ]);

      const billing = adminAccess.allows({ id: record.id, role: record.role })
        ? withAdminAccess(rawBilling)
        : rawBilling;

      const { values } = await readOperationalSettings();
      const limit = billing.accessSource === "free" ? values.assistantFreePerDay : values.assistantProPerDay;
      const [daily, balances] = await Promise.all([
        readUsage({ subjectHash: privacyHash(record.id, env.BETTER_AUTH_SECRET), action: "assistant_run",
          countLimit: limit, windowMs: 86_400_000 }),
        live === null ? null : createPrepaidStore(pool, live).balances(record.id),
      ]);
      return {
        permissions: adminAccess.targetPermissions(ctx.session.user, record),
        usage: { limit, used: daily.used, remaining: daily.remaining, resetAt: daily.resetAt.toISOString() },
        user: {
          id: record.id,
          name: record.name,
          email: record.email,
          emailVerified: record.emailVerified,
          role: record.role ?? "user",
          banned: Boolean(record.banned),
          banExpires: record.banExpires ? record.banExpires.toISOString() : null,
          createdAt: record.createdAt.toISOString(),
          updatedAt: record.updatedAt.toISOString(),
        },
        providers: [...new Set(providerRows.map((row) => row.providerId))],
        activeSessionCount: sessionCountRow[0]?.count ?? 0,
        billing: {
          apple: billing.apple ?? null,
          hasAccess: billing.accessSource !== "free",
          accessSource: billing.accessSource,
          status: billing.subscription?.status ?? null,
          plan: billing.subscription?.plan ?? null,
          billingInterval: billing.subscription?.interval ?? null,
          periodEnd: billing.subscription?.periodEnd ?? null,
          cancelAtPeriodEnd: billing.subscription?.cancelAtPeriodEnd ?? false,
        },
        prepaid: {
          live, balances,
          paidOrderCount: paidOrdersRow[0]?.count ?? 0,
          settledRunCount: settledRunsRow[0]?.count ?? 0,
        },
        recentAudit: recentAudit.items,
      };
    }),
});
