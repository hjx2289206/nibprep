import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { DbClient } from '../../db/database.js';
import { getRequestAuth } from '../../auth/index.js';
import { currentUserId } from '../../auth/identity.js';
import {
  EPISTEMIC_STATES,
  LEARNING_DOMAINS,
  LEARNING_EVENT_LIMITS,
} from '../../../shared/learning/events.js';
import { batchIngestEvents, LearningEventValidationError } from './events.js';
import { getLearningState, patchLearningState } from './state.js';
import { getPaperProgress } from './paperProgress.js';

const refsSchema = z.object({
  attemptId: z.string().max(LEARNING_EVENT_LIMITS.metaMaxLength).optional(),
  paperId: z.string().max(LEARNING_EVENT_LIMITS.metaMaxLength).optional(),
  materialId: z.string().max(LEARNING_EVENT_LIMITS.metaMaxLength).optional(),
  materialFingerprint: z.string().max(LEARNING_EVENT_LIMITS.metaMaxLength).optional(),
  itemId: z.string().max(LEARNING_EVENT_LIMITS.metaMaxLength).optional(),
  segmentId: z.string().max(LEARNING_EVENT_LIMITS.metaMaxLength).optional(),
  cueId: z.string().max(LEARNING_EVENT_LIMITS.metaMaxLength).optional(),
  workspaceId: z.string().max(LEARNING_EVENT_LIMITS.metaMaxLength).optional(),
  skillId: z.string().max(LEARNING_EVENT_LIMITS.metaMaxLength).optional(),
});

const assistanceContextSchema = z.object({
  hintLevelUsed: z.number().finite().min(0).max(LEARNING_EVENT_LIMITS.maxAssistanceHints).optional(),
  lookedUpBeforeAnswer: z.boolean().optional(),
  subtitleBeforeReveal: z.boolean().optional(),
  aiAssisted: z.boolean().optional(),
  examLocked: z.boolean().optional(),
});

const eventSchema = z.object({
  schemaVersion: z.literal('2.0').optional(),
  eventId: z.string().trim().min(1).max(LEARNING_EVENT_LIMITS.eventIdMaxLength),
  deviceId: z.string().max(LEARNING_EVENT_LIMITS.deviceIdMaxLength).optional(),
  clientSessionId: z.string().max(LEARNING_EVENT_LIMITS.metaMaxLength).optional(),
  correlationId: z.string().max(LEARNING_EVENT_LIMITS.metaMaxLength).optional(),
  domain: z.enum(LEARNING_DOMAINS),
  eventType: z.string().trim().min(1).max(LEARNING_EVENT_LIMITS.eventTypeMaxLength),
  epistemicState: z.enum(EPISTEMIC_STATES).optional(),
  occurredAtMs: z.number().finite().nonnegative().optional(),
  refs: refsSchema.optional(),
  assistanceContext: assistanceContextSchema.optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

const batchBodySchema = z.object({
  clientNowMs: z.number().finite().optional(),
  generation: z.number().int().nonnegative().optional(),
  ownerUserId: z.string().trim().min(1).max(LEARNING_EVENT_LIMITS.metaMaxLength).optional(),
  events: z.array(eventSchema).min(1).max(LEARNING_EVENT_LIMITS.maxBatchEvents),
});

const patchStateBodySchema = z.object({
  recordingPaused: z.boolean().optional(),
  clearHistory: z.boolean().optional(),
});

function resolveUserId(req: FastifyRequest): string {
  return getRequestAuth(req)?.userId ?? currentUserId();
}

export function registerLearningRoutes(app: FastifyInstance, db: DbClient): void {
  app.get('/api/learning/state', async (req, reply) => {
    try {
      const userId = resolveUserId(req);
      return await getLearningState(db, userId);
    } catch (error) {
      if (error instanceof LearningEventValidationError) {
        return reply.code(error.statusCode).send({ error: error.code, message: error.message });
      }
      throw error;
    }
  });

  app.get('/api/learning/paper-progress', async (req) => {
    const userId = resolveUserId(req);
    return await getPaperProgress(db, userId);
  });

  app.post('/api/learning/events/batch', async (req, reply) => {
    const parsed = batchBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    const userId = resolveUserId(req);
    const auth = getRequestAuth(req);
    try {
      return await batchIngestEvents(db, userId, parsed.data.events, {
        clientNowMs: parsed.data.clientNowMs,
        generation: parsed.data.generation,
        deviceId: auth?.deviceId ?? undefined,
        ownerUserId: parsed.data.ownerUserId,
      });
    } catch (error) {
      if (error instanceof LearningEventValidationError) {
        return reply.code(error.statusCode).send({ error: error.code, message: error.message });
      }
      throw error;
    }
  });

  app.delete('/api/learning/events', async (req, reply) => {
    const userId = resolveUserId(req);
    try {
      return await patchLearningState(db, userId, { clearHistory: true });
    } catch (error) {
      if (error instanceof LearningEventValidationError) {
        return reply.code(error.statusCode).send({ error: error.code, message: error.message });
      }
      throw error;
    }
  });

  app.patch('/api/learning/state', async (req, reply) => {
    const parsed = patchStateBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    const userId = resolveUserId(req);
    try {
      return await patchLearningState(db, userId, parsed.data);
    } catch (error) {
      if (error instanceof LearningEventValidationError) {
        return reply.code(error.statusCode).send({ error: error.code, message: error.message });
      }
      throw error;
    }
  });
}
