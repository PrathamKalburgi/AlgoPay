/**
 * Tests for dashboard stats, v3 transaction decoding, and SSE client cap.
 */

require("./setup");
const http = require("http");
const request = require("supertest");
const { publicApp } = require("../index");

function openSseClient(port) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: "/events", method: "GET" },
      (res) => {
        res.resume();
        resolve({ req, res });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

describe("Public API - Dashboard & SSE", () => {
  it("GET /dashboard/stats should include explorer_base", async () => {
    const response = await request(publicApp).get("/dashboard/stats");

    expect(response.status).toBe(200);
    expect(typeof response.body.explorer_base).toBe("string");
    expect(response.body.explorer_base.length).toBeGreaterThan(0);
  });

  it("GET /dashboard/transactions should decode algosdk v3 Uint8Array notes and bigint round fields", async () => {
    const response = await request(publicApp).get("/dashboard/transactions");

    expect(response.status).toBe(200);
    expect(response.body.count).toBe(1);
    expect(response.body.transactions[0]).toMatchObject({
      txId: "MOCK_V3_TXID",
      round: 10001,
      timestamp: 1700000000,
      payment_id: "pay_v3",
      canonical_id: "razorpay:pay_v3",
      amount: 750,
      currency: "INR",
      provider: "razorpay",
    });
  });

  it("GET /events should return 503 once MAX_SSE_CLIENTS (50) is reached", async () => {
    const server = await new Promise((resolve) => {
      const s = publicApp.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address();
    const clients = [];

    try {
      for (let i = 0; i < 50; i++) {
        const client = await openSseClient(port);
        expect(client.res.statusCode).toBe(200);
        clients.push(client);
      }

      const overflow = await openSseClient(port);
      expect(overflow.res.statusCode).toBe(503);
      overflow.req.destroy();
    } finally {
      const closed = clients.map(
        (client) =>
          new Promise((resolve) => {
            if (client.res.destroyed || client.res.closed) return resolve();
            client.res.once("close", resolve);
            client.req.destroy();
          })
      );
      await Promise.all(closed);
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    }
  });
});
