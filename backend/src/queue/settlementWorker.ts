import { UnrecoverableError, Worker, type ConnectionOptions, type Job } from "bullmq";
import {
  AmountAboveMaximumError,
  ConfigError,
  InsufficientAmountError,
  OracleNotRegisteredError,
  OracleRevokedError,
  PolicyError,
  ReplayError,
  SCHEME_ID,
  SchemeNotAllowedError,
  type APC2Credential,
  type CommitResultV2,
  type OracleSigner,
  type PaymentEventV2Input,
  type PaymentPolicyV2,
} from "@algopayoracle/oracle-sdk";
import type { CaseRepo } from "../db/caseRepo.js";
import type { SettlementRepo } from "../db/settlementRepo.js";
import type { OrderEventBus } from "../services/eventBus.js";
import { selectSignerForPolicy, type SignerSet } from "../services/signerService.js";
import type { AlgoPayMetrics } from "../telemetry/metrics.js";
import { SETTLEMENT_QUEUE_NAME, type SettlementJobData } from "./settlementQueue.js";

export interface ReconciledOnChainMatch {
  txId: string;
  explorerUrl: string;
  schemeId?: number;
  apc2?: APC2Credential;
  prunableAfter?: number;
}

export interface SettlementWorkerDeps {
  repo: SettlementRepo;
  eventBus: OrderEventBus;
  signers: SignerSet;
  caseRepo?: CaseRepo;
  receiptSigner?: OracleSigner;
  anchoringEnabled?: boolean;
  getPolicy(currency: string, action: string): Promise<PaymentPolicyV2>;
  commitWithSigner(
    signer: OracleSigner,
    event: PaymentEventV2Input,
    opts?: { nowSecs?: number },
  ): Promise<CommitResultV2>;
  reconcileExistingOnChain(canonicalId: string): Promise<ReconciledOnChainMatch | null>;
  metrics?: AlgoPayMetrics;
  logger?: {
    info(obj: unknown, msg?: string): void;
    warn(obj: unknown, msg?: string): void;
    error(obj: unknown, msg?: string): void;
  };
  nowSecs?: () => number;
  onDeadLetter?: (data: SettlementJobData, reason: string) => Promise<void>;
}

export interface ProcessSettlementResult {
  status: "confirmed" | "skipped";
  txId?: string;
  recovered?: boolean;
  reason?: string;
}

function schemeLabel(schemeId: number | null | undefined): string {
  switch (schemeId) {
    case SCHEME_ID.ED25519:
      return "ed25519";
    case SCHEME_ID.FALCON1024:
      return "falcon1024";
    case SCHEME_ID.BLS_QUORUM:
      return "bls_quorum";
    case SCHEME_ID.HYBRID:
      return "hybrid";
    default:
      return "unknown";
  }
}

function isDeterministicPolicyError(err: unknown): boolean {
  if (
    err instanceof PolicyError ||
    err instanceof InsufficientAmountError ||
    err instanceof AmountAboveMaximumError ||
    err instanceof SchemeNotAllowedError ||
    err instanceof OracleRevokedError ||
    err instanceof OracleNotRegisteredError ||
    err instanceof ConfigError
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes("policy disabled") ||
    msg.includes("policy not found") ||
    msg.includes("amount below minimum") ||
    msg.includes("amount above maximum") ||
    msg.includes("scheme not allowed") ||
    msg.includes("wildcard action reserved") ||
    msg.includes("oracle not active") ||
    msg.includes("oracle not found")
  );
}

function isReplayError(err: unknown): boolean {
  if (err instanceof ReplayError) return true;
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return msg.includes("payment already processed") || msg.includes("replay");
}

async function emitStep(
  eventBus: OrderEventBus,
  orderId: string | null,
  canonicalId: string,
  step: "signing" | "simulated" | "submitting" | "confirmed" | "failed",
  extra: {
    txId?: string;
    apc2?: APC2Credential;
    explorerUrl?: string;
    error?: string;
  } = {},
): Promise<void> {
  if (!orderId) return;
  await eventBus.publish({
    order_id: orderId,
    canonical_id: canonicalId,
    step,
    status: step,
    ...extra,
    ts: new Date().toISOString(),
  });
}

/**
 * Execute one settlement job with:
 * - policy-based Falcon vs Hybrid selection
 * - fresh UTC signing at execution time (never enqueue time)
 * - replay crash recovery checking on-chain ARC-28 logs before failing
 * - `UnrecoverableError` for deterministic policy rejections
 */
