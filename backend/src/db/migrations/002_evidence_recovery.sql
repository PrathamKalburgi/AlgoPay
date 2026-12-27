-- AlgoPay Oracle v2.0 — Payment-to-Fulfillment Evidence & Safe Recovery schema

CREATE TABLE IF NOT EXISTS payment_cases (
  case_id                    TEXT PRIMARY KEY,
  idempotency_key            TEXT NOT NULL UNIQUE,
  canonical_id               TEXT NOT NULL UNIQUE,
  provider                   TEXT NOT NULL,
  payment_id                 TEXT NOT NULL,
  order_id                   TEXT,
  payment_terms_fingerprint  TEXT NOT NULL,
  merchant_metadata_hash     TEXT NOT NULL,
  amount_minor               BIGINT NOT NULL CHECK (amount_minor > 0),
  currency                   CHAR(3) NOT NULL,
  action                     TEXT NOT NULL,
  payment_state              TEXT NOT NULL CHECK (payment_state IN (
                               'PREPARED',
                               'SUBMITTED',
                               'SETTLEMENT_PENDING',
                               'UNKNOWN',
                               'RECONCILING',
                               'SETTLED',
                               'FAILED',
                               'MANUAL_REVIEW',
                               'REFUND_PENDING',
                               'PARTIALLY_REFUNDED',
                               'REFUNDED',
                               'DISPUTED',
                               'REVERSED'
                             )),
  fulfillment_state          TEXT NOT NULL CHECK (fulfillment_state IN (
                               'NOT_STARTED',
                               'IN_PROGRESS',
                               'DELIVERY_UNCONFIRMED',
                               'DELIVERED',
                               'FAILED',
                               'REMEDY_REQUIRED',
                               'REMEDIED'
                             )),
  attestation_state          TEXT NOT NULL CHECK (attestation_state IN (
                               'SKIPPED_OFFCHAIN_ONLY',
                               'NOT_REQUESTED',
                               'QUEUED',
                               'SUBMITTED',
                               'CONFIRMED',
                               'FAILED'
                             )),
  anchoring_enabled          BOOLEAN NOT NULL DEFAULT FALSE,
  tx_id                      TEXT,
  apc2_json                  JSONB,
  delivered_artifact_json    JSONB,
  last_sequence              INT NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
  reconcile_attempts         INT NOT NULL DEFAULT 0 CHECK (reconcile_attempts >= 0),
  reconcile_deadline_at      TIMESTAMPTZ,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_cases_created_at
  ON payment_cases (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_cases_payment_state
  ON payment_cases (payment_state);

CREATE TABLE IF NOT EXISTS evidence_events (
  id                BIGSERIAL PRIMARY KEY,
  case_id           TEXT NOT NULL REFERENCES payment_cases(case_id) ON DELETE RESTRICT,
  sequence          INT NOT NULL CHECK (sequence >= 1),
  event_type        TEXT NOT NULL,
  source            TEXT NOT NULL,
  source_event_id   TEXT NOT NULL,
  payment_state     TEXT NOT NULL,
  fulfillment_state TEXT NOT NULL,
  attestation_state TEXT NOT NULL,
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
  receipt_id        TEXT NOT NULL,
  receipt_hash      TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (case_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_evidence_events_case_seq
  ON evidence_events (case_id, sequence ASC);

CREATE TABLE IF NOT EXISTS status_receipts (
  receipt_id                TEXT PRIMARY KEY,
  case_id                   TEXT NOT NULL REFERENCES payment_cases(case_id) ON DELETE RESTRICT,
  sequence                  INT NOT NULL CHECK (sequence >= 1),
  previous_receipt_hash     TEXT NOT NULL,
  receipt_hash              TEXT NOT NULL UNIQUE,
  event_type                TEXT NOT NULL,
  payment_state             TEXT NOT NULL,
  fulfillment_state         TEXT NOT NULL,
  attestation_state         TEXT NOT NULL,
  payment_terms_fingerprint TEXT NOT NULL,
  oracle_key_id             TEXT NOT NULL,
  scheme_id                 SMALLINT NOT NULL CHECK (scheme_id IN (1, 2, 4)),
  receipt_json              JSONB NOT NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (case_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_status_receipts_case_seq
  ON status_receipts (case_id, sequence ASC);

CREATE TABLE IF NOT EXISTS outbox_jobs (
  id              BIGSERIAL PRIMARY KEY,
  topic           TEXT NOT NULL CHECK (topic IN (
                    'reconcile-payment',
                    'reconcile-fulfillment',
                    'attest-settlement'
                  )),
  job_key         TEXT NOT NULL UNIQUE,
  payload         JSONB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DISPATCHED', 'FAILED')),
  attempts        INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error      TEXT,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  dispatched_at   TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outbox_jobs_pending_due
  ON outbox_jobs (next_attempt_at ASC, id ASC)
  WHERE status = 'PENDING';

-- Enforce append-only semantics on evidence_events and status_receipts.
CREATE OR REPLACE FUNCTION algopay_prevent_evidence_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only; % is forbidden', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_evidence_events_append_only ON evidence_events;
CREATE TRIGGER trg_evidence_events_append_only
  BEFORE UPDATE OR DELETE ON evidence_events
  FOR EACH ROW EXECUTE FUNCTION algopay_prevent_evidence_mutation();

DROP TRIGGER IF EXISTS trg_status_receipts_append_only ON status_receipts;
CREATE TRIGGER trg_status_receipts_append_only
  BEFORE UPDATE OR DELETE ON status_receipts
  FOR EACH ROW EXECUTE FUNCTION algopay_prevent_evidence_mutation();
