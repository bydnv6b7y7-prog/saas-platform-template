import type { CopilotChatAssistantMessage } from "@copilotkit/react-core/v2";
import { isValidElement, type ComponentProps } from "react";

type AssistantMessageProps = ComponentProps<typeof CopilotChatAssistantMessage>;
export type AssistantMarkdownRendererSlot = AssistantMessageProps["markdownRenderer"];
type AssistantMarkdownRendererConfig = Partial<
  ComponentProps<typeof CopilotChatAssistantMessage.MarkdownRenderer>
>;
type AssistantMarkdownComponents = NonNullable<AssistantMarkdownRendererConfig["components"]>;

const INCOMPLETE_LINK_HREF = "streamdown:incomplete-link";

function cx(base: string, extra?: string): string {
  return extra ? `${base} ${extra}` : base;
}

/**
 * Compact Streamdown component overrides for assistant replies.
 *
 * Intentionally preserves Streamdown's built-in `code`, `pre`, `img`, `p`, and
 * `section` renderers so syntax highlighting, code copy actions, image-in-paragraph
 * unwrapping, and footnote filtering remain intact.
 *
 * Every override destructures `node` so HAST AST objects never leak to the DOM.
 */
export const assistantMarkdownComponents: AssistantMarkdownComponents = {
  h1: ({ node: _node, className, children, ...props }) => (
    <h1
      className={cx(
        "mt-4 mb-1.5 text-[16px] font-semibold leading-[1.35] tracking-[-0.015em] text-foreground first:mt-0",
        className,
      )}
      {...props}
    >
      {children}
    </h1>
  ),
  h2: ({ node: _node, className, children, ...props }) => (
    <h2
      className={cx(
        "mt-4 mb-1.5 border-b border-border/60 pb-1 text-[15px] font-semibold leading-[1.38] tracking-[-0.012em] text-foreground first:mt-0",
        className,
      )}
      {...props}
    >
      {children}
    </h2>
  ),
  h3: ({ node: _node, className, children, ...props }) => (
    <h3
      className={cx(
        "mt-3.5 mb-1 text-[14px] font-semibold leading-[1.4] tracking-[-0.008em] text-foreground first:mt-0",
        className,
      )}
      {...props}
    >
      {children}
    </h3>
  ),
  h4: ({ node: _node, className, children, ...props }) => (
    <h4
      className={cx(
        "mt-3 mb-1 text-[13.5px] font-semibold leading-[1.42] text-foreground first:mt-0",
        className,
      )}
      {...props}
    >
      {children}
    </h4>
  ),
  h5: ({ node: _node, className, children, ...props }) => (
    <h5
      className={cx(
        "mt-2.5 mb-1 text-[13px] font-semibold leading-[1.45] text-foreground/90 first:mt-0",
        className,
      )}
      {...props}
    >
      {children}
    </h5>
  ),
  h6: ({ node: _node, className, children, ...props }) => (
    <h6
      className={cx(
        "mt-2.5 mb-1 text-[12.5px] font-semibold leading-[1.45] text-muted-foreground first:mt-0",
        className,
      )}
      {...props}
    >
      {children}
    </h6>
  ),
  ul: ({ node: _node, className, children, ...props }) => (
    <ul
      className={cx(
        "my-2 list-disc list-outside space-y-1 pl-5 whitespace-normal marker:text-muted-foreground/75",
        className,
      )}
      {...props}
    >
      {children}
    </ul>
  ),
  ol: ({ node: _node, className, children, ...props }) => (
    <ol
      className={cx(
        "my-2 list-decimal list-outside space-y-1 pl-5 whitespace-normal marker:tabular-nums marker:text-muted-foreground/80",
        className,
      )}
      {...props}
    >
      {children}
    </ol>
  ),
  li: ({ node: _node, className, children, ...props }) => (
    <li
      className={cx(
        "leading-[1.65] [&>ol]:my-1 [&>p]:my-1 [&>p:first-child]:mt-0 [&>p:last-child]:mb-0 [&>ul]:my-1",
        className,
      )}
      {...props}
    >
      {children}
    </li>
  ),
  blockquote: ({ node: _node, className, children, ...props }) => (
    <blockquote
      className={cx(
        "my-2.5 rounded-r-lg border-l-2 border-brand/50 bg-muted/40 py-1.5 pr-3 pl-3 text-[13px] leading-[1.62] not-italic text-muted-foreground [&>p]:my-1 [&>p:first-child]:mt-0 [&>p:last-child]:mb-0",
        className,
      )}
      {...props}
    >
      {children}
    </blockquote>
  ),
  a: ({ node: _node, className, href, children, ...props }) => {
    const incomplete = href === INCOMPLETE_LINK_HREF;
    if (incomplete || !href) {
      return (
        <a
          {...props}
          aria-disabled="true"
          data-incomplete={incomplete ? "true" : undefined}
          className={cx(
            "font-medium text-muted-foreground underline decoration-dotted underline-offset-[3px]",
            className,
          )}
        >
          {children}
        </a>
      );
    }
    return (
      <a
        {...props}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className={cx(
          "break-words font-medium text-brand underline decoration-brand/35 underline-offset-[3px] transition-colors hover:decoration-brand",
          className,
        )}
      >
        {children}
      </a>
    );
  },
  strong: ({ node: _node, className, children, ...props }) => (
    <strong className={cx("font-semibold text-foreground", className)} {...props}>
      {children}
    </strong>
  ),
  hr: ({ node: _node, className, ...props }) => (
    <hr className={cx("my-3.5 border-0 border-t border-border/70", className)} {...props} />
  ),
  table: ({ node: _node, className, children, ...props }) => (
    <div className="assistant-md-table-wrap my-2.5 w-full overflow-x-auto rounded-xl border border-border/80 bg-card/85 shadow-[0_1px_2px_color-mix(in_oklch,var(--foreground)_4%,transparent)]">
      <table
        className={cx(
          "w-full border-collapse text-left text-[12.5px] leading-[1.45] tabular-nums",
          className,
        )}
        {...props}
      >
        {children}
      </table>
    </div>
  ),
  thead: ({ node: _node, className, children, ...props }) => (
    <thead className={cx("border-b border-border/80 bg-muted/55", className)} {...props}>
      {children}
    </thead>
  ),
  tbody: ({ node: _node, className, children, ...props }) => (
    <tbody className={cx("divide-y divide-border/55 bg-transparent", className)} {...props}>
      {children}
    </tbody>
  ),
  tr: ({ node: _node, className, children, ...props }) => (
    <tr className={cx("transition-colors hover:bg-muted/35", className)} {...props}>
      {children}
    </tr>
  ),
  th: ({ node: _node, className, children, ...props }) => (
    <th
      className={cx(
        "whitespace-nowrap px-2.5 py-2 text-[11.5px] font-semibold tracking-[0.01em] text-muted-foreground first:pl-3 last:pr-3",
        className,
      )}
      {...props}
    >
      {children}
    </th>
  ),
  td: ({ node: _node, className, children, ...props }) => (
    <td
      className={cx(
        "px-2.5 py-1.5 align-top text-foreground/95 tabular-nums first:pl-3 last:pr-3",
        className,
      )}
      {...props}
    >
      {children}
    </td>
  ),
};

