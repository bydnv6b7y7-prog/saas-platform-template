import { privacyHash, reserveUsage } from "@northwind/api/usage";
import { env } from "@northwind/env/server";

/** Count paid provider attempts, including cancelled streams and tool continuations. */
export async function allowTextModelDispatch(userId: string) {
  const limit = 20;
  return Boolean(await reserveUsage({
    subjectHash: privacyHash(`prepaid-text:${userId}`, env.BETTER_AUTH_SECRET),
    action: "assistant_run", windowMs: 60_000, countLimit: limit, costLimit: limit, costUnits: 1,
  }));
}
