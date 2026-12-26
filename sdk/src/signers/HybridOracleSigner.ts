/**
 * Hybrid Ed25519 + Falcon-1024 OracleSigner (scheme `0x04`).
 * Pubkey = ed[32] || falcon[1793] (1,825 B); sig = ed[64] || falcon_sig (<= 1,487 B).
 */

import {
  ED25519_PUBKEY_BYTES,
  ED25519_SIG_BYTES,
  FALCON1024_PUBKEY_BYTES,
  SCHEME_ID,
  computeKeyId,
} from "../apc2.js";
import { concatBytes } from "../bytes.js";
import { ConfigError } from "../errors.js";
import type { OracleSigner } from "./types.js";

export class HybridOracleSigner implements OracleSigner {
  public readonly schemeId = SCHEME_ID.HYBRID;
  public readonly publicKey: Uint8Array;
  public readonly keyId: Uint8Array;

  private readonly edSigner: OracleSigner;
  private readonly falconSigner: OracleSigner;

  constructor(edSigner: OracleSigner, falconSigner: OracleSigner) {
    if (edSigner.schemeId !== SCHEME_ID.ED25519 || edSigner.publicKey.byteLength !== ED25519_PUBKEY_BYTES) {
      throw new ConfigError("HybridOracleSigner: first signer must be Ed25519 (32 B pubkey)");
    }
    if (
      falconSigner.schemeId !== SCHEME_ID.FALCON1024 ||
      falconSigner.publicKey.byteLength !== FALCON1024_PUBKEY_BYTES
    ) {
      throw new ConfigError(
        "HybridOracleSigner: second signer must be Falcon-1024 (1,793 B pubkey)",
      );
    }
    this.edSigner = edSigner;
    this.falconSigner = falconSigner;
    this.publicKey = concatBytes(edSigner.publicKey, falconSigner.publicKey);
    this.keyId = computeKeyId(SCHEME_ID.HYBRID, this.publicKey);
  }

  async signDigest(digest: Uint8Array): Promise<Uint8Array> {
    if (digest.byteLength !== 32) {
      throw new ConfigError(`HybridOracleSigner: digest must be 32 bytes (got ${digest.byteLength})`);
    }
    const [edSig, falconSig] = await Promise.all([
      this.edSigner.signDigest(digest),
      this.falconSigner.signDigest(digest),
    ]);
    if (edSig.byteLength !== ED25519_SIG_BYTES) {
      throw new ConfigError(`HybridOracleSigner: Ed25519 leg must return ${ED25519_SIG_BYTES} B`);
    }
    return concatBytes(edSig, falconSig);
  }

  zeroize(): void {
    this.edSigner.zeroize?.();
    this.falconSigner.zeroize?.();
  }
}
