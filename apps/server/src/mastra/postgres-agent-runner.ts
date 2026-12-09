import { randomUUID } from "node:crypto";

import {
  ASSISTANT_OUTPUT_LIMIT_ACTIVITY,
  ASSISTANT_PAGE_TOOL_NAMES,
  assistantContextErrors,
} from "@northwind/product/assistant-contracts";
import {
  EventType,
  compactEvents,
  type ActivitySnapshotEvent,
  type BaseEvent,
  type Message,
  type MessagesSnapshotEvent,
  type RunErrorEvent,
  type RunFinishedEvent,
  type RunStartedEvent,
  type TextMessageContentEvent,
} from "@ag-ui/client";
import {
  AgentRunner,
  finalizeRunEvents,
  type AgentRunnerConnectRequest,
  type AgentRunnerIsRunningRequest,
  type AgentRunnerRunRequest,
  type AgentRunnerStopRequest,
} from "@copilotkit/runtime/v2";
import { mergeMap, Observable, ReplaySubject } from "rxjs";

import { logError } from "../logging";
import { assistantAttachmentIds } from "./attachment-refs";
import { withinAssistantRun } from "./memory-run-lease";
import { modelResponseProgress } from "./model-response-progress";
import {
  type CanonicalThreadDeletion,
  type DeleteAgentThreadHistoryResult,
  PostgresAgentRunStore,
  type AgentRunStatus,
  type AgentRunStore,
  type StartedAgentRun,
  type StoredAgentEvent,
  type StoredThreadEvent,
} from "./postgres-agent-run-store";
import { subscriptionAssistantContext } from "./request-context";
import { FAILED_RUN_MESSAGE, isCancelledRun, publicRunFailure } from "./run-lifecycle";
import { copilotUserContext } from "./user-scoped-runner";

const DEFAULT_LEASE_MS = 15_000;
const DEFAULT_HEARTBEAT_MS = 1_000;
const DEFAULT_CONNECT_POLL_MS = 250;
const DEFAULT_TEXT_COALESCE_MS = 50;
const INTERRUPTED_RUN_MESSAGE =
  "The previous assistant response was interrupted before it completed.";
const PUBLIC_INCOMPLETE_MESSAGES = new Set([
  INTERRUPTED_RUN_MESSAGE,
  FAILED_RUN_MESSAGE,
  "Run ended without emitting a terminal event",
]);
const INTERNAL_AGENT_EVENT_TYPES = new Set<string>([
  // AG-UI 1.0 removed the THINKING_* events; runs stored before the upgrade still contain them.
  "THINKING_START",
  "THINKING_TEXT_MESSAGE_START",
  "THINKING_TEXT_MESSAGE_CONTENT",
  "THINKING_TEXT_MESSAGE_END",
  "THINKING_END",
  EventType.REASONING_START,
  EventType.REASONING_MESSAGE_START,
  EventType.REASONING_MESSAGE_CONTENT,
  EventType.REASONING_MESSAGE_END,
  EventType.REASONING_MESSAGE_CHUNK,
  EventType.REASONING_END,
  EventType.REASONING_ENCRYPTED_VALUE,
]);

/** Internal model reasoning is neither sent to clients nor stored as chat history. */
export function isClientVisibleAgentEvent(event: BaseEvent): boolean {
  return !INTERNAL_AGENT_EVENT_TYPES.has(event.type);
}

// Older runs may contain a provider diagnostic or rawEvent from before redaction.
// Preserve safe INCOMPLETE_STREAM diagnostics and typed platform error codes.
function publicRunEvent(event: BaseEvent, runId: string): BaseEvent {
  if (event.type !== EventType.RUN_ERROR) return event;
  const { code, message } = event as RunErrorEvent;
  if (code === "INCOMPLETE_STREAM") {
    const failure: RunErrorEvent = {
      type: EventType.RUN_ERROR,
      code: "INCOMPLETE_STREAM",
      message: PUBLIC_INCOMPLETE_MESSAGES.has(message) ? message : FAILED_RUN_MESSAGE,
    };
    return failure;
  }
  if (code && Object.hasOwn(assistantContextErrors, code)) {
    const typedCode = code as keyof typeof assistantContextErrors;
    return {
      type: EventType.RUN_ERROR,
      code: typedCode,
      message: assistantContextErrors[typedCode].message,
      metadata: { assistantRunId: runId },
    } satisfies RunErrorEvent;
  }
  return publicRunFailure();
}

