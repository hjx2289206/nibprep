-- target-schema: core
-- PostgreSQL-native asset metadata for official media and private user uploads.
-- Private content is only deduplicated inside the same owner + scope + sha256.

CREATE TABLE media_assets (
  asset_id TEXT PRIMARY KEY,
  owner_user_id TEXT REFERENCES users(user_id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN (
    'official_audio', 'official_pdf', 'private_upload', 'ink_snapshot', 'ai_attachment'
  )),
  paper_id TEXT,
  exam TEXT,
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
  bucket TEXT NOT NULL,
  object_key TEXT NOT NULL,
  storage_provider TEXT NOT NULL DEFAULT 'rustfs' CHECK (storage_provider IN ('rustfs', 'local')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'deleting', 'deleted')),
  ref_count INTEGER NOT NULL DEFAULT 1 CHECK (ref_count >= 0),
  metadata_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  CHECK (
    (scope IN ('private_upload', 'ink_snapshot', 'ai_attachment') AND owner_user_id IS NOT NULL)
    OR
    (scope IN ('official_audio', 'official_pdf') AND owner_user_id IS NULL)
  ),
  CHECK (length(bucket) > 0 AND length(object_key) > 0 AND length(mime_type) > 0)
);

CREATE UNIQUE INDEX uq_media_assets_official_paper_sha
  ON media_assets (scope, paper_id, sha256)
  WHERE scope IN ('official_audio', 'official_pdf') AND paper_id IS NOT NULL AND status = 'active';

CREATE UNIQUE INDEX uq_media_assets_official_unscoped_sha
  ON media_assets (scope, sha256)
  WHERE scope IN ('official_audio', 'official_pdf') AND paper_id IS NULL AND status = 'active';

CREATE UNIQUE INDEX uq_media_assets_private_owner_scope_sha
  ON media_assets (owner_user_id, scope, sha256)
  WHERE owner_user_id IS NOT NULL AND status = 'active';

CREATE INDEX idx_media_assets_owner_scope_status
  ON media_assets (owner_user_id, scope, status, created_at DESC);

CREATE INDEX idx_media_assets_paper_scope
  ON media_assets (paper_id, scope, status);

CREATE INDEX idx_media_assets_object_key
  ON media_assets (bucket, object_key);
