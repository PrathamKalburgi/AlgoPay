import crypto from "node:crypto";
import cors from "cors";
import express, { type Express, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import {
  CURRENCY_RE,
  base64ToBytes,
  bytesToHex,
  canonicalJsonHash,
  computePaymentTermsFingerprint,
  hashPaymentProvenance,
  hexToBytes,
  type OracleSigner,
  type PaymentEventV2,
  type VerifyOffchainResult,
  type VerifyOnChainResult,
} from "@algopayoracle/oracle-sdk";
import type { PaymentAdapter, RazorpayAdapter } from "@algopayoracle/oracle-sdk/adapters";
import type { OrderStore } from "@algopayoracle/oracle-sdk/stores";
import type { AppEnv } from "./config/env.js";
import type { CaseRepo } from "./db/caseRepo.js";
import type { SettlementRepo, SettlementRow, SettlementStatus } from "./db/settlementRepo.js";
import { createRawBodyMiddleware } from "./middleware/rawBody.js";
import {
  SseConnectionTracker,
  mintSseToken,
  verifySseToken,
} from "./middleware/sseAuth.js";
import { toBullMqJobId, type SettlementQueueClient } from "./queue/settlementQueue.js";
import { createCasesRouter } from "./routes/cases.js";
import { createX402DemoRouter } from "./routes/x402Demo.js";
import {
  createX402ResourceRouter,
  type X402ResourceCatalogEntry,
} from "./routes/x402Resource.js";
import type { X402FacilitatorClient } from "@algopayoracle/oracle-sdk/adapters/x402";
import {
  InMemoryCaseWakeupBus,
  type CaseWakeupBus,
  type OrderEventBus,
} from "./services/eventBus.js";
import {
  createRedactedLogger,
  createRequestContextMiddleware,
} from "./telemetry/logger.js";
import type { AlgoPayMetrics } from "./telemetry/metrics.js";

const CreateOrderSchema = z
  .object({
    amount_minor: z.number().int().safe().positive(),
    currency: z
      .string()
      .transform((s) => s.toUpperCase())
      .refine((s) => CURRENCY_RE.test(s), "currency must be 3-letter ISO-4217 code")
      .optional()
      .default("INR"),
    action: z
      .string()
      .min(1)
      .max(64)
      .refine((s) => s !== "*", 'action "*" is reserved for wildcard policies')
      .optional()
      .default("unlock"),
    metadata_hash: z.string().optional(),
  })
  .passthrough();

export interface PublicAppOracleInfo {
  oracle_key_id: string;
  oracle_public_key_b64?: string;
  scheme_id: number;
  genesis_hash: string;
  explorer_base: string;
}

export interface ReadinessChecks {
  checkAlgod?: () => Promise<{ ok: boolean; round?: number; error?: string }>;
  checkRedis?: () => Promise<{ ok: boolean; error?: string }>;
  checkPostgres?: () => Promise<{ ok: boolean; error?: string }>;
  checkFeePayerBalance?: () => Promise<{ ok: boolean; microAlgo?: bigint; error?: string }>;
  checkContractMbrHeadroom?: () => Promise<{ ok: boolean; microAlgo?: bigint; error?: string }>;
}

export interface PublicAppDeps {
  env: AppEnv;
  orderStore: OrderStore;
  settlementRepo: SettlementRepo;
  queue: SettlementQueueClient;
  eventBus: OrderEventBus;
  metrics: AlgoPayMetrics;
  oracleInfo: PublicAppOracleInfo;
  adapters?: {
    razorpay?: RazorpayAdapter;
    stripe?: PaymentAdapter;
    payu?: PaymentAdapter;
    phonepe?: PaymentAdapter;
    generic?: PaymentAdapter;
  };
  getChainStats?: () => Promise<{
    total_verified: number;
    oracle_count: number;
    active_oracle_count: number;
    paused: boolean;
    immutable: boolean;
  }>;
  verifyOnChain?: (txId: string) => Promise<VerifyOnChainResult>;
  verifyOffchain?: (proof: unknown) => VerifyOffchainResult;
  readinessChecks?: ReadinessChecks;
  sseTracker?: SseConnectionTracker;
  caseRepo?: CaseRepo;
  receiptSigner?: OracleSigner;
  caseWakeupBus?: CaseWakeupBus;
  x402Facilitator?: X402FacilitatorClient;
  x402PayTo?: string;
  x402NetworkCaip2?: string;
  x402Catalog?: Record<string, X402ResourceCatalogEntry>;
  requireOperatorAuth?: (req: Request, res: Response) => boolean;
  /** Optional read-auth guard applied to /cases* and /dashboard/transactions in production. */
  requireReadAuth?: (req: Request, res: Response) => boolean;
  logger?: ReturnType<typeof createRedactedLogger>;
}

function serializeBigInts<T>(value: T): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  if (Array.isArray(value)) return value.map(serializeBigInts);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = serializeBigInts(v);
    }
    return out;
  }
  return value;
}

