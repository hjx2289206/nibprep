import { currentUserId } from '../auth/identity.js';
import { examSections, objectiveReview, visibleExamItems } from './examPaper.js';
import crypto from 'node:crypto';
import type { DbClient } from '../db/database.js';
import {
  evaluateExamClock,
  getCet4TimelineMs,
  getExamTotalDurationMsForClock,
  resolveListeningDurationMs,
  type ExamClockState,
  type ExamPhase,
} from '../../shared/examClock.js';
import { LEARNING_EVENT_TYPE } from '../../shared/learning/events.js';
import { recordLearningEvent } from './learning/state.js';
import { QUESTION_TYPE_REGISTRY, type ExamKind, type QuestionType } from '../../shared/questionTypes.js';
import { FIXTURE_EXAM_CET4_DEMO } from '../../shared/demo/day3Fixtures.js';
import type { ExamSection } from '../../shared/examPaper.js';
import type { PaperInkUnit, PaperStroke } from '../../shared/paperInk.js';
import {
  decodeInkData,
  encodeInkData,
  validInkAnchorBlockId,
  validInkCoordinates,
  validInkUnit,
  validInkWidth,
} from './inkData.js';
import { inspectPaper } from './workbenchService.js';
import { notifyExamStarted } from './tutor/examLock.js';

export interface ExamAnomalyRecord {
  type:
    | 'AUDIO_AUTOPLAY_BLOCKED_RECOVERED'
    | 'TAB_BACKGROUNDED'
    | 'AUDIO_INTERRUPTED'
    | 'MANUAL_RESYNC'
    | 'PAGE_RELOAD'
    | 'SAVE_DELAYED_AT_DEADLINE'
    | 'SAVE_SYNC_FAILED';
  detail: string;
  expectedOffsetMs?: number;
  at: string;
}

/** Real wall-clock grace window strictly for pre-deadline in-flight PATCH /card requests to drain before freeze. */
export const IN_FLIGHT_DEADLINE_GRACE_MS = 1800;

/** Only PATCH /api/exam/attempts/:id/card opts into this larger limit (ink payloads). */
export const EXAM_CARD_BODY_LIMIT_BYTES = 4 * 1024 * 1024;

export const EXAM_INK_LIMITS = {
  maxStrokes: 4000,
  maxPointsPerStroke: 2000,
  maxPageNo: 20,
  maxCoordinateX: 1200,
  maxCoordinateY: 1700,
} as const;

interface StageMeta {
  isFlowDemo?: boolean;
  actualListeningStopMs?: number | null;
  listeningDurationMs?: number | null;
  audioUrl?: string | null;
  examMode?: 'formal' | 'personal' | 'fixture';
}

interface ExamInkAnchor {
  anchorId: string;
  anchorType: 'writing_page' | 'reading_range';
}

interface ExamInkMap {
  [anchorId: string]: PaperStroke[];
}

function validPositiveMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isFlowDemoPaper(paperId: string): boolean {
  return paperId === FIXTURE_EXAM_CET4_DEMO.paperId || paperId.startsWith('FIXTURE-EXAM-');
}

async function readOfficialAudioMeta(db: DbClient, paperId: string): Promise<{
  stopWritingAtMs?: number;
  durationMs?: number;
  stopWritingVerified: boolean;
}> {
  const row = await db.queryOne(`SELECT full_audio_json FROM papers WHERE paper_id = $1`, [paperId]) as { full_audio_json: string | null } | undefined;
  if (!row?.full_audio_json) return { stopWritingVerified: false };
  try {
    const fa = JSON.parse(row.full_audio_json) as {
      stopWritingAtMs?: number | null;
      durationMs?: number | null;
      stopWritingVerified?: boolean;
    };
    const meta: { stopWritingAtMs?: number; durationMs?: number; stopWritingVerified: boolean } = {
      stopWritingVerified: fa.stopWritingVerified === true,
    };
    if (validPositiveMs(fa.stopWritingAtMs)) meta.stopWritingAtMs = fa.stopWritingAtMs;
    if (validPositiveMs(fa.durationMs)) meta.durationMs = fa.durationMs;
    return meta;
  } catch {
    return { stopWritingVerified: false };
  }
}

async function resolveAttemptListeningDuration(
  db: DbClient,
  paperId: string,
  exam: ExamKind,
  stageMeta: StageMeta,
): Promise<number | undefined> {
  if (exam !== 'CET4') return undefined;
  if (stageMeta.isFlowDemo || isFlowDemoPaper(paperId)) {
    if (validPositiveMs(stageMeta.listeningDurationMs)) return stageMeta.listeningDurationMs;
    if (validPositiveMs(stageMeta.actualListeningStopMs)) return stageMeta.actualListeningStopMs;
    return FIXTURE_EXAM_CET4_DEMO.actualListeningStopMs;
  }
  if (validPositiveMs(stageMeta.listeningDurationMs)) return stageMeta.listeningDurationMs;
  return (await readOfficialAudioMeta(db, paperId)).durationMs;
}

export function getExamTotalDurationMs(exam: ExamKind, listeningDurationMs?: number): number {
  return getExamTotalDurationMsForClock(exam, listeningDurationMs);
}

export function computeExamEndRealMs(
  exam: ExamKind,
  startedAtMs: number,
  timeScale: number,
  listeningDurationMs?: number,
): number {
  const safeScale = timeScale > 0 ? timeScale : 1;
  return startedAtMs + Math.ceil(getExamTotalDurationMs(exam, listeningDurationMs) / safeScale);
}

export function isTestClockEnabled(env?: NodeJS.ProcessEnv): boolean {
  const e = env ?? process.env;
  return e.NODE_ENV !== 'production' && e.ENABLE_TEST_CLOCK === 'true';
}

/**
 * Authoritatively resolves which answer card an item belongs to on the server (Day 4 #1).
 * Reuses canonical QUESTION_TYPE_REGISTRY and queries the real `items.type` DB column.
 */
export async function resolveAuthoritativeExamCard(
  db: DbClient,
  paperId: string,
  itemId: string,
): Promise<'card1' | 'card2' | null> {
  if (isFlowDemoPaper(paperId)) {
    const task = FIXTURE_EXAM_CET4_DEMO.tasks.find((t) => t.id === itemId);
    if (!task) return null;
    return task.type === 'W' || task.type === 'L' ? 'card1' : 'card2';
  }

  const row = await db.queryOne(`SELECT type FROM items WHERE paper_id = $1 AND item_id = $2`, [paperId, itemId]) as { type: string } | undefined;
  if (!row) return null;

  const spec = QUESTION_TYPE_REGISTRY[row.type as QuestionType];
  if (!spec) return null;
  if (spec.isListening || spec.engineArchetype === 'subjective_writing') {
    return 'card1';
  }
  return 'card2';
}

async function examItemMeta(
  db: DbClient,
  paperId: string,
  itemId: string,
): Promise<{ isEssay: boolean; isListening: boolean }> {
  if (isFlowDemoPaper(paperId)) {
    const task = FIXTURE_EXAM_CET4_DEMO.tasks.find((t) => t.id === itemId);
    return { isEssay: task?.type === 'W', isListening: task?.type === 'L' };
  }
  const item = await db.queryOne('SELECT type FROM items WHERE paper_id=$1 AND item_id=$2', [paperId, itemId]) as { type: string } | undefined;
  if (!item) return { isEssay: false, isListening: false };
  const spec = QUESTION_TYPE_REGISTRY[item.type as QuestionType];
  return { isEssay: item.type === 'cet_essay', isListening: Boolean(spec?.isListening) };
}

