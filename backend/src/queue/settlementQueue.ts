import crypto from "node:crypto";
import { Queue, type ConnectionOptions, type JobsOptions } from "bullmq";
import type { SettlementRow } from "../db/settlementRepo.js";

export const SETTLEMENT_QUEUE_NAME = "algopay-settlements";
export const SETTLEMENT_DLQ_NAME = "algopay-settlements-dlq";

export interface SettlementJobData {
  canonical_id: string;
  enqueuedAtSecs?: number;
}

/**
 * Collision-free, BullMQ-safe custom jobId (BullMQ forbids `:` in custom IDs).
 */
export function toBullMqJobId(canonicalId: string): string {
  const digest = crypto.createHash("sha256").update(canonicalId, "utf8").digest("hex");
  return `settle_${digest}`;
}

export const DEFAULT_SETTLEMENT_JOB_OPTS: JobsOptions = {
  attempts: 5,
  backoff: {
    type: "exponential",
    delay: 2000,
  },
  removeOnComplete: { age: 86_400, count: 5_000 },
  removeOnFail: false,
};

export interface SettlementQueueClient {
  enqueue(row: Pick<SettlementRow, "canonical_id">): Promise<{ jobId: string }>;
  close(): Promise<void>;
}

export class BullMqSettlementQueue implements SettlementQueueClient {
  public readonly queue: Queue<SettlementJobData>;
  public readonly dlq: Queue<SettlementJobData & { reason?: string }>;

  constructor(connection: ConnectionOptions) {
    this.queue = new Queue<SettlementJobData>(SETTLEMENT_QUEUE_NAME, {
      connection,
      defaultJobOptions: DEFAULT_SETTLEMENT_JOB_OPTS,
    });
    this.dlq = new Queue<SettlementJobData & { reason?: string }>(SETTLEMENT_DLQ_NAME, {
      connection,
      defaultJobOptions: { removeOnComplete: false, removeOnFail: false },
    });
  }

  async enqueue(row: Pick<SettlementRow, "canonical_id">): Promise<{ jobId: string }> {
    const jobId = toBullMqJobId(row.canonical_id);
    await this.queue.add(
      "settle",
      {
        canonical_id: row.canonical_id,
        enqueuedAtSecs: Math.floor(Date.now() / 1000),
      },
      {
        ...DEFAULT_SETTLEMENT_JOB_OPTS,
        jobId,
      },
    );
    return { jobId };
  }

  async moveToDlq(data: SettlementJobData, reason: string): Promise<void> {
    await this.dlq.add("dead_letter", { ...data, reason }, { jobId: `dlq_${toBullMqJobId(data.canonical_id)}` });
  }

  async close(): Promise<void> {
    await Promise.all([this.queue.close(), this.dlq.close()]);
  }
}

/**
 * In-process dev/test queue wrapper that invokes a handler asynchronously (or synchronously in tests).
 */
export class InlineSettlementQueue implements SettlementQueueClient {
  private readonly seenJobIds = new Set<string>();
  public readonly enqueued: Array<{ jobId: string; canonical_id: string }> = [];

  constructor(private readonly handler?: (data: SettlementJobData) => Promise<unknown>) {}

  async enqueue(row: Pick<SettlementRow, "canonical_id">): Promise<{ jobId: string }> {
    const jobId = toBullMqJobId(row.canonical_id);
    if (!this.seenJobIds.has(jobId)) {
      this.seenJobIds.add(jobId);
      const job: SettlementJobData = {
        canonical_id: row.canonical_id,
        enqueuedAtSecs: Math.floor(Date.now() / 1000),
      };
      this.enqueued.push({ jobId, canonical_id: row.canonical_id });
      if (this.handler) {
        setImmediate(() => {
          void this.handler?.(job).catch(() => {
            // handled by worker logic
          });
        });
      }
    }
    return { jobId };
  }

  async close(): Promise<void> {
    this.seenJobIds.clear();
  }
}
