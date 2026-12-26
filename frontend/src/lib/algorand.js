import { AlgorandClient } from "@algorandfoundation/algokit-utils";

/**
 * Create an AlgorandClient instance matching the target network string.
 */
export function createAlgorandClient(network) {
  const n = String(network || import.meta.env.VITE_ALGO_NETWORK || "testnet").toLowerCase();
  if (n === "mainnet") return AlgorandClient.mainNet();
  if (n === "localnet") return AlgorandClient.defaultLocalNet();
  return AlgorandClient.testNet();
}

/**
 * Decode a hex or base64 string into a Uint8Array.
 */
export function decodeBytesInput(input, expectedLen) {
  const trimmed = String(input || "").trim();
  if (!trimmed) throw new Error("Value is required.");

  let bytes;
  const normalizedHex = trimmed.startsWith("0x") ? trimmed.slice(2) : trimmed;
  if (/^[0-9a-fA-F]+$/.test(normalizedHex) && normalizedHex.length % 2 === 0 && (
    trimmed.startsWith("0x") ||
    (expectedLen && normalizedHex.length === expectedLen * 2)
  )) {
    bytes = new Uint8Array(normalizedHex.length / 2);
    for (let i = 0; i < normalizedHex.length; i += 2) {
      bytes[i / 2] = parseInt(normalizedHex.slice(i, i + 2), 16);
    }
  } else {
    const b64 = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
  }

  if (expectedLen && bytes.byteLength !== expectedLen) {
    throw new Error(`Expected ${expectedLen} bytes, got ${bytes.byteLength} bytes.`);
  }
  return bytes;
}

/**
 * Exact MBR table (microALGO) from AlgoPay Oracle v2 Spec §5.4.
 */
export const ORACLE_MBR_TABLE = {
  1: { label: "Ed25519 Legacy", pubkeyBytes: 32, microAlgo: 38_500, algoDisplay: "0.0385 ALGO" },
  2: { label: "Falcon-1024 PQ", pubkeyBytes: 1793, microAlgo: 742_900, algoDisplay: "0.743 ALGO" },
  3: { label: "BLS12-381 Quorum (G2)", pubkeyBytes: 96, microAlgo: 64_100, algoDisplay: "0.0641 ALGO" },
  4: { label: "Hybrid Ed25519+Falcon", pubkeyBytes: 1825, microAlgo: 755_700, algoDisplay: "0.756 ALGO" },
};

export const POLICY_MBR_ALGO_DISPLAY = "0.0341 ALGO";
export const EXCESS_MBR_SAFETY_BUFFER_MICROALGO = 100_000n; // 0.1 ALGO
export const EXCESS_MBR_SAFETY_BUFFER_DISPLAY = "0.1 ALGO";
