import type { AdminWrite } from "./admin-transaction";
export { lockAdminPair } from "./admin-transaction";
import { env } from "@northwind/env/server";
import { APIError, createAuthMiddleware, getAuthoritativeSessionFromCtx } from "better-auth/api";
import { admin } from "better-auth/plugins/admin";

import { adminAccessControl, adminRoles, roleHasAdminPermission, type AdminPermissionRequest } from "./admin-access-control";
import { adminBanUserSchema, adminCreateUserSchema, adminUpdateUserSchema, deletionReceipt } from "./admin-user-contract";

type AdminPrincipal = { id: string; role?: string | null };

const actions = {
  "/admin/create-user": ["create", { user: ["create"] }],
  "/admin/update-user": ["update", { user: ["update"] }],
  "/admin/set-role": ["set_role", { user: ["set-role"] }],
  "/admin/ban-user": ["ban", { user: ["ban"] }],
  "/admin/unban-user": ["unban", { user: ["ban"] }],
  "/admin/revoke-user-session": ["revoke_session", { session: ["revoke"] }],
  "/admin/revoke-user-sessions": ["revoke_sessions", { session: ["revoke"] }],
  "/admin/impersonate-user": ["impersonate", { user: ["impersonate"] }],
  "/admin/stop-impersonating": ["stop_impersonating", {}],
  "/admin/set-user-password": ["set_password", { user: ["set-password"] }],
  "/admin/remove-user": ["delete", { user: ["delete"] }],
} as const satisfies Record<string, readonly [string, AdminPermissionRequest]>;

type Action = (typeof actions)[keyof typeof actions][0];

export type AdminUserAuditEntry = {
  actorId: string;
  resourceType: "user";
  resourceId: string;
  action: Action;
  reason?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
};

function snapshot(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  return {
    role: typeof row.role === "string" ? row.role : "user",
    emailVerified: row.emailVerified === true,
    banned: row.banned === true,
    banExpires: row.banExpires instanceof Date ? row.banExpires.toISOString() : null,
  };
}

function invalid(message: string, code = "INVALID_ADMIN_USER_INPUT"): never {
  throw new APIError("BAD_REQUEST", { message, code });
}

function forbidden(): never {
  throw new APIError("FORBIDDEN", { message: "This action is unavailable for this account." });
}

function adminActionSucceeded(action: Action, result: unknown) {
  if (!result || typeof result !== "object" || result instanceof Error) return false;
  const value = result as { user?: { id?: string }; id?: string; session?: unknown; success?: boolean; status?: boolean };
  switch (action) {
    case "delete":
    case "revoke_sessions":
    case "revoke_session": return value.success === true;
    case "set_password": return value.status === true;
    case "update": return Boolean(value.id);
    case "impersonate":
    case "stop_impersonating": return Boolean(value.session && value.user?.id);
    default: return Boolean(value.user?.id);
  }
}

