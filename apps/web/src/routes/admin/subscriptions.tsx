import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowUpRight } from "lucide-react";
import { Pending, ReportError, SectionHeader, muted, panel } from "@/components/admin/report-controls";
import { formatUtcDateTime } from "@/lib/format";
import { useTRPC } from "@/utils/trpc";

export const Route = createFileRoute("/admin/subscriptions")({ component: Subscriptions });

function Subscriptions() {
  const trpc = useTRPC();
  const { access } = Route.useRouteContext();
  const query = useQuery(trpc.adminReports.subscriptions.queryOptions());
  const data = query.data;
  return (
    <div className="grid gap-6">
      <SectionHeader title="Subscriptions" description="Current production subscriptions by channel. One account may have several subscriptions." />
      {query.isError ? <ReportError label="Subscriptions" retry={query.refetch} /> : !data ? <Pending label="Loading subscriptions" /> : (
        <>
          <div className="grid gap-5 lg:grid-cols-2">
            {(["stripe", "apple"] as const).map((source) => {
              const rows = data.rows.filter((row) => row.source === source);
              return (
                <section key={source} className={panel + " p-5"}>
                  <h2 className="text-lg font-semibold tracking-tight">{source === "stripe" ? "Stripe" : "App Store"}</h2>
                  <p className={muted}>Snapshot · {formatUtcDateTime(data.at)}</p>
                  {!data[source] || !rows.length ? (
                    <p className="py-12 text-center text-sm text-muted-foreground">{data[source] ? "No subscription records yet." : "Production source unavailable."}</p>
                  ) : (
                    <table className="mt-4 w-full text-right text-sm tabular-nums">
                      <thead className="text-xs text-muted-foreground"><tr><th className="py-3 text-left">Status</th><th>Subscriptions</th><th>Stopping</th></tr></thead>
                      <tbody>{rows.map((row) => (
                        <tr key={row.state} className="border-t">
                          <th scope="row" className="py-3 text-left font-medium capitalize">{row.state.replaceAll("_", " ")}</th>
                          <td>{row.total}</td><td>{row.scheduled}</td>
                        </tr>
                      ))}</tbody>
                    </table>
                  )}
                </section>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-4">
            <p className={muted}>Stopping counts subscriptions scheduled to end. Trials and grace periods can grant access without a new payment.</p>
            {access.users && <Link to="/admin/users" className="flex items-center gap-1 text-sm font-medium hover:underline">
              Inspect individual access <ArrowUpRight className="size-4" aria-hidden /></Link>}
          </div>
        </>
      )}
    </div>
  );
}
