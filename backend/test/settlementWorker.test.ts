import { UnrecoverableError } from "bullmq";
import {
  InsufficientAmountError,
  PolicyError,
  ReplayError,
  SCHEME_ID,
  type APC2Credential,
  type OracleSigner,
  type PaymentPolicyV2,
} from "@algopayoracle/oracle-sdk";
import { describe, expect, it, vi } from "vitest";
import { InMemorySettlementRepo } from "../src/db/settlementRepo.js";
import { toBullMqJobId } from "../src/queue/settlementQueue.js";
import { processSettlementJob } from "../src/queue/settlementWorker.js";
import { InMemoryOrderEventBus, type OrderPipelineEvent } from "../src/services/eventBus.js";
import { selectSignerForPolicy } from "../src/services/signerService.js";

function makeFakeSigner(schemeId: 1 | 2 | 4, fillByte: number): OracleSigner {
  return {
    schemeId,
    keyId: new Uint8Array(32).fill(fillByte),
    publicKey: new Uint8Array(schemeId === 2 ? 1793 : schemeId === 4 ? 1825 : 32).fill(fillByte),
    async signDigest() {
      return new Uint8Array(schemeId === 1 ? 64 : 128).fill(fillByte);
    },
  };
}

function makePolicy(overrides: Partial<PaymentPolicyV2> = {}): PaymentPolicyV2 {
  return {
    minAmountMinor: 100n,
    maxAmountMinor: 0n,
    maxTtlSecs: 600n,
    minLockRetentionSecs: 60n,
    allowedSchemeMask: 0b1010, // Falcon (0x02) + Hybrid (0x04)
    hybridThresholdMinor: 100_000n,
    enabled: true,
    ...overrides,
  };
}

function makeCredential(canonicalId: string, schemeId: 2 | 4, ts: number): APC2Credential {
  return {
    apc: "2",
    scheme_id: schemeId,
    oracle_key_id: Buffer.alloc(32, schemeId).toString("base64"),
    provider: "razorpay",
    payment_id: canonicalId.split(":")[1] ?? canonicalId,
    canonical_id: canonicalId,
    action: "unlock",
    currency: "INR",
    amount_minor: 10050,
    timestamp: ts,
    expires_at: ts + 300,
    metadata_hash: Buffer.alloc(32).toString("base64"),
    chain: "algorand",
    network: "testnet",
    genesis_hash: Buffer.alloc(32, 1).toString("base64"),
    app_id: 482910482,
    signature: Buffer.alloc(128, 3).toString("base64"),
    signer_bitmask: "0",
  };
}

describe("toBullMqJobId", () => {
  it("sanitizes canonical_id to settle_<64-hex> with zero colons and no delimiter collisions", () => {
    const id = toBullMqJobId("razorpay:pay_123");
    expect(id).toMatch(/^settle_[0-9a-f]{64}$/);
    expect(id.includes(":")).toBe(false);
    expect(toBullMqJobId("a:b_c")).not.toBe(toBullMqJobId("a_b:c"));
  });
});

describe("selectSignerForPolicy", () => {
  it("selects Falcon below hybrid_threshold_minor and Hybrid at or above threshold", () => {
    const falcon = makeFakeSigner(SCHEME_ID.FALCON1024, 2);
    const hybrid = makeFakeSigner(SCHEME_ID.HYBRID, 4);
    const policy = makePolicy({ hybridThresholdMinor: 100_000n });

    expect(selectSignerForPolicy({ primary: falcon, hybrid }, 99_999, policy)).toBe(falcon);
    expect(selectSignerForPolicy({ primary: falcon, hybrid }, 100_000, policy)).toBe(hybrid);
    expect(selectSignerForPolicy({ primary: falcon, hybrid }, 250_000, policy)).toBe(hybrid);
  });
});

