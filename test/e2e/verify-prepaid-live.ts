// One real short text generation per selected provider. Invoke with: bun [--env-file=apps/server/.env]
// test/e2e/verify-prepaid-live.ts [deepseek] [openrouter]. PREPAID_TEST_DATABASE_URL must be a local *_test DB.
import { observeDeepSeekBalance, reconcileDeepSeekCost } from "./deepseek-cost-check";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { applyMigrationsFor, connectTestDatabase } from "../../packages/db/src/testing";
import { createPrepaidStore, PREPAID_WALLET_TABLES, POINT_SCALE, type PrepaidStore } from "../../packages/db/src/prepaid";

const endpoints = {
  deepseek: {
    url: "https://api.deepseek.com/chat/completions",
    env: "DEEPSEEK_API_KEY",
    model: "deepseek-flash",
    responseModels: ["deepseek-flash", "deepseek-v4.1-flash-1017", "DeepSeek-V4.1-Flash-1017"],
  },
  openrouter: {
    url: "https://openrouter.ai/api/v1/chat/completions",
    env: "OPENROUTER_API_KEY",
    model: "openai/gpt-4o-mini",
    responseModels: ["openai/gpt-4o-mini", "openai/gpt-4o-mini-2024-07-18"],
  },
} as const;
type Provider = keyof typeof endpoints;
type Receipt = Record<string, unknown>;
class CheckFailure extends Error {}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CheckFailure(message);
}
function record(value: unknown): Receipt {
  check(value !== null && typeof value === "object" && !Array.isArray(value), "Invalid receipt object");
  return value as Receipt;
}
function count(value: unknown): bigint {
  check(
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    "Invalid or absent token count",
  );
  return BigInt(value);
}
function requireSame(actual: unknown, expected: unknown, field: string) {
  check(isDeepStrictEqual(actual, expected), "Mismatch: " + field);
}
function safeError(error: unknown) {
  // Avoid propagating provider response bodies, credentials, connection strings, prompts or answers.
  return error instanceof CheckFailure ? error.message : "Transport, decoding, or local database error";
}
function asPoints(atomic: bigint) {
  const digits = atomic.toString().padStart(13, "0");
  return (digits.slice(0, -12) + "." + digits.slice(-12)).replace(/0+$/, "").replace(/\.$/, "");
}

