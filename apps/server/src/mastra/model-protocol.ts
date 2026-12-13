import { isDeepStrictEqual } from "node:util";
import {
  AssistantProtocolText,
  assistantContentHasToolMarkup,
  isAssistantSideband,
} from "@northwind/product/assistant-contracts";

import { modelResponseProgress } from "./model-response-progress";

type Part = {
  type: string;
  id?: string;
  delta?: string;
  toolName?: string;
  toolCallId?: string;
  input?: unknown;
  rawValue?: unknown;
  providerExecuted?: boolean;
  finishReason?: unknown;
  error?: unknown;
};
type PromptPart = { type: string; text?: string };
type PromptMessage = { role: string; content: string | PromptPart[] };
type ToolOptions = {
  includeRawChunks?: boolean;
  toolChoice?: { type?: string; toolName?: string };
  tools?: { name?: string }[];
  prompt?: PromptMessage[];
  abortSignal?: AbortSignal;
};

// An old failed assistant turn may be recalled from memory or submitted on reconnect.
// Preserve structured calls (including their IDs) and the user's own literal examples.
function cleanAssistantHistory(prompt: PromptMessage[] | undefined) {
  return prompt?.map((message) => {
    if (message.role !== "assistant" || !assistantContentHasToolMarkup(message.content)) {
      return message;
    }
    const notice = "The assistant could not complete this step.";
    if (typeof message.content === "string") return { ...message, content: notice };
    const parts = message.content;
    const clean: PromptPart[] = [];
    for (let index = 0; index < parts.length; ) {
      const start = index;
      while (
        index < parts.length &&
        (parts[index]!.type === "text" || isAssistantSideband(parts[index]!.type))
      ) {
        index++;
      }
      if (index === start) {
        clean.push(parts[index++]!);
        continue;
      }
      const group = parts.slice(start, index);
      if (!assistantContentHasToolMarkup(group)) {
        clean.push(...group);
        continue;
      }
      let replaced = false;
      for (const part of group) {
        if (part.type !== "text") clean.push(part);
        else if (!replaced) {
          clean.push({ type: "text", text: notice });
          replaced = true;
        }
      }
    }
    return { ...message, content: clean };
  });
}

type ModelResult = { stream: ReadableStream<Part>; response?: unknown };
type ResolvedModel = {
  doGenerate(...args: never[]): PromiseLike<ModelResult>;
  doStream(...args: never[]): PromiseLike<ModelResult>;
};

const NO_TOOLS_FINAL_STEP_DIRECTIVE =
  "\n\n[FINAL REPLY ONLY — NO TOOLS AVAILABLE]\nAll tools and skills are disabled for this step. Do not call, retry, or emit any tool call, skill lookup, or DSML/XML markup. Reply directly to the user in plain text based only on the tool results already shown above.";

function withNoToolsDirective(prompt: PromptMessage[] | undefined): PromptMessage[] | undefined {
  if (!prompt?.length) return prompt;
  const lastUserIndex = prompt.findLastIndex((message) => message.role === "user");
  const lastToolIndex = prompt.findLastIndex((message) => message.role === "tool");
  if (lastToolIndex <= lastUserIndex) return prompt;
  const systemIndex = prompt.findIndex((message) => message.role === "system");
  if (systemIndex < 0) {
    return [{ role: "system", content: NO_TOOLS_FINAL_STEP_DIRECTIVE.trim() }, ...prompt];
  }
  const system = prompt[systemIndex]!;
  if (typeof system.content === "string") {
    if (system.content.includes("[FINAL REPLY ONLY")) return prompt;
    const next = [...prompt];
    next[systemIndex] = { ...system, content: system.content + NO_TOOLS_FINAL_STEP_DIRECTIVE };
    return next;
  }
  if (!Array.isArray(system.content)) return prompt;
  if (
    system.content.some(
      (part) => part.type === "text" && part.text?.includes("[FINAL REPLY ONLY"),
    )
  ) {
    return prompt;
  }
  const next = [...prompt];
  next[systemIndex] = {
    ...system,
    content: [...system.content, { type: "text", text: NO_TOOLS_FINAL_STEP_DIRECTIVE }],
  };
  return next;
}

const protocolFailure = () => new Error("ASSISTANT_TOOL_PROTOCOL");
const streamInterruptedFailure = () =>
  Object.assign(new Error("ASSISTANT_STREAM_INTERRUPTED"), {
    isRetryable: false,
  });

