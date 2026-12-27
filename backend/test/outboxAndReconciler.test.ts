import algosdk from "algosdk";
import { describe, expect, it, vi } from "vitest";
import {
  LocalMnemonicSigner,
  SCHEME_ID,
  computePaymentTermsFingerprint,
  verifyStatusReceipt,
  type APC2Credential,
  type OracleSigner,
  type PaymentPolicyV2,
} from "@algopayoracle/oracle-sdk";
import { InMemoryCaseRepo } from "../src/db/caseRepo.js";
import { InMemorySettlementRepo } from "../src/db/settlementRepo.js";
import {
  InMemoryOutboxStore,
  PostgresOutboxStore,
  sanitizeOutboxJobId,
  type OutboxPublishClient,
  type PgPoolLike,
} from "../src/queue/outboxPublisher.js";
import { processReconciliationJob } from "../src/queue/reconciliationWorker.js";
import { processSettlementJob } from "../src/queue/settlementWorker.js";
import { InMemoryOrderEventBus } from "../src/services/eventBus.js";

function makeSigner(): LocalMnemonicSigner {
  const acct = algosdk.generateAccount();
  return new LocalMnemonicSigner(algosdk.secretKeyToMnemonic(acct.sk));
}

function makePolicy(): PaymentPolicyV2 {
  return {
    minAmountMinor: 100n,
    maxAmountMinor: 0n,
    maxTtlSecs: 600n,
    minLockRetentionSecs: 60n,
    allowedSchemeMask: 0b1010,
    hybridThresholdMinor: 0n,
    enabled: true,
  };
}

function makeApc2(canonicalId: string): APC2Credential {
  const ts = Math.floor(Date.now() / 1000);
  return {
    apc: "2",
    scheme_id: SCHEME_ID.ED25519,
    oracle_key_id: Buffer.alloc(32, 1).toString("base64"),
    provider: "demo",
    payment_id: canonicalId.split(":")[1] ?? canonicalId,
    canonical_id: canonicalId,
    action: "unlock",
    currency: "INR",
    amount_minor: 5000,
    timestamp: ts,
    expires_at: ts + 300,
    metadata_hash: Buffer.alloc(32).toString("base64"),
    chain: "algorand",
    network: "testnet",
    genesis_hash: Buffer.alloc(32, 2).toString("base64"),
    app_id: 782200127,
    signature: Buffer.alloc(64, 3).toString("base64"),
    signer_bitmask: "0",
  };
}

const sampleTermsFp = computePaymentTermsFingerprint({
  method: "POST",
  path: "/x402/resource/market-report",
  amount_minor: 5000,
  currency: "INR",
  payTo: "offchain:test",
});

