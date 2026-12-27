import "dotenv/config";
import algosdk from "algosdk";
import { Redis } from "ioredis";
import {
  AlgoPayClient,
  ProofVerifier,
  createFailoverClients,
  getKnownGenesisHashBytes,
  hexToBytes,
} from "@algopayoracle/oracle-sdk";
import {
  GenericHmacAdapter,
  PayUAdapter,
  PhonePeAdapter,
  RazorpayAdapter,
  StripeAdapter,
} from "@algopayoracle/oracle-sdk/adapters";
import { createOrderStore } from "@algopayoracle/oracle-sdk/stores";
import { createAdminApp, createAdminLogBroadcaster } from "./adminApp.js";
import { createPublicApp } from "./app.js";
import { loadEnv } from "./config/env.js";
import { createPgPool, runMigrations } from "./db/pool.js";
import {
  InMemorySettlementRepo,
  PostgresSettlementRepo,
  type SettlementRepo,
} from "./db/settlementRepo.js";
import {
  BullMqSettlementQueue,
  InlineSettlementQueue,
  type SettlementQueueClient,
} from "./queue/settlementQueue.js";
import {
  InMemoryOrderEventBus,
  RedisOrderEventBus,
  type OrderEventBus,
} from "./services/eventBus.js";
import {
  createFeePayerFromEnv,
  createSignerSetFromEnv,
} from "./services/signerService.js";
import { createRedactedLogger } from "./telemetry/logger.js";
import { defaultMetrics } from "./telemetry/metrics.js";
import { createWorkerRuntime, type WorkerRuntime } from "./worker.js";

function decodeGlobalStateKey(raw: Uint8Array | string): string {
  if (raw instanceof Uint8Array) return Buffer.from(raw).toString("utf8");
  return Buffer.from(raw, "base64").toString("utf8");
}

async function readContractFlags(
  algod: algosdk.Algodv2,
  appId: number,
): Promise<{ paused: boolean; immutable: boolean }> {
  type GlobalStateEntry = {
    key: Uint8Array | string;
    value: { type: number | bigint; uint?: number | bigint };
  };
  const appInfo = (await algod.getApplicationByID(appId).do()) as unknown as {
    params?: {
      globalState?: GlobalStateEntry[];
      "global-state"?: GlobalStateEntry[];
    };
  };
  const state = appInfo.params?.globalState ?? appInfo.params?.["global-state"] ?? [];
  let paused = false;
  let immutable = false;
  for (const entry of state) {
    if (Number(entry.value.type) !== 2) continue;
    const key = decodeGlobalStateKey(entry.key);
    if (key === "paused") paused = BigInt(entry.value.uint ?? 0) === 1n;
    else if (key === "immutable") immutable = BigInt(entry.value.uint ?? 0) === 1n;
  }
  return { paused, immutable };
}

