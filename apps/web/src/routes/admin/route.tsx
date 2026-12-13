import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTRPC } from "@/utils/trpc";
import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";

import { AppShell } from "@/components/app-shell";
import { AdminFrame } from "@/components/admin/admin-nav";
import { adminLanding, adminPages, adminReturnTo } from "@/lib/admin-pages";
import { authClient } from "@/lib/auth-client";
import { productHome } from "@/product";

export const Route = createFileRoute("/admin")({
  ssr: false,
  head: () => ({
    meta: [
      { name: "robots", content: "noindex, nofollow, noarchive" },
      { name: "googlebot", content: "noindex, nofollow, noarchive" },
    ],
  }),
  beforeLoad: async ({ context, location }) => {
    const options = context.trpc.adminReports.access.queryOptions();
    const previous = context.queryClient.getQueryData(options.queryKey);
    // This live permission check also authenticates the request. A second session
    // request on every route transition can exhaust the auth provider's rate limit.
    const access = await context.queryClient.fetchQuery({ ...options, retry: false, staleTime: 0 })
      .catch((error: unknown) => {
        if ((error as { data?: { code?: string } })?.data?.code === "UNAUTHORIZED") {
          context.queryClient.clear();
          throw redirect({ to: "/login", search: { redirect: adminReturnTo(location) } });
        }
        throw error;
      });
    if (previous && JSON.stringify(previous) !== JSON.stringify(access)) {
      await context.queryClient.cancelQueries();
      context.queryClient.clear();
      context.queryClient.setQueryData(options.queryKey, access);
    }
    if (!access) {
      throw redirect({ to: productHome.to });
    }
    const path = location.pathname.replace(/\/$/, "");
    const home = adminLanding(access);
    if (path === "/admin" && home !== "/admin") throw redirect({ to: home });
    const allowed = adminPages(access).some((page) => page.to === path);
    return { access, allowed };
  },
  component: AdminLayout,
});

function AdminLayout() {
  const { access, allowed } = Route.useRouteContext();
  const client = useQueryClient();
  const session = authClient.useSession();
  const trpc = useTRPC();
  const current = useQuery(trpc.adminReports.access.queryOptions(undefined, {
    retry: false, staleTime: 0, refetchOnWindowFocus: "always", refetchOnMount: false,
  }));
  const changed = (!session.isPending && !session.error &&
    (session.data?.user.id !== access.id || !!session.data?.session.impersonatedBy)) ||
    (current.isSuccess && JSON.stringify(current.data) !== JSON.stringify(access)) ||
    (current.isError && current.error.data?.code === "UNAUTHORIZED");
  useEffect(() => {
    if (!changed) return;
    void client.cancelQueries().finally(() => {
      client.clear();
      // A full navigation also drops any open portal, memoized HTML and form drafts.
      window.location.reload();
    });
  }, [changed, client]);
  if (changed || session.isPending || current.isPending) return <p role="status">Checking access…</p>;
  if (session.error || !session.data || current.isError) {
    return <p role="alert">Access could not be verified. <a className="underline" href="/admin">Retry</a></p>;
  }
  const { user } = session.data;
  return (
    <AppShell admin user={user}>
      <AdminFrame key={user.id} access={access} user={user}>
        {allowed ? <Outlet /> : (
          <section className="mx-auto max-w-md py-20 text-center">
            <h1 className="text-2xl font-semibold">Access unavailable</h1>
            <p className="mt-2 text-sm text-muted-foreground">This page requires additional permissions.</p>
            <a href={adminLanding(access)} className="mt-5 inline-block underline">Return to your workspace</a>
          </section>
        )}
      </AdminFrame>
    </AppShell>
  );
}
