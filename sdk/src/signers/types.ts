/**
 * Pluggable OracleSigner & FalconBackend interfaces for APC-2.
 */

import {
  ED25519_PUBKEY_BYTES,
  ED25519_SIG_BYTES,
  FALCON1024_MAX_SIG_BYTES,
  FALCON1024_PUBKEY_BYTES,
  HYBRID_PUBKEY_BYTES,
  SCHEME_ID,
  buildApc2Digest,
  toAPC2,
  type APC2Credential,
  type NetworkKind,
  type SchemeId,
} from "../apc2.js";
import { ConfigError, FalconBackendError } from "../errors.js";
import type { PaymentEventV2 } from "../validate.js";
import * as ed25519 from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha2.js";
import {
  generateKey as defaultFalconGenerateKey,
  signCompressed as defaultFalconSignCompressed,
  verifyCompressed as defaultFalconVerifyCompressed,
} from "falcon-1024";

ed25519.hashes.sha512 = (message: Uint8Array) => sha512(message);

export interface OracleSigner {
  readonly schemeId: SchemeId;
  readonly keyId: Uint8Array;
  readonly publicKey: Uint8Array;
  signDigest(digest: Uint8Array): Promise<Uint8Array>;
  zeroize?(): void;
}

export interface FalconKeyPair {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

export interface FalconBackend {
  generateKey(seed?: Uint8Array): FalconKeyPair;
  signCompressed(privateKey: Uint8Array, message: Uint8Array): Uint8Array;
  verifyCompressed(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): boolean;
}

/**
 * Default Falcon-1024 backend backed by `falcon-1024@0.2.0`
 * (deterministic compressed-format C/WASM from github.com/algorand/falcon).
 */
export const defaultFalconBackend: FalconBackend = {
  generateKey(seed?: Uint8Array): FalconKeyPair {
    const kp = defaultFalconGenerateKey(seed);
    return {
      publicKey: new Uint8Array(kp.publicKey),
      privateKey: new Uint8Array(kp.privateKey),
    };
  },
  signCompressed(privateKey: Uint8Array, message: Uint8Array): Uint8Array {
    return new Uint8Array(defaultFalconSignCompressed(privateKey, message));
  },
  verifyCompressed(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): boolean {
    try {
      return Boolean(defaultFalconVerifyCompressed(publicKey, signature, message));
    } catch {
      return false;
    }
  },
};

export interface SignCredentialContext {
  genesisHash: Uint8Array;
  appId: number;
  network: NetworkKind;
  ttlSecs?: number;
  nowSecs?: number;
  signerBitmask?: bigint | string;
}

/**
 * Sign an APC-2 payment credential with exact UTC seconds (NO -30s backdate!).
 * Explicit `expires_at = timestamp + ttlSecs` (default `ttlSecs = 300`).
 */
export async function signPaymentCredential(
  signer: OracleSigner,
  event: PaymentEventV2,
  ctx: SignCredentialContext,
): Promise<APC2Credential> {
  if (!ctx.genesisHash || ctx.genesisHash.byteLength !== 32) {
    throw new ConfigError("signPaymentCredential: genesisHash must be 32 bytes");
  }
  if (!Number.isSafeInteger(ctx.appId) || ctx.appId <= 0) {
    throw new ConfigError("signPaymentCredential: appId must be a positive safe integer");
  }
  const ttlSecs = ctx.ttlSecs ?? 300;
  if (!Number.isSafeInteger(ttlSecs) || ttlSecs <= 0) {
    throw new ConfigError("signPaymentCredential: ttlSecs must be a positive integer");
  }

  // Exact UTC seconds — ZERO backdating (Spec §5.3).
  const timestamp = ctx.nowSecs ?? Math.floor(Date.now() / 1000);
  const expiresAt = timestamp + ttlSecs;

  const digest = buildApc2Digest({
    genesisHash: ctx.genesisHash,
    appId: ctx.appId,
    schemeId: signer.schemeId,
    canonicalId: event.canonical_id,
    action: event.action,
    currency: event.currency,
    amountMinor: event.amount_minor,
    timestamp,
    expiresAt,
    metadataHash: event.metadata_hash,
  });

  const signature = await signer.signDigest(digest);

  return toAPC2({
    schemeId: signer.schemeId,
    oracleKeyId: signer.keyId,
    provider: event.provider,
    paymentId: event.payment_id,
    canonicalId: event.canonical_id,
    action: event.action,
    currency: event.currency,
    amountMinor: event.amount_minor,
    timestamp,
    expiresAt,
    metadataHash: event.metadata_hash,
    network: ctx.network,
    genesisHash: ctx.genesisHash,
    appId: ctx.appId,
    signature,
    signerBitmask: ctx.signerBitmask ?? "0",
  });
}

/**
 * Verify a raw signature over the 32-byte APC2_DIGEST matching `contracts/v2/crypto.py`.
 */
export function verifySignatureForScheme(
  schemeId: SchemeId,
  digest: Uint8Array,
  publicKey: Uint8Array,
  signature: Uint8Array,
  falconBackend: FalconBackend = defaultFalconBackend,
): boolean {
  if (digest.byteLength !== 32) return false;

  if (schemeId === SCHEME_ID.ED25519) {
    if (publicKey.byteLength !== ED25519_PUBKEY_BYTES) return false;
    if (signature.byteLength !== ED25519_SIG_BYTES) return false;
    try {
      return ed25519.verify(signature, digest, publicKey);
    } catch {
      return false;
    }
  }

  if (schemeId === SCHEME_ID.FALCON1024) {
    if (publicKey.byteLength !== FALCON1024_PUBKEY_BYTES) return false;
    if (signature.byteLength === 0 || signature.byteLength > FALCON1024_MAX_SIG_BYTES) return false;
    if (!falconBackend) {
      throw new FalconBackendError("FalconBackend is required to verify Falcon-1024 signatures");
    }
    return falconBackend.verifyCompressed(publicKey, signature, digest);
  }

  if (schemeId === SCHEME_ID.HYBRID) {
    if (publicKey.byteLength !== HYBRID_PUBKEY_BYTES) return false;
    if (
      signature.byteLength <= ED25519_SIG_BYTES ||
      signature.byteLength > ED25519_SIG_BYTES + FALCON1024_MAX_SIG_BYTES
    ) {
      return false;
    }
    if (!falconBackend) {
      throw new FalconBackendError("FalconBackend is required to verify Hybrid signatures");
    }
    const edPk = publicKey.subarray(0, ED25519_PUBKEY_BYTES);
    const falconPk = publicKey.subarray(ED25519_PUBKEY_BYTES);
    const edSig = signature.subarray(0, ED25519_SIG_BYTES);
    const falconSig = signature.subarray(ED25519_SIG_BYTES);
    try {
      const edOk = ed25519.verify(edSig, digest, edPk);
      if (!edOk) return false;
      return falconBackend.verifyCompressed(falconPk, falconSig, digest);
    } catch {
      return false;
    }
  }

  return false;
}
