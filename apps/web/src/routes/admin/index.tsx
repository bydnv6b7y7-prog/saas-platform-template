import { overviewInput } from "@northwind/env/admin-reporting";
import { Button } from "@northwind/ui/components/button";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowUpRight, CircleDollarSign, CreditCard, Repeat2, UserPlus } from "lucide-react";

import { Metric, Pending, ReportError, ReportPeriodPicker, SectionHeader, amountLabel, muted, panel } from "@/components/admin/report-controls";
import { RevenueChart } from "@/components/admin/revenue-chart";
import type { AdminOutputs } from "@/lib/admin-pages";
import { useTRPC } from "@/utils/trpc";

export const Route = createFileRoute("/admin/")({ validateSearch: overviewInput, component: Overview });

type Behavior = AdminOutputs["adminReports"]["behavior"];
type Growth = AdminOutputs["adminReports"]["growth"];
const rate = (value?: number | null) => value == null ? "—" : (value * 100).toFixed(1) + "%";
const behaviorStates = {
  disabled: "PostHog reporting is off.",
  misconfigured: "Check the PostHog project and read-only key.",
  unavailable: "The PostHog endpoint could not be reached or validated.",
  pending: "Waiting for a complete observation window.",
  stale: "The reporting window is only partially covered.",
  ready: "Observed accounts only.",
};
const firstPaymentStates = {
  disabled: "No production payment source",
  immature: "Waiting for seven full days",
  pending: "Incomplete channel reports",
  identity_unverified: "Apple history is unverified",
  incomplete: "Account coverage is incomplete",
  complete: "Fully observed accounts",
};
const names = {
  visitors_7d: "Visitor to sign-up · 7 days", activation_24h: "Activation · 24 hours",
  dau: "Daily active", wau: "Weekly active", mau: "Monthly active",
  d1: "Day 1 retention", d7: "Day 7 retention", d30: "Day 30 retention",
  pricing_to_checkout: "Pricing to checkout", checkout_then_paid: "Checkout followed by payment",
  ios_paywall_to_purchase: "iOS paywall to purchase request", ios_purchase_then_paid: "iOS request followed by payment",
  direct: "Direct", search: "Search", social: "Social", referral: "Referral", unknown: "Unknown source",
};
function GrowthDetails({ growth, behavior, retry }: { growth: Growth; behavior?: Behavior; retry: () => unknown }) {
  return (
    <section className={panel + " p-5 sm:p-6"}>
      <h2 className="text-lg font-semibold tracking-tight">Growth and retention</h2>
      <p className={muted}>{growth.from} – {growth.to} · UTC</p>
      {growth.production && (
        <dl className="mt-3 divide-y text-sm">
          {[
            ["Self-service accounts", growth.signups], ["Observable at sign-up", growth.observable], ["Email verified by now", growth.verified],
            ["Web", growth.web], ["Native", growth.native], ["Unknown platform", growth.signups - growth.web - growth.native],
            ["Created by staff", growth.managed], ["Unknown origin", growth.unknown + growth.missing],
            ...(growth.mature && growth.status !== "disabled" ? [
              [`7-day payment cohort · ${growth.matureFrom} – ${growth.matureThrough}`, growth.mature],
              ["Observed paying accounts · 7 days", growth.paid],
              [growth.status === "complete" ? "First subscription payment · 7 days" : "Observed subscription payments · accounts", growth.subscriptionPaid],
              ...(growth.sameTime ? [["Tied first-payment channels", growth.sameTime]] : []),
              ...(growth.sources.includes("stripe") ? [["Paid via Stripe", growth.stripePaid]] : []),
              ...(growth.sources.includes("apple") ? [["Paid via Apple", growth.applePaid]] : []),
              ["Unassigned payments or gaps", growth.unassigned],
            ] : [["7-day payment cohort", "—"]]),
          ].map(([key, n]) => <div key={key} className="flex justify-between gap-3 py-3"><dt>{key}</dt><dd className="font-medium tabular-nums">{n}</dd></div>)}
        </dl>
      )}
      <div className="mt-4 rounded-lg bg-muted/60 p-4 text-sm">
        <p className="font-medium">Product analytics</p>
        <p className={muted}>{behavior ? behaviorStates[behavior.state] : "Checking coverage…"}</p>
        {behavior?.state === "unavailable" && <Button variant="outline" size="xs" className="mt-3" onClick={() => void retry()}>Retry</Button>}
        {behavior?.metrics.length ? (
          <>
            <p className={muted}>Core event · {behavior.action?.event} v{behavior.action?.version}</p>
            <dl className="mt-2 divide-y">
              {behavior.metrics.map(({ metric, count, denominator, through, cohortThrough }) => (
                <div key={metric} className="flex justify-between gap-3 py-3">
                  <dt>{names[metric]}<span className={muted + " block"}>{cohortThrough ? `Cohorts through ${cohortThrough} · ` : ""}Data through {through}</span></dt>
                  <dd className="text-right font-medium tabular-nums">
                    {denominator == null ? count : <>{rate(denominator ? count / denominator : null)}
                      <span className={muted + " block"}>{count} / {denominator}</span></>}
                  </dd>
                </div>
              ))}
            </dl>
          </>
        ) : null}
      </div>
    </section>
  );
}

