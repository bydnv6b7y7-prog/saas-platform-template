import { adminUserRoleSchema } from "@northwind/auth/admin-user-contract";
import { z } from "zod";
import { useTRPC, useTRPCClient } from "@/utils/trpc";
import { selectClass } from "@/components/admin/report-controls";
import { Badge } from "@northwind/ui/components/badge";
import { Button } from "@northwind/ui/components/button";
import { Card, CardContent, CardHeader, CardTitle } from "@northwind/ui/components/card";
import { Input } from "@northwind/ui/components/input";
import { Skeleton } from "@northwind/ui/components/skeleton";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import {
  ChevronLeft,
  ChevronRight,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Trash2,
} from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import {
  AdminDataTable,
  type AdminColumnDef,
} from "@/components/admin/admin-data-table";
import { AdminUserDialog, type AdminUserAction } from "@/components/admin/admin-user-dialog";
import { AdminUserInspectorDialog } from "@/components/admin/admin-user-inspector-dialog";
import {
  type AdminUser,
  type AdminUserSearch,
  type AdminUserSearchField,
  adminUsersQueryKey,
  adminUsersQueryOptions,
  createAdminUserSearch,
} from "@/lib/admin-users";
import { formatUtcDate } from "@/lib/format";

export const Route = createFileRoute("/admin/users")({
  validateSearch: z.object({
    page: z.number().int().min(0).max(10000).optional(),
    role: adminUserRoleSchema.optional(),
    status: z.enum(["banned", "active", "unverified"]).optional(),
    id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  }),
  component: AdminUsersPage,
});

