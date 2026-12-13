import { readAppClientConfig, type AppClientConfigSnapshot } from "@northwind/api/app-client-config";
import {
  FeedbackRateLimited,
  FeedbackScreenshotUnavailable,
  claimableFeedbackScreenshot,
  feedbackScreenshots,
  reserveFeedbackScreenshot,
  submitAppFeedback,
  type NewFeedback,
} from "@northwind/api/app-feedback";
import { objectStorage, storedAsReserved, type ObjectStorage } from "@northwind/api/object-storage";
import { auth, sendPlatformEmail } from "@northwind/auth";
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_CONTEXTS,
  FEEDBACK_LIMITS,
  REVIEW_TRIGGERS,
} from "@northwind/env/app-client-config";
import { env } from "@northwind/env/server";
import { createHash } from "node:crypto";

import { captureRequestError, logWarn } from "../logging";
import {
  FieldErrorSchema,
  OpenAPIHono,
  SimpleErrorSchema,
  createRoute,
  z,
} from "../openapi/common";

/**
 * The native iOS app's public endpoints (docs/app-feedback-rating.md): its
 * remote settings, a signed link to upload a screenshot straight to R2, and
 * feedback from its in-app form.
 */
type AppClientDependencies = {
  readConfig: () => Promise<AppClientConfigSnapshot>;
  submit: (feedback: NewFeedback) => Promise<{ id: string; createdAt: Date }>;
  reserveScreenshot: (input: { installationId: string; ipHash: string; byteLength: number }) => Promise<{ id: string; objectKey: string; createdAt: Date }>;
  claimableScreenshot: (uploadId: string, installationId: string) => Promise<{ objectKey: string; byteLength: number } | null>;
  /** `null` when R2 is not configured: screenshots are then off everywhere. */
  storage: ObjectStorage | null;
  getUserId: (headers: Headers) => Promise<string | null>;
  notify: (feedback: NewFeedback & { id: string }) => Promise<void>;
  secret: string;
};

const text = (max: number) => z.string().trim().min(1).max(max);

// Forward-compatible remote config response: arrays stay open strings so older Swift
// builds never fail decoding when a new trigger, category, or context is added server-side.
const AppConfigResponseSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    review: z.object({
      enabled: z.boolean(),
      minDaysSinceInstall: z.number().int().min(0).max(365),
      minActiveDays: z.number().int().min(0).max(365),
      requiresWidgetOrActiveDays: z.boolean(),
      cooldownDays: z.number().int().min(1).max(365),
      oncePerVersion: z.boolean(),
      triggers: z.array(z.string()).openapi({
        description: `Known triggers: ${REVIEW_TRIGGERS.join(", ")}. Clients must ignore unknown values.`,
      }),
      delaySeconds: z.number().min(0).max(10),
    }),
    feedback: z.object({
      enabled: z.boolean(),
      categories: z.array(z.string()).openapi({
        description: `Known categories: ${FEEDBACK_CATEGORIES.join(", ")}. Clients must ignore unknown values.`,
      }),
      maxMessageLength: z.number().int().min(50).max(5_000),
      allowsScreenshot: z.boolean(),
      contextualEntries: z.array(z.string()).openapi({
        description: `Known contexts: ${FEEDBACK_CONTEXTS.join(", ")}. Clients must ignore unknown values.`,
      }),
    }),
  })
  .openapi("AppClientConfigResponse");

const FeedbackDiagnosticsSchema = z
  .strictObject({
    appVersion: text(32).optional(),
    build: text(32).optional(),
    os: text(32).optional(),
    device: text(64).optional(),
    locale: text(35).optional(),
    widgetFamilies: z.array(text(32)).max(8).optional(),
    pro: z.boolean().optional(),
    theme: text(32).optional(),
  })
  .openapi("FeedbackDiagnostics");

/** The shape checked before any setting-dependent rule. */
const FeedbackSubmitRequestSchema = z
  .strictObject({
    installationId: z.uuid(),
    category: z.enum(FEEDBACK_CATEGORIES),
    message: z.string().trim().min(1),
    contact: z.string().trim().max(FEEDBACK_LIMITS.contactLength).optional().nullable(),
    context: z.enum(FEEDBACK_CONTEXTS).optional().nullable(),
    diagnostics: FeedbackDiagnosticsSchema.optional(),
    screenshotUploadId: z.uuid().optional().nullable(),
  })
  .openapi("FeedbackSubmitRequest");