function parseMetadataHash(raw: string | undefined): Uint8Array | null {
  if (!raw) return new Uint8Array(32);
  if (/^[0-9a-f]{64}$/i.test(raw)) return hexToBytes(raw);
  try {
    const decoded = base64ToBytes(raw);
    if (decoded.byteLength === 32) return decoded;
  } catch {
    // invalid
  }
  return null;
}

function extractToken(req: Request): string | undefined {
  const q = req.query.token;
  if (typeof q === "string" && q.length > 0) return q;
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  const hdr = req.headers["x-sse-token"];
  if (typeof hdr === "string" && hdr.length > 0) return hdr;
  return undefined;
}

function mapTransactionRow(row: SettlementRow, explorerBase: string) {
  return {
    canonical_id: row.canonical_id,
    payment_id: row.payment_id,
    order_id: row.order_id,
    amount_minor: row.amount_minor,
    currency: row.currency,
    action: row.action,
    provider: row.provider,
    scheme_id: row.scheme_id,
    oracle_key_id: row.oracle_key_id,
    status: row.status,
    txId: row.tx_id,
    apc2: row.apc2_json,
    explorer_url: row.tx_id ? `${explorerBase}/transaction/${row.tx_id}` : null,
    created_at: row.created_at.toISOString(),
    confirmed_at: row.confirmed_at ? row.confirmed_at.toISOString() : null,
  };
}

function compileCorsOrigins(patterns: string[]): Array<string | RegExp> {
  return patterns.map((p) => {
    if (!p.includes("*")) return p;
    const escaped = p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[a-z0-9-]+");
    return new RegExp(`^${escaped}$`, "i");
  });
}

