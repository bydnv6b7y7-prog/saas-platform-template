import { resolve } from "node:path";

export type InvariantViolation = {
  rule:
    | "frontend-tool-contract-bijection"
    | "route-search-boundary-validation"
    | "no-synthetic-run-progress"
    | "no-local-secret-leak-in-provision";
  file: string;
  message: string;
};

const isTestFile = (rel: string) =>
  /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel) || rel.includes("/test/");

async function scanFiles(rootDir: string, dirs: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const dir of dirs) {
    const base = resolve(rootDir, dir);
    try {
      const glob = new Bun.Glob("**/*.{ts,tsx}");
      for await (const file of glob.scan({ cwd: base })) {
        out.push(`${dir}/${file}`);
      }
    } catch {
      // Directory may not exist in synthetic test fixtures.
    }
  }
  return out.sort();
}

function extractContractToolNames(contractsSource: string): {
  pageToolNames: Set<string>;
  toolConstToName: Map<string, string>;
} {
  const pageToolNames = new Set<string>();
  const pageListMatch = /export const ASSISTANT_PAGE_TOOL_NAMES\s*=\s*\[([\s\S]*?)\]\s*as const/.exec(
    contractsSource,
  );
  if (pageListMatch) {
    for (const m of pageListMatch[1]!.matchAll(/["']([^"']+)["']/g)) {
      pageToolNames.add(m[1]!);
    }
  }
  const toolConstToName = new Map<string, string>();
  for (const m of contractsSource.matchAll(
    /export const ([A-Z0-9_]+_TOOL)\s*=\s*\{[\s\S]*?\bname:\s*["']([^"']+)["']/g,
  )) {
    toolConstToName.set(m[1]!, m[2]!);
  }
  return { pageToolNames, toolConstToName };
}

export async function checkEngineeringInvariants(rootDir: string): Promise<InvariantViolation[]> {
  const violations: InvariantViolation[] = [];
  const prodFiles = (
    await scanFiles(rootDir, ["apps/web/src", "apps/server/src", "packages/product/src"])
  ).filter((rel) => !isTestFile(rel));

  // 1. Frontend tool registration bijection with ASSISTANT_PAGE_TOOL_NAMES & ban on followUp: false.
  const contractsPath = "packages/product/src/assistant-contracts.ts";
  const contractsFile = Bun.file(resolve(rootDir, contractsPath));
  if (await contractsFile.exists()) {
    const contractsSource = await contractsFile.text();
    const { pageToolNames, toolConstToName } = extractContractToolNames(contractsSource);
    const webFiles = prodFiles.filter((rel) => rel.startsWith("apps/web/src/"));
    const registeredWebTools = new Map<string, string>();

    for (const rel of webFiles) {
      const source = await Bun.file(resolve(rootDir, rel)).text();
      const hookPattern = /\b(useFrontendTool|useHumanInTheLoop)\s*\(/g;
      for (const match of source.matchAll(hookPattern)) {
        const snippet = source.slice(match.index, match.index + 600);
        const nameMatch =
          /\bname:\s*(?:["']([^"']+)["']|([A-Z0-9_]+_TOOL)\.name)|\.\.\.([A-Z0-9_]+_TOOL)\b/.exec(
            snippet,
          );
        if (!nameMatch) continue;
        const toolConst = nameMatch[2] ?? nameMatch[3];
        const toolName = nameMatch[1] ?? (toolConst ? toolConstToName.get(toolConst) : undefined);
        if (!toolName) {
          violations.push({
            rule: "frontend-tool-contract-bijection",
            file: rel,
            message: `Unresolved frontend tool constant ${toolConst} in ${match[1]}.`,
          });
          continue;
        }
        registeredWebTools.set(toolName, rel);
        if (!pageToolNames.has(toolName)) {
          violations.push({
            rule: "frontend-tool-contract-bijection",
            file: rel,
            message: `Frontend tool "${toolName}" must be listed in ASSISTANT_PAGE_TOOL_NAMES so backend run history treats it as transient.`,
          });
        }
        if (/\bfollowUp:\s*false\b/.test(snippet)) {
          violations.push({
            rule: "frontend-tool-contract-bijection",
            file: rel,
            message: `Frontend tool "${toolName}" sets followUp: false; transient page tools must not silently imply durable agent memory.`,
          });
        }
      }
    }

    if (webFiles.length > 0) {
      for (const declared of pageToolNames) {
        if (!registeredWebTools.has(declared)) {
          violations.push({
            rule: "frontend-tool-contract-bijection",
            file: contractsPath,
            message: `ASSISTANT_PAGE_TOOL_NAMES declares "${declared}", but no useFrontendTool/useHumanInTheLoop in apps/web/src registers it.`,
          });
        }
      }
    }
  }

  // 2. Route boundary validation: any route calling useSearch() must define validateSearch.
  const routeFiles = prodFiles.filter(
    (rel) => rel.startsWith("apps/web/src/routes/") && rel.endsWith(".tsx"),
  );
  for (const rel of routeFiles) {
    const source = await Bun.file(resolve(rootDir, rel)).text();
    if (/\buseSearch\s*\(/.test(source) && !/\bvalidateSearch\s*:/.test(source)) {
      violations.push({
        rule: "route-search-boundary-validation",
        file: rel,
        message:
          "Route reads search params via useSearch() without defining validateSearch on createFileRoute.",
      });
    }
  }

  // 3. No synthetic timers/progress fabrication in Copilot run-stage modules.
  for (const rel of [
    "apps/web/src/lib/assistant-run-state.ts",
    "apps/web/src/components/copilot/lifecycle.ts",
  ]) {
    const file = Bun.file(resolve(rootDir, rel));
    if (!(await file.exists())) continue;
    const source = await file.text();
    if (/\b(?:setInterval|setTimeout)\s*\(/.test(source)) {
      violations.push({
        rule: "no-synthetic-run-progress",
        file: rel,
        message:
          "Run-stage state must reduce strictly from real AG-UI events, never synthetic timers.",
      });
    }
  }

  // 4. Production provisioning must never inherit production secrets or AI credentials from local apps/server/.env.
  const dokployProvisionPath = "scripts/dokploy-provision.ts";
  const dokployFile = Bun.file(resolve(rootDir, dokployProvisionPath));
  if (await dokployFile.exists()) {
    const src = await dokployFile.text();
    if (!src.includes("resolveProductionProvisionEnv(")) {
      violations.push({
        rule: "no-local-secret-leak-in-provision",
        file: dokployProvisionPath,
        message:
          "dokploy-provision.ts must isolate production secrets and AI config via resolveProductionProvisionEnv().",
      });
    }
    const localLeak =
      /(?:localEnv|deployEnv)\.(BETTER_AUTH_SECRET|METRICS_TOKEN|COPILOT_MODEL_PROVIDER|COPILOT_MODEL|DEEPSEEK_API_KEY|OPENROUTER_API_KEY|LLM_API_KEY|LLM_BASE_URL|LLM_MODEL)\b/.exec(
        src,
      );
    if (localLeak) {
      violations.push({
        rule: "no-local-secret-leak-in-provision",
        file: dokployProvisionPath,
        message: `dokploy-provision.ts must not inherit production setting "${localLeak[1]}" from local apps/server/.env.`,
      });
    }
  }

  return violations;
}

if (import.meta.main) {
  const workspaceRoot = resolve(import.meta.dir, "..");
  const violations = await checkEngineeringInvariants(workspaceRoot);
  if (violations.length > 0) {
    console.error(
      "Engineering invariant violations:\n" +
        violations.map((v) => `- [${v.rule}] ${v.file}: ${v.message}`).join("\n"),
    );
    process.exit(1);
  }
  console.log("Engineering invariants are clean.");
}
