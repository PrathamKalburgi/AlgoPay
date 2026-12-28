import "dotenv/config";
import algosdk from "algosdk";
import { Redis } from "ioredis";
import {
  AlgoPayClient,
  createFailoverClients,
  decodePaymentVerifiedV2Log,
  type OracleSigner,
  type PaymentEventV2Input,
} from "@algopayoracle/oracle-sdk";
import { RazorpayAdapter, StripeAdapter } from "@algopayoracle/oracle-sdk/adapters";
import { loadEnv, type AppEnv } from "./config/env.js";
import { InMemoryCaseRepo, PostgresCaseRepo, type CaseRepo } from "./db/caseRepo.js";
import { createPgPool, runMigrations } from "./db/pool.js";
import {
  InMemorySettlementRepo,
  PostgresSettlementRepo,
  type SettlementRepo,
} from "./db/settlementRepo.js";
import {
  BullMqOutboxDispatcher,
  InMemoryOutboxStore,
  OutboxPublisher,
  PostgresOutboxStore,
  type OutboxStore,
} from "./queue/outboxPublisher.js";
import { startReconciliationWorker } from "./queue/reconciliationWorker.js";
import { BullMqSettlementQueue, type SettlementQueueClient } from "./queue/settlementQueue.js";
import {
  startSettlementWorker,
  type ReconciledOnChainMatch,
} from "./queue/settlementWorker.js";
import {
  InMemoryCaseWakeupBus,
  RedisCaseWakeupBus,
  RedisOrderEventBus,
  type CaseWakeupBus,
  type OrderEventBus,
} from "./services/eventBus.js";
import { runMbrPruneOnce } from "./services/mbrKeeper.js";
import { makeRazorpayFetcher, runReconciliationOnce } from "./services/reconciler.js";
import {
  createFeePayerFromEnv,
  createSignerSetFromEnv,
  type SignerSet,
} from "./services/signerService.js";
import { createRedactedLogger } from "./telemetry/logger.js";
import { metrics } from "./telemetry/metrics.js";

export interface WorkerRuntime {
  env: AppEnv;
  repo: SettlementRepo;
  caseRepo: CaseRepo;
  queue: SettlementQueueClient;
  eventBus: OrderEventBus;
  signers: SignerSet;
  runPrune(): Promise<ReturnType<typeof runMbrPruneOnce> extends Promise<infer T> ? T : never>;
  runReconcile(): Promise<
    ReturnType<typeof runReconciliationOnce> extends Promise<infer T> ? T : never
  >;
  close(): Promise<void>;
}

