import { describe, expect, test } from "bun:test";
import { PrepaidError, type PrepaidRun, type PrepaidStore } from "@northwind/db/prepaid";
import { createPrepaidTextApp } from "./prepaid-text";

const quote = {
  quoteId: "q1", provider: "deepseek" as const, model: "deepseek-flash", responseModels: ["flash"],
  inputRate: "100", cacheReadRate: "10", cacheWriteRate: "200", outputRate: "400",
  maxPoints: "1", maxOutputTokens: 1024,
};
const pack = { currency: "usd" as const, version: "v1", packPoints: "10", packCents: 100, quotes: [quote] };
const path = "/api/billing/prepaid/text";
const requestId = "31428744-cffb-41d5-b4d0-e05b30294573";
const body = { requestId, prompt: "Hello", quoteId: "q1" };
const completion = { id: "gen", model: "flash", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Hi!" } }],
  usage: { prompt_tokens: 2000, completion_tokens: 500, total_tokens: 2500,
    prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 2000 } };

function fixture(overrides: Parameters<typeof createPrepaidTextApp>[0] = {}) {
  const runs = new Map<string, PrepaidRun>();
  const receipts = new Set<string>();
  let calls = 0;
  const store: Pick<PrepaidStore, "getRun" | "reserveRun" | "settleRun" | "releaseRun"> = {
    getRun: async (user, key) => runs.get(user + key) ?? null,
    reserveRun: async ({ userId, key, digest, quote }) => {
      const previous = runs.get(userId + key);
      if (previous) {
        if (previous.digest !== digest) throw new PrepaidError("conflict");
        return { created: false, run: previous };
      }
      const run: PrepaidRun = { id: key, key, digest, quote, chargedAtomic: "0", state: "held", answer: null, receipt: null };
      runs.set(userId + key, run);
      return { created: true, run };
    },
    settleRun: async ({ userId, id, costAtomic, receipt, receiptKey, answer }) => {
      if (receiptKey && receipts.has(receiptKey)) throw new PrepaidError("conflict");
      if (receiptKey) receipts.add(receiptKey);
      const run = runs.get(userId + id)!;
      Object.assign(run, { state: "settled", chargedAtomic: costAtomic.toString(), receipt, answer });
      return run;
    },
    releaseRun: async (userId, id) => {
      const run = runs.get(userId + id)!;
      run.state = "released";
      return run;
    },
  };
  const app = createPrepaidTextApp({
    config: () => pack, allowed: req => req.headers.get("origin") === "http://web.test",
    getSession: async headers => headers.has("x-owner") ? { user: { id: headers.get("x-owner")! } } : null,
    store: () => store, providerKey: () => "test-key", allowDispatch: async () => true,
    fetcher: async () => {
      calls++;
      expect(runs.get("alice" + requestId)?.state).toBe("held");
      return Response.json(completion);
    }, ...overrides,
  });
  function post(payload: unknown = body, owner = "alice", origin = "http://web.test") {
    return app.request(path, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, "x-owner": owner },
      body: JSON.stringify(payload) });
  }
  return { app, post, runs, calls: () => calls };
}

describe("prepaid text entry point", () => {
  test("releases the hold when rate-limit storage fails before dispatch", async () => {
    const f = fixture({ allowDispatch: async () => { throw new Error("rate-limit storage unavailable"); } });
    expect((await f.post()).status).toBe(503);
    expect(f.runs.get("alice" + requestId)?.state).toBe("released");
  });

  test("reserves before dispatch; repeat POST and owner-scoped GET return the committed answer", async () => {
    const f = fixture();
    const [first, concurrent] = await Promise.all([f.post(), f.post()]);
    expect([200, 202]).toContain(first.status);
    expect([200, 202]).toContain(concurrent.status);
    expect(await (await f.post()).json()).toMatchObject({ answer: "Hi!", chargedPoints: "0.4", status: "completed" });
    expect(f.calls()).toBe(1);
    expect((await f.post({ ...body, prompt: "different" })).status).toBe(409);
    expect((await f.app.request(path + "/" + requestId, { headers: { "x-owner": "bob" } })).status).toBe(404);
    const saved = await f.app.request(path + "/" + requestId, { headers: { "x-owner": "alice" } });
    expect(await saved.json()).toMatchObject({ answer: "Hi!", tokens: { input: 2000, output: 500 } });
  });

  test("a reused generation is disclosed only on its original request, even if usage is missing", async () => {
    for (const waiveFirst of [false, true]) {
      let calls = 0;
      const f = fixture({ fetcher: async () => {
        calls++;
        return Response.json({ ...completion, usage: calls === 1 && !waiveFirst ? completion.usage : undefined });
      } });
      const original = await (await f.post()).json();
      expect(original).toMatchObject({ answer: "Hi!", status: waiveFirst ? "waived" : "completed" });
      for (const owner of ["alice", "bob"]) {
        const retry = { ...body, prompt: "Another question", requestId: crypto.randomUUID() };
        const blocked = await (await f.post(retry, owner)).json();
        expect(blocked).toMatchObject({ answer: null, chargedPoints: "0", status: "failed" });
        expect(f.runs.get(owner + retry.requestId)?.receipt).toBeNull();
        const replay = await f.app.request(path + "/" + retry.requestId, { headers: { "x-owner": owner } });
        expect(await replay.json()).toEqual(blocked);
      }
      expect(await (await f.post()).json()).toEqual(original);
      expect(calls).toBe(3);
    }
  });

  test("rejects cross-site, anonymous, multimedia and unquoted model requests before reserving", async () => {
    const f = fixture();
    expect((await f.post(body, "alice", "http://elsewhere.test")).status).toBe(403);
    expect((await f.app.request(path, { method: "POST", headers: { origin: "http://web.test", "content-type": "application/json" },
      body: JSON.stringify(body) })).status).toBe(401);
    expect((await f.post({ ...body, prompt: [{ type: "image_url", image_url: "https://example.org/test.jpg" }] })).status).toBe(400);
    expect((await f.post({ ...body, model: "rogue" })).status).toBe(400);
    expect((await f.post({ ...body, quoteId: "old-quote" })).status).toBe(409);
    expect(f.runs.size).toBe(0);
    expect(f.calls()).toBe(0);
  });

  test("an ambiguous disconnect cannot trigger another generation; stable status is pending", async () => {
    let count = 0;
    const f = fixture({ fetcher: async () => { count++; throw new Error("provider disconnected"); } });
    expect((await f.post()).status).toBe(202);
    expect((await f.post()).status).toBe(202);
    expect(count).toBe(1);
    expect(f.runs.get("alice" + requestId)?.chargedAtomic).toBe("0");
  });

  test("missing usage delivers the durable answer without a charge; explicit provider rejection releases", async () => {
    const waived = fixture({ fetcher: async () => Response.json({ ...completion, usage: undefined }) });
    expect(await (await waived.post()).json()).toMatchObject({ answer: "Hi!", status: "waived", chargedPoints: "0" });
    const failed = fixture({ fetcher: async () => new Response("", { status: 400 }) });
    expect(await (await failed.post()).json()).toMatchObject({ answer: null, status: "failed", chargedPoints: "0" });
  });
});
