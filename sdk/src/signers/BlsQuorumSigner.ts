/**
 * BLS12-381 t-of-n multi-oracle quorum signer (`scheme_id = 0x03`).
 *
 * Calls mTLS-authenticated `oracle-node` endpoints (`POST /sign`), verifies every
 * returned partial G1 signature locally against `pubkeyMap`, aggregates `threshold`
 * valid distinct partial signatures into a 48-byte compressed G1 signature, and
 * tracks exact 64-bit `signerBitmask` as `bigint` (serialize via `.toString()`).
 */

import { bls12_381 } from "@noble/curves/bls12-381.js";
import { BLS_G1_SIG_BYTES, BLS_G2_PUBKEY_BYTES, SCHEME_ID } from "../apc2.js";
import { bytesEqual, hexToBytes } from "../bytes.js";
import { AlgoPayError, ConfigError } from "../errors.js";
import type { OracleSigner } from "./types.js";

export const BLS_SIG_DST = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_POP_";
export const MAX_BLS_INDEX = 63;

const blsShort = bls12_381.shortSignatures;
const HEX_RE = /^[0-9a-f]+$/i;

export interface BlsQuorumEndpoint {
  url: string;
  blsIndex?: number;
}

export type BlsEndpointInput = string | BlsQuorumEndpoint;

export type BlsPubkeyMapInput = ReadonlyMap<number, Uint8Array> | Record<number, Uint8Array>;

export interface BlsQuorumSignerConfig {
  endpoints: BlsEndpointInput[];
  threshold: number;
  pubkeyMap: BlsPubkeyMapInput;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface BlsQuorumSignResult {
  signature: Uint8Array;
  signerBitmask: bigint;
  signerIndices: number[];
}

interface PartialSignResponse {
  bls_index?: unknown;
  pubkey_g2_hex?: unknown;
  sig_g1_hex?: unknown;
}

function normalizePubkeyMap(input: BlsPubkeyMapInput): Map<number, Uint8Array> {
  const entries: Array<[number, Uint8Array]> =
    input instanceof Map
      ? Array.from(input.entries())
      : Object.entries(input).map(([k, v]) => [Number(k), v]);

  const map = new Map<number, Uint8Array>();
  for (const [idx, pk] of entries) {
    if (!Number.isInteger(idx) || idx < 0 || idx > MAX_BLS_INDEX) {
      throw new ConfigError(
        `BlsQuorumSigner: pubkeyMap index must be an integer in 0..${MAX_BLS_INDEX} (got ${idx})`,
      );
    }
    if (!(pk instanceof Uint8Array) || pk.byteLength !== BLS_G2_PUBKEY_BYTES) {
      throw new ConfigError(
        `BlsQuorumSigner: pubkeyMap[${idx}] must be ${BLS_G2_PUBKEY_BYTES} bytes`,
      );
    }
    map.set(idx, new Uint8Array(pk));
  }
  return map;
}

function bytesToHexLocal(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function normalizeSignUrl(endpoint: BlsEndpointInput): string {
  const raw = typeof endpoint === "string" ? endpoint : endpoint.url;
  const trimmed = raw.replace(/\/+$/, "");
  return trimmed.endsWith("/sign") ? trimmed : `${trimmed}/sign`;
}

/**
 * Verify a 48-byte compressed G1 BLS12-381 signature over `digest` using RFC 9380 POP DST.
 */
export function verifyBlsQuorumSignature(
  digest: Uint8Array,
  pubkeyG2: Uint8Array,
  signatureG1: Uint8Array,
): boolean {
  if (
    digest.byteLength !== 32 ||
    pubkeyG2.byteLength !== BLS_G2_PUBKEY_BYTES ||
    signatureG1.byteLength !== BLS_G1_SIG_BYTES
  ) {
    return false;
  }
  try {
    return blsShort.verify(signatureG1, blsShort.hash(digest, BLS_SIG_DST), pubkeyG2);
  } catch {
    return false;
  }
}

export class BlsQuorumSigner implements OracleSigner {
  public readonly schemeId = SCHEME_ID.BLS_QUORUM;
  /** Emitted `PaymentVerifiedV2.oracle_key_id` is 32 zero bytes for BLS quorum; `signerBitmask` identifies signers. */
  public readonly keyId: Uint8Array = new Uint8Array(32);
  /** Compressed 96-byte G2 aggregate of all configured pubkeys in `pubkeyMap`. */
  public readonly publicKey: Uint8Array;
  public readonly threshold: number;

  private readonly endpoints: BlsEndpointInput[];
  private readonly pubkeyMap: Map<number, Uint8Array>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private _signerBitmask: bigint = 0n;

  constructor(config: BlsQuorumSignerConfig) {
    if (!Array.isArray(config.endpoints) || config.endpoints.length === 0) {
      throw new ConfigError("BlsQuorumSigner: at least one endpoint is required");
    }
    this.pubkeyMap = normalizePubkeyMap(config.pubkeyMap);
    if (
      !Number.isInteger(config.threshold) ||
      config.threshold < 1 ||
      config.threshold > MAX_BLS_INDEX + 1
    ) {
      throw new ConfigError(
        `BlsQuorumSigner: threshold must be an integer in 1..${MAX_BLS_INDEX + 1}`,
      );
    }
    if (config.threshold > config.endpoints.length) {
      throw new ConfigError(
        `BlsQuorumSigner: threshold (${config.threshold}) exceeds endpoint count (${config.endpoints.length})`,
      );
    }
    if (config.threshold > this.pubkeyMap.size) {
      throw new ConfigError(
        `BlsQuorumSigner: threshold (${config.threshold}) exceeds pubkeyMap size (${this.pubkeyMap.size})`,
      );
    }
    this.endpoints = config.endpoints.slice();
    this.threshold = config.threshold;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = config.timeoutMs ?? 5_000;

    const sortedKeys = Array.from(this.pubkeyMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, pk]) => pk);
    this.publicKey = blsShort.aggregatePublicKeys(sortedKeys).toBytes(true);
  }

