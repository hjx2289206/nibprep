import type { DbClient } from '../../db/database.js';
import {
  collectSceneTargetedItemIds,
  TeachingSceneSchema,
  type SemanticAnchor,
  type TeachingScene,
} from '../../../shared/ai/teachingScene.js';
import {
  evaluateItemPermissions,
  type ItemPermissions,
} from './itemAccess.js';
import { hasInProgressExam } from './examLock.js';

export {
  SemanticAnchorSchema,
  TeachingOverlaySchema,
  TeachingCardSchema,
  CrossPageFallbackSchema,
  TeachingScenePageActionSchema,
  TeachingSceneWaitForUserSchema,
  TeachingSceneOnCompleteEventSchema,
  TeachingSceneStepSchema,
  TeachingSceneSchema,
} from '../../../shared/ai/teachingScene.js';
export type {
  SemanticAnchor,
  TeachingOverlay,
  TeachingSceneStep,
  TeachingScenePageAction,
  TeachingSceneWaitForUser,
  TeachingSceneOnCompleteEvent,
  TeachingScene,
} from '../../../shared/ai/teachingScene.js';

export type SceneValidationResult =
  | { ok: true; scene: TeachingScene }
  | {
      ok: false;
      code: 'INVALID_SCENE' | 'TARGET_NOT_FOUND' | 'SCENE_ANSWER_LOCKED';
      message: string;
      issues?: unknown;
    };

function collectCardItemIds(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const entry of value) collectCardItemIds(entry, out, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  for (const key of ['itemId', 'pinItemId']) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim()) out.add(candidate.trim());
  }
  if (Array.isArray(record.itemIds)) {
    for (const candidate of record.itemIds) {
      if (typeof candidate === 'string' && candidate.trim()) out.add(candidate.trim());
    }
  }
  for (const [key, entry] of Object.entries(record)) {
    if (key === 'itemId' || key === 'pinItemId' || key === 'itemIds') continue;
    collectCardItemIds(entry, out, depth + 1);
  }
}

function collectSceneItemIds(scene: TeachingScene): string[] {
  const ids = new Set(collectSceneTargetedItemIds(scene));
  for (const step of scene.steps) {
    if (step.crossPageFallback?.pinItemId) ids.add(step.crossPageFallback.pinItemId);
    if (step.card) collectCardItemIds(step.card.props, ids);
  }
  return [...ids];
}

interface SceneItemMeta {
  itemId: string;
  paperId: string;
  type: string;
  payload: Record<string, unknown>;
}

interface SceneItemLeakKeys {
  itemId: string;
  evidenceExcerpt: string;
  evidenceSentenceIds: Set<string>;
  evidenceCueIds: Set<string>;
  correctOptionTexts: string[];
  answerTexts: string[];
}

function parsePayloadObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().toLowerCase() : '';
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0) : [];
}

function buildLeakKeys(meta: SceneItemMeta): SceneItemLeakKeys {
  const payload = meta.payload;
  const answerKey = typeof payload.answerKey === 'string'
    ? payload.answerKey
    : typeof payload.answer === 'string'
      ? payload.answer
      : typeof payload.correct === 'string'
        ? payload.correct
        : '';
  const options = Array.isArray(payload.options) ? payload.options : [];
  const correctOptionTexts: string[] = [];
  for (const option of options) {
    if (!option || typeof option !== 'object') continue;
    const opt = option as Record<string, unknown>;
    const key = String(opt.key ?? opt.id ?? '');
    if (answerKey && key === answerKey) {
      const text = normalizeText(opt.text);
      if (text.length >= 6) correctOptionTexts.push(text);
    }
  }
  const answerTexts = [
    ...correctOptionTexts,
    normalizeText(payload.referenceAnswer),
    normalizeText(payload.referenceTranslation),
    normalizeText(payload.sampleEssay),
    normalizeText(payload.modelEssay),
    normalizeText(payload.answerText),
  ].filter((text) => text.length >= 6);

  return {
    itemId: meta.itemId,
    evidenceExcerpt: normalizeText(payload.evidenceExcerpt),
    evidenceSentenceIds: new Set(toStringArray(payload.evidenceSentenceIds)),
    evidenceCueIds: new Set(toStringArray(payload.evidenceCueIds)),
    correctOptionTexts,
    answerTexts,
  };
}

