import {
  CopilotChatAssistantMessage,
  useCopilotKit,
  type CopilotChatMessageViewProps,
} from "@copilotkit/react-core/v2";
import { assistantContentHasToolMarkup } from "@northwind/product/assistant-contracts";
import { useCallback, useContext, type ComponentProps } from "react";

import { resolveAssistantMarkdownRenderer } from "./markdown-config";
import { ConnectedToolReceipts, type ConnectedToolStatus } from "./use-connected-tool-receipts";

const toolNotes = Symbol("toolNotes");
const noteLabels = {
  waiting: "Waiting for the original conversation’s tool result.",
  syncing: "Syncing tool results…",
  unconfirmed: "Connection ended before the tool result was confirmed.",
  unverified: "The available history does not confirm this tool’s outcome.",
  paused: "The original run paused for input.",
  cancelled: "The original run was cancelled before the tool returned a result.",
  missing: "Tool result unavailable.",
} satisfies Record<ConnectedToolStatus, string>;

type MessageTransform = NonNullable<CopilotChatMessageViewProps["transformMessages"]>;

/** The SDK treats every resultless call as pending, including calls restored from an interrupted thread. */
export function useToolReceiptDisplay(
  activeTools: Readonly<Record<string, string>>,
): MessageTransform {
  const connected = useContext(ConnectedToolReceipts);
  const { executingToolCallIds } = useCopilotKit();
  return useCallback(
    (messages) => {
      const results = new Set(messages.flatMap((m) => (m.role === "tool" ? [m.toolCallId] : [])));
      return messages.map((message) => {
        if (message.role !== "assistant" || !message.toolCalls?.length) return message;
        const notes = new Set<ConnectedToolStatus>();
        const calls = message.toolCalls.filter((call) => {
          if (results.has(call.id)) return true;
          const status = connected?.get(call.id);
          if (
            !status &&
            (Object.hasOwn(activeTools, call.id) || executingToolCallIds.has(call.id))
          ) {
            return true;
          }
          notes.add(status ?? "missing");
          return false;
        });
        return notes.size ? { ...message, toolCalls: calls, [toolNotes]: notes } : message;
      });
    },
    [activeTools, connected, executingToolCallIds],
  );
}

/**
 * Defers full-message CommonMark markup scans while live-streaming (guarded server-side),
 * and re-applies the archived fallback once streaming ends or a newer message arrives.
 */
export function resolveAssistantReplyMessage<T extends { content?: unknown }>(
  message: T,
  streaming: boolean,
): T {
  if (!streaming && assistantContentHasToolMarkup(message.content)) {
    return {
      ...message,
      content: "The assistant could not complete this reply. Please retry the request.",
    };
  }
  return message;
}

/** Render archived assistant text without changing its stored message or executing any tools. */
export const AssistantReply = Object.assign(function AssistantReply(
  props: ComponentProps<typeof CopilotChatAssistantMessage>,
) {
  const latest =
    props.isLatest ?? (props.messages?.at(-1)?.id ?? props.message.id) === props.message.id;
  const streaming = Boolean(props.isRunning && latest);
  const message = resolveAssistantReplyMessage(props.message, streaming);
  const markdownRenderer = resolveAssistantMarkdownRenderer(props.markdownRenderer, streaming);
  return (
    <>
      <CopilotChatAssistantMessage
        {...props}
        message={message}
        markdownRenderer={markdownRenderer}
      />
      {toolNotes in message &&
        [...(message[toolNotes] as ReadonlySet<ConnectedToolStatus>)].map((note) => (
          <p key={note} role="status" className="my-2 text-xs text-muted-foreground">
            {noteLabels[note]}
          </p>
        ))}
    </>
  );
}, CopilotChatAssistantMessage);
