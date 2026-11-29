import { env } from "@northwind/env/server";
import { resolveCopilotModelSelection, type CopilotModelSelection } from "@northwind/env/copilot";

const environmentCopilotModelSelection = resolveCopilotModelSelection({
  provider: env.COPILOT_MODEL_PROVIDER,
  model: env.COPILOT_MODEL,
  deepseekApiKey: env.DEEPSEEK_API_KEY,
  openrouterApiKey: env.OPENROUTER_API_KEY,
  llmApiKey: env.LLM_API_KEY,
  llmBaseUrl: env.LLM_BASE_URL,
  llmModel: env.LLM_MODEL,
});

export function environmentApiKey(): string | undefined {
  if (environmentCopilotModelSelection.provider === "deepseek") {
    return env.DEEPSEEK_API_KEY;
  }
  if (environmentCopilotModelSelection.provider === "openrouter") {
    return env.OPENROUTER_API_KEY;
  }
  return env.LLM_API_KEY;
}

export function getCopilotModelStatus(): CopilotModelSelection {
  return { ...environmentCopilotModelSelection };
}