async function main() {
  const env = loadEnv();
  const logBroadcaster = createAdminLogBroadcaster();
  const logger = createRedactedLogger("server", {
    level: env.LOG_LEVEL,
    onLog: (entry) => logBroadcaster.push(entry),
  });

  // Persistence setup (fail-fast in prod already enforced by loadEnv)
  const pool = env.DATABASE_URL ? createPgPool(env.DATABASE_URL) : null;
  if (pool) await runMigrations(pool);
  const settlementRepo: SettlementRepo = pool
    ? new PostgresSettlementRepo(pool)
    : new InMemorySettlementRepo();

  const redisClient = env.REDIS_URL ? new Redis(env.REDIS_URL, { maxRetriesPerRequest: null }) : null;
  const redisSub = env.REDIS_URL ? new Redis(env.REDIS_URL, { maxRetriesPerRequest: null }) : null;

  const orderStore = createOrderStore({
    redisClient: redisClient as never,
    pgClient: pool as never,
  });

  const eventBus: OrderEventBus =
    redisClient && redisSub
      ? new RedisOrderEventBus(redisClient, redisSub)
      : new InMemoryOrderEventBus();

  const queue: SettlementQueueClient = redisClient
    ? new BullMqSettlementQueue(redisClient)
    : new InlineSettlementQueue();

  // Algorand clients + signers
  const clients = createFailoverClients(env.ALGO_NETWORK);
  const feePayer = createFeePayerFromEnv(env);
  const signers = createSignerSetFromEnv(env);
  const knownGh = getKnownGenesisHashBytes(env.ALGO_NETWORK);

  const oracleClient = env.ALGO_APP_ID
    ? new AlgoPayClient({
        signer: signers.primary,
        feePayer,
        network: env.ALGO_NETWORK,
        appId: env.ALGO_APP_ID,
        algod: clients.algod,
        indexer: clients.indexer,
        explorerBase: clients.config.explorerBase,
      })
    : null;

  const proofVerifier = new ProofVerifier({
    indexer: clients.indexer,
    network: env.ALGO_NETWORK,
  });

  // Payment provider adapters
  const razorpayAdapter =
    env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET
      ? new RazorpayAdapter({
          keyId: env.RAZORPAY_KEY_ID,
          keySecret: env.RAZORPAY_KEY_SECRET,
          webhookSecret: env.RAZORPAY_WEBHOOK_SECRET ?? undefined,
          orderStore,
          defaultAction: env.DEFAULT_ACTION,
        })
      : undefined;

  const stripeAdapter = env.STRIPE_WEBHOOK_SECRET
    ? new StripeAdapter({
        webhookSecret: env.STRIPE_WEBHOOK_SECRET,
        defaultAction: env.DEFAULT_ACTION,
      })
    : undefined;

  const payuAdapter =
    env.PAYU_MERCHANT_KEY && env.PAYU_SALT
      ? new PayUAdapter({
          merchantKey: env.PAYU_MERCHANT_KEY,
          salt: env.PAYU_SALT,
          defaultAction: env.DEFAULT_ACTION,
        })
      : undefined;

  const phonepeAdapter =
    env.PHONEPE_SALT_KEY && env.PHONEPE_SALT_INDEX
      ? new PhonePeAdapter({
          saltKey: env.PHONEPE_SALT_KEY,
          saltIndex: env.PHONEPE_SALT_INDEX,
          defaultAction: env.DEFAULT_ACTION,
        })
      : undefined;

  const genericAdapter = env.GENERIC_HMAC_SECRET
    ? new GenericHmacAdapter({
        provider: "generic",
        secret: env.GENERIC_HMAC_SECRET,
        signatureHeader: env.GENERIC_HMAC_HEADER,
        extractEvent: (body: unknown) => {
          const b = body as Record<string, unknown> | null;
          if (!b || typeof b.payment_id !== "string" || typeof b.amount_minor !== "number") {
            return null;
          }
          return {
            provider: "generic",
            payment_id: b.payment_id,
            amount_minor: b.amount_minor,
            currency: typeof b.currency === "string" ? b.currency : "USD",
            action: typeof b.action === "string" ? b.action : env.DEFAULT_ACTION,
          };
        },
      })
    : undefined;

  // Optional embedded worker (dev default true, prod default false)
  let embeddedWorker: WorkerRuntime | null = null;
  if (env.RUN_EMBEDDED_WORKER && env.REDIS_URL && env.ALGO_APP_ID) {
    embeddedWorker = await createWorkerRuntime(env);
  }

  const appAddress = env.ALGO_APP_ID
    ? algosdk.getApplicationAddress(env.ALGO_APP_ID).toString()
    : null;

  const publicApp = createPublicApp({
    env,
    orderStore,
    settlementRepo,
    queue,
    eventBus,
    metrics: defaultMetrics.metrics,
    logger,
    adapters: {
      razorpay: razorpayAdapter,
      stripe: stripeAdapter,
      payu: payuAdapter,
      phonepe: phonepeAdapter,
      generic: genericAdapter,
    },
    oracleInfo: {
      oracle_key_id: Buffer.from(signers.primary.keyId).toString("base64"),
      scheme_id: signers.primary.schemeId,
      genesis_hash: knownGh ? Buffer.from(knownGh).toString("base64") : "",
      explorer_base: clients.config.explorerBase,
    },
    getChainStats: oracleClient
      ? async () => {
          const [totalVerified, oracleCount, activeOracleCount, flags] = await Promise.all([
            oracleClient.getStats(),
            oracleClient.getOracleCount(),
            oracleClient.getActiveOracleCount(),
            readContractFlags(clients.algod, oracleClient.appId),
          ]);
          return {
            total_verified: Number(totalVerified),
            oracle_count: Number(oracleCount),
            active_oracle_count: Number(activeOracleCount),
            paused: flags.paused,
            immutable: flags.immutable,
          };
        }
      : undefined,
    verifyOnChain: async (txId) => {
      if (!env.ALGO_APP_ID) {
        return { valid: false, txId, reason: "ALGO_APP_ID not configured" };
      }
      return proofVerifier.verifyOnChain(txId, {
        expectedAppId: env.ALGO_APP_ID,
        expectedGenesisHash: knownGh ?? undefined,
      });
    },
    verifyOffchain: (proof) =>
      proofVerifier.verifyOffchain(proof, {
        expectedOraclePublicKey: signers.primary.publicKey,
        expectedKeyId: signers.primary.keyId,
        expectedAppId: env.ALGO_APP_ID ?? undefined,
        expectedGenesisHash: knownGh ?? undefined,
      }),
    readinessChecks: {
      checkAlgod: async () => {
        const st = await clients.algod.status().do();
        const round = st.lastRound ?? (st as unknown as Record<string, unknown>)["last-round"];
        return { ok: true, round: Number(round) };
      },
      checkRedis: redisClient
        ? async () => ({ ok: (await redisClient.ping()) === "PONG" })
        : undefined,
      checkPostgres: pool
        ? async () => {
            await pool.query("SELECT 1");
            return { ok: true };
          }
        : undefined,
      checkFeePayerBalance: async () => {
        const info = (await clients.algod.accountInformation(feePayer.addr).do()) as unknown as {
          amount?: bigint | number;
        };
        const microAlgo = BigInt(info.amount ?? 0);
        return { ok: microAlgo > 2_000_000n, microAlgo };
      },
      checkContractMbrHeadroom: appAddress
        ? async () => {
            const info = (await clients.algod.accountInformation(appAddress).do()) as unknown as {
              amount?: bigint | number;
              minBalance?: bigint | number;
              "min-balance"?: bigint | number;
            };
            const bal = BigInt(info.amount ?? 0);
            const mb = BigInt(info.minBalance ?? info["min-balance"] ?? 0);
            const headroom = bal > mb ? bal - mb : 0n;
            defaultMetrics.metrics.mbrHeadroomMicroAlgo.set(Number(headroom));
            return { ok: headroom > 500_000n, microAlgo: headroom };
          }
        : undefined,
    },
  });

  const adminApp = createAdminApp({
    env,
    metricsBundle: defaultMetrics,
    logBroadcaster,
    getStatus: async () => ({
      network: env.ALGO_NETWORK,
      app_id: env.ALGO_APP_ID,
      fee_payer: feePayer.addr,
      signer_scheme: signers.primary.schemeId,
      oracle_key_id: Buffer.from(signers.primary.keyId).toString("base64"),
      embedded_worker: Boolean(embeddedWorker),
      demo_mode: env.DEMO_MODE,
    }),
    triggerPrune: async () => {
      if (!embeddedWorker) {
        return { candidates: 0, pruned: 0, txIds: [], headroomMicroAlgo: null, lowHeadroom: false };
      }
      return embeddedWorker.runPrune();
    },
    triggerReconcile: async () => {
      if (!embeddedWorker) {
        return { scanned: 0, enqueued: 0, alreadyKnown: 0, errors: 0 };
      }
      return embeddedWorker.runReconcile();
    },
    checkOracle: async (keyIdHex) => {
      if (!oracleClient) return { key_id: keyIdHex, active: false, reason: "no app_id configured" };
      const active = await oracleClient.isOracleActive(hexToBytes(keyIdHex));
      return { key_id: keyIdHex, active };
    },
    checkPolicy: async (currency, action) => {
      if (!oracleClient) return { currency, action, error: "no app_id configured" };
      const policy = await oracleClient.getPolicy(currency, action);
      return {
        currency,
        action,
        min_amount_minor: policy.minAmountMinor.toString(),
        max_amount_minor: policy.maxAmountMinor.toString(),
        max_ttl_secs: policy.maxTtlSecs.toString(),
        min_lock_retention_secs: policy.minLockRetentionSecs.toString(),
        allowed_scheme_mask: policy.allowedSchemeMask,
        hybrid_threshold_minor: policy.hybridThresholdMinor.toString(),
        enabled: policy.enabled,
      };
    },
  });

  const publicServer = publicApp.listen(env.PORT, () => {
    logger.info({ port: env.PORT, network: env.ALGO_NETWORK, appId: env.ALGO_APP_ID }, "public API listening");
  });
  const adminServer = adminApp.listen(env.ADMIN_PORT, env.ADMIN_BIND_HOST, () => {
    logger.info(
      { port: env.ADMIN_PORT, host: env.ADMIN_BIND_HOST },
      "isolated operational adminApp listening",
    );
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, "shutting down servers");
    publicServer.close();
    adminServer.close();
    void Promise.all([
      embeddedWorker?.close(),
      queue.close(),
      eventBus.close(),
      redisClient?.quit(),
      redisSub?.quit(),
      pool?.end(),
    ]).finally(() => {
      signers.zeroizeAll?.();
      process.exit(0);
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("Fatal server startup error:", err);
  process.exit(1);
});
