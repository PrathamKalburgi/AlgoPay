/**
 * AlgoPay Oracle SDK — Dual-Mode ProofVerifier (APC-2 + Read-Only APC-1).
 *
 * `verifyOnChain()` verifies EXCLUSIVELY via:
 *   1. `txType === "appl"`
 *   2. `applicationTransaction.applicationId === expectedAppId`
 *   3. `genesisHash === expectedGenesisHash`
 *   4. `confirmedRound > 0`
 *   5. ARC-28 `PaymentVerifiedV2` log event in `txn.logs` (selector 0x0e78889e)
 *   6. `roundTime <= event.expires_at` (when `roundTime` is present)
 * It NEVER reads `txn.note`. Legacy v1 note-based lookups live only in `verifyLegacyV1Txn()`.
 */

import { sha512_256 } from "@noble/hashes/sha2.js";
import algosdk from "algosdk";
import {
  isExpired as isApc1Expired,
  isSupportedVersion as isApc1SupportedVersion,
  verifyLegacyApc1Signature,
  type APC1Credential,
} from "./apc1.js";
import {
  SCHEME_ID,
  buildApc2Digest,
  computeKeyId,
  isAPC2Expired,
  validateAPC2Structure,
  type APC2Credential,
  type NetworkKind,
  type SchemeId,
} from "./apc2.js";
import { base64ToBytes, bytesEqual, bytesToHex, utf8Decode, utf8Encode } from "./bytes.js";
import { getKnownGenesisHashBytes } from "./networks.js";
import {
  defaultFalconBackend,
  verifySignatureForScheme,
  type FalconBackend,
} from "./signers/types.js";
import { isCompensatingAction } from "./statusReceipt.js";

const COMPENSATING_REJECT_REASON =
  "Compensating action rejected by default; pass allowCompensating: true";

const PAYMENT_VERIFIED_V2_SIGNATURE =
  "PaymentVerifiedV2(string,string,byte[3],uint64,uint64,uint64,uint8,byte[32],byte[32],uint64)";

export const PAYMENT_VERIFIED_V2_SELECTOR: Uint8Array = sha512_256(
  utf8Encode(PAYMENT_VERIFIED_V2_SIGNATURE),
).subarray(0, 4);

const PAYMENT_VERIFIED_V2_ABI = algosdk.ABIType.from(
  "(string,string,byte[3],uint64,uint64,uint64,uint8,byte[32],byte[32],uint64)",
);

export interface DecodedPaymentVerifiedV2Event {
  canonical_id: string;
  action: string;
  currency: string;
  amount_minor: bigint;
  timestamp: bigint;
  expires_at: bigint;
  scheme_id: SchemeId;
  oracle_key_id: Uint8Array;
  metadata_hash: Uint8Array;
  signer_bitmask: bigint;
}

export interface VerifyOffchainOptions {
  expectedOraclePublicKey?: Uint8Array;
  expectedOracleAddress?: string;
  expectedKeyId?: Uint8Array;
  expectedAction?: string;
  expectedAppId?: number;
  expectedGenesisHash?: Uint8Array;
  maxAgeSecs?: number;
  ignoreExpiry?: boolean;
  allowCompensating?: boolean;
  nowSecs?: number;
  falconBackend?: FalconBackend;
}

export interface VerifyOffchainResult {
  valid: boolean;
  reason?: string;
  version?: "1" | "2";
  credential?: APC2Credential | APC1Credential;
}

export interface VerifyOnChainOptions {
  expectedAppId: number | bigint;
  expectedGenesisHash?: Uint8Array;
  expectedKeyId?: Uint8Array;
  expectedAction?: string;
  expectedCurrency?: string;
  minAmountMinor?: number | bigint;
  /** Fail closed when indexer omits `roundTime` (default `true`). */
  requireRoundTime?: boolean;
  allowCompensating?: boolean;
}

export interface VerifyOnChainResult {
  valid: boolean;
  txId: string;
  reason?: string;
  confirmedRound?: bigint;
  roundTime?: number;
  event?: DecodedPaymentVerifiedV2Event;
}

export interface VerifyLegacyV1TxnResult {
  valid: boolean;
  txId: string;
  reason?: string;
  credential?: APC1Credential;
}

function toBytes(value: Uint8Array | string): Uint8Array {
  return value instanceof Uint8Array ? value : base64ToBytes(value);
}

/**
 * Decode an ARC-28 `PaymentVerifiedV2` log entry. Returns `null` if selector does not match.
 */
