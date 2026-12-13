import { paidPlans } from "@northwind/billing";
import { TRPCError } from "@trpc/server";
import { appStoreBilling, stripeBilling } from "@northwind/auth";
import { and, db, desc, eq, gte, inArray, isNull, lte, or, sql } from "@northwind/db";
import { reportBatch, reportEntry } from "@northwind/db/schema/admin-reporting";
import { APPLE_APPLICATION } from "@northwind/env/apple-application";
import {
  GROWTH_ZONE, SALES_ZONE, dayStart, growthInput, reportDay, reportDays, reportRange,
  salesInput, shiftDay, transactionsInput, type RangeInput, type SalesChannel, type SalesInput, type TransactionsInput,
} from "@northwind/env/admin-reporting";
import { env } from "@northwind/env/server";

export type ReportScope = {
  production: boolean;
  stripe: boolean;
  account: string | null;
  packs: boolean;
  apple: boolean;
  app: string;
  vendorApp: string | null;
};

/** Single deployment, no client-controlled project, account, bundle or live selector. */
export async function reportingScope(): Promise<ReportScope> {
  const production = env.NODE_ENV === "production" && env.DEPLOY_STAGE === "production";
  const stripe = production && stripeBilling.livemode === true;
  const account = stripe ? await stripeBilling.reporting?.account().catch(() => null) : null;
  const apple = production && appStoreBilling.environments.includes("Production");
  const vendorApp = production && env.APPLE_REPORT_VENDOR && APPLE_APPLICATION.appAppleId && env.APPLE_REPORT_PRODUCTS
    ? `${env.APPLE_REPORT_VENDOR}/${APPLE_APPLICATION.appAppleId}` : null;
  return {
    production, stripe, account: account ?? null,
    packs: stripe && Boolean(env.PREPAID_TEXT_CATALOG && env.PREPAID_STRIPE_WEBHOOK_SECRET),
    apple: apple || !!vendorApp, vendorApp, app: APPLE_APPLICATION.bundleId,
  };
}

const t = reportEntry;
const b = reportBatch;
type Database = Pick<typeof db, "select" | "selectDistinct" | "execute">;
// The active batch, its rows and the coverage indicator must describe one revision.
const snapshot = { isolationLevel: "repeatable read", accessMode: "read only" } as const;
type Source = "stripe" | "apple";

function targets(scope: ReportScope, channel?: SalesChannel) {
  const list: Source[] = [];
  if (!scope.production) return list;
  if (scope.stripe && channel !== "apple" && (channel !== "pack" || scope.packs)) list.push("stripe");
  if (scope.apple && (!channel || channel === "apple")) list.push("apple");
  return list;
}

function salesScope(s: ReportScope, input: SalesInput) {
  const enabled = targets(s, input.channel);
  const where = or(
    enabled.includes("stripe") && s.account ? and(eq(t.source, "stripe"), eq(t.scope, s.account),
      inArray(t.channel, s.packs ? ["subscription", "pack", "unknown"] : ["subscription", "unknown"])) : undefined,
    enabled.includes("apple") && s.vendorApp ? and(eq(t.source, "apple"), eq(t.scope, s.vendorApp)) : undefined,
  );
  return and(
    eq(t.live, true), where ?? sql`false`,
    input.channel && eq(t.channel, input.channel),
    input.product ? eq(t.product, input.product) : undefined,
    input.currency ? eq(t.currency, input.currency) : undefined,
  );
}

async function batches(database: Database, scope: ReportScope, sources: Source[], from: string, to: string) {
  const where = or(
    sources.includes("stripe") && scope.account ? and(eq(b.source, "stripe"), eq(b.scope, scope.account)) : undefined,
    sources.includes("apple") && scope.vendorApp ? and(eq(b.source, "apple"), eq(b.scope, scope.vendorApp)) : undefined,
  );
  if (!where) return [];
  return database.select({ day: b.day, source: b.source, at: b.importedAt }).from(b)
    .where(and(eq(b.active, true), where, gte(b.day, from), lte(b.day, to)));
}

