import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { renderOpenApiYaml } from "./openapi/document";

const outputPath = resolve(import.meta.dir, "../../../openapi/openapi.yaml");
const checkOnly = process.argv.includes("--check");
const generated = renderOpenApiYaml();

if (checkOnly) {
  let existing = "";
  try {
    existing = await readFile(outputPath, "utf8");
  } catch {
    console.error(`Missing ${outputPath}. Run \`bun run openapi:export\`.`);
    process.exit(1);
  }
  if (existing !== generated) {
    console.error("openapi/openapi.yaml is out of date. Run `bun run openapi:export`.");
    process.exit(1);
  }
  console.log("openapi/openapi.yaml is up to date.");
  process.exit(0);
}

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, generated, "utf8");
console.log(`Wrote ${outputPath}`);
