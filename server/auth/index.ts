import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbClient } from '../db/database.js';
import { runAsUser } from './identity.js';

export const SESSION_COOKIE_NAME = 'inkprep_session';

const DEFAULT_OWNER_USER_ID = 'local-learner-1';
const DEFAULT_SESSION_TTL_DAYS = 30;
const DEFAULT_PAIRING_TTL_MINUTES = 30;
const TOUCH_INTERVAL_MS = 60_000;
const PAIR_WINDOW_MS = 10 * 60_000;
const PAIR_MAX_FAILURES = 10;
const MAX_FAILURE_BUCKETS = 10_000;
const sessionRevokeListeners = new Map<string, Set<() => void>>();

/**
 * Subscribe to in-process session revocation notifications so active SSE streams
 * close immediately when a device logs out or is revoked from another device.
 */
export function subscribeSessionRevoke(sessionHash: string, listener: () => void): () => void {
  let set = sessionRevokeListeners.get(sessionHash);
  if (!set) {
    set = new Set();
    sessionRevokeListeners.set(sessionHash, set);
  }
  set.add(listener);
  return () => {
    const current = sessionRevokeListeners.get(sessionHash);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) sessionRevokeListeners.delete(sessionHash);
  };
}

export function notifySessionRevoked(sessionHash: string): void {
  const set = sessionRevokeListeners.get(sessionHash);
  if (!set) return;
  for (const listener of [...set]) {
    try {
      listener();
    } catch {
      // Ignore listener failure during logout/revocation.
    }
  }
}
const PUBLIC_PATHS = new Set([
  '/api/health',
  '/api/auth/status',
  '/api/auth/pair',
  '/api/auth/register',
  '/api/auth/login',
]);

function isOwnerOnlyPath(pathname: string): boolean {
  if (pathname === '/api/imports' || pathname.startsWith('/api/imports/')) return true;
  if (pathname.startsWith('/api/workbench/')) return true;
  if (/^\/api\/materials\/[^/]+\/(transcript|split-segments)$/.test(pathname)) return true;
  if (/^\/api\/papers\/[^/]+\/(validate|publish|full-audio)$/.test(pathname)) return true;
  if (/^\/api\/items\/[^/]+\/review$/.test(pathname)) return true;
  return false;
}

const platformSchema = z.enum(['tablet', 'phone', 'desktop', 'unknown']);

const pairBodySchema = z
  .object({
    code: z.string().trim().min(1).max(256),
    deviceLabel: z.string().trim().min(1).max(80).optional(),
    platform: platformSchema.optional(),
  })
  .strict();

const registerBodySchema = z
  .object({
    username: z
      .string()
      .trim()
      .min(2, '用户名至少 2 个字符')
      .max(32, '用户名最多 32 个字符')
      .regex(/^[\p{L}\p{N}_.-]+$/u, '用户名仅支持中英文、数字及 _ . -'),
    password: z.string().min(6, '密码至少 6 位').max(128),
    email: z.string().trim().email('邮箱格式不正确').max(120).optional().or(z.literal('')),
    displayName: z.string().trim().min(1).max(40).optional(),
    deviceLabel: z.string().trim().min(1).max(80).optional(),
    platform: platformSchema.optional(),
  })
  .strict();

const loginBodySchema = z
  .object({
    identifier: z.string().trim().min(1, '请输入用户名或邮箱').max(120),
    password: z.string().min(1, '请输入密码').max(128),
    deviceLabel: z.string().trim().min(1).max(80).optional(),
    platform: platformSchema.optional(),
  })
  .strict();

