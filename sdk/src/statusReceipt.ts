/**
 * AlgoPay Settlement Status Receipt v1 & EvidenceBundle.
 *
 * Strictly domain-separated from APC-2 payment credentials (`AlgoPay:APC2:`):
 * - Domain prefix: `AlgoPay:StatusReceipt:v1:`
 * - Never embeds an `APC2Credential` inside a status receipt (no `apc` field).
 * - Rejects BLS quorum scheme (`scheme_id === 3`) for status receipts; allows 1 (Ed25519),
 *   2 (Falcon-1024), and 4 (Hybrid Ed25519 + Falcon-1024).
 * - Zero Node built-ins (`node:*`) and zero `algosdk` dependency (browser & edge safe).
 */

import { sha256 } from "@noble/hashes/sha2.js";
import {
  SCHEME_ID,
  buildApc2Digest,
  computeKeyId,
  isAPC2Expired,
  validateAPC2Structure,
  type APC2Credential,
} from "./apc2.js";
import {
  base64ToBytes,
  bytesEqual,
  bytesToBase64,
  bytesToHex,
  concatBytes,
  hexToBytes,
  uint16BE,
  uint64BE,
  utf8Encode,
} from "./bytes.js";
import { ConfigError } from "./errors.js";
import {
  defaultFalconBackend,
  verifySignatureForScheme,
  type FalconBackend,
  type OracleSigner,
} from "./signers/types.js";

export const STATUS_RECEIPT_DOMAIN = "AlgoPay:StatusReceipt:v1:" as const;
export const STATUS_RECEIPT_DOMAIN_BYTES = utf8Encode(STATUS_RECEIPT_DOMAIN);
export const STATUS_RECEIPT_V2_DOMAIN = "AlgoPay:StatusReceipt:v2:" as const;
export const STATUS_RECEIPT_V2_DOMAIN_BYTES = utf8Encode(STATUS_RECEIPT_V2_DOMAIN);
export const STATUS_RECEIPT_VERSION = 1 as const;
export const STATUS_RECEIPT_VERSION_V2 = 2 as const;
export type StatusReceiptVersion = 1 | 2;
export const ZERO_HASH_HEX = "0".repeat(64);
export const DEFAULT_CLOCK_SKEW_SECS = 30;

export const COMPENSATING_ACTIONS = ["refund", "reversal", "chargeback", "remedy"] as const;
export type CompensatingAction = (typeof COMPENSATING_ACTIONS)[number];

export const PAYMENT_STATES = [
  "PREPARED",
  "SUBMITTED",
  "SETTLEMENT_PENDING",
  "UNKNOWN",
  "RECONCILING",
  "SETTLED",
  "FAILED",
  "MANUAL_REVIEW",
  "REFUND_PENDING",
  "PARTIALLY_REFUNDED",
  "REFUNDED",
  "DISPUTED",
  "REVERSED",
] as const;
export type PaymentState = (typeof PAYMENT_STATES)[number];

export const FULFILLMENT_STATES = [
  "NOT_STARTED",
  "IN_PROGRESS",
  "DELIVERY_UNCONFIRMED",
  "DELIVERED",
  "FAILED",
  "REMEDY_REQUIRED",
  "REMEDIED",
] as const;
export type FulfillmentState = (typeof FULFILLMENT_STATES)[number];

export const ATTESTATION_STATES = [
  "SKIPPED_OFFCHAIN_ONLY",
  "NOT_REQUESTED",
  "QUEUED",
  "SUBMITTED",
  "CONFIRMED",
  "FAILED",
] as const;
export type AttestationState = (typeof ATTESTATION_STATES)[number];

const PAYMENT_STATE_SET: ReadonlySet<string> = new Set(PAYMENT_STATES);
const FULFILLMENT_STATE_SET: ReadonlySet<string> = new Set(FULFILLMENT_STATES);
const ATTESTATION_STATE_SET: ReadonlySet<string> = new Set(ATTESTATION_STATES);

/** Allowed cryptographic schemes for status receipts (BLS `3` is explicitly rejected). */
export type StatusReceiptSchemeId =
  | typeof SCHEME_ID.ED25519
  | typeof SCHEME_ID.FALCON1024
  | typeof SCHEME_ID.HYBRID;

export const STATUS_RECEIPT_ALLOWED_SCHEMES: ReadonlySet<number> = new Set([
  SCHEME_ID.ED25519,
  SCHEME_ID.FALCON1024,
  SCHEME_ID.HYBRID,
]);

/**
 * Returns true if the trimmed lowercase action equals a compensating action
 * (`refund`, `reversal`, `chargeback`, `remedy`) or begins with `<action>:`.
 */
export function isCompensatingAction(action: string): boolean {
  if (typeof action !== "string") return false;
  const normalized = action.trim().toLowerCase();
  if (normalized.length === 0) return false;
  return COMPENSATING_ACTIONS.some(
    (kind) => normalized === kind || normalized.startsWith(`${kind}:`),
  );
}

/**
 * Signed append-only settlement lifecycle receipt.
 *
 * All 32-byte hashes and `oracle_key_id` are serialized as canonical lowercase
 * 64-character hex strings in JSON. Verification accepts either 64-character hex
 * or base64 (decoding to 32 bytes) for `oracle_key_id`.
 *
 * Never contains an `apc` field or embedded `APC2Credential`.
 */
