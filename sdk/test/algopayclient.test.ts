import { afterEach, describe, expect, it, vi } from "vitest";
import algosdk from "algosdk";
import {
  AlgoPayClient,
  LOCK_MBR_MICROALGO,
  computeVerifyFee,
  mapContractError,
} from "../src/AlgoPayClient.js";
import { FalconOracleSigner } from "../src/signers/index.js";
import {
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
} from "../src/errors.js";
import { SCHEME_ID } from "../src/apc2.js";

const GENESIS_HASH = new Uint8Array(32).fill(0xaa);
const APP_ID = 482910482;

function makeFeePayer() {
  const account = algosdk.generateAccount();
  return {
    addr: account.addr.toString(),
    transactionSigner: algosdk.makeBasicAccountTransactionSigner(account),
  };
}

function makeMockPolicy(overrides: Partial<{
  minAmountMinor: bigint;
  maxAmountMinor: bigint;
  maxTtlSecs: bigint;
  minLockRetentionSecs: bigint;
  allowedSchemeMask: number;
  hybridThresholdMinor: bigint;
  enabled: boolean;
}> = {}) {
  return {
    minAmountMinor: 100n,
    maxAmountMinor: 0n,
    maxTtlSecs: 300n,
    minLockRetentionSecs: 60n,
    allowedSchemeMask: 0x0f,
    hybridThresholdMinor: 0n,
    enabled: true,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("AlgoPayClient v2", () => {
  it("throws ConfigError when appId is missing or non-positive (anchor mode removed)", () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(1));
    const feePayer = makeFeePayer();

    expect(
      () =>
        new AlgoPayClient({
          signer,
          feePayer,
          network: "testnet",
          appId: 0 as number,
        }),
    ).toThrow(ConfigError);

    expect(
      () =>
        new AlgoPayClient({
          signer,
          feePayer,
          network: "testnet",
          // @ts-expect-error testing missing appId at runtime
          appId: undefined,
        }),
    ).toThrow(ConfigError);
  });

  it("computes v5 fees: 1_000n base for Ed25519 fee-payer, 3_000n for Falcon-1024, + opUpCount * minFee", () => {
    expect(computeVerifyFee({ minFee: 1000n, opUpCount: 2, isFalconAccount: false })).toBe(3000n);
    expect(computeVerifyFee({ minFee: 2000n, opUpCount: 2, isFalconAccount: false })).toBe(6000n);
    expect(computeVerifyFee({ minFee: 1000n, opUpCount: 2, isFalconAccount: true })).toBe(5000n);
    expect(computeVerifyFee({ minFee: 1000n, opUpCount: 0, isFalconAccount: true })).toBe(3000n);
    expect(computeVerifyFee({ minFee: 500n, opUpCount: 3, isFalconAccount: false })).toBe(4000n);
  });

  it("maps contract assertion messages to typed SDK errors", () => {
    expect(mapContractError(new Error("logic eval error: oracle not found"))).toBeInstanceOf(
      OracleNotRegisteredError,
    );
    expect(mapContractError(new Error("oracle not active"))).toBeInstanceOf(OracleRevokedError);
    expect(mapContractError(new Error("payment already processed"))).toBeInstanceOf(ReplayError);
    expect(mapContractError(new Error("proof expired"))).toBeInstanceOf(ProofExpiredError);
    expect(mapContractError(new Error("amount below minimum"))).toBeInstanceOf(
      InsufficientAmountError,
    );
    expect(mapContractError(new Error("amount above maximum"))).toBeInstanceOf(
      AmountAboveMaximumError,
    );
    expect(mapContractError(new Error("policy not found"))).toBeInstanceOf(PolicyError);
    expect(mapContractError(new Error("scheme not allowed"))).toBeInstanceOf(SchemeNotAllowedError);
    expect(mapContractError(new Error("invalid oracle signature"))).toBeInstanceOf(
      InvalidSignatureError,
    );
  });

  it("caches getPolicy() for 60 seconds across repeated calls", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));

    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(2));
    const feePayer = makeFeePayer();
    const policy = makeMockPolicy();
    const getPolicySpy = vi.fn(async () => ({ return: policy }));

    const client = new AlgoPayClient({
      signer,
      feePayer,
      network: "testnet",
      appId: APP_ID,
      genesisHash: GENESIS_HASH,
      algod: {
        getTransactionParams: () => ({
          do: async () => ({
            genesisHash: GENESIS_HASH,
            genesisID: "testnet-v1.0",
            firstValid: 1n,
            lastValid: 1001n,
            minFee: 1000n,
            fee: 0n,
            flatFee: false,
          }),
        }),
      } as unknown as algosdk.Algodv2,
      indexer: {} as unknown as algosdk.Indexer,
      appClient: {
        send: { getPolicy: getPolicySpy },
      } as never,
    });

    const p1 = await client.getPolicy("INR", "unlock");
    const p2 = await client.getPolicy("INR", "unlock");
    expect(p1).toEqual(policy);
    expect(p2).toEqual(policy);
    expect(getPolicySpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(61_000);
    await client.getPolicy("INR", "unlock");
    expect(getPolicySpy).toHaveBeenCalledTimes(2);
  });

  it("prepends exact 19_300 µALGO MBR payment when contract headroom is short and keeps note < 200 B", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(3));
    const feePayer = makeFeePayer();
    const capturedCalls: Array<Record<string, unknown>> = [];

    const mockAlgod = {
      getTransactionParams: () => ({
        do: async () => ({
          genesisHash: GENESIS_HASH,
          genesisID: "testnet-v1.0",
          firstValid: 10n,
          lastValid: 1010n,
          minFee: 1000n,
          fee: 0n,
          flatFee: false,
        }),
      }),
      accountInformation: () => ({
        do: async () => ({
          amount: 500_000n,
          minBalance: 500_000n, // headroom = 0 < 19_300
        }),
      }),
    } as unknown as algosdk.Algodv2;

    const fakeGroup = {
      addPayment: vi.fn((p) => {
        capturedCalls.push({ kind: "pay", ...p });
        return fakeGroup;
      }),
      addAppCallMethodCall: vi.fn((p) => {
        capturedCalls.push({ kind: "appl", ...p });
        return fakeGroup;
      }),
      simulate: vi.fn(async () => ({
        simulateResponse: {
          txnGroups: [
            {
              txnResults: [
                {
                  txnResult: {
                    innerTxns: [{ txn: {} }, { txn: {} }], // 2 OpUp txns
                  },
                },
              ],
            },
          ],
        },
      })),
      send: vi.fn(async () => ({
        txIds: ["MBR_TX", "VERIFY_TX"],
        returns: [{ returnValue: true }],
      })),
    };

    const client = new AlgoPayClient({
      signer,
      feePayer,
      network: "testnet",
      appId: APP_ID,
      genesisHash: GENESIS_HASH,
      algod: mockAlgod,
      indexer: {} as unknown as algosdk.Indexer,
      appClient: {
        send: { getPolicy: vi.fn(async () => ({ return: makeMockPolicy() })) },
        appClient: { appAddress: algosdk.getApplicationAddress(APP_ID) },
        params: {
          verifyPayment: vi.fn(async (p) => p),
        },
        newGroup: vi.fn(() => fakeGroup),
      } as never,
      composerFactory: () => fakeGroup as never,
    });

    const result = await client.verifyAndCommit({
      provider: "razorpay",
      payment_id: "pay_mbr_short",
      canonical_id: "razorpay:pay_mbr_short",
      action: "unlock",
      currency: "INR",
      amount_minor: 10050,
      metadata_hash: new Uint8Array(32),
    });

    expect(result.txId).toBe("VERIFY_TX");
    expect(result.credential.scheme_id).toBe(SCHEME_ID.FALCON1024);

    // Must have prepended exact 19,300 µALGO MBR payment
    const payCall = capturedCalls.find((c) => c.kind === "pay");
    expect(payCall).toBeDefined();
    expect((payCall!.amount as { microAlgo: bigint }).microAlgo).toBe(LOCK_MBR_MICROALGO);

    // Note header must be < 200 B (never full signature)
    const applCall = capturedCalls.filter((c) => c.kind === "appl").at(-1);
    expect(applCall).toBeDefined();
    const note = applCall!.note as Uint8Array;
    expect(note.byteLength).toBeLessThan(200);
    expect(new TextDecoder().decode(note)).not.toContain(result.credential.signature.slice(0, 24));

    // Final send fee = 1_000n (Ed25519 feePayer) + 2 (OpUp) * 1_000n = 3_000n
    expect(result.opUpCount).toBe(2);
    expect(result.feeMicroAlgo).toBe(3000n);
    expect((applCall!.staticFee as { microAlgo: bigint }).microAlgo).toBe(3000n);
  });

  it("omits MBR payment when contract available balance >= 19_300 µALGO", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(4));
    const feePayer = { ...makeFeePayer(), isFalconAccount: true };
    const capturedCalls: Array<Record<string, unknown>> = [];

    const mockAlgod = {
      getTransactionParams: () => ({
        do: async () => ({
          genesisHash: GENESIS_HASH,
          genesisID: "testnet-v1.0",
          firstValid: 10n,
          lastValid: 1010n,
          minFee: 1000n,
          fee: 0n,
          flatFee: false,
        }),
      }),
      accountInformation: () => ({
        do: async () => ({
          amount: 1_000_000n,
          minBalance: 500_000n, // headroom = 500_000 >= 19_300
        }),
      }),
    } as unknown as algosdk.Algodv2;

    const fakeGroup = {
      addPayment: vi.fn((p) => {
        capturedCalls.push({ kind: "pay", ...p });
        return fakeGroup;
      }),
      addAppCallMethodCall: vi.fn((p) => {
        capturedCalls.push({ kind: "appl", ...p });
        return fakeGroup;
      }),
      simulate: vi.fn(async () => ({
        simulateResponse: {
          txnGroups: [{ txnResults: [{ txnResult: { innerTxns: [{ txn: {} }] } }] }],
        },
      })),
      send: vi.fn(async () => ({
        txIds: ["VERIFY_ONLY_TX"],
        returns: [{ returnValue: true }],
      })),
    };

    const client = new AlgoPayClient({
      signer,
      feePayer,
      network: "testnet",
      appId: APP_ID,
      genesisHash: GENESIS_HASH,
      algod: mockAlgod,
      indexer: {} as unknown as algosdk.Indexer,
      appClient: {
        send: { getPolicy: vi.fn(async () => ({ return: makeMockPolicy() })) },
        appClient: { appAddress: algosdk.getApplicationAddress(APP_ID) },
        params: { verifyPayment: vi.fn(async (p) => p) },
      } as never,
      composerFactory: () => fakeGroup as never,
    });

    const result = await client.verifyAndCommit({
      provider: "stripe",
      payment_id: "pi_headroom_ok",
      canonical_id: "stripe:pi_headroom_ok",
      action: "unlock",
      currency: "USD",
      amount_minor: 500,
      metadata_hash: new Uint8Array(32),
    });

    expect(result.txId).toBe("VERIFY_ONLY_TX");
    expect(capturedCalls.some((c) => c.kind === "pay")).toBe(false);
    // Final send Falcon fee-payer base 3_000n + 1 OpUp * 1_000n = 4_000n
    const applCall = capturedCalls.filter((c) => c.kind === "appl").at(-1);
    expect(result.opUpCount).toBe(1);
    expect(result.feeMicroAlgo).toBe(4000n);
    expect((applCall!.staticFee as { microAlgo: bigint }).microAlgo).toBe(4000n);
  });

  it("verifyProof forwards expectedAppId and genesisHash to ProofVerifier.verifyOnChain", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(5));
    const feePayer = makeFeePayer();
    const client = new AlgoPayClient({
      signer,
      feePayer,
      network: "testnet",
      appId: APP_ID,
      genesisHash: GENESIS_HASH,
      algod: {} as unknown as algosdk.Algodv2,
      indexer: {} as unknown as algosdk.Indexer,
    });

    const spy = vi.spyOn(client.verifier, "verifyOnChain").mockResolvedValue({
      valid: true,
      txId: "TX_ABC",
    });

    const res = await client.verifyProof("TX_ABC", { expectedAction: "unlock" });
    expect(res.valid).toBe(true);
    expect(spy).toHaveBeenCalledWith("TX_ABC", {
      expectedAction: "unlock",
      expectedAppId: APP_ID,
      expectedGenesisHash: GENESIS_HASH,
    });
  });

  it("pruneExpiredLocks returns { txId: null, deleted: 0n } when given an empty list", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(6));
    const feePayer = makeFeePayer();
    const client = new AlgoPayClient({
      signer,
      feePayer,
      network: "testnet",
      appId: APP_ID,
      genesisHash: GENESIS_HASH,
      algod: {} as unknown as algosdk.Algodv2,
      indexer: {} as unknown as algosdk.Indexer,
    });

    expect(await client.pruneExpiredLocks([])).toEqual({ txId: null, deleted: 0n });
  });
});
