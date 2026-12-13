import { auth } from "@northwind/auth";
import { resolveUserStoragePlan } from "@northwind/api/routers/uploads";
import {
  CONFIRMED_DRAFT_MINUTES,
  UploadRefused,
  userObjects,
  type Plan,
  type UserStoragePurpose,
} from "@northwind/api/user-objects";

import { captureRequestError } from "../logging";
import {
  ApiErrorEnvelopeSchema,
  COOKIE_AUTH_SECURITY,
  ConfirmUploadResponseSchema,
  OpenAPIHono,
  ReserveUploadRequestSchema,
  ReserveUploadResponseSchema,
  StorageUsageSchema,
  ViewUrlResponseSchema,
  apiErrorBody,
  createRoute,
  isTrustedCookieMutation,
  trustedCookieOrigins,
  z,
} from "./common";

type UploadSessionUser = {
  id: string;
  role?: string | null;
};

export type RestUploadDeps = {
  getSession: (headers: Headers) => Promise<{ user: UploadSessionUser } | null>;
  resolvePlan: (user: UploadSessionUser) => Promise<Plan>;
  store: Pick<typeof userObjects, "usage" | "reserve" | "confirm" | "viewUrl">;
  allowedOrigins: () => readonly string[];
};

const defaultUploadDeps: RestUploadDeps = {
  getSession: (headers) => auth.api.getSession({ headers }),
  resolvePlan: resolveUserStoragePlan,
  store: userObjects,
  allowedOrigins: trustedCookieOrigins,
};

type RestUploadRouteOptions = {
  /** Base path without trailing slash, e.g. `/api/assistant/attachments` or `/api/notes/attachments`. */
  basePath: string;
  purpose: UserStoragePurpose;
  tag: string;
  /** PascalCase resource name for camelCase OpenAPI operationIds, e.g. `AssistantAttachment`. */
  resourceName: string;
  /** Expose `GET <basePath>/:id/view-url` returning `{ url }` (disable if a 302 preview route exists instead). */
  includeViewUrl?: boolean;
  overrides?: Partial<RestUploadDeps>;
};

const idParamSchema = z.object({
  id: z.uuid().openapi({ param: { name: "id", in: "path" } }),
});

/**
 * Reusable REST + OpenAPI 3.0.3 direct-to-object-storage upload endpoints.
 * Shares exact storage quota, magic-byte confirmation, and plan resolution with `createUploadRouter`.
 */
