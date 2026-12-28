import { readFileSync } from "node:fs";
import http from "node:http";
import { resolve } from "node:path";
import algosdk from "algosdk";
import request from "supertest";
import { describe, expect, it } from "vitest";
import {
  LocalMnemonicSigner,
  ProofVerifier,
  signPaymentCredential,
  verifyEvidenceBundle,
  verifyStatusReceipt,
} from "@algopayoracle/oracle-sdk";
import { InMemoryOrderStore } from "@algopayoracle/oracle-sdk/stores";
import { createPublicApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import { InMemoryCaseRepo } from "../src/db/caseRepo.js";
import { runMigrations } from "../src/db/pool.js";
import { InMemorySettlementRepo } from "../src/db/settlementRepo.js";
import { InMemoryOutboxStore } from "../src/queue/outboxPublisher.js";
import { InlineSettlementQueue } from "../src/queue/settlementQueue.js";
import {
  InMemoryCaseWakeupBus,
  InMemoryOrderEventBus,
} from "../src/services/eventBus.js";
import { createMetricsRegistry } from "../src/telemetry/metrics.js";

function setupEvidenceApp(overrides: { anchorEnabled?: boolean; demoMode?: boolean } = {}) {
  const acct = algosdk.generateAccount();
  const signer = new LocalMnemonicSigner(algosdk.secretKeyToMnemonic(acct.sk));
  const outboxStore = new InMemoryOutboxStore();
  const caseWakeupBus = new InMemoryCaseWakeupBus();
  const caseRepo = new InMemoryCaseRepo(outboxStore, caseWakeupBus);
  const verifier = new ProofVerifier({ network: "testnet" });
  const env = loadEnv({
    NODE_ENV: "test",
    DEMO_MODE: overrides.demoMode === false ? "false" : "true",
    ALGOPAY_ANCHOR_ENABLED: overrides.anchorEnabled ? "true" : "false",
    ALGO_NETWORK: "testnet",
    ALGO_APP_ID: overrides.anchorEnabled ? "782200127" : undefined,
    SSE_TOKEN_SECRET: "test-sse-secret-1234567890",
  });
  const { metrics } = createMetricsRegistry();

  const app = createPublicApp({
    env,
    orderStore: new InMemoryOrderStore(),
    settlementRepo: new InMemorySettlementRepo(),
    queue: new InlineSettlementQueue(),
    eventBus: new InMemoryOrderEventBus(),
    caseRepo,
    receiptSigner: signer,
    caseWakeupBus,
    metrics,
    oracleInfo: {
      oracle_key_id: Buffer.from(signer.keyId).toString("base64"),
      scheme_id: signer.schemeId,
      genesis_hash: Buffer.alloc(32, 1).toString("base64"),
      explorer_base: "https://testnet.explorer.perawallet.app",
    },
    verifyOffchain: (proof) =>
      verifier.verifyOffchain(proof, {
        expectedOraclePublicKey: signer.publicKey,
        expectedKeyId: signer.keyId,
      }),
    readinessChecks: {
      checkAlgod: async () => {
        throw new Error("should be skipped offchain");
      },
      checkFeePayerBalance: async () => {
        throw new Error("should be skipped offchain");
      },
      checkContractMbrHeadroom: async () => {
        throw new Error("should be skipped offchain");
      },
    },
  });

  return { app, signer, outboxStore, caseRepo, verifier, env };
}

describe("cases, x402 recovery, demo simulate & cursor SSE replay", () => {
  it("unmounts /demo/simulate/* and disables simulated /x402/resource/* when DEMO_MODE=false", async () => {
    const { app } = setupEvidenceApp({ demoMode: false });
    const sim = await request(app).post("/demo/simulate").send({ scenario: "happy_path" });
    expect(sim.status).toBe(404);
    const retry = await request(app).post("/demo/simulate/case_1/retry").send({});
    expect(retry.status).toBe(404);
    const remedy = await request(app).post("/demo/simulate/case_1/remedy").send({});
    expect(remedy.status).toBe(404);
    const x402 = await request(app)
      .post("/x402/resource/market-report")
      .set("x-payment", "fake")
      .send({ simulate_payment: true });
    expect(x402.status).toBe(503);
  });

  it("refuses /demo/simulate/:caseId/{retry,remedy} on non-demo cases even when DEMO_MODE=true", async () => {
    const { app, caseRepo, signer } = setupEvidenceApp({ demoMode: true });
    const created = await caseRepo.createCaseWithReceipt(
      {
        idempotency_key: "real_idem_1",
        canonical_id: "razorpay:pay_real_1",
        provider: "razorpay",
        payment_id: "pay_real_1",
        payment_terms_fingerprint: "0".repeat(64),
        merchant_metadata_hash: "0".repeat(64),
        amount_minor: 5000,
        currency: "INR",
        action: "unlock",
        payment_state: "SETTLED",
        fulfillment_state: "DELIVERED",
        attestation_state: "SKIPPED_OFFCHAIN_ONLY",
        anchoring_enabled: false,
        event_type: "PAYMENT_SETTLED",
        source: "razorpay",
        source_event_id: "pay_real_1:1",
        payload: {},
      },
      signer,
    );
    const cid = created.caseRecord.case_id;
    expect((await request(app).post(`/demo/simulate/${cid}/retry`).send({})).status).toBe(404);
    expect((await request(app).post(`/demo/simulate/${cid}/remedy`).send({})).status).toBe(404);
  });

  it("Flow A: recovers dropped response with zero second charge and verifies EvidenceBundle", async () => {
    const { app, signer } = setupEvidenceApp();

    const sim = await request(app)
      .post("/demo/simulate")
      .send({ scenario: "dropped_response", anchoring_enabled: false });
    expect(sim.status).toBe(200);
    expect(sim.body.charge_count).toBe(1);
    expect(sim.body.case.payment_state).toBe("SETTLEMENT_PENDING");
    expect(sim.body.case.fulfillment_state).toBe("DELIVERY_UNCONFIRMED");
    expect(sim.body.case.attestation_state).toBe("SKIPPED_OFFCHAIN_ONLY");
    expect(sim.body.case.tx_id).toBeNull();

    const caseId = sim.body.case.case_id as string;
    const idemKey = sim.body.case.idempotency_key as string;

    const retry = await request(app)
      .post(`/demo/simulate/${caseId}/retry`)
      .set("Idempotency-Key", idemKey)
      .send({});
    expect(retry.status).toBe(200);
    expect(retry.body.recovered).toBe(true);
    expect(retry.body.duplicate_charge).toBe(false);
    expect(retry.body.charge_count).toBe(1);
    expect(retry.body.case.payment_state).toBe("SETTLED");
    expect(retry.body.case.fulfillment_state).toBe("DELIVERED");
    expect(retry.body.case.attestation_state).toBe("SKIPPED_OFFCHAIN_ONLY");

    const evRes = await request(app).get(`/cases/${caseId}/evidence`);
    expect(evRes.status).toBe(200);
    const verification = verifyEvidenceBundle(evRes.body, {
      expectedOraclePublicKey: signer.publicKey,
      expectedKeyId: signer.keyId,
    });
    expect(verification.valid).toBe(true);
    expect(verification.chain_valid).toBe(true);
    expect(verification.projection_valid).toBe(true);
    expect(verification.snapshots_valid).toBe(true);

    const listRes = await request(app).get("/cases");
    expect(listRes.status).toBe(200);
    expect(listRes.body.cases[0].case_id).toBe(caseId);

    // Repeating POST /demo/simulate with the same idempotency_key replays idempotently
    const simReplay = await request(app).post("/demo/simulate").send({
      scenario: "dropped_response",
      anchoring_enabled: false,
      idempotency_key: idemKey,
    });
    expect(simReplay.status).toBe(200);
    expect(simReplay.body.replayed).toBe(true);
    expect(simReplay.body.duplicate_charge).toBe(false);
    expect(simReplay.body.case.case_id).toBe(caseId);
    expect(simReplay.body.evidence_bundle.status_receipts).toHaveLength(
      evRes.body.status_receipts.length,
    );

    // Mutated terms under same idempotency_key returns 409 TERMS_MISMATCH
    const simMismatch = await request(app).post("/demo/simulate").send({
      scenario: "dropped_response",
      anchoring_enabled: false,
      amount_minor: 9999,
      idempotency_key: idemKey,
    });
    expect(simMismatch.status).toBe(409);
    expect(simMismatch.body.code).toBe("TERMS_MISMATCH");
  });

  it("Flow A with optional anchoring queues attest-settlement without faking a tx_id", async () => {
    const { app, outboxStore } = setupEvidenceApp();
    const sim = await request(app)
      .post("/demo/simulate")
      .send({ scenario: "dropped_response", anchoring_enabled: true });
    expect(sim.status).toBe(200);
    const caseId = sim.body.case.case_id as string;

    const retry = await request(app)
      .post(`/demo/simulate/${caseId}/retry`)
      .set("Idempotency-Key", sim.body.case.idempotency_key)
      .send({});
    expect(retry.status).toBe(200);
    expect(retry.body.case.attestation_state).toBe("QUEUED");
    expect(retry.body.case.tx_id).toBeNull();
    expect((await outboxStore.listAll()).some((j) => j.topic === "attest-settlement")).toBe(true);
  });

  it("Flow B: MANUAL_REVIEW + signed off-chain REFUND_CONFIRMED rejected by ProofVerifier.verifyOffchain()", async () => {
    const { app, signer, verifier } = setupEvidenceApp();

    const sim = await request(app)
      .post("/demo/simulate")
      .send({ scenario: "manual_review" });
    expect(sim.status).toBe(200);
    expect(sim.body.case.payment_state).toBe("MANUAL_REVIEW");
    expect(sim.body.case.fulfillment_state).toBe("REMEDY_REQUIRED");

    const caseId = sim.body.case.case_id as string;
    const remedy = await request(app)
      .post(`/demo/simulate/${caseId}/remedy`)
      .send({ event_type: "REFUND_CONFIRMED" });
    expect(remedy.status).toBe(200);
    expect(remedy.body.case.payment_state).toBe("REFUNDED");
    expect(remedy.body.case.fulfillment_state).toBe("REMEDIED");
    expect(remedy.body.cross_context_check.status_receipt_valid).toBe(true);
    expect(remedy.body.cross_context_check.apc2_verify_offchain_valid).toBe(false);

    // Direct SDK double-check on the remedy receipt
    expect(
      verifyStatusReceipt(remedy.body.remedy_receipt, {
        expectedOraclePublicKey: signer.publicKey,
        expectedKeyId: signer.keyId,
      }).valid,
    ).toBe(true);
    expect(
      verifier.verifyOffchain(remedy.body.remedy_receipt, {
        expectedOraclePublicKey: signer.publicKey,
        expectedKeyId: signer.keyId,
      }).valid,
    ).toBe(false);

    // Compensating APC-2 guardrail check (default false, opt-in true)
    const compApc2 = await signPaymentCredential(
      signer,
      {
        provider: "demo",
        payment_id: "pay_refund_1",
        canonical_id: "demo:pay_refund_1",
        amount_minor: 5000,
        currency: "INR",
        action: "refund",
        metadata_hash: new Uint8Array(32),
      },
      { genesisHash: new Uint8Array(32).fill(1), appId: 782200127, network: "testnet" },
    );
    expect(
      verifier.verifyOffchain(compApc2, {
        expectedOraclePublicKey: signer.publicKey,
        expectedKeyId: signer.keyId,
      }).valid,
    ).toBe(false);
    expect(
      verifier.verifyOffchain(compApc2, {
        expectedOraclePublicKey: signer.publicKey,
        expectedKeyId: signer.keyId,
        allowCompensating: true,
      }).valid,
    ).toBe(true);

    const evRes = await request(app).get(`/cases/${caseId}/evidence`);
    expect(
      verifyEvidenceBundle(evRes.body, {
        expectedOraclePublicKey: signer.publicKey,
        expectedKeyId: signer.keyId,
      }).valid,
    ).toBe(true);
  });

  it("POST /cases/:caseId/remedy preserves original SETTLED receipt and existing tx_id", async () => {
    const { app, caseRepo, signer } = setupEvidenceApp();
    const sim = await request(app)
      .post("/demo/simulate")
      .send({ scenario: "happy_path", anchoring_enabled: true });
    expect(sim.status).toBe(200);
    expect(sim.body.case.attestation_state).toBe("QUEUED");
    const caseId = sim.body.case.case_id as string;

    await caseRepo.appendEventAndReceipt(
      {
        case_id: caseId,
        event_type: "ATTESTATION_SUBMITTED",
        source: "settlement-worker",
        source_event_id: "tx_ev_sub",
        attestation_state: "SUBMITTED",
      },
      signer,
    );
    await caseRepo.appendEventAndReceipt(
      {
        case_id: caseId,
        event_type: "ATTESTATION_CONFIRMED",
        source: "settlement-worker",
        source_event_id: "tx_ev_1",
        attestation_state: "CONFIRMED",
        tx_id: "TX_ORIGINAL_KEEP",
      },
      signer,
    );

    const remedy = await request(app)
      .post(`/cases/${caseId}/remedy`)
      .send({ event_type: "REFUND_CONFIRMED", reason: "customer refund" });
    expect(remedy.status).toBe(200);
    expect(remedy.body.tx_id).toBe("TX_ORIGINAL_KEEP");
    expect(remedy.body.preserved_original_history).toBe(true);
    expect(remedy.body.payment_state).toBe("REFUNDED");
    expect(remedy.body.attestation_state).toBe("CONFIRMED");

    const ev = await request(app).get(`/cases/${caseId}/evidence`);
    const receipts = ev.body.status_receipts as Array<{ event_type: string; payment_state: string }>;
    expect(receipts.some((r) => r.event_type === "PAYMENT_SETTLED" && r.payment_state === "SETTLED")).toBe(true);
    expect(receipts.at(-1)?.event_type).toBe("REFUND_CONFIRMED");
  });

  it("POST /x402/resource/:slug never issues a second 402 for an existing Idempotency-Key", async () => {
    const { app } = setupEvidenceApp();

    const unpaid = await request(app).post("/x402/resource/market-report").send({});
    expect(unpaid.status).toBe(402);
    expect(unpaid.body.payment_terms_fingerprint).toMatch(/^[0-9a-f]{64}$/);

    const idemKey = "x402_idem_drop_1";
    const dropped = await request(app)
      .post("/x402/resource/market-report")
      .set("Idempotency-Key", idemKey)
      .set("X-Payment", "simulated")
      .send({ drop_response: true });
    expect(dropped.status).toBe(504);
    expect(dropped.body.payment_state).toBe("SETTLED");
    expect(dropped.body.fulfillment_state).toBe("DELIVERY_UNCONFIRMED");

    // Retry WITHOUT X-Payment header must recover and NEVER return 402.
    const retry = await request(app)
      .post("/x402/resource/market-report")
      .set("Idempotency-Key", idemKey)
      .send({});
    expect(retry.status).toBe(200);
    expect(retry.body.recovered).toBe(true);
    expect(retry.body.duplicate_charge).toBe(false);
    expect(retry.body.artifact.delivery_digest).toMatch(/^[0-9a-f]{64}$/);

    // Subsequent retry returns cached artifact.
    const replay = await request(app)
      .post("/x402/resource/market-report")
      .set("Idempotency-Key", idemKey)
      .send({});
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.artifact.delivery_digest).toBe(retry.body.artifact.delivery_digest);

    // Mutated terms under same idempotency key returns 409 TERMS_MISMATCH (never 402!).
    const mismatch = await request(app)
      .post("/x402/resource/market-report")
      .set("Idempotency-Key", idemKey)
      .send({ amount_minor: 9999 });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe("TERMS_MISMATCH");

    // settlement_pending case returns 202 on initial submit and retry (never 402!).
    const pendKey = "x402_idem_pending_1";
    const pend1 = await request(app)
      .post("/x402/resource/market-report")
      .set("Idempotency-Key", pendKey)
      .set("X-Payment", "simulated")
      .send({ settlement_pending: true });
    expect(pend1.status).toBe(202);
    const pend2 = await request(app)
      .post("/x402/resource/market-report")
      .set("Idempotency-Key", pendKey)
      .send({});
    expect(pend2.status).toBe(202);
    expect(pend2.body.status).toBe("settlement_pending");
  });

  it("replays case SSE events strictly after Last-Event-ID / afterSequence cursor", async () => {
    const { app, caseRepo, signer } = setupEvidenceApp();
    const sim = await request(app).post("/demo/simulate").send({ scenario: "happy_path" });
    const caseId = sim.body.case.case_id as string; // creates sequences 1, 2, 3

    const server = http.createServer(app);
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const received = await new Promise<string>((resolveStream, rejectStream) => {
        let data = "";
        const req = http.get(
          `http://127.0.0.1:${port}/cases/${caseId}/events`,
          { headers: { "Last-Event-ID": "2" } },
          (res) => {
            expect(res.statusCode).toBe(200);
            res.on("data", (chunk) => {
              data += chunk.toString("utf8");
              if (data.includes("id: 3") && !data.includes("id: 4")) {
                void caseRepo.appendEventAndReceipt(
                  {
                    case_id: caseId,
                    event_type: "REMEDY_REQUIRED",
                    source: "test",
                    source_event_id: "live_ev_4",
                    fulfillment_state: "REMEDY_REQUIRED",
                  },
                  signer,
                );
              }
              if (data.includes("id: 4")) {
                req.destroy();
                resolveStream(data);
              }
            });
          },
        );
        req.on("error", (err) => {
          if (!data.includes("id: 4")) rejectStream(err);
        });
      });

      expect(received).not.toContain("id: 1\n");
      expect(received).not.toContain("id: 2\n");
      expect(received).toContain("id: 3\n");
      expect(received).toContain("id: 4\n");
      expect(received).toContain("event: REMEDY_REQUIRED");
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it("skips on-chain readiness checks when ALGOPAY_ANCHOR_ENABLED=false and runs sorted SQL migrations", async () => {
    const { app } = setupEvidenceApp({ anchorEnabled: false });
    const ready = await request(app).get("/health/ready");
    expect(ready.status).toBe(200);
    expect(ready.body.ready).toBe(true);
    expect(ready.body.anchoring_enabled).toBe(false);
    expect(ready.body.checks.algod).toEqual({ ok: true, skipped: true, reason: "offchain" });
    expect(ready.body.checks.fee_payer_balance).toEqual({
      ok: true,
      skipped: true,
      reason: "offchain",
    });
    expect(ready.body.checks.contract_mbr_headroom).toEqual({
      ok: true,
      skipped: true,
      reason: "offchain",
    });

    const appliedSql: string[] = [];
    const tracked = new Set<string>();
    const fakePool = {
      async query(sql: string, params?: unknown[]) {
        appliedSql.push(sql);
        if (sql.includes("SELECT filename FROM schema_migrations")) {
          return { rows: [...tracked].map((filename) => ({ filename })) } as never;
        }
        if (sql.includes("INSERT INTO schema_migrations") && params?.[0]) {
          tracked.add(String(params[0]));
        }
        return { rows: [] } as never;
      },
    };
    const files = await runMigrations(fakePool, resolve("src/db/migrations"));
    expect(files).toEqual([
      "001_init.sql",
      "002_evidence_recovery.sql",
      "003_auth_context.sql",
    ]);
    expect(appliedSql.some((s) => s.includes("CREATE TABLE IF NOT EXISTS schema_migrations"))).toBe(true);
    // Second run must skip already-applied migrations idempotently
    const rerunFiles = await runMigrations(fakePool, resolve("src/db/migrations"));
    expect(rerunFiles).toEqual([]);

    const mig2 = readFileSync(resolve("src/db/migrations/002_evidence_recovery.sql"), "utf8");
    expect(mig2).toContain("CREATE TABLE IF NOT EXISTS payment_cases");
    expect(mig2).toContain("CREATE TABLE IF NOT EXISTS evidence_events");
    expect(mig2).toContain("CREATE TABLE IF NOT EXISTS status_receipts");
    expect(mig2).toContain("CREATE TABLE IF NOT EXISTS outbox_jobs");
    expect(mig2).toContain("algopay_prevent_evidence_mutation");
  });
});
