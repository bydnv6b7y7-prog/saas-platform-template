import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { env } from "@northwind/env/server";

export { OpenAPIHono, createRoute, z };

/**
 * Registers an OpenAPI component schema name on any Zod v4 schema—even ones
 * constructed in another workspace package before `@hono/zod-openapi` initialized.
 */
export function namedSchema<T extends z.ZodTypeAny>(name: string, schema: T): T {
  const attach = (
    z.ZodType.prototype as unknown as { openapi: (refId: string) => unknown }
  ).openapi;
  return attach.call(schema, name) as T;
}

export const COOKIE_AUTH_SECURITY = [{ cookieAuth: [] }];

export const ApiErrorEnvelopeSchema = z
  .object({
    error: z.object({
      code: z.string(),
      message: z.string(),
    }),
  })
  .openapi("ApiErrorEnvelope");

export const SimpleErrorSchema = z
  .object({
    error: z.string(),
  })
  .openapi("SimpleError");

export const FieldErrorSchema = z
  .object({
    error: z.string(),
    field: z.string(),
  })
  .openapi("FieldError");

export const StorageQuotaLimitSchema = z
  .object({
    objects: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
  })
  .openapi("StorageQuotaLimit");

export const StorageUsageSchema = z
  .object({
    objects: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    limit: StorageQuotaLimitSchema,
    plan: z.enum(["free", "pro"]),
    available: z.boolean(),
  })
  .openapi("StorageUsage");

export const ReserveUploadRequestSchema = z
  .strictObject({
    contentType: z.string().min(1).max(100),
    byteLength: z.number().int().positive(),
  })
  .openapi("ReserveUploadRequest");

export const ReserveUploadResponseSchema = z
  .object({
    id: z.uuid(),
    url: z.string(),
    headers: z.record(z.string(), z.string()),
    expiresAt: z.iso.datetime(),
  })
  .openapi("ReserveUploadResponse");

export const ConfirmUploadResponseSchema = z
  .object({
    id: z.uuid(),
    contentType: z.string(),
    byteLength: z.number().int().positive(),
  })
  .openapi("ConfirmUploadResponse");

export const ViewUrlResponseSchema = z
  .object({
    url: z.string(),
  })
  .openapi("ViewUrlResponse");

export function trustedCookieOrigins(): string[] {
  const origins: string[] = [];
  for (const candidate of [env.BETTER_AUTH_URL, env.CORS_ORIGIN]) {
    try {
      const origin = new URL(candidate).origin;
      if (!origins.includes(origin)) origins.push(origin);
    } catch {
      // Ignore malformed configured origin.
    }
  }
  return origins;
}

/**
 * CSRF guard for cookie-authenticated REST mutations.
 * Matches Better Auth's native iOS contract (docs/native-ios-auth.md): native clients
 * send their API/auth origin in the `Origin` header on every mutating request.
 */
export function isTrustedCookieMutation(
  request: Request,
  allowedOrigins: readonly string[] = trustedCookieOrigins(),
): boolean {
  if (request.headers.get("sec-fetch-site")?.toLowerCase() === "cross-site") {
    return false;
  }
  const originHeader = request.headers.get("origin");
  if (!originHeader) return false;
  try {
    const parsedOrigin = new URL(originHeader).origin;
    return allowedOrigins.includes(parsedOrigin);
  } catch {
    return false;
  }
}

export function apiErrorBody(code: string, message: string) {
  return { error: { code, message } };
}

/** Parses non-negative integer query params while emitting a clean OpenAPI 3.0.3 `integer` schema. */
export function queryIntegerParam(options: {
  min: number;
  max?: number;
  defaultValue: number;
}) {
  let num = z.number().int().min(options.min);
  if (options.max !== undefined) num = num.max(options.max);
  return z
    .string()
    .regex(/^\d+$/)
    .transform((value) => Number(value))
    .pipe(num)
    .default(options.defaultValue)
    .openapi({
      type: "integer",
      minimum: options.min,
      ...(options.max !== undefined ? { maximum: options.max } : {}),
    });
}
