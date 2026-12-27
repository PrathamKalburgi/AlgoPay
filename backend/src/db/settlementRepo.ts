import crypto from "node:crypto";
import type { APC2Credential } from "@algopayoracle/oracle-sdk";

export type SettlementStatus =
  | "queued"
  | "signing"
  | "submitting"
  | "confirmed"
  | "failed"
  | "dead_letter";

export interface SettlementRow {
  canonical_id: string;
  provider: string;
  payment_id: string;
  order_id: string | null;
  amount_minor: number;
  currency: string;
  action: string;
  metadata_hash: Buffer;
  lock_hash: Buffer;
  scheme_id: number | null;
  oracle_key_id: string | null;
  status: SettlementStatus;
  tx_id: string | null;
  apc2_json: APC2Credential | null;
  error_code: string | null;
  attempts: number;
  prunable_after: number | null;
  pruned_at: Date | null;
  created_at: Date;
  updated_at: Date;
  confirmed_at: Date | null;
}

export interface SettlementInsertInput {
  canonical_id: string;
  provider: string;
  payment_id: string;
  order_id?: string | null;
  amount_minor: number;
  currency: string;
  action: string;
  metadata_hash: Buffer | Uint8Array;
  scheme_id?: number | null;
  oracle_key_id?: string | null;
}

export interface SettlementUpdatePatch {
  status?: SettlementStatus;
  scheme_id?: number | null;
  oracle_key_id?: string | null;
  tx_id?: string | null;
  apc2_json?: APC2Credential | null;
  error_code?: string | null;
  attempts?: number;
  prunable_after?: number | null;
  pruned_at?: Date | null;
  confirmed_at?: Date | null;
}

export interface SettlementListFilters {
  limit?: number;
  offset?: number;
  status?: SettlementStatus;
  provider?: string;
}

export interface PgQueryLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export interface SettlementRepo {
  insertIdempotent(input: SettlementInsertInput): Promise<{ inserted: boolean; row: SettlementRow }>;
  updateStatus(canonicalId: string, patch: SettlementUpdatePatch): Promise<SettlementRow | null>;
  attachOrderIdIfNull(canonicalId: string, orderId: string): Promise<SettlementRow | null>;
  findByCanonicalId(canonicalId: string): Promise<SettlementRow | null>;
  findByOrderId(orderId: string): Promise<SettlementRow | null>;
  listRecent(filters?: SettlementListFilters): Promise<SettlementRow[]>;
  findPrunableLocks(nowSec: number, limit?: number): Promise<SettlementRow[]>;
  markPruned(lockHashes: Buffer[]): Promise<number>;
}

export function computeLockHashBuffer(canonicalId: string): Buffer {
  return crypto.createHash("sha256").update(canonicalId, "utf8").digest();
}

function mapPgRow(r: Record<string, unknown>): SettlementRow {
  const toBuf = (v: unknown): Buffer =>
    Buffer.isBuffer(v)
      ? v
      : v instanceof Uint8Array
        ? Buffer.from(v)
        : Buffer.from(String(v ?? ""), "hex");
  const toDate = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));
  const toDateOrNull = (v: unknown): Date | null => (v == null ? null : toDate(v));

  return {
    canonical_id: String(r.canonical_id),
    provider: String(r.provider),
    payment_id: String(r.payment_id),
    order_id: r.order_id == null ? null : String(r.order_id),
    amount_minor: Number(r.amount_minor),
    currency: String(r.currency).trim().toUpperCase(),
    action: String(r.action),
    metadata_hash: toBuf(r.metadata_hash),
    lock_hash: toBuf(r.lock_hash),
    scheme_id: r.scheme_id == null ? null : Number(r.scheme_id),
    oracle_key_id: r.oracle_key_id == null ? null : String(r.oracle_key_id),
    status: String(r.status) as SettlementStatus,
    tx_id: r.tx_id == null ? null : String(r.tx_id),
    apc2_json: (r.apc2_json as APC2Credential | null) ?? null,
    error_code: r.error_code == null ? null : String(r.error_code),
    attempts: Number(r.attempts ?? 0),
    prunable_after: r.prunable_after == null ? null : Number(r.prunable_after),
    pruned_at: toDateOrNull(r.pruned_at),
    created_at: toDate(r.created_at),
    updated_at: toDate(r.updated_at),
    confirmed_at: toDateOrNull(r.confirmed_at),
  };
}

export class PostgresSettlementRepo implements SettlementRepo {
  constructor(private readonly db: PgQueryLike) {}

