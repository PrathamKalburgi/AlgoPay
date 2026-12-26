/**
 * AlgoPay Credential Standard v2 (APC-2) — framing, key IDs, note header, validation.
 * Pure JS + @noble/hashes — zero Node built-ins (browser & edge runtime safe).
 */

import { sha256, sha512_256 } from "@noble/hashes/sha2.js";
import {
  bytesToBase64,
  bytesToBase64Url,
  concatBytes,
  uint16BE,
  uint64BE,
  utf8Encode,
} from "./bytes.js";
import { ConfigError } from "./errors.js";
import {
  CONTROL_CHAR_RE,
  CURRENCY_RE,
  MAX_ACTION_BYTES,
  MAX_CANONICAL_ID_BYTES,
  PROVIDER_RE,
} from "./validate.js";

export const APC2_VERSION = "2" as const;

export const SCHEME_ID = {
  ED25519: 1,
  FALCON1024: 2,
  BLS_QUORUM: 3,
  HYBRID: 4,
  MLDSA65: 5,
  FALCON512: 6,
} as const;

export type SchemeId = (typeof SCHEME_ID)[keyof typeof SCHEME_ID];

export const ED25519_PUBKEY_BYTES = 32;
export const ED25519_SIG_BYTES = 64;
export const FALCON1024_PUBKEY_BYTES = 1793;
export const FALCON1024_MAX_SIG_BYTES = 1423;
export const BLS_G2_PUBKEY_BYTES = 96;
export const BLS_G1_SIG_BYTES = 48;
export const HYBRID_PUBKEY_BYTES = ED25519_PUBKEY_BYTES + FALCON1024_PUBKEY_BYTES; // 1,825 B
export const HYBRID_MAX_SIG_BYTES = ED25519_SIG_BYTES + FALCON1024_MAX_SIG_BYTES; // 1,487 B
export const NOTE_HEADER_MAX_BYTES = 200;

export const APC2_DOMAIN = utf8Encode("AlgoPay:APC2:"); // 13 B
export const KEY_ID_DOMAIN = utf8Encode("AlgoPay:Key:"); // 12 B

export const VALID_SCHEME_IDS: ReadonlySet<number> = new Set(Object.values(SCHEME_ID));

export type NetworkKind = "localnet" | "testnet" | "mainnet";

export interface Apc2DigestInput {
  genesisHash: Uint8Array;
  appId: number | bigint;
  schemeId: SchemeId;
  canonicalId: string;
  action: string;
  currency: string;
  amountMinor: number | bigint;
  timestamp: number | bigint;
  expiresAt: number | bigint;
  metadataHash: Uint8Array;
}

export interface APC2Credential {
  apc: "2";
  scheme_id: SchemeId;
  oracle_key_id: string;
  provider: string;
  payment_id: string;
  canonical_id: string;
  action: string;
  currency: string;
  amount_minor: number;
  timestamp: number;
  expires_at: number;
  metadata_hash: string;
  chain: "algorand";
  network: NetworkKind;
  genesis_hash: string;
  app_id: number;
  signature: string;
  signer_bitmask: string;
}

export interface ToApc2Input {
  schemeId: SchemeId;
  oracleKeyId: Uint8Array;
  provider: string;
  paymentId: string;
  canonicalId: string;
  action: string;
  currency: string;
  amountMinor: number;
  timestamp: number;
  expiresAt: number;
  metadataHash: Uint8Array;
  network: NetworkKind;
  genesisHash: Uint8Array;
  appId: number;
  signature: Uint8Array;
  signerBitmask?: bigint | string;
}

/**
 * Derive 32-byte key ID: SHA512_256("AlgoPay:Key:" || scheme_id[1] || pubkey).
 * Matches `contracts/v2/crypto.py:compute_key_id` byte-for-byte.
 */
export function computeKeyId(schemeId: SchemeId, pubkey: Uint8Array): Uint8Array {
  if (!VALID_SCHEME_IDS.has(schemeId)) {
    throw new ConfigError(`Invalid scheme_id: ${String(schemeId)}`);
  }
  return sha512_256(concatBytes(KEY_ID_DOMAIN, new Uint8Array([schemeId]), pubkey));
}

/**
 * Compute replay lock box hash: SHA256(utf8(canonical_id)).
 */