const assistantMarkdownBase = {
  // `not-prose` disables CopilotKit's `.cpk:prose` blog-scale typography rules cleanly.
  className:
    "not-prose assistant-markdown space-y-2.5 text-[13.5px] leading-[1.68] text-foreground/95",
  components: assistantMarkdownComponents,
  controls: { table: false, code: true },
  shikiTheme: ["github-light", "github-dark"],
} satisfies AssistantMarkdownRendererConfig;

/** Module-level stable presets so Streamdown & Block React.memo stay cache-warm while streaming. */
export const streamingAssistantMarkdown: AssistantMarkdownRendererConfig = {
  ...assistantMarkdownBase,
  mode: "streaming",
  isAnimating: true,
};

export const completedAssistantMarkdown: AssistantMarkdownRendererConfig = {
  ...assistantMarkdownBase,
  mode: "static",
  parseIncompleteMarkdown: false,
  isAnimating: false,
};

export function resolveAssistantMarkdownRenderer(
  override: AssistantMarkdownRendererSlot,
  streaming: boolean,
): AssistantMarkdownRendererSlot {
  const preset = streaming ? streamingAssistantMarkdown : completedAssistantMarkdown;
  if (override === undefined) return preset;
  if (typeof override !== "object" || override === null || isValidElement(override)) {
    return override;
  }
  const partial = override as AssistantMarkdownRendererConfig;
  return {
    ...preset,
    ...partial,
    className: partial.className ? cx(preset.className ?? "", partial.className) : preset.className,
    components: partial.components
      ? { ...assistantMarkdownComponents, ...partial.components }
      : assistantMarkdownComponents,
  };
}
