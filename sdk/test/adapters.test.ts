import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  GenericHmacAdapter,
  PayUAdapter,
  PhonePeAdapter,
  RazorpayAdapter,
  StripeAdapter,
} from "../src/adapters/index.js";
import { X402Adapter, matchesAlgorandNetwork } from "../src/adapters/x402.js";
import { InMemoryOrderStore } from "../src/stores/index.js";
import { ProviderAuthError } from "../src/errors.js";

function hmacHex(secret: string, data: Buffer | string, algo: "sha256" | "sha512" = "sha256") {
  return crypto.createHmac(algo, secret).update(data).digest("hex");
}

describe("RazorpayAdapter v2", () => {
  it("preserves exact minor units (INR 9950, JPY 500, KWD 1234) without /100 rounding", () => {
    const webhookSecret = "whsec_test_rzp";
    const adapter = new RazorpayAdapter({
      keyId: "rzp_test_1",
      keySecret: "sec_test_1",
      webhookSecret,
      orderStore: new InMemoryOrderStore(),
    });

    for (const [amount_minor, currency] of [
      [9950, "INR"],
      [500, "JPY"],
      [1234, "KWD"],
    ] as const) {
      const rawBody = Buffer.from(
        JSON.stringify({
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: `pay_${currency}_${amount_minor}`,
                amount: amount_minor,
                currency,
                notes: { action: "mint" },
              },
            },
          },
        }),
      );
      const sig = hmacHex(webhookSecret, rawBody);
      const res = adapter.parseWebhook(rawBody, { "x-razorpay-signature": sig });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.event.amount_minor).toBe(amount_minor);
        expect(res.event.currency).toBe(currency);
        expect(res.event.action).toBe("mint");
        expect(res.event.canonical_id).toBe(`razorpay:pay_${currency}_${amount_minor}`);
      }
    }
  });

  it("never throws on invalid or non-hex webhook signatures", () => {
    const adapter = new RazorpayAdapter({
      keySecret: "sec",
      webhookSecret: "whsec",
      orderStore: new InMemoryOrderStore(),
    });
    const raw = Buffer.from("{}");
    const bad1 = adapter.parseWebhook(raw, { "x-razorpay-signature": "not-hex!!" });
    expect(bad1).toMatchObject({ ok: false, ignored: false, code: "INVALID_SIGNATURE" });
    const bad2 = adapter.parseWebhook(raw, {});
    expect(bad2).toMatchObject({ ok: false, ignored: false, code: "MISSING_SIGNATURE" });
  });

  it("returns MALFORMED_PAYLOAD for invalid notes.metadata_hash hex", () => {
    const webhookSecret = "whsec_test_meta";
    const adapter = new RazorpayAdapter({
      keySecret: "sec",
      webhookSecret,
      orderStore: new InMemoryOrderStore(),
    });
    const raw = Buffer.from(
      JSON.stringify({
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_badmeta",
              amount: 1000,
              currency: "INR",
              notes: { action: "unlock", metadata_hash: "not-64-hex" },
            },
          },
        },
      }),
    );
    const sig = hmacHex(webhookSecret, raw);
    const res = adapter.parseWebhook(raw, { "x-razorpay-signature": sig });
    expect(res).toMatchObject({ ok: false, ignored: false, code: "MALFORMED_PAYLOAD" });
  });

  it("pre-validates currency and action in createOrder before calling fetch", async () => {
    const fakeFetch = vi.fn();
    const adapter = new RazorpayAdapter({
      keyId: "rzp_test",
      keySecret: "rzp_secret",
      orderStore: new InMemoryOrderStore(),
      fetchImpl: fakeFetch as typeof fetch,
    });

    await expect(
      adapter.createOrder({ amount_minor: 1000, currency: "US", action: "unlock" }),
    ).rejects.toThrow(/currency/i);
    await expect(
      adapter.createOrder({ amount_minor: 1000, currency: "INR", action: "a".repeat(65) }),
    ).rejects.toThrow(/action/i);
    await expect(
      adapter.createOrder({ amount_minor: 1000, currency: "INR", action: "bad\naction" }),
    ).rejects.toThrow(/control/i);
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it("locks action + metadata_hash in orderStore & notes, and enforces hex regex on parseClientPayment", async () => {
    const store = new InMemoryOrderStore();
    let capturedBody: Record<string, unknown> | undefined;
    const fakeFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ id: "order_rzp_1" }), { status: 200 });
    });

    const adapter = new RazorpayAdapter({
      keyId: "rzp_test",
      keySecret: "rzp_secret",
      webhookSecret: "rzp_whsec",
      orderStore: store,
      fetchImpl: fakeFetch as typeof fetch,
    });

    const metadataHash = new Uint8Array(32).fill(0xcd);
    const created = await adapter.createOrder({
      amount_minor: 9950,
      currency: "INR",
      action: "pro_unlock",
      metadata_hash: metadataHash,
    });

    expect(created.order_id).toBe("order_rzp_1");
    expect(created.amount_minor).toBe(9950);
    // Razorpay API must receive exact minor units (9950, NOT 995000!)
    expect(capturedBody?.amount).toBe(9950);
    expect((capturedBody?.notes as Record<string, string>)?.action).toBe("pro_unlock");

    // Odd-length or non-hex signature must be rejected (Phase 0 carryover!)
    await expect(
      adapter.parseClientPayment({
        razorpay_order_id: "order_rzp_1",
        razorpay_payment_id: "pay_1",
        razorpay_signature: "zzzz",
      }),
    ).rejects.toThrow(ProviderAuthError);

    await expect(
      adapter.parseClientPayment({
        razorpay_order_id: "order_rzp_1",
        razorpay_payment_id: "pay_1",
        razorpay_signature: "abc", // odd length
      }),
    ).rejects.toThrow(ProviderAuthError);

    const validSig = hmacHex("rzp_secret", "order_rzp_1|pay_1");
    const event = await adapter.parseClientPayment({
      razorpay_order_id: "order_rzp_1",
      razorpay_payment_id: "pay_1",
      razorpay_signature: validSig,
      // Attempted client override must be ignored!
      action: "evil_override",
    });

    expect(event.amount_minor).toBe(9950);
    expect(event.action).toBe("pro_unlock");
    expect(event.metadata_hash).toEqual(metadataHash);
  });
});

