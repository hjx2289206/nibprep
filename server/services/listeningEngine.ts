import { demoStore } from '../db/database.js';
import type { DbClient } from '../db/database.js';
import {
  ALL_LISTENING_FIXTURES,
  type ListeningCueSpec,
  type ListeningFixtureSegment,
  type ListeningQuestionSpec,
} from '../../shared/demo/regressionFixtures.js';
import { buildScopedActionKey } from '../db/database.js';
import {
  assertAttemptOwnsSegment,
  assertSegmentOwnsQuestion,
} from './attemptGuard.js';
import { recordLearningEvent } from './ai/skillUpdater.js';

export function getListeningSegmentById(segmentId: string): ListeningFixtureSegment | undefined {
  return ALL_LISTENING_FIXTURES.find((s) => s.segmentId === segmentId);
}

export function getListeningSegmentByPaperId(paperId: string): ListeningFixtureSegment | undefined {
  return ALL_LISTENING_FIXTURES.find((s) => s.paperId === paperId);
}

export function getListeningQuestion(
  segment: ListeningFixtureSegment,
  itemId: string,
): ListeningQuestionSpec | undefined {
  return segment.questions.find((q) => q.itemId === itemId);
}

export interface ListeningSnippetClip {
  clipId: string;
  startMs: number;
  endMs: number;
  cueIds: string[];
  evidenceCueIds: string[];
  singleCueOnly: boolean;
  replayButtonLabel: string;
}

export interface ListeningSnippetPlan {
  ready: boolean;
  notice?: string;
  clips: ListeningSnippetClip[];
}

export function computeListeningSnippet(
  segment: ListeningFixtureSegment,
  question: ListeningQuestionSpec,
): ListeningSnippetPlan {
  const [segStart, segEnd] = segment.rangeMs;
  const utterances = segment.cues.filter((c) => c.kind === 'utterance');

  if (!question.evidenceCueIds || question.evidenceCueIds.length === 0) {
    return {
      ready: false,
      notice: '本题片段待校对，可使用整段重听继续练习。',
      clips: [],
    };
  }

  const evidenceIndices: number[] = [];
  for (const eid of question.evidenceCueIds) {
    const idx = utterances.findIndex((u) => u.id === eid);
    if (idx === -1) {
      return {
        ready: false,
        notice: '本题片段待校对（缺少对齐字幕时间边界），请先整段重听。',
        clips: [],
      };
    }
    evidenceIndices.push(idx);
  }
  evidenceIndices.sort((a, b) => a - b);

  const rawClips: Array<{ startIdx: number; endIdx: number; evIndices: number[] }> = [];
  for (const evIdx of evidenceIndices) {
    const prev = rawClips[rawClips.length - 1];
    const desiredStart = Math.max(0, evIdx - 1);
    if (prev && desiredStart <= prev.endIdx) {
      prev.endIdx = Math.max(prev.endIdx, evIdx);
      if (!prev.evIndices.includes(evIdx)) prev.evIndices.push(evIdx);
    } else {
      rawClips.push({ startIdx: desiredStart, endIdx: evIdx, evIndices: [evIdx] });
    }
  }

  const clips: ListeningSnippetClip[] = rawClips.map((rc, i) => {
    const firstCue = utterances[rc.startIdx];
    const lastCue = utterances[rc.endIdx];
    const startMs = Math.max(segStart, firstCue.rangeMs[0]);
    const endMs = Math.min(segEnd, lastCue.rangeMs[1]);
    const cueIds = utterances.slice(rc.startIdx, rc.endIdx + 1).map((u) => u.id);
    const evCueIds = rc.evIndices.map((idx) => utterances[idx].id);
    const singleCueOnly = cueIds.length === 1;
    return {
      clipId: `${segment.segmentId}-${question.itemId}-clip-${i + 1}`,
      startMs,
      endMs,
      cueIds,
      evidenceCueIds: evCueIds,
      singleCueOnly,
      replayButtonLabel: singleCueOnly ? '再听这一句' : '再听这两句',
    };
  });

  return { ready: true, clips };
}