function cancelledFinish(event: BaseEvent, stopped: boolean): BaseEvent {
  if (!stopped || event.subagentRunId || event.type !== EventType.RUN_FINISHED) return event;
  const finished = event as RunFinishedEvent;
  if (finished.outcome && finished.outcome.type !== "success") return finished;
  return { ...finished, outcome: { type: "cancelled" } } satisfies RunFinishedEvent;
}

// Legacy or live-streamed records can carry provisional prose from a step that failed
// with a protocol/content-filter error. Project only the affected step, bounded by its
// most recent tool result or step boundary, so earlier steps and tool receipts stay intact.
function historicalProtocolProse(
  rows: readonly StoredThreadEvent[],
): (event: BaseEvent) => BaseEvent | null {
  const omitted = new Set<BaseEvent>();
  const corrected = new Map<BaseEvent, RunErrorEvent>();
  const prose = new Map<string, string>();

  for (const [end, { runId, runStatus, event }] of rows.entries()) {
    if (event.subagentRunId) continue;
    const finished =
      event.type === EventType.RUN_FINISHED ? (event as RunFinishedEvent) : undefined;
    const reason =
      runStatus !== "stopped" &&
      finished &&
      (!finished.outcome || finished.outcome.type === "success")
        ? finished.metadata?.mastra?.finishReason
        : undefined;
    const errorCode = event.type === EventType.RUN_ERROR ? (event as RunErrorEvent).code : undefined;
    if (
      reason !== "content-filter" &&
      errorCode !== "ASSISTANT_TOOL_PROTOCOL" &&
      errorCode !== "ASSISTANT_CONTENT_FILTER"
    ) {
      continue;
    }

    let start = end;
    while (start > 0) {
      const previous = rows[start - 1]!;
      const type = previous.event.type;
      if (
        previous.runId !== runId ||
        (!previous.event.subagentRunId &&
          (type === EventType.RUN_STARTED ||
            type === EventType.STEP_STARTED ||
            type === EventType.STEP_FINISHED ||
            type === EventType.TOOL_CALL_RESULT))
      ) {
        break;
      }
      start--;
    }

    const assistantIds = new Set<string>();
    const stepParts: BaseEvent[] = [];
    const stepText = new Map<string, string>();
    let chunkId: string | null = null;
    for (let i = start; i < end; i++) {
      const part = rows[i]!.event;
      if (part.subagentRunId) continue;
      const id = eventMessageId(part);
      if (part.type === EventType.TEXT_MESSAGE_START || part.type === EventType.TEXT_MESSAGE_CHUNK) {
        if (id) {
          chunkId = id;
          const role = "role" in part ? part.role : undefined;
          if (role === "assistant" || role === undefined) assistantIds.add(id);
        }
      } else if (
        part.type !== EventType.TEXT_MESSAGE_CONTENT &&
        part.type !== EventType.TEXT_MESSAGE_END
      ) {
        continue;
      }
      const owner = id ?? (part.type === EventType.TEXT_MESSAGE_CHUNK ? chunkId : null);
      if (!owner || !assistantIds.has(owner)) continue;
      stepParts.push(part);
      if ("delta" in part && typeof part.delta === "string") {
        stepText.set(owner, (stepText.get(owner) ?? "") + part.delta);
      }
    }

    if (finished) {
      corrected.set(event, {
        type: EventType.RUN_ERROR,
        code: "ASSISTANT_CONTENT_FILTER",
        message: assistantContextErrors.ASSISTANT_CONTENT_FILTER.message,
      });
    }
    for (const part of stepParts) omitted.add(part);
    for (const [id, text] of stepText) prose.set(id, text);
  }

  // Some clients echoed history in a later input or snapshot.
  // Match both message ID and original text while preserving any native tool calls.
  const messages = (items: Message[]) =>
    items.flatMap((message) => {
      if (
        message.role !== "assistant" ||
        typeof message.content !== "string" ||
        !prose.has(message.id) ||
        message.content !== prose.get(message.id)
      ) {
        return [message];
      }
      return message.toolCalls?.length ? [{ ...message, content: "" }] : [];
    });

  return (event) => {
    const replacement = corrected.get(event);
    if (replacement) return replacement;
    if (omitted.has(event)) return null;
    if (!prose.size) return event;
    if (event.type === EventType.RUN_STARTED) {
      const started = event as RunStartedEvent;
      if (started.input?.messages) {
        return { ...started, input: { ...started.input, messages: messages(started.input.messages) } };
      }
    }
    if (event.type === EventType.MESSAGES_SNAPSHOT) {
      const snapshot = event as MessagesSnapshotEvent;
      return { ...snapshot, messages: messages(snapshot.messages) };
    }
    return event;
  };
}