/** Report completeness is independent of whether the selected currency has any sales. */
async function coverage(database: Database, scope: ReportScope, sources: Source[], from: string, to: string) {
  const available = await batches(database, scope, sources, from, to);
  const gaps = await database.selectDistinct({ day: t.day, source: t.source }).from(t)
    .where(and(salesScope(scope, {}), gte(t.day, from), lte(t.day, to),
      or(eq(t.kind, "gap"), and(eq(t.source, "stripe"), isNull(t.batchId)))));
  const unresolved = new Set(gaps.map((gap) => gap.source + "/" + gap.day));
  const active = new Set(available.map((item) => item.source + "/" + item.day));
  const missing = (day: string) => sources.filter((name) =>
    !active.has(name + "/" + day) || unresolved.has(name + "/" + day));
  const latest = sources.length ? available.map((item) => item.day).sort().reverse()
    .find((day) => missing(day).length === 0) : undefined;
  return { available, missing, latest, active };
}

export function reportingBacklog(database: typeof db, scope: ReportScope, now = new Date()) {
  const range = reportRange({ period: "7d" }, SALES_ZONE, now);
  const sources = targets(scope);
  return database.transaction(async (tx) => {
    const evidence = await coverage(tx, scope, sources, range.from, range.to);
    return reportDays(range).reverse().flatMap((day) => evidence.missing(day).map((source) => ({
      source, day, issue: evidence.active.has(source + "/" + day) ? "review" as const : "missing" as const,
    })));
  }, snapshot);
}

/** Timestamps of durable, in-scope operations. A configured key alone proves no successful activity. */
export async function integrationActivity(database: Database, scope: ReportScope, now = new Date()) {
  if (!scope.production) return [];
  const today = reportDay(now, SALES_ZONE);
  const at = now.toISOString();
  const [row] = (await database.execute<{
    stripe: string | null; appleReports: string | null; apple: string | null; packs: string | null;
  }>(sql`select
    (select max(imported_at) from report_batch where source = 'stripe' and scope = ${scope.account}
      and active and day < ${today} and imported_at <= ${at}) as stripe,
    (select max(imported_at) from report_batch where source = 'apple' and scope = ${scope.vendorApp}
      and active and day < ${today} and imported_at <= ${at}) as "appleReports",
    (select max(processed_at) from iap_notification where bundle_id = ${scope.app}
      and environment = 'Production' and status = 'done' and processed_at <= ${at}) as apple,
    (select max(l.created_at) from prepaid_ledger l join prepaid_order o on l.order_id = o.id
      where o.live and l.kind = 'grant' and l.created_at <= ${at}) as packs`)).rows;
  const services = {
    stripe: scope.stripe && !!scope.account, packs: scope.packs,
    apple: scope.apple, appleReports: !!scope.vendorApp,
  };
  return (Object.keys(services) as Array<keyof typeof services>)
    .filter((service) => services[service]).map((service) => {
      const value = row![service];
      return { service, at: value ? new Date(value) : null };
    });
}

async function salesWindow(database: Database, scope: ReportScope, filter: SalesInput) {
  const products: Record<SalesChannel, readonly string[]> = {
    subscription: [paidPlans.month.id, paidPlans.year.id],
    apple: APPLE_APPLICATION.products.map((item) => item.productId), pack: ["points"],
  };
  const channels = (Object.keys(products) as SalesChannel[]).filter((key) => targets(scope, key).length > 0);
  const selected = channels.filter((key) => !filter.channel || filter.channel === key);
  const allowed = selected.filter((key) => !filter.product || products[key].includes(filter.product));
  if ((filter.channel || filter.product) && !allowed.length) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a product available on this channel." });
  }
  // USD is the template's list currency. Additional presentment currencies
  // enter the catalog only from a verified in-scope observation.
  if (filter.currency && filter.currency !== "USD") {
    const [known] = await database.select({ id: t.reference }).from(t)
      .where(and(salesScope(scope, { currency: filter.currency }), sql`${t.kind} <> 'gap'`)).limit(1);
    if (!known) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose an available currency." });
  }
  const sources = [...new Set(allowed.map((key): Source => key === "apple" ? "apple" : "stripe"))];
  const requested = reportRange(filter, SALES_ZONE);
  const evidence = await coverage(database, scope, sources,
    shiftDay(requested.from, filter.from ? -requested.days : 1 - 2 * requested.days), requested.to);
  // Presets end on the latest common complete day within the requested window.
  // Explicit dates, including links from the chart, are never slid.
  const end = !filter.from && evidence.latest && evidence.latest >= requested.from ? evidence.latest : requested.to;
  const range = reportRange({ from: shiftDay(end, 1 - requested.days), to: end }, SALES_ZONE);
  return {
    range, sources, evidence, channels, allowed,
    products: [...new Set(selected.flatMap((key) => products[key]))].sort(),
    requestedTo: requested.to,
  };
}

