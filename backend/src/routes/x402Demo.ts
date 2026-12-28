import crypto from "node:crypto";
import express, { type Request, type Response, type Router } from "express";
import { z } from "zod";
import {
  ProofVerifier,
  bytesToBase64,
  canonicalJsonHash,
  computePaymentTermsFingerprint,
  verifyStatusReceipt,
  type NetworkKind,
  type OracleSigner,
  type VerifyOffchainResult,
} from "@algopayoracle/oracle-sdk";
import {
  TermsMismatchError,
  buildEvidenceBundle,
  type CaseRepo,
  type PaymentCaseRecord,
} from "../db/caseRepo.js";
import { applyCompensatingEvent, InvalidStateTransitionError } from "../lifecycle/stateMachine.js";
import { serializeCaseSummary } from "./cases.js";

const RESOURCE_CATALOG: Record<string, { amount_minor: number; currency: string; title: string }> = {
  "market-report": { amount_minor: 5000, currency: "INR", title: "Live Market Intelligence Brief" },
  "ai-inference": { amount_minor: 2500, currency: "INR", title: "Agentic Inference Completion" },
  default: { amount_minor: 1000, currency: "INR", title: "AlgoPay Protected Resource" },
};

const DemoSimulateSchema = z.object({
  scenario: z
    .enum(["dropped_response", "manual_review", "happy_path"])
    .optional()
    .default("dropped_response"),
  anchoring_enabled: z.boolean().optional().default(false),
  amount_minor: z.number().int().safe().positive().optional().default(5000),
  currency: z.string().length(3).optional().default("INR"),
  resource_slug: z.string().min(1).max(64).optional().default("market-report"),
  idempotency_key: z.string().min(1).max(128).optional(),
});

const DemoRemedySchema = z.object({
  event_type: z
    .enum(["REFUND_CONFIRMED", "REMEDY_ISSUED", "REMEDIED", "PARTIALLY_REFUNDED", "PAYMENT_REVERSED"])
    .optional()
    .default("REFUND_CONFIRMED"),
  reason: z.string().max(500).optional().default("Unresolvable reconciliation deadline exceeded"),
});

export interface X402DemoRouterDeps {
  caseRepo: CaseRepo;
  receiptSigner: OracleSigner;
  network: string;
  appId: number | null;
  explorerBase: string;
  /** Mount `/demo/simulate/*` and allow simulation flags on `/x402/resource/*`. Defaults to false (fail-closed). */
  enableDemoRoutes?: boolean;
  verifyOffchain?: (proof: unknown) => VerifyOffchainResult;
  reconcileDeadlineMs?: number;
}

function headerStr(req: Request, name: string): string | null {
  const val = req.headers[name.toLowerCase()];
  if (typeof val === "string" && val.trim().length > 0) return val.trim();
  return null;
}

function buildArtifact(slug: string, caseId: string, termsFingerprint: string) {
  const catalog = RESOURCE_CATALOG[slug] ?? RESOURCE_CATALOG.default;
  const content = {
    resource: slug,
    title: catalog.title,
    case_id: caseId,
    payment_terms_fingerprint: termsFingerprint,
    issued_at: new Date().toISOString(),
    data: { summary: `Verified delivery for ${slug}`, reference: caseId },
  };
  return {
    ...content,
    delivery_digest: canonicalJsonHash(content),
  };
}

function latestReceiptFromList<T>(receipts: T[]): T | null {
  return receipts.length > 0 ? receipts[receipts.length - 1] : null;
}

async function resolveExistingCaseByHeaders(
  caseRepo: CaseRepo,
  idempotencyKey: string | null,
  caseIdHeader: string | null,
): Promise<{ record: PaymentCaseRecord | null; keyMismatch?: { expected: string; actual: string } }> {
  if (caseIdHeader) {
    const byId = await caseRepo.getCaseById(caseIdHeader);
    if (byId) {
      if (idempotencyKey && byId.idempotency_key !== idempotencyKey) {
        return {
          record: null,
          keyMismatch: { expected: byId.idempotency_key, actual: idempotencyKey },
        };
      }
      return { record: byId };
    }
  }
  if (idempotencyKey) {
    const byKey = await caseRepo.getCaseByIdempotencyKey(idempotencyKey);
    if (byKey) return { record: byKey };
  }
  return { record: null };
}