export function createPublicApp(deps: PublicAppDeps): Express {
  const { env, orderStore, settlementRepo, queue, eventBus, metrics, oracleInfo } = deps;
  const logger = deps.logger ?? createRedactedLogger("api", { level: env.LOG_LEVEL });
  const sseTracker =
    deps.sseTracker ?? new SseConnectionTracker(env.SSE_MAX_PER_IP, env.SSE_MAX_GLOBAL);
  const rawBody = createRawBodyMiddleware();

  const app = express();
  app.disable("x-powered-by");
  // Trust the first reverse proxy hop (e.g. Render/Fly/NGINX) so req.ip reflects the real client IP.
  app.set("trust proxy", 1);

  app.use(cors({ origin: compileCorsOrigins(env.ALLOWED_ORIGINS), methods: ["GET", "POST"] }));
  app.use(createRequestContextMiddleware(logger));

  // Parse JSON only on non-webhook routes so `/webhook/*` preserves exact raw bytes.
  const jsonParser = express.json({ limit: "512kb" });
  app.use((req, res, next) => {
    if (req.path.startsWith("/webhook/")) return next();
    jsonParser(req, res, next);
  });

  const limiterDefault = rateLimit({
    windowMs: 60_000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "too many requests" },
  });
  const limiterPayment = rateLimit({
    windowMs: 60_000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "too many payment requests" },
  });
  const limiterWebhook = rateLimit({
    windowMs: 60_000,
    max: 240,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "too many webhook requests" },
  });

  // ── Health endpoints ────────────────────────────────────────────────────────
  app.get("/health/live", (_req: Request, res: Response) => {
    res.json({ ok: true, network: env.ALGO_NETWORK, demo_mode: env.DEMO_MODE });
  });

  app.get("/health/ready", async (_req: Request, res: Response) => {
    const checks: Record<string, unknown> = {};
    let ready = true;

    const runCheck = async (
      name: string,
      fn?: () => Promise<{ ok: boolean; [k: string]: unknown }>,
      skipOffchain = false,
    ) => {
      if (skipOffchain) {
        checks[name] = { ok: true, skipped: true, reason: "offchain" };
        return;
      }
      if (!fn) {
        checks[name] = { ok: true, skipped: true };
        return;
      }
      try {
        const result = await fn();
        checks[name] = serializeBigInts(result);
        if (!result.ok) ready = false;
      } catch (err) {
        ready = false;
        checks[name] = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    };

    const offchainOnly = !env.ALGOPAY_ANCHOR_ENABLED;
    await Promise.all([
      runCheck("algod", deps.readinessChecks?.checkAlgod, offchainOnly),
      runCheck("redis", deps.readinessChecks?.checkRedis),
      runCheck("postgres", deps.readinessChecks?.checkPostgres),
      runCheck("fee_payer_balance", deps.readinessChecks?.checkFeePayerBalance, offchainOnly),
      runCheck(
        "contract_mbr_headroom",
        deps.readinessChecks?.checkContractMbrHeadroom,
        offchainOnly,
      ),
    ]);

    res.status(ready ? 200 : 503).json({
      ready,
      network: env.ALGO_NETWORK,
      anchoring_enabled: env.ALGOPAY_ANCHOR_ENABLED,
      checks,
    });
  });

  // ── Order creation (amount_minor only, binds action + metadata_hash) ────────
  app.post("/create-order", limiterPayment, async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.amount_minor === undefined && body.amount !== undefined) {
      res.status(400).json({
        error: "amount is removed in v2 — supply exact integer minor units as amount_minor",
      });
      return;
    }

    const parsed = CreateOrderSchema.safeParse(body);
    if (!parsed.success) {
      res.status(400).json({
        error: "invalid create-order payload",
        details: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
      return;
    }

    const metadataHash = parseMetadataHash(parsed.data.metadata_hash);
    if (!metadataHash) {
      res.status(400).json({ error: "metadata_hash must be 32 bytes (64 hex chars or base64)" });
      return;
    }
    const metadataHashHex = bytesToHex(metadataHash);
    const { amount_minor, currency, action } = parsed.data;

    const razorpay = deps.adapters?.razorpay;
    if (razorpay) {
      try {
        const created = await razorpay.createOrder({
          amount_minor,
          currency,
          action,
          metadata_hash: metadataHash,
        });
        const sse_token = mintSseToken(
          created.order_id,
          env.SSE_TOKEN_SECRET,
          env.SSE_TOKEN_TTL_SECS,
        );
        req.log?.info(
          { order_id: created.order_id, amount_minor, currency, action, provider: "razorpay" },
          "order created",
        );
        res.json({
          provider: "razorpay",
          order_id: created.order_id,
          amount_minor: created.amount_minor,
          currency: created.currency,
          key_id: created.key_id,
          sse_token,
        });
        return;
      } catch (err) {
        req.log?.error({ err }, "razorpay order creation failed");
        res.status(502).json({
          error: env.NODE_ENV === "production" ? "order creation failed" : (err as Error).message,
        });
        return;
      }
    }

    if (env.DEMO_MODE) {
      const order_id = `demo_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      await orderStore.set(order_id, {
        amount_minor,
        currency,
        action,
        metadata_hash_hex: metadataHashHex,
      });
      const sse_token = mintSseToken(order_id, env.SSE_TOKEN_SECRET, env.SSE_TOKEN_TTL_SECS);
      req.log?.info({ order_id, amount_minor, currency, action, provider: "demo" }, "demo order created");
      res.json({
        provider: "demo",
        order_id,
        amount_minor,
        currency,
        key_id: null,
        sse_token,
      });
      return;
    }

    res.status(503).json({ error: "no payment provider configured" });
  });

  // Shared idempotent helper so /verify-payment and /webhook/:provider always
  // converge onto the same payment_cases + StatusReceipt v2 record regardless of arrival order.
  const ensureCaseForPayment = async (opts: {
    event: PaymentEventV2;
    orderId: string | null;
    paymentState: "SETTLED" | "SETTLEMENT_PENDING";
    source: string;
    sourceEventId: string;
    provenance: Record<string, unknown>;
    anchoringEnabled: boolean;
  }) => {
    if (!deps.caseRepo || !deps.receiptSigner) return null;
    const caseId = `case_${crypto.randomUUID().replace(/-/g, "")}`;
    const metaHex = bytesToHex(opts.event.metadata_hash);
    const termsFp = computePaymentTermsFingerprint({
      method: "POST",
      path: `/payments/${opts.event.provider}`,
      amount_minor: opts.event.amount_minor,
      currency: opts.event.currency,
      payTo: env.ALGO_APP_ID ? `app:${env.ALGO_APP_ID}` : "offchain:backend",
      resource_request_hash: metaHex,
    });
    const outboxJobs =
      opts.paymentState === "SETTLEMENT_PENDING"
        ? [
            {
              topic: "reconcile-payment" as const,
              job_key: `reconcile-payment:${opts.event.canonical_id}:0`,
              payload: { case_id: caseId, canonical_id: opts.event.canonical_id },
            },
          ]
        : opts.paymentState === "SETTLED" && opts.anchoringEnabled
          ? [
              {
                topic: "attest-settlement" as const,
                job_key: `attest-settlement:${opts.event.canonical_id}:1`,
                payload: { case_id: caseId, canonical_id: opts.event.canonical_id },
              },
            ]
          : undefined;

    const created = await deps.caseRepo.createCaseWithReceipt(
      {
        case_id: caseId,
        idempotency_key: `pay:${opts.event.canonical_id}`,
        canonical_id: opts.event.canonical_id,
        provider: opts.event.provider,
        payment_id: opts.event.payment_id,
        order_id: opts.orderId,
        payment_terms_fingerprint: termsFp,
        merchant_metadata_hash: metaHex,
        application_id: env.ALGO_APP_ID ? `app:${env.ALGO_APP_ID}` : "offchain:backend",
        target_app_id: 0,
        auth_context_hash: metaHex,
        provenance_json: opts.provenance,
        amount_minor: opts.event.amount_minor,
        currency: opts.event.currency,
        action: opts.event.action,
        payment_state: opts.paymentState,
        fulfillment_state: "NOT_STARTED",
        attestation_state:
          opts.paymentState === "SETTLED" && opts.anchoringEnabled
            ? "QUEUED"
            : opts.anchoringEnabled
              ? "NOT_REQUESTED"
              : "SKIPPED_OFFCHAIN_ONLY",
        anchoring_enabled: opts.anchoringEnabled,
        event_type:
          opts.paymentState === "SETTLED"
            ? "PAYMENT_SETTLED"
            : "PAYMENT_SETTLEMENT_PENDING",
        source: opts.source,
        source_event_id: opts.sourceEventId,
        payload: {
          provider: opts.event.provider,
          amount_minor: opts.event.amount_minor,
          currency: opts.event.currency,
          action: opts.event.action,
          provenance: opts.provenance,
        },
        outbox_jobs: outboxJobs,
      },
      deps.receiptSigner,
    );

    // Bug #3 fix: if a case already existed as pending/unknown and an authoritative
    // confirmation (e.g. captured webhook) arrives, transition it to SETTLED and enqueue
    // attest-settlement atomically via the transactional outbox.
    const existing = created.caseRecord;
    const isPendingState =
      existing.payment_state === "PREPARED" ||
      existing.payment_state === "SUBMITTED" ||
      existing.payment_state === "SETTLEMENT_PENDING" ||
      existing.payment_state === "UNKNOWN" ||
      existing.payment_state === "RECONCILING";
    if (!created.created && opts.paymentState === "SETTLED" && isPendingState) {
      const queueAttestation =
        opts.anchoringEnabled &&
        existing.attestation_state !== "CONFIRMED" &&
        existing.attestation_state !== "SKIPPED_OFFCHAIN_ONLY" &&
        existing.attestation_state !== "SUBMITTED";
      const nextAttestation = queueAttestation ? "QUEUED" : existing.attestation_state;
      await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: existing.case_id,
          event_type: "PAYMENT_SETTLED",
          source: opts.source,
          source_event_id: opts.sourceEventId,
          payment_state: "SETTLED",
          attestation_state: nextAttestation,
          anchoring_enabled: opts.anchoringEnabled || existing.anchoring_enabled,
          payload: {
            provider: opts.event.provider,
            amount_minor: opts.event.amount_minor,
            currency: opts.event.currency,
            action: opts.event.action,
            provenance: opts.provenance,
            transitioned_from: existing.payment_state,
          },
          outbox_jobs: queueAttestation
            ? [
                {
                  topic: "attest-settlement",
                  job_key: `attest-settlement:${opts.event.canonical_id}:1`,
                  payload: { case_id: existing.case_id, canonical_id: opts.event.canonical_id },
                },
              ]
            : undefined,
        },
        deps.receiptSigner,
      );
    }

    return created;
  };

  // ── Client payment verification (server-bound order metadata) ───────────────
  app.post("/verify-payment", limiterPayment, async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const razorpayOrderId = typeof body.razorpay_order_id === "string" ? body.razorpay_order_id : undefined;
    const razorpayPaymentId = typeof body.razorpay_payment_id === "string" ? body.razorpay_payment_id : undefined;
    const razorpaySignature = typeof body.razorpay_signature === "string" ? body.razorpay_signature : undefined;
    const orderId = typeof body.order_id === "string" ? body.order_id : razorpayOrderId;

    let event: PaymentEventV2;
    let effectiveOrderId: string | null = orderId ?? null;
    let isAuthoritativelyCaptured = true;
    let clientProvenance: Record<string, unknown> = {
      source: "demo",
      verification_method: "local_simulation",
      evidence_digest: canonicalJsonHash({ demo: true }),
    };

    if (razorpayPaymentId && razorpaySignature) {
      const razorpay = deps.adapters?.razorpay;
      if (!razorpay) {
        res.status(503).json({ success: false, error: "Razorpay not configured" });
        return;
      }
      if (!razorpayOrderId) {
        res.status(400).json({ success: false, error: "razorpay_order_id required" });
        return;
      }
      effectiveOrderId = razorpayOrderId;
      try {
        // NOTE: Intentionally do NOT forward client action/amount_minor/metadata_hash!
        event = await razorpay.parseClientPayment({
          razorpay_order_id: razorpayOrderId,
          razorpay_payment_id: razorpayPaymentId,
          razorpay_signature: razorpaySignature,
        });
      } catch (err) {
        req.log?.warn({ err, razorpay_payment_id: razorpayPaymentId }, "client payment rejected");
        res.status(401).json({ success: false, error: "invalid payment signature or order expired" });
        return;
      }

      // P0 guardrail: Checkout callback signature alone does NOT prove Razorpay captured funds.
      // Confirm authoritative status via read-only GET /v1/payments/:id before final attestation.
      try {
        const lookup = await razorpay.getPaymentStatus(event.payment_id);
        if (lookup.status === "FAILED") {
          res.status(402).json({
            success: false,
            error: "payment failed at provider",
            canonical_id: event.canonical_id,
          });
          return;
        }
        isAuthoritativelyCaptured = lookup.status === "SETTLED";
        clientProvenance = (lookup.provenance as unknown as Record<string, unknown>) ?? {
          source: "razorpay",
          verification_method: "client_signature_plus_api",
          raw_status: lookup.status.toLowerCase(),
        };
      } catch (err) {
        req.log?.warn(
          { err, canonical_id: event.canonical_id },
          "razorpay capture check failed; holding payment in SETTLEMENT_PENDING",
        );
        isAuthoritativelyCaptured = false;
        clientProvenance = {
          source: "razorpay",
          verification_method: "client_signature_plus_api",
          settlement_certainty: "pending",
          raw_status: "lookup_error",
        };
      }
    } else {
      if (!env.DEMO_MODE) {
        res.status(503).json({ success: false, error: "demo mode disabled" });
        return;
      }
      if (!orderId) {
        res.status(400).json({ success: false, error: "order_id required" });
        return;
      }
      const record = await orderStore.consume(orderId);
      if (!record) {
        res.status(400).json({ success: false, error: "order not found or expired" });
        return;
      }
      const paymentId = `demo_${crypto.randomUUID()}`;
      event = {
        provider: "demo",
        payment_id: paymentId,
        canonical_id: `demo:${paymentId}`,
        amount_minor: record.amount_minor,
        currency: record.currency,
        action: record.action,
        metadata_hash: record.metadata_hash_hex
          ? hexToBytes(record.metadata_hash_hex)
          : new Uint8Array(32),
      };
    }

    const { inserted, row } = await settlementRepo.insertIdempotent({
      canonical_id: event.canonical_id,
      provider: event.provider,
      payment_id: event.payment_id,
      order_id: effectiveOrderId,
      amount_minor: event.amount_minor,
      currency: event.currency,
      action: event.action,
      metadata_hash: event.metadata_hash,
    });

    // Always converge onto the unified idempotent case/receipt record regardless of arrival order.
    await ensureCaseForPayment({
      event,
      orderId: effectiveOrderId,
      paymentState: isAuthoritativelyCaptured ? "SETTLED" : "SETTLEMENT_PENDING",
      source: `${event.provider}:verify-payment`,
      sourceEventId: `vp:${event.canonical_id}:${isAuthoritativelyCaptured ? "captured" : "pending"}`,
      provenance: clientProvenance,
      anchoringEnabled: env.ALGOPAY_ANCHOR_ENABLED,
    });

    const jobId = toBullMqJobId(row.canonical_id);
    let current = row;
    if (effectiveOrderId && !current.order_id) {
      const attached = await settlementRepo.attachOrderIdIfNull(
        current.canonical_id,
        effectiveOrderId,
      );
      if (attached) {
        current = attached;
      } else {
        current = (await settlementRepo.findByCanonicalId(current.canonical_id)) ?? current;
      }
    }

    if (!isAuthoritativelyCaptured) {
      if (effectiveOrderId && current.status !== "confirmed") {
        const step = current.status === "dead_letter" ? "failed" : current.status;
        await eventBus.publish({
          order_id: effectiveOrderId,
          canonical_id: current.canonical_id,
          step,
          status: step,
          ts: new Date().toISOString(),
        });
      }
      res.status(202).json({
        accepted: true,
        deduplicated: !inserted,
        canonical_id: current.canonical_id,
        status: inserted ? "settlement_pending" : current.status,
        message: "Payment signature verified, awaiting authoritative capture confirmation.",
        jobId,
      });
      return;
    }

    if (inserted) {
      await queue.enqueue(current);
      if (effectiveOrderId) {
        await eventBus.publish({
          order_id: effectiveOrderId,
          canonical_id: current.canonical_id,
          step: "queued",
          status: "queued",
          ts: new Date().toISOString(),
        });
      }
      res.status(202).json({
        accepted: true,
        deduplicated: false,
        canonical_id: current.canonical_id,
        status: current.status,
        jobId,
      });
      return;
    }

    metrics.dedupeHitsTotal.inc({ source: "verify-payment", provider: event.provider });
    if (effectiveOrderId && !row.order_id && current.status !== "confirmed") {
      const step = current.status === "dead_letter" ? "failed" : current.status;
      await eventBus.publish({
        order_id: effectiveOrderId,
        canonical_id: current.canonical_id,
        step,
        status: step,
        ts: new Date().toISOString(),
      });
    }

    if (current.status === "confirmed") {
      res.status(200).json({
        success: true,
        deduplicated: true,
        canonical_id: current.canonical_id,
        status: current.status,
        txId: current.tx_id,
        apc2: current.apc2_json,
        explorerUrl: current.tx_id ? `${oracleInfo.explorer_base}/transaction/${current.tx_id}` : null,
      });
      return;
    }

    res.status(202).json({
      accepted: true,
      deduplicated: true,
      canonical_id: current.canonical_id,
      status: current.status,
      jobId,
    });
  });

  // ── Webhooks (<50ms raw HMAC -> insertIdempotent -> enqueue -> 200 OK) ──────
  app.post(
    "/webhook/:provider",
    limiterWebhook,
    rawBody,
    async (req: Request, res: Response) => {
      const provider = String(req.params.provider).toLowerCase();
      const adapterMap: Record<string, PaymentAdapter | undefined> = {
        razorpay: deps.adapters?.razorpay,
        stripe: deps.adapters?.stripe,
        payu: deps.adapters?.payu,
        phonepe: deps.adapters?.phonepe,
        generic: deps.adapters?.generic,
      };
      const adapter = adapterMap[provider];
      if (!adapter) {
        res.status(404).json({ error: `webhook provider "${provider}" not configured` });
        return;
      }

      const raw = req.rawBody ?? Buffer.alloc(0);
      const parsed = adapter.parseWebhook(raw, req.headers);
      if (!parsed.ok) {
        if (parsed.ignored) {
          metrics.webhooksTotal.inc({ provider, outcome: "ignored" });
          res.status(200).json({ received: true, ignored: true });
          return;
        }
        metrics.webhooksTotal.inc({ provider, outcome: "rejected" });
        req.log?.warn({ provider, code: parsed.code }, "webhook rejected");
        res.status(401).json({ error: parsed.reason || "invalid signature" });
        return;
      }

      const { event, provenance, order_id: webhookOrderId } = parsed;
      const { inserted, row } = await settlementRepo.insertIdempotent({
        canonical_id: event.canonical_id,
        provider: event.provider,
        payment_id: event.payment_id,
        order_id: webhookOrderId ?? null,
        amount_minor: event.amount_minor,
        currency: event.currency,
        action: event.action,
        metadata_hash: event.metadata_hash,
      });

      // Always ensure the unified idempotent payment_cases + StatusReceipt v2 record exists,
      // even when /verify-payment won the settlementRepo race (inserted === false).
      await ensureCaseForPayment({
        event,
        orderId: webhookOrderId ?? null,
        paymentState: "SETTLED",
        source: provenance?.verifier_id ?? `${provider}:webhook`,
        sourceEventId: `wh:${event.canonical_id}:${
          provenance ? hashPaymentProvenance(provenance).slice(0, 12) : "1"
        }`,
        provenance: provenance
          ? (provenance as unknown as Record<string, unknown>)
          : {
              source: event.provider,
              verification_method: "webhook_hmac",
              evidence_digest: canonicalJsonHash({ payment_id: event.payment_id }),
            },
        anchoringEnabled: env.ALGOPAY_ANCHOR_ENABLED,
      });

      const jobId = toBullMqJobId(row.canonical_id);
      if (inserted) {
        await queue.enqueue(row);
        metrics.webhooksTotal.inc({ provider, outcome: "accepted" });
        res.status(200).json({
          received: true,
          deduplicated: false,
          canonical_id: row.canonical_id,
          status: row.status,
          jobId,
        });
        return;
      }

      metrics.dedupeHitsTotal.inc({ source: "webhook", provider });
      metrics.webhooksTotal.inc({ provider, outcome: "deduplicated" });
      res.status(200).json({
        received: true,
        deduplicated: true,
        canonical_id: row.canonical_id,
        status: row.status,
        jobId,
      });
    },
  );

  // ── Order status & capability-token SSE stream ──────────────────────────────
  app.get("/orders/:orderId/status", limiterDefault, async (req: Request, res: Response) => {
    const orderId = String(req.params.orderId);
    const check = verifySseToken(extractToken(req), orderId, env.SSE_TOKEN_SECRET);
    if (!check.valid) {
      res.status(401).json({ error: check.reason ?? "unauthorized" });
      return;
    }

    const row = await settlementRepo.findByOrderId(orderId);
    if (!row) {
      res.json({ order_id: orderId, status: "pending" });
      return;
    }
    res.json({
      order_id: orderId,
      canonical_id: row.canonical_id,
      status: row.status,
      txId: row.tx_id,
      apc2: row.apc2_json,
      explorerUrl: row.tx_id ? `${oracleInfo.explorer_base}/transaction/${row.tx_id}` : null,
      error: row.error_code,
    });
  });

  app.get("/orders/:orderId/events", (req: Request, res: Response) => {
    const orderId = String(req.params.orderId);
    const check = verifySseToken(extractToken(req), orderId, env.SSE_TOKEN_SECRET);
    if (!check.valid) {
      res.status(401).json({ error: check.reason ?? "unauthorized" });
      return;
    }

    const clientIp = req.ip || req.socket.remoteAddress || "unknown";
    const slot = sseTracker.tryAcquire(clientIp);
    if (!slot.ok) {
      res.status(503).json({ error: slot.reason });
      return;
    }
    metrics.sseClients.set({ stream: "order" }, sseTracker.getTotal());

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const writeEvent = (payload: unknown) => {
      try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        // client closed
      }
    };

    const unsubscribe = eventBus.subscribeOrder(orderId, writeEvent);

    const heartbeat = setInterval(() => {
      try {
        res.write(": heartbeat\n\n");
      } catch {
        clearInterval(heartbeat);
      }
    }, 15_000);
    heartbeat.unref?.();

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      slot.release();
      metrics.sseClients.set({ stream: "order" }, sseTracker.getTotal());
    };

    req.on("close", cleanup);
    res.on("close", cleanup);
  });

  // ── Proof verification & dashboard read routes ──────────────────────────────
  app.get("/verify-proof/:txId", limiterDefault, async (req: Request, res: Response) => {
    const txId = String(req.params.txId);
    if (!deps.verifyOnChain) {
      res.status(503).json({ valid: false, txId, reason: "on-chain verifier not configured" });
      return;
    }
    try {
      const result = await deps.verifyOnChain(txId);
      res.json(serializeBigInts(result));
    } catch (err) {
      res.status(500).json({
        valid: false,
        txId,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post("/dashboard/verify-offchain", limiterDefault, (req: Request, res: Response) => {
    const body = req.body as { proof?: unknown; credential?: unknown } | undefined;
    const proof = body?.proof ?? body?.credential;
    if (!proof || typeof proof !== "object" || Array.isArray(proof)) {
      res.status(400).json({ valid: false, reason: "body must contain a proof or credential object" });
      return;
    }
    if (!deps.verifyOffchain) {
      res.status(503).json({ valid: false, reason: "off-chain verifier not configured" });
      return;
    }
    try {
      const result = deps.verifyOffchain(proof);
      res.json(result);
    } catch (err) {
      res.status(500).json({
        valid: false,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get("/dashboard/stats", limiterDefault, async (_req: Request, res: Response) => {
    const base = {
      oracle_key_id: oracleInfo.oracle_key_id,
      ...(oracleInfo.oracle_public_key_b64
        ? { oracle_public_key_b64: oracleInfo.oracle_public_key_b64 }
        : {}),
      scheme_id: oracleInfo.scheme_id,
      network: env.ALGO_NETWORK,
      genesis_hash: oracleInfo.genesis_hash,
      app_id: env.ALGO_APP_ID,
      explorer_base: oracleInfo.explorer_base,
      total_verified: 0,
      oracle_count: 0,
      active_oracle_count: 0,
      paused: false,
      immutable: false,
    };

    if (deps.getChainStats) {
      try {
        const stats = await deps.getChainStats();
        res.json({ ...base, ...stats });
        return;
      } catch (err) {
        logger.warn({ err }, "failed to load on-chain stats");
      }
    }
    res.json(base);
  });

  app.get("/dashboard/transactions", limiterDefault, async (req: Request, res: Response) => {
    if (deps.requireReadAuth && !deps.requireReadAuth(req, res)) return;
    const limit = Math.min(Math.max(Number(req.query.limit ?? 25), 1), 100);
    const offset = Math.max(Number(req.query.offset ?? 0), 0);
    const status =
      typeof req.query.status === "string" && req.query.status.length > 0
        ? (req.query.status as SettlementStatus)
        : undefined;
    const provider =
      typeof req.query.provider === "string" && req.query.provider.length > 0
        ? req.query.provider
        : undefined;

    const rows = await settlementRepo.listRecent({ limit, offset, status, provider });
    const transactions = rows.map((r) => mapTransactionRow(r, oracleInfo.explorer_base));
    res.json({ transactions, count: transactions.length });
  });

  // ── Evidence Lifecycle Cases, Cursor-SSE Replay, x402 & Simulated Demo ──────
  if (deps.caseRepo && deps.receiptSigner) {
    const caseWakeupBus = deps.caseWakeupBus ?? new InMemoryCaseWakeupBus();
    app.use(["/cases", "/x402", "/demo"], limiterDefault);
    app.use(
      createCasesRouter({
        caseRepo: deps.caseRepo,
        receiptSigner: deps.receiptSigner,
        caseWakeupBus,
        sseTracker,
        metrics,
        network: env.ALGO_NETWORK,
        appId: env.ALGO_APP_ID,
        explorerBase: oracleInfo.explorer_base,
        requireOperatorAuth: deps.requireOperatorAuth,
        requireReadAuth: deps.requireReadAuth,
      }),
    );
    app.use(
      createX402DemoRouter({
        caseRepo: deps.caseRepo,
        receiptSigner: deps.receiptSigner,
        network: env.ALGO_NETWORK,
        appId: env.ALGO_APP_ID,
        explorerBase: oracleInfo.explorer_base,
        enableDemoRoutes: env.DEMO_MODE,
        verifyOffchain: deps.verifyOffchain,
      }),
    );
    if (deps.x402Facilitator && deps.x402PayTo && deps.x402NetworkCaip2) {
      app.use(
        createX402ResourceRouter({
          caseRepo: deps.caseRepo,
          receiptSigner: deps.receiptSigner,
          facilitator: deps.x402Facilitator,
          payTo: deps.x402PayTo,
          networkCaip2: deps.x402NetworkCaip2,
          genesisHashB64: oracleInfo.genesis_hash,
          oracleAppId: env.ALGO_APP_ID,
          explorerBase: oracleInfo.explorer_base,
          catalog: deps.x402Catalog ?? {
            "market-report": {
              amount_minor: 500_000,
              currency: "USD",
              asset: "10458941",
              title: "Live Market Intelligence Brief",
            },
          },
          anchoringEnabled: env.ALGOPAY_ANCHOR_ENABLED,
        }),
      );
    }
  }

  // Final error handler so unexpected throws never dump HTML stack traces.
  app.use((err: unknown, req: Request, res: Response, _next: express.NextFunction) => {
    logger.error({ err, path: req.path }, "unhandled request error");
    if (res.headersSent) return;
    res.status(500).json({ error: "internal server error" });
  });

  return app;
}
