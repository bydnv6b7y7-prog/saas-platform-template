import { env } from "@northwind/env/server";
import type { CopilotModelSelection } from "@northwind/env/copilot";
import type { Mastra } from "@mastra/core";
import type { RequestContext } from "@mastra/core/request-context";
import { createOpenAI } from "@ai-sdk/openai";
import { resolveModelConfig, type MastraModelConfig } from "@mastra/core/llm";
import { IDENTIFIER_PREFIX } from "@northwind/env/brand";

import { subscriptionModelFromContext } from "../billing/subscription-assistant";
import { guardAssistantModel } from "./model-protocol";
import { environmentApiKey, getCopilotModelStatus } from "./model-status";

export { getCopilotModelStatus } from "./model-status";

/** Keep private chain-of-thought out of DeepSeek runs; optionally disable OpenRouter reasoning on trivial continuations. */
export function copilotProviderOptions(
  provider: CopilotModelSelection["provider"],
  options?: { disableReasoning?: boolean },
) {
  if (provider === "deepseek") {
    return { deepseek: { thinking: { type: "disabled" as const } } };
  }
  if (provider === "openrouter" && options?.disableReasoning) {
    return { openrouter: { reasoning: { enabled: false, exclude: true } } };
  }
  return undefined;
}

function configuredModel(): MastraModelConfig {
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

/** Mastra resolves this DynamicArgument for every agent run. */
export async function assistantModel({
  requestContext,
  mastra,
}: {
  requestContext: Pick<RequestContext, "getRaw">;
  mastra?: Mastra;
}): Promise<MastraModelConfig> {
  const subscriptionModel = subscriptionModelFromContext(requestContext);
  const resolved = subscriptionModel
    ? await resolveModelConfig(subscriptionModel, undefined, mastra)
    : await resolveModelConfig(configuredModel(), undefined, mastra);
  if (resolved.specificationVersion === "v1") {
    throw new Error("Unsupported assistant model interface.");
  }
  return guardAssistantModel(resolved as never);
}
