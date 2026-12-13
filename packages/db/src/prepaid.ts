import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  PrepaidError,
  type PrepaidOrder,
  type PrepaidPayment,
  type PrepaidRefund,
  type PrepaidRun,
  type PrepaidStore,
} from "./prepaid-contract";
import {
  grantBalances,
  endGrants,
  grantPeriods,
  subscriptionAllowance,
  subscriptionActivity,
} from "./prepaid-subscriptions";
export * from "./prepaid-contract";

type Connection = Pick<PoolClient, "query">;
type Lot = PrepaidOrder & {
  balance: string;
  held: string;
  refunded: string;
  externalCents: string;
  externalDebited: string;
  refundDebited: string;
  hasRefund: boolean;
  isolated: boolean;
  disputed: boolean;
};
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const validCents = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647;
const validUnits = (n: bigint) => n > 0n && n < 10n ** 38n;

// All joins use the immutable purchase lot. Even a cash refund approved outside the app can
// only claw back points attributable to that purchase. Prior answer charges remain auditable.
const lotQuery = `SELECT o.id, o.user_id AS "userId", o.created_at AS "createdAt", o.currency,
  o.amount_cents AS "amountCents", o.price_version AS "priceVersion", o.points AS "pointsAtomic", o.customer_id AS "customerId",
  o.session_id AS "sessionId", o.intent_id AS "paymentIntentId", o.paid_at IS NOT NULL AS paid,
  (o.paid_at IS NULL AND o.next_check_at='infinity') AS "checkoutExpired",
  COALESCE(l.balance,0)::text AS balance, COALESCE(l.adjusted,0)::text AS "externalDebited", COALESCE(l.reversed,0)::text AS "refundDebited",
  (COALESCE(h.units,0) + COALESCE(r.held,0))::text AS held, COALESCE(r.refunded,0)::text AS refunded,
  COALESCE(r.pending,false) AS "hasRefund", COALESCE(a.cents,0)::text AS "externalCents",
  COALESCE(a.pending,false) AS isolated,
  COALESCE(a.open_dispute,false) AS disputed
 FROM prepaid_order o
 LEFT JOIN LATERAL (SELECT SUM(units) AS balance, -SUM(units) FILTER (WHERE kind IN ('adjustment','adjustment_return')) AS adjusted, -SUM(units) FILTER (WHERE kind IN ('refund','refund_return')) AS reversed
   FROM prepaid_ledger WHERE order_id=o.id) l ON true
 LEFT JOIN LATERAL (SELECT SUM(s.units) AS units FROM prepaid_run_lot s JOIN prepaid_run u ON s.run_id=u.id
   WHERE s.order_id=o.id AND u.state='held') h ON true
 LEFT JOIN LATERAL (SELECT SUM(units) FILTER (WHERE state='pending') AS held,
   SUM(amount_cents) FILTER (WHERE state='succeeded') AS refunded, bool_or(state='pending') AS pending
   FROM prepaid_refund WHERE order_id=o.id) r ON true
 LEFT JOIN LATERAL (SELECT SUM(amount_cents) FILTER (WHERE state='succeeded') AS cents,
   BOOL_OR(state='pending') AS pending, BOOL_OR(kind='dispute' AND closed_at IS NULL) AS open_dispute FROM prepaid_adjustment WHERE order_id=o.id) a ON true
 WHERE o.live=$1`;

function available(lot: Lot) {
  return lot.isolated || !lot.paid ? 0n : BigInt(lot.balance) - BigInt(lot.held);
}

function toOrder(lot: Lot): PrepaidOrder {
  const {
    id,
    userId,
    createdAt,
    currency,
    amountCents,
    pointsAtomic,
    customerId,
    sessionId,
    paymentIntentId,
    paid,
    checkoutExpired,
    priceVersion,
  } = lot;
  const cents = BigInt(amountCents);
  const points = BigInt(pointsAtomic);
  const previous = min(cents, BigInt(lot.refunded) + BigInt(lot.externalCents));
  // Largest cumulative cents whose floored proportional point debit fits the lot.
  const principalDebited = BigInt(lot.refundDebited) + BigInt(lot.externalDebited);
  const allowedUnits = principalDebited + available(lot);
  const maximumCents = min(cents, ((allowedUnits + 1n) * cents - 1n) / points);
  const refundableCents =
    paid && available(lot) > 0n && !lot.hasRefund && !lot.isolated && !lot.disputed
      ? Math.max(0, Number(maximumCents - previous))
      : 0;
  return {
    id,
    userId,
    createdAt: new Date(createdAt).toISOString(),
    currency,
    amountCents,
    pointsAtomic,
    customerId,
    sessionId,
    paymentIntentId,
    paid,
    checkoutExpired,
    priceVersion,
    refundableCents,
  };
}

