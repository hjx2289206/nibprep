import { registerAuth } from './auth/index.js';
import { registerTutor } from './services/tutor/index.js';
import {
  initializePracticeScopeStates,
  resolvePracticeScopeItems,
  type PracticeScopeInput,
} from './services/tutor/itemAccess.js';
import { resolveModelConfig } from './services/tutor/modelTransport.js';
import { registerLearningRoutes } from './services/learning/routes.js';
import { registerWorkspaceRoutes } from './services/tutor/workspaces.js';
import { registerSkillRoutes } from './services/tutor/skills.js';
import { registerCoaching } from './services/coaching.js';
import { currentUserId } from './auth/identity.js';
import { demoStore, closeDemoStore } from './db/database.js';
import { registerListeningReview } from "./services/listeningReview.js";
import { registerAudioClips } from './services/audioClips.js';
import { registerMobileReview } from './services/mobileReview.js';
import { decodeInkData, encodeInkData } from './services/inkData.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CheckQuestionRequestSchema,
  CreateImportRequestSchema,
  DraftPatchSchema,
  HintRequestSchema,
  PatchMaterialTranscriptSchema,
  TutorExplainRequestSchema,
  VocabSaveRequestSchema,
} from '../shared/schemas/index.js';
import { QUESTION_TYPE_REGISTRY } from '../shared/questionTypes.js';
import {
  ALL_LISTENING_FIXTURES,
  ALL_READING_FIXTURES,
  FIXTURE_LISTENING_MEETING,
} from '../shared/demo/regressionFixtures.js';
import {
  FIXTURE_CET_ESSAY,
  FIXTURE_EXAM_CET4_DEMO,
  FIXTURE_PARAGRAPH_ORDER,
  FIXTURE_WORD_BANK,
  FIXTURE_WRITING_BRIDGE,
} from '../shared/demo/day3Fixtures.js';
import {
  openDatabase,
  openRuntimeDatabase,
  assertRuntimeDatabaseRole,
  assertSchemaReady,
  verifyAllSchemaTablesPresent,
} from './db/database.js';
import { importManifestIntoDb } from './scripts/import-manifest.js';
import { prepareCet4202512Set1 } from './scripts/prepare-cet4-2025-12-1.js';
import {
  advanceReadingHint,
  buildReadingHintView,
  checkReadingPassage,
  checkReadingQuestion,
  getFixtureQuestion,
  getReadingFixtureByPaperId,
  isFourLevelReading,
  resolveReadingHintLevel,
} from './services/hintEngine.js';
import { listVocabEntries, lookupWord, mergeDemoVocabEntries, saveWordWithContext } from './services/vocabService.js';
import {
  getWordStudyStatus,
  registerVocabStudyRoutes,
  syncPaperWordToStudyQueue,
} from './services/vocabStudy.js';
import { loadReadingGuidanceBatch } from './services/readingGuidance.js';
import {
  getSourceImportById,
  getWorkbenchPaperDetail,
  getWorkbenchSummary,
  inspectPaper,
  patchItemReview,
  patchMaterialTranscript,
  patchPaperFullAudio,
  publishPaperVersion,
  registerSourceImport,
  splitMaterialIntoSegments,
  validatePaperForPublish,
} from './services/workbenchService.js';
import { getLlmConfigStatus } from './services/ai/llmAdapter.js';
import { explainListeningOrFollowUp, explainOrFollowUp } from './services/ai/explainer.js';
import { listSkillSnapshots, recordLearningEvent } from './services/ai/skillUpdater.js';
import { generateStudyPlan, getCurrentStudyPlan, startStudyPlan } from './services/ai/studyPlanner.js';
import { evaluateSubjectiveDraft } from './services/ai/subjectiveGrader.js';
import { applySeedProfile } from './services/ai/seedProfiles.js';
import {
  advanceListeningHint,
  buildListeningQuestionHintView,
  checkListeningSegment,
  enableSegmentSubtitles,
  getListeningQuestion,
  getListeningSegmentByPaperId,
  recordSegmentProgress,
  recordSnippetReplay,
  validateListeningSegment,
} from './services/listeningEngine.js';
import {
  assertAttemptOwnsItem,
  assertAttemptOwnsSegment,
  assertItemEditableForDraft,
} from './services/attemptGuard.js';
import { advanceSlotHint, checkSlotAttempt } from './services/slotEngine.js';
import {
  abortExamAttempt,
  createExamAttempt,
  getExamAttemptState,
  patchExamCard,
  recordExamAnomaly,
  submitExamAttempt,
  EXAM_CARD_BODY_LIMIT_BYTES,
} from './services/examService.js';
import {
  getOfficialPaperCatalog,
  listOfficialPapers,
  listOfficialSubjectiveItems,
  listOfficialWritingItems,
  loadOfficialListeningSegment,
  loadOfficialReadingMaterial,
  loadOfficialWordBank,
  loadOfficialWordBankPublic,
} from './services/officialPaperLoader.js';
import type { DbClient } from './db/database.js';
import { computeThreeMetricProgressReport } from './scripts/tracker-stats.js';
import {
  evaluateClozeContextContrast,
  evaluateHeadingsMainIdea,
  evaluateReadingScopeAndAttribution,
} from './services/ai/nonListeningPedagogy.js';

export interface BuildAppOptions {
  db?: DbClient;
  env?: NodeJS.ProcessEnv;
  autoImportManifest?: boolean;
}