  /** Exact 64-bit signer bitmask from the most recent `signDigest()` call. */
  get signerBitmask(): bigint {
    return this._signerBitmask;
  }

  /**
   * Collect and verify partial G1 signatures concurrently, aggregate `threshold` valid
   * distinct signatures, and return exact `{ signature, signerBitmask, signerIndices }`.
   */
  async signDigestWithQuorum(digest: Uint8Array): Promise<BlsQuorumSignResult> {
    if (digest.byteLength !== 32) {
      throw new ConfigError(`BlsQuorumSigner: digest must be 32 bytes (got ${digest.byteLength})`);
    }
    const digestHex = bytesToHexLocal(digest);
    const hashedMsg = blsShort.hash(digest, BLS_SIG_DST);

    const results = await Promise.allSettled(
      this.endpoints.map(async (endpoint) => {
        const url = normalizeSignUrl(endpoint);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
          const res = await this.fetchImpl(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ digest_hex: digestHex }),
            signal: controller.signal,
          });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          const data = (await res.json()) as PartialSignResponse;
          const blsIndex = data.bls_index;
          if (
            typeof blsIndex !== "number" ||
            !Number.isInteger(blsIndex) ||
            blsIndex < 0 ||
            blsIndex > MAX_BLS_INDEX
          ) {
            throw new Error("Invalid bls_index in response");
          }
          if (
            typeof endpoint !== "string" &&
            endpoint.blsIndex !== undefined &&
            endpoint.blsIndex !== blsIndex
          ) {
            throw new Error("Response bls_index does not match configured endpoint");
          }
          const expectedPk = this.pubkeyMap.get(blsIndex);
          if (!expectedPk) {
            throw new Error(`Unknown bls_index ${blsIndex}`);
          }
          if (typeof data.pubkey_g2_hex === "string") {
            if (
              !HEX_RE.test(data.pubkey_g2_hex) ||
              data.pubkey_g2_hex.length !== BLS_G2_PUBKEY_BYTES * 2 ||
              !bytesEqual(hexToBytes(data.pubkey_g2_hex), expectedPk)
            ) {
              throw new Error(`Pubkey mismatch for bls_index ${blsIndex}`);
            }
          }
          if (
            typeof data.sig_g1_hex !== "string" ||
            !HEX_RE.test(data.sig_g1_hex) ||
            data.sig_g1_hex.length !== BLS_G1_SIG_BYTES * 2
          ) {
            throw new Error("Invalid sig_g1_hex in response");
          }
          const sigBytes = hexToBytes(data.sig_g1_hex);
          if (!blsShort.verify(sigBytes, hashedMsg, expectedPk)) {
            throw new Error(`Invalid BLS partial signature from index ${blsIndex}`);
          }
          return { blsIndex, sigBytes, pubkeyG2: expectedPk };
        } finally {
          clearTimeout(timer);
        }
      }),
    );

    const seen = new Set<number>();
    const valid: Array<{ blsIndex: number; sigBytes: Uint8Array; pubkeyG2: Uint8Array }> = [];
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      if (seen.has(r.value.blsIndex)) continue;
      seen.add(r.value.blsIndex);
      valid.push(r.value);
    }

    if (valid.length < this.threshold) {
      throw new AlgoPayError(
        `BLS quorum failed: collected ${valid.length} of ${this.threshold} required valid partial signatures`,
        "BLS_QUORUM_INSUFFICIENT",
      );
    }

    // Deterministic ordering by blsIndex before selecting `threshold` signers.
    valid.sort((a, b) => a.blsIndex - b.blsIndex);
    const chosen = valid.slice(0, this.threshold);

    const aggSig = blsShort.Signature.toBytes(
      blsShort.aggregateSignatures(chosen.map((c) => c.sigBytes)),
    );
    const aggPk = blsShort.aggregatePublicKeys(chosen.map((c) => c.pubkeyG2));
    if (!blsShort.verify(aggSig, hashedMsg, aggPk)) {
      throw new AlgoPayError(
        "BLS quorum aggregation failed local pairing verification",
        "BLS_QUORUM_AGGREGATE_INVALID",
      );
    }

    let bitmask = 0n;
    const signerIndices: number[] = [];
    for (const c of chosen) {
      bitmask |= 1n << BigInt(c.blsIndex);
      signerIndices.push(c.blsIndex);
    }

    return {
      signature: aggSig,
      signerBitmask: bitmask,
      signerIndices,
    };
  }

  async signDigest(digest: Uint8Array): Promise<Uint8Array> {
    const result = await this.signDigestWithQuorum(digest);
    this._signerBitmask = result.signerBitmask;
    return result.signature;
  }
}
