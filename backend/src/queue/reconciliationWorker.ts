import { Worker, type ConnectionOptions, type Job } from "bullmq";
import type { OracleSigner } from "@algopayoracle/oracle-sdk";
import type { CaseRepo, PaymentCaseRecord } from "../db/caseRepo.js";
import { RECONCILIATION_QUEUE_NAME } from "./outboxPublisher.js";

export type ReconciliationTopic = "reconcile-payment" | "reconcile-fulfillment";

export interface ReconciliationJobData {
  case_id?: string;
  canonical_id?: string;
  attempt?: number;
}

export interface PaymentLookupRequest {
  case_id: string;
  canonical_id: string;
  provider: string;
  payment_id: string;
  payment_terms_fingerprint: string;
}

export interface PaymentLookupResult {
  status: "SETTLED" | "PENDING" | "FAILED" | "UNKNOWN";
  source: string;
  source_event_id: string;
  raw?: Record<string, unknown>;
}

/**
 * Read-only provider status lookup adapter.
 * Implementations MUST NEVER initiate a second payment or charge!
 */
export interface PaymentStatusLookup {
  lookupPaymentStatus(req: PaymentLookupRequest): Promise<PaymentLookupResult>;
}

export interface FulfillmentLookupRequest {
  case_id: string;
  canonical_id: string;
  payment_terms_fingerprint: string;
}

export interface FulfillmentLookupResult {
  status: "DELIVERED" | "IN_PROGRESS" | "DELIVERY_UNCONFIRMED" | "FAILED" | "REMEDY_REQUIRED";
  source: string;
  source_event_id: string;
  artifact?: unknown;
  raw?: Record<string, unknown>;
}

export interface FulfillmentStatusLookup {
  lookupFulfillmentStatus(req: FulfillmentLookupRequest): Promise<FulfillmentLookupResult>;
}

export interface ReconciliationWorkerDeps {
  caseRepo: CaseRepo;
  receiptSigner: OracleSigner;
  paymentLookup: PaymentStatusLookup;
  fulfillmentLookup?: FulfillmentStatusLookup;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => Date;
  logger?: {
    info(obj: unknown, msg?: string): void;
    warn(obj: unknown, msg?: string): void;
    error(obj: unknown, msg?: string): void;
  };
}

export interface ReconciliationJobOutcome {
  action: "settled" | "failed" | "retry_scheduled" | "manual_review" | "delivered" | "skipped";
  case_id: string;
  attestationQueued?: boolean;
  nextAttemptAt?: Date;
}

function isPaymentAlreadyResolved(c: PaymentCaseRecord): boolean {
  return (
    c.payment_state === "SETTLED" ||
    c.payment_state === "FAILED" ||
    c.payment_state === "MANUAL_REVIEW" ||
    c.payment_state === "REFUND_PENDING" ||
    c.payment_state === "PARTIALLY_REFUNDED" ||
    c.payment_state === "REFUNDED" ||
    c.payment_state === "DISPUTED" ||
    c.payment_state === "REVERSED"
  );
}

function computeNextBackoffMs(attempt: number, baseMs: number, maxMs: number): number {
  const exp = Math.min(Math.max(attempt - 1, 0), 16);
  return Math.min(maxMs, baseMs * 2 ** exp);
}

/**
 * Strictly separated reconciliation processor for `reconcile-payment` and
 * `reconcile-fulfillment` jobs ONLY. Refuses `attest-settlement` jobs so
 * on-chain anchoring never shares execution paths with payment reconciliation.
 */