function examWriteDenial(
  error: string,
  phase: ExamPhase,
  message: string,
  extra?: Record<string, unknown>,
): { statusCode: number; body: Record<string, unknown> } {
  return {
    statusCode: 403,
    body: { error, phase, message, ...(extra ?? {}) },
  };
}

/**
 * Item-level phase permission (CET4 new exam flow; CET6/NETEM keep legacy card semantics).
 * Returns null when writable, otherwise the HTTP denial.
 */
async function checkExamCardWritePermission(
  db: DbClient,
  paperId: string,
  exam: ExamKind,
  itemId: string,
  authoritativeCard: 'card1' | 'card2',
  clock: ExamClockState,
): Promise<{ statusCode: number; body: Record<string, unknown> } | null> {
  if (exam === 'CET4') {
    const { isEssay, isListening } = await examItemMeta(db, paperId, itemId);
    switch (clock.phase) {
      case 'PRE_CHECK':
      case 'LISTENING_BUFFER':
      case 'COLLECT_CARD_1':
      case 'FINISHED':
        return examWriteDenial(
          'STOP_WRITING_LOCKED',
          clock.phase,
          `当前处于 ${clock.phase} 阶段，全场停笔锁卡，拒绝写入。`,
        );
      case 'WRITING':
        if (isListening) {
          return { statusCode: 403, body: { error: 'LISTENING_NOT_OPEN', phase: clock.phase } };
        }
        if (isEssay) return null;
        return examWriteDenial(
          'CARD_2_NOT_OPEN',
          clock.phase,
          '答题卡 2（阅读与翻译）尚未开放。',
        );
      case 'LISTENING':
        if (isListening) return null;
        if (isEssay) {
          return examWriteDenial(
            'STOP_WRITING_LOCKED',
            clock.phase,
            '写作停笔时间已到，听力阶段禁止修改作文（含手写墨水）。',
          );
        }
        return examWriteDenial(
          'CARD_2_NOT_OPEN',
          clock.phase,
          '答题卡 2（阅读与翻译）尚未开放。',
        );
      case 'READING_TRANSLATION':
        if (authoritativeCard === 'card1') {
          return examWriteDenial(
            'CARD_1_LOCKED',
            clock.phase,
            '答题卡 1（写作与听力）已回收锁定，禁止修改。',
          );
        }
        return null;
      case 'FREE_EXAM':
        return null;
      default:
        return examWriteDenial('STOP_WRITING_LOCKED', clock.phase, '当前阶段禁止写入。');
    }
  }

  // CET6 / NETEM legacy behavior (CET6 paused, reserved exams unchanged).
  const { isListening } = await examItemMeta(db, paperId, itemId);
  if (clock.phase === 'WRITING' && isListening) {
    return { statusCode: 403, body: { error: 'LISTENING_NOT_OPEN' } };
  }
  if (clock.phase === 'PRE_CHECK' || clock.phase === 'COLLECT_CARD_1') {
    return examWriteDenial(
      'STOP_WRITING_LOCKED',
      clock.phase,
      `当前处于 ${clock.phase} 阶段，全场停笔锁卡，拒绝写入。`,
    );
  }
  if (authoritativeCard === 'card1' && !clock.canEditCard1) {
    return examWriteDenial(
      'CARD_1_LOCKED',
      clock.phase,
      '答题卡 1（写作与听力）已回收锁定，禁止修改。',
    );
  }
  if (authoritativeCard === 'card2' && !clock.canEditCard2) {
    return examWriteDenial(
      'CARD_2_NOT_OPEN',
      clock.phase,
      '答题卡 2（阅读与翻译）尚未开放。',
    );
  }
  return null;
}

/** Validates ink payloads at the service boundary (routes also constrain bodyLimit). */
export function validateExamInk(
  ink: unknown,
): { ok: true; value: PaperStroke[] } | { ok: false; message: string } {
  if (!Array.isArray(ink)) return { ok: false, message: 'ink 必须为数组。' };
  if (ink.length > EXAM_INK_LIMITS.maxStrokes) {
    return { ok: false, message: `单题笔迹最多 ${EXAM_INK_LIMITS.maxStrokes} 笔。` };
  }
  const seenIds = new Set<string>();
  const value: PaperStroke[] = [];
  for (let i = 0; i < ink.length; i++) {
    const raw = ink[i] as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') return { ok: false, message: `第 ${i + 1} 笔格式错误。` };
    const strokeId = raw.strokeId;
    if (typeof strokeId !== 'string' || strokeId.length < 1 || strokeId.length > 128) {
      return { ok: false, message: `第 ${i + 1} 笔 strokeId 非法。` };
    }
    if (seenIds.has(strokeId)) return { ok: false, message: `笔迹 strokeId 重复：${strokeId}。` };
    seenIds.add(strokeId);
    const pageNo = raw.pageNo;
    if (
      typeof pageNo !== 'number' ||
      !Number.isInteger(pageNo) ||
      pageNo < 1 ||
      pageNo > EXAM_INK_LIMITS.maxPageNo
    ) {
      return { ok: false, message: `第 ${i + 1} 笔页码非法。` };
    }
    const tool = raw.tool;
    if (tool !== 'pen' && tool !== 'highlighter') {
      return { ok: false, message: `第 ${i + 1} 笔工具非法。` };
    }
    const color = raw.color;
    if (typeof color !== 'string' || color.length < 1 || color.length > 32) {
      return { ok: false, message: `第 ${i + 1} 笔颜色非法。` };
    }
    const width = raw.width;
    if (width !== undefined && !validInkWidth(width)) {
      return { ok: false, message: `第 ${i + 1} 笔宽度无效。` };
    }
    let unit: PaperInkUnit | undefined;
    const rawUnit = raw.unit;
    if (rawUnit !== undefined) {
      if (!validInkUnit(rawUnit)) return { ok: false, message: `第 ${i + 1} 笔坐标空间非法。` };
      unit = rawUnit;
    }
    let anchorBlockId: string | undefined;
    const rawAnchorBlockId = raw.anchorBlockId;
    if (rawAnchorBlockId !== undefined) {
      if (!validInkAnchorBlockId(rawAnchorBlockId)) {
        return { ok: false, message: `第 ${i + 1} 笔语义块锚点非法。` };
      }
      if (unit !== 'block_1000') {
        return { ok: false, message: `第 ${i + 1} 笔语义块锚点只能用于 block_1000。` };
      }
      anchorBlockId = rawAnchorBlockId;
    }
    if (unit === 'block_1000' && !anchorBlockId) {
      return { ok: false, message: `第 ${i + 1} 笔缺少语义块锚点。` };
    }
    const rawPoints = raw.points;
    if (!Array.isArray(rawPoints) || rawPoints.length < 1 || rawPoints.length > EXAM_INK_LIMITS.maxPointsPerStroke) {
      return { ok: false, message: `第 ${i + 1} 笔采样点数量非法。` };
    }
    for (const point of rawPoints) {
      if (!Array.isArray(point) || point.length !== 3) {
        return { ok: false, message: `第 ${i + 1} 笔采样点格式错误。` };
      }
      const [x, y, pressure] = point as unknown[];
      if (
        typeof x !== 'number' ||
        typeof y !== 'number' ||
        typeof pressure !== 'number' ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(pressure) ||
        !validInkCoordinates(unit, x, y) ||
        pressure < 0 ||
        pressure > 1
      ) {
        return { ok: false, message: `第 ${i + 1} 笔采样点坐标/压力越界。` };
      }
    }
    const stroke: PaperStroke = { strokeId, pageNo, tool, color, points: rawPoints as PaperStroke['points'] };
    if (width !== undefined) stroke.width = width;
    if (unit !== undefined) stroke.unit = unit;
    if (anchorBlockId !== undefined) stroke.anchorBlockId = anchorBlockId;
    value.push(stroke);
  }
  return { ok: true, value };
}