export function computeLockHash(canonicalId: string): Uint8Array {
  return sha256(utf8Encode(canonicalId));
}

/**
 * Compute domain-separated, length-prefixed 32-byte APC-2 SHA-256 digest (Spec §5.2).
 * Matches `contracts/v2/crypto.py:build_apc2_digest` and `contracts/tests/apc2_vectors.json`.
 */
export function buildApc2Digest(input: Apc2DigestInput): Uint8Array {
  if (input.genesisHash.byteLength !== 32) {
    throw new ConfigError(`genesisHash must be 32 bytes (got ${input.genesisHash.byteLength})`);
  }
  if (input.metadataHash.byteLength !== 32) {
    throw new ConfigError(`metadataHash must be 32 bytes (got ${input.metadataHash.byteLength})`);
  }
  if (!VALID_SCHEME_IDS.has(input.schemeId)) {
    throw new ConfigError(`Invalid schemeId: ${String(input.schemeId)}`);
  }

  const canonBytes = utf8Encode(input.canonicalId);
  if (canonBytes.byteLength === 0 || canonBytes.byteLength > MAX_CANONICAL_ID_BYTES) {
    throw new ConfigError(`canonicalId must be 1..${MAX_CANONICAL_ID_BYTES} UTF-8 bytes`);
  }

  const actionBytes = utf8Encode(input.action);
  if (actionBytes.byteLength === 0 || actionBytes.byteLength > MAX_ACTION_BYTES) {
    throw new ConfigError(`action must be 1..${MAX_ACTION_BYTES} UTF-8 bytes`);
  }

  const currency = input.currency.toUpperCase();
  if (!CURRENCY_RE.test(currency)) {
    throw new ConfigError(`currency must be 3 uppercase ASCII letters (got "${input.currency}")`);
  }

  const frame = concatBytes(
    APC2_DOMAIN,
    input.genesisHash,
    uint64BE(input.appId),
    new Uint8Array([input.schemeId]),
    uint16BE(canonBytes.byteLength),
    canonBytes,
    uint16BE(actionBytes.byteLength),
    actionBytes,
    utf8Encode(currency),
    uint64BE(input.amountMinor),
    uint64BE(input.timestamp),
    uint64BE(input.expiresAt),
    input.metadataHash,
  );

  return sha256(frame);
}

/**
 * Build compact optional txn.note header (< 200 B, never contains signature or APC-2 JSON).
 * Format: {"v":2,"s":<scheme_id>,"k":"<b64url(key_id[0..16])>","r":"<b64url(sha256(canonical_id)[0..16])>"}
 */
export function buildCompactNoteHeader(
  keyId: Uint8Array,
  canonicalId: string,
  schemeId: SchemeId,
): Uint8Array {
  if (keyId.byteLength < 16) {
    throw new ConfigError("keyId must be at least 16 bytes");
  }
  const refHash = computeLockHash(canonicalId);
  const noteObj = {
    v: 2,
    s: schemeId,
    k: bytesToBase64Url(keyId.subarray(0, 16)),
    r: bytesToBase64Url(refHash.subarray(0, 16)),
  };
  const encoded = utf8Encode(JSON.stringify(noteObj));
  if (encoded.byteLength >= NOTE_HEADER_MAX_BYTES) {
    throw new ConfigError(
      `Compact note header exceeded ${NOTE_HEADER_MAX_BYTES} B limit (${encoded.byteLength} B)`,
    );
  }
  return encoded;
}

/**
 * Wrap signed APC-2 fields into the canonical APC-2 JSON credential (off-chain / DB / API artifact).
 */
export function toAPC2(input: ToApc2Input): APC2Credential {
  const bitmask =
    input.signerBitmask === undefined ? "0" : BigInt(input.signerBitmask).toString(10);

  return {
    apc: APC2_VERSION,
    scheme_id: input.schemeId,
    oracle_key_id: bytesToBase64(input.oracleKeyId),
    provider: input.provider,
    payment_id: input.paymentId,
    canonical_id: input.canonicalId,
    action: input.action,
    currency: input.currency.toUpperCase(),
    amount_minor: input.amountMinor,
    timestamp: input.timestamp,
    expires_at: input.expiresAt,
    metadata_hash: bytesToBase64(input.metadataHash),
    chain: "algorand",
    network: input.network,
    genesis_hash: bytesToBase64(input.genesisHash),
    app_id: input.appId,
    signature: bytesToBase64(input.signature),
    signer_bitmask: bitmask,
  };
}

