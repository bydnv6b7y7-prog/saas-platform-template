import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_FEATURE_FLAG_RULES } from "@northwind/env/feature-flags";
import { OpenFeature } from "@openfeature/server-sdk";

import type { Context } from "./context";

const url = process.env.FEATURE_FLAGS_TEST_DATABASE_URL;
if (url) {
  const parsed = new URL(url);
  if (
    !["127.0.0.1", "localhost"].includes(parsed.hostname) ||
    parsed.pathname !== "/northwind_feature_flags_test"
  ) {
    throw new Error(
      "FEATURE_FLAGS_TEST_DATABASE_URL must reference the dedicated local northwind_feature_flags_test database",
    );
  }
  if (process.env.FEATURE_FLAGS_TEST_CHILD === "1" && process.env.DATABASE_URL !== url) {
    throw new Error("The integration child must use FEATURE_FLAGS_TEST_DATABASE_URL as DATABASE_URL");
  }
}

if (!url || process.env.FEATURE_FLAGS_TEST_CHILD !== "1") {
  (url ? test : test.skip)("feature flags and audit log / real PostgreSQL", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.path], {
      env: {
        ...process.env,
        DATABASE_URL: url!,
        FEATURE_FLAGS_TEST_CHILD: "1",
        SKIP_ENV_VALIDATION: "",
        NODE_ENV: "test",
        BETTER_AUTH_SECRET: "feature-flags-integration-test-secret",
        BETTER_AUTH_URL: "http://localhost:3000",
        CORS_ORIGIN: "http://localhost:3001",
        APP_STORE_ENABLED: "false",
        ADMIN_USER_IDS: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode, stdout + stderr).toBe(0);
  }, 30_000);
} else {
  describe("feature flags & unified audit log PostgreSQL transactions", () => {
    let connection: typeof import("@northwind/db");
    let flagsModule: typeof import("./feature-flags");
    let featureFlagsRouterModule: typeof import("./routers/feature-flags");
    let auditLogModule: typeof import("./audit-log");
    let apiIndex: typeof import("./index");

    beforeAll(async () => {
      connection = await import("@northwind/db");
      flagsModule = await import("./feature-flags");
      featureFlagsRouterModule = await import("./routers/feature-flags");
      auditLogModule = await import("./audit-log");
      apiIndex = await import("./index");

      const exists = await connection.pool.query(
        "SELECT to_regclass('public.feature_flags') AS name",
      );
      if (!exists.rows[0].name) {
        const { applyMigrationsFor } = await import("@northwind/db/testing");
        await applyMigrationsFor(connection.pool, [
          "feature_flags",
          "feature_flags_audit",
          "admin_audit_log",
          "user",
        ]);
      }
    });

    beforeEach(async () => {
      await connection.pool.query(
        'TRUNCATE feature_flags, feature_flags_audit, admin_audit_log, "user" CASCADE',
      );
    });

    afterAll(async () => {
      await connection.pool.end();
    });

    test("handles CRUD, optimistic locking, toggle, archive, rollback, OpenFeature evaluation, and unified audit log", async () => {
      let provider: InstanceType<typeof flagsModule.PostgresFeatureFlagProvider> | null = null;
      const store = flagsModule.createFeatureFlagsStore(connection.db, {
        onChange: (key) => provider?.invalidateCache(key),
      });
      provider = new flagsModule.PostgresFeatureFlagProvider(store, { cacheTtlMs: 60_000 });
      const domain = `pg-ff-${crypto.randomUUID()}`;
      await OpenFeature.setProviderAndWait(domain, provider);
      const ofClient = OpenFeature.getClient(domain);

      await connection.pool.query(
        `INSERT INTO "user" (id, name, email, role) VALUES ('op-1', 'Admin One', 'admin@example.invalid', 'admin')`,
      );

      const created = await store.create({
        key: "assistant.beta",
        name: "Assistant Beta",
        description: "Beta capability",
        valueType: "boolean",
        enabled: false,
        onValue: true,
        offValue: false,
        rules: { ...DEFAULT_FEATURE_FLAG_RULES, allowedPlans: ["pro"] },
        reason: "Initial beta flag",
        actorId: "op-1",
      });
      expect(created.revision).toBe(1);
      expect(await ofClient.getBooleanValue("assistant.beta", false, { plan: "pro" })).toBe(false);

      // Concurrent toggles on revision 1 produce exactly one winner and one CONFLICT.
      const race = await Promise.allSettled([
        store.toggle({ key: "assistant.beta", expectedRevision: 1, enabled: true, reason: "Turn on", actorId: "op-1" }),
        store.toggle({ key: "assistant.beta", expectedRevision: 1, enabled: true, reason: "Duplicate", actorId: "op-1" }),
      ]);
      expect(race.filter((item) => item.status === "fulfilled")).toHaveLength(1);
      expect(race.find((item) => item.status === "rejected")).toMatchObject({
        reason: { code: "CONFLICT" },
      });

      // Cache invalidated immediately on write -> Pro gets true, Free gets false.
      expect(await ofClient.getBooleanValue("assistant.beta", false, { plan: "pro" })).toBe(true);
      expect(await ofClient.getBooleanValue("assistant.beta", false, { plan: "free" })).toBe(false);

      // Rollback to revision 1 creates revision 3 and disables the flag again.
      const rolled = await store.rollback({
        key: "assistant.beta",
        expectedRevision: 2,
        targetRevision: 1,
        reason: "Revert beta",
        actorId: "op-1",
      });
      expect(rolled.revision).toBe(3);
      expect(rolled.enabled).toBe(false);
      expect(await ofClient.getBooleanValue("assistant.beta", false, { plan: "pro" })).toBe(false);

      // Archiving forces enabled=false and excludes the flag from client evaluated output.
      await store.toggle({ key: "assistant.beta", expectedRevision: 3, enabled: true, actorId: "op-1" });
      const archived = await store.archive({
        key: "assistant.beta",
        expectedRevision: 4,
        archived: true,
        actorId: "op-1",
      });
      expect(archived.archived).toBe(true);
      expect(archived.enabled).toBe(false);
      const archivedDraft = {
        key: archived.key, name: "Draft", description: archived.description, valueType: "boolean" as const,
        enabled: true, onValue: true, offValue: false, rules: archived.rules, actorId: "op-1",
      };
      await expect(store.update({ ...archivedDraft, expectedRevision: 4 })).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(store.update({ ...archivedDraft, expectedRevision: 5 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      const current = { key: archived.key, expectedRevision: 5, actorId: "op-1" };
      await expect(store.toggle({ ...current, enabled: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      await expect(store.rollback({ ...current, targetRevision: 4 })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

      const featureRouter = featureFlagsRouterModule.createFeatureFlagsRouter(
        store,
        async (u) => (u.id === "pro-user" ? "pro" : "free"),
      );
      const caller = apiIndex.router({ featureFlags: featureRouter }).createCaller({
        auth: null,
        ip: "test",
        session: { user: { id: "pro-user", role: "user" } } as Context["session"],
      });
      // Archived flag must never leak to evaluated output.
      expect(await caller.featureFlags.evaluated({ platform: "web" })).toEqual({ flags: {} });
      // Non-admin cannot read or mutate admin flag endpoints.
      await expect(caller.featureFlags.list()).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Support role can read flags & audit logs, but cannot write flags.
      const supportCaller = apiIndex.router({ featureFlags: featureRouter }).createCaller({
        auth: null,
        ip: "test",
        session: { user: { id: "support-1", role: "support" } } as Context["session"],
      });
      expect(await supportCaller.featureFlags.list({ includeArchived: true })).toHaveLength(1);
      await expect(
        supportCaller.featureFlags.toggle({ key: "assistant.beta", expectedRevision: 5, enabled: true }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Audit logs survive operator deletion and support filtering.
      await connection.pool.query(`DELETE FROM "user" WHERE id = 'op-1'`);
      const audits = await auditLogModule.listAdminAuditLogs(connection.db, {
        resourceType: "feature_flag",
        resourceId: "assistant.beta",
      });
      expect(audits.total).toBe(5);
      expect(audits.items.map((item) => item.action)).toEqual([
        "archive",
        "toggle",
        "rollback",
        "toggle",
        "create",
      ]);
      expect(audits.items.every((item) => item.actorId === "op-1")).toBe(true);
    });
  });
}
