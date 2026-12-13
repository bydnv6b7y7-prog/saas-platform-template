import assert from "node:assert/strict";
import type { Page } from "playwright";
import type { GoldenPathConfig } from "./golden-path";

const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true, level: 1 });

async function noOverflow(page: Page) {
  const size = await page.locator("html").evaluate((element) => [element.scrollWidth, element.clientWidth]);
  assert.equal(size[0], size[1], "The page should fit the viewport outside scrollable data tables");
}

export async function checkAdminPages(page: Page, config: GoldenPathConfig, email: string) {
  await page.goto("/admin");
  await heading(page, "Overview").waitFor();
  await page.getByText("Production sales only", { exact: true }).waitFor();
  await noOverflow(page);
  await page.screenshot({ path: config.artifacts + "/admin-overview.png", fullPage: true });
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog").getByLabel("Search admin").fill(email);
  await page.keyboard.press("Enter");
  await page.getByRole("dialog").getByRole("link", { name: /^Open / }).waitFor();
  assert(!page.url().includes(encodeURIComponent(email)), "Private lookups must stay outside URLs");
  await page.keyboard.press("Escape");
  await page.locator('button[aria-keyshortcuts]:focus').waitFor();
  await page.goto("/admin/users?page=9999&role=admin");
  await page.getByRole("button", { name: "Inspect " + email }).waitFor();
  await page.waitForURL((url) => url.searchParams.get("page") === "0" && url.searchParams.get("role") === "admin");
  await page.getByLabel("Search users").fill(email);
  await page.getByLabel("Search users").press("Enter");
  assert(!new URL(page.url()).searchParams.has("q"));
  await page.getByRole("button", { name: "Inspect " + email }).click();
  await page.getByRole("dialog").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await page.goto("/admin/audit?page=9999&resource=feedback");
  await page.waitForURL((url) => url.searchParams.get("page") === "0" && url.searchParams.get("resource") === "feedback");
  await page.getByRole("button", { name: /Inspect audit entry/ }).first().waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    await page.goto("/admin");
    await heading(page, "Overview").waitFor();
    await page.getByRole("button", { name: "Open navigation" }).click();
    await page.getByRole("dialog").getByRole("link", { name: "Revenue", exact: true }).click();
    await heading(page, "Revenue").waitFor();
    await page.getByText("Production sales only").waitFor();
    await noOverflow(page);
    await page.screenshot({ path: config.artifacts + "/admin-mobile.png", fullPage: true });
  } finally {
    await page.setViewportSize({ width: 1280, height: 900 });
  }
}

/** Only the optional behavior request fails. Business data must remain accessible. */
export async function checkAdminGrowthRetry(page: Page) {
  const mask = "**/trpc/*adminReports.behavior*";
  let calls = 0;
  await page.route(mask, async (route) => {
    const response = await route.fetch();
    const rows = await response.json();
    const procedures = new URL(route.request().url()).pathname.split("/").at(-1)!.split(",");
    const index = procedures.indexOf("adminReports.behavior");
    if (rows[index]?.result?.data?.state === "disabled") {
      calls++;
      if (calls === 1) {
        rows[index] = { error: { message: "Read failed", code: -32603, data: {
          code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: "adminReports.behavior",
        } } };
      } else {
        rows[index].result.data = {
          state: "ready", action: { event: "note_created", version: 1 },
          metrics: [{ metric: "d7", count: 5, denominator: 8, through: "2025-03-16", cohortThrough: "2025-03-09" }],
        };
      }
    }
    await route.fulfill({ response, json: rows });
  });
  try {
    await page.goto("/admin?from=2025-03-03&to=2025-03-09");
    await page.getByText("Production sales only", { exact: true }).waitFor();
    await page.getByText("The PostHog endpoint could not be reached or validated.").waitFor();
    await page.getByText("New feedback", { exact: false }).first().waitFor();
    assert.equal(await page.getByText("Checking coverage…").count(), 0);
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await page.getByText("62.5%", { exact: true }).first().waitFor();
    await page.getByText("5 / 8 · cohort through 2025-03-09 · UTC").waitFor();
    assert.equal(calls, 2);
  } finally {
    await page.unroute(mask);
  }
}

