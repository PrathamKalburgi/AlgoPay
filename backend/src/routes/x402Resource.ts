/**
 * Real x402 resource-server route backed by `X402FacilitatorClient` (`/verify` + `/settle`).
 *
 * Strictly separated from demo/simulation routes (`x402Demo.ts`).
 * - Never trusts caller-supplied price/currency overrides or `simulate_payment` flags.
 * - Verifies and settles via configured `X402_FACILITATOR_URL` before creating a `SETTLED` case.
 * - Handles `settlement_pending` by enqueueing `reconcile-payment` (never double-charging).
 */

import crypto from "node:crypto";
import express, { type Request, type Response, type Router } from "express";
import {
  canonicalJsonHash,
  computePaymentTermsFingerprint,
  hashAuthorizationContextHex,
  hashPaymentProvenance,
  type OracleSigner,
} from "@algopayoracle/oracle-sdk";
import {
  X402FacilitatorClient,
  type X402PaymentRequirements,
} from "@algopayoracle/oracle-sdk/adapters/x402";
import type { CaseRepo } from "../db/caseRepo.js";
import { serializeCaseSummary } from "./cases.js";

export interface X402ResourceCatalogEntry {
  amount_minor: number;
  currency: string;
  asset: string;
  title: string;
}

export interface X402ResourceRouterDeps {
  caseRepo: CaseRepo;
  receiptSigner: OracleSigner;
  facilitator: X402FacilitatorClient;
  payTo: string;
  networkCaip2: string;
  genesisHashB64: string;
  oracleAppId: number | null;
  explorerBase: string;
  catalog: Record<string, X402ResourceCatalogEntry>;
  anchoringEnabled: boolean;
  /** Optional real resource fulfillment callback; without it, fulfillment stays IN_PROGRESS after payment settles. */
  fulfillResource?: (req: { slug: string; caseId: string; beneficiary: string }) => Promise<unknown>;
}

