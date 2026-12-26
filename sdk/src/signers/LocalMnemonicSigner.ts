/**
 * Local Ed25519 OracleSigner backed by a 25-word Algorand mnemonic (dev/legacy scheme `0x01`).
 * Signs the raw 32-byte APC2_DIGEST (NO "MX" prefix — matches `op.ed25519verify_bare`).
 */

import * as ed25519 from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha2.js";
import algosdk from "algosdk";
import { ED25519_PUBKEY_BYTES, SCHEME_ID, computeKeyId } from "../apc2.js";
import { zeroize } from "../bytes.js";
import { ConfigError } from "../errors.js";
import type { OracleSigner } from "./types.js";

ed25519.hashes.sha512 = (message: Uint8Array) => sha512(message);

export class LocalMnemonicSigner implements OracleSigner {
  public readonly schemeId = SCHEME_ID.ED25519;
  public readonly address: string;
  public readonly publicKey: Uint8Array;
  public readonly keyId: Uint8Array;

  private readonly seed: Uint8Array;
  private cleared = false;

  constructor(mnemonic: string) {
    if (!mnemonic || typeof mnemonic !== "string") {
      throw new ConfigError("LocalMnemonicSigner: mnemonic is required");
    }
    let account: algosdk.Account;
    try {
      account = algosdk.mnemonicToSecretKey(mnemonic);
    } catch (err) {
      throw new ConfigError(
        `LocalMnemonicSigner: invalid mnemonic (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    this.address = account.addr.toString();
    this.publicKey = new Uint8Array(algosdk.decodeAddress(this.address).publicKey);
    if (this.publicKey.byteLength !== ED25519_PUBKEY_BYTES) {
      throw new ConfigError("LocalMnemonicSigner: unexpected public key length");
    }
    this.seed = new Uint8Array(account.sk.subarray(0, 32));
    // Zero full secret key buffer copied from mnemonicToSecretKey.
    zeroize(account.sk);
    this.keyId = computeKeyId(SCHEME_ID.ED25519, this.publicKey);
  }

  async signDigest(digest: Uint8Array): Promise<Uint8Array> {
    if (this.cleared) {
      throw new ConfigError("LocalMnemonicSigner key material has been zeroized");
    }
    if (digest.byteLength !== 32) {
      throw new ConfigError(
        `LocalMnemonicSigner: digest must be 32 bytes (got ${digest.byteLength})`,
      );
    }
    return new Uint8Array(ed25519.sign(digest, this.seed));
  }

  zeroize(): void {
    zeroize(this.seed);
    this.cleared = true;
  }
}