describe("outboxPublisher", () => {
  it("sanitizes job keys deterministically (: -> _) and deduplicates identical job_key", async () => {
    expect(sanitizeOutboxJobId("reconcile-payment:case1:0")).toBe("reconcile-payment_case1_0");
    expect(sanitizeOutboxJobId("a:b:c").includes(":")).toBe(false);

    const store = new InMemoryOutboxStore();
    const first = await store.enqueue({
      topic: "reconcile-payment",
      job_key: "reconcile-payment:case1:0",
      payload: { case_id: "case1" },
    });
    const second = await store.enqueue({
      topic: "reconcile-payment",
      job_key: "reconcile-payment:case1:0",
      payload: { case_id: "case1" },
    });

    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(await store.listAll()).toHaveLength(1);
  });

  it("retains PENDING outbox jobs across Redis outage and dispatches once Redis recovers", async () => {
    const store = new InMemoryOutboxStore();
    await store.enqueue({
      topic: "reconcile-payment",
      job_key: "reconcile-payment:case42:0",
      payload: { case_id: "case42" },
      next_attempt_at: new Date("2026-12-27T12:00:00Z"),
    });

    const published: Array<{ topic: string; jobId: string; payload: Record<string, unknown> }> = [];
    let redisUp = false;
    const dispatcher: OutboxPublishClient = {
      async publish(topic, jobId, payload) {
        if (!redisUp) throw new Error("ECONNREFUSED redis");
        published.push({ topic, jobId, payload });
      },
    };

    const down = await store.pollAndDispatch(dispatcher, {
      now: new Date("2026-12-27T12:00:01Z"),
      baseBackoffMs: 1_000,
    });
    expect(down).toEqual({ claimed: 1, dispatched: 0, retried: 1, failed: 0 });
    expect(published).toHaveLength(0);

    const afterOutage = (await store.listAll())[0];
    expect(afterOutage.status).toBe("PENDING");
    expect(afterOutage.attempts).toBe(1);
    expect(afterOutage.last_error).toContain("ECONNREFUSED");

    // Not yet due during backoff
    redisUp = true;
    const tooEarly = await store.pollAndDispatch(dispatcher, {
      now: new Date("2026-12-27T12:00:01.500Z"),
    });
    expect(tooEarly.claimed).toBe(0);

    // Recovered & past backoff -> dispatched with sanitized jobId
    const recovered = await store.pollAndDispatch(dispatcher, {
      now: new Date("2026-12-27T12:00:05Z"),
    });
    expect(recovered).toEqual({ claimed: 1, dispatched: 1, retried: 0, failed: 0 });
    expect(published).toEqual([
      {
        topic: "reconcile-payment",
        jobId: "reconcile-payment_case42_0",
        payload: { case_id: "case42" },
      },
    ]);
    expect((await store.listAll())[0].status).toBe("DISPATCHED");
  });

  it("PostgresOutboxStore claims PENDING jobs via FOR UPDATE SKIP LOCKED lease and publishes outside DB tx", async () => {
    const events: string[] = [];
    const pool: PgPoolLike = {
      async query(sql) {
        events.push(`pool:${sql.trim().split(/\s+/)[0]}`);
        return { rows: [] };
      },
      async connect() {
        return {
          async query(sql) {
            if (sql.includes("FOR UPDATE SKIP LOCKED")) events.push("tx:SELECT_SKIP_LOCKED");
            else if (sql.trim() === "BEGIN") events.push("tx:BEGIN");
            else if (sql.trim() === "COMMIT") events.push("tx:COMMIT");
            else events.push("tx:UPDATE_LEASE");
            if (sql.includes("FOR UPDATE SKIP LOCKED")) {
              return {
                rows: [
                  {
                    id: "1",
                    topic: "reconcile-payment",
                    job_key: "reconcile-payment:case99:0",
                    payload: { case_id: "case99" },
                    status: "PENDING",
                    attempts: 0,
                    last_error: null,
                    next_attempt_at: new Date("2026-12-27T12:00:00Z"),
                    dispatched_at: null,
                    created_at: new Date("2026-12-27T12:00:00Z"),
                    updated_at: new Date("2026-12-27T12:00:00Z"),
                  },
                ],
              };
            }
            return { rows: [] };
          },
          release() {
            events.push("tx:RELEASE");
          },
        };
      },
    };
    const store = new PostgresOutboxStore(pool);
    const summary = await store.pollAndDispatch({
      async publish() {
        events.push("redis:PUBLISH");
      },
    });
    expect(summary).toEqual({ claimed: 1, dispatched: 1, retried: 0, failed: 0 });
    expect(events).toEqual([
      "tx:BEGIN",
      "tx:SELECT_SKIP_LOCKED",
      "tx:UPDATE_LEASE",
      "tx:COMMIT",
      "tx:RELEASE",
      "redis:PUBLISH",
      "pool:UPDATE",
    ]);
  });
});

