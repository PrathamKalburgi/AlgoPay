import { describe, expect, it, vi } from "vitest";
import { InMemorySettlementRepo } from "../src/db/settlementRepo.js";
import { runMbrPruneOnce } from "../src/services/mbrKeeper.js";
import { createMetricsRegistry } from "../src/telemetry/metrics.js";

describe("runMbrPruneOnce", () => {
  it("skips unexpired locks, prunes expired locks in chunks, and marks pruned_at only for deleted hashes", async () => {
    const repo = new InMemorySettlementRepo();
    const { metrics } = createMetricsRegistry();

    await repo.insertIdempotent({
      canonical_id: "razorpay:exp_1",
      provider: "razorpay",
      payment_id: "exp_1",
      amount_minor: 1000,
      currency: "INR",
      action: "unlock",
      metadata_hash: Buffer.alloc(32),
    });
    await repo.updateStatus("razorpay:exp_1", { status: "confirmed", prunable_after: 1000 });

    await repo.insertIdempotent({
      canonical_id: "razorpay:exp_2",
      provider: "razorpay",
      payment_id: "exp_2",
      amount_minor: 1000,
      currency: "INR",
      action: "unlock",
      metadata_hash: Buffer.alloc(32),
    });
    await repo.updateStatus("razorpay:exp_2", { status: "confirmed", prunable_after: 1500 });

    await repo.insertIdempotent({
      canonical_id: "razorpay:active_3",
      provider: "razorpay",
      payment_id: "active_3",
      amount_minor: 1000,
      currency: "INR",
      action: "unlock",
      metadata_hash: Buffer.alloc(32),
    });
    await repo.updateStatus("razorpay:active_3", { status: "confirmed", prunable_after: 9999 });

    const pruneOnChain = vi.fn(async (hashes: Uint8Array[]) => ({
      txId: "TX_PRUNE_1",
      deletedHashes: [Buffer.from(hashes[0])], // simulate only 1 of 2 deleted on-chain
    }));

    const warnSpy = vi.fn();
    const res = await runMbrPruneOnce({
      repo,
      nowSecs: 2000,
      chunkSize: 10,
      pruneOnChain,
      getHeadroomMicroAlgo: async () => 400_000n, // below 0.5 ALGO warning threshold
      metrics,
      logger: { info: vi.fn(), warn: warnSpy, error: vi.fn() },
    });

    expect(pruneOnChain).toHaveBeenCalledOnce();
    expect(pruneOnChain.mock.calls[0][0]).toHaveLength(2);
    expect(res.candidates).toBe(2);
    expect(res.pruned).toBe(1);
    expect(res.headroomMicroAlgo).toBe(400_000n);
    expect(res.lowHeadroom).toBe(true);
    expect(warnSpy).toHaveBeenCalledOnce();

    const row1 = await repo.findByCanonicalId("razorpay:exp_1");
    const row2 = await repo.findByCanonicalId("razorpay:exp_2");
    const row3 = await repo.findByCanonicalId("razorpay:active_3");
    expect(row1?.pruned_at).not.toBeNull();
    expect(row2?.pruned_at).toBeNull();
    expect(row3?.pruned_at).toBeNull();
  });
});
