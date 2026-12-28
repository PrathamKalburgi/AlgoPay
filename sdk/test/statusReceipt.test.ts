import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import algosdk from "algosdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlgoPayClient } from "../src/AlgoPayClient.js";
import { PAYMENT_VERIFIED_V2_SELECTOR, ProofVerifier } from "../src/ProofVerifier.js";
import { buildLegacyApc1Message } from "../src/apc1.js";
import { SCHEME_ID } from "../src/apc2.js";
import {
  buildX402EvidenceSnapshot,
  buildX402PaymentTermsFingerprint,
  isSettlementPendingResponse,
  parseX402SettlementResult,
} from "../src/adapters/x402.js";
import { base64ToBytes, bytesToBase64, bytesToHex, concatBytes } from "../src/bytes.js";
import { ConfigError } from "../src/errors.js";
import {
  FalconOracleSigner,
  HybridOracleSigner,
  LocalMnemonicSigner,
  signPaymentCredential,
  type OracleSigner,
} from "../src/signers/index.js";
import {
  COMPENSATING_ACTIONS,
  STATUS_RECEIPT_DOMAIN,
  STATUS_RECEIPT_VERSION,
  ZERO_HASH_HEX,
  buildStatusReceiptDigest,
  canonicalJsonHash,
  computePaymentTermsFingerprint,
  isCompensatingAction,
  signStatusReceipt,
  verifyEvidenceBundle,
  verifyReceiptChain,
  verifyStatusReceipt,
  type AttestationState,
  type EvidenceBundle,
  type FulfillmentState,
  type PaymentState,
  type SettlementStatusReceipt,
} from "../src/statusReceipt.js";
import { validatePaymentEvent } from "../src/validate.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const GENESIS_HASH = new Uint8Array(32).fill(0xab);
const APP_ID = 482910482;
const tempDirs: string[] = [];

function makeTempFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "algopay-bundle-"));
  tempDirs.push(dir);
  const fullPath = join(dir, name);
  writeFileSync(fullPath, content, "utf8");
  return fullPath;
}

function encodePaymentVerifiedV2Log(params: {
  canonicalId: string;
  action: string;
  currency: string;
  amountMinor: bigint;
  timestamp: bigint;
  expiresAt: bigint;
  schemeId: number;
  oracleKeyId: Uint8Array;
  metadataHash: Uint8Array;
  signerBitmask: bigint;
}): Uint8Array {
  const abiType = algosdk.ABIType.from(
    "(string,string,byte[3],uint64,uint64,uint64,uint8,byte[32],byte[32],uint64)",
  );
  const encoded = abiType.encode([
    params.canonicalId,
    params.action,
    new TextEncoder().encode(params.currency),
    params.amountMinor,
    params.timestamp,
    params.expiresAt,
    params.schemeId,
    params.oracleKeyId,
    params.metadataHash,
    params.signerBitmask,
  ]);
  return concatBytes(PAYMENT_VERIFIED_V2_SELECTOR, encoded);
}

function makeMerchantHash(): string {
  return canonicalJsonHash({ order_ref: "ord_1001", tier: "pro" });
}

function makeTermsFingerprint(): string {
  return computePaymentTermsFingerprint({
    method: "POST",
    path: "/api/v2/report",
    amount_minor: 2500,
    currency: "USD",
    payTo: "MERCHANT_ADDR",
    resource_request_hash: "reqhash_abc123",
  });
}

