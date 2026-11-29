import { createHash } from "node:crypto";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { MASTRA_RESOURCE_ID_KEY, type RequestContext } from "@mastra/core/request-context";
import { stripeBilling } from "@northwind/auth";
import { pool } from "@northwind/db";
import { createPrepaidStore } from "@northwind/db/prepaid";
import { env } from "@northwind/env/server";

import { subscriptionAssistantMeterKey, type SubscriptionAssistantContext } from "../mastra/request-context";
import { allowTextModelDispatch } from "./text-dispatch";
import type { AssistantAccess } from "./assistant-access";
import { getSubscriptionAssistantQuote, prepaidAccountMatches, prepaidMutationAllowed, type PrepaidQuote } from "./prepaid-config";
import { createSubscriptionAssistantModel } from "./subscription-assistant-model";

type Wallet = ReturnType<typeof createPrepaidStore>;
type BillingCheck = {
  enabled: () => boolean;
  wallet: () => Pick<Wallet, "getSubscriptionAllowance">;
  quote: () => PrepaidQuote;
};

function subscriptionStore() {
  if (stripeBilling.livemode === null) throw new Error("Subscription billing is unavailable.");
  return createPrepaidStore(pool, stripeBilling.livemode);
}

const billing: BillingCheck = {
  enabled: () => !!env.SUBSCRIPTION_MONTHLY_POINTS,
  wallet: subscriptionStore,
  quote: getSubscriptionAssistantQuote,
};

export function subscriptionModelFromContext(context: Pick<RequestContext, "getRaw">): ReturnType<typeof createSubscriptionAssistantModel> | null {
  const snapshot = context.getRaw(subscriptionAssistantMeterKey) as SubscriptionAssistantContext | undefined;
  if (!snapshot) return null;
  if (snapshot.userId !== context.getRaw(MASTRA_RESOURCE_ID_KEY)) throw new Error("Assistant billing owner mismatch.");
  const key = snapshot.quote.provider === "deepseek" ? env.DEEPSEEK_API_KEY : env.OPENROUTER_API_KEY;
  if (!key) throw new Error("Subscription assistant is unavailable.");
  return createSubscriptionAssistantModel({ ...snapshot, store: subscriptionStore(), apiKey: key, allowDispatch: allowTextModelDispatch, fetcher: fetch });
}

export async function getAssistantSubscriptionAllowance(userId: string, access: AssistantAccess, d = billing):
  Promise<{ availableAtomic: string; expiresAt: string | null } | null> {
  if (!d.enabled()) return null;
  // A paid grant can precede Better Auth's projection. A paid entitlement can also be waiting for its invoice.
  const allowance = await d.wallet().getSubscriptionAllowance(userId);
  return allowance ?? (access.accessSource === "subscription" ? { availableAtomic: "0", expiresAt: null } : null);
}

export async function checkSubscriptionRun(request: Request, userId: string, access: AssistantAccess, d = billing):
  Promise<SubscriptionAssistantContext | Response | null> {
  const allowance = await getAssistantSubscriptionAllowance(userId, access, d);
  if (!allowance) return null;
  if (!prepaidMutationAllowed(request)) return Response.json({ error: "invalid_origin_or_content_type" }, { status: 403 });
  if (!prepaidAccountMatches(request, userId)) return Response.json({ error: "account_changed_reload" }, { status: 409 });
  const quote = d.quote();
  if (BigInt(allowance.availableAtomic) <= 0n) return Response.json({
    error: "subscription_points_unavailable", message: "No subscription points are available for this billing month.",
  }, { status: 402 });
  const input = RunAgentInputSchema.safeParse(await request.clone().json().catch(() => null));
  if (!input.success) return Response.json({ error: "invalid_assistant_input" }, { status: 400 });
  if (input.data.messages.some(message => "content" in message && Array.isArray(message.content) &&
      message.content.some(part => part.type !== "text"))) {
    return Response.json({ error: "subscription_text_only", message: "Subscription points cover text messages." }, { status: 400 });
  }
  const executionId = createHash("sha256").update(JSON.stringify([userId, input.data.threadId, input.data.runId])).digest("hex");
  return { userId, executionId, quote };
}
