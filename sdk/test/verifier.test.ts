import { describe, expect, it, vi } from "vitest";
import algosdk from "algosdk";
import { ProofVerifier, PAYMENT_VERIFIED_V2_SELECTOR } from "../src/ProofVerifier.js";
import {
  FalconOracleSigner,
  LocalMnemonicSigner,
  signPaymentCredential,
} from "../src/signers/index.js";
import { SCHEME_ID } from "../src/apc2.js";
import { base64ToBytes, bytesToBase64, concatBytes, hexToBytes } from "../src/bytes.js";
import { buildLegacyApc1Message } from "../src/apc1.js";
import { validatePaymentEvent } from "../src/validate.js";

const GENESIS_HASH = new Uint8Array(32).fill(0xaa);
const GENESIS_HASH_B64 = bytesToBase64(GENESIS_HASH);
const APP_ID = 482910482;

function encodePaymentVerifiedV2Log(params: {
  canonicalId: string;
  action: string;
  currency: string;
  amountMinor: bigint;
  timestamp: bigint;
  expiresAt: bigint;
  schemeId: number;
  oracleKeyId: Uint8Array;
  metadataHash: Uint8Array;
  signerBitmask: bigint;
}): Uint8Array {
  const abiType = algosdk.ABIType.from(
    "(string,string,byte[3],uint64,uint64,uint64,uint8,byte[32],byte[32],uint64)",
  );
  const encoded = abiType.encode([
    params.canonicalId,
    params.action,
    new TextEncoder().encode(params.currency),
    params.amountMinor,
    params.timestamp,
    params.expiresAt,
    params.schemeId,
    params.oracleKeyId,
    params.metadataHash,
    params.signerBitmask,
  ]);
  return concatBytes(PAYMENT_VERIFIED_V2_SELECTOR, encoded);
}

