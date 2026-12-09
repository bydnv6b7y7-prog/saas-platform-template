import type { UserStoragePurpose } from "@northwind/api/user-objects";
import { z } from "zod";

import { NOTE_LIMITS } from "./notes";

export {
  AssistantProtocolText,
  assistantContentHasToolMarkup,
  hasAssistantToolMarkup,
  isAssistantSideband,
} from "./assistant-protocol";

/** Display-only status projected from the terminal AG-UI event on live and replay streams. */
export function assistantFinishedOutcome(
  event: { outcome?: { type: string }; metadata?: Record<string, unknown> } | undefined,
  outcome: string,
): string {
  if (event?.outcome) return event.outcome.type;
  return event?.metadata?.assistantRunOutcome === "cancelled" ? "cancelled" : outcome;
}

export const ASSISTANT_OUTPUT_LIMIT_ACTIVITY = "assistant-output-limit";

export const assistantContextErrors = {
  ASSISTANT_TOOL_PROTOCOL: {
    message:
      "The assistant could not complete this step. Check any tool results already shown, then retry the unfinished request.",
  },
  ASSISTANT_CONTENT_FILTER: {
    message: "The model provider stopped this response with its content filter.",
  },
  ASSISTANT_CONTEXT_LIMIT: {
    message:
      "This request exceeds the model’s input window. Shorten the current request or start a new conversation.",
  },
  ASSISTANT_MEMORY_UNAVAILABLE: {
    message:
      "The assistant could not prepare the conversation history for this request. Please try again.",
  },
  ASSISTANT_MEMORY_CONTEXT_LIMIT: {
    message:
      "The history model needs a larger input window. Ask the administrator to configure the memory model.",
  },
} as const;

export type AssistantContextErrorCode = keyof typeof assistantContextErrors;

/** The product's primary assistant; the platform copilot runtime, thread API and web sidecar all address it. */
export const ASSISTANT_AGENT_ID = "assistant";

export const ASSISTANT_ATTACHMENT_PATH_PREFIX = "/api/assistant/attachments";

/**
 * Signed-in users upload chat attachments directly to object storage (never inline base64).
 * Quotas scale with Free vs Pro plan and objects are reference-counted per conversation run.
 */
export const assistantAttachments = {
  name: "assistant-attachment",
  types: {
    "image/png": { extension: "png", magic: [0x89, 0x50, 0x4e, 0x47] },
    "image/jpeg": { extension: "jpg", magic: [0xff, 0xd8, 0xff] },
    "image/webp": { extension: "webp", magic: [0x52, 0x49, 0x46, 0x46] },
    "application/pdf": { extension: "pdf", magic: [0x25, 0x50, 0x44, 0x46] },
  },
  maxBytes: 8 * 1024 * 1024,
  uploadSeconds: 600,
  viewSeconds: 600,
  quota: {
    free: { objects: 20, bytes: 100 * 1024 * 1024 },
    pro: { objects: 300, bytes: 2 * 1024 * 1024 * 1024 },
  },
} satisfies UserStoragePurpose;

const ATTACHMENT_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Extracts an owned assistant attachment UUID from either a relative `/api/assistant/attachments/<uuid>`
 * path or an absolute URL whose origin is explicitly in `allowedOrigins`. Never accepts arbitrary origins.
 */
export function extractAssistantAttachmentId(
  value: string,
  allowedOrigins: readonly string[] = [],
): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  let pathname: string;
  if (trimmed.startsWith("/")) {
    try {
      const parsed = new URL(trimmed, "https://assistant-attachment.local");
      if (parsed.origin !== "https://assistant-attachment.local") return null;
      pathname = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      if (!allowedOrigins.includes(parsed.origin)) return null;
      pathname = parsed.pathname;
    } catch {
      return null;
    }
  }

  const prefix = `${ASSISTANT_ATTACHMENT_PATH_PREFIX}/`;
  if (!pathname.startsWith(prefix)) return null;
  const candidate = pathname.slice(prefix.length);
  if (!candidate || candidate.includes("/")) return null;
  return ATTACHMENT_UUID_RE.test(candidate) ? candidate.toLowerCase() : null;
}

/** Frontend-executed tools: their results are transient page state, never persisted as run history. */
export const ASSISTANT_PAGE_TOOL_NAMES = ["createNote"] as const satisfies readonly string[];

/** Page state the web sidecar shares with the assistant on every run. */
export const assistantPageContextSchema = z.object({
  kind: z.literal("page"),
  path: z.string().max(300),
});
export type AssistantPageContext = z.infer<typeof assistantPageContextSchema>;

// Example tools (My notes). The server tool and the web renderer both use these schemas,
// so a change to one side that the other cannot read fails assistant-contracts.test.ts.

/** Server tool, read-only: the signed-in user's latest notes. */
export const LIST_NOTES_TOOL = {
  name: "listNotes",
  description: "List the signed-in user's most recent notes (title, a short excerpt, whether a file is attached). Read-only.",
} as const;
export const listNotesInputSchema = z.object({ limit: z.number().int().min(1).max(20).default(5) });
export const listNotesResultSchema = z.object({
  notes: z.array(z.object({
    id: z.uuid(),
    title: z.string(),
    excerpt: z.string().max(160),
    createdAt: z.iso.datetime(),
    hasAttachment: z.boolean(),
  })),
});
export type ListNotesResult = z.infer<typeof listNotesResultSchema>;

/** Shapes stored notes into the tool result; excerpts keep note bodies out of the model's context. */
export function toListNotesResult(rows: { id: string; title: string; body: string; createdAt: Date; attachment: unknown }[]): ListNotesResult {
  return listNotesResultSchema.parse({
    notes: rows.map((row) => ({
      id: row.id,
      title: row.title,
      excerpt: row.body.replace(/\s+/g, " ").trim().slice(0, 160),
      createdAt: row.createdAt.toISOString(),
      hasAttachment: row.attachment !== null,
    })),
  });
}

/** Frontend tool: drafts a note the user must confirm in the chat before it is saved. */
export const CREATE_NOTE_TOOL = {
  name: "createNote",
  description: "Propose a new note for the user. The user sees the draft and decides whether to save it; nothing is saved without their confirmation.",
} as const;
export const createNoteInputSchema = z.object({
  title: z.string().trim().min(1).max(NOTE_LIMITS.title),
  body: z.string().trim().max(NOTE_LIMITS.body),
});
export const createNoteResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), id: z.uuid() }),
  z.object({ ok: z.literal(false), code: z.enum(["declined", "failed"]) }),
]);
export type CreateNoteResult = z.infer<typeof createNoteResultSchema>;