export interface SettlementStatusReceipt {
  receipt_version: 1 | 2;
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
  /** Scoped v2 fields (present & cryptographically bound when `receipt_version === 2`). */
  application_id?: string;
  beneficiary?: string;
  auth_context_hash?: string;
  provenance_hash?: string;
  scheme_id: StatusReceiptSchemeId;
  oracle_key_id: string;
  signature_b64: string;
}

export interface StatusReceiptDigestFields {
  receipt_version: number;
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
  /** 32-byte hash as 64-char hex, base64, or Uint8Array. Canonical JSON form: lowercase hex. */
  payment_terms_fingerprint: string | Uint8Array;
  merchant_metadata_hash: string | Uint8Array;
  source_evidence_hash: string | Uint8Array;
  previous_receipt_hash: string | Uint8Array;
  /** Scoped v2 fields (required when `receipt_version === 2`). */
  application_id?: string;
  beneficiary?: string;
  auth_context_hash?: string | Uint8Array;
  provenance_hash?: string | Uint8Array;
  scheme_id: StatusReceiptSchemeId;
  /** 32-byte key ID as 64-char hex, base64, or Uint8Array. Canonical JSON form: lowercase hex. */
  oracle_key_id: string | Uint8Array;
}

export type SignStatusReceiptInput = Omit<
  SettlementStatusReceipt,
  "receipt_version" | "scheme_id" | "oracle_key_id" | "signature_b64"
> & {
  /** Pass `2` to sign a scoped v2 receipt (`AlgoPay:StatusReceipt:v2:`); defaults to `1` for backwards compatibility (auto-upgrades to `2` if `auth_context_hash` is provided). */
  receipt_version?: 1 | 2;
};

export interface EvidenceBundleProjection {
  payment_state: PaymentState;
  fulfillment_state: FulfillmentState;
  attestation_state: AttestationState;
}

export interface EvidenceBundle {
  bundle_version: 1;
  case_id: string;
  canonical_id: string;
  idempotency_key?: string;
  payment_terms_fingerprint: string;
  /** Optional scoped authorization binding (present for v2 receipt chains). */
  application_id?: string | null;
  target_app_id?: number | null;
  beneficiary?: string | null;
  auth_context_hash?: string | null;
  provenance_hash?: string | null;
  projection: EvidenceBundleProjection;
  status_receipts: SettlementStatusReceipt[];
  evidence_snapshots?: Record<string, unknown>;
  apc2?: APC2Credential | null;
  tx_id?: string | null;
  explorer_url?: string | null;
  oracle_public_key_b64?: string | null;
  app_id?: number | null;
  network?: string | null;
}

export interface PaymentTermsInput {
  method: string;
  path: string;
  amount_minor: number | bigint | string;
  currency: string;
  payTo?: string;
  resource_request_hash?: string;
}

export interface VerifyStatusReceiptOptions {
  expectedOraclePublicKey: Uint8Array;
  expectedKeyId?: Uint8Array;
  evidence?: unknown;
  falconBackend?: FalconBackend;
}

export interface VerifyStatusReceiptResult {
  valid: boolean;
  reason?: string;
  digestHex?: string;
  receipt?: SettlementStatusReceipt;
}

export interface VerifyReceiptChainOptions extends Omit<VerifyStatusReceiptOptions, "evidence"> {
  clockSkewSecs?: number;
  expectedCaseId?: string;
  expectedCanonicalId?: string;
  expectedPaymentTermsFingerprint?: string;
  evidenceByReceiptId?: Record<string, unknown>;
}

export interface VerifyReceiptChainResult {
  valid: boolean;
  reason?: string;
  failedIndex?: number;
  receiptCount: number;
  headDigestHex?: string;
  headReceipt?: SettlementStatusReceipt;
}

export interface VerifyEvidenceBundleOptions {
  expectedOraclePublicKey?: Uint8Array;
  expectedKeyId?: Uint8Array;
  expectedAppId?: number;
  expectedGenesisHash?: Uint8Array;
  /**
   * Explicitly opt in to verifying against the bundle's self-declared `oracle_public_key_b64`.
   * STRICTLY for local debugging — never enable in production verification.
   */
  allowUntrustedSelfKey?: boolean;
  clockSkewSecs?: number;
  allowCompensating?: boolean;
  ignoreApc2Expiry?: boolean;
  nowSecs?: number;
  falconBackend?: FalconBackend;
}

export interface VerifyEvidenceBundleResult {
  valid: boolean;
  reason?: string;
  chain_valid: boolean;
  projection_valid: boolean;
  snapshots_valid: boolean;
  apc2_valid: boolean | null;
  head_digest_hex?: string;
  warnings?: string[];
}

const HEX32_RE = /^[0-9a-f]{64}$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseBytes32(value: string | Uint8Array, field: string, allowBase64: boolean): Uint8Array {
  if (value instanceof Uint8Array) {
    if (value.byteLength !== 32) {
      throw new ConfigError(`${field} must be 32 bytes (got ${value.byteLength})`);
    }
    return new Uint8Array(value);
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new ConfigError(`${field} must be a non-empty 32-byte hex string`);
  }
  if (HEX32_RE.test(value)) {
    return hexToBytes(value);
  }
  if (allowBase64) {
    let decoded: Uint8Array;
    try {
      decoded = base64ToBytes(value);
    } catch {
      throw new ConfigError(`${field} must be a 64-char hex string or base64-encoded 32 bytes`);
    }
    if (decoded.byteLength !== 32) {
      throw new ConfigError(`${field} must decode to 32 bytes (got ${decoded.byteLength})`);
    }
    return decoded;
  }
  throw new ConfigError(`${field} must be a 64-char hex string`);
}

