import { AsyncLocalStorage } from "node:async_hooks";
import type { DbClient, QueryValues, TxClient } from "@mastra/pg";

import { logWarn } from "../logging";
import { MASTRA_SCHEMA_NAME } from "./constants";

type Lease = { id: string; ownerToken: string };
const executing = new AsyncLocalStorage<Lease>();

export function withinAssistantRun<T>(lease: Lease, action: () => T): T {
  return executing.run(lease, action);
}

const liveRun = `FROM mastra.ag_ui_runs WHERE id = $1::bigint AND owner_token = $2::uuid
  AND status IN ('running', 'finalizing') AND lease_expires_at > clock_timestamp()`;

// Exact, side-effect-free lookups emitted by MemoryPG. A new SDK query shape,
// lock, function, mutation or additional statement uses the checked transaction.
const memoryTable = (table: string) => `"${MASTRA_SCHEMA_NAME}"."${table}"`;
const byThread = `SELECT * FROM ${memoryTable("mastra_threads")} WHERE id = $1`;
const simpleReads = new Set([
  byThread,
  byThread + ' AND "resourceId" = $2',
  `SELECT * FROM ${memoryTable("mastra_resources")} WHERE id = $1`,
  `SELECT * FROM ${memoryTable("mastra_observational_memory")} WHERE "lookupKey" = $1 ORDER BY "generationCount" DESC, "createdAt" ASC, id ASC LIMIT 1`,
]);

async function checkLease(tx: TxClient, lease: Lease) {
  // Bound a suspended client's idle lock to its remaining lease or a tighter
  // administrator timeout. SET LOCAL affects only this transaction.
  const row = await tx.oneOrNone(
    `SELECT set_config('idle_in_transaction_session_timeout',
         LEAST(GREATEST(1, CEIL(EXTRACT(EPOCH FROM lease_expires_at - clock_timestamp()) * 1000)),
           NULLIF(EXTRACT(EPOCH FROM current_setting('idle_in_transaction_session_timeout')::interval) * 1000, 0))::bigint::text, true)
       ${liveRun} FOR SHARE`,
    [lease.id, lease.ownerToken],
  );
  if (!row) throw new Error("Assistant history belongs to an expired run.");
}

/** Guard SDK writes in their transaction and verify recognized reads before releasing their results. */
export function assistantHistoryClient(writer: DbClient): DbClient {
  // pg removes its idle-client error listener while a client is checked out.
  // A backend timeout between SDK statements must fail the operation without
  // raising an unhandled EventEmitter error in the rest of this API process.
  const onConnectionError = (error: Error) =>
    logWarn("assistant_database_connection_interrupted", { error });
  writer.$pool.on("acquire", (client) => client.on("error", onConnectionError));
  writer.$pool.on("release", (_error, client) => client?.off("error", onConnectionError));

  function transaction<T>(
    action: (tx: TxClient) => Promise<T>,
    options?: Parameters<DbClient["tx"]>[1],
  ) {
    const lease = executing.getStore();
    return writer.tx(async (tx) => {
      if (lease) await checkLease(tx, lease);
      return action(tx);
    }, options);
  }
  function statement<T>(action: (db: Omit<TxClient, "batch">) => Promise<T>) {
    return executing.getStore() ? transaction(action) : action(writer);
  }
  async function oneOrNone<T>(sql: string, values?: QueryValues) {
    const lease = executing.getStore();
    if (!lease || !simpleReads.has(sql)) return statement((db) => db.oneOrNone<T>(sql, values));
    // A deleted/replaced run cannot reacquire this id and owner token. Withhold
    // both the result and SDK errors until the primary confirms this incarnation.
    try {
      return await writer.oneOrNone<T>(sql, values);
    } finally {
      if (!(await writer.oneOrNone(`SELECT id ${liveRun}`, [lease.id, lease.ownerToken]))) {
        throw new Error("Assistant history belongs to an expired run.");
      }
    }
  }
  function assertUnscoped() {
    // Manual connection access cannot share our checked transaction. MemoryPG
    // uses the DbClient statement/transaction methods for its memory operations.
    if (executing.getStore()) throw new Error("Assistant history requires a leased transaction.");
  }
  return {
    get $pool() {
      assertUnscoped();
      return writer.$pool;
    },
    connect() {
      assertUnscoped();
      return writer.connect();
    },
    tx: transaction,
    none: (sql, values) => statement((db) => db.none(sql, values)),
    query: (sql, values) => statement((db) => db.query(sql, values)),
    one: (sql, values) => statement((db) => db.one(sql, values)),
    oneOrNone,
    any: (sql, values) => statement((db) => db.any(sql, values)),
    many: (sql, values) => statement((db) => db.many(sql, values)),
    manyOrNone: (sql, values) => statement((db) => db.manyOrNone(sql, values)),
  };
}
