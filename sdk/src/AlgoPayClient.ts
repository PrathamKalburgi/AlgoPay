/**
 * AlgoPay Oracle SDK — AlgoPayClient v2
 *
 * Wraps the generated ARC-56 `AlgoPayOracleV2Client` with:
 *   - Decoupled fee-payer / submitter (`isFalconAccount ? 3_000n : max(minFee, 1_000n)` + `opUpCount * minFee`)
 *   - Mandatory `appId` (anchor mode removed in v2)
 *   - 60 s cached `getPolicy(currency, action)`
 *   - Exact OpUp simulation + auto-prepended MBR delta `Payment` when headroom is short
 *   - Compact `< 200 B` `txn.note` header (never full signature or APC-2 JSON)
 *   - Automatic forwarding of `expectedAppId` + `genesisHash` in `verifyProof()`
 */

import { AlgorandClient, microAlgo } from "@algorandfoundation/algokit-utils";
import { sha256 } from "@noble/hashes/sha2.js";
import algosdk, { type TransactionSigner } from "algosdk";
import {
  SCHEME_ID,
  buildCompactNoteHeader,
  computeLockHash,
  type APC2Credential,
  type NetworkKind,
} from "./apc2.js";
import { concatBytes, utf8Encode } from "./bytes.js";
import {
  AlgoPayError,
  AmountAboveMaximumError,
  ConfigError,
  InsufficientAmountError,
  InvalidSignatureError,
  OracleNotRegisteredError,
  OracleRevokedError,
  PolicyError,
  ProofExpiredError,
  ReplayError,
  SchemeNotAllowedError,
} from "./errors.js";
import {
  AlgoPayOracleV2Client,
  type PaymentPolicy as GeneratedPaymentPolicy,
} from "./generated/AlgoPayOracleV2Client.js";
import {
  NETWORKS,
  createFailoverClients,
  getKnownGenesisHashBytes,
  type FailoverOptions,
} from "./networks.js";
import {
  ProofVerifier,
  type VerifyOffchainOptions,
  type VerifyOnChainOptions,
  type VerifyOnChainResult,
} from "./ProofVerifier.js";
import {
  defaultFalconBackend,
  signPaymentCredential,
  type FalconBackend,
  type OracleSigner,
} from "./signers/index.js";
import {
  signStatusReceipt as signStatusReceiptWithSigner,
  type SettlementStatusReceipt,
  type SignStatusReceiptInput,
} from "./statusReceipt.js";
import { validatePaymentEvent, type PaymentEventV2, type PaymentEventV2Input } from "./validate.js";

export const LOCK_MBR_MICROALGO = 19_300n;
export const POLICY_MBR_MICROALGO = 34_100n;
export const DEFAULT_POLICY_CACHE_TTL_MS = 60_000;
export const DEFAULT_PROOF_TTL_SECS = 300;
export const FALCON_BASE_FEE_MICROALGO = 3_000n;
export const ED25519_BASE_FEE_MICROALGO = 1_000n;

const ORACLE_BOX_PREFIX = utf8Encode("o:");
const LOCK_BOX_PREFIX = utf8Encode("r:");
const POLICY_BOX_PREFIX = utf8Encode("p:");
const WILDCARD_ACTION_HASH = sha256(utf8Encode("*"));

export interface FeePayer {
  addr: string;
  transactionSigner: TransactionSigner;
  isFalconAccount?: boolean;
}

export type PaymentPolicyV2 = GeneratedPaymentPolicy;

export interface CommitOptions {
  ttlSecs?: number;
  metadataHash?: Uint8Array;
  simulateOnly?: boolean;
  includeCompactNote?: boolean;
}

export interface CommitResultV2 {
  txId: string;
  credential: APC2Credential;
  explorerUrl: string;
  prunableAfter: bigint;
  opUpCount: number;
  mbrFundedMicroAlgo: bigint;
  feeMicroAlgo: bigint;
}

export interface PruneResult {
  txId: string | null;
  deleted: bigint;
}