export function validateListeningSegment(segment: ListeningFixtureSegment): {
  segmentId: string;
  canBlindPlay: boolean;
  canSyncSubtitles: boolean;
  canFullHints: boolean;
  issues: string[];
} {
  const issues: string[] = [];
  const [segStart, segEnd] = segment.rangeMs;
  if (segEnd <= segStart) issues.push('invalid_segment_range');

  const cueMap = new Map<string, ListeningCueSpec>();
  let lastStart = -1;
  for (const c of segment.cues) {
    cueMap.set(c.id, c);
    if (c.rangeMs[0] < segStart || c.rangeMs[1] > segEnd || c.rangeMs[1] <= c.rangeMs[0]) {
      issues.push(`cue_out_of_bounds:${c.id}`);
    }
    if (c.rangeMs[0] < lastStart) {
      issues.push(`cue_non_monotonic:${c.id}`);
    }
    lastStart = c.rangeMs[0];
  }

  for (const q of segment.questions) {
    if (!q.spokenCueId || !cueMap.has(q.spokenCueId)) {
      issues.push(`missing_spoken_question:${q.itemId}`);
    }
    if (!q.evidenceCueIds.length || q.evidenceCueIds.some((eid) => !cueMap.has(eid))) {
      issues.push(`missing_or_mismatched_evidence:${q.itemId}`);
    }
  }

  const canBlindPlay = !issues.some((i) => i.startsWith('invalid_segment') || i.startsWith('missing_spoken_question'));
  const canSyncSubtitles = canBlindPlay && !issues.some((i) => i.startsWith('cue_'));
  const canFullHints = canSyncSubtitles && !issues.some((i) => i.startsWith('missing_or_mismatched_evidence'));

  return { segmentId: segment.segmentId, canBlindPlay, canSyncSubtitles, canFullHints, issues };
}

async function ensureSegmentAttemptRow(
  db: DbClient,
  attemptId: string,
  segmentId: string,
  now: string,
): Promise<Record<string, unknown>> {
  await db.execute(`INSERT INTO segment_attempts
      (segment_attempt_id, attempt_id, segment_id, play_position_ms, play_round, subtitles_enabled, seen_cue_ids_json, snippet_replays_json, updated_at)
     VALUES ($1, $2, $3, 0, 1, 0, '[]', '[]', $4) ON CONFLICT DO NOTHING`, [`segatt-${attemptId}-${segmentId}`, attemptId, segmentId, now]);

  return await db.queryOne(`SELECT * FROM segment_attempts WHERE attempt_id = $1 AND segment_id = $2`, [attemptId, segmentId]) as Record<string, unknown>;
}

async function captureFirstPassSnapshotIfNeeded(
  db: DbClient,
  attemptId: string,
  segment: ListeningFixtureSegment,
  segAttempt: Record<string, unknown>,
  now: string,
): Promise<Record<string, string | null>> {
  if (segAttempt.first_pass_snapshot_json) {
    return JSON.parse(String(segAttempt.first_pass_snapshot_json));
  }
  const itemIds = segment.questions.map((q) => q.itemId);
  const rows = await db.query(
    `SELECT item_id, draft_answer, first_independent_answer FROM attempt_item_states
      WHERE attempt_id = $1 AND item_id = ANY($2::text[])`,
    [attemptId, itemIds],
  ) as Array<{ item_id: string; draft_answer: string | null; first_independent_answer: string | null }>;
  const stateById = new Map(rows.map((row) => [String(row.item_id), row]));
  const snapshot: Record<string, string | null> = {};
  const updateIds: string[] = [];
  const updateAnswers: string[] = [];
  for (const q of segment.questions) {
    const st = stateById.get(q.itemId);
    const ans = st?.first_independent_answer ?? st?.draft_answer ?? null;
    snapshot[q.itemId] = ans;
    if (ans !== null) {
      updateIds.push(q.itemId);
      updateAnswers.push(String(ans));
    }
  }
  if (updateIds.length > 0) {
    await db.execute(
      `UPDATE attempt_item_states s
          SET first_independent_answer = COALESCE(s.first_independent_answer, x.ans),
              updated_at = $3
         FROM unnest($1::text[], $2::text[]) AS x(item_id, ans)
        WHERE s.attempt_id = $4 AND s.item_id = x.item_id`,
      [updateIds, updateAnswers, now, attemptId],
    );
  }
  await db.execute(`UPDATE segment_attempts SET first_pass_snapshot_json = $1, updated_at = $2
     WHERE attempt_id = $3 AND segment_id = $4`, [JSON.stringify(snapshot), now, attemptId, segment.segmentId]);
  return snapshot;
}

