-- target-schema: core
-- Legacy 24-table schema. Names and value semantics match the SQLite schema;
-- millisecond columns are BIGINT, REAL becomes DOUBLE PRECISION.

-- 1. users
CREATE TABLE users (
  user_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  target_exam TEXT NOT NULL DEFAULT 'CET4',
  created_at TEXT NOT NULL
);

-- 2. user_preferences
CREATE TABLE user_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  explanation_depth TEXT NOT NULL DEFAULT 'concise' CHECK (explanation_depth IN ('concise', 'step', 'deep')),
  keep_english_stem_options INTEGER NOT NULL DEFAULT 1,
  no_translation_in_match INTEGER NOT NULL DEFAULT 1,
  simple_translation_style INTEGER NOT NULL DEFAULT 1,
  enable_ai_personalization INTEGER NOT NULL DEFAULT 1,
  stylus_mode TEXT NOT NULL DEFAULT 'pen_only' CHECK (stylus_mode IN ('pen_only', 'touch_and_mouse', 'read_only')),
  paper_theme TEXT NOT NULL DEFAULT 'ivory' CHECK (paper_theme IN ('ivory', 'white', 'dark')),
  preference_version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

-- 3. source_imports
CREATE TABLE source_imports (
  import_id TEXT PRIMARY KEY,
  paper_id TEXT,
  exam_year INTEGER NOT NULL,
  actual_exam_date TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_url_or_path TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  schema_version TEXT NOT NULL DEFAULT '1.0',
  status TEXT NOT NULL DEFAULT 'registered',
  report_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

-- 4. papers
CREATE TABLE papers (
  paper_id TEXT PRIMARY KEY,
  exam_year INTEGER NOT NULL CHECK (exam_year = 2025),
  actual_exam_date TEXT NOT NULL,
  exam TEXT NOT NULL CHECK (exam IN ('CET4', 'CET6', 'NETEM1', 'NETEM2')),
  month INTEGER,
  variant INTEGER,
  source_index TEXT NOT NULL,
  source_confirmed INTEGER NOT NULL DEFAULT 0,
  full_audio_json TEXT,
  current_paper_version TEXT NOT NULL,
  section_publishable_json TEXT NOT NULL DEFAULT '{}',
  exam_publishable INTEGER NOT NULL DEFAULT 0,
  is_fixture INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 5. paper_versions
CREATE TABLE paper_versions (
  paper_version TEXT PRIMARY KEY,
  paper_id TEXT NOT NULL REFERENCES papers(paper_id) ON DELETE CASCADE,
  manifest_hash TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  enhancement_version TEXT NOT NULL DEFAULT 'm1-m5.v1',
  availability_json TEXT NOT NULL DEFAULT '{}',
  publish_scope TEXT NOT NULL DEFAULT 'draft' CHECK (publish_scope IN ('draft', 'section_only', 'full_exam')),
  published_at TEXT,
  created_at TEXT NOT NULL
);

-- 6. materials
CREATE TABLE materials (
  material_id TEXT PRIMARY KEY,
  paper_id TEXT NOT NULL REFERENCES papers(paper_id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  template TEXT NOT NULL,
  source_hash TEXT,
  source_locator TEXT,
  canonical_material_id TEXT,
  transcript_ref TEXT,
  transcript_version INTEGER NOT NULL DEFAULT 0,
  content_json TEXT,
  review_state TEXT NOT NULL DEFAULT 'pending' CHECK (review_state IN ('pending', 'draft', 'reviewed', 'blocked')),
  needs_recheck INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- 7. material_revisions
CREATE TABLE material_revisions (
  revision_id TEXT PRIMARY KEY,
  material_id TEXT NOT NULL REFERENCES materials(material_id) ON DELETE CASCADE,
  from_version INTEGER NOT NULL,
  to_version INTEGER NOT NULL,
  editor TEXT NOT NULL,
  reason TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  affected_dependencies_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

-- 8. listening_segments
CREATE TABLE listening_segments (
  segment_id TEXT PRIMARY KEY,
  paper_id TEXT NOT NULL REFERENCES papers(paper_id) ON DELETE CASCADE,
  section_material_id TEXT NOT NULL REFERENCES materials(material_id) ON DELETE CASCADE,
  canonical_segment_id TEXT,
  audio_asset_id TEXT NOT NULL,
  track_offset_ms BIGINT NOT NULL DEFAULT 0,
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL,
  timing_source TEXT NOT NULL DEFAULT 'placeholder' CHECK (timing_source IN ('placeholder', 'auto_aligned', 'human_verified')),
  question_ids_json TEXT NOT NULL DEFAULT '[]',
  review_state TEXT NOT NULL DEFAULT 'pending' CHECK (review_state IN ('pending', 'draft', 'reviewed', 'blocked')),
  updated_at TEXT NOT NULL
);

-- 9. listening_cues
CREATE TABLE listening_cues (
  cue_id TEXT PRIMARY KEY,
  segment_id TEXT NOT NULL REFERENCES listening_segments(segment_id) ON DELETE CASCADE,
  sentence_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('direction', 'utterance', 'question', 'silence')),
  speaker TEXT,
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL,
  text TEXT NOT NULL,
  order_index INTEGER NOT NULL
);

-- 10. items
CREATE TABLE items (
  item_id TEXT PRIMARY KEY,
  paper_id TEXT NOT NULL REFERENCES papers(paper_id) ON DELETE CASCADE,
  paper_order INTEGER NOT NULL,
  printed_no INTEGER,
  section_material_id TEXT NOT NULL REFERENCES materials(material_id) ON DELETE CASCADE,
  segment_id TEXT REFERENCES listening_segments(segment_id) ON DELETE SET NULL,
  canonical_item_id TEXT,
  option_order_map_json TEXT,
  type TEXT NOT NULL,
  transcription_state TEXT NOT NULL DEFAULT 'pending' CHECK (transcription_state IN ('pending', 'draft', 'reviewed', 'blocked')),
  key_state TEXT NOT NULL DEFAULT 'pending' CHECK (key_state IN ('pending', 'draft', 'reviewed', 'blocked')),
  evidence_state TEXT NOT NULL DEFAULT 'pending' CHECK (evidence_state IN ('pending', 'draft', 'reviewed', 'blocked')),
  ai_review_state TEXT NOT NULL DEFAULT 'pending' CHECK (ai_review_state IN ('pending', 'draft', 'reviewed', 'blocked')),
  audio_mapping TEXT CHECK (audio_mapping IS NULL OR audio_mapping IN ('verify_listed', 'verify_shared_or_missing', 'verified', 'missing_confirmed', 'conflict_blocked')),
  item_publishable INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_items_paper_order ON items(paper_id, paper_order);
CREATE INDEX idx_items_type ON items(type);

-- 11. transcription_jobs
CREATE TABLE transcription_jobs (
  job_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  paper_id TEXT NOT NULL REFERENCES papers(paper_id) ON DELETE CASCADE,
  material_id TEXT,
  item_id TEXT,
  stage TEXT NOT NULL CHECK (stage IN ('register', 'extract', 'align', 'independent_check', 'key_bind', 'ai_prep', 'publish')),
  processor_version TEXT NOT NULL DEFAULT 'v1',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed', 'paused')),
  error_message TEXT,
  cost_cents DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 12. attempts
CREATE TABLE attempts (
  attempt_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  paper_id TEXT NOT NULL,
  paper_version TEXT NOT NULL,
  exam TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('practice', 'exam')),
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'submitted', 'aborted')),
  started_at_ms BIGINT NOT NULL,
  time_scale DOUBLE PRECISION NOT NULL DEFAULT 1,
  stage_deadlines_json TEXT NOT NULL DEFAULT '{}',
  tab_lease_token TEXT,
  anomalies_json TEXT NOT NULL DEFAULT '[]',
  frozen_snapshot_json TEXT,
  created_at TEXT NOT NULL,
  submitted_at TEXT
);

-- 13. segment_attempts
CREATE TABLE segment_attempts (
  segment_attempt_id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id) ON DELETE CASCADE,
  segment_id TEXT NOT NULL,
  play_position_ms BIGINT NOT NULL DEFAULT 0,
  play_round INTEGER NOT NULL DEFAULT 1,
  subtitles_enabled INTEGER NOT NULL DEFAULT 0,
  subtitles_enabled_at TEXT,
  seen_cue_ids_json TEXT NOT NULL DEFAULT '[]',
  snippet_replays_json TEXT NOT NULL DEFAULT '[]',
  first_pass_snapshot_json TEXT,
  checked_at TEXT,
  frozen_check_result_json TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(attempt_id, segment_id)
);

-- 14. attempt_item_states
CREATE TABLE attempt_item_states (
  attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  hint_level INTEGER NOT NULL DEFAULT 0,
  draft_answer TEXT,
  draft_text TEXT,
  first_independent_answer TEXT,
  pre_reveal_answer TEXT,
  first_aid_type TEXT NOT NULL DEFAULT 'none' CHECK (first_aid_type IN ('none', 'vocab_only', 'hint_1', 'hint_2', 'listening_snippet', 'revealed', 'unanswered')),
  user_evidence_json TEXT NOT NULL DEFAULT '[]',
  seen_related_evidence INTEGER NOT NULL DEFAULT 0,
  seen_related_evidence_before_blind INTEGER NOT NULL DEFAULT 0,
  lookup_count INTEGER NOT NULL DEFAULT 0,
  confidence TEXT CHECK (confidence IS NULL OR confidence IN ('sure', 'unsure', 'guess')),
  revealed_at TEXT,
  checked_at TEXT,
  frozen_check_result_json TEXT,
  is_correct INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (attempt_id, item_id)
);

-- 15. answer_revisions
CREATE TABLE answer_revisions (
  revision_id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  revision_no INTEGER NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('draft', 'pre_check', 'post_reveal', 'second_draft')),
  answer_value TEXT,
  text_content TEXT,
  audio_position_ms BIGINT,
  hint_level_at_time INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- 16. subjective_evaluations
CREATE TABLE subjective_evaluations (
  eval_id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  revision_id TEXT REFERENCES answer_revisions(revision_id) ON DELETE SET NULL,
  draft_stage TEXT NOT NULL DEFAULT 'first' CHECK (draft_stage IN ('first', 'second')),
  request_id TEXT NOT NULL UNIQUE,
  input_mode TEXT NOT NULL CHECK (input_mode IN ('typed', 'handwriting_confirmed', 'handwriting_vlm')),
  transcribed_text TEXT,
  confirmed_text TEXT NOT NULL,
  requirements_alignment_json TEXT NOT NULL DEFAULT '[]',
  issues_json TEXT NOT NULL DEFAULT '[]',
  minimal_edits_json TEXT NOT NULL DEFAULT '[]',
  score_estimate DOUBLE PRECISION,
  score_basis TEXT,
  ai_status TEXT NOT NULL CHECK (ai_status IN ('verified_llm', 'fallback_unverified')),
  fallback_reason TEXT,
  created_at TEXT NOT NULL
);

-- 17. ink_strokes
CREATE TABLE ink_strokes (
  stroke_id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id) ON DELETE CASCADE,
  anchor_type TEXT NOT NULL CHECK (anchor_type IN ('writing_page', 'reading_range')),
  anchor_id TEXT NOT NULL,
  tool TEXT NOT NULL CHECK (tool IN ('pen', 'highlighter', 'eraser')),
  color TEXT NOT NULL,
  points_json TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_ink_attempt ON ink_strokes(attempt_id, anchor_type, anchor_id);

-- 18. vocab_entries
CREATE TABLE vocab_entries (
  vocab_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  lemma TEXT NOT NULL,
  sense_key TEXT NOT NULL,
  phonetic TEXT,
  pos TEXT,
  meaning_zh TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending_definition', 'mastered')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, lemma, sense_key)
);

-- 19. vocab_contexts
CREATE TABLE vocab_contexts (
  context_id TEXT PRIMARY KEY,
  vocab_id TEXT NOT NULL REFERENCES vocab_entries(vocab_id) ON DELETE CASCADE,
  surface_form TEXT NOT NULL,
  sentence TEXT NOT NULL,
  paper_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  audio_time_ms BIGINT,
  created_at TEXT NOT NULL,
  UNIQUE(vocab_id, paper_id, item_id, surface_form)
);

-- 20. learning_events
CREATE TABLE learning_events (
  event_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  attempt_id TEXT,
  material_fingerprint TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('observed_fact', 'user_self_report', 'model_hypothesis', 'user_correction')),
  supersedes_event_id TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_learning_events_user_skill ON learning_events(user_id, skill_id, created_at);

-- 21. skill_snapshots
CREATE TABLE skill_snapshots (
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  exam TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  independent_correct INTEGER NOT NULL DEFAULT 0,
  independent_total INTEGER NOT NULL DEFAULT 0,
  distinct_materials INTEGER NOT NULL DEFAULT 0,
  aid_distribution_json TEXT NOT NULL DEFAULT '{}',
  confirmed_error_tags_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'insufficient_sample',
  basis_event_ids_json TEXT NOT NULL DEFAULT '[]',
  snapshot_version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, exam, skill_id)
);

-- 22. tutor_turns
CREATE TABLE tutor_turns (
  turn_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('explain', 'follow_up')),
  selected_answer TEXT,
  visible_evidence_json TEXT NOT NULL,
  preference_version INTEGER NOT NULL DEFAULT 1,
  prompt_template_id TEXT NOT NULL,
  model_name TEXT,
  latency_ms BIGINT NOT NULL DEFAULT 0,
  ai_status TEXT NOT NULL CHECK (ai_status IN ('verified_llm', 'fallback_unverified')),
  fallback_reason TEXT,
  user_message TEXT,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 23. study_plans
CREATE TABLE study_plans (
  plan_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  plan_version INTEGER NOT NULL,
  exam TEXT NOT NULL,
  budget_minutes INTEGER NOT NULL,
  goal_summary TEXT NOT NULL,
  basis_event_ids_json TEXT NOT NULL DEFAULT '[]',
  tasks_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'in_progress', 'completed', 'superseded')),
  ai_status TEXT NOT NULL CHECK (ai_status IN ('verified_llm', 'fallback_unverified')),
  fallback_reason TEXT,
  created_at TEXT NOT NULL
);

-- 24. action_idempotency
CREATE TABLE action_idempotency (
  action_id TEXT PRIMARY KEY,
  raw_action_id TEXT NOT NULL DEFAULT '',
  endpoint TEXT NOT NULL,
  attempt_id TEXT NOT NULL DEFAULT '',
  resource_key TEXT NOT NULL DEFAULT '',
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
