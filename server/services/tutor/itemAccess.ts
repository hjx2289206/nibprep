import type { DbClient } from '../../db/database.js';
import { getQuestionTypeSpec } from '../../../shared/questionTypes.js';
import type { QuestionType } from '../../../shared/questionTypes.js';
import { hasInProgressExam } from './examLock.js';

interface StateUnlock {
  hint_level?: number | string | null;
  revealed_at?: string | null;
  checked_at?: string | null;
}

interface ItemMetaRow {
  item_id: string;
  paper_id: string;
  type: string;
  canonical_item_id: string | null;
  section_material_id: string;
  segment_id: string | null;
  payload_json: string | null;
  printed_no: number | null;
  paper_version: string | null;
  is_fixture: number | boolean | null;
  material_type: string | null;
  canonical_material_id: string | null;
  canonical_segment_id: string | null;
}

/**
 * The single authoritative eight-dimensional permission model.
 *
 * Permission dimensions deliberately separate page operations, audio locating,
 * subtitles/transcripts, hints, evidence and answers so that an unchecked item
 * can still be listened to, located and guided without revealing its answer,
 * evidence, transcript or explanation.
 */
export interface ItemPermissions {
  /** 1. Read the page / passage context. */
  context: boolean;
  /** 2. Read the stem and printed options. */
  stem: boolean;
  /** 3. Operate the page (focus, scroll, non-answer annotations). */
  pageOps: boolean;
  /** 4. Play and locate the real audio (cue ranges without transcript text). */
  audio: boolean;
  /** 5. Read subtitles / transcript / listening spoken question text. */
  subtitles: boolean;
  /** 6. Receive Socratic, non-spoiler hints. */
  hints: boolean;
  /** 7. Read answer evidence (evidence sentence/cue ids, excerpts, locations). */
  evidence: boolean;
  /** 8. Read the correct answer, option analysis and reviewed explanation. */
  answer: boolean;
}

const NO_PERMISSIONS: ItemPermissions = Object.freeze({
  context: false,
  stem: false,
  pageOps: false,
  audio: false,
  subtitles: false,
  hints: false,
  evidence: false,
  answer: false,
});

const ALL_PRACTICE_PERMISSIONS: ItemPermissions = Object.freeze({
  context: true,
  stem: true,
  pageOps: true,
  audio: true,
  subtitles: true,
  hints: true,
  evidence: true,
  answer: true,
});

export type ItemAccessReason =
  | 'item_not_found_or_fixture'
  | 'exam_in_progress'
  | 'active_attempt_not_unlocked'
  | 'not_yet_unlocked'
  | 'unlocked_in_practice'
  | 'unlocked_in_submitted_exam';

export interface ItemPermissionResult {
  itemId: string;
  permissions: ItemPermissions;
  unlocked: boolean;
  reason: ItemAccessReason;
  examAttemptId: string | null;
}

export interface ResolveItemAccessOptions {
  /**
   * Active client attempt context. A submitted exam attempt explicitly unlocks
   * review for its own paper (and only that paper); an in-progress exam still
   * triggers the global exam lock.
   */
  attemptId?: string | null;
}

export interface PracticeScopeInput {
  materialId?: string;
  materialIds?: string[];
  segmentId?: string;
  segmentIds?: string[];
  itemId?: string;
  itemIds?: string[];
}

export type PracticeScopeResolution =
  | { ok: true; itemIds: string[] }
  | { ok: false; error: string; message: string; missingIds?: string[] };

function stateIsUnlocked(state: StateUnlock | null | undefined, itemType: string | null): boolean {
  if (!state) return false;
  if (state.revealed_at || state.checked_at) return true;
  let maxHint = 4;
  if (itemType) {
    try {
      maxHint = getQuestionTypeSpec(itemType as QuestionType).maxHintLevel;
    } catch {
      maxHint = 4;
    }
  }
  return Number(state.hint_level ?? 0) >= maxHint;
}

