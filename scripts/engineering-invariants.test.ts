import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { checkEngineeringInvariants } from "./check-engineering-invariants";

function writeFixture(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
}

describe("engineering invariants gate", () => {
  it("passes cleanly on this repository", async () => {
    const repoRoot = resolve(import.meta.dir, "..");
    expect(await checkEngineeringInvariants(repoRoot)).toEqual([]);
  });

  it("flags undeclared frontend tools, followUp: false, unvalidated route search, synthetic run timers, and local secret leaks", async () => {
    const root = mkdtempSync(join(tmpdir(), "invariants-test-"));
    try {
      writeFixture(root, {
        "packages/product/src/assistant-contracts.ts": `
          export const ASSISTANT_PAGE_TOOL_NAMES = ["declaredOnly"] as const;
        `,
        "apps/web/src/product/tools.tsx": `
          useFrontendTool({ name: "undeclaredTool", followUp: false });
        `,
        "apps/web/src/routes/items.tsx": `
          export const Route = createFileRoute("/items")({ component: Page });
          function Page() { const s = Route.useSearch(); return s; }
        `,
        "apps/web/src/lib/assistant-run-state.ts": `
          export function fake() { return setTimeout(() => {}, 100); }
        `,
        "scripts/dokploy-provision.ts": `
          const secret = deployEnv.BETTER_AUTH_SECRET;
        `,
      });

      const violations = await checkEngineeringInvariants(root);
      const rules = new Set(violations.map((v) => v.rule));
      expect(rules).toEqual(
        new Set([
          "frontend-tool-contract-bijection",
          "route-search-boundary-validation",
          "no-synthetic-run-progress",
          "no-local-secret-leak-in-provision",
        ]),
      );
      expect(violations.some((v) => v.message.includes("declaredOnly"))).toBe(true);
      expect(violations.some((v) => v.message.includes("undeclaredTool"))).toBe(true);
      expect(violations.some((v) => v.message.includes("followUp: false"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
