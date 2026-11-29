import { createHash } from "node:crypto";
import { createOpenAI } from "@ai-sdk/openai";
import { PrepaidError, type PrepaidStore } from "@northwind/db/prepaid";
import { z } from "zod";

import type { PrepaidQuote } from "./prepaid-config";
import { exactUnits, mergeTerminalUsage, prepaidProviderOptions, prepaidProviderRoutes, verifiedModelCharge, type ProviderFetch } from "./prepaid-text-provider";

type Model = ReturnType<ReturnType<typeof createOpenAI>["chat"]>;
type Options = Parameters<Model["doStream"]>[0];
type Store = Pick<PrepaidStore, "reserveRun" | "releaseRun" | "settleRun">;
type Inputs = { userId: string; executionId: string; quote: PrepaidQuote; apiKey: string; store: Store; allowDispatch: (userId: string) => Promise<boolean>; fetcher: ProviderFetch };

const chunkMetadata = z.object({
  id: z.string().optional(), model: z.string().optional(), provider: z.string().nullish(),
  usage: z.unknown().optional(), error: z.unknown().optional(),
  choices: z.array(z.object({ finish_reason: z.string().nullish() })).max(1).optional(),
});

/** Only metadata from a single provider generation may supply billable quantities. */
function receiptCollector() {
  let id: string | undefined, model: string | undefined, provider: string | undefined;
  let finished: string | undefined, invalid = false;
  const usage: Record<string, unknown> = {};
  let usageIssue: ReturnType<typeof mergeTerminalUsage>;
  return {
    absorb(raw: unknown) {
      const chunk = chunkMetadata.safeParse(raw);
      if (!chunk.success) { invalid = true; return; }
      const part = chunk.data;
      if (part.error != null || (id && part.id && id !== part.id) || (model && part.model && model !== part.model)
        || (provider && part.provider && provider !== part.provider)) invalid = true;
      id ??= part.id;
      model ??= part.model;
      provider ??= part.provider ?? undefined;
      finished = part.choices?.[0]?.finish_reason ?? finished;
      if (part.usage != null && finished) {
        if (!part.id || !part.model) invalid = true;
        usageIssue ??= mergeTerminalUsage(usage, part.usage);
      }
    },
    charge(quote: PrepaidQuote) {
      if (invalid) return null;
      const charge = verifiedModelCharge(quote, { id, model, provider, usage: usageIssue ? null : usage }, finished, ["stop", "tool_calls", "length"]);
      return usageIssue && charge ? { ...charge, receipt: { ...charge.receipt, reason: usageIssue } } : charge;
    },
  };
}

