import algosdk from "algosdk";
import { describe, expect, it } from "vitest";
import {
  AUTH_CONTEXT_DOMAIN,
  FalconOracleSigner,
  buildAuthorizationContextPreimage,
  bytesToHex,
  canonicalJsonHash,
  decodeAlgorandAddress,
  hashAuthorizationContext,
  hashAuthorizationContextHex,
  hashPaymentProvenance,
  signStatusReceipt,
  verifyEvidenceBundle,
  verifyReceiptChain,
  verifyStatusReceipt,
  type AuthorizationContextV1,
  type EvidenceBundle,
  type PaymentProvenance,
} from "../src/index.js";

const GENESIS = new Uint8Array(32).fill(0xab);
const TERMS_FP = "11".repeat(32);
const META_HASH = "22".repeat(32);

describe("AuthorizationContextV1 (Option A fixed-layout binary preimage)", () => {
  const acctA = algosdk.generateAccount();
  const acctB = algosdk.generateAccount();

  const provenance: PaymentProvenance = {
    source: "razorpay",
    verification_method: "webhook_hmac",
    verifier_id: "razorpay:v1",
    source_reference: "pay_123456",
    evidence_digest: "33".repeat(32),
    settlement_certainty: "final",
    raw_status: "captured",
    observed_at: 1735000000,
  };

  function baseCtx(overrides: Partial<AuthorizationContextV1> = {}): AuthorizationContextV1 {
    return {
      oracle_app_id: 782200127,
      genesis_hash: GENESIS,
      target_app_id: 782200999,
      beneficiary: acctA.addr.toString(),
      application_id: "app:782200999",
      action: "pass:access",
      currency: "INR",
      amount_minor: 5000,
      canonical_id: "razorpay:pay_123456",
      payment_terms_fingerprint: TERMS_FP,
      merchant_metadata_hash: META_HASH,
      provenance_hash: hashPaymentProvenance(provenance),
      issued_at: 1735000000,
      expires_at: 1735000600,
      ...overrides,
    };
  }

  it("encodes exact binary layout with raw 8B target_app_id and raw 32B beneficiary", () => {
    const ctx = baseCtx();
    const preimage = buildAuthorizationContextPreimage(ctx);
    const prefix = new TextDecoder().decode(preimage.slice(0, AUTH_CONTEXT_DOMAIN.length));
    expect(prefix).toBe(AUTH_CONTEXT_DOMAIN);

    // Offset check: 23 (domain) + 8 (oracle_app_id) + 32 (genesis_hash) = 63
    const view = new DataView(preimage.buffer, preimage.byteOffset, preimage.byteLength);
    expect(view.getBigUint64(23, false)).toBe(782200127n);
    expect(view.getBigUint64(63, false)).toBe(782200999n);
    const beneficiaryBytes = preimage.slice(71, 103);
    expect(bytesToHex(beneficiaryBytes)).toBe(
      bytesToHex(decodeAlgorandAddress(acctA.addr.toString())),
    );
  });

  it("is deterministic and sensitive to beneficiary, target_app_id, application_id, and provenance", () => {
    const h0 = hashAuthorizationContextHex(baseCtx());
    expect(h0).toMatch(/^[0-9a-f]{64}$/);
    expect(hashAuthorizationContextHex(baseCtx())).toBe(h0);

    // Cross-beneficiary substitution MUST change digest
    expect(hashAuthorizationContextHex(baseCtx({ beneficiary: acctB.addr.toString() }))).not.toBe(
      h0,
    );
    // Cross-app substitution MUST change digest
    expect(hashAuthorizationContextHex(baseCtx({ target_app_id: 782200888 }))).not.toBe(h0);
    expect(hashAuthorizationContextHex(baseCtx({ application_id: "app:other" }))).not.toBe(h0);
    // Off-chain target_app_id = 0 allowed
    expect(hashAuthorizationContextHex(baseCtx({ target_app_id: 0 }))).not.toBe(h0);
    // Amount / action / provenance changes
    expect(hashAuthorizationContextHex(baseCtx({ amount_minor: 5001 }))).not.toBe(h0);
    expect(hashAuthorizationContextHex(baseCtx({ action: "pass:vip" }))).not.toBe(h0);
    expect(hashAuthorizationContextHex(baseCtx({ provenance_hash: "44".repeat(32) }))).not.toBe(h0);
    // Raw Uint8Array matches hex
    expect(bytesToHex(hashAuthorizationContext(baseCtx()))).toBe(h0);
    // Reject expires_at <= issued_at to align with AlgoPayOracleV2
    expect(() => buildAuthorizationContextPreimage(baseCtx({ expires_at: 1735000000 }))).toThrow(
      /expires_at/,
    );
    // Reject missing/zero beneficiary when targeting an on-chain app (target_app_id > 0)
    expect(() =>
      buildAuthorizationContextPreimage(baseCtx({ target_app_id: 782200999, beneficiary: "" })),
    ).toThrow(/beneficiary/);
    expect(() =>
      buildAuthorizationContextPreimage(
        baseCtx({ target_app_id: 782200999, beneficiary: new Uint8Array(32) }),
      ),
    ).toThrow(/beneficiary/);
    // Off-chain target_app_id = 0 may omit beneficiary
    expect(() =>
      buildAuthorizationContextPreimage(baseCtx({ target_app_id: 0, beneficiary: "" })),
    ).not.toThrow();
  });
});

