import { describe, expect, test } from "bun:test";
import {
  AssistantProtocolText,
  assistantContentHasToolMarkup,
  hasAssistantToolMarkup,
} from "@northwind/product/assistant-contracts";

import { guardAssistantModel } from "./model-protocol";
import { modelResponseProgress } from "./model-response-progress";

const invocation =
  '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="listNotes">\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
const quoted = ["```xml", invocation, "```"].join("\n");

describe("assistant protocol text scanner", () => {
  test("distinguishes bare provider tool envelopes from valid markdown literals across chunk splits", () => {
    const cases: [string, boolean][] = [
      ["Checking now.\n\n" + invocation, true],
      ["<|DSML|function_calls>", true],
      ["<｜DSML｜invoke", true],
      ["</||DSML|| calls>", true],
      ["<", false],
      ["x < 3 and x > 1", false],
      ["DSML is a format.", false],
      ["<｜tool▁calls▁begin｜>", true],
      ["<tool_call>", true],
      ["<function_calls>", true],
      ["a `<tool_call>` b", false],
      ["Use `C:\\` and `<tool_call>`.", false],
      ["Use `C:\\` then <tool_call>", true],
      [quoted, false],
      ["```xml\n" + invocation, true],
      ["> ```xml\n> " + invocation.replaceAll("\n", "\n> ") + "\n> ```", false],
      ["> ~~~\n\n<tool_call>\n\n~~~", true],
      ["| a | b |\n|---|---|\n| `open | <tool_call>` |", true],
      ["| example |\n|---|\n| `<tool_call>` |", false],
      ["$$\n`<tool_call>`\n$$", true],
      ["```tool_call\n{\"name\":\"listNotes\"}\n```", true],
      ["````md\n```tool_call {\"name\":\"listNotes\"}```\n````", false],
    ];

    for (const [original, invalid] of cases) {
      expect(hasAssistantToolMarkup(original)).toBe(invalid);
      for (let split = 0; split <= original.length; split += Math.max(1, Math.floor(original.length / 7))) {
        const guard = new AssistantProtocolText();
        expect(
          assistantContentHasToolMarkup([
            { type: "text", text: original.slice(0, split) },
            { type: "text", text: original.slice(split) },
          ]),
        ).toBe(invalid);
        const display = guard.push(original.slice(0, split)) + guard.push(original.slice(split)) + guard.finish();
        expect(guard.invalid).toBe(invalid);
        if (!invalid) expect(display).toBe(original);
      }
    }
  });
});

describe("guardAssistantModel", () => {
  test("rejects content-filter finishReason with ASSISTANT_CONTENT_FILTER", async () => {
    const read = async () => ({
      stream: ReadableStream.from([
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Partial" },
        { type: "text-end", id: "t1" },
        { type: "finish", finishReason: "content-filter" },
      ]),
    });
    const model = guardAssistantModel({ doStream: read, doGenerate: read });
    const { stream } = await model.doStream();
    await expect(Array.fromAsync(stream)).rejects.toThrow("ASSISTANT_CONTENT_FILTER");
  });

  test("omits wire toolChoice none when tools are empty and appends final-reply directive after tool results", async () => {
    let seenOptions: Record<string, unknown> | undefined;
    const read = async (options?: Record<string, unknown>) => {
      seenOptions = options;
      return {
        stream: ReadableStream.from([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "Done." },
          { type: "text-end", id: "t1" },
          { type: "finish", finishReason: "stop" },
        ]),
      };
    };
    const model = guardAssistantModel({ doStream: read, doGenerate: read });
    const { stream } = await model.doStream({
      tools: [],
      toolChoice: { type: "none" },
      prompt: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "List my notes." },
        { role: "tool", content: "[]" },
      ],
    });
    expect(await Array.fromAsync(stream)).toHaveLength(4);
    expect(seenOptions?.toolChoice).toBeUndefined();
    expect(seenOptions?.includeRawChunks).toBe(true);
    const systemPrompt = (seenOptions?.prompt as { role: string; content: string }[])[0]!.content;
    expect(systemPrompt).toContain("[FINAL REPLY ONLY");
  });

  test("cleans leaked tool markup from recalled assistant history without touching user turns", async () => {
    let seenPrompt: { role: string; content: unknown }[] | undefined;
    const read = async (options?: { prompt?: { role: string; content: unknown }[] }) => {
      seenPrompt = options?.prompt;
      return {
        stream: ReadableStream.from([{ type: "finish", finishReason: "stop" }]),
      };
    };
    const model = guardAssistantModel({ doStream: read, doGenerate: read });
    const { stream } = await model.doStream({
      prompt: [
        { role: "user", content: "Why did <tool_call> show up?" },
        { role: "assistant", content: `Let me run ${invocation}` },
      ],
    });
    await Array.fromAsync(stream);
    expect(seenPrompt?.[0]?.content).toBe("Why did <tool_call> show up?");
    expect(seenPrompt?.[1]?.content).toBe("The assistant could not complete this step.");
  });

  test("rejects malformed sibling wire tool calls and unpermitted tool names", async () => {
    const read = async () => ({
      stream: ReadableStream.from([
        {
          type: "raw",
          rawValue: {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "call-1", type: "function", function: { name: "listNotes", arguments: "{}" } },
                    { index: 1, id: "call-2", type: "function", function: { name: "", arguments: "{\"bad\":" } },
                  ],
                },
              },
            ],
          },
        },
        { type: "tool-call", toolCallId: "call-1", toolName: "listNotes", input: "{}" },
        { type: "finish", finishReason: "tool-calls" },
      ]),
    });
    const model = guardAssistantModel({ doStream: read, doGenerate: read });
    const { stream } = await model.doStream({ tools: [{ name: "listNotes" }] });
    await expect(Array.fromAsync(stream)).rejects.toThrow("ASSISTANT_TOOL_PROTOCOL");
  });

  test("signals modelResponseProgress on tool-enabled prose and discards premature prose if a tool call arrives", async () => {
    let progressCount = 0;
    const read = async () => ({
      stream: ReadableStream.from([
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Checking..." },
        { type: "tool-call", toolCallId: "call-1", toolName: "listNotes", input: "{}" },
        { type: "finish", finishReason: "tool-calls" },
      ]),
    });
    const model = guardAssistantModel({ doStream: read, doGenerate: read });
    const parts = await modelResponseProgress.run(
      () => {
        progressCount += 1;
      },
      async () => {
        const { stream } = await model.doStream({ tools: [{ name: "listNotes" }] });
        return Array.fromAsync(stream);
      },
    );
    expect(progressCount).toBe(1);
    expect(parts.some((p) => p.type.startsWith("text-"))).toBe(false);
    expect(parts.some((p) => p.type === "tool-call")).toBe(true);
  });
});