const runCols = 'id, request_key AS key, digest, state, answer, receipt, quote, charged AS "chargedAtomic"';
const refundQuery = `SELECT f.id, f.order_id AS "orderId", f.user_id AS "userId", f.amount_cents AS "amountCents",
 o.intent_id AS "paymentIntentId", f.stripe_id AS "stripeRefundId", to_char(f.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt", f.state
 FROM prepaid_refund f JOIN prepaid_order o ON o.id=f.order_id WHERE f.live=$1`;

export function createPrepaidStore(pool: Pool, live: boolean, clock?: () => Date): PrepaidStore {
  if (live && clock) throw new Error("Wallet clock overrides require test mode");
  async function transact<T>(userId: string, body: (client: PoolClient) => Promise<T>) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        JSON.stringify(["prepaid", live, userId]),
      ]);
      const result = await body(c);
      await c.query("COMMIT");
      return result;
    } catch (error) {
      await c.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") throw new PrepaidError("conflict");
      throw error;
    } finally {
      c.release();
    }
  }
  const ownerKey = (userId: string) => createHash("sha256").update(userId).digest("hex");
  async function requireOpen(c: Connection, userId: string) {
    const result = await c.query("SELECT 1 FROM prepaid_closed_wallet WHERE live=$1 AND owner_key=$2", [
      live,
      ownerKey(userId),
    ]);
    if (result.rowCount) throw new PrepaidError("not_found");
  }
  async function bindRemoteRefund(c: Connection, id: string) {
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      JSON.stringify(["prepaid-refund", live, id]),
    ]);
  }
  async function lotById(c: Connection, id: string) {
    return (await c.query<Lot>(lotQuery + " AND o.id=$2", [live, id])).rows[0];
  }
  async function userLots(c: Connection, userId: string) {
    return (
      await c.query<Lot>(lotQuery + " AND o.user_id=$2 ORDER BY o.paid_at ASC NULLS LAST, o.created_at, o.id", [
        live,
        userId,
      ])
    ).rows;
  }
  function walletTotals(lots: Lot[], grants: Awaited<ReturnType<typeof grantBalances>>) {
    const monthlyAvailable = grants.reduce((sum, g) => sum + BigInt(g.availableAtomic), 0n);
    const monthlyBalance = grants.reduce((sum, g) => sum + BigInt(g.availableAtomic) + BigInt(g.held), 0n);
    const balance = lots.reduce((sum, lot) => sum + BigInt(lot.balance), monthlyBalance);
    const usable =
      monthlyAvailable + (lots.some((l) => l.disputed) ? 0n : lots.reduce((x, l) => x + available(l), 0n));
    return { monthlyAvailable, usable, balance };
  }

  async function runById(c: Connection, userId: string, id: string) {
    const run = (
      await c.query<PrepaidRun>(`SELECT ${runCols} FROM prepaid_run WHERE live=$1 AND user_id=$2 AND id=$3`, [
        live,
        userId,
        id,
      ])
    ).rows[0];
    if (!run) throw new PrepaidError("not_found");
    return run;
  }
  async function addEntry(c: Connection, order: string, kind: string, reference: string, units: bigint) {
    if (units === 0n) return;
    await c.query("INSERT INTO prepaid_ledger(order_id,kind,reference,units) VALUES ($1,$2,$3,$4)", [
      order,
      kind,
      reference,
      units.toString(),
    ]);
  }
  async function reconcileLot(c: Connection, order: string) {
    const lot = await lotById(c, order);
    if (!lot) return;
    if (lot.disputed && BigInt(lot.held) === 0n && !lot.hasRefund) {
      await c.query(
        "UPDATE prepaid_adjustment SET closed_at=clock_timestamp() WHERE order_id=$1 AND kind='dispute' AND state<>'pending' AND closed_at IS NULL",
        [order],
      );
    }
    if (!lot.paid) return;
    const cents = BigInt(lot.amountCents),
      points = BigInt(lot.pointsAtomic);
    const refunded = BigInt(lot.refunded),
      external = BigInt(lot.externalCents);
    const target =
      external === 0n ? 0n : (min(cents, refunded + external) * points) / cents - BigInt(lot.refundDebited);
    const prior = BigInt(lot.externalDebited);
    const debit = min(target - prior, BigInt(lot.balance) - BigInt(lot.held));
    if (debit > 0n) await addEntry(c, order, "adjustment", crypto.randomUUID(), -debit);
    if (target < prior) {
      await addEntry(c, order, "adjustment_return", crypto.randomUUID(), min(prior, prior - target));
    }
  }
  async function reconcileRunLots(c: Connection, id: string) {
    const result = await c.query<{ order_id: string }>("SELECT order_id FROM prepaid_run_lot WHERE run_id=$1", [id]);
    for (const row of result.rows) await reconcileLot(c, row.order_id);
  }
  async function expire(c: Connection, userId: string) {
    const { rows } = await c.query<{ id: string }>(
      "UPDATE prepaid_run SET state='released' WHERE live=$1 AND user_id=$2 AND state='held' AND deadline<=clock_timestamp() RETURNING id",
      [live, userId],
    );
    for (const run of rows) await reconcileRunLots(c, run.id);
  }
  async function refundById(c: Connection, id: string) {
    const row = (await c.query<PrepaidRefund>(refundQuery + " AND f.id=$2", [live, id])).rows[0];
    if (!row) throw new PrepaidError("not_found");
    return row;
  }
  async function requireOwner(id: string) {
    const o = (
      await pool.query<{ user_id: string }>("SELECT user_id FROM prepaid_order WHERE live=$1 AND id=$2", [live, id])
    ).rows[0];
    if (!o) throw new PrepaidError("not_found");
    return o.user_id;
  }
  async function recordPayment(i: PrepaidPayment, grant: boolean) {
    const userId = await requireOwner(i.id);
    await transact(userId, async (c) => {
      const lot = (await lotById(c, i.id))!;
      if (
        lot.currency !== i.currency ||
        lot.amountCents !== i.amountCents ||
        (lot.customerId && lot.customerId !== i.customerId) ||
        (lot.sessionId && lot.sessionId !== i.sessionId) ||
        (lot.paymentIntentId && lot.paymentIntentId !== i.paymentIntentId)
      )
        throw new PrepaidError("conflict");
      if (lot.paid) return;
      await c.query(
        `UPDATE prepaid_order SET session_id=$2,intent_id=$3,
          confirmed_at=coalesce(confirmed_at,clock_timestamp()),
          paid_at=case when $4::boolean then clock_timestamp() else paid_at end,
          next_check_at=least(next_check_at,now()+interval '5 minutes') WHERE id=$1`,
        [i.id, i.sessionId, i.paymentIntentId, grant],
      );
      if (!grant) return;
      await addEntry(c, i.id, "grant", i.sessionId, BigInt(lot.pointsAtomic));
      await reconcileLot(c, i.id);
    });
  }
  return {
    async grantSubscriptionPeriods(input) {
      return transact(input.userId, async (c) => {
        await requireOpen(c, input.userId);
        await grantPeriods(c, live, input);
      });
    },
    async endSubscriptionGrants(input) {
      return transact(input.userId, async (c) => {
        await requireOpen(c, input.userId);
        await endGrants(c, live, input);
      });
    },
    async getSubscriptionAllowance(userId) {
      return subscriptionAllowance(pool, live, userId, clock?.());
    },
    async eraseAnswers(userId) {
      await transact(userId, async (c) => {
        await c.query("INSERT INTO prepaid_closed_wallet(live,owner_key) VALUES ($1,$2) ON CONFLICT DO NOTHING", [
          live,
          ownerKey(userId),
        ]);
        const released = await c.query<{ id: string }>(
          "UPDATE prepaid_run SET state='released' WHERE live=$1 AND user_id=$2 AND state='held' RETURNING id",
          [live, userId],
        );
        for (const run of released.rows) await reconcileRunLots(c, run.id);
        await c.query("UPDATE prepaid_run SET answer=NULL WHERE live=$1 AND user_id=$2 AND answer IS NOT NULL", [
          live,
          userId,
        ]);
      });
    },
    async claimReconciliation(limit) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new PrepaidError("invalid");
      const due = await pool.query<{ id: string }>(
        `WITH due AS (
        SELECT o.id FROM prepaid_order o WHERE o.live=$1 AND o.next_check_at<=now()
          AND (o.paid_at IS NOT NULL OR o.session_id IS NOT NULL OR o.created_at>now()-interval '48 hours')
        ORDER BY o.next_check_at,o.id LIMIT $2 FOR UPDATE SKIP LOCKED)
        UPDATE prepaid_order o SET next_check_at=clock_timestamp() + CASE
          WHEN EXISTS (SELECT 1 FROM prepaid_refund f WHERE f.order_id=o.id AND f.state='pending')
            OR EXISTS (SELECT 1 FROM prepaid_adjustment a WHERE a.order_id=o.id AND a.state='pending')
            OR (o.paid_at IS NULL AND (o.confirmed_at IS NOT NULL OR o.created_at>now()-interval '48 hours'))
          THEN interval '5 minutes' ELSE interval '1 day' END FROM due WHERE due.id=o.id RETURNING o.id`,
        [live, limit],
      );
      if (!due.rows.length) return [];
      const lots = await pool.query<Lot>(lotQuery + " AND o.id=ANY($2::uuid[])", [live, due.rows.map((x) => x.id)]);
      return lots.rows.map(toOrder);
    },
    async createOrder(i) {
      if (!validUnits(i.pointsAtomic) || !validCents(i.amountCents) || !/^[a-z]{3}$/.test(i.currency))
        throw new PrepaidError("invalid");
      return transact(i.userId, async (c) => {
        await requireOpen(c, i.userId);
        const priceVersion = i.priceVersion ?? "v1";
        await c.query(
          `INSERT INTO prepaid_order(live,user_id,request_key,currency,amount_cents,points,customer_id,price_version)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (live,user_id,request_key) DO NOTHING`,
          [
            live,
            i.userId,
            i.key,
            i.currency,
            i.amountCents,
            String(i.pointsAtomic),
            i.customerId ?? null,
            priceVersion,
          ],
        );
        const lot = (await c.query<Lot>(lotQuery + " AND o.user_id=$2 AND o.request_key=$3", [live, i.userId, i.key])).rows[0];
        if (
          !lot ||
          lot.priceVersion !== priceVersion ||
          lot.currency !== i.currency ||
          lot.amountCents !== i.amountCents ||
          BigInt(lot.pointsAtomic) !== i.pointsAtomic ||
          lot.customerId !== (i.customerId ?? null)
        )
          throw new PrepaidError("conflict");
        return toOrder(lot);
      });
    },
    async getOrderByKey(userId, key) {
      const lot = (await pool.query<Lot>(lotQuery + " AND o.user_id=$2 AND o.request_key=$3", [live, userId, key]))
        .rows[0];
      return lot ? toOrder(lot) : null;
    },
    async getOrder(userId, id) {
      const lot = await lotById(pool, id);
      return lot?.userId === userId ? toOrder(lot) : null;
    },
    async findOrder(id) {
      const lot = await lotById(pool, id);
      return lot ? toOrder(lot) : null;
    },
    async findOrderByIntent(intent) {
      const lot = (await pool.query<Lot>(lotQuery + " AND o.intent_id=$2", [live, intent])).rows[0];
      return lot ? toOrder(lot) : null;
    },
    async markCheckoutExpired(id) {
      await pool.query(
        "UPDATE prepaid_order SET next_check_at='infinity' WHERE live=$1 AND id=$2 AND paid_at IS NULL AND confirmed_at IS NULL",
        [live, id],
      );
    },
    async bindCheckout(userId, id, sessionId) {
      return transact(userId, async (c) => {
        const lot = await lotById(c, id);
        if (!lot || lot.userId !== userId) throw new PrepaidError("not_found");
        if (lot.sessionId && lot.sessionId !== sessionId) throw new PrepaidError("conflict");
        await c.query("UPDATE prepaid_order SET session_id=$2 WHERE id=$1", [id, sessionId]);
      });
    },
    confirmPayment: (receipt) => recordPayment(receipt, false),
    fulfill: (receipt) => recordPayment(receipt, true),
    async balances(userId) {
      // Read-only admin projection. Never expire reservations, return run text or load refunds.
      return transact(userId, async (c) => {
        const lots = await userLots(c, userId);
        const grants = await grantBalances(c, live, userId, clock?.(), true);
        const { balance, usable, monthlyAvailable } = walletTotals(lots, grants);
        return {
          subscriptionAtomic: String(monthlyAvailable), purchasedAtomic: String(usable - monthlyAvailable),
          heldAtomic: String(balance - usable), expiresAt: grants.find((grant) => grant.active)?.end ?? null,
        };
      });
    },
    async summary(userId) {
      return transact(userId, async (c) => {
        await expire(c, userId);
        const lots = await userLots(c, userId);
        const grants = await grantBalances(c, live, userId, clock?.(), true);
        const { balance, usable, monthlyAvailable } = walletTotals(lots, grants);
        const runs = (
          await c.query<PrepaidRun>(
            `SELECT ${runCols} FROM prepaid_run WHERE live=$1 AND user_id=$2 ORDER BY created_at DESC,id DESC LIMIT 20`,
            [live, userId],
          )
        ).rows;
        const refunds = (
          await c.query<PrepaidRefund>(
            refundQuery +
              ` AND f.user_id=$2 AND (f.state='pending' OR f.id IN (
              SELECT id FROM prepaid_refund WHERE live=$1 AND user_id=$2 ORDER BY created_at DESC,id DESC LIMIT 20
            )) ORDER BY f.created_at DESC,f.id DESC`,
            [live, userId],
          )
        ).rows;
        // Purchased credits do not expire. Older lots must remain discoverable while a customer
        // can still refund them or needs to check the outcome of their refund.
        const refundOrderIds = new Set(refunds.map((refund) => refund.orderId));
        const orders = lots
          .map(toOrder)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
          .filter((order, index) => index < 50 || order.refundableCents > 0 || refundOrderIds.has(order.id));
        return {
          subscriptionAvailableAtomic: String(monthlyAvailable),
          subscriptionGrants: grants
            .filter((g) => g.active)
            .map(({ id: _id, held: _held, active: _active, ...grant }) => grant),
          balanceAtomic: String(balance),
          availableAtomic: String(usable),
          heldAtomic: String(balance - usable),
          orders,
          runs,
          refunds,
        };
      });
    },
    async activity(userId) {
      return transact(userId, async (c) => {
        await expire(c, userId);
        const purchaseActivity = (
          await c.query<{ id: string; kind: string; amountAtomic: string; at: Date }>(
            `SELECT l.id,l.kind,l.units AS "amountAtomic",l.created_at AS at FROM prepaid_ledger l JOIN prepaid_order o ON o.id=l.order_id WHERE o.live=$1 AND o.user_id=$2 ORDER BY l.created_at DESC,l.id DESC LIMIT 50`,
            [live, userId],
          )
        ).rows;
        return [...purchaseActivity, ...(await subscriptionActivity(c, live, userId, clock?.()))]
          .sort((a, b) => +b.at - +a.at || b.id.localeCompare(a.id))
          .slice(0, 50)
          .map((r) => ({ ...r, at: r.at.toISOString() }));
      });
    },
    async getRun(userId, key) {
      return transact(userId, async (c) => {
        await expire(c, userId);
        return (
          (
            await c.query<PrepaidRun>(
              `SELECT ${runCols} FROM prepaid_run WHERE live=$1 AND user_id=$2 AND request_key=$3`,
              [live, userId, key],
            )
          ).rows[0] ?? null
        );
      });
    },
    async reserveRun(i) {
      if (!validUnits(i.maxAtomic) || (i.allowPartial && i.funding !== "subscription"))
        throw new PrepaidError("invalid");
      return transact(i.userId, async (c) => {
        await requireOpen(c, i.userId);
        await expire(c, i.userId);
        const existing = (
          await c.query<PrepaidRun & { maximum: string }>(
            `SELECT ${runCols},maximum FROM prepaid_run WHERE live=$1 AND user_id=$2 AND request_key=$3`,
            [live, i.userId, i.key],
          )
        ).rows[0];
        if (existing) {
          if (existing.digest !== i.digest) throw new PrepaidError("conflict");
          const { maximum, ...run } = existing;
          return { created: false, run, ...(i.allowPartial ? { reservedAtomic: maximum } : {}) };
        }
        const grants = await grantBalances(c, live, i.userId, clock?.());
        const monthlyAvailable = grants.reduce((sum, g) => sum + BigInt(g.availableAtomic), 0n);
        const maximum = i.allowPartial ? min(monthlyAvailable, i.maxAtomic) : i.maxAtomic;
        if (maximum === 0n) throw new PrepaidError("insufficient");
        const lots = i.funding === "subscription" || monthlyAvailable >= maximum ? [] : await userLots(c, i.userId);
        if (lots.some((l) => l.disputed)) throw new PrepaidError("disputed");
        const { rows } = await c.query<PrepaidRun>(
          `INSERT INTO prepaid_run(live,user_id,request_key,digest,maximum,quote) VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${runCols}`,
          [live, i.userId, i.key, i.digest, String(maximum), i.quote],
        );
        const run = rows[0]!;
        let remaining = maximum,
          sequence = 0;
        for (const grant of grants) {
          const take = min(BigInt(grant.availableAtomic), remaining);
          if (take === 0n) continue;
          await c.query(
            "INSERT INTO prepaid_subscription_allocation(run_id,grant_id,reserved,sequence) VALUES ($1,$2,$3,$4)",
            [run.id, grant.id, String(take), sequence++],
          );
          remaining -= take;
          if (!remaining) break;
        }
        for (const lot of lots) {
          const take = min(available(lot), remaining);
          if (take <= 0n) continue;
          await c.query("INSERT INTO prepaid_run_lot(run_id,order_id,units,sequence) VALUES ($1,$2,$3,$4)", [
            run.id,
            lot.id,
            String(take),
            sequence++,
          ]);
          remaining -= take;
          if (!remaining) break;
        }
        if (remaining) throw new PrepaidError("insufficient");
        return { created: true, run, ...(i.allowPartial ? { reservedAtomic: String(maximum) } : {}) };
      });
    },
    async settleRun(i) {
      if (i.costAtomic < 0n) throw new PrepaidError("invalid");
      return transact(i.userId, async (c) => {
        await expire(c, i.userId);
        const run = await runById(c, i.userId, i.id);
        if (run.state !== "held") return run;
        const result = await c.query<PrepaidRun>(
          `UPDATE prepaid_run SET state='settled', charged=LEAST(maximum,$2::numeric),answer=$3,receipt=$4,receipt_key=$5
          WHERE id=$1 AND state='held' AND deadline>clock_timestamp() RETURNING ${runCols}`,
          [i.id, String(i.costAtomic), i.answer, i.receipt, i.receiptKey ?? null],
        );
        const settled = result.rows[0];
        if (!settled) {
          await expire(c, i.userId);
          return runById(c, i.userId, i.id);
        }
        const lots = (
          await c.query<{ order_id: string; units: string }>(
            "SELECT order_id,units FROM prepaid_run_lot WHERE run_id=$1 ORDER BY sequence",
            [i.id],
          )
        ).rows;
        const grants = (
          await c.query<{ grant_id: string; reserved: string }>(
            "SELECT grant_id,reserved FROM prepaid_subscription_allocation WHERE run_id=$1 ORDER BY sequence",
            [i.id],
          )
        ).rows;
        let remaining = BigInt(settled.chargedAtomic);
        for (const grant of grants) {
          const take = min(remaining, BigInt(grant.reserved));
          await c.query(
            `UPDATE prepaid_subscription_allocation SET charged=$3,settled_at=COALESCE($4::timestamptz,clock_timestamp())
            WHERE run_id=$1 AND grant_id=$2`,
            [i.id, grant.grant_id, String(take), clock?.()],
          );
          remaining -= take;
        }
        for (const lot of lots) {
          const take = min(remaining, BigInt(lot.units));
          await addEntry(c, lot.order_id, "consumption", i.id, -take);
          remaining -= take;
        }
        await reconcileRunLots(c, i.id);
        return settled;
      });
    },
    async releaseRun(userId, id) {
      return transact(userId, async (c) => {
        const run = await runById(c, userId, id);
        if (run.state !== "held") return run;
        const result = await c.query<PrepaidRun>(
          `UPDATE prepaid_run SET state='released' WHERE id=$1 RETURNING ${runCols}`,
          [id],
        );
        await reconcileRunLots(c, id);
        return result.rows[0]!;
      });
    },
    async recoverExpiredRuns(limit = 100) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new PrepaidError("invalid");
      const { rows } = await pool.query<{ user_id: string; id: string }>(
        "SELECT user_id,id FROM prepaid_run WHERE live=$1 AND state='held' AND deadline<=clock_timestamp() ORDER BY deadline LIMIT $2",
        [live, limit],
      );
      let expired = 0;
      for (const row of rows)
        expired += await transact(row.user_id, async (c) => {
          const result = await c.query(
            "UPDATE prepaid_run SET state='released' WHERE id=$1 AND state='held' AND deadline<=clock_timestamp()",
            [row.id],
          );
          if (result.rowCount) await reconcileRunLots(c, row.id);
          return result.rowCount ?? 0;
        });
      return expired;
    },
    async reserveRefund(i) {
      if (!validCents(i.amountCents)) throw new PrepaidError("invalid");
      return transact(i.userId, async (c) => {
        await requireOpen(c, i.userId);
        await expire(c, i.userId);
        const previous = (
          await c.query<PrepaidRefund>(refundQuery + " AND f.user_id=$2 AND f.request_key=$3", [live, i.userId, i.key])
        ).rows[0];
        if (previous) {
          if (previous.orderId !== i.orderId || previous.amountCents !== i.amountCents)
            throw new PrepaidError("conflict");
          return previous;
        }
        const lot = await lotById(c, i.orderId);
        if (!lot || lot.userId !== i.userId) throw new PrepaidError("not_found");
        if (lot.isolated || lot.disputed) throw new PrepaidError("disputed");
        if (lot.hasRefund) throw new PrepaidError("conflict");
        if (!lot.paid || toOrder(lot).refundableCents < i.amountCents) throw new PrepaidError("insufficient");
        const prior = BigInt(lot.refunded) + BigInt(lot.externalCents);
        const pts = BigInt(lot.pointsAtomic),
          cents = BigInt(lot.amountCents);
        const cumulative = ((prior + BigInt(i.amountCents)) * pts) / cents;
        const netDebited = BigInt(lot.refundDebited) + BigInt(lot.externalDebited);
        const units = cumulative > netDebited ? cumulative - netDebited : 0n;
        const result = await c.query<{ id: string }>(
          `INSERT INTO prepaid_refund(live,user_id,order_id,request_key,amount_cents,units)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [live, i.userId, i.orderId, i.key, i.amountCents, String(units)],
        );
        await c.query(
          "UPDATE prepaid_order SET next_check_at=LEAST(next_check_at,now()+interval '5 minutes') WHERE id=$1",
          [i.orderId],
        );
        return refundById(c, result.rows[0]!.id);
      });
    },
    async getRefundByStripeId(stripeRefundId) {
      return (
        (await pool.query<PrepaidRefund>(refundQuery + " AND f.stripe_id=$2", [live, stripeRefundId])).rows[0] ?? null
      );
    },
    async getRefund(userId, id) {
      return (
        (await pool.query<PrepaidRefund>(refundQuery + " AND f.user_id=$2 AND f.id=$3", [live, userId, id])).rows[0] ??
        null
      );
    },
    async pendingRefunds(userId, orderId) {
      return (
        await pool.query<PrepaidRefund>(
          refundQuery + " AND f.user_id=$2 AND f.order_id=$3 AND f.state='pending' ORDER BY f.created_at",
          [live, userId, orderId],
        )
      ).rows;
    },
    async finishRefund(i) {
      const observed = await refundById(pool, i.id);
      await transact(observed.userId, async (c) => {
        const local = await refundById(c, i.id);
        if (
          (local.stripeRefundId && i.stripeRefundId !== local.stripeRefundId) ||
          (!i.stripeRefundId && i.state !== "failed")
        )
          throw new PrepaidError("conflict");
        if (local.state === "failed") return;
        if (local.state === "succeeded" && i.state !== "failed") return;
        if (i.stripeRefundId) {
          await bindRemoteRefund(c, i.stripeRefundId);
          const adjustment = await c.query("SELECT 1 FROM prepaid_adjustment WHERE live=$1 AND external_id=$2", [
            live,
            i.stripeRefundId,
          ]);
          if (adjustment.rowCount) throw new PrepaidError("conflict");
        }
        const result = await c.query<{ units: string }>(
          "UPDATE prepaid_refund SET state=$2,stripe_id=$3 WHERE id=$1 RETURNING units",
          [i.id, i.state, i.stripeRefundId],
        );
        if (i.state === "succeeded") {
          await addEntry(c, local.orderId, "refund", i.id, -BigInt(result.rows[0]!.units));
        }
        if (local.state === "succeeded" && i.state === "failed") {
          await addEntry(c, local.orderId, "refund_return", i.id, BigInt(result.rows[0]!.units));
        }
        await reconcileLot(c, local.orderId);
      });
    },
    async hasKnownDispute(orderId) {
      const result = await pool.query(
        "SELECT 1 FROM prepaid_adjustment WHERE live=$1 AND order_id=$2 AND kind='dispute' LIMIT 1",
        [live, orderId],
      );
      return Boolean(result.rowCount);
    },
    async applyAdjustment(i) {
      if (!validCents(i.amountCents)) throw new PrepaidError("invalid");
      const order = i.orderId
        ? await lotById(pool, i.orderId)
        : (await pool.query<Lot>(lotQuery + " AND o.intent_id=$2", [live, i.paymentIntentId])).rows[0];
      if (!order) throw new PrepaidError("not_found");
      await transact(order.userId, async (c) => {
        const lot = (await lotById(c, order.id))!;
        if (lot.paymentIntentId && lot.paymentIntentId !== i.paymentIntentId) throw new PrepaidError("conflict");
        if (!lot.paymentIntentId)
          await c.query("UPDATE prepaid_order SET intent_id=$2 WHERE id=$1", [order.id, i.paymentIntentId]);
        await bindRemoteRefund(c, i.externalId);
        const internal = (await c.query<PrepaidRefund>(refundQuery + " AND f.stripe_id=$2", [live, i.externalId]))
          .rows[0];
        if (internal) throw new PrepaidError("conflict");
        const prior = (
          await c.query<{ order_id: string; kind: string; amount_cents: number; state: string }>(
            "SELECT order_id,kind,amount_cents,state FROM prepaid_adjustment WHERE live=$1 AND external_id=$2",
            [live, i.externalId],
          )
        ).rows[0];
        if (prior) {
          if (prior.order_id !== order.id || prior.amount_cents !== i.amountCents || prior.kind !== i.kind)
            throw new PrepaidError("conflict");
          if (prior.state === "failed" || (prior.state === "succeeded" && i.state !== "failed")) return;
          await c.query("UPDATE prepaid_adjustment SET state=$3 WHERE live=$1 AND external_id=$2", [
            live,
            i.externalId,
            i.state,
          ]);
        } else {
          await c.query(
            "INSERT INTO prepaid_adjustment(live,external_id,order_id,kind,amount_cents,state) VALUES ($1,$2,$3,$4,$5,$6)",
            [live, i.externalId, order.id, i.kind, i.amountCents, i.state],
          );
        }
        await c.query(
          "UPDATE prepaid_order SET next_check_at=LEAST(next_check_at,now()+interval '5 minutes') WHERE id=$1",
          [order.id],
        );
        await reconcileLot(c, order.id);
      });
    },
  };
}
