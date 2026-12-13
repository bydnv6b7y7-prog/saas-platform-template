import { auth } from "@northwind/auth";
import { userObjects } from "@northwind/api/user-objects";
import {
  ASSISTANT_ATTACHMENT_PATH_PREFIX,
  assistantAttachments,
} from "@northwind/product/assistant-contracts";

import { captureRequestError } from "../logging";
import {
  ApiErrorEnvelopeSchema,
  COOKIE_AUTH_SECURITY,
  OpenAPIHono,
  apiErrorBody,
  createRoute,
  z,
} from "../openapi/common";
import {
  createRestUploadApp,
  type RestUploadDeps,
} from "../openapi/upload-routes";

type AttachmentSession = {
  user: {
    id: string;
    role?: string | null;
  };
};

type AssistantAttachmentRouteDeps = {
  getSession: (headers: Headers) => Promise<AttachmentSession | null>;
  getViewUrl: (userId: string, id: string) => Promise<string | null>;
  uploadOverrides?: Partial<RestUploadDeps>;
};

const attachmentIdParamSchema = z.object({
  id: z.uuid().openapi({ param: { name: "id", in: "path" } }),
});

const defaultDeps: AssistantAttachmentRouteDeps = {
  getSession: (headers) => auth.api.getSession({ headers }),
  getViewUrl: (userId, id) => userObjects.viewUrl(userId, assistantAttachments, id),
};

const getAssistantAttachmentRoute = createRoute({
  method: "get",
  path: `${ASSISTANT_ATTACHMENT_PATH_PREFIX}/{id}`,
  operationId: "getAssistantAttachment",
  tags: ["Assistant"],
  summary: "Redirect to a short-lived signed storage URL for an owned chat attachment",
  description:
    "Verifies the Better Auth session cookie and ownership, then responds with `302 Found` pointing to object storage (zero bytes pass through API server memory). Native clients should cache downloaded images by attachment UUID, not the signed redirect URL.",
  security: COOKIE_AUTH_SECURITY,
  request: {
    params: attachmentIdParamSchema,
  },
  responses: {
    302: {
      description: "Temporary redirect to short-lived presigned object storage URL.",
      headers: z.object({
        Location: z.string(),
      }),
    },
    400: {
      description: "Attachment ID is invalid.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: "Authentication required.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    404: {
      description: "Attachment not found or not owned by caller.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    503: {
      description: "Auth or object storage unavailable.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

/**
 * Authenticated chat attachment REST API:
 * - `GET  /api/assistant/attachments/usage`
 * - `POST /api/assistant/attachments/uploads` (reserve presigned R2 PUT)
 * - `POST /api/assistant/attachments/{id}/confirm` (verify magic bytes & size)
 * - `GET  /api/assistant/attachments/{id}` (302 redirect to presigned R2 GET)
 */
export function createAssistantAttachmentApp(
  overrides: Partial<AssistantAttachmentRouteDeps> = {},
) {
  const deps: AssistantAttachmentRouteDeps = { ...defaultDeps, ...overrides };
  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(apiErrorBody("invalid_request", "Attachment ID is invalid."), 400);
      }
    },
  });

  // Register `/usage`, `/uploads`, and `/{id}/confirm` BEFORE `/{id}` so `/usage` never matches `{id}`.
  app.route(
    "/",
    createRestUploadApp({
      basePath: ASSISTANT_ATTACHMENT_PATH_PREFIX,
      purpose: assistantAttachments,
      tag: "Assistant",
      resourceName: "AssistantAttachment",
      includeViewUrl: false,
      overrides: {
        ...(overrides.getSession ? { getSession: overrides.getSession } : {}),
        ...deps.uploadOverrides,
      },
    }),
  );

  app.openapi(getAssistantAttachmentRoute, async (c) => {
    let session: AttachmentSession | null;
    try {
      session = await deps.getSession(c.req.raw.headers);
    } catch (error) {
      captureRequestError(error, { operation: "assistant_attachment_auth" });
      return c.json(
        apiErrorBody("auth_unavailable", "Attachment access could not be verified."),
        503,
      );
    }
    if (!session) {
      return c.json(
        apiErrorBody("unauthorized", "Sign in to view assistant attachments."),
        401,
      );
    }

    const { id: attachmentId } = c.req.valid("param");

    let signedUrl: string | null;
    try {
      signedUrl = await deps.getViewUrl(session.user.id, attachmentId);
    } catch (error) {
      captureRequestError(error, { operation: "assistant_attachment_view" });
      return c.json(
        apiErrorBody("storage_unavailable", "Attachment could not be loaded."),
        503,
      );
    }
    if (!signedUrl) {
      return c.json(
        apiErrorBody("attachment_not_found", "Attachment not found."),
        404,
      );
    }

    return new Response(null, {
      status: 302,
      headers: {
        Location: signedUrl,
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Resource-Policy": "same-site",
      },
    }) as never;
  });

  return app;
}

export const assistantAttachmentApp = createAssistantAttachmentApp();