export interface AlgoPayClientBaseConfig {
  signer: OracleSigner;
  network?: NetworkKind;
  algod?: algosdk.Algodv2;
  indexer?: algosdk.Indexer;
  explorerBase?: string;
  genesisHash?: Uint8Array;
  policyCacheTtlMs?: number;
  failover?: FailoverOptions;
  falconBackend?: FalconBackend;
  /** Internal / test injection hooks */
  appClient?: AlgoPayOracleV2Client;
  composerFactory?: () => ReturnType<AlgorandClient["newGroup"]>;
}

export type AlgoPayClientConfig =
  | (AlgoPayClientBaseConfig & {
      anchoringEnabled?: true;
      feePayer: FeePayer;
      appId: number;
    })
  | (AlgoPayClientBaseConfig & {
      anchoringEnabled: false;
      feePayer?: FeePayer;
      appId?: number | null;
    });

/**
 * Compute Algorand v5 outer txn fee for `verify_payment`:
 *   senderBaseFee = isFalconAccount ? 3_000n : max(minFee, 1_000n)
 *   outerFee      = senderBaseFee + (opUpCount * minFee)
 */
export function computeVerifyFee(opts: {
  minFee: bigint;
  opUpCount: number;
  isFalconAccount?: boolean;
}): bigint {
  const effectiveMinFee = opts.minFee > ED25519_BASE_FEE_MICROALGO ? opts.minFee : ED25519_BASE_FEE_MICROALGO;
  const senderBaseFee = opts.isFalconAccount ? FALCON_BASE_FEE_MICROALGO : effectiveMinFee;
  return senderBaseFee + BigInt(Math.max(0, opts.opUpCount)) * effectiveMinFee;
}

/**
 * Map contract assertion messages from `AlgoPayOracleV2` into typed SDK errors.
 */
export function mapContractError(
  err: unknown,
  context: { canonicalId?: string; keyIdHex?: string; schemeId?: number; amountMinor?: number } = {},
): Error {
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();

  if (lower.includes("oracle not found")) {
    return new OracleNotRegisteredError(context.keyIdHex ?? "unknown");
  }
  if (lower.includes("oracle not active")) {
    return new OracleRevokedError(context.keyIdHex ?? "unknown");
  }
  if (lower.includes("payment already processed")) {
    return new ReplayError(context.canonicalId ?? "unknown");
  }
  if (lower.includes("proof expired") || lower.includes("expires_at must exceed")) {
    return new ProofExpiredError(0, 0, msg);
  }
  if (lower.includes("amount below minimum")) {
    return new InsufficientAmountError(context.amountMinor ?? 0, 0);
  }
  if (lower.includes("amount above maximum")) {
    return new AmountAboveMaximumError(context.amountMinor ?? 0, 0);
  }
  if (
    lower.includes("policy not found") ||
    lower.includes("policy disabled") ||
    lower.includes("ttl exceeds policy max") ||
    lower.includes("wildcard action reserved")
  ) {
    return new PolicyError(msg);
  }
  if (lower.includes("scheme not allowed") || lower.includes("hybrid or quorum scheme required")) {
    return new SchemeNotAllowedError(context.schemeId ?? 0, msg);
  }
  if (lower.includes("invalid oracle signature")) {
    return new InvalidSignatureError(msg);
  }
  return err instanceof Error ? err : new AlgoPayError(msg);
}

/**
 * Compute the 4 exact box references needed by `verify_payment`.
 */
export function buildVerifyPaymentBoxRefs(params: {
  appId: bigint;
  oracleKeyId: Uint8Array;
  canonicalId: string;
  currency: string;
  action: string;
}): Array<{ appId: bigint; name: Uint8Array }> {
  const currencyBytes = utf8Encode(params.currency.toUpperCase());
  const actionHash = sha256(utf8Encode(params.action));
  return [
    { appId: params.appId, name: concatBytes(ORACLE_BOX_PREFIX, params.oracleKeyId) },
    { appId: params.appId, name: concatBytes(LOCK_BOX_PREFIX, computeLockHash(params.canonicalId)) },
    { appId: params.appId, name: concatBytes(POLICY_BOX_PREFIX, currencyBytes, actionHash) },
    { appId: params.appId, name: concatBytes(POLICY_BOX_PREFIX, currencyBytes, WILDCARD_ACTION_HASH) },
  ];
}

