import { expect, test } from "bun:test";

import { bundledSkill } from "./bundled-skill";

const header = "---\nname: example\ndescription: Use when reviewing a draft.\n---\n";

test("rejects a skill whose name differs from its directory", () => {
  expect(() => bundledSkill("other", header + "Check the draft.")).toThrow("Invalid other/SKILL.md");
});

test("rejects a skill with metadata but no instructions", () => {
  expect(() => bundledSkill("example", header)).toThrow("Invalid example/SKILL.md");
});
