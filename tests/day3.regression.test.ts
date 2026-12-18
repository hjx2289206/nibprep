import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.js';
import { createTestDb } from '../server/db/database.js';
import { prepareCet4202512Set1, probeAudioDurationMs } from '../server/scripts/prepare-cet4-2025-12-1.js';
import { patchPaperFullAudio, validatePaperForPublish } from '../server/services/workbenchService.js';
import {
  FIXTURE_CET_ESSAY,
  FIXTURE_EXAM_CET4_DEMO,
  FIXTURE_PARAGRAPH_ORDER,
  FIXTURE_WORD_BANK,
  FIXTURE_WRITING_BRIDGE,
} from './fixtures/day3Fixtures.js';
import {
  FIXTURE_CAREFUL_READING,
  FIXTURE_LISTENING_CONV_8_11,
  FIXTURE_LISTENING_MEETING,
  FIXTURE_PARAGRAPH_MATCH,
} from './fixtures/regressionFixtures.js';

async function pairProductionDevice(appInstance: FastifyInstance, code: string): Promise<string> {
  const paired = await appInstance.inject({
    method: 'POST',
    url: '/api/auth/pair',
    payload: { code, deviceLabel: 'day3-prod-test-device', platform: 'desktop' },
  });
  expect(paired.statusCode).toBe(200);
  const header = paired.headers['set-cookie'];
  const raw = Array.isArray(header) ? header[0] : header;
  const match = /inkprep_session=([^;]+)/.exec(String(raw ?? ''));
  expect(match).toBeTruthy();
  return `inkprep_session=${match![1]}`;
}

