import type { PoolClient } from "pg";
import {
  PrepaidError,
  type PaidSubscriptionPeriods,
  type SubscriptionGrantBalance,
  type SubscriptionOwner,
} from "./prepaid-contract";

type Connection = Pick<PoolClient, "query">;
type Grant = SubscriptionGrantBalance & { id: string; held: string; active: boolean };

const windows = `SELECT g.*, LEAST(g.expires_at,o.ended_at,(
  SELECT min(n.invoice_starts_at) FROM prepaid_subscription_grant n WHERE n.live=g.live
   AND n.subscription_id=g.subscription_id AND n.invoice_starts_at>g.invoice_starts_at
 )) AS effective_end
 FROM prepaid_subscription_owner o JOIN prepaid_subscription_grant g USING(live,subscription_id)
 WHERE o.live=$1 AND o.user_id=$2`;
const usage = `LEFT JOIN LATERAL (
 SELECT COALESCE(SUM(a.charged),0) AS charged,
 COALESCE(SUM(a.reserved) FILTER (WHERE r.state='held' AND r.deadline>statement_timestamp()),0) AS held
 FROM prepaid_subscription_allocation a JOIN prepaid_run r ON r.id=a.run_id WHERE a.grant_id=g.id
) u ON true`;

async function bindOwner(c: Connection, live: boolean, i: SubscriptionOwner) {
  // Serialize against deletion/rebinding of the authenticated Stripe customer.
  const customer = await c.query('SELECT 1 FROM "user" WHERE id=$1 AND stripe_customer_id=$2 FOR SHARE', [
    i.userId,
    i.customerId,
  ]);
  if (!customer.rowCount) throw new PrepaidError("not_found");
  await c.query(
    `INSERT INTO prepaid_subscription_owner(live,subscription_id,user_id,customer_id)
     VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [live, i.subscriptionId, i.userId, i.customerId],
  );
  const owner = await c.query(
    `SELECT 1 FROM prepaid_subscription_owner WHERE live=$1 AND subscription_id=$2 AND user_id=$3 AND customer_id=$4`,
    [live, i.subscriptionId, i.userId, i.customerId],
  );
  if (!owner.rowCount) throw new PrepaidError("conflict");
}

export async function grantPeriods(c: Connection, live: boolean, i: PaidSubscriptionPeriods) {
  if (
    !i.periods.length ||
    i.periods.length > 12 ||
    !i.plan ||
    !i.priceId ||
    !i.invoiceId ||
    i.periods.some(
      (p, n) =>
        !Number.isFinite(p.start.getTime()) ||
        !Number.isFinite(p.end.getTime()) ||
        p.start >= p.end ||
        p.pointsAtomic <= 0n ||
        p.pointsAtomic >= 10n ** 38n ||
        (n > 0 && p.start.getTime() !== i.periods[n - 1]!.end.getTime()),
    )
  )
    throw new PrepaidError("invalid");
  await bindOwner(c, live, i);
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    JSON.stringify(["prepaid-invoice", live, i.invoiceId]),
  ]);
  const previous = await c.query<{ subscription_id: string; price_id: string; starts_at: Date; expires_at: Date }>(
    `SELECT subscription_id,price_id,starts_at,expires_at FROM prepaid_subscription_grant
     WHERE live=$1 AND invoice_id=$2 ORDER BY starts_at`,
    [live, i.invoiceId],
  );
  if (previous.rowCount) {
    // Retried invoices retain the originally published benefit even after catalog edits.
    if (
      previous.rows.length !== i.periods.length ||
      previous.rows.some(
        (row, n) =>
          row.subscription_id !== i.subscriptionId ||
          row.price_id !== i.priceId ||
          +row.starts_at !== +i.periods[n]!.start ||
          +row.expires_at !== +i.periods[n]!.end,
      )
    )
      throw new PrepaidError("conflict");
    return;
  }
  for (const p of i.periods)
    await c.query(
      `INSERT INTO prepaid_subscription_grant
       (live,subscription_id,invoice_id,invoice_starts_at,price_id,plan,starts_at,expires_at,points)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        live,
        i.subscriptionId,
        i.invoiceId,
        i.periods[0]!.start,
        i.priceId,
        i.plan,
        p.start,
        p.end,
        String(p.pointsAtomic),
      ],
    );
}

