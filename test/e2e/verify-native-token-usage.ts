import assert from "node:assert/strict";
import { ASSISTANT_AGENT_ID } from "@northwind/product/assistant-contracts";

const port = Number(process.argv[2]);
const route = process.argv[3];
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, "Pass the mastra_probe loopback PostgreSQL port.");
assert.ok(route === "deepseek" || route === "openrouter", "Select deepseek or openrouter.");

const deepseek = route === "deepseek";
const endpoint = deepseek ? "https://api.deepseek.com/chat/completions" : "https://openrouter.ai/api/v1/chat/completions";
const requestedModel = deepseek ? "deepseek-v4-flash" : "anthropic/claude-sonnet-4.6";
const responseModel = `${route}-test-snapshot`;
Object.assign(process.env, {
  DATABASE_URL: `postgresql://postgres:local-proof-only@127.0.0.1:${port}/mastra_probe`,
  BETTER_AUTH_SECRET: "test-only-secret-test-only-secret-123",
  BETTER_AUTH_URL: "http://127.0.0.1:3000",
  CORS_ORIGIN: "http://127.0.0.1:3001",
  APP_STORE_ENABLED: "false",
  COPILOT_MODEL_PROVIDER: route,
  COPILOT_MODEL: requestedModel,
  DEEPSEEK_API_KEY: "fixture-only",
  OPENROUTER_API_KEY: "fixture-only",
});

const usage = {
  prompt_tokens: 101, completion_tokens: 16, total_tokens: 117,
  completion_tokens_details: { reasoning_tokens: 6 },
  ...(deepseek
    ? { prompt_cache_hit_tokens: 35, prompt_cache_miss_tokens: 66 }
    : { prompt_tokens_details: { cached_tokens: 35, cache_write_tokens: 13 } }),
};
const stopChoice = {
  index: 0, finish_reason: "stop",
  ...(deepseek ? { delta: {} } : { delta: { content: "", role: "assistant" }, native_finish_reason: "stop" }),
};
const base = { id: "native-test-response", model: responseModel, object: "chat.completion.chunk", created: 1_790_000_000 };
function event(choices: object[], counters?: typeof usage | null) {
  return "data: " + JSON.stringify({ ...base, choices, usage: counters }) + "\n\n";
}

const originalFetch = globalThis.fetch;
let calls = 0;
let includeUsage: boolean | undefined;
// Install before Mastra resolves its native SDKs. No HTTP request leaves this process.
globalThis.fetch = Object.assign(async (...[input, init]: Parameters<typeof fetch>) => {
  const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
  assert.equal(request.url, endpoint);
  assert.equal(request.method, "POST");
  const body = await request.json() as { model: string; stream: boolean; stream_options?: { include_usage?: boolean } };
  assert.equal(body.model, requestedModel);
  assert.equal(body.stream, true);
  includeUsage = body.stream_options?.include_usage;
  if (deepseek) assert.equal(includeUsage, true);
  calls++;
  // DeepSeek attaches usage to its final choice. OpenRouter sends a second stop choice with usage.
  const content = event([{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null }], deepseek ? null : undefined);
  const tail = (deepseek ? "" : event([stopChoice])) + event([stopChoice], usage);
  return new Response(content + tail + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
}, { preconnect() {} });

try {
  await import("../../apps/server/src/mastra/migrate");
  const { mastra } = await import("../../apps/server/src/mastra/index");
  const { createUserRequestContext } = await import("../../apps/server/src/mastra/request-context");
  const { rawQuery, closeDb } = await import("../../packages/db/src/index");
  try {
    const owner = "local-native-usage-proof";
    const run = await mastra.getAgent(ASSISTANT_AGENT_ID).stream("Reply with hello", {
      memory: { resource: owner, thread: crypto.randomUUID() },
      requestContext: createUserRequestContext(owner),
      maxSteps: 1,
      abortSignal: AbortSignal.timeout(15_000),
    });
    for await (const part of run.fullStream) {
      if (part.type === "error") throw new Error("Native model stream failed", { cause: part.payload });
    }
    assert.equal(calls, 1);
    assert.ok(run.traceId);
    await mastra.observability?.flush();
    const { rows } = await rawQuery(`SELECT outcome, attributes->>'provider' AS provider,
             attributes->>'responseModel' AS model, attributes->'usage' AS usage
        FROM mastra.mastra_ai_spans WHERE "traceId" = $1 AND "spanType" = 'model_inference'`, [run.traceId]);
    assert.deepEqual(rows, [{
      outcome: "success", provider: route, model: responseModel,
      usage: {
        inputTokens: 101, outputTokens: 16,
        inputDetails: deepseek ? { text: 66, cacheRead: 35 } : { text: 53, cacheRead: 35, cacheWrite: 13 },
        outputDetails: { text: 10, reasoning: 6 },
      },
    }]);
    console.log(JSON.stringify({ route, streamOptionsIncludeUsage: includeUsage ?? null, inference: rows[0] }));
  } finally {
    await mastra.shutdown();
    await closeDb();
  }
} finally {
  globalThis.fetch = originalFetch;
}
