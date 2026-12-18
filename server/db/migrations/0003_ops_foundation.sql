-- target-schema: ops
-- PostgreSQL-native operations tables (jobs queue, Qdrant outbox, audit log).
-- REFERENCES users(user_id) resolves through the controlled search_path.

CREATE TABLE ai_jobs (
  job_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  queue_lane TEXT NOT NULL CHECK (queue_lane IN ('gpu_serial', 'io_embed', 'maintenance')),
  job_type TEXT NOT NULL,
  user_id TEXT REFERENCES users(user_id) ON DELETE SET NULL,
  dedupe_key TEXT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'retry_wait', 'succeeded', 'dead', 'cancelled')),
  priority SMALLINT NOT NULL DEFAULT 50,
  attempts SMALLINT NOT NULL DEFAULT 0,
  max_attempts SMALLINT NOT NULL DEFAULT 5,
  run_after TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  progress_pct SMALLINT NOT NULL DEFAULT 0,
  payload_jsonb JSONB NOT NULL,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_ai_jobs_poll ON ai_jobs (queue_lane, status, priority DESC, run_after ASC)
  WHERE status IN ('queued', 'retry_wait');
CREATE UNIQUE INDEX uq_ai_jobs_dedupe ON ai_jobs (dedupe_key)
  WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running', 'retry_wait');

CREATE TABLE qdrant_outbox (
  outbox_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  collection_name TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('upsert_point', 'delete_point', 'delete_by_filter')),
  point_id TEXT,
  payload_jsonb JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'dead')),
  attempts SMALLINT NOT NULL DEFAULT 0,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_qdrant_outbox_poll ON qdrant_outbox (status, available_at ASC)
  WHERE status = 'pending';

CREATE TABLE audit_logs (
  audit_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_user_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  before_jsonb JSONB,
  after_jsonb JSONB,
  metadata_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_audit_logs_created_at ON audit_logs (created_at DESC);
