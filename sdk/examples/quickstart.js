/**
 * AlgoPay SDK v2.2+ ESM Quickstart — Scoped AuthorizationContextV1 + StatusReceipt v2.
 * Run: `node sdk/examples/quickstart.js`
 */
import {
  FalconOracleSigner,
  ProofVerifier,
  canonicalJsonHash,
  computePaymentTermsFingerprint,
  hashAuthorizationContextHex,
  hashPaymentProvenance,
  signStatusReceipt,
  verifyEvidenceBundle,
} from "@algopayoracle/oracle-sdk";

const signer = FalconOracleSigner.fromSeed();
const genesisHashHex = "4863e8ac4b33c48104f1009c271385305743c44b8f19c937690f7700c6429222"; // TestNet example
const now = Math.floor(Date.now() / 1000);
const payload = { order_id: "order_demo_1", captured: true };

const provenance = {
  source: "razorpay",
  verification_method: "webhook_hmac",
  verifier_id: "razorpay:webhook-v1",
  source_reference: "pay_demo_1",
  evidence_digest: canonicalJsonHash(payload),
  settlement_certainty: "final",
  raw_status: "captured",
  observed_at: now,
};
const provHash = hashPaymentProvenance(provenance);
const termsFp = computePaymentTermsFingerprint({
  method: "POST",
  path: "/api/pass",
  amount_minor: 5000,
  currency: "INR",
  payTo: "app:782200127",
});
const authContextHash = hashAuthorizationContextHex({
  oracle_app_id: 782200127,
  genesis_hash: genesisHashHex,
  target_app_id: 0,
  application_id: "offchain:quickstart",
  action: "pass:access",
  currency: "INR",
  amount_minor: 5000,
  canonical_id: "razorpay:pay_demo_1",
  payment_terms_fingerprint: termsFp,
  provenance_hash: provHash,
  issued_at: now,
  expires_at: now + 600,
});

const receipt = await signStatusReceipt(signer, {
  receipt_version: 2,
  receipt_id: "rcpt_qs_1",
  case_id: "case_qs_1",
  canonical_id: "razorpay:pay_demo_1",
  sequence: 1,
  event_type: "PAYMENT_SETTLED",
  payment_state: "SETTLED",
  fulfillment_state: "DELIVERED",
  attestation_state: "QUEUED",
  observed_at: now,
  source: "razorpay",
  source_event_id: "evt_qs_1",
  payment_terms_fingerprint: termsFp,
  merchant_metadata_hash: authContextHash,
  source_evidence_hash: canonicalJsonHash(payload),
  previous_receipt_hash: "0".repeat(64),
  application_id: "offchain:quickstart",
  beneficiary: "",
  auth_context_hash: authContextHash,
  provenance_hash: provHash,
});

const bundle = {
  bundle_version: 1,
  case_id: receipt.case_id,
  canonical_id: receipt.canonical_id,
  payment_terms_fingerprint: termsFp,
  application_id: receipt.application_id,
  target_app_id: 0,
  beneficiary: null,
  auth_context_hash: authContextHash,
  provenance_hash: provHash,
  projection: {
    payment_state: "SETTLED",
    fulfillment_state: "DELIVERED",
    attestation_state: "QUEUED",
  },
  status_receipts: [receipt],
  evidence_snapshots: { rcpt_qs_1: payload },
};

const result = verifyEvidenceBundle(bundle, { expectedOraclePublicKey: signer.publicKey });
console.log("EvidenceBundle valid:", result.valid);

const verifier = new ProofVerifier({ network: "testnet" });
console.log(
  "StatusReceipt rejected by verifyOffchain (expected false):",
  verifier.verifyOffchain(receipt, { expectedOraclePublicKey: signer.publicKey }).valid,
);