function isListeningType(type: string, segmentId: string | null): boolean {
  if (segmentId) return true;
  try {
    return getQuestionTypeSpec(type as QuestionType).isListening;
  } catch {
    return false;
  }
}

function uniqueStrings(values: Array<string | undefined | null>): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === 'string' && value.trim().length > 0).map((value) => value.trim()))];
}

async function loadItemMeta(db: DbClient, itemId: string): Promise<ItemMetaRow | undefined> {
  return db.queryOne<ItemMetaRow>(
    `SELECT i.item_id, i.paper_id, i.type, i.canonical_item_id, i.section_material_id,
            i.segment_id, i.payload_json, i.printed_no,
            p.current_paper_version AS paper_version, p.is_fixture,
            m.type AS material_type, m.canonical_material_id,
            ls.canonical_segment_id
       FROM items i
       LEFT JOIN papers p ON p.paper_id = i.paper_id
       LEFT JOIN materials m ON m.material_id = i.section_material_id
       LEFT JOIN listening_segments ls ON ls.segment_id = i.segment_id
      WHERE i.item_id = $1`,
    [itemId],
  );
}

function itemIsValid(item: ItemMetaRow | undefined): item is ItemMetaRow {
  if (!item) return false;
  if (!item.paper_version) return false;
  if (item.paper_id.startsWith('FIXTURE-')) return false;
  if (item.item_id.startsWith('FIXTURE-')) return false;
  return true;
}

function itemMatchSql(alias: string): string {
  return `(
    ${alias}.item_id = $2
    OR ${alias}.canonical_item_id = $2
    OR ($3::text IS NOT NULL AND (${alias}.item_id = $3 OR ${alias}.canonical_item_id = $3))
  )`;
}

interface ActivePracticeAttempt {
  attempt_id: string;
  paper_id: string;
  paper_version: string;
  started_at_ms: number | string | null;
  has_scope: boolean;
}

async function attemptCoversItem(
  db: DbClient,
  attempt: ActivePracticeAttempt,
  item: ItemMetaRow,
  canonicalId: string,
): Promise<boolean> {
  const attemptId = attempt.attempt_id;
  if (!attempt.has_scope) {
    // Pre-scope clients created empty attempts on page entry. These can
    // represent a restart, but are not evidence of work on a specific item.
    if (attempt.paper_id === item.paper_id) return true;
    return Boolean(await db.queryOne(
      `SELECT 1 FROM items si WHERE si.paper_id = $1 AND ${itemMatchSql('si')} LIMIT 1`,
      [attempt.paper_id, item.item_id, canonicalId],
    ));
  }

  const direct = await db.queryOne<{ item_id: string }>(
    `SELECT si.item_id
       FROM attempt_item_states st
       JOIN items si ON si.item_id = st.item_id
      WHERE st.attempt_id = $1
        AND ${itemMatchSql('si')}
      LIMIT 1`,
    [attemptId, item.item_id, canonicalId],
  );
  if (direct) return true;

  if (item.segment_id) {
    const segmentViaAttempt = await db.queryOne<{ segment_id: string }>(
      `SELECT sa.segment_id
         FROM segment_attempts sa
         LEFT JOIN listening_segments ls ON ls.segment_id = sa.segment_id
        WHERE sa.attempt_id = $1
          AND (
            sa.segment_id = $2
            OR ($3::text IS NOT NULL AND (sa.segment_id = $3 OR ls.canonical_segment_id = $3))
            OR (ls.canonical_segment_id IS NOT NULL AND ls.canonical_segment_id = $2)
          )
        LIMIT 1`,
      [attemptId, item.segment_id, item.canonical_segment_id],
    );
    if (segmentViaAttempt) return true;

    const segmentViaState = await db.queryOne<{ item_id: string }>(
      `SELECT si.item_id
         FROM attempt_item_states st
         JOIN items si ON si.item_id = st.item_id
         LEFT JOIN listening_segments ls ON ls.segment_id = si.segment_id
        WHERE st.attempt_id = $1
          AND si.segment_id IS NOT NULL
          AND (
            si.segment_id = $2
            OR ($3::text IS NOT NULL AND (si.segment_id = $3 OR ls.canonical_segment_id = $3))
            OR (ls.canonical_segment_id IS NOT NULL AND ls.canonical_segment_id = $2)
          )
        LIMIT 1`,
      [attemptId, item.segment_id, item.canonical_segment_id],
    );
    if (segmentViaState) return true;
  } else {
    const materialViaState = await db.queryOne<{ item_id: string }>(
      `SELECT si.item_id
         FROM attempt_item_states st
         JOIN items si ON si.item_id = st.item_id
         JOIN materials sm ON sm.material_id = si.section_material_id
        WHERE st.attempt_id = $1
          AND (
            sm.material_id = $2
            OR ($3::text IS NOT NULL AND (sm.material_id = $3 OR sm.canonical_material_id = $3))
            OR (sm.canonical_material_id IS NOT NULL AND sm.canonical_material_id = $2)
          )
        LIMIT 1`,
      [attemptId, item.section_material_id, item.canonical_material_id],
    );
    if (materialViaState) return true;
  }

  return false;
}

