import { describe, expect, it } from 'vitest';
import type { DbClient } from '../server/db/database.js';
import { buildApp } from '../server/app.js';
import { createTestDb } from '../server/db/database.js';
import { validateExamInk } from '../server/services/examService.js';
import type { PaperStroke } from '../shared/paperInk.js';

const DEMO_PAPER = 'FIXTURE-EXAM-CET4-FLOW';
const START = 1_700_000_000_000;
const MIN = 60_000;
const TEST_ENV = {
  ...process.env,
  LLM_API_KEY: '',
  ENABLE_TEST_CLOCK: 'true',
  NODE_ENV: 'test',
};

function stroke(
  strokeId: string,
  pageNo: number,
  x = 100,
  y = 200,
  width?: number,
): PaperStroke {
  return {
    strokeId,
    pageNo,
    tool: 'pen',
    color: '#1f2937',
    ...(width === undefined ? {} : { width }),
    points: [
      [x, y, 0.5],
      [x + 4, y + 6, 0.7],
    ],
  };
}

async function setupApp() {
  const db = await createTestDb();
  const app = await buildApp({ db, env: TEST_ENV });
  return { db, app };
}

async function createDemoExam(app: Awaited<ReturnType<typeof buildApp>>) {
  const created = await app.inject({
    method: 'POST',
    url: '/api/exam/attempts',
    payload: { exam: 'CET4', paperId: DEMO_PAPER, nowMs: START },
  });
  expect(created.statusCode, created.body.slice(0, 200)).toBe(201);
  return created.json() as { attemptId: string; tabLeaseToken: string };
}