export async function enableSegmentSubtitles(params: {
  db: DbClient;
  attemptId: string;
  segmentId: string;
  playPositionMs?: number;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return await params.db.withTransaction(async (tx) => {
    const owned = await assertAttemptOwnsSegment(tx, params.attemptId, params.segmentId, {
      disallowExamMode: true,
      examErrorCode: 'EXAM_MODE_SUBTITLES_BLOCKED',
    });
    if (!owned.ok) return { statusCode: owned.statusCode, body: owned.body };
    const { segment } = owned.value;

    const now = new Date().toISOString();
    const segAttempt = await ensureSegmentAttemptRow(tx, params.attemptId, params.segmentId, now);
    const snapshot = await captureFirstPassSnapshotIfNeeded(tx, params.attemptId, segment, segAttempt, now);

    await tx.execute(`UPDATE segment_attempts
         SET subtitles_enabled = 1,
             subtitles_enabled_at = COALESCE(subtitles_enabled_at, $1),
             play_position_ms = COALESCE($2, play_position_ms),
             updated_at = $3
         WHERE attempt_id = $4 AND segment_id = $5`, [now, params.playPositionMs ?? null, now, params.attemptId, params.segmentId]);

    return {
      statusCode: 200,
      body: {
        attemptId: params.attemptId,
        segmentId: params.segmentId,
        subtitlesEnabled: true,
        firstPassSnapshot: snapshot,
        cues: segment.cues.map((c) => ({
          id: c.id,
          sentenceId: c.sentenceId,
          kind: c.kind,
          speaker: c.speaker,
          rangeMs: c.rangeMs,
          text: c.text,
        })),
      },
    };
  });
}

export function buildListeningQuestionHintView(
  segment: ListeningFixtureSegment,
  question: ListeningQuestionSpec,
  subtitlesEnabled: boolean,
  hintLevel: number,
  isChecked: boolean,
) {
  const effectiveLevel = Math.max(hintLevel, subtitlesEnabled ? 1 : 0);
  const view: Record<string, unknown> = {
    itemId: question.itemId,
    hintLevel: effectiveLevel,
    maxHintLevel: 4,
    subtitlesEnabled,
  };

  if (effectiveLevel >= 2) {
    view.evidenceCueIds = question.evidenceCueIds;
    const firstEvCue = segment.cues.find((c) => c.id === question.evidenceCueIds[0]);
    view.evidenceStartMs = firstEvCue?.rangeMs[0] ?? 0;
  }

  if (effectiveLevel >= 3) {
    view.snippetPlan = computeListeningSnippet(segment, question);
  }

  if (effectiveLevel >= 4 || isChecked) {
    const spokenCue = segment.cues.find((c) => c.id === question.spokenCueId);
    const evCues = segment.cues.filter((c) => question.evidenceCueIds.includes(c.id));
    view.revealed = {
      answer: question.answer,
      spokenQuestion: spokenCue?.text ?? '',
      evidenceCueIds: question.evidenceCueIds,
      evidenceTimeRangesMs: evCues.map((c) => c.rangeMs),
      optionsAnalysis: question.options,
      reviewedExplanationZh: question.reviewedExplanationZh,
    };
  }

  return view;
}

export async function advanceListeningHint(params: {
  db: DbClient;
  attemptId: string;
  segmentId: string;
  itemId: string;
  expectedLevel: number;
  actionId: string;
  playPositionMs?: number;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return await params.db.withTransaction(async (tx) => {
    // P0-1: ALWAYS validate attempt, mode, segment & question ownership BEFORE checking idempotency cache!
    const owned = await assertAttemptOwnsSegment(tx, params.attemptId, params.segmentId, {
      disallowExamMode: true,
      examErrorCode: 'EXAM_MODE_HINT_BLOCKED',
    });
    if (!owned.ok) return { statusCode: owned.statusCode, body: owned.body };
    const { attempt, segment } = owned.value;
    if (attempt.status !== 'in_progress') {
      return {
        statusCode: 409,
        body: {
          error: attempt.status === 'submitted' ? 'ATTEMPT_ALREADY_SUBMITTED' : 'ATTEMPT_ABORTED',
          message: '会话已结束，无法继续推进听力提示。',
        },
      };
    }

    const qRes = assertSegmentOwnsQuestion(segment, params.itemId);
    if (!qRes.ok) return { statusCode: qRes.statusCode, body: qRes.body };
    const question = qRes.value;

    const scopedKey = buildScopedActionKey(
      'listening_hint',
      params.attemptId,
      `${params.segmentId}:${params.itemId}`,
      params.actionId,
    );
    const cached = await tx.queryOne(`SELECT status_code, response_json FROM action_idempotency WHERE action_id = $1`, [scopedKey]) as { status_code: number; response_json: string } | undefined;
    if (cached) {
      return {
        statusCode: cached.status_code,
        body: { ...JSON.parse(cached.response_json), idempotentReplay: true },
      };
    }

    const now = new Date().toISOString();
    const existingSeg = await tx.queryOne(`SELECT * FROM segment_attempts WHERE attempt_id = $1 AND segment_id = $2`, [params.attemptId, params.segmentId]) as Record<string, unknown> | undefined;
    const subtitlesAlreadyOn = Number(existingSeg?.subtitles_enabled ?? 0) === 1;

    const existingState = await tx.queryOne(`SELECT * FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [params.attemptId, params.itemId]) as Record<string, unknown> | undefined;
    const state: Record<string, unknown> = existingState ?? {
      hint_level: 0,
      draft_answer: null,
      pre_reveal_answer: null,
      first_aid_type: 'none',
      revealed_at: null,
      checked_at: null,
    };

    const effectiveCurrentLevel = Math.max(Number(state.hint_level), subtitlesAlreadyOn ? 1 : 0);

    if (params.expectedLevel !== effectiveCurrentLevel) {
      return {
        statusCode: 409,
        body: {
          error: 'HINT_LEVEL_CONFLICT',
          currentLevel: effectiveCurrentLevel,
          expectedLevel: params.expectedLevel,
          message: '当前题提示层已变更，阻止越级推进。',
        },
      };
    }

    if (!existingState) {
      await tx.execute(`INSERT INTO attempt_item_states (attempt_id, item_id, updated_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [params.attemptId, params.itemId, now]);
    }
    const segAttempt = existingSeg ?? await ensureSegmentAttemptRow(tx, params.attemptId, params.segmentId, now);
    const snapshot = await captureFirstPassSnapshotIfNeeded(tx, params.attemptId, segment, segAttempt, now);

    const nextLevel = Math.min(4, effectiveCurrentLevel + 1);

    if (nextLevel >= 1 && !subtitlesAlreadyOn) {
      await tx.execute(`UPDATE segment_attempts
           SET subtitles_enabled = 1, subtitles_enabled_at = COALESCE(subtitles_enabled_at, $1), updated_at = $2
           WHERE attempt_id = $3 AND segment_id = $4`, [now, now, params.attemptId, params.segmentId]);
    }

    let exposedCueIds: string[] = [];
    if (nextLevel === 2) {
      exposedCueIds = question.evidenceCueIds;
    } else if (nextLevel === 3) {
      const plan = computeListeningSnippet(segment, question);
      exposedCueIds = plan.clips.flatMap((c) => c.cueIds);
      const prevReplays = JSON.parse(String(segAttempt.snippet_replays_json || '[]')) as unknown[];
      prevReplays.push({
        itemId: params.itemId,
        clips: plan.clips.map((c) => ({ clipId: c.clipId, startMs: c.startMs, endMs: c.endMs })),
        beforeAnswer: state.draft_answer ?? null,
        at: now,
      });
      await tx.execute(`UPDATE segment_attempts SET snippet_replays_json = $1, updated_at = $2 WHERE attempt_id = $3 AND segment_id = $4`, [JSON.stringify(prevReplays), now, params.attemptId, params.segmentId]);
    }

    const relatedSiblingIds: string[] = [];
    if (exposedCueIds.length > 0) {
      const exposedSet = new Set(exposedCueIds);
      const relatedBeforeBlind: number[] = [];
      for (const otherQ of segment.questions) {
        if (otherQ.itemId === question.itemId) continue;
        if (otherQ.evidenceCueIds.some((eid) => exposedSet.has(eid))) {
          relatedSiblingIds.push(otherQ.itemId);
          const hadBlind = snapshot[otherQ.itemId] !== null && snapshot[otherQ.itemId] !== undefined;
          relatedBeforeBlind.push(hadBlind ? 1 : 0);
        }
      }
      if (relatedSiblingIds.length > 0) {
        await tx.execute(
          `INSERT INTO attempt_item_states (attempt_id, item_id, updated_at)
           SELECT $1, x.item_id, $2 FROM unnest($3::text[]) AS x(item_id)
           ON CONFLICT DO NOTHING`,
          [params.attemptId, now, relatedSiblingIds],
        );
        await tx.execute(
          `UPDATE attempt_item_states s
              SET seen_related_evidence = 1,
                  seen_related_evidence_before_blind =
                    CASE WHEN x.had_blind = 0 THEN 1 ELSE s.seen_related_evidence_before_blind END,
                  updated_at = $3
             FROM unnest($1::text[], $2::int[]) AS x(item_id, had_blind)
            WHERE s.attempt_id = $4 AND s.item_id = x.item_id`,
          [relatedSiblingIds, relatedBeforeBlind, now, params.attemptId],
        );
      }
    }

    const firstAidType =
      String(state.first_aid_type) === 'none'
        ? nextLevel === 1
          ? 'hint_1'
          : nextLevel === 2
            ? 'hint_2'
            : nextLevel === 3
              ? 'listening_snippet'
              : 'revealed'
        : String(state.first_aid_type);

    const revealedAt =
      nextLevel >= 4 ? String(state.revealed_at ?? now) : (state.revealed_at as string | null);

    // P1-1: Snapshot exact pre_reveal_answer at the moment Step 4 reveals the answer,
    // so pre-reveal self-correction (B -> C before Step 4) is distinguished from post-reveal revision!
    const preRevealAnswer =
      nextLevel >= 4
        ? state.pre_reveal_answer !== null
          ? String(state.pre_reveal_answer)
          : (state.draft_answer as string | null)
        : (state.pre_reveal_answer as string | null);

    await tx.execute(`UPDATE attempt_item_states
         SET hint_level = $1,
             pre_reveal_answer = $2,
             first_aid_type = $3,
             revealed_at = $4,
             version = version + 1,
             updated_at = $5
         WHERE attempt_id = $6 AND item_id = $7`, [nextLevel, preRevealAnswer, firstAidType, revealedAt, now, params.attemptId, params.itemId]);

    const hintView = buildListeningQuestionHintView(
      segment,
      question,
      true,
      nextLevel,
      Boolean(state.checked_at),
    );

    const responseBody: Record<string, unknown> = {
      attemptId: params.attemptId,
      segmentId: params.segmentId,
      itemId: params.itemId,
      previousLevel: effectiveCurrentLevel,
      currentLevel: nextLevel,
      firstAidType,
      preservedDraftAnswer: state.draft_answer ?? null,
      relatedSiblingMarked: relatedSiblingIds,
      hint: hintView,
    };

    if (nextLevel === 1) {
      responseBody.cues = segment.cues;
    }

    await tx.execute(`INSERT INTO action_idempotency (action_id, raw_action_id, endpoint, attempt_id, resource_key, status_code, response_json, created_at)
         VALUES ($1, $2, 'listening_hint', $3, $4, 200, $5, $6)`, [scopedKey, params.actionId, params.attemptId, `${params.segmentId}:${params.itemId}`, JSON.stringify(responseBody), now]);

    return { statusCode: 200, body: responseBody };
  });
}

export async function recordSnippetReplay(params: {
  db: DbClient;
  attemptId: string;
  segmentId: string;
  itemId: string;
  clipId: string;
  startMs: number;
  endMs: number;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return await params.db.withTransaction(async (tx) => {
    const owned = await assertAttemptOwnsSegment(tx, params.attemptId, params.segmentId, {
      disallowExamMode: true,
      examErrorCode: 'EXAM_MODE_SNIPPET_BLOCKED',
    });
    if (!owned.ok) return { statusCode: owned.statusCode, body: owned.body };
    const { segment } = owned.value;

    const qRes = assertSegmentOwnsQuestion(segment, params.itemId);
    if (!qRes.ok) return { statusCode: qRes.statusCode, body: qRes.body };
    const question = qRes.value;

    const state = await tx.queryOne(`SELECT draft_answer, hint_level, checked_at FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [params.attemptId, params.itemId]) as
      | { draft_answer: string | null; hint_level: number; checked_at: string | null }
      | undefined;
    const segState = await tx.queryOne(`SELECT checked_at FROM segment_attempts WHERE attempt_id = $1 AND segment_id = $2`, [params.attemptId, params.segmentId]) as { checked_at: string | null } | undefined;

    const currentHintLevel = Number(state?.hint_level ?? 0);
    const isPostCheckReview = Boolean(state?.checked_at || segState?.checked_at);

    if (currentHintLevel < 3 && !isPostCheckReview) {
      return {
        statusCode: 403,
        body: {
          error: 'SNIPPET_REPLAY_NOT_UNLOCKED',
          currentLevel: currentHintLevel,
          message: '尚未解锁第 3 层「听答案句」，禁止直接记录或调用局部回放。',
        },
      };
    }

    const plan = computeListeningSnippet(segment, question);
    const matchedClip = plan.clips.find(
      (c) =>
        c.clipId === params.clipId &&
        params.startMs >= c.startMs &&
        params.endMs <= c.endMs &&
        params.endMs > params.startMs,
    );
    if (!matchedClip) {
      return {
        statusCode: 400,
        body: {
          error: 'INVALID_SNIPPET_RANGE',
          message: '回放区间与本题已核准的答案句片段不匹配。',
        },
      };
    }

    const now = new Date().toISOString();
    const segAttempt = await ensureSegmentAttemptRow(tx, params.attemptId, params.segmentId, now);
    const replays = JSON.parse(String(segAttempt.snippet_replays_json || '[]')) as Array<Record<string, unknown>>;

    replays.push({
      itemId: params.itemId,
      clipId: params.clipId,
      startMs: params.startMs,
      endMs: params.endMs,
      beforeAnswer: state?.draft_answer ?? null,
      at: now,
    });

    await tx.execute(`UPDATE segment_attempts SET snippet_replays_json = $1, updated_at = $2 WHERE attempt_id = $3 AND segment_id = $4`, [JSON.stringify(replays), now, params.attemptId, params.segmentId]);

    const countForItem = replays.filter((r) => r.itemId === params.itemId).length;
    return {
      statusCode: 200,
      body: {
        ok: true,
        itemId: params.itemId,
        hintLevel: currentHintLevel,
        replayCount: countForItem,
      },
    };
  });
}

export async function recordSegmentProgress(params: {
  db: DbClient;
  attemptId: string;
  segmentId: string;
  playPositionMs?: number;
  playRound?: number;
  seenCueIds?: string[];
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return await params.db.withTransaction(async (tx) => {
    const owned = await assertAttemptOwnsSegment(tx, params.attemptId, params.segmentId);
    if (!owned.ok) return { statusCode: owned.statusCode, body: owned.body };

    const now = new Date().toISOString();
    await ensureSegmentAttemptRow(tx, params.attemptId, params.segmentId, now);
    await tx.execute(`UPDATE segment_attempts
         SET play_position_ms = COALESCE($1, play_position_ms),
             play_round = COALESCE($2, play_round),
             seen_cue_ids_json = COALESCE($3, seen_cue_ids_json),
             updated_at = $4
         WHERE attempt_id = $5 AND segment_id = $6`, [params.playPositionMs ?? null, params.playRound ?? null, params.seenCueIds ? JSON.stringify(params.seenCueIds) : null, now, params.attemptId, params.segmentId]);
    return { statusCode: 200, body: { ok: true } };
  });
}

export async function checkListeningSegment(params: {
  db: DbClient;
  attemptId: string;
  segmentId: string;
  actionId?: string;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  return await params.db.withTransaction(async (tx) => {
    // P0-1: Validate attempt, mode, and segment ownership BEFORE checking idempotency cache!
    const owned = await assertAttemptOwnsSegment(tx, params.attemptId, params.segmentId, {
      disallowExamMode: true,
      examErrorCode: 'EXAM_MODE_CHECK_BLOCKED',
    });
    if (!owned.ok) return { statusCode: owned.statusCode, body: owned.body };
    const { attempt, segment } = owned.value;
    if (attempt.status !== 'in_progress') {
      return {
        statusCode: 409,
        body: {
          error: attempt.status === 'submitted' ? 'ATTEMPT_ALREADY_SUBMITTED' : 'ATTEMPT_ABORTED',
          message: '会话已结束，无法核对本段。',
        },
      };
    }

    const scopedKey = params.actionId
      ? buildScopedActionKey('segment_check', params.attemptId, params.segmentId, params.actionId)
      : null;
    if (scopedKey) {
      const cached = await tx.queryOne(`SELECT status_code, response_json FROM action_idempotency WHERE action_id = $1`, [scopedKey]) as { status_code: number; response_json: string } | undefined;
      if (cached) {
        return { statusCode: cached.status_code, body: JSON.parse(cached.response_json) };
      }
    }

    const now = new Date().toISOString();
    const segAttempt = await ensureSegmentAttemptRow(tx, params.attemptId, params.segmentId, now);

    if (segAttempt.checked_at && segAttempt.frozen_check_result_json) {
      const frozen = JSON.parse(String(segAttempt.frozen_check_result_json)) as Record<string, unknown>;
      return { statusCode: 200, body: { ...frozen, alreadyChecked: true } };
    }

    const subtitlesEnabled = Number(segAttempt.subtitles_enabled) === 1;
    const firstPassSnapshot = segAttempt.first_pass_snapshot_json
      ? (JSON.parse(String(segAttempt.first_pass_snapshot_json)) as Record<string, string | null>)
      : {};

    const results: Array<Record<string, unknown>> = [];
    const skillTrendRecorded = new Set<string>();
    let correctCount = 0;
    let blindCorrectCount = 0;
    let blindAnsweredCount = 0;
    let aidHelpedCorrectCount = 0;
    let unansweredCount = 0;

    const itemIds = segment.questions.map((q) => q.itemId);
    await tx.execute(
      `INSERT INTO attempt_item_states (attempt_id, item_id, updated_at)
       SELECT $1, x.item_id, $2 FROM unnest($3::text[]) AS x(item_id)
       ON CONFLICT DO NOTHING`,
      [params.attemptId, now, itemIds],
    );
    const stateRows = await tx.query(
      `SELECT * FROM attempt_item_states WHERE attempt_id = $1 AND item_id = ANY($2::text[])`,
      [params.attemptId, itemIds],
    ) as Array<Record<string, unknown>>;
    const stateByItem = new Map(stateRows.map((row) => [String(row.item_id), row]));
    const updateItemIds: string[] = [];
    const updateBlindAnswers: Array<string | null> = [];
    const updateFrozenResults: string[] = [];
    const updateCorrect: number[] = [];
    const pendingLearningEvents: Array<{
      q: ListeningFixtureSegment['questions'][number];
      blindAnswer: string | null;
      independentCorrect: boolean | null;
      finalAnswer: string | null;
      finalCorrect: boolean;
      highestAidUsed: string;
      aidEffect: string;
    }> = [];

    for (const q of segment.questions) {
      const st: Record<string, unknown> = stateByItem.get(q.itemId) ?? {
        draft_answer: null,
        first_independent_answer: null,
        pre_reveal_answer: null,
        seen_related_evidence: 0,
        seen_related_evidence_before_blind: 0,
        revealed_at: null,
        hint_level: 0,
        checked_at: null,
      };

      const finalAnswer = (st.draft_answer as string | null) ?? null;
      const blindAnswer =
        st.first_independent_answer !== null
          ? String(st.first_independent_answer)
          : q.itemId in firstPassSnapshot
            ? firstPassSnapshot[q.itemId]
            : !subtitlesEnabled
              ? finalAnswer
              : null;

      const finalCorrect = finalAnswer === q.answer;
      const independentCorrect = blindAnswer === null ? null : blindAnswer === q.answer;
      if (finalCorrect) correctCount++;
      if (blindAnswer !== null) blindAnsweredCount++;
      if (independentCorrect === true) blindCorrectCount++;
      if (!finalAnswer) unansweredCount++;

      const seenRelated = Number(st.seen_related_evidence) === 1;
      const seenRelatedBeforeBlind = Number(st.seen_related_evidence_before_blind) === 1;
      const revealed = Boolean(st.revealed_at);
      const hintLevel = Math.max(Number(st.hint_level), subtitlesEnabled ? 1 : 0);

      const highestAidUsed = revealed
        ? 'revealed'
        : hintLevel >= 3
          ? 'snippet'
          : hintLevel === 2
            ? 'red_highlight'
            : subtitlesEnabled
              ? 'subtitles'
              : 'none';

      // P1-1: Use actual operation order via pre_reveal_answer!
      // If learner answered blind B -> corrected to C BEFORE Step 4 reveal -> then clicked Step 4,
      // preRevealAnswer is 'C' (changed BEFORE reveal), so aidEffect MUST be 'helped_correct'!
      const preRevealAnswer =
        revealed && st.pre_reveal_answer !== null
          ? String(st.pre_reveal_answer)
          : revealed
            ? null
            : finalAnswer;
      const changedAfterReveal = revealed && finalAnswer !== preRevealAnswer;

      let aidEffect: string;
      if (blindAnswer !== null) {
        if (changedAfterReveal) {
          aidEffect = 'post_reveal_revision';
        } else if (preRevealAnswer === blindAnswer) {
          aidEffect = 'none';
        } else if (independentCorrect === false && preRevealAnswer === q.answer) {
          aidEffect = 'helped_correct';
          aidHelpedCorrectCount++;
        } else if (independentCorrect === false && preRevealAnswer !== q.answer) {
          aidEffect = 'still_wrong_after_aid';
        } else {
          aidEffect = 'changed_correct_to_wrong';
        }
      } else if (!finalAnswer) {
        aidEffect = 'unanswered';
      } else if (revealed && preRevealAnswer === null) {
        aidEffect = 'post_reveal_only';
      } else if (changedAfterReveal) {
        aidEffect = 'post_reveal_revision';
      } else {
        aidEffect = 'answered_only_after_aid';
      }

      const attribution =
        blindAnswer !== null && !seenRelatedBeforeBlind
          ? aidEffect === 'none'
            ? 'independent_blind'
            : `blind_then_${aidEffect}`
          : seenRelated
            ? 'exposed_to_shared_evidence'
            : !finalAnswer
              ? 'unanswered'
              : revealed
                ? 'post_reveal_revision'
                : `answered_after_${highestAidUsed}`;

      const eligibleForIndependentTrend =
        blindAnswer !== null && !seenRelatedBeforeBlind && !skillTrendRecorded.has(q.skillId);

      const itemResult = {
        itemId: q.itemId,
        printedNo: q.printedNo,
        skillId: q.skillId,
        independentFirstAnswer: blindAnswer,
        independentCorrect,
        highestAidUsed,
        aidEffect,
        finalAnswer,
        finalCorrect,
        blindAnswer,
        correctAnswer: q.answer,
        isCorrect: finalCorrect,
        blindCorrect: independentCorrect === true,
        attribution,
        seenRelatedEvidence: seenRelated,
        seenRelatedEvidenceBeforeBlind: seenRelatedBeforeBlind,
        eligibleForIndependentTrend,
        hint: buildListeningQuestionHintView(segment, q, subtitlesEnabled, hintLevel, true),
      };

      updateItemIds.push(q.itemId);
      updateBlindAnswers.push(blindAnswer);
      updateFrozenResults.push(JSON.stringify(itemResult));
      updateCorrect.push(finalCorrect ? 1 : 0);

      if (eligibleForIndependentTrend) {
        skillTrendRecorded.add(q.skillId);
        pendingLearningEvents.push({
          q,
          blindAnswer,
          independentCorrect,
          finalAnswer,
          finalCorrect,
          highestAidUsed,
          aidEffect,
        });
      }

      results.push(itemResult);
    }

    if (updateItemIds.length > 0) {
      await tx.execute(
        `UPDATE attempt_item_states s
            SET first_independent_answer = COALESCE(s.first_independent_answer, x.blind),
                checked_at = COALESCE(s.checked_at, $3),
                frozen_check_result_json = COALESCE(s.frozen_check_result_json, x.frozen),
                is_correct = x.correct,
                updated_at = $3
           FROM unnest($1::text[], $2::text[], $4::text[], $5::int[]) AS x(item_id, blind, frozen, correct)
          WHERE s.attempt_id = $6 AND s.item_id = x.item_id`,
        [updateItemIds, updateBlindAnswers, now, updateFrozenResults, updateCorrect, params.attemptId],
      );
    }

    for (const pending of pendingLearningEvents) {
      const { q } = pending;
      await recordLearningEvent(segment.isFixture ? demoStore(tx) : tx, {
        eventId: `evt-seg-${params.attemptId}-${params.segmentId}-${q.skillId}`,
        userId: String(attempt.user_id),
        attemptId: params.attemptId,
        exam: String(attempt.exam),
        materialFingerprint: `${segment.paperId}:${segment.segmentId}`,
        skillId: q.skillId,
        eventType: 'listening_segment_checked',
        sourceKind: 'observed_fact',
        payload: {
          ...(segment.timelineVerified === false
            ? { timelineSource: 'auto_aligned', timelineVerified: false }
            : segment.timelineVerified === true
              ? { timelineSource: 'human_verified', timelineVerified: true }
              : {}),
          itemId: q.itemId,
          independentFirstAnswer: pending.blindAnswer,
          independentCorrect: pending.independentCorrect,
          isCorrect: pending.independentCorrect === true,
          finalAnswer: pending.finalAnswer,
          finalCorrect: pending.finalCorrect,
          highestAidUsed: pending.highestAidUsed,
          aidEffect: pending.aidEffect,
          firstAidType: pending.highestAidUsed === 'none' ? 'none' : pending.highestAidUsed,
          seenRelatedEvidenceBeforeBlind: false,
        },
      });
    }

    const responseBody = {
      attemptId: params.attemptId,
      segmentId: params.segmentId,
      checkedAt: now,
      frozen: true,
      totalQuestions: segment.questions.length,
      correctCount,
      blindAnsweredCount,
      blindCorrectCount,
      aidHelpedCorrectCount,
      unansweredCount,
      subtitlesEnabled,
      trendVotesRecorded: Array.from(skillTrendRecorded),
      results,
    };

    await tx.execute(`UPDATE segment_attempts
         SET checked_at = $1, frozen_check_result_json = $2, updated_at = $3
         WHERE attempt_id = $4 AND segment_id = $5`, [now, JSON.stringify(responseBody), now, params.attemptId, params.segmentId]);

    if (scopedKey && params.actionId) {
      await tx.execute(`INSERT INTO action_idempotency (action_id, raw_action_id, endpoint, attempt_id, resource_key, status_code, response_json, created_at)
           VALUES ($1, $2, 'segment_check', $3, $4, 200, $5, $6)`, [scopedKey, params.actionId, params.attemptId, params.segmentId, JSON.stringify(responseBody), now]);
    }

    return { statusCode: 200, body: responseBody };
  });
}