async function attemptUnlocksItem(
  db: DbClient,
  attemptId: string,
  item: ItemMetaRow,
  canonicalId: string,
  listening: boolean,
  restartMs: number | null,
): Promise<boolean> {
  // An unscoped restart supersedes older answers, never a later server check.
  // A hint level alone has no timestamp and cannot disprove a restart.
  const afterRestart = (time: string | null | undefined) =>
    restartMs === null || (time != null && new Date(time).getTime() > restartMs);
  const stateRows = await db.query<StateUnlock & { item_type: string | null }>(
    `SELECT st.hint_level, st.revealed_at, st.checked_at, si.type AS item_type
       FROM attempt_item_states st
       JOIN items si ON si.item_id = st.item_id
      WHERE st.attempt_id = $1
        AND ${itemMatchSql('si')}`,
    [attemptId, item.item_id, canonicalId],
  );
  if (stateRows.some((row) =>
    stateIsUnlocked(row, row.item_type ?? item.type) &&
    (afterRestart(row.checked_at) || afterRestart(row.revealed_at))
  )) return true;

  if (listening && item.segment_id) {
    const seg = await db.queryOne<{ checked_at: string | null }>(
      `SELECT sa.checked_at
         FROM segment_attempts sa
         LEFT JOIN listening_segments ls ON ls.segment_id = sa.segment_id
        WHERE sa.attempt_id = $1
          AND sa.checked_at IS NOT NULL
          AND (
            sa.segment_id = $2
            OR ($3::text IS NOT NULL AND (sa.segment_id = $3 OR ls.canonical_segment_id = $3))
            OR (ls.canonical_segment_id IS NOT NULL AND ls.canonical_segment_id = $2)
          )
        ORDER BY sa.checked_at DESC LIMIT 1`,
      [attemptId, item.segment_id, item.canonical_segment_id],
    );
    if (seg?.checked_at && afterRestart(seg.checked_at)) return true;
  }
  return false;
}

async function activePracticeAttempts(db: DbClient, userId: string): Promise<ActivePracticeAttempt[]> {
  return db.query<ActivePracticeAttempt>(
    `SELECT a.attempt_id, a.paper_id, a.paper_version, a.started_at_ms,
            (EXISTS (SELECT 1 FROM attempt_item_states st WHERE st.attempt_id = a.attempt_id)
             OR EXISTS (SELECT 1 FROM segment_attempts sa WHERE sa.attempt_id = a.attempt_id)) AS has_scope
       FROM attempts a
       JOIN papers p ON p.paper_id = a.paper_id AND p.current_paper_version = a.paper_version
      WHERE a.user_id = $1
        AND a.mode = 'practice'
        AND a.status = 'in_progress'
      ORDER BY a.started_at_ms DESC, a.created_at DESC, a.attempt_id DESC`,
    [userId],
  );
}

