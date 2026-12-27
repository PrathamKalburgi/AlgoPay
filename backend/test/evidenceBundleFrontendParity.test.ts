import { describe, expect, it } from "vitest";
import {
  FalconOracleSigner,
  bytesToBase64,
  bytesToHex,
  canonicalJsonHash,
  computePaymentTermsFingerprint,
  ZERO_HASH_HEX,
} from "@algopayoracle/oracle-sdk";
import { InMemoryCaseRepo, buildEvidenceBundle } from "../src/db/caseRepo.js";
// @ts-expect-error -- JS frontend helper verified directly against backend-signed bundles
import {
  checkCrossContextApc2Rejection,
  verifyEvidenceBundleClient,
  verifyReceiptChainClient,
} from "../../frontend/src/lib/evidence.js";

describe("frontend evidence.js parity with backend-signed EvidenceBundle", () => {
  it("verifies a real Falcon-1024 backend-signed EvidenceBundle and rejects non-canonical oracle_key_id", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(7));
    const repo = new InMemoryCaseRepo();
    const termsFp = computePaymentTermsFingerprint({
      method: "POST",
      path: "/x402/resource/market-report",
      amount_minor: 10000,
      currency: "INR",
    });

    const created = await repo.createCaseWithReceipt(
      {
        idempotency_key: "idem_parity_01",
        canonical_id: "x402:pay_parity_01",
        provider: "x402",
        payment_id: "pay_parity_01",
        payment_terms_fingerprint: termsFp,
        merchant_metadata_hash: ZERO_HASH_HEX,
        amount_minor: 10000,
        currency: "INR",
        action: "market-report",
        payment_state: "PREPARED",
        fulfillment_state: "NOT_STARTED",
        attestation_state: "NOT_REQUESTED",
        anchoring_enabled: true,
        event_type: "CASE_PREPARED",
        source: "x402_demo",
        source_event_id: "evt_01",
        payload: { step: "prepared" },
        observed_at: 1735300000,
      },
      signer,
    );

    await repo.appendEventAndReceipt(
      {
        case_id: created.caseRecord.case_id,
        event_type: "PAYMENT_SETTLED",
        payment_state: "SETTLED",
        fulfillment_state: "DELIVERED",
        attestation_state: "QUEUED",
        source: "reconciliation_worker",
        source_event_id: "evt_02",
        payload: { step: "settled_and_delivered" },
        observed_at: 1735300005,
      },
      signer,
    );

    const c = (await repo.getCaseById(created.caseRecord.case_id))!;
    const receipts = await repo.getReceipts(c.case_id);
    const events = await repo.getEventsAfterSequence(c.case_id, 0);
    const bundle = buildEvidenceBundle(
      c,
      receipts,
      events,
      bytesToBase64(signer.publicKey),
      "testnet",
      782200127,
    );

    // Backend emits canonical lowercase 64-char hex oracle_key_id.
    expect(receipts[0].oracle_key_id).toBe(bytesToHex(signer.keyId));
    expect(receipts[0].oracle_key_id).toMatch(/^[0-9a-f]{64}$/);

    const ok = await verifyEvidenceBundleClient(bundle);
    expect(ok.valid).toBe(true);
    expect(ok.errors).toEqual([]);

    // Cross-context rejection: lifecycle receipt must never verify as APC-2.
    expect(checkCrossContextApc2Rejection(receipts[0]).valid).toBe(false);

    // Tampered 1-byte evidence snapshot must fail verification.
    const badSnap = {
      ...bundle,
      evidence_snapshots: {
        ...bundle.evidence_snapshots,
        [receipts[0].receipt_id]: { step: "tampered" },
      },
    };
    const badSnapRes = await verifyEvidenceBundleClient(badSnap);
    expect(badSnapRes.valid).toBe(false);
    expect(badSnapRes.errors.join(" ")).toMatch(/snapshot SHA-256 mismatch/i);

    // Reject uppercase hex oracle_key_id (non-canonical).
    const upperKeyReceipts = receipts.map((r) => ({
      ...r,
      oracle_key_id: r.oracle_key_id.toUpperCase(),
    }));
    const upperRes = await verifyReceiptChainClient(upperKeyReceipts);
    expect(upperRes.valid).toBe(false);
    expect(upperRes.errors.join(" ")).toMatch(/64-char lowercase hex/i);

    // Reject base64 oracle_key_id (strict hex canonical check).
    const b64KeyReceipts = receipts.map((r) => ({
      ...r,
      oracle_key_id: bytesToBase64(signer.keyId),
    }));
    const b64Res = await verifyReceiptChainClient(b64KeyReceipts);
    expect(b64Res.valid).toBe(false);
    expect(b64Res.errors.join(" ")).toMatch(/64-char lowercase hex/i);

    // Confirm canonicalJsonHash matches receipt source_evidence_hash.
    expect(canonicalJsonHash({ step: "prepared" })).toBe(receipts[0].source_evidence_hash);
  });
});
