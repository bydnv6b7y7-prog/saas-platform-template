import {
  ADMIN_BAN_REASON_MAX_LENGTH,
  ADMIN_USER_PASSWORD_MAX_LENGTH,
  ADMIN_USER_PASSWORD_MIN_LENGTH,
} from "@northwind/auth/admin-user-contract";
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
import { Textarea } from "@northwind/ui/components/textarea";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { resetAnalyticsIdentity } from "@/lib/analytics";
import { Ban, KeyRound, LogOut, ShieldCheck, UserCheck } from "lucide-react";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";

import {
  type AdminUser,
  adminUsersQueryKey,
  banAdminUser,
  impersonateAdminUser,
  revokeAllAdminUserSessions,
  setAdminUserPassword,
  unbanAdminUser,
} from "@/lib/admin-users";
import { formatUtcDateTime } from "@/lib/format";
import { productHome } from "@/product";
import { useTRPC } from "@/utils/trpc";

const BAN_DURATION_OPTIONS = [
  { value: "", label: "Permanent (until manually unbanned)" },
  { value: String(60 * 60 * 24), label: "24 hours" },
  { value: String(60 * 60 * 24 * 7), label: "7 days" },
  { value: String(60 * 60 * 24 * 30), label: "30 days" },
] as const;

export function AdminUserInspectorDialog({
  account,
  adminUserId,
  onChanged,
  onClose,
  restoreFocus,
}: {
  account: AdminUser;
  adminUserId: string;
  onChanged: () => Promise<void>;
  onClose: () => void;
  restoreFocus: () => HTMLElement | null;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(true);
  const [tab, setTab] = useState<string>("overview");
  const [banReason, setBanReason] = useState("");
  const [banDuration, setBanDuration] = useState("");
  const [newPassword, setNewPassword] = useState("");

  const isSelf = account.id === adminUserId;
  const targetRoles = (account.role || "user").split(",");
  const targetIsPrivileged =
    targetRoles.some((role) => role !== "user");

  const detail = useQuery(
    trpc.adminUsers.detail.queryOptions({ userId: account.id }),
  );
  const sessions = useQuery({
    ...trpc.adminUsers.sessions.queryOptions({ userId: account.id }),
    enabled: tab === "sessions",
  });

  const refreshAll = async () => {
    await Promise.all([
      onChanged(),
      queryClient.invalidateQueries({
        queryKey: adminUsersQueryKey(adminUserId),
      }),
      queryClient.invalidateQueries(
        trpc.adminUsers.detail.queryFilter({ userId: account.id }),
      ),
      queryClient.invalidateQueries(trpc.adminUsers.sessions.queryFilter({ userId: account.id })),
      queryClient.invalidateQueries(trpc.auditLog.pathFilter()),
    ]);
  };

  const banMutation = useMutation({
    mutationFn: () =>
      banAdminUser({
        userId: account.id,
        banReason: banReason.trim() || undefined,
        banExpiresInSeconds: banDuration ? Number(banDuration) : undefined,
      }),
    onSuccess: async () => {
      setBanReason("");
      setBanDuration("");
      toast.success("User banned and active sessions revoked.");
      await refreshAll();
    },
    onError: (error) => toast.error(error.message),
  });

  const unbanMutation = useMutation({
    mutationFn: () => unbanAdminUser(account.id),
    onSuccess: async () => {
      toast.success("User unbanned.");
      await refreshAll();
    },
    onError: (error) => toast.error(error.message),
  });

  const passwordMutation = useMutation({
    mutationFn: () =>
      setAdminUserPassword({ userId: account.id, newPassword }),
    onSuccess: async () => {
      setNewPassword("");
      toast.success("Password updated.");
      await refreshAll();
    },
    onError: (error) => toast.error(error.message),
  });

  const revokeOneMutation = useMutation({
    ...trpc.adminUsers.revoke.mutationOptions({ retry: false }),
    onSuccess: async () => {
      toast.success("Session revoked.");
      await refreshAll();
    },
    onError: (error) => toast.error(error.message),
  });

  const revokeAllMutation = useMutation({
    mutationFn: () => revokeAllAdminUserSessions(account.id),
    onSuccess: async () => {
      toast.success("All sessions revoked.");
      await refreshAll();
    },
    onError: (error) => toast.error(error.message),
  });

  const impersonateMutation = useMutation({
    mutationFn: () => impersonateAdminUser(account.id),
    onSuccess: async () => {
      setOpen(false);
      resetAnalyticsIdentity();
      await queryClient.cancelQueries();
      queryClient.clear();
      window.location.replace(productHome.to);
    },
    onError: (error) => toast.error(error.message),
  });

  const permissions = detail.data?.permissions ?? account.permissions;
  const liveUser = detail.data?.user ?? {
    id: account.id,
    name: account.name,
    email: account.email,
    role: account.role || "user",
    emailVerified: account.emailVerified,
    banned: Boolean(account.banned),
    banExpires: account.banExpires
      ? new Date(account.banExpires).toISOString()
      : null,
  };

  const handleBanSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    banMutation.mutate();
  };

  const handlePasswordSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    passwordMutation.mutate();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => setOpen(nextOpen)}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent
        finalFocus={restoreFocus}
        className="max-w-2xl"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <DialogTitle className="truncate text-xl font-semibold tracking-tight">
              {liveUser.name || "Unnamed user"}
            </DialogTitle>
            <DialogDescription className="mt-1 break-all text-sm text-muted-foreground">
              {liveUser.email} · <span className="font-mono text-xs">{liveUser.id}</span>
            </DialogDescription>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Badge variant="outline" className="capitalize">
              {liveUser.role}
            </Badge>
            <Badge variant={liveUser.banned ? "destructive" : "success"}>
              {liveUser.banned ? "Banned" : "Active"}
            </Badge>
          </div>
        </div>

        <Tabs value={tab} onValueChange={(next) => setTab(String(next))} className="mt-5">
          <TabsList>
            <TabsTab value="overview">Overview</TabsTab>
            <TabsTab value="sessions">
              Sessions
              {detail.data ? ` (${detail.data.activeSessionCount})` : ""}
            </TabsTab>
            <TabsTab value="audit">
              Audit
              {detail.data ? ` (${detail.data.recentAudit.length})` : ""}
            </TabsTab>
          </TabsList>

          <TabsPanel value="overview" className="space-y-5">
            {detail.isPending ? (
              <Skeleton className="h-32 rounded-xl" />
            ) : detail.isError ? (
              <p role="alert" className="text-sm text-destructive">
                {detail.error.message}
              </p>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-border bg-muted/20 p-4">
                  <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    Billing &amp; Entitlement
                  </p>
                  <p className="mt-1.5 text-sm font-medium">
                    {detail.data.billing.hasAccess ? "Pro access" : "Free tier"}{" "}
                    <span className="font-normal text-muted-foreground">
                      ({detail.data.billing.accessSource})
                    </span>
                  </p>
                  {detail.data.billing.status ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Stripe · {detail.data.billing.status}
                      {detail.data.billing.billingInterval
                        ? ` · ${detail.data.billing.billingInterval}`
                        : ""}
                      {detail.data.billing.cancelAtPeriodEnd
                        ? " · cancels at period end"
                        : ""}
                    </p>
                  ) : null}
                  {detail.data.billing.periodEnd ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Period ends {formatUtcDateTime(detail.data.billing.periodEnd)}
                    </p>
                  ) : null}
                  {detail.data.billing.apple && <p className="mt-2 text-xs text-muted-foreground">
                    App Store · {detail.data.billing.apple.active ? "Active" : "Inactive"}
                    {detail.data.billing.apple.validUntil && ` through ${formatUtcDateTime(detail.data.billing.apple.validUntil)}`}
                    {detail.data.billing.apple.stale && " · Awaiting verification"}
                  </p>}
                  <p className="mt-2 text-xs text-muted-foreground">
                    Assistant today · {detail.data.usage.used} of {detail.data.usage.limit} requests (UTC)
                  </p>
                </div>

                <div className="rounded-xl border border-border bg-muted/20 p-4">
                  <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    Sign-in and credits
                  </p>
                  <p className="mt-1.5 text-sm font-medium">
                    Sign-in:{" "}
                    <span className="font-normal text-muted-foreground">
                      {detail.data.providers.length
                        ? detail.data.providers.join(", ")
                        : "None"}
                    </span>
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {detail.data.prepaid.live == null ? "Wallet disabled" : `${detail.data.prepaid.live ? "Live" : "Test"} · ${detail.data.prepaid.paidOrderCount} top-ups · ${detail.data.prepaid.settledRunCount} settled runs`}
                  </p>
                  {detail.data.prepaid.balances && <p className="mt-2 text-xs text-muted-foreground">
                    Atomic units · {detail.data.prepaid.balances.subscriptionAtomic} monthly · {detail.data.prepaid.balances.purchasedAtomic} purchased · {detail.data.prepaid.balances.heldAtomic} held
                  </p>}
                </div>
              </div>
            )}

            {permissions.ban && (<div className="rounded-xl border border-border p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold">Access status</h3>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {liveUser.banned
                      ? `Banned${liveUser.banExpires ? ` (expires ${formatUtcDateTime(liveUser.banExpires)})` : ""}`
                      : "Banning immediately blocks sign-in and revokes active sessions."}
                  </p>
                </div>
                {liveUser.banned ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={unbanMutation.isPending}
                    onClick={() => unbanMutation.mutate()}
                  >
                    <ShieldCheck aria-hidden="true" />
                    {unbanMutation.isPending ? "Unbanning…" : "Unban user"}
                  </Button>
                ) : null}
              </div>

              {!liveUser.banned ? (
                <form onSubmit={handleBanSubmit} className="mt-3 space-y-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="admin-ban-reason">Ban reason (optional)</Label>
                    <Textarea
                      id="admin-ban-reason"
                      rows={2}
                      maxLength={ADMIN_BAN_REASON_MAX_LENGTH}
                      value={banReason}
                      disabled={isSelf || banMutation.isPending}
                      onChange={(event) => setBanReason(event.target.value)}
                      placeholder="Policy violation, abuse, or support hold…"
                    />
                  </div>
                  <div className="flex flex-wrap items-end justify-between gap-3">
                    <div className="min-w-48 flex-1 space-y-1.5">
                      <Label htmlFor="admin-ban-duration">Duration</Label>
                      <select
                        id="admin-ban-duration"
                        value={banDuration}
                        disabled={isSelf || banMutation.isPending}
                        onChange={(event) => setBanDuration(event.target.value)}
                        className="h-10 w-full rounded-xl border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
                      >
                        {BAN_DURATION_OPTIONS.map((option) => (
                          <option key={option.label} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <Button
                      type="submit"
                      size="sm"
                      variant="destructive"
                      disabled={isSelf || banMutation.isPending}
                      title={isSelf ? "You cannot ban your own account." : undefined}
                    >
                      <Ban aria-hidden="true" />
                      {banMutation.isPending ? "Banning…" : "Ban user"}
                    </Button>
                  </div>
                </form>
              ) : null}
            </div>)}

            {permissions.set_password && (<div className="rounded-xl border border-border p-4">
              <h3 className="text-sm font-semibold">Reset password</h3>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Sets a new password for this account. Passwords are never recorded in audit logs.
              </p>
              <form
                onSubmit={handlePasswordSubmit}
                className="mt-3 flex flex-wrap items-end gap-2"
              >
                <div className="min-w-52 flex-1 space-y-1.5">
                  <Label htmlFor="admin-reset-password">New password</Label>
                  <Input
                    id="admin-reset-password"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={ADMIN_USER_PASSWORD_MIN_LENGTH}
                    maxLength={ADMIN_USER_PASSWORD_MAX_LENGTH}
                    value={newPassword}
                    disabled={passwordMutation.isPending}
                    onChange={(event) => setNewPassword(event.target.value)}
                    placeholder="8–128 characters"
                  />
                </div>
                <Button
                  type="submit"
                  size="sm"
                  variant="outline"
                  disabled={
                    passwordMutation.isPending ||
                    newPassword.length < ADMIN_USER_PASSWORD_MIN_LENGTH
                  }
                >
                  <KeyRound aria-hidden="true" />
                  {passwordMutation.isPending ? "Updating…" : "Set password"}
                </Button>
              </form>
            </div>)}

            {permissions.impersonate && (<div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border p-4">
              <div>
                <h3 className="text-sm font-semibold">Support impersonation</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {isSelf
                    ? "You are already signed in as this account."
                    : targetIsPrivileged
                      ? "Admin and operator accounts cannot be impersonated."
                      : "Start a 1-hour audited session as this user to troubleshoot issues."}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isSelf || targetIsPrivileged || impersonateMutation.isPending}
                onClick={() => impersonateMutation.mutate()}
              >
                <UserCheck aria-hidden="true" />
                {impersonateMutation.isPending ? "Switching…" : "Impersonate"}
              </Button>
            </div>)}
          </TabsPanel>

          <TabsPanel value="sessions" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-muted-foreground">
                Active sign-in sessions, newest first (up to 100).
              </p>
              {permissions.revoke_sessions && <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={
                  revokeAllMutation.isPending ||
                  !sessions.data?.length
                }
                onClick={() => revokeAllMutation.mutate()}
              >
                <LogOut aria-hidden="true" />
                {revokeAllMutation.isPending ? "Revoking…" : "Revoke all"}
              </Button>}
            </div>

            {sessions.isPending ? (
              <Skeleton className="h-32 rounded-xl" />
            ) : sessions.isError ? (
              <p role="alert" className="text-sm text-destructive">
                {sessions.error.message}
              </p>
            ) : sessions.data.length === 0 ? (
              <p className="rounded-xl border border-border p-6 text-center text-sm text-muted-foreground">
                No active sessions.
              </p>
            ) : (
              <ul className="divide-y divide-border rounded-xl border border-border">
                {sessions.data.map((item) => (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm"
                  >
                    <div className="min-w-0">
                      <p className="font-medium">
                        Session · {formatUtcDateTime(item.createdAt)}
                        {item.impersonated ? (
                          <Badge variant="warning" className="ml-2">
                            Impersonated
                          </Badge>
                        ) : null}
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Expires{" "}
                        {formatUtcDateTime(item.expiresAt)}
                      </p>
                    </div>
                    {permissions.revoke_session && <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={revokeOneMutation.isPending}
                      onClick={() => revokeOneMutation.mutate({ sessionId: item.id, userId: account.id })}
                    >
                      Revoke
                    </Button>}
                  </li>
                ))}
              </ul>
            )}
          </TabsPanel>

          <TabsPanel value="audit" className="space-y-3">
            {detail.isPending ? (
              <Skeleton className="h-32 rounded-xl" />
            ) : detail.isError ? (
              <p role="alert" className="text-sm text-destructive">
                {detail.error.message}
              </p>
            ) : detail.data.recentAudit.length === 0 ? (
              <p className="rounded-xl border border-border p-6 text-center text-sm text-muted-foreground">
                No recorded admin actions for this account yet.
              </p>
            ) : (
              <ol className="divide-y divide-border rounded-xl border border-border">
                {detail.data.recentAudit.map((entry) => (
                  <li key={entry.id} className="p-4 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Badge variant="outline">{entry.action}</Badge>
                      <span className="text-xs text-muted-foreground">
                        {formatUtcDateTime(entry.createdAt)}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Actor · {entry.actorId}
                    </p>
                    {entry.reason ? (
                      <p className="mt-1 text-xs text-foreground">
                        Reason: {entry.reason}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ol>
            )}
          </TabsPanel>
        </Tabs>

        <div className="mt-6 flex justify-end">
          <DialogClose render={<Button variant="outline" />}>Close</DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}
