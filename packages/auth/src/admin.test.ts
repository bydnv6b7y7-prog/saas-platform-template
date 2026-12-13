import { describe, expect, it } from "bun:test";

import { createAdminAccess } from "./admin";

describe("admin access", () => {
  it("normalizes bootstrap ids and requires an exact match", () => {
    const access = createAdminAccess(" user-1, user-2 ,,user-1 ");

    expect(access.allows({ id: "user-1" })).toBe(true);
    expect(access.allows({ id: "user" })).toBe(false);
    expect(access.allows({ id: "USER-1" })).toBe(false);
  });

  it("matches Better Auth's exact comma-separated admin role semantics", () => {
    const access = createAdminAccess("");

    expect(access.allows({ id: "user-1", role: "admin" })).toBe(true);
    expect(access.allows({ id: "user-1", role: "user,admin" })).toBe(true);
    expect(access.allows({ id: "user-1", role: "user, admin" })).toBe(false);
    expect(access.allows({ id: "user-1", role: "administrator" })).toBe(false);
  });

  it("creates the configured Better Auth Admin Plugin", () => {
    expect(createAdminAccess("user-1").betterAuthPlugin().id).toBe("admin");
  });

  it("enforces granular RBAC roles without granting admin impersonation", () => {
    const access = createAdminAccess("boot-1");

    expect(access.hasPermission({ id: "u1", role: "support" }, { user: ["list"], auditLog: ["read"] })).toBe(true);
    expect(access.hasPermission({ id: "u1", role: "support" }, { user: ["ban"] })).toBe(false);
    expect(access.hasPermission({ id: "u1", role: "support" }, { featureFlag: ["write"] })).toBe(false);

    expect(access.hasPermission({ id: "u2", role: "operator" }, { user: ["ban"], featureFlag: ["write"], runtimeSettings: ["write"] })).toBe(true);
    expect(access.hasPermission({ id: "u2", role: "operator" }, { user: ["delete"] })).toBe(false);
    expect(access.hasPermission({ id: "u2", role: "operator" }, { user: ["set-role"] })).toBe(false);

    expect(access.hasPermission({ id: "u3", role: "admin" }, { user: ["delete", "set-role", "impersonate"], featureFlag: ["write"] })).toBe(true);
    expect(access.hasPermission({ id: "u3", role: "admin" }, { user: ["impersonate-admins"] })).toBe(false);

    expect(access.hasPermission({ id: "boot-1", role: "user" }, { user: ["delete"], featureFlag: ["write"] })).toBe(true);
  });
});
