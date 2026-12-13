import { and, db, eq, inArray, isNotNull, isNull, lt, or, sql } from "@northwind/db";
import { storedObject } from "@northwind/db/schema/stored-object";

import { objectKey, objectStorage, storedAsReserved, uploadProblem, type ObjectStorage, type StoragePurpose } from "./object-storage";

export type Plan = "free" | "pro";

/** A purpose signed-in users upload for, with what each plan may keep at once. */
export type UserStoragePurpose = StoragePurpose & {
  quota: Record<Plan, { objects: number; bytes: number }>;
};

/** Why an upload was not signed. `quota` carries what is in use against which limit. */
export class UploadRefused extends Error {
  constructor(
    readonly reason: "type" | "size" | "quota" | "unavailable",
    readonly usage?: { objects: number; bytes: number; limit: { objects: number; bytes: number } },
  ) {
    super(`Upload refused: ${reason}`);
    this.name = "UploadRefused";
  }
}

/** An upload never confirmed within this long is deleted (and stops counting against the quota). */
const UNCONFIRMED_SECONDS = 3_600;
export const CONFIRMED_DRAFT_MINUTES = 60;

type Executor = Pick<typeof db, "update">;

/**
 * A confirmation can outlive a cancelled or rejected submission. Each product supplies
 * its reference query, correlated with stored_object.id, and locks the object on bind.
 */
