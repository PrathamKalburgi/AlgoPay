import crypto from "node:crypto";
import {
  ZERO_HASH_HEX,
  buildStatusReceiptDigest,
  bytesToHex,
  canonicalJsonHash,
  signStatusReceipt,
  type APC2Credential,
  type AttestationState,
  type EvidenceBundle,
  type FulfillmentState,
  type OracleSigner,
  type PaymentState,
  type SettlementStatusReceipt,
  type StatusReceiptSchemeId,
} from "@algopayoracle/oracle-sdk";
import {
  assertValidCaseTransition,
  type ThreeAxisState,
} from "../lifecycle/stateMachine.js";
import type {
  OutboxInsertInput,
  OutboxJobRow,
  OutboxStore,
  PgPoolLike,
} from "./outboxTypes.js";
import type { CaseWakeupBus } from "../services/eventBus.js";

export interface PaymentCaseRecord {
  case_id: string;
  idempotency_key: string;
  canonical_id: string;
  provider: string;
  payment_id: string;
  order_id: string | null;
  payment_terms_fingerprint: string;
  merchant_metadata_hash: string;
  application_id?: string | null;
  target_app_id?: number;
  beneficiary?: string | null;
  auth_context_hash?: string | null;
  provenance_json?: Record<string, unknown> | null;
  amount_minor: number;
  currency: string;
  action: string;
  payment_state: PaymentState;
  fulfillment_state: FulfillmentState;
  attestation_state: AttestationState;
  anchoring_enabled: boolean;
  tx_id: string | null;
  apc2_json: APC2Credential | null;
  delivered_artifact_json: unknown | null;
  last_sequence: number;
  reconcile_attempts: number;
  reconcile_deadline_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface EvidenceEventRecord {
  id: string;
  case_id: string;
  sequence: number;
  event_type: string;
  source: string;
  source_event_id: string;
  payment_state: PaymentState;
  fulfillment_state: FulfillmentState;
  attestation_state: AttestationState;
  payload: Record<string, unknown>;
  receipt_id: string;
  receipt_hash: string;
  created_at: Date;
}

export interface StatusReceiptRecord {
  receipt_id: string;
  case_id: string;
  sequence: number;
  previous_receipt_hash: string;
  receipt_hash: string;
  event_type: string;
  payment_state: PaymentState;
  fulfillment_state: FulfillmentState;
  attestation_state: AttestationState;
  payment_terms_fingerprint: string;
  oracle_key_id: string;
  scheme_id: StatusReceiptSchemeId;
  receipt_json: SettlementStatusReceipt;
  created_at: Date;
}

export interface CreateCaseInput {
  case_id?: string;
  idempotency_key: string;
  canonical_id: string;
  provider: string;
  payment_id: string;
  order_id?: string | null;
  payment_terms_fingerprint: string;
  merchant_metadata_hash?: string;
  application_id?: string | null;
  target_app_id?: number;
  beneficiary?: string | null;
  auth_context_hash?: string | null;
  provenance_json?: Record<string, unknown> | null;
  amount_minor: number;
  currency: string;
  action: string;
  payment_state: PaymentState;
  fulfillment_state?: FulfillmentState;
  attestation_state?: AttestationState;
  anchoring_enabled?: boolean;
  reconcile_deadline_at?: Date | null;
  event_type: string;
  source: string;
  source_event_id: string;
  payload?: Record<string, unknown>;
  observed_at?: number;
  outbox_jobs?: OutboxInsertInput[];
}

export interface CreateCaseResult {
  created: boolean;
  conflictReason?: "idempotency_key" | "canonical_id";
  caseRecord: PaymentCaseRecord;
  event?: EvidenceEventRecord;
  receipt?: SettlementStatusReceipt;
  receiptHash?: string;
}

export interface AppendEventInput {
  case_id: string;
  event_type: string;
  source: string;
  source_event_id: string;
  payment_state?: PaymentState;
  fulfillment_state?: FulfillmentState;
  attestation_state?: AttestationState;
  anchoring_enabled?: boolean;
  tx_id?: string | null;
  apc2_json?: APC2Credential | null;
  delivered_artifact_json?: unknown;
  reconcile_attempts?: number;
  reconcile_deadline_at?: Date | null;
  payload?: Record<string, unknown>;
  observed_at?: number;
  outbox_jobs?: OutboxInsertInput[];
}

export interface AppendEventResult {
  caseRecord: PaymentCaseRecord;
  event: EvidenceEventRecord;
  receipt: SettlementStatusReceipt;
  receiptHash: string;
}

export class TermsMismatchError extends Error {
  public readonly idempotencyKey: string;
  public readonly expectedFingerprint: string;
  public readonly actualFingerprint: string;