export async function processReconciliationJob(
  topic: string,
  data: ReconciliationJobData,
  deps: ReconciliationWorkerDeps,
): Promise<ReconciliationJobOutcome> {
  if (topic !== "reconcile-payment" && topic !== "reconcile-fulfillment") {
    throw new Error(
      `reconciliationWorker refuses non-reconciliation topic "${topic}" (strict separation)`,
    );
  }

  const nowDate = deps.now ? deps.now() : new Date();
  const observedAt = Math.floor(nowDate.getTime() / 1000);
  const maxAttempts = deps.maxAttempts ?? 5;
  const baseBackoffMs = deps.baseBackoffMs ?? 5_000;
  const maxBackoffMs = deps.maxBackoffMs ?? 300_000;

  const caseRecord = data.case_id
    ? await deps.caseRepo.getCaseById(data.case_id)
    : data.canonical_id
      ? await deps.caseRepo.getCaseByCanonicalId(data.canonical_id)
      : null;
  if (!caseRecord) {
    deps.logger?.warn(
      { case_id: data.case_id, canonical_id: data.canonical_id, topic },
      "reconciliation case not found",
    );
    return { action: "skipped", case_id: data.case_id ?? data.canonical_id ?? "" };
  }

  if (topic === "reconcile-payment") {
    if (isPaymentAlreadyResolved(caseRecord)) {
      return { action: "skipped", case_id: caseRecord.case_id };
    }

    const lookup = await deps.paymentLookup.lookupPaymentStatus({
      case_id: caseRecord.case_id,
      canonical_id: caseRecord.canonical_id,
      provider: caseRecord.provider,
      payment_id: caseRecord.payment_id,
      payment_terms_fingerprint: caseRecord.payment_terms_fingerprint,
    });

    if (lookup.status === "SETTLED") {
      const shouldQueueAttestation =
        caseRecord.anchoring_enabled === true &&
        (caseRecord.attestation_state === "SKIPPED_OFFCHAIN_ONLY" ||
          caseRecord.attestation_state === "NOT_REQUESTED" ||
          caseRecord.attestation_state === "FAILED");

      await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseRecord.case_id,
          event_type: "PAYMENT_RECONCILED_SETTLED",
          source: lookup.source,
          source_event_id: lookup.source_event_id,
          payment_state: "SETTLED",
          attestation_state: shouldQueueAttestation ? "QUEUED" : caseRecord.attestation_state,
          reconcile_attempts: caseRecord.reconcile_attempts + 1,
          observed_at: observedAt,
          payload: {
            outcome: "SETTLED",
            lookup_source: lookup.source,
            anchoring_queued: shouldQueueAttestation,
            ...(lookup.raw ?? {}),
          },
          outbox_jobs: shouldQueueAttestation
            ? [
                {
                  topic: "attest-settlement",
                  job_key: `attest-settlement:${caseRecord.case_id}:1`,
                  payload: {
                    case_id: caseRecord.case_id,
                    canonical_id: caseRecord.canonical_id,
                  },
                },
              ]
            : undefined,
        },
        deps.receiptSigner,
      );

      deps.logger?.info(
        { case_id: caseRecord.case_id, attestationQueued: shouldQueueAttestation },
        "payment reconciled as SETTLED",
      );
      return {
        action: "settled",
        case_id: caseRecord.case_id,
        attestationQueued: shouldQueueAttestation,
      };
    }

    if (lookup.status === "FAILED") {
      await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseRecord.case_id,
          event_type: "PAYMENT_RECONCILED_FAILED",
          source: lookup.source,
          source_event_id: lookup.source_event_id,
          payment_state: "FAILED",
          reconcile_attempts: caseRecord.reconcile_attempts + 1,
          observed_at: observedAt,
          payload: {
            outcome: "FAILED",
            lookup_source: lookup.source,
            ...(lookup.raw ?? {}),
          },
        },
        deps.receiptSigner,
      );
      return { action: "failed", case_id: caseRecord.case_id };
    }

    // PENDING or UNKNOWN: exponential backoff up to case deadline, then MANUAL_REVIEW.
    const nextAttempt = caseRecord.reconcile_attempts + 1;
    const deadlinePassed =
      caseRecord.reconcile_deadline_at !== null &&
      nowDate.getTime() >= caseRecord.reconcile_deadline_at.getTime();
    const exhausted = deadlinePassed || nextAttempt >= maxAttempts;

    if (exhausted) {
      const nextFulfillment =
        caseRecord.fulfillment_state === "DELIVERED" ||
        caseRecord.fulfillment_state === "REMEDIED"
          ? caseRecord.fulfillment_state
          : "REMEDY_REQUIRED";

      await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseRecord.case_id,
          event_type: "RECONCILE_DEADLINE_EXHAUSTED",
          source: lookup.source,
          source_event_id: lookup.source_event_id,
          payment_state: "MANUAL_REVIEW",
          fulfillment_state: nextFulfillment,
          reconcile_attempts: nextAttempt,
          observed_at: observedAt,
          payload: {
            reason: deadlinePassed ? "reconcile_deadline_exceeded" : "max_attempts_exhausted",
            last_lookup_status: lookup.status,
            attempts: nextAttempt,
            ...(lookup.raw ?? {}),
          },
        },
        deps.receiptSigner,
      );
      deps.logger?.warn(
        { case_id: caseRecord.case_id, attempts: nextAttempt, deadlinePassed },
        "reconciliation exhausted — escalated to MANUAL_REVIEW",
      );
      return { action: "manual_review", case_id: caseRecord.case_id };
    }

    const delayMs = computeNextBackoffMs(nextAttempt, baseBackoffMs, maxBackoffMs);
    const nextAttemptAt = new Date(nowDate.getTime() + delayMs);

    await deps.caseRepo.appendEventAndReceipt(
      {
        case_id: caseRecord.case_id,
        event_type: "PAYMENT_RECONCILE_RETRY",
        source: lookup.source,
        source_event_id: lookup.source_event_id,
        payment_state: "RECONCILING",
        reconcile_attempts: nextAttempt,
        observed_at: observedAt,
        payload: {
          last_lookup_status: lookup.status,
          attempt: nextAttempt,
          next_attempt_at: nextAttemptAt.toISOString(),
          ...(lookup.raw ?? {}),
        },
        outbox_jobs: [
          {
            topic: "reconcile-payment",
            job_key: `reconcile-payment:${caseRecord.case_id}:${nextAttempt}`,
            payload: {
              case_id: caseRecord.case_id,
              canonical_id: caseRecord.canonical_id,
              attempt: nextAttempt,
            },
            next_attempt_at: nextAttemptAt,
          },
        ],
      },
      deps.receiptSigner,
    );

    return {
      action: "retry_scheduled",
      case_id: caseRecord.case_id,
      nextAttemptAt,
    };
  }

  // topic === "reconcile-fulfillment"
  if (
    caseRecord.fulfillment_state === "DELIVERED" ||
    caseRecord.fulfillment_state === "REMEDIED"
  ) {
    return { action: "skipped", case_id: caseRecord.case_id };
  }

  if (!deps.fulfillmentLookup) {
    return { action: "skipped", case_id: caseRecord.case_id };
  }

  const fulLookup = await deps.fulfillmentLookup.lookupFulfillmentStatus({
    case_id: caseRecord.case_id,
    canonical_id: caseRecord.canonical_id,
    payment_terms_fingerprint: caseRecord.payment_terms_fingerprint,
  });

  if (fulLookup.status === "DELIVERED") {
    await deps.caseRepo.appendEventAndReceipt(
      {
        case_id: caseRecord.case_id,
        event_type: "FULFILLMENT_RECONCILED_DELIVERED",
        source: fulLookup.source,
        source_event_id: fulLookup.source_event_id,
        fulfillment_state: "DELIVERED",
        delivered_artifact_json: fulLookup.artifact,
        observed_at: observedAt,
        payload: {
          outcome: "DELIVERED",
          lookup_source: fulLookup.source,
          ...(fulLookup.raw ?? {}),
        },
      },
      deps.receiptSigner,
    );
    return { action: "delivered", case_id: caseRecord.case_id };
  }

  if (fulLookup.status === "REMEDY_REQUIRED" || fulLookup.status === "FAILED") {
    await deps.caseRepo.appendEventAndReceipt(
      {
        case_id: caseRecord.case_id,
        event_type:
          fulLookup.status === "REMEDY_REQUIRED"
            ? "REMEDY_REQUIRED"
            : "FULFILLMENT_RECONCILED_FAILED",
        source: fulLookup.source,
        source_event_id: fulLookup.source_event_id,
        fulfillment_state: fulLookup.status,
        observed_at: observedAt,
        payload: {
          outcome: fulLookup.status,
          lookup_source: fulLookup.source,
          ...(fulLookup.raw ?? {}),
        },
      },
      deps.receiptSigner,
    );
    return { action: "manual_review", case_id: caseRecord.case_id };
  }

  const nextAttempt = caseRecord.reconcile_attempts + 1;
  const deadlinePassed =
    caseRecord.reconcile_deadline_at !== null &&
    nowDate.getTime() >= caseRecord.reconcile_deadline_at.getTime();
  if (deadlinePassed || nextAttempt >= maxAttempts) {
    await deps.caseRepo.appendEventAndReceipt(
      {
        case_id: caseRecord.case_id,
        event_type: "REMEDY_REQUIRED",
        source: fulLookup.source,
        source_event_id: fulLookup.source_event_id,
        fulfillment_state: "REMEDY_REQUIRED",
        reconcile_attempts: nextAttempt,
        observed_at: observedAt,
        payload: {
          reason: "fulfillment_reconcile_exhausted",
          attempts: nextAttempt,
          ...(fulLookup.raw ?? {}),
        },
      },
      deps.receiptSigner,
    );
    return { action: "manual_review", case_id: caseRecord.case_id };
  }

  const delayMs = computeNextBackoffMs(nextAttempt, baseBackoffMs, maxBackoffMs);
  const nextAttemptAt = new Date(nowDate.getTime() + delayMs);

  await deps.caseRepo.appendEventAndReceipt(
    {
      case_id: caseRecord.case_id,
      event_type: "FULFILLMENT_RECONCILE_RETRY",
      source: fulLookup.source,
      source_event_id: fulLookup.source_event_id,
      fulfillment_state: fulLookup.status,
      reconcile_attempts: nextAttempt,
      observed_at: observedAt,
      payload: {
        last_lookup_status: fulLookup.status,
        attempt: nextAttempt,
        next_attempt_at: nextAttemptAt.toISOString(),
        ...(fulLookup.raw ?? {}),
      },
      outbox_jobs: [
        {
          topic: "reconcile-fulfillment",
          job_key: `reconcile-fulfillment:${caseRecord.case_id}:${nextAttempt}`,
          payload: {
            case_id: caseRecord.case_id,
            canonical_id: caseRecord.canonical_id,
            attempt: nextAttempt,
          },
          next_attempt_at: nextAttemptAt,
        },
      ],
    },
    deps.receiptSigner,
  );
  return { action: "retry_scheduled", case_id: caseRecord.case_id, nextAttemptAt };
}

export interface StartReconciliationWorkerOptions extends ReconciliationWorkerDeps {
  connection: ConnectionOptions;
  concurrency?: number;
}

export function startReconciliationWorker(
  opts: StartReconciliationWorkerOptions,
): Worker<ReconciliationJobData> {
  return new Worker<ReconciliationJobData>(
    RECONCILIATION_QUEUE_NAME,
    async (job: Job<ReconciliationJobData>) => {
      return processReconciliationJob(job.name, job.data, opts);
    },
    {
      connection: opts.connection,
      concurrency: opts.concurrency ?? 4,
    },
  );
}
