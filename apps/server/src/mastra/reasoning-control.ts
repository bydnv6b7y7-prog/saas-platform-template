import type { CopilotModelSelection } from "@northwind/env/copilot";
import { ASSISTANT_PAGE_TOOL_NAMES } from "@northwind/product/assistant-contracts";
import type { MastraDBMessage } from "@mastra/core/agent/message-list";
import type { InputProcessor, ProcessInputStepArgs } from "@mastra/core/processors";

import { copilotProviderOptions, getCopilotModelStatus } from "./model";

const PAGE_TOOL_NAME_SET = new Set<string>(ASSISTANT_PAGE_TOOL_NAMES);

type ReasoningControlDeps = {
  getModelSelection?: () => Pick<CopilotModelSelection, "provider" | "model">;
};

function stripHistoricalReasoningParts(
  messages: readonly MastraDBMessage[],
): { changed: boolean; messages: MastraDBMessage[] } {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex <= 0) {
    return { changed: false, messages: [...messages] };
  }

  let anyChanged = false;
  const nextMessages: MastraDBMessage[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (
      i >= lastUserIndex ||
      msg.role !== "assistant" ||
      !msg.content ||
      typeof msg.content !== "object" ||
      !Array.isArray((msg.content as Record<string, unknown>).parts)
    ) {
      nextMessages.push(msg);
      continue;
    }

    const parts = (msg.content as { parts: unknown[] }).parts;
    const filtered = parts.filter((part) => {
      if (!part || typeof part !== "object") return true;
      const pType = (part as { type?: unknown }).type;
      return pType !== "reasoning" && pType !== "redacted-reasoning";
    });

    if (filtered.length !== parts.length) {
      anyChanged = true;
      nextMessages.push({
        ...msg,
        content: {
          ...msg.content,
          parts: filtered as MastraDBMessage["content"]["parts"],
        },
      });
    } else {
      nextMessages.push(msg);
    }
  }

  return { changed: anyChanged, messages: nextMessages };
}

function isToolInvocationFailure(inv: {
  result?: unknown;
  isError?: unknown;
}): boolean {
  if (inv.isError === true) return true;
  let parsed: unknown = inv.result;
  if (typeof parsed === "string") {
    const trimmed = parsed.trim();
    if (trimmed.startsWith("{")) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = undefined;
      }
    }
  }
  return Boolean(
    parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as { ok?: unknown }).ok === false,
  );
}

function isSimplePostPageToolSummaryStep(
  messages: readonly MastraDBMessage[],
): boolean {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex < 0 || lastUserIndex === messages.length - 1) return false;

  let sawPageToolResult = false;
  for (let i = lastUserIndex + 1; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || !msg.content || typeof msg.content !== "object") continue;
    const parts = (msg.content as { parts?: unknown[] }).parts;
    if (!Array.isArray(parts)) continue;

    for (const rawPart of parts) {
      if (!rawPart || typeof rawPart !== "object") continue;
      const part = rawPart as Record<string, unknown>;
      if (part.type !== "tool-invocation") continue;
      const inv = (part.toolInvocation ?? part) as {
        state?: unknown;
        toolName?: unknown;
        result?: unknown;
        isError?: unknown;
      };
      if (inv.state !== "result") return false;
      if (typeof inv.toolName !== "string" || !PAGE_TOOL_NAME_SET.has(inv.toolName)) {
        return false;
      }
      if (isToolInvocationFailure(inv)) {
        // Let the model think through validation/tool errors before retrying.
        return false;
      }
      sawPageToolResult = true;
    }
  }

  return sawPageToolResult;
}

/**
 * Keeps multi-turn internal thinking bounded and cost-safe:
 * 1) Strips historical `reasoning` parts prior to the latest user turn (prevents
 *    multi-turn token accumulation while keeping current-turn interleaved tool reasoning intact).
 * 2) Disables thinking on trivial post-page-tool summary continuations once UI tools succeeded.
 */
export function createReasoningControlProcessor(
  deps: ReasoningControlDeps = {},
): InputProcessor<"assistant-reasoning-control"> {
  return {
    id: "assistant-reasoning-control" as const,
    name: "Assistant Reasoning Control",

    async processInputStep({
      messages,
      providerOptions,
    }: ProcessInputStepArgs) {
      const selection = deps.getModelSelection?.() ?? getCopilotModelStatus();
      const pruned = stripHistoricalReasoningParts(messages);

      let nextProviderOptions: ProcessInputStepArgs["providerOptions"];
      if (
        (selection.provider === "deepseek" || selection.provider === "openrouter") &&
        isSimplePostPageToolSummaryStep(messages)
      ) {
        const offOpts = copilotProviderOptions(selection.provider, {
          disableReasoning: true,
        });
        if (offOpts) {
          const providerKey = selection.provider;
          const existingProvider =
            providerOptions?.[providerKey] &&
            typeof providerOptions[providerKey] === "object" &&
            !Array.isArray(providerOptions[providerKey])
              ? (providerOptions[providerKey] as Record<string, unknown>)
              : undefined;
          const cleanedExisting =
            providerKey === "deepseek" && existingProvider
              ? (({ reasoningEffort: _removed, ...rest }) => rest)(existingProvider)
              : existingProvider;
          const patchProvider = offOpts[providerKey] as Record<string, unknown>;
          nextProviderOptions = {
            ...(providerOptions ?? {}),
            [providerKey]: {
              ...(cleanedExisting ?? {}),
              ...patchProvider,
            },
          } as ProcessInputStepArgs["providerOptions"];
        }
      }

      if (!pruned.changed && !nextProviderOptions) return undefined;
      return {
        ...(pruned.changed ? { messages: pruned.messages } : {}),
        ...(nextProviderOptions ? { providerOptions: nextProviderOptions } : {}),
      };
    },
  };
}
