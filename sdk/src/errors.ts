/**
 * AlgoPay Oracle SDK — Error Classes (browser & Node safe, zero dependencies).
 *
 * All SDK errors extend AlgoPayError so callers can catch by base type.
 */

export class AlgoPayError extends Error {
  public readonly code: string;

  constructor(message: string, code = "ALGOPAY_ERROR") {
    super(message);
    this.name = "AlgoPayError";
    this.code = code;
  }
}

/** Payment amount_minor is below the policy's minimum threshold. */
export class InsufficientAmountError extends AlgoPayError {
  public readonly amountMinor: number | bigint;
  public readonly minAmountMinor: number | bigint;

  constructor(amountMinor: number | bigint, minAmountMinor: number | bigint) {
    super(`Amount ${amountMinor} is below minimum ${minAmountMinor}`, "INSUFFICIENT_AMOUNT");
    this.name = "InsufficientAmountError";
    this.amountMinor = amountMinor;
    this.minAmountMinor = minAmountMinor;
  }
}

/** Payment amount_minor exceeds the policy's maximum threshold. */
export class AmountAboveMaximumError extends AlgoPayError {
  public readonly amountMinor: number | bigint;
  public readonly maxAmountMinor: number | bigint;

  constructor(amountMinor: number | bigint, maxAmountMinor: number | bigint) {
    super(`Amount ${amountMinor} exceeds maximum ${maxAmountMinor}`, "AMOUNT_ABOVE_MAXIMUM");
    this.name = "AmountAboveMaximumError";
    this.amountMinor = amountMinor;
    this.maxAmountMinor = maxAmountMinor;
  }
}

/** Proof timestamp/expiry window has elapsed. */
export class ProofExpiredError extends AlgoPayError {
  public readonly timestamp: number;
  public readonly age: number;

  constructor(timestamp: number, now: number, message?: string) {
    const age = now - timestamp;
    super(message ?? `Proof expired — signed ${age}s ago`, "PROOF_EXPIRED");
    this.name = "ProofExpiredError";
    this.timestamp = timestamp;
    this.age = age;
  }
}

/** Oracle key ID is not found in the contract's oracle registry. */
export class OracleNotRegisteredError extends AlgoPayError {
  public readonly identifier: string;

  constructor(identifier: string) {
    super(`Oracle ${identifier} is not registered in the contract`, "ORACLE_NOT_REGISTERED");
    this.name = "OracleNotRegisteredError";
    this.identifier = identifier;
  }
}

/** Oracle key ID exists but has been revoked (ORACLE_REVOKED). */
export class OracleRevokedError extends AlgoPayError {
  public readonly identifier: string;

  constructor(identifier: string) {
    super(`Oracle ${identifier} is revoked and cannot verify payments`, "ORACLE_REVOKED");
    this.name = "OracleRevokedError";
    this.identifier = identifier;
  }
}

/** canonical_id has already been verified (replay lock box exists). */
export class ReplayError extends AlgoPayError {
  public readonly canonicalId: string;

  constructor(canonicalId: string) {
    super(`payment "${canonicalId}" has already been processed`, "REPLAY_DETECTED");
    this.name = "ReplayError";
    this.canonicalId = canonicalId;
  }
}

/** Cryptographic signature did not verify. */
export class InvalidSignatureError extends AlgoPayError {
  constructor(message = "Signature verification failed") {
    super(message, "INVALID_SIGNATURE");
    this.name = "InvalidSignatureError";
  }
}

/** On-chain PaymentPolicy rejected the request (missing, disabled, or TTL exceeded). */
export class PolicyError extends AlgoPayError {
  constructor(message: string) {
    super(message, "POLICY_ERROR");
    this.name = "PolicyError";
  }
}

/** Oracle scheme is disallowed by the resolved PaymentPolicy. */
export class SchemeNotAllowedError extends AlgoPayError {
  public readonly schemeId: number;

  constructor(schemeId: number, message?: string) {
    super(message ?? `Scheme ${schemeId} is not allowed by policy`, "SCHEME_NOT_ALLOWED");
    this.name = "SchemeNotAllowedError";
    this.schemeId = schemeId;
  }
}

/** Configuration or input validation failed. */
export class ConfigError extends AlgoPayError {
  constructor(message: string) {
    super(message, "CONFIG_ERROR");
    this.name = "ConfigError";
  }
}

/** Payment provider (Razorpay/Stripe/PayU/PhonePe/x402/HMAC) authentication failed. */
export class ProviderAuthError extends AlgoPayError {
  public readonly provider: string;

  constructor(provider: string, reason: string) {
    super(`${provider} signature verification failed: ${reason}`, "PROVIDER_AUTH_ERROR");
    this.name = "ProviderAuthError";
    this.provider = provider;
  }
}

/** Falcon-1024 backend is missing or threw an unexpected error. */
export class FalconBackendError extends AlgoPayError {
  constructor(message: string) {
    super(message, "FALCON_BACKEND_ERROR");
    this.name = "FalconBackendError";
  }
}