describe("StatusReceipt v2 domain separation & v1 backwards compatibility", () => {
  it("signs and verifies v2 receipts binding application_id, beneficiary, auth_context_hash, provenance_hash", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(9));
    const acct = algosdk.generateAccount();
    const authHash = "aa".repeat(32);
    const provHash = "bb".repeat(32);
    const snap1 = { ok: true };

    const r1 = await signStatusReceipt(signer, {
      receipt_version: 2,
      receipt_id: "rcpt_v2_1",
      case_id: "case_v2_1",
      canonical_id: "razorpay:pay_v2",
      sequence: 1,
      event_type: "PAYMENT_SETTLED",
      payment_state: "SETTLED",
      fulfillment_state: "NOT_STARTED",
      attestation_state: "QUEUED",
      observed_at: 1735000010,
      source: "razorpay",
      source_event_id: "evt_v2_1",
      payment_terms_fingerprint: TERMS_FP,
      merchant_metadata_hash: META_HASH,
      source_evidence_hash: canonicalJsonHash(snap1),
      previous_receipt_hash: "0".repeat(64),
      application_id: "app:782200999",
      beneficiary: acct.addr.toString(),
      auth_context_hash: authHash,
      provenance_hash: provHash,
    });

    expect(r1.receipt_version).toBe(2);
    const vOk = verifyStatusReceipt(r1, {
      expectedOraclePublicKey: signer.publicKey,
      expectedKeyId: signer.keyId,
    });
    expect(vOk.valid).toBe(true);

    // Tampering beneficiary or auth_context_hash invalidates signature
    expect(
      verifyStatusReceipt(
        { ...r1, beneficiary: algosdk.generateAccount().addr.toString() },
        { expectedOraclePublicKey: signer.publicKey },
      ).valid,
    ).toBe(false);
    expect(
      verifyStatusReceipt(
        { ...r1, auth_context_hash: "cc".repeat(32) },
        { expectedOraclePublicKey: signer.publicKey },
      ).valid,
    ).toBe(false);

    // Downgrading receipt_version from 2 -> 1 MUST fail (domain separation)
    expect(
      verifyStatusReceipt(
        { ...r1, receipt_version: 1 },
        { expectedOraclePublicKey: signer.publicKey },
      ).valid,
    ).toBe(false);

    // Chaining v2 inside EvidenceBundle passes with pinned expectedOraclePublicKey
    const chain = verifyReceiptChain([r1], { expectedOraclePublicKey: signer.publicKey });
    expect(chain.valid).toBe(true);

    const bundle: EvidenceBundle = {
      bundle_version: 1,
      case_id: r1.case_id,
      canonical_id: r1.canonical_id,
      payment_terms_fingerprint: TERMS_FP,
      application_id: "app:782200999",
      target_app_id: 782200999,
      beneficiary: acct.addr.toString(),
      auth_context_hash: authHash,
      provenance_hash: provHash,
      projection: {
        payment_state: "SETTLED",
        fulfillment_state: "NOT_STARTED",
        attestation_state: "QUEUED",
      },
      status_receipts: [r1],
      evidence_snapshots: { rcpt_v2_1: snap1 },
    };
    expect(verifyEvidenceBundle(bundle, { expectedOraclePublicKey: signer.publicKey }).valid).toBe(
      true,
    );
  });
});
