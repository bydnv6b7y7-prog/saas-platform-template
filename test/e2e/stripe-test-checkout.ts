import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripeSecretMode } from "@northwind/env/stripe";

/** Confirm our own hosted Checkout Session with the official Stripe CLI fixture and Visa test token. */
export async function confirmSandboxCheckout(key: string, sessionId: string, expectedCents: number) {
  assert(stripeSecretMode(key) === "test" && sessionId.startsWith("cs_test_"));
  const directory = await mkdtemp(join(tmpdir(), "stripe-test-checkout-"));
  try {
    const fixture = join(directory, "checkout.json");
    await writeFile(
      fixture,
      JSON.stringify({
        _meta: { template_version: 0 },
        fixtures: [
          { name: "page", method: "get", path: "/v1/payment_pages/" + sessionId },
          {
            name: "method",
            method: "post",
            path: "/v1/payment_methods",
            params: {
              type: "card",
              card: { token: "tok_visa" },
              billing_details: {
                email: "prepaid-test@example.com",
                name: "Test Customer",
                address: {
                  line1: "510 Townsend St",
                  city: "San Francisco",
                  state: "CA",
                  postal_code: "94103",
                  country: "US",
                },
              },
            },
          },
          {
            name: "confirm",
            method: "post",
            path: "/v1/payment_pages/" + sessionId + "/confirm",
            params: { payment_method: "${method:id}", expected_amount: expectedCents },
          },
        ],
      }),
    );
    const confirm = Bun.spawn(["stripe", "fixtures", fixture], {
      env: { ...process.env, STRIPE_API_KEY: key },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(confirm.stdout).text(),
      new Response(confirm.stderr).text(),
      confirm.exited,
    ]);
    if (code !== 0)
      throw new Error(
        "Stripe sandbox fixture failed: " +
          (stdout + stderr).replace(/(?:[rs]k(?:cs)?|pk)_\w+/g, "[redacted]").slice(-600),
      );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