const FeedbackSubmitResponseSchema = z
  .object({
    id: z.uuid(),
  })
  .openapi("FeedbackSubmitResponse");

const FeedbackUploadRequestSchema = z
  .strictObject({
    installationId: z.uuid(),
    byteLength: z.number().int().min(1).max(FEEDBACK_LIMITS.screenshotBytes),
  })
  .openapi("FeedbackUploadRequest");

const FeedbackUploadResponseSchema = z
  .object({
    uploadId: z.uuid(),
    method: z.literal("PUT"),
    url: z.string(),
    headers: z.record(z.string(), z.string()),
    expiresAt: z.iso.datetime(),
  })
  .openapi("FeedbackUploadResponse");

const invalid = (field: string) => ({ error: "invalid_feedback", field });

function clientIp(headers: Headers) {
  // The edge proxy owns x-real-ip in production, as in the tRPC context.
  const forwarded = headers.get("x-forwarded-for");
  return headers.get("x-real-ip") ?? (forwarded ? forwarded.split(",").at(-1)?.trim() : undefined) ?? "local";
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (character) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]!
));

const categoryNames: Record<string, string> = { bug: "问题", suggestion: "建议", other: "其他" };

const defaultDependencies: AppClientDependencies = {
  readConfig: readAppClientConfig,
  submit: submitAppFeedback,
  reserveScreenshot: reserveFeedbackScreenshot,
  claimableScreenshot: claimableFeedbackScreenshot,
  storage: objectStorage,
  getUserId: async (headers) => {
    try {
      return (await auth.api.getSession({ headers }))?.user.id ?? null;
    } catch {
      // An unreadable session is no session: feedback still arrives, unattributed.
      return null;
    }
  },
  notify: async (feedback) => {
    const to = env.FEEDBACK_NOTIFY_EMAIL;
    if (!to) return;
    const link = `${env.CORS_ORIGIN.replace(/\/$/, "")}/admin/feedback?id=${feedback.id}`;
    const summary = [
      `类别：${categoryNames[feedback.category] ?? feedback.category}`,
      feedback.context ? `来自：${feedback.context}` : null,
      `版本：${feedback.diagnostics.appVersion ?? "未提供"}`,
      `登录：${feedback.userId ? "是" : "否"}`,
      `截图：${feedback.screenshotUploadId ? "有（在后台查看）" : "无"}`,
    ].filter(Boolean) as string[];
    const excerpt = feedback.message.length > 500 ? `${feedback.message.slice(0, 500)}…` : feedback.message;
    await sendPlatformEmail({
      to,
      subject: `Northwind反馈 · ${categoryNames[feedback.category] ?? feedback.category}`,
      text: `${summary.join("\n")}\n\n${excerpt}\n\n${link}`,
      html: `<p>${summary.map(escapeHtml).join("<br>")}</p><p style="white-space:pre-wrap">${escapeHtml(excerpt)}</p><p><a href="${escapeHtml(link)}">在后台查看</a></p>`,
    });
  },
  secret: env.BETTER_AUTH_SECRET,
};

const getConfigRoute = createRoute({
  method: "get",
  path: "/api/app/config",
  operationId: "getAppConfig",
  tags: ["App Client"],
  summary: "Fetch remote review prompt and feedback form settings for the native app",
  responses: {
    200: {
      description: "Current remote settings snapshot.",
      content: { "application/json": { schema: AppConfigResponseSchema } },
    },
    503: {
      description: "Settings temporarily unavailable; clients keep built-in defaults.",
      content: { "application/json": { schema: SimpleErrorSchema } },
    },
  },
});

