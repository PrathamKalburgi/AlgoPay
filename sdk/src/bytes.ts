/**
 * Pure JS byte, UTF-8, base64, hex, and Algorand address helpers.
 * Zero Node built-ins — 100% browser and edge runtime safe.
 */

import { sha512_256 } from "@noble/hashes/sha2.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function utf8Encode(value: string): Uint8Array {
  return textEncoder.encode(value);
}

export function utf8Decode(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

export function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const a of arrays) total += a.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function uint16BE(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new RangeError(`uint16 out of range: ${value}`);
  }
  const out = new Uint8Array(2);
  out[0] = (value >>> 8) & 0xff;
  out[1] = value & 0xff;
  return out;
}

export function uint64BE(value: number | bigint): Uint8Array {
  const big = typeof value === "bigint" ? value : BigInt(value);
  if (big < 0n || big > 0xffffffffffffffffn) {
    throw new RangeError(`uint64 out of range: ${big.toString()}`);
  }
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, big, false);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]*$/i.test(hex) || hex.length % 2 !== 0) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.byteLength; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.byteLength;
    const has2 = i + 2 < bytes.byteLength;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;

    out += B64_CHARS[b0 >>> 2];
    out += B64_CHARS[((b0 & 0x03) << 4) | (b1 >>> 4)];
    out += has1 ? B64_CHARS[((b1 & 0x0f) << 2) | (b2 >>> 6)] : "=";
    out += has2 ? B64_CHARS[b2 & 0x3f] : "=";
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (clean.length === 0) return new Uint8Array(0);
  const padded = clean.length % 4 === 0 ? clean : clean + "=".repeat(4 - (clean.length % 4));
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(padded)) {
    throw new Error("Invalid base64 string");
  }
  const padLen = padded.endsWith("==") ? 2 : padded.endsWith("=") ? 1 : 0;
  const byteLen = (padded.length / 4) * 3 - padLen;
  const out = new Uint8Array(byteLen);
  let outIdx = 0;

  for (let i = 0; i < padded.length; i += 4) {
    const c0 = B64_CHARS.indexOf(padded[i]!);
    const c1 = B64_CHARS.indexOf(padded[i + 1]!);
    const c2 = padded[i + 2] === "=" ? 0 : B64_CHARS.indexOf(padded[i + 2]!);
    const c3 = padded[i + 3] === "=" ? 0 : B64_CHARS.indexOf(padded[i + 3]!);

    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < byteLen) out[outIdx++] = (n >>> 16) & 0xff;
    if (outIdx < byteLen) out[outIdx++] = (n >>> 8) & 0xff;
    if (outIdx < byteLen) out[outIdx++] = n & 0xff;
  }
  return out;
}

export function zeroize(buffer: Uint8Array | null | undefined): void {
  if (buffer) {
    buffer.fill(0);
  }
}

const B32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * Decode and checksum-verify a 58-character Algorand address into its 32-byte Ed25519 pubkey.
 * Pure JS — zero algosdk / Node dependencies.
 */
export function decodeAlgorandAddress(address: string): Uint8Array {
  if (typeof address !== "string" || address.length !== 58) {
    throw new Error("Algorand address must be 58 characters");
  }
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (let i = 0; i < address.length; i++) {
    const idx = B32_ALPHABET.indexOf(address[i]!);
    if (idx === -1) throw new Error("Invalid base32 character in Algorand address");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  if (bytes.length !== 36) {
    throw new Error("Invalid decoded Algorand address length");
  }
  const pubkey = Uint8Array.from(bytes.slice(0, 32));
  const checksum = Uint8Array.from(bytes.slice(32, 36));
  const expected = sha512_256(pubkey).subarray(28, 32);
  if (!bytesEqual(checksum, expected)) {
    throw new Error("Algorand address checksum mismatch");
  }
  return pubkey;
}
