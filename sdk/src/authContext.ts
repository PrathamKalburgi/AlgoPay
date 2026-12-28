/**
 * Scoped Authorization Context v1 & Payment Provenance (Option A: fixed-layout binary preimage).
 *
 * Domain prefix: `AlgoPay:AuthContext:v1:`
 * Designed for cheap, deterministic reconstruction inside Algorand AVM (PuyaPy) without
 * JSON escaping or uint64-to-ASCII conversion:
 *
 *   "AlgoPay:AuthContext:v1:"
 *   || uint64BE(oracle_app_id)
 *   || genesis_hash[32]
 *   || uint64BE(target_app_id)             // 0 for off-chain-only apps
 *   || beneficiary[32]                     // raw Algorand pubkey bytes (0x00*32 if unbound)
 *   || uint16BE(len) || utf8(application_id)
 *   || uint16BE(len) || utf8(action)
 *   || currency[3]                         // 3-letter uppercase ISO-4217 ASCII
 *   || uint64BE(amount_minor)
 *   || uint16BE(len) || utf8(canonical_id)
 *   || payment_terms_fingerprint[32]
 *   || merchant_metadata_hash[32]
 *   || provenance_hash[32]
 *   || uint64BE(issued_at)
 *   || uint64BE(expires_at)
 *
 * Zero Node built-ins (`node:*`) and zero `algosdk` dependency (browser & edge safe).
 */

import { sha256 } from "@noble/hashes/sha2.js";
import {
  bytesToHex,
  concatBytes,
  decodeAlgorandAddress,
  hexToBytes,
  base64ToBytes,
  uint16BE,
  uint64BE,
  utf8Encode,
} from "./bytes.js";
import { ConfigError } from "./errors.js";
import { CURRENCY_RE, MAX_ACTION_BYTES, MAX_CANONICAL_ID_BYTES } from "./validate.js";

export const AUTH_CONTEXT_DOMAIN = "AlgoPay:AuthContext:v1:" as const;
export const AUTH_CONTEXT_DOMAIN_BYTES = utf8Encode(AUTH_CONTEXT_DOMAIN);
export const AUTH_CONTEXT_VERSION = 1 as const;
export const PROVENANCE_DOMAIN = "AlgoPay:Provenance:v1:" as const;
export const ZERO_BYTES_32 = new Uint8Array(32);

export type PaymentVerificationMethod =
  | "webhook_hmac"
  | "client_signature_plus_api"
  | "provider_api_lookup"
  | "x402_facilitator_settle"
  | "local_simulation";

export type SettlementCertainty = "final" | "pending" | "simulated";

export interface PaymentProvenance {
  source: string;
  verification_method: PaymentVerificationMethod;
  verifier_id: string;
  source_reference: string;
  source_network?: string;
  evidence_digest: string;
  settlement_certainty: SettlementCertainty;
  raw_status: string;
  observed_at: number;
}

export interface AuthorizationContextV1 {
  /** AlgoPayOracleV2 App ID (e.g. 782200127 on TestNet). */
  oracle_app_id: number | bigint;
  /** Algorand network genesis hash (32 bytes, base64 or 64-char hex). */
  genesis_hash: Uint8Array | string;
  /** Consuming Algorand App ID as raw uint64 (0 for off-chain-only apps). */
  target_app_id: number | bigint;
  /** Beneficiary Algorand address (58-char base32), raw 32-byte pubkey, hex, or base64. Empty/undefined => 32 zero bytes. */
  beneficiary?: string | Uint8Array | null;
  /** Scoped audience string (e.g. "app:782200999" or "offchain:my-api"). */
  application_id: string;
  /** Payment action (e.g. "pass:access"). Never a wildcard "*". */
  action: string;
  /** 3-letter ISO-4217 currency code (uppercased). */
  currency: string;
  /** Exact integer minor units. */
  amount_minor: number | bigint;
  /** Canonical payment ID (`provider:payment_id`, <= 128 UTF-8 bytes). */
  canonical_id: string;
  /** 32-byte payment terms fingerprint (Uint8Array, 64-char hex, or base64). */
  payment_terms_fingerprint: Uint8Array | string;
  /** 32-byte merchant metadata hash (defaults to 32 zero bytes). */
  merchant_metadata_hash?: Uint8Array | string | null;
  /** 32-byte provenance hash (`hashPaymentProvenance(...)`; defaults to 32 zero bytes). */
  provenance_hash?: Uint8Array | string | null;
  /** Unix UTC seconds issued_at (matches APC-2 timestamp). */
  issued_at: number | bigint;
  /** Unix UTC seconds expires_at (matches APC-2 expires_at). */
  expires_at: number | bigint;
}

