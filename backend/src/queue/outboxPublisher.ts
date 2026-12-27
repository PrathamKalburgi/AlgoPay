import { Queue, type ConnectionOptions, type JobsOptions } from "bullmq";
import { SETTLEMENT_QUEUE_NAME } from "./settlementQueue.js";

export const RECONCILIATION_QUEUE_NAME = "algopay-reconciliation";

export type OutboxTopic =
  | "reconcile-payment"
  | "reconcile-fulfillment"
  | "attest-settlement";

export type OutboxStatus = "PENDING" | "DISPATCHED" | "FAILED";

export interface OutboxJobRow {
  id: string;
  topic: OutboxTopic;
  job_key: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  last_error: string | null;
  next_attempt_at: Date;
  dispatched_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface OutboxInsertInput {
  topic: OutboxTopic;
  job_key: string;
  payload: Record<string, unknown>;
  next_attempt_at?: Date;
}

export interface OutboxPublishClient {
  publish(topic: OutboxTopic, jobId: string, payload: Record<string, unknown>): Promise<void>;
  close?(): Promise<void>;
}

export interface OutboxStore {
  enqueue(input: OutboxInsertInput): Promise<{ inserted: boolean; row: OutboxJobRow }>;
  pollAndDispatch(
    dispatcher: OutboxPublishClient,
    opts?: {
      batchSize?: number;
      maxAttempts?: number;
      baseBackoffMs?: number;
      maxBackoffMs?: number;
      now?: Date;
    },
  ): Promise<OutboxPublishSummary>;
  listAll?(): Promise<OutboxJobRow[]>;
}

export interface OutboxPublishSummary {
  claimed: number;
  dispatched: number;
  retried: number;
  failed: number;
}

export interface PgClientLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  release(): void;
}

export interface PgPoolLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  connect(): Promise<PgClientLike>;
}

/**
 * Deterministic BullMQ-safe jobId sanitizer (BullMQ forbids `:` in custom IDs).
 */
export function sanitizeOutboxJobId(jobKey: string): string {
  return jobKey.replace(/:/g, "_");
}

function computeBackoffMs(attempts: number, baseMs: number, maxMs: number): number {
  const exp = Math.min(attempts, 16);
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, exp - 1));
}

function mapOutboxRow(r: Record<string, unknown>): OutboxJobRow {
  const toDate = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));
  const toDateOrNull = (v: unknown): Date | null => (v == null ? null : toDate(v));
  const payload =
    r.payload && typeof r.payload === "object"
      ? (r.payload as Record<string, unknown>)
      : typeof r.payload === "string"
        ? (JSON.parse(r.payload) as Record<string, unknown>)
        : {};
  return {
    id: String(r.id),
    topic: String(r.topic) as OutboxTopic,
    job_key: String(r.job_key),
    payload,
    status: String(r.status) as OutboxStatus,
    attempts: Number(r.attempts ?? 0),
    last_error: r.last_error == null ? null : String(r.last_error),
    next_attempt_at: toDate(r.next_attempt_at),
    dispatched_at: toDateOrNull(r.dispatched_at),
    created_at: toDate(r.created_at),
    updated_at: toDate(r.updated_at),
  };
}

export class PostgresOutboxStore implements OutboxStore {
  constructor(private readonly pool: PgPoolLike) {}

  async enqueue(input: OutboxInsertInput): Promise<{ inserted: boolean; row: OutboxJobRow }> {
    const nextAttemptAt = input.next_attempt_at ?? new Date();
    const ins = await this.pool.query(
      `INSERT INTO outbox_jobs (topic, job_key, payload, status, next_attempt_at)
       VALUES ($1, $2, $3::jsonb, 'PENDING', $4)
       ON CONFLICT (job_key) DO NOTHING
       RETURNING *`,
      [input.topic, input.job_key, JSON.stringify(input.payload), nextAttemptAt],
    );
    if (ins.rows.length > 0) {
      return { inserted: true, row: mapOutboxRow(ins.rows[0]) };
    }
    const existing = await this.pool.query(
      `SELECT * FROM outbox_jobs WHERE job_key = $1`,
      [input.job_key],
    );
    if (!existing.rows[0]) {
      throw new Error(`Outbox conflict for job_key=${input.job_key} but row missing`);
    }
    return { inserted: false, row: mapOutboxRow(existing.rows[0]) };
  }

