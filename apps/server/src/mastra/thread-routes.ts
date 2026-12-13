import { auth } from "@northwind/auth";
import { normalizeAssistantThreadTitle } from "@northwind/api/assistant";
import { pool } from "@northwind/db";
import { ASSISTANT_AGENT_ID } from "@northwind/product/assistant-contracts";
import type { RequestContext } from "@mastra/core/request-context";

import { captureRequestError } from "../logging";
import {
  ApiErrorEnvelopeSchema,
  COOKIE_AUTH_SECURITY,
  OpenAPIHono,
  apiErrorBody,
  createRoute,
  queryIntegerParam,
  z,
} from "../openapi/common";
import { agUiAgentRunner } from "./agent-runner";
import { mastra } from "./index";
import { renameOwnedThread } from "./rename-owned-thread";
import {
  createUserRequestContext,
  type AssistantRequestContext,
} from "./request-context";
import { scopedAssistantThreadId } from "./user-scoped-runner";

type AssistantSession = {
  user: {
    id: string;
  };
};

export type AssistantThreadRecord = {
  id: string;
  title?: string | null;
  resourceId: string;
  createdAt: string | Date;
  updatedAt: string | Date;
  metadata?: unknown;
};

type AssistantThreadPage = {
  threads: AssistantThreadRecord[];
  total: number;
  page: number;
  perPage: number;
  hasMore: boolean;
};

type AssistantThreadEnv = {
  Variables: {
    assistantUserId: string;
  };
};

export type AssistantThreadMemory = {
  listThreads: (input: {
    filter: { resourceId: string };
    orderBy: { field: "updatedAt"; direction: "DESC" };
    page: number;
    perPage: number;
  }) => Promise<AssistantThreadPage>;
  getThreadById: (input: {
    threadId: string;
    resourceId?: string;
  }) => Promise<AssistantThreadRecord | null>;
  deleteThread: (threadId: string) => Promise<void>;
};

export type AssistantThreadRouteDeps = {
  getSession: (headers: Headers) => Promise<AssistantSession | null>;
  getMemory: (
    requestContext: AssistantRequestContext,
  ) => Promise<AssistantThreadMemory | null>;
  renameOwnedThread: (input: {
    id: string;
    userId: string;
    title: string;
  }) => Promise<AssistantThreadRecord | null>;
  deleteReplayHistory: (
    userId: string,
    threadId: string,
    remove: () => Promise<void>,
  ) => Promise<{ active: boolean; deletedRunCount: number }>;
};

const threadOwnerChanged = Symbol("thread owner changed during deletion");

