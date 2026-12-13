import { and, asc, eq, gt, inArray, isNotNull, isNull, or, type db } from "@northwind/db";
import { adminAuditLog } from "@northwind/db/schema/admin-audit";
import { session, user } from "@northwind/db/schema/auth";
import { APIError } from "better-auth/api";

import type { AdminUserAuditEntry } from "./admin";

export type AdminTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Lock both principals in a stable order. Never authorize a write from a stale session snapshot. */
export async function lockAdminPair(
  tx: AdminTransaction, actorId: string, targetId: string, sessionId?: string,
) {
  const rows = await tx.select().from(user).where(inArray(user.id, [actorId, targetId]))
    .orderBy(asc(user.id)).for("update");
  const actor = rows.find((row) => row.id === actorId);
  const target = rows.find((row) => row.id === targetId);
  if (!actor || !target || (actor.banned && (!actor.banExpires || actor.banExpires > new Date()))) return null;
  if (sessionId) {
    const [current] = await tx.select({ id: session.id }).from(session)
      .where(and(eq(session.id, sessionId), eq(session.userId, actorId),
        isNull(session.impersonatedBy), gt(session.expiresAt, new Date()))).for("share");
    if (!current) return null;
  }
  return { actor, target };
}

type Principal = { id: string; role?: string | null; updatedAt: Date };
type Handler = (request: Request) => Promise<Response>;
export type AdminWrite = {
  tx: AdminTransaction;
  lock: (actor: Principal, target: Principal | null, sessionId: string) => Promise<void>;
  audit: (entry: AdminUserAuditEntry) => Promise<void>;
};

/**
 * Better Auth runs its after hook after the adapter write. Give just the admin
 * mutations a transaction-bound adapter, retaining the plugin's validation,
 * password hashing, session/cookie handling and hooks. Account removal owns
 * its transaction separately so no external cleanup runs before commit.
 */
export function withAdminTransactions(
  database: typeof db, handler: Handler, scopedHandler: (write: AdminWrite) => Handler,
): Handler {
  return async (request) => {
    const path = new URL(request.url).pathname.replace(/\/+$/, "");
    if (request.method !== "POST" || !path.includes("/admin/") ||
        /\/admin\/(remove-user|has-permission)$/.test(path)) return handler(request);

    let rejected: AdminUserAuditEntry | undefined;
    try {
      return await database.transaction(async (tx) => {
        let audited = false;
        const response = await scopedHandler({
          tx,
          async lock(actor, target, sessionId) {
            const pair = await lockAdminPair(tx, actor.id, target?.id ?? actor.id, sessionId);
            if (!pair || pair.actor.role !== actor.role ||
              (target && (pair.target.role !== target.role ||
                pair.target.updatedAt.getTime() !== new Date(target.updatedAt).getTime()))) {
              throw new APIError("FORBIDDEN", { message: "Access changed. Refresh and try again." });
            }
          },
          async audit(entry) {
            if (entry.metadata?.outcome !== "succeeded") {
              rejected = entry;
              return;
            }
            // A derived session cannot outlive either its operator's authority
            // or the target's eligibility for impersonation.
            if (["ban", "revoke_sessions", "set_password", "set_role"].includes(entry.action) ||
              (entry.action === "update" && entry.before?.role !== entry.after?.role)) {
              await tx.delete(session).where(or(
                eq(session.impersonatedBy, entry.resourceId),
                and(eq(session.userId, entry.resourceId), isNotNull(session.impersonatedBy)),
              ));
            }
            await tx.insert(adminAuditLog).values({ ...entry, id: crypto.randomUUID() });
            audited = true;
          },
        })(request);
        // A handler may convert validation, adapter or after-hook failures to an HTTP error.
        if (!response.ok) throw response;
        if (!audited) throw new Error("Missing admin action audit");
        return response;
      });
    } catch (error) {
      if (rejected) await database.insert(adminAuditLog).values({ ...rejected, id: crypto.randomUUID() });
      if (error instanceof Response) return error;
      return Response.json({ message: "The admin change could not be saved." }, { status: 500 });
    }
  };
}
