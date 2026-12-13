import { db } from "@northwind/db";

import { adminAuditListInputSchema, listAdminAuditLogs } from "../audit-log";
import { requireAdminPermission, router } from "../index";

export const auditLogRouter = router({
  // Send free text in the POST body to keep it out of browser and proxy URLs.
  search: requireAdminPermission({ auditLog: ["read"] })
    .input(adminAuditListInputSchema)
    .mutation(({ input }) => listAdminAuditLogs(db, input)),
  list: requireAdminPermission({ auditLog: ["read"] })
    .input(adminAuditListInputSchema.optional())
    .query(({ input }) => listAdminAuditLogs(db, input ?? {})),
});
