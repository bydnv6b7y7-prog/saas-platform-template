import { Badge } from "@northwind/ui/components/badge";
import { Button } from "@northwind/ui/components/button";
import { Card, CardContent, CardHeader, CardTitle } from "@northwind/ui/components/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@northwind/ui/components/dialog";
import { Input } from "@northwind/ui/components/input";
import { Skeleton } from "@northwind/ui/components/skeleton";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  ChevronLeft,
  ChevronRight,
  Eye,
  RefreshCw,
  Search,
} from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";

import {
  AdminDataTable,
  type AdminColumnDef,
} from "@/components/admin/admin-data-table";
import { formatUtcDateTime } from "@/lib/format";
import { feedbackSearch, type AdminOutputs } from "@/lib/admin-pages";
import { useTRPC, useTRPCClient } from "@/utils/trpc";

const resourceFilterSchema = z.enum([
  "all",
  "user",
  "feature_flag",
  "runtime_settings",
  "feedback",
]);

const searchSchema = feedbackSearch.extend({
  resource: resourceFilterSchema.optional(),
  page: z.number().int().min(0).max(10000).optional(),
}).refine((input) => (!input.id || input.resource === "feedback") && (!input.status || !!input.id),
  "Select feedback to use this history link.");

export const Route = createFileRoute("/admin/audit")({
  validateSearch: searchSchema,
  component: AdminAuditPage,
});

type AuditRow = AdminOutputs["auditLog"]["list"]["items"][number];

const RESOURCE_LABELS: Record<AuditRow["resourceType"], string> = {
  user: "User",
  feature_flag: "Feature",
  runtime_settings: "Settings",
  feedback: "Feedback",
};

