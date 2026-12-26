import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SCHEME_ID,
  computeKeyId,
  buildApc2Digest,
  buildCompactNoteHeader,
  toAPC2,
  validateAPC2Structure,
  type SchemeId,
} from "../src/apc2.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const vectorsFile = resolve(__dirname, "../../contracts/tests/apc2_vectors.json");

interface VectorEntry {
  name: string;
  genesis_hash_hex: string;
  app_id: number;
  scheme_id: SchemeId;
  pubkey_hex: string;
  oracle_key_id_hex: string;
  canonical_id: string;
  action: string;
  currency: string;
  amount_minor: number;
  timestamp: number;
  expires_at: number;
  metadata_hash_hex: string;
  apc2_digest_hex: string;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("APC-2 cross-language parity vectors", () => {
  const fixture = JSON.parse(readFileSync(vectorsFile, "utf8")) as {
    version: string;
    vectors: VectorEntry[];
  };

  it("loads all 4 Phase 1 cross-language vectors", () => {
    expect(fixture.version).toBe("APC-2");
    expect(fixture.vectors).toHaveLength(4);
  });

  for (const v of fixture.vectors) {
    it(`matches oracle_key_id and apc2_digest for ${v.name}`, () => {
      const pubkey = hexToBytes(v.pubkey_hex);
      const keyId = computeKeyId(v.scheme_id, pubkey);
      expect(bytesToHex(keyId)).toBe(v.oracle_key_id_hex);

      const digest = buildApc2Digest({
        genesisHash: hexToBytes(v.genesis_hash_hex),
        appId: BigInt(v.app_id),
        schemeId: v.scheme_id,
        canonicalId: v.canonical_id,
        action: v.action,
        currency: v.currency,
        amountMinor: BigInt(v.amount_minor),
        timestamp: BigInt(v.timestamp),
        expiresAt: BigInt(v.expires_at),
        metadataHash: hexToBytes(v.metadata_hash_hex),
      });
      expect(bytesToHex(digest)).toBe(v.apc2_digest_hex);
    });
  }

  it("prevents boundary collision between ed25519_inr_mint and ed25519_boundary_collision_pair", () => {
    const [a, b] = fixture.vectors;
    expect(a!.apc2_digest_hex).not.toBe(b!.apc2_digest_hex);
  });
});

describe("buildCompactNoteHeader", () => {
  it("stays strictly below 200 bytes for all schemes and contains no signature bytes", () => {
    const keyId = new Uint8Array(32).fill(0x5a);
    const canonicalId = `razorpay:${"x".repeat(119)}`;
    for (const schemeId of Object.values(SCHEME_ID)) {
      const note = buildCompactNoteHeader(keyId, canonicalId, schemeId);
      expect(note.byteLength).toBeLessThan(200);
      const parsed = JSON.parse(new TextDecoder().decode(note)) as Record<string, unknown>;
      expect(parsed.v).toBe(2);
      expect(parsed.s).toBe(schemeId);
      expect(typeof parsed.k).toBe("string");
      expect(typeof parsed.r).toBe("string");
      expect(parsed.signature).toBeUndefined();
    }
  });
});

describe("toAPC2 & validateAPC2Structure", () => {
  it("builds and validates an APC-2 credential with decimal signer_bitmask", () => {
    const cred = toAPC2({
      schemeId: SCHEME_ID.FALCON1024,
      oracleKeyId: new Uint8Array(32).fill(1),
      provider: "razorpay",
      paymentId: "pay_123",
      canonicalId: "razorpay:pay_123",
      action: "unlock",
      currency: "INR",
      amountMinor: 10050,
      timestamp: 1766758000,
      expiresAt: 1766758300,
      metadataHash: new Uint8Array(32),
      network: "testnet",
      genesisHash: new Uint8Array(32).fill(2),
      appId: 482910482,
      signature: new Uint8Array(1238).fill(3),
    });

    expect(cred.apc).toBe("2");
    expect(cred.signer_bitmask).toBe("0");
    expect(cred.amount_minor).toBe(10050);

    const check = validateAPC2Structure(cred);
    expect(check.valid).toBe(true);
    expect(check.errors).toEqual([]);

    const bad = validateAPC2Structure({ ...cred, amount_minor: 0, action: "*" });
    expect(bad.valid).toBe(false);
    expect(bad.errors.length).toBeGreaterThanOrEqual(2);
  });
});
