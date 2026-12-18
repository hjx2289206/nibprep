import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { SCHEMA_TABLE_NAMES } from '../../server/db/schema.js';

/**
 * Independent synthetic legacy SQLite fixture generator for the isolated
 * SQLite -> PostgreSQL migration drill. It never opens the formal database and
 * only writes to an explicit new path (CLI: explicit temporary directory).
 */

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, '../..');
const CORE_MIGRATION = path.join(PROJECT_ROOT, 'server/db/migrations/0001_core_schema.sql');
const EXTENSIONS_MIGRATION = path.join(PROJECT_ROOT, 'server/db/migrations/0002_core_extensions.sql');
const PROTECTED_DB_FILES = new Set(['inkprep.sqlite', 'e2e-test.sqlite']);
const LEGACY_TABLE_ORDER = [...SCHEMA_TABLE_NAMES, 'vocab_review_states'] as const;

export interface MigrationSourceReport {
  outputPath: string;
  sha256: string;
  bytes: number;
  tables: string[];
  rowsByTable: Record<string, number>;
  totalRows: number;
  representativeChecks: {
    users: number;
    reviewedItems: number;
    humanVerifiedSegments: number;
    inkStrokesWithJsonPoints: number;
    vocabReviewStates: number;
    bigintMsSample: number | null;
  };
}

export interface SafePathOptions {
  requireTempRoot?: boolean;
  allowExisting?: boolean;
}

type SqlValue = string | number | null;

function realOrResolved(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function tempRoots(): string[] {
  const roots = new Set<string>();
  roots.add(realOrResolved(os.tmpdir()));
  for (const candidate of ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']) {
    if (fs.existsSync(candidate)) roots.add(realOrResolved(candidate));
  }
  return [...roots];
}

export function assertSafeMigrationSourcePath(outputPath: string, options: SafePathOptions = {}): string {
  if (!outputPath || typeof outputPath !== 'string' || !outputPath.trim()) {
    throw new Error('MIGRATION_FIXTURE_OUTPUT_REQUIRED');
  }
  const resolved = path.resolve(outputPath);
  const parent = path.dirname(resolved);
  const canonicalParent = realOrResolved(parent);
  const canonicalTarget = path.join(canonicalParent, path.basename(resolved));
  const dataDir = path.join(PROJECT_ROOT, 'data');
  const formalDb = path.join(PROJECT_ROOT, 'data/db/inkprep.sqlite');

  if (
    canonicalTarget === path.resolve(formalDb) ||
    canonicalTarget.startsWith(dataDir + path.sep) ||
    resolved.startsWith(dataDir + path.sep) ||
    PROTECTED_DB_FILES.has(path.basename(canonicalTarget))
  ) {
    throw new Error(`REFUSE_PROTECTED_MIGRATION_FIXTURE_TARGET: ${resolved}`);
  }
  if (options.requireTempRoot) {
    const roots = tempRoots();
    const insideTemp = roots.some(
      (root) => canonicalTarget === root || canonicalTarget.startsWith(root + path.sep),
    );
    if (!insideTemp) {
      throw new Error(
        `MIGRATION_FIXTURE_OUTPUT_NOT_TEMP: ${resolved}; CLI requires an explicit path inside the temporary directory (${roots.join(', ')})`,
      );
    }
  }
  if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) {
    throw new Error(`MIGRATION_FIXTURE_PARENT_MISSING: ${parent}`);
  }
  if (!options.allowExisting && fs.existsSync(canonicalTarget)) {
    throw new Error(`MIGRATION_FIXTURE_TARGET_EXISTS: ${resolved}`);
  }
  return canonicalTarget;
}

function stripSqlComments(sql: string): string {
  return sql.replace(/^\s*--.*$/gm, '');
}

function loadLegacySqliteDdl(): string[] {
  if (!fs.existsSync(CORE_MIGRATION)) throw new Error(`CORE_MIGRATION_MISSING: ${CORE_MIGRATION}`);
  if (!fs.existsSync(EXTENSIONS_MIGRATION)) {
    throw new Error(`EXTENSIONS_MIGRATION_MISSING: ${EXTENSIONS_MIGRATION}`);
  }
  const coreStatements = stripSqlComments(fs.readFileSync(CORE_MIGRATION, 'utf8'))
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => /^CREATE\s+(TABLE|INDEX)\b/i.test(statement));
  if (coreStatements.length === 0) throw new Error('LEGACY_SCHEMA_STATEMENTS_NOT_FOUND');
  const extensionStatements = stripSqlComments(fs.readFileSync(EXTENSIONS_MIGRATION, 'utf8'))
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => /^CREATE\s+TABLE\s+vocab_review_states\b/i.test(statement));
  if (extensionStatements.length !== 1) throw new Error('VOCAB_REVIEW_STATES_DDL_NOT_FOUND');
  // Legacy SQLite tables mirror the original 24-table schema plus the lazily created
  // vocab_review_states table. PG-only columns (e.g. users.memory_epoch) are intentionally absent.
  return [...coreStatements, extensionStatements[0]];
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

