import { pool } from "@northwind/db";
import type { BaseEvent } from "@ag-ui/client";

export type AgentRunStatus =
  | "running"
  | "finalizing"
  | "completed"
  | "failed"
  | "stopped"
  | "interrupted";

export type AgentRunRecord = {
  id: string;
  runId: string;
  ownerToken: string;
};

export type StartedAgentRun = AgentRunRecord & {
  parentRunId: string | null;
};

export type StoredAgentEvent = {
  id: string;
  sequence: number;
  event: BaseEvent;
};

export type StoredThreadEvent = StoredAgentEvent & {
  runId: string;
  runStatus: AgentRunStatus;
};

export type AgentRunHeartbeat = {
  stopRequested: boolean;
};

export type CanonicalThreadDeletion = {
  threadId: string;
  remove: () => Promise<void>;
};

export type DeleteAgentThreadHistoryResult = {
  active: boolean;
  deletedRunCount: number;
};

export interface AgentRunStore {
  beginFinalization(record: AgentRunRecord): Promise<AgentRunHeartbeat | null>;
  claimExpiredRun(input: {
    threadId: string;
    ownerToken: string;
    leaseMs: number;
  }): Promise<(AgentRunRecord & AgentRunHeartbeat) | null>;
  startRun(input: {
    canonicalThreadId?: string;
    threadId: string;
    runId: string;
    agentId: string;
    ownerToken: string;
    leaseMs: number;
  }): Promise<StartedAgentRun | null>;
  appendEvent(input: {
    runRecordId: string;
    ownerToken: string;
    sequence: number;
    event: BaseEvent;
  }): Promise<boolean>;
  heartbeat(input: {
    runRecordId: string;
    ownerToken: string;
    leaseMs: number;
  }): Promise<AgentRunHeartbeat | null>;
  finishRun(input: {
    runRecordId: string;
    ownerToken: string;
    expectedStatus: "running" | "finalizing";
    status: Exclude<AgentRunStatus, "running" | "finalizing">;
  }): Promise<boolean>;
  requestStop(input: {
    threadId: string;
    runId?: string;
  }): Promise<{ runId: string } | null>;
  findActiveRun(threadId: string): Promise<{ runId: string } | null>;
  loadRunEvents(runRecordId: string): Promise<StoredAgentEvent[]>;
  loadThreadEvents(
    threadId: string,
    afterEventId?: string,
  ): Promise<StoredThreadEvent[]>;
  deleteThreadHistory(
    threadId: string,
    canonical?: CanonicalThreadDeletion,
  ): Promise<DeleteAgentThreadHistoryResult>;
}

function decodeEvent(value: unknown): BaseEvent {
  const decoded = typeof value === "string" ? JSON.parse(value) : value;
  if (!decoded || typeof decoded !== "object") {
    throw new Error("Stored AG-UI event is invalid.");
  }
  return decoded as BaseEvent;
}

/**
 * PostgreSQL persistence for CopilotKit's AgentRunner contract.
 *
 * The caller supplies a user-scoped, non-reversible thread key. This store
 * never sees or persists authentication material. All schema changes are owned
 * by the reviewed database migrations; runtime requests perform DML only.
 */
export class PostgresAgentRunStore implements AgentRunStore {
  constructor(private readonly database = pool) {}

  // Serialize the last accepted stop with the terminal disposition. The owner
  // keeps its lease while terminal events and any pending memory work settle.
  async beginFinalization(record: AgentRunRecord): Promise<AgentRunHeartbeat | null> {
    const result = await this.database.query<{ stop_requested: boolean }>(
      `UPDATE mastra.ag_ui_runs
          SET status = 'finalizing',
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $1::bigint
          AND owner_token = $2::uuid
          AND status = 'running'
      RETURNING stop_requested`,
      [record.id, record.ownerToken],
    );
    const row = result.rows[0];
    return row ? { stopRequested: row.stop_requested } : null;
  }

