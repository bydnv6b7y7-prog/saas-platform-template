import { auth } from "@northwind/auth";
import { userObjects } from "@northwind/api/user-objects";
import {
  ASSISTANT_ATTACHMENT_PATH_PREFIX,
  assistantAttachments,
} from "@northwind/product/assistant-contracts";
import { Hono } from "hono";
import { ZodError, z } from "zod";

import { captureRequestError } from "../logging";

type AttachmentSession = {
  user: {
    id: string;
  };
};

export type AssistantAttachmentRouteDeps = {
  getSession: (headers: Headers) => Promise<AttachmentSession | null>;
  getViewUrl: (userId: string, id: string) => Promise<string | null>;
};

const attachmentIdSchema = z.uuid();

function errorResponse(
  status: 400 | 401 | 404 | 503,
  code: string,
  message: string,
) {
  return Response.json({ error: { code, message } }, { status });
}

const defaultDeps: AssistantAttachmentRouteDeps = {
  getSession: (headers) => auth.api.getSession({ headers }),
  getViewUrl: (userId, id) => userObjects.viewUrl(userId, assistantAttachments, id),
};

/**
 * Authenticated browser preview/download route for chat attachments.
 * Verifies session + object ownership, then issues a 302 redirect to a short-lived
 * presigned storage URL so zero file bytes pass through API server memory.
 */
export function createAssistantAttachmentApp(
  overrides: Partial<AssistantAttachmentRouteDeps> = {},
) {
  const deps: AssistantAttachmentRouteDeps = { ...defaultDeps, ...overrides };
  const app = new Hono();

  app.get(`${ASSISTANT_ATTACHMENT_PATH_PREFIX}/:id`, async (c) => {
    let session: AttachmentSession | null;
    try {
      session = await deps.getSession(c.req.raw.headers);
    } catch (error) {
      captureRequestError(error, { operation: "assistant_attachment_auth" });
      return errorResponse(503, "auth_unavailable", "Attachment access could not be verified.");
    }
    if (!session) {
      return errorResponse(401, "unauthorized", "Sign in to view assistant attachments.");
    }

    let attachmentId: string;
    try {
      attachmentId = attachmentIdSchema.parse(c.req.param("id"));
    } catch (error) {
      if (error instanceof ZodError) {
        return errorResponse(400, "invalid_request", "Attachment ID is invalid.");
      }
      throw error;
    }

    let signedUrl: string | null;
    try {
      signedUrl = await deps.getViewUrl(session.user.id, attachmentId);
    } catch (error) {
      captureRequestError(error, { operation: "assistant_attachment_view" });
      return errorResponse(503, "storage_unavailable", "Attachment could not be loaded.");
    }
    if (!signedUrl) {
      return errorResponse(404, "attachment_not_found", "Attachment not found.");
    }

    return new Response(null, {
      status: 302,
      headers: {
        Location: signedUrl,
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Resource-Policy": "same-site",
      },
    });
  });

  return app;
}

export const assistantAttachmentApp = createAssistantAttachmentApp();
