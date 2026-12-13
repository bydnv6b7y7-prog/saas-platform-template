import { channelNames, salesInput, type SalesInput, type SalesChannel } from "@northwind/env/admin-reporting";
import { Button } from "@northwind/ui/components/button";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowUpRight, Banknote, CircleDollarSign, RotateCcw, Undo2 } from "lucide-react";
import { Metric, Pending, ReportError, ReportPeriodPicker, SectionHeader, amountLabel, muted, panel, selectClass } from "@/components/admin/report-controls";
import { RevenueChart } from "@/components/admin/revenue-chart";
import { useTRPC } from "@/utils/trpc";

export const Route = createFileRoute("/admin/revenue")({
  validateSearch: salesInput,
  component: Revenue,
});

function Revenue() {
  const trpc = useTRPC();
  const input = Route.useSearch();
  const { access } = Route.useRouteContext();
  const navigate = Route.useNavigate();
  const change = (search: SalesInput) => { void navigate({ search }); };
  const query = useQuery(trpc.adminReports.sales.queryOptions(input));
  const data = query.data;
  const note = data && data.status === "complete" ? "Reconciled · Pacific time" : data?.status === "partial" ? "Hidden until all days reconcile" : "No verified amount";
  return (
    <div className="grid min-w-0 gap-6">
      <SectionHeader title="Revenue" description="Customer payments by currency, before fees and commissions.">
        <ReportPeriodPicker value={input} onChange={change} />
      </SectionHeader>
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1.5 text-xs font-medium">Channel
          <select value={input.channel ?? ""} className={selectClass} onChange={(e) => change({ ...input, channel: e.target.value as SalesChannel || undefined, product: undefined })}>
            <option value="">All active channels</option>
            {(data?.availableChannels ?? []).map((key) => <option key={key} value={key}>{channelNames[key]}</option>)}
          </select>
        </label>
        <label className="grid min-w-0 gap-1.5 text-xs font-medium">Product
          <select value={input.product ?? ""} className={selectClass} onChange={(e) => change({ ...input, product: e.target.value || undefined })}>
            <option value="">All products</option>
            {(data?.products ?? []).map((id) => <option key={id}>{id}</option>)}
          </select>
        </label>
        <label className="grid gap-1.5 text-xs font-medium">Currency
          <select value={data?.currency ?? input.currency ?? "USD"} className={selectClass} onChange={(e) => change({ ...input, currency: e.target.value })}>
            {(data?.currencies ?? [input.currency ?? "USD"]).map((code) => <option key={code}>{code}</option>)}
          </select>
        </label>
        {access.transactions && data && data.sources.length > 0 && <Button variant="outline" size="sm" className="sm:ml-auto"
          render={<Link to="/admin/transactions" search={{ ...input, period: undefined, from: data.from, to: data.to, currency: data.currency }} />}>
          View transactions <ArrowUpRight aria-hidden />
        </Button>}
      </div>
      {query.isError ? query.error.data?.code === "BAD_REQUEST" ?
        <div role="alert" className="text-sm">This filter is unavailable. <Button size="sm" variant="outline" onClick={() => change({})}>Reset filters</Button></div>
        : <ReportError label="Revenue" retry={query.refetch} /> : !data ? <Pending label="Loading revenue" /> : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Metric icon={CircleDollarSign} label="Net sales" value={amountLabel(data.totals?.net, data.currency)} note={note} />
            <Metric icon={Banknote} label="Sales" value={amountLabel(data.totals?.gross, data.currency)} note={note} />
            <Metric icon={Undo2} label="Refunds" value={amountLabel(data.totals?.refund, data.currency)} note={note} />
            <Metric icon={RotateCcw} label="Refund reversals" value={amountLabel(data.totals?.reversal, data.currency)} note={note} />
          </div>
          {(data.comparison || data.todayStripe) && (
            <div className={panel + " grid gap-4 px-5 py-4 text-sm sm:grid-cols-2"}>
              {data.comparison && (
                <div>
                  <p className="font-medium">Previous net sales · {amountLabel(data.comparison.net, data.currency)}</p>
                  <p className={muted}>{data.comparison.from} – {data.comparison.to} PT · Change {amountLabel(data.comparison.change, data.currency)}</p>
                </div>
              )}
              {data.todayStripe && (
                <div>
                  <p className="font-medium">Today on Stripe · {data.todayStripe.observed
                    ? amountLabel(data.todayStripe.observed.net, data.currency) : "No observed payments"}</p>
                  <p className={muted}>{data.todayStripe.day} PT · Provisional net sales, excluded from totals</p>
                </div>
              )}
            </div>
          )}
          <RevenueChart filter={input} data={data} details={access.transactions} />
          <p className={muted}>Net sales include tax collected from customers and subtract effective refunds, adding back reversals.
            Dispute losses are separate ({amountLabel(data.totals?.dispute, data.currency)}). Amounts exclude currency conversion, store proceeds and payouts.</p>
        </>
      )}
    </div>
  );
}
