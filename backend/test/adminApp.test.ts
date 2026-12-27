import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createAdminApp } from "../src/adminApp.js";
import { loadEnv } from "../src/config/env.js";
import { mintAdminSessionToken } from "../src/middleware/sseAuth.js";
import { createMetricsRegistry } from "../src/telemetry/metrics.js";

function setupAdmin() {
  const env = loadEnv({
    NODE_ENV: "test",
    ADMIN_SESSION_SECRET: "admin-session-secret-0123456789",
    ALGO_APP_ID: "482910482",
    ALGO_NETWORK: "testnet",
  });
  const metricsBundle = createMetricsRegistry();
  const triggerPrune = vi.fn(async () => ({
    candidates: 2,
    pruned: 2,
    txIds: ["TX_PRUNE"],
    headroomMicroAlgo: 1_500_000n,
    lowHeadroom: false,
  }));
  const triggerReconcile = vi.fn(async () => ({
    scanned: 4,
    enqueued: 1,
    alreadyKnown: 3,
    errors: 0,
  }));

  const app = createAdminApp({
    env,
    metricsBundle,
    getStatus: async () => ({
      network: "testnet",
      app_id: 482910482,
      active_oracle_count: 2,
      paused: false,
    }),
    triggerPrune,
    triggerReconcile,
    checkOracle: async (keyIdHex) => ({ key_id: keyIdHex, active: true }),
    checkPolicy: async (currency, action) => ({
      currency,
      action,
      enabled: true,
      min_amount_minor: "100",
    }),
  });

  const token = mintAdminSessionToken(env.ADMIN_SESSION_SECRET, 300);
  return { app, token, triggerPrune, triggerReconcile };
}

describe("isolated adminApp", () => {
  it("rejects unauthenticated requests with 401", async () => {
    const { app } = setupAdmin();
    expect((await request(app).get("/admin/status")).status).toBe(401);
    expect((await request(app).post("/admin/locks/prune")).status).toBe(401);
    expect((await request(app).get("/metrics")).status).toBe(401);
  });

  it("returns 404 for removed signing routes (add/remove/set_policy/pause)", async () => {
    const { app, token } = setupAdmin();
    const auth = { "x-admin-session": token };
    expect((await request(app).post("/admin/oracle/add").set(auth).send({ address: "X" })).status).toBe(404);
    expect((await request(app).post("/admin/oracle/remove").set(auth).send({ address: "X" })).status).toBe(404);
    expect((await request(app).post("/admin/policy/set").set(auth).send({})).status).toBe(404);
    expect((await request(app).post("/admin/pause").set(auth).send({ paused: true })).status).toBe(404);
  });

  it("serves operational status, prune, reconcile, oracle/policy checks, and Prometheus /metrics", async () => {
    const { app, token, triggerPrune, triggerReconcile } = setupAdmin();
    const auth = { Authorization: `Bearer ${token}` };

    const st = await request(app).get("/admin/status").set(auth);
    expect(st.status).toBe(200);
    expect(st.body.active_oracle_count).toBe(2);

    const prune = await request(app).post("/admin/locks/prune").set(auth);
    expect(prune.status).toBe(200);
    expect(prune.body.pruned).toBe(2);
    expect(prune.body.headroom_microalgo).toBe("1500000");
    expect(triggerPrune).toHaveBeenCalledOnce();

    const rec = await request(app).post("/admin/reconcile/trigger").set(auth);
    expect(rec.status).toBe(200);
    expect(rec.body.enqueued).toBe(1);
    expect(triggerReconcile).toHaveBeenCalledOnce();

    const chkOracle = await request(app).get("/admin/oracle/check?key_id=abcd").set(auth);
    expect(chkOracle.status).toBe(200);
    expect(chkOracle.body.active).toBe(true);

    const chkPolicy = await request(app).get("/admin/policy/check?currency=INR&action=unlock").set(auth);
    expect(chkPolicy.status).toBe(200);
    expect(chkPolicy.body.enabled).toBe(true);

    const met = await request(app).get("/metrics").set(auth);
    expect(met.status).toBe(200);
    expect(met.text).toContain("algopay_webhooks_total");
  });
});
