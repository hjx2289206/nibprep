import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbClient } from '../../db/database.js';
import { currentUserId } from '../../auth/identity.js';
import { getRequestAuth, subscribeSessionRevoke } from '../../auth/index.js';
import {
  isActiveRunStatus,
  listRunEvents,
  toIso,
} from './events.js';
import { TutorRuntime, type ClientAckInput } from './runner.js';
import { ClientContextSchema } from './tools.js';
import { ClientActionAckSchema } from '../../../shared/ai/pageActions.js';
import { createMemory, deleteMemoryCascade, listMemories, MEMORY_CATEGORIES, resetMemoriesCascade, updateMemory } from './memory.js';
import { computeFourDimensionProfile } from './profile.js';
import {
  listLockedSessionIds,
  listSessionMessages,
  runHasLockedContent,
  REDACTED_SESSION_TITLE,
} from './history.js';
import { hasInProgressExam } from './examLock.js';

function requireUserId(req: FastifyRequest): string {
  return getRequestAuth(req)?.userId ?? currentUserId();
}

/**
 * Re-validates an existing device session for long-lived streams: revoked device
 * sessions and expired/revoked sessions must terminate already-open SSE streams.
 */
async function isSessionStillValid(
  db: DbClient,
  auth: { sessionHash: string | null; testBypass: boolean } | undefined,
): Promise<boolean> {
  if (!auth) return false;
  if (auth.testBypass) return true;
  if (!auth.sessionHash) return false;
  const row = await db.queryOne<{ ok: number }>(
    `SELECT 1 AS ok
       FROM user_sessions s
       JOIN user_devices d ON d.device_id = s.device_id
      WHERE s.session_hash = $1
        AND s.revoked_at IS NULL
        AND d.revoked_at IS NULL
        AND s.expires_at > NOW()`,
    [auth.sessionHash],
  );
  return Boolean(row);
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

function sendError(reply: FastifyReply, error: unknown): unknown {
  const err = error as Error & { statusCode?: number; code?: string };
  const statusCode = typeof err?.statusCode === 'number' ? err.statusCode : 500;
  return reply.code(statusCode).send({
    error: err?.code ?? 'TUTOR_ERROR',
    message: err?.message ?? 'AI 服务错误',
  });
}

interface SessionRow {
  session_id: string;
  user_id: string;
  title: string;
  context_scope: unknown;
  summary_text: string | null;
  summary_dirty: boolean;
  created_at: Date | string;
  updated_at: Date | string;
  message_count?: number | string;
}

function sessionView(row: SessionRow, titleOverride?: string): Record<string, unknown> {
  return {
    sessionId: row.session_id,
    title: titleOverride ?? row.title,
    contextScope: parseJsonObject(row.context_scope),
    summaryDirty: Boolean(row.summary_dirty),
    messageCount: row.message_count === undefined ? undefined : Number(row.message_count),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

const createSessionBodySchema = z.object({
  title: z.string().trim().min(1).max(80).optional(),
  contextScope: z.record(z.string(), z.unknown()).optional(),
});

const patchSessionBodySchema = z.object({
  title: z.string().trim().min(1).max(80),
});

const createRunBodySchema = z.object({
  sessionId: z.string().min(1).max(120).optional(),
  message: z.string().trim().min(1).max(4000),
  clientContext: ClientContextSchema.optional(),
  clientRequestId: z.string().min(1).max(128).optional(),
  workspaceId: z.string().min(1).max(160).optional(),
  thinkingMode: z.enum(['off', 'auto', 'deep']).optional(),
  teachingStyle: z.enum(['socratic', 'direct']).optional(),
  maxSteps: z.number().int().min(1).max(12).optional(),
  maxToolCalls: z.number().int().min(0).max(24).optional(),
  maxOutputTokens: z.number().int().min(64).max(8192).optional(),
});

const clientAckBodySchema = ClientActionAckSchema;

const approveBodySchema = z.object({
  confirmId: z.string().min(1).max(160).optional(),
  decision: z.enum(['approve', 'reject']).optional(),
});

const createMemoryBodySchema = z.object({
  category: z.enum(MEMORY_CATEGORIES),
  statement: z.string().trim().min(1).max(500),
  source: z.enum(['user_explicit', 'observed_event', 'ai_inferred']).optional(),
  confidence: z.number().min(0).max(1).optional(),
  evidenceRefs: z.array(z.unknown()).max(20).optional(),
  decayAt: z.string().nullable().optional(),
});

const patchMemoryBodySchema = z.object({
  category: z.enum(MEMORY_CATEGORIES).optional(),
  statement: z.string().trim().min(1).max(500).optional(),
  status: z.enum(['active', 'rejected', 'archived']).optional(),
  confidence: z.number().min(0).max(1).optional(),
  decayAt: z.string().nullable().optional(),
  evidenceRefs: z.array(z.unknown()).max(20).optional(),
});

export function registerTutor(app: FastifyInstance, db: DbClient, env: NodeJS.ProcessEnv): void {
  const runtime = new TutorRuntime(db, env);

  // Global per-account exam lock across all AI, tutor, vocab lookup and retrieval routes.
  // Legacy route error shapes are preserved for existing clients/tests.
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'OPTIONS') return;
    const pathname = req.url.split('?')[0];
    const isTutorPath = pathname === '/api/tutor' || pathname.startsWith('/api/tutor/');
    const isVocabLookup = pathname === '/api/vocab/lookup';
    const isWorkspaceOrSkillPath =
      pathname === '/api/ai/workspaces' ||
      pathname.startsWith('/api/ai/workspaces/') ||
      pathname === '/api/ai/skills' ||
      pathname.startsWith('/api/ai/skills/');
    const isAiPath =
      pathname === '/api/ai' ||
      pathname.startsWith('/api/ai/') ||
      pathname === '/api/rag' ||
      pathname.startsWith('/api/rag/') ||
      pathname === '/api/search' ||
      pathname.startsWith('/api/search/');
    if (!isTutorPath && !isVocabLookup && !isAiPath) return;

    const userId = getRequestAuth(req)?.userId ?? currentUserId();
    if (!userId) return;
    if (!(await hasInProgressExam(db, userId))) return;
    if (isTutorPath) {
      return reply.code(403).send({
        error: 'EXAM_MODE_AI_BLOCKED',
        message: '仿真考场进行中，所有 AI 助教、提示与查词接口均已锁定。',
      });
    }
    if (isWorkspaceOrSkillPath) {
      return reply.code(423).send({
        error: 'EXAM_IN_PROGRESS_LOCKED',
        code: 'EXAM_IN_PROGRESS_LOCKED',
        message: '模考进行中，学习工作区与技能已锁定。',
      });
    }
    return reply.code(403).send({
      error: 'EXAM_IN_PROGRESS_LOCKED',
      code: 'EXAM_IN_PROGRESS_LOCKED',
      message: '模考进行中，全账号禁止使用 AI、查词与检索。',
    });
  });

  app.addHook('onClose', () => {
    runtime.shutdown();
  });

  // Sessions
  app.get('/api/ai/sessions', async (req) => {
    const userId = requireUserId(req);
    const rows = await db.query<SessionRow>(
      `SELECT s.session_id, s.user_id, s.title, s.context_scope, s.summary_text, s.summary_dirty,
              s.created_at, s.updated_at,
              (SELECT COUNT(*) FROM ai_messages m WHERE m.session_id = s.session_id) AS message_count
         FROM ai_sessions s
        WHERE s.user_id = $1
        ORDER BY s.updated_at DESC, s.session_id ASC
        LIMIT 100`,
      [userId],
    );
    const lockedSessionIds = await listLockedSessionIds(db, userId);
    return {
      sessions: rows.map((row) =>
        sessionView(
          row,
          lockedSessionIds.has(row.session_id) ? REDACTED_SESSION_TITLE : undefined,
        ),
      ),
    };
  });

  app.post('/api/ai/sessions', async (req, reply) => {
    const parsed = createSessionBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const userId = requireUserId(req);
    const sessionId = `ses_${crypto.randomUUID()}`;
    const title = parsed.data.title ?? '新对话';
    const contextScope = parsed.data.contextScope ?? {};
    const row = await db.queryOne<SessionRow>(
      `INSERT INTO ai_sessions
         (session_id, user_id, title, context_scope, summary_dirty, created_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, FALSE, NOW(), NOW())
       RETURNING *`,
      [sessionId, userId, title, JSON.stringify(contextScope)],
    );
    return reply.code(201).send({ session: sessionView(row!) });
  });

  app.get('/api/ai/sessions/:sessionId', async (req, reply) => {
    const userId = requireUserId(req);
    const { sessionId } = req.params as { sessionId: string };
    const { attemptId } = req.query as { attemptId?: string };
    const session = await db.queryOne<SessionRow>(
      `SELECT * FROM ai_sessions WHERE session_id = $1 AND user_id = $2`,
      [sessionId, userId],
    );
    if (!session) return reply.code(404).send({ error: 'SESSION_NOT_FOUND' });
    const messages = await listSessionMessages(db, userId, sessionId, {
      attemptId: attemptId || undefined,
    });
    const hasRedacted = messages.some((message) => message.redacted === true);
    return {
      session: sessionView(session, hasRedacted ? REDACTED_SESSION_TITLE : undefined),
      messages,
    };
  });

  app.patch('/api/ai/sessions/:sessionId', async (req, reply) => {
    const parsed = patchSessionBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const userId = requireUserId(req);
    const { sessionId } = req.params as { sessionId: string };
    const row = await db.queryOne<SessionRow>(
      `UPDATE ai_sessions SET title = $3, updated_at = NOW()
        WHERE session_id = $1 AND user_id = $2
        RETURNING *`,
      [sessionId, userId, parsed.data.title],
    );
    if (!row) return reply.code(404).send({ error: 'SESSION_NOT_FOUND' });
    return { session: sessionView(row) };
  });

  app.delete('/api/ai/sessions/:sessionId', async (req, reply) => {
    const userId = requireUserId(req);
    const { sessionId } = req.params as { sessionId: string };
    const session = await db.queryOne<{ session_id: string }>(
      `SELECT session_id FROM ai_sessions WHERE session_id = $1 AND user_id = $2`,
      [sessionId, userId],
    );
    if (!session) return reply.code(404).send({ error: 'SESSION_NOT_FOUND' });
    const activeRuns = await db.query<{ run_id: string }>(
      `SELECT run_id FROM ai_runs
        WHERE session_id = $1 AND user_id = $2
          AND status IN ('queued', 'streaming', 'waiting_approval', 'waiting_client_action')`,
      [sessionId, userId],
    );
    for (const run of activeRuns) {
      await runtime.cancelRun(userId, run.run_id);
    }
    await db.execute(`DELETE FROM ai_sessions WHERE session_id = $1 AND user_id = $2`, [
      sessionId,
      userId,
    ]);
    return { ok: true, sessionId };
  });

  // Runs
  app.post('/api/ai/runs', async (req, reply) => {
    const parsed = createRunBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const userId = requireUserId(req);
    const deviceId = getRequestAuth(req)?.deviceId ?? null;
    try {
      const result = await runtime.createRun(userId, deviceId, parsed.data);
      return reply.code(result.statusCode).send(result.body);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get('/api/ai/runs/:runId', async (req, reply) => {
    const userId = requireUserId(req);
    const { runId } = req.params as { runId: string };
    const run = await runtime.getOwnedRun(runId, userId);
    if (!run) return reply.code(404).send({ error: 'RUN_NOT_FOUND' });
    const runLocked = await runHasLockedContent(db, userId, run);
    let pendingConfirmation: Record<string, unknown> | null = null;
    if (!runLocked && run.status === 'waiting_approval') {
      const toolCall = await db.queryOne<{
        call_id: string;
        tool_name: string;
        args_jsonb: unknown;
      }>(
        `SELECT call_id, tool_name, args_jsonb FROM ai_tool_calls
          WHERE run_id = $1 AND status = 'pending'
          ORDER BY created_at DESC LIMIT 1`,
        [runId],
      );
      if (toolCall) {
        pendingConfirmation = {
          confirmId: toolCall.call_id,
          toolName: toolCall.tool_name,
          args: toolCall.args_jsonb,
        };
      }
    }
    const pendingClientAction =
      !runLocked && run.status === 'waiting_client_action'
        ? runtime.getPendingClientAction(runId)
        : null;
    return {
      run: {
        runId: run.run_id,
        sessionId: run.session_id,
        status: run.status,
        errorCode: run.error_code,
        cancelReason: run.cancel_reason,
        stepsUsed: Number(run.steps_used),
        maxSteps: run.max_steps === -1 ? null : run.max_steps,
        toolCallsUsed: Number(run.tool_calls_used),
        maxToolCalls: run.max_tool_calls === -1 ? null : run.max_tool_calls,
        maxOutputTokens: run.max_output_tokens === -1 ? null : run.max_output_tokens,
        promptTokens: Number(run.prompt_tokens),
        completionTokens: Number(run.completion_tokens),
        modelAlias: run.model_alias,
        routeEpoch: Number(run.route_epoch),
        lastEventSeq: Number(run.last_event_seq),
        detachDeadlineAt: toIso(run.detach_deadline_at),
        assistantMessageId: run.assistant_message_id,
        createdAt: toIso(run.created_at),
        updatedAt: toIso(run.updated_at),
        pendingConfirmation,
        pendingClientAction,
      },
    };
  });

  app.get('/api/ai/runs/:runId/stream', async (req, reply) => {
    const userId = requireUserId(req);
    const requestAuth = getRequestAuth(req);
    const { runId } = req.params as { runId: string };
    const run = await runtime.getOwnedRun(runId, userId);
    if (!run) return reply.code(404).send({ error: 'RUN_NOT_FOUND' });
    if (await runHasLockedContent(db, userId, run)) {
      return reply.code(403).send({
        error: 'RUN_ANSWER_LOCKED',
        code: 'RUN_ANSWER_LOCKED',
        message: '该历史回答涉及当前练习未核对题目，核对后可见。',
      });
    }

    const query = req.query as { afterSeq?: string };
    const lastEventHeader = req.headers['last-event-id'];
    const rawAfter =
      query.afterSeq ?? (Array.isArray(lastEventHeader) ? lastEventHeader[0] : lastEventHeader);
    const parsedSeq = Number(rawAfter);
    let lastSeq = Number.isFinite(parsedSeq) && parsedSeq > 0 ? Math.floor(parsedSeq) : 0;

    const stream = new PassThrough();
    let closed = false;
    let unsubscribe: () => void = () => undefined;
    let unsubscribeRevoke: () => void = () => undefined;
    let wakeResolver: (() => void) | null = null;
    const closeForRevoke = () => {
      closed = true;
      if (wakeResolver) {
        const resolve = wakeResolver;
        wakeResolver = null;
        resolve();
      }
      if (!stream.destroyed) stream.end();
    };
    stream.on('close', () => {
      closed = true;
      unsubscribe();
      unsubscribeRevoke();
    });

    reply.header('Content-Type', 'text/event-stream; charset=utf-8');
    reply.header('Cache-Control', 'no-cache, no-transform');
    reply.header('Connection', 'keep-alive');
    reply.header('X-Accel-Buffering', 'no');
    reply.send(stream);

    let pendingWake = false;
    unsubscribe = runtime.attachSubscriber(runId, () => {
      if (wakeResolver) {
        const resolve = wakeResolver;
        wakeResolver = null;
        resolve();
      } else {
        pendingWake = true;
      }
    });
    if (requestAuth?.sessionHash && !requestAuth.testBypass) {
      unsubscribeRevoke = subscribeSessionRevoke(requestAuth.sessionHash, closeForRevoke);
    }

    let lastPingAt = Date.now();
    let lastSessionCheckAt = 0;
    const IDLE_SESSION_RECHECK_MS = 5_000;
    void (async () => {
      try {
        while (!closed && !stream.destroyed) {
          const events = await listRunEvents(db, runId, lastSeq, 200);
          const nowMs = Date.now();
          // Always verify session validity immediately before delivering any new business events;
          // only throttle DB rechecks while the stream is idle.
          if (events.length > 0 || nowMs - lastSessionCheckAt >= IDLE_SESSION_RECHECK_MS) {
            if (!(await isSessionStillValid(db, requestAuth))) break;
            lastSessionCheckAt = nowMs;
          }
          let finished = false;
          for (const event of events) {
            if (closed || stream.destroyed) break;
            stream.write(
              `id: ${event.seq}\nevent: ${event.event_type}\ndata: ${JSON.stringify(event.payload_jsonb)}\n\n`,
            );
            lastSeq = Number(event.seq);
            if (event.event_type === 'run_finished') {
              finished = true;
              break;
            }
          }
          if (finished || closed || stream.destroyed) break;
          if (events.length === 0) {
            const current = await db.queryOne<{ status: string; last_event_seq: number }>(
              `SELECT status, last_event_seq FROM ai_runs WHERE run_id = $1`,
              [runId],
            );
            if (!current) break;
            if (!isActiveRunStatus(current.status) && Number(current.last_event_seq) <= lastSeq) {
              break;
            }
            if (Date.now() - lastPingAt > 15_000) {
              stream.write(': ping\n\n');
              lastPingAt = Date.now();
            }
            if (!pendingWake) {
              await new Promise<void>((resolve) => {
                let settled = false;
                const settle = () => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  wakeResolver = null;
                  resolve();
                };
                const timer = setTimeout(settle, 2_500);
                wakeResolver = settle;
              });
            }
            pendingWake = false;
          }
        }
      } catch {
        // Stream closed or DB shutting down; end quietly.
      } finally {
        unsubscribe();
        unsubscribeRevoke();
        if (!stream.destroyed) stream.end();
      }
    })();

    return reply;
  });

  app.post('/api/ai/runs/:runId/cancel', async (req, reply) => {
    const userId = requireUserId(req);
    const { runId } = req.params as { runId: string };
    const result = await runtime.cancelRun(userId, runId);
    return reply.code(result.statusCode).send(result.body);
  });

  app.post('/api/ai/runs/:runId/approve', async (req, reply) => {
    const parsed = approveBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const userId = requireUserId(req);
    const { runId } = req.params as { runId: string };
    const result = await runtime.approveRun(
      userId,
      runId,
      parsed.data.confirmId,
      parsed.data.decision ?? 'approve',
    );
    return reply.code(result.statusCode).send(result.body);
  });

  app.post('/api/ai/runs/:runId/reject', async (req, reply) => {
    const parsed = approveBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const userId = requireUserId(req);
    const { runId } = req.params as { runId: string };
    const result = await runtime.approveRun(userId, runId, parsed.data.confirmId, 'reject');
    return reply.code(result.statusCode).send(result.body);
  });

  app.post('/api/ai/runs/:runId/client-ack', async (req, reply) => {
    const parsed = clientAckBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const userId = requireUserId(req);
    const { runId } = req.params as { runId: string };
    const ack: ClientAckInput = parsed.data;
    const result = await runtime.resolveClientAck(userId, runId, ack);
    return reply.code(result.statusCode).send(result.body);
  });

  app.post('/api/ai/runs/:runId/detach', async (req, reply) => {
    const userId = requireUserId(req);
    const { runId } = req.params as { runId: string };
    const run = await runtime.getOwnedRun(runId, userId);
    if (!run) return reply.code(404).send({ error: 'RUN_NOT_FOUND' });
    runtime.notifyDetach(runId);
    return { ok: true, runId };
  });

  // Four-dimensional deterministic learning profile.
  app.get('/api/ai/profile', async (req, reply) => {
    const userId = requireUserId(req);
    try {
      return await computeFourDimensionProfile(db, userId);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Long-term memory management + six-step deletion cascade.
  app.get('/api/ai/memories', async (req, reply) => {
    const userId = requireUserId(req);
    const { status } = req.query as { status?: string };
    if (status && !['all', 'active', 'archived', 'rejected', 'superseded'].includes(status)) {
      return reply.code(400).send({ error: 'INVALID_MEMORY_STATUS' });
    }
    const memories = await listMemories(db, userId, { status });
    return { memories };
  });

  app.post('/api/ai/memories', async (req, reply) => {
    const parsed = createMemoryBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const userId = requireUserId(req);
    try {
      const result = await createMemory(db, userId, parsed.data);
      return reply.code(result.deduplicated ? 200 : 201).send(result);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.patch('/api/ai/memories/:memoryId', async (req, reply) => {
    const parsed = patchMemoryBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const userId = requireUserId(req);
    const { memoryId } = req.params as { memoryId: string };
    try {
      const memory = await updateMemory(db, userId, memoryId, parsed.data);
      if (!memory) return reply.code(404).send({ error: 'MEMORY_NOT_FOUND' });
      return { memory };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.delete('/api/ai/memories/:memoryId', async (req, reply) => {
    const userId = requireUserId(req);
    const { memoryId } = req.params as { memoryId: string };
    try {
      const result = await deleteMemoryCascade(db, userId, memoryId);
      if (!result) return reply.code(404).send({ error: 'MEMORY_NOT_FOUND' });
      return { ok: true, ...result };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/ai/memories/reset', async (req, reply) => {
    const userId = requireUserId(req);
    try {
      const result = await resetMemoriesCascade(db, userId);
      return { ok: true, ...result };
    } catch (error) {
      return sendError(reply, error);
    }
  });

}