describe("StripeAdapter v2", () => {
  it("preserves exact minor units (USD 9950, JPY 500) and returns INVALID_SIGNATURE on bad sig", () => {
    const whsec = "whsec_stripe_test";
    const adapter = new StripeAdapter({ webhookSecret: whsec });
    const ts = Math.floor(Date.now() / 1000);

    for (const [amount_minor, currency] of [
      [9950, "usd"],
      [500, "jpy"],
    ] as const) {
      const raw = Buffer.from(
        JSON.stringify({
          type: "payment_intent.succeeded",
          data: {
            object: {
              id: `pi_${currency}`,
              amount: amount_minor,
              currency,
              metadata: { action: "subscribe" },
            },
          },
        }),
      );
      const v1 = hmacHex(whsec, `${ts}.${raw.toString("utf8")}`);
      const res = adapter.parseWebhook(raw, { "stripe-signature": `t=${ts},v1=${v1}` });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.event.amount_minor).toBe(amount_minor);
        expect(res.event.currency).toBe(currency.toUpperCase());
        expect(res.event.action).toBe("subscribe");
      }
    }

    const tampered = adapter.parseWebhook(Buffer.from("{}"), {
      "stripe-signature": `t=${ts},v1=${"0".repeat(64)}`,
    });
    expect(tampered).toMatchObject({ ok: false, ignored: false, code: "INVALID_SIGNATURE" });
  });

  it("returns MALFORMED_PAYLOAD for invalid metadata.metadata_hash hex", () => {
    const whsec = "whsec_stripe_meta";
    const adapter = new StripeAdapter({ webhookSecret: whsec });
    const ts = Math.floor(Date.now() / 1000);
    const raw = Buffer.from(
      JSON.stringify({
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_badmeta",
            amount: 500,
            currency: "usd",
            metadata: { action: "subscribe", metadata_hash: "xyz" },
          },
        },
      }),
    );
    const v1 = hmacHex(whsec, `${ts}.${raw.toString("utf8")}`);
    const res = adapter.parseWebhook(raw, { "stripe-signature": `t=${ts},v1=${v1}` });
    expect(res).toMatchObject({ ok: false, ignored: false, code: "MALFORMED_PAYLOAD" });
  });
});

