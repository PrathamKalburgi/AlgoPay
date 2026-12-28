import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TESTNET_FACILITATOR_URL,
  TESTNET_USDC_ASA_ID,
  X402FacilitatorClient,
  type X402PaymentRequirements,
} from "../src/x402/facilitatorClient.js";

const REQS: X402PaymentRequirements = {
  scheme: "exact",
  network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=",
  asset: String(TESTNET_USDC_ASA_ID),
  payTo: "DNLDOCP65BLFRJS57BWR76IVYFGELN3H7KEM2UXUMH4UMLJGDOHH3YOOPY",
  amount: "500000",
  resource: "/x402/v2/resource/market-report",
};

describe("X402FacilitatorClient (real /verify + /settle HTTP flow)", () => {
  it("defaults to GoPlausible TestNet facilitator URL and TestNet USDC ASA", () => {
    const client = new X402FacilitatorClient();
    expect(client.facilitatorUrl).toBe(DEFAULT_TESTNET_FACILITATOR_URL);
    expect(TESTNET_USDC_ASA_ID).toBe(10458941);
  });

  it("verifies and settles cleanly via mock HTTP facilitator", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith("/verify")) {
        return new Response(JSON.stringify({ isValid: true, payer: "PAYER_ADDR" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.endsWith("/settle")) {
        return new Response(
          JSON.stringify({
            success: true,
            status: "settled",
            transaction: "TXID_TEST_12345",
            network: REQS.network,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const client = new X402FacilitatorClient({
      facilitatorUrl: "https://facilitator.example.test",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const v = await client.verify({ payload: "signed-group" }, REQS);
    expect(v.isValid).toBe(true);
    expect(v.payer).toBe("PAYER_ADDR");

    const s = await client.settle({ payload: "signed-group" }, REQS);
    expect(s.settlement.kind).toBe("SETTLED");
    expect(s.settlement.txHash).toBe("TXID_TEST_12345");
    expect(s.provenance.verification_method).toBe("x402_facilitator_settle");
    expect(s.provenance.settlement_certainty).toBe("final");
    expect(s.provenance.verifier_id).toBe("x402:facilitator.example.test");
  });

  it("normalizes settlement_pending without allowing duplicate payment", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          success: false,
          settlement_pending: true,
          status: "settlement_pending",
          network: REQS.network,
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      ),
    );
    const client = new X402FacilitatorClient({
      facilitatorUrl: "https://facilitator.example.test",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const out = await client.settle({ payload: "tx" }, REQS);
    expect(out.settlement.kind).toBe("SETTLEMENT_PENDING");
    expect(out.settlement.duplicatePaymentAllowed).toBe(false);
    expect(out.settlement.shouldInitiateNewPayment).toBe(false);
    expect(out.provenance.settlement_certainty).toBe("pending");
  });

  it("rejects non-Algorand networks and invalid signatures", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ isValid: false, invalidReason: "bad_signature" }), {
        status: 200,
      }),
    );
    const client = new X402FacilitatorClient({
      facilitatorUrl: "https://facilitator.example.test",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const wrongNet = await client.verify({}, { ...REQS, network: "eip155:8453" });
    expect(wrongNet.isValid).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    const badSig = await client.verify({}, REQS);
    expect(badSig.isValid).toBe(false);
    expect(badSig.invalidReason).toBe("bad_signature");
  });
});
