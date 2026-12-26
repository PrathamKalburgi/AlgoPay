/**
 * Deterministic compressed-format Falcon-1024 OracleSigner (default APC-2 scheme `0x02`).
 * Matches AVM v12 `op.falcon_verify` (1,793 B pubkey, <= 1,423 B compressed sig).
 */

import {
  FALCON1024_MAX_SIG_BYTES,
  FALCON1024_PUBKEY_BYTES,
  SCHEME_ID,
  computeKeyId,
} from "../apc2.js";
import { zeroize } from "../bytes.js";
import { ConfigError, FalconBackendError } from "../errors.js";
import { defaultFalconBackend, type FalconBackend, type OracleSigner } from "./types.js";

export class FalconOracleSigner implements OracleSigner {
  public readonly schemeId = SCHEME_ID.FALCON1024;
  public readonly publicKey: Uint8Array;
  public readonly keyId: Uint8Array;

  private readonly privateKey: Uint8Array;
  private readonly backend: FalconBackend;
  private cleared = false;

  constructor(opts: {
    publicKey: Uint8Array;
    privateKey: Uint8Array;
    backend?: FalconBackend;
  }) {
    if (opts.publicKey.byteLength !== FALCON1024_PUBKEY_BYTES) {
      throw new ConfigError(
        `FalconOracleSigner: publicKey must be ${FALCON1024_PUBKEY_BYTES} bytes (got ${opts.publicKey.byteLength})`,
      );
    }
    if (opts.privateKey.byteLength === 0) {
      throw new ConfigError("FalconOracleSigner: privateKey must be non-empty");
    }
    this.backend = opts.backend ?? defaultFalconBackend;
    this.publicKey = new Uint8Array(opts.publicKey);
    this.privateKey = new Uint8Array(opts.privateKey);
    this.keyId = computeKeyId(SCHEME_ID.FALCON1024, this.publicKey);
  }

  /**
   * Generate a deterministic Falcon-1024 oracle signer from a 48-byte seed (or random entropy).
   */
  static fromSeed(seed?: Uint8Array, backend: FalconBackend = defaultFalconBackend): FalconOracleSigner {
    const seedCopy = seed ? new Uint8Array(seed) : undefined;
    try {
      const kp = backend.generateKey(seedCopy);
      const signer = new FalconOracleSigner({
        publicKey: kp.publicKey,
        privateKey: kp.privateKey,
        backend,
      });
      zeroize(kp.privateKey);
      return signer;
    } finally {
      zeroize(seedCopy);
    }
  }

  async signDigest(digest: Uint8Array): Promise<Uint8Array> {
    if (this.cleared) {
      throw new FalconBackendError("FalconOracleSigner key material has been zeroized");
    }
    if (digest.byteLength !== 32) {
      throw new ConfigError(`FalconOracleSigner: digest must be 32 bytes (got ${digest.byteLength})`);
    }
    const sig = this.backend.signCompressed(this.privateKey, digest);
    if (sig.byteLength === 0 || sig.byteLength > FALCON1024_MAX_SIG_BYTES) {
      throw new FalconBackendError(
        `Falcon-1024 signature length ${sig.byteLength} outside valid range 1..${FALCON1024_MAX_SIG_BYTES}`,
      );
    }
    return sig;
  }

  zeroize(): void {
    zeroize(this.privateKey);
    this.cleared = true;
  }
}