function schemeBit(schemeId: number): number {
  return 1 << (schemeId - 1);
}

export class AlgoPayClient {
  public readonly isAnchoringEnabled: boolean;
  public readonly network: NetworkKind;
  public readonly appId: number | null;
  public readonly signer: OracleSigner;
  public readonly feePayer?: FeePayer;
  public readonly algod?: algosdk.Algodv2;
  public readonly indexer?: algosdk.Indexer;
  public readonly explorerBase: string;
  public readonly verifier: ProofVerifier;

  private readonly algorand?: AlgorandClient;
  private readonly appClient?: AlgoPayOracleV2Client;
  private readonly composerFactory?: () => ReturnType<AlgorandClient["newGroup"]>;
  private readonly policyCacheTtlMs: number;
  private readonly policyCache = new Map<string, { policy: PaymentPolicyV2; fetchedAt: number }>();
  private genesisHashCache: Uint8Array | null;

  constructor(config: AlgoPayClientConfig) {
    if (!config.signer) throw new ConfigError("AlgoPayClient: signer is required");

    const anchoringEnabled = config.anchoringEnabled ?? true;
    this.isAnchoringEnabled = anchoringEnabled;
    this.network = config.network ?? "testnet";
    this.signer = config.signer;
    this.feePayer = config.feePayer;
    this.policyCacheTtlMs = config.policyCacheTtlMs ?? DEFAULT_POLICY_CACHE_TTL_MS;
    this.genesisHashCache = config.genesisHash
      ? new Uint8Array(config.genesisHash)
      : getKnownGenesisHashBytes(this.network);
    this.composerFactory = config.composerFactory;

    if (!anchoringEnabled) {
      this.appId =
        typeof config.appId === "number" && Number.isSafeInteger(config.appId) && config.appId > 0
          ? config.appId
          : null;
      this.algod = config.algod;
      this.indexer = config.indexer;
      this.explorerBase = config.explorerBase ?? NETWORKS[this.network]?.explorerBase ?? "";
      this.verifier = new ProofVerifier({
        indexer: this.indexer,
        network: this.network,
        falconBackend: config.falconBackend ?? defaultFalconBackend,
      });
      return;
    }

    if (!config.feePayer?.addr || !config.feePayer?.transactionSigner) {
      throw new ConfigError("AlgoPayClient: feePayer { addr, transactionSigner } is required");
    }
    if (
      typeof config.appId !== "number" ||
      !Number.isSafeInteger(config.appId) ||
      config.appId <= 0
    ) {
      throw new ConfigError(
        "AlgoPayClient: positive integer appId is required (anchor mode was removed in v2)",
      );
    }

    this.appId = config.appId;

    if (config.algod && config.indexer) {
      this.algod = config.algod;
      this.indexer = config.indexer;
      this.explorerBase = config.explorerBase ?? NETWORKS[this.network]?.explorerBase ?? "";
    } else {
      const clients = createFailoverClients(this.network, config.failover);
      this.algod = config.algod ?? clients.algod;
      this.indexer = config.indexer ?? clients.indexer;
      this.explorerBase = config.explorerBase ?? clients.config.explorerBase;
    }

    this.verifier = new ProofVerifier({
      indexer: this.indexer,
      network: this.network,
      falconBackend: config.falconBackend ?? defaultFalconBackend,
    });

    if (config.appClient) {
      this.appClient = config.appClient;
    } else {
      this.algorand = AlgorandClient.fromClients({
        algod: this.algod,
        indexer: this.indexer,
      });
      this.algorand.setDefaultSigner(config.feePayer.transactionSigner);
      this.appClient = this.algorand.client.getTypedAppClientById(AlgoPayOracleV2Client, {
        appId: BigInt(this.appId),
        defaultSender: config.feePayer.addr,
        defaultSigner: config.feePayer.transactionSigner,
      });
    }
  }

  private requireAnchored(): {
    appId: number;
    feePayer: FeePayer;
    algod: algosdk.Algodv2;
    appClient: AlgoPayOracleV2Client;
  } {
    if (
      !this.isAnchoringEnabled ||
      this.appId === null ||
      !this.feePayer ||
      !this.algod ||
      !this.appClient
    ) {
      throw new ConfigError("AlgoPayClient: on-chain anchoring is disabled (anchoringEnabled: false)");
    }
    return {
      appId: this.appId,
      feePayer: this.feePayer,
      algod: this.algod,
      appClient: this.appClient,
    };
  }