// Project stored terminal reasons into an AG-UI display activity on both live delivery
// and replay. Its stable messageId makes reconnects idempotent while keeping stored
// assistant prose usable as model history.
function presentTerminalEvent(event: BaseEvent): BaseEvent[] {
  let runId: string;
  let code: string | undefined;
  let cancelled = false;
  let partial = false;
  if (event.type === EventType.RUN_ERROR) {
    const error = event as RunErrorEvent;
    if (
      !error.code ||
      !Object.hasOwn(assistantContextErrors, error.code) ||
      typeof error.metadata?.assistantRunId !== "string"
    ) {
      return [event];
    }
    runId = error.metadata.assistantRunId;
    code = error.code;
  } else if (event.type === EventType.RUN_FINISHED) {
    const finished = event as RunFinishedEvent;
    cancelled = finished.outcome?.type === "cancelled";
    partial = finished.metadata?.mastra?.finishReason === "length";
    if (!partial && !cancelled) return [event];
    runId = finished.runId;
  } else {
    return [event];
  }
  const notice: ActivitySnapshotEvent = {
    type: EventType.ACTIVITY_SNAPSHOT,
    activityType: ASSISTANT_OUTPUT_LIMIT_ACTIVITY,
    messageId: `assistant-output-limit:${runId}`,
    content: { runId, ...(code && { code }), ...(cancelled && { cancelled, partial }) },
  };
  return [notice, event];
}

type FinalStatus = Exclude<AgentRunStatus, "running" | "finalizing">;

type ActiveRun = {
  record: StartedAgentRun;
  agent: AgentRunnerRunRequest["agent"];
  stopRequested: boolean;
  ownershipLost: boolean;
  storeFailed: boolean;
  abortIssued: boolean;
  heartbeatTimer: ReturnType<typeof setTimeout> | null;
};

