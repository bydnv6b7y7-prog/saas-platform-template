import { parsePrepaidPack, selectSubscriptionTariff, type PrepaidQuote } from "@northwind/billing/prepaid";
import { env } from "@northwind/env/server";
import { createHash } from "node:crypto";
import { getCopilotModelStatus } from "../mastra/model-status";

export type { PrepaidQuote };
type PrepaidSettings = Pick<typeof env, "PREPAID_TEXT_CATALOG" | "DEEPSEEK_API_KEY" | "OPENROUTER_API_KEY">;

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function getPrepaidConfig(settings: PrepaidSettings = env) {
  const pack = parsePrepaidPack(settings.PREPAID_TEXT_CATALOG);
  if (!pack) return null;
  const quotes: PrepaidQuote[] = [];
  for (const tariff of pack.quotes) {
    const key = tariff.provider === "deepseek" ? settings.DEEPSEEK_API_KEY : settings.OPENROUTER_API_KEY;
    if (key?.trim()) quotes.push({ ...tariff, quoteId: fingerprint(tariff) });
  }
  if (!quotes.length) return null;
  return {
    packCents: pack.packCents,
    packPoints: pack.packPoints,
    currency: "usd" as const,
    version: fingerprint(["usd", pack.packCents, pack.packPoints]),
    quotes,
  };
}

export function getSubscriptionAssistantQuote(): PrepaidQuote {
  const tariff = selectSubscriptionTariff(getCopilotModelStatus(), parsePrepaidPack(env.PREPAID_TEXT_CATALOG));
  return { ...tariff, quoteId: fingerprint(tariff) };
}

export function prepaidMutationAllowed(request: Request): boolean {
  const origin = request.headers.get("Origin");
  return (
    !!env.CORS_ORIGIN &&
    origin === new URL(env.CORS_ORIGIN).origin &&
    request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() === "application/json"
  );
}

/** A stale browser tab can have a different signed-in account from its current cookie. */
export function prepaidAccountMatches(request: Request, authenticatedId: string) {
  const expected = request.headers.get("X-Prepaid-Account");
  return expected === null || expected === encodeURIComponent(authenticatedId);
}
