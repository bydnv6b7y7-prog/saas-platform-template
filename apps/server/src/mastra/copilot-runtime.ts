import { auth } from "@northwind/auth";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { MastraAgent } from "@ag-ui/mastra";
import {
  CopilotRuntime,
  createCopilotHonoHandler,
} from "@copilotkit/runtime/v2";
import { Hono } from "hono";

import {
  getAssistantAccess,
  releaseAssistantRun,
  reserveAssistantRun,
  type AssistantAccess,
  type AssistantPrincipal,
} from "../billing/assistant-access";
import { checkSubscriptionRun } from "../billing/subscription-assistant";
import { captureRequestError } from "../logging";
import { agUiAgentRunner } from "./agent-runner";
import { validateRunAttachments } from "./attachment-refs";
import { ASSISTANT_AGENT_ID } from "@northwind/product/assistant-contracts";

import { COPILOT_RUNTIME_PATH } from "./constants";
import { mastra } from "./index";
import { getCopilotModelStatus } from "./model";
import { createUserRequestContext, subscriptionAssistantContext } from "./request-context";
import { redactMastraRunErrors, withTypedStreamErrors } from "./run-lifecycle";
import {
  assistantRunQuotaContext,
  copilotUserContext,
  scopedAssistantThreadId,
  UserScopedAgentRunner,
} from "./user-scoped-runner";
import { BRAND_NAME } from "@northwind/env/brand";

type LocalMastraAgentConfig = ConstructorParameters<typeof MastraAgent>[0];
type RuntimeAgent = Parameters<UserScopedAgentRunner["run"]>[0]["agent"];
type CopilotRuntimeEnv = {
  Variables: {
    assistantAccess: AssistantAccess;
    assistantUserId: string;
  };
};

type CopilotRuntimeDependencies = {
  resolvePrincipal: (request: Request) => Promise<AssistantPrincipal | null>;
  getAccess: typeof getAssistantAccess;
  getModelStatus: typeof getCopilotModelStatus;
  reserveRun: typeof reserveAssistantRun;
  releaseRun: typeof releaseAssistantRun;
  checkSubscriptionRun?: typeof checkSubscriptionRun;
  isPageToolContinuation: (
    request: Request,
    userId: string,
  ) => Promise<boolean>;
};

async function resolvePrincipal(
  request: Request,
): Promise<AssistantPrincipal | null> {
  const session = await auth.api.getSession({ headers: request.headers });
  return session?.session.impersonatedBy ? null : session?.user ?? null;
}

function fail(
  status: 400 | 401 | 429 | 503,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): Response {
  return Response.json({ error: code, message, ...details }, { status });
}

function agentsForRequest() {
  const userId = copilotUserContext.getStore();
  if (!userId) throw fail(401, "unauthorized", `Sign in to use the ${BRAND_NAME} assistant.`);

  const requestContext = createUserRequestContext(userId);

  const modelStatus = getCopilotModelStatus();

  const agent = new MastraAgent({
    agent: withTypedStreamErrors(mastra.getAgent(ASSISTANT_AGENT_ID)),
    agentId: ASSISTANT_AGENT_ID,
    resourceId: userId,
    // The browser supplies page context. The server owns the assistant's instructions.
    runGuidance: false,
    requestContext: requestContext as LocalMastraAgentConfig["requestContext"],
    tracingOptions: {
      metadata: {
        transport: "copilotkit-ag-ui",
        modelProvider: modelStatus.provider,
        modelId: modelStatus.model,
      },
    },
  });

  return {
    // Bun's AG-UI peer instances declare separate private AbstractAgent fields.
    [ASSISTANT_AGENT_ID]: agent.use(redactMastraRunErrors) as unknown as RuntimeAgent,
  };
}

async function isPageToolContinuation(
  request: Request,
  userId: string,
): Promise<boolean> {
  let input;
  try {
    input = RunAgentInputSchema.parse(await request.clone().json());
  } catch {
    return false;
  }
  const message = input.messages.at(-1);
  if (!message || message.role !== "tool") return false;

  return agUiAgentRunner.hasPendingPageToolCall(
    scopedAssistantThreadId(userId, input.threadId),
    message.toolCallId,
  );
}

const runtime = new CopilotRuntime({
  agents: agentsForRequest,
  forwardHeaders: {
    deny: ["authorization", "cookie"],
    denyPrefixes: ["x-"],
  },
  exposeMemoryRoutes: false,
  runner: new UserScopedAgentRunner(agUiAgentRunner),
});

const agUiRuntimeApp = createCopilotHonoHandler({
  runtime,
  basePath: COPILOT_RUNTIME_PATH,
  mode: "multi-route",
});

const defaultDependencies: CopilotRuntimeDependencies = {
  resolvePrincipal,
  getAccess: getAssistantAccess,
  getModelStatus: getCopilotModelStatus,
  reserveRun: reserveAssistantRun,
  releaseRun: releaseAssistantRun,
  isPageToolContinuation,
  checkSubscriptionRun,
};

