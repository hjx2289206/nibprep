-- target-schema: ai
-- R11-4 / R11-5：工作区定义与进度双列乐观锁、版本快照、Skill 策略版本与消息 UI 块挂载。
-- 定义版本 / 当前进度 / 不可变学习证据（core.learning_events）三分离；撤销只动 doc_jsonb。

CREATE TABLE IF NOT EXISTS learning_workspaces (
  workspace_id          TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  source_session_id     TEXT REFERENCES ai_sessions(session_id) ON DELETE SET NULL,
  source_message_id     TEXT REFERENCES ai_messages(message_id) ON DELETE SET NULL,
  kind                  TEXT NOT NULL CHECK (kind IN (
    'drill_session', 'sentence_anatomy', 'listening_dictation',
    'vocab_studio', 'writing_workshop', 'analytics_report', 'interactive_tool'
  )),
  title                 TEXT NOT NULL,
  schema_version        TEXT NOT NULL DEFAULT '1.0',
  provenance_kind       TEXT NOT NULL DEFAULT 'ai_generated'
                        CHECK (provenance_kind IN ('official_verbatim', 'human_reviewed_guidance', 'system_draft_guidance', 'ai_generated')),
  referenced_items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  doc_jsonb             JSONB NOT NULL,
  doc_version           INTEGER NOT NULL DEFAULT 1 CHECK (doc_version >= 1),
  progress_jsonb        JSONB NOT NULL DEFAULT '{}'::jsonb,
  progress_version      INTEGER NOT NULL DEFAULT 1 CHECK (progress_version >= 1),
  run_round             INTEGER NOT NULL DEFAULT 1 CHECK (run_round >= 1),
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pinned', 'archived', 'deleted')),
  last_opened_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_learning_workspaces_user
  ON learning_workspaces (user_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS workspace_revisions (
  revision_id   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES learning_workspaces(workspace_id) ON DELETE CASCADE,
  doc_version   INTEGER NOT NULL CHECK (doc_version >= 1),
  actor         TEXT NOT NULL CHECK (actor IN ('ai', 'user', 'system_restore')),
  summary       TEXT NOT NULL DEFAULT '',
  doc_jsonb     JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, doc_version)
);
CREATE INDEX IF NOT EXISTS idx_workspace_revisions_workspace
  ON workspace_revisions (workspace_id, doc_version DESC);

CREATE TABLE IF NOT EXISTS skill_versions (
  skill_version_id      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  skill_id              TEXT NOT NULL,
  version               TEXT NOT NULL,
  scope                 TEXT NOT NULL CHECK (scope IN ('public_baseline', 'candidate', 'user_personal')),
  user_id               TEXT REFERENCES users(user_id) ON DELETE CASCADE,
  review_state          TEXT NOT NULL CHECK (review_state IN ('baseline', 'pending_review', 'approved', 'rejected', 'archived')),
  is_active             BOOLEAN NOT NULL DEFAULT FALSE,
  policy_overrides_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  effectiveness_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_text           TEXT,
  manifest_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (scope <> 'user_personal' OR user_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_skill_versions_baseline
  ON skill_versions (skill_id, version)
  WHERE scope = 'public_baseline';
CREATE UNIQUE INDEX IF NOT EXISTS uq_skill_versions_candidate
  ON skill_versions (skill_id, version)
  WHERE scope = 'candidate' AND user_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_skill_versions_personal
  ON skill_versions (skill_id, version, user_id)
  WHERE scope = 'user_personal' AND user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_skill_versions_lookup
  ON skill_versions (skill_id, scope, user_id, is_active);

ALTER TABLE ai_messages
  ADD COLUMN IF NOT EXISTS workspace_id TEXT REFERENCES learning_workspaces(workspace_id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS ui_blocks_json JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_ai_messages_workspace
  ON ai_messages (workspace_id);
