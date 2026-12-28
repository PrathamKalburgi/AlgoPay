/**
 * @algopayoracle/oracle-sdk v2.2
 *
 * Full Node/server SDK entrypoint. Browser-only verifiers should import
 * `@algopayoracle/oracle-sdk/verify` for zero Node built-ins and zero algosdk overhead.
 */

// Core client
export {
  AlgoPayClient,
  DEFAULT_POLICY_CACHE_TTL_MS,
  DEFAULT_PROOF_TTL_SECS,
  ED25519_BASE_FEE_MICROALGO,
  FALCON_BASE_FEE_MICROALGO,
  LOCK_MBR_MICROALGO,
  POLICY_MBR_MICROALGO,
  buildVerifyPaymentBoxRefs,
  computeVerifyFee,
  mapContractError,
  type AlgoPayClientBaseConfig,
  type AlgoPayClientConfig,
  type CommitOptions,
  type CommitResultV2,
  type FeePayer,
  type PaymentPolicyV2,
  type PruneResult,
} from "./AlgoPayClient.js";

// Generated ARC-56 contract client
export {
  APP_SPEC as ALGOPAY_ORACLE_V2_APP_SPEC,
  AlgoPayOracleV2Client,
  AlgoPayOracleV2Factory,
  type PaymentPolicy,
} from "./generated/AlgoPayOracleV2Client.js";

// Signers
export {
  BLS_SIG_DST,
  BlsQuorumSigner,
  FalconOracleSigner,
  HybridOracleSigner,
  KmsEd25519Signer,
  LocalMnemonicSigner,
  defaultFalconBackend,
  signPaymentCredential,
  verifyBlsQuorumSignature,
  verifySignatureForScheme,
  type BlsEndpointInput,
  type BlsPubkeyMapInput,
  type BlsQuorumEndpoint,
  type BlsQuorumSignResult,
  type BlsQuorumSignerConfig,
  type FalconBackend,
  type FalconKeyPair,
  type KmsSignCallback,
  type OracleSigner,
  type SignCredentialContext,
} from "./signers/index.js";

// Verifier
export {
  PAYMENT_VERIFIED_V2_SELECTOR,
  ProofVerifier,
  decodePaymentVerifiedV2Log,
  type DecodedPaymentVerifiedV2Event,
  type VerifyLegacyV1TxnResult,
  type VerifyOffchainOptions,
  type VerifyOffchainResult,
  type VerifyOnChainOptions,
  type VerifyOnChainResult,
} from "./ProofVerifier.js";

// Networks & failover
export {
  NETWORKS,
  createClients,
  createCustomClients,
  createFailoverClients,
  getKnownGenesisHashBytes,
  type AlgoClients,
  type FailoverOptions,
  type NetworkConfig,
} from "./networks.js";

// APC-2, APC-1 (read-only), AuthorizationContextV1, status receipts, validation, errors, byte helpers
export * from "./apc2.js";
export * from "./apc1.js";
export * from "./authContext.js";
export * from "./statusReceipt.js";
export * from "./validate.js";
export * from "./errors.js";
export {
  base64ToBytes,
  bytesEqual,
  bytesToBase64,
  bytesToBase64Url,
  bytesToHex,
  concatBytes,
  decodeAlgorandAddress,
  hexToBytes,
  uint16BE,
  uint64BE,
  utf8ByteLength,
  utf8Decode,
  utf8Encode,
  zeroize,
} from "./bytes.js";
