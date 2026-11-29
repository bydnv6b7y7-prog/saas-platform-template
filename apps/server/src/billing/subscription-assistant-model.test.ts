import { describe, expect, test } from "bun:test";
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import type { PrepaidRun, PrepaidStore } from "@northwind/db/prepaid";
import { z } from "zod";

import type { PrepaidQuote } from "./prepaid-config";
import { createSubscriptionAssistantModel } from "./subscription-assistant-model";

const quote: PrepaidQuote = { provider: "deepseek", model: "fixture", responseModels: ["fixture"], maxOutputTokens: 64,
  maxPoints: "1", quoteId: "quote-1", inputRate: "100", cacheReadRate: "10", cacheWriteRate: "150", outputRate: "400" };
const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }];
function wallet(balance = 1_000_000_000_000n) {
  const keys = new Set<string>();
  const reservations: Parameters<PrepaidStore["reserveRun"]>[0][] = [];
  const charges: Parameters<PrepaidStore["settleRun"]>[0][] = [];
  const releases: string[] = [];
  const store: Pick<PrepaidStore, "reserveRun" | "settleRun" | "releaseRun"> = {
    async reserveRun(i) {
      reservations.push(i);
      const created = !keys.has(i.key);
      keys.add(i.key);
      const run: PrepaidRun = { id: i.key, key: i.key, digest: i.digest, state: "held", chargedAtomic: "0",
        quote: i.quote, receipt: null, answer: null };
      return { created, run, reservedAtomic: String(balance < i.maxAtomic ? balance : i.maxAtomic) };
    },
    async settleRun(i) { charges.push(i); return {} as PrepaidRun; },
    async releaseRun(_userId, id) { releases.push(id); return {} as PrepaidRun; },
  };
  return { store, reservations, charges, releases };
}

function completion(id: string, tool = false, receipt = true, mismatch = false, output = 2, prematureUsage = false) {
  const header = { model: "fixture", created: 1, object: "chat.completion.chunk", id };
  const delta = tool
    ? { role: "assistant", tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } }] }
    : { role: "assistant", content: "OK" };
  const choices = (delta: unknown, finish_reason: string | null) => [{ index: 0, delta, finish_reason }];
  const usage = { prompt_tokens: 10, completion_tokens: output, total_tokens: 10 + output, prompt_cache_hit_tokens: 4, prompt_cache_miss_tokens: 6 };
  const chunks = [{ ...header, choices: choices(delta, null), ...(prematureUsage && { usage }) }, { ...header, choices: choices({}, tool ? "tool_calls" : "stop") },
    ...(receipt ? [{ ...header, id: mismatch ? "different" : id, usage, choices: [] }] : [])];
  return eventStream(chunks);
}
function eventStream(chunks: readonly unknown[]) {
  return new Response(chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } });
}

