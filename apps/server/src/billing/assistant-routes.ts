import { auth } from "@northwind/auth";
import { objectStorage } from "@northwind/api/object-storage";
import { assistantUsageStatusSchema } from "@northwind/billing";
import { BRAND_NAME } from "@northwind/env/brand";
import { copilotUrlAttachmentMimeTypes } from "@northwind/env/copilot";

import { captureRequestError } from "../logging";
import { getCopilotModelStatus } from "../mastra/model";
import {
  ApiErrorEnvelopeSchema,
  COOKIE_AUTH_SECURITY,
  OpenAPIHono,
  apiErrorBody,
  createRoute,
  namedSchema,
} from "../openapi/common";
import {
  getAssistantAccess,
  getAssistantUsage,
  type AssistantAccess,
  type AssistantPrincipal,
} from "./assistant-access";
import { getAssistantSubscriptionAllowance } from "./subscription-assistant";

type AssistantUsageDependencies = {
  getSession: (headers: Headers) => Promise<{ user: AssistantPrincipal } | null>;
  getAccess: (principal: AssistantPrincipal) => Promise<AssistantAccess>;
  getUsage: typeof getAssistantUsage;
  getAllowance: typeof getAssistantSubscriptionAllowance;
  isConfigured: () => boolean;
  getAttachmentMimeTypes: () => readonly string[];
};

const defaultDependencies: AssistantUsageDependencies = {
  getSession: (headers) => auth.api.getSession({ headers }),
  getAccess: getAssistantAccess,
  getUsage: getAssistantUsage,
  getAllowance: getAssistantSubscriptionAllowance,
  isConfigured: () => getCopilotModelStatus().configured,
  getAttachmentMimeTypes: () => {
    if (!objectStorage) return [];
    const status = getCopilotModelStatus();
    if (!status.configured) return [];
    return copilotUrlAttachmentMimeTypes(status.provider);
  },
};

const AssistantUsageStatusResponseSchema = namedSchema(
  "AssistantUsageStatus",
  assistantUsageStatusSchema,
);

const getAssistantUsageRoute = createRoute({
  method: "get",
  path: "/api/assistant/usage",
  operationId: "getAssistantUsage",
  tags: ["Assistant"],
  summary: "Fetch signed-in user's AI assistant quota, monthly allowance, and supported attachment MIME types",
  security: COOKIE_AUTH_SECURITY,
  responses: {
    200: {
      description: "Assistant quota and capability projection.",
      content: { "application/json": { schema: AssistantUsageStatusResponseSchema } },
    },
    401: {
      description: "Authentication required.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    503: {
      description: "Usage state temporarily unavailable.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

export function createAssistantUsageApp(
  overrides: Partial<AssistantUsageDependencies> = {},
) {
  const dependencies = { ...defaultDependencies, ...overrides };
  const app = new OpenAPIHono();

  app.openapi(getAssistantUsageRoute, async (c) => {
    c.header("Cache-Control", "private, no-store");
    try {
      const session = await dependencies.getSession(c.req.raw.headers);
      if (!session) {
        return c.json(
          apiErrorBody("unauthorized", `Sign in to use ${BRAND_NAME} AI.`),
          401,
        );
      }
      const access = await dependencies.getAccess(session.user);
      const [usage, allowance] = await Promise.all([
        dependencies.getUsage(session.user.id, access),
        dependencies.getAllowance(session.user.id, access),
      ]);
      const configured = dependencies.isConfigured();
      // Subscription monthly points are text-only; object storage must also be configured.
      const attachmentMimeTypes =
        configured && !allowance ? [...dependencies.getAttachmentMimeTypes()] : [];
      return c.json(
        {
          ...usage,
          configured,
          ...(attachmentMimeTypes.length > 0 && { attachmentMimeTypes }),
          ...(allowance && { monthlyAllowance: allowance }),
        },
        200,
      );
    } catch (error) {
      captureRequestError(error, { operation: "assistant_usage" });
      return c.json(
        apiErrorBody("assistant_usage_unavailable", "Assistant usage could not be loaded."),
        503,
      );
    }
  });

  return app;
}

export const assistantUsageApp = createAssistantUsageApp();