// Source: https://openrouter.ai/docs/api/api-reference/generations/get-generation
async function verifyGeneration(id: string, key: string, usage: Receipt, read: bigint) {
  for (const delay of [0, 1500, 3000, 6000, 10000]) {
    if (delay) await Bun.sleep(delay);
    const url = new URL("https://openrouter.ai/api/v1/generation");
    url.searchParams.set("id", id);
    const result = await fetch(url, {
      headers: { Authorization: "Bearer " + key },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if ([202, 404, 429, 502, 503, 504].includes(result.status)) {
      await result.body?.cancel();
      continue;
    }
    check(result.ok, "OpenRouter generation lookup HTTP " + result.status);
    const generation = record(record(await result.json()).data);
    requireSame(generation.id, id, "generation.id");
    requireSame(generation.is_byok, false, "generation.is_byok");
    requireSame(generation.cancelled, false, "generation.cancelled");
    check(
      typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0,
      "Missing gateway cost",
    );
    requireSame(generation.total_cost, usage.cost, "generation.total_cost vs usage.cost");
    const native: Record<string, number> = {};
    check(
      generation.native_tokens_prompt != null && generation.native_tokens_completion != null,
      "Gateway cost matched; the generation lacks native input/output counts",
    );
    for (const [field, expected] of [
      ["native_tokens_prompt", count(usage.prompt_tokens)],
      ["native_tokens_completion", count(usage.completion_tokens)],
      ["native_tokens_cached", read],
    ] as const) {
      if (generation[field] == null) continue;
      requireSame(count(generation[field]), expected, field);
      native[field] = Number(expected);
    }
    return {
      costBasis: usage.cost === 0 ? "gateway_reported_zero" : "gateway_reported_charge",
      creditsCharged: usage.cost,
      generationTotalCost: generation.total_cost,
      native,
      isByok: false,
    };
  }
  throw new CheckFailure("Generation lookup unavailable within bounded polling window");
}

async function verify(provider: Provider, key: string, store: PrepaidStore) {
  const { getPrepaidConfig } = await import("../../apps/server/src/billing/prepaid-config");
  const { createPrepaidTextApp } = await import("../../apps/server/src/billing/prepaid-text");
  const chosen = endpoints[provider];
  const rates = { inputRate: "100", cacheReadRate: "10", cacheWriteRate: "150", outputRate: "400" };
  const catalog = getPrepaidConfig({
    PREPAID_TEXT_CATALOG: JSON.stringify({
      packCents: 500,
      packPoints: "100",
      quotes: [
        {
          provider,
          model: chosen.model,
          responseModels: chosen.responseModels,
          ...rates,
          maxPoints: "2",
          maxOutputTokens: 32,
        },
      ],
    }),
    DEEPSEEK_API_KEY: provider === "deepseek" ? key : undefined,
    OPENROUTER_API_KEY: provider === "openrouter" ? key : undefined,
  })!;
  const userId = randomUUID(),
    requestId = randomUUID();
  const order = await store.createOrder({
    userId,
    key: randomUUID(),
    currency: "usd",
    amountCents: 500,
    pointsAtomic: 100n * POINT_SCALE,
  });
  const sessionId = "synthetic_" + order.id;
  await store.bindCheckout(userId, order.id, sessionId);
  await store.fulfill({
    id: order.id,
    sessionId,
    paymentIntentId: "synthetic_pi_" + order.id,
    currency: "usd",
    amountCents: 500,
  });
  let posts = 0,
    providerStatus: number | undefined;
  const observed: { payload?: Receipt; start?: string; finish?: string } = {};
  const app = createPrepaidTextApp({
    config: () => catalog,
    store: () => store,
    providerKey: () => key,
    getSession: async () => ({ user: { id: userId } }),
    allowDispatch: async () => true,
    fetcher: async (url, init) => {
      check(url === chosen.url && init.method === "POST" && ++posts === 1, "Unexpected generation dispatch");
      check(typeof init.body === "string", "Unexpected completion payload type");
      const body = record(JSON.parse(init.body));
      requireSame(body.model, chosen.model, "dispatch model");
      requireSame(body.stream, false, "dispatch streaming flag");
      requireSame(body.max_tokens, 32, "dispatch output ceiling");
      requireSame(body.messages, [{ role: "user", content: "Reply with just OK." }], "one short text input");
      check(!body.tools && !body.tool_choice, "Unexpected paid tool in request");
      observed.start = new Date().toISOString();
      const response = await fetch(url, init);
      providerStatus = response.status;
      if (response.ok) {
        const data = record(await response.clone().json());
        // Keep an independent copy of only the receipt needed for this comparison.
        const choice =
          Array.isArray(data.choices) && data.choices.length === 1 ? record(data.choices[0]) : {};
        const message = choice.message ? record(choice.message) : {};
        observed.payload = {
          id: data.id,
          model: data.model,
          usage: data.usage,
          finish: choice.finish_reason,
          answerHash:
            typeof message.content === "string" && message.content.trim()
              ? createHash("sha256").update(message.content).digest("hex")
              : null,
        };
      }
      observed.finish = new Date().toISOString();
      return response;
    },
  });
  const request = { requestId, quoteId: catalog.quotes[0]!.quoteId, prompt: "Reply with just OK." };
  const post = async () => {
    const response = await app.request("/api/billing/prepaid/text", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:3001",
        "X-Prepaid-Account": userId,
      },
      body: JSON.stringify(request),
    });
    check(response.ok, "Paid text route HTTP " + response.status);
    return record(await response.json());
  };
  const before = provider === "deepseek" ? await observeDeepSeekBalance(key) : null;
  const answer = await post();
  const after = provider === "deepseek" ? await observeDeepSeekBalance(key) : null;
  check(providerStatus === 200, "Provider HTTP " + (providerStatus ?? "unavailable"));
  const run = await store.getRun(userId, requestId);
  if (answer.status !== "completed") {
    const wire = observed.payload;
    const original = wire?.usage && typeof wire.usage === "object" ? (wire.usage as Receipt) : {};
    console.log(
      JSON.stringify({
        provider,
        requestId,
        utcStart: observed.start,
        utcFinish: observed.finish,
        providerHttpStatus: providerStatus,
        routeStatus: answer.status,
        chargedAtomic: run?.chargedAtomic,
        returnedModel:
          typeof wire?.model === "string" && /^[a-zA-Z0-9][a-zA-Z0-9./_-]{0,150}$/.test(wire.model)
            ? wire.model
            : null,
        input: typeof original.prompt_tokens === "number" ? original.prompt_tokens : null,
        output: typeof original.completion_tokens === "number" ? original.completion_tokens : null,
        observedGatewayCost: typeof original.cost === "number" ? original.cost : null,
      }),
    );
  }
  check(
    run?.state === "settled" && answer.status === "completed",
    "Text response did not settle with verified, billable usage",
  );
  const raw = record(observed.payload),
    usage = record(raw.usage),
    receipt = record(run.receipt),
    stored = record(receipt.usage);
  requireSame(raw.finish, "stop", "provider completion reason");
  check(
    typeof run.answer === "string" && run.answer.length > 0 && typeof answer.answer === "string",
    "Missing adopted answer",
  );
  requireSame(createHash("sha256").update(run.answer).digest("hex"), raw.answerHash, "persisted answer");
  requireSame(answer.answer, run.answer, "returned answer");
  requireSame(receipt.generationId, raw.id, "stored generation ID");
  requireSame(receipt.responseModel, raw.model, "stored response model");
  requireSame(receipt.requestedModel, chosen.model, "requested model");
  check(typeof raw.id === "string" && !!raw.id, "Invalid generation ID");
  check(
    (chosen.responseModels as readonly unknown[]).includes(raw.model),
    "Response model outside approved tariff",
  );
  const input = count(usage.prompt_tokens),
    output = count(usage.completion_tokens);
  requireSame(count(usage.total_tokens), input + output, "total tokens");
  for (const field of ["prompt_tokens", "completion_tokens", "total_tokens"])
    requireSame(stored[field], usage[field], field);
  let read: bigint,
    write = 0n;
  if (provider === "deepseek") {
    read = count(usage.prompt_cache_hit_tokens);
    requireSame(count(usage.prompt_cache_miss_tokens) + read, input, "DeepSeek cache partitions");
    for (const field of ["prompt_cache_miss_tokens", "prompt_cache_hit_tokens"])
      requireSame(stored[field], usage[field], field);
  } else {
    const details = record(usage.prompt_tokens_details),
      saved = record(stored.prompt_tokens_details);
    read = count(details.cached_tokens);
    write = count(details.cache_write_tokens ?? 0);
    for (const field of ["cached_tokens", "cache_write_tokens"])
      requireSame(saved[field], details[field], field);
    for (const field of ["cost", "is_byok"]) requireSame(stored[field], usage[field], field);
    requireSame(usage.is_byok, false, "usage.is_byok");
  }
  const regular = input - read - write;
  check(regular >= 0n && input > 0n && output > 0n, "Invalid billable token groups");
  const tokens = {
    input: Number(regular),
    cacheRead: Number(read),
    cacheWrite: Number(write),
    output: Number(output),
  };
  requireSame(receipt.billableTokens, tokens, "stored categorized tokens");
  requireSame(answer.tokens, tokens, "API categorized tokens");
  // Independent arithmetic: test rates are points / 1M tokens, wallet units are 1e-12 points.
  const calculated = (regular * 100n + read * 10n + write * 150n + output * 400n) * 1_000_000n;
  const charged = calculated > 2n * POINT_SCALE ? 2n * POINT_SCALE : calculated;
  check(
    charged > 0n && calculated < 2n * POINT_SCALE,
    "Short verification call unexpectedly reached cap or was free",
  );
  requireSame(receipt.calculatedAtomic, calculated.toString(), "uncapped points");
  requireSame(run.chargedAtomic, charged.toString(), "committed points");
  requireSame(answer.chargedPoints, asPoints(charged), "visible charge");
  requireSame(await post(), answer, "idempotent replay");
  requireSame(posts, 1, "generation POST count");
  const wallet = await store.summary(userId);
  requireSame(wallet.balanceAtomic, (100n * POINT_SCALE - charged).toString(), "wallet balance");
  requireSame(wallet.availableAtomic, wallet.balanceAtomic, "available balance");
  requireSame(wallet.heldAtomic, "0", "released hold");
  requireSame(
    (await store.activity(userId)).filter((e) => e.kind === "consumption").map((e) => e.amountAtomic),
    [String(-charged)],
    "unique ledger debit",
  );
  const evidence = {
    provider,
    requestId,
    utcStart: observed.start,
    utcFinish: observed.finish,
    requestedModel: chosen.model,
    responseModel: raw.model,
    receiptFingerprint: createHash("sha256").update(raw.id).digest("hex").slice(0, 20),
    input: Number(input),
    tokens,
    retailRatesPointsPerMillion: rates,
    calculatedPoints: asPoints(calculated),
    chargedPoints: asPoints(charged),
    closingSyntheticBalance: asPoints(BigInt(wallet.balanceAtomic)),
    generationPosts: posts,
  };
  // Preserve the wallet audit even if the separate read-only gateway cost lookup is temporarily unavailable.
  console.log(JSON.stringify(evidence));
  if (provider === "deepseek") {
    check(observed.start && observed.finish, "Missing call timestamps");
    const procurement = reconcileDeepSeekCost(
      new Date(observed.start),
      new Date(observed.finish),
      Number(read),
      Number(regular),
      Number(output),
      before,
      after,
    );
    console.log(JSON.stringify({ provider, procurement }));
    check(procurement.status === "official_price_estimate", "No verified DeepSeek tariff for this call date");
  }
  if (provider === "openrouter")
    console.log(JSON.stringify({ provider, ...(await verifyGeneration(raw.id, key, usage, read)) }));
}

