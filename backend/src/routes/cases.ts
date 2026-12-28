import type { Request, Response, Router } from "express";
import express from "express";
import { z } from "zod";
import {
  bytesToBase64,
  type OracleSigner,
  type PaymentState,
} from "@algopayoracle/oracle-sdk";
import {
  buildEvidenceBundle,
  type CaseRepo,
  type PaymentCaseRecord,
} from "../db/caseRepo.js";
import {
  InvalidStateTransitionError,
  applyCompensatingEvent,
} from "../lifecycle/stateMachine.js";
import type { SseConnectionTracker } from "../middleware/sseAuth.js";
import type { CaseWakeupBus } from "../services/eventBus.js";
import type { AlgoPayMetrics } from "../telemetry/metrics.js";

const ALLOWED_REMEDY_TYPES = [
  "REFUND_REQUESTED",
  "REFUND_PENDING",
  "REFUND_CONFIRMED",
  "PARTIALLY_REFUNDED",
  "CHARGEBACK_OPENED",
  "CHARGEBACK_WON",
  "CHARGEBACK_LOST",
  "PAYMENT_REVERSED",
  "REMEDY_REQUIRED",
  "REMEDY_ISSUED",
  "REMEDIED",
] as const;

const RemedyBodySchema = z.object({
  event_type: z.enum(ALLOWED_REMEDY_TYPES).optional().default("REFUND_CONFIRMED"),
  source: z.string().min(1).max(64).optional().default("operator-remedy"),
  source_event_id: z.string().min(1).max(128).optional(),
  reason: z.string().max(500).optional(),
  metadata: z.record(z.unknown()).optional(),
});

export interface CasesRouterDeps {
  caseRepo: CaseRepo;
  receiptSigner: OracleSigner;
  caseWakeupBus: CaseWakeupBus;
  sseTracker: SseConnectionTracker;
  metrics?: AlgoPayMetrics;
  network: string;
  appId: number | null;
  explorerBase: string;
  requireOperatorAuth?: (req: Request, res: Response) => boolean;
  /** Enforce auth on read-only case/evidence/SSE endpoints in production unless PUBLIC_READ_ENABLED=true. */
  requireReadAuth?: (req: Request, res: Response) => boolean;
}

export function serializeCaseSummary(c: PaymentCaseRecord, explorerBase: string) {
  const normalizedBase = explorerBase.replace(/\/+$/, "");
  return {
    case_id: c.case_id,
    idempotency_key: c.idempotency_key,
    canonical_id: c.canonical_id,
    provider: c.provider,
    payment_id: c.payment_id,
    order_id: c.order_id,
    payment_terms_fingerprint: c.payment_terms_fingerprint,
    merchant_metadata_hash: c.merchant_metadata_hash,
    application_id: c.application_id ?? null,
    target_app_id: c.target_app_id ?? 0,
    beneficiary: c.beneficiary ?? null,
    auth_context_hash: c.auth_context_hash ?? null,
    provenance: c.provenance_json ?? null,
    amount_minor: c.amount_minor,
    currency: c.currency,
    action: c.action,
    payment_state: c.payment_state,
    fulfillment_state: c.fulfillment_state,
    attestation_state: c.attestation_state,
    anchoring_enabled: c.anchoring_enabled,
    tx_id: c.tx_id,
    explorer_url: c.tx_id ? `${normalizedBase}/transaction/${c.tx_id}` : null,
    apc2: c.apc2_json,
    delivered_artifact: c.delivered_artifact_json,
    last_sequence: c.last_sequence,
    reconcile_attempts: c.reconcile_attempts,
    reconcile_deadline_at: c.reconcile_deadline_at
      ? c.reconcile_deadline_at.toISOString()
      : null,
    created_at: c.created_at.toISOString(),
    updated_at: c.updated_at.toISOString(),
  };
}

function parseAfterSequence(req: Request): number {
  const lastEventId = req.headers["last-event-id"];
  if (typeof lastEventId === "string" && /^\d+$/.test(lastEventId.trim())) {
    return Math.max(0, Number(lastEventId.trim()));
  }
  const q = req.query.afterSequence;
  if (typeof q === "string" && /^\d+$/.test(q.trim())) {
    return Math.max(0, Number(q.trim()));
  }
  return 0;
}

