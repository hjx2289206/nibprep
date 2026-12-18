import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../server/db/database.js';
import { createTestDb } from '../server/db/database.js';
import { buildApp } from '../server/app.js';
import { resolveItemAccess } from '../server/services/tutor/tools.js';
import { pairDevice, seedUserSession } from './helpers/auth.js';

interface SseFrame {
  id: number;
  event: string;
  data: Record<string, unknown>;
}

function parseSse(raw: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const block of raw.split(/\n\n+/)) {
    const text = block.trim();
    if (!text) continue;
    const fields: Record<string, string> = {};
    for (const line of text.split('\n')) {
      if (line.startsWith(':') || !line.trim()) continue;
      const idx = line.indexOf(':');
      if (idx < 0) continue;
      const key = line.slice(0, idx).trim();
      let value = line.slice(idx + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      fields[key] = value;
    }
    if (fields.event === undefined || fields.data === undefined || fields.id === undefined) continue;
    frames.push({
      id: Number(fields.id),
      event: fields.event,
      data: JSON.parse(fields.data) as Record<string, unknown>,
    });
  }
  return frames;
}

describe('AI tutor runtime without a model and exam-lock replay boundaries', () => {
  let db: DbClient;
  let app: FastifyInstance;
  const pairingCode = 'ai-runtime-pairing-code';

  beforeEach(async () => {
    db = await createTestDb();
    app = await buildApp({
      db,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        INKPREP_PAIRING_CODE: pairingCode,
        LLM_API_KEY: '',
        INKPREP_AI_DISABLED: '1',
      },
      autoImportManifest: false,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('runs deterministic fallback, persists ordered messages and replays SSE by seq without duplicates', async () => {
    const device = await pairDevice(app, pairingCode, { deviceLabel: 'ai-runtime-device' });

    const sessionRes = await app.inject({
      method: 'POST',
      url: '/api/ai/sessions',
      headers: { cookie: device.cookie },
      payload: { title: '无模型降级会话' },
    });
    expect(sessionRes.statusCode).toBe(201);
    const sessionId = (sessionRes.json().session as { sessionId: string }).sessionId;

    const runRes = await app.inject({
      method: 'POST',
      url: '/api/ai/runs',
      headers: { cookie: device.cookie },
      payload: {
        sessionId,
        message: '请帮我梳理仔细阅读的定位方法',
        clientRequestId: 'fallback-run-001',
        clientContext: { clientSessionId: 'tab-a', route: '/ai', routeEpoch: 2 },
      },
    });
    expect(runRes.statusCode).toBe(202);
    const created = runRes.json() as {
      runId: string;
      sessionId: string;
      assistantMessageId: string;
      status: string;
      modelAlias: string;
      streamUrl: string;
    };
    expect(created.status).toBe('queued');
    expect(created.modelAlias).toBe('deterministic_fallback');
    expect(created.sessionId).toBe(sessionId);
    expect(created.streamUrl).toBe(`/api/ai/runs/${created.runId}/stream`);

    const streamRes = await app.inject({
      method: 'GET',
      url: created.streamUrl,
      headers: { cookie: device.cookie },
    });
    expect(streamRes.statusCode).toBe(200);
    expect(String(streamRes.headers['content-type'])).toContain('text/event-stream');
    const frames = parseSse(streamRes.body);
    expect(frames.length).toBeGreaterThanOrEqual(4);
    expect(frames.map((f) => f.event)).toEqual(
      expect.arrayContaining(['run_started', 'model_fallback', 'text_delta', 'run_finished']),
    );
    for (let i = 1; i < frames.length; i += 1) {
      expect(frames[i].id).toBeGreaterThan(frames[i - 1].id);
    }
    for (const frame of frames) {
      expect(frame.data.runId).toBe(created.runId);
    }
    const lastFrame = frames[frames.length - 1];
    expect(lastFrame.event).toBe('run_finished');
    expect(lastFrame.data.status).toBe('completed');

    const runView = await app.inject({
      method: 'GET',
      url: `/api/ai/runs/${created.runId}`,
      headers: { cookie: device.cookie },
    });
    expect(runView.statusCode).toBe(200);
    const run = runView.json().run as {
      status: string;
      modelAlias: string;
      lastEventSeq: number;
      assistantMessageId: string;
      errorCode: string | null;
    };
    expect(run.status).toBe('completed');
    expect(run.modelAlias).toBe('deterministic_fallback');
    expect(run.lastEventSeq).toBe(lastFrame.id);
    expect(run.assistantMessageId).toBe(created.assistantMessageId);
    expect(run.errorCode).toBeNull();

    // Replay after a seq only returns newer events and never revisits delivered ones.
    const afterSeq = frames[1].id;
    const expectedIds = frames.filter((f) => f.id > afterSeq).map((f) => f.id);
    const replayQuery = await app.inject({
      method: 'GET',
      url: `${created.streamUrl}?afterSeq=${afterSeq}`,
      headers: { cookie: device.cookie },
    });
    expect(replayQuery.statusCode).toBe(200);
    const replayFrames = parseSse(replayQuery.body);
    expect(replayFrames.map((f) => f.id)).toEqual(expectedIds);

    const replayHeader = await app.inject({
      method: 'GET',
      url: created.streamUrl,
      headers: { cookie: device.cookie, 'last-event-id': String(afterSeq) },
    });
    expect(replayHeader.statusCode).toBe(200);
    expect(parseSse(replayHeader.body).map((f) => f.id)).toEqual(expectedIds);

    // Old messages replay in chronological order with explicit fallback provenance.
    const detail = await app.inject({
      method: 'GET',
      url: `/api/ai/sessions/${sessionId}`,
      headers: { cookie: device.cookie },
    });
    expect(detail.statusCode).toBe(200);
    const messages = detail.json().messages as Array<{
      messageId: string;
      role: string;
      contentMd: string;
      aiStatus: string;
      modelAlias: string | null;
      createdAt: string;
    }>;
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[0].contentMd).toBe('请帮我梳理仔细阅读的定位方法');
    expect(messages[1].messageId).toBe(created.assistantMessageId);
    expect(messages[1].contentMd).toContain('AI 暂不可用');
    expect(messages[1].aiStatus).toBe('fallback_unverified');
    expect(messages[1].modelAlias).toBe('deterministic_fallback');
    expect(Date.parse(messages[0].createdAt)).toBeLessThanOrEqual(Date.parse(messages[1].createdAt));

    const sessions = await app.inject({
      method: 'GET',
      url: '/api/ai/sessions',
      headers: { cookie: device.cookie },
    });
    expect(sessions.statusCode).toBe(200);
    const listed = sessions.json().sessions as Array<{ sessionId: string; title: string; messageCount: number }>;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ sessionId, title: '无模型降级会话', messageCount: 2 });

    // Idempotent clientRequestId replay returns the same run instead of creating a new one.
    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/ai/runs',
      headers: { cookie: device.cookie },
      payload: {
        sessionId,
        message: '请帮我梳理仔细阅读的定位方法',
        clientRequestId: 'fallback-run-001',
        clientContext: { clientSessionId: 'tab-a', route: '/ai', routeEpoch: 2 },
      },
    });
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json()).toMatchObject({
      runId: created.runId,
      status: 'completed',
      deduplicated: true,
    });
  });

  it('blocks old sessions, messages, run replay, vocab lookup and legacy tutor for every device during an exam', async () => {
    const device = await pairDevice(app, pairingCode, { deviceLabel: 'exam-lock-device-a' });
    const sessionRes = await app.inject({
      method: 'POST',
      url: '/api/ai/sessions',
      headers: { cookie: device.cookie },
      payload: { title: '旧消息回放' },
    });
    const sessionId = (sessionRes.json().session as { sessionId: string }).sessionId;
    const runRes = await app.inject({
      method: 'POST',
      url: '/api/ai/runs',
      headers: { cookie: device.cookie },
      payload: { sessionId, message: '记住这条旧消息' },
    });
    const runId = runRes.json().runId as string;
    const stream = await app.inject({
      method: 'GET',
      url: `/api/ai/runs/${runId}/stream`,
      headers: { cookie: device.cookie },
    });
    expect(stream.statusCode).toBe(200);
    expect(parseSse(stream.body).some((f) => f.event === 'run_finished')).toBe(true);

    const secondDevice = await seedUserSession(db, {
      userId: 'local-learner-1',
      deviceId: 'dev_same_user_second_device',
      token: 'same-user-second-device-token-0123456789',
      deviceLabel: 'second-phone',
      platform: 'phone',
    });

    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms,
          time_scale, stage_deadlines_json, anomalies_json, created_at)
       VALUES ($1, $2, $3, $4, 'CET4', 'exam', 'in_progress', $5, 1, '{}', '[]', $6)`,
      [
        'att_exam_lock_runtime',
        'local-learner-1',
        'CET4-2025-12-1',
        'CET4-2025-12-1@exam',
        Date.now(),
        new Date().toISOString(),
      ],
    );

    for (const cookie of [device.cookie, secondDevice.cookie]) {
      const blocked: Array<{ method: 'GET' | 'POST'; url: string; payload?: unknown; error: string }> = [
        { method: 'GET', url: '/api/ai/sessions', error: 'EXAM_IN_PROGRESS_LOCKED' },
        { method: 'GET', url: `/api/ai/sessions/${sessionId}`, error: 'EXAM_IN_PROGRESS_LOCKED' },
        { method: 'GET', url: `/api/ai/runs/${runId}`, error: 'EXAM_IN_PROGRESS_LOCKED' },
        { method: 'GET', url: `/api/ai/runs/${runId}/stream`, error: 'EXAM_IN_PROGRESS_LOCKED' },
        { method: 'GET', url: '/api/ai/memories', error: 'EXAM_IN_PROGRESS_LOCKED' },
        { method: 'GET', url: '/api/vocab/lookup?word=achieve', error: 'EXAM_IN_PROGRESS_LOCKED' },
        { method: 'POST', url: '/api/tutor/explain', payload: { attemptId: 'att_exam_lock_runtime', itemId: 'CET4-2025-12-1-46', requestId: 'lock-req' }, error: 'EXAM_MODE_AI_BLOCKED' },
      ];
      for (const item of blocked) {
        const response =
          item.payload === undefined
            ? await app.inject({
                method: item.method,
                url: item.url,
                headers: { cookie },
              })
            : await app.inject({
                method: item.method,
                url: item.url,
                headers: { cookie },
                payload: item.payload as Record<string, unknown>,
              });
        expect(response.statusCode, `${item.method} ${item.url}`).toBe(403);
        expect(response.json().error, `${item.method} ${item.url}`).toBe(item.error);
      }
    }

    // Once the exam is submitted, old history and replay become available again.
    await db.execute(
      `UPDATE attempts SET status = 'submitted', submitted_at = $2 WHERE attempt_id = $1`,
      ['att_exam_lock_runtime', new Date().toISOString()],
    );
    const restored = await app.inject({
      method: 'GET',
      url: `/api/ai/sessions/${sessionId}`,
      headers: { cookie: device.cookie },
    });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().messages).toHaveLength(2);
    const restoredStream = await app.inject({
      method: 'GET',
      url: `/api/ai/runs/${runId}/stream?afterSeq=0`,
      headers: { cookie: device.cookie },
    });
    expect(restoredStream.statusCode).toBe(200);
    expect(parseSse(restoredStream.body).some((f) => f.event === 'run_finished')).toBe(true);
    const vocab = await app.inject({
      method: 'GET',
      url: '/api/vocab/lookup?word=achieve',
      headers: { cookie: device.cookie },
    });
    expect(vocab.statusCode).toBe(200);
  });

  it('binds resolveItemAccess unlock state to attempt.paper_version across withdrawals and same-paper restarts', async () => {
    const paperId = 'CET4-2025-12-1-version-test';
    const itemId = 'CET4-2025-12-1-version-test-46';
    const materialId = 'mat-version-test';
    const userId = 'local-learner-1';
    const nowIso = new Date().toISOString();
    await db.execute(
      `INSERT INTO papers
         (paper_id, exam_year, actual_exam_date, exam, source_index, current_paper_version, created_at, updated_at)
       VALUES ($1, 2025, '2025-12-13', 'CET4', 'version-test', 'v2', $2, $2)`,
      [paperId, nowIso],
    );
    await db.execute(
      `INSERT INTO materials (material_id, paper_id, type, template, review_state, updated_at)
       VALUES ($1, $2, 'careful_reading', 'reading', 'reviewed', $3)`,
      [materialId, paperId, nowIso],
    );
    await db.execute(
      `INSERT INTO items
         (item_id, paper_id, paper_order, printed_no, section_material_id, type, updated_at)
       VALUES ($1, $2, 1, 46, $3, 'cet_reading', $4)`,
      [itemId, paperId, materialId, nowIso],
    );

    const addAttempt = async (attemptId: string, version: string, status = 'in_progress') => {
      await db.execute(
        `INSERT INTO attempts
           (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
         VALUES ($1, $2, $3, $4, 'CET4', 'practice', $5, $6, $7)`,
        [attemptId, userId, paperId, version, status, Date.now(), nowIso],
      );
    };
    const markChecked = async (attemptId: string) => {
      await db.execute(
        `INSERT INTO attempt_item_states (attempt_id, item_id, hint_level, checked_at, updated_at)
         VALUES ($1, $2, 0, $3, $3)
         ON CONFLICT (attempt_id, item_id) DO UPDATE
           SET checked_at = EXCLUDED.checked_at, hint_level = 0, updated_at = EXCLUDED.updated_at`,
        [attemptId, itemId, nowIso],
      );
    };

    // Old v1 attempt was unlocked, but v2 is current: old unlock must not leak into v2.
    await addAttempt('att-version-v1', 'v1');
    await markChecked('att-version-v1');
    expect(await resolveItemAccess(db, userId, itemId)).toEqual({
      unlocked: false,
      reason: 'not_yet_unlocked',
    });

    // New v2 attempt unlocked → available.
    await addAttempt('att-version-v2', 'v2');
    await markChecked('att-version-v2');
    expect((await resolveItemAccess(db, userId, itemId)).unlocked).toBe(true);

    // Restarting the same paper with an explicit scoped v2 attempt re-locks until that attempt is checked.
    await addAttempt('att-version-v2-restart', 'v2');
    await db.execute(
      `INSERT INTO attempt_item_states (attempt_id, item_id, hint_level, updated_at)
       VALUES ($1, $2, 0, $3)`,
      ['att-version-v2-restart', itemId, nowIso],
    );
    expect(await resolveItemAccess(db, userId, itemId)).toEqual({
      unlocked: false,
      reason: 'active_attempt_not_unlocked',
    });

    // An old-version in_progress attempt can neither lock nor unlock the current version.
    await addAttempt('att-version-v1-unchecked', 'v1');
    await markChecked('att-version-v2-restart');
    expect((await resolveItemAccess(db, userId, itemId)).unlocked).toBe(true);
  });
});