function anchorRequiresEvidence(anchor: SemanticAnchor, keys: SceneItemLeakKeys[]): boolean {
  if (anchor.kind === 'sentence') {
    return keys.some((k) => k.evidenceSentenceIds.has(anchor.sentenceId));
  }
  if (anchor.kind === 'cue') {
    return keys.some((k) => k.evidenceCueIds.has(anchor.cueId));
  }
  if (anchor.kind === 'text_span') {
    const quote = normalizeText(anchor.quote);
    if (quote.length < 4) return false;
    return keys.some((k) => k.evidenceExcerpt.length >= 6 && (k.evidenceExcerpt.includes(quote) || quote.includes(k.evidenceExcerpt)));
  }
  return false;
}

function anchorRequiresAnswer(anchor: SemanticAnchor, keys: SceneItemLeakKeys[]): boolean {
  if (anchor.kind === 'option' || anchor.kind === 'option_span') return true;
  if (anchor.kind === 'text_span') {
    const quote = normalizeText(anchor.quote);
    if (quote.length < 6) return false;
    return keys.some((k) => k.answerTexts.some((text) => text.includes(quote) || quote.includes(text)));
  }
  return false;
}

function textLeaks(
  value: unknown,
  keys: SceneItemLeakKeys[],
): { answer: boolean; evidence: boolean } {
  const text = normalizeText(value);
  if (!text) return { answer: false, evidence: false };
  const answerRegex = /正确答案|答案(?:是|为|[:：])?\s*[a-d]\b|[a-d]\s*(?:是|为)\s*(?:正确)?答案|(?:correct\s+)?answer\s*(?:is|[:：])\s*[a-d]\b|[a-d]\s+is\s+the\s+(?:correct\s+)?answer/i;
  const evidenceRegex = /(?:原文)?依据句|答案句|\bevidence\b|evidence\s*(?:cue|sentence|excerpt)|correct\s+option/i;
  let answer = answerRegex.test(text);
  let evidence = evidenceRegex.test(text);
  for (const key of keys) {
    if (key.evidenceExcerpt.length >= 6 && text.includes(key.evidenceExcerpt)) evidence = true;
    for (const optionText of key.correctOptionTexts) {
      if (optionText.length >= 6 && text.includes(optionText)) answer = true;
    }
  }
  return { answer, evidence };
}

interface SceneNeeds {
  answer: boolean;
  evidence: boolean;
  audio: boolean;
  subtitles: boolean;
  pageOps: boolean;
}

const ANSWER_OR_EVIDENCE_CARD_KEYS = /answer|correct|evidence|explanation|analysis|solution|transcript|spokenquestion|reviewed/i;

function objectCarriesCardLeak(value: unknown, depth = 0): { answer: boolean; evidence: boolean; transcript: boolean } {
  if (depth > 6 || value === null || value === undefined) {
    return { answer: false, evidence: false, transcript: false };
  }
  if (Array.isArray(value)) {
    return value.reduce(
      (acc, entry) => {
        const inner = objectCarriesCardLeak(entry, depth + 1);
        return {
          answer: acc.answer || inner.answer,
          evidence: acc.evidence || inner.evidence,
          transcript: acc.transcript || inner.transcript,
        };
      },
      { answer: false, evidence: false, transcript: false },
    );
  }
  if (typeof value !== 'object') return { answer: false, evidence: false, transcript: false };
  let answer = false;
  let evidence = false;
  let transcript = false;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (ANSWER_OR_EVIDENCE_CARD_KEYS.test(key)) {
      if (/evidence/i.test(key)) evidence = true;
      else answer = true;
    }
    if (/^(text|quote|transcript|sentence|content|note)$/i.test(key) && typeof entry === 'string' && entry.trim()) {
      transcript = true;
    }
    const inner = objectCarriesCardLeak(entry, depth + 1);
    answer = answer || inner.answer;
    evidence = evidence || inner.evidence;
    transcript = transcript || inner.transcript;
  }
  return { answer, evidence, transcript };
}

