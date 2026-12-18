import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.js';
import { createTestDb } from '../server/db/database.js';
import {
  computeListeningSnippet,
  validateListeningSegment,
} from '../server/services/listeningEngine.js';
import {
  FIXTURE_LISTENING_CONV_8_11,
  FIXTURE_LISTENING_MEETING,
  type ListeningFixtureSegment,
} from './fixtures/regressionFixtures.js';

describe('InkPrep 2025 Day 2 Listening, Web Audio Snippet & Profile-Aware AI Suite', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp({
      db: await createTestDb(),
      env: { ...process.env, LLM_API_KEY: '' },
      autoImportManifest: true,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('serves exact-duration WAV fixtures with HTTP 200 and 206 Range support', async () => {
    const full = await app.inject({ method: 'GET', url: '/api/fixtures/audio/meeting-20s.wav' });
    expect(full.statusCode).toBe(200);
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.headers['content-type']).toBe('audio/wav');
    // 20,000 ms @ 22050 Hz 16-bit mono = 441,000 samples * 2 + 44 header = 882,044 bytes
    expect(Number(full.headers['content-length'])).toBe(882044);

    const partial = await app.inject({
      method: 'GET',
      url: '/api/fixtures/audio/conv-8-11-32s.wav',
      headers: { range: 'bytes=0-1023' },
    });
    expect(partial.statusCode).toBe(206);
    expect(partial.headers['content-range']).toBe('bytes 0-1023/1411244');
    expect(partial.rawPayload.length).toBe(1024);
  });

  it('L01 & L02 & L03: withholds cues before subtitle unlock, unlocks segment-wide subtitles, isolates per-question red evidence', async () => {
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-LISTENING-MEETING', mode: 'practice', exam: 'CET4' },
      })
    ).json();

    // L02: Initial state withholds all subtitle cues
    const initial = (await app.inject({ method: 'GET', url: `/api/attempts/${att.attemptId}` })).json();
    expect(initial.segment.subtitlesEnabled).toBe(false);
    expect(initial.segment.cues).toEqual([]);

    // L03 Step 1: Unlock subtitles on L1 -> enables segment subtitles for both L1 and L2
    const h1 = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L1/hint`,
        payload: { expectedLevel: 0, actionId: 'l03-1' },
      })
    ).json();
    expect(h1.currentLevel).toBe(1);
    expect(h1.cues.length).toBeGreaterThan(0);

    // L03 Step 2: Unlock red highlight ONLY for L1 (s2); L2 remains at level 1 without evidenceCueIds
    const h2 = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L1/hint`,
        payload: { expectedLevel: 1, actionId: 'l03-2' },
      })
    ).json();
    expect(h2.currentLevel).toBe(2);
    expect(h2.hint.evidenceCueIds).toEqual(['s2']);

    const afterL1Red = (await app.inject({ method: 'GET', url: `/api/attempts/${att.attemptId}` })).json();
    const q1 = afterL1Red.questions.find((q: { itemId: string }) => q.itemId === 'L1');
    const q2 = afterL1Red.questions.find((q: { itemId: string }) => q.itemId === 'L2');
    expect(q1.hintLevel).toBe(2);
    expect(q1.hint.evidenceCueIds).toEqual(['s2']);
    expect(q2.hintLevel).toBe(1);
    expect(q2.hint.evidenceCueIds).toBeUndefined();
  });

  it('L07 & L08 & L10 & L04: exact 0-7s and 3-10s Web Audio snippet bounds, repeated replay stays at Level 3, Level 4 reveals only focused question with both blind & post-snippet drafts preserved', async () => {
    // L07: Pure interval calculation on 20s meeting fixture
    const l1Plan = computeListeningSnippet(FIXTURE_LISTENING_MEETING, FIXTURE_LISTENING_MEETING.questions[0]);
    const l2Plan = computeListeningSnippet(FIXTURE_LISTENING_MEETING, FIXTURE_LISTENING_MEETING.questions[1]);
    expect(l1Plan.ready).toBe(true);
    expect(l1Plan.clips[0]).toMatchObject({ startMs: 0, endMs: 7000, cueIds: ['s1', 's2'] });
    expect(l2Plan.ready).toBe(true);
    expect(l2Plan.clips[0]).toMatchObject({ startMs: 3000, endMs: 10000, cueIds: ['s2', 's3'] });

    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-LISTENING-MEETING', mode: 'practice', exam: 'CET4' },
      })
    ).json();

    // Blind draft B for L1 before any hint
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: 'L1', selectedAnswer: 'B' },
    });

    // Advance L1 through steps 1 -> 2 -> 3
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L1/hint`,
      payload: { expectedLevel: 0, actionId: 'l10-1' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L1/hint`,
      payload: { expectedLevel: 1, actionId: 'l10-2' },
    });
    const step3 = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L1/hint`,
        payload: { expectedLevel: 2, actionId: 'l10-3' },
      })
    ).json();
    expect(step3.currentLevel).toBe(3);
    expect(step3.hint.revealed).toBeUndefined(); // Answer NOT revealed at Step 3!

    // L08: Repeat snippet replay 3 times -> stays strictly at Level 3, answer never leaked
    for (let i = 1; i <= 3; i++) {
      const rep = (
        await app.inject({
          method: 'POST',
          url: `/api/attempts/${att.attemptId}/segments/meeting/snippet-replay`,
          payload: { itemId: 'L1', clipId: l1Plan.clips[0].clipId, startMs: 0, endMs: 7000 },
        })
      ).json();
      expect(rep.hintLevel).toBe(3);
      expect(rep.replayCount).toBe(i + 1); // +1 from entering step 3
    }

    // L10: Learner changes L1 draft to C after snippet replay, then clicks Step 4
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: 'L1', selectedAnswer: 'C' },
    });
    const step4 = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L1/hint`,
        payload: { expectedLevel: 3, actionId: 'l10-4' },
      })
    ).json();
    expect(step4.currentLevel).toBe(4);
    expect(step4.hint.revealed.answer).toBe('C');

    // Verify L1 preserves BOTH original blind answer B and edited draft C, while L2 stays unrevealed (L04 / L10)
    const state = (await app.inject({ method: 'GET', url: `/api/attempts/${att.attemptId}` })).json();
    const q1 = state.questions.find((q: { itemId: string }) => q.itemId === 'L1');
    const q2 = state.questions.find((q: { itemId: string }) => q.itemId === 'L2');
    expect(q1.firstIndependentAnswer).toBe('B');
    expect(q1.draftAnswer).toBe('C');
    expect(q2.hint.revealed).toBeUndefined();
  });

  it('L05 & L09: validates broken segments accurately and handles start-of-segment, adjacent, disjoint, and missing-cue snippet edge cases', () => {
    // L09 Case 1: Evidence at very start of segment (s1) -> singleCueOnly, label "再听这一句"
    const startQ = { ...FIXTURE_LISTENING_MEETING.questions[0], evidenceCueIds: ['s1'] };
    const startPlan = computeListeningSnippet(FIXTURE_LISTENING_MEETING, startQ);
    expect(startPlan.ready).toBe(true);
    expect(startPlan.clips).toHaveLength(1);
    expect(startPlan.clips[0]).toMatchObject({
      startMs: 0,
      endMs: 3000,
      singleCueOnly: true,
      replayButtonLabel: '再听这一句',
    });

    // L09 Case 2: Adjacent multi-cue evidence (s2, s3) -> merged single clip [0, 10000)
    const adjQ = { ...FIXTURE_LISTENING_MEETING.questions[0], evidenceCueIds: ['s2', 's3'] };
    const adjPlan = computeListeningSnippet(FIXTURE_LISTENING_MEETING, adjQ);
    expect(adjPlan.clips).toHaveLength(1);
    expect(adjPlan.clips[0]).toMatchObject({ startMs: 0, endMs: 10000, cueIds: ['s1', 's2', 's3'] });

    // L09 Case 3: Disjoint multi-cue evidence on 4-utterance conv -> 2 ordered clips
    const disjQ = { ...FIXTURE_LISTENING_CONV_8_11.questions[0], evidenceCueIds: ['u1', 'u4'] };
    const disjPlan = computeListeningSnippet(FIXTURE_LISTENING_CONV_8_11, disjQ);
    expect(disjPlan.clips).toHaveLength(2);
    expect(disjPlan.clips[0]).toMatchObject({ startMs: 2000, endMs: 6000, singleCueOnly: true });
    expect(disjPlan.clips[1]).toMatchObject({ startMs: 10000, endMs: 18000, cueIds: ['u3', 'u4'] });

    // L09 Case 4: Missing cue alignment -> ready=false, notice without revealing answer
    const missingQ = { ...FIXTURE_LISTENING_MEETING.questions[0], evidenceCueIds: ['nonexistent'] };
    const missingPlan = computeListeningSnippet(FIXTURE_LISTENING_MEETING, missingQ);
    expect(missingPlan.ready).toBe(false);
    expect(missingPlan.notice).toContain('待校对');

    // L05: Validator catches missing spoken question, out-of-bounds cue, and missing evidence
    const brokenSeg: ListeningFixtureSegment = {
      ...FIXTURE_LISTENING_MEETING,
      cues: [
        { id: 's1', sentenceId: 's1', kind: 'utterance', rangeMs: [0, 25000], text: 'overflow' },
      ],
      questions: [
        { ...FIXTURE_LISTENING_MEETING.questions[0], spokenCueId: null, evidenceCueIds: ['missing-cue'] },
      ],
    };
    const val = validateListeningSegment(brokenSeg);
    expect(val.canBlindPlay).toBe(false);
    expect(val.canSyncSubtitles).toBe(false);
    expect(val.canFullHints).toBe(false);
    expect(val.issues).toContain('cue_out_of_bounds:s1');
    expect(val.issues).toContain('missing_spoken_question:L1');
    expect(val.issues).toContain('missing_or_mismatched_evidence:L1');
  });

  it('L06 & A09: preserves blind Q8 answer after subtitles opened for Q9, marks shared-evidence siblings without leaking answers, and caps trend votes per segment', async () => {
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-LISTENING-CONV', mode: 'practice', exam: 'CET4' },
      })
    ).json();

    // Student blind-answers Q8 correctly (C) BEFORE opening subtitles
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: 'conv-8', selectedAnswer: 'C' },
    });

    // Student opens subtitles (Step 1) and red highlight (Step 2) for Q9 (evidence cue = u2, shared with Q8 & Q10!)
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/segments/conv-8-11/questions/conv-9/hint`,
      payload: { expectedLevel: 0, actionId: 'l06-h1' },
    });
    const h2 = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att.attemptId}/segments/conv-8-11/questions/conv-9/hint`,
        payload: { expectedLevel: 1, actionId: 'l06-h2' },
      })
    ).json();

    // A09: Sibling questions sharing u2 (conv-8, conv-10) are marked seen_related_evidence, answers remain hidden
    expect(h2.relatedSiblingMarked).toContain('conv-10');

    // Student answers Q9 and Q10 AFTER seeing subtitles/red highlight
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: 'conv-9', selectedAnswer: 'B' },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: 'conv-10', selectedAnswer: 'A' },
    });

    // Submit segment
    const checked = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att.attemptId}/segments/conv-8-11/check`,
        payload: { actionId: 'l06-check' },
      })
    ).json();

    const r8 = checked.results.find((r: { itemId: string }) => r.itemId === 'conv-8');
    const r9 = checked.results.find((r: { itemId: string }) => r.itemId === 'conv-9');
    const r10 = checked.results.find((r: { itemId: string }) => r.itemId === 'conv-10');
    expect(r8.blindAnswer).toBe('C');
    expect(r9.blindAnswer).toBeNull();
    expect(r10.seenRelatedEvidence).toBe(true);
    expect(r10.eligibleForIndependentTrend).toBe(false);
    // At most 1 trend vote per skill per segment
    expect(checked.trendVotesRecorded.filter((s: string) => s === 'listening.final_decision').length).toBeLessThanOrEqual(1);
  });

  it('A01 & A02 & A03 & A04: produces profile-differentiated explanations and plans for identical wrong choice, simplifies follow-up, and protects in_progress plans', async () => {
    // Load Profile A (perception_weak)
    const pA = (
      await app.inject({
        method: 'POST',
        url: '/api/dev/seed-profile',
        payload: { profileId: 'perception_weak' },
      })
    ).json();
    expect(pA.snapshot.confirmedErrorTags).toContain('speech_perception_missed_verb');
    expect(pA.updatedPlan.tasks[0].title).toContain('辨音');

    const attA = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-LISTENING-MEETING', mode: 'practice', exam: 'CET4' },
      })
    ).json();
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${attA.attemptId}/draft`,
      payload: { itemId: 'L1', selectedAnswer: 'B' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${attA.attemptId}/segments/meeting/check`,
      payload: { actionId: 'a01-chk-a' },
    });
    const expA = (
      await app.inject({
        method: 'POST',
        url: '/api/tutor/explain',
        payload: { attemptId: attA.attemptId, itemId: 'L1', requestId: 'a01-exp-a', action: 'explain' },
      })
    ).json();

    // Switch to Profile B (revision_logic_weak) and run exact same wrong selection B on L1
    const pB = (
      await app.inject({
        method: 'POST',
        url: '/api/dev/seed-profile',
        payload: { profileId: 'revision_logic_weak' },
      })
    ).json();
    expect(pB.snapshot.confirmedErrorTags).toContain('initial_plan_confusion');
    expect(pB.updatedPlan.tasks[0].title).toContain('改口逻辑');

    const expB = (
      await app.inject({
        method: 'POST',
        url: '/api/tutor/explain',
        payload: { attemptId: attA.attemptId, itemId: 'L1', requestId: 'a01-exp-b', action: 'explain' },
      })
    ).json();

    expect(expA.aiStatus).toBe('fallback_unverified');
    expect(expB.aiStatus).toBe('fallback_unverified');
    expect(expA.payload.explanation).not.toBe(expB.payload.explanation);
    expect(expA.payload.explanation).toContain('关掉字幕');
    expect(expA.payload.minimalContrast).toContain('辨音');
    expect(expB.payload.explanation).toContain('原计划');

    // A02: Follow-up asking for simplified explanation keeps context and stays scoped to L1
    const simple = (
      await app.inject({
        method: 'POST',
        url: '/api/tutor/follow-up',
        payload: {
          attemptId: attA.attemptId,
          itemId: 'L1',
          requestId: 'a02-simple',
          action: 'follow_up',
          userMessage: '换简单词说一下',
        },
      })
    ).json();
    expect(simple.payload.evidenceIds).toEqual(['s2']);
    expect(simple.payload.explanation).toContain('简单说');

    // Demo plans stay isolated. Start an independently generated learner plan.
    const learnerPlan=(await app.inject({method:'GET',url:'/api/learning/plans/current'})).json().plan;
    expect(learnerPlan.planId).not.toBe(pB.updatedPlan.planId);
    // A03 & A04: Starting a plan prevents async new plan generation from overwriting the in_progress plan
    const startRes = await app.inject({
      method: 'POST',
      url: `/api/learning/plans/${learnerPlan.planId}/start`,
    });
    expect(startRes.statusCode).toBe(200);

    await app.inject({
      method: 'POST',
      url: '/api/learning/plans',
      payload: { exam: 'CET4', budgetMinutes: 15 },
    });

    const currentPlan = (await app.inject({ method: 'GET', url: '/api/learning/plans/current' })).json();
    expect(currentPlan.plan.planId).toBe(learnerPlan.planId);
    expect(currentPlan.plan.status).toBe('in_progress');
  });

  it('P3-4.2: formal CET4 listening offline fallback distinguishes follow-up from explain with evidence-based replay advice', async () => {
    const formalDb = await createTestDb();
    const formalApp = await buildApp({
      db: formalDb,
      env: { ...process.env, LLM_API_KEY: '' },
      autoImportManifest: true,
    });
    await formalApp.ready();
    try {
      // Isolated in-memory human-verification simulation so formal CET4-2025-12-1 listening loads.
      await formalDb.execute(`UPDATE listening_segments SET review_state = 'reviewed', timing_source = 'human_verified' WHERE paper_id = 'CET4-2025-12-1'`);
      await formalDb.execute(`UPDATE items SET audio_mapping = 'verified', item_publishable = 1 WHERE paper_id = 'CET4-2025-12-1' AND type IN ('listen_news','listen_conversation','listen_passage')`);
      const faRow = await formalDb.queryOne(`SELECT full_audio_json FROM papers WHERE paper_id = 'CET4-2025-12-1'`) as { full_audio_json: string };
      const fa = JSON.parse(faRow.full_audio_json) as Record<string, unknown>;
      fa.reviewState = 'reviewed';
      fa.stopWritingVerified = true;
      fa.stopWritingAtMs = 1370150;
      await formalDb.execute(`UPDATE papers SET full_audio_json = $1 WHERE paper_id = 'CET4-2025-12-1'`, [JSON.stringify(fa)]);

      const att = (
        await formalApp.inject({
          method: 'POST',
          url: '/api/attempts',
          payload: { paperId: 'CET4-2025-12-1', mode: 'practice', exam: 'CET4' },
        })
      ).json();
      const segmentId = 'CET4-2025-12-1-SEG-P3';
      const itemId = 'CET4-2025-12-1-25';
      await formalApp.inject({
        method: 'PATCH',
        url: `/api/attempts/${att.attemptId}/draft`,
        payload: { itemId, selectedAnswer: 'D' },
      });
      const attempt = (
        await formalApp.inject({
          method: 'GET',
          url: `/api/attempts/${att.attemptId}?segmentId=${encodeURIComponent(segmentId)}`,
        })
      ).json();
      expect(attempt.segment.isFixture).toBe(false);

      // Locked follow-up is also distinct from locked explain and never leaks the answer/evidence.
      const lockedExplain = (
        await formalApp.inject({
          method: 'POST',
          url: '/api/tutor/explain',
          payload: { attemptId: att.attemptId, itemId, requestId: 'p342-locked-exp', action: 'explain' },
        })
      ).json();
      const lockedFollowUp = (
        await formalApp.inject({
          method: 'POST',
          url: '/api/tutor/follow-up',
          payload: {
            attemptId: att.attemptId,
            itemId,
            requestId: 'p342-locked-fu',
            action: 'follow_up',
            userMessage: '为什么我选的项错了？',
          },
        })
      ).json();
      expect(lockedExplain.aiStatus).toBe('fallback_unverified');
      expect(lockedFollowUp.aiStatus).toBe('fallback_unverified');
      expect(lockedFollowUp.groundTruthAnswer).toBeUndefined();
      expect(lockedFollowUp.payload.evidenceIds).toEqual([]);
      expect(lockedFollowUp.payload.explanation).not.toBe(lockedExplain.payload.explanation);
      expect(lockedFollowUp.payload.explanation).toContain('离线规则回退');
      expect(lockedFollowUp.payload.explanation).toContain('未调用模型');
      expect(lockedFollowUp.payload.explanation).not.toContain('原卷答案');

      for (let level = 1; level <= 4; level++) {
        const hintRes = await formalApp.inject({
          method: 'POST',
          url: `/api/attempts/${att.attemptId}/segments/${encodeURIComponent(segmentId)}/questions/${encodeURIComponent(itemId)}/hint`,
          payload: { expectedLevel: level - 1, actionId: `p342-hint-${level}` },
        });
        expect(hintRes.statusCode).toBe(200);
      }

      const explain = (
        await formalApp.inject({
          method: 'POST',
          url: '/api/tutor/explain',
          payload: { attemptId: att.attemptId, itemId, requestId: 'p342-exp', action: 'explain' },
        })
      ).json();
      const followUp = (
        await formalApp.inject({
          method: 'POST',
          url: '/api/tutor/follow-up',
          payload: {
            attemptId: att.attemptId,
            itemId,
            requestId: 'p342-fu',
            action: 'follow_up',
            userMessage: '为什么我选的项错了？',
          },
        })
      ).json();

      expect(explain.aiStatus).toBe('fallback_unverified');
      expect(followUp.aiStatus).toBe('fallback_unverified');
      expect(followUp.fallbackReason).toBe('missing_api_key');
      expect(followUp.payload.explanation).not.toBe(explain.payload.explanation);
      expect(followUp.payload.explanation).toContain('离线规则回退');
      expect(followUp.payload.explanation).toContain('未调用模型');
      expect(followUp.payload.explanation).toContain('为什么我选的项错了？');
      expect(followUp.payload.explanation).toContain('20:56–21:03');
      expect(followUp.payload.explanation).toContain('Lucinda May');
      expect(followUp.payload.explanation).toContain('回听');
      expect(followUp.payload.strategy).toContain('回听');
      expect(followUp.payload.evidenceIds).toEqual(['CET4-2025-12-1-SEG-P3-s15']);

      const simpleFollowUp = (
        await formalApp.inject({
          method: 'POST',
          url: '/api/tutor/follow-up',
          payload: {
            attemptId: att.attemptId,
            itemId,
            requestId: 'p342-fu-simple',
            action: 'follow_up',
            userMessage: '换简单词说一下',
          },
        })
      ).json();
      expect(simpleFollowUp.payload.explanation).toContain('只能保留材料原话');
      expect(simpleFollowUp.payload.explanation).not.toBe(followUp.payload.explanation);
      expect(simpleFollowUp.payload.explanation).not.toBe(explain.payload.explanation);
    } finally {
      await formalApp.close();
    }
  });
});