describe("reconciliationWorker & settlementWorker isolation", () => {
  it("refuses cross-worker job topics strictly", async () => {
    const signer = makeSigner();
    const caseRepo = new InMemoryCaseRepo();
    await expect(
      processReconciliationJob(
        "attest-settlement",
        { case_id: "case_x" },
        {
          caseRepo,
          receiptSigner: signer,
          paymentLookup: {
            lookupPaymentStatus: async () => ({
              status: "SETTLED",
              source: "mock",
              source_event_id: "1",
            }),
          },
        },
      ),
    ).rejects.toThrow(/strict separation/i);

    const repo = new InMemorySettlementRepo();
    const eventBus = new InMemoryOrderEventBus();
    for (const forbidden of ["reconcile-payment", "reconcile-fulfillment"]) {
      await expect(
        processSettlementJob(
          { canonical_id: "demo:1" },
          {
            repo,
            eventBus,
            signers: { primary: signer },
            getPolicy: async () => makePolicy(),
            commitWithSigner: async () => {
              throw new Error("should never run");
            },
            reconcileExistingOnChain: async () => null,
          },
          1,
          forbidden,
        ),
      ).rejects.toThrow(/strict separation/i);
    }
  });

  it("exhausts exponential backoff into MANUAL_REVIEW + signed receipt without triggering a second payment", async () => {
    const signer = makeSigner();
    const outbox = new InMemoryOutboxStore();
    const caseRepo = new InMemoryCaseRepo(outbox);

    const created = await caseRepo.createCaseWithReceipt(
      {
        case_id: "case_backoff",
        idempotency_key: "idem_backoff",
        canonical_id: "demo:pay_backoff",
        provider: "demo",
        payment_id: "pay_backoff",
        payment_terms_fingerprint: sampleTermsFp,
        amount_minor: 5000,
        currency: "INR",
        action: "unlock",
        payment_state: "SETTLEMENT_PENDING",
        fulfillment_state: "DELIVERY_UNCONFIRMED",
        anchoring_enabled: false,
        reconcile_deadline_at: new Date("2026-12-27T13:00:00Z"),
        event_type: "PAYMENT_SETTLEMENT_PENDING",
        source: "checkout",
        source_event_id: "ev_1",
      },
      signer,
    );

    const lookupSpy = vi.fn(async () => ({
      status: "UNKNOWN" as const,
      source: "provider-status-api",
      source_event_id: `chk_${Math.random()}`,
    }));
    const now = new Date("2026-12-27T12:00:00Z");

    const r1 = await processReconciliationJob(
      "reconcile-payment",
      { case_id: created.caseRecord.case_id },
      {
        caseRepo,
        receiptSigner: signer,
        paymentLookup: { lookupPaymentStatus: lookupSpy },
        maxAttempts: 3,
        baseBackoffMs: 1_000,
        now: () => now,
      },
    );
    expect(r1.action).toBe("retry_scheduled");
    expect(r1.nextAttemptAt?.getTime()).toBe(now.getTime() + 1_000);

    const r2 = await processReconciliationJob(
      "reconcile-payment",
      { case_id: created.caseRecord.case_id },
      {
        caseRepo,
        receiptSigner: signer,
        paymentLookup: { lookupPaymentStatus: lookupSpy },
        maxAttempts: 3,
        baseBackoffMs: 1_000,
        now: () => now,
      },
    );
    expect(r2.action).toBe("retry_scheduled");
    expect(r2.nextAttemptAt?.getTime()).toBe(now.getTime() + 2_000);

    const r3 = await processReconciliationJob(
      "reconcile-payment",
      { case_id: created.caseRecord.case_id },
      {
        caseRepo,
        receiptSigner: signer,
        paymentLookup: { lookupPaymentStatus: lookupSpy },
        maxAttempts: 3,
        baseBackoffMs: 1_000,
        now: () => now,
      },
    );
    expect(r3.action).toBe("manual_review");

    const finalCase = await caseRepo.getCaseById("case_backoff");
    expect(finalCase?.payment_state).toBe("MANUAL_REVIEW");
    expect(finalCase?.fulfillment_state).toBe("REMEDY_REQUIRED");
    expect(finalCase?.attestation_state).toBe("SKIPPED_OFFCHAIN_ONLY");

    const receipts = await caseRepo.getReceipts("case_backoff");
    expect(receipts).toHaveLength(4);
    const verified = verifyStatusReceipt(receipts[3], {
      expectedOraclePublicKey: signer.publicKey,
      expectedKeyId: signer.keyId,
    });
    expect(verified.valid).toBe(true);
    expect(lookupSpy).toHaveBeenCalledTimes(3);
  });

  it("queues attest-settlement outbox job ONLY when anchoring_enabled is true", async () => {
    const signer = makeSigner();
    const outboxOff = new InMemoryOutboxStore();
    const repoOff = new InMemoryCaseRepo(outboxOff);
    await repoOff.createCaseWithReceipt(
      {
        case_id: "case_offchain",
        idempotency_key: "idem_offchain",
        canonical_id: "demo:offchain_1",
        provider: "demo",
        payment_id: "offchain_1",
        payment_terms_fingerprint: sampleTermsFp,
        amount_minor: 5000,
        currency: "INR",
        action: "unlock",
        payment_state: "SETTLEMENT_PENDING",
        anchoring_enabled: false,
        event_type: "PAYMENT_SETTLEMENT_PENDING",
        source: "checkout",
        source_event_id: "ev_off",
      },
      signer,
    );

    const resOff = await processReconciliationJob(
      "reconcile-payment",
      { case_id: "case_offchain" },
      {
        caseRepo: repoOff,
        receiptSigner: signer,
        paymentLookup: {
          lookupPaymentStatus: async () => ({
            status: "SETTLED",
            source: "mock",
            source_event_id: "settled_off",
          }),
        },
      },
    );
    expect(resOff.attestationQueued).toBe(false);
    expect((await outboxOff.listAll()).filter((j) => j.topic === "attest-settlement")).toHaveLength(0);

    const outboxOn = new InMemoryOutboxStore();
    const repoOn = new InMemoryCaseRepo(outboxOn);
    await repoOn.createCaseWithReceipt(
      {
        case_id: "case_anchored",
        idempotency_key: "idem_anchored",
        canonical_id: "demo:anchored_1",
        provider: "demo",
        payment_id: "anchored_1",
        payment_terms_fingerprint: sampleTermsFp,
        amount_minor: 5000,
        currency: "INR",
        action: "unlock",
        payment_state: "SETTLEMENT_PENDING",
        anchoring_enabled: true,
        event_type: "PAYMENT_SETTLEMENT_PENDING",
        source: "checkout",
        source_event_id: "ev_on",
      },
      signer,
    );

    const resOn = await processReconciliationJob(
      "reconcile-payment",
      { case_id: "case_anchored" },
      {
        caseRepo: repoOn,
        receiptSigner: signer,
        paymentLookup: {
          lookupPaymentStatus: async () => ({
            status: "SETTLED",
            source: "mock",
            source_event_id: "settled_on",
          }),
        },
      },
    );
    expect(resOn.attestationQueued).toBe(true);
    const attestJobs = (await outboxOn.listAll()).filter((j) => j.topic === "attest-settlement");
    expect(attestJobs).toHaveLength(1);
    expect((await repoOn.getCaseById("case_anchored"))?.attestation_state).toBe("QUEUED");
  });

  it("settlementWorker skips when anchoring disabled and only mutates AttestationState when enabled", async () => {
    const signer = makeSigner();
    const repo = new InMemorySettlementRepo();
    const caseRepo = new InMemoryCaseRepo();
    const eventBus = new InMemoryOrderEventBus();

    await repo.insertIdempotent({
      canonical_id: "demo:pay_att",
      provider: "demo",
      payment_id: "pay_att",
      order_id: "ord_att",
      amount_minor: 5000,
      currency: "INR",
      action: "unlock",
      metadata_hash: Buffer.alloc(32),
    });

    await caseRepo.createCaseWithReceipt(
      {
        case_id: "case_att",
        idempotency_key: "idem_att",
        canonical_id: "demo:pay_att",
        provider: "demo",
        payment_id: "pay_att",
        payment_terms_fingerprint: sampleTermsFp,
        amount_minor: 5000,
        currency: "INR",
        action: "unlock",
        payment_state: "SETTLED",
        fulfillment_state: "DELIVERED",
        attestation_state: "QUEUED",
        anchoring_enabled: true,
        event_type: "RESOURCE_DELIVERED",
        source: "demo",
        source_event_id: "del_1",
      },
      signer,
    );

    const commitSpy = vi.fn(async (_s: OracleSigner) => ({
      txId: "TX_ANCHOR_OK",
      credential: makeApc2("demo:pay_att"),
      explorerUrl: "https://testnet.explorer.perawallet.app/transaction/TX_ANCHOR_OK",
      prunableAfter: 9999999999n,
      opUpCount: 1,
      mbrFundedMicroAlgo: 0n,
      feeMicroAlgo: 2_000n,
    }));

    const skipped = await processSettlementJob(
      { canonical_id: "demo:pay_att", case_id: "case_att" },
      {
        repo,
        caseRepo,
        receiptSigner: signer,
        anchoringEnabled: false,
        eventBus,
        signers: { primary: signer },
        getPolicy: async () => makePolicy(),
        commitWithSigner: commitSpy,
        reconcileExistingOnChain: async () => null,
      },
    );
    expect(skipped).toEqual({ status: "skipped", reason: "anchoring_disabled" });
    expect(commitSpy).not.toHaveBeenCalled();

    const confirmed = await processSettlementJob(
      { canonical_id: "demo:pay_att", case_id: "case_att" },
      {
        repo,
        caseRepo,
        receiptSigner: signer,
        anchoringEnabled: true,
        eventBus,
        signers: { primary: signer },
        getPolicy: async () => makePolicy(),
        commitWithSigner: commitSpy,
        reconcileExistingOnChain: async () => null,
      },
    );
    expect(confirmed.status).toBe("confirmed");
    const updatedCase = await caseRepo.getCaseById("case_att");
    expect(updatedCase?.payment_state).toBe("SETTLED");
    expect(updatedCase?.fulfillment_state).toBe("DELIVERED");
    expect(updatedCase?.attestation_state).toBe("CONFIRMED");
    expect(updatedCase?.tx_id).toBe("TX_ANCHOR_OK");

    // Also verifies caseRecord-only attest-settlement materializes missing settlements row
    const repo2 = new InMemorySettlementRepo();
    await caseRepo.createCaseWithReceipt(
      {
        case_id: "case_att_only",
        idempotency_key: "idem_att_only",
        canonical_id: "demo:pay_att_only",
        provider: "demo",
        payment_id: "pay_att_only",
        payment_terms_fingerprint: sampleTermsFp,
        amount_minor: 5000,
        currency: "INR",
        action: "unlock",
        payment_state: "SETTLED",
        fulfillment_state: "DELIVERED",
        attestation_state: "QUEUED",
        anchoring_enabled: true,
        event_type: "RESOURCE_DELIVERED",
        source: "demo",
        source_event_id: "del_2",
      },
      signer,
    );
    const matRes = await processSettlementJob(
      { canonical_id: "demo:pay_att_only", case_id: "case_att_only" },
      {
        repo: repo2,
        caseRepo,
        receiptSigner: signer,
        anchoringEnabled: true,
        eventBus,
        signers: { primary: signer },
        getPolicy: async () => makePolicy(),
        commitWithSigner: commitSpy,
        reconcileExistingOnChain: async () => null,
      },
    );
    expect(matRes.status).toBe("confirmed");
    expect(await repo2.findByCanonicalId("demo:pay_att_only")).not.toBeNull();
    expect((await caseRepo.getCaseById("case_att_only"))?.attestation_state).toBe("CONFIRMED");
  });
});