async function buildReceipt(
  signer: OracleSigner,
  overrides: Partial<{
    receipt_id: string;
    case_id: string;
    canonical_id: string;
    sequence: number | bigint;
    event_type: string;
    payment_state: PaymentState;
    fulfillment_state: FulfillmentState;
    attestation_state: AttestationState;
    observed_at: number | bigint;
    source: string;
    source_event_id: string;
    payment_terms_fingerprint: string;
    merchant_metadata_hash: string;
    source_evidence_hash: string;
    previous_receipt_hash: string;
  }> = {},
): Promise<SettlementStatusReceipt> {
  return signStatusReceipt(signer, {
    receipt_id: overrides.receipt_id ?? "rcpt_001",
    case_id: overrides.case_id ?? "case_001",
    canonical_id: overrides.canonical_id ?? "x402:tx_001",
    sequence: overrides.sequence ?? 1,
    event_type: overrides.event_type ?? "PAYMENT_UNKNOWN",
    payment_state: overrides.payment_state ?? "UNKNOWN",
    fulfillment_state: overrides.fulfillment_state ?? "NOT_STARTED",
    attestation_state: overrides.attestation_state ?? "SKIPPED_OFFCHAIN_ONLY",
    observed_at: overrides.observed_at ?? 1766758000,
    source: overrides.source ?? "x402_facilitator",
    source_event_id: overrides.source_event_id ?? "evt_001",
    payment_terms_fingerprint: overrides.payment_terms_fingerprint ?? makeTermsFingerprint(),
    merchant_metadata_hash: overrides.merchant_metadata_hash ?? makeMerchantHash(),
    source_evidence_hash:
      overrides.source_evidence_hash ?? canonicalJsonHash({ status: "timeout", attempt: 1 }),
    previous_receipt_hash: overrides.previous_receipt_hash ?? ZERO_HASH_HEX,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("statusReceipt domain constants & compensating action guards", () => {
  it("exposes exact domain constant, version, and compensating actions", () => {
    expect(STATUS_RECEIPT_DOMAIN).toBe("AlgoPay:StatusReceipt:v1:");
    expect(STATUS_RECEIPT_VERSION).toBe(1);
    expect(COMPENSATING_ACTIONS).toEqual(["refund", "reversal", "chargeback", "remedy"]);
  });

  it("matches compensating actions case-insensitively with optional colon suffix", () => {
    for (const action of [
      "refund",
      "REFUND",
      "  remedy  ",
      "reversal",
      "chargeback",
      "refund:partial",
      "reversal:bank_recall",
      "chargeback:reason_4855",
      "remedy:credit_note",
    ]) {
      expect(isCompensatingAction(action), `expected compensating: ${action}`).toBe(true);
    }

    for (const action of [
      "",
      "unlock",
      "mint",
      "api_call",
      "refund_policy_read",
      "remedy_status",
      "chargebacks",
    ]) {
      expect(isCompensatingAction(action), `expected non-compensating: ${action}`).toBe(false);
    }
  });
});

describe("canonicalJsonHash & computePaymentTermsFingerprint", () => {
  it("produces identical SHA-256 hex regardless of object key order", () => {
    const h1 = canonicalJsonHash({ b: 2, a: { y: true, x: [1, 2] }, c: undefined });
    const h2 = canonicalJsonHash({ a: { x: [1, 2], y: true }, b: 2 });
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);
    expect(canonicalJsonHash({ a: 1, b: 2 })).not.toBe(canonicalJsonHash({ a: 1, b: 3 }));
  });

  it("normalizes payment terms across number/bigint/string amount_minor and casing", () => {
    const fp1 = computePaymentTermsFingerprint({
      method: "post",
      path: "/v1/data",
      amount_minor: 5000,
      currency: "usd",
      payTo: "0xabc",
    });
    const fp2 = computePaymentTermsFingerprint({
      method: "POST",
      path: "/v1/data",
      amount_minor: 5000n,
      currency: "USD",
      payTo: "0xabc",
    });
    const fp3 = computePaymentTermsFingerprint({
      method: "POST",
      path: "/v1/data",
      amount_minor: "5000",
      currency: "USD",
      payTo: "0xabc",
    });
    expect(fp1).toBe(fp2);
    expect(fp2).toBe(fp3);

    const changed = computePaymentTermsFingerprint({
      method: "POST",
      path: "/v1/data",
      amount_minor: 5001,
      currency: "USD",
      payTo: "0xabc",
    });
    expect(changed).not.toBe(fp1);
  });
});

describe("signStatusReceipt & verifyStatusReceipt", () => {
  it("signs and verifies all required lifecycle states with Falcon-1024", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(11));
    const cases: Array<{
      event_type: string;
      payment_state: PaymentState;
      fulfillment_state: FulfillmentState;
      attestation_state: AttestationState;
    }> = [
      {
        event_type: "PAYMENT_UNKNOWN",
        payment_state: "UNKNOWN",
        fulfillment_state: "NOT_STARTED",
        attestation_state: "SKIPPED_OFFCHAIN_ONLY",
      },
      {
        event_type: "SETTLEMENT_PENDING",
        payment_state: "SETTLEMENT_PENDING",
        fulfillment_state: "NOT_STARTED",
        attestation_state: "NOT_REQUESTED",
      },
      {
        event_type: "DELIVERY_UNCONFIRMED",
        payment_state: "SETTLED",
        fulfillment_state: "DELIVERY_UNCONFIRMED",
        attestation_state: "QUEUED",
      },
      {
        event_type: "RECONCILING",
        payment_state: "RECONCILING",
        fulfillment_state: "IN_PROGRESS",
        attestation_state: "SKIPPED_OFFCHAIN_ONLY",
      },
      {
        event_type: "MANUAL_REVIEW",
        payment_state: "MANUAL_REVIEW",
        fulfillment_state: "REMEDY_REQUIRED",
        attestation_state: "FAILED",
      },
      {
        event_type: "REFUND_CONFIRMED",
        payment_state: "REFUNDED",
        fulfillment_state: "REMEDIED",
        attestation_state: "SKIPPED_OFFCHAIN_ONLY",
      },
    ];

    for (const [idx, c] of cases.entries()) {
      const evidence = { event: c.event_type, idx };
      const receipt = await buildReceipt(signer, {
        receipt_id: `rcpt_state_${idx}`,
        source_event_id: `evt_state_${idx}`,
        event_type: c.event_type,
        payment_state: c.payment_state,
        fulfillment_state: c.fulfillment_state,
        attestation_state: c.attestation_state,
        source_evidence_hash: canonicalJsonHash(evidence),
      });

      expect(receipt.receipt_version).toBe(1);
      expect(receipt.scheme_id).toBe(SCHEME_ID.FALCON1024);
      expect(receipt.oracle_key_id).toBe(bytesToHex(signer.keyId));
      expect("apc" in receipt).toBe(false);

      const res = verifyStatusReceipt(receipt, {
        expectedOraclePublicKey: signer.publicKey,
        evidence,
      });
      expect(res.valid, `failed for ${c.event_type}: ${res.reason}`).toBe(true);
      expect(res.digestHex).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("supports Ed25519 and Hybrid signers and accepts base64 oracle_key_id during verify", async () => {
    const account = algosdk.generateAccount();
    const edSigner = new LocalMnemonicSigner(algosdk.secretKeyToMnemonic(account.sk));
    const falcon = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(12));
    const hybrid = new HybridOracleSigner(edSigner, falcon);

    for (const signer of [edSigner, hybrid]) {
      const receipt = await buildReceipt(signer);
      expect(receipt.oracle_key_id).toBe(bytesToHex(signer.keyId));
      expect(
        verifyStatusReceipt(receipt, { expectedOraclePublicKey: signer.publicKey }).valid,
      ).toBe(true);
      expect(
        verifyStatusReceipt(
          { ...receipt, oracle_key_id: bytesToBase64(signer.keyId) },
          { expectedOraclePublicKey: signer.publicKey },
        ).valid,
      ).toBe(true);
    }
  });

  it("rejects BLS scheme_id 3, embedded apc field, and wrong receipt_version", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(13));
    const receipt = await buildReceipt(signer);

    const blsSigner: OracleSigner = {
      schemeId: SCHEME_ID.BLS_QUORUM,
      keyId: new Uint8Array(32).fill(7),
      publicKey: new Uint8Array(96).fill(8),
      signDigest: async () => new Uint8Array(48).fill(9),
    };
    await expect(buildReceipt(blsSigner)).rejects.toThrow(ConfigError);
    expect(() =>
      buildStatusReceiptDigest({
        ...receipt,
        scheme_id: SCHEME_ID.BLS_QUORUM as never,
      }),
    ).toThrow(ConfigError);

    expect(
      verifyStatusReceipt(
        { ...receipt, scheme_id: SCHEME_ID.BLS_QUORUM },
        { expectedOraclePublicKey: new Uint8Array(96).fill(8) },
      ).valid,
    ).toBe(false);

    expect(
      verifyStatusReceipt(
        { ...receipt, apc: "2" },
        { expectedOraclePublicKey: signer.publicKey },
      ).valid,
    ).toBe(false);

    expect(
      verifyStatusReceipt(
        { ...receipt, receipt_version: 2 },
        { expectedOraclePublicKey: signer.publicKey },
      ).valid,
    ).toBe(false);
  });

  it("detects single-byte/field tamper on state, sequence, previous_receipt_hash, evidence, and signature", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(14));
    const evidence = { tx: "0xdeadbeef", confirmed: false };
    const receipt = await buildReceipt(signer, {
      source_evidence_hash: canonicalJsonHash(evidence),
    });

    expect(
      verifyStatusReceipt(
        { ...receipt, payment_state: "SETTLED" },
        { expectedOraclePublicKey: signer.publicKey },
      ).valid,
    ).toBe(false);

    expect(
      verifyStatusReceipt(
        { ...receipt, sequence: 2 },
        { expectedOraclePublicKey: signer.publicKey },
      ).valid,
    ).toBe(false);

    expect(
      verifyStatusReceipt(
        { ...receipt, previous_receipt_hash: "0".repeat(63) + "1" },
        { expectedOraclePublicKey: signer.publicKey },
      ).valid,
    ).toBe(false);

    expect(
      verifyStatusReceipt(receipt, {
        expectedOraclePublicKey: signer.publicKey,
        evidence: { tx: "0xdeadbeef", confirmed: true },
      }).valid,
    ).toBe(false);

    const sigBytes = base64ToBytes(receipt.signature_b64);
    sigBytes[0] = sigBytes[0]! ^ 0x01;
    expect(
      verifyStatusReceipt(
        { ...receipt, signature_b64: bytesToBase64(sigBytes) },
        { expectedOraclePublicKey: signer.publicKey },
      ).valid,
    ).toBe(false);
  });
});