export async function endGrants(c: Connection, live: boolean, i: SubscriptionOwner & { endsAt: Date }) {
  if (!Number.isFinite(i.endsAt.getTime())) throw new PrepaidError("invalid");
  await bindOwner(c, live, i);
  await c.query(
    `UPDATE prepaid_subscription_owner SET ended_at=LEAST(ended_at,$3::timestamptz)
   WHERE live=$1 AND subscription_id=$2`,
    [live, i.subscriptionId, i.endsAt],
  );
}

const active =
  "g.starts_at<=COALESCE($3::timestamptz,statement_timestamp()) AND g.effective_end>COALESCE($3::timestamptz,statement_timestamp())";

export async function subscriptionAllowance(c: Connection, live: boolean, user: string, now?: Date) {
  const { rows } = await c.query<{ available: string; expires: Date }>(
    `SELECT SUM(available)::text AS available,COALESCE(MIN(expires) FILTER (WHERE available>0),MIN(expires)) AS expires
     FROM (
       SELECT g.effective_end AS expires,g.points-u.charged-u.held AS available
       FROM (${windows}) g ${usage} WHERE ${active}
     ) current_grants HAVING COUNT(*)>0`,
    [live, user, now],
  );
  const allowance = rows[0];
  return allowance ? { availableAtomic: allowance.available, expiresAt: allowance.expires.toISOString() } : null;
}

export async function grantBalances(
  c: Connection,
  live: boolean,
  user: string,
  now?: Date,
  includeExpiredHolds = false,
): Promise<Grant[]> {
  const { rows } = await c.query<Omit<Grant, "start" | "end"> & { start: Date; end: Date }>(
    `WITH balances AS (
      SELECT g.id,g.plan,g.starts_at AS start,g.effective_end AS end_at,g.points,u.held,u.charged,(${active}) AS active
      FROM (${windows}) g ${usage}
     ) SELECT id,plan,start,end_at AS end,points::text AS "pointsAtomic",held::text,active,
       (CASE WHEN active THEN points-charged-held ELSE 0 END)::text AS "availableAtomic"
       FROM balances WHERE active OR ($4 AND held>0) ORDER BY end_at,start,id`,
    [live, user, now, includeExpiredHolds],
  );
  return rows.map((g) => ({ ...g, start: g.start.toISOString(), end: g.end.toISOString() }));
}

export async function subscriptionActivity(c: Connection, live: boolean, user: string, now?: Date) {
  const { rows } = await c.query<{ id: string; kind: string; amountAtomic: string; at: Date }>(
    `WITH windows AS (${windows}), cutoff AS (SELECT COALESCE($3::timestamptz,statement_timestamp()) AS time),
     vested AS (
       SELECT g.*,u.charged,u.held FROM windows g ${usage},cutoff
       WHERE g.starts_at<=cutoff.time AND (g.starts_at<g.effective_end OR u.charged>0 OR u.held>0)
     )
     SELECT * FROM (
       SELECT g.id::text AS id,'subscription_grant' AS kind,g.points::text AS "amountAtomic",g.starts_at AS at
       FROM vested g
       UNION ALL
       SELECT concat(g.id,'/expire'),'subscription_expiration',(-(g.points-g.charged-g.held))::text,
         GREATEST(g.starts_at,g.effective_end)
       FROM vested g,cutoff WHERE g.effective_end<=cutoff.time AND g.points>g.charged+g.held
       UNION ALL
       SELECT concat(a.run_id,'/',a.grant_id),'consumption',(-a.charged)::text,a.settled_at
       FROM windows g JOIN prepaid_subscription_allocation a ON a.grant_id=g.id WHERE a.charged>0
     ) activity ORDER BY at DESC,id DESC LIMIT 50`,
    [live, user, now],
  );
  return rows;
}