  async pollAndDispatch(
    dispatcher: OutboxPublishClient,
    opts: {
      batchSize?: number;
      maxAttempts?: number;
      baseBackoffMs?: number;
      maxBackoffMs?: number;
      leaseMs?: number;
      now?: Date;
    } = {},
  ): Promise<OutboxPublishSummary> {
    const batchSize = Math.min(Math.max(opts.batchSize ?? 25, 1), 200);
    const maxAttempts = opts.maxAttempts ?? 10;
    const baseBackoffMs = opts.baseBackoffMs ?? 1_000;
    const maxBackoffMs = opts.maxBackoffMs ?? 60_000;
    const leaseMs = opts.leaseMs ?? 30_000;
    const now = opts.now ?? new Date();
    const leaseUntil = new Date(now.getTime() + leaseMs);

    const summary: OutboxPublishSummary = {
      claimed: 0,
      dispatched: 0,
      retried: 0,
      failed: 0,
    };

    // Phase 1: Claim due rows in a short DB tx by leasing `next_attempt_at`,
    // then COMMIT and release the connection BEFORE any Redis/BullMQ network I/O.
    let claimedRows: OutboxJobRow[] = [];
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const res = await client.query(
        `SELECT * FROM outbox_jobs
         WHERE status = 'PENDING' AND next_attempt_at <= $1
         ORDER BY id ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED`,
        [now, batchSize],
      );
      claimedRows = res.rows.map(mapOutboxRow);
      if (claimedRows.length > 0) {
        await client.query(
          `UPDATE outbox_jobs
           SET next_attempt_at = $2,
               updated_at = $3
           WHERE id = ANY($1::bigint[])`,
          [claimedRows.map((r) => r.id), leaseUntil, now],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    summary.claimed = claimedRows.length;

    // Phase 2: Publish outside any DB transaction, then finalize each row with a short query.
    for (const job of claimedRows) {
      const sanitizedId = sanitizeOutboxJobId(job.job_key);
      try {
        await dispatcher.publish(job.topic, sanitizedId, job.payload);
        await this.pool.query(
          `UPDATE outbox_jobs
           SET status = 'DISPATCHED',
               dispatched_at = $2,
               last_error = NULL,
               updated_at = $2
           WHERE id = $1`,
          [job.id, now],
        );
        summary.dispatched += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const nextAttempts = job.attempts + 1;
        if (nextAttempts >= maxAttempts) {
          await this.pool.query(
            `UPDATE outbox_jobs
             SET status = 'FAILED',
                 attempts = $2,
                 last_error = $3,
                 updated_at = $4
             WHERE id = $1`,
            [job.id, nextAttempts, message, now],
          );
          summary.failed += 1;
        } else {
          const delayMs = computeBackoffMs(nextAttempts, baseBackoffMs, maxBackoffMs);
          const nextAttemptAt = new Date(now.getTime() + delayMs);
          await this.pool.query(
            `UPDATE outbox_jobs
             SET status = 'PENDING',
                 attempts = $2,
                 last_error = $3,
                 next_attempt_at = $4,
                 updated_at = $5
             WHERE id = $1`,
            [job.id, nextAttempts, message, nextAttemptAt, now],
          );
          summary.retried += 1;
        }
      }
    }

    return summary;
  }
}

export class InMemoryOutboxStore implements OutboxStore {
  private nextId = 1;
  private readonly rows: OutboxJobRow[] = [];
  private readonly byKey = new Map<string, OutboxJobRow>();

  async enqueue(input: OutboxInsertInput): Promise<{ inserted: boolean; row: OutboxJobRow }> {
    const existing = this.byKey.get(input.job_key);
    if (existing) {
      return { inserted: false, row: { ...existing, payload: { ...existing.payload } } };
    }
    const now = new Date();
    const row: OutboxJobRow = {
      id: String(this.nextId++),
      topic: input.topic,
      job_key: input.job_key,
      payload: { ...input.payload },
      status: "PENDING",
      attempts: 0,
      last_error: null,
      next_attempt_at: input.next_attempt_at ? new Date(input.next_attempt_at) : now,
      dispatched_at: null,
      created_at: now,
      updated_at: now,
    };
    this.rows.push(row);
    this.byKey.set(row.job_key, row);
    return { inserted: true, row: { ...row, payload: { ...row.payload } } };
  }

  async pollAndDispatch(
    dispatcher: OutboxPublishClient,
    opts: {
      batchSize?: number;
      maxAttempts?: number;
      baseBackoffMs?: number;
      maxBackoffMs?: number;
      now?: Date;
    } = {},
  ): Promise<OutboxPublishSummary> {
    const batchSize = Math.min(Math.max(opts.batchSize ?? 25, 1), 200);
    const maxAttempts = opts.maxAttempts ?? 10;
    const baseBackoffMs = opts.baseBackoffMs ?? 1_000;
    const maxBackoffMs = opts.maxBackoffMs ?? 60_000;
    const now = opts.now ?? new Date();

    const due = this.rows
      .filter((r) => r.status === "PENDING" && r.next_attempt_at.getTime() <= now.getTime())
      .slice(0, batchSize);

    const summary: OutboxPublishSummary = {
      claimed: due.length,
      dispatched: 0,
      retried: 0,
      failed: 0,
    };

    for (const job of due) {
      const sanitizedId = sanitizeOutboxJobId(job.job_key);
      try {
        await dispatcher.publish(job.topic, sanitizedId, { ...job.payload });
        job.status = "DISPATCHED";
        job.dispatched_at = now;
        job.last_error = null;
        job.updated_at = now;
        summary.dispatched += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        job.attempts += 1;
        job.last_error = message;
        job.updated_at = now;
        if (job.attempts >= maxAttempts) {
          job.status = "FAILED";
          summary.failed += 1;
        } else {
          const delayMs = computeBackoffMs(job.attempts, baseBackoffMs, maxBackoffMs);
          job.next_attempt_at = new Date(now.getTime() + delayMs);
          summary.retried += 1;
        }
      }
    }

    return summary;
  }

  async listAll(): Promise<OutboxJobRow[]> {
    return this.rows.map((r) => ({ ...r, payload: { ...r.payload } }));
  }
}

export class BullMqOutboxDispatcher implements OutboxPublishClient {
  public readonly reconciliationQueue: Queue<Record<string, unknown>>;
  public readonly settlementQueue: Queue<Record<string, unknown>>;

  constructor(connection: ConnectionOptions) {
    const defaultJobOptions: JobsOptions = {
      attempts: 5,
      backoff: { type: "exponential", delay: 2_000 },
      removeOnComplete: { age: 86_400, count: 5_000 },
      removeOnFail: false,
    };
    this.reconciliationQueue = new Queue<Record<string, unknown>>(RECONCILIATION_QUEUE_NAME, {
      connection,
      defaultJobOptions,
    });
    this.settlementQueue = new Queue<Record<string, unknown>>(SETTLEMENT_QUEUE_NAME, {
      connection,
      defaultJobOptions,
    });
  }

  async publish(
    topic: OutboxTopic,
    jobId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (topic === "attest-settlement") {
      await this.settlementQueue.add(topic, payload, { jobId });
      return;
    }
    if (topic === "reconcile-payment" || topic === "reconcile-fulfillment") {
      await this.reconciliationQueue.add(topic, payload, { jobId });
      return;
    }
    throw new Error(`Unsupported outbox topic: ${String(topic)}`);
  }

  async close(): Promise<void> {
    await Promise.all([this.reconciliationQueue.close(), this.settlementQueue.close()]);
  }
}

export interface OutboxPublisherOptions {
  store: OutboxStore;
  dispatcher: OutboxPublishClient;
  pollIntervalMs?: number;
  batchSize?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  logger?: {
    info(obj: unknown, msg?: string): void;
    warn(obj: unknown, msg?: string): void;
    error(obj: unknown, msg?: string): void;
  };
}

export class OutboxPublisher {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly opts: OutboxPublisherOptions) {}

  async publishBatch(now?: Date): Promise<OutboxPublishSummary> {
    if (this.running) {
      return { claimed: 0, dispatched: 0, retried: 0, failed: 0 };
    }
    this.running = true;
    try {
      const summary = await this.opts.store.pollAndDispatch(this.opts.dispatcher, {
        batchSize: this.opts.batchSize,
        maxAttempts: this.opts.maxAttempts,
        baseBackoffMs: this.opts.baseBackoffMs,
        maxBackoffMs: this.opts.maxBackoffMs,
        now,
      });
      if (summary.claimed > 0) {
        this.opts.logger?.info(summary, "outbox batch processed");
      }
      return summary;
    } catch (err) {
      this.opts.logger?.error({ err }, "outbox poll failed");
      return { claimed: 0, dispatched: 0, retried: 0, failed: 0 };
    } finally {
      this.running = false;
    }
  }

  start(): void {
    if (this.timer) return;
    const interval = this.opts.pollIntervalMs ?? 2_000;
    this.timer = setInterval(() => {
      void this.publishBatch();
    }, interval);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
