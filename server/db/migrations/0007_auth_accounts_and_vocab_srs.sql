-- target-schema: core
-- User account registration/login credentials and deeply integrated SRS vocabulary study plan tables.

CREATE TABLE IF NOT EXISTS user_accounts (
  user_id TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  username TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  email TEXT,
  email_lower TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS vocab_study_plans (
  user_id TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  active_book_id TEXT NOT NULL DEFAULT 'cet4_core_high_freq',
  daily_new_limit INTEGER NOT NULL DEFAULT 20 CHECK (daily_new_limit BETWEEN 5 AND 200),
  daily_review_limit INTEGER NOT NULL DEFAULT 80 CHECK (daily_review_limit BETWEEN 10 AND 500),
  study_mode TEXT NOT NULL DEFAULT 'mixed' CHECK (study_mode IN ('mixed', 'review_first', 'new_first')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS vocab_word_progress (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  lemma TEXT NOT NULL,
  book_id TEXT NOT NULL DEFAULT 'cet4_core_high_freq',
  vocab_id TEXT REFERENCES vocab_entries(vocab_id) ON DELETE SET NULL,
  stage INTEGER NOT NULL DEFAULT 0 CHECK (stage >= 0),
  ease_factor DOUBLE PRECISION NOT NULL DEFAULT 2.5,
  interval_days DOUBLE PRECISION NOT NULL DEFAULT 0,
  repetitions INTEGER NOT NULL DEFAULT 0,
  lapse_count INTEGER NOT NULL DEFAULT 0,
  review_count INTEGER NOT NULL DEFAULT 0,
  mastery_status TEXT NOT NULL DEFAULT 'new'
    CHECK (mastery_status IN ('new', 'learning', 'reviewing', 'mastered')),
  last_rating TEXT,
  first_learned_at TIMESTAMPTZ,
  last_reviewed_at TIMESTAMPTZ,
  next_review_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, lemma)
);
CREATE INDEX IF NOT EXISTS idx_vocab_word_progress_due
  ON vocab_word_progress (user_id, mastery_status, next_review_at);
CREATE INDEX IF NOT EXISTS idx_vocab_word_progress_book
  ON vocab_word_progress (user_id, book_id, mastery_status);

CREATE TABLE IF NOT EXISTS vocab_daily_logs (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  study_date TEXT NOT NULL,
  new_count INTEGER NOT NULL DEFAULT 0,
  review_count INTEGER NOT NULL DEFAULT 0,
  known_count INTEGER NOT NULL DEFAULT 0,
  hard_count INTEGER NOT NULL DEFAULT 0,
  again_count INTEGER NOT NULL DEFAULT 0,
  completed BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, study_date)
);
