import crypto from "node:crypto";
import { z } from "zod";
import type { NetworkKind } from "@algopayoracle/oracle-sdk";

export type NodeEnv = "development" | "test" | "production";
export type OracleSignerKind =
  | "falcon_local"
  | "hybrid_local"
  | "kms_ed25519"
  | "envelope_falcon"
  | "local_mnemonic";

export interface AppEnv {
  NODE_ENV: NodeEnv;
  PORT: number;
  ADMIN_PORT: number;
  ADMIN_BIND_HOST: string;
  ALGOPAY_ANCHOR_ENABLED: boolean;
  ALGO_NETWORK: NetworkKind;
  ALGO_APP_ID: number | null;
  FEE_PAYER_MNEMONIC: string | null;
  ORACLE_SIGNER_KIND: OracleSignerKind;
  ORACLE_MNEMONIC: string | null;
  ORACLE_FALCON_SEED_HEX: string | null;
  ORACLE_FALCON_KEY_FILE: string | null;
  ORACLE_ENVELOPE_KEK: string | null;
  ORACLE_ENVELOPE_PAYLOAD: string | null;
  KMS_PUBLIC_KEY_BASE64: string | null;
  KMS_ENDPOINT: string | null;
  REDIS_URL: string | null;
  DATABASE_URL: string | null;
  SSE_TOKEN_SECRET: string;
  SSE_TOKEN_TTL_SECS: number;
  SSE_MAX_GLOBAL: number;
  SSE_MAX_PER_IP: number;
  READ_API_KEY: string | null;
  PUBLIC_READ_ENABLED: boolean;
  ADMIN_SESSION_SECRET: string;
  ADMIN_MTLS_REQUIRED: boolean;
  ALLOWED_ORIGINS: string[];
  DEMO_MODE: boolean;
  RUN_EMBEDDED_WORKER: boolean;
  RAZORPAY_KEY_ID: string | null;
  RAZORPAY_KEY_SECRET: string | null;
  RAZORPAY_WEBHOOK_SECRET: string | null;
  STRIPE_WEBHOOK_SECRET: string | null;
  STRIPE_API_KEY: string | null;
  X402_FACILITATOR_URL: string | null;
  X402_PAY_TO: string | null;
  X402_NETWORK_CAIP2: string | null;
  PAYU_MERCHANT_KEY: string | null;
  PAYU_SALT: string | null;
  PHONEPE_SALT_KEY: string | null;
  PHONEPE_SALT_INDEX: string | null;
  GENERIC_HMAC_SECRET: string | null;
  GENERIC_HMAC_HEADER: string;
  MBR_PRUNE_INTERVAL_MS: number;
  RECONCILE_INTERVAL_MS: number;
  DEFAULT_ACTION: string;
  LOG_LEVEL: string;
}

const optStr = z
  .string()
  .optional()
  .transform((v) => {
    const trimmed = v?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : null;
  });

const boolFromStr = (defaultVal: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === "") return defaultVal;
      const lower = v.trim().toLowerCase();
      return lower === "true" || lower === "1" || lower === "yes";
    });

const intFromStr = (defaultVal: number, min = 1) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === "") return defaultVal;
      const parsed = Number(v);
      return parsed;
    })
    .refine((n) => Number.isSafeInteger(n) && n >= min, {
      message: `must be an integer >= ${min}`,
    });

const RawEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).optional().default("development"),
  PORT: intFromStr(5000, 1),
  ADMIN_PORT: intFromStr(5001, 1),
  ADMIN_BIND_HOST: z.string().optional().transform((v) => v?.trim() || "127.0.0.1"),
  ALGOPAY_ANCHOR_ENABLED: z.string().optional(),
  ALGO_NETWORK: z.enum(["localnet", "testnet", "mainnet"]).optional().default("testnet"),
  ALGO_APP_ID: z
    .string()
    .optional()
    .transform((v) => {
      const trimmed = v?.trim();
      if (!trimmed) return null;
      return Number(trimmed);
    })
    .refine((n) => n === null || (Number.isSafeInteger(n) && n > 0), {
      message: "ALGO_APP_ID must be a positive safe integer",
    }),
  FEE_PAYER_MNEMONIC: optStr,
  ORACLE_SIGNER_KIND: z
    .enum(["falcon_local", "hybrid_local", "kms_ed25519", "envelope_falcon", "local_mnemonic"])
    .optional(),
  ORACLE_MNEMONIC: optStr,
  ORACLE_FALCON_SEED_HEX: optStr,
  ORACLE_FALCON_KEY_FILE: optStr,
  ORACLE_ENVELOPE_KEK: optStr,
  ORACLE_ENVELOPE_PAYLOAD: optStr,
  KMS_PUBLIC_KEY_BASE64: optStr,
  KMS_ENDPOINT: optStr,
  REDIS_URL: optStr,
  DATABASE_URL: optStr,
  SSE_TOKEN_SECRET: optStr,
  SSE_TOKEN_TTL_SECS: intFromStr(900, 30),
  SSE_MAX_GLOBAL: intFromStr(200, 1),
  SSE_MAX_PER_IP: intFromStr(3, 1),
  READ_API_KEY: optStr,
  PUBLIC_READ_ENABLED: boolFromStr(false),
  ADMIN_SESSION_SECRET: optStr,
  ADMIN_MTLS_REQUIRED: boolFromStr(false),
  ALLOWED_ORIGINS: optStr,
  DEMO_MODE: boolFromStr(false),
  RUN_EMBEDDED_WORKER: z.string().optional(),
  RAZORPAY_KEY_ID: optStr,
  RAZORPAY_KEY_SECRET: optStr,
  RAZORPAY_WEBHOOK_SECRET: optStr,
  STRIPE_WEBHOOK_SECRET: optStr,
  STRIPE_API_KEY: optStr,
  X402_FACILITATOR_URL: optStr,
  X402_PAY_TO: optStr,
  X402_NETWORK_CAIP2: optStr,
  PAYU_MERCHANT_KEY: optStr,
  PAYU_SALT: optStr,
  PHONEPE_SALT_KEY: optStr,
  PHONEPE_SALT_INDEX: optStr,
  GENERIC_HMAC_SECRET: optStr,
  GENERIC_HMAC_HEADER: z.string().optional().transform((v) => v?.trim() || "x-algopay-signature"),
  MBR_PRUNE_INTERVAL_MS: intFromStr(3_600_000, 1_000),
  RECONCILE_INTERVAL_MS: intFromStr(300_000, 1_000),
  DEFAULT_ACTION: z.string().optional().transform((v) => v?.trim() || "unlock"),
  LOG_LEVEL: z.string().optional().transform((v) => v?.trim() || "info"),
});