export function decodePaymentVerifiedV2Log(
  rawLog: Uint8Array | string,
): DecodedPaymentVerifiedV2Event | null {
  const bytes = toBytes(rawLog);
  if (bytes.byteLength < 4) return null;
  if (!bytesEqual(bytes.subarray(0, 4), PAYMENT_VERIFIED_V2_SELECTOR)) return null;

  // Use `.slice(4)` (not `.subarray(4)`) so `byteOffset === 0` for algosdk v3's ABI decoder.
  const decoded = PAYMENT_VERIFIED_V2_ABI.decode(bytes.slice(4)) as [
    string,
    string,
    Uint8Array | number[],
    bigint,
    bigint,
    bigint,
    bigint | number,
    Uint8Array | number[],
    Uint8Array | number[],
    bigint,
  ];

  return {
    canonical_id: decoded[0],
    action: decoded[1],
    currency: utf8Decode(Uint8Array.from(decoded[2])),
    amount_minor: BigInt(decoded[3]),
    timestamp: BigInt(decoded[4]),
    expires_at: BigInt(decoded[5]),
    scheme_id: Number(decoded[6]) as SchemeId,
    oracle_key_id: Uint8Array.from(decoded[7]),
    metadata_hash: Uint8Array.from(decoded[8]),
    signer_bitmask: BigInt(decoded[9]),
  };
}

export class ProofVerifier {
  private readonly indexer?: algosdk.Indexer;
  private readonly network: NetworkKind;
  private readonly falconBackend: FalconBackend;

  constructor(opts: {
    indexer?: algosdk.Indexer;
    network?: NetworkKind;
    falconBackend?: FalconBackend;
  } = {}) {
    this.indexer = opts.indexer;
    this.network = opts.network ?? "testnet";
    this.falconBackend = opts.falconBackend ?? defaultFalconBackend;
  }

  /**
   * Verify an APC-2 (preferred) or legacy read-only APC-1 credential off-chain.
   */
  verifyOffchain(cred: unknown, opts: VerifyOffchainOptions = {}): VerifyOffchainResult {
    if (!cred || typeof cred !== "object" || Array.isArray(cred)) {
      return { valid: false, reason: "credential must be an object" };
    }
    const raw = cred as Record<string, unknown>;
    if (
      raw.receipt_version !== undefined ||
      raw.previous_receipt_hash !== undefined ||
      raw.payment_state !== undefined ||
      raw.signature_b64 !== undefined
    ) {
      return {
        valid: false,
        reason: "Status receipts are not APC credentials and cannot be verified with verifyOffchain()",
      };
    }
    const version = raw.apc !== undefined ? String(raw.apc) : "1";

    if (version === "2") {
      return this._verifyApc2Offchain(cred, opts);
    }
    if (isApc1SupportedVersion({ apc: version })) {
      return this._verifyApc1Offchain(cred as APC1Credential, opts);
    }
    return { valid: false, reason: `unsupported APC version: "${version}"` };
  }

