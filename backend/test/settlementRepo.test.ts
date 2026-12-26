import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  InMemorySettlementRepo,
  PostgresSettlementRepo,
  type PgQueryLike,
  type SettlementInsertInput,
} from "../src/db/settlementRepo.js";

function sampleInput(overrides: Partial<SettlementInsertInput> = {}): SettlementInsertInput {
  return {
    canonical_id: "razorpay:pay_abc123",
    provider: "razorpay",
    payment_id: "pay_abc123",
    order_id: "order_abc123",
    amount_minor: 10050,
    currency: "INR",
    action: "unlock",
    metadata_hash: Buffer.alloc(32, 7),
    ...overrides,
  };
}

describe("settlementRepo", () => {
  it("coalesces concurrent insertIdempotent calls onto exactly one inserted row", async () => {
    const repo = new InMemorySettlementRepo();
    const ev = sampleInput();

    const [a, b] = await Promise.all([repo.insertIdempotent(ev), repo.insertIdempotent(ev)]);

    const insertedCount = [a, b].filter((r) => r.inserted).length;
    expect(insertedCount).toBe(1);
    expect(a.row.canonical_id).toBe(ev.canonical_id);
    expect(b.row.canonical_id).toBe(ev.canonical_id);
    expect(a.row.lock_hash.length).toBe(32);
    expect(b.row.lock_hash.equals(a.row.lock_hash)).toBe(true);
  });

  it("updates status, filters recent settlements, and tracks prunable locks", async () => {
    const repo = new InMemorySettlementRepo();
    const first = sampleInput({ canonical_id: "razorpay:pay_1", payment_id: "pay_1", order_id: "ord_1" });
    const second = sampleInput({ canonical_id: "stripe:pi_2", provider: "stripe", payment_id: "pi_2", order_id: "ord_2" });

    await repo.insertIdempotent(first);
    await repo.insertIdempotent(second);

    await repo.updateStatus(first.canonical_id, {
      status: "confirmed",
      tx_id: "TXID1",
      scheme_id: 2,
      oracle_key_id: "keyid_b64",
      prunable_after: 1_000,
      confirmed_at: new Date("2026-12-26T10:00:00Z"),
    });
    await repo.updateStatus(second.canonical_id, {
      status: "confirmed",
      tx_id: "TXID2",
      scheme_id: 4,
      prunable_after: 5_000,
      confirmed_at: new Date("2026-12-26T10:01:00Z"),
    });

    const prunable = await repo.findPrunableLocks(2_000, 10);
    expect(prunable).toHaveLength(1);
    expect(prunable[0].canonical_id).toBe(first.canonical_id);

    const marked = await repo.markPruned([prunable[0].lock_hash]);
    expect(marked).toBe(1);
    expect(await repo.findPrunableLocks(2_000, 10)).toHaveLength(0);

    const recentStripe = await repo.listRecent({ provider: "stripe", limit: 10 });
    expect(recentStripe).toHaveLength(1);
    expect(recentStripe[0].tx_id).toBe("TXID2");
  });

  it("PostgresSettlementRepo uses ON CONFLICT (canonical_id) DO NOTHING and returns existing row on conflict", async () => {
    const store = new Map<string, Record<string, unknown>>();
    const seenSql: string[] = [];

    const mockPg: PgQueryLike = {
      async query(sql, params) {
        seenSql.push(sql);
        if (sql.includes("ON CONFLICT (canonical_id) DO NOTHING")) {
          const cid = String(params[0]);
          if (store.has(cid)) return { rows: [] };
          const row: Record<string, unknown> = {
            canonical_id: cid,
            provider: params[1],
            payment_id: params[2],
            order_id: params[3],
            amount_minor: String(params[4]),
            currency: params[5],
            action: params[6],
            metadata_hash: params[7],
            lock_hash: params[8],
            scheme_id: params[9] ?? null,
            oracle_key_id: params[10] ?? null,
            status: "queued",
            tx_id: null,
            apc2_json: null,
            error_code: null,
            attempts: 0,
            prunable_after: null,
            pruned_at: null,
            created_at: new Date(),
            updated_at: new Date(),
            confirmed_at: null,
          };
          store.set(cid, row);
          return { rows: [row] };
        }
        if (sql.includes("WHERE canonical_id = $1")) {
          const row = store.get(String(params[0]));
          return { rows: row ? [row] : [] };
        }
        return { rows: [] };
      },
    };

    const pgRepo = new PostgresSettlementRepo(mockPg);
    const ev = sampleInput();
    const [r1, r2] = await Promise.all([pgRepo.insertIdempotent(ev), pgRepo.insertIdempotent(ev)]);
    expect([r1, r2].filter((x) => x.inserted)).toHaveLength(1);
    expect(seenSql.some((s) => s.includes("ON CONFLICT (canonical_id) DO NOTHING"))).toBe(true);
    expect(r1.row.amount_minor).toBe(10050);
  });

  it("001_init.sql defines settlements with lock_hash, prunable_after, pruned_at partial index, and orders", () => {
    const sql = readFileSync(resolve("src/db/migrations/001_init.sql"), "utf8");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS settlements");
    expect(sql).toContain("lock_hash");
    expect(sql).toContain("prunable_after");
    expect(sql).toContain("pruned_at");
    expect(sql).toContain("WHERE status = 'confirmed' AND pruned_at IS NULL");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS orders");
  });
});
