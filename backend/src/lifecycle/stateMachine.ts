import type {
  AttestationState,
  FulfillmentState,
  PaymentState,
} from "@algopayoracle/oracle-sdk";

export type StateAxis = "payment_state" | "fulfillment_state" | "attestation_state";

export const COMPENSATING_EVENT_TYPES = [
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
] as const;

export type CompensatingEventType = (typeof COMPENSATING_EVENT_TYPES)[number];

export class InvalidStateTransitionError extends Error {
  public readonly axis: StateAxis;
  public readonly from: string;
  public readonly to: string;

  constructor(axis: StateAxis, from: string, to: string, reason?: string) {
    super(
      reason ??
        `Invalid ${axis} transition: ${from} -> ${to}`,
    );
    this.name = "InvalidStateTransitionError";
    this.axis = axis;
    this.from = from;
    this.to = to;
  }
}

export const PAYMENT_TRANSITIONS: Readonly<Record<PaymentState, ReadonlySet<PaymentState>>> = {
  PREPARED: new Set<PaymentState>([
    "PREPARED",
    "SUBMITTED",
    "SETTLEMENT_PENDING",
    "UNKNOWN",
    "SETTLED",
    "FAILED",
    "MANUAL_REVIEW",
  ]),
  SUBMITTED: new Set<PaymentState>([
    "SUBMITTED",
    "SETTLEMENT_PENDING",
    "UNKNOWN",
    "RECONCILING",
    "SETTLED",
    "FAILED",
    "MANUAL_REVIEW",
  ]),
  SETTLEMENT_PENDING: new Set<PaymentState>([
    "SETTLEMENT_PENDING",
    "UNKNOWN",
    "RECONCILING",
    "SETTLED",
    "FAILED",
    "MANUAL_REVIEW",
    "REFUND_PENDING",
    "PARTIALLY_REFUNDED",
    "REFUNDED",
    "REVERSED",
  ]),
  UNKNOWN: new Set<PaymentState>([
    "UNKNOWN",
    "SETTLEMENT_PENDING",
    "RECONCILING",
    "SETTLED",
    "FAILED",
    "MANUAL_REVIEW",
    "REFUND_PENDING",
    "PARTIALLY_REFUNDED",
    "REFUNDED",
    "REVERSED",
  ]),
  RECONCILING: new Set<PaymentState>([
    "RECONCILING",
    "SETTLEMENT_PENDING",
    "UNKNOWN",
    "SETTLED",
    "FAILED",
    "MANUAL_REVIEW",
    "REFUND_PENDING",
    "PARTIALLY_REFUNDED",
    "REFUNDED",
    "REVERSED",
  ]),
  // Settled payments never regress to PREPARED/UNKNOWN/FAILED — only compensating events follow.
  SETTLED: new Set<PaymentState>([
    "SETTLED",
    "REFUND_PENDING",
    "PARTIALLY_REFUNDED",
    "REFUNDED",
    "DISPUTED",
    "REVERSED",
  ]),
  // Pre-submit failures can be explicitly retried or escalated to manual review/remedy.
  FAILED: new Set<PaymentState>([
    "FAILED",
    "PREPARED",
    "SUBMITTED",
    "MANUAL_REVIEW",
    "REFUND_PENDING",
    "REFUNDED",
  ]),
  MANUAL_REVIEW: new Set<PaymentState>([
    "MANUAL_REVIEW",
    "RECONCILING",
    "SETTLED",
    "FAILED",
    "REFUND_PENDING",
    "PARTIALLY_REFUNDED",
    "REFUNDED",
    "DISPUTED",
    "REVERSED",
  ]),
  REFUND_PENDING: new Set<PaymentState>([
    "REFUND_PENDING",
    "PARTIALLY_REFUNDED",
    "REFUNDED",
    "MANUAL_REVIEW",
    "SETTLED",
    "FAILED",
  ]),
  PARTIALLY_REFUNDED: new Set<PaymentState>([
    "PARTIALLY_REFUNDED",
    "REFUND_PENDING",
    "REFUNDED",
    "DISPUTED",
    "REVERSED",
  ]),
  REFUNDED: new Set<PaymentState>(["REFUNDED"]),
  DISPUTED: new Set<PaymentState>([
    "DISPUTED",
    "SETTLED",
    "PARTIALLY_REFUNDED",
    "REFUNDED",
    "REVERSED",
  ]),
  REVERSED: new Set<PaymentState>(["REVERSED"]),
};

