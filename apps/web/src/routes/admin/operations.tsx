import { Badge } from "@northwind/ui/components/badge";
import { Button } from "@northwind/ui/components/button";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { Pending, ReportError, SectionHeader, muted, panel } from "@/components/admin/report-controls";
import { formatUtcDateTime } from "@/lib/format";
import { useTRPC } from "@/utils/trpc";

export const Route = createFileRoute("/admin/operations")({ component: Operations });

const issueLabels = {
  notifications: "Failed or delayed Apple notifications",
  blocked: "Apple subscriptions awaiting verification",
  refunds: "Failed or overdue pack refunds",
  disputes: "Pending pack disputes",
  unsettled: "Overdue run reservations",
  orders: "Pack orders awaiting credit or payment checks",
  reports: "Unclassified reporting entries",
  cancellation: "Unconfirmed card cancellations",
  cleanup: "Account cleanup awaiting verification",
};
const setupLabels = {
  stripe: "Stripe subscriptions", packs: "Stripe point packs", apple: "App Store purchases",
  appleReports: "App Store sales reports", posthogWrite: "PostHog events", posthogRead: "PostHog aggregates",
  posthogDelete: "PostHog deletion", email: "Email", social: "Social sign-in", storage: "Object storage", model: "Model provider",
};
const activityLabels = {
  stripe: "Stripe reconciliation", packs: "Point pack credit",
  apple: "App Store notification processed", appleReports: "App Store sales import",
};
function Operations() {
  const trpc = useTRPC();
  const { access } = Route.useRouteContext();
  const query = useQuery(trpc.adminReports.operations.queryOptions());
  const data = query.data;
  return (
    <div className="grid gap-6">
      <SectionHeader title="Operations" description="Review open work and check service configuration.">
        <Button variant="outline" size="sm" disabled={query.isFetching} onClick={() => void query.refetch()}>
          <RefreshCw aria-hidden />Refresh</Button>
      </SectionHeader>
      {query.isError ? <ReportError label="Operations" retry={query.refetch} /> : !data ? <Pending label="Loading operations" /> : (
        <div className="grid items-start gap-5 xl:grid-cols-[1.25fr_1fr]">
          <section className={panel}>
            <h2 className="px-5 pt-5 text-lg font-semibold tracking-tight">Needs attention</h2>
            <div className="mt-2 divide-y px-5 text-sm">
              <Link to="/admin/feedback" search={{ status: "new" }} className="flex min-h-14 items-center gap-3 hover:underline">
                New feedback <ArrowUpRight aria-hidden className="size-4" /><Badge className="ml-auto">{data.feedback}</Badge>
              </Link>
              {data.admin && Object.entries(data.admin.issues).map(([key, value]) => (
                <div key={key} className="flex min-h-14 items-center justify-between gap-3">
                  <span>{issueLabels[key as keyof typeof issueLabels]}</span>
                  <Badge variant={value ? "warning" : "secondary"}>{value}</Badge>
                </div>
              ))}
            </div>
            {data.admin && access.transactions && data.admin.orders.length > 0 && (
              <details className="border-t px-5 py-4 text-sm">
                <summary className="cursor-pointer font-medium">Overdue orders · oldest {data.admin.orders.length}</summary>
                <ul className="mt-3 grid gap-3">
                  {data.admin.orders.map(({ id, userId, state, since }) => (
                    <li key={id}>
                      <p>{state === "uncredited" ? "Payment received, credit missing" : "Payment check overdue"} · {formatUtcDateTime(since)}</p>
                      <code className="break-all text-xs">{id}</code>
                      {userId && access.users && <Link to="/admin/users" search={{ id: userId }} className="ml-2 underline">Inspect account</Link>}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {data.admin && access.sales && (
              <details className="border-t px-5 py-4 text-sm">
                <summary className="cursor-pointer font-medium">Missing or incomplete daily reports · last 7 days ({data.admin.backlog.length})</summary>
                <ul className="mt-3 grid gap-2">
                  {data.admin.backlog.map(({ source, day, issue }) => (
                    <li key={source + day}>
                      <Link to="/admin/revenue" search={{ from: day, to: day, channel: source === "apple" ? "apple" : undefined }}
                        className="underline underline-offset-4">{day} PT · {source === "apple" ? "App Store" : "Stripe"} · {issue === "missing" ? "Not reconciled" : "Needs review"}</Link>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <div className="flex flex-wrap gap-4 border-t px-5 py-4 text-sm font-medium">
              {access.settings && <Link to="/admin/config" className="underline underline-offset-4">Open settings</Link>}
              {access.transactions && <Link to="/admin/transactions" className="underline underline-offset-4">Inspect payments</Link>}
              {access.audit && <Link to="/admin/audit" className="underline underline-offset-4">Activity log</Link>}
            </div>
          </section>
          {data.admin && (
            <section className={panel + " px-5"}>
              <h2 className="pt-5 text-lg font-semibold tracking-tight">Integrations</h2>
              <p className={muted}>Configured services may still require a connection check. Times show the last successful operation on record.</p>
              <dl className="mt-2 divide-y text-sm">
                {Object.entries(data.admin.integrations).map(([key, value]) => {
                  const status = typeof value === "boolean" ? value ? "configured" : "disabled" : value;
                  const activity = data.admin?.activity.find((entry) => entry.service === key);
                  return (
                    <div className="flex min-h-12 items-center justify-between gap-2 py-2" key={key}>
                      <dt>{setupLabels[key as keyof typeof setupLabels]}
                        {activity && status !== "disabled" && (
                          <span className="mt-1 block text-xs text-muted-foreground">
                            {activityLabels[activity.service]} · {activity.at ? formatUtcDateTime(activity.at) : "Unknown"}
                          </span>
                        )}
                      </dt>
                      <dd><Badge className="capitalize" variant={status === "verified" ? "success" :
                        status === "unknown" || status === "misconfigured" ? "warning" : "secondary"}>{status}</Badge></dd>
                    </div>
                  );
                })}
              </dl>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