  constructor(
    idempotencyKey: string,
    expectedFingerprint: string,
    actualFingerprint: string,
  ) {
    super(
      `Idempotency key "${idempotencyKey}" already bound to different payment_terms_fingerprint`,
    );
    this.name = "TermsMismatchError";
    this.idempotencyKey = idempotencyKey;
    this.expectedFingerprint = expectedFingerprint;
    this.actualFingerprint = actualFingerprint;
  }
}

export class CaseNotFoundError extends Error {
  constructor(caseId: string) {
    super(`Payment case not found: ${caseId}`);
    this.name = "CaseNotFoundError";
  }
}

export interface CaseRepo {
  createCaseWithReceipt(input: CreateCaseInput, signer: OracleSigner): Promise<CreateCaseResult>;
  appendEventAndReceipt(input: AppendEventInput, signer: OracleSigner): Promise<AppendEventResult>;
  getCaseById(caseId: string): Promise<PaymentCaseRecord | null>;
  getCaseByIdempotencyKey(idempotencyKey: string): Promise<PaymentCaseRecord | null>;
  getCaseByCanonicalId(canonicalId: string): Promise<PaymentCaseRecord | null>;
  listCases(opts?: { limit?: number; payment_state?: PaymentState }): Promise<PaymentCaseRecord[]>;
  getEventsAfterSequence(caseId: string, afterSequence: number): Promise<EvidenceEventRecord[]>;
  getReceipts(caseId: string): Promise<SettlementStatusReceipt[]>;
}

function generateCaseId(): string {
  return `case_${crypto.randomUUID().replace(/-/g, "")}`;
}

function normalizeHex32(raw: string | undefined, fallback = ZERO_HASH_HEX): string {
  if (!raw) return fallback;
  const lower = raw.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(lower)) {
    throw new Error(`Expected 64-char hex digest, got "${raw.slice(0, 16)}..."`);
  }
  return lower;
}

function computeReceiptHashHex(receipt: SettlementStatusReceipt): string {
  const { signature_b64: _sig, ...unsigned } = receipt;
  return bytesToHex(buildStatusReceiptDigest(unsigned));
}

function cloneCase(r: PaymentCaseRecord): PaymentCaseRecord {
  return {
    ...r,
    apc2_json: r.apc2_json ? structuredClone(r.apc2_json) : null,
    delivered_artifact_json:
      r.delivered_artifact_json !== undefined && r.delivered_artifact_json !== null
        ? structuredClone(r.delivered_artifact_json)
        : r.delivered_artifact_json,
    reconcile_deadline_at: r.reconcile_deadline_at
      ? new Date(r.reconcile_deadline_at.getTime())
      : null,
    created_at: new Date(r.created_at.getTime()),
    updated_at: new Date(r.updated_at.getTime()),
  };
}

function cloneEvent(e: EvidenceEventRecord): EvidenceEventRecord {
  return {
    ...e,
    payload: structuredClone(e.payload),
    created_at: new Date(e.created_at.getTime()),
  };
}

function mapCaseRow(r: Record<string, unknown>): PaymentCaseRecord {
  const toDate = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));
  const toDateOrNull = (v: unknown): Date | null => (v == null ? null : toDate(v));
  return {
    case_id: String(r.case_id),
    idempotency_key: String(r.idempotency_key),
    canonical_id: String(r.canonical_id),
    provider: String(r.provider),
    payment_id: String(r.payment_id),
    order_id: r.order_id == null ? null : String(r.order_id),
    payment_terms_fingerprint: String(r.payment_terms_fingerprint),
    merchant_metadata_hash: String(r.merchant_metadata_hash),
    application_id: r.application_id == null ? null : String(r.application_id),
    target_app_id: Number(r.target_app_id ?? 0),
    beneficiary: r.beneficiary == null ? null : String(r.beneficiary),
    auth_context_hash: r.auth_context_hash == null ? null : String(r.auth_context_hash),
    provenance_json:
      r.provenance_json && typeof r.provenance_json === "object"
        ? (r.provenance_json as Record<string, unknown>)
        : typeof r.provenance_json === "string"
          ? (JSON.parse(r.provenance_json) as Record<string, unknown>)
          : null,
    amount_minor: Number(r.amount_minor),
    currency: String(r.currency).trim().toUpperCase(),
    action: String(r.action),
    payment_state: String(r.payment_state) as PaymentState,
    fulfillment_state: String(r.fulfillment_state) as FulfillmentState,
    attestation_state: String(r.attestation_state) as AttestationState,
    anchoring_enabled: Boolean(r.anchoring_enabled),
    tx_id: r.tx_id == null ? null : String(r.tx_id),
    apc2_json: (r.apc2_json as APC2Credential | null) ?? null,
    delivered_artifact_json: r.delivered_artifact_json ?? null,
    last_sequence: Number(r.last_sequence ?? 0),
    reconcile_attempts: Number(r.reconcile_attempts ?? 0),
    reconcile_deadline_at: toDateOrNull(r.reconcile_deadline_at),
    created_at: toDate(r.created_at),
    updated_at: toDate(r.updated_at),
  };
}

function mapEventRow(r: Record<string, unknown>): EvidenceEventRecord {
  const payload =
    r.payload && typeof r.payload === "object"
      ? (r.payload as Record<string, unknown>)
      : typeof r.payload === "string"
        ? (JSON.parse(r.payload) as Record<string, unknown>)
        : {};
  return {
    id: String(r.id),
    case_id: String(r.case_id),
    sequence: Number(r.sequence),
    event_type: String(r.event_type),
    source: String(r.source),
    source_event_id: String(r.source_event_id),
    payment_state: String(r.payment_state) as PaymentState,
    fulfillment_state: String(r.fulfillment_state) as FulfillmentState,
    attestation_state: String(r.attestation_state) as AttestationState,
    payload,
    receipt_id: String(r.receipt_id),
    receipt_hash: String(r.receipt_hash),
    created_at: r.created_at instanceof Date ? r.created_at : new Date(String(r.created_at)),
  };
}

function mapReceiptJson(raw: unknown): SettlementStatusReceipt {
  if (typeof raw === "string") return JSON.parse(raw) as SettlementStatusReceipt;
  return structuredClone(raw) as SettlementStatusReceipt;
}