const isAbortError = (error: unknown, abortSignal?: AbortSignal): boolean => {
  if (abortSignal?.aborted && (error === abortSignal.reason || error === undefined)) {
    return true;
  }
  const visited = new Set<unknown>();
  for (
    let current: unknown = error, depth = 0;
    current && depth < 6 && !visited.has(current);
    depth++
  ) {
    visited.add(current);
    if (typeof current !== "object") break;
    const candidate = current as { name?: unknown; code?: unknown; cause?: unknown };
    if (
      candidate.name === "AbortError" ||
      candidate.name === "ResponseAborted" ||
      candidate.code === "ABORT_ERR"
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
};

const isHandledProtocolError = (error: unknown): boolean =>
  error instanceof Error &&
  (error.message === "ASSISTANT_TOOL_PROTOCOL" || error.message === "ASSISTANT_CONTENT_FILTER");

const finalizeStreamError = (
  error: unknown,
  streamedVisibleText: boolean,
  abortSignal?: AbortSignal,
): unknown =>
  !streamedVisibleText || isHandledProtocolError(error) || isAbortError(error, abortSignal)
    ? (error ?? protocolFailure())
    : streamInterruptedFailure();

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function objectArgument(value: unknown) {
  if (typeof value === "string") {
    try {
      const argument: unknown = JSON.parse(value);
      if (record(argument)) return argument;
    } catch {
      /* Report the same error for malformed and non-object tool inputs. */
    }
  }
  throw protocolFailure();
}

/**
 * Chat Completions adapters can omit a malformed sibling or supply `{}` for a
 * truncated argument. Compare their parsed wire records with every normalized call
 * before releasing any member of the batch. Tool-disabled steps stream sanitized text
 * immediately and convert post-text transport failures into non-retryable errors so
 * upstream stream retries cannot concatenate two attempts under one message ID.
 */
function completeToolBatch(
  source: ReadableStream<Part>,
  names: readonly string[],
  response: unknown,
  abortSignal?: AbortSignal,
): ReadableStream<Part> {
  const liveText = !names.length;
  const wire = new Map<number, { id?: string; name: string; input: string }>();
  const held: Part[] = [];
  const prose: Part[] = [];
  let finish: Part | undefined;
  let streamedVisibleText = false;
  let notifyResponseStarted = liveText ? undefined : modelResponseProgress.getStore();

  function observe(packet: unknown) {
    if (!record(packet) || !Array.isArray(packet.choices)) return;
    const choice: unknown = packet.choices[0];
    if (!record(choice)) return;
    const message = choice.delta ?? choice.message;
    if (!record(message)) return;
    if (!names.length && message.function_call != null) throw protocolFailure();
    if (message.tool_calls == null) return;
    if (!Array.isArray(message.tool_calls) || (!names.length && message.tool_calls.length)) {
      throw protocolFailure();
    }
    for (const [position, fragment] of message.tool_calls.entries()) {
      if (!record(fragment) || (fragment.type != null && fragment.type !== "function")) {
        throw protocolFailure();
      }
      const index = fragment.index ?? position;
      if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
        throw protocolFailure();
      }
      const slot = wire.get(index) ?? { name: "", input: "" };
      if (fragment.id != null && fragment.id !== "") {
        if (typeof fragment.id !== "string" || (slot.id && slot.id !== fragment.id)) {
          throw protocolFailure();
        }
        slot.id = fragment.id;
      }
      if (fragment.function != null) {
        if (!record(fragment.function)) throw protocolFailure();
        const { name, arguments: args } = fragment.function;
        if (
          (name != null && typeof name !== "string") ||
          (args != null && typeof args !== "string")
        ) {
          throw protocolFailure();
        }
        if (typeof name === "string" && name !== slot.name) slot.name += name;
        if (typeof args === "string") slot.input += args;
      }
      wire.set(index, slot);
    }
  }

  const transformed = source.pipeThrough(
    new TransformStream<Part, Part>({
      start(controller) {
        // Inspect non-streaming response bodies via controller.error so doStream/doGenerate
        // resolves with { stream } (bypassing retry loops) and cancels source on read.
        try {
          observe(response);
        } catch (error) {
          controller.error(error);
        }
      },
      transform(part, controller) {
        if (finish) throw protocolFailure();
        if (part.type === "raw") {
          observe(part.rawValue);
          if (wire.size) prose.length = 0;
          return;
        }
        if (part.type === "error") {
          throw finalizeStreamError(part.error, streamedVisibleText, abortSignal);
        }
        if (part.type.startsWith("tool-")) {
          if (!names.length) throw protocolFailure();
          prose.length = 0;
          held.push(part);
        } else if (
          part.type.startsWith("text-") ||
          part.type === "file" ||
          part.type === "source"
        ) {
          if (liveText) {
            if (
              (part.type === "text-delta" && part.delta) ||
              part.type === "file" ||
              part.type === "source"
            ) {
              streamedVisibleText = true;
            }
            controller.enqueue(part);
          } else if (!wire.size && !held.length) {
            if (notifyResponseStarted && part.type === "text-delta" && part.delta) {
              notifyResponseStarted();
              notifyResponseStarted = undefined;
            }
            prose.push(part);
          }
        } else if (part.type === "finish") {
          finish = part;
        } else {
          controller.enqueue(part);
        }
      },
      flush(controller) {
        const calls = held.filter((part) => part.type === "tool-call");
        const reason = finish?.finishReason;
        const status = record(reason) ? reason.unified : reason;
        if (wire.size || held.length) {
          if (!calls.length || (status !== "tool-calls" && status !== "stop")) {
            throw protocolFailure();
          }
          const ids = new Set<string>();
          for (const call of calls) {
            if (
              !call.toolCallId ||
              ids.has(call.toolCallId) ||
              !call.toolName ||
              !names.includes(call.toolName)
            ) {
              throw protocolFailure();
            }
            ids.add(call.toolCallId);
          }
          if (
            held.some(
              (part) => part.type.startsWith("tool-input-") && !ids.has(part.id ?? ""),
            )
          ) {
            throw protocolFailure();
          }
          if (wire.size) {
            if (calls.length !== wire.size) throw protocolFailure();
            const remaining = [...calls];
            for (const slot of wire.values()) {
              const input = objectArgument(slot.input);
              const at = remaining.findIndex(
                (call) =>
                  (!slot.id || slot.id === call.toolCallId) &&
                  slot.name === call.toolName &&
                  isDeepStrictEqual(input, objectArgument(call.input)),
              );
              if (at < 0) throw protocolFailure();
              remaining.splice(at, 1);
            }
          }
          for (const part of held) controller.enqueue(part);
        } else {
          if (status !== "stop" && status !== "length") throw protocolFailure();
          if (!liveText) for (const part of prose) controller.enqueue(part);
        }
        if (finish) controller.enqueue(finish);
      },
    }),
  );

  if (!liveText) return transformed;
  const reader = transformed.getReader();
  let cancelled = false;
  return new ReadableStream<Part>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (cancelled) return;
        if (next.done) {
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        if (cancelled) return;
        controller.error(finalizeStreamError(error, streamedVisibleText, abortSignal));
      }
    },
    async cancel(reason) {
      cancelled = true;
      await reader.cancel(reason);
    },
  });
}