  /**
   * Sign a domain-separated `SettlementStatusReceipt` (`AlgoPay:StatusReceipt:v1:`).
   * Works in both off-chain-only (`anchoringEnabled: false`) and anchored modes.
   */
  async signStatusReceipt(input: SignStatusReceiptInput): Promise<SettlementStatusReceipt> {
    return signStatusReceiptWithSigner(this.signer, input);
  }

  private async resolveGenesisHash(): Promise<Uint8Array> {
    if (this.genesisHashCache) return this.genesisHashCache;
    const { algod } = this.requireAnchored();
    const sp = await algod.getTransactionParams().do();
    const gh = sp.genesisHash;
    if (!gh || gh.byteLength !== 32) {
      throw new ConfigError("AlgoPayClient: could not resolve 32-byte genesisHash from algod");
    }
    this.genesisHashCache = new Uint8Array(gh);
    return this.genesisHashCache;
  }

  /**
   * Read (and cache for `policyCacheTtlMs`, default 60 s) the resolved PaymentPolicy.
   */
  async getPolicy(currency: string, action: string): Promise<PaymentPolicyV2> {
    const { appClient, feePayer } = this.requireAnchored();
    const normCurrency = currency.toUpperCase();
    const cacheKey = `${normCurrency}:${action}`;
    const cached = this.policyCache.get(cacheKey);
    const now = Date.now();
    if (cached && now - cached.fetchedAt < this.policyCacheTtlMs) {
      return cached.policy;
    }

    const res = await appClient.send.getPolicy({
      args: {
        currency: utf8Encode(normCurrency),
        action,
      },
      sender: feePayer.addr,
      signer: feePayer.transactionSigner,
    });
    if (!res.return) {
      throw new PolicyError(`No policy returned for (${normCurrency}, ${action})`);
    }
    this.policyCache.set(cacheKey, { policy: res.return, fetchedAt: now });
    return res.return;
  }

  clearPolicyCache(): void {
    this.policyCache.clear();
  }

