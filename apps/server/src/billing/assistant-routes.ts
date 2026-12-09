import { auth } from "@northwind/auth";
import { objectStorage } from "@northwind/api/object-storage";
import { copilotUrlAttachmentMimeTypes } from "@northwind/env/copilot";
import { Hono } from "hono";

import { captureRequestError } from "../logging";
import { getCopilotModelStatus } from "../mastra/model";
import {
  getAssistantAccess,
  getAssistantUsage,
  type AssistantAccess,
  type AssistantPrincipal,
} from "./assistant-access";
import { BRAND_NAME } from "@northwind/env/brand";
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

export function createAssistantUsageApp(
  overrides: Partial<AssistantUsageDependencies> = {},
) {
  const dependencies = { ...defaultDependencies, ...overrides };
  return new Hono().get("/api/assistant/usage", async (c) => {
    c.header("Cache-Control", "private, no-store");
    try {
      const session = await dependencies.getSession(c.req.raw.headers);
      if (!session) {
        return c.json(
          { error: { code: "unauthorized", message: `Sign in to use ${BRAND_NAME} AI.` } },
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
      return c.json({
        ...usage,
        configured,
        ...(attachmentMimeTypes.length > 0 && { attachmentMimeTypes }),
        ...(allowance && { monthlyAllowance: allowance }),
      });
    } catch (error) {
      captureRequestError(error, { operation: "assistant_usage" });
      return c.json(
        {
          error: {
            code: "assistant_usage_unavailable",
            message: "Assistant usage could not be loaded.",
          },
        },
        503,
      );
    }
  });
}

export const assistantUsageApp = createAssistantUsageApp();