// Keep six places in integer arithmetic from the PostgreSQL aggregate to the formatted wire value.
function moneyMicros(amount: string): bigint {
  if (amount.startsWith("-")) return -moneyMicros(amount.slice(1));
  const [integer, fraction = ""] = amount.split(".");
  return BigInt(integer!) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
}
function moneyString(units: bigint) {
  const number = (units < 0n ? -units : units).toString().padStart(7, "0");
  return `${units < 0n ? "-" : ""}${number.slice(0, -6)}.${number.slice(-6)}`.replace(/(\.\d{2,}?)0+$/, "$1");
}

function amounts() {
  return { subscription: 0n, apple: 0n, pack: 0n, refund: 0n, reversal: 0n, dispute: 0n };
}
function serialized(a: ReturnType<typeof amounts>) {
  const gross = a.subscription + a.apple + a.pack;
  return {
    subscription: moneyString(a.subscription), apple: moneyString(a.apple), pack: moneyString(a.pack),
    gross: moneyString(gross), refund: moneyString(a.refund), reversal: moneyString(a.reversal),
    dispute: moneyString(a.dispute), net: moneyString(gross - a.refund + a.reversal),
  };
}

export function salesReport(database: typeof db, scope: ReportScope, input: SalesInput) {
  return database.transaction((tx) => readSalesReport(tx, scope, input), snapshot);
}

async function readSalesReport(database: Database, scope: ReportScope, input: SalesInput) {
  const filter = salesInput.parse(input);
  const { range, sources, evidence, channels, allowed, products, requestedTo } = await salesWindow(database, scope, filter);
  const previous = { from: shiftDay(range.from, -range.days), to: shiftDay(range.from, -1), days: range.days };
  const today = shiftDay(requestedTo, 1);
  const showLive = !filter.from && sources.includes("stripe") && !!scope.account;
  const period = or(and(gte(t.day, previous.from), lte(t.day, range.to)),
    showLive ? and(eq(t.day, today), eq(t.source, "stripe"), lte(t.occurredAt, new Date())) : undefined);
  const aggregates = await database.select({ day: t.day, channel: t.channel, kind: t.kind, currency: t.currency,
    total: sql<string>`sum(${t.amount})::text`, last: sql<string>`max(${t.recordedAt})::text` })
    .from(t).where(and(salesScope(scope, { ...filter, currency: undefined }), period))
    .groupBy(t.day, t.channel, t.kind, t.currency);
  const available = evidence.available.filter((item) => item.day >= range.from && item.day <= range.to);
  const displayed = aggregates.filter((row) => row.day >= range.from && row.day <= range.to);
  const currenciesOf = (rows: typeof aggregates) => rows.flatMap((row) => row.currency && row.kind !== "gap" ? [row.currency] : []);
  const catalog = [...new Set(currenciesOf(displayed))].sort();
  const currencies = [...new Set([...catalog, ...currenciesOf(aggregates.filter((row) => row.day === today)), "USD"])].sort();
  const currency = filter.currency ?? (catalog.includes("USD") ? "USD" : catalog[0] ?? currencies[0] ?? "USD");
  const daily = new Map<string, ReturnType<typeof amounts>>();
  for (const row of aggregates) {
    if (row.currency !== currency || row.kind === "gap" || row.channel === "unknown") continue;
    const values = daily.get(row.day) ?? amounts();
    values[row.kind === "sale" ? row.channel : row.kind] += moneyMicros(row.total);
    daily.set(row.day, values);
  }
  function summarize(span: { from: string; days: number }) {
    const totals = amounts();
    const days = reportDays(span).map((day) => {
      const values = daily.get(day);
      if (values) {
        for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += values[key];
      }
      const missing = evidence.missing(day);
      const complete = sources.length > 0 && missing.length === 0;
      return { day, missing, complete, amounts: values || complete ? serialized(values ?? amounts()) : null };
    });
    return { days, totals, complete: days.every((item) => item.complete) };
  }
  const { days, totals, complete } = summarize(range);
  const prior = complete ? summarize(previous) : null;
  const comparison = prior?.complete ? {
    from: previous.from, to: previous.to, net: serialized(prior.totals).net,
    change: moneyString(moneyMicros(serialized(totals).net) - moneyMicros(serialized(prior.totals).net)),
  } : null;
  const todayValues = daily.get(today);
  const verified = days.filter((row) => row.complete);
  const observed = days.some((row) => row.amounts);
  const latest = Math.max(0, ...available.map((row) => row.at.getTime()), ...displayed.map((row) => Date.parse(row.last)));
  return {
    from: range.from, to: range.to, zone: range.zone, sources, currency, currencies: [...new Set([...currencies, currency])],
    comparison, todayStripe: showLive ? { day: today, observed: todayValues ? serialized(todayValues) : null } : null,
    products, production: scope.production, packs: scope.packs, requestedTo,
    channels: allowed, availableChannels: channels,
    status: !sources.length ? "disabled" as const : complete ? "complete" as const : observed || verified.length ? "partial" as const : "pending" as const,
    unavailable: sources.filter((name) => name === "apple" ? !scope.vendorApp : !scope.account),
    days, verified: verified.length, lastCompleteDay: verified.at(-1)?.day ?? null,
    updatedAt: latest ? new Date(latest).toISOString() : null,
    totals: complete ? serialized(totals) : null,
  };
}

