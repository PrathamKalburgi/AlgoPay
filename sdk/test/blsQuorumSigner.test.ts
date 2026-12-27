import { describe, expect, it, vi } from "vitest";
import { bls12_381 } from "@noble/curves/bls12-381.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  BLS_G1_SIG_BYTES,
  BLS_G2_PUBKEY_BYTES,
  SCHEME_ID,
} from "../src/apc2.js";
import { bytesToHex } from "../src/bytes.js";
import {
  BLS_SIG_DST,
  BlsQuorumSigner,
  verifyBlsQuorumSignature,
} from "../src/signers/index.js";

const blsShort = bls12_381.shortSignatures;

interface MockNode {
  blsIndex: number;
  url: string;
  secretKey: Uint8Array;
  publicKeyG2: Uint8Array;
}

function makeNode(blsIndex: number, seedFill: number): MockNode {
  const kp = blsShort.keygen(new Uint8Array(48).fill(seedFill));
  return {
    blsIndex,
    url: `https://node-${blsIndex}.internal:8443`,
    secretKey: kp.secretKey,
    publicKeyG2: kp.publicKey.toBytes(true),
  };
}

function signPartialHex(node: MockNode, digestHex: string): string {
  const digest = Buffer.from(digestHex, "hex");
  const sig = blsShort.sign(blsShort.hash(digest, BLS_SIG_DST), node.secretKey);
  return bytesToHex(blsShort.Signature.toBytes(sig));
}

describe("BlsQuorumSigner", () => {
  it("aggregates 3-of-5 real BLS12-381 G1 partial signatures and computes exact bigint bitmask > bit 31", async () => {
    const nodes = [
      makeNode(0, 1),
      makeNode(2, 2),
      makeNode(7, 3),
      makeNode(40, 4), // 1n << 40n = 1099511627776n
      makeNode(63, 5),
    ];
    const pubkeyMap = new Map(nodes.map((n) => [n.blsIndex, n.publicKeyG2]));

    // Only nodes 0, 2, and 40 respond validly; 7 and 63 are down.
    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as { digest_hex: string };
      const node = nodes.find((n) => url.startsWith(n.url));
      if (!node || node.blsIndex === 7 || node.blsIndex === 63) {
        return new Response("unavailable", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          bls_index: node.blsIndex,
          pubkey_g2_hex: bytesToHex(node.publicKeyG2),
          sig_g1_hex: signPartialHex(node, body.digest_hex),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const signer = new BlsQuorumSigner({
      endpoints: nodes.map((n) => n.url),
      threshold: 3,
      pubkeyMap,
      fetchImpl: fakeFetch as typeof fetch,
      timeoutMs: 2_000,
    });

    expect(signer.schemeId).toBe(SCHEME_ID.BLS_QUORUM);
    expect(signer.keyId).toEqual(new Uint8Array(32));
    expect(signer.publicKey.byteLength).toBe(BLS_G2_PUBKEY_BYTES);

    const digest = sha256(new TextEncoder().encode("algopay-apc2-3-of-5"));
    const sig = await signer.signDigest(digest);

    expect(sig.byteLength).toBe(BLS_G1_SIG_BYTES);
    // Bitmask = (1n << 0n) | (1n << 2n) | (1n << 40n) = 1099511627781n
    expect(signer.signerBitmask).toBe((1n << 0n) | (1n << 2n) | (1n << 40n));
    expect(signer.signerBitmask).toBe(1099511627781n);
    expect(signer.signerBitmask.toString()).toBe("1099511627781");

    const aggPk = blsShort
      .aggregatePublicKeys([nodes[0]!.publicKeyG2, nodes[1]!.publicKeyG2, nodes[3]!.publicKeyG2])
      .toBytes(true);
    expect(verifyBlsQuorumSignature(digest, aggPk, sig)).toBe(true);
  });

  it("skips corrupted partial signatures, ignores duplicates, and fails when < threshold valid", async () => {
    const nodes = [makeNode(1, 10), makeNode(40, 11), makeNode(41, 12)];
    const pubkeyMap = Object.fromEntries(nodes.map((n) => [n.blsIndex, n.publicKeyG2]));

    // Node 1 returns corrupted sig, Node 40 appears twice, Node 41 is valid -> only 2 distinct valid < 3
    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as { digest_hex: string };
      if (url.startsWith(nodes[0]!.url)) {
        const badHex = "ff" + signPartialHex(nodes[0]!, body.digest_hex).slice(2);
        return new Response(
          JSON.stringify({
            bls_index: 1,
            pubkey_g2_hex: bytesToHex(nodes[0]!.publicKeyG2),
            sig_g1_hex: badHex,
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://dup-node")) {
        return new Response(
          JSON.stringify({
            bls_index: 40,
            pubkey_g2_hex: bytesToHex(nodes[1]!.publicKeyG2),
            sig_g1_hex: signPartialHex(nodes[1]!, body.digest_hex),
          }),
          { status: 200 },
        );
      }
      const node = nodes.find((n) => url.startsWith(n.url))!;
      return new Response(
        JSON.stringify({
          bls_index: node.blsIndex,
          pubkey_g2_hex: bytesToHex(node.publicKeyG2),
          sig_g1_hex: signPartialHex(node, body.digest_hex),
        }),
        { status: 200 },
      );
    });

    const signer = new BlsQuorumSigner({
      endpoints: [nodes[0]!.url, nodes[1]!.url, "https://dup-node.internal:8443", nodes[2]!.url],
      threshold: 3,
      pubkeyMap,
      fetchImpl: fakeFetch as typeof fetch,
    });

    const digest = sha256(new TextEncoder().encode("short-quorum"));
    await expect(signer.signDigest(digest)).rejects.toThrow(/collected 2 of 3/i);

    // With threshold 2, exact bitmask is (1n << 40n) | (1n << 41n)
    const signer2 = new BlsQuorumSigner({
      endpoints: [nodes[0]!.url, nodes[1]!.url, nodes[2]!.url],
      threshold: 2,
      pubkeyMap,
      fetchImpl: fakeFetch as typeof fetch,
    });
    const res = await signer2.signDigestWithQuorum(digest);
    expect(res.signerIndices).toEqual([40, 41]);
    expect(res.signerBitmask).toBe((1n << 40n) | (1n << 41n));
    expect(res.signerBitmask.toString()).toBe("3298534883328");
  });

  it("rejects pubkey mismatch returned by an endpoint", async () => {
    const n0 = makeNode(0, 20);
    const rogue = makeNode(1, 21);
    const pubkeyMap = new Map([[0, n0.publicKeyG2]]);

    const fakeFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { digest_hex: string };
      return new Response(
        JSON.stringify({
          bls_index: 0,
          pubkey_g2_hex: bytesToHex(rogue.publicKeyG2),
          sig_g1_hex: signPartialHex(rogue, body.digest_hex),
        }),
        { status: 200 },
      );
    });

    const signer = new BlsQuorumSigner({
      endpoints: [n0.url],
      threshold: 1,
      pubkeyMap,
      fetchImpl: fakeFetch as typeof fetch,
    });
    await expect(signer.signDigest(new Uint8Array(32).fill(5))).rejects.toThrow(/0 of 1/i);
  });
});