export async function processSettlementJob(
  data: SettlementJobData & { case_id?: string },
  deps: SettlementWorkerDeps,
  attemptNumber = 1,
  jobName = "attest-settlement",
): Promise<ProcessSettlementResult> {
  if (jobName === "reconcile-payment" || jobName === "reconcile-fulfillment") {
    throw new Error(
      `settlementWorker refuses reconciliation job "${jobName}" (strict separation)`,
    );
  }
  if (deps.anchoringEnabled === false) {
    deps.logger?.info(
      { canonical_id: data.canonical_id, case_id: data.case_id },
      "skipping attest-settlement job because anchoring is disabled",
    );
    return { status: "skipped", reason: "anchoring_disabled" };
  }

  const startedAt = Date.now();
  const caseRecord =
    deps.caseRepo && data.case_id
      ? await deps.caseRepo.getCaseById(data.case_id)
      : deps.caseRepo
        ? await deps.caseRepo.getCaseByCanonicalId(data.canonical_id)
        : null;

  if (caseRecord && !caseRecord.anchoring_enabled) {
    deps.logger?.info(
      { canonical_id: data.canonical_id, case_id: caseRecord.case_id },
      "skipping attest-settlement job because case.anchoring_enabled is false",
    );
    return { status: "skipped", reason: "anchoring_disabled" };
  }

  let row = await deps.repo.findByCanonicalId(data.canonical_id);
  if (!row && caseRecord && caseRecord.anchoring_enabled) {
    // Allow attest-settlement jobs enqueued by x402Demo / reconciliationWorker
    // to materialize their settlement tracking row idempotently on first execution.
    const materialized = await deps.repo.insertIdempotent({
      canonical_id: caseRecord.canonical_id,
      provider: caseRecord.provider,
      payment_id: caseRecord.payment_id,
      order_id: caseRecord.order_id,
      amount_minor: caseRecord.amount_minor,
      currency: caseRecord.currency,
      action: caseRecord.action,
      // Bind APC-2 metadata_hash to scoped auth_context_hash when available, else merchant_metadata_hash.
      metadata_hash: Buffer.from(
        caseRecord.auth_context_hash ?? caseRecord.merchant_metadata_hash,
        "hex",
      ),
    });
    row = materialized.row;
  }
  if (!row) {
    deps.logger?.warn({ canonical_id: data.canonical_id }, "settlement row not found for job");
    return { status: "skipped" };
  }
  if (row.status === "confirmed") {
    // Repair post-commit gap if settlement confirmed on-chain before caseRepo persisted CONFIRMED.
    if (
      deps.caseRepo &&
      deps.receiptSigner &&
      caseRecord &&
      caseRecord.anchoring_enabled &&
      caseRecord.attestation_state !== "CONFIRMED" &&
      row.tx_id
    ) {
      if (caseRecord.attestation_state === "NOT_REQUESTED") {
        await deps.caseRepo.appendEventAndReceipt(
          {
            case_id: caseRecord.case_id,
            event_type: "ATTESTATION_QUEUED",
            source: "settlement-worker",
            source_event_id: `${row.canonical_id}:QUEUED:repair`,
            attestation_state: "QUEUED",
            payload: { repair: true },
          },
          deps.receiptSigner,
        );
      }
      if (caseRecord.attestation_state !== "SKIPPED_OFFCHAIN_ONLY") {
        await deps.caseRepo.appendEventAndReceipt(
          {
            case_id: caseRecord.case_id,
            event_type: "ATTESTATION_CONFIRMED",
            source: "settlement-worker",
            source_event_id: `${row.canonical_id}:ATTESTATION_CONFIRMED:repair`,
            attestation_state: "CONFIRMED",
            tx_id: row.tx_id,
            apc2_json: row.apc2_json,
            payload: { tx_id: row.tx_id, scheme_id: row.scheme_id, repaired: true },
          },
          deps.receiptSigner,
        );
      }
    }
    return { status: "skipped", txId: row.tx_id ?? undefined };
  }

  let currentAttestationState = caseRecord?.attestation_state ?? null;
  const appendAttestationEvent = async (
    eventType: string,
    attestationState: "QUEUED" | "SUBMITTED" | "CONFIRMED" | "FAILED",
    extra: {
      tx_id?: string | null;
      apc2_json?: APC2Credential | null;
      payload?: Record<string, unknown>;
    } = {},
  ) => {
    if (!deps.caseRepo || !deps.receiptSigner || !caseRecord) return;
    if (currentAttestationState === "CONFIRMED") return;
    if (currentAttestationState === "SKIPPED_OFFCHAIN_ONLY") return;
    // Ensure NOT_REQUESTED transitions through QUEUED before SUBMITTED/CONFIRMED/FAILED.
    if (
      currentAttestationState === "NOT_REQUESTED" &&
      attestationState !== "QUEUED"
    ) {
      await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseRecord.case_id,
          event_type: "ATTESTATION_QUEUED",
          source: "settlement-worker",
          source_event_id: `${row.canonical_id}:QUEUED:${attemptNumber}`,
          attestation_state: "QUEUED",
          payload: { auto_queued: true },
        },
        deps.receiptSigner,
      );
      currentAttestationState = "QUEUED";
    }
    await deps.caseRepo.appendEventAndReceipt(
      {
        case_id: caseRecord.case_id,
        event_type: eventType,
        source: "settlement-worker",
        source_event_id: `${row.canonical_id}:${eventType}:${attemptNumber}`,
        // Strictly scoped to AttestationState — NEVER mutates PaymentState or FulfillmentState!
        attestation_state: attestationState,
        tx_id: extra.tx_id,
        apc2_json: extra.apc2_json,
        payload: extra.payload ?? {},
      },
      deps.receiptSigner,
    );
    currentAttestationState = attestationState;
  };

  let activeSchemeId: number | null = null;
  try {
    const policy = await deps.getPolicy(row.currency, row.action);
    const signer = selectSignerForPolicy(deps.signers, row.amount_minor, policy);
    activeSchemeId = signer.schemeId;

    await deps.repo.updateStatus(row.canonical_id, {
      status: "signing",
      scheme_id: signer.schemeId,
      oracle_key_id: Buffer.from(signer.keyId).toString("base64"),
      attempts: attemptNumber,
      error_code: null,
    });
    await emitStep(deps.eventBus, row.order_id, row.canonical_id, "signing");

    // Sign fresh UTC timestamp at execution time — never rely on enqueuedAtSecs!
    const freshNowSecs = deps.nowSecs ? deps.nowSecs() : Math.floor(Date.now() / 1000);
    await emitStep(deps.eventBus, row.order_id, row.canonical_id, "simulated");
    await deps.repo.updateStatus(row.canonical_id, { status: "submitting" });
    await emitStep(deps.eventBus, row.order_id, row.canonical_id, "submitting");
    await appendAttestationEvent("ATTESTATION_SUBMITTED", "SUBMITTED", {
      payload: { scheme_id: signer.schemeId, attempt: attemptNumber },
    });

    const result = await deps.commitWithSigner(
      signer,
      {
        provider: row.provider,
        payment_id: row.payment_id,
        amount_minor: row.amount_minor,
        currency: row.currency,
        action: row.action,
        metadata_hash: new Uint8Array(row.metadata_hash),
      },
      { nowSecs: freshNowSecs },
    );

    await deps.repo.updateStatus(row.canonical_id, {
      status: "confirmed",
      tx_id: result.txId,
      apc2_json: result.credential,
      scheme_id: result.credential.scheme_id,
      oracle_key_id: result.credential.oracle_key_id,
      prunable_after: Number(result.prunableAfter),
      confirmed_at: new Date(),
      error_code: null,
    });

    await emitStep(deps.eventBus, row.order_id, row.canonical_id, "confirmed", {
      txId: result.txId,
      apc2: result.credential,
      explorerUrl: result.explorerUrl,
    });
    await appendAttestationEvent("ATTESTATION_CONFIRMED", "CONFIRMED", {
      tx_id: result.txId,
      apc2_json: result.credential,
      payload: { tx_id: result.txId, scheme_id: result.credential.scheme_id },
    });

    const elapsed = Date.now() - startedAt;
    deps.metrics?.settlementsTotal.inc({
      provider: row.provider,
      scheme: schemeLabel(result.credential.scheme_id),
      status: "confirmed",
    });
    deps.metrics?.settlementDurationMs.observe(
      {
        provider: row.provider,
        scheme: schemeLabel(result.credential.scheme_id),
        status: "confirmed",
      },
      elapsed,
    );

    deps.logger?.info(
      {
        canonical_id: row.canonical_id,
        txId: result.txId,
        scheme_id: result.credential.scheme_id,
        elapsedMs: elapsed,
      },
      "settlement confirmed on-chain",
    );

    return { status: "confirmed", txId: result.txId };
  } catch (err) {
    // Crash recovery: if the contract reports replay lock exists, reconcile on-chain confirmation.
    if (isReplayError(err)) {
      const recovered = await deps.reconcileExistingOnChain(row.canonical_id);
      if (recovered) {
        await deps.repo.updateStatus(row.canonical_id, {
          status: "confirmed",
          tx_id: recovered.txId,
          scheme_id: recovered.schemeId ?? activeSchemeId,
          apc2_json: recovered.apc2 ?? row.apc2_json,
          prunable_after: recovered.prunableAfter ?? row.prunable_after,
          confirmed_at: new Date(),
          error_code: null,
        });
        await emitStep(deps.eventBus, row.order_id, row.canonical_id, "confirmed", {
          txId: recovered.txId,
          apc2: recovered.apc2,
          explorerUrl: recovered.explorerUrl,
        });
        await appendAttestationEvent("ATTESTATION_CONFIRMED", "CONFIRMED", {
          tx_id: recovered.txId,
          apc2_json: recovered.apc2 ?? row.apc2_json,
          payload: { tx_id: recovered.txId, recovered: true },
        });
        deps.metrics?.settlementsTotal.inc({
          provider: row.provider,
          scheme: schemeLabel(recovered.schemeId ?? activeSchemeId),
          status: "confirmed",
        });
        return { status: "confirmed", txId: recovered.txId, recovered: true };
      }
    }

    const message = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: string })?.code ?? "SETTLEMENT_ERROR";
    const deterministic = isDeterministicPolicyError(err);

    if (deterministic) {
      await deps.repo.updateStatus(row.canonical_id, {
        status: "failed",
        error_code: code,
        attempts: attemptNumber,
      });
      await emitStep(deps.eventBus, row.order_id, row.canonical_id, "failed", { error: message });
      await appendAttestationEvent("ATTESTATION_FAILED", "FAILED", {
        payload: { error_code: code, message, deterministic: true },
      });
      deps.metrics?.settlementsTotal.inc({
        provider: row.provider,
        scheme: schemeLabel(activeSchemeId),
        status: "failed",
      });
      throw new UnrecoverableError(message);
    }

    deps.metrics?.settlementsTotal.inc({
      provider: row.provider,
      scheme: schemeLabel(activeSchemeId),
      status: "retry",
    });
    deps.logger?.error(
      { canonical_id: row.canonical_id, attempt: attemptNumber, err },
      "settlement attempt failed",
    );
    throw err;
  }
}

