import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../../server/db/database.js';

export const SESSION_COOKIE = 'inkprep_session';

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function firstSetCookie(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

export async function pairDevice(
  app: FastifyInstance,
  code: string,
  options: { deviceLabel?: string; platform?: 'tablet' | 'phone' | 'desktop' | 'unknown' } = {},
): Promise<{ cookie: string; token: string; setCookie: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/pair',
    payload: {
      code,
      deviceLabel: options.deviceLabel ?? 'test-device',
      platform: options.platform ?? 'desktop',
    },
  });
  if (response.statusCode !== 200) {
    throw new Error(`PAIR_FAILED:${response.statusCode}:${response.body}`);
  }
  const setCookie = firstSetCookie(response.headers['set-cookie']);
  const match = new RegExp(`${SESSION_COOKIE}=([^;]+)`).exec(setCookie);
  if (!match) throw new Error('PAIR_FAILED:NO_SESSION_COOKIE');
  const token = decodeURIComponent(match[1]);
  return { cookie: `${SESSION_COOKIE}=${match[1]}`, token, setCookie };
}

export async function seedUserSession(
  db: DbClient,
  options: {
    userId: string;
    deviceId: string;
    token: string;
    deviceLabel?: string;
    platform?: 'tablet' | 'phone' | 'desktop' | 'unknown';
  },
): Promise<{ cookie: string }> {
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO users (user_id, display_name, target_exam, created_at)
     VALUES ($1, $2, 'CET4', $3)
     ON CONFLICT (user_id) DO NOTHING`,
    [options.userId, `用户 ${options.userId}`, now],
  );
  await db.execute(
    `INSERT INTO user_devices (device_id, user_id, device_label, platform)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (device_id) DO NOTHING`,
    [
      options.deviceId,
      options.userId,
      options.deviceLabel ?? 'seeded-device',
      options.platform ?? 'desktop',
    ],
  );
  await db.execute(
    `INSERT INTO user_sessions (session_hash, user_id, device_id, expires_at)
     VALUES ($1, $2, $3, NOW() + INTERVAL '1 day')`,
    [sha256Hex(options.token), options.userId, options.deviceId],
  );
  return { cookie: `${SESSION_COOKIE}=${options.token}` };
}
