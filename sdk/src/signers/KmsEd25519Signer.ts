/**
 * Pluggable KMS / HSM Ed25519 OracleSigner (scheme `0x01`).
 * Accepts an async `kmsSign` callback so AWS KMS, GCP KMS, and Vault SDKs remain optional.
 */

import { ED25519_PUBKEY_BYTES, ED25519_SIG_BYTES, SCHEME_ID, computeKeyId } from "../apc2.js";
import { ConfigError } from "../errors.js";
import type { OracleSigner } from "./types.js";

export type KmsSignCallback = (digest: Uint8Array) => Promise<Uint8Array>;

export class KmsEd25519Signer implements OracleSigner {
  public readonly schemeId = SCHEME_ID.ED25519;
  public readonly publicKey: Uint8Array;
  public readonly keyId: Uint8Array;

  private readonly kmsSign: KmsSignCallback;

  constructor(opts: { publicKey: Uint8Array; kmsSign: KmsSignCallback }) {
    if (opts.publicKey.byteLength !== ED25519_PUBKEY_BYTES) {
      throw new ConfigError(
        `KmsEd25519Signer: publicKey must be ${ED25519_PUBKEY_BYTES} bytes (got ${opts.publicKey.byteLength})`,
      );
    }
    if (typeof opts.kmsSign !== "function") {
      throw new ConfigError("KmsEd25519Signer: kmsSign callback is required");
    }
    this.publicKey = new Uint8Array(opts.publicKey);
    this.kmsSign = opts.kmsSign;
    this.keyId = computeKeyId(SCHEME_ID.ED25519, this.publicKey);
  }

  async signDigest(digest: Uint8Array): Promise<Uint8Array> {
    if (digest.byteLength !== 32) {
      throw new ConfigError(`KmsEd25519Signer: digest must be 32 bytes (got ${digest.byteLength})`);
    }
    const sig = await this.kmsSign(new Uint8Array(digest));
    if (sig.byteLength !== ED25519_SIG_BYTES) {
      throw new ConfigError(
        `KmsEd25519Signer: kmsSign returned ${sig.byteLength} B (expected ${ED25519_SIG_BYTES} B)`,
      );
    }
    return new Uint8Array(sig);
  }
}
