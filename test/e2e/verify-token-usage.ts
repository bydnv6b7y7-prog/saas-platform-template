import assert from "node:assert/strict";
import { ASSISTANT_AGENT_ID } from "@northwind/product/assistant-contracts";
import { startMockLlm } from "./mock-llm";

// Only a disposable loopback PostgreSQL database and the local model fixture are used.
const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("Pass the published port of the local mastra_probe PostgreSQL container.");
}

function receipt(input: number, output: number, cached: number) {
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    prompt_tokens_details: { cached_tokens: cached },
  };
}

const providerReplies = [
  { model: "provider-snapshot-a", usage: receipt(100, 11, 32) },
  { model: "provider-snapshot-b", usage: receipt(200, 17, 64), usageOnFinish: true },
  { usage: null },
  { usage: receipt(0, 0, 0) },
  { usage: null, holdOpen: true },
  { model: "provider-snapshot-c", usage: receipt(41, 13, 9) },
];
const requests: { stream: boolean; includeUsage: boolean }[] = [];
const fixture = startMockLlm(
  0,
  [{ when: /load the skill/, tool: "skill", arguments: { name: "notes-workflow" } }],
  (call, options) => {
    requests.push(options);
    const reply = providerReplies[call - 1];
    assert.ok(reply, "Unexpected provider call");
    return reply;
  },
);
Object.assign(process.env, {
  DATABASE_URL: `postgresql://postgres:local-proof-only@127.0.0.1:${port}/mastra_probe`,
  BETTER_AUTH_SECRET: "test-only-secret-test-only-secret-123",
  BETTER_AUTH_URL: "http://127.0.0.1:3000",
  CORS_ORIGIN: "http://127.0.0.1:3001",
  APP_STORE_ENABLED: "false",
  COPILOT_MODEL_PROVIDER: "openai-compatible",
  COPILOT_MODEL: "e2e-model",
  LLM_API_KEY: "fixture-only",
  LLM_BASE_URL: new URL("/v1", fixture.url).toString(),
});

try {
  await import("../../apps/server/src/mastra/migrate");
  const { mastra } = await import("../../apps/server/src/mastra/index");
  const { createUserRequestContext } = await import("../../apps/server/src/mastra/request-context");
  const { closeDb, rawQuery } = await import("../../packages/db/src/index");
  try {
    const agent = mastra.getAgent(ASSISTANT_AGENT_ID);
    for (const scenario of ["load the skill", "injected missing receipt", "reported zero", "cancel", "nonstream"] as const) {
      const abort = new AbortController();
      const options = {
        memory: { thread: crypto.randomUUID(), resource: "local-token-proof" },
        maxSteps: 2,
        requestContext: createUserRequestContext("local-token-proof"),
        abortSignal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]),
      };
      let traceId: string | undefined;
      if (scenario === "nonstream") {
        traceId = (await agent.generate(scenario, options)).traceId;
      } else {
        const output = await agent.stream(scenario, options);
        for await (const part of output.fullStream) {
          if (scenario === "cancel" && part.type === "text-delta") abort.abort();
          if (part.type === "error") throw new Error("Model fixture failed", { cause: part.payload });
        }
        traceId = output.traceId;
      }
      if (scenario === "cancel") assert.ok(abort.signal.aborted);
      assert.ok(traceId);
      await mastra.observability?.flush();
      const { rows } = await rawQuery<{
        model: string; provider: string; outcome: string;
        attributes: { responseModel?: string; usage?: {
          inputTokens?: number; outputTokens?: number; inputDetails?: { cacheRead?: number };
        } };
      }>(`SELECT model, provider, attributes, outcome FROM mastra.mastra_ai_spans
           WHERE "traceId" = $1 AND "spanType" = 'model_inference'
           ORDER BY "startedAt", "spanId"`, [traceId]);
      const records = rows.map(({ model, provider, attributes, outcome }) => ({
        model, provider, responseModel: attributes.responseModel ?? null,
        outcome, usage: attributes.usage ?? null,
      }));
      console.log(JSON.stringify({ scenario, traceId, spans: records }));
      assert.equal(rows.length, scenario === "load the skill" ? 2 : 1);
      const usage = records.map(({ usage }) => [usage?.inputTokens, usage?.outputTokens, usage?.inputDetails?.cacheRead]);
      if (scenario === "load the skill") {
        assert.deepEqual(usage, [[100, 11, 32], [200, 17, 64]]);
        assert.deepEqual(records.map(r => r.responseModel), ["provider-snapshot-a", "provider-snapshot-b"]);
        assert.deepEqual(records.map(r => r.model), ["e2e-model", "e2e-model"]);
      } else if (scenario === "reported zero") {
        assert.deepEqual(usage, [[0, 0, 0]]);
      } else if (scenario === "nonstream") {
        assert.deepEqual(usage, [[41, 13, 9]]);
        assert.equal(records[0]?.responseModel, "provider-snapshot-c");
      } else {
        assert.deepEqual(usage, [[undefined, undefined, undefined]]);
      }
      assert.ok(records.every(r => r.outcome === (scenario === "cancel" ? "interrupted" : "success")));
    }
    assert.deepEqual(requests, [
      ...Array.from({ length: 5 }, () => ({ stream: true, includeUsage: true })),
      { stream: false, includeUsage: false },
    ]);
  } finally {
    await mastra.shutdown();
    await closeDb();
  }
} finally {
  await fixture.stop();
}
