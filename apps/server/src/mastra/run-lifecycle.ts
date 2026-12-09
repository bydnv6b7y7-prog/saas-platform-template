import {
  assistantContextErrors,
  type AssistantContextErrorCode,
} from "@northwind/product/assistant-contracts";
import {
  EventType,
  getRunOutcome,
  type BaseEvent,
  type MiddlewareFunction,
  type RunErrorEvent,
  type RunFinishedEvent,
} from "@ag-ui/client";
import { catchError, defer, map, of, takeWhile } from "rxjs";

import { logError } from "../logging";

export const FAILED_RUN_MESSAGE = "The assistant run did not complete.";

export function isCancelledRun(event: BaseEvent): boolean {
  return (
    event.type === EventType.RUN_FINISHED &&
    getRunOutcome(event as RunFinishedEvent)?.type === "cancelled"
  );
}

export function publicRunFailure(): RunErrorEvent {
  return {
    type: EventType.RUN_ERROR,
    message: FAILED_RUN_MESSAGE,
    code: "MASTRA_RUN_FAILED",
  };
}

/** Emit only a fixed client message; provider diagnostics may include request content. */
export function contextErrorEvent(error: unknown, runId?: unknown): RunErrorEvent | undefined {
  for (let cause = error, depth = 0; cause && depth < 6; depth++) {
    const details = typeof cause === "object" ? (cause as Record<string, unknown>) : {};
    const message = typeof cause === "string" ? cause : String(details.message ?? "");
    let code: AssistantContextErrorCode;
    if (
      details.code === "ASSISTANT_TOOL_PROTOCOL" ||
      /\bASSISTANT_TOOL_PROTOCOL\b/.test(message)
    ) {
      code = "ASSISTANT_TOOL_PROTOCOL";
    } else if (
      details.code === "ASSISTANT_CONTENT_FILTER" ||
      /\bASSISTANT_CONTENT_FILTER\b/.test(message)
    ) {
      code = "ASSISTANT_CONTENT_FILTER";
    } else if (
      details.code === "ASSISTANT_MEMORY_UNAVAILABLE" ||
      /\bASSISTANT_MEMORY_UNAVAILABLE\b/.test(message)
    ) {
      code = "ASSISTANT_MEMORY_UNAVAILABLE";
    } else if (
      details.name === "AssistantMemoryContextError" ||
      details.code === "ASSISTANT_MEMORY_CONTEXT_LIMIT" ||
      /\bASSISTANT_MEMORY_CONTEXT_LIMIT\b/.test(message) ||
      message.includes("memory model's input window is too small")
    ) {
      code = "ASSISTANT_MEMORY_CONTEXT_LIMIT";
    } else if (
      details.code === "context_length_exceeded" ||
      details.code === "ASSISTANT_CONTEXT_LIMIT" ||
      /\bASSISTANT_CONTEXT_LIMIT\b/.test(message) ||
      /context_length_exceeded|maximum context length|exceeds? (?:the |this model.s )?(?:context window|maximum input length)|prompt is too long/i.test(
        message,
      )
    ) {
      code = "ASSISTANT_CONTEXT_LIMIT";
    } else {
      const data = details.data as { error?: unknown } | undefined;
      cause = details.cause ?? data?.error ?? details.error;
      continue;
    }
    return {
      type: EventType.RUN_ERROR,
      code,
      message: assistantContextErrors[code].message,
      ...(typeof runId === "string" ? { metadata: { assistantRunId: runId } } : {}),
    };
  }
  return undefined;
}

// @ag-ui/mastra turns terminal processor tripwires into assistant prose and stringifies
// error chunks. Preserve typed platform failure codes while processor identity is intact.
function wrapFullStreamWithTypedErrors(response: unknown): unknown {
  if (!response || typeof response !== "object" || !("fullStream" in response)) return response;
  return new Proxy(response, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "fullStream" || !(value instanceof ReadableStream)) {
        return typeof value === "function" ? value.bind(target) : value;
      }
      return value.pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            const terminalTripwire = chunk?.type === "tripwire" && !chunk.payload?.retry;
            const cause = terminalTripwire
              ? chunk.payload?.reason
              : chunk?.type === "error"
                ? chunk.payload?.error
                : undefined;
            const failure = cause ? contextErrorEvent(cause) : undefined;
            if (terminalTripwire && chunk.payload?.processorId === "observational-memory") {
              const code =
                failure?.code === "ASSISTANT_CONTEXT_LIMIT"
                  ? "ASSISTANT_MEMORY_CONTEXT_LIMIT"
                  : failure?.code;
              throw new Error(code ?? "ASSISTANT_MEMORY_UNAVAILABLE");
            }
            if (failure) throw new Error(failure.code);
            controller.enqueue(chunk);
          },
        }),
      );
    },
  });
}

export function withTypedStreamErrors<TAgent extends object>(agent: TAgent): TAgent {
  const methods = new Map<PropertyKey, unknown>();
  return new Proxy(agent, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const cached = methods.get(property);
      if (cached) return cached;
      const method =
        property === "stream" || property === "resumeStream"
          ? (...args: unknown[]) => {
              const response = Reflect.apply(value, target, args);
              return response instanceof Promise
                ? response.then(wrapFullStreamWithTypedErrors)
                : wrapFullStreamWithTypedErrors(response);
            }
          : value.bind(target);
      methods.set(property, method);
      return method;
    },
  });
}

function reportRunFailure(error?: unknown, runId?: string): RunErrorEvent {
  const typed = contextErrorEvent(error, runId);
  if (typed) return typed;
  logError("mastra_ag_ui_run_failed", error);
  return publicRunFailure();
}

// Mastra copies registered middleware onto the agent CopilotKit clones per request.
export const redactMastraRunErrors: MiddlewareFunction = (input, next) =>
  defer(() => next.run(input)).pipe(
    map((event) =>
      event.type === EventType.RUN_ERROR
        ? (contextErrorEvent(event, input.runId) ?? reportRunFailure(undefined, input.runId))
        : event,
    ),
    catchError((error: unknown) => of(reportRunFailure(error, input.runId))),
    // The adapter can send RUN_ERROR and then error the RxJS stream with provider details.
    takeWhile((event) => event.type !== EventType.RUN_ERROR, true),
  );