async function loadSubmittedExamForPaper(
  db: DbClient,
  userId: string,
  item: ItemMetaRow,
  explicitAttemptId?: string | null,
): Promise<{ attempt_id: string; submitted_at: string | null; started_at_ms: number | string | null } | null> {
  if (explicitAttemptId) {
    const explicit = await db.queryOne<{
      attempt_id: string;
      mode: string;
      status: string;
      paper_id: string;
      paper_version: string;
      submitted_at: string | null;
      started_at_ms: number | string | null;
    }>(
      `SELECT attempt_id, mode, status, paper_id, paper_version, submitted_at, started_at_ms
         FROM attempts
        WHERE attempt_id = $1 AND user_id = $2`,
      [explicitAttemptId, userId],
    );
    if (
      explicit &&
      explicit.mode === 'exam' &&
      explicit.status === 'submitted' &&
      explicit.paper_id === item.paper_id &&
      String(explicit.paper_version) === String(item.paper_version)
    ) {
      return explicit;
    }
    // An explicit non-exam or mismatched attempt must not borrow another exam's unlock.
    if (explicit && explicit.mode === 'exam') return null;
  }
  return (await db.queryOne<{ attempt_id: string; submitted_at: string | null; started_at_ms: number | string | null }>(
    `SELECT attempt_id, submitted_at, started_at_ms
       FROM attempts
      WHERE user_id = $1
        AND mode = 'exam'
        AND status = 'submitted'
        AND paper_id = $2
        AND paper_version = $3
      ORDER BY COALESCE(NULLIF(submitted_at, '')::timestamptz, NULLIF(created_at, '')::timestamptz) DESC NULLS LAST, attempt_id DESC
      LIMIT 1`,
    [userId, item.paper_id, item.paper_version],
  )) ?? null;
}

async function subtitlesAllowedInNewestCoveringAttempt(
  db: DbClient,
  attempt: ActivePracticeAttempt,
  item: ItemMetaRow,
): Promise<boolean> {
  if (!item.segment_id) return false;
  const row = await db.queryOne<{ subtitles_enabled: number | boolean }>(
    `SELECT sa.subtitles_enabled
       FROM segment_attempts sa
       LEFT JOIN listening_segments ls ON ls.segment_id = sa.segment_id
      WHERE sa.attempt_id = $1
        AND (
          sa.segment_id = $2
          OR ($3::text IS NOT NULL AND (sa.segment_id = $3 OR ls.canonical_segment_id = $3))
          OR (ls.canonical_segment_id IS NOT NULL AND ls.canonical_segment_id = $2)
        )
      LIMIT 1`,
    [attempt.attempt_id, item.segment_id, item.canonical_segment_id],
  );
  return Number(row?.subtitles_enabled ?? 0) === 1;
}

async function historicalPracticeUnlocked(
  db: DbClient,
  userId: string,
  item: ItemMetaRow,
  canonicalId: string,
): Promise<boolean> {
  const rows = await db.query<StateUnlock & { item_type: string | null }>(
    `SELECT st.hint_level, st.revealed_at, st.checked_at, si.type AS item_type
       FROM attempt_item_states st
       JOIN attempts a ON a.attempt_id = st.attempt_id
       JOIN papers p ON p.paper_id = a.paper_id AND p.current_paper_version = a.paper_version
       JOIN items si ON si.item_id = st.item_id
      WHERE a.user_id = $1
        AND a.status <> 'aborted'
        AND a.mode = 'practice'
        AND ${itemMatchSql('si')}`,
    [userId, item.item_id, canonicalId],
  );
  return rows.some((row) => stateIsUnlocked(row, row.item_type ?? item.type));
}