function guardVisibleText() {
  // Providers may split one visible paragraph into adjacent SDK text parts.
  // Keep lexical state across text IDs and invisible transport/reasoning events.
  let guard: AssistantProtocolText | undefined;
  let lastTextId: string | undefined;
  let pendingEnd: Part | undefined;
  const endPart = (controller: TransformStreamDefaultController<Part>) => {
    if (pendingEnd) controller.enqueue(pendingEnd);
    pendingEnd = undefined;
  };
  const endGroup = (controller: TransformStreamDefaultController<Part>) => {
    if (guard) {
      const delta = guard.finish();
      if (guard.invalid) throw new Error("ASSISTANT_TOOL_PROTOCOL");
      if (delta) controller.enqueue({ type: "text-delta", id: lastTextId, delta });
      guard = undefined;
    }
    endPart(controller);
  };
  return new TransformStream<Part, Part>({
    transform(part, controller) {
      if (
        part.type === "finish" &&
        (record(part.finishReason) ? part.finishReason.unified : part.finishReason) ===
          "content-filter"
      ) {
        throw new Error("ASSISTANT_CONTENT_FILTER");
      }
      if (isAssistantSideband(part.type)) {
        controller.enqueue(part);
        return;
      }
      if (part.type === "text-end") {
        endPart(controller);
        pendingEnd = part;
        return;
      }
      if (part.type === "text-start" || part.type === "text-delta") {
        endPart(controller);
        lastTextId = part.id;
        if (part.type === "text-start") {
          controller.enqueue(part);
          return;
        }
        guard ??= new AssistantProtocolText();
        const delta = guard.push(part.delta ?? "");
        if (guard.invalid) throw new Error("ASSISTANT_TOOL_PROTOCOL");
        if (delta) controller.enqueue({ ...part, delta });
        return;
      }
      endGroup(controller);
      controller.enqueue(part);
    },
    flush: endGroup,
  });
}

// Mastra resolves native streaming and non-streaming providers to the same part stream.
export function guardAssistantModel<T extends ResolvedModel>(model: T): T {
  return new Proxy(model, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "doStream" && key !== "doGenerate") {
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (options?: ToolOptions) => {
        const choice = options?.toolChoice;
        // OpenAI-compatible providers reject `tool_choice: "none"` when no tools are attached;
        // omit it on the wire while keeping `permitted = []` locally in completeToolBatch.
        const emptyToolsNoneChoice =
          choice?.type === "none" && (!options?.tools || options.tools.length === 0);
        const request = emptyToolsNoneChoice ? { ...options, toolChoice: undefined } : options;
        const offered = request?.tools?.flatMap((tool) => (tool.name ? [tool.name] : []));
        const permitted = choice?.type === "none" ? [] : (offered ?? []);
        const cleanedPrompt = cleanAssistantHistory(request?.prompt);
        const effectivePrompt =
          choice?.type === "none" ? withNoToolsDirective(cleanedPrompt) : cleanedPrompt;
        const optionsForProvider = {
          ...request,
          ...(effectivePrompt && { prompt: effectivePrompt }),
          includeRawChunks: true,
        };
        const result = await target[key](optionsForProvider as never);
        if (!result || typeof result !== "object" || !(result.stream instanceof ReadableStream)) {
          return result;
        }
        const safe = result.stream.pipeThrough(guardVisibleText());
        const checked = completeToolBatch(
          safe,
          permitted,
          record(result.response) ? result.response.body : undefined,
          options?.abortSignal,
        );
        return { ...result, stream: checked };
      };
    },
  });
}
