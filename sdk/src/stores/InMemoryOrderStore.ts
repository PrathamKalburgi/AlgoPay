/**
 * Dev/test-only InMemoryOrderStore.
 * FORBIDDEN when `NODE_ENV=production` (enforced by `createOrderStore()`).
 */

import { DEFAULT_ORDER_TTL_MS, type OrderRecord, type OrderStore } from "./types.js";

export class InMemoryOrderStore implements OrderStore {
  private readonly map = new Map<string, { record: OrderRecord; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly sweepTimer: ReturnType<typeof setInterval>;

  constructor(ttlMs = DEFAULT_ORDER_TTL_MS) {
    this.ttlMs = ttlMs;
    this.sweepTimer = setInterval(() => {
      const now = Date.now();
      for (const [id, entry] of this.map) {
        if (now >= entry.expiresAt) {
          this.map.delete(id);
        }
      }
    }, 10 * 60 * 1000);
    if (typeof this.sweepTimer.unref === "function") {
      this.sweepTimer.unref();
    }
  }

  async set(orderId: string, record: OrderRecord, ttlMs?: number): Promise<void> {
    const expiresAt = Date.now() + (ttlMs ?? this.ttlMs);
    this.map.set(orderId, { record: { ...record, expires_at: expiresAt }, expiresAt });
  }

  async get(orderId: string): Promise<OrderRecord | null> {
    const entry = this.map.get(orderId);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      this.map.delete(orderId);
      return null;
    }
    return { ...entry.record };
  }

  async consume(orderId: string): Promise<OrderRecord | null> {
    const entry = this.map.get(orderId);
    if (!entry) return null;
    this.map.delete(orderId);
    if (Date.now() >= entry.expiresAt) return null;
    return { ...entry.record };
  }

  async delete(orderId: string): Promise<void> {
    this.map.delete(orderId);
  }

  size(): number {
    return this.map.size;
  }

  destroy(): void {
    clearInterval(this.sweepTimer);
  }
}