type PostgresAgentRunnerOptions = {
  store?: AgentRunStore;
  settleThread?: (threadId: string) => Promise<void>;
  leaseMs?: number;
  heartbeatMs?: number;
  connectPollMs?: number;
  /** Coalescing window (ms) for consecutive TEXT_MESSAGE_CONTENT deltas; 0 disables batching. */
  textCoalesceMs?: number;
  /** Frontend page tools whose calls a later run may answer; defaults to the product contract. */
  pageToolNames?: readonly string[];
};

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer.`);
  }
  return value;
}

function textStreamKey(event: TextMessageContentEvent): string {
  return `${event.subagentRunId ?? ""}\0${event.messageId}`;
}

function isRollbackErrorCode(code: unknown): boolean {
  return code === "ASSISTANT_TOOL_PROTOCOL" || code === "ASSISTANT_CONTENT_FILTER";
}

function eventMessageId(event: BaseEvent): string | null {
  if (!("messageId" in event)) return null;
  return typeof event.messageId === "string" ? event.messageId : null;
}

function historicMessageIds(events: readonly StoredAgentEvent[]): Set<string> {
  const ids = new Set<string>();
  for (const { event } of events) {
    const messageId = eventMessageId(event);
    if (messageId) ids.add(messageId);
    if (event.type !== EventType.RUN_STARTED) continue;
    for (const message of (event as RunStartedEvent).input?.messages ?? []) {
      ids.add(message.id);
    }
  }
  return ids;
}

function statusAfter(events: readonly BaseEvent[], stopRequested = false): FinalStatus {
  if (events.some((event) => event.type === EventType.RUN_ERROR)) return "failed";
  if (stopRequested || events.some(isCancelledRun)) return "stopped";
  return events.some((event) => event.type === EventType.RUN_FINISHED) ? "completed" : "interrupted";
}

/**
 * Durable, horizontally safe CopilotKit runner backed by the application's
 * existing PostgreSQL database.
 *
 * Completed and in-flight events are persisted individually so a reconnect on
 * another API instance can replay the same AG-UI stream. A renewable lease
 * recovers runs after process loss; stop requests are visible across instances.
 */
export class PostgresAgentRunner extends AgentRunner {
  private readonly store: AgentRunStore;
  private readonly settleThread?: PostgresAgentRunnerOptions["settleThread"];
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  private readonly connectPollMs: number;
  private readonly textCoalesceMs: number;
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly runTasks = new Set<Promise<void>>();
  private readonly pageToolNames: ReadonlySet<string>;

  constructor(options: PostgresAgentRunnerOptions = {}) {
    super();
    this.store = options.store ?? new PostgresAgentRunStore();
    this.settleThread = options.settleThread;
    this.pageToolNames = new Set(options.pageToolNames ?? ASSISTANT_PAGE_TOOL_NAMES);
    this.leaseMs = positiveInteger(options.leaseMs ?? DEFAULT_LEASE_MS, "leaseMs");
    this.heartbeatMs = positiveInteger(
      options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
      "heartbeatMs",
    );
    this.connectPollMs = positiveInteger(
      options.connectPollMs ?? DEFAULT_CONNECT_POLL_MS,
      "connectPollMs",
    );
    this.textCoalesceMs = nonNegativeInteger(
      options.textCoalesceMs ?? DEFAULT_TEXT_COALESCE_MS,
      "textCoalesceMs",
    );
    if (this.heartbeatMs >= this.leaseMs) {
      throw new Error("heartbeatMs must be shorter than leaseMs.");
    }
  }

  run(request: AgentRunnerRunRequest): Observable<BaseEvent> {
    if (this.activeRuns.has(request.threadId)) {
      throw new Error("Thread already running");
    }

    const subject = new ReplaySubject<BaseEvent>(Infinity);
    const task = this.executeRun(request, subject)
      .catch((error: unknown) => {
        if (error instanceof Error && error.message === "Thread already running") {
          subject.error(error);
          return;
        }
        this.logFailure("start", error);
        subject.error(new Error("Assistant persistence is unavailable."));
      })
      .finally(() => this.runTasks.delete(task));
    this.runTasks.add(task);
    return subject.asObservable().pipe(mergeMap(presentTerminalEvent));
  }

  connect(request: AgentRunnerConnectRequest): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let wake: (() => void) | null = null;

      const waitForPoll = () =>
        new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, this.connectPollMs);
        }).finally(() => {
          timer = null;
          wake = null;
        });

      void (async () => {
        await this.finalizeExpiredRun(request.threadId);
        const historic = await this.store.loadThreadEvents(request.threadId);
        let cursor = historic.at(-1)?.id;

        const project = historicalProtocolProse(historic);
        const visibleEvent = (row: StoredThreadEvent) => {
          const event = isClientVisibleAgentEvent(row.event) && project(row.event);
          return event
            ? publicRunEvent(cancelledFinish(event, row.runStatus === "stopped"), row.runId)
            : null;
        };
        const visibleHistory = historic.flatMap((row) => visibleEvent(row) ?? []);
        for (const event of compactEvents(visibleHistory)) {
          if (cancelled) return;
          subscriber.next(event);
        }

        const emitRows = (rows: readonly StoredThreadEvent[]) => {
          for (const row of rows) {
            cursor = row.id;
            const event = visibleEvent(row);
            if (event) subscriber.next(event);
          }
        };

        for (;;) {
          if (cancelled) return;
          emitRows(await this.store.loadThreadEvents(request.threadId, cursor));

          const active = await this.store.findActiveRun(request.threadId);
          if (active) {
            await waitForPoll();
            continue;
          }

          // If a process died, turn its expired open stream into a terminal
          // history entry before this connection completes.
          await this.finalizeExpiredRun(request.threadId);
          emitRows(await this.store.loadThreadEvents(request.threadId, cursor));
          if (!(await this.store.findActiveRun(request.threadId))) {
            subscriber.complete();
            return;
          }
        }
      })().catch((error: unknown) => {
        if (cancelled) return;
        this.logFailure("connect", error);
        subscriber.error(new Error("Assistant history is unavailable."));
      });

      return () => {
        cancelled = true;
        if (timer) clearTimeout(timer);
        wake?.();
      };
    }).pipe(mergeMap(presentTerminalEvent));
  }

  async isRunning(request: AgentRunnerIsRunningRequest): Promise<boolean> {
    await this.finalizeExpiredRun(request.threadId);
    return (await this.store.findActiveRun(request.threadId)) !== null;
  }

  async hasPendingPageToolCall(
    threadId: string,
    toolCallId: string,
  ): Promise<boolean> {
    return this.isPendingPageTool(await this.store.loadThreadEvents(threadId), toolCallId);
  }

  private isPendingPageTool(events: readonly StoredAgentEvent[], toolCallId: string): boolean {
    let pending = false;

    for (const { event } of events) {
      if (
        event.type === EventType.TOOL_CALL_START &&
        event.toolCallId === toolCallId &&
        typeof event.toolCallName === "string" &&
        this.pageToolNames.has(event.toolCallName)
      ) {
        pending = true;
        continue;
      }
      if (
        event.type === EventType.TOOL_CALL_RESULT &&
        event.toolCallId === toolCallId
      ) {
        pending = false;
        continue;
      }
      if (event.type !== EventType.RUN_STARTED) continue;
      const input = (event as RunStartedEvent).input;
      if (
        input?.messages?.some(
          (message) =>
            message.role === "tool" && message.toolCallId === toolCallId,
        )
      ) {
        pending = false;
      }
    }

    return pending;
  }

  /**
   * Delete replay and, when supplied, the canonical conversation under the same run admission lock.
   */
  async deleteThreadHistory(
    threadId: string,
    canonical?: CanonicalThreadDeletion,
  ): Promise<DeleteAgentThreadHistoryResult> {
    if (this.activeRuns.has(threadId)) {
      return { active: true, deletedRunCount: 0 };
    }
    await this.finalizeExpiredRun(threadId);
    if (this.activeRuns.has(threadId)) {
      return { active: true, deletedRunCount: 0 };
    }
    return this.store.deleteThreadHistory(threadId, canonical);
  }

  async stop(request: AgentRunnerStopRequest): Promise<boolean | undefined> {
    await this.finalizeExpiredRun(request.threadId);
    const stopped = await this.store.requestStop({
      threadId: request.threadId,
      ...(request.runId ? { runId: request.runId } : {}),
    });
    if (!stopped) return false;

    const active = this.activeRuns.get(request.threadId);
    if (active && active.record.runId === stopped.runId) {
      active.stopRequested = true;
      this.abort(active, "stop");
    }
    return true;
  }

  async shutdown(timeoutMs = 5_000): Promise<void> {
    const active = [...this.activeRuns.entries()];
    await Promise.allSettled(
      active.map(async ([threadId, run]) => {
        if (await this.store.requestStop({ threadId, runId: run.record.runId })) {
          run.stopRequested = true;
          this.abort(run, "shutdown");
        }
      }),
    );
    if (this.runTasks.size === 0) return;
    await Promise.race([
      Promise.allSettled([...this.runTasks]),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  private async executeRun(
    request: AgentRunnerRunRequest,
    subject: ReplaySubject<BaseEvent>,
  ): Promise<void> {
    await this.finalizeExpiredRun(request.threadId);
    const ownerToken = randomUUID();
    const userId = copilotUserContext.getStore();
    const attachmentIds = userId
      ? assistantAttachmentIds(request.input.messages ?? [])
      : [];
    const record = await this.store.startRun({
      canonicalThreadId: request.input.threadId,
      threadId: request.threadId,
      runId: request.input.runId,
      agentId: request.agent.agentId ?? "default",
      ownerToken,
      leaseMs: this.leaseMs,
      ...(userId ? { userId, attachmentIds } : {}),
    });
    if (!record) throw new Error("Thread already running");

    const active: ActiveRun = {
      record,
      agent: request.agent,
      stopRequested: false,
      ownershipLost: false,
      storeFailed: false,
      abortIssued: false,
      heartbeatTimer: null,
    };
    this.activeRuns.set(request.threadId, active);

    let pendingText: {
      event: TextMessageContentEvent;
      endEvent?: BaseEvent;
      timer: ReturnType<typeof setTimeout> | null;
    } | null = null;
    const clearPendingText = () => {
      if (pendingText?.timer) clearTimeout(pendingText.timer);
      pendingText = null;
    };

    try {
      const events: BaseEvent[] = [];
      let terminal: BaseEvent | undefined;
      let sequence = 0;
      let persistenceFailure: unknown;
      let persistenceQueue = Promise.resolve();
      const lastTextFlushAt = new Map<string, number>();

      const persist = (event: BaseEvent) => {
        events.push(event);
        subject.next(event);
        const eventSequence = sequence++;
        if (persistenceFailure || active.ownershipLost) return;
        persistenceQueue = persistenceQueue
          .then(async () => {
            const appended = await this.store.appendEvent({
              runRecordId: record.id,
              ownerToken: record.ownerToken,
              sequence: eventSequence,
              event,
            });
            if (!appended) throw new Error("AG-UI run lease was lost.");
          })
          .catch((error: unknown) => {
            persistenceFailure ??= error;
            active.storeFailed = true;
            this.abort(active, "persist");
          });
      };

      const flushPendingText = () => {
        if (!pendingText) return;
        const { event, endEvent, timer } = pendingText;
        if (timer) clearTimeout(timer);
        pendingText = null;
        lastTextFlushAt.set(textStreamKey(event), Date.now());
        persist(event);
        if (endEvent) persist(endEvent);
      };

      const enqueueTextContent = (textEvent: TextMessageContentEvent) => {
        if (this.textCoalesceMs === 0) {
          persist(textEvent);
          return;
        }
        const key = textStreamKey(textEvent);
        if (pendingText) {
          if (!pendingText.endEvent && textStreamKey(pendingText.event) === key) {
            pendingText.event = {
              ...pendingText.event,
              delta: pendingText.event.delta + textEvent.delta,
            };
            return;
          }
          flushPendingText();
        }
        const lastFlush = lastTextFlushAt.get(key);
        const elapsed =
          lastFlush === undefined ? this.textCoalesceMs : Date.now() - lastFlush;
        if (elapsed >= this.textCoalesceMs) {
          lastTextFlushAt.set(key, Date.now());
          persist(textEvent);
          return;
        }
        const delayMs = Math.max(1, this.textCoalesceMs - elapsed);
        pendingText = {
          event: textEvent,
          timer: setTimeout(() => {
            if (terminal || active.ownershipLost || active.storeFailed) {
              clearPendingText();
              return;
            }
            flushPendingText();
          }, delayMs),
        };
      };

      const finalize = (error?: unknown) => {
        const appended = finalizeRunEvents(events, {
          stopRequested: active.stopRequested,
          ...(error !== undefined && !active.stopRequested
            ? { interruptionMessage: FAILED_RUN_MESSAGE }
            : {}),
        });
        for (const appendedEvent of appended) {
          const event = publicRunEvent(appendedEvent, record.runId);
          subject.next(event);
          const eventSequence = sequence++;
          if (persistenceFailure || active.ownershipLost) continue;
          persistenceQueue = persistenceQueue
            .then(async () => {
              const stored = await this.store.appendEvent({
                runRecordId: record.id,
                ownerToken: record.ownerToken,
                sequence: eventSequence,
                event,
              });
              if (!stored) throw new Error("AG-UI run lease was lost.");
            })
            .catch((storeError: unknown) => {
              persistenceFailure ??= storeError;
              active.storeFailed = true;
            });
        }
      };

      this.scheduleHeartbeat(request.threadId, active, (error) => {
        persistenceFailure ??= error;
        active.storeFailed = true;
      });

      let runError: unknown;
      try {
        // Read history under the thread lease. Re-posting a previous input with a new
        // run ID must not start a paid model call, including historical frontend results.
        const previousEvents = await this.store.loadThreadEvents(request.threadId);
        const previousMessageIds = historicMessageIds(previousEvents);
        if (subscriptionAssistantContext.getStore()) {
          const last = request.input.messages?.at(-1);
          if (
            !last ||
            previousMessageIds.has(last.id) ||
            !(
              last.role === "user" ||
              (last.role === "tool" && this.isPendingPageTool(previousEvents, last.toolCallId))
            )
          ) {
            throw new Error("A fresh user message or pending tool result is required.");
          }
        }
        const receiving = () => {
          if (
            !terminal &&
            !active.ownershipLost &&
            !active.stopRequested &&
            !active.storeFailed &&
            this.activeRuns.get(request.threadId) === active
          ) {
            subject.next({
              type: EventType.CUSTOM,
              name: "assistant.phase",
              value: { phase: "receiving" },
            } as BaseEvent);
          }
        };
        await modelResponseProgress.run(receiving, () =>
          withinAssistantRun(record, () =>
            request.agent.runAgent(request.input, {
              onEvent: ({ event }) => {
                let processed = event;
                if (event.type === EventType.RUN_STARTED) {
                  const started = event as RunStartedEvent;
                  if (!started.input) {
                    const messages = request.input.messages?.filter(
                      (message) => !previousMessageIds.has(message.id),
                    );
                    processed = {
                      ...started,
                      input: {
                        ...request.input,
                        ...(messages ? { messages } : {}),
                      },
                    } as RunStartedEvent;
                  }
                }
                if (!isClientVisibleAgentEvent(processed)) {
                  if (
                    processed.type === EventType.REASONING_START ||
                    (processed.type as string) === "THINKING_START"
                  ) {
                    flushPendingText();
                    subject.next({
                      type: EventType.CUSTOM,
                      name: "assistant.phase",
                      value: { phase: "reasoning" },
                    } as BaseEvent);
                  }
                  return;
                }
                const eventForClient = publicRunEvent(processed, record.runId);
                if (
                  !processed.subagentRunId &&
                  (processed.type === EventType.RUN_FINISHED ||
                    processed.type === EventType.RUN_ERROR)
                ) {
                  if (
                    processed.type === EventType.RUN_ERROR &&
                    isRollbackErrorCode((eventForClient as RunErrorEvent).code)
                  ) {
                    clearPendingText();
                  } else {
                    flushPendingText();
                  }
                  // Preserve an earlier RUN_ERROR if a conflicting RUN_FINISHED follows.
                  if (!terminal || terminal.type !== EventType.RUN_ERROR) {
                    terminal = eventForClient;
                  }
                } else if (
                  eventForClient.type === EventType.TEXT_MESSAGE_CONTENT &&
                  typeof (eventForClient as TextMessageContentEvent).messageId === "string" &&
                  typeof (eventForClient as TextMessageContentEvent).delta === "string"
                ) {
                  enqueueTextContent(eventForClient as TextMessageContentEvent);
                } else if (
                  eventForClient.type === EventType.TEXT_MESSAGE_END &&
                  pendingText &&
                  !pendingText.endEvent &&
                  eventMessageId(eventForClient) === pendingText.event.messageId &&
                  (eventForClient.subagentRunId ?? "") === (pendingText.event.subagentRunId ?? "")
                ) {
                  // Hold a matching TEXT_MESSAGE_END with its buffered delta so a rollback
                  // RUN_ERROR emitted right after transformChunks's synthetic closer still
                  // discards un-flushed text instead of flushing it first.
                  pendingText.endEvent = eventForClient;
                } else {
                  flushPendingText();
                  persist(eventForClient);
                }
              },
            }),
          ),
        );
        if (active.ownershipLost || active.storeFailed) clearPendingText();
        else flushPendingText();
        await persistenceQueue;
        if (persistenceFailure) throw persistenceFailure;
      } catch (error) {
        if (
          active.ownershipLost ||
          active.storeFailed ||
          (error instanceof Error && isRollbackErrorCode(error.message))
        ) {
          clearPendingText();
        } else {
          flushPendingText();
        }
        runError = error;
        if (!active.stopRequested && !active.ownershipLost) {
          this.logFailure("run", error);
        }
      }

      if (!active.ownershipLost && !persistenceFailure) {
        try {
          const disposition = await this.store.beginFinalization(record);
          if (!disposition) {
            active.ownershipLost = true;
            this.logFailure("finish", new Error("AG-UI run ownership was lost."));
          } else {
            active.stopRequested = disposition.stopRequested;
          }
        } catch (error) {
          persistenceFailure ??= error;
          active.storeFailed = true;
          this.logFailure("finish", error);
        }
      }

      if (terminal && !active.stopRequested && !active.ownershipLost && !persistenceFailure) {
        persist(terminal);
      }
      finalize(runError);
      await persistenceQueue;
      // Terminal events have reached the client. Keep renewing this run's lease until any
      // background memory work settles so another replica cannot delete the thread underneath it.
      if (!active.ownershipLost && !persistenceFailure) {
        try {
          await this.settleThread?.(request.input.threadId);
        } catch (error) {
          this.logFailure("settle", error);
        }
      }
      const status = statusAfter(events, active.stopRequested);
      if (!active.ownershipLost && !persistenceFailure) {
        try {
          const finished = await this.store.finishRun({
            runRecordId: record.id,
            ownerToken: record.ownerToken,
            expectedStatus: "finalizing",
            status,
          });
          if (!finished) throw new Error("AG-UI run ownership was lost.");
        } catch (error) {
          this.logFailure("finish", error);
        }
      }

      subject.complete();
    } finally {
      clearPendingText();
      if (active.heartbeatTimer) clearTimeout(active.heartbeatTimer);
      if (this.activeRuns.get(request.threadId) === active) {
        this.activeRuns.delete(request.threadId);
      }
    }
  }

  private scheduleHeartbeat(
    threadId: string,
    active: ActiveRun,
    onFailure: (error: unknown) => void,
  ): void {
    const beat = async () => {
      if (this.activeRuns.get(threadId) !== active || active.storeFailed) return;
      try {
        const heartbeat = await this.store.heartbeat({
          runRecordId: active.record.id,
          ownerToken: active.record.ownerToken,
          leaseMs: this.leaseMs,
        });
        if (!heartbeat) {
          active.ownershipLost = true;
          this.abort(active, "lease");
          return;
        }
        if (heartbeat.stopRequested) {
          active.stopRequested = true;
          this.abort(active, "stop");
        }
      } catch (error) {
        onFailure(error);
        this.abort(active, "heartbeat");
      }
      if (this.activeRuns.get(threadId) === active && !active.storeFailed) {
        active.heartbeatTimer = setTimeout(beat, this.heartbeatMs);
      }
    };
    active.heartbeatTimer = setTimeout(beat, this.heartbeatMs);
  }

  private abort(active: ActiveRun, stage: string): void {
    if (active.abortIssued) return;
    active.abortIssued = true;
    try {
      active.agent.abortRun();
    } catch (error) {
      this.logFailure(`${stage}_abort`, error);
    }
  }

  private async finalizeExpiredRun(threadId: string): Promise<void> {
    const ownerToken = randomUUID();
    const claimed = await this.store.claimExpiredRun({
      threadId,
      ownerToken,
      leaseMs: this.leaseMs,
    });
    if (!claimed) return;

    try {
      const stored = await this.store.loadRunEvents(claimed.id);
      const events = stored.map((row) => row.event);
      // The recovery finalizer adds a synthetic error to unterminated runs unless stop was requested.
      const status = statusAfter(events, claimed.stopRequested);
      let sequence = (stored.at(-1)?.sequence ?? -1) + 1;
      for (const event of finalizeRunEvents(events, {
        stopRequested: claimed.stopRequested,
        ...(!claimed.stopRequested ? { interruptionMessage: INTERRUPTED_RUN_MESSAGE } : {}),
      })) {
        const appended = await this.store.appendEvent({
          runRecordId: claimed.id,
          ownerToken: claimed.ownerToken,
          sequence: sequence++,
          event: publicRunEvent(event, claimed.runId),
        });
        if (!appended) throw new Error("Expired AG-UI run ownership was lost.");
      }
      const finished = await this.store.finishRun({
        runRecordId: claimed.id,
        ownerToken: claimed.ownerToken,
        expectedStatus: "finalizing",
        status,
      });
      if (!finished) throw new Error("Expired AG-UI run ownership was lost.");
    } catch (error) {
      this.logFailure("recover", error);
      // The finalizing lease expires and another request can retry recovery.
    }
  }

  private logFailure(stage: string, error: unknown): void {
    logError("ag_ui_runner_error", error, { stage });
  }
}
