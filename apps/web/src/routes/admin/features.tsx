import { featureFlagKeySchema } from "@northwind/env/feature-flags";
import type { FeatureFlagSnapshot } from "@northwind/api/feature-flags";
import { Badge } from "@northwind/ui/components/badge";
import { Button } from "@northwind/ui/components/button";
import { Card, CardContent, CardHeader, CardTitle } from "@northwind/ui/components/card";
import { Input } from "@northwind/ui/components/input";
import { Skeleton } from "@northwind/ui/components/skeleton";
import { Switch } from "@northwind/ui/components/switch";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Archive,
  ArchiveRestore,
  History,
  Pencil,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import {
  AdminDataTable,
  type AdminColumnDef,
} from "@/components/admin/admin-data-table";
import {
  FeatureFlagDialog,
  type FeatureFlagDialogAction,
} from "@/components/admin/feature-flag-dialog";
import { FeatureFlagDrawer } from "@/components/admin/feature-flag-drawer";
import { formatUtcDateTime } from "@/lib/format";
import { useTRPC } from "@/utils/trpc";

const searchSchema = z.object({
  flag: featureFlagKeySchema.optional(),
  status: z.enum(["all", "enabled", "disabled"]).optional(),
  archived: z.boolean().optional(),
});

export const Route = createFileRoute("/admin/features")({
  validateSearch: searchSchema,
  component: AdminFeaturesPage,
});

function summarizeRules(flag: FeatureFlagSnapshot): string[] {
  const tags: string[] = [];
  if (!flag.updatedBy) tags.push("User targeting hidden");
  if (flag.rules.rolloutPercentage < 100) {
    tags.push(`${flag.rules.rolloutPercentage}% rollout`);
  }
  if (flag.rules.allowedPlans.length) {
    tags.push(`Plan: ${flag.rules.allowedPlans.join("/")}`);
  }
  if (flag.rules.allowedPlatforms.length) {
    tags.push(`Platform: ${flag.rules.allowedPlatforms.join("/")}`);
  }
  if (flag.rules.minAppVersion) {
    tags.push(`>= v${flag.rules.minAppVersion}`);
  }
  if (flag.rules.allowUserIds.length) {
    tags.push(`+${flag.rules.allowUserIds.length} allow`);
  }
  if (flag.rules.denyUserIds.length) {
    tags.push(`-${flag.rules.denyUserIds.length} deny`);
  }
  return tags.length ? tags : ["All eligible users"];
}