export async function createWorkerRuntime(env: AppEnv): Promise<WorkerRuntime> {
  const logger = createRedactedLogger("worker", { level: env.LOG_LEVEL });
  if (!env.REDIS_URL) {
    throw new Error("Standalone worker requires REDIS_URL");
  }
  if (env.ALGOPAY_ANCHOR_ENABLED && !env.ALGO_APP_ID) {
    throw new Error("Standalone worker requires ALGO_APP_ID when ALGOPAY_ANCHOR_ENABLED=true");
  }

  const pool = env.DATABASE_URL ? createPgPool(env.DATABASE_URL) : null;
  if (pool) await runMigrations(pool);
  const repo: SettlementRepo = pool ? new PostgresSettlementRepo(pool) : new InMemorySettlementRepo();

  const redisPub = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  const redisSub = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  const queueConn = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  const workerConn = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  const reconWorkerConn = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  for (const [label, conn] of [
    ["redisPub", redisPub],
    ["redisSub", redisSub],
    ["queueConn", queueConn],
    ["workerConn", workerConn],
    ["reconWorkerConn", reconWorkerConn],
  ] as const) {
    conn.on("error", (err) => logger.error({ err, conn: label }, "redis worker connection error"));
  }

  const eventBus = new RedisOrderEventBus(redisPub, redisSub);
  const caseWakeupBus: CaseWakeupBus = new RedisCaseWakeupBus(redisPub, redisSub);
  const outboxStore: OutboxStore = pool
    ? new PostgresOutboxStore(pool)
    : new InMemoryOutboxStore();
  const caseRepo: CaseRepo = pool
    ? new PostgresCaseRepo(pool, caseWakeupBus)
    : new InMemoryCaseRepo(outboxStore, caseWakeupBus);

  const queue = new BullMqSettlementQueue(queueConn);
  const outboxDispatcher = new BullMqOutboxDispatcher(queueConn);
  const outboxPublisher = new OutboxPublisher({
    store: outboxStore,
    dispatcher: outboxDispatcher,
    logger,
  });
  outboxPublisher.start();

  const signers = createSignerSetFromEnv(env);

  const rzpLookup =
    env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET
      ? new RazorpayAdapter({
          keyId: env.RAZORPAY_KEY_ID,
          keySecret: env.RAZORPAY_KEY_SECRET,
          defaultAction: env.DEFAULT_ACTION,
        })
      : null;
  const stripeLookup =
    env.STRIPE_WEBHOOK_SECRET && env.STRIPE_API_KEY
      ? new StripeAdapter({
          webhookSecret: env.STRIPE_WEBHOOK_SECRET,
          apiKey: env.STRIPE_API_KEY,
          defaultAction: env.DEFAULT_ACTION,
        })
      : null;

  // Strictly separated reconciliation worker (never touches Algorand or triggers a second payment).
  const reconciliationWorker = startReconciliationWorker({
    connection: reconWorkerConn,
    caseRepo,
    receiptSigner: signers.primary,
    logger,
    paymentLookup: {
      async lookupPaymentStatus(req) {
        if (req.provider === "razorpay" && rzpLookup) {
          return rzpLookup.getPaymentStatus(req.payment_id);
        }
        if (req.provider === "stripe" && stripeLookup) {
          return stripeLookup.getPaymentStatus(req.payment_id);
        }
        if (req.provider === "x402") {
          return {
            status: "UNKNOWN",
            source: "x402-facilitator-no-status-api",
            source_event_id: `${req.case_id}:x402_lookup:${Date.now()}`,
            raw: {
              provider: "x402",
              facilitator_url: env.X402_FACILITATOR_URL ?? "unconfigured",
              note: "x402 facilitators do not expose a universal historical status GET API; manual review or re-submit settlement evidence required.",
            },
          };
        }
        return {
          status: "UNKNOWN",
          source: "no_lookup_configured",
          source_event_id: `${req.case_id}:lookup:${Date.now()}`,
          raw: {
            provider: req.provider,
            note: `No PaymentStatusLookup configured for provider "${req.provider}"`,
          },
        };
      },
    },
  });

  // Optional on-chain attestation worker (strictly scoped to attest-settlement jobs).
  let settlementWorker: ReturnType<typeof startSettlementWorker> | null = null;
  let feePayerAddr: string | null = null;
  let runPrune = async (): Promise<
    ReturnType<typeof runMbrPruneOnce> extends Promise<infer T> ? T : never
  > => ({
    candidates: 0,
    pruned: 0,
    txIds: [],
    headroomMicroAlgo: null,
    lowHeadroom: false,
  });

  if (env.ALGOPAY_ANCHOR_ENABLED && env.ALGO_APP_ID) {
    const feePayer = createFeePayerFromEnv(env);
    feePayerAddr = feePayer.addr;
    const clients = createFailoverClients(env.ALGO_NETWORK);
    const appId = env.ALGO_APP_ID;

    const clientCache = new Map<number, AlgoPayClient>();
    const getClient = (signer: OracleSigner): AlgoPayClient => {
      const existing = clientCache.get(signer.schemeId);
      if (existing) return existing;
      const c = new AlgoPayClient({
        signer,
        feePayer,
        network: env.ALGO_NETWORK,
        appId,
        algod: clients.algod,
        indexer: clients.indexer,
        explorerBase: clients.config.explorerBase,
      });
      clientCache.set(signer.schemeId, c);
      return c;
    };

    const primaryClient = getClient(signers.primary);
    const appAddress = algosdk.getApplicationAddress(appId).toString();

    const getHeadroomMicroAlgo = async (): Promise<bigint> => {
      const info = (await clients.algod.accountInformation(appAddress).do()) as unknown as {
        amount?: bigint | number;
        minBalance?: bigint | number;
        "min-balance"?: bigint | number;
      };
      const balance = BigInt(info.amount ?? 0);
      const minBalance = BigInt(info.minBalance ?? info["min-balance"] ?? 0);
      return balance > minBalance ? balance - minBalance : 0n;
    };

    const reconcileExistingOnChain = async (
      canonicalId: string,
    ): Promise<ReconciledOnChainMatch | null> => {
      try {
        let nextToken: string | undefined;
        for (let page = 0; page < 10; page++) {
          const req = clients.indexer
            .searchForTransactions()
            .applicationID(appId)
            .limit(50);
          if (nextToken) req.nextToken(nextToken);
          const res = (await req.do()) as unknown as {
            transactions?: Array<Record<string, unknown>>;
            nextToken?: string;
            "next-token"?: string;
          };
          for (const tx of res.transactions ?? []) {
            const logs = (tx.logs ?? []) as Array<Uint8Array | string>;
            for (const entry of logs) {
              try {
                const ev = decodePaymentVerifiedV2Log(entry);
                if (ev && ev.canonical_id === canonicalId && typeof tx.id === "string") {
                  let prunableAfter: number | undefined;
                  try {
                    const policy = await primaryClient.getPolicy(ev.currency, ev.action);
                    prunableAfter = Number(ev.timestamp + policy.minLockRetentionSecs);
                  } catch {
                    // policy lookup best-effort during crash recovery
                  }
                  return {
                    txId: tx.id,
                    explorerUrl: `${clients.config.explorerBase}/transaction/${tx.id}`,
                    schemeId: ev.scheme_id,
                    prunableAfter,
                  };
                }
              } catch {
                // ignore non-matching log entries
              }
            }
          }
          nextToken = res.nextToken ?? res["next-token"];
          if (!nextToken) break;
        }
      } catch (err) {
        logger.warn({ canonical_id: canonicalId, err }, "indexer crash recovery scan failed");
      }
      return null;
    };

    settlementWorker = startSettlementWorker({
      connection: workerConn,
      repo,
      caseRepo,
      receiptSigner: signers.primary,
      anchoringEnabled: true,
      eventBus,
      signers,
      metrics,
      logger,
      getPolicy: (currency, action) => primaryClient.getPolicy(currency, action),
      commitWithSigner: (signer: OracleSigner, event: PaymentEventV2Input) =>
        getClient(signer).verifyAndCommit(event),
      reconcileExistingOnChain,
      onDeadLetter: async (data, reason) => {
        await queue.moveToDlq(data, reason);
      },
    });

    runPrune = () =>
      runMbrPruneOnce({
        repo,
        metrics,
        logger,
        getHeadroomMicroAlgo,
        pruneOnChain: async (lockHashes) => {
          const res = await primaryClient.pruneExpiredLocks(lockHashes);
          return {
            txId: res.txId,
            deletedHashes:
              Number(res.deleted) === lockHashes.length
                ? lockHashes.map((h) => Buffer.from(h))
                : [],
          };
        },
      });
  }

  const fetchRecentRazorpay =
    env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET
      ? makeRazorpayFetcher({
          keyId: env.RAZORPAY_KEY_ID,
          keySecret: env.RAZORPAY_KEY_SECRET,
          defaultAction: env.DEFAULT_ACTION,
        })
      : undefined;

  const runReconcile = () =>
    runReconciliationOnce({
      repo,
      queue,
      logger,
      fetchRecentRazorpay,
    });

  const pruneTimer = setInterval(() => {
    void runPrune();
  }, env.MBR_PRUNE_INTERVAL_MS);
  pruneTimer.unref?.();

  const reconcileTimer = setInterval(() => {
    void runReconcile();
  }, env.RECONCILE_INTERVAL_MS);
  reconcileTimer.unref?.();

  logger.info(
    {
      network: env.ALGO_NETWORK,
      anchoringEnabled: env.ALGOPAY_ANCHOR_ENABLED,
      appId: env.ALGO_APP_ID,
      feePayer: feePayerAddr,
      signerScheme: signers.primary.schemeId,
    },
    "worker runtime started",
  );

  return {
    env,
    repo,
    caseRepo,
    queue,
    eventBus,
    signers,
    runPrune,
    runReconcile,
    async close() {
      clearInterval(pruneTimer);
      clearInterval(reconcileTimer);
      outboxPublisher.stop();
      await reconciliationWorker.close();
      await settlementWorker?.close();
      await outboxDispatcher.close();
      await queue.close();
      await caseWakeupBus.close();
      await eventBus.close();
      signers.zeroizeAll?.();
      await Promise.all([
        redisPub.quit(),
        redisSub.quit(),
        queueConn.quit(),
        workerConn.quit(),
        reconWorkerConn.quit(),
        pool ? pool.end() : Promise.resolve(),
      ]);
      logger.info("worker runtime shut down cleanly");
    },
  };
}

// Standalone entrypoint when executed directly (`node dist/worker.js`)
const isMain = process.argv[1]?.endsWith("worker.js") || process.argv[1]?.endsWith("worker.ts");
if (isMain) {
  const env = loadEnv();
  const logger = createRedactedLogger("worker", { level: env.LOG_LEVEL });
  createWorkerRuntime(env)
    .then((runtime) => {
      const shutdown = (signal: string) => {
        logger.info({ signal }, "received shutdown signal");
        void runtime.close().finally(() => process.exit(0));
      };
      process.on("SIGTERM", () => shutdown("SIGTERM"));
      process.on("SIGINT", () => shutdown("SIGINT"));
    })
    .catch((err) => {
      logger.error({ err }, "fatal worker startup error");
      process.exit(1);
    });
}
