import { auth } from "@northwind/auth";
import {
  NOTE_LIMITS,
  newNoteSchema,
  noteAttachments,
} from "@northwind/product/notes";
import {
  NoteDomainError,
  createOwnedNote,
  deleteOwnedNote,
  readNotes,
} from "@northwind/product/routers/notes";

import { captureRequestError } from "../logging";
import {
  ApiErrorEnvelopeSchema,
  COOKIE_AUTH_SECURITY,
  OpenAPIHono,
  apiErrorBody,
  createRoute,
  isTrustedCookieMutation,
  namedSchema,
  queryIntegerParam,
  trustedCookieOrigins,
  z,
} from "../openapi/common";
import {
  createRestUploadApp,
  type RestUploadDeps,
} from "../openapi/upload-routes";

type NotesSession = {
  user: {
    id: string;
    role?: string | null;
  };
};

export type NotesRouteDeps = {
  getSession: (headers: Headers) => Promise<NotesSession | null>;
  list: typeof readNotes;
  create: typeof createOwnedNote;
  remove: typeof deleteOwnedNote;
  allowedOrigins: () => readonly string[];
  uploadOverrides?: Partial<RestUploadDeps>;
};

const NoteAttachmentSchema = z
  .object({
    id: z.uuid(),
    contentType: z.string(),
    byteLength: z.number().int().positive(),
  })
  .openapi("NoteAttachment");

const NoteItemSchema = z
  .object({
    id: z.uuid(),
    title: z.string(),
    body: z.string(),
    createdAt: z.iso.datetime(),
    attachment: NoteAttachmentSchema.nullable(),
  })
  .openapi("NoteItem");

const NoteListResponseSchema = z
  .object({
    notes: z.array(NoteItemSchema),
  })
  .openapi("NoteListResponse");

const CreateNoteRequestSchema = namedSchema("CreateNoteRequest", newNoteSchema);

const CreateNoteResponseSchema = z
  .object({
    id: z.uuid(),
  })
  .openapi("CreateNoteResponse");

const noteIdParamSchema = z.object({
  id: z.uuid().openapi({ param: { name: "id", in: "path" } }),
});

const listNotesQuerySchema = z.object({
  limit: queryIntegerParam({ min: 1, max: NOTE_LIMITS.perUser, defaultValue: NOTE_LIMITS.perUser }),
});

