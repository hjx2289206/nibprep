import fs from 'node:fs';
import type { PathLike, StatSyncOptions } from 'node:fs';
import { formatClockMs } from '../shared/audioClock.js';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../server/app.js';
import { createTestDb } from '../server/db/database.js';
import { validatePaperForPublish } from '../server/services/workbenchService.js';
import { examSections } from '../server/services/examPaper.js';
import { checkTranslationUnit } from '../server/services/ai/translationChecks.js';
import type { ListeningReview } from '../shared/listeningReview.js';

const paperId = 'CET4-2025-12-1';

it('keeps existing practice sessions subject to publication and paper ownership', async () => {
  const db = await createTestDb();
  const app = await buildApp({ db, env: { LLM_API_KEY: '' } });
  try {
    const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url, payload });
    expect((await post('/api/dev/seed-profile', { profileId: 'clear' })).statusCode).toBe(403);
    expect((await post('/api/attempts', { paperId: 'CET4-2025-12-2' })).statusCode).toBe(403);
    const { attemptId } = (await post('/api/attempts', { paperId })).json();
    const base = '/api/attempts/' + attemptId;
    const review = (itemId: string) =>
      post('/api/tutor/review-draft', {
        attemptId,
        itemId,
        requestId: 'test-cross',
        questionType: 'zh_en',
        confirmedText: 'Test.',
      });
    expect((await review('CET4-2025-12-2-0T')).statusCode).toBe(400);
    const itemId = paperId + '-46';
    const question = base + '/questions/' + itemId;
    const hint = { actionId: 'reuse-after-block', expectedLevel: 0 };
    expect((await post(question + '/hint', hint)).statusCode).toBe(200);
    await db.execute(
      "UPDATE items SET transcription_state='blocked',item_publishable=0 WHERE printed_no IN (26,46) OR type='zh_en'",
    );
    expect((await app.inject({ url: base + '?materialId=' + paperId + '-C1' })).statusCode).toBe(403);
    expect((await post(question + '/hint', hint)).statusCode).toBe(403);
    expect((await post(question + '/check', { selectedAnswer: 'A' })).statusCode).toBe(403);
    expect(
      (await app.inject({ url: base + '/draft', method: 'PATCH', payload: { itemId, selectedAnswer: 'A' } }))
        .statusCode,
    ).toBe(403);
    expect((await review(paperId + '-0T')).statusCode).toBe(403);
    expect(
      (
        await post('/api/tutor/non-listening-diagnosis', {
          kind: 'attempt_slot',
          attemptId,
          itemId: paperId + '-26',
        })
      ).statusCode,
    ).toBe(403);
    await db.execute("UPDATE items SET item_publishable=1 WHERE item_id='NETEM1-2025-52'");
    expect((await examSections(db, 'NETEM1-2025', 'FREE_EXAM'))[0].type).toBe('table');
  } finally {
    await app.close();
  }
});

it('preserves confirmed stop, links touching segments atomically and requires audio metadata', async () => {
  const db = await createTestDb();
  const app = await buildApp({ db, env: { LLM_API_KEY: '' } });
  try {
    const url = '/api/workbench/' + paperId + '/listening';
    let review = (await app.inject({ url })).json<ListeningReview>();
    const save = async (i: number, changes: Record<string, unknown> = {}) => {
      const r = await app.inject({
        url,
        method: 'PATCH',
        payload: { ...review.segments[i], revision: review.revision, editor: '测试', verify: true, ...changes },
      });
      expect(r.statusCode, r.body.slice(0, 100)).toBe(200);
      review = r.json();
    };
    await save(7, { stopMs: 1370150 });
    await save(7);
    expect(review.stopMs).toBe(1370150);
    await save(7, { revokeStop: true });
    expect(review.stopMs).toBeNull();
    await db.execute("UPDATE items SET audio_mapping='verify_shared_or_missing' WHERE item_id=$1", [paperId + '-01']);
    await save(1);
    const first = review.segments[0];
    first.cues.at(-1)!.endMs += 10;
    await save(0, { linkEdges: true, endMs: first.endMs + 10 });
    expect(review.segments[1].startMs).toBe(first.endMs + 10);
    expect(review.segments[1].verified).toBe(false);
    const item = async () =>
      (await db.queryOne('SELECT item_publishable FROM items WHERE item_id=$1', [paperId + '-01']))?.item_publishable;
    expect(await item()).toBe(1);
    await save(0, { verify: false });
    expect((await db.queryOne('SELECT audio_mapping FROM items WHERE item_id=$1', [paperId + '-01']))?.audio_mapping).toBe(
      'verify_shared_or_missing',
    );
    await save(0);
    await db.execute('UPDATE papers SET full_audio_json=NULL WHERE paper_id=$1', [paperId]);
    await validatePaperForPublish(db, paperId);
    expect(await item()).toBe(0);
  } finally {
    await app.close();
  }
});

it('accepts a month comma and flags a tenfold translation error independently of percentage', () => {
  const check = (value: number) =>
    checkTranslationUnit(
      paperId + '-0T',
      '超过5700万',
      'By the end of March, 2025, over ' + value + ' million firms accounted for 92.3%.',
    );
  expect(check(57).covered).toBe(true);
  expect(check(570).note).toContain('570 million');
  expect(checkTranslationUnit(paperId + '-0T', '超过5700万', '57 billion').note).toContain('57 billion');
  expect(
    checkTranslationUnit(paperId + '-0T', '政府', 'China has introduced policies for the private sector.').covered,
  ).toBe(true);
});