export const FULFILLMENT_TRANSITIONS: Readonly<
  Record<FulfillmentState, ReadonlySet<FulfillmentState>>
> = {
  NOT_STARTED: new Set<FulfillmentState>([
    "NOT_STARTED",
    "IN_PROGRESS",
    "DELIVERY_UNCONFIRMED",
    "DELIVERED",
    "FAILED",
    "REMEDY_REQUIRED",
    "REMEDIED",
  ]),
  IN_PROGRESS: new Set<FulfillmentState>([
    "IN_PROGRESS",
    "DELIVERY_UNCONFIRMED",
    "DELIVERED",
    "FAILED",
    "REMEDY_REQUIRED",
    "REMEDIED",
  ]),
  DELIVERY_UNCONFIRMED: new Set<FulfillmentState>([
    "DELIVERY_UNCONFIRMED",
    "IN_PROGRESS",
    "DELIVERED",
    "FAILED",
    "REMEDY_REQUIRED",
    "REMEDIED",
  ]),
  DELIVERED: new Set<FulfillmentState>(["DELIVERED", "REMEDY_REQUIRED", "REMEDIED"]),
  FAILED: new Set<FulfillmentState>(["FAILED", "IN_PROGRESS", "REMEDY_REQUIRED", "REMEDIED"]),
  REMEDY_REQUIRED: new Set<FulfillmentState>([
    "REMEDY_REQUIRED",
    "IN_PROGRESS",
    "DELIVERED",
    "REMEDIED",
    "FAILED",
  ]),
  REMEDIED: new Set<FulfillmentState>(["REMEDIED"]),
};

export const ATTESTATION_TRANSITIONS: Readonly<
  Record<AttestationState, ReadonlySet<AttestationState>>
> = {
  SKIPPED_OFFCHAIN_ONLY: new Set<AttestationState>([
    "SKIPPED_OFFCHAIN_ONLY",
    "NOT_REQUESTED",
    "QUEUED",
  ]),
  NOT_REQUESTED: new Set<AttestationState>(["NOT_REQUESTED", "SKIPPED_OFFCHAIN_ONLY", "QUEUED"]),
  QUEUED: new Set<AttestationState>(["QUEUED", "SUBMITTED", "CONFIRMED", "FAILED"]),
  SUBMITTED: new Set<AttestationState>(["SUBMITTED", "CONFIRMED", "FAILED"]),
  CONFIRMED: new Set<AttestationState>(["CONFIRMED"]),
  FAILED: new Set<AttestationState>(["FAILED", "QUEUED", "SUBMITTED", "CONFIRMED"]),
};

export function assertValidPaymentTransition(from: PaymentState, to: PaymentState): void {
  const allowed = PAYMENT_TRANSITIONS[from];
  if (!allowed || !allowed.has(to)) {
    throw new InvalidStateTransitionError("payment_state", from, to);
  }
}

export function assertValidFulfillmentTransition(
  from: FulfillmentState,
  to: FulfillmentState,
): void {
  const allowed = FULFILLMENT_TRANSITIONS[from];
  if (!allowed || !allowed.has(to)) {
    throw new InvalidStateTransitionError("fulfillment_state", from, to);
  }
}

export function assertValidAttestationTransition(
  from: AttestationState,
  to: AttestationState,
): void {
  const allowed = ATTESTATION_TRANSITIONS[from];
  if (!allowed || !allowed.has(to)) {
    throw new InvalidStateTransitionError("attestation_state", from, to);
  }
}