export function createRestUploadApp(options: RestUploadRouteOptions) {
  const deps: RestUploadDeps = { ...defaultUploadDeps, ...options.overrides };
  const { basePath, purpose, tag, resourceName, includeViewUrl = false } = options;

  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(apiErrorBody("invalid_request", "Upload request parameters are invalid."), 400);
      }
    },
  });

  const requireSession = async (headers: Headers) => {
    try {
      const session = await deps.getSession(headers);
      return { ok: true as const, session };
    } catch (error) {
      captureRequestError(error, { operation: `${purpose.name}_upload_auth` });
      return { ok: false as const };
    }
  };

  const usageRoute = createRoute({
    method: "get",
    path: `${basePath}/usage`,
    operationId: `get${resourceName}Usage`,
    tags: [tag],
    summary: `Get ${purpose.name} storage usage and quota`,
    security: COOKIE_AUTH_SECURITY,
    responses: {
      200: {
        description: "Current user storage usage and plan limits.",
        content: { "application/json": { schema: StorageUsageSchema } },
      },
      401: {
        description: "Authentication required.",
        content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
      },
      503: {
        description: "Auth or storage service unavailable.",
        content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
      },
    },
  });

  app.openapi(usageRoute, async (c) => {
    c.header("Cache-Control", "private, no-store");
    const authResult = await requireSession(c.req.raw.headers);
    if (!authResult.ok) {
      return c.json(apiErrorBody("auth_unavailable", "Upload access could not be verified."), 503);
    }
    if (!authResult.session) {
      return c.json(apiErrorBody("unauthorized", "Sign in to view upload usage."), 401);
    }
    try {
      const plan = await deps.resolvePlan(authResult.session.user);
      const usage = await deps.store.usage(authResult.session.user.id, purpose, plan);
      return c.json(usage, 200);
    } catch (error) {
      captureRequestError(error, { operation: `${purpose.name}_upload_usage` });
      return c.json(apiErrorBody("storage_unavailable", "Upload usage could not be loaded."), 503);
    }
  });

  const reserveRoute = createRoute({
    method: "post",
    path: `${basePath}/uploads`,
    operationId: `reserve${resourceName}Upload`,
    tags: [tag],
    summary: `Reserve a presigned direct-to-storage PUT upload for ${purpose.name}`,
    description:
      "Cookie-authenticated write endpoint. Native clients must send the API/auth origin in the `Origin` header. Upload file bytes directly to the returned `url` via `PUT` without cookies, then call the confirm endpoint.",
    security: COOKIE_AUTH_SECURITY,
    request: {
      body: {
        required: true,
        content: { "application/json": { schema: ReserveUploadRequestSchema } },
      },
    },
    responses: {
      201: {
        description: "Upload reserved; PUT exact bytes to `url` before `expiresAt`.",
        content: { "application/json": { schema: ReserveUploadResponseSchema } },
      },
      400: {
        description: "Unsupported content type, invalid size, or malformed request.",
        content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
      },
      401: {
        description: "Authentication required.",
        content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
      },
      403: {
        description: "Untrusted origin (CSRF) or storage quota reached.",
        content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
      },
      503: {
        description: "Object storage is disabled or temporarily unavailable.",
        content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
      },
    },
  });

  app.openapi(reserveRoute, async (c) => {
    c.header("Cache-Control", "private, no-store");
    if (!isTrustedCookieMutation(c.req.raw, deps.allowedOrigins())) {
      return c.json(apiErrorBody("untrusted_origin", "Request origin is not allowed."), 403);
    }
    const authResult = await requireSession(c.req.raw.headers);
    if (!authResult.ok) {
      return c.json(apiErrorBody("auth_unavailable", "Upload access could not be verified."), 503);
    }
    if (!authResult.session) {
      return c.json(apiErrorBody("unauthorized", "Sign in to upload files."), 401);
    }
    const input = c.req.valid("json");
    try {
      const plan = await deps.resolvePlan(authResult.session.user);
      const ticket = await deps.store.reserve({
        userId: authResult.session.user.id,
        plan,
        purpose,
        contentType: input.contentType,
        byteLength: input.byteLength,
      });
      return c.json(
        {
          id: ticket.id,
          url: ticket.url,
          headers: ticket.headers,
          expiresAt: ticket.expiresAt.toISOString(),
        },
        201,
      );
    } catch (error) {
      if (error instanceof UploadRefused) {
        if (error.reason === "unavailable") {
          return c.json(
            apiErrorBody("storage_unavailable", "Object storage is not configured on this server."),
            503,
          );
        }
        if (error.reason === "quota") {
          return c.json(
            apiErrorBody("quota_exceeded", "Your storage quota has been reached."),
            403,
          );
        }
        return c.json(
          apiErrorBody(
            error.reason === "size" ? "file_too_large" : "unsupported_media_type",
            error.reason === "size"
              ? "File size exceeds the allowed limit."
              : "File type is not accepted.",
          ),
          400,
        );
      }
      captureRequestError(error, { operation: `${purpose.name}_upload_reserve` });
      return c.json(apiErrorBody("storage_unavailable", "Upload could not be reserved."), 503);
    }
  });

  const confirmRoute = createRoute({
    method: "post",
    path: `${basePath}/{id}/confirm`,
    operationId: `confirm${resourceName}Upload`,
    tags: [tag],
    summary: `Confirm a direct-to-storage upload for ${purpose.name}`,
    description:
      "Verifies object presence, declared size, content type, and file magic bytes in storage. Cookie-authenticated write endpoint requiring a trusted `Origin` header. " +
      `Reference this upload within ${CONFIRMED_DRAFT_MINUTES} minutes of its first confirmation. Unreferenced drafts may then be removed by hourly cleanup.`,
    security: COOKIE_AUTH_SECURITY,
    request: {
      params: idParamSchema,
    },
    responses: {
      200: {
        description: "Upload verified and ready to reference.",
        content: { "application/json": { schema: ConfirmUploadResponseSchema } },
      },
      400: {
        description: "Upload ID invalid or uploaded bytes did not match reservation.",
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
      503: {
        description: "Auth or object storage unavailable.",
        content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
      },
    },
  });

  app.openapi(confirmRoute, async (c) => {
    c.header("Cache-Control", "private, no-store");
    if (!isTrustedCookieMutation(c.req.raw, deps.allowedOrigins())) {
      return c.json(apiErrorBody("untrusted_origin", "Request origin is not allowed."), 403);
    }
    const authResult = await requireSession(c.req.raw.headers);
    if (!authResult.ok) {
      return c.json(apiErrorBody("auth_unavailable", "Upload access could not be verified."), 503);
    }
    if (!authResult.session) {
      return c.json(apiErrorBody("unauthorized", "Sign in to confirm uploads."), 401);
    }
    const { id } = c.req.valid("param");
    try {
      const confirmed = await deps.store.confirm(authResult.session.user.id, purpose, id);
      if (!confirmed) {
        return c.json(
          apiErrorBody("not_uploaded", "Uploaded object could not be verified."),
          400,
        );
      }
      return c.json(confirmed, 200);
    } catch (error) {
      captureRequestError(error, { operation: `${purpose.name}_upload_confirm` });
      return c.json(apiErrorBody("storage_unavailable", "Upload could not be confirmed."), 503);
    }
  });

  if (includeViewUrl) {
    const viewUrlRoute = createRoute({
      method: "get",
      path: `${basePath}/{id}/view-url`,
      operationId: `get${resourceName}ViewUrl`,
      tags: [tag],
      summary: `Get a short-lived signed download URL for an owned ${purpose.name}`,
      security: COOKIE_AUTH_SECURITY,
      request: {
        params: idParamSchema,
      },
      responses: {
        200: {
          description: "Short-lived presigned storage download URL.",
          content: { "application/json": { schema: ViewUrlResponseSchema } },
        },
        400: {
          description: "Invalid attachment ID.",
          content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
        },
        401: {
          description: "Authentication required.",
          content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
        },
        404: {
          description: "Object not found or not owned by caller.",
          content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
        },
        503: {
          description: "Auth or object storage unavailable.",
          content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
        },
      },
    });

    app.openapi(viewUrlRoute, async (c) => {
      c.header("Cache-Control", "private, no-store");
      const authResult = await requireSession(c.req.raw.headers);
      if (!authResult.ok) {
        return c.json(apiErrorBody("auth_unavailable", "Upload access could not be verified."), 503);
      }
      if (!authResult.session) {
        return c.json(apiErrorBody("unauthorized", "Sign in to view files."), 401);
      }
      const { id } = c.req.valid("param");
      try {
        const url = await deps.store.viewUrl(authResult.session.user.id, purpose, id);
        if (!url) {
          return c.json(apiErrorBody("not_found", "Attachment not found."), 404);
        }
        return c.json({ url }, 200);
      } catch (error) {
        captureRequestError(error, { operation: `${purpose.name}_upload_view_url` });
        return c.json(apiErrorBody("storage_unavailable", "Attachment link could not be created."), 503);
      }
    });
  }

  return app;
}
