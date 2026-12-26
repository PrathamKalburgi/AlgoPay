import { describe, expect, it, vi } from "vitest";
import { createFailoverClients, NETWORKS } from "../src/networks.js";

describe("createFailoverClients", () => {
  it("orders testnet endpoints nodely -> algonode.xyz -> algonode.network", () => {
    expect(NETWORKS.testnet.algodUrls).toEqual([
      "https://testnet-api.4160.nodely.dev",
      "https://testnet-api.algonode.xyz",
      "https://testnet-api.algonode.network",
    ]);
    expect(NETWORKS.testnet.indexerUrls).toEqual([
      "https://testnet-idx.4160.nodely.dev",
      "https://testnet-idx.algonode.xyz",
      "https://testnet-idx.algonode.network",
    ]);
  });

  it("fails over from primary Nodely URL to algonode.xyz on 503", async () => {
    const calledUrls: string[] = [];
    const fakeFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calledUrls.push(url);
      if (url.startsWith("https://testnet-api.4160.nodely.dev")) {
        return new Response("service unavailable", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          "consensus-version": "v41",
          fee: 0,
          "genesis-hash": "SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=",
          "genesis-id": "testnet-v1.0",
          "last-round": 12345,
          "min-fee": 1000,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { algod } = createFailoverClients("testnet", {
      fetchImpl: fakeFetch as typeof fetch,
      maxRetriesPerEndpoint: 0,
      baseBackoffMs: 1,
    });

    const sp = await algod.getTransactionParams().do();
    expect(sp.minFee).toBe(1000n);
    expect(calledUrls.some((u) => u.startsWith("https://testnet-api.4160.nodely.dev"))).toBe(true);
    expect(calledUrls.some((u) => u.startsWith("https://testnet-api.algonode.xyz"))).toBe(true);
  });

  it("retries 429 and sends optional API token header", async () => {
    const capturedHeaders: Array<Headers> = [];
    let attempt = 0;
    const fakeFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      capturedHeaders.push(new Headers(init?.headers));
      attempt += 1;
      if (attempt === 1) {
        return new Response("rate limited", { status: 429 });
      }
      return new Response(
        JSON.stringify({ "last-round": 999 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { algod } = createFailoverClients("testnet", {
      algodToken: "secret-token",
      fetchImpl: fakeFetch as typeof fetch,
      maxRetriesPerEndpoint: 1,
      baseBackoffMs: 1,
    });

    const status = await algod.status().do();
    expect(status.lastRound).toBe(999n);
    expect(attempt).toBe(2);
    expect(capturedHeaders[0]!.get("x-algo-api-token")).toBe("secret-token");
  });
});
