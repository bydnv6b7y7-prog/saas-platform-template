import { auth } from "@northwind/auth";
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
};

const defaultDependencies: AssistantUsageDependencies = {
  getSession: (headers) => auth.api.getSession({ headers }),
  getAccess: getAssistantAccess,
  getUsage: getAssistantUsage,
  getAllowance: getAssistantSubscriptionAllowance,
  isConfigured: () => getCopilotModelStatus().configured,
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
      return c.json({ ...usage, configured: dependencies.isConfigured(), ...(allowance && { monthlyAllowance: allowance }) });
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
