-- target-schema: core
-- Search derived index schema. PostgreSQL is the source of truth; Qdrant
-- collections are rebuildable projections driven by ops.qdrant_outbox.
-- Shared ops/ai tables (ai_jobs, qdrant_outbox, audit_logs, user_memories) are
-- created by their owning modules and are never duplicated here.

CREATE TABLE IF NOT EXISTS search_private_documents (
  doc_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  source_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'note' CHECK (kind IN ('note', 'material')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  content_version TEXT NOT NULL DEFAULT '1',
  expires_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, source_id)
);

CREATE INDEX IF NOT EXISTS idx_search_private_documents_owner
  ON search_private_documents (user_id)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS search_documents (
  doc_id TEXT PRIMARY KEY,
  domain TEXT NOT NULL CHECK (domain IN ('public', 'private')),
  collection_name TEXT NOT NULL,
  owner_user_id TEXT REFERENCES users(user_id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  paper_id TEXT,
  item_id TEXT,
  canonical_item_id TEXT,
  material_id TEXT,
  segment_id TEXT,
  cue_id TEXT,
  chunk_role TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  content_version TEXT NOT NULL,
  exam_type TEXT NOT NULL DEFAULT 'cet4',
  review_state TEXT NOT NULL DEFAULT 'reviewed',
  expires_at TIMESTAMPTZ,
  deleted_at TIMESTAMPTZ,
  qdrant_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (qdrant_status IN ('pending', 'indexed', 'stale', 'error', 'skipped')),
  qdrant_hash TEXT,
  qdrant_synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_search_documents_collection_status
  ON search_documents (collection_name, qdrant_status);
CREATE INDEX IF NOT EXISTS idx_search_documents_owner
  ON search_documents (domain, owner_user_id)
  WHERE domain = 'private';
CREATE INDEX IF NOT EXISTS idx_search_documents_source
  ON search_documents (source_kind, source_id);
CREATE INDEX IF NOT EXISTS idx_search_documents_item
  ON search_documents (item_id)
  WHERE item_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS search_index_state (
  collection_name TEXT PRIMARY KEY,
  domain TEXT NOT NULL CHECK (domain IN ('public', 'private')),
  embedding_model TEXT,
  embedding_dim INTEGER,
  generation BIGINT NOT NULL DEFAULT 0,
  last_rebuilt_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