export function transactionPage(database: typeof db, scope: ReportScope, input: TransactionsInput) {
  return database.transaction((tx) => readTransactionPage(tx, scope, input), snapshot);
}

async function readTransactionPage(database: Database, scope: ReportScope, input: TransactionsInput) {
  const filter = transactionsInput.parse(input);
  const { range, evidence, sources } = await salesWindow(database, scope, filter);
  if (filter.day && (filter.day < range.from || filter.day > range.to)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a day within the verified range." });
  }
  const where = and(salesScope(scope, filter), gte(t.day, range.from), lte(t.day, range.to), filter.day ? eq(t.day, filter.day) : undefined);
  const [row] = await database.select({ total: sql<number>`count(*)::int` }).from(t).where(where);
  const total = row?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / 30));
  const page = Math.min(pageCount, filter.page ?? 1);
  const items = await database.select({
    day: t.day, product: t.product, reference: t.reference, channel: t.channel, kind: t.kind,
    amount: t.amount, currency: t.currency, occurredAt: t.occurredAt, original: t.original, reason: t.reason,
    batchId: b.id, active: b.active, format: b.format, digest: b.digest, importedAt: b.importedAt,
  }).from(t).leftJoin(b, eq(t.batchId, b.id)).where(where)
    .orderBy(desc(t.day), desc(t.occurredAt), desc(t.source), desc(t.reference)).limit(30).offset((page - 1) * 30);
  const complete = sources.length > 0 && (filter.day ? [filter.day] : reportDays(range)).every((day) => !evidence.missing(day).length);
  return { items, total, page, pageCount, from: range.from, to: range.to, complete };
}

export function growthReport(database: typeof db, scope: ReportScope, input: RangeInput, now = new Date()) {
  return database.transaction((tx) => readGrowthReport(tx, scope, input, now), snapshot);
}

