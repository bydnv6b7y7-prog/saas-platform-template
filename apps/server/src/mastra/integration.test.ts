import { describe, expect, it, mock } from "bun:test";
import { RunFinishedEventSchema } from "@ag-ui/core/schemas";
import { MastraAgent } from "@ag-ui/mastra";
import { MASTRA_RESOURCE_ID_KEY, type RequestContext } from "@mastra/core/request-context";
import { lastValueFrom } from "rxjs";

import { withRequestLog } from "../logging";
import { ASSISTANT_AGENT_ID } from "@northwind/product/assistant-contracts";

import { COPILOT_RUNTIME_PATH, MASTRA_SCHEMA_NAME } from "./constants";
import { agUiAgentRunner } from "./agent-runner";
import { copilotRuntimeApp } from "./copilot-runtime";
import { mastra } from "./index";
import { PostgresAgentRunner } from "./postgres-agent-runner";
import {
  assistantRequestContextSchema,
  createUserRequestContext,
} from "./request-context";
import { mastraStorage } from "./storage";

describe("Mastra + CopilotKit integration", () => {
  it("registers the product assistant with memory, storage, and observability", async () => {
    const agent = mastra.getAgent(ASSISTANT_AGENT_ID);
    // The thread API and account deletion read and erase the assistant's memory.
    const memory = await agent.getMemory({
      requestContext: createUserRequestContext("memory-scope-test") as RequestContext,
    });

    expect(memory).toBeDefined();
    expect(mastra.getStorage()?.id).toBe(mastraStorage.id);
    expect(mastra.observability).toBeDefined();
    expect(MASTRA_SCHEMA_NAME).toBe("mastra");
    expect(agUiAgentRunner).toBeInstanceOf(PostgresAgentRunner);
  });

  it("requires authentication before model work", async () => {
    const response = await copilotRuntimeApp.request(
      `http://localhost${COPILOT_RUNTIME_PATH}/info`,
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "unauthorized" });
  });

  it("separates memory ownership from safe trace correlation", async () => {
    await withRequestLog("req-safe", async () => {
      const requestContext = createUserRequestContext(
        "user-1",
        new Date("2026-08-31T23:59:59.000Z"),
      );

      expect(requestContext.getRaw(MASTRA_RESOURCE_ID_KEY)).toBe("user-1");
      expect(requestContext.get("requestId")).toBe("req-safe");
      expect(requestContext.get("requestStartedAt")).toBe(
        "2026-08-31T23:59:59.000Z",
      );
      expect(requestContext.all).not.toHaveProperty("userId");
      expect(
        assistantRequestContextSchema.safeParse(requestContext.all).success,
      ).toBe(true);
    });
  });

  it("keeps authenticated context and page data scoped to each cloned run and resume", async () => {
    const host = await withRequestLog("req-safe", async () =>
      createUserRequestContext("user-1", new Date("2026-08-31T23:59:59Z")),
    );
    type StreamOptions = { requestContext: RequestContext; abortSignal: AbortSignal };
    type StreamResult = { fullStream: Iterable<unknown> | AsyncIterable<unknown> };
    const memoryContexts: RequestContext[] = [];
    const local = {
      getMemory: ({ requestContext }: { requestContext: RequestContext }) => {
        memoryContexts.push(requestContext);
      },
      listTools: () => ({}),
      stream: mock((_messages: unknown, _options: StreamOptions): StreamResult => ({
        fullStream: [{
          type: "tool-call-suspended",
          payload: { toolCallId: "call-1", toolName: "review", args: {} },
        }],
      })),
      resumeStream: mock((_answer: unknown, _options: StreamOptions) => ({ fullStream: [] })),
    };
    type Config = ConstructorParameters<typeof MastraAgent>[0];
    const adapter = new MastraAgent({
      agent: local as unknown as Config["agent"],
      requestContext: host as unknown as Config["requestContext"],
      resourceId: "user-1",
      runGuidance: false,
    });
    const first = {
      runId: "first", threadId: "thread", messages: [], tools: [],
      context: [{ description: "Page", value: "notes" }],
    };
    const { outcome } = RunFinishedEventSchema.parse(
      await lastValueFrom(adapter.clone().run(first)),
    );
    if (outcome?.type !== "interrupt") throw new Error("Expected a suspended tool call");
    const initialContext = local.stream.mock.calls[0]![1].requestContext;
    expect(new Set(memoryContexts).size).toBe(1);
    expect(memoryContexts[0]).toBe(initialContext);
    memoryContexts.length = 0;

    const continuation = {
      ...first, runId: "second", context: [{ description: "Page", value: "settings" }],
      resume: [{ interruptId: outcome.interrupts[0]!.id, status: "resolved" as const, payload: true }],
    };
    const completed = await lastValueFrom(adapter.clone().run(continuation));
    expect(completed).toMatchObject({ type: "RUN_FINISHED", runId: "second" });
    expect(local.resumeStream.mock.calls[0]![0]).toBe(true);
    const resumedContext = local.resumeStream.mock.calls[0]![1].requestContext;
    expect(new Set(memoryContexts).size).toBe(1);
    expect(memoryContexts[0]).toBe(resumedContext);

    expect(new Set([host, initialContext, resumedContext]).size).toBe(3);
    expect(host.getRaw("ag-ui")).toBeUndefined();
    for (const [context, input] of [[initialContext, first], [resumedContext, continuation]] as const) {
      expect(context.getRaw("ag-ui")).toEqual({ context: input.context });
      expect(context.getRaw(MASTRA_RESOURCE_ID_KEY)).toBe("user-1");
      expect(context.get("requestId")).toBe("req-safe");
      expect(context.get("requestStartedAt")).toBe("2026-08-31T23:59:59.000Z");
    }

    const started = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    local.stream.mockImplementationOnce((_messages, options) => {
      started.resolve(options.abortSignal);
      return { fullStream: (async function* () { await release.promise; })() };
    });
    const active = adapter.clone();
    const completion = lastValueFrom(active.run({ ...first, runId: "third" }));
    const signal = await started.promise;
    active.abortRun();
    try {
      expect(signal.aborted).toBe(true);
      expect(await completion).toMatchObject({ outcome: { type: "cancelled" } });
    } finally {
      release.resolve();
    }
  });
});