const reserveFeedbackUploadRoute = createRoute({
  method: "post",
  path: "/api/app/feedback/uploads",
  operationId: "reserveFeedbackScreenshotUpload",
  tags: ["App Client"],
  summary: "Reserve a presigned JPEG screenshot upload for in-app feedback",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: FeedbackUploadRequestSchema } },
    },
  },
  responses: {
    201: {
      description: "Upload reserved; PUT JPEG bytes directly to `url`.",
      content: { "application/json": { schema: FeedbackUploadResponseSchema } },
    },
    400: {
      description: "Invalid upload parameters or oversized body.",
      content: { "application/json": { schema: FieldErrorSchema } },
    },
    403: {
      description: "Feedback screenshots are disabled.",
      content: { "application/json": { schema: SimpleErrorSchema } },
    },
    429: {
      description: "Upload rate limit exceeded.",
      headers: z.object({ "Retry-After": z.string() }),
      content: { "application/json": { schema: SimpleErrorSchema } },
    },
    503: {
      description: "Storage or database temporarily unavailable.",
      content: { "application/json": { schema: SimpleErrorSchema } },
    },
  },
});

const submitFeedbackRoute = createRoute({
  method: "post",
  path: "/api/app/feedback",
  operationId: "submitAppFeedback",
  tags: ["App Client"],
  summary: "Submit in-app feedback with optional diagnostics and confirmed screenshot",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: FeedbackSubmitRequestSchema } },
    },
  },
  responses: {
    201: {
      description: "Feedback recorded.",
      content: { "application/json": { schema: FeedbackSubmitResponseSchema } },
    },
    400: {
      description: "Invalid feedback field, message length, or unclaimable screenshot.",
      content: { "application/json": { schema: FieldErrorSchema } },
    },
    403: {
      description: "In-app feedback is currently disabled.",
      content: { "application/json": { schema: SimpleErrorSchema } },
    },
    429: {
      description: "Submission rate limit exceeded.",
      headers: z.object({ "Retry-After": z.string() }),
      content: { "application/json": { schema: SimpleErrorSchema } },
    },
    503: {
      description: "Feedback service temporarily unavailable.",
      content: { "application/json": { schema: SimpleErrorSchema } },
    },
  },
});

