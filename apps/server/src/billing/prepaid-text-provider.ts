import { z } from "zod";

import type { PrepaidQuote } from "./prepaid-config";

const tokens = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const receiptId = z.string().min(1).max(512).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/);
const providerName = z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9 ._:/()-]*$/);
const money = z.number().nonnegative().finite();
const usageFields = z.object({
  prompt_tokens: tokens,
  completion_tokens: tokens,
  total_tokens: tokens,
  prompt_cache_hit_tokens: tokens.optional(),
  prompt_cache_miss_tokens: tokens.optional(),
  prompt_tokens_details: z.object({
    cached_tokens: tokens.optional(),
    cache_write_tokens: tokens.optional(),
    audio_tokens: tokens.optional(),
    video_tokens: tokens.optional(),
    image_tokens: tokens.optional(),
  }).nullish(),
  completion_tokens_details: z.object({
    reasoning_tokens: tokens.optional(),
    audio_tokens: tokens.optional(),
    image_tokens: tokens.optional(),
  }).nullish(),
  cost: money.optional(),
  is_byok: z.boolean().optional(),
  cost_details: z.object({ server_tool_cost: money.nullish() }).nullish(),
  server_tool_use: z.strictObject({ web_search_requests: tokens.optional(), web_fetch_requests: tokens.optional() }).nullish(),
  deferred_tools_details: z.object({ turns: tokens }).nullish(),
});
const partialUsage = usageFields.partial();

/** Terminal chunks can repeat or enrich the same receipt, but cannot replace a known quantity or cost. */
export function mergeTerminalUsage(existing: Record<string, unknown>, raw: unknown) {
  const parsed = partialUsage.safeParse(raw);
  if (!parsed.success) return "missing_or_invalid_usage";
  return mergeFields(existing, parsed.data) ? undefined : "conflicting_usage";
}

function mergeFields(target: Record<string, unknown>, fields: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(fields)) {
    if (value == null) continue;
    const previous = target[key];
    if (previous == null) target[key] = value;
    else if (typeof previous === "object" && typeof value === "object") {
      if (!mergeFields(previous as Record<string, unknown>, value as Record<string, unknown>)) return false;
    } else if (previous !== value) return false;
  }
  return true;
}

const completion = z.object({
  id: receiptId.optional().catch(undefined),
  model: receiptId.optional().catch(undefined),
  provider: providerName.optional().catch(undefined),
  usage: z.unknown().optional(),
  choices: z.array(z.object({
    finish_reason: z.enum(["stop", "length", "content_filter", "tool_calls", "error", "insufficient_system_resource"]).nullish().catch(null),
    message: z.object({ role: z.literal("assistant"), content: z.string().min(1), tool_calls: z.array(z.unknown()).nullish() }),
  })).length(1),
});

export const prepaidProviderRoutes = {
  deepseek: "https://api.deepseek.com/chat/completions",
  openrouter: "https://openrouter.ai/api/v1/chat/completions",
} as const;

export const prepaidProviderOptions = {
  deepseek: { thinking: { type: "disabled" } },
  openrouter: { provider: { allow_fallbacks: false, require_parameters: true }, plugins: [] },
} as const;

export type ProviderFetch = (url: string, init: RequestInit) => Promise<Response>;

// Includes escaped text, reasoning and usage metadata for the supported output cap (8,192 tokens).
const MAX_RESPONSE_BYTES = 1024 * 1024;

async function readProviderJson(response: Response): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  try {
    if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      return null;
    }
    const decoder = new TextDecoder();
    let bytes = 0;
    const text: string[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return null;
      }
      text.push(decoder.decode(value, { stream: true }));
    }
    text.push(decoder.decode());
    return JSON.parse(text.join(""));
  } finally {
    reader.releaseLock();
  }
}

/** A successful JSON response contains the original usage buckets, before any SDK fills absent counts. */
export async function generatePrepaidText(quote: PrepaidQuote, key: string, prompt: string, fetcher: ProviderFetch) {
  const response = await fetcher(prepaidProviderRoutes[quote.provider], {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(75_000),
    body: JSON.stringify({
      model: quote.model,
      messages: [{ role: "user", content: prompt }],
      stream: false,
      max_tokens: quote.maxOutputTokens,
      ...prepaidProviderOptions[quote.provider],
    }),
  });
  if (!response.ok) {
    // The provider may have already generated output on a gateway or transport failure.
    await response.body?.cancel();
    if (response.status >= 500 || response.status === 408) throw new Error("provider_delivery_unknown");
    return null;
  }
  return readCompletion(quote, await readProviderJson(response));
}

export function exactUnits(decimal: string, precision: number): bigint {
  const [whole, fraction = ""] = decimal.split(".");
  if (!/^\d+$/.test(whole ?? "") || !/^\d*$/.test(fraction) || fraction.length > precision) {
    throw new Error("Invalid prepaid precision");
  }
  return BigInt(whole! + fraction.padEnd(precision, "0"));
}

