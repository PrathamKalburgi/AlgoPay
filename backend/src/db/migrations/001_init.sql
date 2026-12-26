-- AlgoPay Oracle v2.0 initial schema

CREATE TABLE IF NOT EXISTS orders (
  order_id          TEXT PRIMARY KEY,
  amount_minor      BIGINT NOT NULL CHECK (amount_minor > 0),
  currency          CHAR(3) NOT NULL,
  action            TEXT NOT NULL,
  metadata_hash_hex TEXT,
  expires_at        TIMESTAMPTZ NOT NULL,
  consumed_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_orders_expires_at
  ON orders (expires_at)
  WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS settlements (
  canonical_id    TEXT PRIMARY KEY,
  provider        TEXT NOT NULL,
  payment_id      TEXT NOT NULL,
  order_id        TEXT,
  amount_minor    BIGINT NOT NULL CHECK (amount_minor > 0),
  currency        CHAR(3) NOT NULL,
  action          TEXT NOT NULL,
  metadata_hash   BYTEA NOT NULL CHECK (octet_length(metadata_hash) = 32),
  lock_hash       BYTEA NOT NULL CHECK (octet_length(lock_hash) = 32),
  scheme_id       SMALLINT,
  oracle_key_id   TEXT,
  status          TEXT NOT NULL CHECK (status IN ('queued','signing','submitting','confirmed','failed','dead_letter')),
  tx_id           TEXT,
  apc2_json       JSONB,
  error_code      TEXT,
  attempts        INT NOT NULL DEFAULT 0,
  prunable_after  BIGINT,
  pruned_at       TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_settlements_order_id
  ON settlements (order_id);

CREATE INDEX IF NOT EXISTS idx_settlements_created_at
  ON settlements (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_settlements_status
  ON settlements (status);

CREATE INDEX IF NOT EXISTS idx_settlements_prunable
  ON settlements (prunable_after)
  WHERE status = 'confirmed' AND pruned_at IS NULL;
