import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryOrderStore,
  PostgresOrderStore,
  RedisOrderStore,
  createOrderStore,
  type OrderRecord,
} from "../src/stores/index.js";
import { ConfigError } from "../src/errors.js";

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

afterEach(() => {
  process.env.NODE_ENV = ORIGINAL_NODE_ENV;
});

function createAtomicMockRedis() {
  const map = new Map<string, { val: string; expiresAt: number }>();
  return {
    async set(key: string, value: string, mode: "PX", ttlMs: number) {
      if (mode === "PX") {
        map.set(key, { val: value, expiresAt: Date.now() + ttlMs });
      }
      return "OK";
    },
    async get(key: string) {
      const entry = map.get(key);
      if (!entry) return null;
      if (Date.now() >= entry.expiresAt) {
        map.delete(key);
        return null;
      }
      return entry.val;
    },
    async del(key: string) {
      return map.delete(key) ? 1 : 0;
    },
    async eval(_script: string, _numKeys: number, key: string, nowMs: string) {
      // Simulate Redis single-threaded atomic Lua execution.
      const entry = map.get(key);
      if (!entry) return null;
      map.delete(key);
      if (Number(nowMs) >= entry.expiresAt) return null;
      const parsed = JSON.parse(entry.val) as { expires_at?: number };
      if (parsed.expires_at && Number(nowMs) >= parsed.expires_at) return null;
      return entry.val;
    },
  };
}

function createAtomicMockPg() {
  const rows = new Map<string, OrderRecord & { consumed_at: number | null; expires_at: number }>();
  return {
    async query(sql: string, params: unknown[]) {
      if (sql.includes("INSERT INTO")) {
        const [orderId, amountMinor, currency, action, metadataHashHex, ttlMs] = params as [
          string,
          number,
          string,
          string,
          string | null,
          number,
        ];
        rows.set(orderId, {
          amount_minor: amountMinor,
          currency,
          action,
          metadata_hash_hex: metadataHashHex ?? undefined,
          consumed_at: null,
          expires_at: Date.now() + ttlMs,
        });
        return { rows: [] };
      }
      if (sql.includes("UPDATE") && sql.includes("consumed_at IS NULL")) {
        const [orderId] = params as [string];
        const row = rows.get(orderId);
        if (!row || row.consumed_at !== null || row.expires_at <= Date.now()) {
          return { rows: [] };
        }
        row.consumed_at = Date.now();
        return {
          rows: [
            {
              amount_minor: row.amount_minor,
              currency: row.currency,
              action: row.action,
              metadata_hash_hex: row.metadata_hash_hex ?? null,
            },
          ],
        };
      }
      if (sql.includes("SELECT")) {
        const [orderId] = params as [string];
        const row = rows.get(orderId);
        if (!row || row.consumed_at !== null || row.expires_at <= Date.now()) {
          return { rows: [] };
        }
        return { rows: [row] };
      }
      if (sql.includes("DELETE")) {
        const [orderId] = params as [string];
        rows.delete(orderId);
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
}

describe("OrderStore atomic concurrency & production guard", () => {
  it("RedisOrderStore.consume returns record to exactly one concurrent caller", async () => {
    const store = new RedisOrderStore({ client: createAtomicMockRedis() });
    await store.set("o1", { amount_minor: 9950, currency: "INR", action: "unlock" });

    const [r1, r2] = await Promise.all([store.consume("o1"), store.consume("o1")]);
    const winners = [r1, r2].filter((r) => r !== null);
    const losers = [r1, r2].filter((r) => r === null);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(winners[0]!.amount_minor).toBe(9950);
  });

  it("PostgresOrderStore.consume returns record to exactly one concurrent caller", async () => {
    const store = new PostgresOrderStore({ client: createAtomicMockPg() });
    await store.set("o2", { amount_minor: 500, currency: "JPY", action: "mint" });

    const [r1, r2] = await Promise.all([store.consume("o2"), store.consume("o2")]);
    const winners = [r1, r2].filter((r) => r !== null);
    const losers = [r1, r2].filter((r) => r === null);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(winners[0]!.amount_minor).toBe(500);
  });

  it("createOrderStore fails fast when NODE_ENV=production without Redis or Postgres", () => {
    process.env.NODE_ENV = "production";
    expect(() => createOrderStore()).toThrow(ConfigError);

    const withRedis = createOrderStore({ redisClient: createAtomicMockRedis() });
    expect(withRedis).toBeInstanceOf(RedisOrderStore);

    const withPg = createOrderStore({ pgClient: createAtomicMockPg() });
    expect(withPg).toBeInstanceOf(PostgresOrderStore);
  });

  it("createOrderStore allows InMemoryOrderStore in dev/test", async () => {
    process.env.NODE_ENV = "test";
    const store = createOrderStore();
    expect(store).toBeInstanceOf(InMemoryOrderStore);
    await store.set("o3", { amount_minor: 100, currency: "USD", action: "unlock" });
    expect((await store.consume("o3"))?.amount_minor).toBe(100);
    expect(await store.consume("o3")).toBeNull();
  });
});