  async claimExpiredRun(input: {
    threadId: string;
    ownerToken: string;
    leaseMs: number;
  }): Promise<(AgentRunRecord & AgentRunHeartbeat) | null> {
    const result = await this.database.query<{
      id: string;
      run_id: string;
      owner_token: string;
      stop_requested: boolean;
    }>(
      `UPDATE mastra.ag_ui_runs
          SET status = 'finalizing',
              owner_token = $2::uuid,
              lease_expires_at = CURRENT_TIMESTAMP + ($3::double precision * INTERVAL '1 millisecond'),
              updated_at = CURRENT_TIMESTAMP
        WHERE id = (
          SELECT id
            FROM mastra.ag_ui_runs
           WHERE thread_id = $1
             AND status IN ('running', 'finalizing')
             AND lease_expires_at <= CURRENT_TIMESTAMP
           ORDER BY id DESC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
        )
      RETURNING id::text, run_id, owner_token::text, stop_requested`,
      [input.threadId, input.ownerToken, input.leaseMs],
    );
    const row = result.rows[0];
    return row
      ? {
          id: row.id,
          runId: row.run_id,
          ownerToken: row.owner_token,
          stopRequested: row.stop_requested,
        }
      : null;
  }

  async startRun(input: {
    canonicalThreadId?: string;
    threadId: string;
    runId: string;
    agentId: string;
    ownerToken: string;
    leaseMs: number;
  }): Promise<StartedAgentRun | null> {
    const result = await this.database.query<{
      id: string;
      run_id: string;
      owner_token: string;
      parent_run_id: string | null;
    }>(
      `INSERT INTO mastra.ag_ui_runs (
         thread_id,
         run_id,
         parent_run_id,
         agent_id,
         status,
         owner_token,
         lease_expires_at
       )
       SELECT $1,
              $2,
              (
                SELECT run_id
                  FROM mastra.ag_ui_runs
                 WHERE thread_id = $1
                 ORDER BY id DESC
                 LIMIT 1
              ),
              $3,
              'running',
              $4::uuid,
              CURRENT_TIMESTAMP + ($5::double precision * INTERVAL '1 millisecond')
        WHERE pg_try_advisory_xact_lock(hashtextextended($1, 0))
          AND pg_try_advisory_xact_lock_shared(hashtextextended($6, 1))
       ON CONFLICT DO NOTHING
       RETURNING id::text, run_id, owner_token::text, parent_run_id`,
      [
        input.threadId,
        input.runId,
        input.agentId,
        input.ownerToken,
        input.leaseMs,
        input.canonicalThreadId ?? input.threadId,
      ],
    );
    const row = result.rows[0];
    return row
      ? {
          id: row.id,
          runId: row.run_id,
          ownerToken: row.owner_token,
          parentRunId: row.parent_run_id,
        }
      : null;
  }

  async appendEvent(input: {
    runRecordId: string;
    ownerToken: string;
    sequence: number;
    event: BaseEvent;
  }): Promise<boolean> {
    const result = await this.database.query<{ id: string }>(
      `INSERT INTO mastra.ag_ui_events (run_id, sequence, event)
       SELECT id, $3, $4::jsonb
         FROM mastra.ag_ui_runs
        WHERE id = $1::bigint
          AND owner_token = $2::uuid
          AND status IN ('running', 'finalizing')
       ON CONFLICT (run_id, sequence) DO NOTHING
       RETURNING id::text`,
      [
        input.runRecordId,
        input.ownerToken,
        input.sequence,
        JSON.stringify(input.event),
      ],
    );
    return result.rows.length === 1;
  }

  async heartbeat(input: {
    runRecordId: string;
    ownerToken: string;
    leaseMs: number;
  }): Promise<AgentRunHeartbeat | null> {
    const result = await this.database.query<{ stop_requested: boolean }>(
      `UPDATE mastra.ag_ui_runs
          SET lease_expires_at = CURRENT_TIMESTAMP + ($3::double precision * INTERVAL '1 millisecond'),
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $1::bigint
          AND owner_token = $2::uuid
          AND status IN ('running', 'finalizing')
      RETURNING stop_requested`,
      [input.runRecordId, input.ownerToken, input.leaseMs],
    );
    const row = result.rows[0];
    return row ? { stopRequested: row.stop_requested } : null;
  }

  async finishRun(input: {
    runRecordId: string;
    ownerToken: string;
    expectedStatus: "running" | "finalizing";
    status: Exclude<AgentRunStatus, "running" | "finalizing">;
  }): Promise<boolean> {
    const result = await this.database.query<{ id: string }>(
      `UPDATE mastra.ag_ui_runs
          SET status = $4,
              stop_requested = false,
              completed_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $1::bigint
          AND owner_token = $2::uuid
          AND status = $3
      RETURNING id::text`,
      [
        input.runRecordId,
        input.ownerToken,
        input.expectedStatus,
        input.status,
      ],
    );
    return result.rows.length === 1;
  }

