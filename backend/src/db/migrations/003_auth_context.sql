-- AlgoPay v2.3 — Scoped AuthorizationContextV1, Provenance & Rotation-Safe Oracle Key History

ALTER TABLE payment_cases
  ADD COLUMN IF NOT EXISTS application_id TEXT;

ALTER TABLE payment_cases
  ADD COLUMN IF NOT EXISTS target_app_id BIGINT NOT NULL DEFAULT 0;

ALTER TABLE payment_cases
  ADD COLUMN IF NOT EXISTS beneficiary TEXT;

ALTER TABLE payment_cases
  ADD COLUMN IF NOT EXISTS auth_context_hash TEXT;

ALTER TABLE payment_cases
  ADD COLUMN IF NOT EXISTS provenance_json JSONB;

CREATE INDEX IF NOT EXISTS idx_payment_cases_application_id
  ON payment_cases (application_id)
  WHERE application_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS oracle_keys (
  oracle_key_id  TEXT PRIMARY KEY,
  scheme_id      SMALLINT NOT NULL CHECK (scheme_id IN (1, 2, 4)),
  public_key_b64 TEXT NOT NULL,
  registered_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  retired_at     TIMESTAMPTZ
);
