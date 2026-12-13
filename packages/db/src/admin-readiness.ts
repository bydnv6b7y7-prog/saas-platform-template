import { getTableConfig } from "drizzle-orm/pg-core";
import { cleanupReview, registrationFact, reportBatch, reportEntry } from "./schema/admin-reporting";
import { prepaidOrder } from "./schema/prepaid";
import { runtimeSettingsAudit } from "./schema/runtime-settings";

// The standalone backup image runs SQL only. The restore test checks its
// field list against this contract, including every reporting column.
export const adminReadinessFields = [
  [getTableConfig(runtimeSettingsAudit).name, runtimeSettingsAudit.reason.name],
  [getTableConfig(prepaidOrder).name, prepaidOrder.confirmedAt.name],
  ...[registrationFact, reportBatch, reportEntry, cleanupReview].flatMap((table) => {
    const { name, columns } = getTableConfig(table);
    return columns.map((column) => [name, column.name] as const);
  }),
] as const;
