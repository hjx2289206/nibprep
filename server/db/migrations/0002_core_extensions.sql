-- target-schema: core
-- Core extensions added after the legacy 24-table baseline.

ALTER TABLE users ADD COLUMN memory_epoch BIGINT NOT NULL DEFAULT 0;

-- Formerly created lazily at runtime by server/services/mobileReview.ts.
CREATE TABLE vocab_review_states (
  vocab_id TEXT PRIMARY KEY REFERENCES vocab_entries(vocab_id) ON DELETE CASCADE,
  stage INTEGER NOT NULL DEFAULT 0,
  interval_days INTEGER NOT NULL DEFAULT 0,
  lapse_count INTEGER NOT NULL DEFAULT 0,
  review_count INTEGER NOT NULL DEFAULT 0,
  last_rating TEXT,
  last_reviewed_at TEXT,
  next_review_at TEXT
);
