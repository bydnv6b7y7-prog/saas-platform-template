import {
  auth,
  getUserBillingStatus,
  stripeBilling,
} from "@northwind/auth";
import { adminAccess } from "@northwind/auth/admin";
import {
  paidPlans,
  userBillingStatusSchema,
  type UserBillingStatus,
  withAdminAccess,
} from "@northwind/billing";

import { captureRequestError } from "../logging";
import {
  COOKIE_AUTH_SECURITY,
  OpenAPIHono,
  SimpleErrorSchema,
  createRoute,
  namedSchema,
  z,
} from "../openapi/common";

type BillingDependencies = {
  getCatalog: typeof stripeBilling.getCatalog;
  getSession: (
    headers: Headers,
  ) => Promise<{ user: { id: string; role?: string | null } } | null>;
  getStatus: (userId: string) => Promise<UserBillingStatus>;
  isAdmin: typeof adminAccess.allows;
};

const defaultDependencies: BillingDependencies = {
  getCatalog: () => stripeBilling.getCatalog(),
  getSession: (headers) => auth.api.getSession({ headers }),
  getStatus: getUserBillingStatus,
  isAdmin: (user) => adminAccess.allows(user),
};

// Flat OpenAPI 3.0.3 representation matching billingCatalogSchema without boolean-discriminated oneOf.
const BillingCatalogResponseSchema = z
  .object({
    configured: z.boolean(),
    monthlyPoints: z
      .object({
        [paidPlans.month.id]: z.string().regex(/^[1-9]\d{0,8}$/),
        [paidPlans.year.id]: z.string().regex(/^[1-9]\d{0,8}$/),
      })
      .optional(),
    unitAmounts: z
      .object({
        month: z.number().int().nonnegative(),
        year: z.number().int().nonnegative(),
      })
      .optional(),
  })
  .openapi("BillingCatalog");

const UserBillingStatusResponseSchema = namedSchema(
  "UserBillingStatus",
  userBillingStatusSchema,
);

const getCatalogRoute = createRoute({
  method: "get",
  path: "/api/billing/catalog",
  operationId: "getBillingCatalog",
  tags: ["Billing"],
  summary: "Fetch public subscription pricing and optional monthly credit allowances",
  responses: {
    200: {
      description: "Billing catalog snapshot.",
      content: { "application/json": { schema: BillingCatalogResponseSchema } },
    },
    503: {
      description: "Billing catalog temporarily unavailable.",
      content: { "application/json": { schema: SimpleErrorSchema } },
    },
  },
});

const getStatusRoute = createRoute({
  method: "get",
  path: "/api/billing/status",
  operationId: "getBillingStatus",
  tags: ["Billing"],
  summary: "Fetch the signed-in user's subscription entitlement status",
  security: COOKIE_AUTH_SECURITY,
  responses: {
    200: {
      description: "User subscription and access source summary.",
      content: { "application/json": { schema: UserBillingStatusResponseSchema } },
    },
    401: {
      description: "Authentication required.",
      content: { "application/json": { schema: SimpleErrorSchema } },
    },
    503: {
      description: "Subscription status temporarily unavailable.",
      content: { "application/json": { schema: SimpleErrorSchema } },
    },
  },
});

export function createBillingApp(overrides: Partial<BillingDependencies> = {}) {
  const dependencies = { ...defaultDependencies, ...overrides };
  const app = new OpenAPIHono();

  app.openapi(getCatalogRoute, async (c) => {
    try {
      const catalog = await dependencies.getCatalog();
      c.header(
        "Cache-Control",
        catalog.configured
          ? "public, max-age=300, stale-while-revalidate=600"
          : "public, max-age=60",
      );
      return c.json(catalog, 200);
    } catch (error) {
      captureRequestError(error, { operation: "billing_catalog" });
      c.header("Cache-Control", "no-store");
      return c.json({ error: "Billing catalog is temporarily unavailable" }, 503);
    }
  });

  app.openapi(getStatusRoute, async (c) => {
    c.header("Cache-Control", "private, no-store");
    try {
      const session = await dependencies.getSession(c.req.raw.headers);
      if (!session) return c.json({ error: "Unauthorized" }, 401);
      const status = await dependencies.getStatus(session.user.id);
      return c.json(
        dependencies.isAdmin(session.user) ? withAdminAccess(status) : status,
        200,
      );
    } catch (error) {
      captureRequestError(error, { operation: "billing_status" });
      return c.json({ error: "Subscription status is temporarily unavailable" }, 503);
    }
  });

  return app;
}

export const billingApp = createBillingApp();
