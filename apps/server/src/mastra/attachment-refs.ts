import type { RunAgentInput } from "@ag-ui/core";
import { env } from "@northwind/env/server";
import { extractAssistantAttachmentId } from "@northwind/product/assistant-contracts";

export function assistantAttachmentOrigins(): string[] {
  const allowedOrigins: string[] = [];
  for (const candidate of [env.BETTER_AUTH_URL, env.CORS_ORIGIN]) {
    try {
      const origin = new URL(candidate).origin;
      if (!allowedOrigins.includes(origin)) allowedOrigins.push(origin);
    } catch {
      // Ignore malformed origin entries.
    }
  }
  return allowedOrigins;
}

export function assistantAttachmentIds(
  messages: readonly unknown[],
  allowedOrigins: readonly string[] = assistantAttachmentOrigins(),
): string[] {
  const ids = new Set<string>();
  for (const message of messages) {
    const item = message as { role?: string; content?: unknown };
    if (item?.role !== "user" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (
        (part?.type !== "image" && part?.type !== "document") ||
        part.source?.type !== "url" ||
        typeof part.source.value !== "string"
      ) {
        continue;
      }
      const id = extractAssistantAttachmentId(part.source.value, allowedOrigins);
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

export type RunAttachmentValidationError = {
  status: 400;
  code: "inline_attachments_unsupported" | "unsupported_attachment";
  message: string;
};

/**
 * Enforces the zero-base64 and first-party storage invariant at the AG-UI run boundary:
 * every non-text attachment must reference an uploaded `/api/assistant/attachments/<uuid>` URL.
 */
export function validateRunAttachments(
  messages: RunAgentInput["messages"],
  allowedOrigins: readonly string[] = assistantAttachmentOrigins(),
): RunAttachmentValidationError | undefined {
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!part || typeof part !== "object" || !("source" in part)) continue;
      const source = part.source;
      if (
        source.type === "data" ||
        (source.type === "url" && /^data:/i.test(source.value.trim()))
      ) {
        return {
          status: 400,
          code: "inline_attachments_unsupported",
          message:
            "Inline base64 attachments are not supported. Upload files through object storage.",
        };
      }
      if (
        (part.type !== "image" && part.type !== "document") ||
        source.type !== "url" ||
        !extractAssistantAttachmentId(source.value, allowedOrigins)
      ) {
        return {
          status: 400,
          code: "unsupported_attachment",
          message: "Only uploaded assistant attachments are supported.",
        };
      }
    }
  }
  return undefined;
}