function inspectSceneNeeds(scene: TeachingScene, keys: SceneItemLeakKeys[]): SceneNeeds {
  const needs: SceneNeeds = { answer: false, evidence: false, audio: false, subtitles: false, pageOps: true };
  const inspectAnchor = (anchor: SemanticAnchor) => {
    if (anchorRequiresAnswer(anchor, keys)) needs.answer = true;
    if (anchorRequiresEvidence(anchor, keys)) needs.evidence = true;
  };
  const inspectText = (value: unknown) => {
    const leak = textLeaks(value, keys);
    if (leak.answer) needs.answer = true;
    if (leak.evidence) needs.evidence = true;
  };

  for (const step of scene.steps) {
    inspectText(step.title);
    inspectText(step.narration);
    if (step.card) {
      const cardType = step.card.type;
      const cardLeak = objectCarriesCardLeak(step.card.props);
      if (cardType === 'evidence_contrast' || cardType === 'paraphrase_contrast' || cardType === 'writing_diff') {
        needs.answer = true;
        needs.evidence = true;
      }
      if (cardType === 'audio_loop') {
        needs.audio = true;
        if (cardLeak.transcript || cardLeak.answer || cardLeak.evidence) needs.subtitles = true;
      } else if (cardLeak.answer) {
        needs.answer = true;
      }
      if (cardLeak.evidence) needs.evidence = true;
      // Scan every string inside card props for quoted evidence / correct options.
      const scanValue = (value: unknown, depth = 0): void => {
        if (depth > 6 || value === null || value === undefined) return;
        if (typeof value === 'string') {
          inspectText(value);
          return;
        }
        if (Array.isArray(value)) {
          for (const entry of value) scanValue(entry, depth + 1);
          return;
        }
        if (typeof value === 'object') {
          for (const entry of Object.values(value as Record<string, unknown>)) scanValue(entry, depth + 1);
        }
      };
      scanValue(step.card.props);
    }
    if (step.focusAnchor) inspectAnchor(step.focusAnchor);
    if (step.waitForUser) inspectText(step.waitForUser.promptLabel);
    if (step.crossPageFallback) {
      if (step.crossPageFallback.highlightOptionKey) needs.answer = true;
      if (step.crossPageFallback.circleQuote) {
        const quote = normalizeText(step.crossPageFallback.circleQuote);
        if (keys.some((k) => k.evidenceExcerpt.length >= 6 && k.evidenceExcerpt.includes(quote))) {
          needs.evidence = true;
        }
      }
      inspectText(step.crossPageFallback.badge);
      inspectText(step.crossPageFallback.relationHint);
    }
    for (const action of step.pageActions ?? []) {
      if (action.action === 'audio.play_cue_loop' || action.action === 'audio.set_rate') {
        needs.audio = true;
      }
    }
    for (const overlay of step.overlays) {
      if (overlay.op === 'connect_arrow') {
        inspectText(overlay.label);
        inspectAnchor(overlay.from);
        inspectAnchor(overlay.to);
      } else if (overlay.op === 'audio_cue_mark') {
        inspectText(overlay.phenomenon);
        needs.audio = true;
        if (keys.some((k) => k.evidenceCueIds.has(overlay.cueId))) needs.evidence = true;
      } else if (overlay.op === 'highlight_sentence') {
        inspectAnchor(overlay.anchor);
        if (overlay.tone === 'warm_evidence') needs.evidence = true;
      } else if (overlay.op === 'ai_span') {
        inspectAnchor(overlay.anchor);
        inspectText(overlay.quote);
        inspectText(overlay.tag);
      } else {
        inspectAnchor(overlay.anchor);
        inspectText(overlay.label);
      }
    }
  }
  return needs;
}

