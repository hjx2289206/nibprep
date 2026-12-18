import { expect, it } from 'vitest';
import { buildApp } from '../server/app.js';
import { createTestDb } from '../server/db/database.js';

it('keeps the CET4 paraphrase step answer-free across tutor requests and cached retries', async () => {
  const app = await buildApp({ db: await createTestDb(), env: { LLM_API_KEY: '' } });
  const paperId = 'CET4-2025-12-1';
  const itemId = `${paperId}-46`;
  async function practice() {
    const response = await app.inject({ method: 'POST', url: '/api/attempts', payload: { paperId, mode: 'practice', exam: 'CET4' } });
    return response.json<{ attemptId: string }>().attemptId;
  }
  const explain = (attemptId: string, requestId: string, target = itemId) => app.inject({
    method: 'POST', url: '/api/tutor/explain', payload: { attemptId, itemId: target, requestId },
  });
  try {
    const attemptId = await practice();
    const step = (expectedLevel: number) => app.inject({
      method: 'POST', url: `/api/attempts/${attemptId}/questions/${itemId}/hint`,
      payload: { expectedLevel, actionId: `tutor-level-${expectedLevel}` },
    });
    for (const level of [0, 1, 2]) expect((await step(level)).json().currentLevel).toBe(level + 1);
    const locked = await explain(attemptId, 'locked-tutor');
    expect(locked.json()).toMatchObject({ isAnswerUnlocked: false, payload: { evidenceIds: [] } });
    for (const field of ['groundTruthAnswer', 'evidenceExcerpt', 'evidenceLocationLabel', 'optionsAnalysis']) {
      expect(locked.json()).not.toHaveProperty(field);
    }
    const last = (await step(3)).json();
    expect(last.currentLevel).toBe(4);
    const result = (await explain(attemptId, 'revealed-tutor')).json();
    expect(result).toMatchObject({ isAnswerUnlocked: true, groundTruthAnswer: 'A', payload: { evidenceIds: ['P1.3'] } });
    expect(result.payload.explanation).toContain(last.hint.revealed.reviewedExplanationZh);
    expect((await explain(attemptId, 'revealed-tutor')).json().turnId).toBe(result.turnId);
    for (const conflict of [await explain(await practice(), 'revealed-tutor'), await explain(attemptId, 'revealed-tutor', `${paperId}-47`)]) {
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().error).toBe('TUTOR_REQUEST_CONFLICT');
    }
  } finally {
    await app.close();
  }
});
