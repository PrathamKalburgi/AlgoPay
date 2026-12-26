/**
 * Atomic PostgresOrderStore backed by:
 *   UPDATE <table> SET consumed_at = NOW()
 *   WHERE order_id = $1 AND consumed_at IS NULL AND expires_at > NOW()
 *   RETURNING amount_minor, currency, action, metadata_hash_hex
 */

import { DEFAULT_ORDER_TTL_MS, type OrderRecord, type OrderStore } from "./types.js";

export interface PgQueryLike {
  query(sql: string, params: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export interface PostgresOrderStoreConfig {
  client: PgQueryLike;
  tableName?: string;
  ttlMs?: number;
}

const SAFE_TABLE_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export class PostgresOrderStore implements OrderStore {
  private readonly client: PgQueryLike;
  private readonly tableName: string;
  private readonly ttlMs: number;

  constructor(config: PostgresOrderStoreConfig) {
    const tableName = config.tableName ?? "orders";
    if (!SAFE_TABLE_RE.test(tableName)) {
      throw new Error(`Invalid Postgres table name: "${tableName}"`);
    }
    this.client = config.client;
    this.tableName = tableName;
    this.ttlMs = config.ttlMs ?? DEFAULT_ORDER_TTL_MS;
  }

  async set(orderId: string, record: OrderRecord, ttlMs?: number): Promise<void> {
    const effectiveTtl = ttlMs ?? this.ttlMs;
    await this.client.query(
      `INSERT INTO ${this.tableName} (order_id, amount_minor, currency, action, metadata_hash_hex, expires_at, consumed_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + ($6::bigint * INTERVAL '1 millisecond'), NULL)
       ON CONFLICT (order_id) DO UPDATE
         SET amount_minor = EXCLUDED.amount_minor,
             currency = EXCLUDED.currency,
             action = EXCLUDED.action,
             metadata_hash_hex = EXCLUDED.metadata_hash_hex,
             expires_at = EXCLUDED.expires_at,
             consumed_at = NULL`,
      [
        orderId,
        record.amount_minor,
        record.currency.toUpperCase(),
        record.action,
        record.metadata_hash_hex ?? null,
        effectiveTtl,
      ],
    );
  }

  async get(orderId: string): Promise<OrderRecord | null> {
    const res = await this.client.query(
      `SELECT amount_minor, currency, action, metadata_hash_hex
       FROM ${this.tableName}
       WHERE order_id = $1 AND consumed_at IS NULL AND expires_at > NOW()`,
      [orderId],
    );
    const row = res.rows[0];
    return row ? mapRow(row) : null;
  }

  async consume(orderId: string): Promise<OrderRecord | null> {
    const res = await this.client.query(
      `UPDATE ${this.tableName}
       SET consumed_at = NOW()
       WHERE order_id = $1 AND consumed_at IS NULL AND expires_at > NOW()
       RETURNING amount_minor, currency, action, metadata_hash_hex`,
      [orderId],
    );
    const row = res.rows[0];
    return row ? mapRow(row) : null;
  }

  async delete(orderId: string): Promise<void> {
    await this.client.query(`DELETE FROM ${this.tableName} WHERE order_id = $1`, [orderId]);
  }
}

function mapRow(row: Record<string, unknown>): OrderRecord {
  const out: OrderRecord = {
    amount_minor: Number(row.amount_minor),
    currency: String(row.currency),
    action: String(row.action),
  };
  if (typeof row.metadata_hash_hex === "string" && row.metadata_hash_hex.length > 0) {
    out.metadata_hash_hex = row.metadata_hash_hex;
  }
  return out;
}
