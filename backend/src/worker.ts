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
import { loadEnv, type AppEnv } from "./config/env.js";
import { createPgPool, runMigrations } from "./db/pool.js";
import {
  InMemorySettlementRepo,
  PostgresSettlementRepo,
  type SettlementRepo,
} from "./db/settlementRepo.js";
import { BullMqSettlementQueue, type SettlementQueueClient } from "./queue/settlementQueue.js";
import {
  startSettlementWorker,
  type ReconciledOnChainMatch,
} from "./queue/settlementWorker.js";
import { RedisOrderEventBus, type OrderEventBus } from "./services/eventBus.js";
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
  if (!env.ALGO_APP_ID) {
    throw new Error("Standalone worker requires ALGO_APP_ID");
  }

  const pool = env.DATABASE_URL ? createPgPool(env.DATABASE_URL) : null;
  if (pool) await runMigrations(pool);
  const repo: SettlementRepo = pool ? new PostgresSettlementRepo(pool) : new InMemorySettlementRepo();

  const redisPub = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  const redisSub = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  const queueConn = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  const workerConn = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });

  const eventBus = new RedisOrderEventBus(redisPub, redisSub);
  const queue = new BullMqSettlementQueue(queueConn);

  const feePayer = createFeePayerFromEnv(env);
  const signers = createSignerSetFromEnv(env);
  const clients = createFailoverClients(env.ALGO_NETWORK);

  const clientCache = new Map<number, AlgoPayClient>();
  const getClient = (signer: OracleSigner): AlgoPayClient => {
    const existing = clientCache.get(signer.schemeId);
    if (existing) return existing;
    const c = new AlgoPayClient({
      signer,
      feePayer,
      network: env.ALGO_NETWORK,
      appId: env.ALGO_APP_ID!,
      algod: clients.algod,
      indexer: clients.indexer,
      explorerBase: clients.config.explorerBase,
    });
    clientCache.set(signer.schemeId, c);
    return c;
  };

  const primaryClient = getClient(signers.primary);
  const appAddress = algosdk.getApplicationAddress(env.ALGO_APP_ID).toString();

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
      const res = (await clients.indexer
        .searchForTransactions()
        .applicationID(env.ALGO_APP_ID!)
        .limit(50)
        .do()) as unknown as {
        transactions?: Array<Record<string, unknown>>;
      };
      for (const tx of res.transactions ?? []) {
        const logs = (tx.logs ?? []) as Array<Uint8Array | string>;
        for (const entry of logs) {
          try {
            const ev = decodePaymentVerifiedV2Log(entry);
            if (ev && ev.canonical_id === canonicalId && typeof tx.id === "string") {
              return {
                txId: tx.id,
                explorerUrl: `${clients.config.explorerBase}/transaction/${tx.id}`,
                schemeId: ev.scheme_id,
              };
            }
          } catch {
            // ignore non-matching log entries
          }
        }
      }
    } catch (err) {
      logger.warn({ canonical_id: canonicalId, err }, "indexer crash recovery scan failed");
    }
    return null;
  };

  const worker = startSettlementWorker({
    connection: workerConn,
    repo,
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

  const runPrune = () =>
    runMbrPruneOnce({
      repo,
      metrics,
      logger,
      getHeadroomMicroAlgo,
      pruneOnChain: async (lockHashes) => {
        const res = await primaryClient.pruneExpiredLocks(lockHashes);
        return {
          txId: res.txId,
          // Only mark all chunk hashes when full chunk deleted; partial batches re-checked next cycle.
          deletedHashes:
            Number(res.deleted) === lockHashes.length
              ? lockHashes.map((h) => Buffer.from(h))
              : [],
        };
      },
    });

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
      appId: env.ALGO_APP_ID,
      feePayer: feePayer.addr,
      signerScheme: signers.primary.schemeId,
    },
    "settlement worker started",
  );

  return {
    env,
    repo,
    queue,
    eventBus,
    signers,
    runPrune,
    runReconcile,
    async close() {
      clearInterval(pruneTimer);
      clearInterval(reconcileTimer);
      await worker.close();
      await queue.close();
      await eventBus.close();
      signers.zeroizeAll?.();
      await Promise.all([
        redisPub.quit(),
        redisSub.quit(),
        queueConn.quit(),
        workerConn.quit(),
        pool ? pool.end() : Promise.resolve(),
      ]);
      logger.info("settlement worker shut down cleanly");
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
