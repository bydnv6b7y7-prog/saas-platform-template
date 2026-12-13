import { describe, expect, test } from "bun:test";
import { appleProductMap, reportingDeploymentLines } from "./admin-deployment";

const config = {
  POSTHOG_PROJECT_TOKEN: "phc_exampletokenfortestonly",
  POSTHOG_ENDPOINT_API_KEY: "phx_readonlyexample",
  POSTHOG_ENDPOINT_PROJECT_ID: "100",
  POSTHOG_PERSONAL_API_KEY: "phx_deletionexample",
  POSTHOG_PROJECT_ID: "100",
};

describe("administration deployment", () => {
  test("optional API-only keys stay scoped and separate", () => {
    expect(reportingDeploymentLines({})).toEqual([]);
    const lines = reportingDeploymentLines({
      ...config, STRIPE_REPORT_ACCOUNT_ID: "acct_example", APPLE_REPORT_PRIVATE_KEY_BASE64: "job-only",
    });
    expect(lines).toHaveLength(5);
    expect(lines.join("\n")).not.toContain("job-only");
    expect(lines.join("\n")).not.toContain(config.POSTHOG_PROJECT_TOKEN);
    for (const invalid of [
      { POSTHOG_ENDPOINT_API_KEY: config.POSTHOG_PERSONAL_API_KEY }, { POSTHOG_PROJECT_ID: "23" },
      { POSTHOG_ENDPOINT_API_KEY: undefined }, { POSTHOG_PROJECT_TOKEN: "" }, { POSTHOG_PROJECT_ID: "" },
      { STRIPE_REPORT_ACCOUNT_ID: "acct_A\nBAD=1" }, { APPLE_REPORT_VENDOR: "123" },
    ]) expect(() => reportingDeploymentLines({ ...config, ...invalid })).toThrow();
  });

  test("allows numeric report IDs and configured products only", () => {
    expect(appleProductMap('{"123":"pro"}', ["pro"])).toEqual({ 123: "pro" });
    for (const value of ["{}", "not json", '{"abc":"pro"}', '{"0":"pro"}', '{"123":"unsupported"}']) {
      expect(() => appleProductMap(value, ["pro"])).toThrow();
    }
  });
});