/** @public Used by app-client.integration.test.ts through a dynamic import knip cannot follow. */
export function createAppClientApp(overrides: Partial<AppClientDependencies> = {}) {
  const dependencies = { ...defaultDependencies, ...overrides };
  const ipHash = (headers: Headers) =>
    createHash("sha256").update(`${clientIp(headers)}:${dependencies.secret}`).digest("hex");

  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (result.success) return;
      c.header("Cache-Control", "no-store");
      const firstPath = result.error.issues[0]?.path[0];
      const field = typeof firstPath === "string" ? firstPath : "body";
      const code = c.req.path.endsWith("/uploads") ? "invalid_upload" : "invalid_feedback";
      return c.json({ error: code, field }, 400);
    },
  });

  // Small JSON bodies only: enforce the byte limit before OpenAPI JSON parsing runs.
  app.use("/api/app/feedback*", async (c, next) => {
    if (c.req.method !== "POST") return next();
    c.header("Cache-Control", "no-store");
    const errorCode = c.req.path.endsWith("/uploads") ? "invalid_upload" : "invalid_feedback";
    const declared = Number(c.req.header("content-length") ?? "0");
    if (declared > FEEDBACK_LIMITS.requestBytes) {
      return c.json({ error: errorCode, field: "body" }, 400);
    }
    const raw = await c.req.raw.clone().text();
    if (raw.length > FEEDBACK_LIMITS.requestBytes) {
      return c.json({ error: errorCode, field: "body" }, 400);
    }
    try {
      JSON.parse(raw);
    } catch {
      return c.json({ error: errorCode, field: "body" }, 400);
    }
    return next();
  });

  app.openapi(getConfigRoute, async (c) => {
    try {
      const { revision, values } = await dependencies.readConfig();
      c.header("Cache-Control", "public, max-age=300");
      // Without storage there is nowhere to put a screenshot, whatever Admin chose.
      const feedback = {
        ...values.feedback,
        allowsScreenshot: values.feedback.allowsScreenshot && dependencies.storage !== null,
      };
      return c.json({ revision, ...values, feedback }, 200);
    } catch (error) {
      // The app keeps its built-in defaults; never a reason to switch anything off.
      captureRequestError(error, { operation: "app_client_config" });
      c.header("Cache-Control", "no-store");
      return c.json({ error: "unavailable" }, 503);
    }
  });

  app.openapi(reserveFeedbackUploadRoute, async (c) => {
    c.header("Cache-Control", "no-store");
    const parsed = c.req.valid("json");
    const storage = dependencies.storage;
    let reservation: { id: string; objectKey: string; createdAt: Date };
    try {
      const settings = (await dependencies.readConfig()).values.feedback;
      if (!storage || !settings.enabled || !settings.allowsScreenshot) {
        return c.json({ error: "screenshots_disabled" }, 403);
      }
      reservation = await dependencies.reserveScreenshot({
        installationId: parsed.installationId,
        ipHash: ipHash(c.req.raw.headers),
        byteLength: parsed.byteLength,
      });
    } catch (error) {
      if (error instanceof FeedbackRateLimited) {
        c.header("Retry-After", String(error.retryAfterSeconds));
        return c.json({ error: "rate_limited" }, 429);
      }
      captureRequestError(error, { operation: "app_feedback_upload" });
      return c.json({ error: "unavailable" }, 503);
    }
    // Signing is local: no call to R2 happens here.
    const ticket = await storage.presignUpload(
      reservation.objectKey,
      { contentType: "image/jpeg", byteLength: parsed.byteLength },
      feedbackScreenshots.uploadSeconds,
    );
    return c.json(
      {
        uploadId: reservation.id,
        method: "PUT" as const,
        url: ticket.url,
        headers: ticket.headers,
        expiresAt: new Date(
          reservation.createdAt.getTime() + feedbackScreenshots.uploadSeconds * 1_000,
        ).toISOString(),
      },
      201,
    );
  });

  app.openapi(submitFeedbackRoute, async (c) => {
    c.header("Cache-Control", "no-store");
    const body = c.req.valid("json");

    let settings: AppClientConfigSnapshot["values"]["feedback"];
    try {
      settings = (await dependencies.readConfig()).values.feedback;
    } catch (error) {
      captureRequestError(error, { operation: "app_feedback_config" });
      return c.json({ error: "unavailable" }, 503);
    }
    if (!settings.enabled) return c.json({ error: "feedback_disabled" }, 403);
    if (!settings.categories.includes(body.category)) return c.json(invalid("category"), 400);
    if (body.message.length > settings.maxMessageLength) return c.json(invalid("message"), 400);

    if (body.screenshotUploadId) {
      const storage = dependencies.storage;
      if (!storage || !settings.allowsScreenshot) {
        return c.json(invalid("screenshotUploadId"), 400);
      }
      try {
        const upload = await dependencies.claimableScreenshot(
          body.screenshotUploadId,
          body.installationId,
        );
        if (!upload) return c.json(invalid("screenshotUploadId"), 400);
        // What is in R2 is what was reserved: present, the same size, a JPEG.
        if (
          !(await storedAsReserved(storage, feedbackScreenshots, upload.objectKey, {
            contentType: "image/jpeg",
            byteLength: upload.byteLength,
          }))
        ) {
          return c.json(invalid("screenshotUploadId"), 400);
        }
      } catch (error) {
        captureRequestError(error, { operation: "app_feedback_screenshot_check" });
        return c.json({ error: "unavailable" }, 503);
      }
    }

    const feedback: NewFeedback = {
      installationId: body.installationId,
      ipHash: ipHash(c.req.raw.headers),
      userId: await dependencies.getUserId(c.req.raw.headers),
      category: body.category,
      message: body.message,
      contact: body.contact || null,
      context: body.context ?? null,
      diagnostics: body.diagnostics ?? {},
      screenshotUploadId: body.screenshotUploadId ?? null,
    };

    let saved: { id: string };
    try {
      saved = await dependencies.submit(feedback);
    } catch (error) {
      if (error instanceof FeedbackRateLimited) {
        c.header("Retry-After", String(error.retryAfterSeconds));
        return c.json({ error: "rate_limited" }, 429);
      }
      if (error instanceof FeedbackScreenshotUnavailable) {
        return c.json(invalid("screenshotUploadId"), 400);
      }
      captureRequestError(error, { operation: "app_feedback_submit" });
      return c.json({ error: "unavailable" }, 503);
    }

    // Saved first; telling the operator is best effort and never repeats the save.
    void dependencies.notify({ ...feedback, id: saved.id }).catch((error) => {
      logWarn("app_feedback_notify_failed", {
        error: error instanceof Error ? error.name : "unknown",
      });
    });
    return c.json({ id: saved.id }, 201);
  });

  return app;
}

export const appClientApp = createAppClientApp();