async function resolveExamInkAnchor(
  db: DbClient,
  paperId: string,
  itemId: string,
): Promise<ExamInkAnchor | null> {
  if (isFlowDemoPaper(paperId)) {
    const task = FIXTURE_EXAM_CET4_DEMO.tasks.find((t) => t.id === itemId);
    if (!task) return null;
    if (task.type === 'W' || task.type === 'T') {
      return { anchorId: itemId, anchorType: 'writing_page' };
    }
    return {
      anchorId: task.type === 'L' ? 'task-l1' : 'task-r1',
      anchorType: 'reading_range',
    };
  }
  const row = await db.queryOne(`SELECT type, section_material_id FROM items WHERE paper_id = $1 AND item_id = $2`, [paperId, itemId]) as { type: string; section_material_id: string | null } | undefined;
  if (!row) return null;
  const spec = QUESTION_TYPE_REGISTRY[row.type as QuestionType];
  const subjective = row.type === 'cet_essay' || row.type === 'zh_en' || spec?.isSubjective === true;
  if (subjective) {
    return { anchorId: itemId, anchorType: 'writing_page' };
  }
  let anchorId = itemId;
  if (row.section_material_id) {
    const first = await db.queryOne(`SELECT item_id FROM items
         WHERE paper_id = $1 AND section_material_id = $2
         ORDER BY paper_order ASC, item_id ASC LIMIT 1`, [paperId, row.section_material_id]) as { item_id: string } | undefined;
    if (first?.item_id) anchorId = first.item_id;
  }
  return { anchorId, anchorType: 'reading_range' };
}

function parseStoredAnchor(anchorId: string): { base: string; pageNo: number } | null {
  const match = /^(.*):page-(\d+)$/.exec(anchorId);
  if (!match) return null;
  const pageNo = Number(match[2]);
  if (!Number.isInteger(pageNo) || pageNo < 1) return null;
  return { base: match[1], pageNo };
}

function storedStrokeId(attemptId: string, anchor: ExamInkAnchor, clientStrokeId: string): string {
  return `${attemptId}:${anchor.anchorType}:${anchor.anchorId}:${clientStrokeId}`;
}

function clientStrokeId(
  attemptId: string,
  anchorType: string,
  baseAnchorId: string,
  storedId: string,
): string {
  const scoped = `${attemptId}:${anchorType}:${baseAnchorId}:`;
  if (storedId.startsWith(scoped)) return storedId.slice(scoped.length);
  const legacy = `${attemptId}:`;
  return storedId.startsWith(legacy) ? storedId.slice(legacy.length) : storedId;
}

async function loadExamInkByItem(db: DbClient, attemptId: string, visible?: Set<string>): Promise<ExamInkMap> {
  const rows = await db.query(`SELECT stroke_id, anchor_type, anchor_id, tool, color, points_json
       FROM ink_strokes
       WHERE attempt_id = $1 AND deleted = 0
       ORDER BY version ASC, created_at ASC, stroke_id ASC`, [attemptId]) as Array<{
    stroke_id: string;
    anchor_type: string;
    anchor_id: string;
    tool: string;
    color: string;
    points_json: string;
  }>;
  const result: ExamInkMap = {};
  for (const row of rows) {
    const parsed = parseStoredAnchor(String(row.anchor_id));
    if (!parsed || (visible && !visible.has(parsed.base))) continue;
    if (row.tool !== 'pen' && row.tool !== 'highlighter') continue;
    let data;
    try {
      data = decodeInkData(row.points_json);
    } catch {
      continue;
    }
    if (!Array.isArray(data.points)) continue;
    const stroke: PaperStroke = {
      strokeId: clientStrokeId(attemptId, String(row.anchor_type), parsed.base, String(row.stroke_id)),
      pageNo: parsed.pageNo,
      tool: row.tool,
      color: String(row.color),
      points: data.points as PaperStroke['points'],
    };
    if (data.width !== undefined) stroke.width = data.width;
    if (data.unit !== undefined) stroke.unit = data.unit;
    if (data.anchorBlockId !== undefined) stroke.anchorBlockId = data.anchorBlockId;
    (result[parsed.base] ??= []).push(stroke);
  }
  return result;
}

async function deleteExamAnchorInk(
  db: DbClient,
  attemptId: string,
  anchor: ExamInkAnchor,
): Promise<void> {
  const rows = await db.query(`SELECT stroke_id, anchor_id FROM ink_strokes WHERE attempt_id = $1 AND anchor_type = $2`, [attemptId, anchor.anchorType]) as Array<{ stroke_id: string; anchor_id: string }>;
  const del = `DELETE FROM ink_strokes WHERE attempt_id = $1 AND stroke_id = $2`;
  for (const row of rows) {
    const parsed = parseStoredAnchor(String(row.anchor_id));
    if (String(row.anchor_id) === anchor.anchorId || parsed?.base === anchor.anchorId) {
      await db.execute(del, [attemptId, row.stroke_id]);
    }
  }
}

async function replaceExamAnchorInk(
  db: DbClient,
  attemptId: string,
  anchor: ExamInkAnchor,
  strokes: PaperStroke[],
  now: string,
): Promise<void> {
  await deleteExamAnchorInk(db, attemptId, anchor);
  if (strokes.length === 0) return;
  const insert = `INSERT INTO ink_strokes
      (stroke_id, attempt_id, anchor_type, anchor_id, tool, color, points_json, deleted, version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, $10)`;
  for (const [index, stroke] of strokes.entries()) {
    await db.execute(insert, [storedStrokeId(attemptId, anchor, stroke.strokeId), attemptId, anchor.anchorType, `${anchor.anchorId}:page-${stroke.pageNo}`, stroke.tool, stroke.color, encodeInkData(stroke), index + 1, now, now]);
  }
}

const DEMO_CET4_REVIEW_KEYS: Array<{ itemId: string; no: number; correct: string }> = [
  { itemId: 'task-l1', no: 1, correct: 'C' },
  { itemId: 'task-l2', no: 2, correct: 'A' },
  { itemId: 'task-r1', no: 3, correct: 'B' },
  { itemId: 'task-r2', no: 4, correct: 'B' },
];

async function buildExamReview(
  db: DbClient,
  paperId: string,
  answers: { itemId: string; answer: string | null }[],
) {
  if (paperId === FIXTURE_EXAM_CET4_DEMO.paperId) {
    const chosen = new Map(answers.map((a) => [a.itemId, a.answer]));
    return DEMO_CET4_REVIEW_KEYS.map((row) => ({
      no: row.no,
      correct: row.correct,
      chosen: chosen.get(row.itemId) ?? null,
    }));
  }
  if (paperId.startsWith('FIXTURE-')) return undefined;
  return await objectiveReview(db, paperId, answers);
}