function Overview() {
  const trpc = useTRPC();
  const { access } = Route.useRouteContext();
  const period = Route.useSearch();
  const navigate = Route.useNavigate();
  const sales = useQuery(trpc.adminReports.sales.queryOptions(period, { enabled: access.sales }));
  const growth = useQuery(trpc.adminReports.growth.queryOptions(period, { enabled: access.growth }));
  const behavior = useQuery(trpc.adminReports.behavior.queryOptions(period, { enabled: access.growth, retry: false }));
  const operations = useQuery(trpc.adminReports.operations.queryOptions(undefined, { enabled: access.feedback }));
  const revenue = sales.isError ? undefined : sales.data;
  const cohort = growth.isError ? undefined : growth.data;
  const observed: Behavior | undefined = behavior.isError
    ? { state: "unavailable", metrics: [], action: null }
    : behavior.data;
  const d7 = observed?.state === "ready" ? observed.metrics.find((row) => row.metric === "d7") : undefined;
  const tasks = operations.data;
  return (
    <div className="grid min-w-0 gap-6">
      <SectionHeader title="Overview" description="Sales, sign-ups and product activity for completed days.">
        <ReportPeriodPicker value={period} onChange={(search) => void navigate({ search })} />
      </SectionHeader>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {access.sales && (
          <Metric icon={CircleDollarSign} label={revenue?.status === "partial" ? "Observed net sales" : "Net sales"}
            value={amountLabel(revenue?.totals?.net, revenue?.currency ?? "USD")}
            note={sales.isPending ? "Loading…" : !revenue ? "Read failed" : revenue.status === "disabled" ? "No live sales source"
              : `${revenue.verified}/${revenue.days.length} verified days · PT`} />
        )}
        {access.growth && <>
          <Metric icon={UserPlus} label="New accounts" value={cohort?.production ? cohort.signups.toLocaleString() : "—"}
            note={growth.isError ? "Read failed" : growth.isPending ? "Loading…" : cohort?.production ? "Self-service · UTC" : "Production sign-ups only"} />
          <Metric icon={CreditCard} label="First payment · 7 days" value={rate(cohort?.rate)}
            note={growth.isError ? "Read failed" : !cohort ? "Checking cohort…" : cohort.status === "complete" ? `${cohort.paid} / ${cohort.mature} · ${cohort.matureFrom} – ${cohort.matureThrough} UTC` : firstPaymentStates[cohort.status]} />
          <Metric icon={Repeat2} label="Day 7 retention" value={rate(d7?.denominator ? d7.count / d7.denominator : null)}
            note={d7?.denominator ? `${d7.count} / ${d7.denominator} · cohort through ${d7.cohortThrough} · UTC` :
              behavior.isError ? "Read failed" : observed ? observed.state === "ready" ? "No mature cohort" : behaviorStates[observed.state] : "Checking coverage…"} />
        </>}
      </div>
      {access.sales && (sales.isError ? <ReportError label="Revenue" retry={sales.refetch} /> :
        !revenue ? <Pending label="Loading revenue" /> : <RevenueChart filter={period} data={revenue} details={access.transactions} overview />)}
      <div className="grid items-start gap-5 lg:grid-cols-[1.4fr_1fr]">
        {access.growth && (growth.isError ? <ReportError label="Growth" retry={growth.refetch} /> :
          !cohort ? <Pending label="Loading growth" /> : <GrowthDetails growth={cohort} behavior={observed} retry={behavior.refetch} />)}
        {access.feedback && (operations.isError ? <ReportError label="Open work" retry={operations.refetch} /> :
          !tasks ? <Pending label="Loading work" /> : (
            <section className={panel + " p-5 sm:p-6"}>
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-lg font-semibold tracking-tight">Needs attention</h2>
                <Link to="/admin/operations" className="flex items-center gap-1 text-sm font-medium hover:underline">View all <ArrowUpRight className="size-4" aria-hidden /></Link>
              </div>
              <div className="mt-3 divide-y text-sm">
                <Link to="/admin/feedback" search={{ status: "new" }} className="flex min-h-12 items-center justify-between hover:underline">
                  New feedback <span className="font-medium tabular-nums">{tasks.feedback}</span>
                </Link>
                {tasks.admin && <>
                  <div className="flex min-h-12 items-center justify-between gap-3">Subscription checks <span>{tasks.admin.issues.notifications + tasks.admin.issues.blocked}</span></div>
                  <div className="flex min-h-12 items-center justify-between gap-3">Account cleanup <span>{tasks.admin.issues.cleanup + tasks.admin.issues.cancellation}</span></div>
                </>}
              </div>
            </section>
          ))}
      </div>
    </div>
  );
}