export function createX402DemoRouter(deps: X402DemoRouterDeps): Router {
  const router = express.Router();
  const oraclePubKeyB64 = bytesToBase64(deps.receiptSigner.publicKey);
  const reconcileDeadlineMs = deps.reconcileDeadlineMs ?? 60_000;
  const fallbackVerifier = new ProofVerifier({ network: deps.network as NetworkKind });
  const enableDemoRoutes = deps.enableDemoRoutes === true;

  // ── Paid x402 resource route (idempotency + terms binding + safe recovery) ──
  // Guarantees: NEVER issues a second 402 challenge for an existing idempotency key!
  router.post("/x402/resource/:slug", async (req: Request, res: Response) => {
    const slug = String(req.params.slug);
    const catalog = RESOURCE_CATALOG[slug] ?? RESOURCE_CATALOG.default;
    const body = (req.body ?? {}) as Record<string, unknown>;

    if (!enableDemoRoutes) {
      res.status(503).json({
        error: "simulated_x402_disabled",
        message:
          "Legacy simulated /x402/resource route is disabled when DEMO_MODE=false. Configure a verified x402 facilitator integration.",
      });
      return;
    }

    const amountMinor =
      typeof body.amount_minor === "number" && Number.isSafeInteger(body.amount_minor) && body.amount_minor > 0
        ? body.amount_minor
        : catalog.amount_minor;
    const currency = (
      typeof body.currency === "string" && body.currency.trim().length === 3
        ? body.currency.trim()
        : catalog.currency
    ).toUpperCase();

    const resourceRequestHash = canonicalJsonHash({
      slug,
      prompt: body.prompt ?? null,
      params: body.params ?? null,
    });
    const termsFingerprint = computePaymentTermsFingerprint({
      method: "POST",
      path: `/x402/resource/${slug}`,
      amount_minor: amountMinor,
      currency,
      payTo: deps.appId ? `app:${deps.appId}` : "offchain:algopay",
      resource_request_hash: resourceRequestHash,
    });

    const idempotencyKey = headerStr(req, "idempotency-key") ??
      (typeof body.idempotency_key === "string" && body.idempotency_key.trim().length > 0
        ? body.idempotency_key.trim()
        : null);
    const caseIdHeader = headerStr(req, "x-algopay-case-id");

    const resolved = await resolveExistingCaseByHeaders(deps.caseRepo, idempotencyKey, caseIdHeader);
    if (resolved.keyMismatch) {
      res.status(409).json({
        error: "Idempotency-Key does not match X-AlgoPay-Case-Id",
        code: "IDEMPOTENCY_KEY_MISMATCH",
        duplicate_charge: false,
      });
      return;
    }
    const existing = resolved.record;
    if (existing) {
      // Never issue a second 402 for an existing idempotency key!
      if (existing.payment_terms_fingerprint !== termsFingerprint) {
        res.status(409).json({
          error: "payment_terms_fingerprint mismatch for existing idempotency key",
          code: "TERMS_MISMATCH",
          case_id: existing.case_id,
          duplicate_charge: false,
          expected_fingerprint: existing.payment_terms_fingerprint,
          actual_fingerprint: termsFingerprint,
        });
        return;
      }

      if (existing.delivered_artifact_json !== null && existing.fulfillment_state === "DELIVERED") {
        const receipts = await deps.caseRepo.getReceipts(existing.case_id);
        res.status(200).json({
          replayed: true,
          duplicate_charge: false,
          case_id: existing.case_id,
          payment_terms_fingerprint: existing.payment_terms_fingerprint,
          payment_state: existing.payment_state,
          fulfillment_state: existing.fulfillment_state,
          attestation_state: existing.attestation_state,
          artifact: existing.delivered_artifact_json,
          latest_receipt: latestReceiptFromList(receipts),
        });
        return;
      }

      // Payment already settled, delivery dropped or unconfirmed -> deliver cached/fresh artifact now!
      if (existing.payment_state === "SETTLED") {
        const artifact = existing.delivered_artifact_json ??
          buildArtifact(slug, existing.case_id, existing.payment_terms_fingerprint);
        const deliveryDigest = canonicalJsonHash(artifact);
        const shouldQueueAnchor =
          existing.anchoring_enabled &&
          (existing.attestation_state === "NOT_REQUESTED" ||
            existing.attestation_state === "SKIPPED_OFFCHAIN_ONLY" ||
            existing.attestation_state === "FAILED");
        const appended = await deps.caseRepo.appendEventAndReceipt(
          {
            case_id: existing.case_id,
            event_type: "RESOURCE_DELIVERED_ON_RETRY",
            source: "x402-middleware",
            source_event_id: `retry:${existing.case_id}:${existing.last_sequence + 1}`,
            fulfillment_state: "DELIVERED",
            attestation_state: shouldQueueAnchor ? "QUEUED" : existing.attestation_state,
            delivered_artifact_json: artifact,
            payload: {
              recovered_from_retry: true,
              duplicate_charge: false,
              delivery_digest: deliveryDigest,
            },
            outbox_jobs: shouldQueueAnchor
              ? [
                  {
                    topic: "attest-settlement",
                    job_key: `attest-settlement:${existing.case_id}:1`,
                    payload: {
                      case_id: existing.case_id,
                      canonical_id: existing.canonical_id,
                    },
                  },
                ]
              : undefined,
          },
          deps.receiptSigner,
        );
        res.status(200).json({
          recovered: true,
          duplicate_charge: false,
          case_id: appended.caseRecord.case_id,
          payment_terms_fingerprint: appended.caseRecord.payment_terms_fingerprint,
          payment_state: appended.caseRecord.payment_state,
          fulfillment_state: appended.caseRecord.fulfillment_state,
          attestation_state: appended.caseRecord.attestation_state,
          artifact,
          latest_receipt: appended.receipt,
        });
        return;
      }

      const receipts = await deps.caseRepo.getReceipts(existing.case_id);
      if (
        existing.payment_state === "SETTLEMENT_PENDING" ||
        existing.payment_state === "UNKNOWN" ||
        existing.payment_state === "RECONCILING" ||
        existing.payment_state === "SUBMITTED"
      ) {
        res.status(202).json({
          status: "settlement_pending",
          duplicate_charge: false,
          case_id: existing.case_id,
          payment_terms_fingerprint: existing.payment_terms_fingerprint,
          payment_state: existing.payment_state,
          fulfillment_state: existing.fulfillment_state,
          attestation_state: existing.attestation_state,
          latest_receipt: latestReceiptFromList(receipts),
        });
        return;
      }

      res.status(409).json({
        status: existing.payment_state,
        duplicate_charge: false,
        case_id: existing.case_id,
        payment_terms_fingerprint: existing.payment_terms_fingerprint,
        payment_state: existing.payment_state,
        fulfillment_state: existing.fulfillment_state,
        attestation_state: existing.attestation_state,
        latest_receipt: latestReceiptFromList(receipts),
      });
      return;
    }

    const paymentHeader =
      headerStr(req, "x-payment") ??
      headerStr(req, "payment-signature") ??
      (body.simulate_payment === true ? "simulated" : null);

    if (!paymentHeader) {
      res.setHeader("X-AlgoPay-Terms-Fingerprint", termsFingerprint);
      res.status(402).json({
        error: "payment_required",
        scheme: "algopay-x402",
        resource: `/x402/resource/${slug}`,
        amount_minor: amountMinor,
        currency,
        payment_terms_fingerprint: termsFingerprint,
        idempotency_required: true,
      });
      return;
    }

    const effectiveKey = idempotencyKey ?? `idem_${crypto.randomUUID().replace(/-/g, "")}`;
    const caseId = `case_${crypto.randomUUID().replace(/-/g, "")}`;
    const paymentId = `x402_${crypto.randomUUID().replace(/-/g, "")}`;
    const canonicalId = `x402:${paymentId}`;
    const isPending =
      body.settlement_pending === true ||
      headerStr(req, "x-algopay-settlement-pending") === "true";
    const dropResponse =
      body.drop_response === true ||
      headerStr(req, "x-algopay-drop-response") === "true";
    const anchoringEnabled = body.anchoring_enabled === true;

    try {
      const created = await deps.caseRepo.createCaseWithReceipt(
        {
          case_id: caseId,
          idempotency_key: effectiveKey,
          canonical_id: canonicalId,
          provider: "x402",
          payment_id: paymentId,
          payment_terms_fingerprint: termsFingerprint,
          merchant_metadata_hash: resourceRequestHash,
          amount_minor: amountMinor,
          currency,
          action: `x402:${slug}`,
          payment_state: isPending ? "SETTLEMENT_PENDING" : "SETTLED",
          fulfillment_state: isPending
            ? "NOT_STARTED"
            : dropResponse
              ? "DELIVERY_UNCONFIRMED"
              : "IN_PROGRESS",
          attestation_state: anchoringEnabled ? "NOT_REQUESTED" : "SKIPPED_OFFCHAIN_ONLY",
          anchoring_enabled: anchoringEnabled,
          reconcile_deadline_at: new Date(Date.now() + reconcileDeadlineMs),
          event_type: isPending
            ? "PAYMENT_SETTLEMENT_PENDING"
            : dropResponse
              ? "DELIVERY_UNCONFIRMED"
              : "PAYMENT_SETTLED",
          source: "x402-middleware",
          source_event_id: `x402:${paymentId}:1`,
          payload: {
            slug,
            amount_minor: amountMinor,
            currency,
            settlement_pending: isPending,
            drop_response: dropResponse,
            payment_terms_fingerprint: termsFingerprint,
          },
          outbox_jobs: isPending
            ? [
                {
                  topic: "reconcile-payment",
                  job_key: `reconcile-payment:${caseId}:0`,
                  payload: { case_id: caseId, canonical_id: canonicalId, idempotency_key: effectiveKey },
                },
              ]
            : undefined,
        },
        deps.receiptSigner,
      );

      if (isPending) {
        res.setHeader("Idempotency-Key", effectiveKey);
        res.setHeader("X-AlgoPay-Case-Id", created.caseRecord.case_id);
        res.status(202).json({
          status: "settlement_pending",
          duplicate_charge: false,
          case_id: created.caseRecord.case_id,
          idempotency_key: effectiveKey,
          payment_terms_fingerprint: termsFingerprint,
          payment_state: created.caseRecord.payment_state,
          fulfillment_state: created.caseRecord.fulfillment_state,
          attestation_state: created.caseRecord.attestation_state,
          latest_receipt: created.receipt,
        });
        return;
      }

      if (dropResponse) {
        res.setHeader("Idempotency-Key", effectiveKey);
        res.setHeader("X-AlgoPay-Case-Id", created.caseRecord.case_id);
        res.status(504).json({
          error: "simulated_response_dropped",
          message: "Payment succeeded, but delivery response was dropped. Retry with the same Idempotency-Key.",
          duplicate_charge: false,
          case_id: created.caseRecord.case_id,
          idempotency_key: effectiveKey,
          payment_terms_fingerprint: termsFingerprint,
          payment_state: created.caseRecord.payment_state,
          fulfillment_state: created.caseRecord.fulfillment_state,
          attestation_state: created.caseRecord.attestation_state,
          latest_receipt: created.receipt,
        });
        return;
      }

      const artifact = buildArtifact(slug, created.caseRecord.case_id, termsFingerprint);
      const deliveryDigest = canonicalJsonHash(artifact);
      const delivered = await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: created.caseRecord.case_id,
          event_type: "RESOURCE_DELIVERED",
          source: "x402-middleware",
          source_event_id: `x402:${paymentId}:2`,
          fulfillment_state: "DELIVERED",
          attestation_state: anchoringEnabled ? "QUEUED" : "SKIPPED_OFFCHAIN_ONLY",
          delivered_artifact_json: artifact,
          payload: {
            delivery_digest: deliveryDigest,
            slug,
          },
          outbox_jobs: anchoringEnabled
            ? [
                {
                  topic: "attest-settlement",
                  job_key: `attest-settlement:${created.caseRecord.case_id}:1`,
                  payload: {
                    case_id: created.caseRecord.case_id,
                    canonical_id: created.caseRecord.canonical_id,
                  },
                },
              ]
            : undefined,
        },
        deps.receiptSigner,
      );

      res.setHeader("Idempotency-Key", effectiveKey);
      res.setHeader("X-AlgoPay-Case-Id", delivered.caseRecord.case_id);
      res.status(200).json({
        delivered: true,
        duplicate_charge: false,
        case_id: delivered.caseRecord.case_id,
        idempotency_key: effectiveKey,
        payment_terms_fingerprint: termsFingerprint,
        payment_state: delivered.caseRecord.payment_state,
        fulfillment_state: delivered.caseRecord.fulfillment_state,
        attestation_state: delivered.caseRecord.attestation_state,
        artifact,
        latest_receipt: delivered.receipt,
      });
    } catch (err) {
      if (err instanceof TermsMismatchError) {
        res.status(409).json({
          error: err.message,
          code: "TERMS_MISMATCH",
          duplicate_charge: false,
        });
        return;
      }
      throw err;
    }
  });

  // ── Simulated Demo Endpoints (mounted ONLY when enableDemoRoutes / DEMO_MODE=true) ──
  if (!enableDemoRoutes) {
    return router;
  }

  router.post("/demo/simulate", async (req: Request, res: Response) => {
    const parsed = DemoSimulateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: "invalid simulate payload",
        details: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
      return;
    }

    const { scenario, anchoring_enabled, amount_minor, resource_slug } = parsed.data;
    const currency = parsed.data.currency.toUpperCase();
    const idempotencyKey =
      parsed.data.idempotency_key ?? `sim_${crypto.randomUUID().replace(/-/g, "")}`;
    const paymentId = `sim_${crypto.randomUUID().replace(/-/g, "")}`;
    const canonicalId = `demo:${paymentId}`;

    const merchantMetadataHash = canonicalJsonHash({
      demo: true,
      scenario,
      resource_slug,
    });
    const termsFingerprint = computePaymentTermsFingerprint({
      method: "POST",
      path: `/x402/resource/${resource_slug}`,
      amount_minor,
      currency,
      payTo: anchoring_enabled && deps.appId ? `app:${deps.appId}` : "offchain:demo",
      resource_request_hash: merchantMetadataHash,
    });

    const baseAttestation = anchoring_enabled ? "NOT_REQUESTED" : "SKIPPED_OFFCHAIN_ONLY";
    let created;
    try {
      created = await deps.caseRepo.createCaseWithReceipt(
        {
          idempotency_key: idempotencyKey,
          canonical_id: canonicalId,
          provider: "demo",
          payment_id: paymentId,
          payment_terms_fingerprint: termsFingerprint,
          merchant_metadata_hash: merchantMetadataHash,
          amount_minor,
          currency,
          action: `demo:${resource_slug}`,
          payment_state: "PREPARED",
          fulfillment_state: "NOT_STARTED",
          attestation_state: baseAttestation,
          anchoring_enabled,
          reconcile_deadline_at: new Date(Date.now() + reconcileDeadlineMs),
          event_type: "CASE_PREPARED",
          source: "demo-simulator",
          source_event_id: `${paymentId}:prepared`,
          payload: {
            simulated: true,
            scenario,
            amount_minor,
            currency,
            resource_slug,
            anchoring_enabled,
          },
        },
        deps.receiptSigner,
      );
    } catch (err) {
      if (err instanceof TermsMismatchError) {
        res.status(409).json({
          error: err.message,
          code: "TERMS_MISMATCH",
          duplicate_charge: false,
        });
        return;
      }
      throw err;
    }

    if (!created.created) {
      const existingCase = created.caseRecord;
      const [existingReceipts, existingEvents] = await Promise.all([
        deps.caseRepo.getReceipts(existingCase.case_id),
        deps.caseRepo.getEventsAfterSequence(existingCase.case_id, 0),
      ]);
      const existingBundle = buildEvidenceBundle(
        existingCase,
        existingReceipts,
        existingEvents,
        oraclePubKeyB64,
        deps.network,
        deps.appId,
        deps.explorerBase,
      );
      res.status(200).json({
        signed_mode: "server_signed",
        replayed: true,
        duplicate_charge: false,
        scenario,
        charge_count: 1,
        case: serializeCaseSummary(existingCase, deps.explorerBase),
        evidence_bundle: existingBundle,
      });
      return;
    }

    let currentCase = created.caseRecord;
    const caseId = currentCase.case_id;

    if (scenario === "dropped_response") {
      await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseId,
          event_type: "PAYMENT_SUBMITTED",
          source: "demo-simulator",
          source_event_id: `${paymentId}:submitted`,
          payment_state: "SUBMITTED",
          payload: { simulated: true, attempt: 1 },
        },
        deps.receiptSigner,
      );
      await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseId,
          event_type: "SETTLEMENT_PENDING",
          source: "demo-simulator",
          source_event_id: `${paymentId}:pending`,
          payment_state: "SETTLEMENT_PENDING",
          payload: { simulated: true, awaiting_confirmation: true },
        },
        deps.receiptSigner,
      );
      const dropped = await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseId,
          event_type: "DELIVERY_UNCONFIRMED",
          source: "demo-simulator",
          source_event_id: `${paymentId}:http_dropped`,
          fulfillment_state: "DELIVERY_UNCONFIRMED",
          payload: {
            simulated: true,
            reason: "http_response_dropped_after_payment_submit",
            next_action: "retry_with_same_idempotency_key",
          },
          outbox_jobs: [
            {
              topic: "reconcile-payment",
              job_key: `reconcile-payment:${caseId}:1`,
              payload: { case_id: caseId, canonical_id: canonicalId },
            },
          ],
        },
        deps.receiptSigner,
      );
      currentCase = dropped.caseRecord;
    } else if (scenario === "manual_review") {
      await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseId,
          event_type: "PAYMENT_SUBMITTED",
          source: "demo-simulator",
          source_event_id: `${paymentId}:submitted`,
          payment_state: "SUBMITTED",
          payload: { simulated: true, attempt: 1 },
        },
        deps.receiptSigner,
      );
      await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseId,
          event_type: "PAYMENT_OUTCOME_UNKNOWN",
          source: "demo-simulator",
          source_event_id: `${paymentId}:unknown`,
          payment_state: "UNKNOWN",
          payload: { simulated: true, reason: "provider_timeout_after_submit" },
        },
        deps.receiptSigner,
      );
      const exhausted = await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseId,
          event_type: "RECONCILE_DEADLINE_EXHAUSTED",
          source: "demo-reconciler",
          source_event_id: `${paymentId}:deadline_exhausted`,
          payment_state: "MANUAL_REVIEW",
          fulfillment_state: "REMEDY_REQUIRED",
          reconcile_attempts: 5,
          payload: {
            simulated: true,
            reason: "unresolvable_provider_outcome_after_max_retries",
            next_action: "issue_signed_offchain_remedy",
          },
        },
        deps.receiptSigner,
      );
      currentCase = exhausted.caseRecord;
    } else {
      // happy_path
      await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseId,
          event_type: "PAYMENT_SETTLED",
          source: "demo-simulator",
          source_event_id: `${paymentId}:settled`,
          payment_state: "SETTLED",
          attestation_state: anchoring_enabled ? "QUEUED" : "SKIPPED_OFFCHAIN_ONLY",
          payload: { simulated: true, settled_cleanly: true },
          outbox_jobs: anchoring_enabled
            ? [
                {
                  topic: "attest-settlement",
                  job_key: `attest-settlement:${caseId}:1`,
                  payload: { case_id: caseId, canonical_id: canonicalId },
                },
              ]
            : undefined,
        },
        deps.receiptSigner,
      );
      const artifact = buildArtifact(resource_slug, caseId, termsFingerprint);
      const delivered = await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseId,
          event_type: "RESOURCE_DELIVERED",
          source: "demo-simulator",
          source_event_id: `${paymentId}:delivered`,
          fulfillment_state: "DELIVERED",
          delivered_artifact_json: artifact,
          payload: { simulated: true, delivery_digest: canonicalJsonHash(artifact) },
        },
        deps.receiptSigner,
      );
      currentCase = delivered.caseRecord;
    }

    const [receipts, events] = await Promise.all([
      deps.caseRepo.getReceipts(caseId),
      deps.caseRepo.getEventsAfterSequence(caseId, 0),
    ]);
    const bundle = buildEvidenceBundle(
      currentCase,
      receipts,
      events,
      oraclePubKeyB64,
      deps.network,
      deps.appId,
      deps.explorerBase,
    );

    res.status(200).json({
      signed_mode: "server_signed",
      scenario,
      charge_count: 1,
      case: serializeCaseSummary(currentCase, deps.explorerBase),
      evidence_bundle: bundle,
    });
  });

  router.post("/demo/simulate/:caseId/retry", async (req: Request, res: Response) => {
    const caseId = String(req.params.caseId);
    const existing = await deps.caseRepo.getCaseById(caseId);
    if (!existing || existing.provider !== "demo") {
      res.status(404).json({ error: "demo case not found" });
      return;
    }

    const idempotencyKey = headerStr(req, "idempotency-key") ??
      (typeof req.body?.idempotency_key === "string" ? req.body.idempotency_key.trim() : existing.idempotency_key);
    if (idempotencyKey !== existing.idempotency_key) {
      res.status(409).json({
        error: "idempotency key mismatch on retry",
        expected_idempotency_key: existing.idempotency_key,
      });
      return;
    }

    let currentCase = existing;
    if (
      existing.payment_state === "SETTLEMENT_PENDING" ||
      existing.payment_state === "UNKNOWN" ||
      existing.payment_state === "RECONCILING"
    ) {
      const queueAnchor =
        existing.anchoring_enabled &&
        (existing.attestation_state === "SKIPPED_OFFCHAIN_ONLY" ||
          existing.attestation_state === "NOT_REQUESTED" ||
          existing.attestation_state === "FAILED");

      const settled = await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseId,
          event_type: "PAYMENT_RECONCILED_SETTLED",
          source: "demo-reconciler",
          source_event_id: `${existing.payment_id}:reconciled_settled`,
          payment_state: "SETTLED",
          attestation_state: queueAnchor ? "QUEUED" : existing.attestation_state,
          reconcile_attempts: existing.reconcile_attempts + 1,
          payload: {
            simulated: true,
            reconciled_without_second_charge: true,
            duplicate_charge: false,
            anchoring_queued: queueAnchor,
          },
          outbox_jobs: queueAnchor
            ? [
                {
                  topic: "attest-settlement",
                  job_key: `attest-settlement:${caseId}:1`,
                  payload: { case_id: caseId, canonical_id: existing.canonical_id },
                },
              ]
            : undefined,
        },
        deps.receiptSigner,
      );
      currentCase = settled.caseRecord;
    }

    if (
      currentCase.payment_state === "SETTLED" &&
      currentCase.fulfillment_state !== "DELIVERED" &&
      currentCase.fulfillment_state !== "REMEDIED"
    ) {
      const retrySlug = currentCase.action.startsWith("demo:")
        ? currentCase.action.slice(5)
        : "market-report";
      const artifact = currentCase.delivered_artifact_json ??
        buildArtifact(retrySlug, caseId, currentCase.payment_terms_fingerprint);
      const delivered = await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseId,
          event_type: "RESOURCE_DELIVERED_ON_RETRY",
          source: "demo-simulator",
          source_event_id: `${existing.payment_id}:delivered_retry`,
          fulfillment_state: "DELIVERED",
          delivered_artifact_json: artifact,
          payload: {
            simulated: true,
            recovered: true,
            duplicate_charge: false,
            delivery_digest: canonicalJsonHash(artifact),
          },
        },
        deps.receiptSigner,
      );
      currentCase = delivered.caseRecord;
    }

    const [receipts, events] = await Promise.all([
      deps.caseRepo.getReceipts(caseId),
      deps.caseRepo.getEventsAfterSequence(caseId, 0),
    ]);
    const bundle = buildEvidenceBundle(
      currentCase,
      receipts,
      events,
      oraclePubKeyB64,
      deps.network,
      deps.appId,
      deps.explorerBase,
    );

    res.status(200).json({
      signed_mode: "server_signed",
      recovered: currentCase.fulfillment_state === "DELIVERED",
      duplicate_charge: false,
      charge_count: 1,
      case: serializeCaseSummary(currentCase, deps.explorerBase),
      evidence_bundle: bundle,
    });
  });

  router.post("/demo/simulate/:caseId/remedy", async (req: Request, res: Response) => {
    const caseId = String(req.params.caseId);
    const parsed = DemoRemedySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: "invalid demo remedy payload",
        details: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
      return;
    }

    const existing = await deps.caseRepo.getCaseById(caseId);
    if (!existing || existing.provider !== "demo") {
      res.status(404).json({ error: "demo case not found" });
      return;
    }

    const eventType =
      parsed.data.event_type === "REMEDIED" ? "REMEDY_ISSUED" : parsed.data.event_type;
    let next;
    try {
      next = applyCompensatingEvent(eventType, {
        payment_state: existing.payment_state,
        fulfillment_state: existing.fulfillment_state,
        attestation_state: existing.attestation_state,
      });
    } catch (err) {
      if (err instanceof InvalidStateTransitionError) {
        res.status(409).json({
          error: err.message,
          axis: err.axis,
          from: err.from,
          to: err.to,
        });
        return;
      }
      throw err;
    }

    const appended = await deps.caseRepo.appendEventAndReceipt(
      {
        case_id: caseId,
        event_type: eventType,
        source: "demo-operator",
        source_event_id: `${existing.payment_id}:${eventType.toLowerCase()}`,
        payment_state: next.payment_state,
        fulfillment_state: next.fulfillment_state,
        attestation_state: next.attestation_state,
        payload: {
          simulated: true,
          remedy: true,
          reason: parsed.data.reason,
          preserved_tx_id: existing.tx_id,
        },
      },
      deps.receiptSigner,
    );

    const statusReceiptCheck = verifyStatusReceipt(appended.receipt, {
      expectedOraclePublicKey: deps.receiptSigner.publicKey,
      expectedKeyId: deps.receiptSigner.keyId,
    });
    const crossContextCheck = deps.verifyOffchain
      ? deps.verifyOffchain(appended.receipt)
      : fallbackVerifier.verifyOffchain(appended.receipt, {
          expectedOraclePublicKey: deps.receiptSigner.publicKey,
          expectedKeyId: deps.receiptSigner.keyId,
        });

    const [receipts, events] = await Promise.all([
      deps.caseRepo.getReceipts(caseId),
      deps.caseRepo.getEventsAfterSequence(caseId, 0),
    ]);
    const bundle = buildEvidenceBundle(
      appended.caseRecord,
      receipts,
      events,
      oraclePubKeyB64,
      deps.network,
      deps.appId,
      deps.explorerBase,
    );

    res.status(200).json({
      signed_mode: "server_signed",
      case: serializeCaseSummary(appended.caseRecord, deps.explorerBase),
      remedy_receipt: appended.receipt,
      cross_context_check: {
        status_receipt_valid: statusReceiptCheck.valid,
        apc2_verify_offchain_valid: crossContextCheck.valid,
        apc2_verify_offchain_reason: crossContextCheck.reason ?? null,
      },
      evidence_bundle: bundle,
    });
  });

  return router;
}