const HEX64_RE = /^[0-9a-f]{64}$/i;
const ALGO_ADDR_RE = /^[A-Z2-7]{58}$/;

function canonicalizeForJson(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(canonicalizeForJson);
  if (typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) {
      if (src[key] !== undefined) {
        out[key] = canonicalizeForJson(src[key]);
      }
    }
    return out;
  }
  return value;
}

function parseBytes32Strict(
  value: Uint8Array | string | null | undefined,
  label: string,
  allowDefaultZero: boolean,
): Uint8Array {
  if (value === undefined || value === null || value === "") {
    if (allowDefaultZero) return new Uint8Array(32);
    throw new ConfigError(`AuthorizationContextV1: ${label} is required`);
  }
  if (value instanceof Uint8Array) {
    if (value.byteLength !== 32) {
      throw new ConfigError(`AuthorizationContextV1: ${label} must be 32 bytes (got ${value.byteLength})`);
    }
    return new Uint8Array(value);
  }
  const trimmed = value.trim();
  if (HEX64_RE.test(trimmed)) return hexToBytes(trimmed);
  try {
    const decoded = base64ToBytes(trimmed);
    if (decoded.byteLength === 32) return decoded;
  } catch {
    // fall through
  }
  throw new ConfigError(`AuthorizationContextV1: ${label} must be 32 bytes (64-char hex or base64)`);
}

function parseBeneficiary32(value: string | Uint8Array | null | undefined): Uint8Array {
  if (value === undefined || value === null || value === "") {
    return new Uint8Array(32);
  }
  if (value instanceof Uint8Array) {
    if (value.byteLength !== 32) {
      throw new ConfigError(
        `AuthorizationContextV1: beneficiary bytes must be 32 bytes (got ${value.byteLength})`,
      );
    }
    return new Uint8Array(value);
  }
  const trimmed = value.trim();
  if (ALGO_ADDR_RE.test(trimmed)) {
    return decodeAlgorandAddress(trimmed);
  }
  if (HEX64_RE.test(trimmed)) {
    return hexToBytes(trimmed);
  }
  try {
    const decoded = base64ToBytes(trimmed);
    if (decoded.byteLength === 32) return decoded;
  } catch {
    // fall through
  }
  throw new ConfigError(
    `AuthorizationContextV1: beneficiary must be a valid 58-char Algorand address or 32-byte key`,
  );
}

function parseUint64(value: number | bigint, label: string, min: bigint): bigint {
  if (typeof value === "bigint") {
    if (value < min || value > 0xffffffffffffffffn) {
      throw new ConfigError(`AuthorizationContextV1: ${label} out of uint64 range`);
    }
    return value;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new ConfigError(`AuthorizationContextV1: ${label} must be a safe integer or bigint`);
  }
  const b = BigInt(value);
  if (b < min) {
    throw new ConfigError(`AuthorizationContextV1: ${label} must be >= ${min.toString()}`);
  }
  return b;
}

function encodeLen16(str: string, label: string, maxBytes: number): Uint8Array {
  if (typeof str !== "string") {
    throw new ConfigError(`AuthorizationContextV1: ${label} must be a string`);
  }
  const bytes = utf8Encode(str);
  if (bytes.byteLength > maxBytes) {
    throw new ConfigError(
      `AuthorizationContextV1: ${label} exceeds max ${maxBytes} UTF-8 bytes (got ${bytes.byteLength})`,
    );
  }
  return concatBytes(uint16BE(bytes.byteLength), bytes);
}

