import crypto from "node:crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { APC2Credential } from "@algopayoracle/oracle-sdk";
import { RazorpayAdapter } from "@algopayoracle/oracle-sdk/adapters";
import { InMemoryOrderStore } from "@algopayoracle/oracle-sdk/stores";
import { createPublicApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import { InMemorySettlementRepo } from "../src/db/settlementRepo.js";
import { mintSseToken } from "../src/middleware/sseAuth.js";
import { InlineSettlementQueue } from "../src/queue/settlementQueue.js";
import { InMemoryOrderEventBus, type OrderPipelineEvent } from "../src/services/eventBus.js";
import { createMetricsRegistry } from "../src/telemetry/metrics.js";

function setupTestApp() {
  const env = loadEnv({
    NODE_ENV: "test",
    DEMO_MODE: "true",
    ALGO_NETWORK: "testnet",
    ALGO_APP_ID: "482910482",
    SSE_TOKEN_SECRET: "test-sse-secret-1234567890",
    RAZORPAY_KEY_ID: "rzp_test_123",
    RAZORPAY_KEY_SECRET: "rzp_secret_123",
    RAZORPAY_WEBHOOK_SECRET: "rzp_whsec_123",
  });
  const orderStore = new InMemoryOrderStore();
  const settlementRepo = new InMemorySettlementRepo();
  const queue = new InlineSettlementQueue();
  const enqueueSpy = vi.spyOn(queue, "enqueue");
  const eventBus = new InMemoryOrderEventBus();
  const { metrics } = createMetricsRegistry();

  const razorpayAdapter = new RazorpayAdapter({
    keyId: env.RAZORPAY_KEY_ID!,
    keySecret: env.RAZORPAY_KEY_SECRET!,
    webhookSecret: env.RAZORPAY_WEBHOOK_SECRET!,
    orderStore,
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (init?.method === "GET" || u.includes("/v1/payments/")) {
        const paymentId = u.split("/").pop() ?? "pay_mock";
        return new Response(
          JSON.stringify({ id: paymentId, status: "captured", amount: 10050, currency: "INR" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { amount: number; currency: string };
      return new Response(
        JSON.stringify({ id: "order_rzp_123", amount: body.amount, currency: body.currency }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  const app = createPublicApp({
    env,
    orderStore,
    settlementRepo,
    queue,
    eventBus,
    metrics,
    adapters: { razorpay: razorpayAdapter },
    oracleInfo: {
      oracle_key_id: Buffer.alloc(32, 2).toString("base64"),
      scheme_id: 2,
      genesis_hash: Buffer.alloc(32, 1).toString("base64"),
      explorer_base: "https://testnet.explorer.perawallet.app",
    },
    getChainStats: async () => ({
      total_verified: 42,
      oracle_count: 3,
      active_oracle_count: 2,
      paused: false,
      immutable: false,
    }),
    verifyOnChain: async (txId) => ({
      valid: txId === "TX_VALID",
      txId,
      event:
        txId === "TX_VALID"
          ? {
              canonical_id: "razorpay:pay_1",
              action: "unlock",
              currency: "INR",
              amount_minor: 10050n,
              timestamp: 1766758000n,
              expires_at: 1766758300n,
              scheme_id: 2,
              oracle_key_id: new Uint8Array(32).fill(2),
              metadata_hash: new Uint8Array(32),
              signer_bitmask: 0n,
            }
          : undefined,
      reason: txId === "TX_VALID" ? undefined : "not found",
    }),
    verifyOffchain: () => ({ valid: true, version: "2" }),
    readinessChecks: {
      checkAlgod: async () => ({ ok: true, round: 12345 }),
      checkRedis: async () => ({ ok: true }),
      checkPostgres: async () => ({ ok: true }),
      checkFeePayerBalance: async () => ({ ok: true, microAlgo: 5_000_000n }),
      checkContractMbrHeadroom: async () => ({ ok: true, microAlgo: 2_000_000n }),
    },
  });

  return { app, env, orderStore, settlementRepo, queue, enqueueSpy, eventBus };
}

describe("public app routes", () => {
  it("POST /create-order rejects bare amount with 400 and returns sse_token for amount_minor", async () => {
    const { app } = setupTestApp();

    const bad = await request(app)
      .post("/create-order")
      .send({ amount: 100, currency: "INR", action: "unlock" });
    expect(bad.status).toBe(400);

    const ok = await request(app)
      .post("/create-order")
      .send({ amount_minor: 10050, currency: "INR", action: "pro_tier" });
    expect(ok.status).toBe(200);
    expect(ok.body.order_id).toBe("order_rzp_123");
    expect(ok.body.amount_minor).toBe(10050);
    expect(ok.body.currency).toBe("INR");
    expect(typeof ok.body.sse_token).toBe("string");
    expect(ok.body.sse_token.length).toBeGreaterThan(10);
    expect(ok.headers["x-request-id"]).toBeTruthy();
  });

  it("ignores tampered action/amount_minor/metadata_hash in POST /verify-payment", async () => {
    const { app, orderStore, settlementRepo } = setupTestApp();
    await orderStore.set("order_tamper", {
      amount_minor: 10050,
      currency: "INR",
      action: "unlock",
      metadata_hash_hex: "11".repeat(32),
    });

    const sig = crypto
      .createHmac("sha256", "rzp_secret_123")
      .update("order_tamper|pay_tamper")
      .digest("hex");

    const res = await request(app).post("/verify-payment").send({
      razorpay_order_id: "order_tamper",
      razorpay_payment_id: "pay_tamper",
      razorpay_signature: sig,
      action: "admin",
      amount_minor: 9999999,
      metadata_hash: "ff".repeat(32),
    });

    expect(res.status).toBe(202);
    expect(res.body.accepted).toBe(true);
    expect(res.body.deduplicated).toBe(false);

    const row = await settlementRepo.findByCanonicalId("razorpay:pay_tamper");
    expect(row?.action).toBe("unlock");
    expect(row?.amount_minor).toBe(10050);
    expect(row?.metadata_hash.toString("hex")).toBe("11".repeat(32));
  });

  it("deduplicates concurrent POST /verify-payment and POST /webhook/razorpay onto ONE enqueue", async () => {
    const { app, orderStore, enqueueSpy, settlementRepo } = setupTestApp();
    await orderStore.set("order_race", {
      amount_minor: 25000,
      currency: "INR",
      action: "unlock",
      metadata_hash_hex: "00".repeat(32),
    });

    const paymentId = "pay_race_1";
    const clientSig = crypto
      .createHmac("sha256", "rzp_secret_123")
      .update(`order_race|${paymentId}`)
      .digest("hex");

    const whPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: paymentId,
            amount: 25000,
            currency: "INR",
            notes: { action: "unlock", metadata_hash: "00".repeat(32) },
          },
        },
      },
    });
    const whSig = crypto
      .createHmac("sha256", "rzp_whsec_123")
      .update(whPayload)
      .digest("hex");

    const [clientRes, whRes] = await Promise.all([
      request(app).post("/verify-payment").send({
        razorpay_order_id: "order_race",
        razorpay_payment_id: paymentId,
        razorpay_signature: clientSig,
      }),
      request(app)
        .post("/webhook/razorpay")
        .set("Content-Type", "application/json")
        .set("X-Razorpay-Signature", whSig)
        .send(whPayload),
    ]);

    expect(clientRes.status).toBe(202);
    expect(whRes.status).toBe(200);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    const dedupedFlags = [clientRes.body.deduplicated, whRes.body.deduplicated];
    expect(dedupedFlags.filter((d) => d === true)).toHaveLength(1);
    expect(dedupedFlags.filter((d) => d === false)).toHaveLength(1);

    // Once confirmed, duplicate verify returns 200 with txId/apc2
    await settlementRepo.updateStatus(`razorpay:${paymentId}`, {
      status: "confirmed",
      tx_id: "TX_DONE",
      apc2_json: { apc: "2" } as APC2Credential,
      confirmed_at: new Date(),
    });
    const repeatWh = await request(app)
      .post("/webhook/razorpay")
      .set("Content-Type", "application/json")
      .set("X-Razorpay-Signature", whSig)
      .send(whPayload);
    expect(repeatWh.status).toBe(200);
    expect(repeatWh.body.deduplicated).toBe(true);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
  });

  it("backfills order_id and emits current status event when /webhook/razorpay wins race before /verify-payment", async () => {
    const { app, env, orderStore, enqueueSpy, settlementRepo, eventBus } = setupTestApp();
    const orderId = "order_wh_first";
    const paymentId = "pay_wh_first";
    await orderStore.set(orderId, {
      amount_minor: 15000,
      currency: "INR",
      action: "unlock",
      metadata_hash_hex: "00".repeat(32),
    });

    const sseToken = mintSseToken(orderId, env.SSE_TOKEN_SECRET, 300);
    const seenEvents: OrderPipelineEvent[] = [];
    eventBus.subscribeOrder(orderId, (ev) => seenEvents.push(ev));

    const whPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: paymentId,
            amount: 15000,
            currency: "INR",
            notes: { action: "unlock", metadata_hash: "00".repeat(32) },
          },
        },
      },
    });
    const whSig = crypto
      .createHmac("sha256", "rzp_whsec_123")
      .update(whPayload)
      .digest("hex");

    const whRes = await request(app)
      .post("/webhook/razorpay")
      .set("Content-Type", "application/json")
      .set("X-Razorpay-Signature", whSig)
      .send(whPayload);
    expect(whRes.status).toBe(200);
    expect(whRes.body.deduplicated).toBe(false);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);

    // Initially webhook row has order_id = null
    expect((await settlementRepo.findByCanonicalId(`razorpay:${paymentId}`))?.order_id).toBeNull();

    // Now client /verify-payment arrives second
    const clientSig = crypto
      .createHmac("sha256", "rzp_secret_123")
      .update(`${orderId}|${paymentId}`)
      .digest("hex");
    const clientRes = await request(app).post("/verify-payment").send({
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: clientSig,
    });
    expect(clientRes.status).toBe(202);
    expect(clientRes.body.deduplicated).toBe(true);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);

    // order_id is now backfilled and /orders/:orderId/status returns the settlement
    const byOrder = await settlementRepo.findByOrderId(orderId);
    expect(byOrder?.canonical_id).toBe(`razorpay:${paymentId}`);
    expect(seenEvents.at(-1)?.status).toBe("queued");

    const statusRes = await request(app).get(
      `/orders/${orderId}/status?token=${encodeURIComponent(sseToken)}`,
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.canonical_id).toBe(`razorpay:${paymentId}`);
    expect(statusRes.body.status).toBe("queued");
  });

  it("returns 413 cleanly on oversized /webhook/* body", async () => {
    const { app } = setupTestApp();
    const huge = JSON.stringify({ pad: "x".repeat(600 * 1024) });
    const res = await request(app)
      .post("/webhook/razorpay")
      .set("Content-Type", "application/json")
      .send(huge);
    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/too large/i);
  });

  it("returns 404 for /admin/* and /metrics on publicApp", async () => {
    const { app } = setupTestApp();
    expect((await request(app).get("/admin/status")).status).toBe(404);
    expect((await request(app).get("/admin/events")).status).toBe(404);
    expect((await request(app).post("/admin/oracle/add")).status).toBe(404);
    expect((await request(app).get("/metrics")).status).toBe(404);
  });

  it("serves locked contract shapes for health, stats, transactions, and verify-proof", async () => {
    const { app, settlementRepo } = setupTestApp();
    await settlementRepo.insertIdempotent({
      canonical_id: "razorpay:pay_tx1",
      provider: "razorpay",
      payment_id: "pay_tx1",
      order_id: "ord_tx1",
      amount_minor: 5000,
      currency: "INR",
      action: "unlock",
      metadata_hash: Buffer.alloc(32),
    });
    await settlementRepo.updateStatus("razorpay:pay_tx1", {
      status: "confirmed",
      tx_id: "TX_1",
      scheme_id: 2,
      oracle_key_id: "key_b64",
      confirmed_at: new Date(),
    });

    const live = await request(app).get("/health/live");
    expect(live.status).toBe(200);
    expect(live.body.ok).toBe(true);

    const ready = await request(app).get("/health/ready");
    expect(ready.status).toBe(200);
    expect(ready.body.ready).toBe(true);

    const stats = await request(app).get("/dashboard/stats");
    expect(stats.status).toBe(200);
    expect(stats.body).toMatchObject({
      scheme_id: 2,
      network: "testnet",
      app_id: 482910482,
      total_verified: 42,
      oracle_count: 3,
      active_oracle_count: 2,
      paused: false,
      immutable: false,
    });
    expect(stats.body.explorer_base).toBe("https://testnet.explorer.perawallet.app");

    const txRes = await request(app).get("/dashboard/transactions");
    expect(txRes.status).toBe(200);
    expect(txRes.body.count).toBe(1);
    expect(txRes.body.transactions[0]).toMatchObject({
      canonical_id: "razorpay:pay_tx1",
      payment_id: "pay_tx1",
      order_id: "ord_tx1",
      amount_minor: 5000,
      currency: "INR",
      txId: "TX_1",
      status: "confirmed",
    });

    const vp = await request(app).get("/verify-proof/TX_VALID");
    expect(vp.status).toBe(200);
    expect(vp.body.valid).toBe(true);
    expect(vp.body.event.amount_minor).toBe("10050");
  });

  it("POST /dashboard/verify-offchain accepts either proof or credential and rejects missing body", async () => {
    const { app } = setupTestApp();

    const viaProof = await request(app)
      .post("/dashboard/verify-offchain")
      .send({ proof: { apc: "2" } });
    expect(viaProof.status).toBe(200);
    expect(viaProof.body.valid).toBe(true);

    const viaCred = await request(app)
      .post("/dashboard/verify-offchain")
      .send({ credential: { apc: "2" } });
    expect(viaCred.status).toBe(200);
    expect(viaCred.body.valid).toBe(true);

    const empty = await request(app).post("/dashboard/verify-offchain").send({});
    expect(empty.status).toBe(400);
    expect(empty.body.valid).toBe(false);
  });
});