async function connectApplication(env: NodeJS.ProcessEnv) {
  const url = env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  if (env.NODE_ENV !== 'production' && env.DATABASE_AUTO_MIGRATE !== '0') {
    return openDatabase(url);
  }
  const db = await openRuntimeDatabase(url, { seedDefaultUser: false });
  try {
    await assertRuntimeDatabaseRole(db);
    await assertSchemaReady(db);
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  // Legacy provider credentials must never implicitly enable paid requests.
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), LLM_API_KEY: '' };
  const db = options.db ?? await connectApplication(env);

  // Auto-import untouched 2025 manifest if papers table is empty
  if (options.autoImportManifest ?? (db.isTest || env.NODE_ENV !== 'production')) {
    const countRow = await db.queryOne(`SELECT COUNT(*) as c FROM papers WHERE is_fixture = 0`) as { c: number };
    const manifestPath = path.resolve(
      process.cwd(),
      'data/manifest/InkPrep-2025-transcription-manifest.json',
    );
    if (countRow.c === 0 && fs.existsSync(manifestPath)) {
      await importManifestIntoDb(db, fs.readFileSync(manifestPath, 'utf8'));
      await prepareCet4202512Set1(db);
    }
  }

  const trustProxyRaw = env.INKPREP_TRUST_PROXY?.trim();
  // Never blindly enable `trustProxy: true` (which trusts spoofed X-Forwarded-For hops);
  // default '1'/'true' shorthand to 'loopback' (local Nginx only) or explicit CIDR/IP list.
  const trustProxy: boolean | string | string[] =
    trustProxyRaw === '1' || trustProxyRaw === 'true'
      ? 'loopback'
      : trustProxyRaw && trustProxyRaw !== '0' && trustProxyRaw !== 'false'
        ? trustProxyRaw.includes(',')
          ? trustProxyRaw.split(',').map((s) => s.trim()).filter(Boolean)
          : trustProxyRaw
        : false;
  const logLevel = env.INKPREP_LOG_LEVEL?.trim();
  const app = Fastify({
    logger: logLevel ? { level: logLevel } : false,
    trustProxy,
  });
  registerAuth(app, db, env);
  registerTutor(app, db, env);
  registerLearningRoutes(app, db);
  registerWorkspaceRoutes(app, db);
  registerSkillRoutes(app, db);
  registerCoaching(app, db);
  registerListeningReview(app, db);
  registerAudioClips(app, db, env);
  registerMobileReview(app, db);
  registerVocabStudyRoutes(app, db);

  app.addHook('onClose', async () => {
    await closeDemoStore(db);
    await db.close();
  });

  // Health & system diagnostics
  const tutor = resolveModelConfig(env);
  app.get('/api/health', async () => {
    const schemaCheck = await verifyAllSchemaTablesPresent(db);
    return {
      ok: schemaCheck.missing.length === 0,
      schema: schemaCheck,
      llm: getLlmConfigStatus(env),
      tutor: {
        configured: tutor.enabled,
        external: tutor.enabled && !tutor.local,
        model: tutor.enabled && !tutor.local ? tutor.model : null,
      },
      questionTypeCount: Object.keys(QUESTION_TYPE_REGISTRY).length,
    };
  });

  // Question types & independent pedagogy registry
  app.get('/api/question-types', async () => {
    return { types: Object.values(QUESTION_TYPE_REGISTRY) };
  });

  // Built-in regression fixtures (explicitly isolated from official 2025 bank)
  app.get('/api/fixtures/reading', async () => {
    return {
      notice: '开发自编回归测试包（isFixture=true），严格独立于 2025 正式题库。',
      fixtures: ALL_READING_FIXTURES.map((f) => ({
        fixtureId: f.fixtureId,
        paperId: f.paperId,
        paperVersion: f.paperVersion,
        exam: f.exam,
        title: f.title,
        materialId: f.materialId,
        type: f.type,
        isFixture: true,
        questionCount: f.questions.length,
      })),
    };
  });

  app.get('/api/fixtures/listening', async () => {
    return {
      notice: '开发自编听力回归测试包（isFixture=true），严格独立于 2025 正式题库。',
      segments: ALL_LISTENING_FIXTURES.map((s) => ({
        segmentId: s.segmentId,
        paperId: s.paperId,
        paperVersion: s.paperVersion,
        exam: s.exam,
        title: s.title,
        type: s.type,
        audioUrl: s.audioUrl,
        durationMs: s.rangeMs[1] - s.rangeMs[0],
        questionCount: s.questions.length,
        validation: validateListeningSegment(s),
      })),
    };
  });

  app.get('/api/fixtures/listening/meeting', async () => {
    return { isFixture: true, segment: FIXTURE_LISTENING_MEETING };
  });

  app.get('/api/fixtures/day3', async () => {
    return {
      notice: 'Day 3 自编回归与流程演示包（isFixture=true），不混入 2025 正式题库。',
      wordBank: FIXTURE_WORD_BANK,
      paragraphOrder: FIXTURE_PARAGRAPH_ORDER,
      writingBridge: FIXTURE_WRITING_BRIDGE,
      cetEssay: FIXTURE_CET_ESSAY,
      examFlowDemo: FIXTURE_EXAM_CET4_DEMO,
    };
  });

  app.get('/api/official/writing-items', async () => ({
    items: await listOfficialWritingItems(db),
  }));

  app.get('/api/official/subjective-items', async () => ({
    items: await listOfficialSubjectiveItems(db),
  }));

  app.get('/api/official/papers',async()=>({papers:await listOfficialPapers(db)}));
  app.get('/api/official/papers/:paperId/catalog', async (req, reply) => {
    const { paperId } = req.params as { paperId: string };
    const catalog = await getOfficialPaperCatalog(db, paperId);
    if (!catalog) return reply.code(404).send({ error: 'PAPER_NOT_FOUND', paperId });
    return catalog;
  });

  app.get('/api/official/word-bank/:paperId', async (req, reply) => {
    const { paperId } = req.params as { paperId: string };
    const wb = await loadOfficialWordBankPublic(db, paperId);
    if (!wb) return reply.code(404).send({ error: 'WORD_BANK_NOT_FOUND', paperId });
    if (!wb.publishable) return reply.code(403).send({ error: 'MATERIAL_NOT_PUBLISHABLE', paperId });
    return wb;
  });


  // Day 5 #2-4 & Day 6 #5: Live business endpoint wiring N02 (cloze), N03 (reading scope/attribution), N05 (headings)
  // Official attempt_slot mode strictly binds to real attemptId, itemId, user selection, and DB hint_level gating (zero answer leak!)
  app.post('/api/tutor/non-listening-diagnosis', async (req, reply) => {
    const schema = z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('attempt_slot'),
        attemptId: z.string().min(1),
        itemId: z.string().min(1),
        selectedWord: z.string().optional(),
      }),
      z.object({
        kind: z.literal('cloze'),
        blankId: z.string().min(1),
        prevSentence: z.string().min(1),
        targetSentence: z.string().min(1),
        nextSentence: z.string().min(1),
        discourseMarker: z.string().min(1),
        selectedWord: z.string().min(1),
        correctWord: z.string().min(1),
      }),
      z.object({
        kind: z.literal('reading_scope'),
        questionType: z.enum(['cet_reading', 'netem_reading']),
        itemId: z.string().min(1),
        userCircledEvidenceIds: z.array(z.string()),
        trueEvidenceIds: z.array(z.string()),
        selectedOption: z.string().min(1),
        correctOption: z.string().min(1),
        citedSpeaker: z.string().optional(),
        authorStance: z.string().optional(),
      }),
      z.object({
        kind: z.literal('headings'),
        paragraphId: z.string().min(1),
        selectedHeading: z.string().min(1),
        correctHeading: z.string().min(1),
        exampleSnippet: z.string().min(1),
        mainThemeSummary: z.string().min(1),
      }),
    ]);
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const d = parsed.data;
    if (d.kind === 'attempt_slot') {
      const attempt = await db.queryOne(`SELECT * FROM attempts WHERE attempt_id = $1 AND user_id = $2`, [d.attemptId, currentUserId()]) as
        | Record<string, unknown>
        | undefined;
      if (!attempt) return reply.code(404).send({ error: 'ATTEMPT_NOT_FOUND' });
      if (attempt.mode === 'exam') {
        return reply.code(403).send({ error: 'EXAM_MODE_DIAGNOSIS_BLOCKED', message: '仿真考场禁止使用教学诊断。' });
      }
      const owned = await assertAttemptOwnsItem(db, d.attemptId, d.itemId);
      if (!owned.ok) return reply.code(owned.statusCode).send(owned.body);
      const wb = await loadOfficialWordBank(db, String(attempt.paper_id));
      if (!wb?.publishable) return reply.code(403).send({ error: 'MATERIAL_NOT_PUBLISHABLE' });
      const blank = wb.blanks.find((b) => b.id === d.itemId);
      if (!blank) return reply.code(400).send({ error: 'ITEM_NOT_IN_ATTEMPT', itemId: d.itemId });

      const st = await db.queryOne(`SELECT hint_level, checked_at FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [d.attemptId, d.itemId]) as { hint_level: number; checked_at: string | null } | undefined;
      const hintLevel = Number(st?.hint_level ?? 0);
      const isUnlocked = attempt.status === 'submitted' || Boolean(st?.checked_at) || hintLevel >= 3;
      const selected = (d.selectedWord ?? '').trim() || '未填';

      if (!isUnlocked) {
        return {
          kind: 'attempt_slot',
          attemptId: d.attemptId,
          itemId: d.itemId,
          hintLevel,
          answerUnlocked: false,
          aiStatus: 'fallback_unverified',
          otherBlanksRevealed: false,
          diagnosisZh: `当前空位处于提示层 ${hintLevel}/3（尚未核对或解锁第 3 层），不透露答案词。你当前选择「${selected}」：请先核对空位前后动词/介词/冠词结构，确认所需词性后再结合上下句语义逻辑验证。`,
        };
      }
      const isCorrect = selected.toLowerCase().includes(blank.targetWord.toLowerCase());
      return {
        kind: 'attempt_slot',
        attemptId: d.attemptId,
        itemId: d.itemId,
        hintLevel,
        answerUnlocked: true,
        aiStatus: 'fallback_unverified',
        otherBlanksRevealed: false,
        diagnosisZh: isCorrect
          ? `你为本空选择的「${selected}」正确（目标词：${blank.targetWord}）。${blank.chainConflictHint ?? ''}`
          : `你为本空选择了「${selected}」，而本空应为「${blank.targetWord}」。${blank.chainConflictHint ?? ''}（其余未解锁空位保持关闭）`,
      };
    }
    if (d.kind === 'cloze') return evaluateClozeContextContrast(d);
    if (d.kind === 'reading_scope') return evaluateReadingScopeAndAttribution(d);
    return evaluateHeadingsMainIdea(d);
  });

  // HTTP Range-capable audio streaming for iPad Safari <audio> & Web Audio API fetch
  app.get('/api/fixtures/audio/:filename', async (req, reply) => {
    const { filename } = req.params as { filename: string };
    if (!/^[a-zA-Z0-9._-]+\.wav$/.test(filename)) {
      return reply.code(400).send({ error: 'INVALID_AUDIO_FILENAME' });
    }
    const audioPath = path.resolve(process.cwd(), 'shared/demo/audio', filename);
    if (!fs.existsSync(audioPath)) {
      return reply.code(404).send({ error: 'AUDIO_NOT_FOUND' });
    }
    const stat = fs.statSync(audioPath);
    const fileSize = stat.size;
    const range = req.headers.range;

    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!m) return reply.code(416).send();
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), fileSize - 1) : fileSize - 1;
      if (start >= fileSize || end < start) {
        return reply.code(416).header('Content-Range', `bytes */${fileSize}`).send();
      }
      const chunk = fs.createReadStream(audioPath, { start, end });
      return reply
        .code(206)
        .header('Content-Range', `bytes ${start}-${end}/${fileSize}`)
        .header('Accept-Ranges', 'bytes')
        .header('Content-Length', end - start + 1)
        .header('Content-Type', 'audio/wav')
        .send(chunk);
    }

    return reply
      .code(200)
      .header('Accept-Ranges', 'bytes')
      .header('Content-Length', fileSize)
      .header('Content-Type', 'audio/wav')
      .send(fs.createReadStream(audioPath));
  });

  // User preferences
  app.get('/api/preferences', async () => {
    const row = await db.queryOne(`SELECT * FROM user_preferences WHERE user_id = $1`, [currentUserId()]);
    return { preferences: row };
  });

  app.patch('/api/preferences', async (req, reply) => {
    const schema = z.object({
      explanation_depth: z.enum(['concise', 'step', 'deep']).optional(),
      stylus_mode: z.enum(['pen_only', 'touch_and_mouse', 'read_only']).optional(),
      paper_theme: z.enum(['ivory', 'white', 'dark']).optional(),
      enable_ai_personalization: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });

    const d = parsed.data;
    const now = new Date().toISOString();
    await db.execute(`UPDATE user_preferences
       SET explanation_depth = COALESCE($1, explanation_depth),
           stylus_mode = COALESCE($2, stylus_mode),
           paper_theme = COALESCE($3, paper_theme),
           enable_ai_personalization = COALESCE($4, enable_ai_personalization),
           preference_version = preference_version + 1,
           updated_at = $5
       WHERE user_id = $6`, [d.explanation_depth ?? null, d.stylus_mode ?? null, d.paper_theme ?? null, d.enable_ai_personalization === undefined ? null : d.enable_ai_personalization ? 1 : 0, now, currentUserId()]);
    const updated = await db.queryOne(`SELECT * FROM user_preferences WHERE user_id = $1`, [currentUserId()]);
    return { preferences: updated };
  });

  // Attempts
  app.post('/api/attempts', async (req, reply) => {
    const practiceScopeSchema = z.object({
      materialId: z.string().min(1).optional(),
      materialIds: z.array(z.string().min(1)).max(60).optional(),
      segmentId: z.string().min(1).optional(),
      segmentIds: z.array(z.string().min(1)).max(60).optional(),
      itemId: z.string().min(1).optional(),
      itemIds: z.array(z.string().min(1)).max(200).optional(),
    });
    const schema = z.object({
      paperId: z.string().min(1),
      mode: z.enum(['practice', 'exam']).default('practice'),
      exam: z.enum(['CET4', 'CET6', 'NETEM1', 'NETEM2']).default('CET4'),
      scope: practiceScopeSchema.optional(),
      materialId: z.string().min(1).optional(),
      materialIds: z.array(z.string().min(1)).max(60).optional(),
      segmentId: z.string().min(1).optional(),
      segmentIds: z.array(z.string().min(1)).max(60).optional(),
      itemId: z.string().min(1).optional(),
      itemIds: z.array(z.string().min(1)).max(200).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });

    const { paperId, mode, scope } = parsed.data;
    const paper = await db.queryOne('SELECT exam, current_paper_version FROM papers WHERE paper_id=$1', [paperId]);
    const exam = String(paper?.exam ?? parsed.data.exam);
    if (mode === 'exam' && !paperId.startsWith('FIXTURE-')) {
      return reply.code(403).send({ error: 'USE_EXAM_ENDPOINT' });
    }
    if (!paperId.startsWith('FIXTURE-') && !(await inspectPaper(db, paperId))?.practiceReadyItems)
      return reply.code(403).send({ error: 'PAPER_NOT_PUBLISHABLE' });
    const fixture = getReadingFixtureByPaperId(paperId);
    const listeningFixture = getListeningSegmentByPaperId(paperId);
    const paperVersion = fixture?.paperVersion ?? listeningFixture?.paperVersion
      ?? paper?.current_paper_version ?? `${paperId}@draft`;
    const attemptId = `att-${crypto.randomUUID().slice(0, 12)}`;
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();

    const mergedScope: PracticeScopeInput | undefined = scope || parsed.data.materialId || parsed.data.segmentId || parsed.data.itemId
      || (parsed.data.materialIds?.length) || (parsed.data.segmentIds?.length) || (parsed.data.itemIds?.length)
      ? {
          ...(scope ?? {}),
          ...(parsed.data.materialId ? { materialId: parsed.data.materialId } : {}),
          ...(parsed.data.materialIds ? { materialIds: parsed.data.materialIds } : {}),
          ...(parsed.data.segmentId ? { segmentId: parsed.data.segmentId } : {}),
          ...(parsed.data.segmentIds ? { segmentIds: parsed.data.segmentIds } : {}),
          ...(parsed.data.itemId ? { itemId: parsed.data.itemId } : {}),
          ...(parsed.data.itemIds ? { itemIds: parsed.data.itemIds } : {}),
        }
      : undefined;

    let scopeItemIds: string[] = [];
    if (mode === 'practice' && mergedScope && !paperId.startsWith('FIXTURE-')) {
      const resolved = await resolvePracticeScopeItems(db, paperId, mergedScope);
      if (!resolved.ok) {
        return reply.code(400).send({
          error: resolved.error,
          message: resolved.message,
          ...(resolved.missingIds ? { missingIds: resolved.missingIds } : {}),
        });
      }
      scopeItemIds = resolved.itemIds;
    }

    await db.withTransaction(async (tx) => {
      await tx.execute(`INSERT INTO attempts
          (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'in_progress', $7, $8)`, [attemptId, currentUserId(), paperId, paperVersion, exam, mode, nowMs, now]);
      if (scopeItemIds.length > 0) {
        await initializePracticeScopeStates(tx, attemptId, scopeItemIds, now);
      }
    });

    return reply.code(201).send({
      attemptId,
      paperId,
      paperVersion,
      exam,
      mode,
      startedAtMs: nowMs,
    });
  });

  app.get('/api/attempts/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = (req.query ?? {}) as { segmentId?: string; itemId?: string; materialId?: string };
    const attempt = await db.queryOne(`SELECT * FROM attempts WHERE attempt_id = $1 AND user_id = $2`, [id, currentUserId()]) as
      | Record<string, unknown>
      | undefined;
    if (!attempt) return reply.code(404).send({ error: 'ATTEMPT_NOT_FOUND' });

    const fixture =
      getReadingFixtureByPaperId(String(attempt.paper_id)) ??
      await loadOfficialReadingMaterial(db, String(attempt.paper_id), q.itemId, q.materialId);
    if (attempt.mode === 'exam' && !String(attempt.paper_id).startsWith('FIXTURE-')) return reply.code(403).send({ error: 'USE_EXAM_STATE' });
    if (q.itemId) {
      const owned = await assertAttemptOwnsItem(db, id, q.itemId);
      if (!owned.ok) return reply.code(owned.statusCode).send(owned.body);
    }
    if (q.materialId && !fixture) return reply.code(403).send({ error: 'MATERIAL_NOT_PUBLISHABLE' });
    const requested = q.segmentId ? await assertAttemptOwnsSegment(db, id, q.segmentId, { disallowExamMode: true }) : null;
    if (requested && !requested.ok) return reply.code(requested.statusCode).send(requested.body);
    const listeningSegment = requested?.value.segment ?? getListeningSegmentByPaperId(String(attempt.paper_id));
    const itemStates = await db.query(`SELECT * FROM attempt_item_states WHERE attempt_id = $1`, [id]) as Array<Record<string, unknown>>;
    const stateMap = new Map(itemStates.map((s) => [String(s.item_id), s]));

    const strokes = await db.query(`SELECT * FROM ink_strokes WHERE attempt_id = $1 AND deleted = 0 ORDER BY created_at ASC`, [id]) as Array<Record<string, unknown>>;

    // Listening segment response (cues withheld until subtitles unlocked!)
    if (listeningSegment) {
      const segAttempt = await db.queryOne(`SELECT * FROM segment_attempts WHERE attempt_id = $1 AND segment_id = $2`, [id, listeningSegment.segmentId]) as Record<string, unknown> | undefined;
      const subtitlesEnabled = attempt.mode === 'exam' ? false : Number(segAttempt?.subtitles_enabled ?? 0) === 1;
      const segmentChecked = Boolean(segAttempt?.checked_at);

      const revisionRows = await db.query(`SELECT * FROM answer_revisions WHERE attempt_id = $1 ORDER BY revision_no ASC`, [id]) as Array<Record<string, unknown>>;
      const revisionsByItem = new Map<string, Array<Record<string, unknown>>>();
      for (const r of revisionRows) {
        const k = String(r.item_id);
        const list = revisionsByItem.get(k) ?? [];
        list.push({
          revisionId: r.revision_id,
          revisionNo: r.revision_no,
          phase: r.phase,
          answerValue: r.answer_value,
          textContent: r.text_content,
          createdAt: r.created_at,
        });
        revisionsByItem.set(k, list);
      }

      return {
        attempt: {
          attemptId: attempt.attempt_id,
          paperId: attempt.paper_id,
          paperVersion: attempt.paper_version,
          exam: attempt.exam,
          mode: attempt.mode,
          status: attempt.status,
          startedAtMs: attempt.started_at_ms,
        },
        segment: {
          segmentId: listeningSegment.segmentId,
          title: listeningSegment.title,
          type: listeningSegment.type,
          audioUrl: listeningSegment.audioUrl,
          rangeMs: listeningSegment.rangeMs,
          isFixture: listeningSegment.isFixture,
          timelineVerified: listeningSegment.timelineVerified,
          subtitlesEnabled,
          segmentChecked,
          frozenCheckResult: segAttempt?.frozen_check_result_json
            ? JSON.parse(String(segAttempt.frozen_check_result_json))
            : null,
          playPositionMs: Number(segAttempt?.play_position_ms ?? 0),
          playRound: Number(segAttempt?.play_round ?? 1),
          // Strictly withhold subtitle cues until subtitles are enabled (L02 & E01)
          cues: subtitlesEnabled ? listeningSegment.cues : [],
          validation: validateListeningSegment(listeningSegment),
        },
        questions: listeningSegment.questions.map((q) => {
          const st = stateMap.get(q.itemId);
          const hintLevel = attempt.mode === 'exam' ? 0 : Math.max(Number(st?.hint_level ?? 0), subtitlesEnabled ? 1 : 0);
          const isChecked = attempt.mode === 'exam' ? false : Boolean(st?.checked_at) || segmentChecked;
          return {
            itemId: q.itemId,
            printedNo: q.printedNo,
            skillId: q.skillId,
            type: q.type,
            options: q.options.map((o) => ({ key: o.key, text: o.text })),
            draftAnswer: st?.draft_answer ?? null,
            firstIndependentAnswer: st?.first_independent_answer ?? null,
            firstAidType: st?.first_aid_type ?? 'none',
            seenRelatedEvidence: Number(st?.seen_related_evidence ?? 0) === 1,
            hintLevel,
            isChecked,
            isCorrect: isChecked && st?.is_correct !== null ? Number(st?.is_correct) === 1 : null,
            revisions: revisionsByItem.get(q.itemId) ?? [],
            hint:
              attempt.mode === 'exam'
                ? null
                : buildListeningQuestionHintView(listeningSegment, q, subtitlesEnabled, hintLevel, isChecked),
          };
        }),
        strokes: [],
      };
    }

    // Trim reading questions strictly by mode and per-question hint level / check state
    const corrections = new Map<string, string>();
    if (fixture && attempt.mode !== 'exam') {
      const rows = await db.query(`SELECT item_id, answer_value FROM answer_revisions
         WHERE attempt_id = $1 AND phase = 'post_reveal' AND revision_no > 1
           AND answer_value IS NOT NULL ORDER BY revision_no`, [id]);
      for (const row of rows) corrections.set(String(row.item_id), String(row.answer_value));
    }
    const guidanceMap =
      fixture && attempt.mode !== 'exam'
        ? await loadReadingGuidanceBatch(db, fixture.questions, fixture.paperId, fixture.paperVersion, currentUserId())
        : null;
    const questions = fixture
      ? fixture.questions.map((q) => {
          const st = stateMap.get(q.itemId);
          const hintLevel =
            attempt.mode === 'exam' ? 0 : resolveReadingHintLevel(fixture, q, st);
          const isChecked = attempt.mode === 'exam' ? false : Boolean(st?.checked_at);
          const firstAidType =
            attempt.mode !== 'exam' &&
            isFourLevelReading(fixture, q) &&
            hintLevel >= 4 &&
            Boolean(st?.revealed_at)
              ? 'revealed'
              : st?.first_aid_type ?? 'none';
          return {
            itemId: q.itemId,
            printedNo: q.printedNo,
            skillId: q.skillId,
            type: q.type,
            stem: q.stem,
            options: q.options.map((o) => ({ key: o.key, text: o.text })),
            allowTranslation: q.allowTranslation,
            draftAnswer: st?.draft_answer ?? null,
            correctionAnswer: isChecked ? corrections.get(q.itemId) ?? null : null,
            firstAidType,
            hintLevel,
            isChecked,
            isCorrect: isChecked && st?.is_correct !== null ? Number(st?.is_correct) === 1 : null,
            userEvidenceSentenceIds: st ? JSON.parse(String(st.user_evidence_json || '[]')) : [],
            hint:
              attempt.mode === 'exam'
                ? null
                : buildReadingHintView(fixture, q, hintLevel, isChecked, guidanceMap?.get(q.itemId) ?? null),
          };
        })
      : [];

    // Persisted subjective drafts, freeze status & evaluations for reload recovery (Day 3.5 #2)
    const subjRows = await db.query(`SELECT * FROM subjective_evaluations WHERE attempt_id = $1 ORDER BY created_at ASC`, [id]) as Array<Record<string, unknown>>;
    const subjective: Record<
      string,
      {
        draftText: string | null;
        firstDraftFrozen: boolean;
        firstDraftText: string | null;
        firstEval: Record<string, unknown> | null;
        secondDraftText: string | null;
        secondEval: Record<string, unknown> | null;
      }
    > = {};

    for (const [itemId, st] of stateMap.entries()) {
      subjective[itemId] = {
        draftText: (st.draft_text as string | null) ?? null,
        firstDraftFrozen: Boolean(st.checked_at),
        firstDraftText: st.checked_at ? ((st.draft_text as string | null) ?? null) : null,
        firstEval: null,
        secondDraftText: null,
        secondEval: null,
      };
    }
    for (const r of subjRows) {
      const itemId = String(r.item_id);
      if (!subjective[itemId]) {
        const st = stateMap.get(itemId);
        subjective[itemId] = {
          draftText: (st?.draft_text as string | null) ?? null,
          firstDraftFrozen: Boolean(st?.checked_at),
          firstDraftText: st?.checked_at ? ((st?.draft_text as string | null) ?? null) : null,
          firstEval: null,
          secondDraftText: null,
          secondEval: null,
        };
      }
      const parsedEval = {
        evalId: String(r.eval_id),
        requestId: String(r.request_id),
        itemId,
        draftStage: (r.draft_stage as 'first' | 'second') ?? 'first',
        confirmedText: String(r.confirmed_text),
        aiStatus: r.ai_status,
        fallbackReason: r.fallback_reason ?? undefined,
        requirementsAlignment: JSON.parse(String(r.requirements_alignment_json)),
        topIssues: JSON.parse(String(r.minimal_edits_json)),
        secondDraftGoal: String(r.score_basis ?? ''),
      };
      if (parsedEval.draftStage === 'first') {
        subjective[itemId].firstDraftFrozen = true;
        subjective[itemId].firstDraftText = parsedEval.confirmedText;
        subjective[itemId].firstEval = parsedEval;
      } else {
        subjective[itemId].secondDraftText = parsedEval.confirmedText;
        subjective[itemId].secondEval = parsedEval;
      }
    }

    return {
      attempt: {
        attemptId: attempt.attempt_id,
        paperId: attempt.paper_id,
        paperVersion: attempt.paper_version,
        exam: attempt.exam,
        mode: attempt.mode,
        status: attempt.status,
        startedAtMs: attempt.started_at_ms,
      },
      material: fixture
        ? {
            fixtureId: fixture.fixtureId,
            title: fixture.title,
            materialId: fixture.materialId,
            type: fixture.type,
            isFixture: String(attempt.paper_id).startsWith('FIXTURE-'),
            allowParagraphReuse: fixture.allowParagraphReuse,
            paragraphs: fixture.paragraphs,
          }
        : null,
      questions,
      subjective,
      strokes: strokes.map((s) => ({
        strokeId: s.stroke_id,
        anchorType: s.anchor_type,
        anchorId: s.anchor_id,
        tool: s.tool,
        color: s.color,
        ...decodeInkData(String(s.points_json)),
      })),
    };
  });

  app.patch('/api/attempts/:id/draft', async (req, reply) => db.withTransaction(async (db) => {
    const { id } = req.params as { id: string };
    const parsed = DraftPatchSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });

    const attempt = await db.queryOne(`SELECT * FROM attempts WHERE attempt_id = $1 AND user_id = $2 FOR UPDATE`, [id, currentUserId()]) as
      | Record<string, unknown>
      | undefined;
    if (!attempt) return reply.code(404).send({ error: 'ATTEMPT_NOT_FOUND' });
    if (attempt.mode === 'exam') return reply.code(403).send({ error: 'USE_EXAM_CARD' });
    if (attempt.status === 'submitted') {
      return reply.code(409).send({ error: 'ATTEMPT_ALREADY_SUBMITTED' });
    }

    const now = new Date().toISOString();
    const d = parsed.data;
    // Validate every target before changing either text or ink.
    const writingItems = new Set(d.strokes?.filter(s => s.anchorType === 'writing_page')
      .map(s => s.anchorId.split(':page-')[0]));
    for (const itemId of writingItems) {
      if (itemId === d.itemId) continue;
      const owned = await assertAttemptOwnsItem(db, id, itemId);
      if (!owned.ok) return reply.code(owned.statusCode).send(owned.body);
      const editable = await assertItemEditableForDraft(db, owned.value.attempt, itemId);
      if (!editable.ok) return reply.code(editable.statusCode).send(editable.body);
    }

    if (d.itemId) {
      // Day 2.5 #3: Verify item belongs to attempt
      const owned = await assertAttemptOwnsItem(db, id, d.itemId);
      if (!owned.ok) return reply.code(owned.statusCode).send(owned.body);

      // Day 2.5 #1: Strictly block PATCH /draft once item or parent listening segment is checked/frozen
      const editable = await assertItemEditableForDraft(
        db,
        owned.value.attempt,
        d.itemId,
        owned.value.listeningSegment?.segmentId,
      );
      if (!editable.ok) return reply.code(editable.statusCode).send(editable.body);

      await db.execute(`INSERT INTO attempt_item_states (attempt_id, item_id, updated_at)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [id, d.itemId, now]);

      const st = await db.queryOne(`SELECT * FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [id, d.itemId]) as Record<string, unknown>;

      if (d.version !== undefined && d.version < Number(st.version)) {
        return reply.code(409).send({ error: 'DRAFT_VERSION_CONFLICT', currentVersion: st.version });
      }

      await db.execute(`UPDATE attempt_item_states
         SET draft_answer = COALESCE($1, draft_answer),
             draft_text = COALESCE($2, draft_text),
             user_evidence_json = COALESCE($3, user_evidence_json),
             version = version + 1,
             updated_at = $4
         WHERE attempt_id = $5 AND item_id = $6`, [d.selectedAnswer === undefined ? null : d.selectedAnswer, d.textDraft ?? null, d.userEvidenceSentenceIds ? JSON.stringify(d.userEvidenceSentenceIds) : null, now, id, d.itemId]);
    }

    if (d.strokes && d.strokes.length > 0) {
      const upsertStroke = `INSERT INTO ink_strokes
          (stroke_id, attempt_id, anchor_type, anchor_id, tool, color, points_json, deleted, version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, $10)
         ON CONFLICT(stroke_id) DO UPDATE SET
          points_json = excluded.points_json,
          deleted = excluded.deleted,
          version = ink_strokes.version + 1,
          updated_at = excluded.updated_at
        WHERE ink_strokes.attempt_id = excluded.attempt_id
          AND ink_strokes.anchor_type = excluded.anchor_type
          AND ink_strokes.anchor_id = excluded.anchor_id`;
      for (const s of d.strokes) {
        await db.execute(upsertStroke, [s.strokeId, id, s.anchorType, s.anchorId, s.tool, s.color, encodeInkData(s), s.deleted ? 1 : 0, now, now]);
      }
    }

    return { ok: true, attemptId: id, savedAt: now };
  }));

  // Day 2.5 #1: Dedicated post-check / post-reveal independent revision endpoint
  app.post('/api/attempts/:id/questions/:qid/revisions', async (req, reply) => db.withTransaction(async (db) => {
    const { id, qid } = req.params as { id: string; qid: string };
    const schema = z.object({
      answerValue: z.string().min(1).optional(),
      textContent: z.string().min(1).optional(),
      phase: z.enum(['post_reveal', 'second_draft']).default('post_reveal'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });

    const owned = await assertAttemptOwnsItem(db, id, qid);
    if (!owned.ok) return reply.code(owned.statusCode).send(owned.body);
    if (owned.value.attempt.mode === 'exam') {
      return reply.code(403).send({ error: 'EXAM_MODE_REVISION_BLOCKED' });
    }

    const st = await db.queryOne(`SELECT hint_level, checked_at, revealed_at FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [id, qid]) as { hint_level: number; checked_at: string | null; revealed_at: string | null } | undefined;
    const segChecked = owned.value.listeningSegment
      ? (await db.queryOne(`SELECT checked_at FROM segment_attempts WHERE attempt_id = $1 AND segment_id = $2`, [id, owned.value.listeningSegment.segmentId]) as { checked_at: string | null } | undefined)?.checked_at
      : null;

    if (!st?.checked_at && !st?.revealed_at && !segChecked) {
      return reply.code(400).send({
        error: 'REVISION_REQUIRES_CHECK_OR_REVEAL',
        message: '订正仅在核对或揭晓之后记录；未提交前请直接更新草稿。',
      });
    }

    const countRow = await db.queryOne(`SELECT COUNT(*) as c FROM answer_revisions WHERE attempt_id = $1 AND item_id = $2`, [id, qid]) as { c: number };
    const revisionId = `rev-${crypto.randomUUID().slice(0, 12)}`;
    const revisionNo = countRow.c + 1;
    const now = new Date().toISOString();

    await db.execute(`INSERT INTO answer_revisions
        (revision_id, attempt_id, item_id, revision_no, phase, answer_value, text_content, audio_position_ms, hint_level_at_time, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $9)`, [revisionId, id, qid, revisionNo, parsed.data.phase, parsed.data.answerValue ?? null, parsed.data.textContent ?? null, Number(st?.hint_level ?? 0), now]);

    const expectedAnswer =
      owned.value.readingQuestion?.answer ?? owned.value.listeningQuestion?.answer ?? null;

    return reply.code(201).send({
      revisionId,
      attemptId: id,
      itemId: qid,
      revisionNo,
      phase: parsed.data.phase,
      answerValue: parsed.data.answerValue ?? null,
      textContent: parsed.data.textContent ?? null,
      matchesKey: expectedAnswer && parsed.data.answerValue ? parsed.data.answerValue === expectedAnswer : null,
      preservesFrozenOriginal: true,
      createdAt: now,
    });
  }));

  // Stepwise reading hint (idempotent + CAS)
  app.post('/api/attempts/:id/questions/:qid/hint', async (req, reply) => {
    const { id, qid } = req.params as { id: string; qid: string };
    const parsed = HintRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });

    const res = await advanceReadingHint({
      db,
      attemptId: id,
      itemId: qid,
      expectedLevel: parsed.data.expectedLevel,
      actionId: parsed.data.actionId,
    });
    return reply.code(res.statusCode).send(res.body);
  });

  const passageCheck = z.object({
    materialId: z.string().min(1),
    answers: z.record(z.string(), z.string()),
    actionId: z.string().min(4).max(128),
  });
  app.post('/api/attempts/:id/reading/check', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = passageCheck.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY' });
    const res = await checkReadingPassage({ db, attemptId: id, ...parsed.data });
    return reply.code(res.statusCode).send(res.body);
  });

  // Check single question
  app.post('/api/attempts/:id/questions/:qid/check', async (req, reply) => {
    const { id, qid } = req.params as { id: string; qid: string };
    const parsed = CheckQuestionRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });

    const res = await checkReadingQuestion({
      db,
      attemptId: id,
      itemId: qid,
      selectedAnswer: parsed.data.selectedAnswer,
      userEvidenceSentenceIds: parsed.data.userEvidenceSentenceIds,
      confidence: parsed.data.confidence,
      actionId: parsed.data.actionId,
    });
    return reply.code(res.statusCode).send(res.body);
  });

  // Listening segment endpoints (§4 & §8.2)
  app.post('/api/attempts/:id/segments/:sid/subtitles', async (req, reply) => {
    const { id, sid } = req.params as { id: string; sid: string };
    const body = (req.body ?? {}) as { playPositionMs?: number };
    const res = await enableSegmentSubtitles({
      db,
      attemptId: id,
      segmentId: sid,
      playPositionMs: body.playPositionMs,
    });
    return reply.code(res.statusCode).send(res.body);
  });

  app.post('/api/attempts/:id/segments/:sid/questions/:qid/hint', async (req, reply) => {
    const { id, sid, qid } = req.params as { id: string; sid: string; qid: string };
    const parsed = HintRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });

    const res = await advanceListeningHint({
      db,
      attemptId: id,
      segmentId: sid,
      itemId: qid,
      expectedLevel: parsed.data.expectedLevel,
      actionId: parsed.data.actionId,
    });
    return reply.code(res.statusCode).send(res.body);
  });

  app.post('/api/attempts/:id/segments/:sid/snippet-replay', async (req, reply) => {
    const { id, sid } = req.params as { id: string; sid: string };
    const schema = z.object({
      itemId: z.string().min(1),
      clipId: z.string().min(1),
      startMs: z.number().int().nonnegative(),
      endMs: z.number().int().positive(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const res = await recordSnippetReplay({ db, attemptId: id, segmentId: sid, ...parsed.data });
    return reply.code(res.statusCode).send(res.body);
  });

  app.post('/api/attempts/:id/segments/:sid/progress', async (req, reply) => {
    const { id, sid } = req.params as { id: string; sid: string };
    const body = (req.body ?? {}) as { playPositionMs?: number; playRound?: number; seenCueIds?: string[] };
    const res = await recordSegmentProgress({
      db,
      attemptId: id,
      segmentId: sid,
      playPositionMs: body.playPositionMs,
      playRound: body.playRound,
      seenCueIds: body.seenCueIds,
    });
    return reply.code(res.statusCode).send(res.body);
  });

  app.post('/api/attempts/:id/segments/:sid/check', async (req, reply) => {
    const { id, sid } = req.params as { id: string; sid: string };
    const body = (req.body ?? {}) as { actionId?: string };
    const res = await checkListeningSegment({
      db,
      attemptId: id,
      segmentId: sid,
      actionId: body.actionId,
    });
    return reply.code(res.statusCode).send(res.body);
  });

  // Day 3 Inline Slot / Ordering Engine Endpoints (T01, N01, N04)
  app.post('/api/attempts/:id/slots/hint', async (req, reply) => {
    const { id } = req.params as { id: string };
    const schema = z.object({
      slotId: z.string().min(1),
      expectedLevel: z.number().int().min(0).max(3),
      actionId: z.string().min(4).max(128),
      currentSlotValues: z.record(z.string(), z.string()).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const res = await advanceSlotHint({ db, attemptId: id, ...parsed.data });
    return reply.code(res.statusCode).send(res.body);
  });

  app.post('/api/attempts/:id/slots/check', async (req, reply) => {
    const { id } = req.params as { id: string };
    const schema = z.object({
      slotValues: z.record(z.string(), z.string()),
      actionId: z.string().min(4).max(128).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const res = await checkSlotAttempt({ db, attemptId: id, ...parsed.data });
    return reply.code(res.statusCode).send(res.body);
  });

  // Day 3 Exam Simulator Endpoints (E01-E06)
  app.post('/api/exam/attempts', async (req, reply) => {
    const schema = z.object({
      exam: z.enum(['CET4', 'CET6', 'NETEM1', 'NETEM2']),
      paperId: z.string().min(1),
      examMode: z.enum(['formal', 'personal']).optional(),
      timeScale: z.number().positive().max(3600).optional(),
      actualListeningStopMs: z.number().int().positive().optional(),
      listeningDurationMs: z.number().int().positive().optional(),
      durationMs: z.number().int().positive().optional(),
      nowMs: z.number().int().positive().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const res = await db.withTransaction(tx => createExamAttempt({ db: tx, ...parsed.data, env }));
    return reply.code(res.statusCode).send(res.body);
  });

  app.get('/api/exam/attempts/:id/state', async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as { tabLeaseToken?: string; nowMs?: string; knownPhase?: string };
    const res = await getExamAttemptState({
      knownPhase: q.knownPhase,
      db,
      attemptId: id,
      tabLeaseToken: q.tabLeaseToken,
      nowMs: q.nowMs !== undefined ? Number(q.nowMs) : undefined,
      env,
    });
    return reply.code(res.statusCode).send(res.body);
  });

  app.patch('/api/exam/attempts/:id/card', { bodyLimit: EXAM_CARD_BODY_LIMIT_BYTES }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const schema = z.object({
      card: z.enum(['card1', 'card2']).optional(),
      itemId: z.string().min(1),
      answerValue: z.string().optional(),
      textDraft: z.string().optional(),
      // validateExamInk checks the full payload once at the service boundary.
      ink: z.unknown().optional(),
      tabLeaseToken: z.string().optional(),
      clientActionId: z.string().min(1).max(128).optional(),
      clientEditedAtMs: z.number().int().positive().optional(),
      nowMs: z.number().int().positive().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    const res = await patchExamCard({ db, attemptId: id, ...parsed.data, env });
    return reply.code(res.statusCode).send(res.body);
  });

  app.post('/api/exam/attempts/:id/anomaly', async (req, reply) => {
    const { id } = req.params as { id: string };
    const schema = z.object({
      type: z.enum([
        'AUDIO_AUTOPLAY_BLOCKED_RECOVERED',
        'TAB_BACKGROUNDED',
        'AUDIO_INTERRUPTED',
        'MANUAL_RESYNC',
        'PAGE_RELOAD',
        'SAVE_DELAYED_AT_DEADLINE',
        'SAVE_SYNC_FAILED',
      ]),
      detail: z.string().min(1).max(300),
      expectedOffsetMs: z.number().int().nonnegative().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const res = await recordExamAnomaly({ db, attemptId: id, anomaly: parsed.data });
    return reply.code(res.statusCode).send(res.body);
  });

  app.post('/api/exam/attempts/:id/submit', async (req, reply) => {
    const { id } = req.params as { id: string };
    const schema = z.object({
      tabLeaseToken: z.string().optional(),
      nowMs: z.number().int().positive().optional(),
      pendingDrafts: z
        .array(
          z.object({
            itemId: z.string().min(1),
            answerValue: z.string().optional(),
            textDraft: z.string().optional(),
          }),
        )
        .optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const res = await submitExamAttempt({ db, attemptId: id, ...parsed.data, env });
    return reply.code(res.statusCode).send(res.body);
  });

  app.post('/api/exam/attempts/:id/abort', async (req, reply) => {
    const { id } = req.params as { id: string };
    const schema = z.object({
      tabLeaseToken: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const res = await abortExamAttempt({ db, attemptId: id, tabLeaseToken: parsed.data.tabLeaseToken });
    return reply.code(res.statusCode).send(res.body);
  });

  // AI Tutor explain & follow-up
  const handleTutorRoute = async (
    req: { body: unknown },
    reply: { code: (n: number) => { send: (b: unknown) => unknown } },
    forcedAction: 'explain' | 'follow_up',
  ) => {
    const parsed = TutorExplainRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });

    const { attemptId, itemId, requestId, depth, userMessage } = parsed.data;
    const attempt = await db.queryOne(`SELECT * FROM attempts WHERE attempt_id = $1 AND user_id = $2`, [attemptId, currentUserId()]) as
      | Record<string, unknown>
      | undefined;
    if (!attempt) return reply.code(404).send({ error: 'ATTEMPT_NOT_FOUND' });

    const fixture =
      getReadingFixtureByPaperId(String(attempt.paper_id)) ??
      await loadOfficialReadingMaterial(db, String(attempt.paper_id), itemId);
    const owned = attempt.mode !== 'exam' ? await assertAttemptOwnsItem(db, attemptId, itemId) : null;
    if (owned && !owned.ok) return reply.code(owned.statusCode).send(owned.body);
    const listeningSegment = owned
      ? owned.value.listeningSegment
      : !fixture && (getListeningSegmentByPaperId(String(attempt.paper_id)) ??
          await loadOfficialListeningSegment(db, String(attempt.paper_id), String(
            (await db.queryOne('SELECT segment_id FROM items WHERE item_id=$1 AND paper_id=$2', [itemId, attempt.paper_id as string]))?.segment_id
          )));
    if (!fixture && !listeningSegment) return reply.code(404).send({ error: 'MATERIAL_NOT_LOADED' });

    const st = (await db.queryOne(`SELECT * FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [attemptId, itemId]) as Record<string, unknown> | undefined) ?? {
      hint_level: 0,
      draft_answer: null,
      revealed_at: null,
      checked_at: null,
    };

    const pref = await db.queryOne(`SELECT explanation_depth FROM user_preferences WHERE user_id = $1`, [currentUserId()]) as { explanation_depth?: 'concise' | 'step' | 'deep' } | undefined;

    try {
      if (listeningSegment) {
        const lq = getListeningQuestion(listeningSegment, itemId);
        if (!lq) return reply.code(404).send({ error: 'QUESTION_NOT_FOUND' });
        const result = await explainListeningOrFollowUp({
          db,
          userId: String(attempt.user_id),
          attemptId,
          mode: attempt.mode as 'practice' | 'exam',
          segment: listeningSegment,
          question: lq,
          itemState: {
            hint_level: Number(st.hint_level ?? 0),
            draft_answer: (st.draft_answer as string | null) ?? null,
            revealed_at: (st.revealed_at as string | null) ?? null,
            checked_at: (st.checked_at as string | null) ?? null,
          },
          requestId,
          action: forcedAction,
          depth: depth ?? pref?.explanation_depth ?? 'concise',
          userMessage,
          env,
        });
        return reply.code(200).send(result);
      }

      const question = getFixtureQuestion(fixture!, itemId);
      if (!question) return reply.code(404).send({ error: 'QUESTION_NOT_FOUND' });

      const result = await explainOrFollowUp({
        db,
        attemptId,
        mode: attempt.mode as 'practice' | 'exam',
        fixture: fixture!,
        question,
        itemState: {
          hint_level: Number(st.hint_level ?? 0),
          draft_answer: (st.draft_answer as string | null) ?? null,
          revealed_at: (st.revealed_at as string | null) ?? null,
          checked_at: (st.checked_at as string | null) ?? null,
        },
        requestId,
        action: forcedAction,
        depth: depth ?? pref?.explanation_depth ?? 'concise',
        userMessage,
        env,
      });
      return reply.code(200).send(result);
    } catch (err) {
      const e = err as Error & { statusCode?: number; code?: string };
      return reply.code(e.statusCode ?? 500).send({ error: e.code ?? 'TUTOR_ERROR', message: e.message });
    }
  };

  app.post('/api/tutor/explain', (req, reply) => handleTutorRoute(req, reply, 'explain'));
  app.post('/api/tutor/follow-up', (req, reply) => handleTutorRoute(req, reply, 'follow_up'));

  // Subjective draft evaluation
  app.post('/api/tutor/review-draft', async (req, reply) => {
    const schema = z.object({
      attemptId: z.string().min(1),
      itemId: z.string().min(1),
      questionType: z.enum(['cet_essay', 'zh_en', 'underlined_en_zh', 'passage_en_zh', 'reply', 'invitation', 'table', 'chart']),
      requestId: z.string().min(4),
      confirmedText: z.string().min(1),
      draftStage: z.enum(['first', 'second']).optional(),
      inputMode: z.enum(['typed', 'handwriting_confirmed', 'handwriting_vlm']).optional(),
      hasStructuredVisualData: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });

    const attempt = await db.queryOne(`SELECT mode FROM attempts WHERE attempt_id = $1 AND user_id = $2`, [parsed.data.attemptId, currentUserId()]) as { mode: 'practice' | 'exam' } | undefined;
    if (!attempt) return reply.code(404).send({ error: 'ATTEMPT_NOT_FOUND' });

    const { attemptId, itemId, questionType } = parsed.data;
    const owned = await assertAttemptOwnsItem(db, attemptId, itemId);
    if (!owned.ok) return reply.code(owned.statusCode).send(owned.body);
    const type = itemId === FIXTURE_WRITING_BRIDGE.itemId ? 'zh_en'
      : itemId === FIXTURE_CET_ESSAY.itemId ? 'cet_essay'
      : (await db.queryOne('SELECT type FROM items WHERE item_id=$1', [itemId]))?.type;
    if (type !== questionType) return reply.code(400).send({ error: 'QUESTION_TYPE_MISMATCH' });

    try {
      const res = await evaluateSubjectiveDraft({
        db,
        mode: attempt.mode,
        ...parsed.data,
        env,
      });
      return reply.code(200).send(res);
    } catch (err) {
      const e = err as Error & { statusCode?: number; code?: string };
      return reply.code(e.statusCode ?? 500).send({ error: e.code ?? 'GRADER_ERROR', message: e.message });
    }
  });

  // Vocab lookup & deduplicated save (V01)
  app.get('/api/vocab/lookup', async (req, reply) => {
    const q = req.query as { word?: string; sentence?: string; attemptId?: string; itemId?: string };
    if (!q.word) return reply.code(400).send({ error: 'WORD_REQUIRED' });

    if (q.attemptId) {
      const attempt = await db.queryOne(`SELECT mode FROM attempts WHERE attempt_id = $1 AND user_id = $2`, [q.attemptId, currentUserId()]) as
        | { mode: string }
        | undefined;
      if (attempt?.mode === 'exam') {
        return reply.code(403).send({ error: 'EXAM_MODE_VOCAB_BLOCKED', message: '仿真考场禁止查词。' });
      }
      if (q.itemId) {
        const owned = await assertAttemptOwnsItem(db,q.attemptId,q.itemId);
        if(!owned.ok)return reply.code(owned.statusCode).send(owned.body);
        const now = new Date().toISOString();
        await db.execute(`INSERT INTO attempt_item_states (attempt_id, item_id, updated_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [q.attemptId, q.itemId, now]);
        await db.execute(`UPDATE attempt_item_states SET lookup_count = lookup_count + 1, updated_at = $1
           WHERE attempt_id = $2 AND item_id = $3`, [now, q.attemptId, q.itemId]);
      }
    }

    const result = lookupWord(q.word, q.sentence);
    const studyStatus = await getWordStudyStatus(db, currentUserId(), result.lemma || q.word).catch(() => null);
    return { result, studyStatus };
  });

  app.get('/api/vocab', async (req) => {
    const { scope, exam } = req.query as { scope?: string; exam?: string };
    const demo = scope === 'demo';
    const entries = demo
      ? mergeDemoVocabEntries(
          await listVocabEntries(demoStore(db), currentUserId()),
          await listVocabEntries(db, currentUserId()),
        )
      : await listVocabEntries(db, currentUserId());
    // Older books may contain both demo and official contexts for one word.
    const contextsByEntry = entries.map((entry) =>
      entry.contexts.filter(
        (c) =>
          c.paperId.startsWith('FIXTURE-') === demo &&
          (!exam || demo || c.paperId.startsWith(exam + '-')),
      ),
    );
    const itemIds = Array.from(new Set(contextsByEntry.flat().map((c) => c.itemId)));
    const itemRows = itemIds.length > 0
      ? await db.query(
          `SELECT item_id, paper_id, segment_id, section_material_id
             FROM items WHERE item_id = ANY($1::text[])`,
          [itemIds],
        )
      : [];
    const itemMeta = new Map(
      itemRows.map((row) => [`${String(row.paper_id)}\0${String(row.item_id)}`, row] as const),
    );
    const resolvedEntries: typeof entries = [];
    for (let i = 0; i < entries.length; i++) {
      const contexts = contextsByEntry[i].map((c) => {
        const row = itemMeta.get(`${c.paperId}\0${c.itemId}`);
        return { ...c, segmentId: row?.segment_id, materialId: row?.section_material_id };
      });
      if (contexts.length) resolvedEntries.push({ ...entries[i], contexts });
    }
    return { entries: resolvedEntries };
  });

  app.post('/api/vocab', async (req, reply) => {
    const parsed = VocabSaveRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });

    const demo = parsed.data.paperId.startsWith('FIXTURE-');
    const saved = await saveWordWithContext(demo ? demoStore(db) : db, parsed.data);
    if (!demo) {
      saved.entry.contexts = saved.entry.contexts.filter(c => !c.paperId.startsWith('FIXTURE-'));
      saved.contextCount = saved.entry.contexts.length;
      await syncPaperWordToStudyQueue(db, currentUserId(), saved.entry.lemma, saved.entry.vocabId).catch(() => {});
    }
    return reply.code(saved.deduplicated ? 200 : 201).send(saved);
  });

  // Learning events, skills & plans
  app.post('/api/learning/events', async (req, reply) => {
    const schema = z.object({
      eventId: z.string().min(4).optional(),
      attemptId: z.string().nullable().optional(),
      exam: z.string().optional(),
      materialFingerprint: z.string().min(1),
      skillId: z.string().min(1),
      eventType: z.string().min(1),
      sourceKind: z.enum(['observed_fact', 'user_self_report', 'model_hypothesis', 'user_correction']),
      supersedesEventId: z.string().nullable().optional(),
      payload: z.record(z.string(), z.unknown()),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });

    const event=parsed.data;
    let target=db;
    if(event.attemptId) {
      const attempt=await db.queryOne('SELECT mode,paper_id,exam FROM attempts WHERE attempt_id = $1 AND user_id = $2', [event.attemptId, currentUserId()]);
      if(!attempt) return reply.code(404).send({error:'ATTEMPT_NOT_FOUND'});
      if(attempt.mode==='exam')return reply.code(403).send({error:'EXAM_MODE_FORBIDDEN'});
      event.exam=String(attempt.exam);
      if(String(attempt.paper_id).startsWith('FIXTURE-'))target=demoStore(db);
      if(event.sourceKind==='user_correction'){
        const id=String(event.payload.itemId ?? '');
        const owned=await assertAttemptOwnsItem(db,event.attemptId,id);
        if(!owned.ok)return reply.code(owned.statusCode).send(owned.body);
        const segment=owned.value.listeningSegment;
        const question=segment?.questions.find(q=>q.itemId===id) ?? owned.value.readingQuestion ??
          (await loadOfficialReadingMaterial(db,String(attempt.paper_id),id))?.questions.find(q=>q.itemId===id);
        if(!question)return reply.code(400).send({error:'QUESTION_NOT_FOUND'});
        event.skillId=question.skillId;
        event.materialFingerprint=segment ? segment.paperId+':'+segment.segmentId : ('materialId' in question ? question.materialId : id);
      }
    }
    const res = await recordLearningEvent(target, event);
    return reply.code(res.duplicated ? 200 : 201).send(res);
  });

  app.get('/api/learning/skills', async (req) => {
    const q = req.query as { exam?: string };
    return { skills: await listSkillSnapshots(db, currentUserId(), q.exam) };
  });

  app.post('/api/learning/plans', async (req, reply) => {
    const schema = z.object({
      exam: z.enum(['CET4', 'CET6', 'NETEM1', 'NETEM2']).default('CET4'),
      budgetMinutes: z.coerce.number().int().min(5).max(240).default(20),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const plan = await generateStudyPlan({
      db,
      exam: parsed.data.exam,
      budgetMinutes: parsed.data.budgetMinutes,
      env,
    });
    return { plan };
  });

  app.post('/api/learning/plans/:planId/start', async (req, reply) => {
    const { planId } = req.params as { planId: string };
    const ok = await startStudyPlan(db, planId, currentUserId());
    if (!ok) return reply.code(404).send({ error: 'PLAN_NOT_ACTIVE_OR_NOT_FOUND' });
    return { ok: true, planId, status: 'in_progress' };
  });

  app.get('/api/learning/plans/current', async () => {
    let plan = await getCurrentStudyPlan(db, currentUserId());
    if (!plan) {
      plan = await generateStudyPlan({ db, exam: 'CET4', budgetMinutes: 20, env });
    }
    return { plan };
  });

  // Dev-only A01 dual-profile seeding helper
  app.post('/api/dev/seed-profile', async (req, reply) => {
    const schema = z.object({
      profileId: z.enum(['perception_weak', 'revision_logic_weak', 'clear']),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    if (!['test','development'].includes(env.NODE_ENV ?? '')) return reply.code(403).send({error:'DEV_ONLY'});
    const demo=demoStore(db);
    const result = await applySeedProfile(demo, parsed.data.profileId, currentUserId());
    const plan = await generateStudyPlan({ db:demo, exam:'CET4', budgetMinutes:20, env:{LLM_API_KEY:''} });
    return { ...result, updatedPlan: plan };
  });

  // Strictly separated 3-metric progress report (Day 6: 51 technical vs 784 positions vs 14 papers)
  app.get('/api/progress/summary', async () => await computeThreeMetricProgressReport({ db }));

  // Transcription Workbench APIs (§8.1)
  app.get('/api/workbench/summary', async (req) =>
    await getWorkbenchSummary(db, (req.query as { exam?: string }).exam ?? null));

  app.get('/api/workbench/papers/:paperId', async (req, reply) => {
    const { paperId } = req.params as { paperId: string };
    const detail = await getWorkbenchPaperDetail(db, paperId);
    if (!detail) return reply.code(404).send({ error: 'PAPER_NOT_FOUND' });
    return detail;
  });

  app.post('/api/imports', async (req, reply) => {
    const parsed = CreateImportRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const res = await registerSourceImport(db, parsed.data);
    return reply.code(res.statusCode).send(res.body);
  });

  app.get('/api/imports/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await getSourceImportById(db, id);
    if (!row) return reply.code(404).send({ error: 'IMPORT_NOT_FOUND' });
    return { importRecord: row };
  });

  app.patch('/api/materials/:id/transcript', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = PatchMaterialTranscriptSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const res = await patchMaterialTranscript(db, id, parsed.data);
    return reply.code(res.statusCode).send(res.body);
  });

  app.post('/api/papers/:id/validate', async (req, reply) => {
    const { id } = req.params as { id: string };
    const report = await validatePaperForPublish(db, id);
    if (!report) return reply.code(404).send({ error: 'PAPER_NOT_FOUND' });
    return report;
  });

  app.post('/api/papers/:id/publish', async (req, reply) => {
    const { id } = req.params as { id: string };
    const res = await publishPaperVersion(db, id);
    if (!res) return reply.code(404).send({ error: 'PAPER_NOT_FOUND' });
    return reply.code(res.statusCode).send(res.body);
  });

  // 2025 Real Paper Transcription Pipeline Endpoints (Day 2.5 #7)
  app.post('/api/materials/:id/split-segments', async (req, reply) => {
    const { id } = req.params as { id: string };
    const schema = z.object({
      segments: z.array(
        z.object({
          segmentId: z.string().min(1),
          audioAssetId: z.string().min(1),
          trackOffsetMs: z.number().int().nonnegative(),
          startMs: z.number().int().nonnegative(),
          endMs: z.number().int().positive(),
          itemIds: z.array(z.string().min(1)).min(1),
          reviewState: z.enum(['pending', 'draft', 'reviewed', 'blocked']).default('draft'),
        }),
      ).min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const res = await splitMaterialIntoSegments(db, id, parsed.data.segments);
    return reply.code(res.statusCode).send(res.body);
  });

  app.patch('/api/papers/:id/full-audio', async (req, reply) => {
    const { id } = req.params as { id: string };
    const schema = z.object({
      assetId: z.string().min(1),
      sourceHash: z.string().min(8),
      durationMs: z.number().int().positive().nullable(),
      stopWritingAtMs: z.number().int().positive().nullable(),
      stopWritingVerified: z.boolean().optional(),
      reviewState: z.enum(['pending', 'draft', 'reviewed', 'blocked']).default('draft'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const res = await patchPaperFullAudio(db, id, parsed.data);
    return reply.code(res.statusCode).send(res.body);
  });

  app.patch('/api/items/:id/review', async (req, reply) => {
    const { id } = req.params as { id: string };
    const schema = z.object({
      transcriptionState: z.enum(['pending', 'draft', 'reviewed', 'blocked']).optional(),
      keyState: z.enum(['pending', 'draft', 'reviewed', 'blocked']).optional(),
      evidenceState: z.enum(['pending', 'draft', 'reviewed', 'blocked']).optional(),
      aiReviewState: z.enum(['pending', 'draft', 'reviewed', 'blocked']).optional(),
      audioMapping: z.enum(['verify_listed', 'verify_shared_or_missing', 'verified', 'missing_confirmed', 'conflict_blocked']).optional(),
      payloadJson: z.record(z.string(), z.unknown()).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    const res = await patchItemReview(db, id, parsed.data);
    return reply.code(res.statusCode).send(res.body);
  });

  return app;
}