function AdminUsersPage() {
  const { access } = Route.useRouteContext();
  const trpc = useTRPC();
  const client = useTRPCClient();
  const { page = 0, role, status, id } = Route.useSearch();
  const navigate = Route.useNavigate();
  const setPage = (index: number) => void navigate({ search: { page: index, role, status, id } });
  const queryClient = useQueryClient();
  const router = useRouter();
  const createButton = useRef<HTMLButtonElement>(null);
  const actionTrigger = useRef<HTMLElement | null>(null);
  const [action, setAction] = useState<AdminUserAction | null>(null);
  const [inspectedUser, setInspectedUser] = useState<AdminUser | null>(null);
  const [draftSearch, setDraftSearch] = useState("");
  const [draftSearchField, setDraftSearchField] =
    useState<AdminUserSearchField>("email");
  const [privateSearch, setSearch] = useState<AdminUserSearch | null>(null);
  const search: AdminUserSearch | null = id ? { field: "id", value: id } : privateSearch;
  const options = adminUsersQueryOptions({ adminUserId: access.id, page, search });
  const usersQuery = useQuery({
    queryKey: [...options.queryKey, { role, status }],
    queryFn: ({ signal }) => client.adminUsers.list.mutate({
      field: search?.field, search: search?.value, page, role, status,
    }, { signal }),
    retry: false,
  });
  const data = usersQuery.data;

  useEffect(() => {
    if (data && !usersQuery.isFetching && page !== data.page) {
      void navigate({ search: { page: data.page, role, status, id }, replace: true });
    }
  }, [data, page, usersQuery.isFetching, role, status, id, navigate]);

  const saved = async (result?: { scheduled?: number; unconfirmed?: number }) => {
    if (action?.type === "delete") {
      if (result?.unconfirmed) toast.warning(`Account deleted. ${result.unconfirmed} cancellation requests need review.`);
      else toast.success(result?.scheduled ? `Account deleted. ${result.scheduled} card subscriptions stop at period end.` : "Account deleted.");
    } else toast.success(action?.type === "create" ? "User created." : "User updated.");
    void queryClient.invalidateQueries(trpc.auditLog.pathFilter());
    void queryClient.invalidateQueries(trpc.adminReports.pathFilter());
    await queryClient.invalidateQueries({ queryKey: adminUsersQueryKey(access.id) });
    if (action?.type === "edit" && action.user.id === access.id) {
      // Refresh the shared account header after changing the signed-in admin.
      void router.invalidate();
    }
  };

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSearch(createAdminUserSearch(draftSearchField, draftSearch));
    void navigate({ search: { page: 0, role, status } });
  };

  const columns = useMemo<AdminColumnDef<AdminUser>[]>(
    () => [
      {
        id: "account",
        accessorFn: (row) => `${row.name ?? ""} ${row.email}`,
        header: "Account",
        sortFn: "text",
        cell: ({ row }) => {
          const account = row.original;
          return (
            <div>
              <p className="font-medium text-foreground">
                {account.name || "Unnamed user"}
                {account.id === access.id ? (
                  <span className="ml-2 text-xs font-normal text-muted-foreground">
                    You
                  </span>
                ) : null}
              </p>
              <p className="mt-0.5 text-muted-foreground">{account.email}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {account.emailVerified ? "Email verified" : "Email unverified"}
              </p>
            </div>
          );
        },
      },
      {
        id: "role",
        accessorFn: (row) => row.role || "user",
        header: "Role",
        sortFn: "text",
        cell: ({ row }) => (
          <Badge variant="outline" className="capitalize">
            {row.original.role || "user"}
          </Badge>
        ),
      },
      {
        id: "status",
        accessorFn: (row) => (row.banned ? "banned" : "active"),
        header: "Status",
        sortFn: "text",
        cell: ({ row }) => (
          <Badge variant={row.original.banned ? "destructive" : "success"}>
            {row.original.banned ? "Banned" : "Active"}
          </Badge>
        ),
      },
      {
        id: "createdAt",
        accessorFn: (row) => new Date(row.createdAt).getTime(),
        header: "Joined",
        sortFn: "basic",
        meta: { className: "whitespace-nowrap text-muted-foreground" },
        cell: ({ row }) => formatUtcDate(row.original.createdAt),
      },
      {
        id: "id",
        accessorKey: "id",
        header: "User ID",
        enableSorting: false,
        meta: { className: "max-w-40 truncate font-mono text-xs text-muted-foreground" },
        cell: ({ row }) => (
          <span title={row.original.id}>{row.original.id}</span>
        ),
      },
      {
        id: "actions",
        header: "Actions",
        enableSorting: false,
        meta: { align: "right" },
        cell: ({ row }) => {
          const account = row.original;
          return (
            <div className="flex justify-end gap-1">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                title="Inspect sessions, billing, bans & audit"
                aria-label={`Inspect ${account.email}`}
                onClick={(event) => {
                  actionTrigger.current = event.currentTarget;
                  setInspectedUser(account);
                }}
              >
                <Shield aria-hidden="true" />
              </Button>
              {account.permissions.update && <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                title="Edit user"
                aria-label={`Edit ${account.email}`}
                onClick={(event) => {
                  actionTrigger.current = event.currentTarget;
                  setAction({ type: "edit", user: account });
                }}
              >
                <Pencil aria-hidden="true" />
              </Button>}
              {account.permissions.delete && <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                disabled={account.id === access.id}
                title={
                  account.id === access.id
                    ? "You cannot delete your own account."
                    : "Delete user"
                }
                aria-label={`Delete ${account.email}`}
                onClick={(event) => {
                  actionTrigger.current = event.currentTarget;
                  setAction({ type: "delete", user: account });
                }}
              >
                <Trash2 aria-hidden="true" />
              </Button>}
            </div>
          );
        },
      },
    ],
    [access.id],
  );

  const restoreFocus = () =>
    actionTrigger.current?.isConnected ? actionTrigger.current : createButton.current;

  return (
    <div className="min-w-0">

      <header className="mb-7 flex flex-wrap items-end justify-between gap-4">
        <div>
              <h1 className="mt-1 text-3xl font-semibold tracking-[-0.04em] sm:text-3xl">
            Users
          </h1>
          <p className="mt-3 max-w-2xl text-base leading-7 text-muted-foreground">
            Manage user accounts, RBAC roles, bans, active sessions, and billing status.
          </p>
        </div>
        {access.create && <Button
          ref={createButton}
          type="button"
          data-icon="inline-start"
          onClick={(event) => {
            actionTrigger.current = event.currentTarget;
            setAction({ type: "create" });
          }}
        >
          <Plus aria-hidden="true" /> Create user
        </Button>}
      </header>

      <form
        className="mb-5 grid gap-2 sm:grid-cols-[10rem_minmax(0,1fr)_auto]"
        onSubmit={submitSearch}
      >
        <label className="sr-only" htmlFor="admin-user-search-field">
          Search field
        </label>
        <select
          id="admin-user-search-field"
          value={draftSearchField}
          onChange={(event) =>
            setDraftSearchField(event.target.value as AdminUserSearchField)
          }
          className="h-11 rounded-xl border border-input bg-background px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
        >
          <option value="email">Email</option>
          <option value="name">Name</option>
          <option value="id">User ID</option>
        </select>
        <label className="sr-only" htmlFor="admin-user-search">
          Search users
        </label>
        <Input
          id="admin-user-search"
          type="search"
          maxLength={128}
          value={draftSearch}
          onChange={(event) => setDraftSearch(event.target.value)}
          placeholder={
            draftSearchField === "email" ? "Search by email" : draftSearchField === "id" ? "Exact ID" : "Search by name"
          }
        />
        <Button type="submit" variant="outline" data-icon="inline-start">
          <Search aria-hidden="true" /> Search
        </Button>
      </form>

      <div className="mb-4 flex flex-wrap gap-2">
        <select className={selectClass} aria-label="Account role" value={role ?? ""}
          onChange={(event) => void navigate({ search: { page: 0, status, id, role: adminUserRoleSchema.safeParse(event.target.value).data } })}>
          <option value="">All roles</option>
          {adminUserRoleSchema.options.map((value) => <option key={value}>{value}</option>)}
        </select>
        <select className={selectClass} aria-label="Account status" value={status ?? ""}
          onChange={(event) => void navigate({ search: { page: 0, role, id, status: (event.target.value || undefined) as typeof status } })}>
          <option value="">All statuses</option>
          <option value="active">Active</option><option value="banned">Banned</option><option value="unverified">Unverified</option>
        </select>
        {(search || role || status) && <Button variant="ghost" size="sm" onClick={() => {
          setDraftSearch(""); setSearch(null); void navigate({ search: {} });
        }}>Clear filters</Button>}
      </div>

      {usersQuery.isLoading ? (
        <div className="grid gap-3">
          <Skeleton className="h-16 rounded-2xl" />
          <Skeleton className="h-80 rounded-2xl" />
        </div>
      ) : usersQuery.isError ? (
        <Card className="items-center p-8 text-center">
          <p className="font-medium">Users could not be loaded.</p>
          <p className="text-sm text-muted-foreground">{usersQuery.error.message}</p>
          <Button
            variant="outline"
            onClick={() => usersQuery.refetch()}
            data-icon="inline-start"
          >
            <RefreshCw aria-hidden="true" /> Retry
          </Button>
        </Card>
      ) : data ? (
        <Card className="gap-0 overflow-hidden py-0">
          <CardHeader className="flex-row items-center justify-between border-b p-5">
            <CardTitle className="text-base">
              {search ? `Results for “${search.value}”` : "All accounts"}
            </CardTitle>
            <span className="text-sm tabular-nums text-muted-foreground">
              {data.total.toLocaleString("en-US")} total
            </span>
          </CardHeader>
          <CardContent className="p-0">
            <AdminDataTable serverPaged
              data={data.users}
              columns={columns}
              getRowId={(row) => row.id}
              emptyTitle="No users found."
              emptyDescription={
                search
                  ? "Try a different search."
                  : "Accounts will appear after registration."
              }
              csvExport={access.export ? {
                filename: "admin-users.csv",
                headers: [
                  { label: "User ID", value: (row) => row.id },
                  { label: "Name", value: (row) => row.name ?? "" },
                  { label: "Email", value: (row) => row.email },
                  { label: "Verified", value: (row) => row.emailVerified },
                  { label: "Role", value: (row) => row.role || "user" },
                  { label: "Status", value: (row) => (row.banned ? "Banned" : "Active") },
                  { label: "Joined", value: (row) => formatUtcDate(row.createdAt) },
                ],
              } : undefined}
            />

            <div className="flex items-center justify-between border-t px-5 py-4">
              <p className="text-sm tabular-nums text-muted-foreground" aria-live="polite">
                Page {Math.min(data.page + 1, data.pageCount)} of {data.pageCount}
                {usersQuery.isFetching ? " · Updating" : ""}
              </p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label="Previous page"
                  disabled={!data.hasPreviousPage || usersQuery.isFetching}
                  onClick={() => setPage(Math.max(0, page - 1))}
                >
                  <ChevronLeft aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label="Next page"
                  disabled={!data.hasNextPage || usersQuery.isFetching}
                  onClick={() => setPage(page + 1)}
                >
                  <ChevronRight aria-hidden="true" />
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {action ? (
        <AdminUserDialog
          action={action}
          adminUserId={access.id}
          onSaved={saved}
          onClose={() => setAction(null)}
          restoreFocus={restoreFocus}
        />
      ) : null}

      {inspectedUser ? (
        <AdminUserInspectorDialog
          account={inspectedUser}
          adminUserId={access.id}
          onChanged={async () => {
            await queryClient.invalidateQueries({
              queryKey: adminUsersQueryKey(access.id),
            });
          }}
          onClose={() => setInspectedUser(null)}
          restoreFocus={restoreFocus}
        />
      ) : null}
    </div>
  );
}
