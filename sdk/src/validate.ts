/**
 * AlgoPay Oracle SDK — Input Validation (APC-2, browser & Node safe).
 */

import { utf8ByteLength } from "./bytes.js";
import { ConfigError } from "./errors.js";

export const MAX_CANONICAL_ID_BYTES = 128;
export const MAX_ACTION_BYTES = 64;
export const PROVIDER_RE = /^[a-z0-9_-]{1,32}$/;
export const CURRENCY_RE = /^[A-Z]{3}$/;
// eslint-disable-next-line no-control-regex
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export interface PaymentEventV2Input {
  provider?: string;
  payment_id: string;
  action?: string;
  currency?: string;
  amount_minor: number;
  metadata_hash?: Uint8Array;
  timestamp?: number;
}

export interface PaymentEventV2 {
  provider: string;
  payment_id: string;
  canonical_id: string;
  action: string;
  currency: string;
  amount_minor: number;
  metadata_hash: Uint8Array;
}

/**
 * Validate and normalize a v2 PaymentEvent.
 *
 * Enforces:
 * - `amount_minor` required positive safe integer (rejects bare `amount` without `amount_minor`)
 * - `provider` matches `/^[a-z0-9_-]{1,32}$/` (forbids `:`)
 * - `payment_id` non-empty with no ASCII control chars (`0x00–0x1f`, `0x7f`)
 * - `canonical_id` <= 128 UTF-8 bytes (NOT JS string `.length`)
 * - `action` <= 64 UTF-8 bytes and !== `"*"`
 * - `currency` matches `/^[A-Z]{3}$/`
 * - `metadata_hash` exactly 32 bytes when supplied (defaults to 32 zero bytes)
 */
export function validatePaymentEvent(input: unknown): PaymentEventV2 {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ConfigError("PaymentEvent must be a plain object");
  }

  const record = input as Record<string, unknown>;

  if (record.amount_minor === undefined) {
    if (record.amount !== undefined) {
      throw new ConfigError(
        "PaymentEvent.amount is removed in v2 — pass exact integer minor units as amount_minor",
      );
    }
    throw new ConfigError("PaymentEvent.amount_minor is required");
  }

  const amountMinor = record.amount_minor;
  if (typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new ConfigError("PaymentEvent.amount_minor must be a positive safe integer");
  }

  const rawProvider = record.provider === undefined ? "unknown" : record.provider;
  if (typeof rawProvider !== "string" || !PROVIDER_RE.test(rawProvider)) {
    throw new ConfigError(
      `PaymentEvent.provider must match ${PROVIDER_RE.source}, got "${String(rawProvider)}"`,
    );
  }

  const paymentId = record.payment_id;
  if (typeof paymentId !== "string" || paymentId.length === 0) {
    throw new ConfigError("PaymentEvent.payment_id must be a non-empty string");
  }
  if (CONTROL_CHAR_RE.test(paymentId)) {
    throw new ConfigError("PaymentEvent.payment_id must not contain ASCII control characters");
  }

  const canonicalId = rawProvider !== "unknown" ? `${rawProvider}:${paymentId}` : paymentId;
  const canonicalBytes = utf8ByteLength(canonicalId);
  if (canonicalBytes > MAX_CANONICAL_ID_BYTES) {
    throw new ConfigError(
      `PaymentEvent.canonical_id must be <= ${MAX_CANONICAL_ID_BYTES} UTF-8 bytes (got ${canonicalBytes})`,
    );
  }

  const rawCurrency = record.currency === undefined ? "INR" : record.currency;
  if (typeof rawCurrency !== "string") {
    throw new ConfigError("PaymentEvent.currency must be a 3-letter ISO-4217 string");
  }
  const currency = rawCurrency.toUpperCase();
  if (!CURRENCY_RE.test(currency)) {
    throw new ConfigError(
      `PaymentEvent.currency must be a 3-character ISO-4217 code (e.g. INR, USD), got "${rawCurrency}"`,
    );
  }

  const rawAction = record.action === undefined ? "unlock" : record.action;
  if (typeof rawAction !== "string" || rawAction.length === 0) {
    throw new ConfigError("PaymentEvent.action must be a non-empty string");
  }
  if (rawAction === "*") {
    throw new ConfigError('PaymentEvent.action "*" is reserved for wildcard policies');
  }
  const actionBytes = utf8ByteLength(rawAction);
  if (actionBytes > MAX_ACTION_BYTES) {
    throw new ConfigError(
      `PaymentEvent.action must be <= ${MAX_ACTION_BYTES} UTF-8 bytes (got ${actionBytes})`,
    );
  }

  let metadataHash: Uint8Array;
  if (record.metadata_hash === undefined) {
    metadataHash = new Uint8Array(32);
  } else if (record.metadata_hash instanceof Uint8Array && record.metadata_hash.byteLength === 32) {
    metadataHash = new Uint8Array(record.metadata_hash);
  } else {
    throw new ConfigError("PaymentEvent.metadata_hash must be a 32-byte Uint8Array");
  }

  if (record.timestamp !== undefined) {
    const ts = record.timestamp;
    if (typeof ts !== "number" || !Number.isSafeInteger(ts) || ts < 0) {
      throw new ConfigError("PaymentEvent.timestamp must be a non-negative integer (unix seconds)");
    }
    const now = Math.floor(Date.now() / 1000);
    if (ts > now + 60) {
      throw new ConfigError(`PaymentEvent.timestamp is too far in the future: ${ts}`);
    }
  }

  return {
    provider: rawProvider,
    payment_id: paymentId,
    canonical_id: canonicalId,
    action: rawAction,
    currency,
    amount_minor: amountMinor,
    metadata_hash: metadataHash,
  };
}

/**
 * Validate that a proof object contains required fields for APC-2 off-chain checks.
 */
export function validateProofFields(proof: unknown): void {
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) {
    throw new ConfigError("Proof must be an object");
  }
  const p = proof as Record<string, unknown>;
  const required = [
    "apc",
    "scheme_id",
    "oracle_key_id",
    "provider",
    "payment_id",
    "canonical_id",
    "action",
    "currency",
    "amount_minor",
    "timestamp",
    "expires_at",
    "metadata_hash",
    "genesis_hash",
    "app_id",
    "signature",
  ];
  for (const field of required) {
    if (p[field] == null) {
      throw new ConfigError(`Proof is missing required field: ${field}`);
    }
  }
}