/**
 * Validate APC-2 credential structure and field bounds without verifying cryptographic signatures.
 */
export function validateAPC2Structure(cred: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!cred || typeof cred !== "object" || Array.isArray(cred)) {
    return { valid: false, errors: ["credential must be an object"] };
  }

  const c = cred as Record<string, unknown>;
  if (c.apc !== APC2_VERSION) {
    errors.push(`unsupported apc version: "${String(c.apc)}" (expected "2")`);
  }
  if (typeof c.scheme_id !== "number" || !VALID_SCHEME_IDS.has(c.scheme_id)) {
    errors.push(`invalid scheme_id: ${String(c.scheme_id)}`);
  }
  if (typeof c.oracle_key_id !== "string" || c.oracle_key_id.length === 0) {
    errors.push("oracle_key_id must be a non-empty base64 string");
  }
  if (typeof c.provider !== "string" || !PROVIDER_RE.test(c.provider)) {
    errors.push(`provider must match ${PROVIDER_RE.source}`);
  }
  if (
    typeof c.payment_id !== "string" ||
    c.payment_id.length === 0 ||
    CONTROL_CHAR_RE.test(c.payment_id)
  ) {
    errors.push("payment_id must be a non-empty string without control characters");
  }
  if (typeof c.canonical_id !== "string" || c.canonical_id.length === 0) {
    errors.push("canonical_id must be a non-empty string");
  } else if (utf8Encode(c.canonical_id).byteLength > MAX_CANONICAL_ID_BYTES) {
    errors.push(`canonical_id must be <= ${MAX_CANONICAL_ID_BYTES} UTF-8 bytes`);
  }
  if (typeof c.action !== "string" || c.action.length === 0) {
    errors.push("action must be a non-empty string");
  } else {
    if (c.action === "*") errors.push('action "*" is reserved for wildcard policies');
    if (utf8Encode(c.action).byteLength > MAX_ACTION_BYTES) {
      errors.push(`action must be <= ${MAX_ACTION_BYTES} UTF-8 bytes`);
    }
  }
  if (typeof c.currency !== "string" || !CURRENCY_RE.test(c.currency)) {
    errors.push("currency must be a 3-letter uppercase ISO-4217 code");
  }
  if (
    typeof c.amount_minor !== "number" ||
    !Number.isSafeInteger(c.amount_minor) ||
    c.amount_minor <= 0
  ) {
    errors.push("amount_minor must be a positive safe integer");
  }
  if (typeof c.timestamp !== "number" || !Number.isSafeInteger(c.timestamp) || c.timestamp < 0) {
    errors.push("timestamp must be a non-negative integer");
  }
  if (
    typeof c.expires_at !== "number" ||
    !Number.isSafeInteger(c.expires_at) ||
    (typeof c.timestamp === "number" && c.expires_at <= c.timestamp)
  ) {
    errors.push("expires_at must be an integer greater than timestamp");
  }
  if (typeof c.metadata_hash !== "string" || c.metadata_hash.length === 0) {
    errors.push("metadata_hash must be a base64 string");
  }
  if (c.chain !== "algorand") {
    errors.push("chain must be 'algorand'");
  }
  if (c.network !== "localnet" && c.network !== "testnet" && c.network !== "mainnet") {
    errors.push("network must be localnet, testnet, or mainnet");
  }
  if (typeof c.genesis_hash !== "string" || c.genesis_hash.length === 0) {
    errors.push("genesis_hash must be a base64 string");
  }
  if (typeof c.app_id !== "number" || !Number.isSafeInteger(c.app_id) || c.app_id <= 0) {
    errors.push("app_id must be a positive safe integer");
  }
  if (typeof c.signature !== "string" || c.signature.length === 0) {
    errors.push("signature must be a non-empty base64 string");
  }
  if (typeof c.signer_bitmask !== "string" || !/^\d+$/.test(c.signer_bitmask)) {
    errors.push("signer_bitmask must be a decimal integer string");
  }

  return { valid: errors.length === 0, errors };
}

export function isAPC2Expired(cred: { expires_at: number }, nowSecs?: number): boolean {
  const now = nowSecs ?? Math.floor(Date.now() / 1000);
  return now > cred.expires_at;
}
