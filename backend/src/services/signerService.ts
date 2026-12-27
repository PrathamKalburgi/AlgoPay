import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import algosdk from "algosdk";
import {
  FalconOracleSigner,
  HybridOracleSigner,
  KmsEd25519Signer,
  LocalMnemonicSigner,
  SCHEME_ID,
  base64ToBytes,
  hexToBytes,
  type FeePayer,
  type OracleSigner,
  type PaymentPolicyV2,
} from "@algopayoracle/oracle-sdk";
import type { AppEnv } from "../config/env.js";

export interface SignerSet {
  primary: OracleSigner;
  hybrid?: OracleSigner;
  zeroizeAll?(): void;
}

/**
 * Select the appropriate signer for an amount against the resolved on-chain policy.
 * When `policy.hybridThresholdMinor > 0 && amountMinor >= hybridThresholdMinor`,
 * selects the Hybrid Ed25519+Falcon-1024 signer (if configured or primary already is Hybrid).
 */
export function selectSignerForPolicy(
  signers: SignerSet,
  amountMinor: number,
  policy: PaymentPolicyV2,
): OracleSigner {
  const amtBig = BigInt(amountMinor);
  const requiresHybrid =
    policy.hybridThresholdMinor > 0n && amtBig >= policy.hybridThresholdMinor;

  if (requiresHybrid) {
    if (signers.hybrid) return signers.hybrid;
    if (
      signers.primary.schemeId === SCHEME_ID.HYBRID ||
      signers.primary.schemeId === SCHEME_ID.BLS_QUORUM
    ) {
      return signers.primary;
    }
    throw new Error(
      `Amount ${amountMinor} >= hybrid_threshold_minor ${policy.hybridThresholdMinor}, but no Hybrid signer is configured`,
    );
  }
  return signers.primary;
}

/**
 * Decrypt an AES-256-GCM envelope-encrypted Falcon key payload.
 * Expected format: JSON `{ iv_b64, tag_b64, ciphertext_b64 }` decrypting to JSON `{ publicKey_b64, privateKey_b64 }`.
 */
export function decryptEnvelopeFalconKey(
  envelopePayload: string,
  kekHexOrBase64: string,
): { publicKey: Uint8Array; privateKey: Uint8Array } {
  const kek = /^[0-9a-f]{64}$/i.test(kekHexOrBase64)
    ? Buffer.from(kekHexOrBase64, "hex")
    : Buffer.from(kekHexOrBase64, "base64");
  if (kek.length !== 32) {
    throw new Error("ORACLE_ENVELOPE_KEK must decode to exactly 32 bytes (AES-256-GCM)");
  }

  const parsed = JSON.parse(envelopePayload) as {
    iv_b64: string;
    tag_b64: string;
    ciphertext_b64: string;
  };
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    kek,
    Buffer.from(parsed.iv_b64, "base64"),
  );
  decipher.setAuthTag(Buffer.from(parsed.tag_b64, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(parsed.ciphertext_b64, "base64")),
    decipher.final(),
  ]);
  const keyJson = JSON.parse(plaintext.toString("utf8")) as {
    publicKey_b64: string;
    privateKey_b64: string;
  };
  plaintext.fill(0);
  kek.fill(0);
  return {
    publicKey: base64ToBytes(keyJson.publicKey_b64),
    privateKey: base64ToBytes(keyJson.privateKey_b64),
  };
}

/**
 * Create the decoupled Ed25519 hot fee-payer wallet (cannot forge APC-2 proofs).
 */
export function createFeePayerFromEnv(env: AppEnv): FeePayer {
  if (env.FEE_PAYER_MNEMONIC) {
    const account = algosdk.mnemonicToSecretKey(env.FEE_PAYER_MNEMONIC);
    return {
      addr: account.addr.toString(),
      transactionSigner: algosdk.makeBasicAccountTransactionSigner(account),
      isFalconAccount: false,
    };
  }
  if (env.NODE_ENV === "production") {
    throw new Error("FEE_PAYER_MNEMONIC is required in production");
  }
  // Ephemeral dev/test fee payer
  const account = algosdk.generateAccount();
  return {
    addr: account.addr.toString(),
    transactionSigner: algosdk.makeBasicAccountTransactionSigner(account),
    isFalconAccount: false,
  };
}