function price(quote: PrepaidQuote, input: number, read: number, write: number, output: number) {
  // A millionth of a point per million tokens is one wallet atomic unit per token.
  return BigInt(input) * exactUnits(quote.inputRate, 6)
    + BigInt(read) * exactUnits(quote.cacheReadRate, 6)
    + BigInt(write) * exactUnits(quote.cacheWriteRate, 6)
    + BigInt(output) * exactUnits(quote.outputRate, 6);
}

function readCompletion(quote: PrepaidQuote, raw: unknown) {
  const parsed = completion.safeParse(raw);
  if (!parsed.success) return null;
  const { id, model, provider, usage, choices } = parsed.data;
  const choice = choices[0]!;
  const answer = choice.message.content;
  if (!id || !model || !quote.responseModels.includes(model) || !answer.trim() || choice.message.tool_calls?.length) return null;
  const charge = verifiedModelCharge(quote, { id, model, provider, usage }, choice.finish_reason, ["stop"]);
  return charge && { answer, ...charge };
}

const receiptHeader = z.object({
  id: receiptId, model: receiptId, provider: providerName.nullish(), usage: z.unknown().optional(),
});

/** Validate original vendor buckets for both standalone text and each tool-enabled assistant step. */
export function verifiedModelCharge(
  quote: PrepaidQuote, raw: unknown, finishReason: string | null | undefined, completedReasons: readonly string[],
) {
  const header = receiptHeader.safeParse(raw);
  if (!header.success || !quote.responseModels.includes(header.data.model)) return null;
  const { id, model, provider, usage } = header.data;
  // One receipt can own one answer across every local user and every credential for this channel.
  // Keeping the namespace stable also prevents re-adoption after a provider key rotation.
  const receiptKey = JSON.stringify([quote.provider, id]);
  const counts = usageFields.safeParse(usage);
  const receipt = {
    schema: 1, channel: quote.provider, requestedModel: quote.model,
    responseModel: model, generationId: id, provider, finishReason,
    usage: counts.success ? counts.data : null,
  };
  const waive = (reason: string) => ({
    costAtomic: 0n, receiptKey,
    receipt: { ...receipt, billingStatus: "waived", reason },
  });

  if (!counts.success) return waive("missing_or_invalid_usage");
  if (!finishReason || !completedReasons.includes(finishReason)) return waive("incomplete_answer");
  const u = counts.data;
  if (u.total_tokens !== u.prompt_tokens + u.completion_tokens || u.completion_tokens > quote.maxOutputTokens ||
      (u.completion_tokens_details?.reasoning_tokens ?? 0) > u.completion_tokens) return waive("inconsistent_usage");
  let read: number | undefined;
  let write = 0;
  if (quote.provider === "deepseek") {
    read = u.prompt_cache_hit_tokens;
    if (read === undefined || u.prompt_cache_miss_tokens === undefined ||
        read + u.prompt_cache_miss_tokens !== u.prompt_tokens ||
        (u.prompt_tokens_details?.cached_tokens !== undefined && u.prompt_tokens_details.cached_tokens !== read)) {
      return waive("missing_or_invalid_cache");
    }
  } else {
    if (u.is_byok !== false || u.cost === undefined || u.deferred_tools_details != null ||
        (u.cost_details?.server_tool_cost ?? 0) > 0 || Object.values(u.server_tool_use ?? {}).some(value => (value ?? 0) > 0) ||
        (u.prompt_tokens_details?.audio_tokens ?? 0) > 0 || (u.prompt_tokens_details?.video_tokens ?? 0) > 0 ||
        (u.prompt_tokens_details?.image_tokens ?? 0) > 0 || (u.completion_tokens_details?.image_tokens ?? 0) > 0 ||
        (u.completion_tokens_details?.audio_tokens ?? 0) > 0) return waive("unverified_gateway_scope");
    read = u.prompt_tokens_details?.cached_tokens;
    // OpenRouter omits cache writes on models without explicit write pricing.
    write = u.prompt_tokens_details?.cache_write_tokens ?? 0;
    if (read === undefined && exactUnits(quote.inputRate, 6) !== exactUnits(quote.cacheReadRate, 6)) {
      return waive("missing_cache_breakdown");
    }
    read ??= 0;
  }
  if (read + write > u.prompt_tokens) return waive("inconsistent_usage");
  const regular = u.prompt_tokens - read - write;
  const calculated = price(quote, regular, read, write, u.completion_tokens);
  const maximum = exactUnits(quote.maxPoints, 12);
  return {
    costAtomic: calculated > maximum ? maximum : calculated,
    receiptKey,
    receipt: { ...receipt, billingStatus: "completed", calculatedAtomic: calculated.toString(),
      billableTokens: { input: regular, cacheRead: read, cacheWrite: write, output: u.completion_tokens } },
  };
}
