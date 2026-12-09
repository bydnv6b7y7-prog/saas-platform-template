import { expect, test } from "bun:test";
import { resolve } from "node:path";

// Unit runs skip these suites unless the PostgreSQL gate passes the correct database URL.
test("the real PostgreSQL gate runs every suite that requests its own database", async () => {
  const root = resolve(import.meta.dir, "..");
  const required: { file: string; variable: string }[] = [];
  for (const file of new Bun.Glob("{apps,packages}/*/src/**/*.test.ts").scanSync(root)) {
    const source = await Bun.file(resolve(root, file)).text();
    const variables = new Set(
      source.matchAll(/process\.env\.([A-Z_]+_TEST_DATABASE_URL)\b/g).map((match) => match[1]!),
    );
    for (const variable of variables) required.push({ file, variable });
  }
  const listing = Bun.spawnSync([process.execPath, "scripts/test-postgres.ts", "--list"], {
    cwd: root,
  });
  expect(listing.exitCode).toBe(0);
  const compare = (a: { file: string }, b: { file: string }) => a.file.localeCompare(b.file);
  expect(required.length).toBeGreaterThan(0);
  expect(JSON.parse(listing.stdout.toString()).sort(compare)).toEqual(required.sort(compare));
});