/**
 * Construct a self-contained portable EvidenceBundle matching SDK v2 `verifyEvidenceBundle()`.
 */
export function buildEvidenceBundle(
  caseRecord: PaymentCaseRecord,
  receipts: SettlementStatusReceipt[],
  events: EvidenceEventRecord[],
  oraclePubKeyB64: string | null,
  network: string,
  appId: number | null,
  explorerBase?: string | null,
): EvidenceBundle {
  const evidence_snapshots: Record<string, unknown> = {};
  for (const ev of events) {
    evidence_snapshots[ev.receipt_id] = structuredClone(ev.payload);
  }
  const normalizedExplorerBase = explorerBase ? explorerBase.replace(/\/+$/, "") : null;
  return {
    bundle_version: 1,
    case_id: caseRecord.case_id,
    canonical_id: caseRecord.canonical_id,
    idempotency_key: caseRecord.idempotency_key,
    payment_terms_fingerprint: caseRecord.payment_terms_fingerprint,
    ...(caseRecord.auth_context_hash
      ? {
          application_id: caseRecord.application_id ?? null,
          target_app_id: caseRecord.target_app_id ?? 0,
          beneficiary: caseRecord.beneficiary ?? null,
          auth_context_hash: caseRecord.auth_context_hash,
          provenance_hash: receipts[receipts.length - 1]?.provenance_hash ?? null,
        }
      : {}),
    projection: {
      payment_state: caseRecord.payment_state,
      fulfillment_state: caseRecord.fulfillment_state,
      attestation_state: caseRecord.attestation_state,
    },
    status_receipts: receipts.map((r) => structuredClone(r)),
    evidence_snapshots,
    apc2: caseRecord.apc2_json ? structuredClone(caseRecord.apc2_json) : null,
    tx_id: caseRecord.tx_id ?? null,
    explorer_url:
      caseRecord.tx_id && normalizedExplorerBase
        ? `${normalizedExplorerBase}/transaction/${caseRecord.tx_id}`
        : null,
    oracle_public_key_b64: oraclePubKeyB64,
    app_id: appId,
    network,
  };
}

export class PostgresCaseRepo implements CaseRepo {
  constructor(
    private readonly pool: PgPoolLike,
    private readonly wakeupBus?: CaseWakeupBus,
  ) {}