export function loadEnv(raw: NodeJS.ProcessEnv = process.env): AppEnv {
  const parsed = RawEnvSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const d = parsed.data;
  const isProd = d.NODE_ENV === "production";
  const anchorRaw = d.ALGOPAY_ANCHOR_ENABLED?.trim().toLowerCase();
  const anchorEnabled =
    anchorRaw === undefined || anchorRaw === ""
      ? Boolean(d.ALGO_APP_ID)
      : anchorRaw === "true" || anchorRaw === "1" || anchorRaw === "yes";
  const errors: string[] = [];

  if (isProd) {
    if (!d.REDIS_URL) errors.push("REDIS_URL is required in production");
    if (!d.DATABASE_URL) errors.push("DATABASE_URL is required in production");
    if (anchorEnabled) {
      if (!d.ALGO_APP_ID) {
        errors.push("ALGO_APP_ID is required in production when ALGOPAY_ANCHOR_ENABLED=true");
      }
      if (!d.FEE_PAYER_MNEMONIC) {
        errors.push(
          "FEE_PAYER_MNEMONIC is required in production when ALGOPAY_ANCHOR_ENABLED=true",
        );
      }
    }
    if (!d.SSE_TOKEN_SECRET) errors.push("SSE_TOKEN_SECRET is required in production");
    if (!d.ALLOWED_ORIGINS) errors.push("ALLOWED_ORIGINS is required in production");
    if (d.DEMO_MODE) errors.push("DEMO_MODE=true is forbidden in production");
    if (d.ORACLE_SIGNER_KIND === "local_mnemonic") {
      errors.push("ORACLE_SIGNER_KIND=local_mnemonic is dev-only and forbidden in production");
    }
    if (d.RAZORPAY_KEY_ID && d.RAZORPAY_KEY_SECRET && !d.RAZORPAY_WEBHOOK_SECRET) {
      errors.push(
        "RAZORPAY_WEBHOOK_SECRET is required in production when Razorpay credentials are configured",
      );
    }
  }

  if (errors.length > 0) {
    throw new Error(`Environment validation failed:\n  - ${errors.join("\n  - ")}`);
  }

  const allowedOrigins = d.ALLOWED_ORIGINS
    ? d.ALLOWED_ORIGINS.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : ["http://localhost:5173", "http://localhost:3000"];

  const runEmbeddedRaw = d.RUN_EMBEDDED_WORKER?.trim().toLowerCase();
  const runEmbeddedWorker =
    runEmbeddedRaw === undefined || runEmbeddedRaw === ""
      ? !isProd
      : runEmbeddedRaw === "true" || runEmbeddedRaw === "1" || runEmbeddedRaw === "yes";

  const devSecretFallback = isProd ? "" : crypto.randomBytes(32).toString("hex");
  const adminSecretFallback = isProd
    ? d.SSE_TOKEN_SECRET ?? ""
    : crypto.randomBytes(32).toString("hex");

  return {
    NODE_ENV: d.NODE_ENV,
    PORT: d.PORT,
    ADMIN_PORT: d.ADMIN_PORT,
    ADMIN_BIND_HOST: d.ADMIN_BIND_HOST,
    ALGOPAY_ANCHOR_ENABLED: anchorEnabled,
    ALGO_NETWORK: d.ALGO_NETWORK,
    ALGO_APP_ID: d.ALGO_APP_ID,
    FEE_PAYER_MNEMONIC: d.FEE_PAYER_MNEMONIC,
    ORACLE_SIGNER_KIND: d.ORACLE_SIGNER_KIND ?? (isProd ? "falcon_local" : "falcon_local"),
    ORACLE_MNEMONIC: d.ORACLE_MNEMONIC,
    ORACLE_FALCON_SEED_HEX: d.ORACLE_FALCON_SEED_HEX,
    ORACLE_FALCON_KEY_FILE: d.ORACLE_FALCON_KEY_FILE,
    ORACLE_ENVELOPE_KEK: d.ORACLE_ENVELOPE_KEK,
    ORACLE_ENVELOPE_PAYLOAD: d.ORACLE_ENVELOPE_PAYLOAD,
    KMS_PUBLIC_KEY_BASE64: d.KMS_PUBLIC_KEY_BASE64,
    KMS_ENDPOINT: d.KMS_ENDPOINT,
    REDIS_URL: d.REDIS_URL,
    DATABASE_URL: d.DATABASE_URL,
    SSE_TOKEN_SECRET: d.SSE_TOKEN_SECRET ?? devSecretFallback,
    SSE_TOKEN_TTL_SECS: d.SSE_TOKEN_TTL_SECS,
    SSE_MAX_GLOBAL: d.SSE_MAX_GLOBAL,
    SSE_MAX_PER_IP: d.SSE_MAX_PER_IP,
    READ_API_KEY: d.READ_API_KEY,
    PUBLIC_READ_ENABLED: d.PUBLIC_READ_ENABLED,
    ADMIN_SESSION_SECRET: d.ADMIN_SESSION_SECRET ?? adminSecretFallback,
    ADMIN_MTLS_REQUIRED: d.ADMIN_MTLS_REQUIRED,
    ALLOWED_ORIGINS: allowedOrigins,
    DEMO_MODE: isProd ? false : d.DEMO_MODE,
    RUN_EMBEDDED_WORKER: runEmbeddedWorker,
    RAZORPAY_KEY_ID: d.RAZORPAY_KEY_ID,
    RAZORPAY_KEY_SECRET: d.RAZORPAY_KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: d.RAZORPAY_WEBHOOK_SECRET,
    STRIPE_WEBHOOK_SECRET: d.STRIPE_WEBHOOK_SECRET,
    STRIPE_API_KEY: d.STRIPE_API_KEY,
    X402_FACILITATOR_URL: d.X402_FACILITATOR_URL,
    X402_PAY_TO: d.X402_PAY_TO,
    X402_NETWORK_CAIP2: d.X402_NETWORK_CAIP2,
    PAYU_MERCHANT_KEY: d.PAYU_MERCHANT_KEY,
    PAYU_SALT: d.PAYU_SALT,
    PHONEPE_SALT_KEY: d.PHONEPE_SALT_KEY,
    PHONEPE_SALT_INDEX: d.PHONEPE_SALT_INDEX,
    GENERIC_HMAC_SECRET: d.GENERIC_HMAC_SECRET,
    GENERIC_HMAC_HEADER: d.GENERIC_HMAC_HEADER,
    MBR_PRUNE_INTERVAL_MS: d.MBR_PRUNE_INTERVAL_MS,
    RECONCILE_INTERVAL_MS: d.RECONCILE_INTERVAL_MS,
    DEFAULT_ACTION: d.DEFAULT_ACTION,
    LOG_LEVEL: d.LOG_LEVEL,
  };
}
