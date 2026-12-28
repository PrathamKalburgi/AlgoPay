import crypto from "node:crypto";
import algosdk from "algosdk";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { LocalMnemonicSigner } from "@algopayoracle/oracle-sdk";
import { RazorpayAdapter } from "@algopayoracle/oracle-sdk/adapters";
import { InMemoryOrderStore } from "@algopayoracle/oracle-sdk/stores";
import { createPublicApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import { InMemoryCaseRepo } from "../src/db/caseRepo.js";
import { InMemorySettlementRepo } from "../src/db/settlementRepo.js";
import { InMemoryOutboxStore } from "../src/queue/outboxPublisher.js";
import { processReconciliationJob } from "../src/queue/reconciliationWorker.js";
import { InlineSettlementQueue } from "../src/queue/settlementQueue.js";
import { InMemoryCaseWakeupBus, InMemoryOrderEventBus } from "../src/services/eventBus.js";
import { createMetricsRegistry } from "../src/telemetry/metrics.js";

function setupMockedApp(paymentLookupStatus: "authorized" | "captured") {
  const acct = algosdk.generateAccount();
  const signer = new LocalMnemonicSigner(algosdk.secretKeyToMnemonic(acct.sk));
  const outboxStore = new InMemoryOutboxStore();
  const caseRepo = new InMemoryCaseRepo(outboxStore, new InMemoryCaseWakeupBus());
  const orderStore = new InMemoryOrderStore();
  const settlementRepo = new InMemorySettlementRepo();
  const keySecret = "mock_rzp_secret";
  const webhookSecret = "mock_wh_secret";

  const razorpay = new RazorpayAdapter({
    keyId: "rzp_mock_key",
    keySecret,
    webhookSecret,
    orderStore,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes("/v1/payments/")) {
        return new Response(
          JSON.stringify({
            id: u.split("/").pop(),
            status: paymentLookupStatus,
            amount: 5000,
            currency: "INR",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ id: "order_mock_1", amount: 5000, currency: "INR" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  const env = loadEnv({
    NODE_ENV: "test",
    ALGOPAY_ANCHOR_ENABLED: "true",
    ALGO_NETWORK: "testnet",
    ALGO_APP_ID: "782200127",
    SSE_TOKEN_SECRET: "test-sse-secret-1234567890",
    RAZORPAY_KEY_ID: "rzp_mock_key",
    RAZORPAY_KEY_SECRET: keySecret,
    RAZORPAY_WEBHOOK_SECRET: webhookSecret,
  });

  const app = createPublicApp({
    env,
    orderStore,
    settlementRepo,
    queue: new InlineSettlementQueue(),
    eventBus: new InMemoryOrderEventBus(),
    caseRepo,
    receiptSigner: signer,
    adapters: { razorpay },
    metrics: createMetricsRegistry().metrics,
    oracleInfo: {
      oracle_key_id: Buffer.from(signer.keyId).toString("base64"),
      scheme_id: signer.schemeId,
      genesis_hash: Buffer.alloc(32, 1).toString("base64"),
      explorer_base: "https://testnet.explorer.perawallet.app",
    },
  });

  return { app, orderStore, caseRepo, outboxStore, signer, keySecret, webhookSecret };
}

describe("c4bf706 regression fixes: reconciliation case_id, outbox attest, pending->settled", () => {
  it("includes case_id in reconcile-payment job, falls back to canonical_id, and transitions pending->settled on webhook", async () => {
    const { app, orderStore, caseRepo, outboxStore, signer, keySecret, webhookSecret } =
      setupMockedApp("authorized");

    await orderStore.set("order_mock_1", {
      amount_minor: 5000,
      currency: "INR",
      action: "pass:access",
      metadata_hash_hex: "aa".repeat(32),
    });

    const sig = crypto
      .createHmac("sha256", keySecret)
      .update("order_mock_1|pay_pend_1")
      .digest("hex");

    // 1. Pending client callback -> SETTLEMENT_PENDING + reconcile-payment outbox job WITH case_id
    const vp = await request(app).post("/verify-payment").send({
      razorpay_order_id: "order_mock_1",
      razorpay_payment_id: "pay_pend_1",
      razorpay_signature: sig,
    });
    expect(vp.status).toBe(202);
    expect(vp.body.status).toBe("settlement_pending");

    const jobs1 = await outboxStore.listAll();
    const reconJob = jobs1.find((j) => j.topic === "reconcile-payment");
    expect(reconJob).toBeDefined();
    expect(reconJob!.payload.case_id).toMatch(/^case_/);
    expect(reconJob!.payload.canonical_id).toBe("razorpay:pay_pend_1");

    const pendingCase = await caseRepo.getCaseByCanonicalId("razorpay:pay_pend_1");
    expect(pendingCase?.payment_state).toBe("SETTLEMENT_PENDING");
    expect(pendingCase?.case_id).toBe(reconJob!.payload.case_id);

    // 2. reconciliationWorker also succeeds via canonical_id fallback when case_id is omitted
    const reconRes = await processReconciliationJob(
      "reconcile-payment",
      { canonical_id: "razorpay:pay_pend_1" },
      {
        caseRepo,
        receiptSigner: signer,
        paymentLookup: {
          lookupPaymentStatus: async () => ({
            status: "PENDING",
            source: "mock-lookup",
            source_event_id: "ev_still_pending",
          }),
        },
      },
    );
    expect(reconRes.action).toBe("retry_scheduled");

    // 3. Webhook confirms captured -> transitions existing case SETTLEMENT_PENDING -> SETTLED + outbox attest-settlement
    const whBody = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_pend_1",
            order_id: "order_mock_1",
            status: "captured",
            amount: 5000,
            currency: "INR",
            notes: { action: "pass:access", metadata_hash: "aa".repeat(32) },
          },
        },
      },
    });
    const whSig = crypto.createHmac("sha256", webhookSecret).update(whBody).digest("hex");
    const wh = await request(app)
      .post("/webhook/razorpay")
      .set("Content-Type", "application/json")
      .set("X-Razorpay-Signature", whSig)
      .send(whBody);
    expect(wh.status).toBe(200);

    const updatedCase = await caseRepo.getCaseByCanonicalId("razorpay:pay_pend_1");
    expect(updatedCase?.payment_state).toBe("SETTLED");
    expect(updatedCase?.attestation_state).toBe("QUEUED");

    const jobs2 = await outboxStore.listAll();
    const attestJob = jobs2.find((j) => j.topic === "attest-settlement");
    expect(attestJob).toBeDefined();
    expect(attestJob!.payload.case_id).toBe(pendingCase?.case_id);
    expect(attestJob!.payload.canonical_id).toBe("razorpay:pay_pend_1");
  });

  it("enqueues attest-settlement in the transactional outbox when payment is initially SETTLED", async () => {
    const { app, orderStore, caseRepo, outboxStore, keySecret } = setupMockedApp("captured");

    await orderStore.set("order_mock_1", {
      amount_minor: 5000,
      currency: "INR",
      action: "pass:access",
      metadata_hash_hex: "bb".repeat(32),
    });

    const sig = crypto
      .createHmac("sha256", keySecret)
      .update("order_mock_1|pay_cap_1")
      .digest("hex");

    const vp = await request(app).post("/verify-payment").send({
      razorpay_order_id: "order_mock_1",
      razorpay_payment_id: "pay_cap_1",
      razorpay_signature: sig,
    });
    expect(vp.status).toBe(202);

    const c = await caseRepo.getCaseByCanonicalId("razorpay:pay_cap_1");
    expect(c?.payment_state).toBe("SETTLED");
    expect(c?.attestation_state).toBe("QUEUED");

    const jobs = await outboxStore.listAll();
    const attestJob = jobs.find((j) => j.topic === "attest-settlement");
    expect(attestJob).toBeDefined();
    expect(attestJob!.payload.case_id).toBe(c?.case_id);
    expect(attestJob!.payload.canonical_id).toBe("razorpay:pay_cap_1");
  });
});