export function createSubscriptionAssistantModel({ userId, executionId, quote, apiKey, store, allowDispatch, fetcher }: Inputs): Model {
  const url = prepaidProviderRoutes[quote.provider];
  const maximum = exactUnits(quote.maxPoints, 12);
  const inputRate = [quote.inputRate, quote.cacheReadRate, quote.cacheWriteRate]
    .map(rate => exactUnits(rate, 6)).reduce((highest, rate) => rate > highest ? rate : highest);
  const outputRate = exactUnits(quote.outputRate, 6);
  const chatModel = (transport?: typeof fetch) => createOpenAI({
    apiKey, name: quote.provider, baseURL: url.slice(0, -"/chat/completions".length), fetch: transport,
  }).chat(quote.model);

  function prepare(options: Options) {
    const containsMedia = options.prompt.some(message => Array.isArray(message.content) && message.content.some(part =>
      part.type === "file" || part.type === "reasoning-file" || part.type === "custom" ||
      (part.type === "tool-result" && part.output.type === "content" && part.output.value.some(item => item.type !== "text"))));
    if (containsMedia || options.tools?.some(tool => tool.type !== "function"))
      throw new Error("Subscription points cover text and local tools.");
    const digest = createHash("sha256").update(JSON.stringify([quote.quoteId, options.prompt, options.tools])).digest("hex");
    const receipt = receiptCollector();
    let outputLimit = Math.min(options.maxOutputTokens ?? quote.maxOutputTokens, quote.maxOutputTokens);
    if (!Number.isSafeInteger(outputLimit) || outputLimit < 1) throw new Error("Invalid assistant output limit.");
    let hold: { id: string; atomic: bigint; inputBudgetTokens: number } | undefined;

    // The final SDK payload includes system messages, tool schemas, tool results and response schemas.
    // Reserve one token per UTF-8 byte plus template overhead. Only vendor receipts determine the debit.
    const transport = async (target: string | Request | URL, init?: RequestInit) => {
      if (String(target) !== url || init?.method !== "POST" || typeof init.body !== "string")
        throw new Error("Unexpected subscription model endpoint.");
      const body = { ...JSON.parse(init.body), ...prepaidProviderOptions[quote.provider] };
      if (body.model !== quote.model || !Array.isArray(body.messages))
        throw new Error("Unexpected subscription model request.");
      const inputBudgetTokens = Buffer.byteLength(JSON.stringify(body), "utf8") + 256
        + 16 * (body.messages.length + (body.tools?.length ?? 0));
      const inputCost = BigInt(inputBudgetTokens) * inputRate;
      if (inputCost + outputRate > maximum)
        throw new Error("This assistant context exceeds the per-call point limit.");
      const fullCost = inputCost + BigInt(outputLimit) * outputRate;
      // A zero-priced tariff still needs a dispatch key to make retries idempotent.
      const maxAtomic = fullCost === 0n ? 1n : fullCost < maximum ? fullCost : maximum;
      const reservation = await store.reserveRun({
        userId, key: `assistant-${executionId}-${digest}`, digest,
        quote: { ...quote, source: "subscription_assistant" },
        maxAtomic, funding: "subscription", allowPartial: true,
      });
      if (!reservation.created) throw new Error("Subscription model step was already dispatched.");
      try {
        const atomic = BigInt(reservation.reservedAtomic!);
        if (atomic < inputCost + outputRate)
          throw new Error("Subscription points cannot cover this assistant context.");
        if (outputRate > 0n) outputLimit = Math.min(outputLimit, Number((atomic - inputCost) / outputRate));
        if (!await allowDispatch(userId)) throw new Error("Subscription model attempts are rate limited.");
        hold = { id: reservation.run.id, atomic, inputBudgetTokens };
      } catch (error) {
        await store.releaseRun(userId, reservation.run.id);
        throw error;
      }
      const cap = body.max_completion_tokens == null ? "max_tokens" : "max_completion_tokens";
      body[cap] = outputLimit;
      const timeout = AbortSignal.timeout(75_000);
      return fetcher(url, {
        method: "POST", redirect: "error",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
        body: JSON.stringify(body),
      });
    };
    const model = chatModel(Object.assign(transport, { preconnect: fetch.preconnect }));

    async function settle() {
      if (!hold) return;
      const charge = receipt.charge({ ...quote, maxOutputTokens: outputLimit });
      const calculated = charge?.costAtomic ?? 0n;
      const costAtomic = calculated < hold.atomic ? calculated : hold.atomic;
      try {
        await store.settleRun({
          userId, id: hold.id, costAtomic, answer: null, receiptKey: charge?.receiptKey,
          receipt: {
            ...(charge?.receipt ?? { billingStatus: "waived", reason: "missing_or_invalid_receipt", channel: quote.provider, requestedModel: quote.model }),
            authorizedAtomic: hold.atomic.toString(), inputBudgetTokens: hold.inputBudgetTokens, maxOutputTokens: outputLimit,
          },
        });
      } catch (error) {
        if (error instanceof PrepaidError && error.code === "conflict") await store.releaseRun(userId, hold.id);
        throw error;
      }
    }
    return { model, receipt, settle, options: {
      ...options, maxOutputTokens: outputLimit, includeRawChunks: true, headers: undefined, providerOptions: undefined,
    } };
  }
  const { specificationVersion, provider, modelId, supportedUrls } = chatModel();
  return {
    specificationVersion, provider, modelId, supportedUrls,
    async doGenerate(options) {
      const step = prepare(options);
      let result: Awaited<ReturnType<Model["doGenerate"]>>;
      try { result = await step.model.doGenerate(step.options); }
      catch (error) { await step.settle(); throw error; }
      step.receipt.absorb(result.response?.body);
      await step.settle();
      return result;
    },
    async doStream(options) {
      const step = prepare(options);
      let result: Awaited<ReturnType<Model["doStream"]>>;
      try { result = await step.model.doStream(step.options); }
      catch (error) { await step.settle(); throw error; }
      const reader = result.stream.getReader();
      let settlement: Promise<void> | undefined;
      const settleOnce = () => settlement ??= step.settle();
      return { ...result, stream: new ReadableStream({
        async pull(controller) {
          try {
            for (;;) {
              const next = await reader.read();
              if (next.done) { await settleOnce(); controller.close(); return; }
              const part = next.value;
              if (part.type === "raw") { step.receipt.absorb(part.rawValue); continue; }
              if (part.type === "finish") await settleOnce();
              controller.enqueue(part);
              return;
            }
          } catch (error) {
            await reader.cancel().catch(() => undefined);
            await settleOnce();
            controller.error(error);
          }
        },
        async cancel(reason) {
          try { await reader.cancel(reason); } finally { await settleOnce(); }
        },
      }) };
    },
  };
}