export async function isItemUnlockedInAttempt(
  db: DbClient,
  attemptId: string,
  userId: string,
  itemId: string,
): Promise<{ attemptOwned: boolean; unlocked: boolean; attemptStatus: string | null; mode: string | null }> {
  const attempt = await db.queryOne<{
    attempt_id: string;
    mode: string;
    status: string;
    paper_id: string;
    paper_version: string;
  }>(
    `SELECT attempt_id, mode, status, paper_id, paper_version
       FROM attempts WHERE attempt_id = $1 AND user_id = $2`,
    [attemptId, userId],
  );
  if (!attempt) {
    return { attemptOwned: false, unlocked: false, attemptStatus: null, mode: null };
  }
  if (attempt.mode === 'exam') {
    let unlocked = false;
    if (attempt.status === 'submitted') {
      const item = await db.queryOne<{ paper_id: string; paper_version: string | null }>(
        `SELECT i.paper_id, p.current_paper_version AS paper_version
           FROM items i
           LEFT JOIN papers p ON p.paper_id = i.paper_id
          WHERE i.item_id = $1`,
        [itemId],
      );
      unlocked = Boolean(
        item &&
          item.paper_id === attempt.paper_id &&
          item.paper_version === attempt.paper_version,
      );
    }
    return {
      attemptOwned: true,
      unlocked,
      attemptStatus: attempt.status,
      mode: attempt.mode,
    };
  }
  const access = await evaluateItemPermissions(db, userId, itemId, { attemptId });
  return {
    attemptOwned: true,
    unlocked: access.unlocked,
    attemptStatus: attempt.status,
    mode: attempt.mode,
  };
}

async function loadSceneItemMeta(db: DbClient, itemId: string): Promise<SceneItemMeta | undefined> {
  const row = await db.queryOne<{
    item_id: string;
    paper_id: string;
    type: string;
    payload_json: string | null;
  }>(
    `SELECT item_id, paper_id, type, payload_json FROM items WHERE item_id = $1`,
    [itemId],
  );
  if (!row) return undefined;
  return {
    itemId: row.item_id,
    paperId: row.paper_id,
    type: row.type,
    payload: parsePayloadObject(row.payload_json),
  };
}

/**
 * Validates a semantic TeachingScene against DB truth, ownership, actual
 * active-practice coverage and the eight-dimensional permission model.
 *
 * Unchecked items allow only non-spoiler page operations / hints; answer,
 * evidence, option-reveal, transcript-like cards and audio actions without
 * audio permission are rejected. Checked segments/items and submitted-exam
 * review allow full scenes.
 */
