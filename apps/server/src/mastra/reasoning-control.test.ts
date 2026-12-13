import { describe, expect, it } from "bun:test";
import type { MastraDBMessage } from "@mastra/core/agent/message-list";

import { createReasoningControlProcessor } from "./reasoning-control";

function makeAssistantMessage(
  id: string,
  parts: MastraDBMessage["content"]["parts"],
): MastraDBMessage {
  return {
    id,
    role: "assistant",
    createdAt: new Date("2026-11-26T00:00:00Z"),
    content: {
      format: 2,
      parts,
    },
  };
}

function makeUserMessage(id: string, text: string): MastraDBMessage {
  return {
    id,
    role: "user",
    createdAt: new Date("2026-11-26T00:00:00Z"),
    content: {
      format: 2,
      parts: [{ type: "text", text }],
    },
  };
}

function stepArgs(messages: MastraDBMessage[], providerOptions?: Record<string, unknown>) {
  return {
    messages,
    providerOptions,
    messageList: {} as never,
    stepNumber: 1,
    steps: [],
    systemMessages: [],
    model: {} as never,
    retryCount: 0,
    state: {},
    abort: (() => {
      throw new Error("aborted");
    }) as never,
  };
}

describe("assistant reasoning control processor", () => {
  it("strips historical turn reasoning parts prior to lastUserIndex while keeping current-turn reasoning intact", async () => {
    const processor = createReasoningControlProcessor({
      getModelSelection: () => ({
        provider: "deepseek",
        model: "deepseek-v4-flash",
      }),
    });

    const messages: MastraDBMessage[] = [
      makeUserMessage("u1", "List my notes"),
      makeAssistantMessage("a1", [
        { type: "reasoning", reasoning: "old hidden thought" } as never,
        { type: "redacted-reasoning", data: "enc-old" } as never,
        { type: "text", text: "You have 2 notes." },
      ]),
      makeUserMessage("u2", "Show the newest one"),
      makeAssistantMessage("a2", [
        { type: "reasoning", reasoning: "current-turn interleaved thought" } as never,
        {
          type: "tool-invocation",
          toolInvocation: {
            state: "result",
            toolCallId: "tc-1",
            toolName: "listNotes",
            args: {},
            result: { notes: [] },
          },
        } as never,
      ]),
    ];

    const res = (await processor.processInputStep!(stepArgs(messages))) as {
      messages?: MastraDBMessage[];
      providerOptions?: Record<string, unknown>;
    };

    expect(res?.messages).toBeDefined();
    expect(res.messages![1]!.content.parts).toEqual([{ type: "text", text: "You have 2 notes." }]);
    expect(
      res.messages![3]!.content.parts.some((p) => (p as { type?: string }).type === "reasoning"),
    ).toBe(true);
    // Server tool `listNotes` does not disable reasoning.
    expect(res.providerOptions).toBeUndefined();
  });

  it("disables reasoning on trivial post-page-tool summaries only when page tools succeeded", async () => {
    const openrouterProcessor = createReasoningControlProcessor({
      getModelSelection: () => ({
        provider: "openrouter",
        model: "openai/gpt-5-mini",
      }),
    });

    const okPageMessages: MastraDBMessage[] = [
      makeUserMessage("u1", "Create a note titled Plan"),
      makeAssistantMessage("a1", [
        {
          type: "tool-invocation",
          toolInvocation: {
            state: "result",
            toolCallId: "tc-1",
            toolName: "createNote",
            args: { title: "Plan", body: "" },
            result: { ok: true, id: "00000000-0000-4000-8000-000000000001" },
          },
        } as never,
      ]),
    ];

    const okRes = (await openrouterProcessor.processInputStep!(stepArgs(okPageMessages))) as {
      providerOptions?: Record<string, unknown>;
    };
    expect(okRes?.providerOptions).toEqual({
      openrouter: { reasoning: { enabled: false, exclude: true } },
    });

    const failedPageMessages: MastraDBMessage[] = [
      makeUserMessage("u1", "Create a note titled Plan"),
      makeAssistantMessage("a1", [
        {
          type: "tool-invocation",
          toolInvocation: {
            state: "result",
            toolCallId: "tc-2",
            toolName: "createNote",
            args: { title: "Plan", body: "" },
            result: { ok: false, code: "failed" },
          },
        } as never,
      ]),
    ];
    const failedRes = await openrouterProcessor.processInputStep!(stepArgs(failedPageMessages));
    expect(failedRes).toBeUndefined();
  });
});
