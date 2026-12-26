/**
 * OrderStore factory with fail-fast production enforcement.
 */

import { ConfigError } from "../errors.js";
import { InMemoryOrderStore } from "./InMemoryOrderStore.js";
import { PostgresOrderStore, type PgQueryLike } from "./PostgresOrderStore.js";
import { RedisOrderStore, type RedisLike } from "./RedisOrderStore.js";
import { DEFAULT_ORDER_TTL_MS, type OrderRecord, type OrderStore } from "./types.js";

export {
  DEFAULT_ORDER_TTL_MS,
  InMemoryOrderStore,
  PostgresOrderStore,
  RedisOrderStore,
  type OrderRecord,
  type OrderStore,
  type PgQueryLike,
  type RedisLike,
};
export { ATOMIC_CONSUME_LUA, type RedisOrderStoreConfig } from "./RedisOrderStore.js";
export { type PostgresOrderStoreConfig } from "./PostgresOrderStore.js";

export interface CreateOrderStoreOptions {
  redisClient?: RedisLike;
  pgClient?: PgQueryLike;
  prefix?: string;
  tableName?: string;
  ttlMs?: number;
}

/**
 * Create an `OrderStore`.
 *
 * FAIL-FAST RULE: When `NODE_ENV === "production"`, throws `ConfigError` unless a persistent
 * `redisClient` or `pgClient` driver is explicitly configured. `InMemoryOrderStore` is strictly
 * dev/test-only.
 */
export function createOrderStore(options: CreateOrderStoreOptions = {}): OrderStore {
  if (options.redisClient) {
    return new RedisOrderStore({
      client: options.redisClient,
      prefix: options.prefix,
      ttlMs: options.ttlMs,
    });
  }
  if (options.pgClient) {
    return new PostgresOrderStore({
      client: options.pgClient,
      tableName: options.tableName,
      ttlMs: options.ttlMs,
    });
  }

  if (process.env.NODE_ENV === "production") {
    throw new ConfigError(
      "InMemoryOrderStore is forbidden when NODE_ENV=production — configure RedisOrderStore (redisClient) or PostgresOrderStore (pgClient)",
    );
  }

  return new InMemoryOrderStore(options.ttlMs);
}