describe("verifyReceiptChain & verifyEvidenceBundle", () => {
  it("verifies a contiguous multi-receipt chain and catches gaps, link tampering, terms mismatch, and clock rollback", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(15));
    const termsFp = makeTermsFingerprint();

    const r1 = await buildReceipt(signer, {
      receipt_id: "rcpt_1",
      source_event_id: "evt_1",
      sequence: 1,
      event_type: "PAYMENT_UNKNOWN",
      payment_state: "UNKNOWN",
      fulfillment_state: "NOT_STARTED",
      attestation_state: "SKIPPED_OFFCHAIN_ONLY",
      observed_at: 1766758000,
      payment_terms_fingerprint: termsFp,
      previous_receipt_hash: ZERO_HASH_HEX,
    });
    const d1 = bytesToHex(buildStatusReceiptDigest(r1));

    const r2 = await buildReceipt(signer, {
      receipt_id: "rcpt_2",
      source_event_id: "evt_2",
      sequence: 2,
      event_type: "SETTLEMENT_PENDING",
      payment_state: "SETTLEMENT_PENDING",
      fulfillment_state: "NOT_STARTED",
      attestation_state: "SKIPPED_OFFCHAIN_ONLY",
      observed_at: 1766757980, // -20s jitter within 30s clock skew tolerance
      payment_terms_fingerprint: termsFp,
      previous_receipt_hash: d1,
    });
    const d2 = bytesToHex(buildStatusReceiptDigest(r2));

    const r3 = await buildReceipt(signer, {
      receipt_id: "rcpt_3",
      source_event_id: "evt_3",
      sequence: 3,
      event_type: "SETTLED_DELIVERED",
      payment_state: "SETTLED",
      fulfillment_state: "DELIVERED",
      attestation_state: "SKIPPED_OFFCHAIN_ONLY",
      observed_at: 1766758010,
      payment_terms_fingerprint: termsFp,
      previous_receipt_hash: d2,
    });

    const ok = verifyReceiptChain([r1, r2, r3], { expectedOraclePublicKey: signer.publicKey });
    expect(ok.valid).toBe(true);
    expect(ok.receiptCount).toBe(3);
    expect(ok.headDigestHex).toBe(bytesToHex(buildStatusReceiptDigest(r3)));

    expect(verifyReceiptChain([], { expectedOraclePublicKey: signer.publicKey }).valid).toBe(false);
    expect(verifyReceiptChain([r1, r3], { expectedOraclePublicKey: signer.publicKey }).valid).toBe(
      false,
    );

    const badLink = await buildReceipt(signer, {
      receipt_id: "rcpt_2_bad",
      sequence: 2,
      observed_at: 1766758005,
      payment_terms_fingerprint: termsFp,
      previous_receipt_hash: "f".repeat(64),
    });
    expect(
      verifyReceiptChain([r1, badLink], { expectedOraclePublicKey: signer.publicKey }).valid,
    ).toBe(false);

    const badCase = await buildReceipt(signer, {
      receipt_id: "rcpt_2_case",
      case_id: "case_OTHER",
      sequence: 2,
      observed_at: 1766758005,
      payment_terms_fingerprint: termsFp,
      previous_receipt_hash: d1,
    });
    expect(
      verifyReceiptChain([r1, badCase], { expectedOraclePublicKey: signer.publicKey }).valid,
    ).toBe(false);

    const badTerms = await buildReceipt(signer, {
      receipt_id: "rcpt_2_terms",
      sequence: 2,
      observed_at: 1766758005,
      payment_terms_fingerprint: "a".repeat(64),
      previous_receipt_hash: d1,
    });
    expect(
      verifyReceiptChain([r1, badTerms], { expectedOraclePublicKey: signer.publicKey }).valid,
    ).toBe(false);

    const rollback = await buildReceipt(signer, {
      receipt_id: "rcpt_2_old",
      sequence: 2,
      observed_at: 1766757960, // -40s exceeds 30s tolerance
      payment_terms_fingerprint: termsFp,
      previous_receipt_hash: d1,
    });
    expect(
      verifyReceiptChain([r1, rollback], { expectedOraclePublicKey: signer.publicKey }).valid,
    ).toBe(false);
  });

  it("verifies EvidenceBundle chain, projection, snapshots, and optional APC-2 credential", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(16));
    const termsFp = makeTermsFingerprint();
    const snap1 = { reason: "timeout" };
    const snap2 = { settled_tx: "0x123", ok: true };

    const r1 = await buildReceipt(signer, {
      receipt_id: "rcpt_b1",
      source_event_id: "evt_b1",
      sequence: 1,
      payment_state: "UNKNOWN",
      fulfillment_state: "NOT_STARTED",
      attestation_state: "SKIPPED_OFFCHAIN_ONLY",
      observed_at: 1766758000,
      payment_terms_fingerprint: termsFp,
      source_evidence_hash: canonicalJsonHash(snap1),
    });
    const d1 = bytesToHex(buildStatusReceiptDigest(r1));
    const r2 = await buildReceipt(signer, {
      receipt_id: "rcpt_b2",
      source_event_id: "evt_b2",
      sequence: 2,
      event_type: "SETTLED_DELIVERED",
      payment_state: "SETTLED",
      fulfillment_state: "DELIVERED",
      attestation_state: "CONFIRMED",
      observed_at: 1766758020,
      payment_terms_fingerprint: termsFp,
      source_evidence_hash: canonicalJsonHash(snap2),
      previous_receipt_hash: d1,
    });

    const apc2 = await signPaymentCredential(
      signer,
      validatePaymentEvent({
        provider: "x402",
        payment_id: "tx_001",
        amount_minor: 2500,
        currency: "USD",
        action: "api_call",
      }),
      { genesisHash: GENESIS_HASH, appId: APP_ID, network: "testnet" },
    );

    const bundle: EvidenceBundle = {
      bundle_version: 1,
      case_id: "case_001",
      canonical_id: "x402:tx_001",
      payment_terms_fingerprint: termsFp,
      projection: {
        payment_state: "SETTLED",
        fulfillment_state: "DELIVERED",
        attestation_state: "CONFIRMED",
      },
      status_receipts: [r1, r2],
      evidence_snapshots: {
        rcpt_b1: snap1, // keyed by receipt_id
        evt_b2: snap2, // keyed by source_event_id
      },
      apc2,
      oracle_public_key_b64: bytesToBase64(signer.publicKey),
      app_id: APP_ID,
      network: "testnet",
    };

    const ok = verifyEvidenceBundle(bundle, { expectedOraclePublicKey: signer.publicKey });
    expect(ok.valid).toBe(true);
    expect(ok.chain_valid).toBe(true);
    expect(ok.projection_valid).toBe(true);
    expect(ok.snapshots_valid).toBe(true);
    expect(ok.apc2_valid).toBe(true);

    const badProjection = verifyEvidenceBundle(
      { ...bundle, projection: { ...bundle.projection, fulfillment_state: "FAILED" } },
      { expectedOraclePublicKey: signer.publicKey },
    );
    expect(badProjection.valid).toBe(false);
    expect(badProjection.projection_valid).toBe(false);

    const badSnap = verifyEvidenceBundle(
      { ...bundle, evidence_snapshots: { rcpt_b1: { reason: "tampered" }, evt_b2: snap2 } },
      { expectedOraclePublicKey: signer.publicKey },
    );
    expect(badSnap.valid).toBe(false);
    expect(badSnap.snapshots_valid).toBe(false);

    const offchainOnly = verifyEvidenceBundle(
      { ...bundle, apc2: null },
      { expectedOraclePublicKey: signer.publicKey },
    );
    expect(offchainOnly.valid).toBe(true);
    expect(offchainOnly.apc2_valid).toBeNull();
  });
});

