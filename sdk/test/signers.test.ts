import { afterEach, describe, expect, it, vi } from "vitest";
import algosdk from "algosdk";
import {
  FalconOracleSigner,
  HybridOracleSigner,
  LocalMnemonicSigner,
  KmsEd25519Signer,
  signPaymentCredential,
  verifySignatureForScheme,
} from "../src/signers/index.js";
import { SCHEME_ID, buildApc2Digest, computeKeyId } from "../src/apc2.js";
import { base64ToBytes } from "../src/bytes.js";
import { validatePaymentEvent } from "../src/validate.js";

const GENESIS_HASH = new Uint8Array(32).fill(0xaa);
const APP_ID = 482910482;

afterEach(() => {
  vi.useRealTimers();
});

describe("OracleSigner implementations & signPaymentCredential", () => {
  it("produces exact UTC timestamp (zero -30s backdate) and expires_at = timestamp + 300", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
    const expectedNow = Math.floor(Date.now() / 1000);

    const account = algosdk.generateAccount();
    const mnemonic = algosdk.secretKeyToMnemonic(account.sk);
    const signer = new LocalMnemonicSigner(mnemonic);

    const event = validatePaymentEvent({
      provider: "razorpay",
      payment_id: "pay_utc_check",
      amount_minor: 10050,
      currency: "INR",
      action: "unlock",
    });

    const cred = await signPaymentCredential(signer, event, {
      genesisHash: GENESIS_HASH,
      appId: APP_ID,
      network: "testnet",
    });

    expect(cred.apc).toBe("2");
    expect(cred.scheme_id).toBe(SCHEME_ID.ED25519);
    expect(cred.timestamp).toBe(expectedNow);
    expect(cred.expires_at).toBe(expectedNow + 300);

    const digest = buildApc2Digest({
      genesisHash: GENESIS_HASH,
      appId: APP_ID,
      schemeId: SCHEME_ID.ED25519,
      canonicalId: cred.canonical_id,
      action: cred.action,
      currency: cred.currency,
      amountMinor: cred.amount_minor,
      timestamp: cred.timestamp,
      expiresAt: cred.expires_at,
      metadataHash: event.metadata_hash,
    });
    expect(
      verifySignatureForScheme(
        SCHEME_ID.ED25519,
        digest,
        signer.publicKey,
        base64ToBytes(cred.signature),
      ),
    ).toBe(true);
  });

  it("signs & verifies Falcon-1024 compressed signatures (<= 1423 B) and zeroizes private key", async () => {
    const seed = new Uint8Array(48).fill(7);
    const signer = FalconOracleSigner.fromSeed(seed);
    expect(signer.schemeId).toBe(SCHEME_ID.FALCON1024);
    expect(signer.publicKey.byteLength).toBe(1793);
    expect(signer.keyId).toEqual(computeKeyId(SCHEME_ID.FALCON1024, signer.publicKey));

    const digest = new Uint8Array(32).fill(0x42);
    const sig = await signer.signDigest(digest);
    expect(sig.byteLength).toBeGreaterThan(0);
    expect(sig.byteLength).toBeLessThanOrEqual(1423);

    expect(verifySignatureForScheme(SCHEME_ID.FALCON1024, digest, signer.publicKey, sig)).toBe(true);

    const tampered = new Uint8Array(sig);
    tampered[0] = tampered[0]! ^ 0xff;
    expect(verifySignatureForScheme(SCHEME_ID.FALCON1024, digest, signer.publicKey, tampered)).toBe(
      false,
    );

    signer.zeroize();
    await expect(signer.signDigest(digest)).rejects.toThrow(/zeroized/i);
  });

  it("signs & verifies Hybrid Ed25519+Falcon-1024 and rejects corruption of either leg", async () => {
    const edAccount = algosdk.generateAccount();
    const edSigner = new LocalMnemonicSigner(algosdk.secretKeyToMnemonic(edAccount.sk));
    const falconSigner = FalconOracleSigner.fromSeed(new Uint8Array(48).fill(11));
    const hybrid = new HybridOracleSigner(edSigner, falconSigner);

    expect(hybrid.schemeId).toBe(SCHEME_ID.HYBRID);
    expect(hybrid.publicKey.byteLength).toBe(1825);
    expect(hybrid.keyId).toEqual(computeKeyId(SCHEME_ID.HYBRID, hybrid.publicKey));

    const digest = new Uint8Array(32).fill(0x99);
    const sig = await hybrid.signDigest(digest);
    expect(sig.byteLength).toBeGreaterThan(64);
    expect(sig.byteLength).toBeLessThanOrEqual(1487);
    expect(verifySignatureForScheme(SCHEME_ID.HYBRID, digest, hybrid.publicKey, sig)).toBe(true);

    // Corrupt Ed25519 leg
    const badEd = new Uint8Array(sig);
    badEd[0] = badEd[0]! ^ 0xff;
    expect(verifySignatureForScheme(SCHEME_ID.HYBRID, digest, hybrid.publicKey, badEd)).toBe(false);

    // Corrupt Falcon leg
    const badFalcon = new Uint8Array(sig);
    badFalcon[80] = badFalcon[80]! ^ 0xff;
    expect(verifySignatureForScheme(SCHEME_ID.HYBRID, digest, hybrid.publicKey, badFalcon)).toBe(
      false,
    );

    hybrid.zeroize();
    await expect(hybrid.signDigest(digest)).rejects.toThrow(/zeroized/i);
  });

  it("supports pluggable async KmsEd25519Signer callback", async () => {
    const account = algosdk.generateAccount();
    const pubkey = algosdk.decodeAddress(account.addr.toString()).publicKey;
    const kmsSign = vi.fn(async (digest: Uint8Array) => {
      // Raw Ed25519 sign over digest (matches op.ed25519verify_bare)
      return algosdk.signBytes(new Uint8Array(0), account.sk).length === 64
        ? (await import("@noble/ed25519")).sign(digest, account.sk.subarray(0, 32))
        : new Uint8Array(64);
    });

    const signer = new KmsEd25519Signer({ publicKey: pubkey, kmsSign });
    const digest = new Uint8Array(32).fill(0x12);
    const sig = await signer.signDigest(digest);
    expect(kmsSign).toHaveBeenCalledTimes(1);
    expect(verifySignatureForScheme(SCHEME_ID.ED25519, digest, pubkey, sig)).toBe(true);
  });
});