const AssistantThreadSchema = z
  .object({
    id: z.string(),
    title: z.string().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi("AssistantThread");

const AssistantThreadPageSchema = z
  .object({
    threads: z.array(AssistantThreadSchema),
    total: z.number().int().nonnegative(),
    page: z.number().int().nonnegative(),
    perPage: z.number().int().min(1),
    hasMore: z.boolean(),
  })
  .openapi("AssistantThreadPage");

const threadsQuerySchema = z.object({
  page: queryIntegerParam({ min: 0, defaultValue: 0 }),
  perPage: queryIntegerParam({ min: 1, max: 50, defaultValue: 20 }),
});

const threadIdParamSchema = z.object({
  threadId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .openapi({ param: { name: "threadId", in: "path" } }),
});

const RenameAssistantThreadRequestSchema = z
  .object({
    title: z
      .string()
      .max(512)
      .transform(normalizeAssistantThreadTitle)
      .pipe(z.string().min(1).max(64))
      .openapi({ type: "string", minLength: 1, maxLength: 64 }),
  })
  .openapi("RenameAssistantThreadRequest");

function isoDate(value: string | Date): string {
  return new Date(value).toISOString();
}

function sanitizeAssistantThread(thread: AssistantThreadRecord) {
  return {
    id: thread.id,
    title: thread.title?.trim() || null,
    createdAt: isoDate(thread.createdAt),
    updatedAt: isoDate(thread.updatedAt),
  };
}

const defaultDeps: AssistantThreadRouteDeps = {
  getSession: (headers) => auth.api.getSession({ headers }),
  getMemory: async (requestContext) => {
    const memory = await mastra
      .getAgent(ASSISTANT_AGENT_ID)
      .getMemory({ requestContext: requestContext as RequestContext });
    return memory as unknown as AssistantThreadMemory | null;
  },
  renameOwnedThread: (input) => renameOwnedThread(pool, input),
  deleteReplayHistory: (userId, threadId, remove) =>
    agUiAgentRunner.deleteThreadHistory(
      scopedAssistantThreadId(userId, threadId),
      { threadId, userId, remove },
    ),
};

const listThreadsRoute = createRoute({
  method: "get",
  path: "/api/assistant/threads",
  operationId: "listAssistantThreads",
  tags: ["Assistant"],
  summary: "List signed-in user's assistant conversation threads (newest updated first)",
  security: COOKIE_AUTH_SECURITY,
  request: {
    query: threadsQuerySchema,
  },
  responses: {
    200: {
      description: "Paginated assistant threads.",
      content: { "application/json": { schema: AssistantThreadPageSchema } },
    },
    400: {
      description: "Invalid pagination parameters.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: "Authentication required.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    500: {
      description: "Thread list failed.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    503: {
      description: "Auth or assistant memory unavailable.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const renameThreadRoute = createRoute({
  method: "patch",
  path: "/api/assistant/threads/{threadId}",
  operationId: "renameAssistantThread",
  tags: ["Assistant"],
  summary: "Rename an owned assistant conversation thread",
  security: COOKIE_AUTH_SECURITY,
  request: {
    params: threadIdParamSchema,
    body: {
      required: true,
      content: { "application/json": { schema: RenameAssistantThreadRequestSchema } },
    },
  },
  responses: {
    200: {
      description: "Updated thread metadata.",
      content: { "application/json": { schema: AssistantThreadSchema } },
    },
    400: {
      description: "Invalid thread ID or title.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: "Authentication required.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    404: {
      description: "Conversation not found.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    500: {
      description: "Thread update failed.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    503: {
      description: "Auth unavailable.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

const deleteThreadRoute = createRoute({
  method: "delete",
  path: "/api/assistant/threads/{threadId}",
  operationId: "deleteAssistantThread",
  tags: ["Assistant"],
  summary: "Delete an owned conversation thread and release unreferenced attachments",
  security: COOKIE_AUTH_SECURITY,
  request: {
    params: threadIdParamSchema,
  },
  responses: {
    204: {
      description: "Conversation deleted.",
    },
    400: {
      description: "Invalid thread ID.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    401: {
      description: "Authentication required.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    404: {
      description: "Conversation not found.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    409: {
      description: "Conversation has an active run in progress.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    500: {
      description: "Thread deletion failed.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
    503: {
      description: "Auth or assistant memory unavailable.",
      content: { "application/json": { schema: ApiErrorEnvelopeSchema } },
    },
  },
});

export function createAssistantThreadApp(
  overrides: Partial<AssistantThreadRouteDeps> = {},
) {
  const deps: AssistantThreadRouteDeps = { ...defaultDeps, ...overrides };
  const app = new OpenAPIHono<AssistantThreadEnv>({
    defaultHook: (result, c) => {
      if (result.success) return;
      const message =
        c.req.method === "GET"
          ? "Thread pagination is invalid."
          : c.req.method === "PATCH"
            ? "Conversation title is invalid."
            : "Conversation ID is invalid.";
      return c.json(apiErrorBody("invalid_request", message), 400);
    },
  });

  app.use("/api/assistant/threads*", async (c, next) => {
    let session: AssistantSession | null;
    try {
      session = await deps.getSession(c.req.raw.headers);
    } catch (error) {
      captureRequestError(error, { operation: "assistant_auth" });
      return c.json(
        apiErrorBody("auth_unavailable", "Assistant access could not be verified."),
        503,
      );
    }
    if (!session) {
      return c.json(
        apiErrorBody("unauthorized", "Sign in to use assistant conversations."),
        401,
      );
    }

    c.set("assistantUserId", session.user.id);
    return next();
  });

  app.openapi(listThreadsRoute, async (c) => {
    const userId = c.get("assistantUserId");
    const input = c.req.valid("query");

    try {
      const memory = await deps.getMemory(createUserRequestContext(userId));
      if (!memory) {
        return c.json(
          apiErrorBody("memory_unavailable", "Assistant history is unavailable."),
          503,
        );
      }

      const result = await memory.listThreads({
        filter: { resourceId: userId },
        orderBy: { field: "updatedAt", direction: "DESC" },
        page: input.page,
        perPage: input.perPage,
      });

      return c.json(
        {
          threads: result.threads.map(sanitizeAssistantThread),
          total: result.total,
          page: result.page,
          perPage: result.perPage,
          hasMore: result.hasMore,
        },
        200,
      );
    } catch (error) {
      captureRequestError(error, { operation: "assistant_thread_list" });
      return c.json(
        apiErrorBody("thread_list_failed", "Assistant history could not be loaded."),
        500,
      );
    }
  });

  app.openapi(renameThreadRoute, async (c) => {
    const userId = c.get("assistantUserId");
    const { threadId } = c.req.valid("param");
    const input = c.req.valid("json");

    try {
      const updated = await deps.renameOwnedThread({
        id: threadId,
        userId,
        title: input.title,
      });
      if (!updated) {
        return c.json(apiErrorBody("thread_not_found", "Conversation not found."), 404);
      }
      return c.json(sanitizeAssistantThread(updated), 200);
    } catch (error) {
      captureRequestError(error, { operation: "assistant_thread_update" });
      return c.json(
        apiErrorBody("thread_update_failed", "Conversation could not be updated."),
        500,
      );
    }
  });

  app.openapi(deleteThreadRoute, async (c) => {
    const userId = c.get("assistantUserId");
    const { threadId } = c.req.valid("param");

    try {
      const memory = await deps.getMemory(createUserRequestContext(userId));
      if (!memory) {
        return c.json(
          apiErrorBody("memory_unavailable", "Assistant history is unavailable."),
          503,
        );
      }

      // A scoped SDK lookup returns null for both a missing thread and a
      // foreign thread. Only the former permits orphaned replay cleanup.
      const current = await memory.getThreadById({ threadId });
      if (current && current.resourceId !== userId) {
        return c.json(apiErrorBody("thread_not_found", "Conversation not found."), 404);
      }

      let removedCanonical = false;
      const replay = await deps.deleteReplayHistory(userId, threadId, async () => {
        const locked = await memory.getThreadById({ threadId });
        if (!locked) return;
        if (locked.resourceId !== userId) throw threadOwnerChanged;
        await memory.deleteThread(threadId);
        removedCanonical = true;
      });
      if (replay.active) {
        return c.json(
          apiErrorBody(
            "thread_running",
            "Wait for the current answer to finish before deleting this conversation.",
          ),
          409,
        );
      }
      if (!removedCanonical && replay.deletedRunCount === 0) {
        return c.json(apiErrorBody("thread_not_found", "Conversation not found."), 404);
      }

      return c.body(null, 204);
    } catch (error) {
      if (error === threadOwnerChanged) {
        return c.json(apiErrorBody("thread_not_found", "Conversation not found."), 404);
      }
      captureRequestError(error, { operation: "assistant_thread_delete" });
      return c.json(
        apiErrorBody("thread_delete_failed", "Conversation could not be deleted."),
        500,
      );
    }
  });

  return app;
}

export const assistantThreadApp = createAssistantThreadApp();