  /**
   * Validate, sign (exact UTC), simulate OpUp count + MBR delta, and submit `verify_payment`.
   */
  async verifyAndCommit(
    eventInput: PaymentEventV2Input | PaymentEventV2,
    opts: CommitOptions = {},
  ): Promise<CommitResultV2> {
    const { appId, feePayer, algod, appClient } = this.requireAnchored();
    const event = validatePaymentEvent(eventInput);
    const policy = await this.getPolicy(event.currency, event.action);

    if (!policy.enabled) {
      throw new PolicyError(`Policy disabled for (${event.currency}, ${event.action})`);
    }
    if ((policy.allowedSchemeMask & schemeBit(this.signer.schemeId)) === 0) {
      throw new SchemeNotAllowedError(
        this.signer.schemeId,
        `Signer scheme ${this.signer.schemeId} is not allowed by policy mask 0x${policy.allowedSchemeMask.toString(16)}`,
      );
    }
    const amtBig = BigInt(event.amount_minor);
    if (
      policy.hybridThresholdMinor > 0n &&
      amtBig >= policy.hybridThresholdMinor &&
      this.signer.schemeId !== SCHEME_ID.HYBRID &&
      this.signer.schemeId !== SCHEME_ID.BLS_QUORUM
    ) {
      throw new SchemeNotAllowedError(
        this.signer.schemeId,
        `Amount ${event.amount_minor} >= hybrid threshold ${policy.hybridThresholdMinor} requires hybrid or quorum scheme`,
      );
    }
    if (amtBig < policy.minAmountMinor) {
      throw new InsufficientAmountError(event.amount_minor, policy.minAmountMinor);
    }
    if (policy.maxAmountMinor > 0n && amtBig > policy.maxAmountMinor) {
      throw new AmountAboveMaximumError(event.amount_minor, policy.maxAmountMinor);
    }

    const ttlSecs = opts.ttlSecs ?? DEFAULT_PROOF_TTL_SECS;
    if (BigInt(ttlSecs) > policy.maxTtlSecs) {
      throw new PolicyError(`Requested ttlSecs ${ttlSecs} exceeds policy max ${policy.maxTtlSecs}`);
    }

    const effectiveEvent: PaymentEventV2 = opts.metadataHash
      ? { ...event, metadata_hash: new Uint8Array(opts.metadataHash) }
      : event;

    const genesisHash = await this.resolveGenesisHash();
    const credential = await signPaymentCredential(this.signer, effectiveEvent, {
      genesisHash,
      appId,
      network: this.network,
      ttlSecs,
    });

    const minRetention = policy.minLockRetentionSecs;
    const expGrace = BigInt(credential.expires_at) + 60n;
    const retentionEnd = BigInt(credential.timestamp) + minRetention;
    const prunableAfter = expGrace >= retentionEnd ? expGrace : retentionEnd;

    const sigBytes = Buffer.from(credential.signature, "base64");
    const note =
      opts.includeCompactNote === false
        ? undefined
        : buildCompactNoteHeader(this.signer.keyId, event.canonical_id, this.signer.schemeId);

    const appAddress = algosdk.getApplicationAddress(appId);
    const mbrDelta = await this._computeLockMbrDelta(appAddress.toString());
    const sp = await algod.getTransactionParams().do();
    const minFee = BigInt(sp.minFee ?? 1000n);

    const boxes = buildVerifyPaymentBoxRefs({
      appId: BigInt(appId),
      oracleKeyId: this.signer.keyId,
      canonicalId: event.canonical_id,
      currency: event.currency,
      action: event.action,
    });

    const buildGroup = async (staticFeeMicroAlgo: bigint) => {
      const group = this.composerFactory
        ? this.composerFactory()
        : this.algorand!.newGroup();

      if (mbrDelta > 0n) {
        group.addPayment({
          sender: feePayer.addr,
          receiver: appAddress.toString(),
          amount: microAlgo(mbrDelta),
          signer: feePayer.transactionSigner,
        });
      }

      const methodCall = await appClient.params.verifyPayment({
        sender: feePayer.addr,
        signer: feePayer.transactionSigner,
        args: {
          canonicalId: event.canonical_id,
          action: event.action,
          currency: utf8Encode(event.currency),
          amountMinor: BigInt(event.amount_minor),
          timestamp: BigInt(credential.timestamp),
          expiresAt: BigInt(credential.expires_at),
          metadataHash: effectiveEvent.metadata_hash,
          oracleKeyId: this.signer.keyId,
          signature: sigBytes,
        },
        boxReferences: boxes,
        note,
        staticFee: microAlgo(staticFeeMicroAlgo),
      });

      group.addAppCallMethodCall(methodCall as never);
      return group;
    };

    // Simulate with generous fee budget to measure exact inner OpUp count.
    const simFee = computeVerifyFee({
      minFee,
      opUpCount: 16,
      isFalconAccount: feePayer.isFalconAccount,
    });

    let opUpCount = 0;
    try {
      const simGroup = await buildGroup(simFee);
      const simResult = await simGroup.simulate({
        allowUnnamedResources: true,
        allowMoreLogging: false,
      });
      const txnResults = simResult.simulateResponse?.txnGroups?.[0]?.txnResults ?? [];
      const appResult = txnResults[txnResults.length - 1];
      opUpCount = appResult?.txnResult?.innerTxns?.length ?? 0;
    } catch (err) {
      throw mapContractError(err, {
        canonicalId: event.canonical_id,
        schemeId: this.signer.schemeId,
        amountMinor: event.amount_minor,
      });
    }

    const finalFee = computeVerifyFee({
      minFee,
      opUpCount,
      isFalconAccount: feePayer.isFalconAccount,
    });

    if (opts.simulateOnly) {
      return {
        txId: "",
        credential,
        explorerUrl: "",
        prunableAfter,
        opUpCount,
        mbrFundedMicroAlgo: mbrDelta,
        feeMicroAlgo: finalFee,
      };
    }

    try {
      const sendGroup = await buildGroup(finalFee);
      const sendResult = await sendGroup.send({ maxRoundsToWaitForConfirmation: 6 });
      const txId = sendResult.txIds[sendResult.txIds.length - 1] ?? "";
      return {
        txId,
        credential,
        explorerUrl: `${this.explorerBase}/transaction/${txId}`,
        prunableAfter,
        opUpCount,
        mbrFundedMicroAlgo: mbrDelta,
        feeMicroAlgo: finalFee,
      };
    } catch (err) {
      throw mapContractError(err, {
        canonicalId: event.canonical_id,
        schemeId: this.signer.schemeId,
        amountMinor: event.amount_minor,
      });
    }
  }

