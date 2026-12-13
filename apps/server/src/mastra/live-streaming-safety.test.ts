import { describe, expect, it, spyOn } from "bun:test";
import { ASSISTANT_OUTPUT_LIMIT_ACTIVITY } from "@northwind/product/assistant-contracts";
import { EventType, type BaseEvent } from "@ag-ui/client";
import { MastraAgent } from "@ag-ui/mastra";
import { Agent } from "@mastra/core/agent";
import { RequestContext } from "@mastra/core/request-context";
import { InMemoryStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import { lastValueFrom, toArray } from "rxjs";

import { createFailedStreamMemoryGuardProcessor } from "./failed-stream-memory-guard";
import { guardAssistantModel } from "./model-protocol";
import type {
  AgentRunStore,
  StartedAgentRun,
  StoredAgentEvent,
  StoredThreadEvent,
} from "./postgres-agent-run-store";
import { PostgresAgentRunner } from "./postgres-agent-runner";
import { redactMastraRunErrors, withTypedStreamErrors } from "./run-lifecycle";

type FakePart = {
  type: string;
  id?: string;
  delta?: string;
  finishReason?: string;
  usage?: {
    inputTokens: { total: number; noCache: number; cacheRead: number; cacheWrite: number };
    outputTokens: { total: number; text: number; reasoning: number };
  };
};

const emptyUsage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
};

function makeGuardedModel(
  doStream: (options?: {
    tools?: { name?: string }[];
    toolChoice?: { type?: string };
  }) => Promise<{ stream: ReadableStream<FakePart> }>,
) {
  const base = {
    specificationVersion: "v2" as const,
    provider: "fixture",
    modelId: "fixture-live",
    supportedUrls: {},
    doGenerate: doStream,
    doStream,
  };
  return guardAssistantModel(base as never);
}

async function createMemoryHarness(model: ReturnType<typeof makeGuardedModel>) {
  const storage = new InMemoryStore({ id: `live-stream-${crypto.randomUUID()}` });
  const memory = new Memory({
    storage,
    options: { lastMessages: 10, semanticRecall: false, generateTitle: false },
  });
  const agent = new Agent({
    id: "live-stream-safety-agent",
    name: "Live Stream Safety Agent",
    instructions: "Answer concisely.",
    model: model as never,
    maxRetries: 2,
    memory,
    outputProcessors: [createFailedStreamMemoryGuardProcessor()],
    defaultOptions: { maxSteps: 2 },
  });
  const requestContext = new RequestContext();
  const adapter = new MastraAgent({
    agent: withTypedStreamErrors(agent) as never,
    agentId: "live-stream-safety-agent",
    resourceId: "user-1",
    requestContext: requestContext as never,
  }).use(redactMastraRunErrors);
  return { agent, memory, adapter };
}

function runPayload(threadId: string, runId: string, prompt = "Summarize my notes") {
  return {
    threadId,
    runId,
    context: [],
    tools: [],
    state: {},
    forwardedProps: {},
    messages: [{ id: `u-${runId}`, role: "user" as const, content: prompt }],
  };
}

function collectText(events: readonly BaseEvent[]): string {
  return events
    .flatMap((event) =>
      (event.type === EventType.TEXT_MESSAGE_CONTENT ||
        event.type === EventType.TEXT_MESSAGE_CHUNK) &&
      "delta" in event &&
      typeof event.delta === "string"
        ? [event.delta]
        : [],
    )
    .join("");
}

function makeInMemoryRunStore() {
  const runs: Array<{
    id: string;
    threadId: string;
    runId: string;
    ownerToken: string;
    status: "running" | "finalizing" | "completed" | "failed" | "stopped" | "interrupted";
    events: StoredAgentEvent[];
  }> = [];
  let seqId = 1;
  const store: AgentRunStore = {
    async startRun(input): Promise<StartedAgentRun | null> {
      const record = {
        id: String(runs.length + 1),
        threadId: input.threadId,
        runId: input.runId,
        ownerToken: input.ownerToken,
        status: "running" as const,
        events: [],
      };
      runs.push(record);
      return {
        id: record.id,
        runId: record.runId,
        ownerToken: record.ownerToken,
        parentRunId: null,
      };
    },
    async appendEvent(input) {
      const run = runs.find((r) => r.id === input.runRecordId && r.ownerToken === input.ownerToken);
      if (!run) return false;
      run.events.push({ id: String(seqId++), sequence: input.sequence, event: input.event });
      return true;
    },
    async heartbeat() {
      return { stopRequested: false };
    },
    async beginFinalization() {
      return { stopRequested: false };
    },
    async finishRun(input) {
      const run = runs.find((r) => r.id === input.runRecordId && r.ownerToken === input.ownerToken);
      if (!run) return false;
      run.status = input.status;
      return true;
    },
    async claimExpiredRun() {
      return null;
    },
    async requestStop() {
      return null;
    },
    async findActiveRun(threadId) {
      const active = runs.find(
        (r) => r.threadId === threadId && (r.status === "running" || r.status === "finalizing"),
      );
      return active ? { runId: active.runId } : null;
    },
    async loadRunEvents(runRecordId) {
      return runs.find((r) => r.id === runRecordId)?.events ?? [];
    },
    async loadThreadEvents(threadId, afterEventId): Promise<StoredThreadEvent[]> {
      const all = runs
        .filter((r) => r.threadId === threadId)
        .flatMap((r) => r.events.map((e) => ({ ...e, runId: r.runId, runStatus: r.status })));
      if (!afterEventId) return all;
      const idx = all.findIndex((e) => e.id === afterEventId);
      return idx >= 0 ? all.slice(idx + 1) : all;
    },
    async deleteThreadHistory() {
      return { active: false, deletedRunCount: 0 };
    },
  };
  return { store, runs };
}

