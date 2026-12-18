import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../server/app.js';
import { createTestDb } from '../server/db/database.js';
import { pairDevice } from './helpers/auth.js';

describe('active AI run exam interruption', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) await close();
    }
  });

  it('aborts an in-flight local model request and closes its SSE stream when another device starts an exam', async () => {
    let resolveModelRequested!: () => void;
    const modelRequested = new Promise<void>((resolve) => {
      resolveModelRequested = resolve;
    });
    const mockModel = createServer((req) => {
      req.resume();
      resolveModelRequested();
      // Intentionally never finish the response; this is a fake local endpoint, not a model.
    });
    await new Promise<void>((resolve) => mockModel.listen(0, '127.0.0.1', () => resolve()));
    const port = (mockModel.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          mockModel.close(() => resolve());
          mockModel.closeAllConnections?.();
        }),
    );

    const db = await createTestDb();
    const app = await buildApp({
      db,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        INKPREP_PAIRING_CODE: 'active-run-exam-code',
        INKPREP_AI_DISABLED: '0',
        INKPREP_AI_BASE_URL: `http://127.0.0.1:${port}/v1`,
        INKPREP_AI_MODEL: 'mock-local',
        INKPREP_AI_RESIDENT_MODELS: 'mock-local',
        INKPREP_AI_TIMEOUT_MS: '60000',
        INKPREP_TUTOR_EXAM_WATCH_MS: '50',
      },
      autoImportManifest: false,
    });
    await app.ready();
    closers.push(() => app.close());

    const device = await pairDevice(app, 'active-run-exam-code', {
      deviceLabel: 'active-run-device',
      platform: 'tablet',
    });
    const sessionRes = await app.inject({
      method: 'POST',
      url: '/api/ai/sessions',
      headers: { cookie: device.cookie },
      payload: { title: '进行中的 AI 会话' },
    });
    expect(sessionRes.statusCode).toBe(201);
    const sessionId = (sessionRes.json().session as { sessionId: string }).sessionId;

    const runRes = await app.inject({
      method: 'POST',
      url: '/api/ai/runs',
      headers: { cookie: device.cookie },
      payload: {
        sessionId,
        message: '等待本地模型响应',
        clientContext: { clientSessionId: 'tab-a', route: '/ai', routeEpoch: 1 },
      },
    });
    expect(runRes.statusCode).toBe(202);
    const run = runRes.json() as { runId: string; streamUrl: string };

    // Wait until the mock model endpoint has actually received the in-flight request.
    await modelRequested;

    const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    const streamResponse = await fetch(`${baseUrl}${run.streamUrl}`, {
      headers: { cookie: device.cookie },
    });
    expect(streamResponse.status).toBe(200);
    const reader = streamResponse.body?.getReader();
    expect(reader).toBeTruthy();
    const decoder = new TextDecoder();
    let streamBody = '';

    // The run_started event guarantees the SSE stream is attached before the exam starts.
    for (;;) {
      const { done, value } = await reader!.read();
      if (done) break;
      streamBody += decoder.decode(value, { stream: true });
      if (streamBody.includes('event: run_started')) break;
    }
    expect(streamBody).toContain('event: run_started');

    // Another device of the same account starts an exam while the model call is in flight.
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('att-active-run-exam', 'local-learner-1', 'CET4-2025-12-1', 'v1', 'CET4', 'exam', 'in_progress', $1, $2)`,
      [Date.now(), new Date().toISOString()],
    );

    for (;;) {
      const { done, value } = await reader!.read();
      if (done) break;
      streamBody += decoder.decode(value, { stream: true });
    }
    expect(streamBody).toContain('event: run_finished');
    expect(streamBody).toContain('EXAM_IN_PROGRESS_LOCKED');

    const row = await db.queryOne<{ status: string; error_code: string | null; steps_used: number }>(
      `SELECT status, error_code, steps_used FROM ai_runs WHERE run_id = $1`,
      [run.runId],
    );
    expect(row?.status).toBe('cancelled');
    expect(row?.error_code).toBe('EXAM_IN_PROGRESS_LOCKED');

    const replay = await app.inject({
      method: 'GET',
      url: `/api/ai/runs/${run.runId}/stream?afterSeq=0`,
      headers: { cookie: device.cookie },
    });
    expect(replay.statusCode).toBe(403);
    expect(replay.json().error).toBe('EXAM_IN_PROGRESS_LOCKED');
  });
});