it('P1-1: rejects missing full-track recording and asset metadata without moving files', async () => {
  const db = await createTestDb();
  const app = await buildApp({ db, env: { LLM_API_KEY: '' } });
  try {
    await db.execute(`UPDATE listening_segments SET timing_source='human_verified', review_state='reviewed' WHERE paper_id=$1`, [paperId]);
    await db.execute(`UPDATE items SET audio_mapping='verified' WHERE paper_id=$1 AND type LIKE 'listen_%'`, [paperId]);
    const row = await db.queryOne('SELECT full_audio_json FROM papers WHERE paper_id=$1', [paperId]) as {
      full_audio_json: string;
    };
    const audio = JSON.parse(row.full_audio_json) as Record<string, unknown>;
    audio.reviewState = 'reviewed';
    audio.stopWritingVerified = true;
    audio.stopWritingAtMs = 1370150;
    await db.execute('UPDATE papers SET full_audio_json=$1 WHERE paper_id=$2', [JSON.stringify(audio), paperId]);
    expect((await validatePaperForPublish(db, paperId))?.examPublishable).toBe(true);

    const withoutAsset = { ...audio };
    delete withoutAsset.assetId;
    delete withoutAsset.filePath;
    await db.execute('UPDATE papers SET full_audio_json=$1 WHERE paper_id=$2', [JSON.stringify(withoutAsset), paperId]);
    const noAsset = (await app.inject({ url: `/api/official/papers/${paperId}/catalog` })).json();
    expect(noAsset.validation.fullAudioReady).toBe(false);
    expect(noAsset.examReady).toBe(false);
    expect(noAsset.listeningSegments[0].publishable).toBe(false);
    await db.execute('UPDATE papers SET full_audio_json=$1 WHERE paper_id=$2', [JSON.stringify(audio), paperId]);

    const originalStat = fs.statSync;
    const statSpy = vi.spyOn(fs, 'statSync').mockImplementation(((
      file: PathLike,
      options?: StatSyncOptions,
    ) => {
      if (String(file).includes('full-track')) return undefined;
      return options === undefined
        ? originalStat(file)
        : originalStat(file, options as StatSyncOptions & { bigint?: false });
    }) as unknown as typeof fs.statSync);
    try {
      const catalog = await app.inject({ url: `/api/official/papers/${paperId}/catalog` });
      expect(catalog.statusCode).toBe(200);
      expect(catalog.json().validation.fullAudioReady).toBe(false);
      expect(catalog.json().examReady).toBe(false);
      expect(catalog.json().listeningSegments[0].publishable).toBe(false);
      const listed = (await app.inject({ url: '/api/official/papers' }))
        .json()
        .papers.find((p: { paperId: string }) => p.paperId === paperId);
      expect(listed.examReady).toBe(false);
      const exam = await app.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: { exam: 'CET4', paperId },
      });
      expect(exam.statusCode).toBe(403);
      expect(exam.json().error).toBe('PAPER_NOT_PUBLISHABLE_FOR_EXAM');
    } finally {
      statSpy.mockRestore();
    }
    expect((await validatePaperForPublish(db, paperId))?.fullAudioReady).toBe(true);
  } finally {
    await app.close();
  }
});

it('P1-2: workbench summary and progress ignore stale publish flags without writes (30/0)', async () => {
  const db = await createTestDb();
  const app = await buildApp({ db, env: { LLM_API_KEY: '' } });
  try {
    await db.execute(`
      UPDATE papers SET exam_publishable=1 WHERE paper_id='CET4-2025-12-1';
      UPDATE items SET transcription_state='draft', item_publishable=1
        WHERE item_id IN ('CET4-2025-12-1-26', 'CET4-2025-12-1-46');
      UPDATE items SET item_publishable=1, audio_mapping='verified'
        WHERE segment_id='CET4-2025-12-1-N1';
      UPDATE papers SET exam_publishable=1, full_audio_json=NULL WHERE paper_id='CET4-2025-06-1';
      UPDATE items SET item_publishable=1 WHERE paper_id='CET4-2025-06-1';
    `);
    await db.withTransaction(async (tx) => {
      await tx.execute('SET TRANSACTION READ ONLY');
      const app = await buildApp({ db: tx, autoImportManifest: false, env: { NODE_ENV: 'test' } });
      try {
    const catalog = await app.inject({ url: '/api/official/papers' });
    expect(catalog.statusCode).toBe(200);
    const first = catalog.json().papers.find((p: { paperId: string }) => p.paperId === paperId);
    expect(first.examReady).toBe(false);
    expect(first.listeningSegments[0].type).toBe('listen_news');
    const summary = (await app.inject({ url: '/api/workbench/summary?exam=CET4' })).json();
    expect(summary.totals).toMatchObject({
      paperCount: 6,
      positionCount: 342,
      publishableCount: 30,
      examReadyPapers: 0,
    });
    expect(summary.papers.find((p: { paperId: string }) => p.paperId === paperId)).toMatchObject({
      publishableItems: 30,
      examPublishable: false,
    });
    expect(summary.papers.find((p: { paperId: string }) => p.paperId === 'CET4-2025-06-1')).toMatchObject({
      publishableItems: 0,
      examPublishable: false,
    });
    const progressRes = await app.inject({ url: '/api/progress/summary' });
    expect(progressRes.statusCode).toBe(200);
    const progress = progressRes.json();
    expect(progress.itemTranscription784.publishableItems).toBe(30);
    expect(progress.itemTranscription784.unpublishableItems).toBe(784 - 30);
    expect(progress.fullPaperPublish14.examPublishablePapers).toBe(0);
    expect(progress.fullPaperPublish14.cetPapersFullAudioReady).toBe(0);
      } finally {
        await app.close();
      }
    });
  } finally {
    await app.close();
  }
});

it('formats a long audio evidence position in minutes and seconds', () => {
  expect(formatClockMs(1120000)).toBe('18:40');
});