  async insertIdempotent(
    input: SettlementInsertInput,
  ): Promise<{ inserted: boolean; row: SettlementRow }> {
    const metadataHash = Buffer.from(input.metadata_hash);
    const lockHash = computeLockHashBuffer(input.canonical_id);
    const currency = input.currency.toUpperCase();

    const ins = await this.db.query(
      `INSERT INTO settlements (
         canonical_id, provider, payment_id, order_id, amount_minor, currency,
         action, metadata_hash, lock_hash, scheme_id, oracle_key_id, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'queued')
       ON CONFLICT (canonical_id) DO NOTHING
       RETURNING *`,
      [
        input.canonical_id,
        input.provider,
        input.payment_id,
        input.order_id ?? null,
        input.amount_minor,
        currency,
        input.action,
        metadataHash,
        lockHash,
        input.scheme_id ?? null,
        input.oracle_key_id ?? null,
      ],
    );

    if (ins.rows.length > 0) {
      return { inserted: true, row: mapPgRow(ins.rows[0]) };
    }

    const existing = await this.findByCanonicalId(input.canonical_id);
    if (!existing) {
      throw new Error(`Settlement conflict for ${input.canonical_id} but row could not be loaded`);
    }
    return { inserted: false, row: existing };
  }

  async updateStatus(
    canonicalId: string,
    patch: SettlementUpdatePatch,
  ): Promise<SettlementRow | null> {
    const sets: string[] = ["updated_at = NOW()"];
    const params: unknown[] = [];

    const add = (col: string, val: unknown) => {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    };

    if (patch.status !== undefined) add("status", patch.status);
    if (patch.scheme_id !== undefined) add("scheme_id", patch.scheme_id);
    if (patch.oracle_key_id !== undefined) add("oracle_key_id", patch.oracle_key_id);
    if (patch.tx_id !== undefined) add("tx_id", patch.tx_id);
    if (patch.apc2_json !== undefined) {
      add("apc2_json", patch.apc2_json === null ? null : JSON.stringify(patch.apc2_json));
    }
    if (patch.error_code !== undefined) add("error_code", patch.error_code);
    if (patch.attempts !== undefined) add("attempts", patch.attempts);
    if (patch.prunable_after !== undefined) add("prunable_after", patch.prunable_after);
    if (patch.pruned_at !== undefined) add("pruned_at", patch.pruned_at);
    if (patch.confirmed_at !== undefined) add("confirmed_at", patch.confirmed_at);

    params.push(canonicalId);
    const res = await this.db.query(
      `UPDATE settlements SET ${sets.join(", ")} WHERE canonical_id = $${params.length} RETURNING *`,
      params,
    );
    return res.rows[0] ? mapPgRow(res.rows[0]) : null;
  }

  async attachOrderIdIfNull(
    canonicalId: string,
    orderId: string,
  ): Promise<SettlementRow | null> {
    const res = await this.db.query(
      `UPDATE settlements
       SET order_id = $2, updated_at = NOW()
       WHERE canonical_id = $1 AND order_id IS NULL
       RETURNING *`,
      [canonicalId, orderId],
    );
    return res.rows[0] ? mapPgRow(res.rows[0]) : null;
  }

  async findByCanonicalId(canonicalId: string): Promise<SettlementRow | null> {
    const res = await this.db.query(
      `SELECT * FROM settlements WHERE canonical_id = $1`,
      [canonicalId],
    );
    return res.rows[0] ? mapPgRow(res.rows[0]) : null;
  }

  async findByOrderId(orderId: string): Promise<SettlementRow | null> {
    const res = await this.db.query(
      `SELECT * FROM settlements WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [orderId],
    );
    return res.rows[0] ? mapPgRow(res.rows[0]) : null;
  }

  async listRecent(filters: SettlementListFilters = {}): Promise<SettlementRow[]> {
    const where: string[] = [];
    const params: unknown[] = [];

    if (filters.status) {
      params.push(filters.status);
      where.push(`status = $${params.length}`);
    }
    if (filters.provider) {
      params.push(filters.provider);
      where.push(`provider = $${params.length}`);
    }

    const limit = Math.min(Math.max(filters.limit ?? 25, 1), 100);
    const offset = Math.max(filters.offset ?? 0, 0);
    params.push(limit, offset);

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const res = await this.db.query(
      `SELECT * FROM settlements ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return res.rows.map(mapPgRow);
  }

  async findPrunableLocks(nowSec: number, limit = 100): Promise<SettlementRow[]> {
    const res = await this.db.query(
      `SELECT * FROM settlements
       WHERE status = 'confirmed'
         AND pruned_at IS NULL
         AND prunable_after IS NOT NULL
         AND prunable_after < $1
       ORDER BY prunable_after ASC
       LIMIT $2`,
      [nowSec, Math.min(Math.max(limit, 1), 500)],
    );
    return res.rows.map(mapPgRow);
  }

  async markPruned(lockHashes: Buffer[]): Promise<number> {
    if (lockHashes.length === 0) return 0;
    const res = await this.db.query(
      `UPDATE settlements
       SET pruned_at = NOW(), updated_at = NOW()
       WHERE lock_hash = ANY($1::bytea[])
         AND pruned_at IS NULL
       RETURNING canonical_id`,
      [lockHashes],
    );
    return res.rows.length;
  }
}

/**
 * Dev/test-only in-memory SettlementRepo mirroring Postgres ON CONFLICT semantics.
 */
export class InMemorySettlementRepo implements SettlementRepo {
  private readonly rows = new Map<string, SettlementRow>();

