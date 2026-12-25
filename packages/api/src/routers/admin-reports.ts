import { adminAccess } from "@northwind/auth/admin";
import { appStoreBilling, enabledSocialProviderIds, stripeBilling } from "@northwind/auth";
import { and, db, desc, eq, or, sql, type SQL } from "@northwind/db";
import { reportEntry } from "@northwind/db/schema/admin-reporting";
import { user } from "@northwind/db/schema/auth";
import { featureFlags } from "@northwind/db/schema/feature-flags";
import { prepaidOrder } from "@northwind/db/schema/prepaid";
import { growthInput, salesInput, transactionsInput } from "@northwind/env/admin-reporting";
import { env } from "@northwind/env/server";
import { z } from "zod";

import { growthReport, integrationActivity, reportingBacklog, reportingScope, salesReport, transactionPage } from "../admin-reporting";
import { protectedProcedure, requireAdminPermission, router } from "../index";
import { behaviorReport, endpointState, type ProductAction } from "../posthog-aggregates";

const sales = requireAdminPermission({ reports: ["sales"] });
const growth = requireAdminPermission({ reports: ["growth"] });
const transactions = requireAdminPermission({ reports: ["transactions"] });

export function overdueOrderQuery(packs: boolean): SQL {
  return sql`with awaiting as (
    select o.id, u.id as "userId",
      case when o.confirmed_at is null then 'overdue' else 'uncredited' end as state,
      coalesce(o.confirmed_at, o.next_check_at) as since
    from prepaid_order o left join "user" u on o.user_id = u.id
    where ${packs} and o.live and (
      (o.confirmed_at < now() - interval '15 minutes' and not exists (
        select 1 from prepaid_ledger l where l.order_id = o.id and l.kind = 'grant'
      )) or (o.confirmed_at is null and o.paid_at is null and o.session_id is not null and o.next_check_at < now() - interval '15 minutes')
    )
  ) select *, count(*) over()::int as total from awaiting order by since, id limit 20`;
}

