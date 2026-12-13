export type AssistantRunPhase =
  | "understanding"
  | "reasoning"
  | "receiving"
  | "updating-page"
  | "using-tool"
  | "preparing-answer"
  | "writing"
  | null;

type AssistantRunState = {
  runId: string | null;
  activeTools: Readonly<Record<string, string>>;
  hasCompletedTool: boolean;
  modelPhase: "reasoning" | "receiving" | null;
  textMessageId: string | null;
  waitingForOutput: boolean;
};

export const INITIAL_ASSISTANT_RUN_STATE: AssistantRunState = {
  runId: null,
  activeTools: {},
  hasCompletedTool: false,
  modelPhase: null,
  textMessageId: null,
  waitingForOutput: false,
};

export type AssistantRunStateEvent =
  | { type: "run-initialized"; runId: string }
  | { type: "model-phase"; runId: string; phase: "reasoning" | "receiving" }
  | {
      type: "tool-started";
      runId: string;
      toolCallId: string;
      toolName: string;
    }
  | { type: "tool-completed"; runId: string; toolCallId: string }
  | { type: "text-started"; runId: string; messageId: string }
  | {
      type: "text-content";
      runId: string;
      messageId: string;
      delta: string;
    }
  | { type: "text-ended"; runId: string; messageId: string }
  | { type: "run-finished"; runId: string }
  | { type: "run-failed"; runId: string };

export const ASSISTANT_RUN_PHASE_LABELS: Record<
  Exclude<AssistantRunPhase, null>,
  string
> = {
  understanding: "Understanding request",
  reasoning: "Thinking through request",
  receiving: "Receiving response",
  "updating-page": "Updating page",
  "using-tool": "Running a tool",
  "preparing-answer": "Preparing answer",
  writing: "Writing answer",
};

export function assistantModelPhaseEvent(
  event: { name: string; value?: unknown },
  runId: string,
): AssistantRunStateEvent | undefined {
  if (
    event.name !== "assistant.phase" ||
    !event.value ||
    typeof event.value !== "object" ||
    !("phase" in event.value)
  ) {
    return undefined;
  }
  const phase = event.value.phase;
  if (phase === "reasoning" || phase === "receiving") {
    return { type: "model-phase", runId, phase };
  }
  return undefined;
}

export function reduceAssistantRunState(
  state: AssistantRunState,
  event: AssistantRunStateEvent,
): AssistantRunState {
  if (event.type === "run-initialized") {
    return {
      ...INITIAL_ASSISTANT_RUN_STATE,
      runId: event.runId,
      waitingForOutput: true,
    };
  }

  if (state.runId !== event.runId) return state;
  if (event.type === "run-finished" || event.type === "run-failed") {
    return INITIAL_ASSISTANT_RUN_STATE;
  }
  if (event.type === "model-phase") {
    if (
      !state.waitingForOutput ||
      state.textMessageId ||
      Object.keys(state.activeTools).length > 0 ||
      state.modelPhase === event.phase ||
      state.modelPhase === "receiving"
    ) {
      return state;
    }
    return { ...state, modelPhase: event.phase };
  }
  if (event.type === "tool-started") {
    return {
      ...state,
      activeTools: {
        ...state.activeTools,
        [event.toolCallId]: event.toolName,
      },
      modelPhase: null,
      waitingForOutput: true,
    };
  }
  if (event.type === "tool-completed") {
    if (!(event.toolCallId in state.activeTools)) return state;
    const { [event.toolCallId]: _completed, ...activeTools } =
      state.activeTools;
    return {
      ...state,
      activeTools,
      hasCompletedTool: true,
      modelPhase: null,
      waitingForOutput: true,
    };
  }
  if (event.type === "text-started") {
    return {
      ...state,
      modelPhase: null,
      textMessageId: event.messageId,
    };
  }
  if (event.type === "text-content") {
    if (state.textMessageId !== event.messageId || event.delta.length === 0) {
      return state;
    }
    return {
      ...state,
      modelPhase: null,
      textMessageId: event.messageId,
      waitingForOutput: false,
    };
  }
  if (state.textMessageId !== event.messageId) return state;
  return {
    ...state,
    textMessageId: null,
  };
}

export function assistantRunPhase(state: AssistantRunState): AssistantRunPhase {
  if (!state.runId) return null;

  if (Object.keys(state.activeTools).length > 0) {
    return "using-tool";
  }

  if (!state.waitingForOutput) return null;
  if (state.textMessageId) return "writing";
  if (state.modelPhase) return state.modelPhase;
  if (!state.hasCompletedTool) return "understanding";
  return "preparing-answer";
}

export function visibleAssistantRunPhase(
  state: AssistantRunState,
  isRunning: boolean,
): AssistantRunPhase {
  return isRunning ? assistantRunPhase(state) : null;
}

