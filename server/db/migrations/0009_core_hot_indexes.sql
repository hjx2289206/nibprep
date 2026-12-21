-- target-schema: core
-- Hot query indexes for active exam locks, attempt history, vocab lookups, and paper catalog.

CREATE INDEX IF NOT EXISTS idx_attempts_exam_active
  ON attempts (user_id)
  WHERE mode = 'exam' AND status = 'in_progress';

CREATE INDEX IF NOT EXISTS idx_attempts_user_history
  ON attempts (user_id, started_at_ms DESC)
  INCLUDE (attempt_id, paper_id, mode, status);

CREATE INDEX IF NOT EXISTS idx_attempt_item_states_incorrect
  ON attempt_item_states (attempt_id, item_id)
  WHERE is_correct = 0;

CREATE INDEX IF NOT EXISTS idx_answer_revisions_attempt_item
  ON answer_revisions (attempt_id, item_id, revision_no);

CREATE INDEX IF NOT EXISTS idx_subjective_evaluations_attempt_item
  ON subjective_evaluations (attempt_id, item_id);

CREATE INDEX IF NOT EXISTS idx_materials_paper
  ON materials (paper_id);

CREATE INDEX IF NOT EXISTS idx_listening_segments_paper
  ON listening_segments (paper_id, start_ms);

CREATE INDEX IF NOT EXISTS idx_listening_cues_segment
  ON listening_cues (segment_id, order_index);

CREATE INDEX IF NOT EXISTS idx_study_plans_user_status
  ON study_plans (user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_tutor_turns_attempt_item
  ON tutor_turns (attempt_id, item_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_vocab_entries_user_lemma
  ON vocab_entries (user_id, LOWER(lemma), updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_vocab_contexts_vocab
  ON vocab_contexts (vocab_id);

CREATE INDEX IF NOT EXISTS idx_papers_catalog
  ON papers (exam, exam_year DESC, month DESC, variant)
  WHERE is_fixture = 0;