export interface StartWorkerOptions extends SettlementWorkerDeps {
  connection: ConnectionOptions;
  concurrency?: number;
}

export function startSettlementWorker(opts: StartWorkerOptions): Worker<SettlementJobData> {
  const worker = new Worker<SettlementJobData>(
    SETTLEMENT_QUEUE_NAME,
    async (job: Job<SettlementJobData>) => {
      return processSettlementJob(job.data, opts, job.attemptsMade + 1, job.name);
    },
    {
      connection: opts.connection,
      concurrency: opts.concurrency ?? 4,
    },
  );

  worker.on("failed", async (job, err) => {
    if (!job) return;
    if (err instanceof UnrecoverableError) return;
    if (job.attemptsMade < (job.opts.attempts ?? 5)) return;
    try {
      const row = await opts.repo.findByCanonicalId(job.data.canonical_id);
      // Never overwrite an already-confirmed on-chain settlement as dead_letter.
      if (row?.status === "confirmed") {
        opts.logger?.warn(
          { canonical_id: job.data.canonical_id, tx_id: row.tx_id, err: err.message },
          "ignoring final job failure because settlement row is already confirmed on-chain",
        );
        return;
      }
      await opts.repo.updateStatus(job.data.canonical_id, {
        status: "dead_letter",
        error_code: (err as { code?: string })?.code ?? "DEAD_LETTER",
        attempts: job.attemptsMade,
      });
      await emitStep(opts.eventBus, row?.order_id ?? null, job.data.canonical_id, "failed", {
        error: err.message,
      });
      if (opts.caseRepo && opts.receiptSigner) {
        const c = await opts.caseRepo.getCaseByCanonicalId(job.data.canonical_id);
        if (
          c &&
          c.anchoring_enabled &&
          c.attestation_state !== "CONFIRMED" &&
          c.attestation_state !== "SKIPPED_OFFCHAIN_ONLY"
        ) {
          if (c.attestation_state === "NOT_REQUESTED") {
            await opts.caseRepo.appendEventAndReceipt(
              {
                case_id: c.case_id,
                event_type: "ATTESTATION_QUEUED",
                source: "settlement-worker",
                source_event_id: `${job.data.canonical_id}:QUEUED:dlq:${job.attemptsMade}`,
                attestation_state: "QUEUED",
                payload: { auto_queued: true },
              },
              opts.receiptSigner,
            );
          }
          await opts.caseRepo.appendEventAndReceipt(
            {
              case_id: c.case_id,
              event_type: "ATTESTATION_FAILED",
              source: "settlement-worker",
              source_event_id: `${job.data.canonical_id}:failed:${job.attemptsMade}`,
              attestation_state: "FAILED",
              payload: { error: err.message },
            },
            opts.receiptSigner,
          );
        }
      }
      await opts.onDeadLetter?.(job.data, err.message);
    } catch (handlerErr) {
      opts.logger?.error(
        { canonical_id: job.data.canonical_id, err: handlerErr },
        "settlementWorker failed-event handler threw",
      );
    }
  });

  return worker;
}
