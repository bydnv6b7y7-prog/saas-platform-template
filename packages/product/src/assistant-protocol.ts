import { parse, postprocess, preprocess } from "micromark";
import { gfm } from "micromark-extension-gfm";
import { math } from "micromark-extension-math";

// Native providers put calls in a structured channel. Bare DSML/XML tool delimiters in
// assistant text indicate a failed model step. Never interpret the text as a tool call.
const envelopes = [
  ...["<", "</"].flatMap((start) => ["|", "||"].map((bars) => start + bars + "dsml|")),
  ...["tool_call", "tool_calls", "function_call", "function_calls"].flatMap((tag) => [
    `<${tag}>`,
    `<${tag} `,
    `</${tag}>`,
  ]),
  // The protocol's reserved namespace covers call, calls, and section delimiters.
  ...["▁", "_"].flatMap((separator) =>
    ["call", "calls"].map((tag) => `<|tool${separator}${tag}${separator}`),
  ),
];

// A prefix such as '<' is ordinary prose. A completed reserved name is identifiable
// even when the provider terminates it with whitespace or EOF halfway through the tag.
const reservedName = /dsml|tool[▁_]call|function_call/;

type Marker = { start: number; end: number; complete: boolean };

// A possible trailing prefix (as little as '<') must wait for the next transport delta.
function nextMarker(text: string, from: number, final: boolean): Marker | undefined {
  for (let start = text.indexOf("<", from); start !== -1; start = text.indexOf("<", start + 1)) {
    let prefix = "<";
    let end = start + 1;
    while (end < text.length) {
      const char = text[end]!;
      const next = prefix + (char === "｜" ? "|" : char.toLowerCase());
      if (!envelopes.some((marker) => marker.startsWith(next))) {
        if (/\s/u.test(char) && reservedName.test(prefix)) return { start, end, complete: true };
        break;
      }
      prefix = next;
      end++;
      if (envelopes.includes(prefix)) return { start, end, complete: true };
    }
    if (end === text.length) {
      if (!final) return { start, end, complete: false };
      if (reservedName.test(prefix)) return { start, end, complete: true };
    }
  }
}

const fenceNames = ["tool_call", "tool_calls", "function_call", "function_calls"];

// Hold only an undecided fence opener. Its delimiter and padding can be arbitrarily long;
// offsets let us process each incoming character once without repeatedly copying the line.
class PossibleToolFence {
  private start = -1;
  private count = 0;
  private delimiter = "";
  private name: string | undefined;

  scan(source: string, from: number, end = source.length, final = false, offset = 0): Marker | undefined {
    for (let pos = from; pos < end; pos++) {
      const char = source[pos]!;
      if (this.start >= 0) {
        if (this.name === undefined && char === this.delimiter) {
          this.count++;
          continue;
        }
        if (this.count >= 3) {
          this.name ??= "";
          if (!this.name && (char === " " || char === "\t")) continue;
          if (fenceNames.includes(this.name) && /[^a-z_0-9]/iu.test(char)) {
            return { start: this.start, end: pos + offset, complete: true };
          }
          const next = this.name + char.toLowerCase();
          if (fenceNames.some((name) => name.startsWith(next))) {
            this.name = next;
            continue;
          }
        }
        this.start = -1;
      }
      if (char === "`" || char === "~") {
        this.start = pos + offset;
        this.delimiter = char;
        this.count = 1;
        this.name = undefined;
      }
    }
    if (this.start >= 0) {
      return {
        start: this.start,
        end: end + offset,
        complete: final && fenceNames.includes(this.name ?? ""),
      };
    }
  }
}

type MarkdownSpan = { start: number; end: number; column: number; topLevel: boolean };
type MarkdownFence = MarkdownSpan & {
  marker: string;
  info: string;
  protocolTag?: string;
  infoStart: number;
  bodyStart: number;
  bodyEnd: number;
  closed: boolean;
};

type CompactFence = {
  tag: string;
  start: number;
  lineStart: number;
  end: number;
  bodyStart: number;
  bodyEnd: number;
};