function examHelpers(
  app: Awaited<ReturnType<typeof buildApp>>,
  attemptId: string,
  tabLeaseToken: string,
) {
  const stateAt = (nowMs: number) => {
    const query = new URLSearchParams({ nowMs: String(nowMs), tabLeaseToken });
    return app.inject({ url: `/api/exam/attempts/${attemptId}/state?${query}` });
  };
  const patchAt = (nowMs: number, payload: Record<string, unknown>) =>
    app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${attemptId}/card`,
      payload: { ...payload, tabLeaseToken, nowMs },
    });
  return { stateAt, patchAt };
}

function findStroke(strokes: PaperStroke[], strokeId: string): PaperStroke | undefined {
  return strokes.find((item) => item.strokeId === strokeId);
}

async function insertLegacyStroke(db: DbClient, attemptId: string, nowMs: number): Promise<void> {
  const nowIso = new Date(nowMs).toISOString();
  // Legacy rows predate width and only populate the original ink_strokes columns.
  await db.execute(`INSERT INTO ink_strokes
      (stroke_id, attempt_id, anchor_type, anchor_id, tool, color, points_json, deleted, version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 1, $8, $9)`, [`${attemptId}:writing_page:task-w1:legacy-row`, attemptId, 'writing_page', 'task-w1:page-1', 'pen', '#b3261e', JSON.stringify([
      [100, 200, 0.5],
      [104, 206, 0.7],
    ]), nowIso, nowIso]);
}

describe('exam ink stroke width', () => {
  it('accepts optional width 1..48, round-trips it through state and frozen snapshot, and keeps legacy width-less rows compatible', async () => {
    const { db, app } = await setupApp();
    try {
      const { attemptId, tabLeaseToken } = await createDemoExam(app);
      const { stateAt, patchAt } = examHelpers(app, attemptId, tabLeaseToken);
      const writingTime = START + 15 * MIN;

      const oldClientStroke = stroke('legacy-no-width', 1, 100, 200);
      const minStroke = stroke('min-width-1', 1, 110, 210, 1);
      const maxStroke = stroke('max-width-48', 1, 120, 220, 48);
      const saved = await patchAt(writingTime, {
        card: 'card1',
        itemId: 'task-w1',
        ink: [oldClientStroke, minStroke, maxStroke],
      });
      expect(saved.statusCode, saved.body.slice(0, 200)).toBe(200);

      const state = (await stateAt(writingTime)).json();
      const stateStrokes = state.inkByItem['task-w1'] as PaperStroke[];
      expect(findStroke(stateStrokes, 'legacy-no-width')).toEqual(oldClientStroke);
      expect(findStroke(stateStrokes, 'legacy-no-width')).not.toHaveProperty('width');
      expect(findStroke(stateStrokes, 'min-width-1')?.width).toBe(1);
      expect(findStroke(stateStrokes, 'max-width-48')?.width).toBe(48);

      // A row written by the older schema/storage (only old columns/array points_json).
      await insertLegacyStroke(db, attemptId, writingTime);
      const legacyState = (await stateAt(writingTime)).json();
      const legacyStrokes = legacyState.inkByItem['task-w1'] as PaperStroke[];
      const legacyRow = findStroke(legacyStrokes, 'legacy-row');
      expect(legacyRow).toMatchObject({
        strokeId: 'legacy-row',
        pageNo: 1,
        tool: 'pen',
        color: '#b3261e',
        points: [
          [100, 200, 0.5],
          [104, 206, 0.7],
        ],
      });
      expect(legacyRow).not.toHaveProperty('width');
      expect(findStroke(legacyStrokes, 'min-width-1')?.width).toBe(1);
      expect(findStroke(legacyStrokes, 'max-width-48')?.width).toBe(48);

      const submitted = await app.inject({
        method: 'POST',
        url: `/api/exam/attempts/${attemptId}/submit`,
        payload: { tabLeaseToken, nowMs: START + 75 * MIN },
      });
      expect(submitted.statusCode, submitted.body.slice(0, 200)).toBe(200);
      const snapshot = submitted.json();
      const frozenStrokes = snapshot.inkByItem['task-w1'] as PaperStroke[];
      expect(findStroke(frozenStrokes, 'legacy-row')).toMatchObject({
        strokeId: 'legacy-row',
        pageNo: 1,
        tool: 'pen',
      });
      expect(findStroke(frozenStrokes, 'legacy-row')).not.toHaveProperty('width');
      expect(findStroke(frozenStrokes, 'min-width-1')?.width).toBe(1);
      expect(findStroke(frozenStrokes, 'max-width-48')?.width).toBe(48);
    } finally {
      await app.close();
    }
  });

  it('rejects width outside 1..48 or non-numeric width without mutating saved ink', async () => {
    const valid = stroke('kept-width-6', 1, 100, 200, 6);
    const checked = validateExamInk([valid]);
    expect(checked.ok).toBe(true);
    if (checked.ok) expect(checked.value[0].width).toBe(6);

    const validated = (width: unknown) =>
      validateExamInk([{ ...stroke('candidate', 1, 100, 200), width } as unknown]);
    expect(validated(1).ok).toBe(true);
    expect(validated(48).ok).toBe(true);
    expect(validated(0).ok).toBe(false);
    expect(validated(49).ok).toBe(false);
    expect(validated(-1).ok).toBe(false);
    expect(validated(Number.NaN).ok).toBe(false);
    expect(validated(Number.POSITIVE_INFINITY).ok).toBe(false);
    expect(validated('12').ok).toBe(false);

    const { app } = await setupApp();
    try {
      const { attemptId, tabLeaseToken } = await createDemoExam(app);
      const { stateAt, patchAt } = examHelpers(app, attemptId, tabLeaseToken);
      const writingTime = START + 15 * MIN;
      expect(
        (
          await patchAt(writingTime, {
            card: 'card1',
            itemId: 'task-w1',
            ink: [valid],
          })
        ).statusCode,
      ).toBe(200);

      for (const width of [0, 49, -1, '12']) {
        const rejected = await patchAt(writingTime, {
          card: 'card1',
          itemId: 'task-w1',
          ink: [{ ...stroke('bad-width', 1, 100, 200), width }],
        });
        expect(rejected.statusCode, `width=${String(width)}`).toBe(400);
        expect(rejected.json().error).toBe('INVALID_INK');
      }

      const state = (await stateAt(writingTime)).json();
      const strokes = state.inkByItem['task-w1'] as PaperStroke[];
      expect(strokes).toHaveLength(1);
      expect(strokes[0]).toMatchObject({ strokeId: 'kept-width-6', width: 6 });
    } finally {
      await app.close();
    }
  });
});
