import { env } from "@northwind/env/server";
import type { CopilotModelSelection } from "@northwind/env/copilot";
import type { RequestContext } from "@mastra/core/request-context";
import { environmentApiKey, getCopilotModelStatus } from "./model-status";
import { subscriptionModelFromContext } from "../billing/subscription-assistant";

import { createOpenAI } from "@ai-sdk/openai";
import type { MastraModelConfig } from "@mastra/core/llm";
import { IDENTIFIER_PREFIX } from "@northwind/env/brand";

export { getCopilotModelStatus } from "./model-status";

/** Keep private chain-of-thought out of DeepSeek runs; users see verified run stages instead. */
export function copilotProviderOptions(
  provider: CopilotModelSelection["provider"],
) {
  return provider === "deepseek"
    ? { deepseek: { thinking: { type: "disabled" as const } } }
    : undefined;
}

/** Mastra resolves this DynamicArgument for every agent run. */
export function assistantModel({ requestContext }: { requestContext: Pick<RequestContext, "getRaw"> }): MastraModelConfig {
  const subscriptionModel = subscriptionModelFromContext(requestContext);
  if (subscriptionModel) return subscriptionModel;
  const runtime = getCopilotModelStatus();
  const apiKey = environmentApiKey();
  if (!runtime.configured || !apiKey) {
    throw new Error("Copilot model is not configured.");
  }
  if (runtime.routerModelId) {
    return {
      id: runtime.routerModelId as `${string}/${string}`,
      apiKey,
    };
  }

  const provider = createOpenAI({
    apiKey,
    ...(env.LLM_BASE_URL ? { baseURL: env.LLM_BASE_URL } : {}),
    name: `${IDENTIFIER_PREFIX}-llm`,
  });
  return provider.chat(runtime.model);
}