// The SDK dispatches by URL suffix and also exposes provider-backed suggestions. Only
// canonical routes used by this application may reach it or the run middleware.
function publicCopilotRoute(request: Request): boolean {
  const path = new URL(request.url).pathname;
  if (request.method === "GET") return path === `${COPILOT_RUNTIME_PATH}/info`;
  if (request.method !== "POST") return false;
  const agentPath = `${COPILOT_RUNTIME_PATH}/agent/${ASSISTANT_AGENT_ID}/`;
  if (!path.startsWith(agentPath)) return false;
  const operation = path.slice(agentPath.length);
  return operation === "run" || operation === "connect" || /^stop\/[A-Za-z0-9._~-]+$/.test(operation);
}

export function createCopilotRuntimeApp(
  dependencies: CopilotRuntimeDependencies = defaultDependencies,
  downstream: Hono = agUiRuntimeApp,
) {
  const app = new Hono<CopilotRuntimeEnv>();
  app.use(`${COPILOT_RUNTIME_PATH}/*`, async (c, next) => {
    if (c.req.method === "OPTIONS") return c.body(null, 204);
    if (!publicCopilotRoute(c.req.raw)) return c.notFound();

    let principal: AssistantPrincipal | null;
    try {
      principal = await dependencies.resolvePrincipal(c.req.raw);
    } catch (error) {
      captureRequestError(error, { operation: "assistant_auth" });
      return fail(503, "auth_unavailable", "Assistant access could not be verified.");
    }
    if (!principal) {
      return fail(401, "unauthorized", `Sign in to use the ${BRAND_NAME} assistant.`);
    }
    const userId = principal.id;

    let assistantAccess: AssistantAccess;
    try {
      assistantAccess = await dependencies.getAccess(principal);
    } catch (error) {
      captureRequestError(error, { operation: "assistant_entitlement" });
      return fail(503, "billing_unavailable", "Assistant access could not be verified.");
    }

    const modelStatus = dependencies.getModelStatus();
    if (!modelStatus.configured) {
      return fail(503, "copilot_unconfigured", "The assistant is not configured.");
    }

    c.set("assistantUserId", userId);
    c.set("assistantAccess", assistantAccess);
    return copilotUserContext.run(userId, next);
  });
  app.use(`${COPILOT_RUNTIME_PATH}/agent/:agentId/run`, async (c, next) => {
    const parsed = RunAgentInputSchema.safeParse(
      await c.req.raw.clone().json().catch(() => null),
    );
    if (parsed.success) {
      const attachmentError = validateRunAttachments(parsed.data.messages);
      if (attachmentError) {
        return fail(attachmentError.status, attachmentError.code, attachmentError.message);
      }
    }
    return next();
  });
  app.use(`${COPILOT_RUNTIME_PATH}/agent/:agentId/run`, async (c, next) => {
    let meter: Awaited<ReturnType<typeof checkSubscriptionRun>>;
    try {
      meter = await (dependencies.checkSubscriptionRun ?? checkSubscriptionRun)(
        c.req.raw, c.get("assistantUserId"), c.get("assistantAccess"),
      );
    } catch (error) {
      captureRequestError(error, { operation: "subscription_assistant_access" });
      return fail(503, "billing_unavailable", "Subscription points could not be verified.");
    }
    if (meter instanceof Response) return meter;
    if (!meter) return next();
    return subscriptionAssistantContext.run(meter, next);
  });
  app.use(
    `${COPILOT_RUNTIME_PATH}/agent/:agentId/run`,
    async (c, next) => {
      try {
        if (
          await dependencies.isPageToolContinuation(
            c.req.raw,
            c.get("assistantUserId"),
          )
        ) {
          return next();
        }
      } catch (error) {
        captureRequestError(error, {
          operation: "assistant_continuation_verification",
        });
        return fail(
          503,
          "assistant_unavailable",
          "Assistant continuation could not be verified.",
        );
      }

      let decision: Awaited<ReturnType<typeof reserveAssistantRun>>;
      try {
        decision = await dependencies.reserveRun(
          c.get("assistantUserId"),
          c.get("assistantAccess"),
        );
      } catch (error) {
        captureRequestError(error, { operation: "assistant_usage_reservation" });
        return fail(
          503,
          "assistant_unavailable",
          "Assistant usage could not be recorded.",
        );
      }
      if (!decision.allowed) {
        const daily = decision.reason === "daily";
        return fail(
          429,
          "assistant_limit_reached",
          daily
            ? `The daily ${BRAND_NAME} AI limit has been reached.`
            : `${BRAND_NAME} AI is receiving requests too quickly.`,
          {
            limit: decision.reason,
            plan: c.get("assistantAccess").plan,
            resetAt: decision.resetAt,
          },
        );
      }

      let refundPromise: Promise<void> | null = null;
      const refund = () => {
        refundPromise ??= dependencies.releaseRun(decision.reservation);
        return refundPromise;
      };
      try {
        await assistantRunQuotaContext.run({ refund }, next);
        const response = c.res;
        if (!response.ok) {
          await refund().catch(() => undefined);
        }
        return response;
      } catch (error) {
        await refund().catch(() => undefined);
        throw error;
      }
    },
  );
  app.route("/", downstream);
  return app;
}

export const copilotRuntimeApp = createCopilotRuntimeApp();