async function main() {
  const args = Bun.argv.slice(2);
  const providers = args.length ? args : ["deepseek", "openrouter"];
  check(
    providers.every((p) => Object.hasOwn(endpoints, p)) && new Set(providers).size === providers.length,
    "Select deepseek and/or openrouter once",
  );
  const ready: Provider[] = [];
  for (const p of providers as Provider[]) {
    if (process.env[endpoints[p].env]?.trim()) ready.push(p);
    else console.error(p + ": missing " + endpoints[p].env);
  }
  if (ready.length !== providers.length) process.exitCode = 1;
  if (!ready.length) return;
  const url = new URL(process.env.PREPAID_TEST_DATABASE_URL ?? "file:///missing");
  check(
    ["postgres:", "postgresql:"].includes(url.protocol) &&
      ["localhost", "127.0.0.1"].includes(url.hostname) &&
      /^\/[a-z0-9_]+_test$/.test(url.pathname) &&
      !url.search &&
      !url.hash,
    "Use a dedicated local PREPAID_TEST_DATABASE_URL ending in _test",
  );
  Object.assign(process.env, {
    DATABASE_URL: url.href,
    NODE_ENV: "test",
    APP_STORE_ENABLED: "false",
    SKIP_ENV_VALIDATION: "",
    BETTER_AUTH_SECRET: "local-only-prepaid-verification-secret-123",
    BETTER_AUTH_URL: "http://127.0.0.1:3000",
    CORS_ORIGIN: "http://127.0.0.1:3001",
  });
  const { pool } = connectTestDatabase(url.href);
  try {
    const schema = await pool.query("SELECT to_regclass('prepaid_order') AS existing");
    if (!schema.rows[0]?.existing)
      await applyMigrationsFor(pool, PREPAID_WALLET_TABLES);
    const store = createPrepaidStore(pool, false);
    for (const provider of ready) {
      try {
        await verify(provider, process.env[endpoints[provider].env]!.trim(), store);
      } catch (error) {
        console.error(provider + ": " + safeError(error));
        process.exitCode = 1;
      }
    }
  } finally {
    await pool.end();
  }
}
main().catch((error) => {
  console.error(safeError(error));
  process.exitCode = 1;
});
