import { describe, expect, it } from "vitest";
import { validatePaymentEvent } from "../src/validate.js";
import { ConfigError } from "../src/errors.js";

describe("validatePaymentEvent", () => {
  it("normalizes a valid v2 payment event with exact amount_minor and canonical_id", () => {
    const event = validatePaymentEvent({
      provider: "razorpay",
      payment_id: "pay_N1X8y3m9Z2vA",
      amount_minor: 10050,
      currency: "inr",
      action: "unlock",
    });

    expect(event.provider).toBe("razorpay");
    expect(event.payment_id).toBe("pay_N1X8y3m9Z2vA");
    expect(event.canonical_id).toBe("razorpay:pay_N1X8y3m9Z2vA");
    expect(event.amount_minor).toBe(10050);
    expect(event.currency).toBe("INR");
    expect(event.action).toBe("unlock");
    expect(event.metadata_hash).toBeInstanceOf(Uint8Array);
    expect(event.metadata_hash.byteLength).toBe(32);
    expect(event.metadata_hash.every((b) => b === 0)).toBe(true);
  });

  it("rejects bare amount without amount_minor", () => {
    expect(() =>
      validatePaymentEvent({
        provider: "razorpay",
        payment_id: "pay_123",
        amount: 100,
        currency: "INR",
        action: "unlock",
      }),
    ).toThrow(ConfigError);
  });

  it("rejects non-positive, fractional, or unsafe amount_minor", () => {
    for (const bad of [0, -100, 10.5, Number.MAX_SAFE_INTEGER + 1, "100", NaN]) {
      expect(() =>
        validatePaymentEvent({
          provider: "razorpay",
          payment_id: "pay_123",
          amount_minor: bad,
          currency: "INR",
          action: "unlock",
        }),
      ).toThrow(ConfigError);
    }
  });

  it("allows small positive minor units (no hardcoded MIN_AMOUNT=100 in v2)", () => {
    const event = validatePaymentEvent({
      provider: "stripe",
      payment_id: "pi_1",
      amount_minor: 1,
      currency: "USD",
      action: "tip",
    });
    expect(event.amount_minor).toBe(1);
  });

  it("rejects canonical_id exceeding 128 UTF-8 bytes even when JS .length <= 128", () => {
    // 50 CJK chars => .length === 50, UTF-8 byte length === 150 > 128
    const multibyteId = "漢".repeat(50);
    expect(multibyteId.length).toBe(50);
    expect(new TextEncoder().encode(multibyteId).byteLength).toBe(150);

    expect(() =>
      validatePaymentEvent({
        provider: "unknown",
        payment_id: multibyteId,
        amount_minor: 500,
        currency: "JPY",
        action: "unlock",
      }),
    ).toThrow(ConfigError);

    // 42 CJK chars => 126 bytes; with "p:" prefix (2 bytes) = 128 bytes (exact limit passes)
    const exact128 = "漢".repeat(42);
    const ok = validatePaymentEvent({
      provider: "p",
      payment_id: exact128,
      amount_minor: 500,
      currency: "JPY",
      action: "unlock",
    });
    expect(new TextEncoder().encode(ok.canonical_id).byteLength).toBe(128);
  });

  it("rejects action '*' and actions exceeding 64 UTF-8 bytes", () => {
    expect(() =>
      validatePaymentEvent({
        provider: "razorpay",
        payment_id: "pay_1",
        amount_minor: 100,
        currency: "INR",
        action: "*",
      }),
    ).toThrow(ConfigError);

    expect(() =>
      validatePaymentEvent({
        provider: "razorpay",
        payment_id: "pay_1",
        amount_minor: 100,
        currency: "INR",
        action: "é".repeat(33), // 66 UTF-8 bytes, .length === 33
      }),
    ).toThrow(ConfigError);
  });

  it("enforces provider regex /^[a-z0-9_-]{1,32}$/", () => {
    for (const bad of ["Razorpay", "bad:prov", "a".repeat(33), "", "has space", "a.b"]) {
      expect(() =>
        validatePaymentEvent({
          provider: bad,
          payment_id: "pay_1",
          amount_minor: 100,
          currency: "INR",
          action: "unlock",
        }),
      ).toThrow(ConfigError);
    }

    const ok = validatePaymentEvent({
      provider: "my_pay-rail_01",
      payment_id: "id_1",
      amount_minor: 100,
      currency: "INR",
      action: "unlock",
    });
    expect(ok.canonical_id).toBe("my_pay-rail_01:id_1");
  });

  it("rejects ASCII control chars in payment_id", () => {
    for (const ch of ["\x00", "\n", "\r", "\t", "\x1f", "\x7f"]) {
      expect(() =>
        validatePaymentEvent({
          provider: "razorpay",
          payment_id: `pay${ch}1`,
          amount_minor: 100,
          currency: "INR",
          action: "unlock",
        }),
      ).toThrow(ConfigError);
    }
  });

  it("enforces ISO-4217 3-letter currency", () => {
    for (const bad of ["", "US", "USDC", "12A", "IN$"]) {
      expect(() =>
        validatePaymentEvent({
          provider: "razorpay",
          payment_id: "pay_1",
          amount_minor: 100,
          currency: bad,
          action: "unlock",
        }),
      ).toThrow(ConfigError);
    }
  });

  it("validates metadata_hash length when provided", () => {
    expect(() =>
      validatePaymentEvent({
        provider: "razorpay",
        payment_id: "pay_1",
        amount_minor: 100,
        currency: "INR",
        action: "unlock",
        metadata_hash: new Uint8Array(31),
      }),
    ).toThrow(ConfigError);

    const hash = new Uint8Array(32).fill(0xab);
    const ok = validatePaymentEvent({
      provider: "razorpay",
      payment_id: "pay_1",
      amount_minor: 100,
      currency: "INR",
      action: "unlock",
      metadata_hash: hash,
    });
    expect(ok.metadata_hash).toEqual(hash);
  });
});