function buildFixtureRows(): Array<{ table: string; row: Record<string, SqlValue> }> {
  const t0 = '2026-12-15T08:00:00.000Z';
  const t1 = '2026-12-15T08:05:00.000Z';
  const t2 = '2026-12-15T08:10:00.000Z';
  const sourceHash = 'a'.repeat(64);
  const fullAudioReviewed = {
    assetId: 'CET4-2025-12-1-full-track',
    sourceHash,
    durationMs: 1371089,
    candidateMs: 1370150,
    stopWritingAtMs: 1370150,
    stopWritingVerified: true,
    reviewState: 'reviewed',
  };
  const fullAudioDraft = {
    assetId: 'CET4-2025-06-1-full-track',
    sourceHash: 'b'.repeat(64),
    durationMs: 1415950,
    candidateMs: 1413225,
    stopWritingAtMs: null,
    stopWritingVerified: false,
    reviewState: 'draft',
  };

  const rows: Array<{ table: string; row: Record<string, SqlValue> }> = [];
  const add = (table: string, row: Record<string, SqlValue>) => rows.push({ table, row });

  // Identity and preferences
  add('users', { user_id: 'local-learner-1', display_name: '课程内测学员', target_exam: 'CET4', created_at: t0 });
  add('users', { user_id: 'synthetic-user-2', display_name: '离线演练用户', target_exam: 'CET6', created_at: t1 });
  add('user_preferences', {
    user_id: 'local-learner-1',
    explanation_depth: 'step',
    keep_english_stem_options: 1,
    no_translation_in_match: 0,
    simple_translation_style: 0,
    enable_ai_personalization: 0,
    stylus_mode: 'pen_only',
    paper_theme: 'dark',
    preference_version: 3,
    updated_at: t2,
  });
  add('user_preferences', {
    user_id: 'synthetic-user-2',
    explanation_depth: 'deep',
    keep_english_stem_options: 0,
    no_translation_in_match: 1,
    simple_translation_style: 1,
    enable_ai_personalization: 1,
    stylus_mode: 'read_only',
    paper_theme: 'ivory',
    preference_version: 1,
    updated_at: t1,
  });

  // Papers, versions, sources, materials and review data
  add('papers', {
    paper_id: 'CET4-2025-12-1',
    exam_year: 2025,
    actual_exam_date: '2025-12-13',
    exam: 'CET4',
    month: 12,
    variant: 1,
    source_index: 'https://www.wehuster.com/cet4',
    source_confirmed: 1,
    full_audio_json: json(fullAudioReviewed),
    current_paper_version: 'CET4-2025-12-1@m1-m5.v1-synthetic',
    section_publishable_json: json({ A: false, B: false, C: false }),
    exam_publishable: 0,
    is_fixture: 0,
    created_at: t0,
    updated_at: t1,
  });
  add('papers', {
    paper_id: 'CET4-2025-06-1',
    exam_year: 2025,
    actual_exam_date: '2025-06-14',
    exam: 'CET4',
    month: 6,
    variant: 1,
    source_index: 'https://www.wehuster.com/cet4',
    source_confirmed: 1,
    full_audio_json: json(fullAudioDraft),
    current_paper_version: 'CET4-2025-06-1@m1-m5.v1-synthetic',
    section_publishable_json: json({}),
    exam_publishable: 0,
    is_fixture: 0,
    created_at: t0,
    updated_at: t1,
  });
  add('paper_versions', {
    paper_version: 'CET4-2025-12-1@m1-m5.v1-synthetic',
    paper_id: 'CET4-2025-12-1',
    manifest_hash: sourceHash,
    content_hash: 'c'.repeat(64),
    enhancement_version: 'm1-m5.v1',
    availability_json: json({ totalPositions: 57, transcribed: 57, reviewed: 57, practicable: 32, examReady: false }),
    publish_scope: 'draft',
    published_at: null,
    created_at: t0,
  });
  add('paper_versions', {
    paper_version: 'CET4-2025-06-1@m1-m5.v1-synthetic',
    paper_id: 'CET4-2025-06-1',
    manifest_hash: sourceHash,
    content_hash: 'd'.repeat(64),
    enhancement_version: 'm1-m5.v1',
    availability_json: json({ totalPositions: 57, transcribed: 57, reviewed: 0, practicable: 0, examReady: false }),
    publish_scope: 'draft',
    published_at: null,
    created_at: t1,
  });
  add('source_imports', {
    import_id: 'imp-synthetic-paper-12-1',
    paper_id: 'CET4-2025-12-1',
    exam_year: 2025,
    actual_exam_date: '2025-12-13',
    source_type: 'original_paper',
    source_url_or_path: 'https://www.wehuster.com/static/cet4/cet4_2025_12_1.pdf',
    source_hash: 'e'.repeat(64),
    schema_version: '1.0',
    status: 'registered',
    report_json: json({ notes: 'synthetic rehearsal source', pages: 8 }),
    created_at: t0,
  });
  add('source_imports', {
    import_id: 'imp-synthetic-manifest',
    paper_id: null,
    exam_year: 2025,
    actual_exam_date: '2025-01-01',
    source_type: 'manifest_queue',
    source_url_or_path: 'data/manifest/InkPrep-2025-transcription-manifest.json',
    source_hash: 'f'.repeat(64),
    schema_version: '1.0',
    status: 'imported',
    report_json: json({ paper_count: 14, position_count: 784 }),
    created_at: t0,
  });
  add('materials', {
    material_id: 'CET4-2025-12-1-W',
    paper_id: 'CET4-2025-12-1',
    type: 'cet_essay',
    template: 'prompt_and_constraints',
    source_hash: null,
    source_locator: 'original-paper.pdf#p1',
    canonical_material_id: null,
    transcript_ref: null,
    transcript_version: 2,
    content_json: json({
      title: '2025年12月四级第一套 · Part I Writing',
      directions: 'Suppose the student union of your university is collecting opinions on improving its work for the coming year.',
      requiredPoints: ['回应学生会意见征集', '提出丰富学生生活的建议'],
      wordCountMin: 120,
      wordCountMax: 180,
    }),
    review_state: 'reviewed',
    needs_recheck: 0,
    updated_at: t2,
  });
  add('materials', {
    material_id: 'CET4-2025-12-1-L01',
    paper_id: 'CET4-2025-12-1',
    type: 'listen_news',
    template: 'section_split_into_segments_after_verification',
    source_hash: sourceHash,
    source_locator: 'original-paper.pdf#p1',
    canonical_material_id: null,
    transcript_ref: 'verified-transcript.json',
    transcript_version: 3,
    content_json: json({ title: '听力新闻', segmentIds: ['CET4-2025-12-1-SEG-N1'] }),
    review_state: 'reviewed',
    needs_recheck: 0,
    updated_at: t2,
  });
  add('materials', {
    material_id: 'CET4-2025-12-1-A',
    paper_id: 'CET4-2025-12-1',
    type: 'word_bank',
    template: 'bank_and_blanks',
    source_hash: null,
    source_locator: 'original-paper.pdf#p3',
    canonical_material_id: null,
    transcript_ref: null,
    transcript_version: 1,
    content_json: json({
      title: '选词填空',
      paragraphs: ['People tend to want as many choices as possible. They believe this will maximize their ___26___ of making the best decision.'],
      wordBank: ['A) approximately', 'B) case', 'C) chance'],
    }),
    review_state: 'draft',
    needs_recheck: 1,
    updated_at: t1,
  });
  add('materials', {
    material_id: 'CET4-2025-06-1-L01',
    paper_id: 'CET4-2025-06-1',
    type: 'listen_news',
    template: 'section_split_into_segments_after_verification',
    source_hash: null,
    source_locator: 'original-paper.pdf#p1',
    canonical_material_id: null,
    transcript_ref: null,
    transcript_version: 0,
    content_json: null,
    review_state: 'pending',
    needs_recheck: 0,
    updated_at: t1,
  });
  add('materials', {
    material_id: 'CET4-2025-06-1-W',
    paper_id: 'CET4-2025-06-1',
    type: 'cet_essay',
    template: 'prompt_and_constraints',
    source_hash: null,
    source_locator: 'original-paper.pdf#p1',
    canonical_material_id: null,
    transcript_ref: null,
    transcript_version: 0,
    content_json: json({ title: '2025年6月四级第一套 · Part I Writing', directions: 'Suppose your university is seeking students’ opinions...' }),
    review_state: 'pending',
    needs_recheck: 0,
    updated_at: t1,
  });
  add('material_revisions', {
    revision_id: 'mrev-synthetic-1',
    material_id: 'CET4-2025-12-1-W',
    from_version: 1,
    to_version: 2,
    editor: 'synthetic-reviewer',
    reason: '补充评分要点',
    before_json: json({ requiredPoints: ['回应学生会意见征集'] }),
    after_json: json({ requiredPoints: ['回应学生会意见征集', '提出丰富学生生活的建议'] }),
    affected_dependencies_json: json(['CET4-2025-12-1-0W']),
    created_at: t2,
  });

  // Listening segments, cues, items and transcription jobs
  add('listening_segments', {
    segment_id: 'CET4-2025-12-1-SEG-N1',
    paper_id: 'CET4-2025-12-1',
    section_material_id: 'CET4-2025-12-1-L01',
    canonical_segment_id: null,
    audio_asset_id: 'CET4-2025-12-1-full-track',
    track_offset_ms: 0,
    start_ms: 0,
    end_ms: 144075,
    timing_source: 'human_verified',
    question_ids_json: json(['CET4-2025-12-1-01', 'CET4-2025-12-1-02']),
    review_state: 'reviewed',
    updated_at: t2,
  });
  add('listening_segments', {
    segment_id: 'CET4-2025-06-1-SEG-N1',
    paper_id: 'CET4-2025-06-1',
    section_material_id: 'CET4-2025-06-1-L01',
    canonical_segment_id: null,
    audio_asset_id: 'CET4-2025-06-1-full-track',
    track_offset_ms: 0,
    start_ms: 0,
    end_ms: 160725,
    timing_source: 'auto_aligned',
    question_ids_json: json(['CET4-2025-06-1-01', 'CET4-2025-06-1-02']),
    review_state: 'draft',
    updated_at: t1,
  });
  add('listening_cues', {
    cue_id: 'CET4-2025-12-1-SEG-N1-dir',
    segment_id: 'CET4-2025-12-1-SEG-N1',
    sentence_id: 'CET4-2025-12-1-SEG-N1-dir',
    kind: 'direction',
    speaker: null,
    start_ms: 0,
    end_ms: 40975,
    text: 'Section A Directions & News Report One',
    order_index: 0,
  });
  add('listening_cues', {
    cue_id: 'CET4-2025-12-1-SEG-N1-s1',
    segment_id: 'CET4-2025-12-1-SEG-N1',
    sentence_id: 'CET4-2025-12-1-SEG-N1-s1',
    kind: 'utterance',
    speaker: null,
    start_ms: 41850,
    end_ms: 49462,
    text: 'A terrified cat has survived a five-mile round trip under the engine cover of a car on a school run.',
    order_index: 1,
  });
  add('listening_cues', {
    cue_id: 'CET4-2025-06-1-SEG-N1-q1',
    segment_id: 'CET4-2025-06-1-SEG-N1',
    sentence_id: 'CET4-2025-06-1-SEG-N1-q1',
    kind: 'question',
    speaker: null,
    start_ms: 117000,
    end_ms: 121400,
    text: 'How did Tariq make corn taste better?',
    order_index: 0,
  });
  add('listening_cues', {
    cue_id: 'CET4-2025-06-1-SEG-N1-sil1',
    segment_id: 'CET4-2025-06-1-SEG-N1',
    sentence_id: null,
    kind: 'silence',
    speaker: null,
    start_ms: 126450,
    end_ms: 140850,
    text: '',
    order_index: 1,
  });

  add('items', {
    item_id: 'CET4-2025-12-1-0W',
    paper_id: 'CET4-2025-12-1',
    paper_order: 1,
    printed_no: null,
    section_material_id: 'CET4-2025-12-1-W',
    segment_id: null,
    canonical_item_id: null,
    option_order_map_json: null,
    type: 'cet_essay',
    transcription_state: 'reviewed',
    key_state: 'reviewed',
    evidence_state: 'reviewed',
    ai_review_state: 'reviewed',
    audio_mapping: null,
    item_publishable: 1,
    payload_json: json({
      itemId: 'CET4-2025-12-1-0W',
      materialId: 'CET4-2025-12-1-W',
      type: 'cet_essay',
      title: '2025年12月大学英语四级第一套 · Part I Writing',
      directions: 'Suppose the student union of your university is collecting opinions on improving its work for the coming year.',
      requiredPoints: ['回应学生会意见征集', '提出丰富学生生活的建议'],
      wordCountMin: 120,
      wordCountMax: 180,
    }),
    updated_at: t2,
  });
  add('items', {
    item_id: 'CET4-2025-12-1-01',
    paper_id: 'CET4-2025-12-1',
    paper_order: 2,
    printed_no: 1,
    section_material_id: 'CET4-2025-12-1-L01',
    segment_id: 'CET4-2025-12-1-SEG-N1',
    canonical_item_id: null,
    option_order_map_json: null,
    type: 'listen_news',
    transcription_state: 'reviewed',
    key_state: 'reviewed',
    evidence_state: 'reviewed',
    ai_review_state: 'pending',
    audio_mapping: 'verified',
    item_publishable: 1,
    payload_json: json({
      itemId: 'CET4-2025-12-1-01',
      printedNo: 1,
      spokenQuestion: 'Where was the black cat found?',
      answerKey: 'B',
      options: [
        { key: 'A', text: 'At the gate of a grade school in Kent.' },
        { key: 'B', text: 'Under the engine cover of a man’s car.' },
      ],
      evidenceCueIds: ['CET4-2025-12-1-SEG-N1-s1'],
      evidenceExcerpt: 'The black cat was found curled up under the engine cover of David King’s car.',
    }),
    updated_at: t2,
  });
  add('items', {
    item_id: 'CET4-2025-12-1-26',
    paper_id: 'CET4-2025-12-1',
    paper_order: 27,
    printed_no: 26,
    section_material_id: 'CET4-2025-12-1-A',
    segment_id: null,
    canonical_item_id: null,
    option_order_map_json: null,
    type: 'word_bank',
    transcription_state: 'draft',
    key_state: 'draft',
    evidence_state: 'draft',
    ai_review_state: 'pending',
    audio_mapping: null,
    item_publishable: 0,
    payload_json: json({
      printedNo: 26,
      answerKey: 'C',
      targetWord: 'chance',
      evidenceExcerpt: 'maximize their [chance] of making the best decision',
    }),
    updated_at: t1,
  });
  add('items', {
    item_id: 'CET4-2025-06-1-0W',
    paper_id: 'CET4-2025-06-1',
    paper_order: 1,
    printed_no: null,
    section_material_id: 'CET4-2025-06-1-W',
    segment_id: null,
    canonical_item_id: null,
    option_order_map_json: null,
    type: 'cet_essay',
    transcription_state: 'pending',
    key_state: 'pending',
    evidence_state: 'pending',
    ai_review_state: 'pending',
    audio_mapping: null,
    item_publishable: 0,
    payload_json: null,
    updated_at: t1,
  });
  add('items', {
    item_id: 'CET4-2025-06-1-01',
    paper_id: 'CET4-2025-06-1',
    paper_order: 2,
    printed_no: 1,
    section_material_id: 'CET4-2025-06-1-L01',
    segment_id: 'CET4-2025-06-1-SEG-N1',
    canonical_item_id: null,
    option_order_map_json: null,
    type: 'listen_news',
    transcription_state: 'draft',
    key_state: 'draft',
    evidence_state: 'draft',
    ai_review_state: 'pending',
    audio_mapping: 'verify_listed',
    item_publishable: 0,
    payload_json: json({ printedNo: 1, answerKey: 'A', spokenQuestion: 'How did Tariq make corn taste better?' }),
    updated_at: t1,
  });
  add('transcription_jobs', {
    job_id: 'job-synthetic-extract-1',
    idempotency_key: 'synthetic:extract:1:v1',
    paper_id: 'CET4-2025-12-1',
    material_id: 'CET4-2025-12-1-W',
    item_id: 'CET4-2025-12-1-0W',
    stage: 'extract',
    processor_version: 'v1',
    status: 'completed',
    error_message: null,
    cost_cents: 0.25,
    created_at: t0,
    updated_at: t1,
  });
  add('transcription_jobs', {
    job_id: 'job-synthetic-ai-prep-1',
    idempotency_key: 'synthetic:ai_prep:1:v1',
    paper_id: 'CET4-2025-06-1',
    material_id: 'CET4-2025-06-1-W',
    item_id: null,
    stage: 'ai_prep',
    processor_version: 'v1',
    status: 'failed',
    error_message: 'synthetic rehearsal failure',
    cost_cents: 1.5,
    created_at: t1,
    updated_at: t2,
  });

  // Sessions / attempts / drafts / ink / revisions / subjective evaluations
  const startedAtMs = 1765537200000;
  add('attempts', {
    attempt_id: 'att-synthetic-exam-1',
    user_id: 'local-learner-1',
    paper_id: 'CET4-2025-12-1',
    paper_version: 'CET4-2025-12-1@m1-m5.v1-synthetic',
    exam: 'CET4',
    mode: 'exam',
    status: 'submitted',
    started_at_ms: startedAtMs,
    time_scale: 1.25,
    stage_deadlines_json: json({
      writing: { startMs: startedAtMs, deadlineMs: startedAtMs + 1_800_000 },
      listening: { startMs: startedAtMs + 1_800_000, deadlineMs: startedAtMs + 2_100_000 },
      reading: { startMs: startedAtMs + 2_100_000, deadlineMs: startedAtMs + 4_200_000 },
      translation: { startMs: startedAtMs + 4_200_000, deadlineMs: startedAtMs + 4_500_000 },
    }),
    tab_lease_token: 'lease-synthetic-1',
    anomalies_json: json([{ type: 'tab_blur', atMs: startedAtMs + 60_000, durationMs: 1800 }]),
    frozen_snapshot_json: json({
      attemptId: 'att-synthetic-exam-1',
      frozenAtMs: startedAtMs + 4_500_000,
      answerCount: 1,
      inkCount: 2,
      hash: 'synthetic-snapshot-hash',
    }),
    created_at: t0,
    submitted_at: t2,
  });
  add('attempts', {
    attempt_id: 'att-synthetic-practice-1',
    user_id: 'synthetic-user-2',
    paper_id: 'CET4-2025-06-1',
    paper_version: 'CET4-2025-06-1@m1-m5.v1-synthetic',
    exam: 'CET4',
    mode: 'practice',
    status: 'in_progress',
    started_at_ms: startedAtMs + 86_400_000,
    time_scale: 1,
    stage_deadlines_json: json({}),
    tab_lease_token: null,
    anomalies_json: json([]),
    frozen_snapshot_json: null,
    created_at: t1,
    submitted_at: null,
  });
  add('segment_attempts', {
    segment_attempt_id: 'segatt-synthetic-1',
    attempt_id: 'att-synthetic-exam-1',
    segment_id: 'CET4-2025-12-1-SEG-N1',
    play_position_ms: 42_500,
    play_round: 2,
    subtitles_enabled: 1,
    subtitles_enabled_at: t1,
    seen_cue_ids_json: json(['CET4-2025-12-1-SEG-N1-dir', 'CET4-2025-12-1-SEG-N1-s1']),
    snippet_replays_json: json([{ startMs: 41_850, endMs: 49_462, replayCount: 1 }]),
    first_pass_snapshot_json: json({ answer: 'B', elapsedMs: 12_000 }),
    checked_at: t1,
    frozen_check_result_json: json({ isCorrect: 1, answerKey: 'B' }),
    updated_at: t2,
  });
  add('segment_attempts', {
    segment_attempt_id: 'segatt-synthetic-2',
    attempt_id: 'att-synthetic-practice-1',
    segment_id: 'CET4-2025-06-1-SEG-N1',
    play_position_ms: 0,
    play_round: 1,
    subtitles_enabled: 0,
    subtitles_enabled_at: null,
    seen_cue_ids_json: json([]),
    snippet_replays_json: json([]),
    first_pass_snapshot_json: null,
    checked_at: null,
    frozen_check_result_json: null,
    updated_at: t1,
  });
  add('attempt_item_states', {
    attempt_id: 'att-synthetic-exam-1',
    item_id: 'CET4-2025-12-1-01',
    hint_level: 3,
    draft_answer: 'B',
    draft_text: null,
    first_independent_answer: 'B',
    pre_reveal_answer: 'B',
    first_aid_type: 'hint_2',
    user_evidence_json: json([{ cueId: 'CET4-2025-12-1-SEG-N1-s1', selected: true }]),
    seen_related_evidence: 1,
    seen_related_evidence_before_blind: 0,
    lookup_count: 2,
    confidence: 'unsure',
    revealed_at: t1,
    checked_at: t1,
    frozen_check_result_json: json({ isCorrect: 1, answerKey: 'B' }),
    is_correct: 1,
    version: 2,
    updated_at: t2,
  });
  add('attempt_item_states', {
    attempt_id: 'att-synthetic-exam-1',
    item_id: 'CET4-2025-12-1-26',
    hint_level: 0,
    draft_answer: null,
    draft_text: 'chance',
    first_independent_answer: null,
    pre_reveal_answer: null,
    first_aid_type: 'unanswered',
    user_evidence_json: json([]),
    seen_related_evidence: 0,
    seen_related_evidence_before_blind: 0,
    lookup_count: 0,
    confidence: null,
    revealed_at: null,
    checked_at: null,
    frozen_check_result_json: null,
    is_correct: null,
    version: 1,
    updated_at: t1,
  });
  add('attempt_item_states', {
    attempt_id: 'att-synthetic-practice-1',
    item_id: 'CET4-2025-06-1-01',
    hint_level: 1,
    draft_answer: 'A',
    draft_text: null,
    first_independent_answer: 'A',
    pre_reveal_answer: null,
    first_aid_type: 'vocab_only',
    user_evidence_json: json([{ cueId: 'CET4-2025-06-1-SEG-N1-q1' }]),
    seen_related_evidence: 0,
    seen_related_evidence_before_blind: 0,
    lookup_count: 1,
    confidence: 'guess',
    revealed_at: null,
    checked_at: null,
    frozen_check_result_json: null,
    is_correct: null,
    version: 1,
    updated_at: t2,
  });
  add('answer_revisions', {
    revision_id: 'rev-synthetic-1',
    attempt_id: 'att-synthetic-exam-1',
    item_id: 'CET4-2025-12-1-01',
    revision_no: 1,
    phase: 'draft',
    answer_value: 'A',
    text_content: null,
    audio_position_ms: 42_500,
    hint_level_at_time: 0,
    created_at: t0,
  });
  add('answer_revisions', {
    revision_id: 'rev-synthetic-2',
    attempt_id: 'att-synthetic-exam-1',
    item_id: 'CET4-2025-12-1-01',
    revision_no: 2,
    phase: 'post_reveal',
    answer_value: 'B',
    text_content: null,
    audio_position_ms: 49_000,
    hint_level_at_time: 3,
    created_at: t1,
  });
  add('subjective_evaluations', {
    eval_id: 'eval-synthetic-1',
    attempt_id: 'att-synthetic-exam-1',
    item_id: 'CET4-2025-12-1-0W',
    revision_id: 'rev-synthetic-1',
    draft_stage: 'second',
    request_id: 'req-synthetic-eval-1',
    input_mode: 'handwriting_confirmed',
    transcribed_text: '学生主张丰富校园生活。',
    confirmed_text: '学生主张丰富校园生活，并提出增加社团活动与晚间自习空间。',
    requirements_alignment_json: json([{ point: '回应意见征集', covered: true, evidence: '明确回应' }]),
    issues_json: json([{ type: 'grammar', note: '主谓一致需检查' }]),
    minimal_edits_json: json([{ from: 'There are many student', to: 'There are many students' }]),
    score_estimate: 8.5,
    score_basis: 'synthetic rubric check',
    ai_status: 'fallback_unverified',
    fallback_reason: 'missing_api_key',
    created_at: t2,
  });
  add('ink_strokes', {
    stroke_id: 'stroke-synthetic-1',
    attempt_id: 'att-synthetic-exam-1',
    anchor_type: 'reading_range',
    anchor_id: 'CET4-2025-12-1-P1',
    tool: 'pen',
    color: '#1f2937',
    points_json: json([
      [120.5, 340.25, 0.5],
      [126.75, 343.5, 0.8],
      [133.0, 346.25, 0.9],
    ]),
    deleted: 0,
    version: 1,
    created_at: t1,
    updated_at: t1,
  });
  add('ink_strokes', {
    stroke_id: 'stroke-synthetic-2',
    attempt_id: 'att-synthetic-exam-1',
    anchor_type: 'writing_page',
    anchor_id: 'CET4-2025-12-1-W#page-1',
    tool: 'highlighter',
    color: '#fde68a',
    points_json: json([
      { x: 210, y: 420, pressure: 0.7 },
      { x: 240, y: 422, pressure: 0.75 },
    ]),
    deleted: 0,
    version: 2,
    created_at: t1,
    updated_at: t2,
  });

  // Vocabulary, contexts and spaced-review state
  add('vocab_entries', {
    vocab_id: 'vocab-synthetic-1',
    user_id: 'local-learner-1',
    lemma: 'meticulous',
    sense_key: 'adj.detail',
    phonetic: '/məˈtɪkjələs/',
    pos: 'adj.',
    meaning_zh: '一丝不苟的；极其细心的',
    status: 'active',
    created_at: t0,
    updated_at: t1,
  });
  add('vocab_entries', {
    vocab_id: 'vocab-synthetic-2',
    user_id: 'local-learner-1',
    lemma: 'resilience',
    sense_key: 'n.ability',
    phonetic: '/rɪˈzɪliəns/',
    pos: 'n.',
    meaning_zh: '韧性；恢复力',
    status: 'mastered',
    created_at: t1,
    updated_at: t2,
  });
  add('vocab_contexts', {
    context_id: 'vctx-synthetic-1',
    vocab_id: 'vocab-synthetic-1',
    surface_form: 'meticulous',
    sentence: 'She kept meticulous notes during the listening practice.',
    paper_id: 'CET4-2025-12-1',
    item_id: 'CET4-2025-12-1-01',
    audio_time_ms: 12_300,
    created_at: t0,
  });
  add('vocab_contexts', {
    context_id: 'vctx-synthetic-2',
    vocab_id: 'vocab-synthetic-2',
    surface_form: 'resilience',
    sentence: 'Community resilience matters after natural disasters.',
    paper_id: 'CET4-2025-06-1',
    item_id: 'CET4-2025-06-1-46',
    audio_time_ms: null,
    created_at: t1,
  });
  add('vocab_review_states', {
    vocab_id: 'vocab-synthetic-1',
    stage: 2,
    interval_days: 6,
    lapse_count: 1,
    review_count: 4,
    last_rating: 'good',
    last_reviewed_at: t1,
    next_review_at: '2026-12-21T08:00:00.000Z',
  });
  add('vocab_review_states', {
    vocab_id: 'vocab-synthetic-2',
    stage: 4,
    interval_days: 21,
    lapse_count: 0,
    review_count: 7,
    last_rating: 'easy',
    last_reviewed_at: t2,
    next_review_at: '2027-01-05T08:00:00.000Z',
  });

  // Learning events, skill snapshots, tutor turns, study plans, idempotency
  add('learning_events', {
    event_id: 'evt-synthetic-1',
    user_id: 'local-learner-1',
    attempt_id: 'att-synthetic-exam-1',
    material_fingerprint: 'CET4-2025-12-1:SEG:N1:reviewed:v1',
    skill_id: 'listen_news.detail_match',
    event_type: 'item_checked',
    source_kind: 'observed_fact',
    supersedes_event_id: null,
    payload_json: json({ itemId: 'CET4-2025-12-1-01', selectedAnswer: 'B', isCorrect: true, timelineSource: 'human_verified' }),
    created_at: t1,
  });
  add('learning_events', {
    event_id: 'evt-synthetic-2',
    user_id: 'local-learner-1',
    attempt_id: 'att-synthetic-exam-1',
    material_fingerprint: 'CET4-2025-12-1:SEG:N1:reviewed:v1',
    skill_id: 'listen_news.detail_match',
    event_type: 'user_correction',
    source_kind: 'user_correction',
    supersedes_event_id: 'evt-synthetic-1',
    payload_json: json({ note: '订正后确认答案 B', correctedFrom: 'A' }),
    created_at: t2,
  });
  add('learning_events', {
    event_id: 'evt-synthetic-3',
    user_id: 'synthetic-user-2',
    attempt_id: 'att-synthetic-practice-1',
    material_fingerprint: 'CET4-2025-06-1:SEG:N1:draft:v1',
    skill_id: 'vocab.context',
    event_type: 'vocab_reviewed',
    source_kind: 'observed_fact',
    supersedes_event_id: null,
    payload_json: json({ vocabId: 'vocab-synthetic-1', rating: 'good', stage: 2 }),
    created_at: t2,
  });
  add('skill_snapshots', {
    user_id: 'local-learner-1',
    exam: 'CET4',
    skill_id: 'listen_news.detail_match',
    independent_correct: 3,
    independent_total: 4,
    distinct_materials: 2,
    aid_distribution_json: json({ none: 2, hint_1: 1, hint_2: 0, vocab_only: 1 }),
    confirmed_error_tags_json: json(['detail_confusion']),
    status: 'active',
    basis_event_ids_json: json(['evt-synthetic-1', 'evt-synthetic-2']),
    snapshot_version: 2,
    updated_at: t2,
  });
  add('skill_snapshots', {
    user_id: 'local-learner-1',
    exam: 'CET4',
    skill_id: 'reading.locate_and_verify',
    independent_correct: 1,
    independent_total: 1,
    distinct_materials: 1,
    aid_distribution_json: json({ none: 1 }),
    confirmed_error_tags_json: json([]),
    status: 'insufficient_sample',
    basis_event_ids_json: json(['evt-synthetic-1']),
    snapshot_version: 1,
    updated_at: t1,
  });
  add('tutor_turns', {
    turn_id: 'turn-synthetic-1',
    request_id: 'req-synthetic-turn-1',
    attempt_id: 'att-synthetic-exam-1',
    item_id: 'CET4-2025-12-1-01',
    action: 'explain',
    selected_answer: 'B',
    visible_evidence_json: json([{ cueId: 'CET4-2025-12-1-SEG-N1-s1', text: 'The black cat was found curled up under the engine cover.' }]),
    preference_version: 3,
    prompt_template_id: 'explain_v1',
    model_name: null,
    latency_ms: 812,
    ai_status: 'fallback_unverified',
    fallback_reason: 'missing_api_key',
    user_message: null,
    response_json: json({ answer: 'B', basis: 'under the engine cover', fallback: true }),
    created_at: t2,
  });
  add('study_plans', {
    plan_id: 'plan-synthetic-1',
    user_id: 'local-learner-1',
    plan_version: 1,
    exam: 'CET4',
    budget_minutes: 45,
    goal_summary: '巩固听力新闻细节定位与阅读段落匹配',
    basis_event_ids_json: json(['evt-synthetic-1', 'evt-synthetic-2']),
    tasks_json: json([
      { taskId: 'task-1', type: 'listening_review', minutes: 20, status: 'pending' },
      { taskId: 'task-2', type: 'vocab_review', minutes: 15, status: 'pending' },
    ]),
    status: 'active',
    ai_status: 'fallback_unverified',
    fallback_reason: 'missing_api_key',
    created_at: t2,
  });
  add('action_idempotency', {
    action_id: 'check_answer|att-synthetic-exam-1|CET4-2025-12-1-01|act-synthetic-1',
    raw_action_id: 'act-synthetic-1',
    endpoint: 'check_answer',
    attempt_id: 'att-synthetic-exam-1',
    resource_key: 'CET4-2025-12-1-01',
    status_code: 200,
    response_json: json({ isCorrect: true, answerKey: 'B', checkedAtMs: startedAtMs + 120_000 }),
    created_at: t1,
  });
  add('action_idempotency', {
    action_id: 'submit_attempt|att-synthetic-exam-1||act-synthetic-2',
    raw_action_id: 'act-synthetic-2',
    endpoint: 'submit_attempt',
    attempt_id: 'att-synthetic-exam-1',
    resource_key: '',
    status_code: 200,
    response_json: json({ status: 'submitted', submittedAt: t2 }),
    created_at: t2,
  });
  return rows;
}