/**
 * Build configured OracleSigner set from environment variables.
 */
export function createSignerSetFromEnv(env: AppEnv): SignerSet {
  const buildFalcon = (): FalconOracleSigner => {
    if (env.ORACLE_FALCON_KEY_FILE) {
      const raw = JSON.parse(readFileSync(env.ORACLE_FALCON_KEY_FILE, "utf8")) as {
        publicKey_b64: string;
        privateKey_b64: string;
      };
      return new FalconOracleSigner({
        publicKey: base64ToBytes(raw.publicKey_b64),
        privateKey: base64ToBytes(raw.privateKey_b64),
      });
    }
    if (env.ORACLE_FALCON_SEED_HEX) {
      return FalconOracleSigner.fromSeed(hexToBytes(env.ORACLE_FALCON_SEED_HEX));
    }
    if (env.NODE_ENV === "production") {
      throw new Error(
        "Falcon signer requires ORACLE_FALCON_KEY_FILE, ORACLE_FALCON_SEED_HEX, or envelope payload in production",
      );
    }
    return FalconOracleSigner.fromSeed();
  };

  let primary: OracleSigner;
  let hybrid: OracleSigner | undefined;

  switch (env.ORACLE_SIGNER_KIND) {
    case "falcon_local": {
      primary = buildFalcon();
      if (env.ORACLE_MNEMONIC) {
        hybrid = new HybridOracleSigner(new LocalMnemonicSigner(env.ORACLE_MNEMONIC), primary);
      }
      break;
    }
    case "hybrid_local": {
      if (!env.ORACLE_MNEMONIC) {
        throw new Error("ORACLE_MNEMONIC is required for hybrid_local Ed25519 leg");
      }
      const ed = new LocalMnemonicSigner(env.ORACLE_MNEMONIC);
      const falcon = buildFalcon();
      hybrid = new HybridOracleSigner(ed, falcon);
      primary = hybrid;
      break;
    }
    case "envelope_falcon": {
      if (!env.ORACLE_ENVELOPE_KEK || !env.ORACLE_ENVELOPE_PAYLOAD) {
        throw new Error(
          "ORACLE_ENVELOPE_KEK and ORACLE_ENVELOPE_PAYLOAD are required for envelope_falcon",
        );
      }
      const kp = decryptEnvelopeFalconKey(env.ORACLE_ENVELOPE_PAYLOAD, env.ORACLE_ENVELOPE_KEK);
      primary = new FalconOracleSigner({
        publicKey: kp.publicKey,
        privateKey: kp.privateKey,
      });
      kp.privateKey.fill(0);
      break;
    }
    case "kms_ed25519": {
      if (!env.KMS_PUBLIC_KEY_BASE64 || !env.KMS_ENDPOINT) {
        throw new Error("KMS_PUBLIC_KEY_BASE64 and KMS_ENDPOINT are required for kms_ed25519");
      }
      const pubkey = base64ToBytes(env.KMS_PUBLIC_KEY_BASE64);
      const endpoint = env.KMS_ENDPOINT;
      primary = new KmsEd25519Signer({
        publicKey: pubkey,
        async kmsSign(digest: Uint8Array) {
          const res = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ digest_b64: Buffer.from(digest).toString("base64") }),
          });
          if (!res.ok) throw new Error(`KMS signer returned HTTP ${res.status}`);
          const data = (await res.json()) as { signature_b64: string };
          return base64ToBytes(data.signature_b64);
        },
      });
      break;
    }
    case "local_mnemonic": {
      if (env.NODE_ENV === "production") {
        throw new Error("ORACLE_SIGNER_KIND=local_mnemonic is forbidden in production");
      }
      primary = env.ORACLE_MNEMONIC
        ? new LocalMnemonicSigner(env.ORACLE_MNEMONIC)
        : new LocalMnemonicSigner(algosdk.secretKeyToMnemonic(algosdk.generateAccount().sk));
      break;
    }
  }

  return {
    primary,
    hybrid,
    zeroizeAll() {
      primary.zeroize?.();
      hybrid?.zeroize?.();
    },
  };
}