export function createAdminAccess(
  value: string | null | undefined,
  options: {
    /** This callback owns both the local deletion and the audit insert in one transaction. */
    onDeleteUser?: (userId: string, audit: AdminUserAuditEntry, sessionId: string) => Promise<{
      stripeCancelled: string[]; stripeCancelFailures: string[];
    }>;
    onLock?: AdminWrite["lock"];
    onAudit?: (entry: AdminUserAuditEntry) => Promise<unknown>;
  } = {},
) {
  const bootstrap = new Set((value ?? "").split(",").map((id) => id.trim()).filter(Boolean));
  const allows = (user: AdminPrincipal) =>
    bootstrap.has(user.id) || (user.role ?? "").split(",").includes("admin");
  const hasPermission = (user: AdminPrincipal, permissions: AdminPermissionRequest) =>
    bootstrap.has(user.id) || roleHasAdminPermission(user.role, permissions);
  const canAccessPanel = (user: AdminPrincipal) => hasPermission(user, { user: ["list"] });
  const capabilities = (actor: AdminPrincipal) => ({
    full: allows(actor),
    users: canAccessPanel(actor),
    create: hasPermission(actor, { user: ["create"] }),
    flags: hasPermission(actor, { featureFlag: ["read"] }),
    editFlags: hasPermission(actor, { featureFlag: ["write"] }),
    settings: hasPermission(actor, { runtimeSettings: ["read"] }),
    editSettings: hasPermission(actor, { runtimeSettings: ["write"] }),
    feedback: hasPermission(actor, { feedback: ["read"] }),
    handleFeedback: hasPermission(actor, { feedback: ["write"] }),
    audit: hasPermission(actor, { auditLog: ["read"] }),
    growth: hasPermission(actor, { reports: ["growth"] }),
    sales: hasPermission(actor, { reports: ["sales"] }),
    transactions: hasPermission(actor, { reports: ["transactions"] }),
    export: hasPermission(actor, { reports: ["export"] }),
  });
  const targetPermissions = (actor: AdminPrincipal, target: AdminPrincipal) => {
    const other = actor.id !== target.id && !bootstrap.has(target.id);
    const ordinary = (target.role || "user") === "user";
    const manageable = other && (ordinary || allows(actor));
    return {
      update: manageable && hasPermission(actor, { user: ["update"] }),
      set_role: manageable && hasPermission(actor, { user: ["set-role"] }),
      delete: manageable && hasPermission(actor, { user: ["delete"] }),
      ban: manageable && hasPermission(actor, { user: ["ban"] }),
      unban: manageable && hasPermission(actor, { user: ["ban"] }),
      revoke_session: manageable && hasPermission(actor, { session: ["revoke"] }),
      revoke_sessions: manageable && hasPermission(actor, { session: ["revoke"] }),
      set_password: other && ordinary && hasPermission(actor, { user: ["set-password"] }),
      impersonate: other && ordinary && hasPermission(actor, { user: ["impersonate"] }),
    };
  };

  return {
    allows, hasPermission, canAccessPanel, capabilities, targetPermissions,
    betterAuthPlugin() {
      const plugin = admin({
        ac: adminAccessControl,
        roles: adminRoles,
        adminRoles: ["admin", "operator"],
        adminUserIds: [...bootstrap],
        impersonationSessionDuration: 60 * 60,
      });
      // Dispatch creates isolated request headers for direct API calls without a Request.
      const pending = new WeakMap<object, AdminUserAuditEntry>();
      return {
        ...plugin,
        hooks: {
          ...plugin.hooks,
          before: [{
            matcher: ({ path }: { path?: string }) => Boolean(path && !["/get-session", "/sign-out"].includes(path)),
            handler: createAuthMiddleware(async (ctx) => {
              // New Better Auth endpoints must not implicitly expose the target's
              // other sessions, linked accounts or credentials during impersonation.
              if (!ctx.path.startsWith("/admin/")) {
                if (!ctx.headers?.has("cookie")) return;
                const active = await getAuthoritativeSessionFromCtx(ctx);
                if ((active?.session as { impersonatedBy?: string } | undefined)?.impersonatedBy) return forbidden();
                return;
              }
              const session = await getAuthoritativeSessionFromCtx(ctx);
              if (!session) throw new APIError("UNAUTHORIZED", { message: "Sign in to manage users." });
              const actor = session.user;
              const key = ctx.request ?? ctx.headers ?? ctx.context;
              const impersonator = (session.session as { impersonatedBy?: string }).impersonatedBy;
              if (ctx.path === "/admin/stop-impersonating") {
                if (!impersonator) return forbidden();
                pending.set(key, { actorId: impersonator, action: "stop_impersonating", resourceType: "user", resourceId: actor.id });
                return;
              }
              if (impersonator) return forbidden();
              // The plugin's session response includes bearer tokens. Only expose the projected tRPC list.
              if (ctx.path === "/admin/list-user-sessions") return forbidden();
              if (["/admin/list-users", "/admin/get-user"].includes(ctx.path) && !allows(actor)) return forbidden();
              const operation = actions[ctx.path as keyof typeof actions];
              if (!operation || operation[0] === "stop_impersonating") return;
              const [action, permission] = operation;
              if (!hasPermission(actor, permission)) return forbidden();
              const body = ctx.body;
              if (action === "create") {
                await options.onLock?.(actor, null, session.session.id);
                const parsed = adminCreateUserSchema.safeParse({
                  ...body?.data, name: body?.name, email: body?.email, password: body?.password,
                  role: body?.role ?? body?.data?.role ?? "user", emailVerified: body?.data?.emailVerified ?? false,
                });
                if (!parsed.success) return invalid(parsed.error.issues[0]!.message);
                const { emailVerified, ...fields } = parsed.data;
                pending.set(key, { actorId: actor.id, resourceType: "user", resourceId: "", action });
                return { context: { body: { ...fields, data: { emailVerified } } } };
              }
              const adapter = ctx.context.internalAdapter;
              const target = action === "revoke_session"
                ? typeof body?.sessionToken === "string" && body.sessionToken
                  ? (await adapter.findSession(body.sessionToken))?.user : null
                : typeof body?.userId === "string" && body.userId.trim()
                  ? await adapter.findUserById(body.userId) : invalid("Choose a user.");
              if (!target) throw new APIError("NOT_FOUND", { message: "User or session not found." });
              if (action !== "delete") await options.onLock?.(actor, target, session.session.id);
              const entry: AdminUserAuditEntry = {
                actorId: actor.id, resourceType: "user", resourceId: target.id, action, before: snapshot(target),
              };
              const self = target.id === actor.id;
              if (action === "update" || action === "set_role") {
                const parsed = adminUpdateUserSchema.safeParse(action === "update" ? body.data : { role: body.role });
                if (!parsed.success) return invalid(parsed.error.issues[0]!.message);
                const changes = parsed.data;
                if (self && changes.role) return invalid("You cannot change your own role.", "CANNOT_REMOVE_OWN_ADMIN_ROLE");
                if (changes.role && !hasPermission(actor, { user: ["set-role"] })) return forbidden();
                if (action === "update") {
                  if (changes.email && changes.email !== target.email && changes.emailVerified === undefined) changes.emailVerified = false;
                  ctx.body.data = changes;
                }
              }
              const renameSelf = self && action === "update" && Object.keys(body.data).every((field) => field === "name");
              if (self && !renameSelf) return invalid("Use your own account settings.");
              if (!renameSelf && !targetPermissions(actor, target)[action]) {
                if (action === "impersonate") await options.onAudit?.({ ...entry, metadata: { outcome: "denied" } });
                return forbidden();
              }
              if (action === "ban") {
                const parsed = adminBanUserSchema.safeParse({ userId: target.id, banReason: body.banReason, banExpiresInSeconds: body.banExpiresIn });
                if (!parsed.success) return invalid(parsed.error.issues[0]!.message);
              }
              if (action === "delete" && options.onDeleteUser) {
                const result = await options.onDeleteUser(target.id, entry, session.session.id);
                return ctx.json(deletionReceipt(result));
              }
              pending.set(key, entry);
            }),
          }],
          after: [
            ...(plugin.hooks?.after ?? []),
            {
              matcher: ({ path }: { path?: string }) => Boolean(path && Object.hasOwn(actions, path)),
              handler: createAuthMiddleware(async (ctx) => {
                const key = ctx.request ?? ctx.headers ?? ctx.context;
                const entry = pending.get(key);
                if (!entry || !options.onAudit) return;
                pending.delete(key);
                const result = ctx.context.returned;
                if (!adminActionSucceeded(entry.action, result)) {
                  if (entry.action === "impersonate" || entry.action === "stop_impersonating") {
                    await options.onAudit({ ...entry, metadata: { outcome: "failed" } });
                  }
                  return;
                }
                const updated = (result as { user?: AdminPrincipal }).user ?? result;
                if (entry.action === "create") entry.resourceId = (updated as AdminPrincipal).id;
                if (["create", "update", "set_role", "ban", "unban"].includes(entry.action)) entry.after = snapshot(updated);
                await options.onAudit({ ...entry, metadata: { outcome: "succeeded" } });
              }),
            },
          ],
        },
      };
    },
  };
}

export const adminAccess = createAdminAccess(env.ADMIN_USER_IDS);
