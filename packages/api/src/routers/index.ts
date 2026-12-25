import { createAdminReportsRouter } from "./admin-reports";
export { createAdminReportsRouter };
import { publicProcedure } from "../index";
import { adminUsersRouter } from "./admin-users";
import { appFeedbackRouter } from "./app-feedback";
import { auditLogRouter } from "./audit-log";
import { featureFlagsRouter } from "./feature-flags";

export { platformConfigRouters } from "./config";
export type { ReportZone } from "@northwind/env/admin-reporting";

/** Platform procedures. The product composes the final appRouter (packages/product/src/router.ts). */
export const platformRouters = {
  healthCheck: publicProcedure.query(() => {
    return "OK";
  }),
  appFeedback: appFeedbackRouter,
  featureFlags: featureFlagsRouter,
  auditLog: auditLogRouter,
  adminUsers: adminUsersRouter,
  adminReports: createAdminReportsRouter(),
};
