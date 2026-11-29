import { createSkill, validateSkillContent } from "@mastra/core/skills";

/** Register a bundled SKILL.md with Mastra, retaining its on-demand loading behavior. */
export function bundledSkill(directoryName: string, content: string) {
  const { valid, metadata, instructions, errors } = validateSkillContent({ directoryName, content });
  if (
    !valid ||
    typeof metadata?.name !== "string" ||
    typeof metadata.description !== "string" ||
    !instructions
  ) {
    throw new Error(`Invalid ${directoryName}/SKILL.md: ${errors.join(", ") || "missing skill content"}`);
  }
  return createSkill({
    ...metadata,
    name: metadata.name,
    description: metadata.description,
    instructions,
  });
}