  async createCaseWithReceipt(
    input: CreateCaseInput,
    signer: OracleSigner,
  ): Promise<CreateCaseResult> {
    const termsFp = normalizeHex32(input.payment_terms_fingerprint);
    const metaHash = normalizeHex32(input.merchant_metadata_hash);
    const caseId = input.case_id ?? generateCaseId();
    const fulfillmentState: FulfillmentState = input.fulfillment_state ?? "NOT_STARTED";
    const anchoringEnabled = input.anchoring_enabled ?? false;
    const attestationState: AttestationState =
      input.attestation_state ?? (anchoringEnabled ? "NOT_REQUESTED" : "SKIPPED_OFFCHAIN_ONLY");
    const payload = input.payload ?? {};
    const observedAt = input.observed_at ?? Math.floor(Date.now() / 1000);
    const receiptId = `rcpt_${caseId}_1`;
    const sourceEvidenceHash = canonicalJsonHash(payload);

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      const existingByKey = await client.query(
        `SELECT * FROM payment_cases WHERE idempotency_key = $1`,
        [input.idempotency_key],
      );
      if (existingByKey.rows[0]) {
        const existing = mapCaseRow(existingByKey.rows[0]);
        await client.query("ROLLBACK");
        if (existing.payment_terms_fingerprint !== termsFp) {
          throw new TermsMismatchError(
            input.idempotency_key,
            existing.payment_terms_fingerprint,
            termsFp,
          );
        }
        return {
          created: false,
          conflictReason: "idempotency_key",
          caseRecord: existing,
        };
      }

      const existingByCanonical = await client.query(
        `SELECT * FROM payment_cases WHERE canonical_id = $1`,
        [input.canonical_id],
      );
      if (existingByCanonical.rows[0]) {
        const existing = mapCaseRow(existingByCanonical.rows[0]);
        await client.query("ROLLBACK");
        return {
          created: false,
          conflictReason: "canonical_id",
          caseRecord: existing,
        };
      }

      const authContextHash = input.auth_context_hash
        ? normalizeHex32(input.auth_context_hash)
        : null;
      const caseIns = await client.query(
        `INSERT INTO payment_cases (
           case_id, idempotency_key, canonical_id, provider, payment_id, order_id,
           payment_terms_fingerprint, merchant_metadata_hash,
           application_id, target_app_id, beneficiary, auth_context_hash, provenance_json,
           amount_minor, currency, action,
           payment_state, fulfillment_state, attestation_state, anchoring_enabled,
           last_sequence, reconcile_attempts, reconcile_deadline_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18,$19,$20,1,0,$21)
         RETURNING *`,
        [
          caseId,
          input.idempotency_key,
          input.canonical_id,
          input.provider,
          input.payment_id,
          input.order_id ?? null,
          termsFp,
          metaHash,
          input.application_id ?? null,
          input.target_app_id ?? 0,
          input.beneficiary ?? null,
          authContextHash,
          input.provenance_json ? JSON.stringify(input.provenance_json) : null,
          input.amount_minor,
          input.currency.toUpperCase(),
          input.action,
          input.payment_state,
          fulfillmentState,
          attestationState,
          anchoringEnabled,
          input.reconcile_deadline_at ?? null,
        ],
      );

      const provenanceHash = input.provenance_json
        ? canonicalJsonHash(input.provenance_json)
        : ZERO_HASH_HEX;
      const receipt = await signStatusReceipt(signer, {
        receipt_id: receiptId,
        case_id: caseId,
        canonical_id: input.canonical_id,
        sequence: 1,
        event_type: input.event_type,
        payment_state: input.payment_state,
        fulfillment_state: fulfillmentState,
        attestation_state: attestationState,
        observed_at: observedAt,
        source: input.source,
        source_event_id: input.source_event_id,
        payment_terms_fingerprint: termsFp,
        merchant_metadata_hash: metaHash,
        source_evidence_hash: sourceEvidenceHash,
        previous_receipt_hash: ZERO_HASH_HEX,
        ...(authContextHash
          ? {
              receipt_version: 2 as const,
              application_id: input.application_id ?? "",
              beneficiary: input.beneficiary ?? "",
              auth_context_hash: authContextHash,
              provenance_hash: provenanceHash,
            }
          : {}),
      });
      const receiptHash = computeReceiptHashHex(receipt);

      const evIns = await client.query(
        `INSERT INTO evidence_events (
           case_id, sequence, event_type, source, source_event_id,
           payment_state, fulfillment_state, attestation_state,
           payload, receipt_id, receipt_hash
         )
         VALUES ($1,1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10)
         RETURNING *`,
        [
          caseId,
          input.event_type,
          input.source,
          input.source_event_id,
          input.payment_state,
          fulfillmentState,
          attestationState,
          JSON.stringify(payload),
          receiptId,
          receiptHash,
        ],
      );

      await client.query(
        `INSERT INTO status_receipts (
           receipt_id, case_id, sequence, previous_receipt_hash, receipt_hash,
           event_type, payment_state, fulfillment_state, attestation_state,
           payment_terms_fingerprint, oracle_key_id, scheme_id, receipt_json
         )
         VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`,
        [
          receipt.receipt_id,
          caseId,
          receipt.previous_receipt_hash,
          receiptHash,
          receipt.event_type,
          receipt.payment_state,
          receipt.fulfillment_state,
          receipt.attestation_state,
          receipt.payment_terms_fingerprint,
          receipt.oracle_key_id,
          receipt.scheme_id,
          JSON.stringify(receipt),
        ],
      );

      for (const job of input.outbox_jobs ?? []) {
        await client.query(
          `INSERT INTO outbox_jobs (topic, job_key, payload, status, next_attempt_at)
           VALUES ($1,$2,$3::jsonb,'PENDING',$4)
           ON CONFLICT (job_key) DO NOTHING`,
          [
            job.topic,
            job.job_key,
            JSON.stringify(job.payload),
            job.next_attempt_at ?? new Date(),
          ],
        );
      }

      await client.query("COMMIT");

      const caseRecord = mapCaseRow(caseIns.rows[0]);
      const event = mapEventRow(evIns.rows[0]);
      await this.wakeupBus?.ping(caseId, 1).catch(() => undefined);

      return {
        created: true,
        caseRecord,
        event,
        receipt,
        receiptHash,
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      // Handle race on unique constraint (23505) gracefully.
      if ((err as { code?: string })?.code === "23505") {
        const byKey = await this.getCaseByIdempotencyKey(input.idempotency_key);
        if (byKey) {
          if (byKey.payment_terms_fingerprint !== termsFp) {
            throw new TermsMismatchError(
              input.idempotency_key,
              byKey.payment_terms_fingerprint,
              termsFp,
            );
          }
          return { created: false, conflictReason: "idempotency_key", caseRecord: byKey };
        }
        const byCanonical = await this.getCaseByCanonicalId(input.canonical_id);
        if (byCanonical) {
          return { created: false, conflictReason: "canonical_id", caseRecord: byCanonical };
        }
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async appendEventAndReceipt(
    input: AppendEventInput,
    signer: OracleSigner,
  ): Promise<AppendEventResult> {
    const payload = input.payload ?? {};
    const observedAt = input.observed_at ?? Math.floor(Date.now() / 1000);
    const sourceEvidenceHash = canonicalJsonHash(payload);

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      const curRes = await client.query(
        `SELECT * FROM payment_cases WHERE case_id = $1 FOR UPDATE`,
        [input.case_id],
      );
      if (!curRes.rows[0]) {
        throw new CaseNotFoundError(input.case_id);
      }
      const current = mapCaseRow(curRes.rows[0]);

      const fromState: ThreeAxisState = {
        payment_state: current.payment_state,
        fulfillment_state: current.fulfillment_state,
        attestation_state: current.attestation_state,
      };
      const toState: ThreeAxisState = {
        payment_state: input.payment_state ?? current.payment_state,
        fulfillment_state: input.fulfillment_state ?? current.fulfillment_state,
        attestation_state: input.attestation_state ?? current.attestation_state,
      };
      assertValidCaseTransition(fromState, toState);

      const nextSequence = current.last_sequence + 1;
      let prevHash = ZERO_HASH_HEX;
      if (nextSequence > 1) {
        const prevRes = await client.query(
          `SELECT receipt_hash FROM status_receipts
           WHERE case_id = $1 AND sequence = $2`,
          [input.case_id, current.last_sequence],
        );
        if (!prevRes.rows[0]) {
          throw new Error(
            `Missing previous status_receipt for case=${input.case_id} seq=${current.last_sequence}`,
          );
        }
        prevHash = String(prevRes.rows[0].receipt_hash);
      }

      const receiptId = `rcpt_${input.case_id}_${nextSequence}`;
      const provenanceHash = current.provenance_json
        ? canonicalJsonHash(current.provenance_json)
        : ZERO_HASH_HEX;
      const receipt = await signStatusReceipt(signer, {
        receipt_id: receiptId,
        case_id: input.case_id,
        canonical_id: current.canonical_id,
        sequence: nextSequence,
        event_type: input.event_type,
        payment_state: toState.payment_state,
        fulfillment_state: toState.fulfillment_state,
        attestation_state: toState.attestation_state,
        observed_at: observedAt,
        source: input.source,
        source_event_id: input.source_event_id,
        payment_terms_fingerprint: current.payment_terms_fingerprint,
        merchant_metadata_hash: current.merchant_metadata_hash,
        source_evidence_hash: sourceEvidenceHash,
        previous_receipt_hash: prevHash,
        ...(current.auth_context_hash
          ? {
              receipt_version: 2 as const,
              application_id: current.application_id ?? "",
              beneficiary: current.beneficiary ?? "",
              auth_context_hash: current.auth_context_hash,
              provenance_hash: provenanceHash,
            }
          : {}),
      });
      const receiptHash = computeReceiptHashHex(receipt);

      const evIns = await client.query(
        `INSERT INTO evidence_events (
           case_id, sequence, event_type, source, source_event_id,
           payment_state, fulfillment_state, attestation_state,
           payload, receipt_id, receipt_hash
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)
         RETURNING *`,
        [
          input.case_id,
          nextSequence,
          input.event_type,
          input.source,
          input.source_event_id,
          toState.payment_state,
          toState.fulfillment_state,
          toState.attestation_state,
          JSON.stringify(payload),
          receiptId,
          receiptHash,
        ],
      );

      await client.query(
        `INSERT INTO status_receipts (
           receipt_id, case_id, sequence, previous_receipt_hash, receipt_hash,
           event_type, payment_state, fulfillment_state, attestation_state,
           payment_terms_fingerprint, oracle_key_id, scheme_id, receipt_json
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)`,
        [
          receipt.receipt_id,
          input.case_id,
          nextSequence,
          receipt.previous_receipt_hash,
          receiptHash,
          receipt.event_type,
          receipt.payment_state,
          receipt.fulfillment_state,
          receipt.attestation_state,
          receipt.payment_terms_fingerprint,
          receipt.oracle_key_id,
          receipt.scheme_id,
          JSON.stringify(receipt),
        ],
      );

      // Never erase an existing tx_id or apc2_json during compensating/remedy events!
      const nextTxId = input.tx_id ?? current.tx_id;
      const nextApc2 = input.apc2_json ?? current.apc2_json;
      const nextArtifact =
        input.delivered_artifact_json !== undefined
          ? input.delivered_artifact_json
          : current.delivered_artifact_json;
      const nextAnchoring = input.anchoring_enabled ?? current.anchoring_enabled;
      const nextReconcileAttempts = input.reconcile_attempts ?? current.reconcile_attempts;
      const nextDeadline =
        input.reconcile_deadline_at !== undefined
          ? input.reconcile_deadline_at
          : current.reconcile_deadline_at;

      const updRes = await client.query(
        `UPDATE payment_cases
         SET payment_state = $2,
             fulfillment_state = $3,
             attestation_state = $4,
             anchoring_enabled = $5,
             tx_id = $6,
             apc2_json = $7::jsonb,
             delivered_artifact_json = $8::jsonb,
             last_sequence = $9,
             reconcile_attempts = $10,
             reconcile_deadline_at = $11,
             updated_at = NOW()
         WHERE case_id = $1
         RETURNING *`,
        [
          input.case_id,
          toState.payment_state,
          toState.fulfillment_state,
          toState.attestation_state,
          nextAnchoring,
          nextTxId,
          nextApc2 === null ? null : JSON.stringify(nextApc2),
          nextArtifact === null || nextArtifact === undefined ? null : JSON.stringify(nextArtifact),
          nextSequence,
          nextReconcileAttempts,
          nextDeadline,
        ],
      );

      for (const job of input.outbox_jobs ?? []) {
        await client.query(
          `INSERT INTO outbox_jobs (topic, job_key, payload, status, next_attempt_at)
           VALUES ($1,$2,$3::jsonb,'PENDING',$4)
           ON CONFLICT (job_key) DO NOTHING`,
          [
            job.topic,
            job.job_key,
            JSON.stringify(job.payload),
            job.next_attempt_at ?? new Date(),
          ],
        );
      }

      await client.query("COMMIT");

      const caseRecord = mapCaseRow(updRes.rows[0]);
      const event = mapEventRow(evIns.rows[0]);
      await this.wakeupBus?.ping(input.case_id, nextSequence).catch(() => undefined);

      return { caseRecord, event, receipt, receiptHash };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async getCaseById(caseId: string): Promise<PaymentCaseRecord | null> {
    const res = await this.pool.query(`SELECT * FROM payment_cases WHERE case_id = $1`, [caseId]);
    return res.rows[0] ? mapCaseRow(res.rows[0]) : null;
  }

  async getCaseByIdempotencyKey(idempotencyKey: string): Promise<PaymentCaseRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM payment_cases WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    return res.rows[0] ? mapCaseRow(res.rows[0]) : null;
  }

  async getCaseByCanonicalId(canonicalId: string): Promise<PaymentCaseRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM payment_cases WHERE canonical_id = $1`,
      [canonicalId],
    );
    return res.rows[0] ? mapCaseRow(res.rows[0]) : null;
  }

  async listCases(
    opts: { limit?: number; payment_state?: PaymentState } = {},
  ): Promise<PaymentCaseRecord[]> {
    const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
    if (opts.payment_state) {
      const res = await this.pool.query(
        `SELECT * FROM payment_cases
         WHERE payment_state = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [opts.payment_state, limit],
      );
      return res.rows.map(mapCaseRow);
    }
    const res = await this.pool.query(
      `SELECT * FROM payment_cases ORDER BY created_at DESC LIMIT $1`,
      [limit],
    );
    return res.rows.map(mapCaseRow);
  }