export function createCasesRouter(deps: CasesRouterDeps): Router {
  const router = express.Router();
  const oraclePubKeyB64 = bytesToBase64(deps.receiptSigner.publicKey);
  const checkRead = (req: Request, res: Response): boolean =>
    deps.requireReadAuth ? deps.requireReadAuth(req, res) : true;

  router.get("/cases", async (req: Request, res: Response) => {
    if (!checkRead(req, res)) return;
    const rawLimit = Number(req.query.limit ?? 25);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 100) : 25;
    const paymentState =
      typeof req.query.payment_state === "string" && req.query.payment_state.trim().length > 0
        ? (req.query.payment_state.trim().toUpperCase() as PaymentState)
        : undefined;

    const list = await deps.caseRepo.listCases({ limit, payment_state: paymentState });
    const cases = list.map((c) => serializeCaseSummary(c, deps.explorerBase));
    res.json({ cases, count: cases.length });
  });

  router.get("/cases/:caseId", async (req: Request, res: Response) => {
    if (!checkRead(req, res)) return;
    const caseId = String(req.params.caseId);
    const record = await deps.caseRepo.getCaseById(caseId);
    if (!record) {
      res.status(404).json({ error: "case not found" });
      return;
    }
    res.json(serializeCaseSummary(record, deps.explorerBase));
  });

  router.get("/cases/:caseId/evidence", async (req: Request, res: Response) => {
    if (!checkRead(req, res)) return;
    const caseId = String(req.params.caseId);
    const record = await deps.caseRepo.getCaseById(caseId);
    if (!record) {
      res.status(404).json({ error: "case not found" });
      return;
    }
    const [receipts, events] = await Promise.all([
      deps.caseRepo.getReceipts(caseId),
      deps.caseRepo.getEventsAfterSequence(caseId, 0),
    ]);
    const bundle = buildEvidenceBundle(
      record,
      receipts,
      events,
      oraclePubKeyB64,
      deps.network,
      deps.appId,
      deps.explorerBase,
    );
    res.json(bundle);
  });

  // Cursor-based SSE replay from persistent `evidence_events`.
  // Redis Pub/Sub is used strictly as a wake-up ping so dropped pings never lose events.
  router.get("/cases/:caseId/events", async (req: Request, res: Response) => {
    if (!checkRead(req, res)) return;
    const caseId = String(req.params.caseId);
    const record = await deps.caseRepo.getCaseById(caseId);
    if (!record) {
      res.status(404).json({ error: "case not found" });
      return;
    }

    const clientIp = req.ip || req.socket.remoteAddress || "unknown";
    const slot = deps.sseTracker.tryAcquire(clientIp);
    if (!slot.ok) {
      res.status(503).json({ error: slot.reason });
      return;
    }
    deps.metrics?.sseClients.set({ stream: "case" }, deps.sseTracker.getTotal());

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    let lastSentSequence = parseAfterSequence(req);
    let closed = false;
    let replaying = false;
    let replayQueued = false;

    const flushEvents = async () => {
      if (closed) return;
      if (replaying) {
        replayQueued = true;
        return;
      }
      replaying = true;
      try {
        do {
          replayQueued = false;
          const missed = await deps.caseRepo.getEventsAfterSequence(caseId, lastSentSequence);
          for (const ev of missed) {
            if (closed) break;
            if (ev.sequence <= lastSentSequence) continue;
            lastSentSequence = ev.sequence;
            const body = {
              case_id: ev.case_id,
              sequence: ev.sequence,
              event_type: ev.event_type,
              source: ev.source,
              source_event_id: ev.source_event_id,
              payment_state: ev.payment_state,
              fulfillment_state: ev.fulfillment_state,
              attestation_state: ev.attestation_state,
              receipt_id: ev.receipt_id,
              receipt_hash: ev.receipt_hash,
              payload: ev.payload,
              ts: ev.created_at.toISOString(),
            };
            res.write(`id: ${ev.sequence}\nevent: ${ev.event_type}\ndata: ${JSON.stringify(body)}\n\n`);
          }
        } while (replayQueued && !closed);
      } catch {
        // Ignore transient write/close errors; client reconnects with Last-Event-ID.
      } finally {
        replaying = false;
      }
    };

    const unsubscribe = deps.caseWakeupBus.subscribe(caseId, () => {
      void flushEvents();
    });

    const heartbeat = setInterval(() => {
      if (closed) return;
      try {
        res.write(": heartbeat\n\n");
      } catch {
        clearInterval(heartbeat);
      }
    }, 15_000);
    heartbeat.unref?.();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      slot.release();
      deps.metrics?.sseClients.set({ stream: "case" }, deps.sseTracker.getTotal());
    };

    req.on("close", cleanup);
    res.on("close", cleanup);

    await flushEvents();
  });

  // Operator/remedy endpoint: appends a signed off-chain compensating receipt
  // while leaving the original SETTLED receipt and any on-chain `tx_id` intact.
  router.post("/cases/:caseId/remedy", async (req: Request, res: Response) => {
    if (deps.requireOperatorAuth && !deps.requireOperatorAuth(req, res)) {
      return;
    }

    const caseId = String(req.params.caseId);
    const parsed = RemedyBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: "invalid remedy payload",
        details: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
      return;
    }

    const record = await deps.caseRepo.getCaseById(caseId);
    if (!record) {
      res.status(404).json({ error: "case not found" });
      return;
    }

    const normalizedEventType =
      parsed.data.event_type === "REMEDIED" ? "REMEDY_ISSUED" : parsed.data.event_type;

    try {
      const next = applyCompensatingEvent(normalizedEventType, {
        payment_state: record.payment_state,
        fulfillment_state: record.fulfillment_state,
        attestation_state: record.attestation_state,
      });

      const appended = await deps.caseRepo.appendEventAndReceipt(
        {
          case_id: caseId,
          event_type: normalizedEventType,
          source: parsed.data.source,
          source_event_id:
            parsed.data.source_event_id ?? `remedy_${caseId}_${record.last_sequence + 1}`,
          payment_state: next.payment_state,
          fulfillment_state: next.fulfillment_state,
          attestation_state: next.attestation_state,
          // Never overwrite or clear existing tx_id or apc2_json.
          payload: {
            remedy: true,
            reason: parsed.data.reason ?? "operator-issued compensating receipt",
            original_tx_id_preserved: record.tx_id,
            ...(parsed.data.metadata ?? {}),
          },
        },
        deps.receiptSigner,
      );

      res.json({
        case_id: caseId,
        event_type: normalizedEventType,
        payment_state: appended.caseRecord.payment_state,
        fulfillment_state: appended.caseRecord.fulfillment_state,
        attestation_state: appended.caseRecord.attestation_state,
        tx_id: appended.caseRecord.tx_id,
        preserved_original_history: true,
        receipt: appended.receipt,
        receipt_hash: appended.receiptHash,
      });
    } catch (err) {
      if (err instanceof InvalidStateTransitionError) {
        res.status(409).json({
          error: err.message,
          axis: err.axis,
          from: err.from,
          to: err.to,
        });
        return;
      }
      throw err;
    }
  });

  return router;
}