function encodeLen16Utf8(value: string, field: string): Uint8Array {
  if (typeof value !== "string" || value.length === 0) {
    throw new ConfigError(`${field} must be a non-empty string`);
  }
  const encoded = utf8Encode(value);
  if (encoded.byteLength > 0xffff) {
    throw new ConfigError(`${field} exceeds uint16 length limit (${encoded.byteLength} bytes)`);
  }
  return concatBytes(uint16BE(encoded.byteLength), encoded);
}

function normalizeUint64(value: number | bigint, field: string, min: bigint): bigint {
  let big: bigint;
  if (typeof value === "bigint") {
    big = value;
  } else if (typeof value === "number" && Number.isSafeInteger(value)) {
    big = BigInt(value);
  } else {
    throw new ConfigError(`${field} must be a safe integer or bigint`);
  }
  if (big < min || big > 0xffffffffffffffffn) {
    throw new ConfigError(`${field} out of range (must be >= ${min.toString()})`);
  }
  return big;
}

function toJsonInteger(value: number | bigint, field: string, min: bigint): number | bigint {
  const big = normalizeUint64(value, field, min);
  return big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
}

function isStatusReceiptScheme(value: unknown): value is StatusReceiptSchemeId {
  return typeof value === "number" && STATUS_RECEIPT_ALLOWED_SCHEMES.has(value);
}

function canonicalizeForJson(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value.toString(10);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeForJson(item)));
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const out: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    const prop = record[key];
    if (prop !== undefined) {
      out[key] = canonicalizeForJson(prop);
    }
  }
  return out;
}

/**
 * Deterministic SHA-256 hex digest over sorted-key canonical JSON.
 */
export function canonicalJsonHash(value: unknown): string {
  const normalized = canonicalizeForJson(value);
  const json = JSON.stringify(normalized);
  return bytesToHex(sha256(utf8Encode(json)));
}

/**
 * Compute deterministic SHA-256 lowercase hex fingerprint binding request payment terms.
 */
export function computePaymentTermsFingerprint(terms: PaymentTermsInput): string {
  if (!terms || typeof terms !== "object") {
    throw new ConfigError("computePaymentTermsFingerprint: terms object is required");
  }
  if (typeof terms.method !== "string" || terms.method.trim().length === 0) {
    throw new ConfigError("computePaymentTermsFingerprint: method is required");
  }
  if (typeof terms.path !== "string" || terms.path.trim().length === 0) {
    throw new ConfigError("computePaymentTermsFingerprint: path is required");
  }
  if (typeof terms.currency !== "string" || terms.currency.trim().length === 0) {
    throw new ConfigError("computePaymentTermsFingerprint: currency is required");
  }

  const normalized: Record<string, string> = {
    method: terms.method.trim().toUpperCase(),
    path: terms.path.trim(),
    amount_minor: String(terms.amount_minor).trim(),
    currency: terms.currency.trim().toUpperCase(),
  };
  if (terms.payTo !== undefined) {
    normalized.payTo = terms.payTo.trim();
  }
  if (terms.resource_request_hash !== undefined) {
    normalized.resource_request_hash = terms.resource_request_hash.trim();
  }
  return canonicalJsonHash(normalized);
}

/**
 * Exact canonical binary SHA-256 digest for `SettlementStatusReceipt`:
 *
 *   "AlgoPay:StatusReceipt:v1:"
 *   || uint16BE(receipt_version)
 *   || len16+utf8(receipt_id)
 *   || len16+utf8(case_id)
 *   || len16+utf8(canonical_id)
 *   || uint64BE(sequence)
 *   || len16+utf8(event_type)
 *   || len16+utf8(payment_state)
 *   || len16+utf8(fulfillment_state)
 *   || len16+utf8(attestation_state)
 *   || uint64BE(observed_at)
 *   || len16+utf8(source)
 *   || len16+utf8(source_event_id)
 *   || bytes32(payment_terms_fingerprint)
 *   || bytes32(merchant_metadata_hash)
 *   || bytes32(source_evidence_hash)
 *   || bytes32(previous_receipt_hash)
 *   || uint8(scheme_id)
 *   || bytes32(oracle_key_id)
 *
 * Rejects BLS quorum (`scheme_id === 3`) and any scheme not in `{1, 2, 4}`.
 */
