import { describe, expect, it } from "vitest";
import {
  COMPENSATING_EVENT_TYPES,
  InvalidStateTransitionError,
  applyCompensatingEvent,
  assertValidAttestationTransition,
  assertValidCaseTransition,
  assertValidFulfillmentTransition,
  assertValidPaymentTransition,
  classifySubmitFailure,
  isSettledForFulfillment,
  mustNotRepay,
} from "../src/lifecycle/stateMachine.js";

describe("lifecycle stateMachine", () => {
  it("allows valid forward payment, fulfillment, and attestation transitions", () => {
    expect(() => assertValidPaymentTransition("PREPARED", "SUBMITTED")).not.toThrow();
    expect(() => assertValidPaymentTransition("SUBMITTED", "SETTLEMENT_PENDING")).not.toThrow();
    expect(() => assertValidPaymentTransition("SETTLEMENT_PENDING", "RECONCILING")).not.toThrow();
    expect(() => assertValidPaymentTransition("RECONCILING", "SETTLED")).not.toThrow();
    expect(() => assertValidFulfillmentTransition("NOT_STARTED", "DELIVERY_UNCONFIRMED")).not.toThrow();
    expect(() => assertValidFulfillmentTransition("DELIVERY_UNCONFIRMED", "DELIVERED")).not.toThrow();
    expect(() => assertValidAttestationTransition("SKIPPED_OFFCHAIN_ONLY", "QUEUED")).not.toThrow();
    expect(() => assertValidAttestationTransition("QUEUED", "SUBMITTED")).not.toThrow();
    expect(() => assertValidAttestationTransition("SUBMITTED", "CONFIRMED")).not.toThrow();
  });

  it("rejects regressive or illegal transitions across all three orthogonal axes", () => {
    expect(() => assertValidPaymentTransition("SETTLED", "PREPARED")).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertValidPaymentTransition("SETTLED", "UNKNOWN")).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertValidPaymentTransition("SETTLED", "FAILED")).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertValidPaymentTransition("REFUNDED", "SETTLED")).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertValidPaymentTransition("REVERSED", "SETTLED")).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertValidFulfillmentTransition("DELIVERED", "NOT_STARTED")).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertValidFulfillmentTransition("REMEDIED", "DELIVERED")).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertValidAttestationTransition("CONFIRMED", "FAILED")).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => assertValidAttestationTransition("CONFIRMED", "QUEUED")).toThrow(
      InvalidStateTransitionError,
    );
  });

  it("distinguishes pre-submit failure (FAILED) from post-submit uncertainty (UNKNOWN / SETTLEMENT_PENDING)", () => {
    expect(classifySubmitFailure({ submitted: false })).toBe("FAILED");
    expect(classifySubmitFailure({ submitted: true })).toBe("UNKNOWN");
    expect(classifySubmitFailure({ submitted: true, settlementPendingHint: true })).toBe(
      "SETTLEMENT_PENDING",
    );
    expect(mustNotRepay("FAILED")).toBe(false);
    expect(mustNotRepay("UNKNOWN")).toBe(true);
    expect(mustNotRepay("SETTLEMENT_PENDING")).toBe(true);
    expect(mustNotRepay("MANUAL_REVIEW")).toBe(true);
    expect(mustNotRepay("SETTLED")).toBe(true);
  });

  it("applies all append-only compensating events without mutating attestation_state", () => {
    expect(COMPENSATING_EVENT_TYPES).toEqual([
      "REFUND_REQUESTED",
      "REFUND_PENDING",
      "REFUND_CONFIRMED",
      "PARTIALLY_REFUNDED",
      "CHARGEBACK_OPENED",
      "CHARGEBACK_WON",
      "CHARGEBACK_LOST",
      "PAYMENT_REVERSED",
      "REMEDY_REQUIRED",
      "REMEDY_ISSUED",
    ]);

    const settledAnchored = {
      payment_state: "SETTLED" as const,
      fulfillment_state: "DELIVERED" as const,
      attestation_state: "CONFIRMED" as const,
    };

    const refundPending = applyCompensatingEvent("REFUND_REQUESTED", settledAnchored);
    expect(refundPending).toEqual({
      payment_state: "REFUND_PENDING",
      fulfillment_state: "DELIVERED",
      attestation_state: "CONFIRMED",
    });

    const refunded = applyCompensatingEvent("REFUND_CONFIRMED", refundPending);
    expect(refunded.payment_state).toBe("REFUNDED");
    expect(refunded.attestation_state).toBe("CONFIRMED");
    expect(isSettledForFulfillment(refunded.payment_state)).toBe(false);

    const disputed = applyCompensatingEvent("CHARGEBACK_OPENED", settledAnchored);
    expect(disputed.payment_state).toBe("DISPUTED");
    expect(disputed.attestation_state).toBe("CONFIRMED");

    const won = applyCompensatingEvent("CHARGEBACK_WON", disputed);
    expect(won.payment_state).toBe("SETTLED");

    const lost = applyCompensatingEvent("CHARGEBACK_LOST", disputed);
    expect(lost.payment_state).toBe("REVERSED");
    expect(lost.attestation_state).toBe("CONFIRMED");

    const manualReview = {
      payment_state: "MANUAL_REVIEW" as const,
      fulfillment_state: "REMEDY_REQUIRED" as const,
      attestation_state: "SKIPPED_OFFCHAIN_ONLY" as const,
    };
    const remedied = applyCompensatingEvent("REFUND_CONFIRMED", manualReview);
    expect(remedied).toEqual({
      payment_state: "REFUNDED",
      fulfillment_state: "REMEDIED",
      attestation_state: "SKIPPED_OFFCHAIN_ONLY",
    });

    const remedyIssued = applyCompensatingEvent("REMEDY_ISSUED", manualReview);
    expect(remedyIssued).toEqual({
      payment_state: "MANUAL_REVIEW",
      fulfillment_state: "REMEDIED",
      attestation_state: "SKIPPED_OFFCHAIN_ONLY",
    });

    expect(() =>
      applyCompensatingEvent("UNKNOWN_REMEDY", settledAnchored),
    ).toThrow(InvalidStateTransitionError);

    expect(() =>
      assertValidCaseTransition(settledAnchored, {
        ...settledAnchored,
        payment_state: "FAILED",
      }),
    ).toThrow(InvalidStateTransitionError);
  });
});