async function listeningSubtitlesFromHistory(
  db: DbClient,
  userId: string,
  item: ItemMetaRow,
): Promise<boolean> {
  if (!item.segment_id) return false;
  const row = await db.queryOne<{ subtitles_enabled: number | boolean }>(
    `SELECT sa.subtitles_enabled
       FROM segment_attempts sa
       JOIN attempts a ON a.attempt_id = sa.attempt_id
       JOIN papers p ON p.paper_id = a.paper_id AND p.current_paper_version = a.paper_version
       LEFT JOIN listening_segments ls ON ls.segment_id = sa.segment_id
      WHERE a.user_id = $1
        AND a.mode = 'practice'
        AND a.status <> 'aborted'
        AND (
          sa.segment_id = $2
          OR ($3::text IS NOT NULL AND (sa.segment_id = $3 OR ls.canonical_segment_id = $3))
          OR (ls.canonical_segment_id IS NOT NULL AND ls.canonical_segment_id = $2)
        )
      ORDER BY (sa.subtitles_enabled = 1) DESC, a.started_at_ms DESC
      LIMIT 1`,
    [userId, item.segment_id, item.canonical_segment_id],
  );
  return Number(row?.subtitles_enabled ?? 0) === 1;
}

function basePermissions(item: ItemMetaRow): ItemPermissions {
  const listening = isListeningType(item.type, item.segment_id);
  return {
    ...NO_PERMISSIONS,
    context: true,
    stem: true,
    pageOps: true,
    audio: listening,
    subtitles: listening ? false : true,
    hints: true,
  };
}

function unlockedPermissions(item: ItemMetaRow): ItemPermissions {
  return {
    ...ALL_PRACTICE_PERMISSIONS,
    audio: isListeningType(item.type, item.segment_id),
    subtitles: true,
    evidence: true,
    answer: true,
  };
}

function toResult(
  item: ItemMetaRow | undefined,
  permissions: ItemPermissions,
  reason: ItemAccessReason,
  examAttemptId: string | null = null,
): ItemPermissionResult {
  return {
    itemId: item?.item_id ?? '',
    permissions,
    unlocked: permissions.answer,
    reason,
    examAttemptId,
  };
}

/**
 * Authoritative item permission resolver: eight independent capabilities
 * derived from actual active-practice coverage, checked/revealed states,
 * listening subtitle toggles, submitted exam records and the global exam lock.
 */
