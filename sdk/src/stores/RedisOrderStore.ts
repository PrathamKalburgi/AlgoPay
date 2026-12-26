/**
 * Atomic RedisOrderStore backed by a single-roundtrip Lua `GET` + `DEL` + expiry check script.
 * Guarantees that concurrent `consume(orderId)` calls return the record to at most one caller.
 */

import { DEFAULT_ORDER_TTL_MS, type OrderRecord, type OrderStore } from "./types.js";

export interface RedisLike {
  set(key: string, value: string, mode: "PX", ttlMs: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

/**
 * Atomic Lua script:
 * 1. GET key
 * 2. DEL key immediately (single-use guarantee)
 * 3. Decode JSON `expires_at` if present and return nil if expired
 */
export const ATOMIC_CONSUME_LUA = `
local val = redis.call('GET', KEYS[1])
if not val then
  return nil
end
redis.call('DEL', KEYS[1])
local ok, decoded = pcall(cjson.decode, val)
if ok and decoded and decoded.expires_at and tonumber(ARGV[1]) >= tonumber(decoded.expires_at) then
  return nil
end
return val
`;

export interface RedisOrderStoreConfig {
  client: RedisLike;
  prefix?: string;
  ttlMs?: number;
}

export class RedisOrderStore implements OrderStore {
  private readonly client: RedisLike;
  private readonly prefix: string;
  private readonly ttlMs: number;

  constructor(config: RedisOrderStoreConfig) {
    this.client = config.client;
    this.prefix = config.prefix ?? "algopay:order:";
    this.ttlMs = config.ttlMs ?? DEFAULT_ORDER_TTL_MS;
  }

  private key(orderId: string): string {
    return `${this.prefix}${orderId}`;
  }

  async set(orderId: string, record: OrderRecord, ttlMs?: number): Promise<void> {
    const effectiveTtl = ttlMs ?? this.ttlMs;
    const payload: OrderRecord = {
      ...record,
      expires_at: Date.now() + effectiveTtl,
    };
    await this.client.set(this.key(orderId), JSON.stringify(payload), "PX", effectiveTtl);
  }

  async get(orderId: string): Promise<OrderRecord | null> {
    const raw = await this.client.get(this.key(orderId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as OrderRecord;
    if (parsed.expires_at !== undefined && Date.now() >= parsed.expires_at) {
      await this.client.del(this.key(orderId));
      return null;
    }
    return parsed;
  }

  async consume(orderId: string): Promise<OrderRecord | null> {
    const raw = await this.client.eval(
      ATOMIC_CONSUME_LUA,
      1,
      this.key(orderId),
      String(Date.now()),
    );
    if (typeof raw !== "string") return null;
    const parsed = JSON.parse(raw) as OrderRecord;
    if (parsed.expires_at !== undefined && Date.now() >= parsed.expires_at) {
      return null;
    }
    return parsed;
  }

  async delete(orderId: string): Promise<void> {
    await this.client.del(this.key(orderId));
  }
}