  private async _computeLockMbrDelta(appAddress: string): Promise<bigint> {
    const { algod } = this.requireAnchored();
    const info = (await algod.accountInformation(appAddress).do()) as unknown as {
      amount?: bigint | number;
      minBalance?: bigint | number;
      "min-balance"?: bigint | number;
    };
    const balance = BigInt(info.amount ?? 0);
    const minBalance = BigInt(info.minBalance ?? info["min-balance"] ?? 0);
    const headroom = balance > minBalance ? balance - minBalance : 0n;
    return headroom >= LOCK_MBR_MICROALGO ? 0n : LOCK_MBR_MICROALGO - headroom;
  }

  /**
   * Permissionless keeper method to prune expired replay-lock boxes.
   */
  async pruneExpiredLocks(lockHashes: Uint8Array[]): Promise<PruneResult> {
    if (lockHashes.length === 0) {
      return { txId: null, deleted: 0n };
    }
    const { appId, appClient, feePayer } = this.requireAnchored();
    const res = await appClient.send.pruneExpiredLocks({
      args: { lockHashes },
      sender: feePayer.addr,
      signer: feePayer.transactionSigner,
      boxReferences: lockHashes.map((h) => ({
        appId: BigInt(appId),
        name: concatBytes(LOCK_BOX_PREFIX, h),
      })),
    });
    return {
      txId: res.txIds[0] ?? null,
      deleted: res.return ?? 0n,
    };
  }

  /**
   * Verify an on-chain proof, automatically forwarding `expectedAppId` and `genesisHash`.
   */
  async verifyProof(
    txId: string,
    opts: Omit<VerifyOnChainOptions, "expectedAppId"> & { expectedAppId?: number | bigint } = {},
  ): Promise<VerifyOnChainResult> {
    const expectedAppId = opts.expectedAppId ?? this.appId;
    if (expectedAppId === null || expectedAppId === undefined) {
      throw new ConfigError("AlgoPayClient: expectedAppId is required when anchoring is disabled");
    }
    const expectedGenesisHash =
      opts.expectedGenesisHash ?? (this.genesisHashCache ?? undefined);
    return this.verifier.verifyOnChain(txId, {
      ...opts,
      expectedAppId,
      expectedGenesisHash,
    });
  }

  verifyProofOffchain(cred: unknown, opts?: VerifyOffchainOptions) {
    return this.verifier.verifyOffchain(cred, opts);
  }

  async getStats(): Promise<bigint> {
    const { appClient } = this.requireAnchored();
    const res = await appClient.send.getStats({ args: [] });
    return res.return ?? 0n;
  }

  async getOracleCount(): Promise<bigint> {
    const { appClient } = this.requireAnchored();
    const res = await appClient.send.getOracleCount({ args: [] });
    return res.return ?? 0n;
  }

  async getActiveOracleCount(): Promise<bigint> {
    const { appClient } = this.requireAnchored();
    const res = await appClient.send.getActiveOracleCount({ args: [] });
    return res.return ?? 0n;
  }

  async isOracleActive(keyId: Uint8Array): Promise<boolean> {
    const { appId, appClient } = this.requireAnchored();
    const res = await appClient.send.isOracleActive({
      args: { oracleKeyId: keyId },
      boxReferences: [{ appId: BigInt(appId), name: concatBytes(ORACLE_BOX_PREFIX, keyId) }],
    });
    return res.return ?? false;
  }

  getExplorerUrl(txId: string): string {
    return `${this.explorerBase}/transaction/${txId}`;
  }
}
