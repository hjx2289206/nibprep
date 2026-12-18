import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.js';
import { createTestDb } from '../server/db/database.js';
import { prepareCet4202512Set1 } from '../server/scripts/prepare-cet4-2025-12-1.js';
import { patchItemReview, validatePaperForPublish } from '../server/services/workbenchService.js';
import { computeExamEndRealMs, IN_FLIGHT_DEADLINE_GRACE_MS } from '../server/services/examService.js';
import {
  evaluateClozeContextContrast,
  evaluateHeadingsMainIdea,
  evaluateReadingScopeAndAttribution,
} from '../server/services/ai/nonListeningPedagogy.js';
import { evaluateSubjectiveDraft } from '../server/services/ai/subjectiveGrader.js';
import { FIXTURE_EXAM_CET4_DEMO } from './fixtures/day3Fixtures.js';

describe('Day 4 Hardening, Official CET4-2025-12-1 End-to-End Flow & N02/N03/N05/N07/N09', () => {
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

  it('Day 4 #1 + Day 6 #3 + R12: formal publication stays blocked until human-verified, while a reliable personal mock opens without mutating status; once human-verified, formal exam succeeds with real audioUrl & canonical items.type card saves', async () => {
    const startMs = 1_700_000_000_000;
    const catalogBefore = (
      await app.inject({ url: '/api/official/papers/CET4-2025-12-1/catalog' })
    ).json();
    expect(catalogBefore.examReady).toBe(false);
    expect(catalogBefore.validation.examPublishable).toBe(false);
    expect(catalogBefore.personalExamReady).toBe(true);

    // Formal publication remains strictly closed until human verification.
    const blockedFormal = await app.inject({
      method: 'POST',
      url: '/api/exam/attempts',
      payload: {
        exam: 'CET4',
        paperId: 'CET4-2025-12-1',
        examMode: 'formal',
        timeScale: 1,
        nowMs: startMs,
      },
    });
    expect(blockedFormal.statusCode).toBe(403);
    expect(blockedFormal.json().error).toBe('PAPER_NOT_PUBLISHABLE_FOR_EXAM');

    // Personal mock uses the real full track duration with the 20s buffer and does not promote review flags.
    const personal = await app.inject({
      method: 'POST',
      url: '/api/exam/attempts',
      payload: { exam: 'CET4', paperId: 'CET4-2025-12-1', timeScale: 1, nowMs: startMs },
    });
    expect(personal.statusCode).toBe(201);
    expect(personal.json()).toMatchObject({
      examMode: 'personal',
      actualListeningStopMs: null,
      listeningDurationMs: 1371089,
    });
    const catalogAfterPersonal = (
      await app.inject({ url: '/api/official/papers/CET4-2025-12-1/catalog' })
    ).json();
    expect(catalogAfterPersonal.examReady).toBe(false);
    expect(catalogAfterPersonal.validation.examPublishable).toBe(false);
    expect(catalogAfterPersonal.validation.publishableItems).toBe(
      catalogBefore.validation.publishableItems,
    );

    // Now simulate human-ear verification on a dedicated in-memory DB so full-exam publish gate turns green
    const verifiedDb = await createTestDb();
    const verifiedApp = await buildApp({
      db: verifiedDb,
      env: { ...process.env, LLM_API_KEY: '', ENABLE_TEST_CLOCK: 'true', NODE_ENV: 'test' },
      autoImportManifest: true,
    });
    await verifiedApp.ready();
    try {
      await verifiedDb.execute(`UPDATE listening_segments SET review_state = 'reviewed', timing_source = 'human_verified' WHERE paper_id = 'CET4-2025-12-1'`);
      await verifiedDb.execute(`UPDATE items SET audio_mapping = 'verified', item_publishable = 1 WHERE paper_id = 'CET4-2025-12-1' AND type IN ('listen_news','listen_conversation','listen_passage')`);
      const faRow = await verifiedDb.queryOne(`SELECT full_audio_json FROM papers WHERE paper_id = 'CET4-2025-12-1'`) as { full_audio_json: string };
      const fa = JSON.parse(faRow.full_audio_json) as Record<string, unknown>;
      fa.reviewState = 'reviewed';
      fa.stopWritingVerified = true;
      fa.stopWritingAtMs = 1370150;
      await verifiedDb.execute(`UPDATE papers SET full_audio_json = $1 WHERE paper_id = 'CET4-2025-12-1'`, [JSON.stringify(fa)]);

      const createdRes = await verifiedApp.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: { exam: 'CET4', paperId: 'CET4-2025-12-1', timeScale: 1, nowMs: startMs },
      });
      expect(createdRes.statusCode).toBe(201);
      const exam = createdRes.json();
      expect(exam.isFlowDemo).toBe(false);
      expect(exam.audioUrl).toBe('/api/official/audio/CET4-2025-12-1');
      expect(exam.actualListeningStopMs).toBe(1370150);
      const { attemptId, tabLeaseToken } = exam;

      // WRITING (t = +15m): official cet_essay (0W) -> Card 1 allowed (200, NOT 500 no such column!)
      const wSave = await verifiedApp.inject({
        method: 'PATCH',
        url: `/api/exam/attempts/${attemptId}/card`,
        payload: {
          card: 'card1',
          itemId: 'CET4-2025-12-1-0W',
          textDraft: 'Dear Student Union, I suggest hosting an intercultural festival.',
          tabLeaseToken,
          nowMs: startMs + 15 * 60_000,
        },
      });
      expect(wSave.statusCode).toBe(200);
      expect(wSave.json().card).toBe('card1');

      // Spoofing official translation item (0T -> zh_en -> card2) as card1 during WRITING -> 403 CARD_OWNERSHIP_MISMATCH
      const spoofT = await verifiedApp.inject({
        method: 'PATCH',
        url: `/api/exam/attempts/${attemptId}/card`,
        payload: {
          card: 'card1',
          itemId: 'CET4-2025-12-1-0T',
          textDraft: 'Illegal translation during writing',
          tabLeaseToken,
          nowMs: startMs + 15 * 60_000,
        },
      });
      expect(spoofT.statusCode).toBe(403);
      expect(spoofT.json().error).toBe('CARD_OWNERSHIP_MISMATCH');

      // LISTENING (t = +45m): official listen_news (01), listen_conversation (08), listen_passage (16) all resolve to card1!
      for (const qid of ['CET4-2025-12-1-01', 'CET4-2025-12-1-08', 'CET4-2025-12-1-16']) {
        const lSave = await verifiedApp.inject({
          method: 'PATCH',
          url: `/api/exam/attempts/${attemptId}/card`,
          payload: { itemId: qid, answerValue: 'C', tabLeaseToken, nowMs: startMs + 45 * 60_000 },
        });
        expect(lSave.statusCode).toBe(200);
        expect(lSave.json().card).toBe('card1');
      }

      // READING_TRANSLATION (t = +75m): official cet_reading (46) & zh_en (0T) resolve to card2 (200), while listen_conversation (08) is CARD_1_LOCKED (403)!
      const rSave = await verifiedApp.inject({
        method: 'PATCH',
        url: `/api/exam/attempts/${attemptId}/card`,
        payload: { itemId: 'CET4-2025-12-1-46', answerValue: 'A', tabLeaseToken, nowMs: startMs + 75 * 60_000 },
      });
      expect(rSave.statusCode).toBe(200);
      expect(rSave.json().card).toBe('card2');

      const tSave = await verifiedApp.inject({
        method: 'PATCH',
        url: `/api/exam/attempts/${attemptId}/card`,
        payload: { itemId: 'CET4-2025-12-1-0T', textDraft: 'Translation answer', tabLeaseToken, nowMs: startMs + 75 * 60_000 },
      });
      expect(tSave.statusCode).toBe(200);
      expect(tSave.json().card).toBe('card2');

      const lLocked = await verifiedApp.inject({
        method: 'PATCH',
        url: `/api/exam/attempts/${attemptId}/card`,
        payload: { itemId: 'CET4-2025-12-1-08', answerValue: 'A', tabLeaseToken, nowMs: startMs + 75 * 60_000 },
      });
      expect(lLocked.statusCode).toBe(403);
      expect(lLocked.json().error).toBe('CARD_1_LOCKED');

      await verifiedDb.execute("DELETE FROM listening_cues WHERE cue_id='CET4-2025-12-1-SEG-N2-q3'");
      const review = await patchItemReview(verifiedDb, 'CET4-2025-12-1-03', { audioMapping: 'verified' });
      expect(review.body.itemPublishable).toBe(false);
      await verifiedDb.execute("UPDATE items SET audio_mapping=NULL WHERE item_id='CET4-2025-12-1-04'");
      const audit = (await validatePaperForPublish(verifiedDb, 'CET4-2025-12-1'))!;
      expect(audit.publishableItems).toBe(55);
      expect(audit.listeningAudit.missingCueOrEvidenceItems).toContain('CET4-2025-12-1-03');
      expect(audit.examPublishable).toBe(false);
    } finally {
      await verifiedApp.close();
    }
  });

  it('Day 4 #3 & #4: pre-deadline in-flight edits (750ms & 1200ms) land with SAVE_DELAYED_AT_DEADLINE; post-deadline writes & pendingDrafts rejected', async () => {
    const startMs = 1_700_000_000_000;
    const timeScale = 3600; // 180m NETEM1 = 3000ms real time
    const exam = (
      await app.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: { exam: 'NETEM1', paperId: 'FIXTURE-EXAM-NETEM1-FLOW', timeScale, nowMs: startMs },
      })
    ).json();
    const { attemptId, tabLeaseToken } = exam;
    const endRealMs = computeExamEndRealMs('NETEM1', startMs, timeScale);
    expect(exam.examEndRealMs).toBe(endRealMs);

    // Save `old` before deadline
    const saveOld = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${attemptId}/card`,
      payload: {
        itemId: 'task-w1',
        textDraft: 'old',
        clientEditedAtMs: endRealMs - 1000,
        tabLeaseToken,
        nowMs: endRealMs - 900,
      },
    });
    expect(saveOld.statusCode).toBe(200);

    // GET /state right after deadline (+600ms, within IN_FLIGHT_DEADLINE_GRACE_MS) MUST NOT prematurely auto-freeze `old`!
    const stateMidGrace = await app.inject({
      method: 'GET',
      url: `/api/exam/attempts/${attemptId}/state?tabLeaseToken=${tabLeaseToken}&nowMs=${endRealMs + 600}`,
    });
    expect(stateMidGrace.statusCode).toBe(200);
    expect(stateMidGrace.json().status).toBe('in_progress');

    // Pre-deadline edit initiated at endRealMs - 200ms arriving 1200ms late (at endRealMs + 1000ms < grace 1800ms) -> accepted + SAVE_DELAYED_AT_DEADLINE!
    const saveLatest = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${attemptId}/card`,
      payload: {
        itemId: 'task-w1',
        textDraft: 'latest',
        clientEditedAtMs: endRealMs - 200,
        tabLeaseToken,
        nowMs: endRealMs + 1000,
      },
    });
    expect(saveLatest.statusCode).toBe(200);
    expect(saveLatest.json().acceptedViaDeadlineGrace).toBe(true);

    // Post-deadline NEW edit (clientEditedAtMs >= endRealMs) -> strictly 403 STOP_WRITING_LOCKED!
    const postEdit = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${attemptId}/card`,
      payload: {
        itemId: 'task-w1',
        textDraft: 'post-deadline-cheat',
        clientEditedAtMs: endRealMs + 50,
        tabLeaseToken,
        nowMs: endRealMs + 1100,
      },
    });
    expect(postEdit.statusCode).toBe(403);
    expect(postEdit.json().error).toBe('STOP_WRITING_LOCKED');

    // Past grace window -> strictly 403 STOP_WRITING_LOCKED even with old clientEditedAtMs!
    const pastGrace = await app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${attemptId}/card`,
      payload: {
        itemId: 'task-w1',
        textDraft: 'too-late',
        clientEditedAtMs: endRealMs - 200,
        tabLeaseToken,
        nowMs: endRealMs + IN_FLIGHT_DEADLINE_GRACE_MS + 100,
      },
    });
    expect(pastGrace.statusCode).toBe(403);

    // Bug #4: POST /submit with non-empty pendingDrafts AFTER FINISHED -> strictly 403 POST_DEADLINE_DRAFT_REJECTED!
    const postPendingSubmit = await app.inject({
      method: 'POST',
      url: `/api/exam/attempts/${attemptId}/submit`,
      payload: {
        tabLeaseToken,
        nowMs: endRealMs + 1150,
        pendingDrafts: [{ itemId: 'task-t1', textDraft: 'sneaky post-deadline addition' }],
      },
    });
    expect(postPendingSubmit.statusCode).toBe(403);
    expect(postPendingSubmit.json().error).toBe('POST_DEADLINE_DRAFT_REJECTED');

    // Clean submit freezes `latest` AND marks strictCompletionValid: false with SAVE_DELAYED_AT_DEADLINE!
    const finalSub = await app.inject({
      method: 'POST',
      url: `/api/exam/attempts/${attemptId}/submit`,
      payload: { tabLeaseToken, nowMs: endRealMs + 1200 },
    });
    expect(finalSub.statusCode).toBe(200);
    const snap = finalSub.json();
    expect(snap.strictCompletionValid).toBe(false);
    expect((snap.answers as Array<{ itemId: string; text: string }>).find((a) => a.itemId === 'task-w1')?.text).toBe('latest');
    expect((snap.anomalies as Array<{ type: string }>).some((a) => a.type === 'SAVE_DELAYED_AT_DEADLINE')).toBe(true);
  });

  it('Day 4 Mainline: CET4-2025-12-1 official paper flows through writing, listening segment, reading & workbench validation without fixtures', async () => {
    // 1. Official writing catalog exposes CET4-2025-12-1-0W (isFixture: false)
    const writingList = (await app.inject({ method: 'GET', url: '/api/official/writing-items' })).json();
    const cet4Writing = writingList.items.find((i: { itemId: string }) => i.itemId === 'CET4-2025-12-1-0W');
    expect(cet4Writing).toBeDefined();
    expect(cet4Writing.isFixture).toBe(false);
    expect(cet4Writing.directions).toContain('student union');

    // 2. Official attempt on CET4-2025-12-1: writing freeze + second draft + restore
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'CET4-2025-12-1', mode: 'practice', exam: 'CET4' },
      })
    ).json();

    const w1 = await app.inject({
      method: 'POST',
      url: '/api/tutor/review-draft',
      payload: {
        attemptId: att.attemptId,
        itemId: 'CET4-2025-12-1-0W',
        questionType: 'cet_essay',
        requestId: 'official-w1-001',
        draftStage: 'first',
        confirmedText: 'I suggest holding a student art night.',
      },
    });
    expect(w1.statusCode).toBe(200);
    const wRestore = (await app.inject({ method: 'GET', url: `/api/attempts/${att.attemptId}` })).json();
    expect(wRestore.subjective['CET4-2025-12-1-0W'].firstDraftFrozen).toBe(true);

    // L2 practice is available without marking the timeline as verified.
    const segmentPath = '/api/attempts/' + att.attemptId;
    const segment = await app.inject({ method:'GET', url:segmentPath+'?segmentId=CET4-2025-12-1-SEG-N1' });
    expect(segment.json().segment).toMatchObject({ timelineVerified: false, cues: [] });
    const subtitles = await app.inject({ method:'POST', url:segmentPath+'/segments/CET4-2025-12-1-SEG-N1/subtitles',
      payload:{actionId:'official-seg-n1-sub'} });
    expect(subtitles.json().cues.length).toBeGreaterThan(0);

    // 4. Official reading check + independent revision on CET4-2025-12-1-46 (verified key: A)
    const rChk = await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/questions/CET4-2025-12-1-46/check`,
      payload: { selectedAnswer: 'A', actionId: 'official-r46-chk' },
    });
    expect(rChk.statusCode).toBe(200);
    expect(rChk.json().isCorrect).toBe(true);

    // 5. Honest workbench validation: missing local MP3/PDF -> examPublishable stays false!
    const db = await createTestDb();
    try {
      const rep = await prepareCet4202512Set1(db, '/nonexistent-dir-check');
      expect(rep.validation?.examPublishable).toBe(false);
      expect(rep.validation?.fullAudioReady).toBe(false);
    } finally {
      await db.close();
    }
  });

  it('Day 4 N02/N03/N05/N07/N09: independent non-listening pedagogy rules with fallback_unverified marking', async () => {
    // N02: Cloze cross-sentence contrast without revealing sibling blanks
    const n02 = evaluateClozeContextContrast({
      blankId: 'cloze-1',
      prevSentence: 'The proposal appeared promising in early trials.',
      targetSentence: 'However, independent researchers found the data ___ convincing.',
      nextSentence: 'Several labs failed to reproduce the core outcome.',
      discourseMarker: 'However',
      selectedWord: 'highly',
      correctWord: 'barely',
    });
    expect(n02.aiStatus).toBe('fallback_unverified');
    expect(n02.otherBlanksRevealed).toBe(false);
    expect(n02.crossSentenceContrast).toContain('However');

    // N03: Reading scope over-generalization & Kaoyan viewpoint attribution distinction
    const n03Scope = evaluateReadingScopeAndAttribution({
      questionType: 'cet_reading',
      itemId: 'r-48',
      userCircledEvidenceIds: ['P2.2'],
      trueEvidenceIds: ['P2.2'],
      selectedOption: 'B',
      correctOption: 'A',
    });
    expect(n03Scope.errorCategory).toBe('scope_overgeneralization_word_match');

    const n03Attr = evaluateReadingScopeAndAttribution({
      questionType: 'netem_reading',
      itemId: 'netem-21',
      userCircledEvidenceIds: ['P3.1'],
      trueEvidenceIds: ['P3.1'],
      selectedOption: 'C',
      correctOption: 'D',
      citedSpeaker: 'Professor Smith',
      authorStance: 'sceptical of rapid deregulation',
    });
    expect(n03Attr.errorCategory).toBe('viewpoint_attribution_error');
    expect(n03Attr.diagnosisZh).toContain('Professor Smith');

    // N05: NETEM2 headings example-only vs main-theme check keeping other paragraphs closed
    const n05 = evaluateHeadingsMainIdea({
      paragraphId: 'P2',
      selectedHeading: 'A) A teenager who quit social media',
      correctHeading: 'D) Shifting habits in youth digital consumption',
      exampleSnippet: '16-year-old Leo deleted two apps',
      mainThemeSummary: 'broad generational shift across teenagers',
    });
    expect(n05.otherParagraphsClosed).toBe(true);
    expect(n05.errorCategory).toBe('example_instead_of_main_theme');

    // N07 & N09 via evaluateSubjectiveDraft
    const db = await createTestDb();
    try {
      const now = new Date().toISOString();
      await db.execute(`INSERT INTO attempts (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
         VALUES ('att-n07-n09', 'local-learner-1', 'FIXTURE-NON-LISTENING', 'v1', 'NETEM1', 'practice', 'in_progress', 1700000000000, $1)`, [now]);

      // N07: NETEM1 underlined_en_zh vs NETEM2 passage_en_zh
      const n07a = await evaluateSubjectiveDraft({
        db,
        attemptId: 'att-n07-n09',
        mode: 'practice',
        itemId: 'netem1-t46',
        questionType: 'underlined_en_zh',
        requestId: 'req-n07a',
        confirmedText: '这一制度变化促使公众重新审视科学证据。',
        enZhSpec: { underlinedSpanText: 'This institutional shift prompted the public to re-examine scientific evidence.' },
      });
      expect(n07a.requirementsAlignment[0].requirementId).toBe('underlined_span_fidelity');

      const n07b = await evaluateSubjectiveDraft({
        db,
        attemptId: 'att-n07-n09',
        mode: 'practice',
        itemId: 'netem2-t45',
        questionType: 'passage_en_zh',
        requestId: 'req-n07b',
        confirmedText: '远程办公既降低了通勤成本，也带来了团队沟通的新挑战。',
        enZhSpec: { requiredInfoUnits: ['通勤成本', '团队沟通'] },
      });
      expect(n07b.requirementsAlignment.every((r) => r.status === 'covered')).toBe(true);

      // N09: NETEM1 table unit miswriting (% instead of per 100 households) & NETEM2 static chart fake growth wording
      const n09Table = await evaluateSubjectiveDraft({
        db,
        attemptId: 'att-n07-n09',
        mode: 'practice',
        itemId: 'netem1-w52',
        questionType: 'table',
        requestId: 'req-n09-table',
        confirmedText: 'Air conditioner ownership reached 145 percent in urban areas.',
        hasStructuredVisualData: true,
        visualFactSpec: { expectedUnit: 'per 100 households' },
      });
      expect(n09Table.requirementsAlignment[0].status).toBe('missing');
      expect(n09Table.topIssues[0].minimalEdit).toContain('per 100 households');

      const n09Chart = await evaluateSubjectiveDraft({
        db,
        attemptId: 'att-n07-n09',
        mode: 'practice',
        itemId: 'netem2-w52',
        questionType: 'chart',
        requestId: 'req-n09-chart',
        confirmedText: 'Student preference for online study increased sharply in this single-year survey.',
        hasStructuredVisualData: true,
        visualFactSpec: { isStaticComparison: true },
      });
      expect(n09Chart.requirementsAlignment[0].status).toBe('missing');
      expect(n09Chart.requirementsAlignment[0].requirementId).toBe('static_chart_no_fake_trend');
    } finally {
      await db.close();
    }
  });

  it('Day 5: rerun protects blocked/reviewed items (Q26/Q22), unifies publish gate (32/57), and verifies Q22=D & Q26-35 verbatim PDF', async () => {
    const db = await createTestDb();
    try {
      const rep1 = await prepareCet4202512Set1(db);
      expect(rep1.validation?.totalItems).toBe(57);
      expect(rep1.validation?.publishableItems).toBe(32); // 0W + 26-55 + 0T (all verbatim PDF!)
      expect(rep1.validation?.gaps.unverifiedAudioCount).toBe(25);
      expect(rep1.validation?.fullAudioReady).toBe(false);
      expect(rep1.validation?.examPublishable).toBe(false);

      // Unified gate check: DB items.item_publishable MUST exactly equal validatePaperForPublish().publishableItems!
      const dbPubCount = (
        await db.queryOne(`SELECT COUNT(*) AS c FROM items WHERE paper_id = 'CET4-2025-12-1' AND item_publishable = 1`) as { c: number }
      ).c;
      expect(dbPubCount).toBe(rep1.validation?.publishableItems);

      // Verify Q22 conflict resolved to PDF key D (shoes/uniform policy) and Q26 verbatim matches PDF Page 3
      const q22Row = await db.queryOne(`SELECT payload_json FROM items WHERE item_id = 'CET4-2025-12-1-22'`) as { payload_json: string };
      const q22 = JSON.parse(q22Row.payload_json);
      expect(q22.answerKey).toBe('D');
      expect(q22.sourceConflict.xdfClaim).toContain('impolite way');
      expect(q22.evidenceExcerpt).toContain('shoes');

      const matA = await db.queryOne(`SELECT content_json FROM materials WHERE material_id = 'CET4-2025-12-1-A'`) as { content_json: string };
      expect(matA.content_json).toContain('maximize their ___26___ of making the best decision');
      expect(matA.content_json).not.toContain('decision paralysis');

      // Day 5 #2-1: Mark Q26 blocked/blocked and Q22 blocked -> rerun MUST protect both (never reset to draft/reviewed!)
      await db.execute(`UPDATE items SET transcription_state = 'blocked', key_state = 'blocked', item_publishable = 0 WHERE item_id = 'CET4-2025-12-1-26'`);
      await db.execute(`UPDATE items SET key_state = 'blocked', item_publishable = 0 WHERE item_id = 'CET4-2025-12-1-22'`);

      const rep2 = await prepareCet4202512Set1(db);
      expect(rep2.structuredItemsProtected).toBe(57);
      const q26After = await db.queryOne(`SELECT transcription_state, key_state, item_publishable FROM items WHERE item_id = 'CET4-2025-12-1-26'`) as Record<string, unknown>;
      const q22After = await db.queryOne(`SELECT key_state, item_publishable FROM items WHERE item_id = 'CET4-2025-12-1-22'`) as Record<string, unknown>;
      expect(q26After.transcription_state).toBe('blocked');
      expect(q26After.key_state).toBe('blocked');
      expect(q26After.item_publishable).toBe(0);
      expect(q22After.key_state).toBe('blocked');
    } finally {
      await db.close();
    }
  });

  it('Day 5: N02/N03/N05 wired into live HTTP business routes and official CET4-2025-12-1 catalog/word-bank/reading', async () => {
    // Live N02/N03/N05 HTTP route
    const n02Res = await app.inject({
      method: 'POST',
      url: '/api/tutor/non-listening-diagnosis',
      payload: {
        kind: 'cloze',
        blankId: 'cloze-1',
        prevSentence: 'Early trials looked promising.',
        targetSentence: 'However, later checks found the proof ___ convincing.',
        nextSentence: 'Labs failed to reproduce it.',
        discourseMarker: 'However',
        selectedWord: 'highly',
        correctWord: 'barely',
      },
    });
    expect(n02Res.statusCode).toBe(200);
    expect(n02Res.json().crossSentenceContrast).toContain('However');

    const n05Res = await app.inject({
      method: 'POST',
      url: '/api/tutor/non-listening-diagnosis',
      payload: {
        kind: 'headings',
        paragraphId: 'P2',
        selectedHeading: 'A) One teen quits apps',
        correctHeading: 'D) Youth digital shift',
        exampleSnippet: '16-year-old Leo deleted two apps',
        mainThemeSummary: 'broad generational shift',
      },
    });
    expect(n05Res.statusCode).toBe(200);
    expect(n05Res.json().otherParagraphsClosed).toBe(true);

    // Live official catalog + official word bank + official reading N03 explain
    const cat = (await app.inject({ method: 'GET', url: '/api/official/papers/CET4-2025-12-1/catalog' })).json();
    expect(cat.examReady).toBe(false);
    expect(cat.personalExamReady).toBe(true);
    expect(cat.readingMaterials.every((m: { publishable: boolean }) => m.publishable)).toBe(true);
    expect(cat.listeningSegments.every((s: { publishable: boolean }) => !s.publishable)).toBe(true);

    const wb = (await app.inject({ method: 'GET', url: '/api/official/word-bank/CET4-2025-12-1' })).json();
    expect(wb.publishable).toBe(true);
    expect(wb.blanks.length).toBe(10);
    expect(wb.wordBank.length).toBe(15);

    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'CET4-2025-12-1', mode: 'practice', exam: 'CET4' },
      })
    ).json();
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/questions/CET4-2025-12-1-46/check`,
      payload: { selectedAnswer: 'B', actionId: 'official-46-wrong-n03' },
    });
    const explainN03 = await app.inject({
      method: 'POST',
      url: '/api/tutor/explain',
      payload: {
        attemptId: att.attemptId,
        itemId: 'CET4-2025-12-1-46',
        requestId: 'req-official-46-n03',
        action: 'explain',
      },
    });
    expect(explainN03.statusCode).toBe(200);
    expect(explainN03.json().payload.explanation).toContain('范围与归属辨析');
  });

  it('Day 6: isolates official translation grading, tightens full-exam publish checks, strips word-bank answers, binds attempt_slot diagnosis, verifies auto_aligned cues & 3-metric stats', async () => {
    // 1. Defect #1: Official CET4-2025-12-1-0T (民营经济) MUST NOT leak bridge fixture text ("Many people cross it every day")
    const transAtt = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'CET4-2025-12-1', mode: 'practice', exam: 'CET4' },
      })
    ).json();
    const transRev = await app.inject({
      method: 'POST',
      url: '/api/tutor/review-draft',
      payload: {
        attemptId: transAtt.attemptId,
        itemId: 'CET4-2025-12-1-0T',
        questionType: 'zh_en',
        requestId: 'day6-official-trans-review-1',
        confirmedText: 'By the end of March 2025, China had 5.7 million private enterprises, accounting for 92.3% of all enterprises.',
        draftStage: 'first',
      },
    });
    expect(transRev.statusCode).toBe(200);
    const revStr = JSON.stringify(transRev.json());
    expect(revStr).not.toContain('Many people cross it every day');
    expect(revStr).not.toContain('现在每天有许多人经过');
    expect(revStr).toContain('民营经济');
    expect(transRev.json().requirementsAlignment.slice(0,2)).toMatchObject([
      {status:'needs_verification'},
      {status:'needs_verification', note:expect.stringContaining('57 million')},
    ]);

    // 2. Defect #2: Even if audio_mapping='verified' & fullAudioReady=true, placeholder/auto_aligned segments MUST keep examPublishable=false
    const checkDb = await createTestDb();
    const checkApp = await buildApp({ db: checkDb, autoImportManifest: true });
    await checkApp.ready();
    try {
      // Verify acoustic alignment imported 8 auto_aligned segments (ZERO human_verified) & 182 valid cues
      const segs = await checkDb.query(`SELECT segment_id, start_ms, end_ms, timing_source, review_state FROM listening_segments WHERE paper_id = 'CET4-2025-12-1'`) as Array<Record<string, unknown>>;
      expect(segs.length).toBe(8);
      expect(segs.every((s) => s.timing_source === 'auto_aligned')).toBe(true);
      expect(segs.some((s) => s.timing_source === 'human_verified')).toBe(false);
      const cueCnt = (
        await checkDb.queryOne(`SELECT COUNT(*) AS c FROM listening_cues lc JOIN listening_segments ls ON ls.segment_id = lc.segment_id WHERE ls.paper_id = 'CET4-2025-12-1'`) as { c: number }
      ).c;
      expect(cueCnt).toBe(182);

      // Flip ONLY audio_mapping & full_audio_json while leaving segments auto_aligned (and also test placeholder!)
      await checkDb.execute(`UPDATE items SET audio_mapping = 'verified' WHERE paper_id = 'CET4-2025-12-1' AND type IN ('listen_news','listen_conversation','listen_passage')`);
      const faRow = await checkDb.queryOne(`SELECT full_audio_json FROM papers WHERE paper_id = 'CET4-2025-12-1'`) as { full_audio_json: string };
      const fa = JSON.parse(faRow.full_audio_json) as Record<string, unknown>;
      fa.reviewState = 'reviewed';
      fa.stopWritingVerified = true;
      fa.stopWritingAtMs = 1370150;
      await checkDb.execute(`UPDATE papers SET full_audio_json = $1 WHERE paper_id = 'CET4-2025-12-1'`, [JSON.stringify(fa)]);

      const stillBlockedAuto = (await validatePaperForPublish(checkDb, 'CET4-2025-12-1'))!;
      expect(stillBlockedAuto.fullAudioReady).toBe(true);
      expect(stillBlockedAuto.listeningAudit.ready).toBe(false);
      expect(stillBlockedAuto.examPublishable).toBe(false);

      await checkDb.execute(`UPDATE listening_segments SET timing_source = 'placeholder' WHERE paper_id = 'CET4-2025-12-1'`);
      const stillBlockedPlaceholder = (await validatePaperForPublish(checkDb, 'CET4-2025-12-1'))!;
      expect(stillBlockedPlaceholder.listeningAudit.ready).toBe(false);
      expect(stillBlockedPlaceholder.examPublishable).toBe(false);

      await checkApp.close();
    } catch (err) {
      await checkApp.close().catch(() => {});
      throw err;
    }

    // 3. Defect #4: Official word-bank init endpoint MUST NOT leak targetWord or chainConflictHint
    const wbRes = await app.inject({ method: 'GET', url: '/api/official/word-bank/CET4-2025-12-1' });
    expect(wbRes.statusCode).toBe(200);
    const wbJson = wbRes.json();
    expect(wbJson.blanks.length).toBe(10);
    for (const b of wbJson.blanks as Array<Record<string, unknown>>) {
      expect(b.targetWord).toBeUndefined();
      expect(b.chainConflictHint).toBeUndefined();
      expect(typeof b.printedNo).toBe('number');
    }

    // 4. Defect #5: attempt_slot diagnosis binds to real attemptId/itemId & hint_level gating (no answer leak before unlock; exam mode blocked)
    const slotAtt = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'CET4-2025-12-1', mode: 'practice', exam: 'CET4' },
      })
    ).json();
    const diagL0 = await app.inject({
      method: 'POST',
      url: '/api/tutor/non-listening-diagnosis',
      payload: {
        kind: 'attempt_slot',
        attemptId: slotAtt.attemptId,
        itemId: 'CET4-2025-12-1-26',
        selectedWord: 'A) access',
      },
    });
    expect(diagL0.statusCode).toBe(200);
    expect(diagL0.json().answerUnlocked).toBe(false);
    expect(diagL0.json().diagnosisZh).not.toContain('chance');

    await app.inject({
      method: 'POST',
      url: `/api/attempts/${slotAtt.attemptId}/slots/check`,
      payload: { slotValues: { 'CET4-2025-12-1-26': 'A) access' }, actionId: 'day6-slot-check-26' },
    });
    const diagUnlocked = await app.inject({
      method: 'POST',
      url: '/api/tutor/non-listening-diagnosis',
      payload: {
        kind: 'attempt_slot',
        attemptId: slotAtt.attemptId,
        itemId: 'CET4-2025-12-1-26',
        selectedWord: 'A) access',
      },
    });
    expect(diagUnlocked.statusCode).toBe(200);
    expect(diagUnlocked.json().answerUnlocked).toBe(true);
    expect(diagUnlocked.json().diagnosisZh).toContain('chance');

    // Exam mode attempt MUST be rejected with 403
    const examFlow = (
      await app.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: { exam: 'CET4', paperId: 'FIXTURE-EXAM-CET4-FLOW', timeScale: 1 },
      })
    ).json();
    const diagExamBlocked = await app.inject({
      method: 'POST',
      url: '/api/tutor/non-listening-diagnosis',
      payload: {
        kind: 'attempt_slot',
        attemptId: examFlow.attemptId,
        itemId: 'CET4-2025-12-1-26',
      },
    });
    expect(diagExamBlocked.statusCode).toBe(403);

    // 5. Strictly separated 3-metric progress report (51 technical vs 784 positions vs 14 papers)
    const progRes = await app.inject({ method: 'GET', url: '/api/progress/summary' });
    expect(progRes.statusCode).toBe(200);
    const prog = progRes.json();
    expect(prog.technicalAcceptance51.totalCases).toBe(51);
    expect(prog.itemTranscription784.totalPositions).toBe(784);
    expect(prog.itemTranscription784.listeningSegments.timingSourceCounts.auto_aligned).toBe(8);
    expect(prog.fullPaperPublish14.totalPapers).toBe(14);
    expect(prog.fullPaperPublish14.examPublishablePapers).toBe(0);
  });
});