describe("live streaming safety invariants", () => {
  it("prevents silent mid-stream retry concatenation and strips failed prose from Mastra memory", async () => {
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    try {
      let modelCalls = 0;
      const model = makeGuardedModel(async () => {
        modelCalls += 1;
        let step = 0;
        return {
          stream: new ReadableStream<FakePart>({
            pull(c) {
              step += 1;
              if (step === 1) c.enqueue({ type: "stream-start" });
              else if (step === 2) c.enqueue({ type: "text-start", id: "live-1" });
              else if (step === 3) {
                c.enqueue({ type: "text-delta", id: "live-1", delta: "ATTEMPT_1_PARTIAL " });
              } else {
                c.error(
                  Object.assign(new Error("read ECONNRESET"), {
                    code: "ECONNRESET",
                    isRetryable: true,
                  }),
                );
              }
            },
          }),
        };
      });

      const { agent, memory, adapter } = await createMemoryHarness(model);
      const agUiThread = `thread-agui-${crypto.randomUUID()}`;
      const cloned = adapter.clone();
      cloned.threadId = agUiThread;
      const events: BaseEvent[] = [];
      await cloned.runAgent(runPayload(agUiThread, "run-econnreset"), {
        onEvent: ({ event }) => {
          events.push(event);
        },
      });

      expect(modelCalls).toBe(1);
      expect(collectText(events)).toBe("ATTEMPT_1_PARTIAL ");
      expect(events.filter((e) => e.type === EventType.RUN_ERROR)).toMatchObject([
        { code: "MASTRA_RUN_FAILED" },
      ]);
      expect(events.filter((e) => e.type === EventType.RUN_FINISHED)).toHaveLength(0);

      modelCalls = 0;
      const directThread = `thread-direct-${crypto.randomUUID()}`;
      const stream = await agent.stream("Summarize my notes", {
        memory: { thread: directThread, resource: "user-1" },
      });
      for await (const _chunk of stream.fullStream) {
        /* drain */
      }
      expect(modelCalls).toBe(1);
      const recalled = await memory.recall({ threadId: directThread, resourceId: "user-1" });
      expect(recalled.messages.length).toBeGreaterThan(0);
      const serialized = JSON.stringify(recalled.messages);
      expect(serialized).toContain("Summarize my notes");
      expect(serialized).not.toContain("ATTEMPT_1_PARTIAL");
    } finally {
      errorLog.mockRestore();
    }
  });

  it("allows transparent retry when a transport disconnect happens before any visible text", async () => {
    let modelCalls = 0;
    const model = makeGuardedModel(async () => {
      modelCalls += 1;
      if (modelCalls === 1) {
        return {
          stream: new ReadableStream<FakePart>({
            start(c) {
              c.enqueue({ type: "stream-start" });
              c.error(
                Object.assign(new Error("read ECONNRESET"), {
                  code: "ECONNRESET",
                  isRetryable: true,
                }),
              );
            },
          }),
        };
      }
      return {
        stream: ReadableStream.from<FakePart>([
          { type: "stream-start" },
          { type: "text-start", id: "clean-2" },
          { type: "text-delta", id: "clean-2", delta: "CLEAN_RETRY_ANSWER" },
          { type: "text-end", id: "clean-2" },
          { type: "finish", finishReason: "stop", usage: emptyUsage },
        ]),
      };
    });

    const { memory, adapter } = await createMemoryHarness(model);
    const threadId = `thread-${crypto.randomUUID()}`;
    const cloned = adapter.clone();
    cloned.threadId = threadId;
    const events: BaseEvent[] = [];
    await cloned.runAgent(runPayload(threadId, "run-pre-text-retry"), {
      onEvent: ({ event }) => {
        events.push(event);
      },
    });

    expect(modelCalls).toBe(2);
    expect(collectText(events)).toBe("CLEAN_RETRY_ANSWER");
    expect(events.filter((e) => e.type === EventType.RUN_FINISHED)).toHaveLength(1);
    const recalled = await memory.recall({ threadId, resourceId: "user-1" });
    expect(JSON.stringify(recalled.messages)).toContain("CLEAN_RETRY_ANSWER");
  });

  it("drops trailing buffered deltas on content-filter, emits typed activity notice, and strips filtered text on replay and memory", async () => {
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    try {
      const gate = Promise.withResolvers<void>();
      const model = makeGuardedModel(async () => ({
        stream: new ReadableStream<FakePart>({
          start(c) {
            c.enqueue({ type: "stream-start" });
            c.enqueue({ type: "text-start", id: "cf-1" });
            c.enqueue({ type: "text-delta", id: "cf-1", delta: "LEADING_PROSE " });
            void gate.promise.then(() => {
              c.enqueue({ type: "text-delta", id: "cf-1", delta: "BUFFERED_SHOULD_DISCARD " });
              c.enqueue({ type: "text-end", id: "cf-1" });
              c.enqueue({ type: "finish", finishReason: "content-filter", usage: emptyUsage });
              c.close();
            });
          },
        }),
      }));

      const { agent, memory, adapter } = await createMemoryHarness(model);
      const { store, runs } = makeInMemoryRunStore();
      const runner = new PostgresAgentRunner({
        store,
        leaseMs: 1_000,
        heartbeatMs: 200,
        textCoalesceMs: 200,
      });
      const threadId = `thread-${crypto.randomUUID()}`;
      const seenBeforeFinish: string[] = [];
      const firstChunkArrived = Promise.withResolvers<void>();

      const liveEvents: BaseEvent[] = [];
      const done = new Promise<void>((resolve, reject) => {
        runner
          .run({
            threadId,
            agent: adapter.clone() as never,
            input: runPayload(threadId, "run-content-filter"),
          })
          .subscribe({
            next(event) {
              liveEvents.push(event);
              if (
                event.type === EventType.TEXT_MESSAGE_CONTENT &&
                "delta" in event &&
                typeof event.delta === "string"
              ) {
                seenBeforeFinish.push(event.delta);
                firstChunkArrived.resolve();
              }
            },
            error: reject,
            complete: resolve,
          });
      });

      await firstChunkArrived.promise;
      expect(seenBeforeFinish).toEqual(["LEADING_PROSE "]);
      gate.resolve();
      await done;

      expect(JSON.stringify(liveEvents)).not.toContain("BUFFERED_SHOULD_DISCARD");
      expect(JSON.stringify(runs[0]?.events ?? [])).not.toContain("BUFFERED_SHOULD_DISCARD");
      expect(liveEvents).toContainEqual({
        type: EventType.ACTIVITY_SNAPSHOT,
        activityType: ASSISTANT_OUTPUT_LIMIT_ACTIVITY,
        messageId: "assistant-output-limit:run-content-filter",
        content: { runId: "run-content-filter", code: "ASSISTANT_CONTENT_FILTER" },
      });
      expect(liveEvents.filter((e) => e.type === EventType.RUN_ERROR)).toMatchObject([
        { code: "ASSISTANT_CONTENT_FILTER" },
      ]);

      const replayed = await lastValueFrom(runner.connect({ threadId }).pipe(toArray()));
      expect(JSON.stringify(replayed)).not.toContain("LEADING_PROSE");
      expect(JSON.stringify(replayed)).not.toContain("BUFFERED_SHOULD_DISCARD");
      expect(replayed.at(-1)).toMatchObject({
        type: EventType.RUN_ERROR,
        code: "ASSISTANT_CONTENT_FILTER",
      });

      const directThread = `thread-cf-mem-${crypto.randomUUID()}`;
      const directStream = await agent.stream("Summarize my notes", {
        memory: { thread: directThread, resource: "user-1" },
      });
      for await (const _chunk of directStream.fullStream) {
        /* drain */
      }
      const recalled = await memory.recall({ threadId: directThread, resourceId: "user-1" });
      expect(JSON.stringify(recalled.messages)).not.toContain("LEADING_PROSE");
    } finally {
      errorLog.mockRestore();
    }
  });

  it("projects an output-limit activity notice on both live delivery and replay when finishReason is length", async () => {
    const model = makeGuardedModel(async () => ({
      stream: ReadableStream.from<FakePart>([
        { type: "stream-start" },
        { type: "text-start", id: "len-1" },
        { type: "text-delta", id: "len-1", delta: "Truncated answer" },
        { type: "text-end", id: "len-1" },
        { type: "finish", finishReason: "length", usage: emptyUsage },
      ]),
    }));

    const { adapter } = await createMemoryHarness(model);
    const { store } = makeInMemoryRunStore();
    const runner = new PostgresAgentRunner({ store, leaseMs: 1_000, heartbeatMs: 200 });
    const threadId = `thread-${crypto.randomUUID()}`;
    const live = await lastValueFrom(
      runner
        .run({
          threadId,
          agent: adapter.clone() as never,
          input: runPayload(threadId, "run-length"),
        })
        .pipe(toArray()),
    );
    const replayed = await lastValueFrom(runner.connect({ threadId }).pipe(toArray()));

    const expectedNotice = {
      type: EventType.ACTIVITY_SNAPSHOT,
      activityType: ASSISTANT_OUTPUT_LIMIT_ACTIVITY,
      messageId: "assistant-output-limit:run-length",
      content: { runId: "run-length" },
    };
    expect(live).toContainEqual(expectedNotice);
    expect(replayed).toContainEqual(expectedNotice);
  });
});