describe("subscription assistant model receipts", () => {
  test("a real Mastra tool loop accounts for both provider steps and never copies text or sent headers into the ledger", async () => {
    const { store, reservations, charges } = wallet();
    const requestBodies: Record<string, unknown>[] = [];
    const metered = createSubscriptionAssistantModel({ allowDispatch: async () => true, userId: "u", executionId: "run", quote, store, apiKey: "fixture",
      fetcher: async (url, init) => {
        expect(url).toBe("https://api.deepseek.com/chat/completions");
        const headers = new Headers(init.headers);
        expect(headers.get("authorization")).toBe("Bearer fixture");
        expect(headers.get("cookie")).toBeNull();
        const body = JSON.parse(String(init.body));
        requestBodies.push(body);
        expect(body.stream_options.include_usage).toBe(true);
        expect(body.max_tokens).toBe(64);
        expect(body.thinking.type).toBe("disabled");
        return completion("receipt-" + requestBodies.length, requestBodies.length === 1);
      } });
    let executions = 0;
    const agent = new Agent({ id: "meter-test", name: "meter-test", model: metered, instructions: "Use lookup.",
      tools: { lookup: createTool({ id: "lookup", description: "Look up.", inputSchema: z.object({}),
        execute: async () => { executions++; return { found: true }; } }) } });
    const stream = await agent.stream("hello", { maxSteps: 3, modelSettings: { headers: { cookie: "untrusted" } } });
    expect(await stream.text).toBe("OK");
    expect(executions).toBe(1);
    expect(requestBodies).toHaveLength(2);
    expect(charges.map(c => [c.answer, c.costAtomic, c.receipt.billingStatus])).toEqual([
      [null, 1440000000n, "completed"], [null, 1440000000n, "completed"],
    ]);
    expect(charges.map(c => c.receiptKey)).toEqual(['["deepseek","receipt-1"]', '["deepseek","receipt-2"]']);
    expect(reservations.map(r => r.funding)).toEqual(["subscription", "subscription"]);
  });

  test("terminal receipts may repeat or add detail but conflicting token buckets or supplier cost are waived", async () => {
    const totals = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
    const usage = { ...totals, prompt_tokens_details: { cached_tokens: 4 }, cost: 0.0012, is_byok: false };
    const cases = [
      { first: usage, second: usage, conflicting: false },
      { first: totals, second: usage, conflicting: false },
      { first: usage, second: totals, conflicting: false },
      { first: usage, second: { ...usage, prompt_tokens: 11, total_tokens: 13 }, conflicting: true },
      { first: usage, second: { ...usage, prompt_tokens_details: { cached_tokens: 2 } }, conflicting: true },
      { first: usage, second: { ...usage, cost: 0.0013 }, conflicting: true },
    ];
    for (const { first, second, conflicting } of cases) {
      const w = wallet();
      const header = { id: "same", model: "fixture", created: 1, object: "chat.completion.chunk" };
      const model = createSubscriptionAssistantModel({ allowDispatch: async () => true, userId: "u", executionId: "s",
        quote: { ...quote, provider: "openrouter" }, apiKey: "fixture", store: w.store, fetcher: async () => eventStream([
          { ...header, choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: first },
          { ...header, choices: [], usage: second },
        ]) });
      const result = await model.doStream({ prompt });
      for await (const _ of result.stream) { /* drain */ }
      expect(w.charges).toHaveLength(1);
      const charge = w.charges[0]!;
      expect(charge.receiptKey).toBe('["openrouter","same"]');
      expect(charge.costAtomic).toBe(conflicting ? 0n : 1_440_000_000n);
      expect(charge.receipt).toMatchObject(conflicting
        ? { billingStatus: "waived", reason: "conflicting_usage", usage: null }
        : { billingStatus: "completed", usage });
    }
  });
  test("rate-limited dispatch releases the hold before any provider call", async () => {
    const w = wallet();
    let releases = 0, calls = 0;
    const model = createSubscriptionAssistantModel({ allowDispatch: async () => false, userId: "u", executionId: "r", apiKey: "test", quote,
      store: { ...w.store, releaseRun: async (userId, id) => { releases++; return w.store.releaseRun(userId, id); } },
      fetcher: async () => { calls++; return completion("never"); } });
    await expect(model.doStream({ prompt })).rejects.toThrow("rate limited");
    expect([calls, releases, w.charges.length]).toEqual([0, 1, 0]);
  });

  test("missing, interim or mismatched receipts are waived even if the SDK reports usage", async () => {
    for (const providerResponse of [completion("one", false, false), completion("one", false, false, false, 2, true), completion("one", false, true, true)]) {
      const w = wallet();
      const model = createSubscriptionAssistantModel({ allowDispatch: async () => true, userId: "u", executionId: "r", apiKey: "test", quote, store: w.store,
        fetcher: async () => providerResponse });
      const response = await model.doStream({ prompt });
      for await (const _ of response.stream) { /* drain */ }
      expect(w.charges).toHaveLength(1);
      expect(w.charges[0]?.costAtomic).toBe(0n);
      expect(w.charges[0]?.receipt.billingStatus).toBe("waived");
      await expect(model.doStream({ prompt })).rejects.toThrow("already dispatched");
      expect(w.charges).toHaveLength(1);
    }
  });
  test("partial balance covers the complete input before narrowing the output", async () => {
    const make = (w: ReturnType<typeof wallet>, send: (init: RequestInit) => Response) =>
      createSubscriptionAssistantModel({ allowDispatch: async () => true, userId: "u", executionId: "r", apiKey: "fixture",
        quote, store: w.store, fetcher: async (_url, init) => send(init) });
    const full = wallet();
    const first = await make(full, () => completion("full")).doStream({ prompt });
    for await (const _ of first.stream) { /* drain */ }
    const inputCost = full.reservations[0]!.maxAtomic - BigInt(quote.maxOutputTokens) * 400_000_000n;
    expect(inputCost).toBeGreaterThan(0n);
    expect(full.charges[0]!.receipt.inputBudgetTokens).toBe(Number(inputCost / 150_000_000n));
    const partial = wallet(inputCost + 400_000_000n);
    const last = await make(partial, init => {
      expect(JSON.parse(String(init.body)).max_tokens).toBe(1);
      return completion("last", false, true, false, 1);
    }).doStream({ prompt });
    for await (const _ of last.stream) { /* drain */ }
    expect(partial.charges[0]?.costAtomic).toBe(1_040_000_000n);
    const tooLittle = wallet(inputCost + 399_999_999n);
    let dispatched = false;
    await expect(make(tooLittle, () => { dispatched = true; return completion("never"); }).doStream({ prompt }))
      .rejects.toThrow("cannot cover");
    expect(dispatched).toBe(false);
    expect(tooLittle.releases).toHaveLength(1);
    expect(tooLittle.charges).toHaveLength(0);
  });

  test("rejects oversized system messages, multibyte tool definitions and response schemas before reserving", async () => {
    const w = wallet();
    let calls = 0;
    const model = createSubscriptionAssistantModel({ allowDispatch: async () => true, userId: "u", executionId: "s",
      apiKey: "fixture", quote, store: w.store, fetcher: async () => { calls++; return completion("never"); } });
    const large = "测".repeat(2500);
    const inputs: Parameters<typeof model.doGenerate>[0][] = [
      { prompt: [{ role: "system", content: large }, ...prompt] },
      { prompt: [...prompt, { role: "tool", content: [{ type: "tool-result", toolCallId: "call-1", toolName: "lookup", output: { type: "text", value: large } }] }] },
      { prompt, tools: [{ type: "function", name: "lookup", description: large, inputSchema: { type: "object" } }] },
      { prompt, responseFormat: { type: "json", schema: { type: "string", description: large } } },
    ];
    for (const input of inputs) await expect(model.doGenerate(input)).rejects.toThrow("per-call point limit");
    expect([calls, w.reservations.length, w.charges.length]).toEqual([0, 0, 0]);
  });

  test("OpenRouter non-streaming settlement records the native model cost and bounds an unexpectedly large receipt by the hold", async () => {
    const w = wallet();
    const model = createSubscriptionAssistantModel({ allowDispatch: async () => true, userId: "u", executionId: "g",
      apiKey: "fixture", quote: { ...quote, provider: "openrouter" }, store: w.store, fetcher: async (url, init) => {
        expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
        const body = JSON.parse(String(init.body));
        expect(body.provider).toEqual({ allow_fallbacks: false, require_parameters: true });
        expect(body.plugins).toEqual([]);
        expect(body.max_tokens).toBe(64);
        return Response.json({ id: "gener-1", model: "fixture", provider: "Fixture", created: 1, object: "chat.completion",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "OK" } }],
          usage: { prompt_tokens: 3000, completion_tokens: 2, total_tokens: 3002, is_byok: false, cost: 0.0012,
            prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 100 } } });
      } });
    await model.doGenerate({ prompt, providerOptions: { openai: { maxCompletionTokens: 8192 } } });
    expect(w.charges).toHaveLength(1);
    const charge = w.charges[0]!;
    expect(charge.receiptKey).toBe('["openrouter","gener-1"]');
    expect(charge.receipt).toMatchObject({ usage: { cost: 0.0012 }, calculatedAtomic: "287800000000",
      billableTokens: { input: 2700, cacheRead: 200, cacheWrite: 100, output: 2 } });
    expect(charge.costAtomic).toBe(w.reservations[0]!.maxAtomic);
    expect(charge.costAtomic).toBeLessThan(287_800_000_000n);
  });

  test("cancelling a dispatched stream without a receipt waives it once", async () => {
    const w = wallet();
    const model = createSubscriptionAssistantModel({ allowDispatch: async () => true, userId: "u", executionId: "c",
      apiKey: "fixture", quote, store: w.store, fetcher: async () => completion("cancelled") });
    const result = await model.doStream({ prompt });
    await result.stream.cancel();
    expect(w.charges).toHaveLength(1);
    expect(w.charges[0]?.costAtomic).toBe(0n);
    expect(w.charges[0]?.receipt.billingStatus).toBe("waived");
  });
});
