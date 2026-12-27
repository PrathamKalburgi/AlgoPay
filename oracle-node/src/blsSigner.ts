/**
 * BLS12-381 partial G1 signer (short-signature mode: 96 B G2 pubkey, 48 B G1 sig).
 * Matches AlgoPay Oracle v2 locked cross-layer contract:
 *   - RFC 9380 DST: `BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_POP_`
 *   - PoP message:  SHA256("AlgoPay:BLS-PoP:" || genesis_hash[32] || uint64be(app_id) || pubkey_g2[96])
 */

import { bls12_381 } from "@noble/curves/bls12-381.js";
import { sha256 } from "@noble/hashes/sha2.js";

export const BLS_SIG_DST = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_POP_";
export const BLS_POP_DOMAIN = new TextEncoder().encode("AlgoPay:BLS-PoP:");
export const BLS_G1_SIG_BYTES = 48;
export const BLS_G2_PUBKEY_BYTES = 96;
export const BLS_SECRET_KEY_BYTES = 32;
export const MAX_BLS_INDEX = 63;

const blsShort = bls12_381.shortSignatures;
const FR_ORDER = bls12_381.fields.Fr.ORDER;

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]*$/i.test(hex) || hex.length % 2 !== 0) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.byteLength; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function uint64BE(value: number | bigint): Uint8Array {
  const big = typeof value === "bigint" ? value : BigInt(value);
  if (big < 0n || big > 0xffffffffffffffffn) {
    throw new RangeError(`uint64 out of range: ${big.toString()}`);
  }
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, big, false);
  return out;
}