const listNotesRoute = createRoute({
  method: "get",
  path: "/api/notes",
  operationId: "listNotes",
  tags: ["Notes"],
  summary: "List signed-in user's notes (newest first)",
  security: COOKIE_AUTH_SECURITY,
  request: {
    query: listNotesQuerySchema,
  },
  responses: {
    200: {
      description: "Owned notes.",
      content: { "application/json": { schema: NoteListResponseSchema } },
    },
    400: {
      description: "Invalid query parameters.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: "Authentication required.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    503: {
      description: "Auth or database unavailable.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const createNoteRoute = createRoute({
  method: "post",
  path: "/api/notes",
  operationId: "createNote",
  tags: ["Notes"],
  summary: "Create a note with an optional confirmed attachment",
  description:
    "Cookie-authenticated write endpoint requiring a trusted `Origin` header. Shares exact validation, attachment confirmation, and per-user cap with tRPC `notes.create`.",
  security: COOKIE_AUTH_SECURITY,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: CreateNoteRequestSchema } },
    },
  },
  responses: {
    201: {
      description: "Note created.",
      content: { "application/json": { schema: CreateNoteResponseSchema } },
    },
    400: {
      description: "Invalid note payload or unconfirmed/already-used attachment.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: "Authentication required.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: "Untrusted origin (CSRF), note creation disabled or per-user note cap reached.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    503: {
      description: "Auth or database unavailable.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const deleteNoteRoute = createRoute({
  method: "delete",
  path: "/api/notes/{id}",
  operationId: "deleteNote",
  tags: ["Notes"],
  summary: "Delete an owned note and release its attachment for background cleanup",
  description: "Cookie-authenticated write endpoint requiring a trusted `Origin` header.",
  security: COOKIE_AUTH_SECURITY,
  request: {
    params: noteIdParamSchema,
  },
  responses: {
    204: {
      description: "Note deleted.",
    },
    400: {
      description: "Invalid note ID.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: "Authentication required.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    403: {
      description: "Untrusted origin (CSRF).",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    404: {
      description: "Note not found.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    503: {
      description: "Auth or database unavailable.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const defaultDeps: NotesRouteDeps = {
  getSession: (headers) => auth.api.getSession({ headers }),
  list: readNotes,
  create: createOwnedNote,
  remove: deleteOwnedNote,
  allowedOrigins: trustedCookieOrigins,
};

/**
 * Product REST + OpenAPI routes for Notes and Note Attachments.
 * Replace this directory when building your own product while keeping `serverProduct.createRestApp`.
 */
export function createNotesRestApp(overrides: Partial<NotesRouteDeps> = {}) {
  const deps: NotesRouteDeps = { ...defaultDeps, ...overrides };
  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(apiErrorBody("invalid_request", "Note request parameters are invalid."), 400);
      }
    },
  });

  app.route(
    "/",
    createRestUploadApp({
      basePath: "/api/notes/attachments",
      purpose: noteAttachments,
      tag: "Notes",
      resourceName: "NoteAttachment",
      includeViewUrl: true,
      overrides: {
        ...(overrides.getSession ? { getSession: overrides.getSession } : {}),
        ...(overrides.allowedOrigins ? { allowedOrigins: overrides.allowedOrigins } : {}),
        ...deps.uploadOverrides,
      },
    }),
  );

  const requireSession = async (headers: Headers) => {
    try {
      return { ok: true as const, session: await deps.getSession(headers) };
    } catch (error) {
      captureRequestError(error, { operation: "notes_rest_auth" });
      return { ok: false as const };
    }
  };

  app.openapi(listNotesRoute, async (c) => {
    c.header("Cache-Control", "private, no-store");
    const authResult = await requireSession(c.req.raw.headers);
    if (!authResult.ok) {
      return c.json(apiErrorBody("auth_unavailable", "Note access could not be verified."), 503);
    }
    if (!authResult.session) {
      return c.json(apiErrorBody("unauthorized", "Sign in to view your notes."), 401);
    }
    const { limit } = c.req.valid("query");
    try {
      const rows = await deps.list(authResult.session.user.id, limit);
      return c.json(
        {
          notes: rows.map((row) => ({
            id: row.id,
            title: row.title,
            body: row.body,
            createdAt: row.createdAt.toISOString(),
            attachment: row.attachment,
          })),
        },
        200,
      );
    } catch (error) {
      captureRequestError(error, { operation: "notes_rest_list" });
      return c.json(apiErrorBody("notes_unavailable", "Notes could not be loaded."), 503);
    }
  });

  app.openapi(createNoteRoute, async (c) => {
    c.header("Cache-Control", "private, no-store");
    if (!isTrustedCookieMutation(c.req.raw, deps.allowedOrigins())) {
      return c.json(apiErrorBody("untrusted_origin", "Request origin is not allowed."), 403);
    }
    const authResult = await requireSession(c.req.raw.headers);
    if (!authResult.ok) {
      return c.json(apiErrorBody("auth_unavailable", "Note access could not be verified."), 503);
    }
    if (!authResult.session) {
      return c.json(apiErrorBody("unauthorized", "Sign in to create notes."), 401);
    }
    const input = c.req.valid("json");
    try {
      const created = await deps.create(authResult.session.user, input, "api");
      return c.json(created, 201);
    } catch (error) {
      if (error instanceof NoteDomainError) {
        if (error.reason === "creation_disabled") {
          return c.json(apiErrorBody("creation_disabled", "Creating notes is currently disabled."), 403);
        }
        if (error.reason === "too_many_notes") {
          return c.json(apiErrorBody("too_many_notes", "You have reached the maximum number of notes."), 403);
        }
        return c.json(apiErrorBody("attachment_unavailable", "Attached file could not be confirmed."), 400);
      }
      captureRequestError(error, { operation: "notes_rest_create" });
      return c.json(apiErrorBody("notes_unavailable", "Note could not be created."), 503);
    }
  });

  app.openapi(deleteNoteRoute, async (c) => {
    c.header("Cache-Control", "private, no-store");
    if (!isTrustedCookieMutation(c.req.raw, deps.allowedOrigins())) {
      return c.json(apiErrorBody("untrusted_origin", "Request origin is not allowed."), 403);
    }
    const authResult = await requireSession(c.req.raw.headers);
    if (!authResult.ok) {
      return c.json(apiErrorBody("auth_unavailable", "Note access could not be verified."), 503);
    }
    if (!authResult.session) {
      return c.json(apiErrorBody("unauthorized", "Sign in to delete notes."), 401);
    }
    const { id } = c.req.valid("param");
    try {
      await deps.remove(authResult.session.user.id, id);
      return c.body(null, 204);
    } catch (error) {
      if (error instanceof NoteDomainError && error.reason === "not_found") {
        return c.json(apiErrorBody("not_found", "Note not found."), 404);
      }
      captureRequestError(error, { operation: "notes_rest_delete" });
      return c.json(apiErrorBody("notes_unavailable", "Note could not be deleted."), 503);
    }
  });

  return app;
}
