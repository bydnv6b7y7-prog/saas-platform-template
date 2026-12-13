import { describe, expect, test } from "bun:test";
import { MessageList, type MastraDBMessage } from "@mastra/core/agent/message-list";
import { MASTRA_RESOURCE_ID_KEY, RequestContext } from "@mastra/core/request-context";
import { ASSISTANT_ATTACHMENT_PATH_PREFIX } from "@northwind/product/assistant-contracts";

import { createAttachmentHydrationProcessor } from "./attachment-hydration";

const attachmentId = "550e8400-e29b-41d4-a716-446655440000";
const stableUrl = `https://api.example.test${ASSISTANT_ATTACHMENT_PATH_PREFIX}/${attachmentId}`;
const signedPngUrl =
  "https://acct.r2.cloudflarestorage.com/bucket/assistant-attachment/prod/2026-12/550e8400-e29b-41d4-a716-446655440000.png?X-Amz-Signature=sig1";
const signedPdfUrl =
  "https://acct.r2.cloudflarestorage.com/bucket/assistant-attachment/prod/2026-12/550e8400-e29b-41d4-a716-446655440000.pdf?X-Amz-Signature=sig2";

function userMessage(parts: unknown[], id = "msg-1"): MastraDBMessage {
  return {
    id,
    role: "user",
    createdAt: new Date("2026-12-09T00:00:00Z"),
    content: {
      format: 2,
      parts: parts as MastraDBMessage["content"]["parts"],
    },
  };
}

function makeRequestContext(userId = "user-1") {
  const ctx = new RequestContext();
  ctx.set(MASTRA_RESOURCE_ID_KEY, userId);
  return ctx;
}