export async function validateTeachingScene(
  db: DbClient,
  userId: string,
  rawScene: unknown,
  options: { attemptId?: string } = {},
): Promise<SceneValidationResult> {
  const parsed = TeachingSceneSchema.safeParse(rawScene);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'INVALID_SCENE',
      message: 'TeachingScene 结构不合法。',
      issues: parsed.error.issues,
    };
  }
  const scene = parsed.data;

  if (scene.target.itemId) {
    const item = await db.queryOne<{ item_id: string; paper_id: string }>(
      `SELECT item_id, paper_id FROM items WHERE item_id = $1`,
      [scene.target.itemId],
    );
    if (!item || item.paper_id !== scene.target.paperId) {
      return { ok: false, code: 'TARGET_NOT_FOUND', message: '讲解目标题目不存在或试卷不匹配。' };
    }
  } else if (scene.target.paperId) {
    const paper = await db.queryOne<{ paper_id: string }>(
      `SELECT paper_id FROM papers WHERE paper_id = $1`,
      [scene.target.paperId],
    );
    if (!paper) {
      return { ok: false, code: 'TARGET_NOT_FOUND', message: '讲解目标试卷不存在。' };
    }
  }

  if (options.attemptId) {
    const attempt = await db.queryOne<{ attempt_id: string }>(
      `SELECT attempt_id FROM attempts WHERE attempt_id = $1 AND user_id = $2`,
      [options.attemptId, userId],
    );
    if (!attempt) {
      return { ok: false, code: 'TARGET_NOT_FOUND', message: '讲解目标所属练习不存在或无权访问。' };
    }
  }

  const targeted = collectSceneItemIds(scene);
  const metas: SceneItemMeta[] = [];
  for (const itemId of targeted) {
    const meta = await loadSceneItemMeta(db, itemId);
    if (!meta) {
      return { ok: false, code: 'TARGET_NOT_FOUND', message: `讲解引用了不存在的题目：${itemId}` };
    }
    if (scene.target.paperId && meta.paperId !== scene.target.paperId) {
      return { ok: false, code: 'TARGET_NOT_FOUND', message: `讲解引用的题目 ${itemId} 不属于目标试卷。` };
    }
    metas.push(meta);
  }

  const permissionsByItem = new Map<string, ItemPermissions>();
  for (const meta of metas) {
    const access = await evaluateItemPermissions(db, userId, meta.itemId, {
      attemptId: options.attemptId,
    });
    permissionsByItem.set(meta.itemId, access.permissions);
  }
  // A scene that targets a paper but no specific item still respects the
  // global exam lock; without a target item no answer/evidence keys exist.
  if (metas.length === 0) {
    if (await hasInProgressExam(db, userId)) {
      return { ok: false, code: 'SCENE_ANSWER_LOCKED', message: '当前状态禁止教学演示或页面操作。' };
    }
    const paperNeeds = inspectSceneNeeds(scene, []);
    if (paperNeeds.answer || paperNeeds.evidence) {
      return {
        ok: false,
        code: 'SCENE_ANSWER_LOCKED',
        message: '当前练习尚未核对或揭晓该题，不能展示答案、证据、答案选项或答案卡。',
      };
    }
    return { ok: true, scene };
  }

  const allPermissions = [...permissionsByItem.values()];
  if (!allPermissions.some((permissions) => permissions.pageOps)) {
    return { ok: false, code: 'SCENE_ANSWER_LOCKED', message: '当前状态禁止教学演示或页面操作。' };
  }

  const keys = metas.map(buildLeakKeys);
  const needs = inspectSceneNeeds(scene, keys);
  for (const permissions of allPermissions) {
    if (needs.answer && !permissions.answer) {
      return {
        ok: false,
        code: 'SCENE_ANSWER_LOCKED',
        message: '当前练习尚未核对或揭晓该题，不能展示答案、证据、答案选项或答案卡。',
      };
    }
    if (needs.evidence && !permissions.evidence) {
      return {
        ok: false,
        code: 'SCENE_ANSWER_LOCKED',
        message: '当前练习尚未核对或揭晓该题，不能标注答案句或证据。',
      };
    }
    if (needs.audio && !permissions.audio) {
      return {
        ok: false,
        code: 'SCENE_ANSWER_LOCKED',
        message: '当前状态不允许操作或定位真实音频。',
      };
    }
    if (needs.subtitles && !permissions.subtitles) {
      return {
        ok: false,
        code: 'SCENE_ANSWER_LOCKED',
        message: '当前状态尚未开启字幕/原文，不能展示音频原文。',
      };
    }
  }

  return { ok: true, scene };
}

export function parseStoredScene(value: unknown): TeachingScene | null {
  if (value === null || value === undefined) return null;
  let candidate: unknown = value;
  if (typeof value === 'string') {
    try {
      candidate = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const parsed = TeachingSceneSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function sceneTargetItemIds(scene: TeachingScene): string[] {
  return collectSceneItemIds(scene);
}
