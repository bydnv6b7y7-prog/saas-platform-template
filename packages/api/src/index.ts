import { adminAccess } from "@northwind/auth/admin";
import type { AdminPermissionRequest } from "@northwind/auth/admin-access-control";
import { initTRPC, TRPCError } from "@trpc/server";

import type { Context } from "./context";

// errorFormatter：线上不向客户端泄漏堆栈（此前错误响应带 stack，上线前修复）
export const t = initTRPC.context<Context>().create({
  errorFormatter({ shape }) {
    return {
      ...shape,
      data: {
        ...shape.data,
        stack: undefined,
      },
    };
  },
});

export type { BehaviorMetric, ProductAction } from "./posthog-aggregates";
export type { inferRouterOutputs } from "@trpc/server";

export const router = t.router;

export const publicProcedure = t.procedure;

const requireSession = t.middleware(({ ctx, next }) => {
  if (!ctx.session) {
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Authentication required",
      cause: "No session",
    });
  }
  return next({
    ctx: {
      ...ctx,
      session: ctx.session,
    },
  });
});

export const protectedProcedure = publicProcedure.use(requireSession);

const adminSession = protectedProcedure.use(({ ctx, next }) => {
  if (ctx.session.session?.impersonatedBy) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Exit impersonation to manage the application." });
  }
  return next({ ctx });
});

export const adminProcedure = adminSession.use(({ ctx, next }) => {
  if (!adminAccess.allows(ctx.session.user)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Administrator access required" });
  }
  return next({ ctx });
});

export function requireAdminPermission(permissions: AdminPermissionRequest) {
  return adminSession.use(({ ctx, next }) => {
    if (adminAccess.hasPermission(ctx.session.user, permissions)) {
      return next({ ctx });
    }
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Insufficient administrator permission",
    });
  });
}
