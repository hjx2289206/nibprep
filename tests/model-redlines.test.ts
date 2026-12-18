import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { DbClient } from '../server/db/database.js';
import {
  resolveModelConfig,
  resolveVisionModelConfig,
  transportVisionPrompt,
} from '../server/services/tutor/modelTransport.js';
import {
  fetchLocalModelNoRedirect,
  isLocalModelUrl,
} from '../server/services/tutor/modelEgress.js';
import { executeServerTool, type TutorToolSpec } from '../server/services/tutor/tools.js';
import { loadSearchConfig } from '../server/services/search/config.js';
import { embedSearchText, rerankSearchDocuments } from '../server/services/search/models.js';

function makeVisionDb(attemptLocks: boolean[] = [false]): {
  db: DbClient;
  sqlCalls: string[];
} {
  const sqlCalls: string[] = [];
  let attemptIdx = 0;
  const db = {
    isTest: true,
    async queryOne(sql: string) {
      sqlCalls.push(sql);
      if (sql.includes('local_gpu_leases')) return { slot_id: 1 };
      if (sql.includes('FROM attempts')) {
        const locked = attemptLocks[Math.min(attemptIdx, attemptLocks.length - 1)];
        attemptIdx += 1;
        return locked ? { attempt_id: 'att_exam' } : undefined;
      }
      return undefined;
    },
    async query() {
      return [];
    },
    async execute() {
      return { rowCount: 1 };
    },
    async withTransaction<T>(fn: (tx: DbClient) => Promise<T> | T): Promise<T> {
      return fn(db as unknown as DbClient);
    },
    async close() {},
  } as unknown as DbClient;
  return { db, sqlCalls };
}

const visionAuth = {
  allowed: true as const,
  version: 'vision-boundary-v1' as const,
  assetId: 'asset-vision-1',
  ownerUserId: 'local-learner-1',
  destination: 'local_server' as const,
  purpose: 'essay_annotation',
  contentScopes: ['essay_photo'],
  requestId: 'vision-req-1',
  note: 'LOCAL_BOUNDARY_CHECK_ONLY_NO_MODEL_CALL',
};