describe("ProofVerifier", () => {
  it("exposes exact Phase 1 PaymentVerifiedV2 ARC-28 selector 0x0e78889e", () => {
    expect(PAYMENT_VERIFIED_V2_SELECTOR).toEqual(hexToBytes("0e78889e"));
  });

  it("verifyOnChain REJECTS 0-ALGO self-payment even with valid APC-2 JSON in txn.note", async () => {
    const signer = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(3));
    const event = validatePaymentEvent({
      provider: "razorpay",
      payment_id: "pay_spoof",
      amount_minor: 5000,
      currency: "INR",
      action: "unlock",
    });
    const cred = await signPaymentCredential(signer, event, {
      genesisHash: GENESIS_HASH,
      appId: APP_ID,
      network: "testnet",
    });

    const indexer = {
      lookupTransactionByID: vi.fn(() => ({
        do: async () => ({
          transaction: {
            txType: "pay",
            genesisHash: GENESIS_HASH,
            confirmedRound: 100n,
            roundTime: cred.timestamp,
            note: new TextEncoder().encode(JSON.stringify(cred)),
          },
        }),
      })),
    } as unknown as algosdk.Indexer;

    const verifier = new ProofVerifier({ indexer, network: "testnet" });
    const res = await verifier.verifyOnChain("TX_PAY", {
      expectedAppId: APP_ID,
      expectedGenesisHash: GENESIS_HASH,
    });
    expect(res.valid).toBe(false);
    expect(res.reason).toMatch(/appl/i);
  });

  it("verifyOnChain REJECTS wrong applicationId, wrong genesisHash, and unconfirmed tx", async () => {
    const log = encodePaymentVerifiedV2Log({
      canonicalId: "razorpay:pay_ok",
      action: "unlock",
      currency: "INR",
      amountMinor: 10050n,
      timestamp: 1766758000n,
      expiresAt: 1766758300n,
      schemeId: SCHEME_ID.FALCON1024,
      oracleKeyId: new Uint8Array(32).fill(1),
      metadataHash: new Uint8Array(32),
      signerBitmask: 0n,
    });

    const makeIndexer = (txn: Record<string, unknown>) =>
      ({
        lookupTransactionByID: () => ({ do: async () => ({ transaction: txn }) }),
      }) as unknown as algosdk.Indexer;

    const wrongApp = new ProofVerifier({
      indexer: makeIndexer({
        txType: "appl",
        genesisHash: GENESIS_HASH,
        confirmedRound: 55n,
        roundTime: 1766758050,
        applicationTransaction: { applicationId: 999n },
        logs: [log],
      }),
    });
    expect(
      (await wrongApp.verifyOnChain("T1", { expectedAppId: APP_ID, expectedGenesisHash: GENESIS_HASH }))
        .valid,
    ).toBe(false);

    const wrongGh = new ProofVerifier({
      indexer: makeIndexer({
        txType: "appl",
        genesisHash: new Uint8Array(32).fill(0xbb),
        confirmedRound: 55n,
        roundTime: 1766758050,
        applicationTransaction: { applicationId: BigInt(APP_ID) },
        logs: [log],
      }),
    });
    expect(
      (await wrongGh.verifyOnChain("T2", { expectedAppId: APP_ID, expectedGenesisHash: GENESIS_HASH }))
        .valid,
    ).toBe(false);

    const unconfirmed = new ProofVerifier({
      indexer: makeIndexer({
        txType: "appl",
        genesisHash: GENESIS_HASH,
        confirmedRound: 0n,
        roundTime: 1766758050,
        applicationTransaction: { applicationId: BigInt(APP_ID) },
        logs: [log],
      }),
    });
    expect(
      (
        await unconfirmed.verifyOnChain("T3", {
          expectedAppId: APP_ID,
          expectedGenesisHash: GENESIS_HASH,
        })
      ).valid,
    ).toBe(false);
  });

  it("verifyOnChain PASSES confirmed appl tx with ARC-28 log even with empty note & 10-day-old roundTime", async () => {
    const keyId = new Uint8Array(32).fill(9);
    const tenDaysAgo = Math.floor(Date.now() / 1000) - 10 * 86400;
    const log = encodePaymentVerifiedV2Log({
      canonicalId: "stripe:pi_old_but_valid",
      action: "mint",
      currency: "USD",
      amountMinor: 2500n,
      timestamp: BigInt(tenDaysAgo),
      expiresAt: BigInt(tenDaysAgo + 300),
      schemeId: SCHEME_ID.FALCON1024,
      oracleKeyId: keyId,
      metadataHash: new Uint8Array(32).fill(4),
      signerBitmask: 0n,
    });

    const indexer = {
      lookupTransactionByID: () => ({
        do: async () => ({
          transaction: {
            txType: "appl",
            genesisHash: GENESIS_HASH_B64, // test base64 handling too
            confirmedRound: 777777n,
            roundTime: tenDaysAgo + 12,
            applicationTransaction: { applicationId: BigInt(APP_ID) },
            note: undefined,
            logs: [log],
          },
        }),
      }),
    } as unknown as algosdk.Indexer;

    const verifier = new ProofVerifier({ indexer });
    const res = await verifier.verifyOnChain("TX_VALID", {
      expectedAppId: APP_ID,
      expectedGenesisHash: GENESIS_HASH,
      expectedKeyId: keyId,
      expectedAction: "mint",
      expectedCurrency: "USD",
      minAmountMinor: 2500,
    });

    expect(res.valid).toBe(true);
    expect(res.event?.canonical_id).toBe("stripe:pi_old_but_valid");
    expect(res.event?.amount_minor).toBe(2500n);
    expect(res.event?.scheme_id).toBe(SCHEME_ID.FALCON1024);
  });

  it("verifyOnChain rejects event when roundTime > event.expires_at", async () => {
    const log = encodePaymentVerifiedV2Log({
      canonicalId: "razorpay:pay_late",
      action: "unlock",
      currency: "INR",
      amountMinor: 1000n,
      timestamp: 1766758000n,
      expiresAt: 1766758300n,
      schemeId: SCHEME_ID.FALCON1024,
      oracleKeyId: new Uint8Array(32).fill(1),
      metadataHash: new Uint8Array(32),
      signerBitmask: 0n,
    });

    const indexer = {
      lookupTransactionByID: () => ({
        do: async () => ({
          transaction: {
            txType: "appl",
            genesisHash: GENESIS_HASH,
            confirmedRound: 10n,
            roundTime: 1766758301,
            applicationTransaction: { applicationId: BigInt(APP_ID) },
            logs: [log],
          },
        }),
      }),
    } as unknown as algosdk.Indexer;

    const verifier = new ProofVerifier({ indexer });
    const res = await verifier.verifyOnChain("TX_LATE", {
      expectedAppId: APP_ID,
      expectedGenesisHash: GENESIS_HASH,
    });
    expect(res.valid).toBe(false);
    expect(res.reason).toMatch(/expir/i);
  });

  it("verifyOnChain fails closed when roundTime is omitted unless requireRoundTime is false", async () => {
    const log = encodePaymentVerifiedV2Log({
      canonicalId: "razorpay:pay_nort",
      action: "unlock",
      currency: "INR",
      amountMinor: 1000n,
      timestamp: 1766758000n,
      expiresAt: 1766758300n,
      schemeId: SCHEME_ID.FALCON1024,
      oracleKeyId: new Uint8Array(32).fill(1),
      metadataHash: new Uint8Array(32),
      signerBitmask: 0n,
    });

    const indexer = {
      lookupTransactionByID: () => ({
        do: async () => ({
          transaction: {
            txType: "appl",
            genesisHash: GENESIS_HASH,
            confirmedRound: 10n,
            applicationTransaction: { applicationId: BigInt(APP_ID) },
            logs: [log],
          },
        }),
      }),
    } as unknown as algosdk.Indexer;

    const verifier = new ProofVerifier({ indexer });
    const closed = await verifier.verifyOnChain("TX_NO_RT", {
      expectedAppId: APP_ID,
      expectedGenesisHash: GENESIS_HASH,
    });
    expect(closed.valid).toBe(false);
    expect(closed.reason).toMatch(/roundTime/i);

    const allowed = await verifier.verifyOnChain("TX_NO_RT", {
      expectedAppId: APP_ID,
      expectedGenesisHash: GENESIS_HASH,
      requireRoundTime: false,
    });
    expect(allowed.valid).toBe(true);
  });

  it("verifyOffchain verifies APC-2 Falcon-1024 and read-only legacy APC-1", async () => {
    const falcon = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(5));
    const event = validatePaymentEvent({
      provider: "razorpay",
      payment_id: "pay_offchain",
      amount_minor: 9950,
      currency: "INR",
      action: "unlock",
    });
    const cred = await signPaymentCredential(falcon, event, {
      genesisHash: GENESIS_HASH,
      appId: APP_ID,
      network: "testnet",
    });

    const verifier = new ProofVerifier();
    const ok2 = verifier.verifyOffchain(cred, {
      expectedOraclePublicKey: falcon.publicKey,
    });
    expect(ok2.valid).toBe(true);

    // Mismatched oracle_key_id is rejected even when expectedKeyId is omitted
    const wrongKeyIdCred = {
      ...cred,
      oracle_key_id: bytesToBase64(new Uint8Array(32).fill(0xfe)),
    };
    const badKeyId = verifier.verifyOffchain(wrongKeyIdCred, {
      expectedOraclePublicKey: falcon.publicKey,
    });
    expect(badKeyId.valid).toBe(false);
    expect(badKeyId.reason).toMatch(/oracle_key_id mismatch/i);

    // Read-only legacy APC-1
    const legacyAccount = algosdk.generateAccount();
    const ts = Math.floor(Date.now() / 1000);
    const msg = buildLegacyApc1Message("razorpay:pay_legacy", "unlock", "INR", 100, ts, 123);
    const sig = algosdk.signBytes(msg, legacyAccount.sk);
    const legacyCred = {
      apc: "1",
      payment_id: "pay_legacy",
      canonical_id: "razorpay:pay_legacy",
      amount: 100,
      currency: "INR",
      action: "unlock",
      timestamp: ts,
      oracle_address: legacyAccount.addr.toString(),
      signature: bytesToBase64(sig),
      chain: "algorand",
      network: "testnet",
      app_id: 123,
      provider: "razorpay",
    };
    const ok1 = verifier.verifyOffchain(legacyCred);
    expect(ok1.valid).toBe(true);

    // Tampered legacy APC-1 rejected
    const bad1 = verifier.verifyOffchain({ ...legacyCred, amount: 999 });
    expect(bad1.valid).toBe(false);

    // Confirm base64ToBytes sanity used above
    expect(base64ToBytes(cred.oracle_key_id)).toEqual(falcon.keyId);
    // Also check LocalMnemonicSigner export doesn't break
    const lm = new LocalMnemonicSigner(algosdk.secretKeyToMnemonic(legacyAccount.sk));
    expect(lm.publicKey.byteLength).toBe(32);
  });
});