describe("zero-base64 attachment hydration processor", () => {
  test("rewrites owned image URLs to presigned storage URLs without base64 and restores them before saving", async () => {
    let lookups = 0;
    const processor = createAttachmentHydrationProcessor({
      allowedOrigins: ["https://api.example.test"],
      getModelProvider: () => "openai-compatible",
      resolveAttachment: async (userId, id) => {
        lookups += 1;
        expect(userId).toBe("user-1");
        expect(id).toBe(attachmentId);
        return { url: signedPngUrl, contentType: "image/png", byteLength: 1024 };
      },
    });

    const requestContext = makeRequestContext();
    const state: Record<string, unknown> = {};
    const input = userMessage([
      { type: "text", text: "What is in this screenshot?" },
      { type: "file", data: stableUrl, mimeType: "image/png", filename: "shot.png" },
    ]);

    const step1 = await processor.processInputStep!({
      messages: [input],
      messageList: new MessageList(),
      requestContext,
      state,
      stepNumber: 0,
      systemMessages: [],
      model: {} as never,
      retryCount: 0,
    });
    expect(step1 && "messages" in step1 && step1.messages).toBeTruthy();
    const hydratedMessages = (step1 as { messages: MastraDBMessage[] }).messages;
    const hydratedPart = hydratedMessages[0]!.content.parts[1] as Record<string, unknown>;
    expect(hydratedPart.data).toBe(signedPngUrl);
    expect(String(hydratedPart.data)).not.toContain("data:");
    expect(String(hydratedPart.data)).not.toContain("base64");
    expect(hydratedPart.mediaType).toBe("image/png");
    expect(hydratedPart.mimeType).toBe("image/png");
    expect(lookups).toBe(1);

    // Multi-step loop: second step reuses the already-hydrated presigned URL without re-querying.
    const step2 = await processor.processInputStep!({
      messages: hydratedMessages,
      messageList: new MessageList(),
      requestContext,
      state,
      stepNumber: 1,
      systemMessages: [],
      model: {} as never,
      retryCount: 0,
    });
    expect(step2).toBeUndefined();
    expect(lookups).toBe(1);

    // Output result restores lightweight app URL so expiring R2 signatures never enter Postgres.
    const list = new MessageList();
    list.add(hydratedMessages[0]!, "input");
    await processor.processOutputResult!({
      messages: hydratedMessages,
      messageList: list,
      requestContext,
      state,
      abort: (() => {
        throw new Error("unexpected abort");
      }) as never,
      retryCount: 0,
    });
    const persistedPart = list.get.input.db()[0]!.content.parts[1] as Record<string, unknown>;
    expect(persistedPart.data).toBe(stableUrl);
  });

  test("passes PDF presigned URLs directly on OpenRouter without base64", async () => {
    const processor = createAttachmentHydrationProcessor({
      allowedOrigins: ["https://api.example.test"],
      getModelProvider: () => "openrouter",
      resolveAttachment: async () => ({
        url: signedPdfUrl,
        contentType: "application/pdf",
        byteLength: 4096,
      }),
    });

    const requestContext = makeRequestContext();
    const state: Record<string, unknown> = {};
    const input = userMessage([{ type: "file", url: stableUrl, mediaType: "application/pdf" }]);

    const result = (await processor.processInputStep!({
      messages: [input],
      messageList: new MessageList(),
      requestContext,
      state,
      stepNumber: 0,
      systemMessages: [],
      model: {} as never,
      retryCount: 0,
    })) as { messages: MastraDBMessage[] };

    const part = result.messages[0]!.content.parts[0] as Record<string, unknown>;
    expect(part.url).toBe(signedPdfUrl);
    expect(part.mediaType).toBe("application/pdf");
    expect(part.filename).toBe("attachment.pdf");
  });

  test("omits PDF attachments on openai-compatible instead of allowing base64 download, and restores original part for persistence", async () => {
    const processor = createAttachmentHydrationProcessor({
      allowedOrigins: ["https://api.example.test"],
      getModelProvider: () => "openai-compatible",
      // Server-verified stored contentType is PDF even if client mislabeled it as image/png.
      resolveAttachment: async () => ({
        url: signedPdfUrl,
        contentType: "application/pdf",
        byteLength: 4096,
      }),
    });

    const requestContext = makeRequestContext();
    const state: Record<string, unknown> = {};
    const input = userMessage([
      { type: "file", data: stableUrl, mimeType: "image/png", filename: "report.pdf" },
    ]);

    const result = (await processor.processInputStep!({
      messages: [input],
      messageList: new MessageList(),
      requestContext,
      state,
      stepNumber: 0,
      systemMessages: [],
      model: {} as never,
      retryCount: 0,
    })) as { messages: MastraDBMessage[] };

    const replaced = result.messages[0]!.content.parts[0] as Record<string, unknown>;
    expect(replaced.type).toBe("text");
    expect(String(replaced.text)).toContain("report.pdf");
    expect(String(replaced.text)).toContain("application/pdf");

    const list = new MessageList();
    list.add(result.messages[0]!, "input");
    await processor.processOutputResult!({
      messages: result.messages,
      messageList: list,
      requestContext,
      state,
      abort: (() => {
        throw new Error("unexpected abort");
      }) as never,
      retryCount: 0,
    });
    const restored = list.get.input.db()[0]!.content.parts[0] as Record<string, unknown>;
    expect(restored.type).toBe("file");
    expect(restored.data).toBe(stableUrl);
  });

  test("replaces missing attachments, mismatched image modalities, inline data URIs, and external URLs with safe placeholders", async () => {
    const processor = createAttachmentHydrationProcessor({
      allowedOrigins: ["https://api.example.test"],
      getModelProvider: () => "openrouter",
      resolveAttachment: async (_userId, id) =>
        id === attachmentId
          ? { url: signedPdfUrl, contentType: "application/pdf", byteLength: 100 }
          : null,
    });

    const missingId = "11111111-1111-4111-8111-111111111111";
    const input = userMessage([
      { type: "image", image: stableUrl },
      { type: "file", data: `${ASSISTANT_ATTACHMENT_PATH_PREFIX}/${missingId}`, filename: "gone.png" },
      { type: "image", image: "data:image/png;base64,AAAA" },
      { type: "file", data: "https://evil.example.test/secret.pdf", filename: "secret.pdf" },
    ]);

    const result = (await processor.processInputStep!({
      messages: [input],
      messageList: new MessageList(),
      requestContext: makeRequestContext(),
      state: {},
      stepNumber: 0,
      systemMessages: [],
      model: {} as never,
      retryCount: 0,
    })) as { messages: MastraDBMessage[] };

    const parts = result.messages[0]!.content.parts as Array<{ type: string; text?: string }>;
    expect(parts.every((p) => p.type === "text")).toBe(true);
    expect(parts[0]!.text).toContain("is not an image");
    expect(parts[1]!.text).toContain("Attachment unavailable: gone.png");
    expect(parts[2]!.text).toContain("is not an uploaded attachment");
    expect(parts[3]!.text).toContain("is not an uploaded attachment");
  });
});