async function readGrowthReport(database: Database, scope: ReportScope, input: RangeInput, now = new Date()) {
  const range = reportRange(growthInput.parse(input), GROWTH_ZONE, now);
  const sources = targets(scope);
  // A Pacific report through day D covers all of UTC day D, plus
  // part of D+1. A seven-day cohort needs seven more complete UTC days.
  const lastSalesDay = shiftDay(reportDay(now, SALES_ZONE), -1);
  const lastPossible = shiftDay(reportDay(now, GROWTH_ZONE), -8);
  const recent = await coverage(database, scope, sources, shiftDay(lastSalesDay, -29), lastSalesDay);
  const observedThrough = recent.latest ? shiftDay(recent.latest, -7) : lastPossible;
  const matureThrough = [range.to, lastPossible, observedThrough].sort()[0]!;
  // Presets show N eligible signup days separately from the N most recent
  // signup days. A custom range may only shrink, never include earlier users.
  const matureFrom = input.from ?? shiftDay(matureThrough, 1 - range.days);
  const cohortStart = dayStart(matureFrom, GROWTH_ZONE);
  const cohortEnd = dayStart(shiftDay(matureThrough, 1), GROWTH_ZONE);
  const paymentEnd = new Date(cohortEnd.getTime() + 7 * 86400000);
  const fromPT = reportDay(cohortStart, SALES_ZONE);
  const toPT = reportDay(new Date(paymentEnd.getTime() - 1), SALES_ZONE);
  const first = new Date(Math.min(range.start.getTime(), cohortStart.getTime()));
  const paymentScope = sql`p.live and ((p.source = 'stripe' and p.scope = ${scope.stripe ? scope.account : null}
      and (p.channel in ('subscription','unknown') or ${scope.packs}))
    or (p.source = 'storekit' and p.scope = ${scope.apple ? scope.app : null}))`;
  const [verified, result] = await Promise.all([
    coverage(database, scope, sources, fromPT, toPT),
    database.execute<{
      signups: number; observable: number; unknown: number; verified: number; managed: number; web: number; native: number;
      mature: number; unknownCohort: number; paid: number; subscriptionPaid: number; sameTime: number; applePaid: number; stripePaid: number; detached: number; unassigned: number; missing: number;
    }>(sql`with cohort as (
      select user_id, origin, verified_at, created_at, platform, analytics_eligible,
        created_at >= ${range.start} as recent,
        created_at >= ${cohortStart} and created_at < ${cohortEnd} as observed,
        origin = 'self' and not internal as eligible
      from registration_fact where live and created_at >= ${first} and created_at < ${range.end}
    ), first_payment as (
      select p.user_id, min(p.occurred_at) as at,
        min(p.occurred_at) filter (where p.channel in ('apple','subscription')) as subscription_at,
        min(p.occurred_at) filter (where p.source = 'storekit') as apple_at,
        min(p.occurred_at) filter (where p.source = 'stripe') as stripe_at
      from report_entry p
      inner join cohort c on p.user_id = c.user_id
      where c.observed and c.eligible and ${paymentScope} and p.kind = 'sale' and p.occurred_at >= c.created_at
        and p.occurred_at < c.created_at + interval '168 hours' group by p.user_id
    )
    select count(*) filter (where recent and eligible)::int as signups,
      count(*) filter (where recent and eligible and analytics_eligible)::int as observable,
      count(*) filter (where recent and origin = 'managed')::int as managed,
      count(*) filter (where recent and origin = 'unknown')::int as unknown,
      count(*) filter (where recent and eligible and verified_at is not null)::int as verified,
      count(*) filter (where recent and eligible and platform = 'web')::int as web,
      count(*) filter (where recent and eligible and platform = 'native')::int as native,
      count(*) filter (where eligible and observed)::int as mature,
      count(*) filter (where observed and origin = 'unknown')::int as "unknownCohort",
      count(*) filter (where eligible and observed and f.apple_at is not null)::int as "applePaid",
      count(*) filter (where eligible and observed and f.stripe_at is not null)::int as "stripePaid",
      count(*) filter (where eligible and observed and f.at is not null)::int as paid,
      count(*) filter (where eligible and observed and f.subscription_at is not null)::int as "subscriptionPaid",
      count(*) filter (where eligible and observed and f.apple_at = f.stripe_at)::int as "sameTime",
      count(*) filter (where eligible and observed and c.user_id is null)::int as detached,
      (select count(*)::int from report_entry p where ${paymentScope}
        and ((p.kind = 'sale' and p.user_id is null) or p.kind = 'gap')
        and p.occurred_at >= ${cohortStart} and p.occurred_at < ${paymentEnd}) as unassigned,
      (select count(*)::int from "user" u left join registration_fact r on r.user_id = u.id
        where r.id is null and u.created_at >= ${first} and u.created_at < ${range.end}) as missing
    from cohort c left join first_payment f on c.user_id = f.user_id`),
  ]);
  const row = result.rows[0]!;
  const salesDays = (Date.parse(toPT) - Date.parse(fromPT)) / 86400000 + 1;
  // A Subscriber Report has no joinable account key. It cannot certify StoreKit identity history.
  const status = !scope.production || !sources.length ? "disabled" as const : !row.mature ? "immature" as const
    : row.detached || row.unassigned || row.unknownCohort || row.missing ? "incomplete" as const
    : scope.apple ? "identity_unverified" as const
    : !recent.latest && toPT > lastSalesDay ? "pending" as const
    : reportDays({ from: fromPT, days: salesDays }).some((day) => verified.missing(day).length > 0) ? "pending" as const : "complete" as const;
  return {
    ...row, status, from: range.from, to: range.to, zone: range.zone, production: scope.production, sources,
    rate: status === "complete" ? row.paid / row.mature : null, matureFrom, matureThrough,
  };
}
