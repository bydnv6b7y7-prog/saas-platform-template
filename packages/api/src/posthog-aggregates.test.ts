import { describe, expect, test } from "bun:test";
import { GROWTH_ZONE, reportDay, shiftDay } from "@northwind/env/admin-reporting";
import { behaviorReport, endpointState } from "./posthog-aggregates";

const config = { POSTHOG_ENDPOINT_PROJECT_ID: "42", POSTHOG_ENDPOINT_API_KEY: "read",
  POSTHOG_PROJECT_TOKEN: "write", POSTHOG_PERSONAL_API_KEY: "delete", POSTHOG_PROJECT_ID: "42" };
const action = { event: "note_created", version: 1 };
const yesterday = shiftDay(reportDay(new Date(), GROWTH_ZONE), -1);
const range = { from: shiftDay(yesterday, -29), to: yesterday };
const row = (name: string, n: number, d: number | null, from = range.from, through = yesterday) =>
  [name, n, d, from, range.to, through, action.event, 1];
const serve = (...results: unknown[]) => async () => Response.json({ results, hasMore: false });

describe("PostHog reporting contract", () => {
  test("uses a fixed endpoint, no SQL and a separate project-scoped reader", async () => {
    expect(endpointState({})).toBe("disabled");
    expect(endpointState({ ...config, POSTHOG_ENDPOINT_API_KEY: "delete" })).toBe("misconfigured");
    expect(endpointState({ ...config, POSTHOG_PROJECT_ID: "24" })).toBe("misconfigured");
    const result = await behaviorReport(config, action, range, async (url, options) => {
      expect(url).toBe("https://us.posthog.com/api/environments/42/endpoints/admin_growth_v1/run/");
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer read");
      expect(JSON.parse(String(options.body)).variables).toEqual({
        from_day: range.from, to_day: range.to, core_event: action.event, definition: action.version,
      });
      return serve(row("dau", 4, null), row("d7", 3, 4), row("activation_24h", 0, 0))();
    });
    expect(result.state).toBe("ready");
    expect(result.metrics[1]?.cohortThrough).toBe(shiftDay(yesterday, -7));
    expect(result.metrics[2]?.denominator).toBe(0);
    expect((await behaviorReport(config, null, range, serve())).state).toBe("disabled");
  });

  test("does not report D1, D7, D30 or acquisition rates for yesterday's registrations", async () => {
    for (const metric of ["d1", "d7", "d30", "visitors_7d", "activation_24h", "pricing_to_checkout"]) {
      const report = await behaviorReport(config, action, { from: yesterday, to: yesterday },
        serve(row(metric, 0, 10, yesterday)));
      expect(report).toMatchObject({ state: "pending", metrics: [] });
    }
    const report = await behaviorReport(config, action, range,
      serve(row("d7", 2, 4, range.from, shiftDay(yesterday, -1))));
    expect(report.state).toBe("stale");
    expect(report.metrics[0]?.cohortThrough).toBe(shiftDay(yesterday, -8));
  });

  test("fails closed on wrong windows, definitions, denominators, duplicates and partial responses", async () => {
    for (const results of [
      [row("d7", 3, 2)], [row("d7", 1, null)], [row("dau", 1, 2)], [row("d7", 0, 1, yesterday)],
      [row("d7", 0, 1, range.from, shiftDay(yesterday, 1))], [row("dau", 1, null), row("dau", 1, null)],
      [["dau", 1, null, range.from, range.to, yesterday, "another_event", 1]],
    ]) {
      expect(await behaviorReport(config, action, range, serve(...results))).toMatchObject({ state: "unavailable", metrics: [] });
    }
    for (const request of [
      async () => Response.json({ hasMore: true, results: [row("d7", 0, 1)] }),
      async () => new Response(null, { status: 403 }), async () => { throw new Error("mock timeout"); },
    ]) expect((await behaviorReport(config, action, range, request)).state).toBe("unavailable");
  });
});
