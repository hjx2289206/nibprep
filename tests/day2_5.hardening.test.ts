import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.js';
import { listSkillSnapshots } from '../server/services/ai/skillUpdater.js';
import { demoStore, createTestDb, DEFAULT_USER_ID } from '../server/db/database.js';
import { prepareCet4202512Set1 } from '../server/scripts/prepare-cet4-2025-12-1.js';

describe('InkPrep 2025 Day 2.5 Hardening Regression Suite (Freeze, 3-Axis Trend, Ownership & Level-3 Gate)', () => {
  let app: FastifyInstance;
  let db:Awaited<ReturnType<typeof createTestDb>>;

  beforeEach(async () => {
    db=await createTestDb();
    app = await buildApp({db,
      env: { ...process.env, LLM_API_KEY: '' },
      autoImportManifest: true,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('Fix #1: freezes answers & check snapshot after segment/item check, blocks PATCH /draft (409), and records independent POST /revisions without mutating original results', async () => {
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-LISTENING-MEETING', mode: 'practice', exam: 'CET4' },
      })
    ).json();

    // Blind select B (wrong) on L1 and A (correct) on L2
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: 'L1', selectedAnswer: 'B' },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: 'L2', selectedAnswer: 'A' },
    });

    // First segment check -> freezes result (1/2 correct)
    const firstCheck = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att.attemptId}/segments/meeting/check`,
        payload: { actionId: 'freeze-check-1' },
      })
    ).json();
    expect(firstCheck.frozen).toBe(true);
    expect(firstCheck.correctCount).toBe(1);

    // Attempting to PATCH draft on frozen segment MUST fail with 409!
    const illegalPatch = await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: 'L1', selectedAnswer: 'C' },
    });
    expect(illegalPatch.statusCode).toBe(409);
    expect(illegalPatch.json().error).toBe('ITEM_OR_SEGMENT_ALREADY_CHECKED');

    // Re-calling POST /check with a brand new actionId MUST NOT overwrite frozen snapshot!
    const secondCheck = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att.attemptId}/segments/meeting/check`,
        payload: { actionId: 'freeze-check-2-different-id' },
      })
    ).json();
    expect(secondCheck.alreadyChecked).toBe(true);
    expect(secondCheck.correctCount).toBe(1);
    expect(secondCheck.checkedAt).toBe(firstCheck.checkedAt);

    // Post-check correction goes through dedicated POST /revisions and NEVER mutates original answer/score
    const revRes = await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/questions/L1/revisions`,
      payload: { answerValue: 'C', phase: 'post_reveal' },
    });
    expect(revRes.statusCode).toBe(201);
    expect(revRes.json()).toMatchObject({
      itemId: 'L1',
      revisionNo: 1,
      answerValue: 'C',
      matchesKey: true,
      preservesFrozenOriginal: true,
    });

    // Reload attempt: original draftAnswer & frozenCheckResult remain untouched, revisions[] has the new revision
    const reloaded = (await app.inject({ method: 'GET', url: `/api/attempts/${att.attemptId}` })).json();
    const l1 = reloaded.questions.find((q: { itemId: string }) => q.itemId === 'L1');
    expect(l1.draftAnswer).toBe('B');
    expect(l1.firstIndependentAnswer).toBe('B');
    expect(l1.isCorrect).toBe(false);
    expect(l1.revisions).toHaveLength(1);
    expect(l1.revisions[0].answerValue).toBe('C');
    expect(reloaded.segment.frozenCheckResult.correctCount).toBe(1);
  });

  it('Fix #2: preserves independent blind-wrong trend sample when learner later corrects after subtitles/snippet (3-axis separation)', async () => {
    const att = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-LISTENING-MEETING', mode: 'practice', exam: 'CET4' },
      })
    ).json();

    // 1. Learner answers blindly WRONG (B) on L1 before any aid
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: 'L1', selectedAnswer: 'B' },
    });

    // 2. Learner opens subtitles -> red highlight -> snippet replay
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L1/hint`,
      payload: { expectedLevel: 0, actionId: 'fix2-h1' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L1/hint`,
      payload: { expectedLevel: 1, actionId: 'fix2-h2' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${att.attemptId}/segments/meeting/questions/L1/hint`,
      payload: { expectedLevel: 2, actionId: 'fix2-h3' },
    });

    // 3. Learner corrects L1 draft to C (right) after hearing snippet
    await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${att.attemptId}/draft`,
      payload: { itemId: 'L1', selectedAnswer: 'C' },
    });

    // 4. Submit segment -> check 3 orthogonal axes AND skill_snapshots!
    const checked = (
      await app.inject({
        method: 'POST',
        url: `/api/attempts/${att.attemptId}/segments/meeting/check`,
        payload: { actionId: 'fix2-check' },
      })
    ).json();

    const r1 = checked.results.find((r: { itemId: string }) => r.itemId === 'L1');
    expect(r1.independentFirstAnswer).toBe('B');
    expect(r1.independentCorrect).toBe(false);
    expect(r1.highestAidUsed).toBe('snippet');
    expect(r1.aidEffect).toBe('helped_correct');
    expect(r1.finalAnswer).toBe('C');
    expect(r1.finalCorrect).toBe(true);
    expect(r1.eligibleForIndependentTrend).toBe(true);
    expect(checked.aidHelpedCorrectCount).toBe(1);

    // Crucial verification: skill_snapshots MUST contain this blind failure (independentTotal=1, independentCorrect=0)
    // AND record aid_effect:helped_correct in aidDistribution!
    const skillsRes = (await app.inject({ method: 'GET', url: '/api/learning/skills?exam=CET4' })).json();
    expect(skillsRes.skills).toHaveLength(0);
    expect((await db.queryOne('SELECT count(*) n FROM learning_events'))?.n).toBe(0);
    const skill = (await listSkillSnapshots(demoStore(db), DEFAULT_USER_ID)).find((s: { skillId: string }) => s.skillId === 'listening.final_decision');
    if(!skill) throw new Error('Missing demo skill snapshot');
    expect(skill.independentTotal).toBe(1);
    expect(skill.independentCorrect).toBe(0);
    expect(skill.distinctMaterials).toBe(1);
    expect(skill.aidDistribution['aid_effect:helped_correct']).toBe(1);
  });

  it('Fix #3: strictly enforces attempt-segment-question ownership (blocks cross-material check/replay) and blocks snippet-replay before Level 3', async () => {
    const readingAtt = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-CET4-MATCH-DEMO', mode: 'practice', exam: 'CET4' },
      })
    ).json();

    const meetingAtt = (
      await app.inject({
        method: 'POST',
        url: '/api/attempts',
        payload: { paperId: 'FIXTURE-LISTENING-MEETING', mode: 'practice', exam: 'CET4' },
      })
    ).json();

    // Cross-material 1: Reading attempt trying to check/subtitles/progress on listening segment `meeting`
    const crossCheck = await app.inject({
      method: 'POST',
      url: `/api/attempts/${readingAtt.attemptId}/segments/meeting/check`,
      payload: {},
    });
    expect(crossCheck.statusCode).toBe(400);
    expect(crossCheck.json().error).toBe('CROSS_MATERIAL_MISMATCH');

    const crossSub = await app.inject({
      method: 'POST',
      url: `/api/attempts/${readingAtt.attemptId}/segments/meeting/subtitles`,
      payload: {},
    });
    expect(crossSub.statusCode).toBe(400);
    expect(crossSub.json().error).toBe('CROSS_MATERIAL_MISMATCH');

    // Cross-material 2: `meeting` attempt trying to access `conv-8-11` segment or `conv-8` item
    const crossSeg = await app.inject({
      method: 'POST',
      url: `/api/attempts/${meetingAtt.attemptId}/segments/conv-8-11/check`,
      payload: {},
    });
    expect(crossSeg.statusCode).toBe(400);
    expect(crossSeg.json().error).toBe('CROSS_MATERIAL_MISMATCH');

    const crossItemDraft = await app.inject({
      method: 'PATCH',
      url: `/api/attempts/${meetingAtt.attemptId}/draft`,
      payload: { itemId: 'conv-8', selectedAnswer: 'C' },
    });
    expect(crossItemDraft.statusCode).toBe(400);
    expect(crossItemDraft.json().error).toBe('ITEM_NOT_IN_ATTEMPT');

    // Level-3 gate: calling snippet-replay at Level 0, 1, or 2 MUST return 403 SNIPPET_REPLAY_NOT_UNLOCKED
    const replayAt0 = await app.inject({
      method: 'POST',
      url: `/api/attempts/${meetingAtt.attemptId}/segments/meeting/snippet-replay`,
      payload: { itemId: 'L1', clipId: 'meeting-L1-clip-1', startMs: 0, endMs: 7000 },
    });
    expect(replayAt0.statusCode).toBe(403);
    expect(replayAt0.json().error).toBe('SNIPPET_REPLAY_NOT_UNLOCKED');

    // Advance to Level 2 -> STILL 403!
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${meetingAtt.attemptId}/segments/meeting/questions/L1/hint`,
      payload: { expectedLevel: 0, actionId: 'gate-1' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${meetingAtt.attemptId}/segments/meeting/questions/L1/hint`,
      payload: { expectedLevel: 1, actionId: 'gate-2' },
    });
    const replayAt2 = await app.inject({
      method: 'POST',
      url: `/api/attempts/${meetingAtt.attemptId}/segments/meeting/snippet-replay`,
      payload: { itemId: 'L1', clipId: 'meeting-L1-clip-1', startMs: 0, endMs: 7000 },
    });
    expect(replayAt2.statusCode).toBe(403);
    expect(replayAt2.json().error).toBe('SNIPPET_REPLAY_NOT_UNLOCKED');

    // Advance to Level 3 -> wrong range gets 400 INVALID_SNIPPET_RANGE, authorized range gets 200!
    await app.inject({
      method: 'POST',
      url: `/api/attempts/${meetingAtt.attemptId}/segments/meeting/questions/L1/hint`,
      payload: { expectedLevel: 2, actionId: 'gate-3' },
    });
    const badRange = await app.inject({
      method: 'POST',
      url: `/api/attempts/${meetingAtt.attemptId}/segments/meeting/snippet-replay`,
      payload: { itemId: 'L1', clipId: 'meeting-L1-clip-1', startMs: 0, endMs: 18000 },
    });
    expect(badRange.statusCode).toBe(400);
    expect(badRange.json().error).toBe('INVALID_SNIPPET_RANGE');

    const okReplay = await app.inject({
      method: 'POST',
      url: `/api/attempts/${meetingAtt.attemptId}/segments/meeting/snippet-replay`,
      payload: { itemId: 'L1', clipId: 'meeting-L1-clip-1', startMs: 0, endMs: 7000 },
    });
    expect(okReplay.statusCode).toBe(200);
    expect(okReplay.json().replayCount).toBe(2);
  });

  it('CET4-2025-12-1 transcription pipeline: splits L01/L08/L16 into 8 real segments, binds all 25 listening items, and keeps unverified paper non-publishable', async () => {
    const db = await createTestDb();
    const report = await prepareCet4202512Set1(db, '/tmp/nonexistent-cet4-source-dir');
    expect(report.paperId).toBe('CET4-2025-12-1');
    expect(report.sourcesRegistered).toBe(3);
    expect(report.segmentsSplit).toBe(8);
    expect(report.listeningItemsBound).toBe(25);
    expect(report.validation?.examPublishable).toBe(false);
    expect(report.missingLocalAssets.length).toBe(3);
    await db.close();
  });
});