  async requestStop(input: {
    threadId: string;
    runId?: string;
  }): Promise<{ runId: string } | null> {
    const result = await this.database.query<{ run_id: string }>(
      `UPDATE mastra.ag_ui_runs
          SET stop_requested = true,
              updated_at = CURRENT_TIMESTAMP
        WHERE thread_id = $1
          AND status = 'running'
          AND stop_requested = false
          AND lease_expires_at > CURRENT_TIMESTAMP
          AND ($2::text IS NULL OR run_id = $2)
      RETURNING run_id`,
      [input.threadId, input.runId ?? null],
    );
    const row = result.rows[0];
    return row ? { runId: row.run_id } : null;
  }

  async findActiveRun(threadId: string): Promise<{ runId: string } | null> {
    const result = await this.database.query<{ run_id: string }>(
      `SELECT run_id
         FROM mastra.ag_ui_runs
        WHERE thread_id = $1
          AND status IN ('running', 'finalizing')
          AND lease_expires_at > CURRENT_TIMESTAMP
        ORDER BY id DESC
        LIMIT 1`,
      [threadId],
    );
    const row = result.rows[0];
    return row ? { runId: row.run_id } : null;
  }

  async loadRunEvents(runRecordId: string): Promise<StoredAgentEvent[]> {
    const result = await this.database.query<{
      id: string;
      sequence: number;
      event: unknown;
    }>(
      `SELECT id::text, sequence, event
         FROM mastra.ag_ui_events
        WHERE run_id = $1::bigint
        ORDER BY sequence ASC`,
      [runRecordId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      sequence: row.sequence,
      event: decodeEvent(row.event),
    }));
  }

  async loadThreadEvents(
    threadId: string,
    afterEventId?: string,
  ): Promise<StoredThreadEvent[]> {
    const result = await this.database.query<{
      id: string;
      sequence: number;
      event: unknown;
      run_id: string;
      status: AgentRunStatus;
    }>(
      `SELECT event_row.id::text, event_row.sequence, event_row.event, run_row.run_id, run_row.status
         FROM mastra.ag_ui_events AS event_row
         JOIN mastra.ag_ui_runs AS run_row ON run_row.id = event_row.run_id
        WHERE run_row.thread_id = $1
          AND ($2::bigint IS NULL OR event_row.id > $2::bigint)
        ORDER BY event_row.id ASC`,
      [threadId, afterEventId ?? null],
    );
    return result.rows.map((row) => ({
      id: row.id,
      sequence: row.sequence,
      event: decodeEvent(row.event),
      runId: row.run_id,
      runStatus: row.status,
    }));
  }

  // Mastra's public deleteThread uses a separate connection from the shared writer pool.
  // Queue outside PostgreSQL so simultaneous deletions leave connections for SDK calls.
  private deletionSlots = 0;
  private deletionWaiters: (() => void)[] = [];

  async deleteThreadHistory(
    threadId: string,
    canonical?: CanonicalThreadDeletion,
  ): Promise<DeleteAgentThreadHistoryResult> {
    if (this.deletionSlots === 2) {
      await new Promise<void>((resolve) => this.deletionWaiters.push(resolve));
    } else {
      this.deletionSlots++;
    }
    try {
      return await this.deleteLockedThread(threadId, canonical);
    } finally {
      const next = this.deletionWaiters.shift();
      if (next) next();
      else this.deletionSlots--;
    }
  }

  private async deleteLockedThread(
    threadId: string,
    canonical?: CanonicalThreadDeletion,
  ): Promise<DeleteAgentThreadHistoryResult> {
    const client = await this.database.connect();
    try {
      await client.query("BEGIN");
      // Serialize new runs on this thread with deleting replay + canonical conversation state.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [threadId]);
      if (canonical) {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1))", [
          canonical.threadId,
        ]);
      }
      const active = await client.query(
        `SELECT 1
           FROM mastra.ag_ui_runs
          WHERE thread_id = $1
            AND status IN ('running', 'finalizing')
            AND lease_expires_at > CURRENT_TIMESTAMP
          LIMIT 1`,
        [threadId],
      );
      if (active.rowCount) {
        await client.query("COMMIT");
        return { active: true, deletedRunCount: 0 };
      }

      const deleted = await client.query(
        "DELETE FROM mastra.ag_ui_runs WHERE thread_id = $1",
        [threadId],
      );
      await canonical?.remove();
      await client.query("COMMIT");
      return { active: false, deletedRunCount: deleted.rowCount ?? 0 };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
