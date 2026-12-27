import http from "node:http";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { InMemoryOrderStore } from "@algopayoracle/oracle-sdk/stores";
import { createPublicApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";
import { InMemorySettlementRepo } from "../src/db/settlementRepo.js";
import {
  SseConnectionTracker,
  mintSseToken,
  verifySseToken,
} from "../src/middleware/sseAuth.js";
import { InlineSettlementQueue } from "../src/queue/settlementQueue.js";
import { InMemoryOrderEventBus } from "../src/services/eventBus.js";
import { createMetricsRegistry } from "../src/telemetry/metrics.js";

describe("SSE capability tokens and caps", () => {
  const secret = "sse-test-secret-0123456789";

  it("binds tokens strictly to order_id and expiry", () => {
    const t = mintSseToken("order_1", secret, 60, 1000);
    expect(verifySseToken(t, "order_1", secret, 1050).valid).toBe(true);
    expect(verifySseToken(t, "order_2", secret, 1050).valid).toBe(false);
    expect(verifySseToken(t, "order_1", secret, 1061).valid).toBe(false);
    expect(verifySseToken("tampered", "order_1", secret, 1050).valid).toBe(false);
  });

  it("rejects cross-order token with 401 and enforces per-IP cap with 503", async () => {
    const env = loadEnv({
      NODE_ENV: "test",
      DEMO_MODE: "true",
      SSE_TOKEN_SECRET: secret,
      SSE_MAX_GLOBAL: "10",
      SSE_MAX_PER_IP: "2",
    });
    const tracker = new SseConnectionTracker(2, 10);
    const eventBus = new InMemoryOrderEventBus();
    const { metrics } = createMetricsRegistry();

    const app = createPublicApp({
      env,
      orderStore: new InMemoryOrderStore(),
      settlementRepo: new InMemorySettlementRepo(),
      queue: new InlineSettlementQueue(),
      eventBus,
      metrics,
      sseTracker: tracker,
      oracleInfo: {
        oracle_key_id: Buffer.alloc(32).toString("base64"),
        scheme_id: 2,
        genesis_hash: Buffer.alloc(32).toString("base64"),
        explorer_base: "https://testnet.explorer.perawallet.app",
      },
    });

    const tok1 = mintSseToken("o1", secret, 300);
    const tok2 = mintSseToken("o2", secret, 300);

    const wrong = await request(app).get(`/orders/o1/events?token=${encodeURIComponent(tok2)}`);
    expect(wrong.status).toBe(401);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const waitStatus = (r: http.ClientRequest) =>
      new Promise<number>((resolve, reject) => {
        r.once("response", (res) => resolve(res.statusCode ?? 0));
        r.once("error", reject);
      });

    const req1 = http.get(`http://127.0.0.1:${port}/orders/o1/events?token=${encodeURIComponent(tok1)}`);
    const p1 = waitStatus(req1);
    const req2 = http.get(`http://127.0.0.1:${port}/orders/o1/events?token=${encodeURIComponent(tok1)}`);
    const p2 = waitStatus(req2);

    try {
      expect(await p1).toBe(200);
      expect(await p2).toBe(200);

      const third = await request(app).get(`/orders/o1/events?token=${encodeURIComponent(tok1)}`);
      expect(third.status).toBe(503);
    } finally {
      req1.destroy();
      req2.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