const PROTOCOL_ROLLBACK_ERROR_CODES = new Set([
  "ASSISTANT_TOOL_PROTOCOL",
  "ASSISTANT_CONTENT_FILTER",
]);

function isProtocolRollbackErrorCode(code: unknown): boolean {
  return typeof code === "string" && PROTOCOL_ROLLBACK_ERROR_CODES.has(code);
}

/**
 * Mirrors server replay projection on live `RUN_ERROR` delivery:
 * strips provisional assistant prose from the failed step while preserving
 * completed tool calls and all earlier turns/steps.
 */
export function rollbackFailedStepMessages<
  T extends { id: string; role: string; content?: unknown; toolCalls?: unknown[] },
>(messages: readonly T[], failedMessageIds: ReadonlySet<string>): T[] | undefined {
  if (failedMessageIds.size === 0) return undefined;
  let changed = false;
  const next: T[] = [];
  for (const message of messages) {
    if (message.role !== "assistant" || !failedMessageIds.has(message.id)) {
      next.push(message);
      continue;
    }
    changed = true;
    if (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) {
      next.push({ ...message, content: "" });
    }
  }
  return changed ? next : undefined;
}

export function createFailedStepMessageTracker() {
  const stepMessageIds = new Set<string>();
  return {
    resetStep(subagentRunId?: string | null) {
      if (subagentRunId) return;
      stepMessageIds.clear();
    },
    trackAssistantText(
      messageId: string | undefined,
      role?: string,
      subagentRunId?: string | null,
    ) {
      if (subagentRunId || !messageId) return;
      if (role !== undefined && role !== "assistant") return;
      stepMessageIds.add(messageId);
    },
    rollbackOnError<
      T extends { id: string; role: string; content?: unknown; toolCalls?: unknown[] },
    >(code: unknown, messages: readonly T[]): T[] | undefined {
      if (!isProtocolRollbackErrorCode(code)) {
        stepMessageIds.clear();
        return undefined;
      }
      const next = rollbackFailedStepMessages(messages, stepMessageIds);
      stepMessageIds.clear();
      return next;
    },
  };
}

export type FailedStepMessageTracker = ReturnType<typeof createFailedStepMessageTracker>;

type CopilotAgentSubscriber = Parameters<
  ReturnType<typeof import("@copilotkit/react-core/v2").useAgent>["agent"]["subscribe"]
>[0];

/**
 * Wraps an AG-UI agent subscriber with unified step-boundary tracking and live
 * `RUN_ERROR` rollback for `ASSISTANT_TOOL_PROTOCOL` / `ASSISTANT_CONTENT_FILTER`.
 */
export function withFailedStepRollback(
  tracker: FailedStepMessageTracker,
  subscriber: CopilotAgentSubscriber,
): CopilotAgentSubscriber {
  return {
    ...subscriber,
    onRunStartedEvent(params) {
      tracker.resetStep();
      return subscriber.onRunStartedEvent?.(params);
    },
    onStepStartedEvent(params) {
      tracker.resetStep(params.event.subagentRunId);
      return subscriber.onStepStartedEvent?.(params);
    },
    onStepFinishedEvent(params) {
      tracker.resetStep(params.event.subagentRunId);
      return subscriber.onStepFinishedEvent?.(params);
    },
    onToolCallResultEvent(params) {
      tracker.resetStep(params.event.subagentRunId);
      return subscriber.onToolCallResultEvent?.(params);
    },
    onTextMessageStartEvent(params) {
      tracker.trackAssistantText(
        params.event.messageId,
        params.event.role,
        params.event.subagentRunId,
      );
      return subscriber.onTextMessageStartEvent?.(params);
    },
    onRunFinishedEvent(params) {
      tracker.resetStep();
      return subscriber.onRunFinishedEvent?.(params);
    },
    onRunFailed(params) {
      tracker.resetStep();
      return subscriber.onRunFailed?.(params);
    },
    onRunFinalized(params) {
      tracker.resetStep();
      return subscriber.onRunFinalized?.(params);
    },
    onRunErrorEvent(params) {
      const nextMessages = tracker.rollbackOnError(params.event.code, params.messages);
      const inner = subscriber.onRunErrorEvent?.(params);
      if (!nextMessages) return inner;
      if (inner && typeof (inner as PromiseLike<unknown>).then === "function") {
        return Promise.resolve(inner).then((mutation) => ({
          ...(mutation ?? {}),
          messages: (mutation && "messages" in mutation && mutation.messages) || nextMessages,
        }));
      }
      return {
        ...(inner && typeof inner === "object" ? inner : {}),
        messages:
          (inner && typeof inner === "object" && "messages" in inner && inner.messages) ||
          nextMessages,
      };
    },
  };
}