function getHeaderStr(req: Request, name: string): string | null {
  const val = req.headers[name.toLowerCase()];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

export function createX402ResourceRouter(deps: X402ResourceRouterDeps): Router {
  const router = express.Router();

  router.post("/x402/v2/resource/:slug", async (req: Request, res: Response) => {
    const slug = String(req.params.slug);
    const entry = deps.catalog[slug];
    if (!entry) {
      res.status(404).json({ error: `unknown x402 resource "${slug}"` });
      return;
    }

    const requirements: X402PaymentRequirements = {
      scheme: "exact",
      network: deps.networkCaip2,
      asset: entry.asset,
      payTo: deps.payTo,
      amount: String(entry.amount_minor),
      resource: `/x402/v2/resource/${slug}`,
    };

    const termsFp = computePaymentTermsFingerprint({
      method: "POST",
      path: requirements.resource!,
      amount_minor: entry.amount_minor,
      currency: entry.currency,
      payTo: deps.payTo,
    });

    const idempotencyKey = getHeaderStr(req, "idempotency-key");
    if (idempotencyKey) {
      const existing = await deps.caseRepo.getCaseByIdempotencyKey(idempotencyKey);
      if (existing) {
        if (existing.payment_terms_fingerprint !== termsFp) {
          res.status(409).json({
            error: "idempotency key reused with mismatched payment terms",
            code: "TERMS_MISMATCH",
            duplicate_charge: false,
          });
          return;
        }
        if (existing.payment_state === "SETTLED") {
          res.status(200).json({
            delivered: existing.fulfillment_state === "DELIVERED",
            duplicate_charge: false,
            case: serializeCaseSummary(existing, deps.explorerBase),
          });
          return;
        }
        res.status(existing.payment_state === "SETTLEMENT_PENDING" ? 202 : 409).json({
          status: existing.payment_state.toLowerCase(),
          duplicate_charge: false,
          case: serializeCaseSummary(existing, deps.explorerBase),
        });
        return;
      }
    }

    const paymentHeader =
      getHeaderStr(req, "payment-signature") ?? getHeaderStr(req, "x-payment");
    if (!paymentHeader) {
      const encoded = Buffer.from(JSON.stringify({ accepts: [requirements] }), "utf8").toString(
        "base64",
      );
      res.setHeader("PAYMENT-REQUIRED", encoded);
      res.status(402).json({
        error: "payment_required",
        accepts: [requirements],
      });
      return;
    }

    let paymentPayload: unknown;
    try {
      paymentPayload = JSON.parse(Buffer.from(paymentHeader, "base64").toString("utf8"));
    } catch {
      res.status(400).json({ error: "malformed base64 x402 payment header" });
      return;
    }

    // 1. Real facilitator /verify
    const verified = await deps.facilitator.verify(paymentPayload, requirements);
    if (!verified.isValid) {
      res.status(402).json({
        error: "payment_verification_failed",
        reason: verified.invalidReason ?? "facilitator rejected payment",
      });
      return;
    }

    // 2. Real facilitator /settle
    const { settlement, provenance } = await deps.facilitator.settle(paymentPayload, requirements);
    if (settlement.kind === "FAILED") {
      res.status(402).json({
        error: "payment_settlement_failed",
        reason: settlement.error ?? "facilitator failed settlement",
      });
      return;
    }

    const paymentId = settlement.txHash ?? `pending_${crypto.randomUUID().replace(/-/g, "")}`;
    const canonicalId = `x402:${paymentId}`;
    const effectiveKey = idempotencyKey ?? `x402_idem_${crypto.randomUUID().replace(/-/g, "")}`;
    const beneficiary = verified.payer ?? "";
    const issuedAt = Math.floor(Date.now() / 1000);
    const expiresAt = issuedAt + 600;
    const provHash = hashPaymentProvenance(provenance);
    const authContextHash =
      deps.oracleAppId && deps.genesisHashB64
        ? hashAuthorizationContextHex({
            oracle_app_id: deps.oracleAppId,
            genesis_hash: deps.genesisHashB64,
            target_app_id: 0,
            beneficiary: beneficiary || undefined,
            application_id: `x402:${slug}`,
            action: `x402:${slug}`,
            currency: entry.currency,
            amount_minor: entry.amount_minor,
            canonical_id: canonicalId,
            payment_terms_fingerprint: termsFp,
            provenance_hash: provHash,
            issued_at: issuedAt,
            expires_at: expiresAt,
          })
        : canonicalJsonHash({ slug, canonicalId, termsFp, provHash });

    const caseId = `case_${crypto.randomUUID().replace(/-/g, "")}`;
    const isSettled = settlement.kind === "SETTLED";
    const created = await deps.caseRepo.createCaseWithReceipt(
      {
        case_id: caseId,
        idempotency_key: effectiveKey,
        canonical_id: canonicalId,
        provider: "x402",
        payment_id: paymentId,
        payment_terms_fingerprint: termsFp,
        merchant_metadata_hash: authContextHash,
        application_id: `x402:${slug}`,
        target_app_id: 0,
        beneficiary: beneficiary || null,
        auth_context_hash: authContextHash,
        provenance_json: provenance as unknown as Record<string, unknown>,
        amount_minor: entry.amount_minor,
        currency: entry.currency,
        action: `x402:${slug}`,
        payment_state: isSettled ? "SETTLED" : "SETTLEMENT_PENDING",
        // Keep PaymentState and FulfillmentState strictly separate: never claim DELIVERED without running a fulfillment handler.
        fulfillment_state: isSettled ? "IN_PROGRESS" : "NOT_STARTED",
        attestation_state:
          isSettled && deps.anchoringEnabled ? "QUEUED" : "SKIPPED_OFFCHAIN_ONLY",
        anchoring_enabled: isSettled && deps.anchoringEnabled,
        event_type: isSettled ? "PAYMENT_SETTLED" : "PAYMENT_SETTLEMENT_PENDING",
        source: provenance.verifier_id,
        source_event_id: `x402:${paymentId}:${isSettled ? "settled" : "pending"}`,
        payload: {
          slug,
          network: deps.networkCaip2,
          asset: entry.asset,
          provenance,
        },
        outbox_jobs: isSettled
          ? deps.anchoringEnabled
            ? [
                {
                  topic: "attest-settlement",
                  job_key: `attest-settlement:${caseId}:1`,
                  payload: { case_id: caseId, canonical_id: canonicalId },
                },
              ]
            : undefined
          : [
              {
                topic: "reconcile-payment",
                job_key: `reconcile-payment:${caseId}:0`,
                payload: { case_id: caseId, canonical_id: canonicalId },
              },
            ],
      },
      deps.receiptSigner,
    );

    let finalCase = created.caseRecord;
    let artifact: unknown = null;
    if (isSettled && deps.fulfillResource) {
      artifact = await deps.fulfillResource({ slug, caseId, beneficiary });
      const delivered = await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseId,
          event_type: "RESOURCE_DELIVERED",
          source: "x402-resource-handler",
          source_event_id: `x402:${paymentId}:delivered`,
          fulfillment_state: "DELIVERED",
          delivered_artifact_json: artifact,
          payload: { slug, delivery_digest: canonicalJsonHash(artifact) },
        },
        deps.receiptSigner,
      );
      finalCase = delivered.caseRecord;
    }

    res.status(isSettled ? 200 : 202).json({
      delivered: finalCase.fulfillment_state === "DELIVERED",
      duplicate_charge: false,
      status: isSettled ? "settled" : "settlement_pending",
      ...(artifact !== null ? { artifact } : {}),
      case: serializeCaseSummary(finalCase, deps.explorerBase),
    });
  });

  return router;
}
