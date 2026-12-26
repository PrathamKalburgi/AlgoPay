/**
 * AlgoPay Credential Standard v1 (APC-1) — READ-ONLY legacy verification.
 * Pure JS + @noble/hashes + @noble/ed25519 (zero Node built-ins, browser safe).
 *
 * New proofs MUST use APC-2 (`apc2.ts`). This module exists solely to verify
 * historical APC-1 proofs off-chain.
 */

import * as ed25519 from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha2.js";
import {
  base64ToBytes,
  concatBytes,
  decodeAlgorandAddress,
  uint64BE,
  utf8Encode,
} from "./bytes.js";

// Enable synchronous Ed25519 verify in @noble/ed25519 v3 without Node crypto.
ed25519.hashes.sha512 = (message: Uint8Array) => sha512(message);

export const APC_VERSION = "1" as const;
export const SUPPORTED_APC: ReadonlySet<string> = new Set(["1"]);
const LEGACY_PROOF_PREFIX = utf8Encode("AlgoPay:v1:");
const ALGO_SIGN_BYTES_PREFIX = utf8Encode("MX");

export interface APC1Credential {
  apc?: string;
  payment_id: string;
  canonical_id: string;
  amount: number;
  currency: string;
  action: string;
  timestamp: number;
  oracle_address: string;
  signature: string;
  chain?: string;
  network?: string;
  app_id: number | null;
  provider?: string;
}

export function validateAPC1Structure(cred: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!cred || typeof cred !== "object" || Array.isArray(cred)) {
    return { valid: false, errors: ["credential must be an object"] };
  }
  const c = cred as Record<string, unknown>;

  if (!SUPPORTED_APC.has(String(c.apc))) {
    errors.push(`unsupported apc version: "${String(c.apc)}" (supported: 1)`);
  }
  if (!c.payment_id || typeof c.payment_id !== "string") {
    errors.push("payment_id must be a non-empty string");
  }
  if (!c.canonical_id || typeof c.canonical_id !== "string") {
    errors.push("canonical_id must be a non-empty string");
  }
  if (typeof c.amount !== "number" || !Number.isInteger(c.amount) || c.amount <= 0) {
    errors.push("amount must be a positive integer");
  }
  if (typeof c.currency !== "string" || c.currency.length !== 3) {
    errors.push("currency must be a 3-character ISO code");
  }
  if (!c.action || typeof c.action !== "string") {
    errors.push("action must be a non-empty string");
  }
  if (typeof c.timestamp !== "number" || !Number.isInteger(c.timestamp)) {
    errors.push("timestamp must be an integer");
  }
  if (typeof c.oracle_address !== "string" || c.oracle_address.length !== 58) {
    errors.push("oracle_address must be a valid Algorand address (58 chars)");
  }
  if (!c.signature || typeof c.signature !== "string") {
    errors.push("signature must be a base64 string");
  }
  if (c.chain !== "algorand") {
    errors.push("chain must be 'algorand'");
  }
  if (c.network !== "localnet" && c.network !== "testnet" && c.network !== "mainnet") {
    errors.push("network must be localnet, testnet, or mainnet");
  }
  if (
    c.app_id !== null &&
    !(typeof c.app_id === "number" && Number.isInteger(c.app_id) && c.app_id >= 0)
  ) {
    errors.push("app_id must be a non-negative integer or null");
  }

  return { valid: errors.length === 0, errors };
}

export function isSupportedVersion(cred: unknown): boolean {
  if (!cred || typeof cred !== "object") return false;
  return SUPPORTED_APC.has(String((cred as Record<string, unknown>).apc));
}

export function isExpired(cred: { timestamp: number }, maxAgeSecs = 300): boolean {
  const now = Math.floor(Date.now() / 1000);
  return now - cred.timestamp > maxAgeSecs;
}

/**
 * Reconstruct legacy APC-1 message bytes (without MX prefix).
 */
export function buildLegacyApc1Message(
  canonicalId: string,
  action: string,
  currency: string,
  amount: number,
  timestamp: number,
  appId = 0,
): Uint8Array {
  return concatBytes(
    LEGACY_PROOF_PREFIX,
    utf8Encode(canonicalId),
    utf8Encode(action),
    utf8Encode(currency.toUpperCase()),
    uint64BE(amount),
    uint64BE(timestamp),
    uint64BE(appId),
  );
}

/**
 * Read-only verification of a legacy APC-1 Ed25519 signature (prepends "MX" like algosdk.signBytes).
 */
export function verifyLegacyApc1Signature(
  cred: APC1Credential,
  pubkeyOverride?: Uint8Array,
): boolean {
  try {
    if (cred.app_id == null) return false;
    const id = cred.canonical_id || cred.payment_id;
    const message = buildLegacyApc1Message(
      id,
      cred.action,
      cred.currency || "INR",
      cred.amount,
      cred.timestamp,
      cred.app_id,
    );
    const prefixed = concatBytes(ALGO_SIGN_BYTES_PREFIX, message);
    const sigBytes = base64ToBytes(cred.signature);
    if (sigBytes.byteLength !== 64) return false;
    const pubkey = pubkeyOverride ?? decodeAlgorandAddress(cred.oracle_address);
    if (pubkey.byteLength !== 32) return false;
    return ed25519.verify(sigBytes, prefixed, pubkey);
  } catch {
    return false;
  }
}
