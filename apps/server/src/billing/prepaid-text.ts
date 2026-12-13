import { createHash } from "node:crypto";
import { allowTextModelDispatch } from "./text-dispatch";
import { formatPrepaidPoints } from "@northwind/billing/prepaid";
import { auth, stripeBilling } from "@northwind/auth";
import { pool } from "@northwind/db";
import { createPrepaidStore, PrepaidError, type PrepaidRun, type PrepaidStore } from "@northwind/db/prepaid";
import { env } from "@northwind/env/server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";

import { captureRequestError } from "../logging";
import { prepaidAccountMatches, getPrepaidConfig, prepaidMutationAllowed, type PrepaidQuote } from "./prepaid-config";
import { exactUnits, generatePrepaidText, type ProviderFetch } from "./prepaid-text-provider";

const textRequest = z.strictObject({
  requestId: z.uuid(),
  quoteId: z.string().min(1).max(256),
  prompt: z.string().trim().min(1).max(8_000),
});

type TextStore = Pick<PrepaidStore, "getRun" | "reserveRun" | "releaseRun" | "settleRun">;

type TextDependencies = {
  getSession: (headers: Headers) => Promise<{ user: { id: string }; session?: { impersonatedBy?: string | null } } | null>;
  store: () => TextStore | null;
  config: typeof getPrepaidConfig;
  allowed: typeof prepaidMutationAllowed;
  providerKey: (provider: PrepaidQuote["provider"]) => string | undefined;
  allowDispatch: (userId: string) => Promise<boolean>;
  fetcher: ProviderFetch;
};

const dependencies: TextDependencies = {
  getSession: headers => auth.api.getSession({ headers }),
  store: () => stripeBilling.livemode === null ? null : createPrepaidStore(pool, stripeBilling.livemode),
  config: () => env.PREPAID_STRIPE_WEBHOOK_SECRET ? getPrepaidConfig() : null,
  allowed: prepaidMutationAllowed,
  providerKey: provider => provider === "deepseek" ? env.DEEPSEEK_API_KEY : env.OPENROUTER_API_KEY,
  allowDispatch: allowTextModelDispatch,
  fetcher: (url, init) => fetch(url, init),
};

function asResult(run: PrepaidRun) {
  const chargedPoints = formatPrepaidPoints(run.chargedAtomic);
  const status = run.state === "held" ? "pending" : run.state === "released" ? "failed"
    : run.receipt?.billingStatus === "waived" ? "waived" : "completed";
  return { requestId: run.key, status, answer: run.answer, chargedPoints, model: run.quote.model,
    tokens: run.receipt?.billableTokens ?? null, quoteId: run.quote.quoteId };
}

function storeError(error: unknown) {
  if (!(error instanceof PrepaidError)) return null;
  const status = { insufficient: 402, disputed: 403, not_found: 404, conflict: 409, invalid: 400 } as const;
  return { code: error.code, status: status[error.code] };
}

export function createPrepaidTextApp(overrides: Partial<TextDependencies> = {}) {
  const d = { ...dependencies, ...overrides };
  const path = "/api/billing/prepaid/text";
  const app = new Hono();
  app.use(`${path}*`, async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  app.onError((error, c) => {
    const known = storeError(error);
    if (known) return c.json({ error: known.code }, known.status);
    captureRequestError(error, { operation: "prepaid_text" });
    return c.json({ error: "temporarily_unavailable" }, 503);
  });
  app.get(`${path}/:id`, async c => {
    const session = await d.getSession(c.req.raw.headers);
    if (!session) return c.json({ error: "unauthorized" }, 401);
    if (session.session?.impersonatedBy) return c.json({ error: "impersonation_forbidden" }, 403);
    if (!prepaidAccountMatches(c.req.raw, session.user.id)) return c.json({ error: "account_changed_reload" }, 409);
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "invalid_request" }, 400);
    const store = d.store();
    if (!store) return c.json({ error: "prepaid_unavailable" }, 503);
    const run = await store.getRun(session.user.id, id.data);
    if (!run) return c.json({ error: "not_found" }, 404);
    return c.json(asResult(run), run.state === "held" ? 202 : 200);
  });
  app.post(path, bodyLimit({ maxSize: 64_000, onError: c => c.json({ error: "request_too_large" }, 413) }), async c => {
    if (!d.allowed(c.req.raw)) return c.json({ error: "invalid_origin_or_content_type" }, 403);
    const session = await d.getSession(c.req.raw.headers);
    if (!session) return c.json({ error: "unauthorized" }, 401);
    if (session.session?.impersonatedBy) return c.json({ error: "impersonation_forbidden" }, 403);
    if (!prepaidAccountMatches(c.req.raw, session.user.id)) return c.json({ error: "account_changed_reload" }, 409);
    const parsed = textRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const { requestId, quoteId, prompt } = parsed.data;
    const { id: userId } = session.user;
    const store = d.store();
    if (!store) return c.json({ error: "prepaid_unavailable" }, 503);
    const digest = createHash("sha256").update(JSON.stringify([quoteId, prompt])).digest("hex");
    const prior = await store.getRun(userId, requestId);
    if (prior) {
      if (prior.digest !== digest) return c.json({ error: "conflict" }, 409);
      return c.json(asResult(prior), prior.state === "held" ? 202 : 200);
    }
    const config = d.config();
    if (!config) return c.json({ error: "prepaid_unavailable" }, 503);
    const quote = config.quotes.find(item => item.quoteId === quoteId);
    if (!quote) return c.json({ error: "quote_expired" }, 409);
    const key = d.providerKey(quote.provider);
    if (!key) return c.json({ error: "model_unavailable" }, 503);
    const reservation = await store.reserveRun({
      userId, key: requestId, digest, maxAtomic: exactUnits(quote.maxPoints, 12),
      quote: { ...quote, version: config.version },
    });
    if (!reservation.created) {
      return c.json(asResult(reservation.run), reservation.run.state === "held" ? 202 : 200);
    }
    const id = reservation.run.id;
    let allowed: boolean;
    try {
      allowed = await d.allowDispatch(userId);
    } catch (error) {
      await store.releaseRun(userId, id);
      throw error;
    }
    if (!allowed) {
      await store.releaseRun(userId, id);
      return c.json({ error: "rate_limited" }, 429);
    }
    let generated: Awaited<ReturnType<typeof generatePrepaidText>>;
    try {
      generated = await generatePrepaidText(quote, key, prompt, d.fetcher);
    } catch (error) {
      // Unknown delivery is never retried. Expiry recovery releases the hold if no receipt arrives.
      captureRequestError(error, { operation: "prepaid_text_delivery" });
      return c.json(asResult(reservation.run), 202);
    }
    if (!generated) return c.json(asResult(await store.releaseRun(userId, id)));
    try {
      return c.json(asResult(await store.settleRun({ userId, id, ...generated })));
    } catch (error) {
      // A collision can belong to another account. Release this hold without adopting the text.
      if (!(error instanceof PrepaidError) || error.code !== "conflict") throw error;
      captureRequestError(error, { operation: "prepaid_duplicate_receipt" });
      return c.json(asResult(await store.releaseRun(userId, id)));
    }
  });
  return app;
}

export const prepaidTextApp = createPrepaidTextApp();