describe("processSettlementJob", () => {
  it("signs with fresh UTC timestamp at execution time, selects Hybrid when required, and publishes SSE events", async () => {
    const repo = new InMemorySettlementRepo();
    const eventBus = new InMemoryOrderEventBus();
    const events: OrderPipelineEvent[] = [];
    eventBus.subscribeOrder("ord_high", (e) => events.push(e));

    await repo.insertIdempotent({
      canonical_id: "razorpay:pay_high",
      provider: "razorpay",
      payment_id: "pay_high",
      order_id: "ord_high",
      amount_minor: 150_000,
      currency: "INR",
      action: "unlock",
      metadata_hash: Buffer.alloc(32, 9),
    });

    const falcon = makeFakeSigner(SCHEME_ID.FALCON1024, 2);
    const hybrid = makeFakeSigner(SCHEME_ID.HYBRID, 4);
    const execNow = 1_800_000_600; // 10 min after enqueue

    const commitSpy = vi.fn(async (signer: OracleSigner, _ev, opts) => ({
      txId: "TX_HYBRID_1",
      credential: makeCredential("razorpay:pay_high", signer.schemeId as 2 | 4, execNow),
      explorerUrl: "https://testnet.explorer.perawallet.app/tx/TX_HYBRID_1",
      prunableAfter: BigInt(execNow + 360),
      opUpCount: 5,
      mbrFundedMicroAlgo: 0n,
      feeMicroAlgo: 6_000n,
      _seenOpts: opts,
    }));

    const result = await processSettlementJob(
      { canonical_id: "razorpay:pay_high", enqueuedAtSecs: execNow - 600 },
      {
        repo,
        eventBus,
        signers: { primary: falcon, hybrid },
        getPolicy: async () => makePolicy({ hybridThresholdMinor: 100_000n }),
        commitWithSigner: commitSpy,
        reconcileExistingOnChain: async () => null,
        nowSecs: () => execNow,
      },
    );

    expect(result.status).toBe("confirmed");
    expect(result.txId).toBe("TX_HYBRID_1");
    expect(commitSpy).toHaveBeenCalledOnce();
    expect(commitSpy.mock.calls[0][0]).toBe(hybrid);
    expect(commitSpy.mock.calls[0][2]?.nowSecs).toBe(execNow);

    const row = await repo.findByCanonicalId("razorpay:pay_high");
    expect(row?.status).toBe("confirmed");
    expect(row?.tx_id).toBe("TX_HYBRID_1");
    expect(row?.scheme_id).toBe(SCHEME_ID.HYBRID);
    expect(row?.prunable_after).toBe(execNow + 360);

    expect(events.map((e) => e.step)).toEqual([
      "signing",
      "simulated",
      "submitting",
      "confirmed",
    ]);
  });

  it("reconciles existing on-chain confirmation on ReplayError instead of marking dead_letter", async () => {
    const repo = new InMemorySettlementRepo();
    const eventBus = new InMemoryOrderEventBus();
    const events: OrderPipelineEvent[] = [];
    eventBus.subscribeOrder("ord_crash", (e) => events.push(e));

    await repo.insertIdempotent({
      canonical_id: "razorpay:pay_crash",
      provider: "razorpay",
      payment_id: "pay_crash",
      order_id: "ord_crash",
      amount_minor: 10_050,
      currency: "INR",
      action: "unlock",
      metadata_hash: Buffer.alloc(32),
    });

    const result = await processSettlementJob(
      { canonical_id: "razorpay:pay_crash" },
      {
        repo,
        eventBus,
        signers: { primary: makeFakeSigner(SCHEME_ID.FALCON1024, 2) },
        getPolicy: async () => makePolicy(),
        commitWithSigner: async () => {
          throw new ReplayError("razorpay:pay_crash");
        },
        reconcileExistingOnChain: async () => ({
          txId: "TX_RECOVERED",
          explorerUrl: "https://testnet.explorer.perawallet.app/tx/TX_RECOVERED",
          schemeId: SCHEME_ID.FALCON1024,
        }),
      },
    );

    expect(result.status).toBe("confirmed");
    expect(result.txId).toBe("TX_RECOVERED");
    expect(result.recovered).toBe(true);

    const row = await repo.findByCanonicalId("razorpay:pay_crash");
    expect(row?.status).toBe("confirmed");
    expect(row?.tx_id).toBe("TX_RECOVERED");
    expect(events.at(-1)?.status).toBe("confirmed");
    expect(events.at(-1)?.txId).toBe("TX_RECOVERED");
  });

  it("throws UnrecoverableError on deterministic policy rejections and marks row failed", async () => {
    const repo = new InMemorySettlementRepo();
    const eventBus = new InMemoryOrderEventBus();
    await repo.insertIdempotent({
      canonical_id: "razorpay:pay_pol",
      provider: "razorpay",
      payment_id: "pay_pol",
      order_id: "ord_pol",
      amount_minor: 50,
      currency: "INR",
      action: "unlock",
      metadata_hash: Buffer.alloc(32),
    });

    await expect(
      processSettlementJob(
        { canonical_id: "razorpay:pay_pol" },
        {
          repo,
          eventBus,
          signers: { primary: makeFakeSigner(SCHEME_ID.FALCON1024, 2) },
          getPolicy: async () => makePolicy(),
          commitWithSigner: async () => {
            throw new PolicyError("policy disabled");
          },
          reconcileExistingOnChain: async () => null,
        },
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    expect((await repo.findByCanonicalId("razorpay:pay_pol"))?.status).toBe("failed");

    await repo.insertIdempotent({
      canonical_id: "razorpay:pay_min",
      provider: "razorpay",
      payment_id: "pay_min",
      order_id: "ord_min",
      amount_minor: 50,
      currency: "INR",
      action: "unlock",
      metadata_hash: Buffer.alloc(32),
    });

    await expect(
      processSettlementJob(
        { canonical_id: "razorpay:pay_min" },
        {
          repo,
          eventBus,
          signers: { primary: makeFakeSigner(SCHEME_ID.FALCON1024, 2) },
          getPolicy: async () => makePolicy({ minAmountMinor: 100n }),
          commitWithSigner: async () => {
            throw new InsufficientAmountError(50, 100);
          },
          reconcileExistingOnChain: async () => null,
        },
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });
});
