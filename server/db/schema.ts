/**
 * InkPrep 2025 legacy schema table catalog.
 *
 * Physical PostgreSQL DDL lives in ./migrations/*.sql. Every legacy column keeps
 * the original SQLite field semantics (TEXT JSON/time, INTEGER 0/1 flags, REAL
 * mapped to DOUBLE PRECISION); only numeric millisecond columns are BIGINT.
 */
export const SCHEMA_TABLE_NAMES = [
  'users',
  'user_preferences',
  'source_imports',
  'papers',
  'paper_versions',
  'materials',
  'material_revisions',
  'listening_segments',
  'listening_cues',
  'items',
  'transcription_jobs',
  'attempts',
  'segment_attempts',
  'attempt_item_states',
  'answer_revisions',
  'subjective_evaluations',
  'ink_strokes',
  'vocab_entries',
  'vocab_contexts',
  'learning_events',
  'skill_snapshots',
  'tutor_turns',
  'study_plans',
  'action_idempotency',
] as const;

export type SchemaTableName = (typeof SCHEMA_TABLE_NAMES)[number];

/** Extra tables created by numbered migrations / extension schema files. */
export const EXTENSION_TABLE_NAMES = [
  'vocab_review_states',
  'media_assets',
  'learner_current_state',
  'learning_workspaces',
  'workspace_revisions',
  'skill_versions',
] as const;

/** Numeric millisecond columns mapped to PostgreSQL BIGINT. */
export const BIGINT_MS_COLUMNS = [
  'track_offset_ms',
  'start_ms',
  'end_ms',
  'started_at_ms',
  'play_position_ms',
  'audio_position_ms',
  'audio_time_ms',
  'latency_ms',
] as const;