/**
 * Compute domain-separated SHA-256 hex digest of a `PaymentProvenance` object.
 */
export function hashPaymentProvenance(provenance: PaymentProvenance): string {
  const canonical = JSON.stringify(canonicalizeForJson(provenance));
  return bytesToHex(sha256(utf8Encode(`${PROVENANCE_DOMAIN}${canonical}`)));
}

/**
 * Build the exact fixed-layout binary preimage for `AuthorizationContextV1`.
 * Matches `examples/entitlement-pass/contracts/EntitlementPass.py` byte-for-byte.
 */
export function buildAuthorizationContextPreimage(ctx: AuthorizationContextV1): Uint8Array {
  const oracleAppId = parseUint64(ctx.oracle_app_id, "oracle_app_id", 0n);
  const genesisHash = parseBytes32Strict(ctx.genesis_hash, "genesis_hash", false);
  const targetAppId = parseUint64(ctx.target_app_id, "target_app_id", 0n);
  const beneficiary = parseBeneficiary32(ctx.beneficiary);
  const appIdEncoded = encodeLen16(ctx.application_id, "application_id", 128);
  if (ctx.action === "*" || ctx.action.length === 0) {
    throw new ConfigError('AuthorizationContextV1: action must be non-empty and not "*"');
  }
  const actionEncoded = encodeLen16(ctx.action, "action", MAX_ACTION_BYTES);
  const currency = ctx.currency.toUpperCase();
  if (!CURRENCY_RE.test(currency)) {
    throw new ConfigError(`AuthorizationContextV1: invalid currency "${ctx.currency}"`);
  }
  const amountMinor = parseUint64(ctx.amount_minor, "amount_minor", 1n);
  if (ctx.canonical_id.length === 0) {
    throw new ConfigError("AuthorizationContextV1: canonical_id must be non-empty");
  }
  const canonicalIdEncoded = encodeLen16(ctx.canonical_id, "canonical_id", MAX_CANONICAL_ID_BYTES);
  const termsFp = parseBytes32Strict(
    ctx.payment_terms_fingerprint,
    "payment_terms_fingerprint",
    false,
  );
  const merchantHash = parseBytes32Strict(
    ctx.merchant_metadata_hash,
    "merchant_metadata_hash",
    true,
  );
  const provenanceHash = parseBytes32Strict(ctx.provenance_hash, "provenance_hash", true);
  const issuedAt = parseUint64(ctx.issued_at, "issued_at", 0n);
  const expiresAt = parseUint64(ctx.expires_at, "expires_at", issuedAt + 1n);
  if (targetAppId > 0n && beneficiary.every((b) => b === 0)) {
    throw new ConfigError(
      "AuthorizationContextV1: non-zero beneficiary is required when target_app_id > 0",
    );
  }

  return concatBytes(
    AUTH_CONTEXT_DOMAIN_BYTES,
    uint64BE(oracleAppId),
    genesisHash,
    uint64BE(targetAppId),
    beneficiary,
    appIdEncoded,
    actionEncoded,
    utf8Encode(currency),
    uint64BE(amountMinor),
    canonicalIdEncoded,
    termsFp,
    merchantHash,
    provenanceHash,
    uint64BE(issuedAt),
    uint64BE(expiresAt),
  );
}

/**
 * Compute 32-byte `auth_context_hash` committed into `APC-2 metadata_hash` and `StatusReceipt v2`.
 */
export function hashAuthorizationContext(ctx: AuthorizationContextV1): Uint8Array {
  return sha256(buildAuthorizationContextPreimage(ctx));
}

export function hashAuthorizationContextHex(ctx: AuthorizationContextV1): string {
  return bytesToHex(hashAuthorizationContext(ctx));
}