describe("cross-context rejection & compensating guardrails in ProofVerifier", () => {
  it("ALWAYS rejects status receipts and reused status-receipt signatures in ProofVerifier.verifyOffchain()", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(17));
    const receipt = await buildReceipt(signer);
    const verifier = new ProofVerifier();

    // Direct status receipt
    const r1 = verifier.verifyOffchain(receipt, { expectedOraclePublicKey: signer.publicKey });
    expect(r1.valid).toBe(false);

    // Status receipt with spoofed apc:"2"
    const r2 = verifier.verifyOffchain(
      { ...receipt, apc: "2" },
      { expectedOraclePublicKey: signer.publicKey },
    );
    expect(r2.valid).toBe(false);

    // Forged APC-2 credential reusing the status receipt's signature_b64
    const forgedApc2 = {
      apc: "2",
      scheme_id: receipt.scheme_id,
      oracle_key_id: bytesToBase64(signer.keyId),
      provider: "x402",
      payment_id: "tx_001",
      canonical_id: receipt.canonical_id,
      action: "api_call",
      currency: "USD",
      amount_minor: 2500,
      timestamp: Number(receipt.observed_at),
      expires_at: Number(receipt.observed_at) + 300,
      metadata_hash: bytesToBase64(new Uint8Array(32)),
      chain: "algorand",
      network: "testnet",
      genesis_hash: bytesToBase64(GENESIS_HASH),
      app_id: APP_ID,
      signature: receipt.signature_b64,
      signer_bitmask: "0",
    };
    const r3 = verifier.verifyOffchain(forgedApc2, {
      expectedOraclePublicKey: signer.publicKey,
      ignoreExpiry: true,
    });
    expect(r3.valid).toBe(false);
  });

  it("rejects compensating actions by default in verifyOffchain (APC-2 & APC-1) and accepts only with allowCompensating: true", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(18));
    const verifier = new ProofVerifier();

    for (const action of ["refund", "reversal", "chargeback:4855", "remedy:credit"]) {
      const cred = await signPaymentCredential(
        signer,
        validatePaymentEvent({
          provider: "razorpay",
          payment_id: `pay_${action.replace(/[^a-z0-9]/g, "_")}`,
          amount_minor: 500,
          currency: "INR",
          action,
        }),
        { genesisHash: GENESIS_HASH, appId: APP_ID, network: "testnet" },
      );

      const denied = verifier.verifyOffchain(cred, { expectedOraclePublicKey: signer.publicKey });
      expect(denied.valid).toBe(false);
      expect(denied.reason).toMatch(/compensating/i);

      const allowed = verifier.verifyOffchain(cred, {
        expectedOraclePublicKey: signer.publicKey,
        allowCompensating: true,
      });
      expect(allowed.valid).toBe(true);
    }

    // Legacy APC-1 compensating check
    const legacyAccount = algosdk.generateAccount();
    const ts = Math.floor(Date.now() / 1000);
    const msg = buildLegacyApc1Message("razorpay:pay_ref_1", "refund", "INR", 100, ts, 123);
    const sig = algosdk.signBytes(msg, legacyAccount.sk);
    const legacyCred = {
      apc: "1",
      payment_id: "pay_ref_1",
      canonical_id: "razorpay:pay_ref_1",
      amount: 100,
      currency: "INR",
      action: "refund",
      timestamp: ts,
      oracle_address: legacyAccount.addr.toString(),
      signature: bytesToBase64(sig),
      chain: "algorand",
      network: "testnet",
      app_id: 123,
      provider: "razorpay",
    };
    expect(verifier.verifyOffchain(legacyCred).valid).toBe(false);
    expect(verifier.verifyOffchain(legacyCred, { allowCompensating: true }).valid).toBe(true);
  });

  it("rejects compensating actions by default in verifyOnChain and accepts only with allowCompensating: true", async () => {
    const keyId = new Uint8Array(32).fill(9);
    const now = Math.floor(Date.now() / 1000);
    const log = encodePaymentVerifiedV2Log({
      canonicalId: "razorpay:pay_remedy_1",
      action: "remedy:credit_note",
      currency: "INR",
      amountMinor: 1000n,
      timestamp: BigInt(now),
      expiresAt: BigInt(now + 300),
      schemeId: SCHEME_ID.FALCON1024,
      oracleKeyId: keyId,
      metadataHash: new Uint8Array(32),
      signerBitmask: 0n,
    });
    const indexer = {
      lookupTransactionByID: vi.fn(() => ({
        do: async () => ({
          transaction: {
            txType: "appl",
            genesisHash: GENESIS_HASH,
            confirmedRound: 100n,
            roundTime: now + 5,
            applicationTransaction: { applicationId: BigInt(APP_ID) },
            logs: [log],
          },
        }),
      })),
    } as unknown as algosdk.Indexer;

    const verifier = new ProofVerifier({ indexer });
    const denied = await verifier.verifyOnChain("TX_REMEDY", {
      expectedAppId: APP_ID,
      expectedGenesisHash: GENESIS_HASH,
    });
    expect(denied.valid).toBe(false);
    expect(denied.reason).toMatch(/compensating/i);

    const allowed = await verifier.verifyOnChain("TX_REMEDY", {
      expectedAppId: APP_ID,
      expectedGenesisHash: GENESIS_HASH,
      allowCompensating: true,
    });
    expect(allowed.valid).toBe(true);
  });
});

