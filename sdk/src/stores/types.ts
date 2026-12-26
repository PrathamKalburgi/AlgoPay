/**
 * Pluggable OrderStore interface for server-bound payment order metadata.
 */

export interface OrderRecord {
  amount_minor: number;
  currency: string;
  action: string;
  metadata_hash_hex?: string;
  expires_at?: number;
}

export interface OrderStore {
  set(orderId: string, record: OrderRecord, ttlMs?: number): Promise<void>;
  get(orderId: string): Promise<OrderRecord | null>;
  consume(orderId: string): Promise<OrderRecord | null>;
  delete(orderId: string): Promise<void>;
}

export const DEFAULT_ORDER_TTL_MS = 30 * 60 * 1000; // 30 minutes
