import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { applyAllMigrations, connectTestDatabase } from "@northwind/db/testing";
import { withAdminTransactions, type AdminWrite } from "./admin-transaction";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { eq, inArray } from "drizzle-orm";
import * as authSchema from "@northwind/db/schema/auth";

import { createAdminAccess } from "./admin";
import { createEmailVerificationOptions } from "./email-verification";

const url = process.env.ADMIN_USERS_TEST_DATABASE_URL;
if (url) {
  const parsed = new URL(url);
  if (
    !["127.0.0.1", "localhost"].includes(parsed.hostname) ||
    parsed.pathname !== "/northwind_admin_users_test"
  ) {
    throw new Error(
      "Use only the dedicated local northwind_admin_users_test database",
    );
  }
}

(url ? describe : describe.skip)(
  "admin users / real PostgreSQL migrations",
  () => {
    if (!url) return;
    const { pool, db: database } = connectTestDatabase(url);
    const suffix = crypto.randomUUID();
    const operatorEmail = `operator-${suffix}@example.invalid`;
    const readerEmail = `reader-${suffix}@example.invalid`;
    const updatedEmail = `updated-${suffix}@example.invalid`;
    const password = "PostgresFixturePassword123!";
    const baseURL = "http://localhost:4299";
    const verification = createEmailVerificationOptions(async () => {});
    const build = (write?: AdminWrite) => betterAuth({
      ...verification,
      database: drizzleAdapter(write?.tx ?? database, {
        provider: "pg",
        schema: authSchema,
      }),
      baseURL,
      secret:
        "isolated-admin-postgres-secret-with-at-least-thirty-two-characters",
      plugins: [
        createAdminAccess("", { onLock: write?.lock, onAudit: write?.audit }).betterAuthPlugin(),
        ...verification.plugins,
      ],
      rateLimit: { enabled: false },
      logger: { disabled: true },
    });
    const handler = withAdminTransactions(database, build().handler, (write) => build(write).handler);
    const call = (path: string, body?: object, cookie?: string) =>
      handler(
        new Request(`${baseURL}/api/auth/${path}`, {
          method: body ? "POST" : "GET",
          headers: {
            "Content-Type": "application/json",
            Origin: baseURL,
            ...(cookie ? { Cookie: cookie } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
    const signIn = async (email: string) => {
      const response = await call("sign-in/email", { email, password });
      expect(response.status).toBe(200);
      const cookie = response.headers
        .getSetCookie()
        .find((value) => value.startsWith("better-auth.session_token="))
        ?.split(";")[0];
      expect(cookie).toBeTruthy();
      return cookie!;
    };

    beforeAll(async () => {
      await applyAllMigrations(pool);
    });
    afterAll(async () => {
      try {
        await database
          .delete(authSchema.user)
          .where(
            inArray(authSchema.user.email, [
              operatorEmail,
              readerEmail,
              updatedEmail,
            ]),
          );
      } finally {
        await pool.end();
      }
    });

    test("persists CRUD without losing the operator", async () => {
      expect(
        (
          await call("sign-up/email", {
            email: operatorEmail,
            password,
            name: "Postgres operator",
          })
        ).status,
      ).toBe(200);
      const [operator] = await database
        .update(authSchema.user)
        .set({ role: "admin", emailVerified: true })
        .where(eq(authSchema.user.email, operatorEmail))
        .returning();
      const cookie = await signIn(operatorEmail);
      const created = await call(
        "admin/create-user",
        {
          name: "Postgres reader",
          email: readerEmail,
          password,
          role: "user",
          data: { emailVerified: true },
        },
        cookie,
      );
      expect(created.status).toBe(200);
      const { user } = (await created.json()) as { user: { id: string } };
      const readerCookie = await signIn(readerEmail);

      expect(
        (
          await call(
            "admin/update-user",
            {
              userId: user.id,
              data: { name: "Updated reader", email: updatedEmail },
            },
            cookie,
          )
        ).status,
      ).toBe(200);
      const [updated] = await database
        .select()
        .from(authSchema.user)
        .where(eq(authSchema.user.id, user.id));
      expect(updated).toMatchObject({
        name: "Updated reader",
        email: updatedEmail,
        emailVerified: false,
      });
      expect(
        (await call("sign-in/email", { email: updatedEmail, password })).status,
      ).toBe(403);

      expect(
        (await call("admin/remove-user", { userId: user.id }, cookie)).status,
      ).toBe(200);
      expect(
        await database
          .select()
          .from(authSchema.user)
          .where(eq(authSchema.user.id, user.id)),
      ).toHaveLength(0);
      expect(
        await database
          .select()
          .from(authSchema.account)
          .where(eq(authSchema.account.userId, user.id)),
      ).toHaveLength(0);
      expect(
        await database
          .select()
          .from(authSchema.session)
          .where(eq(authSchema.session.userId, user.id)),
      ).toHaveLength(0);
      expect(
        await (await call("get-session", undefined, readerCookie)).json(),
      ).toBeNull();
      expect(
        await (await call("get-session", undefined, cookie)).json(),
      ).toMatchObject({ user: { id: operator!.id } });
    });

    async function seedAdmin(name: string) {
      const email = `${name}-${suffix}@example.invalid`;
      expect((await call("sign-up/email", { name, email, password })).status).toBe(200);
      const [row] = await database.update(authSchema.user).set({ role: "admin", emailVerified: true })
        .where(eq(authSchema.user.email, email)).returning();
      return { id: row!.id, cookie: await signIn(email) };
    }

    test("serializes reciprocal demotions and rechecks the actor under the lock", async () => {
      const [a, b] = await Promise.all([seedAdmin("alice"), seedAdmin("bob")]);
      const attempts = await Promise.all([
        call("admin/set-role", { userId: b.id, role: "user" }, a.cookie),
        call("admin/set-role", { userId: a.id, role: "user" }, b.cookie),
      ]);
      expect(attempts.map((r) => r.status).sort()).toEqual([200, 403]);
      const roles = await pool.query('SELECT role FROM "user" WHERE id = ANY($1) ORDER BY role', [[a.id, b.id]]);
      expect(roles.rows).toEqual([{ role: "admin" }, { role: "user" }]);
      const audits = await pool.query("SELECT action FROM admin_audit_log WHERE resource_id = ANY($1)", [[a.id, b.id]]);
      expect(audits.rows).toEqual([{ action: "set_role" }]);
    });

    test("demotion revokes sessions derived from the original administrator", async () => {
      const a = await seedAdmin("manager");
      const b = await seedAdmin("impersonator");
      const target = await seedAdmin("ordinary");
      await database.update(authSchema.user).set({ role: "user" }).where(eq(authSchema.user.id, target.id));
      expect((await call("admin/impersonate-user", { userId: target.id }, b.cookie)).status).toBe(200);
      const count = async () => (await pool.query("SELECT 1 FROM session WHERE impersonated_by=$1", [b.id])).rowCount;
      expect(await count()).toBe(1);
      expect((await call("admin/set-role", { userId: b.id, role: "support" }, a.cookie)).status).toBe(200);
      expect(await count()).toBe(0);
    });

    test("an audit fault rolls back the user write, credentials and cookies", async () => {
      const a = await seedAdmin("writer");
      const b = await seedAdmin("target");
      await pool.query("ALTER TABLE admin_audit_log ADD CONSTRAINT reject_audit CHECK(action NOT IN ('update', 'create')) NOT VALID");
      try {
        const response = await call("admin/update-user", { userId: b.id, data: { name: "Lost" } }, a.cookie);
        expect(response.status).toBe(500);
        expect((await pool.query('SELECT name FROM "user" WHERE id = $1', [b.id])).rows).toEqual([{ name: "target" }]);
        const email = `rollback-${suffix}@example.invalid`;
        expect((await call("admin/create-user", { name: "Lost", email, password }, a.cookie)).status).toBe(500);
        expect((await pool.query('SELECT id FROM "user" WHERE email = $1', [email])).rows).toEqual([]);
      } finally {
        await pool.query("ALTER TABLE admin_audit_log DROP CONSTRAINT reject_audit");
      }
    });
  },
);
