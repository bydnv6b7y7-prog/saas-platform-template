import { userObjects } from "@northwind/api/user-objects";
import {
  copilotUrlAttachmentMimeTypes,
  type CopilotModelProvider,
} from "@northwind/env/copilot";
import {
  assistantAttachments,
  extractAssistantAttachmentId,
} from "@northwind/product/assistant-contracts";
import type { MastraDBMessage } from "@mastra/core/agent/message-list";
import type {
  InputProcessor,
  OutputProcessor,
  ProcessInputStepArgs,
  ProcessOutputResultArgs,
} from "@mastra/core/processors";
import { MASTRA_RESOURCE_ID_KEY } from "@mastra/core/request-context";

import { assistantAttachmentOrigins } from "./attachment-refs";
import { getCopilotModelStatus } from "./model";

export type ResolvedAttachmentUrl = {
  url: string;
  contentType: string;
  byteLength: number;
};

type AttachmentHydrationDeps = {
  resolveAttachment: (userId: string, id: string) => Promise<ResolvedAttachmentUrl | null>;
  allowedOrigins: readonly string[];
  getModelProvider: () => CopilotModelProvider;
};

const RESTORE_URL_BY_CONTEXT = new WeakMap<object, Map<string, string>>();
const RESTORE_PART_BY_CONTEXT = new WeakMap<object, Map<string, Record<string, unknown>>>();
const CACHE_BY_CONTEXT = new WeakMap<object, Map<string, ResolvedAttachmentUrl | null>>();

function getOrCreateMap<V>(
  weak: WeakMap<object, Map<string, V>>,
  requestContext: object | undefined,
  state: Record<string, unknown>,
  stateKey: string,
): Map<string, V> {
  if (requestContext) {
    let map = weak.get(requestContext);
    if (!map) {
      map = new Map<string, V>();
      weak.set(requestContext, map);
    }
    return map;
  }
  const existing = state[stateKey];
  if (existing instanceof Map) return existing as Map<string, V>;
  const created = new Map<string, V>();
  state[stateKey] = created;
  return created;
}

function asUrlString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value instanceof URL) return value.toString();
  return null;
}

function attachmentField(part: Record<string, unknown>): "image" | "data" | "url" | null {
  if (part.type === "image") return "image";
  if (part.type !== "file") return null;
  if (part.data !== undefined) return "data";
  if (part.url !== undefined) return "url";
  return null;
}

function attachmentLabel(part: Record<string, unknown>, fallback: string): string {
  if (typeof part.filename === "string" && part.filename.trim()) {
    return part.filename.trim();
  }
  return fallback;
}

async function rewriteUserParts(
  message: MastraDBMessage,
  transformPart: (part: Record<string, unknown>) => Promise<Record<string, unknown>>,
): Promise<{ changed: boolean; message: MastraDBMessage }> {
  if (message.role !== "user" || !message.content || typeof message.content !== "object") {
    return { changed: false, message };
  }
  const content = message.content as Record<string, unknown>;
  if (!Array.isArray(content.parts)) return { changed: false, message };

  let changed = false;
  const nextParts: unknown[] = [];
  for (const rawPart of content.parts) {
    if (!rawPart || typeof rawPart !== "object" || Array.isArray(rawPart)) {
      nextParts.push(rawPart);
      continue;
    }
    const part = rawPart as Record<string, unknown>;
    const updated = await transformPart(part);
    if (updated !== part) changed = true;
    nextParts.push(updated);
  }

  if (!changed) return { changed: false, message };
  return {
    changed: true,
    message: {
      ...message,
      content: {
        ...message.content,
        parts: nextParts as MastraDBMessage["content"]["parts"],
      },
    },
  };
}

function defaultDeps(): AttachmentHydrationDeps {
  return {
    resolveAttachment: (userId, id) => userObjects.view(userId, assistantAttachments, id),
    allowedOrigins: assistantAttachmentOrigins(),
    getModelProvider: () => getCopilotModelStatus().provider,
  };
}

/**
 * Rewrites owned `/api/assistant/attachments/<uuid>` URLs into short-lived presigned
 * object-storage URLs right before Mastra calls the LLM (zero bytes in API memory,
 * zero base64 encoding), and restores the lightweight app URLs before Mastra persists
 * messages to PostgreSQL.
 */
