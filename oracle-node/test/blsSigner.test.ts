import { describe, expect, it } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  BLS_G1_SIG_BYTES,
  BLS_G2_PUBKEY_BYTES,
  BlsPartialSigner,
  aggregateBlsPubkeysG2,
  aggregateBlsSigsG1,
  computePopMessage,
  verifyBlsSigG1,
  verifyProofOfPossession,
} from "../src/blsSigner.js";

const GENESIS_HASH = new Uint8Array(32).fill(0xab);
const APP_ID = 482910482n;

function makeSeed(fill: number): Uint8Array {
  return new Uint8Array(48).fill(fill);
}

describe("BlsPartialSigner (BLS12-381 G1 short signatures)", () => {
  it("computes and verifies Proof-of-Possession with exact locked domain framing", () => {
    const signer = BlsPartialSigner.fromSeed(makeSeed(1), 0);
    expect(signer.publicKeyG2.byteLength).toBe(BLS_G2_PUBKEY_BYTES);

    const pop = signer.computeProofOfPossession(GENESIS_HASH, APP_ID, signer.publicKeyG2);
    expect(pop.byteLength).toBe(BLS_G1_SIG_BYTES);

    // Independently recompute SHA256("AlgoPay:BLS-PoP:" || genesis_hash || uint64be(app_id) || pubkey_g2[96])
    const domain = new TextEncoder().encode("AlgoPay:BLS-PoP:");
    const appIdBytes = new Uint8Array(8);
    new DataView(appIdBytes.buffer).setBigUint64(0, APP_ID, false);
    const frame = new Uint8Array(domain.length + 32 + 8 + 96);
    frame.set(domain, 0);
    frame.set(GENESIS_HASH, domain.length);
    frame.set(appIdBytes, domain.length + 32);
    frame.set(signer.publicKeyG2, domain.length + 40);
    const expectedMsg = sha256(frame);

    expect(computePopMessage(GENESIS_HASH, APP_ID, signer.publicKeyG2)).toEqual(expectedMsg);
    expect(verifyProofOfPossession(GENESIS_HASH, APP_ID, signer.publicKeyG2, pop)).toBe(true);
    expect(verifyProofOfPossession(GENESIS_HASH, APP_ID + 1n, signer.publicKeyG2, pop)).toBe(false);

    const other = BlsPartialSigner.fromSeed(makeSeed(2), 1);
    expect(verifyProofOfPossession(GENESIS_HASH, APP_ID, other.publicKeyG2, pop)).toBe(false);
  });

  it("signs partial G1 digests, aggregates valid threshold sigs, and rejects corrupted sigs", () => {
    const s0 = BlsPartialSigner.fromSeed(makeSeed(10), 0);
    const s1 = BlsPartialSigner.fromSeed(makeSeed(11), 1);
    const s2 = BlsPartialSigner.fromSeed(makeSeed(12), 2);
    const digest = sha256(new TextEncoder().encode("apc2-quorum-test"));

    const sig0 = s0.signDigestG1(digest);
    const sig1 = s1.signDigestG1(digest);
    const sig2 = s2.signDigestG1(digest);
    expect(sig0.byteLength).toBe(BLS_G1_SIG_BYTES);
    expect(verifyBlsSigG1(sig0, digest, s0.publicKeyG2)).toBe(true);
    expect(verifyBlsSigG1(sig1, digest, s0.publicKeyG2)).toBe(false);

    const aggSig = aggregateBlsSigsG1([sig0, sig1, sig2]);
    const aggPk = aggregateBlsPubkeysG2([s0.publicKeyG2, s1.publicKeyG2, s2.publicKeyG2]);
    expect(aggSig.byteLength).toBe(BLS_G1_SIG_BYTES);
    expect(aggPk.byteLength).toBe(BLS_G2_PUBKEY_BYTES);
    expect(verifyBlsSigG1(aggSig, digest, aggPk)).toBe(true);

    // Wrong digest fails aggregate verification
    const wrongDigest = sha256(new TextEncoder().encode("tampered"));
    expect(verifyBlsSigG1(aggSig, wrongDigest, aggPk)).toBe(false);

    // Corrupted signature byte fails verification
    const badSig = new Uint8Array(sig0);
    badSig[0] = badSig[0]! ^ 0xff;
    expect(verifyBlsSigG1(badSig, digest, s0.publicKeyG2)).toBe(false);

    // Subset pubkey mismatch fails aggregate verification
    const subsetPk = aggregateBlsPubkeysG2([s0.publicKeyG2, s1.publicKeyG2]);
    expect(verifyBlsSigG1(aggSig, digest, subsetPk)).toBe(false);
  });

  it("rejects out-of-range blsIndex, zero secret keys, and zeroizes key material", () => {
    expect(() => BlsPartialSigner.fromSeed(makeSeed(3), -1)).toThrow(RangeError);
    expect(() => BlsPartialSigner.fromSeed(makeSeed(3), 64)).toThrow(RangeError);
    expect(() => new BlsPartialSigner({ privateKey: new Uint8Array(32), blsIndex: 0 })).toThrow(
      RangeError,
    );

    const signer = BlsPartialSigner.fromSeed(makeSeed(4), 63);
    expect(signer.blsIndex).toBe(63);
    signer.zeroize();
    expect(() => signer.signDigestG1(new Uint8Array(32))).toThrow(/zeroized/i);
    expect(() => signer.computeProofOfPossession(GENESIS_HASH, APP_ID)).toThrow(/zeroized/i);
  });
});