export function createAdminReportsRouter(action: ProductAction | null = null) {
  return router({
    access: protectedProcedure.query(({ ctx }) => {
      const { user, session } = ctx.session;
      if (session?.impersonatedBy || !adminAccess.canAccessPanel(user)) return null;
      return {
        id: user.id, ...adminAccess.capabilities(user),
        environment: env.NODE_ENV === "production" ? env.DEPLOY_STAGE : env.NODE_ENV,
      };
    }),
    sales: sales.input(salesInput).query(async ({ input }) => salesReport(db, await reportingScope(), input)),
    entries: transactions.input(transactionsInput).query(async ({ input }) => transactionPage(db, await reportingScope(), input)),
    growth: growth.input(growthInput).query(async ({ input }) => growthReport(db, await reportingScope(), input)),
    behavior: growth.input(growthInput).query(({ input }) => behaviorReport(
      env.NODE_ENV === "production" && env.DEPLOY_STAGE === "production" ? env : {}, action, input,
    )),
    operations: requireAdminPermission({ feedback: ["read"] }).query(async ({ ctx }) => {
      const caps = adminAccess.capabilities(ctx.session.user);
      const [feedback] = (await db.execute<{ pending: number }>(
        sql`select count(*)::int as pending from app_feedback where status = 'new'`,
      )).rows;
      if (!caps.full) return { feedback: feedback!.pending, admin: null };
      const scope = await reportingScope();
      // An overdue Checkout poll alone is not evidence of payment. Only label a
      // confirmed, uncredited order a fulfillment failure.
      const { rows: orders } = await db.execute<{
        id: string; userId: string | null; state: "uncredited" | "overdue"; since: Date; total: number;
      }>(overdueOrderQuery(scope.packs));
      const [issues] = (await db.execute<{
        notifications: number; blocked: number; refunds: number; disputes: number;
        cancellation: number; cleanup: number; unsettled: number; reports: number;
      }>(sql`select
        (select count(*)::int from iap_notification where ${scope.apple} and bundle_id = ${scope.app} and environment = 'Production'
          and (status = 'dead' or (status in ('processing','pending') and received_at < now() - interval '15 minutes'))) as notifications,
        (select count(*)::int from iap_subscription where ${scope.apple} and bundle_id = ${scope.app} and environment = 'Production'
          and (token_sync_state = 'blocked' or verification_failed_at is not null)) as blocked,
        (select count(*)::int from prepaid_refund where ${scope.packs} and live and
          (state = 'failed' or (state = 'pending' and created_at < now() - interval '1 hour'))) as refunds,
        (select count(*)::int from prepaid_adjustment where ${scope.packs} and live and kind = 'dispute' and state = 'pending') as disputes,
        (select count(*)::int from cleanup_review where service = 'stripe' and resolved_at is null) as cancellation,
        (select count(*)::int from cleanup_review where service <> 'stripe' and resolved_at is null) as cleanup,
        (select count(*)::int from prepaid_run where ${scope.packs} and live and state='held' and deadline < now()) as unsettled,
        (select count(*)::int from report_entry where live and kind='gap'
          and ((source='stripe' and scope = ${scope.account}) or (source='storekit' and scope = ${scope.app}))) as reports`)).rows;
      return {
        feedback: feedback!.pending,
        admin: {
          issues: { ...issues!, orders: orders[0]?.total ?? 0 },
          orders: orders.map(({ id, userId, state, since }) => ({ id, userId, state, since })),
          backlog: await reportingBacklog(db, scope),
          activity: await integrationActivity(db, scope),
          integrations: {
            stripe: !stripeBilling.configured ? "disabled" : !stripeBilling.livemode ? "test" : scope.account ? "verified" : "unknown",
            packs: !!env.PREPAID_STRIPE_WEBHOOK_SECRET && !!env.PREPAID_TEXT_CATALOG,
            apple: appStoreBilling.configured, appleReports: !!scope.vendorApp,
            posthogWrite: !!env.POSTHOG_PROJECT_TOKEN, posthogRead: endpointState(env),
            posthogDelete: !!env.POSTHOG_PERSONAL_API_KEY && !!env.POSTHOG_PROJECT_ID,
            email: !!env.CLOUDFLARE_EMAIL_API_TOKEN || !!env.EMAIL_DEV_MAILPIT_URL,
            social: enabledSocialProviderIds.length > 0, storage: !!env.R2_BUCKET,
            model: !!(env.DEEPSEEK_API_KEY || env.OPENROUTER_API_KEY || env.LLM_API_KEY),
          },
        },
      };
    }),
    subscriptions: sales.query(async () => {
      const scope = await reportingScope();
      // Current entitlements, never an inferred historical subscriber count or MRR.
      const result = await db.execute<{ source: string; state: string; total: number; scheduled: number }>(sql`
        select 'stripe' as source, case when status in ('active','trialing') and period_end <= now()
          then 'expired' else status end as state, count(*)::int as total,
          count(*) filter(where cancel_at_period_end and (period_end is null or period_end > now()))::int as scheduled
        from subscription where ${scope.stripe} and stripe_subscription_id is not null
        group by 2
        union all
        select 'apple', case when snapshot->>'revokedAt' is not null then 'revoked'
          when snapshot->>'isUpgraded' = 'true' then 'upgraded'
          when snapshot->>'status'='4' and (snapshot->>'graceExpiresAt')::numeric > extract(epoch from now())*1000 then 'grace'
          when snapshot->>'status'='3' then 'retry'
          when snapshot->>'status'='1' and (snapshot->>'expiresAt')::numeric > extract(epoch from now())*1000 then 'active'
          else 'inactive' end, count(*)::int,
          count(*) filter(where snapshot->>'autoRenew'='false' and (snapshot->>'expiresAt')::numeric > extract(epoch from now())*1000
            and snapshot->>'revokedAt' is null and snapshot->>'isUpgraded' <> 'true')::int
        from iap_subscription where ${scope.apple} and bundle_id = ${scope.app} and environment='Production' and snapshot is not null
        group by 2 order by 1,2`);
      return { rows: result.rows, at: new Date().toISOString(), stripe: scope.stripe, apple: scope.apple };
    }),
    lookup: requireAdminPermission({ user: ["get"] }).input(z.strictObject({
      term: z.string().trim().min(1).max(254),
    })).mutation(async ({ ctx, input }) => {
      const caps = adminAccess.capabilities(ctx.session.user);
      const [person] = await db.select({ id: user.id, name: user.name }).from(user)
        .where(or(eq(user.id, input.term), eq(user.email, input.term.toLowerCase()))).limit(1);
      const [flag] = caps.flags ? await db.select({ key: featureFlags.key, name: featureFlags.name, archived: featureFlags.archived })
        .from(featureFlags).where(eq(featureFlags.key, input.term)) : [];
      if (!caps.transactions) return { person, flag, payment: null, order: null };
      const scope = await reportingScope();
      const [payment] = scope.production ? await db.select({
        exact: sql<boolean>`${reportEntry.reference} = ${input.term}`,
        channel: reportEntry.channel, product: reportEntry.product, day: reportEntry.day,
        currency: reportEntry.currency, kind: reportEntry.kind, amount: reportEntry.amount, userId: reportEntry.userId,
      }).from(reportEntry).where(and(
        eq(reportEntry.live, true), or(eq(reportEntry.reference, input.term), eq(reportEntry.original, input.term)),
        or(
          scope.account ? and(eq(reportEntry.source, "stripe"), eq(reportEntry.scope, scope.account)) : sql`false`,
          scope.apple ? and(eq(reportEntry.source, "storekit"), eq(reportEntry.scope, scope.app)) : sql`false`,
        ),
      )).orderBy(desc(eq(reportEntry.reference, input.term)), desc(reportEntry.occurredAt), desc(reportEntry.reference)).limit(1) : [];
      const [order] = scope.packs && z.uuid().safeParse(input.term).success ? await db.select({
        userId: user.id, confirmedAt: prepaidOrder.confirmedAt,
        credited: sql<boolean>`exists (select 1 from prepaid_ledger l where l.order_id = ${prepaidOrder.id} and l.kind = 'grant')`,
      }).from(prepaidOrder).leftJoin(user, eq(prepaidOrder.userId, user.id))
        .where(and(eq(prepaidOrder.id, input.term), eq(prepaidOrder.live, true))) : [];
      return { person, flag, payment, order };
    }),
  });
}
