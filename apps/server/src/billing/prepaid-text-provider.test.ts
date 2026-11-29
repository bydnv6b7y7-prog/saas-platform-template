import { describe, expect, test } from "bun:test";
import type { PrepaidQuote } from "./prepaid-config";
import { generatePrepaidText, type ProviderFetch } from "./prepaid-text-provider";

const directQuote: PrepaidQuote = {
  quoteId: "direct-v1", provider: "deepseek", model: "deepseek-flash", responseModels: ["flash-snapshot"],
  inputRate: "100", cacheReadRate: "10", cacheWriteRate: "200", outputRate: "400",
  maxPoints: "1", maxOutputTokens: 1024,
};
const directCounts = { prompt_tokens: 101, completion_tokens: 16, total_tokens: 117,
  prompt_cache_hit_tokens: 35, prompt_cache_miss_tokens: 66, completion_tokens_details: { reasoning_tokens: 6 } };

function makeBody(usage: unknown) {
  return { id: "generation-1", model: "flash-snapshot", usage,
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: "blue" } }] };
}

describe("paid single-turn text provider boundary", () => {
  test("sends one bounded text request and bills model-reported DeepSeek buckets exactly", async () => {
    const requests: { url: string; body: unknown }[] = [];
    const provider: ProviderFetch = async (url, init) => {
      requests.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json(makeBody(directCounts));
    };
    const run = await generatePrepaidText(directQuote, "test-key", "Name a color", provider);
    expect(requests).toEqual([{ url: "https://api.deepseek.com/chat/completions", body: {
      model: "deepseek-flash", stream: false, max_tokens: 1024, thinking: { type: "disabled" },
      messages: [{ role: "user", content: "Name a color" }],
    } }]);
    expect(run?.costAtomic).toBe(13_350_000_000n);
    expect(run?.receipt).toMatchObject({ requestedModel: "deepseek-flash", responseModel: "flash-snapshot",
      usage: directCounts, billableTokens: { input: 66, cacheRead: 35, cacheWrite: 0, output: 16 } });
  });

  test("reads router cache write and read separately and retains supplier cost", async () => {
    const quote: PrepaidQuote = { ...directQuote, provider: "openrouter", model: "example/text" };
    const u = { prompt_tokens: 101, completion_tokens: 16, total_tokens: 117,
      prompt_tokens_details: { cached_tokens: 35, cache_write_tokens: 13 }, is_byok: false, cost: 0.019 };
    const run = await generatePrepaidText(quote, "key", "hello", async (_url, init) => {
      const body = JSON.parse(String(init.body));
      expect(body.provider.allow_fallbacks).toBe(false);
      return Response.json(makeBody(u));
    });
    expect(run?.costAtomic).toBe(14_650_000_000n);
    expect(run?.receipt).toMatchObject({ usage: { cost: 0.019 }, billableTokens: { input: 53, cacheRead: 35, cacheWrite: 13, output: 16 } });
    for (const bad of [{ ...u, deferred_tools_details: { turns: 2 } }, { ...u, is_byok: true },
      { ...u, prompt_tokens_details: undefined }, { ...u, prompt_tokens_details: { cached_tokens: 99, cache_write_tokens: 99 } }]) {
      const waived = await generatePrepaidText(quote, "key", "hello", async () => Response.json(makeBody(bad)));
      expect(waived?.receipt.billingStatus).toBe("waived");
    }
  });

  test("insufficient usage or a truncated answer is waived; unverified response identity is discarded", async () => {
    const body = makeBody(directCounts);
    for (const unusable of [{ ...body, usage: undefined }, { ...body, model: "unapproved" }, { ...body, id: "" },
      { ...body, usage: { ...directCounts, total_tokens: 120 } },
      { ...body, choices: [{ ...body.choices[0], finish_reason: "length" }] }]) {
      const result = await generatePrepaidText(directQuote, "key", "hello", async () => Response.json(unusable));
      if (!unusable.id || unusable.model !== "flash-snapshot") expect(result).toBeNull();
      else expect(result).toMatchObject({ answer: "blue", costAtomic: 0n, receiptKey: JSON.stringify(["deepseek", body.id]), receipt: { billingStatus: "waived" } });
    }
  });

  test("limits response bytes with and without a declared length, cancelling the reader", async () => {
    for (const headers of [new Headers({ "content-length": "3000000" }), new Headers()]) {
      let canceled = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(new Uint8Array(300_000)); },
        cancel() { canceled = true; },
      });
      const result = await generatePrepaidText(directQuote, "key", "hello", async () => new Response(stream, { headers }));
      expect(result).toBeNull();
      expect(canceled).toBe(true);
    }
  });

  test("caps charge exactly at the quote and treats explicit zero as valid", async () => {
    const run = await generatePrepaidText({ ...directQuote, maxPoints: "0.012" }, "key", "hello",
      async () => Response.json(makeBody(directCounts)));
    expect(run?.costAtomic).toBe(12_000_000_000n);
    const zero = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 0 };
    const free = await generatePrepaidText(directQuote, "key", "hello", async () => Response.json(makeBody(zero)));
    expect(free).toMatchObject({ costAtomic: 0n, receipt: { billingStatus: "completed" } });
  });
});
