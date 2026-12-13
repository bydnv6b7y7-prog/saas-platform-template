import { Button } from "@northwind/ui/components/button";
import {
  columnVisibilityFeature,
  createSortedRowModel,
  rowSortingFeature,
  sortFn_alphanumeric,
  sortFn_basic,
  sortFn_datetime,
  sortFn_text,
  tableFeatures,
  useTable,
  type ColumnDef,
  type RowData,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ArrowUpDown, Download } from "lucide-react";
import type { ReactNode } from "react";

const adminTableFeatures = tableFeatures({
  rowSortingFeature,
  columnVisibilityFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns: {
    alphanumeric: sortFn_alphanumeric,
    text: sortFn_text,
    datetime: sortFn_datetime,
    basic: sortFn_basic,
  },
  columnMeta: {} as {
    align?: "left" | "right";
    className?: string;
    headerClassName?: string;
  },
});

export type AdminTableFeatures = typeof adminTableFeatures;
export type AdminColumnDef<TData extends RowData> = ColumnDef<
  AdminTableFeatures,
  TData,
  any
>;

function exportRowsToCsv<TData>(
  filename: string,
  headers: { label: string; value: (row: TData) => string | number | boolean | null | undefined }[],
  rows: TData[],
) {
  const escape = (cell: unknown) => {
    const raw = cell == null ? "" : String(cell);
    // Guard spreadsheet formula injection (=, +, -, @, tab, CR) on exported cells.
    const safe = /^(?:[\t\r\n]|[\s\u0000-\u001f]*[=+\-@＝＋－＠])/.test(raw) ? `'${raw}` : raw;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = [
    headers.map((header) => escape(header.label)).join(","),
    ...rows.map((row) => headers.map((header) => escape(header.value(row))).join(",")),
  ];
  const blob = new Blob([`${lines.join("\n")}\n`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export function AdminDataTable<TData extends RowData>({
  data,
  columns,
  minWidthClass = "min-w-[760px]",
  emptyTitle = "No records found.",
  emptyDescription,
  csvExport,
  toolbar,
  getRowId,
  serverPaged = false,
}: {
  serverPaged?: boolean;
  data: TData[];
  columns: AdminColumnDef<TData>[];
  minWidthClass?: string;
  emptyTitle?: string;
  emptyDescription?: string;
  csvExport?: {
    filename: string;
    headers: { label: string; value: (row: TData) => string | number | boolean | null | undefined }[];
  };
  toolbar?: ReactNode;
  getRowId?: (row: TData, index: number) => string;
}) {
  const table = useTable({
    features: adminTableFeatures,
    data,
    columns,
    ...(getRowId ? { getRowId } : {}),
  });

  const rows = table.getRowModel().rows;

  return (
    <div>
      {toolbar || csvExport ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">{toolbar}</div>
          {csvExport && data.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => exportRowsToCsv(csvExport.filename, csvExport.headers, rows.map((row) => row.original))}
            >
              <Download aria-hidden="true" /> {serverPaged ? "Export page" : "Export CSV"}
            </Button>
          ) : null}
        </div>
      ) : null}

      {rows.length ? (
        <div className="overflow-x-auto">
          <table className={`w-full ${minWidthClass} border-collapse text-left text-sm`}>
            <thead className="bg-muted/40 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {table.getHeaderGroups().map((headerGroup) => (
                <tr key={headerGroup.id}>
                  {headerGroup.headers.map((header) => {
                    const meta = header.column.columnDef.meta;
                    const alignRight = meta?.align === "right";
                    const canSort = !serverPaged && header.column.getCanSort();
                    const sorted = header.column.getIsSorted();
                    return (
                      <th
                        key={header.id}
                        scope="col"
                        aria-sort={
                          sorted === "asc"
                            ? "ascending"
                            : sorted === "desc"
                              ? "descending"
                              : canSort
                                ? "none"
                                : undefined
                        }
                        className={`px-5 py-3 font-medium ${alignRight ? "text-right" : ""} ${meta?.headerClassName ?? ""}`}
                      >
                        {header.isPlaceholder ? null : canSort ? (
                          <button
                            type="button"
                            className={`inline-flex cursor-pointer items-center gap-1.5 uppercase tracking-wide transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 rounded ${alignRight ? "ml-auto" : ""}`}
                            onClick={header.column.getToggleSortingHandler()}
                          >
                            <table.FlexRender header={header} />
                            {sorted === "asc" ? (
                              <ArrowUp className="size-3.5" aria-hidden="true" />
                            ) : sorted === "desc" ? (
                              <ArrowDown className="size-3.5" aria-hidden="true" />
                            ) : (
                              <ArrowUpDown className="size-3.5 opacity-50" aria-hidden="true" />
                            )}
                          </button>
                        ) : (
                          <table.FlexRender header={header} />
                        )}
                      </th>
                    );
                  })}
                </tr>
              ))}
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={row.id}
                  className="border-t border-border/70 transition-colors first:border-t-0 hover:bg-muted/20"
                >
                  {row.getAllCells().map((cell) => {
                    const meta = cell.column.columnDef.meta;
                    const alignRight = meta?.align === "right";
                    return (
                      <td
                        key={cell.id}
                        className={`px-5 py-4 align-top ${alignRight ? "text-right" : ""} ${meta?.className ?? ""}`}
                      >
                        <table.FlexRender cell={cell} />
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="p-10 text-center">
          <p className="font-medium">{emptyTitle}</p>
          {emptyDescription ? (
            <p className="mt-1 text-sm text-muted-foreground">{emptyDescription}</p>
          ) : null}
        </div>
      )}
    </div>
  );
}