  async getEventsAfterSequence(
    caseId: string,
    afterSequence: number,
  ): Promise<EvidenceEventRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM evidence_events
       WHERE case_id = $1 AND sequence > $2
       ORDER BY sequence ASC`,
      [caseId, Math.max(0, afterSequence)],
    );
    return res.rows.map(mapEventRow);
  }

  async getReceipts(caseId: string): Promise<SettlementStatusReceipt[]> {
    const res = await this.pool.query(
      `SELECT receipt_json FROM status_receipts
       WHERE case_id = $1
       ORDER BY sequence ASC`,
      [caseId],
    );
    return res.rows.map((r) => mapReceiptJson(r.receipt_json));
  }
}

/**
 * In-memory CaseRepo enforcing identical uniqueness, hash-chain, transition,
 * immutability, and outbox atomicity invariants for dev/test and demo fallback.
 */
export class InMemoryCaseRepo implements CaseRepo {
  private readonly cases = new Map<string, PaymentCaseRecord>();
  private readonly byIdempotencyKey = new Map<string, string>();
  private readonly byCanonicalId = new Map<string, string>();
  private readonly events = new Map<string, EvidenceEventRecord[]>();
  private readonly receipts = new Map<string, StatusReceiptRecord[]>();
  private nextEventId = 1;

  constructor(
    private readonly outboxStore?: OutboxStore,
    private readonly wakeupBus?: CaseWakeupBus,
  ) {}

  async createCaseWithReceipt(
    input: CreateCaseInput,
    signer: OracleSigner,
  ): Promise<CreateCaseResult> {
    const termsFp = normalizeHex32(input.payment_terms_fingerprint);
    const metaHash = normalizeHex32(input.merchant_metadata_hash);

    const existingIdByKey = this.byIdempotencyKey.get(input.idempotency_key);
    if (existingIdByKey) {
      const existing = this.cases.get(existingIdByKey)!;
      if (existing.payment_terms_fingerprint !== termsFp) {
        throw new TermsMismatchError(
          input.idempotency_key,
          existing.payment_terms_fingerprint,
          termsFp,
        );
      }
      return {
        created: false,
        conflictReason: "idempotency_key",
        caseRecord: cloneCase(existing),
      };
    }

    const existingIdByCanonical = this.byCanonicalId.get(input.canonical_id);
    if (existingIdByCanonical) {
      return {
        created: false,
        conflictReason: "canonical_id",
        caseRecord: cloneCase(this.cases.get(existingIdByCanonical)!),
      };
    }

    const caseId = input.case_id ?? generateCaseId();
    const fulfillmentState: FulfillmentState = input.fulfillment_state ?? "NOT_STARTED";
    const anchoringEnabled = input.anchoring_enabled ?? false;
    const attestationState: AttestationState =
      input.attestation_state ?? (anchoringEnabled ? "NOT_REQUESTED" : "SKIPPED_OFFCHAIN_ONLY");
    const payload = structuredClone(input.payload ?? {});
    const observedAt = input.observed_at ?? Math.floor(Date.now() / 1000);
    const receiptId = `rcpt_${caseId}_1`;
    const sourceEvidenceHash = canonicalJsonHash(payload);

    const authContextHash = input.auth_context_hash
      ? normalizeHex32(input.auth_context_hash)
      : null;
    const provenanceHash = input.provenance_json
      ? canonicalJsonHash(input.provenance_json)
      : ZERO_HASH_HEX;

    // Sign before committing to maps so signer errors leave zero partial state.
    const receipt = await signStatusReceipt(signer, {
      receipt_id: receiptId,
      case_id: caseId,
      canonical_id: input.canonical_id,
      sequence: 1,
      event_type: input.event_type,
      payment_state: input.payment_state,
      fulfillment_state: fulfillmentState,
      attestation_state: attestationState,
      observed_at: observedAt,
      source: input.source,
      source_event_id: input.source_event_id,
      payment_terms_fingerprint: termsFp,
      merchant_metadata_hash: metaHash,
      source_evidence_hash: sourceEvidenceHash,
      previous_receipt_hash: ZERO_HASH_HEX,
      ...(authContextHash
        ? {
            receipt_version: 2 as const,
            application_id: input.application_id ?? "",
            beneficiary: input.beneficiary ?? "",
            auth_context_hash: authContextHash,
            provenance_hash: provenanceHash,
          }
        : {}),
    });
    const receiptHash = computeReceiptHashHex(receipt);

    // Re-check uniqueness after async signing await to protect against concurrent creates.
    const raceKey = this.byIdempotencyKey.get(input.idempotency_key);
    if (raceKey) {
      const existing = this.cases.get(raceKey)!;
      if (existing.payment_terms_fingerprint !== termsFp) {
        throw new TermsMismatchError(
          input.idempotency_key,
          existing.payment_terms_fingerprint,
          termsFp,
        );
      }
      return {
        created: false,
        conflictReason: "idempotency_key",
        caseRecord: cloneCase(existing),
      };
    }
    const raceCanonical = this.byCanonicalId.get(input.canonical_id);
    if (raceCanonical) {
      return {
        created: false,
        conflictReason: "canonical_id",
        caseRecord: cloneCase(this.cases.get(raceCanonical)!),
      };
    }

    const now = new Date();
    const record: PaymentCaseRecord = {
      case_id: caseId,
      idempotency_key: input.idempotency_key,
      canonical_id: input.canonical_id,
      provider: input.provider,
      payment_id: input.payment_id,
      order_id: input.order_id ?? null,
      payment_terms_fingerprint: termsFp,
      merchant_metadata_hash: metaHash,
      application_id: input.application_id ?? null,
      target_app_id: input.target_app_id ?? 0,
      beneficiary: input.beneficiary ?? null,
      auth_context_hash: authContextHash,
      provenance_json: input.provenance_json ? structuredClone(input.provenance_json) : null,
      amount_minor: input.amount_minor,
      currency: input.currency.toUpperCase(),
      action: input.action,
      payment_state: input.payment_state,
      fulfillment_state: fulfillmentState,
      attestation_state: attestationState,
      anchoring_enabled: anchoringEnabled,
      tx_id: null,
      apc2_json: null,
      delivered_artifact_json: null,
      last_sequence: 1,
      reconcile_attempts: 0,
      reconcile_deadline_at: input.reconcile_deadline_at
        ? new Date(input.reconcile_deadline_at.getTime())
        : null,
      created_at: now,
      updated_at: now,
    };

    const event: EvidenceEventRecord = {
      id: String(this.nextEventId++),
      case_id: caseId,
      sequence: 1,
      event_type: input.event_type,
      source: input.source,
      source_event_id: input.source_event_id,
      payment_state: input.payment_state,
      fulfillment_state: fulfillmentState,
      attestation_state: attestationState,
      payload,
      receipt_id: receiptId,
      receipt_hash: receiptHash,
      created_at: now,
    };

    const receiptRow: StatusReceiptRecord = {
      receipt_id: receipt.receipt_id,
      case_id: caseId,
      sequence: 1,
      previous_receipt_hash: receipt.previous_receipt_hash,
      receipt_hash: receiptHash,
      event_type: receipt.event_type,
      payment_state: receipt.payment_state,
      fulfillment_state: receipt.fulfillment_state,
      attestation_state: receipt.attestation_state,
      payment_terms_fingerprint: receipt.payment_terms_fingerprint,
      oracle_key_id: receipt.oracle_key_id,
      scheme_id: receipt.scheme_id,
      receipt_json: structuredClone(receipt),
      created_at: now,
    };

    this.cases.set(caseId, record);
    this.byIdempotencyKey.set(input.idempotency_key, caseId);
    this.byCanonicalId.set(input.canonical_id, caseId);
    this.events.set(caseId, [event]);
    this.receipts.set(caseId, [receiptRow]);

    if (this.outboxStore) {
      for (const job of input.outbox_jobs ?? []) {
        await this.outboxStore.enqueue(job);
      }
    }

    await this.wakeupBus?.ping(caseId, 1).catch(() => undefined);

    return {
      created: true,
      caseRecord: cloneCase(record),
      event: cloneEvent(event),
      receipt: structuredClone(receipt),
      receiptHash,
    };
  }

  async appendEventAndReceipt(
    input: AppendEventInput,
    signer: OracleSigner,
  ): Promise<AppendEventResult> {
    const current = this.cases.get(input.case_id);
    if (!current) {
      throw new CaseNotFoundError(input.case_id);
    }

    const fromState: ThreeAxisState = {
      payment_state: current.payment_state,
      fulfillment_state: current.fulfillment_state,
      attestation_state: current.attestation_state,
    };
    const toState: ThreeAxisState = {
      payment_state: input.payment_state ?? current.payment_state,
      fulfillment_state: input.fulfillment_state ?? current.fulfillment_state,
      attestation_state: input.attestation_state ?? current.attestation_state,
    };
    assertValidCaseTransition(fromState, toState);

    const existingReceipts = this.receipts.get(input.case_id) ?? [];
    const expectedPrevSeq = current.last_sequence;
    const prevHash =
      expectedPrevSeq === 0
        ? ZERO_HASH_HEX
        : existingReceipts[existingReceipts.length - 1]?.receipt_hash;
    if (!prevHash) {
      throw new Error(`Missing previous receipt hash for case=${input.case_id}`);
    }

    const nextSequence = expectedPrevSeq + 1;
    const payload = structuredClone(input.payload ?? {});
    const observedAt = input.observed_at ?? Math.floor(Date.now() / 1000);
    const receiptId = `rcpt_${input.case_id}_${nextSequence}`;
    const sourceEvidenceHash = canonicalJsonHash(payload);

    const receipt = await signStatusReceipt(signer, {
      receipt_id: receiptId,
      case_id: input.case_id,
      canonical_id: current.canonical_id,
      sequence: nextSequence,
      event_type: input.event_type,
      payment_state: toState.payment_state,
      fulfillment_state: toState.fulfillment_state,
      attestation_state: toState.attestation_state,
      observed_at: observedAt,
      source: input.source,
      source_event_id: input.source_event_id,
      payment_terms_fingerprint: current.payment_terms_fingerprint,
      merchant_metadata_hash: current.merchant_metadata_hash,
      source_evidence_hash: sourceEvidenceHash,
      previous_receipt_hash: prevHash,
      ...(current.auth_context_hash
        ? {
            receipt_version: 2 as const,
            application_id: current.application_id ?? "",
            beneficiary: current.beneficiary ?? "",
            auth_context_hash: current.auth_context_hash,
            provenance_hash: current.provenance_json
              ? canonicalJsonHash(current.provenance_json)
              : ZERO_HASH_HEX,
          }
        : {}),
    });
    const receiptHash = computeReceiptHashHex(receipt);

    // Re-read after await so concurrent appends cannot fork the chain.
    const latest = this.cases.get(input.case_id)!;
    if (latest.last_sequence !== expectedPrevSeq) {
      return this.appendEventAndReceipt(input, signer);
    }

    const now = new Date();
    const updated: PaymentCaseRecord = {
      ...latest,
      payment_state: toState.payment_state,
      fulfillment_state: toState.fulfillment_state,
      attestation_state: toState.attestation_state,
      anchoring_enabled: input.anchoring_enabled ?? latest.anchoring_enabled,
      tx_id: input.tx_id ?? latest.tx_id,
      apc2_json: input.apc2_json ?? latest.apc2_json,
      delivered_artifact_json:
        input.delivered_artifact_json !== undefined
          ? structuredClone(input.delivered_artifact_json)
          : latest.delivered_artifact_json,
      last_sequence: nextSequence,
      reconcile_attempts: input.reconcile_attempts ?? latest.reconcile_attempts,
      reconcile_deadline_at:
        input.reconcile_deadline_at !== undefined
          ? input.reconcile_deadline_at
            ? new Date(input.reconcile_deadline_at.getTime())
            : null
          : latest.reconcile_deadline_at,
      updated_at: now,
    };

    const event: EvidenceEventRecord = {
      id: String(this.nextEventId++),
      case_id: input.case_id,
      sequence: nextSequence,
      event_type: input.event_type,
      source: input.source,
      source_event_id: input.source_event_id,
      payment_state: toState.payment_state,
      fulfillment_state: toState.fulfillment_state,
      attestation_state: toState.attestation_state,
      payload,
      receipt_id: receiptId,
      receipt_hash: receiptHash,
      created_at: now,
    };

    const receiptRow: StatusReceiptRecord = {
      receipt_id: receipt.receipt_id,
      case_id: input.case_id,
      sequence: nextSequence,
      previous_receipt_hash: receipt.previous_receipt_hash,
      receipt_hash: receiptHash,
      event_type: receipt.event_type,
      payment_state: receipt.payment_state,
      fulfillment_state: receipt.fulfillment_state,
      attestation_state: receipt.attestation_state,
      payment_terms_fingerprint: receipt.payment_terms_fingerprint,
      oracle_key_id: receipt.oracle_key_id,
      scheme_id: receipt.scheme_id,
      receipt_json: structuredClone(receipt),
      created_at: now,
    };

    this.cases.set(input.case_id, updated);
    this.events.set(input.case_id, [...(this.events.get(input.case_id) ?? []), event]);
    this.receipts.set(input.case_id, [...(this.receipts.get(input.case_id) ?? []), receiptRow]);

    if (this.outboxStore) {
      for (const job of input.outbox_jobs ?? []) {
        await this.outboxStore.enqueue(job);
      }
    }

    await this.wakeupBus?.ping(input.case_id, nextSequence).catch(() => undefined);

    return {
      caseRecord: cloneCase(updated),
      event: cloneEvent(event),
      receipt: structuredClone(receipt),
      receiptHash,
    };
  }

  async getCaseById(caseId: string): Promise<PaymentCaseRecord | null> {
    const r = this.cases.get(caseId);
    return r ? cloneCase(r) : null;
  }

  async getCaseByIdempotencyKey(idempotencyKey: string): Promise<PaymentCaseRecord | null> {
    const id = this.byIdempotencyKey.get(idempotencyKey);
    if (!id) return null;
    const r = this.cases.get(id);
    return r ? cloneCase(r) : null;
  }

  async getCaseByCanonicalId(canonicalId: string): Promise<PaymentCaseRecord | null> {
    const id = this.byCanonicalId.get(canonicalId);
    if (!id) return null;
    const r = this.cases.get(id);
    return r ? cloneCase(r) : null;
  }

  async listCases(
    opts: { limit?: number; payment_state?: PaymentState } = {},
  ): Promise<PaymentCaseRecord[]> {
    let items = Array.from(this.cases.values());
    if (opts.payment_state) {
      items = items.filter((c) => c.payment_state === opts.payment_state);
    }
    items.sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
    const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
    return items.slice(0, limit).map(cloneCase);
  }

  async getEventsAfterSequence(
    caseId: string,
    afterSequence: number,
  ): Promise<EvidenceEventRecord[]> {
    const list = this.events.get(caseId) ?? [];
    return list.filter((e) => e.sequence > Math.max(0, afterSequence)).map(cloneEvent);
  }

  async getReceipts(caseId: string): Promise<SettlementStatusReceipt[]> {
    const list = this.receipts.get(caseId) ?? [];
    return list.map((r) => structuredClone(r.receipt_json));
  }
}

export type { OutboxJobRow };