describe("PayUAdapter, PhonePeAdapter, GenericHmacAdapter", () => {
  it("PayUAdapter verifies SHA-512 reverse hash and preserves exact minor units", () => {
    const salt = "payu_salt_secret";
    const key = "payu_merchant_key";
    const adapter = new PayUAdapter({ merchantKey: key, salt, defaultAction: "unlock" });

    const payload = {
      key,
      txnid: "txn_payu_1",
      amount: "99.50",
      productinfo: "pro",
      firstname: "Ada",
      email: "ada@example.com",
      status: "success",
      udf1: "unlock",
      udf2: "INR",
    };
    const reverseStr = `${salt}|${payload.status}|||||||||${payload.udf2}|${payload.udf1}|${payload.email}|${payload.firstname}|${payload.productinfo}|${payload.amount}|${payload.txnid}|${key}`;
    const hash = crypto.createHash("sha512").update(reverseStr).digest("hex");

    const ok = adapter.parseWebhook(Buffer.from(JSON.stringify({ ...payload, hash })), {});
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.event.amount_minor).toBe(9950);
      expect(ok.event.currency).toBe("INR");
      expect(ok.event.canonical_id).toBe("payu:txn_payu_1");
    }

    const bad = adapter.parseWebhook(
      Buffer.from(JSON.stringify({ ...payload, amount: "1.00", hash })),
      {},
    );
    expect(bad).toMatchObject({ ok: false, ignored: false, code: "INVALID_SIGNATURE" });
  });

  it("PhonePeAdapter verifies SHA-256 X-VERIFY header and preserves paise", () => {
    const saltKey = "phonepe_salt_key";
    const saltIndex = "1";
    const adapter = new PhonePeAdapter({ saltKey, saltIndex, defaultAction: "unlock" });

    const inner = {
      success: true,
      code: "PAYMENT_SUCCESS",
      data: { transactionId: "PP_TXN_1", amount: 12345 },
    };
    const responseB64 = Buffer.from(JSON.stringify(inner)).toString("base64");
    const rawBody = Buffer.from(JSON.stringify({ response: responseB64 }));
    const xVerify =
      crypto.createHash("sha256").update(responseB64 + saltKey).digest("hex") + `###${saltIndex}`;

    const ok = adapter.parseWebhook(rawBody, { "x-verify": xVerify });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.event.amount_minor).toBe(12345);
      expect(ok.event.canonical_id).toBe("phonepe:PP_TXN_1");
    }

    const bad = adapter.parseWebhook(rawBody, { "x-verify": `${"a".repeat(64)}###1` });
    expect(bad).toMatchObject({ ok: false, ignored: false, code: "INVALID_SIGNATURE" });
  });

  it("GenericHmacAdapter supports custom header, algo, prefix, and extractor", () => {
    const secret = "custom_secret";
    const adapter = new GenericHmacAdapter({
      provider: "acmegw",
      secret,
      signatureHeader: "x-acme-sig",
      signaturePrefix: "sha256=",
      algorithm: "sha256",
      extractEvent: (body) => {
        const b = body as Record<string, unknown>;
        if (b.type !== "paid") return null;
        return {
          provider: "acmegw",
          payment_id: String(b.id),
          amount_minor: Number(b.amount_minor),
          currency: String(b.currency),
          action: String(b.action ?? "unlock"),
        };
      },
    });

    const raw = Buffer.from(JSON.stringify({ type: "paid", id: "gw_1", amount_minor: 500, currency: "EUR" }));
    const sig = `sha256=${hmacHex(secret, raw)}`;
    const ok = adapter.parseWebhook(raw, { "x-acme-sig": sig });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.event.canonical_id).toBe("acmegw:gw_1");
      expect(ok.event.amount_minor).toBe(500);
    }

    const bad = adapter.parseWebhook(raw, { "x-acme-sig": "sha256=" + "f".repeat(64) });
    expect(bad).toMatchObject({ ok: false, ignored: false, code: "INVALID_SIGNATURE" });
  });
});

describe("X402Adapter", () => {
  it("matches both 32-char CAIP-2 form and legacy full genesis hash via algorand:* pattern", () => {
    expect(matchesAlgorandNetwork("algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=")).toBe(true);
    expect(matchesAlgorandNetwork("algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe")).toBe(true);
    expect(matchesAlgorandNetwork("eip155:8453")).toBe(false);
  });

  it("parses verified x402 settlement header into ISO-4217 PaymentEventV2 and rejects unverified", () => {
    const adapter = new X402Adapter({
      verifySettlement: (payload) => payload.verified === true,
    });

    const header = Buffer.from(
      JSON.stringify({
        network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe",
        transaction: "TX_X402_1",
        amount_minor: 250,
        currency: "USD",
        action: "api_call",
        verified: true,
      }),
    ).toString("base64");

    const ok = adapter.parseWebhook(Buffer.alloc(0), { "x-payment-response": header });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.event.provider).toBe("x402");
      expect(ok.event.currency).toBe("USD");
      expect(ok.event.amount_minor).toBe(250);
    }

    const unverifiedHeader = Buffer.from(
      JSON.stringify({
        network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe",
        transaction: "TX_FAKE",
        amount_minor: 250,
        currency: "USD",
        verified: false,
      }),
    ).toString("base64");
    const bad = adapter.parseWebhook(Buffer.alloc(0), { "x-payment-response": unverifiedHeader });
    expect(bad).toMatchObject({ ok: false, ignored: false, code: "UNVERIFIED_SETTLEMENT" });
  });
});
