import { closeDb, db } from "@northwind/db";
import { resolvePostHogDeletionConfig } from "@northwind/env/posthog";
import { env } from "@northwind/env/server";
import { reviewCleanup } from "./cleanup-review";
import { shutdownAnalytics, stripeBilling } from "./index";

try {
  const result = await reviewCleanup(db, {
    posthog: resolvePostHogDeletionConfig(env), stripe: stripeBilling.client, live: stripeBilling.livemode,
  });
  console.log(JSON.stringify(result));
  if (result.failed || result.expired) process.exitCode = 1;
} catch {
  console.error("Could not complete the cleanup review.");
  process.exitCode = 1;
} finally {
  await Promise.allSettled([closeDb(), shutdownAnalytics()]);
}
