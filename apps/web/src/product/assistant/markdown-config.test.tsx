import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import {
  assistantMarkdownComponents,
  completedAssistantMarkdown,
  resolveAssistantMarkdownRenderer,
  streamingAssistantMarkdown,
} from "./markdown-config";

describe("assistant markdown renderer config", () => {
  it("returns module-level stable presets for streaming vs completed messages", () => {
    expect(resolveAssistantMarkdownRenderer(undefined, true)).toBe(streamingAssistantMarkdown);
    expect(resolveAssistantMarkdownRenderer(undefined, false)).toBe(completedAssistantMarkdown);
    expect(streamingAssistantMarkdown.mode).toBe("streaming");
    expect(completedAssistantMarkdown.mode).toBe("static");
    expect(completedAssistantMarkdown.parseIncompleteMarkdown).toBe(false);
  });

  it("renders streamdown:incomplete-link as a disabled non-navigating link", () => {
    const Link = assistantMarkdownComponents.a!;
    const incompleteHtml = renderToStaticMarkup(
      <Link href="streamdown:incomplete-link">Pending source</Link>,
    );
    expect(incompleteHtml).toContain('aria-disabled="true"');
    expect(incompleteHtml).toContain('data-incomplete="true"');
    expect(incompleteHtml).not.toContain("href=");

    const completeHtml = renderToStaticMarkup(
      <Link href="https://example.com">Example</Link>,
    );
    expect(completeHtml).toContain('href="https://example.com"');
    expect(completeHtml).toContain('rel="noopener noreferrer"');
  });

  it("wraps markdown tables in an overflow-x-auto scroll container", () => {
    const Table = assistantMarkdownComponents.table!;
    const html = renderToStaticMarkup(
      <Table>
        <tbody>
          <tr>
            <td>Cell</td>
          </tr>
        </tbody>
      </Table>,
    );
    expect(html).toContain("assistant-md-table-wrap");
    expect(html).toContain("overflow-x-auto");
  });
});
