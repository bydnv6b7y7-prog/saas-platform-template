import { z } from "zod";
import type { AppRouter } from "@northwind/product/router";
import type { inferRouterOutputs } from "@northwind/api";
import { ChartNoAxesCombined, CreditCard, Flag, History, Inbox, LayoutDashboard, ListChecks, ReceiptText, SlidersHorizontal, Users } from "lucide-react";
import { productAdminLinks } from "@/product";
import { authReturnTo } from "./email-verification";

export type AdminOutputs = inferRouterOutputs<AppRouter>;
export type AdminAccess = NonNullable<AdminOutputs["adminReports"]["access"]>;

export const feedbackSearch = z.object({
  id: z.uuid().optional(),
  status: z.enum(["new", "done", "all"]).optional(),
});

export function adminPages(access: AdminAccess) {
  return [
    { to: "/admin", label: "Overview", icon: LayoutDashboard, section: "Workspace", allowed: access.sales || access.growth },
    { to: "/admin/operations", label: "Operations", icon: ListChecks, section: "Workspace", allowed: access.feedback },
    { to: "/admin/feedback", label: "Feedback", icon: Inbox, section: "Workspace", allowed: access.feedback },
    { to: "/admin/users", label: "Users", icon: Users, section: "Workspace", allowed: access.users },
    { to: "/admin/revenue", label: "Revenue", icon: ChartNoAxesCombined, section: "Reports", allowed: access.sales },
    { to: "/admin/transactions", label: "Transactions", icon: ReceiptText, section: "Reports", allowed: access.transactions },
    { to: "/admin/subscriptions", label: "Subscriptions", icon: CreditCard, section: "Reports", allowed: access.sales },
    ...productAdminLinks.map((item) => ({ ...item, section: "Product", allowed: access.full })),
    { to: "/admin/features", label: "Feature flags", icon: Flag, section: "System", allowed: access.flags },
    { to: "/admin/config", label: "Settings", icon: SlidersHorizontal, section: "System", allowed: access.settings },
    { to: "/admin/audit", label: "Audit log", icon: History, section: "System", allowed: access.audit },
  ].filter((page) => page.allowed);
}

export function adminLanding(access: AdminAccess) {
  if (access.sales || access.growth) return "/admin";
  return access.editSettings ? "/admin/operations" : "/admin/feedback";
}

export function adminReturnTo(location: Parameters<typeof authReturnTo>[0]) {
  const url = new URL(authReturnTo(location), "https://return-to.invalid");
  const allowed = ["status", "id", "from", "to", "period", "page", "currency", "channel", "product", "day", "resource", "archived", "role", "flag"];
  for (const [key, value] of [...url.searchParams.entries()]) {
    if (!allowed.includes(key) || !/^[a-zA-Z0-9_.-]{1,128}$/.test(value)) url.searchParams.delete(key);
  }
  return url.pathname + url.search;
}