export async function evaluateItemPermissions(
  db: DbClient,
  userId: string,
  itemId: string,
  options: ResolveItemAccessOptions = {},
): Promise<ItemPermissionResult> {
  const item = await loadItemMeta(db, itemId);
  if (!itemIsValid(item)) {
    return toResult(item, NO_PERMISSIONS, 'item_not_found_or_fixture');
  }
  const listening = isListeningType(item.type, item.segment_id);

  // Matrix row 9: any in-progress exam locks every device and every item,
  // regardless of which attempt/paper the request mentions.
  if (await hasInProgressExam(db, userId)) {
    return toResult(item, NO_PERMISSIONS, 'exam_in_progress');
  }

  const canonicalId = item.canonical_item_id || item.item_id;
  const explicitAttemptId = typeof options.attemptId === 'string' && options.attemptId.trim()
    ? options.attemptId.trim()
    : null;

  // Explicit submitted exam context (score/review page) unlocks review for
  // that exact exam paper and version only.
  const submittedExam = await loadSubmittedExamForPaper(db, userId, item, explicitAttemptId);
  const explicitSubmittedExam = Boolean(
    explicitAttemptId &&
      submittedExam &&
      submittedExam.attempt_id === explicitAttemptId,
  );
  if (explicitSubmittedExam) {
    return toResult(item, unlockedPermissions(item), 'unlocked_in_submitted_exam', submittedExam!.attempt_id);
  }

  const activeAttempts = await activePracticeAttempts(db, userId);
  let newestCovering: ActivePracticeAttempt | undefined;
  const restartMs: number | null = null;
  let practiceUnlocked = false;
  for (const attempt of activeAttempts) {
    if (!(await attemptCoversItem(db, attempt, item, canonicalId))) continue;
    if (!attempt.has_scope) {
      // Legacy page-entry attempts were created without an explicit practice
      // scope and often have no rows. They are navigation artifacts, not a
      // restart signal; ignoring them prevents older empty attempts from
      // re-locking already checked material. Scoped restarts have state rows.
      continue;
    }
    newestCovering = attempt;
    practiceUnlocked = await attemptUnlocksItem(db, attempt.attempt_id, item, canonicalId, listening, restartMs);
    break;
  }

  let answerAllowed = false;
  let reason: ItemAccessReason = 'not_yet_unlocked';
  let examAttemptId: string | null = null;

  if (newestCovering) {
    if (practiceUnlocked) {
      answerAllowed = true;
      reason = 'unlocked_in_practice';
    } else {
      // Active practice coverage always wins over a passive exam record:
      // only an explicit submitted-exam context (handled above) unlocks review.
      answerAllowed = false;
      reason = 'active_attempt_not_unlocked';
    }
  } else if (submittedExam) {
    answerAllowed = true;
    reason = 'unlocked_in_submitted_exam';
    examAttemptId = submittedExam.attempt_id;
  } else if (await historicalPracticeUnlocked(db, userId, item, canonicalId)) {
    answerAllowed = true;
    reason = 'unlocked_in_practice';
  }

  const permissions = basePermissions(item);
  if (answerAllowed) {
    const unlocked = unlockedPermissions(item);
    return {
      itemId: item.item_id,
      permissions: unlocked,
      unlocked: true,
      reason,
      examAttemptId,
    };
  }

  if (listening) {
    // Subtitles follow the newest covering active practice attempt if present;
    // otherwise fall back to an existing checked-enabled practice record only
    // when no active practice covers the item.
    if (newestCovering) {
      permissions.subtitles = await subtitlesAllowedInNewestCoveringAttempt(db, newestCovering, item);
    } else {
      permissions.subtitles = await listeningSubtitlesFromHistory(db, userId, item);
    }
  } else {
    permissions.subtitles = true;
  }

  return {
    itemId: item.item_id,
    permissions,
    unlocked: false,
    reason,
    examAttemptId,
  };
}

/**
 * Backwards-compatible access summary used by history redaction, runner and
 * workspaces. Unlock semantics stay `{ unlocked, reason }`; callers that need
 * the separated capabilities should call `evaluateItemPermissions`.
 */
export async function resolveItemAccess(
  db: DbClient,
  userId: string,
  itemId: string,
  options: ResolveItemAccessOptions = {},
): Promise<{ unlocked: boolean; reason: ItemAccessReason }> {
  const result = await evaluateItemPermissions(db, userId, itemId, options);
  return { unlocked: result.unlocked, reason: result.reason };
}

function collectScopeIds(scope: PracticeScopeInput): {
  materialIds: string[];
  segmentIds: string[];
  itemIds: string[];
} {
  return {
    materialIds: uniqueStrings([scope.materialId, ...(scope.materialIds ?? [])]),
    segmentIds: uniqueStrings([scope.segmentId, ...(scope.segmentIds ?? [])]),
    itemIds: uniqueStrings([scope.itemId, ...(scope.itemIds ?? [])]),
  };
}

/**
 * Validates an optional practice scope against authoritative paper tables and
 * returns the exact item ids covered by that scope. Scope ids must belong to
 * the paper; cross-paper ids are rejected instead of silently leaking access.
 */
