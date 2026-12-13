import { describe, expect, test } from "bun:test";

import {
  GROWTH_ZONE, SALES_ZONE, dayStart, growthInput, overviewInput, reportDay,
  reportDays, reportRange, salesInput, shiftDay, transactionsInput,
} from "./admin-reporting";

describe("completed report days", () => {
  test("invalid ranges and mixed scopes fail at the boundary", () => {
    const dates = { from: "2024-01-01", to: "2024-03-30" };
    for (const schema of [growthInput, salesInput, transactionsInput, overviewInput]) {
      expect(schema.safeParse(dates).success).toBe(true);
      for (const invalid of [
        { ...dates, from: "2024-02-30" }, { ...dates, from: "2024-1-01" }, { ...dates, from: "2024-03-31" },
        { ...dates, to: "2024-03-31" }, { ...dates, to: "2999-01-01" }, { ...dates, period: "7d" },
        { from: dates.from }, { to: dates.to }, { ...dates, actor: "someone" }, { period: "24h" },
      ]) expect(schema.safeParse(invalid).success).toBe(false);
    }
    const today = reportDay(new Date(), SALES_ZONE);
    expect(salesInput.safeParse({ from: today, to: today }).success).toBe(false);
    expect(transactionsInput.safeParse({ ...dates, day: "2023-12-31" }).success).toBe(false);
    expect(transactionsInput.safeParse({ ...dates, day: "2024-02-29" }).success).toBe(true);
    expect(transactionsInput.safeParse({ from: "bad", to: "bad", day: "2024-02-29" }).success).toBe(false);
    expect(growthInput.safeParse({ ...dates, channel: "apple" }).success).toBe(false);
  });

  test("does not use one midnight for both Pacific sales and UTC cohorts", () => {
    const at = new Date("2025-03-10T06:59:59.999Z");
    const pt = reportRange({ period: "7d" }, SALES_ZONE, at);
    const utc = reportRange({ period: "7d" }, GROWTH_ZONE, at);
    expect([pt.from, pt.to, utc.from, utc.to]).toEqual(["2025-03-02", "2025-03-08", "2025-03-03", "2025-03-09"]);
    expect(reportDays(pt)).toHaveLength(7);
    expect(reportDay(new Date(pt.end.getTime() - 1), SALES_ZONE)).toBe(pt.to);
    expect(reportDay(pt.end, SALES_ZONE)).toBe("2025-03-09");
  });

  test("both DST changes preserve the local date and exact half-open interval", () => {
    for (const [day, hours] of [["2025-03-09", 23], ["2025-11-02", 25], ["2024-02-29", 24]] as const) {
      const start = dayStart(day, SALES_ZONE);
      const next = dayStart(shiftDay(day, 1), SALES_ZONE);
      expect(next.getTime() - start.getTime()).toBe(hours * 3600000);
      expect(reportDay(new Date(start.getTime() - 1), SALES_ZONE)).toBe(shiftDay(day, -1));
      expect(reportDay(start, SALES_ZONE)).toBe(day);
    }
  });
});