function compactFence(source: string, span: MarkdownSpan): CompactFence | undefined {
  if (!span.topLevel || span.column > 4 || !source.startsWith("```", span.start)) return;
  const lineStart = span.start - span.column + 1;
  const endOfLine = /[ \t]*(?:[\r\n]|$)/uy;
  endOfLine.lastIndex = span.end;
  if (!/^ {0,3}$/u.test(source.slice(lineStart, span.start)) || !endOfLine.test(source)) return;
  const compact = /^(`{3}[ \t]*(tool_calls?|function_calls?|json)\b)[^\r\n]*`{3}$/iu.exec(
    source.slice(span.start, span.end),
  );
  if (compact) {
    return {
      tag: compact[2]!.toLowerCase(),
      start: span.start,
      lineStart,
      end: span.end,
      bodyStart: span.start + compact[1]!.length,
      bodyEnd: span.end - 3,
    };
  }
}

function readAssistantMarkdown(source: string) {
  const parser = parse({ extensions: [gfm(), math({ singleDollarTextMath: false })] });
  const events = postprocess(parser.document().write(preprocess()(source, undefined, true)));
  const spans: MarkdownSpan[] = [];
  const compactFences: CompactFence[] = [];
  const fences: MarkdownFence[] = [];
  const parents: string[] = [];
  let fence: MarkdownFence | undefined;
  for (const [event, token] of events) {
    const start = token.start.offset;
    const end = token.end.offset;
    if (event === "exit") parents.pop();
    if (token.type === "codeFenced" && event === "enter") {
      fence = {
        start,
        end,
        column: token.start.column,
        topLevel: parents.length === 0,
        marker: "",
        info: "",
        infoStart: end,
        bodyStart: -1,
        bodyEnd: end,
        closed: false,
      };
    } else if (event === "exit") {
      if (token.type === "codeText") {
        const topLevel =
          parents.length === 2 && parents[0] === "content" && parents[1] === "paragraph";
        const span = { start, end, column: token.start.column, topLevel };
        spans.push(span);
        const compact = compactFence(source, span);
        if (compact) compactFences.push(compact);
      } else if (fence) {
        if (token.type === "codeFencedFenceSequence" && fence.bodyStart < 0) {
          fence.marker = source.slice(start, end);
        } else if (token.type === "codeFencedFenceInfo") {
          fence.info = source.slice(start, end);
          fence.protocolTag = /^(tool_calls?|function_calls?|json)\b/iu
            .exec(fence.info)?.[0]
            ?.toLowerCase();
          fence.infoStart = start;
        } else if (token.type === "codeFencedFence") {
          if (fence.bodyStart < 0) fence.bodyStart = end;
          else {
            fence.bodyEnd = start;
            fence.closed = true;
          }
        } else if (token.type === "codeFenced") {
          fences.push(fence);
          fence = undefined;
        }
      }
    }
    if (event === "enter") parents.push(token.type);
  }
  return { fences, spans, compactFences };
}

function markdownProtocolContext(source: string) {
  const { fences, spans, compactFences } = readAssistantMarkdown(source);
  const ranges: { start: number; end: number }[] = [...spans];
  let firstReserved = source.length;
  for (const compact of compactFences) {
    if (fenceNames.includes(compact.tag)) firstReserved = Math.min(firstReserved, compact.start);
  }
  for (const fence of fences) {
    if ((fence.topLevel || !fence.closed) && fenceNames.includes(fence.protocolTag ?? "")) {
      firstReserved = Math.min(firstReserved, fence.start);
    }
    if (fence.closed) ranges.push({ start: fence.bodyStart, end: fence.bodyEnd });
    else {
      const inner = new PossibleToolFence().scan(source, fence.bodyStart, fence.bodyEnd, true);
      if (inner?.complete) firstReserved = Math.min(firstReserved, inner.start);
    }
  }
  // A provider sometimes joins its preamble and the reserved opener on one
  // line. CommonMark then parses the opener as prose. Allow real code examples
  // while rejecting any such opener left in a visible prose gap.
  const code = [...spans, ...fences.filter((fence) => fence.closed)].sort((a, b) => a.start - b.start);
  let from = 0;
  for (const range of [...code, { start: source.length, end: source.length }]) {
    const end = Math.min(firstReserved, range.start);
    if (from < end) {
      const marker = new PossibleToolFence().scan(source, from, end, true);
      if (marker?.complete) {
        firstReserved = marker.start;
        break;
      }
    }
    from = Math.max(from, range.end);
    if (from >= firstReserved) break;
  }
  ranges.sort((a, b) => a.start - b.start);
  return { ranges, firstReserved };
}

export class AssistantProtocolText {
  invalid = false;
  private source = "";
  private emitted = 0;
  private tagTail = "";
  private fence = new PossibleToolFence();
  private held = false;
  private possibleCode = false;

  push(delta: string): string {
    if (this.invalid) return "";
    // Recording the original source retains container offsets. Scan only new text and
    // the bounded delimiter prefix, so ordinary token streaming does not reparse history.
    const from = this.source.length;
    this.source += delta;
    if (this.held) return "";
    const text = this.tagTail + delta;
    const offset = from - this.tagTail.length;
    const marker = nextMarker(text, 0, false);
    const fence = this.fence.scan(delta, 0, delta.length, false, from);
    const safeEnd = Math.min(
      marker ? marker.start + offset : this.source.length,
      fence?.start ?? this.source.length,
    );
    // Avoid flattening the entire source rope on every ordinary token.
    const safe =
      this.emitted >= from
        ? delta.slice(this.emitted - from, safeEnd - from)
        : this.source.slice(this.emitted, safeEnd);
    this.emitted = safeEnd;
    this.tagTail = marker && !marker.complete ? text.slice(marker.start) : "";
    this.held = marker?.complete === true || fence?.complete === true;
    this.possibleCode ||= /[`~]/u.test(safe) || fence !== undefined;
    if (marker?.complete && !this.possibleCode) this.invalid = true;
    return safe;
  }

  finish(): string {
    if (this.invalid) return "";
    const source = this.source;
    let marker = nextMarker(source, this.emitted, true);
    const finalFence = this.fence.scan(source, source.length, source.length, true);
    const context =
      this.possibleCode && (marker || this.held || finalFence?.complete)
        ? markdownProtocolContext(source)
        : undefined;
    let visibleEnd = context?.firstReserved ?? source.length;
    if (marker) {
      // Most turns never enter the parser. All markers in a potential example share
      // one final parse, when inline and container closing boundaries are known.
      const ranges = context?.ranges ?? [];
      let index = 0;
      while (marker && marker.start < visibleEnd) {
        while (ranges[index] && ranges[index]!.end <= marker.start) index++;
        const range = ranges[index];
        if (!range || range.start > marker.start || range.end < marker.end) {
          visibleEnd = marker.start;
          this.invalid = true;
          break;
        }
        marker = nextMarker(source, marker.end, true);
      }
    }
    if (visibleEnd < source.length) this.invalid = true;
    const visible = source.slice(this.emitted, visibleEnd);
    this.source = "";
    this.tagTail = "";
    this.fence = new PossibleToolFence();
    this.emitted = 0;
    this.held = false;
    this.possibleCode = false;
    return visible;
  }
}

export function hasAssistantToolMarkup(text: string): boolean {
  if (!text.includes("<") && !/[`~]{3}/u.test(text)) return false;
  const guard = new AssistantProtocolText();
  guard.push(text);
  guard.finish();
  return guard.invalid;
}

/** These provider parts never insert a separator in the visible assistant paragraph. */
export function isAssistantSideband(type: string): boolean {
  return (
    type === "reasoning" ||
    type.startsWith("reasoning-") ||
    type === "response-metadata" ||
    type === "stream-start" ||
    type === "source" ||
    type === "raw"
  );
}

/** AG-UI messages use strings. Older persisted assistant turns can contain AI SDK text parts. */
export function assistantContentHasToolMarkup(content: unknown): boolean {
  if (typeof content === "string") return hasAssistantToolMarkup(content);
  if (!Array.isArray(content)) return false;
  let text = "";
  for (const part of content) {
    if (typeof part?.type === "string" && isAssistantSideband(part.type)) continue;
    if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
      text += part.text;
    } else {
      if (hasAssistantToolMarkup(text)) return true;
      text = "";
    }
  }
  return hasAssistantToolMarkup(text);
}