function AdminFeaturesPage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const navigate = useNavigate({ from: Route.fullPath });
  const { access } = Route.useRouteContext();
  const { flag: exactKey, status = "all", archived = false } = Route.useSearch();
  const [term, setTerm] = useState("");
  const q = exactKey ?? term;

  const createButton = useRef<HTMLButtonElement>(null);
  const actionTrigger = useRef<HTMLElement | null>(null);
  const [draftSearch, setDraftSearch] = useState(q);
  useEffect(() => { setDraftSearch(q); }, [q]);
  const [dialogAction, setDialogAction] = useState<FeatureFlagDialogAction | null>(null);
  const [inspectedFlag, setInspectedFlag] = useState<FeatureFlagSnapshot | null>(null);

  const queryInput = {
    includeArchived: archived,
    ...(exactKey ? { search: exactKey } : {}),
    ...(status === "enabled" ? { enabled: true } : status === "disabled" ? { enabled: false } : {}),
  };

  const flagsQuery = useQuery(trpc.featureFlags.list.queryOptions(queryInput));

  const visible = (flagsQuery.data ?? []).filter((row) => exactKey ? row.key === exactKey
    : [row.key, row.name, row.description].some((value) => value.toLowerCase().includes(q.toLowerCase())));
  const invalidateFlags = async () => {
    await queryClient.invalidateQueries(trpc.featureFlags.list.pathFilter());
  };

  const toggleMutation = useMutation(
    trpc.featureFlags.toggle.mutationOptions({
      onSuccess: async (updated) => {
        toast.success(`${updated.key} ${updated.enabled ? "enabled" : "disabled"}.`);
        await invalidateFlags();
      },
      onError: (error) => toast.error(error.message),
    }),
  );

  const archiveMutation = useMutation(
    trpc.featureFlags.archive.mutationOptions({
      onSuccess: async (updated) => {
        toast.success(`${updated.key} ${updated.archived ? "archived" : "restored"}.`);
        await invalidateFlags();
      },
      onError: (error) => toast.error(error.message),
    }),
  );

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setTerm(draftSearch.trim());
    void navigate({
      search: {
        status,
        archived: archived || undefined,
        flag: undefined,
      },
    });
  };

  const columns = useMemo<AdminColumnDef<FeatureFlagSnapshot>[]>(
    () => [
      {
        id: "feature",
        accessorFn: (row) => `${row.key} ${row.name}`,
        header: "Feature",
        sortFn: "text",
        cell: ({ row }) => {
          const flag = row.original;
          return (
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs font-semibold text-foreground">
                  {flag.key}
                </span>
                <Badge variant="outline">{flag.valueType}</Badge>
                {flag.archived ? <Badge variant="warning">Archived</Badge> : null}
              </div>
              <p className="mt-1 font-medium text-foreground">{flag.name}</p>
              {flag.description ? (
                <p className="mt-0.5 text-xs text-muted-foreground">{flag.description}</p>
              ) : null}
            </div>
          );
        },
      },
      {
        id: "enabled",
        accessorFn: (row) => (row.enabled ? 1 : 0),
        header: "Kill-switch",
        sortFn: "basic",
        cell: ({ row }) => {
          const flag = row.original;
          return (
            <div className="flex items-center gap-2">
              {access.editFlags && <Switch
                aria-label={`Toggle ${flag.key}`}
                checked={flag.enabled}
                disabled={flag.archived || toggleMutation.isPending}
                onCheckedChange={(checked) =>
                  toggleMutation.mutate({
                    key: flag.key,
                    expectedRevision: flag.revision,
                    enabled: checked,
                  })
                }
              />}
              <span className="text-xs text-muted-foreground">
                {flag.enabled ? "On" : "Off"}
              </span>
            </div>
          );
        },
      },
      {
        id: "targeting",
        header: "Targeting",
        enableSorting: false,
        cell: ({ row }) => (
          <div className="flex max-w-64 flex-wrap gap-1">
            {summarizeRules(row.original).map((tag) => (
              <Badge key={tag} variant="secondary">
                {tag}
              </Badge>
            ))}
          </div>
        ),
      },
      {
        id: "updatedAt",
        accessorFn: (row) => new Date(row.updatedAt).getTime(),
        header: "Updated",
        sortFn: "basic",
        meta: { className: "whitespace-nowrap text-xs text-muted-foreground" },
        cell: ({ row }) => (
          <div>
            <p>Rev {row.original.revision}</p>
            <p className="mt-0.5">{formatUtcDateTime(row.original.updatedAt)}</p>
          </div>
        ),
      },
      {
        id: "actions",
        header: "Actions",
        enableSorting: false,
        meta: { align: "right" },
        cell: ({ row }) => {
          const flag = row.original;
          return (
            <div className="flex justify-end gap-1">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                title={access.editFlags ? "History, rollback & simulator" : "History"}
                aria-label={`History for ${flag.key}`}
                onClick={(event) => {
                  actionTrigger.current = event.currentTarget;
                  setInspectedFlag(flag);
                }}
              >
                <History aria-hidden="true" />
              </Button>
              {access.editFlags && <>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                title="Edit flag"
                aria-label={`Edit ${flag.key}`}
                onClick={(event) => {
                  actionTrigger.current = event.currentTarget;
                  setDialogAction({ type: "edit", flag });
                }}
              >
                <Pencil aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                title={flag.archived ? "Restore flag" : "Archive flag"}
                aria-label={flag.archived ? `Restore ${flag.key}` : `Archive ${flag.key}`}
                disabled={archiveMutation.isPending}
                onClick={() =>
                  archiveMutation.mutate({
                    key: flag.key,
                    expectedRevision: flag.revision,
                    archived: !flag.archived,
                  })
                }
              >
                {flag.archived ? (
                  <ArchiveRestore aria-hidden="true" />
                ) : (
                  <Archive aria-hidden="true" />
                )}
              </Button>
              </>}
            </div>
          );
        },
      },
    ],
    [access.editFlags, archiveMutation, toggleMutation],
  );

  const restoreFocus = () =>
    actionTrigger.current?.isConnected ? actionTrigger.current : createButton.current;

  return (
    <div className="min-w-0">

      <header className="mb-7 flex flex-wrap items-end justify-between gap-4">
        <div>
              <h1 className="mt-1 text-3xl font-semibold tracking-[-0.04em] sm:text-3xl">
            Features
          </h1>
          <p className="mt-3 max-w-2xl text-base leading-7 text-muted-foreground">
            Control feature kill-switches, percentage rollouts, and plan/platform targeting backed by PostgreSQL and OpenFeature.
          </p>
        </div>
        {access.editFlags && <Button
          ref={createButton}
          type="button"
          data-icon="inline-start"
          onClick={(event) => {
            actionTrigger.current = event.currentTarget;
            setDialogAction({ type: "create" });
          }}
        >
          <Plus aria-hidden="true" /> Create flag
        </Button>}
      </header>

      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="Filter by status" className="flex flex-wrap gap-2">
          {(["all", "enabled", "disabled"] as const).map((option) => (
            <Button
              key={option}
              type="button"
              size="sm"
              variant={status === option ? "default" : "outline"}
              aria-pressed={status === option}
              onClick={() => {
                void navigate({
                  search: {
                    flag: exactKey,
                    status: option,
                    archived: archived || undefined,
                  },
                });
              }}
            >
              {option === "all" ? "All" : option === "enabled" ? "Enabled" : "Disabled"}
            </Button>
          ))}
          <Button
            type="button"
            size="sm"
            variant={archived ? "secondary" : "outline"}
            aria-pressed={archived}
            onClick={() => {
              void navigate({
                search: {
                  flag: exactKey,
                  status,
                  archived: !archived || undefined,
                },
              });
            }}
          >
            {archived ? "Showing archived" : "Include archived"}
          </Button>
        </div>

        <form onSubmit={submitSearch} className="flex w-full gap-2 sm:w-auto">
          <label className="sr-only" htmlFor="admin-features-search">
            Search feature flags
          </label>
          <Input
            id="admin-features-search"
            type="search"
            maxLength={128}
            value={draftSearch}
            onChange={(event) => setDraftSearch(event.target.value)}
            placeholder="Search key or name…"
            className="sm:w-64"
          />
          <Button type="submit" variant="outline" data-icon="inline-start">
            <Search aria-hidden="true" /> Search
          </Button>
        </form>
      </div>

      {flagsQuery.isLoading ? (
        <Skeleton className="h-80 rounded-2xl" />
      ) : flagsQuery.isError ? (
        <Card className="items-center p-8 text-center">
          <p className="font-medium">Feature flags could not be loaded.</p>
          <p className="text-sm text-muted-foreground">{flagsQuery.error.message}</p>
          <Button
            variant="outline"
            onClick={() => { void flagsQuery.refetch(); }}
            data-icon="inline-start"
          >
            <RefreshCw aria-hidden="true" /> Retry
          </Button>
        </Card>
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <CardHeader className="flex-row items-center justify-between border-b p-5">
            <CardTitle className="text-base">
              {q ? `Flags matching “${q}”` : "Feature flags"}
            </CardTitle>
            <span className="text-sm tabular-nums text-muted-foreground">
              {visible.length.toLocaleString("en-US")} flags
            </span>
          </CardHeader>
          <CardContent className="p-0">
            <AdminDataTable
              data={visible}
              columns={columns}
              getRowId={(row) => row.key}
              emptyTitle="No feature flags yet."
              emptyDescription="No flags match these filters."
              csvExport={access.export ? {
                filename: "admin-feature-flags.csv",
                headers: [
                  { label: "Key", value: (row) => row.key },
                  { label: "Name", value: (row) => row.name },
                  { label: "Type", value: (row) => row.valueType },
                  { label: "Enabled", value: (row) => row.enabled },
                  { label: "Rollout %", value: (row) => row.rules.rolloutPercentage },
                  { label: "Archived", value: (row) => row.archived },
                  { label: "Revision", value: (row) => row.revision },
                  { label: "Updated", value: (row) => row.updatedAt },
                ],
              } : undefined}
            />
          </CardContent>
        </Card>
      )}

      {access.editFlags && dialogAction ? (
        <FeatureFlagDialog
          action={dialogAction}
          onSaved={async (message) => {
            toast.success(message);
            await invalidateFlags();
          }}
          onClose={() => setDialogAction(null)}
          restoreFocus={restoreFocus}
        />
      ) : null}

      {inspectedFlag ? (
        <FeatureFlagDrawer
          readOnly={!access.editFlags}
          flag={
            flagsQuery.data?.find((item) => item.key === inspectedFlag.key) ??
            inspectedFlag
          }
          onMutated={invalidateFlags}
          onClose={() => setInspectedFlag(null)}
          restoreFocus={restoreFocus}
        />
      ) : null}
    </div>
  );
}