describe('Day 3 P0/P1 Hardening & Feature Regressions', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp({
      db: await createTestDb(),
      env: { ...process.env, LLM_API_KEY: '', ENABLE_TEST_CLOCK: 'true', NODE_ENV: 'test' },
      autoImportManifest: true,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('P0-1: actionId idempotency is strictly scoped and ownership/mode checks run BEFORE cache lookup', async () => {
    const sharedActionId = 'act-cross-reuse-9999';

    const targetQid = FIXTURE_CAREFUL_READING.questions[0].itemId;
    const a1 = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: FIXTURE_CAREFUL_READING.paperId, mode: 'practice', exam: 'CET4' },
      })
    ).json();
    const a2 = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: FIXTURE_PARAGRAPH_MATCH.paperId, mode: 'practice', exam: 'CET4' },
      })
    ).json();
    const examAttempt = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: FIXTURE_CAREFUL_READING.paperId, mode: 'exam', exam: 'CET4' },
      })
    ).json();

    // Legitimate call on attempt A1 caches response under (reading_hint, a1, targetQid, sharedActionId)
    const first = await app.inject({
      method: 'POST',
      url: `/api/attempts/${a1.attemptId}/questions/${targetQid}/hint`,
      payload: { expectedLevel: 0, actionId: sharedActionId },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().attemptId).toBe(a1.attemptId);

    // Cross-material attempt A2 reusing the EXACT same actionId MUST fail 400 (NOT replay A1!)
    const crossMat = await app.inject({
      method: 'POST',
      url: `/api/attempts/${a2.attemptId}/questions/${targetQid}/hint`,
      payload: { expectedLevel: 0, actionId: sharedActionId },
    });
    expect(crossMat.statusCode).toBe(400);
    expect(crossMat.json().error).toBe('ITEM_NOT_IN_ATTEMPT');

    // Exam attempt reusing the EXACT same actionId MUST fail 403 (NOT replay A1!)
    const examReuse = await app.inject({
      method: 'POST',
      url: `/api/attempts/${examAttempt.attemptId}/questions/${targetQid}/hint`,
      payload: { expectedLevel: 0, actionId: sharedActionId },
    });
    expect(examReuse.statusCode).toBe(403);
    expect(examReuse.json().error).toBe('EXAM_MODE_HINT_BLOCKED');

    // Listening cross-attempt reuse test
    const l1 = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: FIXTURE_LISTENING_MEETING.paperId, mode: 'practice', exam: 'CET4' },
      })
    ).json();
    const l2 = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: FIXTURE_LISTENING_CONV_8_11.paperId, mode: 'practice', exam: 'CET4' },
      })
    ).json();

    const sub1 = await app.inject({
      method: 'POST',
      url: `/api/attempts/${l1.attemptId}/segments/meeting/subtitles`,
      payload: { actionId: sharedActionId },
    });
    expect(sub1.statusCode).toBe(200);

    const crossListen = await app.inject({
      method: 'POST',
      url: `/api/attempts/${l2.attemptId}/segments/meeting/subtitles`,
      payload: { actionId: sharedActionId },
    });
    expect(crossListen.statusCode).toBe(400);
    expect(crossListen.json().error).toBe('CROSS_MATERIAL_MISMATCH');
  });

  it('P0-2: rerunning prepareCet4202512Set1 protects human-reviewed segments and verified ms timelines', async () => {
    const db = await createTestDb();
    try {
      const run1 = await prepareCet4202512Set1(db, '/nonexistent-dir-for-test');
      expect(run1.segmentsSplit).toBe(8);

      const segId = 'CET4-2025-12-1-SEG-N1';
      // Simulate human editor verifying exact timestamps and marking reviewed
      await db.execute(`UPDATE listening_segments
         SET review_state = 'reviewed', timing_source = 'human_verified', start_ms = 1234, end_ms = 56789
         WHERE segment_id = $1`, [segId]);

      // Re-run initialization script
      const run2 = await prepareCet4202512Set1(db, '/nonexistent-dir-for-test');
      expect(run2.segmentsProtected).toBeGreaterThanOrEqual(1);

      const seg = await db.queryOne(`SELECT review_state, timing_source, start_ms, end_ms FROM listening_segments WHERE segment_id = $1`, [segId]) as { review_state: string; timing_source: string; start_ms: number; end_ms: number };

      expect(seg.review_state).toBe('reviewed');
      expect(seg.timing_source).toBe('human_verified');
      expect(seg.start_ms).toBe(1234);
      expect(seg.end_ms).toBe(56789);
    } finally {
      await db.close();
    }
  });

  it('P1-1: pre-reveal correction records helped_correct while post-reveal correction records post_reveal_revision', async () => {
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: FIXTURE_LISTENING_MEETING.paperId, mode: 'practice', exam: 'CET4' },
      })
    ).json();

    // Blind select B (wrong) on L1, and blind select B (wrong) on L2
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: 'L1', selectedAnswer: 'B' },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: 'L2', selectedAnswer: 'B' },
    });

    // Enable subtitles -> Step 2 -> Step 3 on L1
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/segments/meeting/subtitles`,
      payload: { actionId: 'p1-sub-0001' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L1/hint`,
      payload: { expectedLevel: 1, actionId: 'p1-l1-h2' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L1/hint`,
      payload: { expectedLevel: 2, actionId: 'p1-l1-h3' },
    });

    // L1: Change draft to C BEFORE Step 4 reveal -> then unlock Step 4
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: 'L1', selectedAnswer: 'C' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L1/hint`,
      payload: { expectedLevel: 3, actionId: 'p1-l1-h4' },
    });

    // L2: Unlock Step 4 FIRST -> then change draft to A AFTER reveal
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L2/hint`,
      payload: { expectedLevel: 1, actionId: 'p1-l2-h2' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L2/hint`,
      payload: { expectedLevel: 2, actionId: 'p1-l2-h3' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L2/hint`,
      payload: { expectedLevel: 3, actionId: 'p1-l2-h4' },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: 'L2', selectedAnswer: 'A' },
    });

    const chk = await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/segments/meeting/check`,
      payload: { actionId: 'p1-check-001' },
    });
    expect(chk.statusCode).toBe(200);
    const results = chk.json().results as Array<Record<string, unknown>>;
    const r1 = results.find((r) => r.itemId === 'L1')!;
    const r2 = results.find((r) => r.itemId === 'L2')!;

    expect(r1.independentFirstAnswer).toBe('B');
    expect(r1.independentCorrect).toBe(false);
    expect(r1.finalAnswer).toBe('C');
    expect(r1.aidEffect).toBe('helped_correct');
    expect(r1.eligibleForIndependentTrend).toBe(true);

    expect(r2.independentFirstAnswer).toBe('B');
    expect(r2.finalAnswer).toBe('A');
    expect(r2.aidEffect).toBe('post_reveal_revision');
  });

  it('P1-2: probes real audio duration accurately and blocks draft/unverified tracks from fullAudioReady', async () => {
    const wavPath = path.resolve(process.cwd(), 'shared/demo/audio/meeting-20s.wav');
    expect(probeAudioDurationMs(wavPath)).toBe(20000);

    const db = await createTestDb();
    try {
      const paper = 'CET4-2025-12-1';
      await prepareCet4202512Set1(db);
      const row = (await db.queryOne('SELECT full_audio_json FROM papers WHERE paper_id=$1', [paper]))!;
      const audio = JSON.parse(String(row.full_audio_json));
      expect(audio).toMatchObject({ candidateMs: 1370150, stopWritingAtMs: null, stopWritingVerified: false });
      const ready = async (patch: Record<string, unknown>) => {
        await patchPaperFullAudio(db, paper, { ...audio, stopWritingAtMs: audio.candidateMs, ...patch });
        return (await validatePaperForPublish(db, paper))?.fullAudioReady;
      };
      expect(await ready({ reviewState: 'draft', stopWritingVerified: true })).toBe(false);
      expect(await ready({ reviewState: 'reviewed', stopWritingVerified: false })).toBe(false);
      expect(await ready({ reviewState: 'reviewed', stopWritingVerified: true })).toBe(true);
      expect(await ready({ reviewState: 'reviewed', stopWritingVerified: true, sourceHash: 'wrong-source' })).toBe(false);
      expect(await ready({ reviewState: 'reviewed', stopWritingVerified: true, assetId: 'other-track' })).toBe(false);
    } finally {
      await db.close();
    }
  });

  it('Day 3 T01/N01/N04: word_bank per-slot chain conflict & paragraph_order fixed-anchor lock + swapped-pair merge', async () => {
    // 1. Word Bank (T01 / N01)
    const wbAtt = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: FIXTURE_WORD_BANK.paperId, mode: 'practice', exam: 'CET4' },
      })
    ).json();

    // Advance wb-26 to Level 1 & Level 2 while wb-28 holds wb-26's word ("improve")
    const h1 = await app.inject({
      method: 'POST',
      url: `/api/attempts/${wbAtt.attemptId}/slots/hint`,
      payload: { slotId: 'wb-26', expectedLevel: 0, actionId: 'wb-h1-001' },
    });
    expect(h1.statusCode).toBe(200);
    expect(h1.json().currentLevel).toBe(1);

    const h2 = await app.inject({
      method: 'POST',
      url: `/api/attempts/${wbAtt.attemptId}/slots/hint`,
      payload: {
        slotId: 'wb-26',
        expectedLevel: 1,
        actionId: 'wb-h2-001',
        currentSlotValues: { 'wb-28': 'A) improve' },
      },
    });
    expect(h2.statusCode).toBe(200);
    expect(String(h2.json().hint.chainConflictWarning)).toContain('wb-28');

    // Sibling wb-27 must still accept expectedLevel=0 (never advanced!)
    const hSib = await app.inject({
      method: 'POST',
      url: `/api/attempts/${wbAtt.attemptId}/slots/hint`,
      payload: { slotId: 'wb-27', expectedLevel: 0, actionId: 'wb-27-h1' },
    });
    expect(hSib.statusCode).toBe(200);
    expect(hSib.json().currentLevel).toBe(1);

    // 2. Paragraph Order (T01 / N04)
    const ordAtt = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: FIXTURE_PARAGRAPH_ORDER.paperId, mode: 'practice', exam: 'NETEM1' },
      })
    ).json();

    const fixedReject = await app.inject({
      method: 'POST',
      url: `/api/attempts/${ordAtt.attemptId}/slots/hint`,
      payload: { slotId: 'P_FIXED_1', expectedLevel: 0, actionId: 'ord-fixed-1' },
    });
    expect(fixedReject.statusCode).toBe(400);
    expect(fixedReject.json().error).toBe('FIXED_SLOT_IMMUTABLE');

    // Swap ord-41 (expects B) and ord-42 (expects C) -> merged chain conflict
    const ordChk = await app.inject({
      method: 'POST',
      url: `/api/attempts/${ordAtt.attemptId}/slots/check`,
      payload: { slotValues: { 'ord-41': 'C', 'ord-42': 'B', 'ord-43': 'D' } },
    });
    expect(ordChk.statusCode).toBe(200);
    expect(ordChk.json().correctCount).toBe(1);
    expect((ordChk.json().chainConflicts as string[]).length).toBeGreaterThanOrEqual(1);
  });

  it('Day 3 A07/N06/N08: zh_en & cet_essay independent first/second draft review with fallback_unverified marker', async () => {
    const transAtt = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: FIXTURE_WRITING_BRIDGE.paperId, mode: 'practice', exam: 'CET4' },
      })
    ).json();

    // First draft: passive error + missing daily clause
    const d1 = await app.inject({
      method: 'POST',
      url: '/api/tutor/review-draft',
      payload: {
        attemptId: transAtt.attemptId,
        itemId: FIXTURE_WRITING_BRIDGE.itemId,
        questionType: 'zh_en',
        requestId: 'rev-bridge-d1',
        confirmedText: 'The bridge built last year.',
        inputMode: 'handwriting_confirmed',
      },
    });
    expect(d1.statusCode).toBe(200);
    expect(d1.json().aiStatus).toBe('fallback_unverified');
    expect(JSON.stringify(d1.json().requirementsAlignment)).toContain('missing');
    expect(JSON.stringify(d1.json().topIssues)).toContain('was built');

    // Second draft: fixes both units
    const d2 = await app.inject({
      method: 'POST',
      url: '/api/tutor/review-draft',
      payload: {
        attemptId: transAtt.attemptId,
        itemId: FIXTURE_WRITING_BRIDGE.itemId,
        questionType: 'zh_en',
        requestId: 'rev-bridge-d2',
        confirmedText: 'The bridge was built last year. Many people cross it every day.',
        inputMode: 'typed',
      },
    });
    expect(d2.statusCode).toBe(200);
    const align = d2.json().requirementsAlignment as Array<{ status: string }>;
    expect(align.every((a) => a.status === 'covered')).toBe(true);

    // CET essay check (N08)
    const essayAtt = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: FIXTURE_CET_ESSAY.paperId, mode: 'practice', exam: 'CET4' },
      })
    ).json();
    const e1 = await app.inject({
      method: 'POST',
      url: '/api/tutor/review-draft',
      payload: {
        attemptId: essayAtt.attemptId,
        itemId: FIXTURE_CET_ESSAY.itemId,
        questionType: 'cet_essay',
        requestId: 'rev-essay-d1',
        confirmedText: 'I suggest holding a campus music night.',
        inputMode: 'typed',
      },
    });
    expect(e1.statusCode).toBe(200);
    expect(e1.json().aiStatus).toBe('fallback_unverified');
    expect(JSON.stringify(e1.json().requirementsAlignment)).toContain('missing');
  });

  it('Day 3 E01-E06: exam simulator dual-card phase locks, prod clock guard, anomalies, cross-tab lock & atomic submit', async () => {
    // E06: Production env MUST reject timeScale > 1
    const prodApp = await buildApp({
      db: await createTestDb(),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        ENABLE_TEST_CLOCK: 'true',
        LLM_API_KEY: '',
        INKPREP_PAIRING_CODE: 'day3-prod-clock-code',
      },
      autoImportManifest: false,
    });
    await prodApp.ready();
    try {
      const cookie = await pairProductionDevice(prodApp, 'day3-prod-clock-code');
      const prodReject = await prodApp.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: { exam: 'CET4', paperId: FIXTURE_EXAM_CET4_DEMO.paperId, timeScale: 60 },
        headers: { cookie },
      });
      expect(prodReject.statusCode).toBe(403);
      expect(prodReject.json().error).toBe('TEST_CLOCK_DISABLED_IN_PRODUCTION');
    } finally {
      await prodApp.close();
    }

    const startMs = 1_700_000_000_000;
    const created = (
      await app.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: {
          exam: 'CET4',
          paperId: FIXTURE_EXAM_CET4_DEMO.paperId,
          timeScale: 1,
          actualListeningStopMs: 25 * 60_000,
          nowMs: startMs,
        },
      })
    ).json();
    const { attemptId, tabLeaseToken } = created;

    // PRE_CHECK (t = +5 min): BOTH cards locked (403 STOP_WRITING_LOCKED)
    const preBlocked = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${attemptId}/card`,
      payload: { card: 'card1', itemId: 'task-w1', textDraft: 'early edit', tabLeaseToken, nowMs: startMs + 5 * 60_000 },
    });
    expect(preBlocked.statusCode).toBe(403);
    expect(preBlocked.json().error).toBe('STOP_WRITING_LOCKED');

    // E01: During WRITING (t = +15 min, i.e. 09:15), Card 1 allowed, Card 2 blocked (403 CARD_2_NOT_OPEN)
    const c1Ok = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${attemptId}/card`,
      payload: { card: 'card1', itemId: 'task-w1', textDraft: 'My essay draft', tabLeaseToken, nowMs: startMs + 15 * 60_000 },
    });
    expect(c1Ok.statusCode).toBe(200);

    const c2Blocked = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${attemptId}/card`,
      payload: { card: 'card2', itemId: 'task-r1', answerValue: 'A', tabLeaseToken, nowMs: startMs + 15 * 60_000 },
    });
    expect(c2Blocked.statusCode).toBe(403);
    expect(c2Blocked.json().error).toBe('CARD_2_NOT_OPEN');

    // Cross-tab lease token conflict -> 409 TAB_READ_ONLY
    const crossTab = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${attemptId}/card`,
      payload: { card: 'card1', itemId: 'task-w1', textDraft: 'hijack', tabLeaseToken: 'wrong-tab', nowMs: startMs + 16 * 60_000 },
    });
    expect(crossTab.statusCode).toBe(409);
    expect(crossTab.json().error).toBe('TAB_READ_ONLY');

    // E03: COLLECT_CARD_1 (t = 10m pre + 30m writing + 25m listening + 2m = 67m, i.e. 10:07) blocks BOTH cards
    const collectTime = startMs + 67 * 60_000;
    const stopCard1 = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${attemptId}/card`,
      payload: { card: 'card1', itemId: 'task-w1', textDraft: 'late edit', tabLeaseToken, nowMs: collectTime },
    });
    expect(stopCard1.statusCode).toBe(403);
    expect(stopCard1.json().error).toBe('STOP_WRITING_LOCKED');

    // E03: READING_TRANSLATION (t = 75m, i.e. 10:15) blocks Card 1 (CARD_1_LOCKED) and allows Card 2
    const readTime = startMs + 75 * 60_000;
    const c1Locked = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${attemptId}/card`,
      payload: { card: 'card1', itemId: 'task-l1', answerValue: 'B', tabLeaseToken, nowMs: readTime },
    });
    expect(c1Locked.statusCode).toBe(403);
    expect(c1Locked.json().error).toBe('CARD_1_LOCKED');

    const c2Open = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${attemptId}/card`,
      payload: { card: 'card2', itemId: 'task-r1', answerValue: 'C', tabLeaseToken, nowMs: readTime },
    });
    expect(c2Open.statusCode).toBe(200);

    // E04: Record anomaly -> strictCompletionValid becomes false
    const anom = await app.inject({
      method: 'POST',
      url: `/api/exam/attempts/${attemptId}/anomaly`,
      payload: { type: 'AUDIO_AUTOPLAY_BLOCKED_RECOVERED', detail: 'User resumed at offset', expectedOffsetMs: 4200 },
    });
    expect(anom.statusCode).toBe(200);

    // E05: Double submit returns ONE identical immutable snapshotId
    const sub1 = await app.inject({
      method: 'POST',
      url: `/api/exam/attempts/${attemptId}/submit`,
      payload: { tabLeaseToken, nowMs: readTime + 10_000 },
    });
    const sub2 = await app.inject({
      method: 'POST',
      url: `/api/exam/attempts/${attemptId}/submit`,
      payload: { tabLeaseToken, nowMs: readTime + 12_000 },
    });
    expect(sub1.statusCode).toBe(200);
    expect(sub2.statusCode).toBe(200);
    expect(sub2.json().snapshotId).toBe(sub1.json().snapshotId);
    expect(sub2.json().alreadySubmitted).toBe(true);
    expect(sub1.json().strictCompletionValid).toBe(false);

    // E06: CET6 (145m) & NETEM1 (180m FREE_EXAM) clock schedules
    const cet6 = (
      await app.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: { exam: 'CET6', paperId: 'FIXTURE-EXAM-CET6-FLOW', nowMs: startMs },
      })
    ).json();
    expect(cet6.clock.totalRemainingMs).toBe(145 * 60_000);

    const netem = (
      await app.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: { exam: 'NETEM1', paperId: 'FIXTURE-EXAM-NETEM1-FLOW', nowMs: startMs },
      })
    ).json();
    expect(netem.clock.phase).toBe('FREE_EXAM');
    expect(netem.clock.totalRemainingMs).toBe(180 * 60_000);
  });

  it('Day 3.5 #3: production rejects client nowMs, enforces mandatory tabLeaseToken, and derives card ownership on server', async () => {
    const prodApp = await buildApp({
      db: await createTestDb(),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        ENABLE_TEST_CLOCK: 'true',
        LLM_API_KEY: '',
        INKPREP_PAIRING_CODE: 'day3-prod-token-code',
      },
      autoImportManifest: false,
    });
    await prodApp.ready();
    try {
      const cookie = await pairProductionDevice(prodApp, 'day3-prod-token-code');
      // Production rejects client-forged nowMs on create
      const forgedCreate = await prodApp.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: { exam: 'CET4', paperId: FIXTURE_EXAM_CET4_DEMO.paperId, nowMs: Date.now() + 3_600_000 },
        headers: { cookie },
      });
      expect(forgedCreate.statusCode).toBe(403);
      expect(forgedCreate.json().error).toBe('TEST_CLOCK_DISABLED_IN_PRODUCTION');

      // Legitimate prod create (server uses Date.now())
      const prodExam = (
        await prodApp.inject({
          method: 'POST',
          url: '/api/exam/attempts',
          payload: { exam: 'CET4', paperId: FIXTURE_EXAM_CET4_DEMO.paperId },
          headers: { cookie },
        })
      ).json();

      // Production rejects client nowMs on state, card patch, and submit
      const forgedState = await prodApp.inject({
        method: 'GET',
        url: `/api/exam/attempts/${prodExam.attemptId}/state?nowMs=${Date.now() + 75 * 60_000}`,
        headers: { cookie },
      });
      expect(forgedState.statusCode).toBe(403);
      expect(forgedState.json().error).toBe('TEST_CLOCK_DISABLED_IN_PRODUCTION');

      const forgedCard = await prodApp.inject({
        method: 'PATCH',
        url: `/api/exam/attempts/${prodExam.attemptId}/card`,
        payload: {
          card: 'card1',
          itemId: 'task-w1',
          textDraft: 'forged future edit',
          tabLeaseToken: prodExam.tabLeaseToken,
          nowMs: Date.now() + 15 * 60_000,
        },
        headers: { cookie },
      });
      expect(forgedCard.statusCode).toBe(403);
      expect(forgedCard.json().error).toBe('TEST_CLOCK_DISABLED_IN_PRODUCTION');

      const forgedSubmit = await prodApp.inject({
        method: 'POST',
        url: `/api/exam/attempts/${prodExam.attemptId}/submit`,
        payload: { tabLeaseToken: prodExam.tabLeaseToken, nowMs: Date.now() + 150 * 60_000 },
        headers: { cookie },
      });
      expect(forgedSubmit.statusCode).toBe(403);
      expect(forgedSubmit.json().error).toBe('TEST_CLOCK_DISABLED_IN_PRODUCTION');
    } finally {
      await prodApp.close();
    }

    // Test environment: verify mandatory tabLeaseToken & server-derived card ownership
    const startMs = 1_700_000_000_000;
    const exam = (
      await app.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: { exam: 'CET4', paperId: FIXTURE_EXAM_CET4_DEMO.paperId, nowMs: startMs },
      })
    ).json();
    const writingMs = startMs + 15 * 60_000;

    // Missing tabLeaseToken on PATCH /card -> 403 TAB_LEASE_REQUIRED
    const missingTokenCard = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${exam.attemptId}/card`,
      payload: { card: 'card1', itemId: 'task-w1', textDraft: 'no token', nowMs: writingMs },
    });
    expect(missingTokenCard.statusCode).toBe(403);
    expect(missingTokenCard.json().error).toBe('TAB_LEASE_REQUIRED');

    // Spoofing Card 2 item (task-t1) as card1 during WRITING -> 403 CARD_OWNERSHIP_MISMATCH
    const spoofCard = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${exam.attemptId}/card`,
      payload: {
        card: 'card1',
        itemId: 'task-t1',
        textDraft: 'sneaky translation during writing',
        tabLeaseToken: exam.tabLeaseToken,
        nowMs: writingMs,
      },
    });
    expect(spoofCard.statusCode).toBe(403);
    expect(spoofCard.json().error).toBe('CARD_OWNERSHIP_MISMATCH');

    // Omitting card label for task-t1 during WRITING still blocked by server-derived card2 -> 403 CARD_2_NOT_OPEN
    const omitCard = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${exam.attemptId}/card`,
      payload: { itemId: 'task-t1', textDraft: 'sneaky', tabLeaseToken: exam.tabLeaseToken, nowMs: writingMs },
    });
    expect(omitCard.statusCode).toBe(403);
    expect(omitCard.json().error).toBe('CARD_2_NOT_OPEN');

    // Unknown itemId -> 400 ITEM_NOT_IN_EXAM
    const unknownItem = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${exam.attemptId}/card`,
      payload: { itemId: 'task-unknown-99', textDraft: 'x', tabLeaseToken: exam.tabLeaseToken, nowMs: writingMs },
    });
    expect(unknownItem.statusCode).toBe(400);
    expect(unknownItem.json().error).toBe('ITEM_NOT_IN_EXAM');

    // Missing tabLeaseToken on POST /submit -> 403 TAB_LEASE_REQUIRED; wrong token -> 409 TAB_READ_ONLY
    const missingTokenSub = await app.inject({
      method: 'POST',
      url: `/api/exam/attempts/${exam.attemptId}/submit`,
      payload: { nowMs: writingMs + 5000 },
    });
    expect(missingTokenSub.statusCode).toBe(403);
    expect(missingTokenSub.json().error).toBe('TAB_LEASE_REQUIRED');

    const wrongTokenSub = await app.inject({
      method: 'POST',
      url: `/api/exam/attempts/${exam.attemptId}/submit`,
      payload: { tabLeaseToken: 'other-tab', nowMs: writingMs + 5000 },
    });
    expect(wrongTokenSub.statusCode).toBe(409);
    expect(wrongTokenSub.json().error).toBe('TAB_READ_ONLY');

    // Valid Card 1 save + submit preserves essay text in frozenSnapshot.answers
    const saveOk = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${exam.attemptId}/card`,
      payload: { itemId: 'task-w1', textDraft: 'Persisted essay in snapshot', tabLeaseToken: exam.tabLeaseToken, nowMs: writingMs },
    });
    expect(saveOk.statusCode).toBe(200);

    // During READING_TRANSLATION (t = +75m), pendingDrafts on /submit must NOT overwrite Card 1, while accepting Card 2
    const readMs = startMs + 75 * 60_000;
    const subOk = await app.inject({
      method: 'POST',
      url: `/api/exam/attempts/${exam.attemptId}/submit`,
      payload: {
        tabLeaseToken: exam.tabLeaseToken,
        nowMs: readMs,
        pendingDrafts: [
          { itemId: 'task-w1', textDraft: 'ILLEGAL LATE CARD1 OVERWRITE' },
          { itemId: 'task-t1', textDraft: 'Valid Card2 translation on submit' },
        ],
      },
    });
    expect(subOk.statusCode).toBe(200);
    const snapAnswers = subOk.json().answers as Array<{ itemId: string; text: string }>;
    expect(snapAnswers.find((a) => a.itemId === 'task-w1')?.text).toBe('Persisted essay in snapshot');
    expect(snapAnswers.find((a) => a.itemId === 'task-t1')?.text).toBe('Valid Card2 translation on submit');
  });

  it('Day 3.5 #2: writing first draft freezes immutably on server (blocks PATCH text/strokes & first-draft overwrite) and restores on GET', async () => {
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: FIXTURE_WRITING_BRIDGE.paperId, mode: 'practice', exam: 'CET4' },
      })
    ).json();

    // Submit custom first draft
    const d1 = await app.inject({
      method: 'POST',
      url: '/api/tutor/review-draft',
      payload: {
        attemptId: att.attemptId,
        itemId: FIXTURE_WRITING_BRIDGE.itemId,
        questionType: 'zh_en',
        requestId: 'freeze-first-001',
        draftStage: 'first',
        confirmedText: 'Custom bridge draft v1.',
        inputMode: 'handwriting_confirmed',
      },
    });
    expect(d1.statusCode).toBe(200);

    // Attempt to mutate frozen draft text via PATCH /draft -> 409
    const patchText = await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: FIXTURE_WRITING_BRIDGE.itemId, textDraft: 'Tampered first draft' },
    });
    expect(patchText.statusCode).toBe(409);

    // Attempt to mutate frozen handwriting strokes via PATCH /draft -> 409
    const patchStroke = await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: {
        strokes: [
          {
            strokeId: 'stk-after-freeze',
            anchorType: 'writing_page',
            anchorId: `${FIXTURE_WRITING_BRIDGE.itemId}:page-1`,
            tool: 'pen',
            color: '#000',
            points: [[10, 10, 0.5]],
          },
        ],
      },
    });
    expect(patchStroke.statusCode).toBe(409);

    // Attempt to overwrite first draft via review-draft(draftStage: 'first') -> 409 FIRST_DRAFT_FROZEN
    const overwriteFirst = await app.inject({
      method: 'POST',
      url: '/api/tutor/review-draft',
      payload: {
        attemptId: att.attemptId,
        itemId: FIXTURE_WRITING_BRIDGE.itemId,
        questionType: 'zh_en',
        requestId: 'freeze-first-002',
        draftStage: 'first',
        confirmedText: 'Overwritten first draft',
      },
    });
    expect(overwriteFirst.statusCode).toBe(409);
    expect(overwriteFirst.json().error).toBe('FIRST_DRAFT_FROZEN');

    // Independent second draft succeeds without altering first draft
    const d2 = await app.inject({
      method: 'POST',
      url: '/api/tutor/review-draft',
      payload: {
        attemptId: att.attemptId,
        itemId: FIXTURE_WRITING_BRIDGE.itemId,
        questionType: 'zh_en',
        requestId: 'freeze-second-001',
        draftStage: 'second',
        confirmedText: 'The bridge was built last year. Many people cross it every day.',
      },
    });
    expect(d2.statusCode).toBe(200);

    // GET /api/attempts/:id restores frozen first draft, firstEval, second draft, and secondEval
    const restored = (await app.inject({ method: 'GET', url: `/api/attempts/${att.attemptId}` })).json();
    const sub = restored.subjective[FIXTURE_WRITING_BRIDGE.itemId];
    expect(sub.firstDraftFrozen).toBe(true);
    expect(sub.firstDraftText).toBe('Custom bridge draft v1.');
    expect(sub.firstEval.evalId).toBe(d1.json().evalId);
    expect(sub.secondDraftText).toBe('The bridge was built last year. Many people cross it every day.');
    expect(sub.secondEval.evalId).toBe(d2.json().evalId);
  });
});