function insertRows(sqlite: DatabaseSync, rows: Array<{ table: string; row: Record<string, SqlValue> }>): Record<string, number> {
  const counts: Record<string, number> = {};
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    for (const { table, row } of rows) {
      const columns = Object.keys(row);
      const sql = `INSERT INTO ${quoteIdent(table)} (${columns.map(quoteIdent).join(', ')}) VALUES (${columns
        .map(() => '?')
        .join(', ')})`;
      sqlite.prepare(sql).run(...columns.map((column) => row[column]));
      counts[table] = (counts[table] ?? 0) + 1;
    }
    const violations = sqlite.prepare('PRAGMA foreign_key_check').all() as unknown[];
    if (violations.length > 0) {
      throw new Error(`SYNTHETIC_FIXTURE_FOREIGN_KEY_VIOLATIONS: ${violations.length}`);
    }
    sqlite.exec('COMMIT');
  } catch (err) {
    try {
      sqlite.exec('ROLLBACK');
    } catch {
      // ignore rollback failure; original error wins
    }
    throw err;
  }
  return counts;
}

function fixtureSha256(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function generateMigrationSourceSqlite(
  outputPath: string,
  options: { overwrite?: boolean } = {},
): MigrationSourceReport {
  const target = assertSafeMigrationSourcePath(outputPath, {
    requireTempRoot: false,
    allowExisting: options.overwrite === true,
  });
  if (options.overwrite === true && fs.existsSync(target)) fs.rmSync(target, { force: true });

  const ddl = loadLegacySqliteDdl();
  const rows = buildFixtureRows();
  const sqlite = new DatabaseSync(target);
  try {
    sqlite.exec('PRAGMA foreign_keys = ON;');
    sqlite.exec('PRAGMA busy_timeout = 5000;');
    sqlite.exec(ddl.join(';\n') + ';');
    const rowsByTable = insertRows(sqlite, rows);

    const tableRows = sqlite
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid`,
      )
      .all() as unknown as Array<{ name?: unknown }>;
    const tables = tableRows.map((row) => String(row.name ?? '')).filter(Boolean);
    const missing = LEGACY_TABLE_ORDER.filter((table) => !tables.includes(table));
    const extra = tables.filter((table) => !LEGACY_TABLE_ORDER.includes(table as (typeof LEGACY_TABLE_ORDER)[number]));
    if (missing.length > 0 || extra.length > 0) {
      throw new Error(
        `SYNTHETIC_FIXTURE_TABLE_SET_MISMATCH missing=${missing.join(',')} extra=${extra.join(',')}`,
      );
    }
    for (const table of tables) {
      if (!rowsByTable[table] || rowsByTable[table] <= 0) {
        throw new Error(`SYNTHETIC_FIXTURE_EMPTY_TABLE: ${table}`);
      }
    }
    const integrity = sqlite.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown } | undefined;
    if (String(integrity?.integrity_check ?? '') !== 'ok') {
      throw new Error(`SYNTHETIC_FIXTURE_INTEGRITY_FAILED: ${String(integrity?.integrity_check ?? 'unknown')}`);
    }

    const count = (sql: string, params: string[] = []): number => {
      const row = sqlite.prepare(sql).get(...params) as { c?: unknown } | undefined;
      return Number(row?.c ?? 0);
    };
    const bigintRow = sqlite.prepare('SELECT MAX(started_at_ms) AS ms FROM attempts').get() as { ms?: unknown } | undefined;
    const bigintMsSample =
      bigintRow?.ms !== undefined && bigintRow?.ms !== null ? Number(bigintRow.ms) : null;
    const reportBase = {
      outputPath: target,
      tables,
      rowsByTable: Object.fromEntries(tables.map((table) => [table, rowsByTable[table] ?? 0])) as Record<string, number>,
      totalRows: Object.values(rowsByTable).reduce((sum, n) => sum + n, 0),
      representativeChecks: {
        users: count('SELECT COUNT(*) AS c FROM users'),
        reviewedItems: count("SELECT COUNT(*) AS c FROM items WHERE transcription_state = 'reviewed'"),
        humanVerifiedSegments: count(
          "SELECT COUNT(*) AS c FROM listening_segments WHERE timing_source = 'human_verified'",
        ),
        inkStrokesWithJsonPoints: count('SELECT COUNT(*) AS c FROM ink_strokes WHERE json_valid(points_json)'),
        vocabReviewStates: count('SELECT COUNT(*) AS c FROM vocab_review_states'),
        bigintMsSample,
      },
    };
    sqlite.exec('PRAGMA optimize;');
    sqlite.close();
    return {
      ...reportBase,
      sha256: fixtureSha256(target),
      bytes: fs.statSync(target).size,
    };
  } catch (err) {
    try {
      sqlite.close();
    } catch {
      // ignore close error
    }
    fs.rmSync(target, { force: true });
    throw err;
  }
}

function parseCliArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args.set(key, next);
      i++;
    } else {
      args.set(key, 'true');
    }
  }
  return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    const out = args.get('out');
    if (!out) {
      throw new Error(
        'Usage: tsx tests/fixtures/migration-source.ts --out <new-file-inside-temp-dir.sqlite>',
      );
    }
    const target = assertSafeMigrationSourcePath(out, {
      requireTempRoot: true,
      allowExisting: args.has('overwrite') && args.get('overwrite') === 'true' ? true : false,
    });
    const report = generateMigrationSourceSqlite(target, { overwrite: args.get('overwrite') === 'true' });
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
