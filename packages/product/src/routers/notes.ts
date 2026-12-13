import { adminProcedure, protectedProcedure, router } from "@northwind/api";
import { booleanGate } from "@northwind/api/routers/feature-flags";
import { createUploadRouter } from "@northwind/api/routers/uploads";
import { releaseExpiredDrafts, userObjects } from "@northwind/api/user-objects";
import { and, db, desc, eq, isNotNull, isNull, sql } from "@northwind/db";
import { storedObject } from "@northwind/db/schema/stored-object";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { NOTE_CREATION_GATE, NOTE_LIMITS, newNoteSchema, noteAttachments, type NewNote } from "../notes";
import { note } from "../schema/notes";

export class NoteDomainError extends Error {
  constructor(readonly reason: "attachment_unavailable" | "too_many_notes" | "creation_disabled" | "not_found") {
    super(reason);
    this.name = "NoteDomainError";
  }
}

/** The user's notes, newest first; shared by the page, REST API, and the assistant's read-only tool. */
export async function readNotes(userId: string, limit: number = NOTE_LIMITS.perUser) {
  return db.select({
    id: note.id,
    title: note.title,
    body: note.body,
    createdAt: note.createdAt,
    attachment: sql<{ id: string; contentType: string; byteLength: number } | null>`case when ${storedObject.id} is null then null
      else json_build_object('id', ${storedObject.id}, 'contentType', ${storedObject.contentType}, 'byteLength', ${storedObject.byteLength}) end`,
  }).from(note)
    .leftJoin(storedObject, eq(storedObject.id, note.attachmentId))
    .where(eq(note.userId, userId))
    .orderBy(desc(note.createdAt))
    .limit(limit);
}

type NoteAuthor = { id: string; role?: string | null };

function canCreateNote(user: NoteAuthor, platform: "web" | "api") {
  return booleanGate(NOTE_CREATION_GATE, user, platform, true);
}

export function releaseExpiredNoteDrafts() {
  return releaseExpiredDrafts(db, noteAttachments,
    sql`SELECT FROM ${note} WHERE ${note.attachmentId} = ${storedObject.id}`);
}

/** Creates an owned note after confirming any attached upload and enforcing the per-user note cap. */
export async function createOwnedNote(user: NoteAuthor, input: NewNote, platform: "web" | "api"): Promise<{ id: string }> {
  if (!await canCreateNote(user, platform)) throw new NoteDomainError("creation_disabled");
  const userId = user.id;
  // confirm() is idempotent and checks owner, purpose and bytes: only a real upload of this user's can be attached.
  if (input.attachmentId && !await userObjects.confirm(userId, noteAttachments, input.attachmentId)) {
    throw new NoteDomainError("attachment_unavailable");
  }
  try {
    return await db.transaction(async (tx) => {
      // REST and tRPC share the last slot. Count in a fresh snapshot after acquiring the lock.
      await tx.execute(sql`select pg_advisory_xact_lock(816, hashtext(${userId}))`);
      const [counted] = await tx.select({ total: sql<number>`count(*)::int` }).from(note).where(eq(note.userId, userId));
      if ((counted?.total ?? 0) >= NOTE_LIMITS.perUser) {
        throw new NoteDomainError("too_many_notes");
      }
      if (input.attachmentId) {
        // A cleanup can win after the bytes were confirmed. Lock and recheck before binding.
        const [attachment] = await tx.select({ id: storedObject.id }).from(storedObject).where(and(
          eq(storedObject.id, input.attachmentId), eq(storedObject.userId, userId),
          eq(storedObject.purpose, noteAttachments.name), isNotNull(storedObject.confirmedAt),
          isNull(storedObject.releasedAt),
        )).for("update");
        if (!attachment) throw new NoteDomainError("attachment_unavailable");
      }
      const [created] = await tx.insert(note).values({ ...input, userId }).returning({ id: note.id });
      return created!;
    });
  } catch (error) {
    // The unique attachment_id: one upload belongs to one note.
    if ((error as { cause?: { code?: string } }).cause?.code === "23505") {
      throw new NoteDomainError("attachment_unavailable");
    }
    throw error;
  }
}

/** Deletes an owned note and releases any attached object in the same transaction. */
export async function deleteOwnedNote(userId: string, id: string): Promise<void> {
  const deleted = await db.transaction(async (transaction) => {
    const [row] = await transaction.delete(note)
      .where(and(eq(note.id, id), eq(note.userId, userId)))
      .returning({ attachmentId: note.attachmentId });
    // Released in the same transaction: the attachment is deleted from storage at the next clean-up.
    if (row?.attachmentId) await userObjects.release([row.attachmentId], transaction);
    return row !== undefined;
  });
  if (!deleted) throw new NoteDomainError("not_found");
}

export const notesRouter = router({
  list: protectedProcedure.query(({ ctx }) => readNotes(ctx.session.user.id)),

  canCreate: protectedProcedure.query(({ ctx }) => canCreateNote(ctx.session.user, "web")),

  create: protectedProcedure.input(newNoteSchema).mutation(async ({ ctx, input }) => {
    try {
      return await createOwnedNote(ctx.session.user, input, "web");
    } catch (error) {
      if (error instanceof NoteDomainError) {
        throw new TRPCError({
          code: error.reason === "too_many_notes" || error.reason === "creation_disabled" ? "FORBIDDEN" : "BAD_REQUEST",
          message: error.reason,
        });
      }
      throw error;
    }
  }),

  delete: protectedProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ ctx, input }) => {
    try {
      await deleteOwnedNote(ctx.session.user.id, input.id);
      return { ok: true };
    } catch (error) {
      if (error instanceof NoteDomainError && error.reason === "not_found") {
        throw new TRPCError({ code: "NOT_FOUND" });
      }
      throw error;
    }
  }),

  attachments: createUploadRouter(noteAttachments),

  /** Admin → Notes: totals only, never note contents. */
  adminStats: adminProcedure.query(async () => {
    const [notes] = await db.select({
      notes: sql<number>`count(*)::int`,
      authors: sql<number>`count(distinct ${note.userId})::int`,
    }).from(note);
    const [files] = await db.select({
      attachments: sql<number>`count(*)::int`,
      bytes: sql<number>`coalesce(sum(${storedObject.byteLength}), 0)::float8`,
      pending: sql<number>`count(*) filter (where ${storedObject.confirmedAt} is null)::int`,
    }).from(storedObject).where(and(eq(storedObject.purpose, noteAttachments.name), sql`${storedObject.releasedAt} is null`));
    return { ...notes!, ...files! };
  }),
});