  private _verifyApc2Offchain(cred: unknown, opts: VerifyOffchainOptions): VerifyOffchainResult {
    const struct = validateAPC2Structure(cred);
    if (!struct.valid) {
      return { valid: false, reason: `invalid APC-2 structure: ${struct.errors.join("; ")}` };
    }
    const c = cred as APC2Credential;

    if (!opts.allowCompensating && isCompensatingAction(c.action)) {
      return { valid: false, reason: COMPENSATING_REJECT_REASON };
    }

    if (c.provider !== "unknown" && !c.canonical_id.startsWith(`${c.provider}:`)) {
      return {
        valid: false,
        reason: `canonical_id "${c.canonical_id}" does not match provider "${c.provider}"`,
      };
    }

    if (!opts.ignoreExpiry && isAPC2Expired(c, opts.nowSecs)) {
      return { valid: false, reason: `APC-2 proof expired at ${c.expires_at}` };
    }

    if (opts.expectedAppId !== undefined && c.app_id !== opts.expectedAppId) {
      return {
        valid: false,
        reason: `app_id mismatch: expected ${opts.expectedAppId}, got ${c.app_id}`,
      };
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

    if (opts.expectedGenesisHash && !bytesEqual(genesisHash, opts.expectedGenesisHash)) {
      return { valid: false, reason: "genesis_hash mismatch" };
    }

    const expectedKeyId =
      opts.expectedKeyId ??
      (opts.expectedOraclePublicKey && c.scheme_id !== SCHEME_ID.BLS_QUORUM
        ? computeKeyId(c.scheme_id, opts.expectedOraclePublicKey)
        : undefined);
    if (expectedKeyId && !bytesEqual(keyId, expectedKeyId)) {
      return {
        valid: false,
        reason: `oracle_key_id mismatch: expected ${bytesToHex(expectedKeyId)}`,
      };
    }

    if (opts.expectedAction && c.action !== opts.expectedAction) {
      return {
        valid: false,
        reason: `action mismatch: expected "${opts.expectedAction}", got "${c.action}"`,
      };
    }

    if (!opts.expectedOraclePublicKey) {
      return {
        valid: false,
        reason: "expectedOraclePublicKey is required to verify APC-2 signature off-chain",
      };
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
      opts.expectedOraclePublicKey,
      signature,
      opts.falconBackend,
    );
    if (!sigOk) {
      return { valid: false, reason: `signature verification failed for scheme ${c.scheme_id}` };
    }

    return { valid: true, version: "2", credential: c };
  }

  private _verifyApc1Offchain(
    cred: APC1Credential,
    opts: VerifyOffchainOptions,
  ): VerifyOffchainResult {
    const required = [
      "payment_id",
      "canonical_id",
      "amount",
      "currency",
      "action",
      "timestamp",
      "app_id",
      "oracle_address",
      "signature",
    ] as const;
    for (const f of required) {
      if (cred[f] == null) return { valid: false, reason: `missing required field: ${f}` };
    }

    if (!opts.allowCompensating && isCompensatingAction(cred.action)) {
      return { valid: false, reason: COMPENSATING_REJECT_REASON };
    }

    if (cred.provider && cred.provider !== "unknown") {
      if (!cred.canonical_id.startsWith(`${cred.provider}:`)) {
        return {
          valid: false,
          reason: `canonical_id "${cred.canonical_id}" does not match provider "${cred.provider}"`,
        };
      }
    }

    if (!opts.ignoreExpiry) {
      const maxAge = opts.maxAgeSecs ?? 300;
      if (isApc1Expired(cred, maxAge)) {
        const age = Math.floor(Date.now() / 1000) - cred.timestamp;
        return { valid: false, reason: `proof expired — age ${age}s exceeds maximum ${maxAge}s` };
      }
    }

    if (opts.expectedOracleAddress && cred.oracle_address !== opts.expectedOracleAddress) {
      return {
        valid: false,
        reason: `oracle address mismatch: expected ${opts.expectedOracleAddress}`,
      };
    }

    if (opts.expectedAction && cred.action !== opts.expectedAction) {
      return {
        valid: false,
        reason: `action mismatch: expected "${opts.expectedAction}", got "${cred.action}"`,
      };
    }

    if (!verifyLegacyApc1Signature(cred, opts.expectedOraclePublicKey)) {
      return { valid: false, reason: "Ed25519 legacy APC-1 signature verification failed" };
    }

    return { valid: true, version: "1", credential: cred };
  }

  /**
   * Verify a confirmed AlgoPayOracleV2 transaction strictly via ARC-28 `PaymentVerifiedV2` logs.
   * NEVER reads or trusts `txn.note`.
   */
  async verifyOnChain(txId: string, opts: VerifyOnChainOptions): Promise<VerifyOnChainResult> {
    if (!this.indexer) {
      return { valid: false, txId, reason: "indexer not configured" };
    }
    if (opts.expectedAppId === undefined || opts.expectedAppId === null) {
      return { valid: false, txId, reason: "expectedAppId is required" };
    }

    let txn: Record<string, unknown>;
    try {
      const info = (await this.indexer.lookupTransactionByID(txId).do()) as unknown as {
        transaction?: Record<string, unknown>;
      };
      if (!info.transaction) {
        return { valid: false, txId, reason: "transaction not found" };
      }
      txn = info.transaction;
    } catch (err) {
      return {
        valid: false,
        txId,
        reason: `indexer lookup failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    // 1. Must be an application call (`appl`).
    const txType = txn.txType ?? txn["tx-type"];
    if (txType !== "appl") {
      return {
        valid: false,
        txId,
        reason: `expected transaction type "appl", got "${String(txType)}"`,
      };
    }

    // 2. Must be confirmed (`confirmedRound > 0`).
    const rawRound = txn.confirmedRound ?? txn["confirmed-round"] ?? 0;
    const confirmedRound = BigInt(rawRound as bigint | number | string);
    if (confirmedRound <= 0n) {
      return { valid: false, txId, reason: "transaction is not confirmed" };
    }

    // 3. Must target expected `applicationId`.
    const appTxn = (txn.applicationTransaction ?? txn["application-transaction"] ?? {}) as Record<
      string,
      unknown
    >;
    const rawAppId = appTxn.applicationId ?? appTxn["application-id"];
    if (rawAppId === undefined || rawAppId === null) {
      return { valid: false, txId, reason: "missing applicationId on appl transaction" };
    }
    if (BigInt(rawAppId as bigint | number | string) !== BigInt(opts.expectedAppId)) {
      return {
        valid: false,
        txId,
        reason: `applicationId mismatch: expected ${opts.expectedAppId}, got ${String(rawAppId)}`,
      };
    }

    // 4. Must match expected `genesisHash` (explicit opt or known network hash).
    const expectedGenesis =
      opts.expectedGenesisHash ?? getKnownGenesisHashBytes(this.network) ?? undefined;
    if (expectedGenesis) {
      const rawGh = txn.genesisHash ?? txn["genesis-hash"];
      if (!rawGh) {
        return { valid: false, txId, reason: "transaction missing genesisHash" };
      }
      const actualGh = toBytes(rawGh as Uint8Array | string);
      if (!bytesEqual(actualGh, expectedGenesis)) {
        return { valid: false, txId, reason: "genesisHash mismatch" };
      }
    }

    // 5. Decode ARC-28 `PaymentVerifiedV2` log event (IGNORE txn.note!).
    const logs = (txn.logs ?? []) as Array<Uint8Array | string>;
    let event: DecodedPaymentVerifiedV2Event | null = null;
    for (const logEntry of logs) {
      try {
        const parsed = decodePaymentVerifiedV2Log(logEntry);
        if (parsed) {
          event = parsed;
          break;
        }
      } catch {
        // Ignore non-matching / malformed unrelated logs.
      }
    }

    if (!event) {
      return { valid: false, txId, reason: "PaymentVerifiedV2 ARC-28 event not found in txn.logs" };
    }

    if (!opts.allowCompensating && isCompensatingAction(event.action)) {
      return { valid: false, txId, reason: COMPENSATING_REJECT_REASON };
    }

    // 6. Verify block `roundTime <= event.expires_at` (fail closed when omitted unless disabled).
    const rawRoundTime = txn.roundTime ?? txn["round-time"];
    const roundTime =
      rawRoundTime !== undefined && rawRoundTime !== null ? Number(rawRoundTime) : undefined;
    if (roundTime === undefined || !Number.isFinite(roundTime)) {
      if (opts.requireRoundTime !== false) {
        return {
          valid: false,
          txId,
          reason: "transaction missing roundTime required to verify expiry",
        };
      }
    } else if (BigInt(roundTime) > event.expires_at) {
      return {
        valid: false,
        txId,
        reason: `transaction roundTime ${roundTime} exceeds event expires_at ${event.expires_at}`,
      };
    }

    // 7. Optional caller filters.
    if (opts.expectedKeyId && !bytesEqual(event.oracle_key_id, opts.expectedKeyId)) {
      return { valid: false, txId, reason: "oracle_key_id mismatch" };
    }
    if (opts.expectedAction && event.action !== opts.expectedAction) {
      return {
        valid: false,
        txId,
        reason: `action mismatch: expected "${opts.expectedAction}", got "${event.action}"`,
      };
    }
    if (opts.expectedCurrency && event.currency !== opts.expectedCurrency.toUpperCase()) {
      return {
        valid: false,
        txId,
        reason: `currency mismatch: expected "${opts.expectedCurrency.toUpperCase()}", got "${event.currency}"`,
      };
    }
    if (opts.minAmountMinor !== undefined && event.amount_minor < BigInt(opts.minAmountMinor)) {
      return {
        valid: false,
        txId,
        reason: `amount_minor ${event.amount_minor} below required minimum ${opts.minAmountMinor}`,
      };
    }

    return {
      valid: true,
      txId,
      confirmedRound,
      roundTime,
      event,
    };
  }

  /**
   * Separate opt-in helper for historical v1.x note-based APC-1 audits.
   */
  async verifyLegacyV1Txn(
    txId: string,
    opts: VerifyOffchainOptions = {},
  ): Promise<VerifyLegacyV1TxnResult> {
    if (!this.indexer) {
      return { valid: false, txId, reason: "indexer not configured" };
    }
    let txn: Record<string, unknown>;
    try {
      const info = (await this.indexer.lookupTransactionByID(txId).do()) as unknown as {
        transaction?: Record<string, unknown>;
      };
      if (!info.transaction?.note) {
        return { valid: false, txId, reason: "transaction not found or has no note field" };
      }
      txn = info.transaction;
    } catch (err) {
      return {
        valid: false,
        txId,
        reason: `indexer lookup failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    let proof: APC1Credential;
    try {
      proof = JSON.parse(utf8Decode(toBytes(txn.note as Uint8Array | string))) as APC1Credential;
    } catch {
      return { valid: false, txId, reason: "note field is not valid JSON" };
    }

    const result = this._verifyApc1Offchain(proof, { ...opts, ignoreExpiry: opts.ignoreExpiry ?? true });
    return {
      valid: result.valid,
      txId,
      reason: result.reason,
      credential: result.valid ? proof : undefined,
    };
  }

  async verifyBatch(txIds: string[], opts: VerifyOnChainOptions): Promise<VerifyOnChainResult[]> {
    return Promise.all(txIds.map((id) => this.verifyOnChain(id, opts)));
  }
}