function scryptAsync(password: string, salt: string, keylen: number, options: crypto.ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

const DUMMY_PASSWORD_HASH =
  'scrypt$16384$8$1$00000000000000000000000000000000$' + '0'.repeat(128);

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64, { N: 16384, r: 8, p: 1 })).toString('hex');
  return `scrypt$16384$8$1$${salt}$${derived}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = parts[4];
  const expectedHex = parts[5];
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p) || !salt || !expectedHex) return false;
  try {
    const derived = await scryptAsync(password, salt, 64, { N, r, p });
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export interface AuthContext {
  userId: string;
  deviceId: string | null;
  sessionHash: string | null;
  testBypass: boolean;
}

type AuthRequest = FastifyRequest & { inkprepAuth?: AuthContext };

export function getRequestAuth(req: FastifyRequest): AuthContext | undefined {
  return (req as AuthRequest).inkprepAuth;
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function timestampMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Date.parse(value);
  return NaN;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function ownerUserId(env: NodeJS.ProcessEnv): string {
  return env.INKPREP_OWNER_USER_ID?.trim() || DEFAULT_OWNER_USER_ID;
}

function isTestBypass(db: DbClient, env: NodeJS.ProcessEnv): boolean {
  // Pairing bypass is only allowed inside an explicit test environment against a test database.
  // Vitest sets process.env.NODE_ENV='test'; some legacy tests omit NODE_ENV from the custom env object.
  const nodeEnv = env.NODE_ENV ?? process.env.NODE_ENV;
  return nodeEnv === 'test' && db.isTest === true && env.INKPREP_TEST_PAIRING !== '1';
}

function testUserId(env: NodeJS.ProcessEnv): string {
  return env.INKPREP_TEST_USER_ID?.trim() || ownerUserId(env);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (!key) continue;
    const raw = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

function extractToken(req: FastifyRequest): string | null {
  const cookie = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME];
  if (cookie && cookie.length >= 16) return cookie;
  const auth = req.headers.authorization;
  if (auth && /^Bearer\s+/i.test(auth)) {
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    if (token.length >= 16) return token;
  }
  return null;
}

function isSecureRequest(req: FastifyRequest, env: NodeJS.ProcessEnv): boolean {
  if (env.INKPREP_COOKIE_SECURE === '1') return true;
  if (env.INKPREP_COOKIE_SECURE === '0') return false;
  const forwarded = String(req.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return req.protocol === 'https' || forwarded === 'https';
}

function setSessionCookie(
  req: FastifyRequest,
  reply: FastifyReply,
  env: NodeJS.ProcessEnv,
  token: string,
  maxAgeSec: number,
): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isSecureRequest(req, env)) parts.push('Secure');
  reply.header('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req: FastifyRequest, reply: FastifyReply, env: NodeJS.ProcessEnv): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isSecureRequest(req, env)) parts.push('Secure');
  reply.header('Set-Cookie', parts.join('; '));
}

interface SessionRow {
  session_hash: string;
  user_id: string;
  device_id: string;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  last_seen_at: Date | string;
  device_label: string | null;
  platform: string | null;
  device_revoked_at: Date | string | null;
}

type ResolveResult =
  | { kind: 'ok'; auth: AuthContext; expiresAtMs: number; deviceLabel: string | null }
  | { kind: 'missing' | 'invalid' | 'revoked' | 'expired' };

async function resolveToken(
  db: DbClient,
  env: NodeJS.ProcessEnv,
  token: string,
): Promise<ResolveResult> {
  const sessionHash = hashToken(token);
  const row = await db.queryOne<SessionRow>(
    `SELECT s.session_hash, s.user_id, s.device_id, s.expires_at, s.revoked_at,
            s.last_seen_at, d.device_label, d.platform, d.revoked_at AS device_revoked_at
       FROM user_sessions s
       LEFT JOIN user_devices d ON d.device_id = s.device_id
      WHERE s.session_hash = $1`,
    [sessionHash],
  );
  if (!row) return { kind: 'invalid' };
  if (row.revoked_at || row.device_revoked_at) return { kind: 'revoked' };
  const expiresAtMs = timestampMs(row.expires_at);
  const now = Date.now();
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) return { kind: 'expired' };

  const lastSeenMs = timestampMs(row.last_seen_at);
  if (!Number.isFinite(lastSeenMs) || now - lastSeenMs > TOUCH_INTERVAL_MS) {
    const ttlDays = parsePositiveInt(env.INKPREP_SESSION_TTL_DAYS, DEFAULT_SESSION_TTL_DAYS);
    await db.execute(
      `UPDATE user_sessions
          SET last_seen_at = NOW(),
              expires_at = GREATEST(expires_at, NOW() + ($2::int * INTERVAL '1 day'))
        WHERE session_hash = $1`,
      [sessionHash, ttlDays],
    );
    await db.execute(
      `UPDATE user_devices SET last_active_at = NOW() WHERE device_id = $1`,
      [row.device_id],
    );
  }

  return {
    kind: 'ok',
    auth: {
      userId: row.user_id,
      deviceId: row.device_id,
      sessionHash: row.session_hash,
      testBypass: false,
    },
    expiresAtMs:
      !Number.isFinite(lastSeenMs) || now - lastSeenMs > TOUCH_INTERVAL_MS
        ? Math.max(expiresAtMs, now + parsePositiveInt(env.INKPREP_SESSION_TTL_DAYS, DEFAULT_SESSION_TTL_DAYS) * 86_400_000)
        : expiresAtMs,
    deviceLabel: row.device_label,
  };
}

export function registerAuth(app: FastifyInstance, db: DbClient, env: NodeJS.ProcessEnv): void {
  const pairingCode = env.INKPREP_PAIRING_CODE?.trim() ?? '';
  const pairingConfigured = pairingCode.length > 0;
  const pairingTtlMinutes = parsePositiveInt(env.INKPREP_PAIRING_TTL_MINUTES, DEFAULT_PAIRING_TTL_MINUTES);
  const sessionTtlDays = parsePositiveInt(env.INKPREP_SESSION_TTL_DAYS, DEFAULT_SESSION_TTL_DAYS);
  const pairingHash = pairingConfigured ? hashToken(pairingCode) : null;
  const failures = new Map<string, { count: number; resetAt: number }>();

  function pruneFailureBuckets(now: number): void {
    if (failures.size < 256) return;
    for (const [key, entry] of failures) {
      if (entry.resetAt <= now) failures.delete(key);
    }
    while (failures.size >= MAX_FAILURE_BUCKETS) {
      const oldestKey = failures.keys().next().value;
      if (oldestKey === undefined) break;
      failures.delete(oldestKey);
    }
  }

  function incrementBucket(key: string, now: number): void {
    pruneFailureBuckets(now);
    const current = failures.get(key);
    if (!current || current.resetAt <= now) {
      failures.set(key, { count: 1, resetAt: now + PAIR_WINDOW_MS });
    } else {
      current.count += 1;
    }
  }

  let seedPromise: Promise<void> | null = null;
  function ensurePairingCodeSeeded(): Promise<void> {
    if (!pairingHash) return Promise.resolve();
    if (!seedPromise) {
      const expiresAt = new Date(Date.now() + pairingTtlMinutes * 60_000).toISOString();
      seedPromise = db
        .execute(
          `INSERT INTO auth_pairing_codes (code_hash, expires_at)
           VALUES ($1, $2)
           ON CONFLICT (code_hash) DO UPDATE
             SET expires_at = EXCLUDED.expires_at
             WHERE auth_pairing_codes.used_at IS NULL`,
          [pairingHash, expiresAt],
        )
        .then(() => undefined)
        .catch((err) => {
          seedPromise = null;
          throw err;
        });
    }
    return seedPromise;
  }
  // Warm the one-time pairing code at startup without blocking registration.
  void ensurePairingCodeSeeded().catch(() => undefined);

  async function hasActivePairingCode(): Promise<boolean> {
    if (!pairingConfigured) return false;
    try {
      await ensurePairingCodeSeeded();
    } catch {
      return false;
    }
    const row = await db.queryOne<{ ok: number }>(
      `SELECT 1 AS ok FROM auth_pairing_codes
        WHERE used_at IS NULL AND expires_at > NOW()
        LIMIT 1`,
    );
    return Boolean(row);
  }

  // Global onRequest hook: resolves the device session before any route runs.
  app.addHook('onRequest', (req, reply, done) => {
    if (req.method === 'OPTIONS') return done();
    const pathname = req.url.split('?')[0];
    if (!pathname.startsWith('/api/') || PUBLIC_PATHS.has(pathname)) return done();

    if (isTestBypass(db, env)) {
      const auth: AuthContext = {
        userId: testUserId(env),
        deviceId: null,
        sessionHash: null,
        testBypass: true,
      };
      if (isOwnerOnlyPath(pathname) && auth.userId !== ownerUserId(env)) {
        reply.code(403).send({ error: 'OWNER_REQUIRED', message: '仅管理员可访问此接口。' });
        return;
      }
      (req as AuthRequest).inkprepAuth = auth;
      runAsUser(auth.userId, () => done());
      return;
    }

    const token = extractToken(req);
    if (!token) {
      reply.code(401).send({
        error: 'AUTH_REQUIRED',
        pairingRequired: true,
        message: '请先完成设备配对。',
      });
      return;
    }

    resolveToken(db, env, token)
      .then((resolved) => {
        if (resolved.kind !== 'ok') {
          clearSessionCookie(req, reply, env);
          const error =
            resolved.kind === 'expired'
              ? 'AUTH_SESSION_EXPIRED'
              : resolved.kind === 'revoked'
                ? 'AUTH_SESSION_REVOKED'
                : 'AUTH_SESSION_INVALID';
          reply.code(401).send({
            error,
            pairingRequired: true,
            message: '设备会话无效或已失效，请重新配对。',
          });
          return;
        }
        const auth = resolved.auth;
        if (isOwnerOnlyPath(pathname) && auth.userId !== ownerUserId(env)) {
          reply.code(403).send({ error: 'OWNER_REQUIRED', message: '仅管理员可访问此接口。' });
          return;
        }
        (req as AuthRequest).inkprepAuth = auth;
        runAsUser(auth.userId, () => done());
      })
      .catch((err) => done(err));
  });

  // Public pairing status.
  app.get('/api/auth/status', async (req) => {
    const configured = await hasActivePairingCode();
    if (isTestBypass(db, env)) {
      const uid = testUserId(env);
      return {
        mode: 'test_bypass' as const,
        authenticated: true,
        pairingRequired: false,
        pairingConfigured: configured,
        userId: uid,
        isOwner: uid === ownerUserId(env),
      };
    }

    const token = extractToken(req);
    if (token) {
      const resolved = await resolveToken(db, env, token);
      if (resolved.kind === 'ok') {
        const auth = resolved.auth;
        const device = auth.deviceId
          ? await db.queryOne<{ device_label: string; platform: string; last_active_at: Date | string | null }>(
              `SELECT device_label, platform, last_active_at FROM user_devices WHERE device_id = $1`,
              [auth.deviceId],
            )
          : undefined;
        const account = await db.queryOne<{ username: string; email: string | null; display_name: string | null }>(
          `SELECT a.username, a.email, u.display_name
             FROM users u
             LEFT JOIN user_accounts a ON a.user_id = u.user_id
            WHERE u.user_id = $1`,
          [auth.userId],
        );
        return {
          mode: 'paired' as const,
          authenticated: true,
          pairingRequired: false,
          pairingConfigured: configured,
          authType: account?.username ? ('account' as const) : ('pairing' as const),
          userId: auth.userId,
          isOwner: auth.userId === ownerUserId(env),
          username: account?.username ?? null,
          email: account?.email ?? null,
          displayName: account?.display_name ?? null,
          deviceId: auth.deviceId,
          deviceLabel: device?.device_label ?? resolved.deviceLabel ?? null,
          platform: device?.platform ?? null,
          expiresAt: new Date(resolved.expiresAtMs).toISOString(),
        };
      }
    }
    return {
      mode: 'unpaired' as const,
      authenticated: false,
      pairingRequired: true,
      pairingConfigured: configured,
    };
  });

  // First-time device pairing with the starter-provided one-time code.
  app.post('/api/auth/pair', async (req, reply) => {
    const parsed = pairBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    if (!pairingConfigured || !pairingHash) {
      return reply.code(503).send({
        error: 'PAIRING_NOT_CONFIGURED',
        message: '服务端未设置一次性配对码（INKPREP_PAIRING_CODE）。',
      });
    }

    const now = Date.now();
    const ipKey = req.ip || 'unknown';
    const bucket = failures.get(ipKey);
    if (bucket && bucket.resetAt > now && bucket.count >= PAIR_MAX_FAILURES) {
      return reply.code(429).send({
        error: 'TOO_MANY_PAIRING_ATTEMPTS',
        message: '配对尝试过多，请稍后再试。',
      });
    }
    const recordFailure = () => incrementBucket(ipKey, now);

    const submittedHash = hashToken(parsed.data.code);
    if (submittedHash !== pairingHash) {
      recordFailure();
      return reply.code(401).send({ error: 'INVALID_PAIRING_CODE', message: '配对码无效或已使用。' });
    }

    await ensurePairingCodeSeeded();

    const platform = parsed.data.platform ?? 'unknown';
    const deviceLabel = parsed.data.deviceLabel ?? '未命名设备';
    const deviceId = `dev_${crypto.randomUUID()}`;
    const token = crypto.randomBytes(32).toString('base64url');
    const sessionHash = hashToken(token);
    const expiresAt = new Date(now + sessionTtlDays * 86_400_000).toISOString();
    const userId = ownerUserId(env);
    const userAgent =
      typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null;

    const result = await db.withTransaction(async (tx) => {
      const codeRow = await tx.queryOne<{ expires_at: Date | string; used_at: Date | string | null }>(
        `SELECT expires_at, used_at FROM auth_pairing_codes WHERE code_hash = $1 FOR UPDATE`,
        [pairingHash],
      );
      if (!codeRow || codeRow.used_at) return { error: 'INVALID_PAIRING_CODE' as const };
      if (timestampMs(codeRow.expires_at) <= now) return { error: 'PAIRING_CODE_EXPIRED' as const };

      await tx.execute(
        `INSERT INTO users (user_id, display_name, target_exam, created_at)
         VALUES ($1, $2, 'CET4', $3)
         ON CONFLICT (user_id) DO NOTHING`,
        [userId, '本机用户', new Date(now).toISOString()],
      );
      await tx.execute(
        `INSERT INTO user_preferences (user_id, updated_at) VALUES ($1, $2)
         ON CONFLICT (user_id) DO NOTHING`, [userId, new Date(now).toISOString()],
      );
      await tx.execute(
        `INSERT INTO user_devices
           (device_id, user_id, device_label, platform, last_ip, created_at, last_active_at)
         VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
        [deviceId, userId, deviceLabel, platform, req.ip ?? null],
      );
      await tx.execute(
        `INSERT INTO user_sessions
           (session_hash, user_id, device_id, expires_at, last_seen_at, created_at, user_agent)
         VALUES ($1, $2, $3, $4, NOW(), NOW(), $5)`,
        [sessionHash, userId, deviceId, expiresAt, userAgent],
      );
      await tx.execute(
        `UPDATE auth_pairing_codes
            SET used_at = NOW(), used_device_id = $2
          WHERE code_hash = $1 AND used_at IS NULL`,
        [pairingHash, deviceId],
      );
      return { ok: true as const, userId, deviceId, deviceLabel, platform, expiresAt };
    });

    if ('error' in result) {
      recordFailure();
      if (result.error === 'PAIRING_CODE_EXPIRED') {
        return reply.code(410).send({
          error: 'PAIRING_CODE_EXPIRED',
          message: '配对码已过期，请让启动者重新设置。',
        });
      }
      return reply.code(401).send({ error: 'INVALID_PAIRING_CODE', message: '配对码无效或已使用。' });
    }

    failures.delete(ipKey);
    setSessionCookie(req, reply, env, token, sessionTtlDays * 86_400);
    return reply.code(200).send({
      ok: true,
      userId: result.userId,
      deviceId: result.deviceId,
      deviceLabel: result.deviceLabel,
      platform: result.platform,
      expiresAt: result.expiresAt,
    });
  });

  // User account registration (creates isolated user + device session via auto-detected platform).
  app.post('/api/auth/register', async (req, reply) => {
    const parsed = registerBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'INVALID_BODY',
        message: parsed.error.issues[0]?.message ?? '注册信息格式有误。',
        details: parsed.error.issues,
      });
    }
    const now = Date.now();
    const ipKey = `reg:${req.ip || 'unknown'}`;
    const bucket = failures.get(ipKey);
    if (bucket && bucket.resetAt > now && bucket.count >= PAIR_MAX_FAILURES) {
      return reply.code(429).send({ error: 'TOO_MANY_AUTH_ATTEMPTS', message: '操作过于频繁，请稍后再试。' });
    }
    incrementBucket(ipKey, now);

    const username = parsed.data.username;
    const usernameLower = username.toLowerCase();
    const email = parsed.data.email ? parsed.data.email.trim() : null;
    const emailLower = email ? email.toLowerCase() : null;
    const displayName = parsed.data.displayName || username;
    const platform = parsed.data.platform ?? 'unknown';
    const deviceLabel =
      parsed.data.deviceLabel ??
      (platform === 'phone' ? '我的手机' : platform === 'tablet' ? '我的平板' : platform === 'desktop' ? '我的电脑' : '当前设备');
    const userId = `usr_${crypto.randomUUID()}`;
    const deviceId = `dev_${crypto.randomUUID()}`;
    const token = crypto.randomBytes(32).toString('base64url');
    const sessionHash = hashToken(token);
    const expiresAt = new Date(now + sessionTtlDays * 86_400_000).toISOString();
    const passwordHash = await hashPassword(parsed.data.password);
    const userAgent =
      typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null;

    try {
      await db.withTransaction(async (tx) => {
        const dupUser = await tx.queryOne<{ user_id: string }>(
          `SELECT user_id FROM user_accounts WHERE username_lower = $1 LIMIT 1`,
          [usernameLower],
        );
        if (dupUser) {
          throw Object.assign(new Error('该用户名已被注册。'), { code: 'USERNAME_TAKEN', statusCode: 409 });
        }
        if (emailLower) {
          const dupEmail = await tx.queryOne<{ user_id: string }>(
            `SELECT user_id FROM user_accounts WHERE email_lower = $1 LIMIT 1`,
            [emailLower],
          );
          if (dupEmail) {
            throw Object.assign(new Error('该邮箱已被注册。'), { code: 'EMAIL_TAKEN', statusCode: 409 });
          }
        }
        await tx.execute(
          `INSERT INTO users (user_id, display_name, target_exam, created_at)
           VALUES ($1, $2, 'CET4', $3)`,
          [userId, displayName, new Date(now).toISOString()],
        );
        await tx.execute(
          `INSERT INTO user_preferences (user_id, updated_at) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING`,
          [userId, new Date(now).toISOString()],
        );
        await tx.execute(
          `INSERT INTO user_accounts
             (user_id, username, username_lower, email, email_lower, password_hash, created_at, updated_at, last_login_at)
           VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW(), NOW())`,
          [userId, username, usernameLower, email, emailLower, passwordHash],
        );
        await tx.execute(
          `INSERT INTO vocab_study_plans (user_id, active_book_id, daily_new_limit, daily_review_limit, study_mode, updated_at)
           VALUES ($1, 'cet4_core_high_freq', 20, 80, 'mixed', NOW())
           ON CONFLICT (user_id) DO NOTHING`,
          [userId],
        );
        await tx.execute(
          `INSERT INTO user_devices
             (device_id, user_id, device_label, platform, last_ip, created_at, last_active_at)
           VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
          [deviceId, userId, deviceLabel, platform, req.ip ?? null],
        );
        await tx.execute(
          `INSERT INTO user_sessions
             (session_hash, user_id, device_id, expires_at, last_seen_at, created_at, user_agent)
           VALUES ($1, $2, $3, $4, NOW(), NOW(), $5)`,
          [sessionHash, userId, deviceId, expiresAt, userAgent],
        );
      });
    } catch (err) {
      const e = err as Error & { code?: string; statusCode?: number };
      if (e.statusCode === 409 || e.code === '23505') {
        return reply.code(409).send({
          error: e.code === 'EMAIL_TAKEN' ? 'EMAIL_TAKEN' : 'USERNAME_TAKEN',
          message: e.message || '用户名或邮箱已被使用。',
        });
      }
      throw err;
    }

    setSessionCookie(req, reply, env, token, sessionTtlDays * 86_400);
    return reply.code(201).send({
      ok: true,
      userId,
      username,
      displayName,
      deviceId,
      deviceLabel,
      platform,
      expiresAt,
    });
  });

  // User account password login (supports username or email).
  app.post('/api/auth/login', async (req, reply) => {
    const parsed = loginBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'INVALID_BODY',
        message: parsed.error.issues[0]?.message ?? '登录信息格式有误。',
        details: parsed.error.issues,
      });
    }
    const now = Date.now();
    const ipKey = `login:${req.ip || 'unknown'}`;
    const bucket = failures.get(ipKey);
    if (bucket && bucket.resetAt > now && bucket.count >= PAIR_MAX_FAILURES) {
      return reply.code(429).send({ error: 'TOO_MANY_AUTH_ATTEMPTS', message: '登录尝试过多，请稍后再试。' });
    }
    const recordFailure = () => incrementBucket(ipKey, now);

    const normalized = parsed.data.identifier.toLowerCase();
    const account = await db.queryOne<{
      user_id: string;
      username: string;
      email: string | null;
      password_hash: string;
      display_name: string | null;
    }>(
      `SELECT a.user_id, a.username, a.email, a.password_hash, u.display_name
         FROM user_accounts a
         JOIN users u ON u.user_id = a.user_id
        WHERE a.username_lower = $1 OR a.email_lower = $1
        LIMIT 1`,
      [normalized],
    );
    const passwordOk = account
      ? await verifyPassword(parsed.data.password, account.password_hash)
      : await verifyPassword(parsed.data.password, DUMMY_PASSWORD_HASH).then(() => false);
    if (!account || !passwordOk) {
      recordFailure();
      return reply.code(401).send({
        error: 'INVALID_CREDENTIALS',
        message: '用户名/邮箱或密码不正确。',
      });
    }

    const platform = parsed.data.platform ?? 'unknown';
    const deviceLabel =
      parsed.data.deviceLabel ??
      (platform === 'phone' ? '我的手机' : platform === 'tablet' ? '我的平板' : platform === 'desktop' ? '我的电脑' : '当前设备');
    const deviceId = `dev_${crypto.randomUUID()}`;
    const token = crypto.randomBytes(32).toString('base64url');
    const sessionHash = hashToken(token);
    const expiresAt = new Date(now + sessionTtlDays * 86_400_000).toISOString();
    const userAgent =
      typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null;

    await db.withTransaction(async (tx) => {
      await tx.execute(
        `UPDATE user_accounts SET last_login_at = NOW(), updated_at = NOW() WHERE user_id = $1`,
        [account.user_id],
      );
      await tx.execute(
        `INSERT INTO user_devices
           (device_id, user_id, device_label, platform, last_ip, created_at, last_active_at)
         VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
        [deviceId, account.user_id, deviceLabel, platform, req.ip ?? null],
      );
      await tx.execute(
        `INSERT INTO user_sessions
           (session_hash, user_id, device_id, expires_at, last_seen_at, created_at, user_agent)
         VALUES ($1, $2, $3, $4, NOW(), NOW(), $5)`,
        [sessionHash, account.user_id, deviceId, expiresAt, userAgent],
      );
    });

    failures.delete(ipKey);
    setSessionCookie(req, reply, env, token, sessionTtlDays * 86_400);
    return reply.code(200).send({
      ok: true,
      userId: account.user_id,
      username: account.username,
      displayName: account.display_name ?? account.username,
      deviceId,
      deviceLabel,
      platform,
      expiresAt,
    });
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const auth = getRequestAuth(req);
    if (auth?.sessionHash) {
      await db.execute(
        `UPDATE user_sessions SET revoked_at = NOW() WHERE session_hash = $1 AND revoked_at IS NULL`,
        [auth.sessionHash],
      );
      notifySessionRevoked(auth.sessionHash);
    }
    clearSessionCookie(req, reply, env);
    return reply.code(200).send({ ok: true });
  });

  app.get('/api/auth/devices', async (req) => {
    const auth = getRequestAuth(req);
    const userId = auth?.userId ?? ownerUserId(env);
    const rows = await db.query<{
      device_id: string;
      device_label: string;
      platform: string;
      last_active_at: Date | string | null;
      created_at: Date | string;
      revoked_at: Date | string | null;
    }>(
      `SELECT device_id, device_label, platform, last_active_at, created_at, revoked_at
         FROM user_devices
        WHERE user_id = $1
        ORDER BY created_at DESC, device_id ASC`,
      [userId],
    );
    const toIso = (value: Date | string | null): string | null =>
      value === null ? null : value instanceof Date ? value.toISOString() : new Date(value).toISOString();
    return {
      devices: rows.map((row) => ({
        deviceId: row.device_id,
        deviceLabel: row.device_label,
        platform: row.platform,
        createdAt: toIso(row.created_at),
        lastActiveAt: toIso(row.last_active_at),
        revokedAt: toIso(row.revoked_at),
        current: auth?.deviceId === row.device_id,
      })),
    };
  });

  app.post('/api/auth/devices/:deviceId/revoke', async (req, reply) => {
    const auth = getRequestAuth(req);
    const userId = auth?.userId ?? ownerUserId(env);
    const { deviceId } = req.params as { deviceId: string };
    const result = await db.withTransaction(async (tx) => {
      const device = await tx.queryOne<{ device_id: string }>(
        `SELECT device_id FROM user_devices WHERE device_id = $1 AND user_id = $2`,
        [deviceId, userId],
      );
      if (!device) return null;
      const revokedRows = await tx.query<{ session_hash: string }>(
        `UPDATE user_sessions SET revoked_at = NOW()
          WHERE device_id = $1 AND revoked_at IS NULL
          RETURNING session_hash`,
        [deviceId],
      );
      await tx.execute(
        `UPDATE user_devices SET revoked_at = COALESCE(revoked_at, NOW())
          WHERE device_id = $1 AND user_id = $2`,
        [deviceId, userId],
      );
      return {
        revokedSessions: revokedRows.length,
        revokedHashes: revokedRows.map((row) => row.session_hash),
      };
    });
    if (!result) return reply.code(404).send({ error: 'DEVICE_NOT_FOUND' });
    for (const hash of result.revokedHashes) notifySessionRevoked(hash);
    if (auth?.deviceId === deviceId) clearSessionCookie(req, reply, env);
    return reply.code(200).send({
      ok: true,
      deviceId,
      revokedSessions: result.revokedSessions,
    });
  });
}