  async insertIdempotent(
    input: SettlementInsertInput,
  ): Promise<{ inserted: boolean; row: SettlementRow }> {
    const existing = this.rows.get(input.canonical_id);
    if (existing) {
      return { inserted: false, row: { ...existing } };
    }
    const now = new Date();
    const row: SettlementRow = {
      canonical_id: input.canonical_id,
      provider: input.provider,
      payment_id: input.payment_id,
      order_id: input.order_id ?? null,
      amount_minor: input.amount_minor,
      currency: input.currency.toUpperCase(),
      action: input.action,
      metadata_hash: Buffer.from(input.metadata_hash),
      lock_hash: computeLockHashBuffer(input.canonical_id),
      scheme_id: input.scheme_id ?? null,
      oracle_key_id: input.oracle_key_id ?? null,
      status: "queued",
      tx_id: null,
      apc2_json: null,
      error_code: null,
      attempts: 0,
      prunable_after: null,
      pruned_at: null,
      created_at: now,
      updated_at: now,
      confirmed_at: null,
    };
    this.rows.set(input.canonical_id, row);
    return { inserted: true, row: { ...row } };
  }

  async updateStatus(
    canonicalId: string,
    patch: SettlementUpdatePatch,
  ): Promise<SettlementRow | null> {
    const existing = this.rows.get(canonicalId);
    if (!existing) return null;
    const updated: SettlementRow = {
      ...existing,
      ...patch,
      updated_at: new Date(),
    };
    this.rows.set(canonicalId, updated);
    return { ...updated };
  }

  async attachOrderIdIfNull(
    canonicalId: string,
    orderId: string,
  ): Promise<SettlementRow | null> {
    const existing = this.rows.get(canonicalId);
    if (!existing || existing.order_id !== null) return null;
    const updated: SettlementRow = {
      ...existing,
      order_id: orderId,
      updated_at: new Date(),
    };
    this.rows.set(canonicalId, updated);
    return { ...updated };
  }

  async findByCanonicalId(canonicalId: string): Promise<SettlementRow | null> {
    const r = this.rows.get(canonicalId);
    return r ? { ...r } : null;
  }

  async findByOrderId(orderId: string): Promise<SettlementRow | null> {
    const matches = Array.from(this.rows.values())
      .filter((r) => r.order_id === orderId)
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
    return matches[0] ? { ...matches[0] } : null;
  }

  async listRecent(filters: SettlementListFilters = {}): Promise<SettlementRow[]> {
    let items = Array.from(this.rows.values());
    if (filters.status) items = items.filter((r) => r.status === filters.status);
    if (filters.provider) items = items.filter((r) => r.provider === filters.provider);
    items.sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
    const offset = Math.max(filters.offset ?? 0, 0);
    const limit = Math.min(Math.max(filters.limit ?? 25, 1), 100);
    return items.slice(offset, offset + limit).map((r) => ({ ...r }));
  }

  async findPrunableLocks(nowSec: number, limit = 100): Promise<SettlementRow[]> {
    return Array.from(this.rows.values())
      .filter(
        (r) =>
          r.status === "confirmed" &&
          r.pruned_at === null &&
          r.prunable_after !== null &&
          r.prunable_after < nowSec,
      )
      .sort((a, b) => (a.prunable_after ?? 0) - (b.prunable_after ?? 0))
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async markPruned(lockHashes: Buffer[]): Promise<number> {
    const targets = new Set(lockHashes.map((b) => b.toString("hex")));
    let count = 0;
    const now = new Date();
    for (const [id, row] of this.rows.entries()) {
      if (row.pruned_at === null && targets.has(row.lock_hash.toString("hex"))) {
        this.rows.set(id, { ...row, pruned_at: now, updated_at: now });
        count += 1;
      }
    }
    return count;
  }
}