export function buildStatusReceiptDigest(fields: StatusReceiptDigestFields): Uint8Array {
  if (
    fields.receipt_version !== STATUS_RECEIPT_VERSION &&
    fields.receipt_version !== STATUS_RECEIPT_VERSION_V2
  ) {
    throw new ConfigError(
      `Unsupported status receipt_version: ${String(fields.receipt_version)} (expected 1 or 2)`,
    );
  }
  const isV2 = fields.receipt_version === STATUS_RECEIPT_VERSION_V2;
  if (!PAYMENT_STATE_SET.has(fields.payment_state)) {
    throw new ConfigError(`Invalid payment_state: "${String(fields.payment_state)}"`);
  }
  if (!FULFILLMENT_STATE_SET.has(fields.fulfillment_state)) {
    throw new ConfigError(`Invalid fulfillment_state: "${String(fields.fulfillment_state)}"`);
  }
  if (!ATTESTATION_STATE_SET.has(fields.attestation_state)) {
    throw new ConfigError(`Invalid attestation_state: "${String(fields.attestation_state)}"`);
  }
  if (!isStatusReceiptScheme(fields.scheme_id)) {
    throw new ConfigError(
      `scheme_id ${String(fields.scheme_id)} is not allowed for status receipts (allowed: 1, 2, 4; BLS 3 rejected)`,
    );
  }

  const sequence = normalizeUint64(fields.sequence, "sequence", 1n);
  const observedAt = normalizeUint64(fields.observed_at, "observed_at", 0n);

  const termsFp = parseBytes32(fields.payment_terms_fingerprint, "payment_terms_fingerprint", true);
  const merchantHash = parseBytes32(fields.merchant_metadata_hash, "merchant_metadata_hash", false);
  const evidenceHash = parseBytes32(fields.source_evidence_hash, "source_evidence_hash", false);
  const prevHash = parseBytes32(fields.previous_receipt_hash, "previous_receipt_hash", false);
  const keyId = parseBytes32(fields.oracle_key_id, "oracle_key_id", true);

  const parts: Uint8Array[] = [
    isV2 ? STATUS_RECEIPT_V2_DOMAIN_BYTES : STATUS_RECEIPT_DOMAIN_BYTES,
    uint16BE(fields.receipt_version),
    encodeLen16Utf8(fields.receipt_id, "receipt_id"),
    encodeLen16Utf8(fields.case_id, "case_id"),
    encodeLen16Utf8(fields.canonical_id, "canonical_id"),
    uint64BE(sequence),
    encodeLen16Utf8(fields.event_type, "event_type"),
    encodeLen16Utf8(fields.payment_state, "payment_state"),
    encodeLen16Utf8(fields.fulfillment_state, "fulfillment_state"),
    encodeLen16Utf8(fields.attestation_state, "attestation_state"),
    uint64BE(observedAt),
    encodeLen16Utf8(fields.source, "source"),
    encodeLen16Utf8(fields.source_event_id, "source_event_id"),
    termsFp,
    merchantHash,
    evidenceHash,
    prevHash,
  ];
  if (isV2) {
    const authContextHash = parseBytes32(
      fields.auth_context_hash ?? ZERO_HASH_HEX,
      "auth_context_hash",
      true,
    );
    const provenanceHash = parseBytes32(
      fields.provenance_hash ?? ZERO_HASH_HEX,
      "provenance_hash",
      true,
    );
    const encodeOptionalUtf8 = (val: string | undefined): Uint8Array => {
      if (!val) return new Uint8Array([0, 0]);
      const encoded = utf8Encode(val);
      if (encoded.byteLength > 0xffff) {
        throw new ConfigError("v2 optional field exceeds 65535 UTF-8 bytes");
      }
      return concatBytes(uint16BE(encoded.byteLength), encoded);
    };
    parts.push(
      encodeOptionalUtf8(fields.application_id),
      encodeOptionalUtf8(fields.beneficiary),
      authContextHash,
      provenanceHash,
    );
  }
  parts.push(new Uint8Array([fields.scheme_id]), keyId);

  return sha256(concatBytes(...parts));
}

/**
 * Sign a `SettlementStatusReceipt` using an `OracleSigner` (Ed25519, Falcon-1024, or Hybrid).
 * Rejects BLS quorum signers (`schemeId === 3`).
 */
export async function signStatusReceipt(
  signer: OracleSigner,
  input: SignStatusReceiptInput,
): Promise<SettlementStatusReceipt> {
  if (!signer) {
    throw new ConfigError("signStatusReceipt: signer is required");
  }
  if (!isStatusReceiptScheme(signer.schemeId)) {
    throw new ConfigError(
      `signStatusReceipt: scheme_id ${String(signer.schemeId)} is not allowed (allowed: 1, 2, 4; BLS 3 rejected)`,
    );
  }
  const seqBig = normalizeUint64(input.sequence, "sequence", 1n);
  const prevBytes = parseBytes32(input.previous_receipt_hash, "previous_receipt_hash", false);
  const zeroBytes = new Uint8Array(32);
  if (seqBig === 1n && !bytesEqual(prevBytes, zeroBytes)) {
    throw new ConfigError(
      "signStatusReceipt: previous_receipt_hash must be 32 zero bytes when sequence === 1",
    );
  }

  const termsHex = bytesToHex(
    parseBytes32(input.payment_terms_fingerprint, "payment_terms_fingerprint", true),
  );
  const merchantHex = bytesToHex(
    parseBytes32(input.merchant_metadata_hash, "merchant_metadata_hash", false),
  );
  const evidenceHex = bytesToHex(
    parseBytes32(input.source_evidence_hash, "source_evidence_hash", false),
  );
  const prevHex = bytesToHex(prevBytes);
  const keyIdBytes = parseBytes32(signer.keyId, "oracle_key_id", false);
  const keyIdHex = bytesToHex(keyIdBytes);
  const hasScopedFields =
    input.application_id !== undefined ||
    input.beneficiary !== undefined ||
    input.auth_context_hash !== undefined ||
    input.provenance_hash !== undefined;
  const version: 1 | 2 =
    input.receipt_version === 2 || (input.receipt_version === undefined && hasScopedFields)
      ? STATUS_RECEIPT_VERSION_V2
      : STATUS_RECEIPT_VERSION;

  const unsigned: Omit<SettlementStatusReceipt, "signature_b64"> = {
    receipt_version: version,
    receipt_id: input.receipt_id,
    case_id: input.case_id,
    canonical_id: input.canonical_id,
    sequence: toJsonInteger(input.sequence, "sequence", 1n),
    event_type: input.event_type,
    payment_state: input.payment_state,
    fulfillment_state: input.fulfillment_state,
    attestation_state: input.attestation_state,
    observed_at: toJsonInteger(input.observed_at, "observed_at", 0n),
    source: input.source,
    source_event_id: input.source_event_id,
    payment_terms_fingerprint: termsHex,
    merchant_metadata_hash: merchantHex,
    source_evidence_hash: evidenceHex,
    previous_receipt_hash: prevHex,
    ...(version === 2
      ? {
          application_id: input.application_id ?? "",
          beneficiary: input.beneficiary ?? "",
          auth_context_hash: bytesToHex(
            parseBytes32(input.auth_context_hash ?? ZERO_HASH_HEX, "auth_context_hash", true),
          ),
          provenance_hash: bytesToHex(
            parseBytes32(input.provenance_hash ?? ZERO_HASH_HEX, "provenance_hash", true),
          ),
        }
      : {}),
    scheme_id: signer.schemeId,
    oracle_key_id: keyIdHex,
  };

  const digest = buildStatusReceiptDigest(unsigned);
  const signature = await signer.signDigest(digest);

  return {
    ...unsigned,
    signature_b64: bytesToBase64(signature),
  };
}

