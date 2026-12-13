import { createAccessControl } from "better-auth/plugins/access";
import { adminAc as betterAuthAdminAc, defaultStatements } from "better-auth/plugins/admin/access";

/**
 * Shared RBAC statement map across Better Auth admin endpoints, tRPC procedures, and the web UI.
 * Note: "impersonate-admins" is intentionally omitted from every role so no administrator can
 * impersonate another administrator or operator account.
 */
export const adminStatements = {
  ...defaultStatements,
  reports: ["growth", "sales", "transactions", "export"],
  featureFlag: ["read", "write"],
  runtimeSettings: ["read", "write"],
  auditLog: ["read"],
  feedback: ["read", "write"],
} as const;

export const adminAccessControl = createAccessControl(adminStatements);

export const adminRoles = {
  user: adminAccessControl.newRole({
    user: [],
    session: [],
    featureFlag: [],
    runtimeSettings: [],
    auditLog: [],
    reports: [],
    feedback: [],
  }),
  support: adminAccessControl.newRole({
    user: ["list", "get"],
    session: ["list"],
    featureFlag: ["read"],
    runtimeSettings: ["read"],
    auditLog: ["read"],
    reports: [],
    feedback: ["read", "write"],
  }),
  operator: adminAccessControl.newRole({
    user: ["list", "get", "ban"],
    session: ["list", "revoke"],
    featureFlag: ["read", "write"],
    runtimeSettings: ["read", "write"],
    auditLog: ["read"],
    reports: [],
    feedback: ["read", "write"],
  }),
  admin: adminAccessControl.newRole({
    ...betterAuthAdminAc.statements,
    reports: ["growth", "sales", "transactions", "export"],
    featureFlag: ["read", "write"],
    runtimeSettings: ["read", "write"],
    auditLog: ["read"],
    feedback: ["read", "write"],
  }),
} as const;

export type AdminRoleName = keyof typeof adminRoles;
export const ADMIN_ROLE_NAMES = ["user", "support", "operator", "admin"] as const satisfies readonly AdminRoleName[];

export type AdminPermissionRequest = {
  [K in keyof typeof adminStatements]?: (typeof adminStatements)[K][number][];
};

export function roleHasAdminPermission(
  roleValue: string | null | undefined,
  permissions: AdminPermissionRequest,
): boolean {
  const roles = (roleValue || "user").split(",");
  for (const role of roles) {
    const definition = adminRoles[role as AdminRoleName];
    if (definition?.authorize(permissions).success) return true;
  }
  return false;
}