export async function resolvePracticeScopeItems(
  db: DbClient,
  paperId: string,
  scope: PracticeScopeInput | null | undefined,
): Promise<PracticeScopeResolution> {
  if (!scope) return { ok: false, error: 'EMPTY_PRACTICE_SCOPE', message: '练习范围不能为空。' };
  const { materialIds, segmentIds, itemIds } = collectScopeIds(scope);
  if (materialIds.length === 0 && segmentIds.length === 0 && itemIds.length === 0) {
    return { ok: false, error: 'EMPTY_PRACTICE_SCOPE', message: '练习范围未指定材料、听力段或题目。' };
  }

  if (materialIds.length > 0) {
    const rows = await db.query<{ material_id: string }>(
      `SELECT material_id FROM materials WHERE paper_id = $1 AND material_id = ANY($2::text[])`,
      [paperId, materialIds],
    );
    const found = new Set(rows.map((row) => row.material_id));
    const missing = materialIds.filter((id) => !found.has(id));
    if (missing.length > 0) {
      return { ok: false, error: 'SCOPE_NOT_IN_PAPER', message: `材料不属于当前试卷：${missing.join('、')}`, missingIds: missing };
    }
  }
  if (segmentIds.length > 0) {
    const rows = await db.query<{ segment_id: string }>(
      `SELECT segment_id FROM listening_segments WHERE paper_id = $1 AND segment_id = ANY($2::text[])`,
      [paperId, segmentIds],
    );
    const found = new Set(rows.map((row) => row.segment_id));
    const missing = segmentIds.filter((id) => !found.has(id));
    if (missing.length > 0) {
      return { ok: false, error: 'SCOPE_NOT_IN_PAPER', message: `听力段不属于当前试卷：${missing.join('、')}`, missingIds: missing };
    }
  }
  if (itemIds.length > 0) {
    const rows = await db.query<{ item_id: string }>(
      `SELECT item_id FROM items WHERE paper_id = $1 AND item_id = ANY($2::text[])`,
      [paperId, itemIds],
    );
    const found = new Set(rows.map((row) => row.item_id));
    const missing = itemIds.filter((id) => !found.has(id));
    if (missing.length > 0) {
      return { ok: false, error: 'SCOPE_NOT_IN_PAPER', message: `题目不属于当前试卷：${missing.join('、')}`, missingIds: missing };
    }
  }

  const resolved = new Set<string>();
  if (materialIds.length > 0) {
    const rows = await db.query<{ item_id: string }>(
      `SELECT item_id FROM items WHERE paper_id = $1 AND section_material_id = ANY($2::text[])`,
      [paperId, materialIds],
    );
    for (const row of rows) resolved.add(row.item_id);
  }
  if (segmentIds.length > 0) {
    const rows = await db.query<{ item_id: string }>(
      `SELECT item_id FROM items WHERE paper_id = $1 AND segment_id = ANY($2::text[])`,
      [paperId, segmentIds],
    );
    for (const row of rows) resolved.add(row.item_id);
  }
  for (const id of itemIds) resolved.add(id);

  if (resolved.size === 0) {
    return { ok: false, error: 'EMPTY_PRACTICE_SCOPE', message: '练习范围未匹配到任何题目。' };
  }
  return { ok: true, itemIds: [...resolved] };
}

/**
 * Initializes unchecked attempt_item_states rows for the practiced scope so
 * re-practice locks covered items even before the learner has touched them.
 * Rows use column defaults (draft null, hint 0, version 1); they are NOT
 * answered/checked and emit no learning evidence.
 */
export async function initializePracticeScopeStates(
  db: DbClient,
  attemptId: string,
  itemIds: string[],
  now: string,
): Promise<void> {
  const unique = uniqueStrings(itemIds);
  if (unique.length === 0) return;
  await db.execute(
    `INSERT INTO attempt_item_states (attempt_id, item_id, updated_at)
     SELECT $1, x.item_id, $3
       FROM unnest($2::text[]) AS x(item_id)
     ON CONFLICT (attempt_id, item_id) DO NOTHING`,
    [attemptId, unique, now],
  );
}

export interface AttemptItemUserState {
  attemptId: string;
  itemId: string;
  answered: boolean;
  draftAnswer: string | null;
  draftText: string | null;
  checked: boolean;
  checkedAt: string | null;
  revealed: boolean;
  isCorrect: boolean | null;
  hintLevel: number;
  confidence: string | null;
  correctedAnswer: string | null;
  segmentChecked: boolean;
  state: 'unanswered' | 'answered_unchecked' | 'revealed' | 'checked_correct' | 'checked_wrong';
}

