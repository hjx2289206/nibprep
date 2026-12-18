-- target-schema: core
-- R11-1 持续学习事件轻量扩展 + 实时学习状态单行快照。
-- 保留 0001 既有 learning_events 列与旧查询语义，全部旧数据平滑兼容。

ALTER TABLE learning_events
  ADD COLUMN IF NOT EXISTS schema_version TEXT NOT NULL DEFAULT '1.0',
  ADD COLUMN IF NOT EXISTS domain TEXT NOT NULL DEFAULT 'legacy',
  ADD COLUMN IF NOT EXISTS device_id TEXT,
  ADD COLUMN IF NOT EXISTS paper_id TEXT,
  ADD COLUMN IF NOT EXISTS item_id TEXT,
  ADD COLUMN IF NOT EXISTS segment_id TEXT,
  ADD COLUMN IF NOT EXISTS cue_id TEXT,
  ADD COLUMN IF NOT EXISTS workspace_id TEXT,
  ADD COLUMN IF NOT EXISTS epistemic_state TEXT NOT NULL DEFAULT 'observed',
  ADD COLUMN IF NOT EXISTS occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS correlation_id TEXT;

-- Legacy rows keep their original created_at as the chronological anchor.
UPDATE learning_events
   SET occurred_at = created_at::timestamptz
 WHERE schema_version = '1.0'
   AND created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T';

CREATE INDEX IF NOT EXISTS idx_learning_events_user_received
  ON learning_events (user_id, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_learning_events_user_domain_item
  ON learning_events (user_id, domain, item_id, received_at DESC);

CREATE TABLE IF NOT EXISTS learner_current_state (
  user_id             TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  active_device_id    TEXT,
  active_route        TEXT,
  active_attempt_id   TEXT,
  active_paper_id     TEXT,
  active_item_id      TEXT,
  active_segment_id   TEXT,
  active_cue_id       TEXT,
  active_workspace_id TEXT,
  recent_focus_ring   JSONB NOT NULL DEFAULT '[]'::jsonb,
  live_struggle_brief JSONB NOT NULL DEFAULT '{}'::jsonb,
  recording_paused    BOOLEAN NOT NULL DEFAULT FALSE,
  generation          BIGINT NOT NULL DEFAULT 1,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
