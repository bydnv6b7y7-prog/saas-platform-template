import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Opt-in contract check. It runs the aggregation in ClickHouse with a synthetic
// events table. A project owner must still validate the PostHog parser and ingestion.
const query = readFileSync(new URL("./admin_growth_v1.sql", import.meta.url), "utf8");
const columns = ["metric", "successes", "denominator", "range_start", "range_end", "covered_through", "action_name", "action_version"];
const variables: Record<string, string> = {
  from_day: "'2025-02-01'", to_day: "'2025-02-28'", core_event: "'note_created'", definition: "1",
};

function run(rows: string[], overrides: Record<string, string> = {}) {
  const values = { ...variables, ...overrides };
  const statement = query
    .replace(/\{variables\.(\w+)\}/g, (_, name) => values[name]!)
    .replace(/properties\.([\w$]+)/g, (_, property) => "JSONExtractString(properties, '" + property + "')");
  const input = [
    "CREATE TABLE events (person_id String, event String, timestamp DateTime64(3, 'UTC'), properties String) ENGINE = Memory;",
    "INSERT INTO events VALUES " + rows.join(",") + ";",
    statement + " FORMAT JSONEachRow;",
  ].join("\n");
  const result = Bun.spawnSync(["docker", "run", "--rm", "--network=none", "-i", "--entrypoint", "clickhouse",
    "clickhouse/clickhouse-server:25.8", "local", "--max_threads=2", "--multiquery", "--output_format_json_quote_64bit_integers=0"],
    { stdin: Buffer.from(input) });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().slice(0, 1800));
  const output = result.stdout.toString().trim();
  return output ? output.split("\n").map((row) => {
    const item = JSON.parse(row);
    expect(Object.keys(item)).toEqual(columns);
    return columns.map((key) => item[key]);
  }) : [];
}

function event(person: string, day: string, name: string, properties: Record<string, string> = {}) {
  return "('" + person + "','" + name + "','2025-" + day + ":00','" + JSON.stringify(properties) + "')";
}

const view = (id: string, when: string, source: string) =>
  event(id, when, "$pageview", { $pathname: "/pricing", $referring_domain: source });
const action = (id: string, when: string) => event(id, when, "note_created", { definition_version: "1", source: "page" });
const register = (id: string, allowed: boolean) => event(id, "02-01 12:30", "user_signed_up", {
  event_source: "auth_database_hook", signup_platform: "web", observable_at_signup: String(allowed),
});
const request = (id: string) => event(id, "02-07 23:00", "billing_checkout_started", { plan: "pro-monthly" });
const payment = (id: string, type: string, product: string) => event(id, "02-08 00:00", "payment_succeeded", {
  channel: "subscription", event_source: "stripe_webhook", purchase_type: type, product,
});
const history = [
  view("first", "01-01 13:00", "$direct"), view("signal", "03-05 11:00", "$direct"),
  view("a", "02-01 12:00", "www.google.com"), view("b", "02-01 12:00", "$direct"),
  view("c", "02-01 12:00", "t.co"), view("d", "02-28 23:59", "news.example.com"),
  register("a", true), register("b", true), register("c", false),
  action("a", "02-01 12:50"), action("a", "02-02 09:00"), action("a", "02-08 09:00"),
  action("a", "02-08 09:00"), action("a", "03-03 09:00"), action("a", "02-28 23:59"),
  action("b", "02-02 12:30"), action("b", "02-10 09:00"), // exactly 24h; D8, never D7
  action("c", "01-10 08:00"), action("c", "02-01 13:00"), // activated before report
  event("d", "02-28 23:59", "note_created", { source: "page", definition_version: "2" }),
  request("a"), request("b"), request("c"), payment("a", "initial", "pro-monthly"),
  payment("b", "renewal", "pro-monthly"), payment("c", "initial", "pro-yearly"),
];

test("UTC activation, exact-day retention, visitor attribution, same-plan payments and coverage", () => {
  const output = run(history);
  for (const row of output) expect(row.slice(3)).toEqual(["2025-02-01", "2025-02-28", "2025-03-04", "note_created", 1]);
  const counts = Object.fromEntries(output.map(([key, n, d]) => [key, [n, d]]));
  expect(counts).toEqual({
    visitors_7d: [3, 3], activation_24h: [1, 2], dau: [1, null], wau: [1, null], mau: [3, null],
    d1: [1, 2], d7: [1, 2], d30: [1, 2], pricing_to_checkout: [3, 3], checkout_then_paid: [1, 3],
    search: [1, null], direct: [1, null], social: [1, null], referral: [1, null], unknown: [0, null],
  });
  expect(run([history[0]!])).toEqual([]);
  expect(run(history, { definition: "2" })).toEqual([]);
}, 60_000);
