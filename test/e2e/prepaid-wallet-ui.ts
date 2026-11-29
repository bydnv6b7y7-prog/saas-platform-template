import assert from "node:assert/strict";
import type { Page } from "playwright";

// Drive the real signed-in billing screen; the independent sandbox suite verifies the server and cash movement.
export async function verifyPrepaidWalletUi(page: Page) {
  const orderId = crypto.randomUUID();
  let subscribed = false;
  let exhausted = false;
  const monthEnd = "2028-02-29T10:30:00.000Z";
  const usagePath = "**/api/assistant/usage";
  const quote = {
    quoteId: "test-quote",
    model: "text-test",
    provider: "deepseek",
    responseModels: ["text-test"],
    inputRate: "100",
    cacheReadRate: "10",
    cacheWriteRate: "100",
    outputRate: "400",
    maxPoints: "2",
    maxOutputTokens: 512,
  };
  const catalog = {
    currency: "usd",
    version: "test-pack",
    packCents: 500,
    packPoints: "100",
    quotes: [quote],
  };
  const amounts = (n: bigint) => String(n * 1_000_000_000n);
  let paid = false,
    consumed = false,
    refunded = false;
  const pattern = "**/api/billing/prepaid/*";
  await page.route(pattern, async (route) => {
    const path = new URL(route.request().url()).pathname.split("/").pop();
    const body = route.request().method() === "POST" ? route.request().postDataJSON() : null;
    let response: unknown;
    switch (path) {
      case "checkout":
        assert.equal(body.packVersion, catalog.version);
        paid = true;
        response = { orderId, url: null, status: "paid" };
        break;
      case "text":
        assert(paid && !consumed);
        assert.equal(body.quoteId, quote.quoteId);
        assert.equal(body.prompt, "A text question");
        consumed = true;
        response = { status: "completed" };
        break;
      case "refund":
        assert(consumed && !refunded);
        assert.equal(body.orderId, orderId);
        assert.equal(body.amountCents, 498);
        refunded = true;
        response = { status: "succeeded" };
        break;
      case "status": {
        if (subscribed) {
          const available = exhausted ? "0" : "99889000000000";
          response = { catalog: null, subscriptionTariff: quote, wallet: {
            availableAtomic: available, balanceAtomic: available, heldAtomic: "0",
            orders: [], runs: [], refunds: [], subscriptionGrants: [{ plan: "pro-yearly",
              start: "2028-01-31T10:30:00.000Z", end: monthEnd, pointsAtomic: "100000000000000", availableAtomic: available }],
          } };
          break;
        }
        const available = !paid || refunded ? 0n : consumed ? 99600n : 100000n;
        response = {
          catalog,
          wallet: {
            balanceAtomic: amounts(available),
            availableAtomic: amounts(available),
            heldAtomic: "0",
            orders: paid
              ? [
                  {
                    id: orderId,
                    paid: true,
                    checkoutExpired: false,
                    pointsAtomic: amounts(100000n),
                    amountCents: 500,
                    refundableCents: refunded ? 0 : consumed ? 498 : 500,
                  },
                ]
              : [],
            refunds: refunded ? [{ id: orderId, orderId, amountCents: 498, state: "succeeded" }] : [],
            runs: consumed
              ? [
                  {
                    key: "run",
                    state: "settled",
                    answer: "Test answer",
                    chargedAtomic: amounts(400n),
                    model: quote.model,
                    waived: false,
                    tokens: { input: 2000, cacheRead: 0, cacheWrite: 0, output: 500 },
                  },
                ]
              : [],
          },
        };
        break;
      }
      default:
        return route.abort();
    }
    await route.fulfill({ json: response });
  });
  try {
    await page.goto("/account/billing");
    await page.getByRole("button", { name: "Buy 100 points for $5.00" }).click();
    await page.getByText("Available 100 points").waitFor();
    await page.getByRole("textbox", { name: "Question" }).fill("A text question");
    await page.getByRole("button", { name: "Send · up to 2 points" }).click();
    await page.getByText("Available 99.6 points").waitFor();
    await page.getByText("Answer · 0.4 points").click();
    await page.getByText("Test answer", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Refund unused points" }).click();
    await page.getByText("Refund $4.98 · succeeded").waitFor();
    await page.getByText("Available 0 points").waitFor();
    assert(paid && consumed && refunded);
    subscribed = true;
    await page.reload();
    await page.getByRole("heading", { name: "Monthly subscription points" }).waitFor();
    await page.getByText(/99\.889 of 100 points available/).waitFor();
    await page.locator(`time[datetime="${monthEnd}"]`).waitFor();
    await page.getByText(/Up to 2 points per model call/).waitFor();
    exhausted = true;
    await page.route(usagePath, (route) => route.fulfill({ json: {
      plan: "pro", accessSource: "subscription", configured: true, limits: { per5Minutes: 10, perDay: 100 },
      daily: { used: 1, remaining: 99, resetAt: new Date(Date.now() + 86_400_000).toISOString() },
      monthlyAllowance: { availableAtomic: "0", expiresAt: monthEnd },
    } }));
    await page.reload();
    await page.getByRole("button", { name: /assistant|ask|AI/i }).first().click();
    const input = page.getByPlaceholder("No monthly points available");
    await input.waitFor();
    assert(await input.isDisabled());
    await page.keyboard.press("Escape");
    return "Purchase, usage, refund, monthly expiration and an exhausted subscription's disabled chat input verified";
  } finally {
    await page.unroute(pattern);
    await page.unroute(usagePath);
  }
}
