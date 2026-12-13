import { closeDb, db } from "@northwind/db";
import { APPLE_APPLICATION } from "@northwind/env/apple-application";
import { salesInput } from "@northwind/env/admin-reporting";
import { env } from "@northwind/env/server";

import { appleReportConfig, downloadSubscriberReport, importSubscriberReport } from "./apple";
import { shutdownAnalytics, stripeBilling } from "../index";

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

async function run() {
  const [source, day, path, extra] = process.argv.slice(2);
  if (!day || extra || !["apple", "stripe"].includes(source ?? "") || (source === "stripe" && path)) {
    throw new Error("Usage — bun run admin:report <stripe|apple> YYYY-MM-DD [subscriber.tsv.gz]");
  }
  salesInput.parse({ from: day, to: day });
  if (env.NODE_ENV !== "production" || env.DEPLOY_STAGE !== "production") throw new Error("Sales reporting is for production only.");
  if (source === "stripe") {
    if (!stripeBilling.reporting) throw new Error("Configure live Stripe reporting first.");
    return stripeBilling.reporting.reconcile(day);
  }
  const config = appleReportConfig(required("APPLE_REPORT_VENDOR"), APPLE_APPLICATION.appAppleId,
    required("APPLE_REPORT_PRODUCTS"), APPLE_APPLICATION.products.map((p) => p.productId));
  const file = path ? await Bun.file(path).bytes() : await downloadSubscriberReport(day, config.vendor, {
    issuer: required("APPLE_REPORT_ISSUER_ID"), keyId: required("APPLE_REPORT_KEY_ID"),
    privateKeyBase64: required("APPLE_REPORT_PRIVATE_KEY_BASE64"),
  });
  return importSubscriberReport(db, day, file, config);
}

try {
  console.log(JSON.stringify(await run()));
} catch (error) {
  // Database and provider errors may contain sensitive request parameters.
  console.error(error instanceof Error && error.name === "Error" ? error.message : "Report import failed. Verify the source, date and credentials.");
  process.exitCode = 1;
} finally {
  await Promise.allSettled([closeDb(), shutdownAnalytics()]);
}