export function createAttachmentHydrationProcessor(
  overrides: Partial<AttachmentHydrationDeps> = {},
): InputProcessor<"assistant-attachment-hydration"> &
  OutputProcessor<"assistant-attachment-hydration"> {
  const deps: AttachmentHydrationDeps = { ...defaultDeps(), ...overrides };

  return {
    id: "assistant-attachment-hydration" as const,
    name: "Assistant Attachment Hydration",

    async processInputStep({ messages, requestContext, state }: ProcessInputStepArgs) {
      const userId = requestContext?.getRaw(MASTRA_RESOURCE_ID_KEY);
      if (typeof userId !== "string" || !userId) return undefined;

      const provider = deps.getModelProvider();
      const supportedMimeTypes = new Set(copilotUrlAttachmentMimeTypes(provider));
      const cache = getOrCreateMap(CACHE_BY_CONTEXT, requestContext, state, "attachmentUrlCache");
      const restoreUrls = getOrCreateMap(
        RESTORE_URL_BY_CONTEXT,
        requestContext,
        state,
        "attachmentRestoreUrls",
      );
      const restoreParts = getOrCreateMap(
        RESTORE_PART_BY_CONTEXT,
        requestContext,
        state,
        "attachmentRestoreParts",
      );

      const loadAttachment = async (attachmentId: string) => {
        if (cache.has(attachmentId)) return cache.get(attachmentId) ?? null;
        const resolved = await deps.resolveAttachment(userId, attachmentId);
        cache.set(attachmentId, resolved);
        return resolved;
      };

      let anyChanged = false;
      const nextMessages: MastraDBMessage[] = [];
      let placeholderIndex = 0;

      for (const message of messages) {
        const result = await rewriteUserParts(message, async (part) => {
          const field = attachmentField(part);
          if (!field) return part;

          const currentValue = asUrlString(part[field]);
          if (!currentValue) {
            // Defense-in-depth: never let non-URL binary/base64 payloads leak through.
            const placeholder = `[Attachment omitted: inline attachments are not supported (#${++placeholderIndex})]`;
            restoreParts.set(placeholder, part);
            return { type: "text", text: placeholder };
          }

          const attachmentId = extractAssistantAttachmentId(currentValue, deps.allowedOrigins);
          if (!attachmentId) {
            // Already hydrated in an earlier loop step (presigned URL)? Keep as-is.
            if (restoreUrls.has(currentValue)) return part;
            // Defense-in-depth: reject inline data: URIs or unverified external URLs so Mastra never downloads/base64s them.
            const placeholder = `[Attachment omitted: ${attachmentLabel(part, "external file")} is not an uploaded attachment (#${++placeholderIndex})]`;
            restoreParts.set(placeholder, part);
            return { type: "text", text: placeholder };
          }

          const resolved = await loadAttachment(attachmentId);
          if (!resolved) {
            const placeholder = `[Attachment unavailable: ${attachmentLabel(part, attachmentId)} (#${++placeholderIndex})]`;
            restoreParts.set(placeholder, part);
            return { type: "text", text: placeholder };
          }

          if (!supportedMimeTypes.has(resolved.contentType)) {
            const label = attachmentLabel(part, resolved.contentType);
            const placeholder = `[Attachment omitted: ${label} (${resolved.contentType}) is not supported over URL by the current model provider (#${++placeholderIndex})]`;
            restoreParts.set(placeholder, part);
            return { type: "text", text: placeholder };
          }

          if (part.type === "image" && !resolved.contentType.startsWith("image/")) {
            const label = attachmentLabel(part, attachmentId);
            const placeholder = `[Attachment omitted: ${label} (${resolved.contentType}) is not an image (#${++placeholderIndex})]`;
            restoreParts.set(placeholder, part);
            return { type: "text", text: placeholder };
          }

          restoreUrls.set(resolved.url, currentValue);
          const updated: Record<string, unknown> = {
            ...part,
            [field]: resolved.url,
            mediaType: resolved.contentType,
          };
          if ("mimeType" in part) {
            updated.mimeType = resolved.contentType;
          }
          if (
            part.type === "file" &&
            resolved.contentType === "application/pdf" &&
            (typeof part.filename !== "string" || !part.filename.trim())
          ) {
            updated.filename = "attachment.pdf";
          }
          return updated;
        });

        if (result.changed) anyChanged = true;
        nextMessages.push(result.message);
      }

      return anyChanged ? { messages: nextMessages } : undefined;
    },

    async processOutputResult({
      messages,
      messageList,
      requestContext,
      state,
    }: ProcessOutputResultArgs) {
      const restoreUrls = getOrCreateMap(
        RESTORE_URL_BY_CONTEXT,
        requestContext,
        state,
        "attachmentRestoreUrls",
      );
      const restoreParts = getOrCreateMap(
        RESTORE_PART_BY_CONTEXT,
        requestContext,
        state,
        "attachmentRestoreParts",
      );
      if (restoreUrls.size === 0 && restoreParts.size === 0) return messages;

      const restorePart = async (part: Record<string, unknown>) => {
        if (part.type === "text" && typeof part.text === "string") {
          const originalPart = restoreParts.get(part.text);
          return originalPart ? { ...originalPart } : part;
        }
        const field = attachmentField(part);
        if (!field) return part;
        const current = asUrlString(part[field]);
        if (!current) return part;
        const originalUrl = restoreUrls.get(current);
        if (!originalUrl) return part;
        return { ...part, [field]: originalUrl };
      };

      const inputMessages = messageList.get.input.db();
      let anyChanged = false;
      const rewrittenInputs: MastraDBMessage[] = [];
      for (const dbMessage of inputMessages) {
        const result = await rewriteUserParts(dbMessage, restorePart);
        if (result.changed) anyChanged = true;
        rewrittenInputs.push(result.message);
      }

      if (anyChanged) {
        messageList.removeByIds(inputMessages.map((item) => item.id));
        for (const item of rewrittenInputs) {
          messageList.add(item, "input", { merge: false });
        }
      }

      return messageList;
    },
  } satisfies InputProcessor<"assistant-attachment-hydration"> &
    OutputProcessor<"assistant-attachment-hydration">;
}
