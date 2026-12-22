import type { DbClient } from '../db/database.js';
import {
  FIXTURE_PARAGRAPH_ORDER,
  FIXTURE_WORD_BANK,
} from '../../shared/demo/day3Fixtures.js';
import { buildScopedActionKey } from '../db/database.js';
import { loadAttempt } from './attemptGuard.js';
import { loadOfficialWordBank } from './officialPaperLoader.js';

export async function getSlotFixtureByPaperId(db: DbClient, paperId: string) {
  if (paperId === FIXTURE_WORD_BANK.paperId) return { kind: 'word_bank' as const, fixture: FIXTURE_WORD_BANK };
  if (paperId === FIXTURE_PARAGRAPH_ORDER.paperId) return { kind: 'order' as const, fixture: FIXTURE_PARAGRAPH_ORDER };
  const officialWb = await loadOfficialWordBank(db, paperId);
  if (officialWb && officialWb.publishable) {
    return { kind: 'word_bank' as const, fixture: officialWb };
  }
  return null;
}

/**
 * Per-slot 3-step hint engine for word_bank and paragraph order (T01, N01, N04).
 * Strictly advances ONLY the targeted slotId and never reveals sibling slots.
 */
export async function advanceSlotHint(params: {
  db: DbClient;
  attemptId: string;
  slotId: string;
  expectedLevel: number;
  actionId: string;
  currentSlotValues?: Record<string, string>;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return await params.db.withTransaction(async (tx) => {
    const attRes = await loadAttempt(tx, params.attemptId);
    if (!attRes.ok) return { statusCode: attRes.statusCode, body: attRes.body };
    const attempt = attRes.value;
    if (attempt.mode === 'exam') {
      return { statusCode: 403, body: { error: 'EXAM_MODE_HINT_BLOCKED' } };
    }
    if (attempt.status !== 'in_progress') {
      return {
        statusCode: 409,
        body: {
          error: attempt.status === 'submitted' ? 'ATTEMPT_ALREADY_SUBMITTED' : 'ATTEMPT_ABORTED',
          message: '会话已结束，无法继续推进提示。',
        },
      };
    }

    const slotFix = await getSlotFixtureByPaperId(tx, attempt.paper_id);
    if (!slotFix) {
      return { statusCode: 400, body: { error: 'CROSS_MATERIAL_MISMATCH', message: '该会话不是空位或排序练习。' } };
    }

    // N04: Fixed anchors in paragraph ordering can NEVER be moved or hinted as movable slots
    if (
      slotFix.kind === 'order' &&
      slotFix.fixture.fixedAnchors.some((a) => a.slotId === params.slotId)
    ) {
      return {
        statusCode: 400,
        body: { error: 'FIXED_SLOT_IMMUTABLE', message: '固定段落位置不可移动。' },
      };
    }

    const validSlotIds =
      slotFix.kind === 'word_bank'
        ? slotFix.fixture.blanks.map((b) => b.id)
        : slotFix.fixture.movableSlots.map((s) => s.slotId);
    if (!validSlotIds.includes(params.slotId)) {
      return { statusCode: 400, body: { error: 'ITEM_NOT_IN_ATTEMPT', slotId: params.slotId } };
    }

    const scopedKey = buildScopedActionKey('slot_hint', params.attemptId, params.slotId, params.actionId);
    const cached = await tx.queryOne(`SELECT status_code, response_json FROM action_idempotency WHERE action_id = $1`, [scopedKey]) as { status_code: number; response_json: string } | undefined;
    if (cached) {
      return { statusCode: cached.status_code, body: { ...JSON.parse(cached.response_json), idempotentReplay: true } };
    }

    const now = new Date().toISOString();
    await tx.execute(`INSERT INTO attempt_item_states (attempt_id, item_id, updated_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [params.attemptId, params.slotId, now]);
    const st = await tx.queryOne(`SELECT * FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [params.attemptId, params.slotId]) as Record<string, unknown>;

    const currentLevel = Number(st.hint_level);
    if (params.expectedLevel !== currentLevel) {
      return { statusCode: 409, body: { error: 'HINT_LEVEL_CONFLICT', currentLevel, expectedLevel: params.expectedLevel } };
    }

    const nextLevel = Math.min(3, currentLevel + 1);
    const revealedAt = nextLevel >= 3 ? String(st.revealed_at ?? now) : (st.revealed_at as string | null);

    await tx.execute(`UPDATE attempt_item_states
         SET hint_level = $1, revealed_at = $2, version = version + 1, updated_at = $3
         WHERE attempt_id = $4 AND item_id = $5`, [nextLevel, revealedAt, now, params.attemptId, params.slotId]);

    const hintDetail: Record<string, unknown> = { slotId: params.slotId, hintLevel: nextLevel, maxHintLevel: 3 };
    const values = params.currentSlotValues ?? {};

    if (slotFix.kind === 'word_bank') {
      const blank = slotFix.fixture.blanks.find((b) => b.id === params.slotId)!;
      if (nextLevel >= 1) {
        hintDetail.grammarSignal = blank.posAmbiguity
          ? '注意空位前后限定词与助动词，此处存在名词/动词兼类词干扰。'
          : '先判断空位在句中充当谓语动词还是修饰成分。';
      }
      if (nextLevel >= 2) {
        const occupiedBy = Object.entries(values).find(
          ([sid, val]) => sid !== params.slotId && val.toLowerCase().includes(blank.targetWord.toLowerCase()),
        );
        hintDetail.posAndCandidates = blank.posAmbiguity
          ? '可考虑兼类词（如 record）及其他同词性候选，请结合搭配验证。'
          : '从词库筛选匹配词性的候选词，注意不提前代填唯一词。';
        if (occupiedBy) {
          hintDetail.chainConflictWarning = `联动提醒：检查你之前在 ${occupiedBy[0]} 填入的词是否被误占。`;
        }
      }
      if (nextLevel >= 3) {
        hintDetail.revealedAnswer = blank.targetWord;
        hintDetail.explanationZh = blank.chainConflictHint ?? `本空应填 ${blank.targetWord}，其余空位保持未解锁。`;
      }
    } else {
      const slot = slotFix.fixture.movableSlots.find((s) => s.slotId === params.slotId)!;
      if (nextLevel >= 1) {
        hintDetail.seamClue = slot.seamCue;
      }
      if (nextLevel >= 2) {
        hintDetail.relationHint = '核对前一段末句提出的对象与本位置首句代词/转折是否自然承接，暂不点明段号。';
      }
      if (nextLevel >= 3) {
        hintDetail.revealedParagraphKey = slot.paragraphKey;
        hintDetail.explanationZh = `位置 ${slot.expectedOrder} 应放 ${slot.paragraphKey} 段（依据：${slot.seamCue}），其他空位保持关闭。`;
      }
    }

    const body = { attemptId: params.attemptId, slotId: params.slotId, currentLevel: nextLevel, hint: hintDetail };
    await tx.execute(`INSERT INTO action_idempotency (action_id, raw_action_id, endpoint, attempt_id, resource_key, status_code, response_json, created_at)
         VALUES ($1, $2, 'slot_hint', $3, $4, 200, $5, $6)`, [scopedKey, params.actionId, params.attemptId, params.slotId, JSON.stringify(body), now]);

    return { statusCode: 200, body };
  });
}

export async function checkSlotAttempt(params: {
  db: DbClient;
  attemptId: string;
  slotValues: Record<string, string>;
  actionId?: string;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return await params.db.withTransaction(async (tx) => {
    const attRes = await loadAttempt(tx, params.attemptId);
    if (!attRes.ok) return { statusCode: attRes.statusCode, body: attRes.body };
    const attempt = attRes.value;
    if (attempt.mode === 'exam') {
      return { statusCode: 403, body: { error: 'EXAM_MODE_CHECK_BLOCKED' } };
    }
    if (attempt.status === 'aborted') {
      return { statusCode: 409, body: { error: 'ATTEMPT_ABORTED', message: '会话已终止，无法核对。' } };
    }

    const scopedKey = params.actionId
      ? buildScopedActionKey('slot_check', params.attemptId, 'slots', params.actionId)
      : null;
    if (scopedKey) {
      const cached = await tx.queryOne(
        `SELECT status_code, response_json FROM action_idempotency WHERE action_id = $1`,
        [scopedKey],
      ) as { status_code: number; response_json: string } | undefined;
      if (cached) {
        return { statusCode: cached.status_code, body: { ...JSON.parse(cached.response_json), idempotentReplay: true } };
      }
    }

    const slotFix = await getSlotFixtureByPaperId(tx, attempt.paper_id);
    if (!slotFix) return { statusCode: 400, body: { error: 'CROSS_MATERIAL_MISMATCH' } };

    // Return immutable frozen snapshot if already checked
    if (attempt.status === 'submitted' && attempt.frozen_snapshot_json) {
      return {
        statusCode: 200,
        body: { ...JSON.parse(String(attempt.frozen_snapshot_json)), alreadyChecked: true },
      };
    }

    const now = new Date().toISOString();
    const results: Array<Record<string, unknown>> = [];
    let correctCount = 0;
    const chainConflicts: string[] = [];

    if (slotFix.kind === 'word_bank') {
      const formatSlotLabel = (slotId: string) => {
        const match = /-(\d+)$/.exec(slotId);
        return match ? `第 ${Number(match[1])} 题` : slotId;
      };
      for (const b of slotFix.fixture.blanks) {
        const chosen = (params.slotValues[b.id] ?? '').trim();
        const isCorrect = chosen.toLowerCase().includes(b.targetWord.toLowerCase());
        if (isCorrect) correctCount++;
        const occupiedElsewhere = Object.entries(params.slotValues).find(
          ([sid, val]) => sid !== b.id && val.toLowerCase().includes(b.targetWord.toLowerCase()),
        );
        if (!isCorrect && occupiedElsewhere) {
          chainConflicts.push(`${formatSlotLabel(b.id)} 的正确词 ${b.targetWord} 已填在 ${formatSlotLabel(occupiedElsewhere[0])}`);
        }
        results.push({
          slotId: b.id,
          chosen: chosen || null,
          expected: b.targetWord,
          isCorrect,
          errorCategory: isCorrect
            ? 'correct'
            : occupiedElsewhere
              ? 'chain_occupation_error'
              : b.posAmbiguity
                ? 'pos_ambiguity_error'
                : 'semantic_mismatch',
        });
      }
    } else {
      let swappedWrongCount = 0;
      for (const s of slotFix.fixture.movableSlots) {
        const chosen = (params.slotValues[s.slotId] ?? '').trim().toUpperCase();
        const isCorrect = chosen === s.paragraphKey;
        if (isCorrect) correctCount++;
        else if (chosen && ['B', 'C', 'D'].includes(chosen)) swappedWrongCount++;
        results.push({
          slotId: s.slotId,
          position: s.expectedOrder,
          chosen: chosen || null,
          expected: s.paragraphKey,
          isCorrect,
          seamCue: s.seamCue,
        });
      }
      if (swappedWrongCount >= 2) {
        chainConflicts.push('检测到相邻两段互换引发的连锁错位，已合并为单次接缝诊断');
      }
    }

    const body = {
      attemptId: params.attemptId,
      kind: slotFix.kind,
      totalSlots: results.length,
      correctCount,
      chainConflicts,
      frozen: true,
      results,
    };

    await tx.execute(`UPDATE attempts SET status = 'submitted', frozen_snapshot_json = $1, submitted_at = $2 WHERE attempt_id = $3`, [JSON.stringify(body), now, params.attemptId]);

    if (scopedKey && params.actionId) {
      await tx.execute(
        `INSERT INTO action_idempotency
           (action_id, raw_action_id, endpoint, attempt_id, resource_key, status_code, response_json, created_at)
         VALUES ($1, $2, 'slot_check', $3, 'slots', 200, $4, $5)
         ON CONFLICT (action_id) DO NOTHING`,
        [scopedKey, params.actionId, params.attemptId, JSON.stringify(body), now],
      );
    }

    return { statusCode: 200, body };
  });
}