const visionEnv: NodeJS.ProcessEnv = {
  INKPREP_VISION_BASE_URL: 'http://127.0.0.1:1/v1',
  INKPREP_VISION_MODEL: 'vision-local',
  INKPREP_AI_RESIDENT_MODELS: 'vision-local',
  INKPREP_AI_DISABLED: '0',
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('M3 model egress redlines', () => {
  it('only enables local/LAN whitelisted chat models and ignores legacy LLM_* config', () => {
    const legacyOnly = resolveModelConfig({
      LLM_BASE_URL: 'https://api.openai.com/v1',
      LLM_MODEL: 'gpt-4o-mini',
      LLM_API_KEY: 'sk-legacy',
    });
    expect(legacyOnly.enabled).toBe(false);
    expect(legacyOnly.baseUrl).toBeNull();
    expect(legacyOnly.reason).toBe('missing_base_url');

    const publicWithLocalFlag = resolveModelConfig({
      INKPREP_AI_BASE_URL: 'https://api.openai.com/v1',
      INKPREP_AI_MODEL: 'gpt-4o-mini',
      INKPREP_AI_API_KEY: 'sk-test',
      INKPREP_AI_LOCAL: '1',
      INKPREP_AI_RESIDENT_MODELS: 'gpt-4o-mini',
    });
    expect(publicWithLocalFlag.enabled).toBe(false);
    expect(publicWithLocalFlag.reason).toBe('non_local_address');

    const missingWhitelist = resolveModelConfig({
      INKPREP_AI_BASE_URL: 'http://127.0.0.1:11434/v1',
      INKPREP_AI_MODEL: 'qwen-local',
    });
    expect(missingWhitelist.enabled).toBe(false);
    expect(missingWhitelist.reason).toBe('model_not_whitelisted');

    const enabled = resolveModelConfig({
      INKPREP_AI_BASE_URL: 'http://192.168.1.20:11434/v1',
      INKPREP_AI_MODEL: 'qwen-local',
      INKPREP_AI_RESIDENT_MODELS: 'qwen-local, rerank-local',
    });
    expect(enabled).toMatchObject({
      enabled: true,
      local: true,
      alias: 'qwen-local',
      providerName: 'inkprep-local',
    });

    const disabled = resolveModelConfig({
      INKPREP_AI_DISABLED: 'true',
      INKPREP_AI_BASE_URL: 'http://127.0.0.1:11434/v1',
      INKPREP_AI_MODEL: 'qwen-local',
      INKPREP_AI_RESIDENT_MODELS: 'qwen-local',
    });
    expect(disabled.enabled).toBe(false);
    expect(disabled.reason).toBe('disabled');
  });

  it('allows only loopback/home-LAN hosts for model URLs', () => {
    for (const url of [
      'http://localhost:11434/v1',
      'http://127.0.0.1:11434/v1',
      'http://10.1.2.3:8000/v1',
      'http://172.16.0.5:8000/v1',
      'http://172.31.255.1:8000/v1',
      'http://192.168.0.10:8000/v1',
      'http://gpu-box.local:8000/v1',
      'http://[::1]:8000/v1',
    ]) {
      expect(isLocalModelUrl(url), url).toBe(true);
    }
    for (const url of [
      'https://api.openai.com/v1',
      'http://172.32.0.1:8000/v1',
      'http://192.169.0.1:8000/v1',
      'http://127.0.0.1.evil.example/v1',
      'http://user:pass@127.0.0.1:8000/v1',
      'ftp://127.0.0.1/file',
    ]) {
      expect(isLocalModelUrl(url), url).toBe(false);
    }
  });

  it('rejects model redirects without following and blocks non-local fetches', async () => {
    let hits = 0;
    const server = createServer((req, res) => {
      hits += 1;
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/target' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      await expect(
        fetchLocalModelNoRedirect(`http://127.0.0.1:${port}/redirect`, { method: 'GET' }),
      ).rejects.toMatchObject({ code: 'MODEL_REDIRECT_REJECTED', statusCode: 502 });
      expect(hits).toBe(1);

      await expect(
        fetchLocalModelNoRedirect('https://model.example.com/v1', { method: 'POST' }),
      ).rejects.toMatchObject({ code: 'MODEL_ENDPOINT_NOT_LOCAL', statusCode: 503 });
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  });

  it('hardens search model config: local-only, AI_DISABLED applies to all, no default bge-m3', async () => {
    const empty = loadSearchConfig({});
    expect(empty.embeddingModel).toBeNull();
    expect(empty.embeddingUrl).toBeNull();
    expect(empty.rerankModel).toBeNull();
    expect(empty.modelCallsDisabled).toBe(false);

    const publicEndpoints = loadSearchConfig({
      INKPREP_AI_LOCAL: '1',
      INKPREP_EMBEDDING_URL: 'https://api.openai.com/v1',
      INKPREP_EMBEDDING_MODEL: 'text-embedding-3-small',
      INKPREP_RERANK_URL: 'https://reranker.example.com/rerank',
      INKPREP_RERANK_MODEL: 'rerank-cloud',
    });
    expect(publicEndpoints.embeddingUrl).toBeNull();
    expect(publicEndpoints.rerankUrl).toBeNull();
    expect(publicEndpoints.embeddingModel).toBe('text-embedding-3-small');

    const localExplicit = loadSearchConfig({
      INKPREP_EMBEDDING_URL: 'http://127.0.0.1:8080/v1',
      INKPREP_EMBEDDING_MODEL: 'embed-local',
      INKPREP_RERANK_URL: 'http://192.168.1.9:8081/rerank',
      INKPREP_RERANK_MODEL: 'rerank-local',
    });
    expect(localExplicit.embeddingUrl).toBe('http://127.0.0.1:8080/v1');
    expect(localExplicit.embeddingModel).toBe('embed-local');
    expect(localExplicit.rerankUrl).toBe('http://192.168.1.9:8081/rerank');
    expect(localExplicit.rerankModel).toBe('rerank-local');

    const disabledAll = loadSearchConfig({
      INKPREP_AI_DISABLED: 'true',
      INKPREP_EMBEDDING_URL: 'http://127.0.0.1:8080/v1',
      INKPREP_EMBEDDING_MODEL: 'embed-local',
      INKPREP_RERANK_URL: 'http://127.0.0.1:8081/rerank',
      INKPREP_RERANK_MODEL: 'rerank-local',
    });
    expect(disabledAll.modelCallsDisabled).toBe(true);
    expect(disabledAll.embeddingUrl).toBeNull();
    expect(disabledAll.rerankUrl).toBeNull();

    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const stubDb = {} as DbClient;
    const noModel = loadSearchConfig({ INKPREP_EMBEDDING_URL: 'http://127.0.0.1:8080/v1' });
    expect(await embedSearchText(stubDb, noModel, 'query')).toBeNull();
    const forgedPublic = {
      ...noModel,
      modelCallsDisabled: false,
      embeddingModel: 'embed-local',
      embeddingUrl: 'https://api.openai.com/v1',
      rerankUrl: 'https://reranker.example.com/rerank',
    };
    expect(await embedSearchText(stubDb, forgedPublic, 'query')).toBeNull();
    expect(
      await rerankSearchDocuments(stubDb, forgedPublic, 'query', [
        { id: 'a', text: 'a' },
        { id: 'b', text: 'b' },
      ]),
    ).toBeNull();
    expect(
      await embedSearchText(stubDb, disabledAll, 'query'),
    ).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('vision config fails closed and transport requires authorization, exam lock and GPU lease', async () => {
    expect(resolveVisionModelConfig({}).enabled).toBe(false);
    expect(resolveVisionModelConfig({ INKPREP_VISION_BASE_URL: 'http://[bad' }).enabled).toBe(false);
    expect(
      resolveVisionModelConfig({
        ...visionEnv,
        INKPREP_VISION_BASE_URL: 'https://api.openai.com/v1',
        INKPREP_AI_LOCAL: '1',
      }).reason,
    ).toBe('non_local_address');
    expect(
      resolveVisionModelConfig({ ...visionEnv, INKPREP_AI_DISABLED: 'true' }).reason,
    ).toBe('disabled');
    expect(
      resolveVisionModelConfig({ ...visionEnv, INKPREP_AI_RESIDENT_MODELS: 'other-model' }).reason,
    ).toBe('model_not_whitelisted');
    expect(resolveVisionModelConfig(visionEnv)).toMatchObject({
      enabled: true,
      supportsVision: true,
      alias: 'vision-local',
    });

    const images = [{ mimeType: 'image/png' as const, base64: Buffer.from('fake-png').toString('base64') }];
    let calls = 0;
    const fakeTransport = vi.fn(async () => {
      calls += 1;
      return {
        text: '已识别手写内容',
        usage: { inputTokens: 11, outputTokens: 5, totalTokens: 16 },
        finishReason: 'stop',
      };
    });

    const unauthorized = makeVisionDb();
    await expect(
      transportVisionPrompt(
        unauthorized.db,
        {
          authorization: { ...visionAuth, allowed: false as unknown as true },
          images,
          prompt: '识别图片',
        },
        { env: visionEnv, transport: fakeTransport },
      ),
    ).rejects.toMatchObject({ code: 'VISION_NOT_AUTHORIZED', statusCode: 403 });
    expect(fakeTransport).not.toHaveBeenCalled();

    await expect(
      transportVisionPrompt(
        unauthorized.db,
        { authorization: visionAuth, images, prompt: '识别图片' },
        { env: {}, transport: fakeTransport },
      ),
    ).rejects.toMatchObject({ code: 'VISION_TRANSPORT_DISABLED', statusCode: 503 });
    expect(fakeTransport).not.toHaveBeenCalled();

    const examLocked = makeVisionDb([true]);
    await expect(
      transportVisionPrompt(
        examLocked.db,
        { authorization: visionAuth, images, prompt: '识别图片' },
        { env: visionEnv, transport: fakeTransport },
      ),
    ).rejects.toMatchObject({ code: 'EXAM_IN_PROGRESS_LOCKED', statusCode: 403 });
    expect(fakeTransport).not.toHaveBeenCalled();

    const okDb = makeVisionDb([false]);
    const result = await transportVisionPrompt(
      okDb.db,
      { authorization: visionAuth, images, prompt: '识别图片', maxOutputTokens: 256 },
      { env: visionEnv, transport: fakeTransport },
    );
    expect(calls).toBe(1);
    expect(result).toEqual({
      text: '已识别手写内容',
      modelAlias: 'vision-local',
      usage: { inputTokens: 11, outputTokens: 5, totalTokens: 16 },
      finishReason: 'stop',
    });
    expect(okDb.sqlCalls.some((sql) => sql.includes('local_gpu_leases'))).toBe(true);

    // Exam starting while the model call is in flight discards the result.
    const lateLock = makeVisionDb([false, false, true]);
    await expect(
      transportVisionPrompt(
        lateLock.db,
        { authorization: visionAuth, images, prompt: '识别图片' },
        { env: visionEnv, transport: fakeTransport },
      ),
    ).rejects.toMatchObject({ code: 'EXAM_IN_PROGRESS_LOCKED', statusCode: 403 });
  });

  it('does not let server tools swallow auth/exam errors into degraded tool results', async () => {
    const authError = Object.assign(new Error('Authentication required'), {
      code: 'AUTH_REQUIRED',
      statusCode: 401,
    });
    const fatalSpec = {
      name: 'fake_fatal',
      description: 'fake',
      side: 'server',
      domain: 'core',
      risk: 'read',
      isWriteTool: false,
      idempotent: true,
      inputSchema: z.object({}),
      inputJsonSchema: {},
      execute: async () => {
        throw authError;
      },
    } as unknown as TutorToolSpec;
    await expect(
      executeServerTool(fatalSpec, {}, {} as never),
    ).rejects.toMatchObject({ code: 'AUTH_REQUIRED', statusCode: 401 });

    const examError = Object.assign(new Error('exam'), {
      code: 'EXAM_IN_PROGRESS_LOCKED',
      statusCode: 403,
    });
    const examSpec = {
      ...fatalSpec,
      name: 'fake_exam',
      execute: async () => {
        throw examError;
      },
    } as unknown as TutorToolSpec;
    await expect(executeServerTool(examSpec, {}, {} as never)).rejects.toMatchObject({
      code: 'EXAM_IN_PROGRESS_LOCKED',
    });

    const nonFatalSpec = {
      ...fatalSpec,
      name: 'fake_non_fatal',
      execute: async () => {
        throw Object.assign(new Error('bad args'), { code: 'INVALID_ARGS' });
      },
    } as unknown as TutorToolSpec;
    await expect(executeServerTool(nonFatalSpec, {}, {} as never)).resolves.toMatchObject({
      ok: false,
      error: 'INVALID_ARGS',
    });
  });
});