function AdminAuditPage() {
  const trpc = useTRPC();
  const navigate = useNavigate({ from: Route.fullPath });
  const { resource = "all", id, status, page = 0 } = Route.useSearch();
  const { access } = Route.useRouteContext();
  const client = useTRPCClient();
  const [q, setSearch] = useState("");
  const [draftSearch, setDraftSearch] = useState(q);
  const [selected, setSelected] = useState<AuditRow | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  const input = {
    resourceId: id,
    resourceType: resource === "all" ? undefined : resource,
    search: q || undefined, page, pageSize: 25,
  };
  const auditQuery = useQuery({
    queryKey: trpc.auditLog.list.queryKey(input),
    queryFn: ({ signal }) => client.auditLog.search.mutate(input, { signal }),
    retry: false,
  });
  const currentPage = auditQuery.data?.page;
  useEffect(() => {
    if (currentPage !== undefined && page !== currentPage && !auditQuery.isFetching) {
      void navigate({ replace: true, search: { resource, id, status, page: currentPage } });
    }
  }, [navigate, page, resource, id, status, currentPage, auditQuery.isFetching]);

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSearch(draftSearch.trim());
    void navigate({ search: { resource, id, status, page: 0 } });
  };

  const columns = useMemo<AdminColumnDef<AuditRow>[]>(
    () => [
      {
        id: "createdAt",
        accessorFn: (row) => new Date(row.createdAt).getTime(),
        header: "Time (UTC)",
        sortFn: "basic",
        meta: { className: "whitespace-nowrap text-xs text-muted-foreground tabular-nums" },
        cell: ({ row }) => formatUtcDateTime(row.original.createdAt),
      },
      {
        id: "resource",
        accessorFn: (row) => `${row.resourceType}:${row.resourceId}`,
        header: "Resource",
        sortFn: "text",
        cell: ({ row }) => (
          <div className="min-w-0">
            <Badge variant="secondary">
              {RESOURCE_LABELS[row.original.resourceType]}
            </Badge>
            <p
              className="mt-1 max-w-48 truncate font-mono text-xs text-muted-foreground"
              title={row.original.resourceId}
            >
              {row.original.resourceId}
            </p>
          </div>
        ),
      },
      {
        id: "action",
        accessorKey: "action",
        header: "Action",
        sortFn: "text",
        cell: ({ row }) => (
          <Badge variant="outline" className="font-mono text-xs">
            {row.original.action}
          </Badge>
        ),
      },
      {
        id: "actor",
        accessorFn: (row) => row.actorId,
        header: "Actor",
        cell: ({ row }) => <p className="truncate font-mono text-xs">{row.original.actorId}</p>,
      },
      {
        id: "diff",
        header: "Details",
        enableSorting: false,
        meta: { align: "right" },
        cell: ({ row }) => (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Inspect audit entry ${row.original.id}`}
            onClick={(event) => {
              triggerRef.current = event.currentTarget;
              setSelected(row.original);
            }}
          >
            <Eye aria-hidden="true" />
          </Button>
        ),
      },
    ],
    [],
  );

  const data = auditQuery.data;

  return (
    <div className="min-w-0">

      <header className="mb-7">
        {id && access.feedback && <Link to="/admin/feedback" search={{ id, status }}
          className="mb-3 inline-flex text-sm font-medium underline underline-offset-4">Back to feedback</Link>}
        <h1 className="mt-1 text-3xl font-semibold tracking-[-0.04em] sm:text-3xl">
          Audit Log
        </h1>
        <p className="mt-3 max-w-2xl text-base leading-7 text-muted-foreground">
          {id ? "Activity for the selected feedback. Choose a resource below to see all records." :
            "Append-only record of administrative actions on users, feature flags, runtime settings, and feedback."}
        </p>
      </header>

      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="Filter by resource" className="flex flex-wrap gap-2">
          {(
            [
              ["all", "All"],
              ["user", "Users"],
              ["feature_flag", "Features"],
              ["runtime_settings", "Settings"],
              ["feedback", "Feedback"],
            ] as const
          ).map(([value, label]) => (
            <Button
              key={value}
              type="button"
              size="sm"
              variant={resource === value ? "default" : "outline"}
              aria-pressed={resource === value}
              onClick={() => {
                void navigate({
                  search: {
                    resource: value,
                    page: 0,
                  },
                });
              }}
            >
              {label}
            </Button>
          ))}
        </div>

        <form onSubmit={submitSearch} className="flex w-full gap-2 sm:w-auto">
          <label className="sr-only" htmlFor="admin-audit-search">
            Search audit log
          </label>
          <Input
            id="admin-audit-search"
            type="search"
            maxLength={128}
            value={draftSearch}
            onChange={(event) => setDraftSearch(event.target.value)}
            placeholder="Search resource, action, actor…"
            className="sm:w-64"
          />
          <Button type="submit" variant="outline" data-icon="inline-start">
            <Search aria-hidden="true" /> Search
          </Button>
        </form>
      </div>

      {auditQuery.isLoading ? (
        <Skeleton className="h-80 rounded-2xl" />
      ) : auditQuery.isError ? (
        <Card className="items-center p-8 text-center">
          <p className="font-medium">Audit log could not be loaded.</p>
          <p className="text-sm text-muted-foreground">{auditQuery.error.message}</p>
          <Button
            variant="outline"
            onClick={() => { void auditQuery.refetch(); }}
            data-icon="inline-start"
          >
            <RefreshCw aria-hidden="true" /> Retry
          </Button>
        </Card>
      ) : data ? (
        <Card className="gap-0 overflow-hidden py-0">
          <CardHeader className="flex-row items-center justify-between border-b p-5">
            <CardTitle className="text-base">
              {q ? `Matching “${q}”` : "Recorded changes"}
            </CardTitle>
            <span className="text-sm tabular-nums text-muted-foreground">
              {data.total.toLocaleString("en-US")} entries
            </span>
          </CardHeader>
          <CardContent className="p-0">
            <AdminDataTable
              serverPaged
              data={data.items}
              columns={columns}
              getRowId={(row) => row.id}
              emptyTitle="No audit events yet."
              emptyDescription="Administrative changes to users, feature flags, settings, and feedback will appear here."
              csvExport={access.export ? {
                filename: "admin-audit-log.csv",
                headers: [
                  { label: "Timestamp", value: (row) => row.createdAt },
                  { label: "Resource", value: (row) => row.resourceType },
                  { label: "Resource ID", value: (row) => row.resourceId },
                  { label: "Action", value: (row) => row.action },
                  { label: "Actor ID", value: (row) => row.actorId },
                ],
              } : undefined}
            />

            <div className="flex items-center justify-between border-t px-5 py-4">
              <p className="text-sm tabular-nums text-muted-foreground" aria-live="polite">
                Page {Math.min(data.page + 1, data.pageCount)} of {data.pageCount}
                {auditQuery.isFetching ? " · Updating" : ""}
              </p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label="Previous page"
                  disabled={!data.hasPreviousPage || auditQuery.isFetching}
                  onClick={() =>
                    void navigate({
                      search: {
                        resource, id, status,
                        page: Math.max(0, page - 1),
                      },
                    })
                  }
                >
                  <ChevronLeft aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label="Next page"
                  disabled={!data.hasNextPage || auditQuery.isFetching}
                  onClick={() =>
                    void navigate({
                      search: {
                        resource, id, status,
                        page: page + 1,
                      },
                    })
                  }
                >
                  <ChevronRight aria-hidden="true" />
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {selected ? (
        <Dialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setSelected(null);
          }}
        >
          <DialogContent
            finalFocus={() =>
              triggerRef.current?.isConnected ? triggerRef.current : null
            }
            className="max-w-2xl"
          >
            <DialogTitle className="text-lg font-semibold">
              {RESOURCE_LABELS[selected.resourceType]} · {selected.action}
            </DialogTitle>
            <DialogDescription className="mt-1 text-xs text-muted-foreground">
              {formatUtcDateTime(selected.createdAt)} · Resource{" "}
              <span className="font-mono">{selected.resourceId}</span> · Actor{" "}
              {selected.actorId}
            </DialogDescription>

            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <div>
                <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Before
                </p>
                <pre className="max-h-64 overflow-auto rounded-xl border border-border bg-muted/30 p-3 font-mono text-xs">
                  {selected.before ? JSON.stringify(selected.before, null, 2) : "null"}
                </pre>
              </div>
              <div>
                <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  After
                </p>
                <pre className="max-h-64 overflow-auto rounded-xl border border-border bg-muted/30 p-3 font-mono text-xs">
                  {selected.after ? JSON.stringify(selected.after, null, 2) : "null"}
                </pre>
              </div>
            </div>

            {selected.metadata ? (
              <div className="mt-3">
                <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Metadata
                </p>
                <pre className="max-h-32 overflow-auto rounded-xl border border-border bg-muted/30 p-3 font-mono text-xs">
                  {JSON.stringify(selected.metadata, null, 2)}
                </pre>
              </div>
            ) : null}

            <div className="mt-6 flex justify-end">
              <DialogClose render={<Button variant="outline" />}>Close</DialogClose>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}
