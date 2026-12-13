import { channelNames, transactionsInput } from "@northwind/env/admin-reporting";
import { Button } from "@northwind/ui/components/button";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect } from "react";
import { AdminDataTable, type AdminColumnDef } from "@/components/admin/admin-data-table";
import { Pending, ReportError, SectionHeader, amountLabel, muted, panel } from "@/components/admin/report-controls";
import type { AdminOutputs } from "@/lib/admin-pages";
import { formatUtcDateTime } from "@/lib/format";
import { useTRPC } from "@/utils/trpc";

export const Route = createFileRoute("/admin/transactions")({
  validateSearch: transactionsInput,
  component: Transactions,
});

type Row = AdminOutputs["adminReports"]["entries"]["items"][number];
const source = (row: Row) => row.channel === "unknown" ? "Unclassified" : channelNames[row.channel];
const columns: AdminColumnDef<Row>[] = [
  { id: "day", header: "Day (PT)", cell: ({ row }) => <time className="whitespace-nowrap">{row.original.day}</time> },
  { id: "source", header: "Source", cell: ({ row }) => <><div>{source(row.original)}</div><span className={muted}>{row.original.product}</span></> },
  { id: "kind", header: "Type", cell: ({ row }) => <span className="capitalize">{row.original.kind}</span> },
  { id: "amount", header: "Amount", meta: { align: "right" }, cell: ({ row }) => (
    <span className="whitespace-nowrap font-medium tabular-nums">{row.original.kind === "gap" ? "—" :
      amountLabel(row.original.amount, row.original.currency!)}</span>
  ) },
  { id: "proof", header: "Source record", cell: ({ row: { original: item } }) => (
    <details className="min-w-48 max-w-72 break-all">
      <summary className="cursor-pointer font-mono text-xs">{item.reference}</summary>
      <div className="mt-2 grid gap-1 text-xs text-muted-foreground">
        {item.occurredAt && <span>{formatUtcDateTime(item.occurredAt)}</span>}
        {item.reason && <span>{item.reason.replaceAll("_", " ")}</span>}
        {item.original && <span>{item.channel === "apple" ? "Purchase date" : "Linked record"} · {item.original}</span>}
        {item.batchId && <><span>{item.format} · {item.batchId}{item.active === false ? " (superseded)" : ""}</span>
          <span>Checksum · {item.digest}</span>
          {item.importedAt && <span>Imported {formatUtcDateTime(item.importedAt)}</span>}</>}
      </div>
    </details>
  ) },
];

function Transactions() {
  const { access } = Route.useRouteContext();
  const input = Route.useSearch();
  const navigate = Route.useNavigate();
  const { page, day, ...filter } = input;
  const trpc = useTRPC();
  const query = useQuery(trpc.adminReports.entries.queryOptions(input));
  const data = query.data;
  useEffect(() => {
    if (data && page && page !== data.page) void navigate({ search: { ...input, page: data.page }, replace: true });
  }, [page, data, navigate, input]);
  return (
    <div className="grid min-w-0 gap-6">
      <SectionHeader title="Transactions" description={[day ?? (data ? data.from + " – " + data.to : ""), "Pacific time",
        input.channel ? channelNames[input.channel] : "All channels", input.product, input.currency].filter(Boolean).join(" · ")}>
        {access.sales && <Button variant="outline" size="sm" render={<Link to="/admin/revenue" search={filter} />}>
          <ArrowLeft aria-hidden /> Revenue report</Button>}
      </SectionHeader>
      {query.isError ? <ReportError label="Transactions" retry={query.refetch} /> : !data ? <Pending label="Loading transactions" /> : (
        <section className={panel + " overflow-hidden"}>
          {!data.complete && <p role="status" className="border-b p-4 text-sm text-muted-foreground">Coverage is incomplete. Only observed records are listed.</p>}
          <AdminDataTable data={data.items} columns={columns} serverPaged getRowId={(row) => row.channel + "/" + row.reference}
            emptyTitle="No matching records" emptyDescription="Check source coverage and your report filters."
            toolbar={<p className="text-sm">{data.total} records · Production only</p>}
            csvExport={access.export ? {
              filename: `transactions-${day ?? data.from}-p${data.page}.csv`,
              headers: [
                { label: "Day (PT)", value: (row) => row.day }, { label: "Source", value: source },
                { label: "Product", value: (row) => row.product }, { label: "Type", value: (row) => row.kind },
                { label: "Currency", value: (row) => row.currency }, { label: "Amount", value: (row) => row.kind === "gap" ? null : row.amount },
                { label: "Reference", value: (row) => row.reference },
              ],
            } : undefined} />
          <div className="flex items-center justify-between gap-3 border-t p-4">
            <p className={muted}>Page {data.page} of {data.pageCount}</p>
            <div className="flex gap-2">
              <Button variant="outline" size="icon-sm" aria-label="Previous page" disabled={data.page === 1}
                onClick={() => void navigate({ search: { ...input, page: data.page - 1 } })}><ChevronLeft aria-hidden /></Button>
              <Button variant="outline" size="icon-sm" aria-label="Next page" disabled={data.page >= data.pageCount}
                onClick={() => void navigate({ search: { ...input, page: data.page + 1 } })}><ChevronRight aria-hidden /></Button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
