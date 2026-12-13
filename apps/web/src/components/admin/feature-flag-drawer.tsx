import type { FeatureFlagSnapshot } from "@northwind/api/feature-flags";
import type { FeatureFlagPlan, FeatureFlagPlatform } from "@northwind/env/feature-flags";
import { Badge } from "@northwind/ui/components/badge";
import { Button } from "@northwind/ui/components/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@northwind/ui/components/dialog";
import { Input } from "@northwind/ui/components/input";
import { Label } from "@northwind/ui/components/label";
import { Skeleton } from "@northwind/ui/components/skeleton";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@northwind/ui/components/tabs";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Play, RotateCcw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { formatUtcDateTime } from "@/lib/format";
import { FeatureFlagChanges } from "./feature-flag-changes";
import { useTRPC } from "@/utils/trpc";

export function FeatureFlagDrawer({
  flag,
  readOnly,
  onMutated,
  onClose,
  restoreFocus,
}: {
  readOnly: boolean;
  flag: FeatureFlagSnapshot;
  onMutated: () => Promise<void>;
  onClose: () => void;
  restoreFocus: () => HTMLElement | null;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(true);
  const [tab, setTab] = useState("history");
  const [simUserId, setSimUserId] = useState("");
  const [simPlan, setSimPlan] = useState<FeatureFlagPlan>("free");
  const [simPlatform, setSimPlatform] = useState<FeatureFlagPlatform>("web");
  const [simAppVersion, setSimAppVersion] = useState("");
  const history = useQuery(trpc.featureFlags.history.queryOptions({ key: flag.key }));
  const preview = useMutation(trpc.featureFlags.preview.mutationOptions({ retry: false, gcTime: 0 }));
  const context = {
    key: flag.key,
    ...(simUserId.trim() ? { userId: simUserId.trim() } : {}),
    plan: simPlan,
    platform: simPlatform,
    ...(simAppVersion.trim() ? { appVersion: simAppVersion.trim() } : {}),
  };
  const sameContext = JSON.stringify(context) === JSON.stringify(preview.variables);

  const rollback = useMutation(
    trpc.featureFlags.rollback.mutationOptions({
      onSuccess: async (updated) => {
        toast.success(`Restored settings as revision ${updated.revision}.`);
        await Promise.all([
          onMutated(),
          queryClient.invalidateQueries(
            trpc.featureFlags.history.queryFilter({ key: flag.key }),
          ),
        ]);
      },
      onError: (error) => toast.error(error.message),
    }),
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => setOpen(nextOpen)}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent finalFocus={restoreFocus} className="max-w-2xl">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <DialogTitle className="font-mono text-lg font-semibold">
              {flag.key}
            </DialogTitle>
            <DialogDescription className="mt-1 text-sm text-muted-foreground">
              {flag.name} · Revision {flag.revision}
            </DialogDescription>
          </div>
          <Badge variant={flag.enabled ? "success" : "secondary"}>
            {flag.enabled ? "Enabled" : "Disabled"}
          </Badge>
        </div>

        <Tabs value={tab} onValueChange={(next) => setTab(String(next))} className="mt-5">
          <TabsList>
            <TabsTab value="history">{readOnly ? "History" : "History & rollback"}</TabsTab>
            {!readOnly && <TabsTab value="simulator">Evaluation Simulator</TabsTab>}
          </TabsList>

          <TabsPanel value="history" className="space-y-3">
            {!readOnly && flag.archived && <p className="text-sm text-muted-foreground">Restore the flag to enable rollback.</p>}
            {history.isPending ? (
              <Skeleton className="h-40 rounded-xl" />
            ) : history.isError ? (
              <p role="alert" className="text-sm text-destructive">
                {history.error.message}
              </p>
            ) : history.data.length === 0 ? (
              <p className="text-sm text-muted-foreground">No history yet.</p>
            ) : (
              <ol className="divide-y divide-border rounded-xl border border-border">
                {history.data.map((entry) => (
                  <li key={entry.revision} className="p-4 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">Revision {entry.revision}</span>
                        <Badge variant="outline">{entry.action}</Badge>
                        <span className="text-xs text-muted-foreground">
                          {formatUtcDateTime(entry.createdAt)}
                        </span>
                      </div>
                      {entry.revision !== flag.revision ? !readOnly && !flag.archived && (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={rollback.isPending}
                          onClick={() =>
                            rollback.mutate({
                              key: flag.key,
                              expectedRevision: flag.revision,
                              targetRevision: entry.revision,
                              reason: `Rollback to revision ${entry.revision}`,
                            })
                          }
                        >
                          <RotateCcw aria-hidden="true" /> Roll back
                        </Button>
                      ) : (
                        <Badge variant="success">Current</Badge>
                      )}
                    </div>
                    {!readOnly && <>
                    <p className="mt-1 break-all text-xs text-muted-foreground">
                      Actor: {entry.actorId}
                    </p>
                    {entry.reason ? (
                      <p className="mt-1 text-xs">Note: {entry.reason}</p>
                    ) : null}
                    <details className="mt-2">
                      <summary className="cursor-pointer text-xs font-medium">Review changes</summary>
                      <FeatureFlagChanges before={entry.before} after={entry.after} />
                    </details>
                    </>}
                  </li>
                ))}
              </ol>
            )}
          </TabsPanel>

          {!readOnly && <TabsPanel value="simulator">
            <form className="space-y-4" onSubmit={(event) => {
              event.preventDefault();
              if (!preview.isPending) preview.mutate(context);
            }}>
            <p className="text-sm text-muted-foreground">
              Preview the server result for this context. Saving a flag has an effect only where the product checks its key.
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="sim-user">User ID (optional)</Label>
                <Input
                  id="sim-user"
                  value={simUserId}
                  onChange={(event) => setSimUserId(event.target.value)}
                  placeholder="user_123"
                  className="font-mono text-sm"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="sim-version">App version (optional)</Label>
                <Input
                  id="sim-version"
                  value={simAppVersion}
                  onChange={(event) => setSimAppVersion(event.target.value)}
                  placeholder="1.2.0"
                  className="font-mono text-sm"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="sim-plan">Plan</Label>
                <select
                  id="sim-plan"
                  value={simPlan}
                  onChange={(event) => setSimPlan(event.target.value as FeatureFlagPlan)}
                  className="h-11 w-full rounded-xl border border-input bg-background px-3 text-sm"
                >
                  <option value="free">Free</option>
                  <option value="pro">Pro</option>
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="sim-platform">Platform</Label>
                <select
                  id="sim-platform"
                  value={simPlatform}
                  onChange={(event) =>
                    setSimPlatform(event.target.value as FeatureFlagPlatform)
                  }
                  className="h-11 w-full rounded-xl border border-input bg-background px-3 text-sm"
                >
                  <option value="web">Web</option>
                  <option value="ios">iOS</option>
                  <option value="api">API</option>
                </select>
              </div>
            </div>

            <Button type="submit" disabled={preview.isPending}>
              <Play aria-hidden="true" />
              {preview.isPending ? "Evaluating…" : "Run evaluation"}
            </Button>

            {sameContext && preview.isError ? (
              <p role="alert" className="rounded-xl bg-destructive/10 p-3 text-sm text-destructive">
                {preview.error.message}
              </p>
            ) : sameContext && preview.data?.revision === flag.revision ? (
              <div className="rounded-xl border border-border bg-muted/20 p-4 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={preview.data.matched ? "success" : "secondary"}>
                    Variant: {preview.data.variant}
                  </Badge>
                  <Badge variant="outline">Reason: {preview.data.reason}</Badge>
                </div>
                <pre className="mt-3 overflow-auto rounded-lg bg-background p-3 font-mono text-xs">
                  {JSON.stringify(preview.data.value, null, 2)}
                </pre>
              </div>
            ) : null}
            </form>
          </TabsPanel>}
        </Tabs>

        <div className="mt-6 flex justify-end">
          <DialogClose render={<Button variant="outline" />}>Close</DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}