function bytesToBigIntBE(bytes: Uint8Array): bigint {
  let out = 0n;
  for (let i = 0; i < bytes.byteLength; i++) {
    out = (out << 8n) | BigInt(bytes[i]!);
  }
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/**
 * Compute domain-separated BLS12-381 Proof-of-Possession digest:
 * SHA256("AlgoPay:BLS-PoP:" || genesis_hash[32] || uint64be(app_id) || pubkey_g2[96])
 */
export function computePopMessage(
  genesisHash: Uint8Array,
  appId: number | bigint,
  pubkeyG2: Uint8Array,
): Uint8Array {
  if (genesisHash.byteLength !== 32) {
    throw new Error(`genesisHash must be 32 bytes (got ${genesisHash.byteLength})`);
  }
  if (pubkeyG2.byteLength !== BLS_G2_PUBKEY_BYTES) {
    throw new Error(`pubkeyG2 must be ${BLS_G2_PUBKEY_BYTES} bytes (got ${pubkeyG2.byteLength})`);
  }
  return sha256(concatBytes(BLS_POP_DOMAIN, genesisHash, uint64BE(appId), pubkeyG2));
}

export function hashToG1(message: Uint8Array) {
  return blsShort.hash(message, BLS_SIG_DST);
}

/**
 * Verify a 48-byte compressed G1 BLS12-381 signature over `message` against a 96-byte G2 pubkey.
 */
export function verifyBlsSigG1(
  sigG1: Uint8Array,
  message: Uint8Array,
  pubkeyG2: Uint8Array,
): boolean {
  if (sigG1.byteLength !== BLS_G1_SIG_BYTES || pubkeyG2.byteLength !== BLS_G2_PUBKEY_BYTES) {
    return false;
  }
  try {
    return blsShort.verify(sigG1, hashToG1(message), pubkeyG2);
  } catch {
    return false;
  }
}

/**
 * Aggregate one or more 48-byte compressed G1 signatures into a single 48-byte compressed G1 sig.
 */
export function aggregateBlsSigsG1(sigsG1: Uint8Array[]): Uint8Array {
  if (sigsG1.length === 0) {
    throw new Error("aggregateBlsSigsG1 requires at least one signature");
  }
  for (const sig of sigsG1) {
    if (sig.byteLength !== BLS_G1_SIG_BYTES) {
      throw new Error(`Each G1 signature must be ${BLS_G1_SIG_BYTES} bytes (got ${sig.byteLength})`);
    }
  }
  return blsShort.Signature.toBytes(blsShort.aggregateSignatures(sigsG1));
}

/**
 * Aggregate one or more 96-byte compressed G2 public keys into a single 96-byte compressed G2 key.
 */
export function aggregateBlsPubkeysG2(pubkeysG2: Uint8Array[]): Uint8Array {
  if (pubkeysG2.length === 0) {
    throw new Error("aggregateBlsPubkeysG2 requires at least one public key");
  }
  for (const pk of pubkeysG2) {
    if (pk.byteLength !== BLS_G2_PUBKEY_BYTES) {
      throw new Error(`Each G2 pubkey must be ${BLS_G2_PUBKEY_BYTES} bytes (got ${pk.byteLength})`);
    }
  }
  return blsShort.aggregatePublicKeys(pubkeysG2).toBytes(true);
}

/**
 * Verify Proof-of-Possession for a BLS12-381 G2 oracle public key registration.
 */
export function verifyProofOfPossession(
  genesisHash: Uint8Array,
  appId: number | bigint,
  pubkeyG2: Uint8Array,
  popSigG1: Uint8Array,
): boolean {
  if (
    genesisHash.byteLength !== 32 ||
    pubkeyG2.byteLength !== BLS_G2_PUBKEY_BYTES ||
    popSigG1.byteLength !== BLS_G1_SIG_BYTES
  ) {
    return false;
  }
  const msg = computePopMessage(genesisHash, appId, pubkeyG2);
  return verifyBlsSigG1(popSigG1, msg, pubkeyG2);
}

export class BlsPartialSigner {
  public readonly blsIndex: number;
  public readonly publicKeyG2: Uint8Array;

  private readonly privateKey: Uint8Array;
  private cleared = false;

  constructor(opts: { privateKey: Uint8Array; blsIndex: number }) {
    if (
      !Number.isInteger(opts.blsIndex) ||
      opts.blsIndex < 0 ||
      opts.blsIndex > MAX_BLS_INDEX
    ) {
      throw new RangeError(`blsIndex must be an integer in 0..${MAX_BLS_INDEX}`);
    }
    if (opts.privateKey.byteLength !== BLS_SECRET_KEY_BYTES) {
      throw new RangeError(
        `privateKey must be ${BLS_SECRET_KEY_BYTES} bytes (got ${opts.privateKey.byteLength})`,
      );
    }
    const scalar = bytesToBigIntBE(opts.privateKey);
    if (scalar === 0n || scalar >= FR_ORDER) {
      throw new RangeError("privateKey scalar must be strictly in 1..Fr.ORDER-1");
    }

    this.blsIndex = opts.blsIndex;
    this.privateKey = new Uint8Array(opts.privateKey);
    this.publicKeyG2 = blsShort.getPublicKey(this.privateKey).toBytes(true);
  }

  static fromSeed(seed: Uint8Array, blsIndex: number): BlsPartialSigner {
    const seedCopy = new Uint8Array(seed);
    const kp = blsShort.keygen(seedCopy);
    try {
      return new BlsPartialSigner({ privateKey: kp.secretKey, blsIndex });
    } finally {
      kp.secretKey.fill(0);
      seedCopy.fill(0);
    }
  }

  /**
   * Sign a 32-byte APC-2 digest onto G1 (48 B compressed) using RFC 9380 POP DST.
   */
  signDigestG1(digest: Uint8Array): Uint8Array {
    if (this.cleared) {
      throw new Error("BlsPartialSigner key material has been zeroized");
    }
    if (digest.byteLength !== 32) {
      throw new RangeError(`digest must be 32 bytes (got ${digest.byteLength})`);
    }
    const sig = blsShort.sign(hashToG1(digest), this.privateKey);
    return blsShort.Signature.toBytes(sig);
  }

  /**
   * Sign Proof-of-Possession over SHA256("AlgoPay:BLS-PoP:" || genesis_hash || uint64be(app_id) || pubkey_g2[96]).
   */
  computeProofOfPossession(
    genesisHash: Uint8Array,
    appId: number | bigint,
    pubkeyG2: Uint8Array = this.publicKeyG2,
  ): Uint8Array {
    if (this.cleared) {
      throw new Error("BlsPartialSigner key material has been zeroized");
    }
    const msg = computePopMessage(genesisHash, appId, pubkeyG2);
    const sig = blsShort.sign(hashToG1(msg), this.privateKey);
    return blsShort.Signature.toBytes(sig);
  }

  zeroize(): void {
    this.privateKey.fill(0);
    this.cleared = true;
  }
}
