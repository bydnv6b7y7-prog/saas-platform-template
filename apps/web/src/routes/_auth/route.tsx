import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import { Fragment } from "react";

import { AppShell } from "@/components/app-shell";
import { authClient } from "@/lib/auth-client";
import { authReturnTo } from "@/lib/email-verification";

export const Route = createFileRoute("/_auth")({
  ssr: false,
  head: () => ({
    meta: [
      { name: "robots", content: "noindex, nofollow, noarchive" },
      { name: "googlebot", content: "noindex, nofollow, noarchive" },
    ],
  }),
  component: AuthLayout,
  beforeLoad: async ({ location }) => {
    const session = await authClient.getSession();
    if (!session.data) {
      throw redirect({
        to: "/login",
        search: { redirect: authReturnTo(location) },
      });
    }
    return { user: session.data.user };
  },
});

function AuthLayout() {
  const { user } = Route.useRouteContext();

  return (
    <AppShell
      user={{
        id: user.id,
        name: user.name ?? "Account",
        email: user.email,
      }}
    >
      <Fragment key={user.id}>
        <Outlet />
      </Fragment>
    </AppShell>
  );
}