/**
 * Verify a single `SettlementStatusReceipt` signature, key ID binding, domain constraints,
 * and optional `evidence` snapshot hash.
 */
export function verifyStatusReceipt(
  receipt: unknown,
  opts: VerifyStatusReceiptOptions,
): VerifyStatusReceiptResult {
  if (!isPlainObject(receipt)) {
    return { valid: false, reason: "status receipt must be an object" };
  }
  if (Object.prototype.hasOwnProperty.call(receipt, "apc") && receipt.apc !== undefined) {
    return {
      valid: false,
      reason: "status receipt must not contain APC-2 field 'apc'",
    };
  }
  if (
    receipt.receipt_version !== STATUS_RECEIPT_VERSION &&
    receipt.receipt_version !== STATUS_RECEIPT_VERSION_V2
  ) {
    return {
      valid: false,
      reason: `unsupported status receipt_version: ${String(receipt.receipt_version)} (expected 1 or 2)`,
    };
  }
  if (!isStatusReceiptScheme(receipt.scheme_id)) {
    return {
      valid: false,
      reason: `scheme_id ${String(receipt.scheme_id)} is not allowed for status receipts (allowed: 1, 2, 4)`,
    };
  }
  if (typeof receipt.signature_b64 !== "string" || receipt.signature_b64.length === 0) {
    return { valid: false, reason: "signature_b64 must be a non-empty base64 string" };
  }
  if (!opts?.expectedOraclePublicKey || !(opts.expectedOraclePublicKey instanceof Uint8Array)) {
    return { valid: false, reason: "expectedOraclePublicKey is required" };
  }

  let digest: Uint8Array;
  let seqBig: bigint;
  let keyIdBytes: Uint8Array;
  let prevHashBytes: Uint8Array;
  let evidenceHashHex: string;
  let signatureBytes: Uint8Array;
  try {
    seqBig = normalizeUint64(receipt.sequence as number | bigint, "sequence", 1n);
    keyIdBytes = parseBytes32(receipt.oracle_key_id as string, "oracle_key_id", true);
    prevHashBytes = parseBytes32(
      receipt.previous_receipt_hash as string,
      "previous_receipt_hash",
      false,
    );
    evidenceHashHex = bytesToHex(
      parseBytes32(receipt.source_evidence_hash as string, "source_evidence_hash", false),
    );
    signatureBytes = base64ToBytes(receipt.signature_b64);
    digest = buildStatusReceiptDigest(receipt as unknown as StatusReceiptDigestFields);
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  if (seqBig === 1n && !bytesEqual(prevHashBytes, new Uint8Array(32))) {
    return {
      valid: false,
      reason: "previous_receipt_hash must be 32 zero bytes when sequence === 1",
    };
  }

  const derivedKeyId = computeKeyId(receipt.scheme_id, opts.expectedOraclePublicKey);
  if (opts.expectedKeyId && !bytesEqual(derivedKeyId, opts.expectedKeyId)) {
    return {
      valid: false,
      reason: "expectedKeyId does not match key ID derived from expectedOraclePublicKey",
    };
  }
  if (!bytesEqual(keyIdBytes, derivedKeyId)) {
    return {
      valid: false,
      reason: `oracle_key_id mismatch: expected ${bytesToHex(derivedKeyId)}`,
    };
  }

  if (opts.evidence !== undefined) {
    const actualEvidenceHash = canonicalJsonHash(opts.evidence);
    if (actualEvidenceHash !== evidenceHashHex) {
      return {
        valid: false,
        reason: `source_evidence_hash mismatch: expected ${evidenceHashHex}, got ${actualEvidenceHash}`,
      };
    }
  }

  const sigOk = verifySignatureForScheme(
    receipt.scheme_id,
    digest,
    opts.expectedOraclePublicKey,
    signatureBytes,
    opts.falconBackend ?? defaultFalconBackend,
  );
  if (!sigOk) {
    return {
      valid: false,
      reason: `status receipt signature verification failed for scheme ${receipt.scheme_id}`,
    };
  }

  return {
    valid: true,
    digestHex: bytesToHex(digest),
    receipt: receipt as unknown as SettlementStatusReceipt,
  };
}

/**
 * Verify a contiguous append-only chain of `SettlementStatusReceipt` records:
 * - Non-empty array
 * - Contiguous `sequence` `1..N`
 * - Identical `case_id`, `canonical_id`, and `payment_terms_fingerprint`
 * - Monotonic `observed_at` within `clockSkewSecs` (default 30s)
 * - `previous_receipt_hash` is all zeros for seq 1, and equals previous receipt digest for seq > 1
 * - Every receipt passes `verifyStatusReceipt()`
 */
export function verifyReceiptChain(
  receipts: unknown,
  opts: VerifyReceiptChainOptions,
): VerifyReceiptChainResult {
  if (!Array.isArray(receipts) || receipts.length === 0) {
    return { valid: false, reason: "status_receipts must be a non-empty array", receiptCount: 0 };
  }

  const clockSkew = BigInt(opts.clockSkewSecs ?? DEFAULT_CLOCK_SKEW_SECS);
  if (clockSkew < 0n) {
    return { valid: false, reason: "clockSkewSecs must be non-negative", receiptCount: 0 };
  }

  let caseId = opts.expectedCaseId;
  let canonicalId = opts.expectedCanonicalId;
  let termsFpHex: string | undefined;
  if (opts.expectedPaymentTermsFingerprint !== undefined) {
    try {
      termsFpHex = bytesToHex(
        parseBytes32(opts.expectedPaymentTermsFingerprint, "expectedPaymentTermsFingerprint", true),
      );
    } catch (err) {
      return {
        valid: false,
        reason: err instanceof Error ? err.message : String(err),
        receiptCount: 0,
      };
    }
  }

  let prevDigestHex = ZERO_HASH_HEX;
  let prevObservedAt: bigint | null = null;
  let lastReceipt: SettlementStatusReceipt | undefined;

  for (let i = 0; i < receipts.length; i++) {
    const raw = receipts[i];
    if (!isPlainObject(raw)) {
      return {
        valid: false,
        reason: `receipt at index ${i} must be an object`,
        failedIndex: i,
        receiptCount: i,
      };
    }

    let seqBig: bigint;
    let observedAtBig: bigint;
    let receiptTermsHex: string;
    let prevHashHex: string;
    try {
      seqBig = normalizeUint64(raw.sequence as number | bigint, "sequence", 1n);
      observedAtBig = normalizeUint64(raw.observed_at as number | bigint, "observed_at", 0n);
      receiptTermsHex = bytesToHex(
        parseBytes32(raw.payment_terms_fingerprint as string, "payment_terms_fingerprint", true),
      );
      prevHashHex = bytesToHex(
        parseBytes32(raw.previous_receipt_hash as string, "previous_receipt_hash", false),
      );
    } catch (err) {
      return {
        valid: false,
        reason: `receipt[${i}]: ${err instanceof Error ? err.message : String(err)}`,
        failedIndex: i,
        receiptCount: i,
      };
    }

    const expectedSeq = BigInt(i + 1);
    if (seqBig !== expectedSeq) {
      return {
        valid: false,
        reason: `receipt[${i}] sequence mismatch: expected ${expectedSeq.toString()}, got ${seqBig.toString()}`,
        failedIndex: i,
        receiptCount: i,
      };
    }

    if (caseId === undefined) {
      caseId = raw.case_id as string;
    } else if (raw.case_id !== caseId) {
      return {
        valid: false,
        reason: `receipt[${i}] case_id mismatch: expected "${caseId}", got "${String(raw.case_id)}"`,
        failedIndex: i,
        receiptCount: i,
      };
    }

    if (canonicalId === undefined) {
      canonicalId = raw.canonical_id as string;
    } else if (raw.canonical_id !== canonicalId) {
      return {
        valid: false,
        reason: `receipt[${i}] canonical_id mismatch: expected "${canonicalId}", got "${String(raw.canonical_id)}"`,
        failedIndex: i,
        receiptCount: i,
      };
    }

    if (termsFpHex === undefined) {
      termsFpHex = receiptTermsHex;
    } else if (receiptTermsHex !== termsFpHex) {
      return {
        valid: false,
        reason: `receipt[${i}] payment_terms_fingerprint mismatch`,
        failedIndex: i,
        receiptCount: i,
      };
    }

    if (prevHashHex !== prevDigestHex) {
      return {
        valid: false,
        reason: `receipt[${i}] previous_receipt_hash mismatch: expected ${prevDigestHex}, got ${prevHashHex}`,
        failedIndex: i,
        receiptCount: i,
      };
    }

    if (prevObservedAt !== null && observedAtBig + clockSkew < prevObservedAt) {
      return {
        valid: false,
        reason: `receipt[${i}] observed_at ${observedAtBig.toString()} regressed behind ${prevObservedAt.toString()} beyond ${clockSkew.toString()}s clock skew`,
        failedIndex: i,
        receiptCount: i,
      };
    }

    const evidence =
      opts.evidenceByReceiptId &&
      typeof raw.receipt_id === "string" &&
      Object.prototype.hasOwnProperty.call(opts.evidenceByReceiptId, raw.receipt_id)
        ? opts.evidenceByReceiptId[raw.receipt_id]
        : undefined;

    const single = verifyStatusReceipt(raw, {
      expectedOraclePublicKey: opts.expectedOraclePublicKey,
      expectedKeyId: opts.expectedKeyId,
      falconBackend: opts.falconBackend,
      evidence,
    });
    if (!single.valid) {
      return {
        valid: false,
        reason: `receipt[${i}]: ${single.reason}`,
        failedIndex: i,
        receiptCount: i,
      };
    }

    prevDigestHex = single.digestHex!;
    prevObservedAt = observedAtBig;
    lastReceipt = single.receipt!;
  }

  return {
    valid: true,
    receiptCount: receipts.length,
    headDigestHex: prevDigestHex,
    headReceipt: lastReceipt,
  };
}

function verifyEmbeddedApc2(
  cred: unknown,
  bundleCanonicalId: string,
  expectedOraclePublicKey: Uint8Array,
  opts: VerifyEvidenceBundleOptions,
): { valid: boolean; reason?: string } {
  const struct = validateAPC2Structure(cred);
  if (!struct.valid) {
    return { valid: false, reason: `invalid APC-2 structure: ${struct.errors.join("; ")}` };
  }
  const c = cred as APC2Credential;
  if (c.canonical_id !== bundleCanonicalId) {
    return {
      valid: false,
      reason: `APC-2 canonical_id "${c.canonical_id}" does not match bundle "${bundleCanonicalId}"`,
    };
  }
  if (!opts.allowCompensating && isCompensatingAction(c.action)) {
    return {
      valid: false,
      reason: "Compensating action rejected by default; pass allowCompensating: true",
    };
  }
  if (!opts.ignoreApc2Expiry && isAPC2Expired(c, opts.nowSecs)) {
    return { valid: false, reason: `APC-2 proof expired at ${c.expires_at}` };
  }

  let genesisHash: Uint8Array;
  let keyId: Uint8Array;
  let metadataHash: Uint8Array;
  let signature: Uint8Array;
  try {
    genesisHash = base64ToBytes(c.genesis_hash);
    keyId = base64ToBytes(c.oracle_key_id);
    metadataHash = base64ToBytes(c.metadata_hash);
    signature = base64ToBytes(c.signature);
  } catch {
    return { valid: false, reason: "invalid base64 encoding in APC-2 credential" };
  }

  if (opts.expectedAppId !== undefined && Number(c.app_id) !== opts.expectedAppId) {
    return {
      valid: false,
      reason: `APC-2 app_id mismatch: expected ${opts.expectedAppId}, got ${c.app_id}`,
    };
  }
  if (opts.expectedGenesisHash && !bytesEqual(genesisHash, opts.expectedGenesisHash)) {
    return {
      valid: false,
      reason: "APC-2 genesis_hash mismatch",
    };
  }

  const expectedKeyId =
    opts.expectedKeyId ??
    (c.scheme_id !== SCHEME_ID.BLS_QUORUM
      ? computeKeyId(c.scheme_id, expectedOraclePublicKey)
      : undefined);
  if (expectedKeyId && !bytesEqual(keyId, expectedKeyId)) {
    return { valid: false, reason: `APC-2 oracle_key_id mismatch` };
  }

  const digest = buildApc2Digest({
    genesisHash,
    appId: c.app_id,
    schemeId: c.scheme_id,
    canonicalId: c.canonical_id,
    action: c.action,
    currency: c.currency,
    amountMinor: c.amount_minor,
    timestamp: c.timestamp,
    expiresAt: c.expires_at,
    metadataHash,
  });

  const sigOk = verifySignatureForScheme(
    c.scheme_id,
    digest,
    expectedOraclePublicKey,
    signature,
    opts.falconBackend ?? defaultFalconBackend,
  );
  if (!sigOk) {
    return { valid: false, reason: `APC-2 signature verification failed for scheme ${c.scheme_id}` };
  }
  return { valid: true };
}

/**
 * Verify a complete `EvidenceBundle`:
 * 1. Receipt chain (`verifyReceiptChain`)
 * 2. Projection matches final receipt's 3 state axes
 * 3. `evidence_snapshots` hashes match receipts when keyed by `receipt_id` or `source_event_id`
 * 4. Optional `apc2` credential validated separately with domain separation & compensating guard
 */
export function verifyEvidenceBundle(
  bundle: unknown,
  opts: VerifyEvidenceBundleOptions = {},
): VerifyEvidenceBundleResult {
  const warnings: string[] = [];
  if (!isPlainObject(bundle)) {
    return {
      valid: false,
      reason: "evidence bundle must be an object",
      chain_valid: false,
      projection_valid: false,
      snapshots_valid: false,
      apc2_valid: null,
    };
  }
  if (bundle.bundle_version !== 1) {
    return {
      valid: false,
      reason: `unsupported bundle_version: ${String(bundle.bundle_version)} (expected 1)`,
      chain_valid: false,
      projection_valid: false,
      snapshots_valid: false,
      apc2_valid: null,
    };
  }
  if (typeof bundle.case_id !== "string" || bundle.case_id.length === 0) {
    return {
      valid: false,
      reason: "bundle.case_id must be a non-empty string",
      chain_valid: false,
      projection_valid: false,
      snapshots_valid: false,
      apc2_valid: null,
    };
  }
  if (typeof bundle.canonical_id !== "string" || bundle.canonical_id.length === 0) {
    return {
      valid: false,
      reason: "bundle.canonical_id must be a non-empty string",
      chain_valid: false,
      projection_valid: false,
      snapshots_valid: false,
      apc2_valid: null,
    };
  }
  if (typeof bundle.payment_terms_fingerprint !== "string") {
    return {
      valid: false,
      reason: "bundle.payment_terms_fingerprint is required",
      chain_valid: false,
      projection_valid: false,
      snapshots_valid: false,
      apc2_valid: null,
    };
  }

  let oraclePubkey = opts.expectedOraclePublicKey;
  if (!oraclePubkey) {
    if (
      opts.allowUntrustedSelfKey &&
      typeof bundle.oracle_public_key_b64 === "string" &&
      bundle.oracle_public_key_b64.length > 0
    ) {
      try {
        oraclePubkey = base64ToBytes(bundle.oracle_public_key_b64);
        warnings.push(
          "UNTRUSTED SELF-KEY: verified against bundle.oracle_public_key_b64 (allowUntrustedSelfKey=true). Do NOT use in production.",
        );
      } catch {
        return {
          valid: false,
          reason: "bundle.oracle_public_key_b64 is not valid base64",
          chain_valid: false,
          projection_valid: false,
          snapshots_valid: false,
          apc2_valid: null,
        };
      }
    } else {
      return {
        valid: false,
        reason:
          "expectedOraclePublicKey is required (fail-closed). Pass allowUntrustedSelfKey: true only for local debugging.",
        chain_valid: false,
        projection_valid: false,
        snapshots_valid: false,
        apc2_valid: null,
      };
    }
  }

  const chainRes = verifyReceiptChain(bundle.status_receipts, {
    expectedOraclePublicKey: oraclePubkey,
    expectedKeyId: opts.expectedKeyId,
    clockSkewSecs: opts.clockSkewSecs,
    expectedCaseId: bundle.case_id,
    expectedCanonicalId: bundle.canonical_id,
    expectedPaymentTermsFingerprint: bundle.payment_terms_fingerprint,
    falconBackend: opts.falconBackend,
  });
  if (!chainRes.valid || !chainRes.headReceipt) {
    return {
      valid: false,
      reason: chainRes.reason ?? "receipt chain verification failed",
      chain_valid: false,
      projection_valid: false,
      snapshots_valid: false,
      apc2_valid: null,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  const projection = bundle.projection;
  let projectionValid = false;
  let projectionReason: string | undefined;
  if (!isPlainObject(projection)) {
    projectionReason = "bundle.projection must be an object";
  } else if (
    projection.payment_state !== chainRes.headReceipt.payment_state ||
    projection.fulfillment_state !== chainRes.headReceipt.fulfillment_state ||
    projection.attestation_state !== chainRes.headReceipt.attestation_state
  ) {
    projectionReason = "bundle.projection does not match final status receipt states";
  } else {
    projectionValid = true;
  }

  let snapshotsValid = true;
  let snapshotReason: string | undefined;
  if (bundle.evidence_snapshots !== undefined) {
    if (!isPlainObject(bundle.evidence_snapshots)) {
      snapshotsValid = false;
      snapshotReason = "bundle.evidence_snapshots must be an object";
    } else {
      const snaps = bundle.evidence_snapshots;
      const receipts = bundle.status_receipts as SettlementStatusReceipt[];
      for (let i = 0; i < receipts.length; i++) {
        const r = receipts[i]!;
        let snapshotValue: unknown;
        let hasSnapshot = false;
        let keyLabel = "";
        if (Object.prototype.hasOwnProperty.call(snaps, r.receipt_id)) {
          snapshotValue = snaps[r.receipt_id];
          hasSnapshot = true;
          keyLabel = r.receipt_id;
        } else if (Object.prototype.hasOwnProperty.call(snaps, r.source_event_id)) {
          snapshotValue = snaps[r.source_event_id];
          hasSnapshot = true;
          keyLabel = r.source_event_id;
        }
        if (hasSnapshot) {
          const expectedHash = r.source_evidence_hash.toLowerCase();
          const actualHash = canonicalJsonHash(snapshotValue);
          if (actualHash !== expectedHash) {
            snapshotsValid = false;
            snapshotReason = `evidence_snapshots["${keyLabel}"] hash mismatch for receipt[${i}]`;
            break;
          }
        }
      }
    }
  }

  let apc2Valid: boolean | null = null;
  let apc2Reason: string | undefined;
  if (bundle.apc2 !== undefined && bundle.apc2 !== null) {
    const apc2Res = verifyEmbeddedApc2(bundle.apc2, bundle.canonical_id, oraclePubkey, opts);
    apc2Valid = apc2Res.valid;
    if (!apc2Res.valid) {
      apc2Reason = apc2Res.reason;
    }
  }

  const valid = projectionValid && snapshotsValid && (apc2Valid === null || apc2Valid);
  return {
    valid,
    reason: projectionReason ?? snapshotReason ?? apc2Reason,
    chain_valid: true,
    projection_valid: projectionValid,
    snapshots_valid: snapshotsValid,
    apc2_valid: apc2Valid,
    head_digest_hex: chainRes.headDigestHex,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}