/**
 * Deterministic snapshot of what the learner has actually done on one item.
 * Unlike permissions this never exposes an official answer; it only mirrors
 * the learner's own draft/check/correction, so the model cannot guess "unanswered".
 */
export async function loadAttemptItemUserState(
  db: DbClient,
  userId: string,
  attemptId: string | null | undefined,
  itemId: string,
): Promise<AttemptItemUserState | null> {
  if (!attemptId) return null;
  const row = await db.queryOne<{
    attempt_id: string;
    item_id: string | null;
    draft_answer: string | null;
    draft_text: string | null;
    checked_at: string | null;
    revealed_at: string | null;
    is_correct: number | boolean | null;
    hint_level: number | string | null;
    confidence: string | null;
    segment_checked_at: string | null;
  }>(
    `SELECT a.attempt_id, st.item_id, st.draft_answer, st.draft_text,
            st.checked_at, st.revealed_at, st.is_correct, st.hint_level, st.confidence,
            sa.checked_at AS segment_checked_at
       FROM attempts a
       LEFT JOIN attempt_item_states st
         ON st.attempt_id = a.attempt_id AND st.item_id = $3::text
       LEFT JOIN items i ON i.item_id = $3::text AND i.paper_id = a.paper_id
       LEFT JOIN segment_attempts sa
         ON sa.attempt_id = a.attempt_id AND sa.segment_id = COALESCE(i.segment_id, '')
      WHERE a.attempt_id = $1::text AND a.user_id = $2::text`,
    [attemptId, userId, itemId],
  );
  if (!row) return null;
  const corrected = await db.queryOne<{ answer_value: string | null }>(
    `SELECT answer_value FROM answer_revisions
      WHERE attempt_id = $1::text AND item_id = $2::text
        AND phase = 'post_reveal' AND revision_no > 1
        AND answer_value IS NOT NULL
      ORDER BY revision_no DESC LIMIT 1`,
    [attemptId, itemId],
  );
  const draftAnswer = row.draft_answer ?? null;
  const draftText = row.draft_text ?? null;
  const answered = Boolean((draftAnswer && draftAnswer.trim()) || (draftText && draftText.trim()));
  const segmentChecked = Boolean(row.segment_checked_at);
  const checked = Boolean(row.checked_at || segmentChecked);
  const revealed = Boolean(row.revealed_at);
  const isCorrect = checked && row.is_correct !== null && row.is_correct !== undefined
    ? row.is_correct === true || Number(row.is_correct) === 1
    : null;
  const state = checked
    ? isCorrect === null ? 'revealed' : isCorrect ? 'checked_correct' : 'checked_wrong'
    : revealed ? 'revealed' : answered ? 'answered_unchecked' : 'unanswered';
  return {
    attemptId: row.attempt_id,
    itemId,
    answered,
    draftAnswer,
    draftText,
    checked,
    checkedAt: row.checked_at ?? row.segment_checked_at ?? null,
    revealed,
    isCorrect,
    hintLevel: Number(row.hint_level ?? 0),
    confidence: row.confidence ?? null,
    correctedAnswer: corrected?.answer_value ?? null,
    segmentChecked,
    state,
  };
}

/** Resolve the learner's latest attempt containing an item when the page sent no attemptId. */
export async function latestAttemptIdForItem(
  db: DbClient,
  userId: string,
  itemId: string,
): Promise<string | null> {
  const row = await db.queryOne<{ attempt_id: string }>(
    `SELECT a.attempt_id
       FROM attempts a
       JOIN attempt_item_states st ON st.attempt_id = a.attempt_id AND st.item_id = $2::text
      WHERE a.user_id = $1::text
      ORDER BY COALESCE(NULLIF(st.updated_at, '')::timestamptz, NULLIF(a.created_at, '')::timestamptz) DESC NULLS LAST,
               a.started_at_ms DESC, a.attempt_id DESC
      LIMIT 1`,
    [userId, itemId],
  );
  return row?.attempt_id ?? null;
}