export async function releaseExpiredDrafts(
  database: typeof db, purpose: UserStoragePurpose, references: ReturnType<typeof sql>, batch = 200,
) {
  return database.transaction(async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      SELECT id FROM public.stored_object
       WHERE purpose = ${purpose.name} AND user_id IS NOT NULL AND released_at IS NULL
         AND confirmed_at < CURRENT_TIMESTAMP - ${CONFIRMED_DRAFT_MINUTES}::int * INTERVAL '1 minute'
         AND NOT EXISTS (${references})
       ORDER BY id LIMIT ${batch} FOR UPDATE SKIP LOCKED`);
    if (!rows.length) return 0;
    // A writer could have committed a reference just as the first statement took
    // its lock. Recheck in a fresh snapshot before releasing quota and bytes.
    const released = await tx.update(storedObject).set({ releasedAt: sql`CURRENT_TIMESTAMP` })
      .where(and(inArray(storedObject.id, rows.map(({ id }) => id)), sql`NOT EXISTS (${references})`))
      .returning({ id: storedObject.id });
    return released.length;
  });
}

/**
 * Uploads that belong to a signed-in user (docs/object-storage.md): reserve a
 * row and a signed PUT, confirm the bytes, show with a signed GET, release when
 * no longer needed. Ownership is checked on every call; storage never decides.
 */
export function createUserObjectStore(database: typeof db, storage: ObjectStorage | null, now: () => Date = () => new Date()) {
  const usage = async (executor: Pick<typeof db, "select">, userId: string, purpose: UserStoragePurpose) => {
    const [row] = await executor.select({
      objects: sql<number>`count(*)::int`,
      bytes: sql<number>`coalesce(sum(${storedObject.byteLength}), 0)::bigint`,
    }).from(storedObject).where(and(
      eq(storedObject.userId, userId),
      eq(storedObject.purpose, purpose.name),
      isNull(storedObject.releasedAt),
    ));
    return { objects: Number(row?.objects ?? 0), bytes: Number(row?.bytes ?? 0) };
  };

  return {
    /** What the user keeps under this purpose, the plan's limit, and whether uploads are possible at all. */
    async usage(userId: string, purpose: UserStoragePurpose, plan: Plan) {
      return { ...await usage(database, userId, purpose), limit: purpose.quota[plan], plan, available: storage !== null };
    },

    /** Writes the row before signing, so every object that can exist has a row that will delete it. */
    async reserve(input: { userId: string; plan: Plan; purpose: UserStoragePurpose; contentType: string; byteLength: number }) {
      if (!storage) throw new UploadRefused("unavailable");
      const problem = uploadProblem(input.purpose, input);
      if (problem) throw new UploadRefused(problem);
      const at = now();
      const id = crypto.randomUUID();
      const key = objectKey(input.purpose, { id, contentType: input.contentType, at });
      await database.transaction(async (transaction) => {
        // Serialised per user, so two uploads at once cannot both slip under the quota.
        await transaction.execute(sql`select pg_advisory_xact_lock(815, hashtext(${input.userId}))`);
        const used = await usage(transaction, input.userId, input.purpose);
        const limit = input.purpose.quota[input.plan];
        if (used.objects + 1 > limit.objects || used.bytes + input.byteLength > limit.bytes) {
          throw new UploadRefused("quota", { ...used, limit });
        }
        await transaction.insert(storedObject).values({
          id, purpose: input.purpose.name, userId: input.userId, objectKey: key,
          contentType: input.contentType, byteLength: input.byteLength, createdAt: at,
        });
      });
      // Signing is local: no call to storage happens here.
      const ticket = await storage.presignUpload(key, input, input.purpose.uploadSeconds);
      return { id, ...ticket, expiresAt: new Date(at.getTime() + input.purpose.uploadSeconds * 1_000) };
    },

    /** Checks the uploaded bytes once; `null` when the object is not this user's, is gone, or is not what was reserved. */
    async confirm(userId: string, purpose: UserStoragePurpose, id: string) {
      if (!storage) return null;
      const available = and(
        eq(storedObject.id, id),
        eq(storedObject.userId, userId),
        eq(storedObject.purpose, purpose.name),
        isNull(storedObject.releasedAt),
      );
      const [row] = await database.select().from(storedObject).where(available);
      if (!row) return null;
      if (!row.confirmedAt) {
        if (!await storedAsReserved(storage, purpose, row.objectKey, row)) return null;
        // Storage I/O may outlast the reservation. Keep the first confirmation timestamp
        // if two requests verified the same upload and reject a concurrent release.
        const [confirmed] = await database.update(storedObject)
          .set({ confirmedAt: sql`coalesce(${storedObject.confirmedAt}, ${now().toISOString()}::timestamptz)` })
          .where(available).returning({ id: storedObject.id });
        if (!confirmed) return null;
      }
      return { id: row.id, contentType: row.contentType, byteLength: row.byteLength };
    },

    /** A short-lived link to a confirmed object of this user's, or `null`. */
    async viewUrl(userId: string, purpose: UserStoragePurpose, id: string) {
      const descriptor = await this.view(userId, purpose, id);
      return descriptor?.url ?? null;
    },

    /** A short-lived link plus verified storage metadata for a confirmed object of this user's, or `null`. */
    async view(userId: string, purpose: UserStoragePurpose, id: string) {
      if (!storage) return null;
      const [row] = await database.select({
        objectKey: storedObject.objectKey,
        contentType: storedObject.contentType,
        byteLength: storedObject.byteLength,
      }).from(storedObject).where(and(
        eq(storedObject.id, id),
        eq(storedObject.userId, userId),
        eq(storedObject.purpose, purpose.name),
        isNotNull(storedObject.confirmedAt),
        isNull(storedObject.releasedAt),
      ));
      if (!row) return null;
      return {
        url: await storage.presignDownload(row.objectKey, purpose.viewSeconds),
        contentType: row.contentType,
        byteLength: row.byteLength,
      };
    },

    /** Reads full bytes of a confirmed object belonging to this user and purpose, or `null`. */
    async read(userId: string, purpose: UserStoragePurpose, id: string) {
      if (!storage) return null;
      const [row] = await database.select({
        id: storedObject.id,
        objectKey: storedObject.objectKey,
        contentType: storedObject.contentType,
        byteLength: storedObject.byteLength,
      }).from(storedObject).where(and(
        eq(storedObject.id, id),
        eq(storedObject.userId, userId),
        eq(storedObject.purpose, purpose.name),
        isNotNull(storedObject.confirmedAt),
        isNull(storedObject.releasedAt),
      ));
      if (!row) return null;
      const stored = await storage.read(row.objectKey);
      if (!stored) return null;
      return {
        id: row.id,
        bytes: stored.bytes,
        contentType: row.contentType,
        byteLength: row.byteLength,
      };
    },

    /** Marks objects for deletion; pass the caller's transaction so the release commits with whatever stopped using them. */
    async release(ids: string[], executor: Executor = database) {
      if (ids.length === 0) return;
      await executor.update(storedObject).set({ releasedAt: now() })
        .where(and(inArray(storedObject.id, ids), isNull(storedObject.releasedAt)));
    },

    /** Marks only objects owned by `userId` under `purpose` for deletion; ignores foreign or already-released IDs. */
    async releaseOwned(userId: string, purpose: UserStoragePurpose, ids: string[], executor: Executor = database) {
      if (ids.length === 0) return 0;
      const released = await executor.update(storedObject).set({ releasedAt: now() })
        .where(and(
          inArray(storedObject.id, ids),
          eq(storedObject.userId, userId),
          eq(storedObject.purpose, purpose.name),
          isNull(storedObject.releasedAt),
        ))
        .returning({ id: storedObject.id });
      return released.length;
    },

    /**
     * Deletes objects that should no longer exist, then their rows: released,
     * owned by a deleted account, or never confirmed. A failed deletion keeps
     * its row for next time.
     */
    async purge(batch = 200) {
      if (!storage) return { deleted: 0, failed: 0 };
      const unconfirmedBefore = new Date(now().getTime() - UNCONFIRMED_SECONDS * 1_000);
      // Claim the objects under the same row lock used by confirmation. Commit before
      // contacting storage so neither a late confirmation nor a failed delete revives them.
      const due = await database.transaction(async (tx) => {
        const rows = await tx.select({ id: storedObject.id, objectKey: storedObject.objectKey })
          .from(storedObject)
          .where(or(
            isNotNull(storedObject.releasedAt),
            isNull(storedObject.userId),
            and(isNull(storedObject.confirmedAt), lt(storedObject.createdAt, unconfirmedBefore)),
          ))
          .orderBy(storedObject.id).limit(batch).for("update", { skipLocked: true });
        await this.release(rows.map(({ id }) => id), tx);
        return rows;
      });
      let deleted = 0;
      let failed = 0;
      for (const row of due) {
        try {
          await storage.delete(row.objectKey);
          await database.delete(storedObject).where(eq(storedObject.id, row.id));
          deleted += 1;
        } catch {
          failed += 1;
        }
      }
      return { deleted, failed };
    },
  };
}

export const userObjects = createUserObjectStore(db, objectStorage);