export interface ThreeAxisState {
  payment_state: PaymentState;
  fulfillment_state: FulfillmentState;
  attestation_state: AttestationState;
}

export function assertValidCaseTransition(from: ThreeAxisState, to: ThreeAxisState): void {
  assertValidPaymentTransition(from.payment_state, to.payment_state);
  assertValidFulfillmentTransition(from.fulfillment_state, to.fulfillment_state);
  assertValidAttestationTransition(from.attestation_state, to.attestation_state);
}

/**
 * Distinguish pre-submit failure (`FAILED`) from post-submit uncertainty
 * (`UNKNOWN` / `SETTLEMENT_PENDING`). Post-submit timeouts MUST NEVER be recorded as `FAILED`.
 */
export function classifySubmitFailure(opts: {
  submitted: boolean;
  settlementPendingHint?: boolean;
}): "FAILED" | "UNKNOWN" | "SETTLEMENT_PENDING" {
  if (!opts.submitted) return "FAILED";
  return opts.settlementPendingHint ? "SETTLEMENT_PENDING" : "UNKNOWN";
}

export function isCompensatingEventType(eventType: string): eventType is CompensatingEventType {
  return (COMPENSATING_EVENT_TYPES as readonly string[]).includes(eventType);
}

/**
 * Compute orthogonal next states for an append-only compensating event.
 * Never mutates earlier receipts or clears attestation state / `tx_id`.
 */
export function applyCompensatingEvent(
  eventType: string,
  current: ThreeAxisState,
): ThreeAxisState {
  const normalized = eventType.toUpperCase();
  let payment_state = current.payment_state;
  let fulfillment_state = current.fulfillment_state;

  switch (normalized) {
    case "REFUND_REQUESTED":
    case "REFUND_PENDING":
      payment_state = "REFUND_PENDING";
      break;
    case "REFUND_CONFIRMED":
      payment_state = "REFUNDED";
      if (fulfillment_state === "REMEDY_REQUIRED") {
        fulfillment_state = "REMEDIED";
      }
      break;
    case "PARTIALLY_REFUNDED":
      payment_state = "PARTIALLY_REFUNDED";
      break;
    case "CHARGEBACK_OPENED":
      payment_state = "DISPUTED";
      break;
    case "CHARGEBACK_WON":
      payment_state = "SETTLED";
      break;
    case "CHARGEBACK_LOST":
    case "PAYMENT_REVERSED":
      payment_state = "REVERSED";
      break;
    case "REMEDY_REQUIRED":
      fulfillment_state = "REMEDY_REQUIRED";
      break;
    case "REMEDY_ISSUED":
    case "REMEDIED":
      fulfillment_state = "REMEDIED";
      break;
    default:
      throw new InvalidStateTransitionError(
        "payment_state",
        current.payment_state,
        normalized,
        `Unsupported compensating event_type: ${eventType}`,
      );
  }

  const next: ThreeAxisState = {
    payment_state,
    fulfillment_state,
    // Compensating off-chain events NEVER rewrite the on-chain attestation axis.
    attestation_state: current.attestation_state,
  };
  assertValidCaseTransition(current, next);
  return next;
}

/**
 * True only when the payment axis represents an uncontested settled payment.
 */
export function isSettledForFulfillment(paymentState: PaymentState): boolean {
  return paymentState === "SETTLED";
}

/**
 * True for states that must never trigger a second payment attempt.
 */
export function mustNotRepay(paymentState: PaymentState): boolean {
  return (
    paymentState === "SUBMITTED" ||
    paymentState === "SETTLEMENT_PENDING" ||
    paymentState === "UNKNOWN" ||
    paymentState === "RECONCILING" ||
    paymentState === "SETTLED" ||
    paymentState === "MANUAL_REVIEW" ||
    paymentState === "REFUND_PENDING" ||
    paymentState === "PARTIALLY_REFUNDED" ||
    paymentState === "REFUNDED" ||
    paymentState === "DISPUTED" ||
    paymentState === "REVERSED"
  );
}