describe("off-chain-only AlgoPayClient", () => {
  it("constructs with anchoringEnabled: false and appId: null with zero feePayer/algod/indexer", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(19));
    const client = new AlgoPayClient({
      signer,
      anchoringEnabled: false,
      appId: null,
    });

    expect(client.isAnchoringEnabled).toBe(false);
    const receipt = await client.signStatusReceipt({
      receipt_id: "rcpt_offchain_1",
      case_id: "case_offchain_1",
      canonical_id: "x402:tx_offchain_1",
      sequence: 1,
      event_type: "PAYMENT_UNKNOWN",
      payment_state: "UNKNOWN",
      fulfillment_state: "NOT_STARTED",
      attestation_state: "SKIPPED_OFFCHAIN_ONLY",
      observed_at: 1766758000,
      source: "backend",
      source_event_id: "evt_offchain_1",
      payment_terms_fingerprint: makeTermsFingerprint(),
      merchant_metadata_hash: makeMerchantHash(),
      source_evidence_hash: canonicalJsonHash({ ok: false }),
      previous_receipt_hash: ZERO_HASH_HEX,
    });
    expect(
      verifyStatusReceipt(receipt, { expectedOraclePublicKey: signer.publicKey }).valid,
    ).toBe(true);

    await expect(client.getStats()).rejects.toThrow(ConfigError);
    await expect(client.getPolicy("USD", "unlock")).rejects.toThrow(ConfigError);
    await expect(
      client.verifyAndCommit({
        provider: "stripe",
        payment_id: "pi_1",
        amount_minor: 100,
        currency: "USD",
        action: "unlock",
      }),
    ).rejects.toThrow(ConfigError);
  });
});

