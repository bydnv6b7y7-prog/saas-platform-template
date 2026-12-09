import type { MastraDBMessage } from "@mastra/core/agent/message-list";
import type { OutputProcessor, ProcessOutputResultArgs } from "@mastra/core/processors";

const PROVISIONAL_PART_TYPES = new Set([
  "text",
  "reasoning",
  "redacted-reasoning",
  "file",
  "source",
  "source-document",
  "source-url",
]);

function stripFailedStepProse(message: MastraDBMessage): {
  changed: boolean;
  message: MastraDBMessage;
} {
  if (
    message.role !== "assistant" ||
    !message.content ||
    typeof message.content !== "object" ||
    !Array.isArray((message.content as { parts?: unknown }).parts)
  ) {
    return { changed: false, message };
  }

  const content = message.content as {
    format?: number;
    parts: Array<Record<string, unknown>>;
    content?: unknown;
    [key: string]: unknown;
  };
  const parts = content.parts;

  let errorIndex = -1;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (parts[i]?.type === "error") {
      errorIndex = i;
      break;
    }
  }
  if (errorIndex < 0) return { changed: false, message };

  // Bound cleanup to the failed step only so completed earlier steps and
  // verified tool-invocation receipts remain intact in thread memory.
  let stepBoundary = errorIndex;
  while (stepBoundary > 0) {
    const prevType =
      typeof parts[stepBoundary - 1]?.type === "string"
        ? (parts[stepBoundary - 1]!.type as string)
        : "";
    if (prevType === "tool-invocation" || prevType === "step-start") {
      break;
    }
    stepBoundary -= 1;
  }

  let removedAny = false;
  const nextParts: Array<Record<string, unknown>> = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const partType = typeof part.type === "string" ? part.type : "";
    if (i >= stepBoundary && i < errorIndex && PROVISIONAL_PART_TYPES.has(partType)) {
      removedAny = true;
      continue;
    }
    nextParts.push(part);
  }

  if (!removedAny) return { changed: false, message };

  const remainingText = nextParts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("");

  const nextContent: Record<string, unknown> = {
    ...content,
    parts: nextParts,
  };
  if (remainingText.length > 0) {
    nextContent.content = remainingText;
  } else {
    delete nextContent.content;
  }

  return {
    changed: true,
    message: {
      ...message,
      content: nextContent as MastraDBMessage["content"],
    },
  };
}

/**
 * Strips partial assistant text from a failed live-streamed step before
 * Mastra's MessageHistory and ObservationalMemory output processors persist it.
 *
 * Runs only when `result.finishReason === "error"` (never on `"stop"`, `"length"`,
 * or user `"aborted"` cancellation). Completed earlier steps and tool receipts
 * are preserved unchanged.
 */
export function createFailedStreamMemoryGuardProcessor(): OutputProcessor<"assistant-failed-stream-memory-guard"> {
  return {
    id: "assistant-failed-stream-memory-guard" as const,
    name: "Assistant Failed Stream Memory Guard",

    async processOutputResult({ messageList, result }: ProcessOutputResultArgs) {
      if (result?.finishReason !== "error") return messageList;

      const responseMessages = messageList.get.response.db();
      if (responseMessages.length === 0) return messageList;

      const changedMessages: MastraDBMessage[] = [];
      for (const msg of responseMessages) {
        const cleaned = stripFailedStepProse(msg);
        if (cleaned.changed) {
          changedMessages.push(cleaned.message);
        }
      }

      if (changedMessages.length > 0) {
        messageList.removeByIds(changedMessages.map((m) => m.id));
        for (const msg of changedMessages) {
          messageList.add(msg, "response", { merge: false });
        }
      }

      return messageList;
    },
  };
}
