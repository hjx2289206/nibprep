-- target-schema: ai
-- Tutor runtime tables: cross-device sessions/messages, resumable runs and SSE event log,
-- tool call idempotency, long-term memory, personal guidance versions and local GPU lease.
-- Shared ops tables (ai_jobs, qdrant_outbox, audit_logs) and users.memory_epoch are owned by core migrations.

CREATE TABLE IF NOT EXISTS ai_sessions (
  session_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '新对话',
  context_scope JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary_text TEXT,
  summary_dirty BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_sessions_user_updated ON ai_sessions (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS ai_runs (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES ai_sessions(session_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  device_id TEXT,
  page_instance_id TEXT,
  route_epoch INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'streaming', 'waiting_approval', 'waiting_client_action',
    'completed', 'cancelled', 'interrupted_resumable', 'quota_stopped', 'failed'
  )),
  max_steps INTEGER NOT NULL DEFAULT 8,
  steps_used INTEGER NOT NULL DEFAULT 0,
  max_tool_calls INTEGER NOT NULL DEFAULT 12,
  tool_calls_used INTEGER NOT NULL DEFAULT 0,
  max_output_tokens INTEGER NOT NULL DEFAULT 4096,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  model_alias TEXT NOT NULL,
  last_event_seq INTEGER NOT NULL DEFAULT 0,
  detach_deadline_at TIMESTAMPTZ,
  error_code TEXT,
  cancel_reason TEXT,
  client_context_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  client_request_id TEXT,
  assistant_message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_runs_one_active_per_user
  ON ai_runs (user_id)
  WHERE status IN ('queued', 'streaming', 'waiting_approval', 'waiting_client_action');
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_runs_client_request
  ON ai_runs (session_id, client_request_id)
  WHERE client_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ai_runs_session ON ai_runs (session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_messages (
  message_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES ai_sessions(session_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  run_id TEXT REFERENCES ai_runs(run_id) ON DELETE SET NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system_notice')),
  content_md TEXT NOT NULL DEFAULT '',
  reasoning_summary TEXT,
  attachments_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  scene_json JSONB,
  cards_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  referenced_items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  used_memory_ids TEXT[] NOT NULL DEFAULT '{}'::text[],
  provenance_kind TEXT NOT NULL DEFAULT 'ai_generated'
    CHECK (provenance_kind IN ('official_verbatim', 'human_reviewed_guidance', 'system_draft_guidance', 'ai_generated')),
  ai_status TEXT NOT NULL DEFAULT 'verified_llm'
    CHECK (ai_status IN ('verified_llm', 'fallback_unverified', 'user_input')),
  model_alias TEXT,
  token_in INTEGER NOT NULL DEFAULT 0,
  token_out INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_messages_session ON ai_messages (session_id, created_at ASC, message_id ASC);
CREATE INDEX IF NOT EXISTS idx_ai_messages_run ON ai_messages (run_id);

CREATE TABLE IF NOT EXISTS ai_run_events (
  event_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES ai_runs(run_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  idempotency_key TEXT,
  payload_jsonb JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (run_id, seq)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_run_events_idem
  ON ai_run_events (run_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS ai_tool_calls (
  call_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES ai_runs(run_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  tool_name TEXT NOT NULL,
  is_write_tool BOOLEAN NOT NULL DEFAULT FALSE,
  idempotency_key TEXT,
  args_jsonb JSONB NOT NULL,
  result_jsonb JSONB,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'running', 'succeeded', 'failed', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_tool_calls_write_idem
  ON ai_tool_calls (user_id, tool_name, idempotency_key)
  WHERE is_write_tool = TRUE AND idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ai_tool_calls_run ON ai_tool_calls (run_id, created_at ASC);

CREATE TABLE IF NOT EXISTS user_memories (
  memory_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN (
    'preference', 'goal', 'weakness', 'recurring_error', 'mastery', 'vocab_grammar_note', 'uploaded_note_ref'
  )),
  statement TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.5,
  source TEXT NOT NULL CHECK (source IN ('user_explicit', 'observed_event', 'ai_inferred')),
  evidence_refs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'superseded', 'archived', 'rejected', 'deleted')),
  hit_count INTEGER NOT NULL DEFAULT 0,
  last_confirmed_at TIMESTAMPTZ,
  decay_at TIMESTAMPTZ,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_user_memories_user_status ON user_memories (user_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS item_guidance_versions (
  guidance_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(item_id) ON DELETE RESTRICT,
  applicable_paper_version TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN (
    'official_human_reviewed', 'system_authored_unreviewed', 'ai_candidate', 'user_personal'
  )),
  review_state TEXT NOT NULL CHECK (review_state IN ('unreviewed', 'reviewed', 'rejected')),
  user_id TEXT REFERENCES users(user_id) ON DELETE CASCADE,
  parent_guidance_id TEXT REFERENCES item_guidance_versions(guidance_id) ON DELETE SET NULL,
  paraphrases_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  explanation_md TEXT NOT NULL,
  options_analysis_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_item_guidance_lookup
  ON item_guidance_versions (item_id, applicable_paper_version, is_active);

CREATE TABLE IF NOT EXISTS local_gpu_leases (
  slot_id INTEGER PRIMARY KEY CHECK (slot_id = 1),
  lease_owner TEXT,
  lease_until TIMESTAMPTZ
);
