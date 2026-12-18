import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { DbClient } from '../server/db/database.js';
import { createTestDb } from '../server/db/database.js';
import { buildApp } from '../server/app.js';
import { registerAuth } from '../server/auth/index.js';
import { pairDevice, seedUserSession, sha256Hex } from './helpers/auth.js';

describe('device pairing, revocable sessions and cross-user isolation', () => {
  let db: DbClient;
  let app: FastifyInstance;
  const pairingCode = 'auth-test-pairing-code';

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

  it('requires first-time pairing, enforces one-time codes and revokes each device session independently', async () => {
    const status0 = await app.inject({ method: 'GET', url: '/api/auth/status' });
    expect(status0.statusCode).toBe(200);
    expect(status0.json()).toMatchObject({
      mode: 'unpaired',
      authenticated: false,
      pairingRequired: true,
      pairingConfigured: true,
    });

    const unauth = await app.inject({ method: 'GET', url: '/api/preferences' });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json()).toMatchObject({ error: 'AUTH_REQUIRED', pairingRequired: true });

    const wrong = await app.inject({
      method: 'POST',
      url: '/api/auth/pair',
      payload: { code: 'wrong-code', deviceLabel: 'bad-device', platform: 'desktop' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error).toBe('INVALID_PAIRING_CODE');

    const deviceA = await pairDevice(app, pairingCode, { deviceLabel: 'tablet-a', platform: 'tablet' });
    expect(deviceA.setCookie).toContain('HttpOnly');
    expect(deviceA.setCookie).toContain('SameSite=Lax');
    expect(deviceA.setCookie).toContain('Path=/');

    // The pairing code is one-time only.
    const reuse = await app.inject({
      method: 'POST',
      url: '/api/auth/pair',
      payload: { code: pairingCode, deviceLabel: 'reuse-device', platform: 'phone' },
    });
    expect(reuse.statusCode).toBe(401);
    expect(reuse.json().error).toBe('INVALID_PAIRING_CODE');

    const statusA = await app.inject({
      method: 'GET',
      url: '/api/auth/status',
      headers: { cookie: deviceA.cookie },
    });
    expect(statusA.statusCode).toBe(200);
    const authA = statusA.json() as {
      mode: string;
      authenticated: boolean;
      userId: string;
      deviceId: string;
    };
    expect(authA).toMatchObject({ mode: 'paired', authenticated: true, userId: 'local-learner-1' });

    // Session tokens are stored only as SHA-256 hashes.
    const stored = await db.query<{ session_hash: string }>(`SELECT session_hash FROM user_sessions`);
    expect(stored).toHaveLength(1);
    expect(stored[0].session_hash).toBe(sha256Hex(deviceA.token));
    expect(stored[0].session_hash).not.toBe(deviceA.token);

    // Simulate the starter issuing a fresh one-time code (new registerAuth instance on the same DB).
    const codeB = 'auth-test-pairing-code-b';
    const pairingApp = Fastify({ logger: false });
    registerAuth(pairingApp, db, {
      NODE_ENV: 'production',
      INKPREP_PAIRING_CODE: codeB,
      INKPREP_AI_DISABLED: '1',
    });
    await pairingApp.ready();
    const deviceB = await pairDevice(pairingApp, codeB, { deviceLabel: 'phone-b', platform: 'phone' });
    await pairingApp.close();
    const statusB = await app.inject({
      method: 'GET',
      url: '/api/auth/status',
      headers: { cookie: deviceB.cookie },
    });
    const authB = statusB.json() as { userId: string; deviceId: string };
    expect(authB.userId).toBe(authA.userId);
    expect(authB.deviceId).not.toBe(authA.deviceId);

    const devices = await app.inject({
      method: 'GET',
      url: '/api/auth/devices',
      headers: { cookie: deviceB.cookie },
    });
    expect(devices.statusCode).toBe(200);
    const deviceList = devices.json().devices as Array<{
      deviceId: string;
      current: boolean;
      revokedAt: string | null;
    }>;
    expect(deviceList).toHaveLength(2);
    expect(deviceList.find((d) => d.deviceId === authB.deviceId)?.current).toBe(true);
    expect(deviceList.find((d) => d.deviceId === authA.deviceId)?.current).toBe(false);

    // Both devices work before revocation.
    for (const cookie of [deviceA.cookie, deviceB.cookie]) {
      const prefs = await app.inject({ method: 'GET', url: '/api/preferences', headers: { cookie } });
      expect(prefs.statusCode).toBe(200);
    }

    // Device B revokes device A; A's cookie stops working while B's session survives.
    const revoke = await app.inject({
      method: 'POST',
      url: `/api/auth/devices/${authA.deviceId}/revoke`,
      headers: { cookie: deviceB.cookie },
    });
    expect(revoke.statusCode).toBe(200);
    expect(revoke.json()).toMatchObject({ ok: true, deviceId: authA.deviceId, revokedSessions: 1 });

    const revokedA = await app.inject({
      method: 'GET',
      url: '/api/preferences',
      headers: { cookie: deviceA.cookie },
    });
    expect(revokedA.statusCode).toBe(401);
    expect(revokedA.json().error).toBe('AUTH_SESSION_REVOKED');
    expect(revokedA.headers['set-cookie']).toBeTruthy();

    const stillB = await app.inject({
      method: 'GET',
      url: '/api/preferences',
      headers: { cookie: deviceB.cookie },
    });
    expect(stillB.statusCode).toBe(200);

    // Logout revokes only device B's session and clears its cookie.
    const logout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: deviceB.cookie },
    });
    expect(logout.statusCode).toBe(200);
    const afterLogout = await app.inject({
      method: 'GET',
      url: '/api/preferences',
      headers: { cookie: deviceB.cookie },
    });
    expect(afterLogout.statusCode).toBe(401);
    expect(afterLogout.json().error).toBe('AUTH_SESSION_REVOKED');

    const statusAfter = await app.inject({ method: 'GET', url: '/api/auth/status' });
    expect(statusAfter.json()).toMatchObject({ mode: 'unpaired', authenticated: false });
  });

  it('rejects cross-user access to sessions, runs, memories and devices', async () => {
    const deviceA = await pairDevice(app, pairingCode, { deviceLabel: 'owner-device' });

    const sessionRes = await app.inject({
      method: 'POST',
      url: '/api/ai/sessions',
      headers: { cookie: deviceA.cookie },
      payload: { title: 'A 的会话' },
    });
    expect(sessionRes.statusCode).toBe(201);
    const sessionId = (sessionRes.json().session as { sessionId: string }).sessionId;

    const memoryRes = await app.inject({
      method: 'POST',
      url: '/api/ai/memories',
      headers: { cookie: deviceA.cookie },
      payload: {
        category: 'preference',
        statement: '我更喜欢先看题干再读原文',
        source: 'user_explicit',
      },
    });
    expect(memoryRes.statusCode).toBe(201);
    const memoryId = (memoryRes.json().memory as { memoryId: string }).memoryId;

    const runRes = await app.inject({
      method: 'POST',
      url: '/api/ai/runs',
      headers: { cookie: deviceA.cookie },
      payload: { sessionId, message: '帮我整理错因' },
    });
    expect(runRes.statusCode).toBe(202);
    const runId = runRes.json().runId as string;

    const userBToken = 'cross-user-b-session-token-0123456789';
    const deviceB = await seedUserSession(db, {
      userId: 'cross-user-b',
      deviceId: 'dev_cross_user_b',
      token: userBToken,
      deviceLabel: 'user-b-device',
    });

    const listB = await app.inject({
      method: 'GET',
      url: '/api/ai/sessions',
      headers: { cookie: deviceB.cookie },
    });
    expect(listB.statusCode).toBe(200);
    expect(listB.json().sessions).toEqual([]);

    const cases: Array<{ method: 'GET' | 'PATCH' | 'POST' | 'DELETE'; url: string; payload?: unknown; error: string }> = [
      { method: 'GET', url: `/api/ai/sessions/${sessionId}`, error: 'SESSION_NOT_FOUND' },
      { method: 'PATCH', url: `/api/ai/sessions/${sessionId}`, payload: { title: '劫持标题' }, error: 'SESSION_NOT_FOUND' },
      { method: 'DELETE', url: `/api/ai/sessions/${sessionId}`, error: 'SESSION_NOT_FOUND' },
      { method: 'GET', url: `/api/ai/runs/${runId}`, error: 'RUN_NOT_FOUND' },
      { method: 'GET', url: `/api/ai/runs/${runId}/stream`, error: 'RUN_NOT_FOUND' },
      { method: 'POST', url: `/api/ai/runs/${runId}/cancel`, error: 'RUN_NOT_FOUND' },
      { method: 'PATCH', url: `/api/ai/memories/${memoryId}`, payload: { statement: '篡改记忆' }, error: 'MEMORY_NOT_FOUND' },
      { method: 'DELETE', url: `/api/ai/memories/${memoryId}`, error: 'MEMORY_NOT_FOUND' },
    ];
    for (const item of cases) {
      const response =
        item.payload === undefined
          ? await app.inject({
              method: item.method,
              url: item.url,
              headers: { cookie: deviceB.cookie },
            })
          : await app.inject({
              method: item.method,
              url: item.url,
              headers: { cookie: deviceB.cookie },
              payload: item.payload as Record<string, unknown>,
            });
      expect(response.statusCode, `${item.method} ${item.url}`).toBe(404);
      expect(response.json().error, `${item.method} ${item.url}`).toBe(item.error);
    }

    const memoriesB = await app.inject({
      method: 'GET',
      url: '/api/ai/memories',
      headers: { cookie: deviceB.cookie },
    });
    expect(memoriesB.statusCode).toBe(200);
    expect(memoriesB.json().memories).toEqual([]);

    const devicesB = await app.inject({
      method: 'GET',
      url: '/api/auth/devices',
      headers: { cookie: deviceB.cookie },
    });
    expect(devicesB.statusCode).toBe(200);
    const bDevices = devicesB.json().devices as Array<{ deviceId: string }>;
    expect(bDevices.map((d) => d.deviceId)).toEqual(['dev_cross_user_b']);

    const ownerDeviceId = (
      await db.queryOne<{ device_id: string }>(
        `SELECT device_id FROM user_devices WHERE user_id = $1 LIMIT 1`,
        ['local-learner-1'],
      )
    )?.device_id;
    expect(ownerDeviceId).toBeTruthy();
    const crossRevoke = await app.inject({
      method: 'POST',
      url: `/api/auth/devices/${ownerDeviceId}/revoke`,
      headers: { cookie: deviceB.cookie },
    });
    expect(crossRevoke.statusCode).toBe(404);
    expect(crossRevoke.json().error).toBe('DEVICE_NOT_FOUND');

    // Owner's run still completes and owner's data remains intact and accessible.
    const ownerStream = await app.inject({
      method: 'GET',
      url: `/api/ai/runs/${runId}/stream`,
      headers: { cookie: deviceA.cookie },
    });
    expect(ownerStream.statusCode).toBe(200);
    expect(ownerStream.body).toContain('event: run_finished');
    const sessionA = await app.inject({
      method: 'GET',
      url: `/api/ai/sessions/${sessionId}`,
      headers: { cookie: deviceA.cookie },
    });
    expect(sessionA.statusCode).toBe(200);
    expect(sessionA.json().session.title).toBe('A 的会话');
    expect(sessionA.json().messages).toHaveLength(2);
    const memoriesA = await app.inject({
      method: 'GET',
      url: '/api/ai/memories',
      headers: { cookie: deviceA.cookie },
    });
    expect(memoriesA.statusCode).toBe(200);
    expect((memoriesA.json().memories as Array<{ memoryId: string }>).some((m) => m.memoryId === memoryId)).toBe(true);
    const devicesA = await app.inject({
      method: 'GET',
      url: '/api/auth/devices',
      headers: { cookie: deviceA.cookie },
    });
    expect((devicesA.json().devices as Array<{ deviceId: string }>).map((d) => d.deviceId)).toContain(ownerDeviceId);
  });

  it('terminates an already-open SSE stream after its device session is revoked', async () => {
    const deviceA = await pairDevice(app, pairingCode, { deviceLabel: 'sse-revoke-device' });
    const statusA = await app.inject({
      method: 'GET',
      url: '/api/auth/status',
      headers: { cookie: deviceA.cookie },
    });
    const deviceIdA = (statusA.json() as { deviceId: string }).deviceId;
    const controller = await seedUserSession(db, {
      userId: 'local-learner-1',
      deviceId: 'dev_sse_revoke_controller',
      token: 'sse-revoke-controller-token-0123456789',
      deviceLabel: 'controller-device',
    });

    const sessionRes = await app.inject({
      method: 'POST',
      url: '/api/ai/sessions',
      headers: { cookie: deviceA.cookie },
      payload: { title: 'SSE 撤销会话' },
    });
    expect(sessionRes.statusCode).toBe(201);
    const sessionId = (sessionRes.json().session as { sessionId: string }).sessionId;
    const runId = 'run_sse_revoke_active';
    await db.execute(
      `INSERT INTO ai_runs
         (run_id, session_id, user_id, status, model_alias, last_event_seq, created_at, updated_at)
       VALUES ($1, $2, 'local-learner-1', 'streaming', 'deterministic_fallback', 1, NOW(), NOW())`,
      [runId, sessionId],
    );
    await db.execute(
      `INSERT INTO ai_run_events (run_id, seq, event_type, payload_jsonb)
       VALUES ($1, 1, 'text_delta', $2::jsonb)`,
      [runId, JSON.stringify({ runId, delta: 'SSE_ATTACHED' })],
    );

    const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    const response = await fetch(`${baseUrl}/api/ai/runs/${runId}/stream`, {
      headers: { cookie: deviceA.cookie },
    });
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    expect(reader).toBeTruthy();
    const decoder = new TextDecoder();
    let body = '';
    let revokedAfterAttach = false;
    for (;;) {
      const { done, value } = await reader!.read();
      if (done) break;
      body += decoder.decode(value, { stream: true });
      if (!revokedAfterAttach && body.includes('SSE_ATTACHED')) {
        revokedAfterAttach = true;
        const revoke = await app.inject({
          method: 'POST',
          url: `/api/auth/devices/${deviceIdA}/revoke`,
          headers: { cookie: controller.cookie },
        });
        expect(revoke.statusCode).toBe(200);
        expect(revoke.json().revokedSessions).toBe(1);
        // Events stored after revocation must never be pushed to the revoked SSE client.
        await db.execute(
          `INSERT INTO ai_run_events (run_id, seq, event_type, payload_jsonb)
           VALUES ($1, 2, 'text_delta', $2::jsonb)`,
          [runId, JSON.stringify({ runId, delta: 'LEAK_AFTER_SESSION_REVOKE' })],
        );
      }
    }
    expect(revokedAfterAttach).toBe(true);
    expect(body).not.toContain('LEAK_AFTER_SESSION_REVOKE');
  });
});