async function subjectiveExamItemIds(db: DbClient, paperId: string): Promise<Set<string>> {
  const ids = new Set<string>();
  if (isFlowDemoPaper(paperId)) {
    for (const task of FIXTURE_EXAM_CET4_DEMO.tasks) {
      if (task.type === 'W' || task.type === 'T') ids.add(task.id);
    }
    return ids;
  }
  const rows = await db.query(`SELECT item_id, type FROM items WHERE paper_id = $1`, [paperId]) as Array<{ item_id: string; type: string }>;
  for (const row of rows) {
    if (row.type === 'cet_essay' || row.type === 'zh_en') {
      ids.add(row.item_id);
      continue;
    }
    const spec = QUESTION_TYPE_REGISTRY[row.type as QuestionType];
    if (spec?.isSubjective) ids.add(row.item_id);
  }
  return ids;
}

export async function createExamAttempt(params: {
  db: DbClient;
  exam: ExamKind;
  paperId: string;
  timeScale?: number;
  actualListeningStopMs?: number;
  listeningDurationMs?: number;
  durationMs?: number;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
  examMode?: 'formal' | 'personal';
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const allowTestClock = isTestClockEnabled(params.env);
  const requestedScale = params.timeScale ?? 1;

  if ((requestedScale !== 1 || params.nowMs !== undefined) && !allowTestClock) {
    return {
      statusCode: 403,
      body: { error: 'TEST_CLOCK_DISABLED_IN_PRODUCTION', message: '生产环境禁止启用测试加速时钟或由客户端指定时间。' },
    };
  }

  const attemptId = `exam-${crypto.randomUUID().slice(0, 12)}`;
  const tabLeaseToken = `tab-${crypto.randomUUID().slice(0, 12)}`;
  const startedAtMs = allowTestClock && params.nowMs !== undefined ? params.nowMs : Date.now();
  const now = new Date(startedAtMs).toISOString();
  const isFlowDemo = isFlowDemoPaper(params.paperId);

  let paperVersion = 'fixture-exam-flow-v1';
  let officialAudioUrl: string | null = null;
  let officialStopWritingAtMs: number | undefined;
  let officialListeningDurationMs: number | undefined;
  let resolvedExamMode: 'formal' | 'personal' | 'fixture' = isFlowDemo ? 'fixture' : 'formal';

  // Personal CET4 mock exams and formal publication are separate gates. Starting a personal
  // exam inspects readiness read-only and never rewrites review/publish/stop-writing flags.
  if (!isFlowDemo) {
    const paper = await params.db.queryOne('SELECT exam, current_paper_version FROM papers WHERE paper_id=$1 FOR UPDATE', [params.paperId]);
    if (paper && paper.exam !== params.exam) return { statusCode: 400, body: { error: 'EXAM_PAPER_MISMATCH' } };
    const validation = await inspectPaper(params.db, params.paperId);
    if (!paper || !validation) {
      return { statusCode: 404, body: { error: 'PAPER_NOT_FOUND', paperId: params.paperId } };
    }
    paperVersion = paper.current_paper_version;
    const requestedMode = params.examMode ?? (params.exam === 'CET4' ? 'personal' : 'formal');
    const personalGate = requestedMode === 'personal';
    resolvedExamMode = personalGate ? 'personal' : 'formal';
    const ready = personalGate
      ? params.exam === 'CET4' && validation.personalExamReady
      : validation.examPublishable;
    if (!ready) {
      return {
        statusCode: 403,
        body: {
          error: 'PAPER_NOT_PUBLISHABLE_FOR_EXAM',
          paperId: params.paperId,
          requestedMode,
          message: personalGate
            ? `试卷 ${params.paperId} 尚未满足个人模考条件：${validation.personalExamDisabledReason ?? '整卷不完整'}`
            : `正式试卷 ${params.paperId} 尚未达到整卷模考发布条件（已发布题位 ${validation.publishableItems}/${validation.totalItems}，fullAudioReady=${validation.fullAudioReady}，listeningReady=${validation.listeningAudit.ready}），禁止开考。`,
          personalExamReady: validation.personalExamReady,
          personalExamDisabledReason: validation.personalExamDisabledReason,
          validation,
        },
      };
    }
    if (params.exam === 'CET4' || params.exam === 'CET6') {
      officialAudioUrl = `/api/official/audio/${params.paperId}`;
      const meta = await readOfficialAudioMeta(params.db, params.paperId);
      // An unverified stop-writing point falls back to the real full-track duration followed by
      // the 20s LISTENING_BUFFER window in the shared clock. Never promote it as verified.
      officialStopWritingAtMs = meta.stopWritingVerified ? meta.stopWritingAtMs : undefined;
      officialListeningDurationMs = meta.durationMs;
    }
  }

  // Injected listening durations are accepted ONLY for test fixtures. Official papers use
  // full_audio_json.durationMs; actualListeningStopMs stays an independent approved metadata.
  const injectedDuration = isFlowDemo
    ? [params.listeningDurationMs, params.durationMs, params.actualListeningStopMs].find(validPositiveMs)
    : undefined;
  const listeningDurationMs = isFlowDemo
    ? injectedDuration ?? FIXTURE_EXAM_CET4_DEMO.actualListeningStopMs
    : officialListeningDurationMs;
  const actualListeningStopMs = isFlowDemo
    ? (validPositiveMs(params.actualListeningStopMs)
        ? params.actualListeningStopMs
        : FIXTURE_EXAM_CET4_DEMO.actualListeningStopMs)
    : officialStopWritingAtMs;

  const effectiveClockListeningDurationMs =
    params.exam === 'CET4'
      ? resolveListeningDurationMs('CET4', listeningDurationMs, actualListeningStopMs)
      : undefined;

  const stageMeta = {
    isFlowDemo,
    actualListeningStopMs: actualListeningStopMs ?? null,
    listeningDurationMs:
      params.exam === 'CET4'
        ? effectiveClockListeningDurationMs ?? null
        : listeningDurationMs ?? null,
    audioUrl: isFlowDemo ? FIXTURE_EXAM_CET4_DEMO.audioUrl : officialAudioUrl,
    examMode: resolvedExamMode,
  };

  await params.db.execute(`INSERT INTO attempts
        (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, time_scale, stage_deadlines_json, tab_lease_token, anomalies_json, created_at)
       VALUES ($1, $2, $3, $4, $5, 'exam', 'in_progress', $6, $7, $8, $9, '[]', $10)`, [attemptId, currentUserId(), params.paperId, paperVersion, params.exam, startedAtMs, requestedScale, JSON.stringify(stageMeta), tabLeaseToken, now]);
  notifyExamStarted(currentUserId());

  const clock = evaluateExamClock({
    exam: params.exam,
    startedAtMs,
    nowMs: startedAtMs,
    timeScale: requestedScale,
    listeningDurationMs: params.exam === 'CET4' ? effectiveClockListeningDurationMs : undefined,
    actualListeningStopMs: actualListeningStopMs,
  });
  const examEndRealMs = computeExamEndRealMs(
    params.exam,
    startedAtMs,
    requestedScale,
    params.exam === 'CET4' ? effectiveClockListeningDurationMs : undefined,
  );

  return {
    statusCode: 201,
    body: {
      attemptId,
      tabLeaseToken,
      exam: params.exam,
      paperId: params.paperId,
      isFlowDemo,
      examMode: resolvedExamMode,
      startedAtMs,
      serverNowMs: startedAtMs,
      examEndRealMs,
      timeScale: requestedScale,
      audioUrl: stageMeta.audioUrl,
      actualListeningStopMs: actualListeningStopMs ?? null,
      listeningDurationMs: stageMeta.listeningDurationMs,
      clock,
    },
  };
}

export async function getExamAttemptState(params: {
  knownPhase?: string;
  db: DbClient;
  attemptId: string;
  tabLeaseToken?: string;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const allowTestClock = isTestClockEnabled(params.env);
  if (params.nowMs !== undefined && !allowTestClock) {
    return {
      statusCode: 403,
      body: { error: 'TEST_CLOCK_DISABLED_IN_PRODUCTION', message: '生产环境禁止客户端指定考试时钟时间戳。' },
    };
  }

  return params.db.withTransaction(async (tx) => {
    const attempt = await tx.queryOne(`SELECT * FROM attempts WHERE attempt_id = $1 AND mode = 'exam' AND user_id = $2 FOR UPDATE`, [params.attemptId, currentUserId()]) as Record<string, unknown> | undefined;
    if (!attempt) return { statusCode: 404, body: { error: 'EXAM_ATTEMPT_NOT_FOUND' } };
  
    const stageMeta = JSON.parse(String(attempt.stage_deadlines_json || '{}')) as StageMeta;
    const exam = attempt.exam as ExamKind;
    const paperId = String(attempt.paper_id);
    const isFlowDemo = Boolean(stageMeta.isFlowDemo) || isFlowDemoPaper(paperId);
    const startedAtMs = Number(attempt.started_at_ms);
    const timeScale = Number(attempt.time_scale || 1);
    const nowMs = allowTestClock && params.nowMs !== undefined ? params.nowMs : Date.now();
    const listeningDurationMs = await resolveAttemptListeningDuration(tx, paperId, exam, stageMeta);
    const examEndRealMs = computeExamEndRealMs(
      exam,
      startedAtMs,
      timeScale,
      exam === 'CET4' ? listeningDurationMs : undefined,
    );
  
    let clock: ExamClockState = evaluateExamClock({
      exam,
      startedAtMs,
      nowMs,
      timeScale,
      listeningDurationMs: exam === 'CET4' ? listeningDurationMs : undefined,
      actualListeningStopMs: stageMeta.actualListeningStopMs ?? undefined,
    });
  
    // Server-side fallback auto-submit ONLY after in-flight drain grace expires (prevents freezing stale `old` while pre-deadline PATCH is in transit!)
    let status = String(attempt.status);
    let frozenSnapshot = attempt.frozen_snapshot_json ? JSON.parse(String(attempt.frozen_snapshot_json)) : null;
    if (clock.phase === 'FINISHED' && status === 'in_progress' && nowMs >= examEndRealMs + IN_FLIGHT_DEADLINE_GRACE_MS) {
      const sub = await submitExamAttempt({
        db: tx,
        attemptId: params.attemptId,
        nowMs: allowTestClock ? params.nowMs : undefined,
        isSystemAutoSubmit: true,
        env: params.env,
      });
      if (sub.statusCode === 200) {
        status = 'submitted';
        frozenSnapshot = sub.body;
      }
    }
  
    // Early, normal submission, or aborted exam always presents a read-only FINISHED clock.
    if ((status === 'submitted' || status === 'aborted') && clock.phase !== 'FINISHED') {
      clock = {
        ...clock,
        phase: 'FINISHED',
        phaseRemainingMs: 0,
        totalRemainingMs: 0,
        canEditCard1: false,
        canEditCard2: false,
        canViewWriting: false,
        canViewListening: false,
        canViewReadingTranslation: false,
        canAnnotate: false,
        shouldPlayFullTrack: false,
        isLocked: true,
      };
    }
  
    const isReadOnlyTab =
      Boolean(attempt.tab_lease_token) &&
      (!params.tabLeaseToken || params.tabLeaseToken !== String(attempt.tab_lease_token));
  
    const hideSealed =
      status === 'aborted' || (status !== 'submitted' && clock.phase === 'FINISHED');
  
    const answers: Array<{ item_id: string; draft_answer: string | null; draft_text: string | null }> = hideSealed
      ? []
      : (await tx.query(`SELECT item_id, draft_answer, draft_text FROM attempt_item_states WHERE attempt_id = $1 ORDER BY item_id ASC`, [params.attemptId]) as Array<{ item_id: string; draft_answer: string | null; draft_text: string | null }>);
  
    const submitted = status === 'submitted';
    const visible = exam === 'CET4' && !submitted && !hideSealed
      ? await visibleExamItems(tx, paperId, clock.phase, isFlowDemo)
      : undefined;
    const inkByItem = hideSealed ? {} : frozenSnapshot?.inkByItem ?? await loadExamInkByItem(tx, params.attemptId, visible);
    let sections: ExamSection[] | undefined;
    if (!isFlowDemo && !hideSealed) {
      if (submitted) {
        sections = frozenSnapshot?.sections ?? await examSections(tx, paperId, 'FINISHED');
      } else if (params.knownPhase !== clock.phase) {
        const reservedPause = exam === 'CET6' && (clock.phase === 'PRE_CHECK' || clock.phase === 'COLLECT_CARD_1');
        sections = reservedPause ? [] : await examSections(tx, paperId, clock.phase);
      }
    }
    if (submitted && frozenSnapshot) {
      frozenSnapshot.inkByItem ??= inkByItem;
      frozenSnapshot.sections ??= sections;
      await recordLearningEvent(tx, String(attempt.user_id), {
        eventId: `evt-exam-review-${params.attemptId}`,
        domain: 'exam',
        eventType: LEARNING_EVENT_TYPE.exam.postReviewOpened,
        refs: { attemptId: params.attemptId, paperId, materialFingerprint: `exam:${paperId}` },
        payload: { exam, paperId },
        epistemicState: 'observed',
        occurredAtMs: nowMs,
      });
    }
  
    const anomalies = JSON.parse(String(attempt.anomalies_json || '[]')) as ExamAnomalyRecord[];
  
    return {
      statusCode: 200,
      body: {
        attemptId: attempt.attempt_id,
        exam,
        paperId,
        status,
        isFlowDemo: Boolean(stageMeta.isFlowDemo),
        examMode: stageMeta.examMode ?? (stageMeta.isFlowDemo ? 'fixture' : 'formal'),
        sections,
        audioUrl: exam === 'CET4' && !clock.canViewListening ? null : stageMeta.audioUrl ?? null,
        startedAtMs,
        serverNowMs: nowMs,
        examEndRealMs,
        timeScale,
        actualListeningStopMs: stageMeta.actualListeningStopMs ?? null,
        listeningDurationMs: listeningDurationMs ?? null,
        isReadOnlyTab,
        clock,
        anomalies,
        strictCompletionValid: status === 'submitted' && anomalies.length === 0,
        answers: (visible ? answers.filter(a => visible.has(a.item_id)) : answers).map((a) => ({
          itemId: a.item_id,
          answer: a.draft_answer,
          text: a.draft_text,
        })),
        inkByItem,
        frozenSnapshot,
      },
    };
  });
}

export async function patchExamCard(params: {
  db: DbClient;
  attemptId: string;
  card?: 'card1' | 'card2';
  itemId: string;
  answerValue?: string;
  textDraft?: string;
  ink?: unknown;
  tabLeaseToken?: string;
  clientActionId?: string;
  clientEditedAtMs?: number;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const allowTestClock = isTestClockEnabled(params.env);
  if (params.nowMs !== undefined && !allowTestClock) {
    return {
      statusCode: 403,
      body: { error: 'TEST_CLOCK_DISABLED_IN_PRODUCTION', message: '生产环境禁止客户端伪造考试时间写入答题卡。' },
    };
  }

  const receivedAt = Date.now();
  let validatedInk: PaperStroke[] | undefined;
  if (params.ink !== undefined) {
    const checked = validateExamInk(params.ink);
    if (!checked.ok) {
      return { statusCode: 400, body: { error: 'INVALID_INK', message: checked.message } };
    }
    validatedInk = checked.value;
  }

  return await params.db.withTransaction(async (tx) => {
    const attempt = await tx.queryOne(`SELECT * FROM attempts WHERE attempt_id = $1 AND mode = 'exam' AND user_id = $2 FOR UPDATE`, [params.attemptId, currentUserId()]) as Record<string, unknown> | undefined;
    if (!attempt) return { statusCode: 404, body: { error: 'EXAM_ATTEMPT_NOT_FOUND' } };

    if (!params.tabLeaseToken) {
      return {
        statusCode: 403,
        body: { error: 'TAB_LEASE_REQUIRED', message: '缺少考试标签页写入令牌，禁止修改答题卡。' },
      };
    }
    if (attempt.tab_lease_token && params.tabLeaseToken !== String(attempt.tab_lease_token)) {
      return {
        statusCode: 409,
        body: { error: 'TAB_READ_ONLY', message: '跨标签页打开同一场模考，当前标签为只读态。' },
      };
    }

    const actionId = params.clientActionId;
    const hash = actionId && crypto.createHash('sha256').update(JSON.stringify([
      params.itemId, params.card, params.answerValue, params.textDraft, validatedInk, params.clientEditedAtMs,
    ])).digest('hex');
    if (actionId) {
      const prior = await tx.queryOne('SELECT payload_hash,response FROM exam_edit_receipts WHERE attempt_id=$1 AND action_id=$2', [params.attemptId, actionId]);
      if (prior) return prior.payload_hash === hash
        ? { statusCode: 200, body: prior.response }
        : { statusCode: 409, body: { error: 'ACTION_CONFLICT' } };
    }
    if (attempt.status === 'submitted') {
      return { statusCode: 409, body: { error: 'EXAM_ALREADY_SUBMITTED', message: '考试已交卷，禁止修改答卷。' } };
    }
    if (attempt.status === 'aborted') {
      return { statusCode: 409, body: { error: 'EXAM_ALREADY_ABORTED', message: '本场模考已放弃，无法继续作答。' } };
    }

    const paperId = String(attempt.paper_id);
    const exam = attempt.exam as ExamKind;
    const authoritativeCard = await resolveAuthoritativeExamCard(tx, paperId, params.itemId);
    if (!authoritativeCard) {
      return {
        statusCode: 400,
        body: { error: 'ITEM_NOT_IN_EXAM', message: `题目 ${params.itemId} 不属于本场考试试卷 ${paperId}。` },
      };
    }
    if ((exam === 'CET4' || exam === 'CET6') && params.card && params.card !== authoritativeCard) {
      return {
        statusCode: 403,
        body: {
          error: 'CARD_OWNERSHIP_MISMATCH',
          authoritativeCard,
          declaredCard: params.card,
          message: `题目 ${params.itemId} 实际归属 ${authoritativeCard}，禁止声明为 ${params.card} 越权写入。`,
        },
      };
    }

    const stageMeta = JSON.parse(String(attempt.stage_deadlines_json || '{}')) as StageMeta;
    const startedAtMs = Number(attempt.started_at_ms);
    const timeScale = Number(attempt.time_scale || 1);
    const nowMs = allowTestClock && params.nowMs !== undefined ? params.nowMs : Date.now();
    const listeningDurationMs = await resolveAttemptListeningDuration(tx, paperId, exam, stageMeta);
    const examEndRealMs = computeExamEndRealMs(
      exam,
      startedAtMs,
      timeScale,
      exam === 'CET4' ? listeningDurationMs : undefined,
    );

    const clock = evaluateExamClock({
      exam,
      startedAtMs,
      nowMs,
      timeScale,
      listeningDurationMs: exam === 'CET4' ? listeningDurationMs : undefined,
      actualListeningStopMs: stageMeta.actualListeningStopMs ?? undefined,
    });

    let acceptedViaDeadlineGrace = false;

    if (clock.phase === 'FINISHED') {
      // Strictly allow ONLY pre-deadline in-flight edits arriving within IN_FLIGHT_DEADLINE_GRACE_MS
      // for cards eligible in the final active phase (NEVER Card 1 on CET4/CET6!).
      const eligibleFinalCard = exam === 'NETEM1' || exam === 'NETEM2' ? true : authoritativeCard === 'card2';
      const withinGrace = nowMs <= examEndRealMs + IN_FLIGHT_DEADLINE_GRACE_MS && (allowTestClock || receivedAt <= examEndRealMs + IN_FLIGHT_DEADLINE_GRACE_MS);
      const initiatedBeforeDeadline =
        typeof params.clientEditedAtMs === 'number' &&
        params.clientEditedAtMs >= startedAtMs &&
        params.clientEditedAtMs < examEndRealMs;

      if (eligibleFinalCard && withinGrace && initiatedBeforeDeadline) {
        acceptedViaDeadlineGrace = true;
      } else {
        return {
          statusCode: 403,
          body: {
            error: 'STOP_WRITING_LOCKED',
            phase: clock.phase,
            message: '考试已到时截止，拒绝新增或超窗修改作答。',
          },
        };
      }
    } else {
      const denial = await checkExamCardWritePermission(
        tx,
        paperId,
        exam,
        params.itemId,
        authoritativeCard,
        clock,
      );
      if (denial) return denial;
    }

    if (actionId && params.clientEditedAtMs !== undefined) {
      const newer = await tx.queryOne(
        'SELECT 1 FROM exam_edit_receipts WHERE attempt_id=$1 AND item_id=$2 AND edited_at_ms>$3 LIMIT 1',
        [params.attemptId, params.itemId, Math.min(nowMs, params.clientEditedAtMs)],
      );
      if (newer) return { statusCode: 409, body: { error: 'STALE_EDIT' } };
    }
    const anchor = validatedInk === undefined ? null : await resolveExamInkAnchor(tx, paperId, params.itemId);
    if (validatedInk && !anchor) {
      return { statusCode: 400, body: { error: 'ITEM_NOT_IN_EXAM' } };
    }
    const now = new Date(nowMs).toISOString();
    const hasAnswerPatch = params.answerValue !== undefined || params.textDraft !== undefined;
    if (hasAnswerPatch) {
      await tx.execute(`INSERT INTO attempt_item_states (attempt_id, item_id, updated_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [params.attemptId, params.itemId, now]);
      await tx.execute(`UPDATE attempt_item_states
           SET draft_answer = COALESCE($1, draft_answer),
               draft_text = COALESCE($2, draft_text),
               version = version + 1,
               updated_at = $3
           WHERE attempt_id = $4 AND item_id = $5`, [params.answerValue ?? null, params.textDraft ?? null, now, params.attemptId, params.itemId]);
    }

    if (validatedInk && anchor) {
      await replaceExamAnchorInk(tx, params.attemptId, anchor, validatedInk, now);
    }

    if (acceptedViaDeadlineGrace) {
      const anomalies = JSON.parse(String(attempt.anomalies_json || '[]')) as ExamAnomalyRecord[];
      anomalies.push({
        type: 'SAVE_DELAYED_AT_DEADLINE',
        detail: `第 ${params.itemId} 题保存延迟 ${nowMs - examEndRealMs} 毫秒。`,
        at: now,
      });
      await tx.execute(`UPDATE attempts SET anomalies_json = $1 WHERE attempt_id = $2`, [JSON.stringify(anomalies), params.attemptId]);
    }

    const body = { ok: true, card: authoritativeCard, itemId: params.itemId, phase: clock.phase, acceptedViaDeadlineGrace, savedAt: now };
    if (actionId) await tx.execute('INSERT INTO exam_edit_receipts (attempt_id, action_id, item_id, edited_at_ms, payload_hash, response) VALUES ($1,$2,$3,$4,$5,$6)', [params.attemptId, actionId, params.itemId, Math.min(nowMs, params.clientEditedAtMs ?? nowMs), hash, body]);
    return { statusCode: 200, body };
  });
}

export async function recordExamAnomaly(params: {
  db: DbClient;
  attemptId: string;
  anomaly: Omit<ExamAnomalyRecord, 'at'>;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return params.db.withTransaction(async (tx) => {
    const attempt = await tx.queryOne(`SELECT anomalies_json FROM attempts WHERE attempt_id = $1 AND mode = 'exam' AND user_id = $2 FOR UPDATE`, [params.attemptId, currentUserId()]) as { anomalies_json: string } | undefined;
    if (!attempt) return { statusCode: 404, body: { error: 'EXAM_ATTEMPT_NOT_FOUND' } };
  
    const list = JSON.parse(attempt.anomalies_json || '[]') as ExamAnomalyRecord[];
    const entry: ExamAnomalyRecord = { ...params.anomaly, at: new Date().toISOString() };
    list.push(entry);
  
    await tx.execute(`UPDATE attempts SET anomalies_json = $1 WHERE attempt_id = $2`, [JSON.stringify(list), params.attemptId]);
  
    return { statusCode: 200, body: { ok: true, anomalyCount: list.length, entry } };
  });
}

/**
 * Atomic single-snapshot exam submission (E05 & Day 4 #1–#4).
 * Strictly rejects post-deadline pendingDrafts additions once FINISHED;
 * only pre-deadline in-flight PATCH /card requests within grace window can update answers before freeze.
 */
export async function submitExamAttempt(params: {
  db: DbClient;
  attemptId: string;
  tabLeaseToken?: string;
  nowMs?: number;
  pendingDrafts?: Array<{ itemId: string; answerValue?: string; textDraft?: string }>;
  isSystemAutoSubmit?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const allowTestClock = isTestClockEnabled(params.env);
  if (params.nowMs !== undefined && !allowTestClock) {
    return {
      statusCode: 403,
      body: { error: 'TEST_CLOCK_DISABLED_IN_PRODUCTION', message: '生产环境禁止客户端指定交卷时间。' },
    };
  }

  return await params.db.withTransaction(async (tx) => {
    const attempt = await tx.queryOne(`SELECT * FROM attempts WHERE attempt_id = $1 AND mode = 'exam' AND user_id = $2 FOR UPDATE`, [params.attemptId, currentUserId()]) as Record<string, unknown> | undefined;
    if (!attempt) return { statusCode: 404, body: { error: 'EXAM_ATTEMPT_NOT_FOUND' } };

    if (!params.isSystemAutoSubmit) {
      if (!params.tabLeaseToken) {
        return { statusCode: 403, body: { error: 'TAB_LEASE_REQUIRED', message: '缺少考试标签页令牌，禁止交卷。' } };
      }
      if (attempt.tab_lease_token && params.tabLeaseToken !== String(attempt.tab_lease_token)) {
        return { statusCode: 409, body: { error: 'TAB_READ_ONLY', message: '只读标签页禁止提交考试。' } };
      }
    }

    if (attempt.status === 'submitted' && attempt.frozen_snapshot_json) {
      return {
        statusCode: 200,
        body: { ...JSON.parse(String(attempt.frozen_snapshot_json)), alreadySubmitted: true },
      };
    }
    if (attempt.status === 'aborted') {
      return {
        statusCode: 409,
        body: { error: 'EXAM_ALREADY_ABORTED', message: '本场模考已放弃，无需交卷。' },
      };
    }

    const nowMs = allowTestClock && params.nowMs !== undefined ? params.nowMs : Date.now();
    const now = new Date(nowMs).toISOString();
    const exam = attempt.exam as ExamKind;
    const paperId = String(attempt.paper_id);
    const stageMeta = JSON.parse(String(attempt.stage_deadlines_json || '{}')) as StageMeta;
    const listeningDurationMs = await resolveAttemptListeningDuration(tx, paperId, exam, stageMeta);
    const clock = evaluateExamClock({
      exam,
      startedAtMs: Number(attempt.started_at_ms),
      nowMs,
      timeScale: Number(attempt.time_scale || 1),
      listeningDurationMs: exam === 'CET4' ? listeningDurationMs : undefined,
      actualListeningStopMs: stageMeta.actualListeningStopMs ?? undefined,
    });

    // Day 4 #4: Strictly FORBID adding/mutating drafts via pendingDrafts once exam has reached FINISHED!
    if (params.pendingDrafts && params.pendingDrafts.length > 0) {
      if (clock.phase === 'FINISHED') {
        return {
          statusCode: 403,
          body: {
            error: 'POST_DEADLINE_DRAFT_REJECTED',
            message: '考试已到时截止，禁止通过交卷接口新增或修改作答。',
          },
        };
      }
      for (const d of params.pendingDrafts) {
        const authCard = await resolveAuthoritativeExamCard(tx, paperId, d.itemId);
        if (!authCard) continue;
        const denial = await checkExamCardWritePermission(tx, paperId, exam, d.itemId, authCard, clock);
        if (denial) continue;

        await tx.execute(`INSERT INTO attempt_item_states (attempt_id, item_id, updated_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [params.attemptId, d.itemId, now]);
        await tx.execute(`UPDATE attempt_item_states
             SET draft_answer = COALESCE($1, draft_answer),
                 draft_text = COALESCE($2, draft_text),
                 version = version + 1,
                 updated_at = $3
             WHERE attempt_id = $4 AND item_id = $5`, [d.answerValue ?? null, d.textDraft ?? null, now, params.attemptId, d.itemId]);
      }
    }

    const answers = await tx.query(`SELECT item_id, draft_answer, draft_text FROM attempt_item_states WHERE attempt_id = $1 ORDER BY item_id ASC`, [params.attemptId]) as Array<{ item_id: string; draft_answer: string | null; draft_text: string | null }>;
    const anomalies = JSON.parse(String(attempt.anomalies_json || '[]')) as ExamAnomalyRecord[];
    const inkByItem = await loadExamInkByItem(tx, params.attemptId);
    const subjectiveIds = await subjectiveExamItemIds(tx, paperId);
    const subjectiveInkItems = new Set(
      Object.entries(inkByItem)
        .filter(([anchorId, strokes]) => strokes.length > 0 && subjectiveIds.has(anchorId))
        .map(([anchorId]) => anchorId),
    );
    const answersById = new Map<
      string,
      { item_id: string; draft_answer: string | null; draft_text: string | null }
    >(answers.map((a) => [a.item_id, a] as const));
    for (const itemId of subjectiveInkItems) {
      if (!answersById.has(itemId)) {
        answersById.set(itemId, { item_id: itemId, draft_answer: null, draft_text: null });
      }
    }
    const persistedAnswers = Array.from(answersById.values())
      .sort((a, b) => a.item_id.localeCompare(b.item_id))
      .filter(
        (a) =>
          (a.draft_answer && a.draft_answer.length > 0) ||
          (a.draft_text && a.draft_text.trim().length > 0) ||
          subjectiveInkItems.has(a.item_id),
      )
      .map((a) => ({
        itemId: a.item_id,
        answer: a.draft_answer,
        text: a.draft_text,
      }));

    const isFlowDemo = isFlowDemoPaper(paperId);
    const fullSections = isFlowDemo ? undefined : await examSections(tx, paperId, 'FINISHED');
    const snapshot = {
      snapshotId: `snap-${crypto.randomUUID().slice(0, 12)}`,
      attemptId: params.attemptId,
      exam,
      paperId,
      submittedAt: now,
      answeredCount: persistedAnswers.length,
      answers: persistedAnswers,
      inkByItem,
      sections: fullSections,
      review: await buildExamReview(tx, paperId, persistedAnswers),
      anomalies,
      strictCompletionValid: anomalies.length === 0,
      practiceScoreNotice:
        exam === 'CET4' || exam === 'CET6'
          ? '本场为练习估算分，不等于官方常模报道分。'
          : '本场为考研模拟估算分，主观题待人工/真实模型复核。',
    };

    await tx.execute(`UPDATE attempts
         SET status = 'submitted',
             submitted_at = $1,
             frozen_snapshot_json = $2
         WHERE attempt_id = $3`, [now, JSON.stringify(snapshot), params.attemptId]);

    const userId = String(attempt.user_id);
    const baseRefs = {
      attemptId: params.attemptId,
      paperId,
      materialFingerprint: `exam:${paperId}`,
    };
    if (exam === 'CET4') {
      const timeline = getCet4TimelineMs(listeningDurationMs);
      const stageBounds: Array<{ stage: string; startMs: number; endMs: number }> = [
        { stage: 'PRE_CHECK', startMs: 0, endMs: timeline.preCheckEndMs },
        { stage: 'WRITING', startMs: timeline.preCheckEndMs, endMs: timeline.writingEndMs },
        { stage: 'LISTENING', startMs: timeline.writingEndMs, endMs: timeline.listeningEndMs },
        { stage: 'LISTENING_BUFFER', startMs: timeline.listeningEndMs, endMs: timeline.bufferEndMs },
        { stage: 'COLLECT_CARD_1', startMs: timeline.bufferEndMs, endMs: timeline.collectCard1EndMs },
        { stage: 'READING_TRANSLATION', startMs: timeline.collectCard1EndMs, endMs: timeline.examEndMs },
        { stage: 'FINISHED', startMs: timeline.examEndMs, endMs: timeline.examEndMs },
      ];
      const scale = Number(attempt.time_scale || 1) || 1;
      for (const bound of stageBounds) {
        if (clock.elapsedMs < bound.endMs) continue;
        if (bound.stage === 'FINISHED' && clock.elapsedMs < timeline.examEndMs) continue;
        const durationMs = Math.max(0, bound.endMs - bound.startMs);
        const endedAtMs = Number(attempt.started_at_ms) + Math.round(bound.endMs / scale);
        await recordLearningEvent(tx, userId, {
          eventId: `evt-exam-stage-${params.attemptId}-${bound.stage}`,
          domain: 'exam',
          eventType: LEARNING_EVENT_TYPE.exam.stageCompleted,
          refs: baseRefs,
          payload: {
            stage: bound.stage,
            durationMs,
            startedAtMs: endedAtMs - durationMs,
            endedAtMs,
            elapsedMsAtSubmit: clock.elapsedMs,
          },
          epistemicState: 'derived',
          occurredAtMs: endedAtMs,
        });
      }
    }

    const reviewRows = (snapshot.review ?? []) as Array<{ chosen?: string | null; correct?: string | null }>;
    const objectiveTotal = reviewRows.length;
    const objectiveCorrect = reviewRows.filter((row) => row.chosen && row.chosen === row.correct).length;
    const unansweredCount = reviewRows.filter((row) => !row.chosen).length;
    const modifiedRow = await tx.queryOne<{ c: number | string }>(
      `SELECT COUNT(*) AS c FROM attempt_item_states WHERE attempt_id = $1 AND version > 1`,
      [params.attemptId],
    );
    const unsureRow = await tx.queryOne<{ c: number | string }>(
      `SELECT COUNT(*) AS c FROM attempt_item_states WHERE attempt_id = $1 AND confidence = 'unsure'`,
      [params.attemptId],
    );
    const lockedBlockCount = anomalies.filter(
      (item) => item.type === 'SAVE_DELAYED_AT_DEADLINE' || item.type === 'SAVE_SYNC_FAILED',
    ).length;
    await recordLearningEvent(tx, userId, {
      eventId: `evt-exam-submitted-${params.attemptId}`,
      domain: 'exam',
      eventType: LEARNING_EVENT_TYPE.exam.submitted,
      refs: baseRefs,
      payload: {
        exam,
        answeredCount: persistedAnswers.length,
        objectiveTotal,
        objectiveCorrect,
        objectiveAccuracy: objectiveTotal > 0 ? objectiveCorrect / objectiveTotal : null,
        modifiedCount: Number(modifiedRow?.c ?? 0),
        unsureCount: Number(unsureRow?.c ?? 0),
        unansweredCount,
        anomaliesCount: anomalies.length,
        lockedBlockCount,
        lateCount: anomalies.filter((item) => item.type === 'SAVE_DELAYED_AT_DEADLINE').length,
        strictCompletionValid: snapshot.strictCompletionValid,
      },
      epistemicState: 'observed',
      occurredAtMs: nowMs,
    });

    return { statusCode: 200, body: { ...snapshot, alreadySubmitted: false } };
  });
}

export async function abortExamAttempt(params: {
  db: DbClient;
  attemptId: string;
  tabLeaseToken?: string;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return await params.db.withTransaction(async (tx) => {
    const attempt = (await tx.queryOne(
      `SELECT attempt_id, user_id, paper_id, status, tab_lease_token
         FROM attempts
        WHERE attempt_id = $1 AND mode = 'exam' AND user_id = $2
        FOR UPDATE`,
      [params.attemptId, currentUserId()],
    )) as
      | {
          attempt_id: string;
          user_id: string;
          paper_id: string;
          status: string;
          tab_lease_token: string | null;
        }
      | undefined;
    if (!attempt) {
      return { statusCode: 404, body: { error: 'EXAM_ATTEMPT_NOT_FOUND' } };
    }
    if (attempt.status === 'aborted') {
      return {
        statusCode: 200,
        body: { ok: true, attemptId: params.attemptId, status: 'aborted', alreadyAborted: true },
      };
    }
    if (attempt.status === 'submitted') {
      return {
        statusCode: 409,
        body: { error: 'EXAM_ALREADY_SUBMITTED', message: '本场模考已交卷，不能放弃。' },
      };
    }
    if (attempt.tab_lease_token) {
      if (!params.tabLeaseToken) {
        return {
          statusCode: 403,
          body: { error: 'TAB_LEASE_REQUIRED', message: '缺少考试标签页令牌，请在原考试标签页操作。' },
        };
      }
      if (params.tabLeaseToken !== String(attempt.tab_lease_token)) {
        return {
          statusCode: 409,
          body: { error: 'TAB_READ_ONLY', message: '只读标签页禁止放弃模考，请在原考试标签页操作。' },
        };
      }
    }
    await tx.execute(
      `UPDATE attempts
          SET status = 'aborted',
              tab_lease_token = NULL
        WHERE attempt_id = $1`,
      [params.attemptId],
    );
    return {
      statusCode: 200,
      body: { ok: true, attemptId: params.attemptId, status: 'aborted', alreadyAborted: false },
    };
  });
}