describe("x402 settlement_pending, fingerprint & evidence snapshot helpers", () => {
  it("detects settlement_pending shapes without allowing duplicate payment initiation", () => {
    expect(
      isSettlementPendingResponse({
        success: false,
        status: "settlement_pending",
        error: "settlement_pending",
        transaction: "0xabc",
      }),
    ).toBe(true);
    expect(
      isSettlementPendingResponse({
        settlementPending: true,
        network: "eip155:8453",
      }),
    ).toBe(true);
    expect(
      isSettlementPendingResponse({
        settlement: { status: "pending" },
      }),
    ).toBe(true);
    expect(
      isSettlementPendingResponse({
        success: true,
        status: "settled",
        transaction: "0xabc",
      }),
    ).toBe(false);

    const pending = parseX402SettlementResult({
      success: false,
      status: "settlement_pending",
      transaction: "TX_PEND",
      network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe",
    });
    expect(pending.kind).toBe("SETTLEMENT_PENDING");
    expect(pending.paymentState).toBe("SETTLEMENT_PENDING");
    expect(pending.duplicatePaymentAllowed).toBe(false);
    expect(pending.shouldInitiateNewPayment).toBe(false);
    expect(pending.txHash).toBe("TX_PEND");

    const settled = parseX402SettlementResult({
      success: true,
      transaction: "TX_OK",
      network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe",
    });
    expect(settled.kind).toBe("SETTLED");
    expect(settled.paymentState).toBe("SETTLED");

    const unknown = parseX402SettlementResult("not-an-object");
    expect(unknown.kind).toBe("UNKNOWN");
    expect(unknown.duplicatePaymentAllowed).toBe(false);
  });

  it("delegates payment terms fingerprinting and produces deterministic evidence snapshots", () => {
    const terms = {
      method: "POST",
      path: "/premium",
      amount_minor: 1000,
      currency: "USD",
      payTo: "ADDR1",
    };
    expect(buildX402PaymentTermsFingerprint(terms)).toBe(computePaymentTermsFingerprint(terms));

    const snapA = buildX402EvidenceSnapshot(
      { "X-Payment-Response": "eyJ0ZXN0IjoxfQ==", "Idempotency-Key": "idem_1" },
      Buffer.from(JSON.stringify({ b: 2, a: 1 })),
    );
    const snapB = buildX402EvidenceSnapshot(
      { "idempotency-key": "idem_1", "x-payment-response": "eyJ0ZXN0IjoxfQ==" },
      { a: 1, b: 2 },
    );
    expect(snapA.sha256_hex).toBe(snapB.sha256_hex);
    expect(snapA.sha256_hex).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("CLI algopay verify-bundle", () => {
  it("exits 0 for a valid bundle JSON and exits 1 for a tampered bundle JSON", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(20));
    const snap = { status: "settlement_pending" };
    const receipt = await buildReceipt(signer, {
      receipt_id: "rcpt_cli_1",
      source_event_id: "evt_cli_1",
      event_type: "SETTLEMENT_PENDING",
      payment_state: "SETTLEMENT_PENDING",
      source_evidence_hash: canonicalJsonHash(snap),
    });
    const bundle: EvidenceBundle = {
      bundle_version: 1,
      case_id: "case_001",
      canonical_id: "x402:tx_001",
      payment_terms_fingerprint: receipt.payment_terms_fingerprint,
      projection: {
        payment_state: "SETTLEMENT_PENDING",
        fulfillment_state: "NOT_STARTED",
        attestation_state: "SKIPPED_OFFCHAIN_ONLY",
      },
      status_receipts: [receipt],
      evidence_snapshots: { rcpt_cli_1: snap },
      oracle_public_key_b64: bytesToBase64(signer.publicKey),
    };

    const cliPath = resolve(__dirname, "../bin/algopay.js");
    const validFile = makeTempFile("valid.json", JSON.stringify(bundle));
    const pubB64 = bytesToBase64(signer.publicKey);

    // Fail closed without --expected-pubkey
    const unpinned = spawnSync(process.execPath, [cliPath, "verify-bundle", validFile], {
      encoding: "utf8",
    });
    expect(unpinned.status).toBe(1);
    expect(unpinned.stdout + unpinned.stderr).toMatch(/expectedOraclePublicKey is required/i);

    // Pass with pinned --expected-pubkey
    const ok = spawnSync(
      process.execPath,
      [cliPath, "verify-bundle", validFile, "--expected-pubkey", pubB64],
      { encoding: "utf8" },
    );
    expect(ok.status).toBe(0);
    expect(ok.stdout).toMatch(/VALID/i);

    // Explicit debug opt-in allowed with loud warning
    const selfKey = spawnSync(
      process.execPath,
      [cliPath, "verify-bundle", validFile, "--allow-untrusted-self-key"],
      { encoding: "utf8" },
    );
    expect(selfKey.status).toBe(0);
    expect(selfKey.stdout).toMatch(/UNTRUSTED SELF-KEY/i);

    // Direct API fails closed without expectedOraclePublicKey
    expect(verifyEvidenceBundle(bundle).valid).toBe(false);
    expect(
      verifyEvidenceBundle(bundle, { allowUntrustedSelfKey: true }).valid,
    ).toBe(true);

    const badFile = makeTempFile(
      "bad.json",
      JSON.stringify({
        ...bundle,
        projection: { ...bundle.projection, payment_state: "SETTLED" },
      }),
    );
    const bad = spawnSync(
      process.execPath,
      [cliPath, "verify-bundle", badFile, "--expected-pubkey", pubB64],
      { encoding: "utf8" },
    );
    expect(bad.status).toBe(1);
    expect(bad.stdout + bad.stderr).toMatch(/INVALID|FAIL/i);
  }, 15_000);
});