export async function checkAdminRoles(page: Page, config: GoldenPathConfig, email: string) {
  const role = async (value: string) => config.query('update "user" set role=$1 where email=$2', [value, email]);
  try {
    await role("support");
    await page.goto("/admin");
    await heading(page, "Feedback").waitFor();
    assert.equal(await page.getByRole("link", { name: "Revenue", exact: true }).count(), 0);
    await page.goto("/admin/config");
    await page.getByText(/Operational settings · Read only/).waitFor();
    assert.equal(await page.getByRole("button", { name: "Save changes" }).count(), 0);
    await page.goto("/admin/users");
    await page.getByRole("button", { name: "Inspect " + email }).waitFor();
    for (const name of ["Create user", "Edit " + email, "Export page"]) {
      assert.equal(await page.getByRole("button", { name, exact: true }).count(), 0);
    }
    await page.goto("/admin/revenue");
    await heading(page, "Access unavailable").waitFor();
    await role("operator");
    await page.goto("/admin");
    await heading(page, "Operations").waitFor();
    assert.equal(await page.getByRole("heading", { name: "Integrations" }).count(), 0);
    await role("user");
    await page.goto("/admin");
    await page.waitForURL((url) => url.pathname === "/");
  } finally {
    await config.promoteToAdmin(email);
  }
}

// No production credentials or test-mode bypass. Simulate only the sales
// response after the real route has authorized the signed-in administrator.
export async function checkAdminRevenue(page: Page, config: GoldenPathConfig) {
  const mask = "**/trpc/*adminReports.sales*";
  const dates = ["03", "04", "05", "06", "07", "08", "09"].map((day) => "2025-03-" + day);
  const format = (value: number) => value.toFixed(2);
  const amounts = (subscription: number, apple: number, pack: number, refund: number, reversal: number) => ({
    subscription: format(subscription), apple: format(apple), pack: format(pack), refund: format(refund),
    gross: format(subscription + apple + pack), reversal: format(reversal), dispute: "0.00",
    net: format(subscription + apple + pack - refund + reversal),
  });
  const daily = [amounts(45, 25, 0, 10, 0), amounts(36, 45, 12, 4, 0), amounts(50, 30, 8, 8, 0),
    amounts(0, 0, 0, 24, 0), amounts(88, 40, 0, 0, 4), amounts(60, 40, 16, 10, 0), amounts(100, 32, 12, 0, 0)];
  const fixture = {
    from: dates[0], to: dates[6], requestedTo: dates[6], status: "complete", zone: "America/Los_Angeles",
    currency: "USD", currencies: ["USD"], products: ["pro-monthly", "pro.monthly", "points"],
    channels: ["subscription", "apple", "pack"], availableChannels: ["subscription", "apple", "pack"],
    sources: ["apple", "stripe"], verified: 7, production: true, unavailable: [], packs: true,
    totals: amounts(379, 212, 48, 56, 4), updatedAt: "2025-03-10T14:05:00Z",
    days: dates.map((day, i) => ({ day, complete: true, missing: [], amounts: daily[i] })),
  };
  await page.route(mask, async (route) => {
    const upstream = await route.fetch();
    const rows = await upstream.json();
    const procedures = new URL(route.request().url()).pathname.split("/").at(-1)!.split(",");
    const slot = rows[procedures.indexOf("adminReports.sales")]?.result;
    if (slot && slot.data?.production === false) slot.data = fixture;
    await route.fulfill({ response: upstream, json: rows });
  });
  try {
    await page.goto("/admin/revenue?from=2025-03-03&to=2025-03-09&currency=USD");
    await page.getByText("USD 587.00", { exact: true }).first().waitFor();
    await page.locator('svg[role="img"]').first().waitFor();
    await page.screenshot({ path: config.artifacts + "/admin-chart-fixture.png", fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await noOverflow(page);
    await page.screenshot({ path: config.artifacts + "/admin-chart-mobile-fixture.png", fullPage: true });
    await page.locator("summary").filter({ hasText: "Daily amounts" }).click();
    const row = page.getByRole("row").filter({ hasText: "2025-03-06" });
    assert.match(await row.innerText(), /-24\.00/);
    await row.getByRole("link", { name: "2025-03-06" }).press("Enter");
    await heading(page, "Transactions").waitFor();
    const query = new URL(page.url()).searchParams;
    assert.deepEqual(["from", "to", "day", "currency"].map((key) => query.get(key)), [dates[0], dates[6], dates[3], "USD"]);
    await page.getByRole("link", { name: "Revenue report" }).click();
    await heading(page, "Revenue").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("from"), dates[0]);
  } finally {
    await page.unroute(mask);
    await page.setViewportSize({ width: 1280, height: 900 });
  }
}
