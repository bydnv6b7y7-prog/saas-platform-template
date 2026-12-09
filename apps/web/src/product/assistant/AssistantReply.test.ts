import { describe, expect, it } from "bun:test";

import { resolveAssistantReplyMessage } from "./AssistantReply";

describe("resolveAssistantReplyMessage", () => {
  it("defers CommonMark tool-markup masking while streaming and masks archived messages once idle", () => {
    const leaked = {
      id: "msg-1",
      role: "assistant",
      content: 'Let me check.\n<tool_call>{"name":"listNotes"}</tool_call>',
    };

    expect(resolveAssistantReplyMessage(leaked, true)).toBe(leaked);
    expect(resolveAssistantReplyMessage(leaked, false)).toEqual({
      ...leaked,
      content: "The assistant could not complete this reply. Please retry the request.",
    });
  });

  it("leaves legitimate markdown code examples untouched", () => {
    const safe = {
      id: "msg-2",
      role: "assistant",
      content: "Example:\n```xml\n<tool_call></tool_call>\n```",
    };

    expect(resolveAssistantReplyMessage(safe, false)).toBe(safe);
  });
});
