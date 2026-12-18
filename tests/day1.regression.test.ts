import fs from 'node:fs';
import path from 'node:path';
import type { DbClient } from '../server/db/database.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.js';
import { createTestDb, verifyAllSchemaTablesPresent } from '../server/db/database.js';
import { importManifestIntoDb } from '../server/scripts/import-manifest.js';
import { findExactMatchesInPassage, buildHighlightSegments } from '../shared/textIndex.js';
import { QUESTION_TYPE_REGISTRY } from '../shared/questionTypes.js';
import { evaluateExamClock } from '../shared/examClock.js';
import { validateTutorOutput } from '../server/services/ai/guardrails.js';
import { FIXTURE_PARAGRAPH_MATCH } from './fixtures/regressionFixtures.js';
import { FIXTURE_CAREFUL_READING } from '../shared/demo/regressionFixtures.js';

async function countRows(db: DbClient, sql: string, ...params: string[]): Promise<number> {
  const row: unknown = await db.queryOne(sql, params);
  if (row && typeof row === 'object' && 'c' in row) return Number(row.c);
  return 0;
}

describe('InkPrep 2025 Day 1 Regression & Acceptance Suite', () => {
  let app: FastifyInstance;
  let db: Awaited<ReturnType<typeof createTestDb>>;

  beforeEach(async () => {
    db = await createTestDb();
    app = await buildApp({
      db,
      env: { ...process.env, LLM_API_KEY: '' }, // Explicitly test without API key for fallback marking
      autoImportManifest: true,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('verifies all required PostgreSQL tables, 19 independent question types, and 51 acceptance tracker cases', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.schema.missing).toEqual([]);
    expect(body.schema.missing).toEqual([]);
    expect(body.llm.configured).toBe(false);
    expect(body.llm.aiStatusDefault).toBe('fallback_unverified');
    expect(Object.keys(QUESTION_TYPE_REGISTRY)).toHaveLength(19);

    const tracker = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'tests/acceptance-tracker.json'), 'utf8'),
    );
    expect(tracker.total_cases).toBe(51);
    expect(tracker.cases).toHaveLength(51);
  });

  it('D01 & D02 & D06: imports untouched 2025 manifest (14 papers, 784 items, 100 priority audio), enforces 2025-only scope, and preserves order', async () => {
    const summaryRes = await app.inject({ method: 'GET', url: '/api/workbench/summary' });
    expect(summaryRes.statusCode).toBe(200);
    const summary = summaryRes.json();
    expect(summary.totals.paperCount).toBe(14);
    expect(summary.totals.positionCount).toBe(784);
    expect(summary.totals.priorityAudioVerifyCount).toBe(100);
    expect(summary.totals.examReadyPapers).toBe(0);

    // Check NETEM1-2025 actual_exam_date (M1: 2024-12-21 vs exam_year 2025)
    const netem1 = summary.papers.find((p: { paperId: string }) => p.paperId === 'NETEM1-2025');
    expect(netem1.examYear).toBe(2025);
    expect(netem1.actualExamDate).toBe('2024-12-21');

    // Check CET4 paper_order puts 0W first (1) and 0T last (57), not lexicographical 0T before 0W (M3)
    const detailRes = await app.inject({ method: 'GET', url: '/api/workbench/papers/CET4-2025-06-1' });
    const detail = detailRes.json();
    expect(detail.items[0].item_id).toBe('CET4-2025-06-1-0W');
    expect(detail.items[0].paper_order).toBe(1);
    expect(detail.items[56].item_id).toBe('CET4-2025-06-1-0T');
    expect(detail.items[56].paper_order).toBe(57);

    // D01: Reject non-2025 source import (e.g., 2026 Kaoyan held in Dec 2025)
    const badImport = await app.inject({
      method: 'POST',
      url: '/api/imports',
      payload: {
        paperId: 'NETEM1-2026',
        examYear: 2026,
        actualExamDate: '2025-12-20',
        sourceType: 'original_paper',
        sourceUrlOrPath: 'https://example.com/2026',
        sourceHash: 'abcdef1234567890',
      },
    });
    expect(badImport.statusCode).toBe(400);
    expect(badImport.json().error).toBe('NON_2025_SCOPE_REJECTED');

    // D02: Validate variant-3 paper cannot publish as full exam while audio/items pending
    const valRes = await app.inject({ method: 'POST', url: '/api/papers/CET4-2025-06-3/validate' });
    expect(valRes.statusCode).toBe(200);
    expect(valRes.json().examPublishable).toBe(false);
    expect(valRes.json().gaps.unverifiedAudioCount).toBe(25);

    // D06: Re-importing same manifest is idempotent
    const db = await createTestDb();
    const raw = fs.readFileSync(
      path.resolve(process.cwd(), 'data/manifest/InkPrep-2025-transcription-manifest.json'),
      'utf8',
    );
    const r1 = await importManifestIntoDb(db, raw);
    const r2 = await importManifestIntoDb(db, raw);
    expect(r1.itemsImported).toBe(784);
    expect(r2.itemsImported).toBe(784);
    expect((await verifyAllSchemaTablesPresent(db)).missing).toEqual([]);
    await db.close();
  });

  it('D04 & D06: material transcript revision enforces optimistic version lock and marks downstream items for recheck', async () => {
    const patch1 = await app.inject({
      method: 'PATCH',
      url: '/api/materials/CET4-2025-06-1-C1/transcript',
      payload: {
        expectedVersion: 0,
        contentJson: { paragraphs: [{ id: 'P1', text: 'Draft text v1' }] },
        reviewState: 'draft',
        editor: 'tester',
        reason: 'initial draft',
      },
    });
    expect(patch1.statusCode).toBe(200);
    expect(patch1.json().transcriptVersion).toBe(1);
    expect(patch1.json().downstreamNeedsRecheck).toHaveLength(5);

    // Stale expectedVersion rejected with 409
    const stalePatch = await app.inject({
      method: 'PATCH',
      url: '/api/materials/CET4-2025-06-1-C1/transcript',
      payload: {
        expectedVersion: 0,
        editor: 'tester',
        reason: 'stale overwrite attempt',
      },
    });
    expect(stalePatch.statusCode).toBe(409);
    expect(stalePatch.json().error).toBe('TRANSCRIPT_VERSION_CONFLICT');
  });

  it('R01 & R04: Q36 3-step progression (2 stem kws -> 4 exact passage hits -> C + evidence, no translation) & zero-hit Q37', async () => {
    // Direct algorithm check on §3.1 fixture
    const matches = findExactMatchesInPassage(FIXTURE_PARAGRAPH_MATCH.paragraphs, ['achieve', 'targets']);
    expect(matches.totalHits).toBe(4);
    expect(matches.hitsByKeyword).toEqual({ achieve: 2, targets: 2 });
    // Paragraph B ("achievements") must have 0 hits!
    expect(matches.matches.filter((m) => m.paragraphId === 'B')).toHaveLength(0);

    // Interval sweeper merges overlapping keyword & user underline cleanly
    const segs = buildHighlightSegments('achieve targets', [
      { start: 0, end: 7, layer: 'keyword', active: true },
      { start: 0, end: 15, layer: 'user' },
    ]);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toMatchObject({ text: 'achieve', hasKeyword: true, isActiveKeyword: true, hasUserUnderline: true });
    expect(segs[1]).toMatchObject({ text: ' targets', hasKeyword: false, hasUserUnderline: true });

    // Full API 3-step progression for Q36
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-CET4-MATCH-DEMO', mode: 'practice', exam: 'CET4' },
      })
    ).json();

    // Step 1: Stem keywords ONLY
    const h1 = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att.attemptId}/questions/match-36/hint`,
        payload: { expectedLevel: 0, actionId: 'r01-step-1' },
      })
    ).json();
    expect(h1.currentLevel).toBe(1);
    expect(h1.hint.stemKeywords).toHaveLength(2);
    expect(h1.hint.passageMatches).toBeUndefined();
    expect(h1.hint.revealed).toBeUndefined();

    // Step 2: Full passage exact 4 hits, still no answer
    const h2 = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att.attemptId}/questions/match-36/hint`,
        payload: { expectedLevel: 1, actionId: 'r01-step-2' },
      })
    ).json();
    expect(h2.currentLevel).toBe(2);
    expect(h2.hint.passageMatches.totalHits).toBe(4);
    expect(h2.hint.revealed).toBeUndefined();

    // Step 3: Reveal 36 -> C -> 第 1 句, allowTranslation=false
    const h3 = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att.attemptId}/questions/match-36/hint`,
        payload: { expectedLevel: 2, actionId: 'r01-step-3' },
      })
    ).json();
    expect(h3.currentLevel).toBe(3);
    expect(h3.hint.allowTranslation).toBe(false);
    expect(h3.hint.revealed.answer).toBe('C');
    expect(h3.hint.revealed.evidenceLocationLabel).toBe('36 → C → 第 1 句');

    // R04: Zero-hit question Q37
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/questions/match-37/hint`,
      payload: { expectedLevel: 0, actionId: 'r04-37-1' },
    });
    const q37h2 = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att.attemptId}/questions/match-37/hint`,
        payload: { expectedLevel: 1, actionId: 'r04-37-2' },
      })
    ).json();
    expect(q37h2.hint.passageMatches.totalHits).toBe(0);
    expect(q37h2.hint.zeroHitNotice).toContain('全文没有完全相同的词');
    expect(q37h2.hint.zeroHitExclusionTip).toBeTruthy();
  });

  it('R02 & R03: independent per-question hint levels across reload, personal underlines preserved, double-click/stale CAS blocked', async () => {
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-CET4-MATCH-DEMO', mode: 'practice', exam: 'CET4' },
      })
    ).json();

    // Save personal underline on C.1
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: {
        strokes: [
          {
            strokeId: 'st-c1',
            anchorType: 'reading_range',
            anchorId: 'C.1',
            tool: 'pen',
            color: '#2563eb',
            points: [{ start: 0, end: 12 }],
          },
        ],
      },
    });

    // Advance Q36 to level 1
    const first = await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/questions/match-36/hint`,
      payload: { expectedLevel: 0, actionId: 'dup-action-1' },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().currentLevel).toBe(1);

    // R03: Exact duplicate actionId replays level 1 (does NOT jump to level 2)
    const replay = await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/questions/match-36/hint`,
      payload: { expectedLevel: 0, actionId: 'dup-action-1' },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().currentLevel).toBe(1);
    expect(replay.json().idempotentReplay).toBe(true);

    // R03: New actionId with stale expectedLevel=0 gets 409 conflict
    const stale = await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/questions/match-36/hint`,
      payload: { expectedLevel: 0, actionId: 'new-action-stale' },
    });
    expect(stale.statusCode).toBe(409);

    // R02: Reload attempt -> Q36 stays at level 1, Q37 stays untouched at level 0, underline preserved
    const restored = (await app.inject({ method: 'GET', url: `/api/attempts/${att.attemptId}` })).json();
    const q36 = restored.questions.find((q: { itemId: string }) => q.itemId === 'match-36');
    const q37 = restored.questions.find((q: { itemId: string }) => q.itemId === 'match-37');
    expect(q36.hintLevel).toBe(1);
    expect(q37.hintLevel).toBe(0);
    expect(restored.strokes).toHaveLength(1);
    expect(restored.strokes[0].strokeId).toBe('st-c1');
  });

  it('R05 & S01: careful reading distractor check + strict separation of independent, aided, and post-reveal attempts', async () => {
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-CET4-READING-DEMO', mode: 'practice', exam: 'CET4' },
      })
    ).json();

    // R05: Choose misleading fact A ("To attract more tourists.") and check
    const chk = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att.attemptId}/questions/reading-46/check`,
        payload: { selectedAnswer: 'A', actionId: 'r05-check' },
      })
    ).json();
    expect(chk.isCorrect).toBe(false);
    expect(chk.correctAnswer).toBe('B');
    expect(chk.firstAidType).toBe('none');
    expect(chk.countedAsIndependent).toBe(true);
    expect(chk.hint.revealed.evidenceLocationLabel).toBe('第 2 段第 2 句');
    expect(chk.hint.revealed.optionsAnalysis).toHaveLength(4);

    // S01: Reveal first, then submit correct answer -> NEVER counts as independent
    const att2 = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-CET4-READING-DEMO', mode: 'practice', exam: 'CET4' },
      })
    ).json();
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att2.attemptId}/questions/reading-46/hint`,
      payload: { expectedLevel: 0, actionId: 's01-1' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att2.attemptId}/questions/reading-46/hint`,
      payload: { expectedLevel: 1, actionId: 's01-2' },
    });
    const atLevel3 = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att2.attemptId}/questions/reading-46/hint`,
        payload: { expectedLevel: 2, actionId: 's01-3' },
      })
    ).json();
    expect(atLevel3.currentLevel).toBe(3);
    expect(atLevel3.hint.revealed).toBeUndefined();
    expect(atLevel3.hint.paraphrases.length).toBeGreaterThan(0);
    const atLevel4 = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att2.attemptId}/questions/reading-46/hint`,
        payload: { expectedLevel: 3, actionId: 's01-4' },
      })
    ).json();
    expect(atLevel4.currentLevel).toBe(4);
    expect(atLevel4.hint.revealed.answer).toBe('B');
    const afterReveal = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att2.attemptId}/questions/reading-46/check`,
        payload: { selectedAnswer: 'B', actionId: 's01-post-reveal-check' },
      })
    ).json();
    expect(afterReveal.firstAidType).toBe('revealed');
    expect(afterReveal.countedAsIndependent).toBe(false);
  });

  it('R06: CET4 careful reading 4-step flow, L3 paraphrase guard, L4 draft checkResult, and empty-answer reveal', async () => {
    const paperId = 'FIXTURE-CET4-READING-DEMO';
    const itemId = 'reading-46';
    const question = FIXTURE_CAREFUL_READING.questions[0];
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId, mode: 'practice', exam: 'CET4' },
      })
    ).json();
    const attemptId = att.attemptId as string;
    const draft = await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${attemptId}/draft`,
      payload: { itemId, selectedAnswer: 'A' },
    });
    expect(draft.statusCode).toBe(200);

    const step = (expectedLevel: number, actionId: string) =>
      app.inject({
        method: 'POST',
        url: `/api/attempts/${attemptId}/questions/${itemId}/hint`,
        payload: { expectedLevel, actionId },
      });

    const h1 = (await step(0, 'r06-h1')).json();
    expect(h1.currentLevel).toBe(1);
    expect(h1.hint.maxHintLevel).toBe(4);
    expect(h1.hint.stemKeywords).toHaveLength(question.keywords.length);
    expect(h1.hint.passageMatches).toBeUndefined();
    expect(h1.hint.paraphrases).toBeUndefined();
    expect(h1.hint.revealed).toBeUndefined();
    expect(h1.checkResult).toBeUndefined();

    const h2 = (await step(1, 'r06-h2')).json();
    expect(h2.currentLevel).toBe(2);
    expect(h2.hint.passageMatches).toBeDefined();
    expect(h2.hint.paraphrases).toBeUndefined();
    expect(h2.hint.revealed).toBeUndefined();
    expect(h2.checkResult).toBeUndefined();

    const h3 = (await step(2, 'r06-h3')).json();
    expect(h3.currentLevel).toBe(3);
    expect(h3.hint.revealed).toBeUndefined();
    expect(h3.checkResult).toBeUndefined();
    expect(Array.isArray(h3.hint.paraphrases)).toBe(true);
    expect(h3.hint.paraphrases.length).toBeGreaterThan(0);
    for (const entry of h3.hint.paraphrases) {
      expect(typeof entry.phrase).toBe('string');
      expect(typeof entry.equivalent).toBe('string');
      expect(typeof entry.note).toBe('string');
      expect(entry.phrase.length).toBeGreaterThan(0);
      expect(entry.equivalent.length).toBeGreaterThan(0);
      expect(entry.note.length).toBeGreaterThan(0);
    }
    const l3Json = JSON.stringify(h3.hint.paraphrases);
    expect(l3Json).not.toMatch(/(^|[^A-Za-z])[A-D](?![A-Za-z])/);
    expect(l3Json).not.toContain(question.evidenceExcerpt);
    expect(l3Json).not.toContain(question.evidenceLocationLabel);
    for (const sentenceId of question.evidenceSentenceIds) {
      expect(l3Json).not.toContain(sentenceId);
    }

    const h4 = (await step(3, 'r06-h4')).json();
    expect(h4.currentLevel).toBe(4);
    expect(h4.hint.revealed).toMatchObject({
      answer: 'B',
      evidenceLocationLabel: question.evidenceLocationLabel,
      evidenceSentenceIds: question.evidenceSentenceIds,
    });
    expect(h4.hint.revealed.optionsAnalysis).toHaveLength(4);
    expect(h4.hint.revealed.reviewedExplanationZh).toContain('故答案为 B');
    expect(h4.preservedDraftAnswer).toBe('A');
    expect(h4.checkResult).toMatchObject({
      attemptId,
      itemId,
      selectedAnswer: 'A',
      correctAnswer: 'B',
      isCorrect: false,
      firstAidType: 'revealed',
      countedAsIndependent: false,
      frozen: true,
    });
    expect(h4.checkResult.hint.revealed.answer).toBe('B');

    const revisionCountAfterReveal = await countRows(
      db,
      `SELECT COUNT(*) AS c FROM answer_revisions WHERE attempt_id = $1 AND item_id = $2`,
      attemptId,
      itemId,
    );
    const stateVersionAfterRevealRow: unknown = await db.queryOne(`SELECT version FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [attemptId, itemId]);
    const stateVersionAfterReveal =
      stateVersionAfterRevealRow && typeof stateVersionAfterRevealRow === 'object' && 'version' in stateVersionAfterRevealRow
        ? Number(stateVersionAfterRevealRow.version)
        : -1;
    const replay = (await step(3, 'r06-h4')).json();
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.checkResult).toEqual(h4.checkResult);
    expect(
      await countRows(
        db,
        `SELECT COUNT(*) AS c FROM answer_revisions WHERE attempt_id = $1 AND item_id = $2`,
        attemptId,
        itemId,
      ),
    ).toBe(revisionCountAfterReveal);
    const stateVersionAfterReplayRow: unknown = await db.queryOne(`SELECT version FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [attemptId, itemId]);
    expect(
      stateVersionAfterReplayRow &&
        typeof stateVersionAfterReplayRow === 'object' &&
        'version' in stateVersionAfterReplayRow
        ? Number(stateVersionAfterReplayRow.version)
        : -1,
    ).toBe(stateVersionAfterReveal);

    const restored = (await app.inject({ method: 'GET', url: `/api/attempts/${attemptId}` })).json();
    const restoredQ46 = restored.questions.find((q: { itemId: string }) => q.itemId === itemId);
    expect(restoredQ46).toMatchObject({
      hintLevel: 4,
      isChecked: true,
      isCorrect: false,
      draftAnswer: 'A',
      correctionAnswer: null,
      firstAidType: 'revealed',
    });
    expect(restoredQ46.hint.revealed.answer).toBe('B');
    expect(restoredQ46.hint.paraphrases.length).toBeGreaterThan(0);

    const recheck = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${attemptId}/questions/${itemId}/check`,
        payload: { selectedAnswer: 'B', actionId: 'r06-recheck' },
      })
    ).json();
    expect(recheck).toMatchObject({
      alreadyChecked: true,
      selectedAnswer: 'A',
      correctAnswer: 'B',
      isCorrect: false,
      frozen: true,
    });
    const bulkAfterReveal = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${attemptId}/reading/check`,
        payload: {
          materialId: FIXTURE_CAREFUL_READING.materialId,
          answers: { [itemId]: 'B' },
          actionId: 'r06-bulk',
        },
      })
    ).json();
    expect(bulkAfterReveal.results[0]).toMatchObject({
      alreadyChecked: true,
      selectedAnswer: 'A',
      isCorrect: false,
      frozen: true,
    });

    // Empty answer at L4: reveal only, never auto-fill or freeze a check.
    const emptyAtt = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId, mode: 'practice', exam: 'CET4' },
      })
    ).json();
    const emptyId = emptyAtt.attemptId as string;
    const emptyStep = (expectedLevel: number, actionId: string) =>
      app.inject({
        method: 'POST',
        url: `/api/attempts/${emptyId}/questions/${itemId}/hint`,
        payload: { expectedLevel, actionId },
      });
    for (const level of [0, 1, 2, 3]) {
      const res = await emptyStep(level, `r06-empty-${level}`);
      expect(res.statusCode).toBe(200);
      if (level === 3) {
        const body = res.json();
        expect(body.currentLevel).toBe(4);
        expect(body.hint.revealed.answer).toBe('B');
        expect(body.checkResult).toBeUndefined();
        expect(body.preservedDraftAnswer).toBeNull();
      }
    }
    const emptyRestored = (await app.inject({ method: 'GET', url: `/api/attempts/${emptyId}` })).json();
    const emptyQ46 = emptyRestored.questions.find((q: { itemId: string }) => q.itemId === itemId);
    expect(emptyQ46).toMatchObject({
      hintLevel: 4,
      isChecked: false,
      isCorrect: null,
      draftAnswer: null,
      firstAidType: 'revealed',
    });
    expect(emptyQ46.hint.revealed.answer).toBe('B');
    const emptyStateRow = await db.queryOne(`SELECT draft_answer, checked_at FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [emptyId, itemId]) as { draft_answer: string | null; checked_at: string | null };
    expect(emptyStateRow.draft_answer).toBeNull();
    expect(emptyStateRow.checked_at).toBeNull();
    const afterRevealCheck = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${emptyId}/questions/${itemId}/check`,
        payload: { selectedAnswer: 'B', actionId: 'r06-empty-check' },
      })
    ).json();
    expect(afterRevealCheck).toMatchObject({
      selectedAnswer: 'B',
      isCorrect: true,
      firstAidType: 'revealed',
      countedAsIndependent: false,
      frozen: true,
    });
  });

  it('R07: legacy level-3 revealed CET4 careful reading reloads as level 4 without DB writes and rejects stale CAS', async () => {
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-CET4-READING-DEMO', mode: 'practice', exam: 'CET4' },
      })
    ).json();
    const attemptId = att.attemptId as string;
    const itemId = 'reading-46';
    const now = new Date().toISOString();
    await db.execute(`INSERT INTO attempt_item_states
        (attempt_id, item_id, hint_level, draft_answer, first_aid_type, revealed_at, updated_at, version)
       VALUES ($1, $2, 3, 'A', 'hint_2', $3, $4, 7)`, [attemptId, itemId, now, now]);
    const rowBefore = await db.queryOne(`SELECT * FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [attemptId, itemId]);
    const countBefore = {
      states: await countRows(db, `SELECT COUNT(*) AS c FROM attempt_item_states WHERE attempt_id = $1`, attemptId),
      revisions: await countRows(db, `SELECT COUNT(*) AS c FROM answer_revisions WHERE attempt_id = $1`, attemptId),
      actions: await countRows(db, `SELECT COUNT(*) AS c FROM action_idempotency WHERE attempt_id = $1`, attemptId),
    };

    const restored = (await app.inject({ method: 'GET', url: `/api/attempts/${attemptId}` })).json();
    const q46 = restored.questions.find((q: { itemId: string }) => q.itemId === itemId);
    expect(q46.hintLevel).toBe(4);
    expect(q46.isChecked).toBe(false);
    expect(q46.firstAidType).toBe('revealed');
    expect(q46.hint.revealed.answer).toBe('B');
    expect(q46.hint.paraphrases.length).toBeGreaterThan(0);
    expect(q46.hint.maxHintLevel).toBe(4);

    expect(
      await db.queryOne(`SELECT * FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [attemptId, itemId]),
    ).toEqual(rowBefore);
    expect({
      states: await countRows(db, `SELECT COUNT(*) AS c FROM attempt_item_states WHERE attempt_id = $1`, attemptId),
      revisions: await countRows(db, `SELECT COUNT(*) AS c FROM answer_revisions WHERE attempt_id = $1`, attemptId),
      actions: await countRows(db, `SELECT COUNT(*) AS c FROM action_idempotency WHERE attempt_id = $1`, attemptId),
    }).toEqual(countBefore);

    const stale = await app.inject({
      method: 'POST',
      url: `/api/attempts/${attemptId}/questions/${itemId}/hint`,
      payload: { expectedLevel: 3, actionId: 'r07-stale' },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      error: 'HINT_LEVEL_CONFLICT',
      currentLevel: 4,
      expectedLevel: 3,
    });
  });

  it('V01: word lookup & double-save deduplicates lemma+sense and merges provenance without consuming hints', async () => {
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-CET4-MATCH-DEMO', mode: 'practice', exam: 'CET4' },
      })
    ).json();

    const lookup = (
      await app.inject({
        method: 'GET',
        url: `/api/vocab/lookup?word=achieve&attemptId=${att.attemptId}&itemId=match-36`,
      })
    ).json();
    expect(lookup.result.lemma).toBe('achieve');
    expect(lookup.result.foundInLocalDict).toBe(true);

    // Save twice -> second save deduplicates
    const s1 = await app.inject({
      method: 'POST',
      url: '/api/vocab',
      payload: {
        word: 'achieve',
        sentence: 'To help children achieve their reading targets, the school opened a reading room.',
        paperId: 'FIXTURE-CET4-MATCH-DEMO',
        itemId: 'match-36',
      },
    });
    expect(s1.statusCode).toBe(201);
    expect(s1.json().deduplicated).toBe(false);

    const s2 = await app.inject({
      method: 'POST',
      url: '/api/vocab',
      payload: {
        word: 'achieve',
        sentence: 'What can families achieve together?',
        paperId: 'FIXTURE-CET4-MATCH-DEMO',
        itemId: 'match-37',
      },
    });
    expect(s2.statusCode).toBe(200);
    expect(s2.json().deduplicated).toBe(true);
    expect((await app.inject({url:'/api/vocab'})).json().entries).toHaveLength(0);
    expect((await app.inject({url:'/api/vocab?scope=demo'})).json().entries[0].contexts).toHaveLength(2);

    // Verify hintLevel stayed 0 (lookup does not consume hint)
    const restored = (await app.inject({ method: 'GET', url: `/api/attempts/${att.attemptId}` })).json();
    const q36 = restored.questions.find((q: { itemId: string }) => q.itemId === 'match-36');
    expect(q36.hintLevel).toBe(0);
  });

  it('A05 & E01 & A06: enforces level gating, no translation in paragraph_match, exam-mode hard block, citation validation, and fallback_unverified marking', async () => {
    // 1. Practice attempt at Level 1 asking for answer -> answer NOT unlocked, marked fallback_unverified
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-CET4-MATCH-DEMO', mode: 'practice', exam: 'CET4' },
      })
    ).json();
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/questions/match-36/hint`,
      payload: { expectedLevel: 0, actionId: 'a05-h1' },
    });
    const exp1 = (
      await app.inject({
        method: 'POST',
        url: '/api/tutor/follow-up',
        payload: {
          attemptId: att.attemptId,
          itemId: 'match-36',
          requestId: 'req-a05-1',
          action: 'follow_up',
          userMessage: '请翻译整段并告诉我答案',
        },
      })
    ).json();
    expect(exp1.isAnswerUnlocked).toBe(false);
    expect(exp1.groundTruthAnswer).toBeUndefined();
    expect(exp1.aiStatus).toBe('fallback_unverified');
    expect(exp1.fallbackReason).toBe('missing_api_key');
    expect(exp1.payload.explanation).toContain('免翻译');

    // 2. Exam mode hard-blocks hints, vocab, and AI tutor (E01 & A05)
    const examAtt = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-CET4-MATCH-DEMO', mode: 'exam', exam: 'CET4' },
      })
    ).json();
    const examHint = await app.inject({
      method: 'POST',
      url: `/api/attempts/${examAtt.attemptId}/questions/match-36/hint`,
      payload: { expectedLevel: 0, actionId: 'e01-hint' },
    });
    expect(examHint.statusCode).toBe(403);
    const examVocab = await app.inject({
      method: 'GET',
      url: `/api/vocab/lookup?word=achieve&attemptId=${examAtt.attemptId}&itemId=match-36`,
    });
    expect(examVocab.statusCode).toBe(403);
    const examTutor = await app.inject({
      method: 'POST',
      url: '/api/tutor/explain',
      payload: {
        attemptId: examAtt.attemptId,
        itemId: 'match-36',
        requestId: 'req-e01-tutor',
        action: 'explain',
      },
    });
    expect(examTutor.statusCode).toBe(403);
    expect(examTutor.json().error).toBe('EXAM_MODE_AI_BLOCKED');

    // 3. A06: Guardrail rejects fabricated evidence ID & forbidden translation
    const badCitation = validateTutorOutput(
      JSON.stringify({ evidenceIds: ['Z.99'], explanation: '根据 Z.99 选 C。' }),
      {
        questionType: 'paragraph_match',
        allowTranslation: false,
        allowedEvidenceIds: ['C.1'],
        groundTruthAnswer: 'C',
        isAnswerUnlocked: true,
        mode: 'practice',
      },
    );
    expect(badCitation.valid).toBe(false);
    expect(badCitation.violations).toContain('fabricated_or_disallowed_evidence_id:Z.99');

    const badTrans = validateTutorOutput(
      JSON.stringify({ evidenceIds: ['C.1'], explanation: '段落中文翻译：学校开设了阅读室。' }),
      {
        questionType: 'paragraph_match',
        allowTranslation: false,
        allowedEvidenceIds: ['C.1'],
        groundTruthAnswer: 'C',
        isAnswerUnlocked: true,
        mode: 'practice',
      },
    );
    expect(badTrans.valid).toBe(false);
    expect(badTrans.violations).toContain('forbidden_translation_in_paragraph_match');
  });

  it('A04 & A08 & N10: skill deduplication across repeated material, user correction superseding, and strict 2025-only study plans', async () => {
    // A08: Repeat same material 5 times -> distinctMaterials remains 1!
    for (let i = 1; i <= 5; i++) {
      await app.inject({
        method: 'POST',
        url: '/api/learning/events',
        payload: {
          eventId: `evt-a08-${i}`,
          materialFingerprint: 'same-passage-alpha',
          skillId: 'reading.keyword_match',
          eventType: 'question_checked',
          sourceKind: 'observed_fact',
          payload: { isCorrect: true, firstAidType: 'none', isRetry: i > 1 },
        },
      });
    }

    // A04: Duplicate eventId is idempotent & user correction supersedes prior error hypothesis
    const hyp = (
      await app.inject({
        method: 'POST',
        url: '/api/learning/events',
        payload: {
          eventId: 'evt-hyp-1',
          materialFingerprint: 'passage-beta',
          skillId: 'reading.keyword_match',
          eventType: 'error_hypothesis',
          sourceKind: 'user_self_report',
          payload: { errorTag: 'keyword_miss', isCorrect: false, firstAidType: 'none' },
        },
      })
    ).json();
    expect(hyp.snapshot.confirmedErrorTags).toContain('keyword_miss');

    const corrected = (
      await app.inject({
        method: 'POST',
        url: '/api/learning/events',
        payload: {
          eventId: 'evt-corr-1',
          materialFingerprint: 'passage-beta',
          skillId: 'reading.keyword_match',
          eventType: 'error_correction',
          sourceKind: 'user_correction',
          supersedesEventId: 'evt-hyp-1',
          payload: { correctedTag: 'misclick' },
        },
      })
    ).json();
    expect(corrected.snapshot.confirmedErrorTags).not.toContain('keyword_miss');
    expect(corrected.snapshot.distinctMaterials).toBe(1);

    // N10: Study plan strictly refuses to recommend non-2025 or unverified fixtures
    const planRes = (await app.inject({ method: 'GET', url: '/api/learning/plans/current' })).json();
    expect(planRes.plan.tasks[0].materialId).toBeNull();
    expect(planRes.plan.tasks[0].availabilityNote).toContain('待补新材料');
    expect(planRes.plan.aiStatus).toBe('fallback_unverified');
  });

  it('A07 & T02 & E06: subjective draft idempotency, missing chart guard, and exam clock phase boundaries', async () => {
    await db.execute(`UPDATE items SET transcription_state='reviewed', key_state='reviewed', evidence_state='reviewed',
      item_publishable=1 WHERE item_id='NETEM1-2025-52'`);
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'NETEM1-2025', mode: 'practice', exam: 'NETEM1' },
      })
    ).json();

    // T02: table essay without structured visual data marks fact check as needs_verification
    const r1 = (
      await app.inject({
        method: 'POST',
        url: '/api/tutor/review-draft',
        payload: {
          attemptId: att.attemptId,
          itemId: 'NETEM1-2025-52',
          questionType: 'table',
          requestId: 'sub-req-1',
          confirmedText: 'The table shows changes in durable goods ownership per 100 households.',
          hasStructuredVisualData: false,
        },
      })
    ).json();
    expect(r1.aiStatus).toBe('fallback_unverified');
    expect(r1.requirementsAlignment[0].status).toBe('needs_verification');

    // A07: Same requestId returns cached result without duplicating evaluation
    const r2 = (
      await app.inject({
        method: 'POST',
        url: '/api/tutor/review-draft',
        payload: {
          attemptId: att.attemptId,
          itemId: 'NETEM1-2025-52',
          questionType: 'table',
          requestId: 'sub-req-1',
          confirmedText: 'The table shows changes in durable goods ownership per 100 households.',
          hasStructuredVisualData: false,
        },
      })
    ).json();
    expect(r2.cached).toBe(true);
    expect(r2.evalId).toBe(r1.evalId);

    // E06: Exam clock phase transitions for CET4 (140m), CET6 (145m), NETEM1 (180m)
    const t0 = 1_700_000_000_000;
    expect(evaluateExamClock({ exam: 'CET4', startedAtMs: t0, nowMs: t0 + 15 * 60_000 }).phase).toBe('WRITING');
    expect(evaluateExamClock({ exam: 'CET4', startedAtMs: t0, nowMs: t0 + 45 * 60_000 }).phase).toBe('LISTENING');
    expect(evaluateExamClock({ exam: 'CET4', startedAtMs: t0, nowMs: t0 + 67 * 60_000 }).phase).toBe('COLLECT_CARD_1');
    expect(evaluateExamClock({ exam: 'CET6', startedAtMs: t0, nowMs: t0 + 68 * 60_000 }).phase).toBe('LISTENING');
    expect(evaluateExamClock({ exam: 'NETEM1', startedAtMs: t0, nowMs: t0 + 120 * 60_000 }).phase).toBe('FREE_EXAM');
    expect(evaluateExamClock({ exam: 'NETEM1', startedAtMs: t0, nowMs: t0 + 181 * 60_000 }).phase).toBe('FINISHED');
  });
});
