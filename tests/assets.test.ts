import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../server/app.js';
import {
  createTestDb,
  inspectDatabaseRole,
  verifySchemaReady,
  type DbClient,
} from '../server/db/database.js';
import { MediaAssetError } from '../server/services/assets/errors.js';
import { sha256Buffer } from '../server/services/assets/hash.js';
import {
  authorizeMediaAssetAccess,
  deleteMediaAsset,
  listPrivateAssetsForOwner,
  processAssetCleanupJobs,
  uploadPrivateAttachment,
} from '../server/services/assets/mediaAssets.js';
import { assertVisionProcessingAllowed } from '../server/services/assets/privacy.js';
import { InMemoryAssetStore, LocalAssetStore } from '../server/services/assets/storage.js';
import { syncOfficialAudioToStore } from '../server/services/assets/syncOfficialAudio.js';
import {
  processVisionRequest,
  type VisionModelTransportFn,
} from '../server/services/assets/vision.js';

const pngBytes = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082',
  'hex',
);
const pngBase64 = pngBytes.toString('base64');
const consentLocal = {
  confirmed: true as const,
  destination: 'local_server' as const,
  purpose: 'essay_annotation',
  contentScopes: ['essay_photo'],
};

let localRoot: string;
let db: DbClient;
let app: FastifyInstance;

beforeEach(async () => {
  localRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'inkprep-assets-test-'));
  db = await createTestDb();
  app = await buildApp({
    db,
    env: {
      ...process.env,
      LLM_API_KEY: '',
      INKPREP_TEST_PAIRING: '0',
      INKPREP_AI_DISABLED: '1',
      ASSET_LOCAL_DIR: localRoot,
      RUSTFS_ENDPOINT: '',
      RUSTFS_BUCKET: '',
      RUSTFS_ACCESS_KEY: '',
      RUSTFS_SECRET_KEY: '',
    },
    autoImportManifest: false,
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  await fsp.rm(localRoot, { recursive: true, force: true });
});

describe('asset registry and privacy boundary', () => {
  it('requires explicit consent, dedupes within one owner, and updates consent destination', async () => {
    const store = new LocalAssetStore({ rootDir: localRoot, bucket: 'test-local-bucket' });
    const noConsent = await uploadPrivateAttachment(db, store, {
      ownerUserId: 'local-learner-1',
      filename: 'essay.png',
      mimeType: 'image/png',
      data: pngBytes,
      consent: { ...consentLocal, confirmed: false },
    }).catch((error: unknown) => error);
    expect(noConsent).toBeInstanceOf(MediaAssetError);
    expect((noConsent as MediaAssetError).code).toBe('PRIVACY_CONSENT_REQUIRED');
    expect(store.provider).toBe('local');

    const first = await uploadPrivateAttachment(db, store, {
      ownerUserId: 'local-learner-1',
      filename: 'essay.png',
      mimeType: 'image/png',
      data: pngBytes,
      consent: consentLocal,
      kind: 'essay_photo',
    });
    expect(first.created).toBe(true);
    expect(first.asset.sha256).toBe(sha256Buffer(pngBytes));
    expect(first.asset.scope).toBe('private_upload');
    expect(first.asset.sizeBytes).toBe(pngBytes.length);
    const storedHead = await store.headObject(first.asset.objectKey);
    expect(storedHead).not.toBeNull();
    expect(storedHead?.size).toBe(pngBytes.length);

    const second = await uploadPrivateAttachment(db, store, {
      ownerUserId: 'local-learner-1',
      filename: 'essay-renamed.png',
      mimeType: 'image/png',
      data: pngBytes,
      consent: { ...consentLocal, destination: 'external_cloud', purpose: 'essay_annotation' },
    });
    expect(second.created).toBe(false);
    expect(second.asset.assetId).toBe(first.asset.assetId);
    expect((second.asset.metadata.consent as { destination: string }).destination).toBe(
      'external_cloud',
    );
    const countRow = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM media_assets WHERE owner_user_id = $1 AND sha256 = $2`,
      ['local-learner-1', first.asset.sha256],
    );
    expect(Number(countRow?.count)).toBe(1);

    const allowed = assertVisionProcessingAllowed({
      asset: second.asset,
      userId: 'local-learner-1',
      destination: 'external_cloud',
      purpose: 'essay_annotation',
      contentScopes: ['essay_photo'],
    });
    expect(allowed.allowed).toBe(true);
    expect(allowed.note).toBe('LOCAL_BOUNDARY_CHECK_ONLY_NO_MODEL_CALL');

    const wrongDestination = await db.queryOne<Record<string, unknown>>(
      `SELECT * FROM media_assets WHERE asset_id = $1`,
      [first.asset.assetId],
    );
    expect(wrongDestination).toBeDefined();
    expect(() =>
      assertVisionProcessingAllowed({
        asset: {
          ...first.asset,
          metadata: { ...first.asset.metadata, consent: consentLocal },
        },
        userId: 'local-learner-1',
        destination: 'external_cloud',
        purpose: 'essay_annotation',
      }),
    ).toThrowError(/PRIVACY_CONSENT_DESTINATION_MISMATCH|not covered/);
  });

  it('isolates private assets across users and queues/closes object deletion', async () => {
    await db.execute(
      `INSERT INTO users (user_id, display_name, target_exam, created_at)
       VALUES ($1, 'Other Learner', 'CET4', $2)
       ON CONFLICT (user_id) DO NOTHING`,
      ['other-learner', new Date().toISOString()],
    );
    const store = new InMemoryAssetStore({ provider: 'local', bucket: 'test-memory-bucket' });
    const uploaded = await uploadPrivateAttachment(db, store, {
      ownerUserId: 'local-learner-1',
      scope: 'ink_snapshot',
      filename: 'crop.png',
      mimeType: 'image/png',
      data: pngBytes,
      consent: { ...consentLocal, contentScopes: ['handwriting'] },
      kind: 'handwriting_crop',
    });
    expect(uploaded.asset.ownerUserId).toBe('local-learner-1');
    const ownList = await listPrivateAssetsForOwner(db, 'local-learner-1', { scope: 'ink_snapshot' });
    expect(ownList.some((item) => item.assetId === uploaded.asset.assetId)).toBe(true);
    const otherList = await listPrivateAssetsForOwner(db, 'other-learner', { scope: 'ink_snapshot' });
    expect(otherList.some((item) => item.assetId === uploaded.asset.assetId)).toBe(false);

    const denied = await authorizeMediaAssetAccess(
      db,
      uploaded.asset.assetId,
      'other-learner',
    ).catch((error: unknown) => error);
    expect(denied).toBeInstanceOf(MediaAssetError);
    expect((denied as MediaAssetError).statusCode).toBe(404);

    const deletedByOther = await deleteMediaAsset(db, {
      assetId: uploaded.asset.assetId,
      userId: 'other-learner',
    }).catch((error: unknown) => error);
    expect(deletedByOther).toBeInstanceOf(MediaAssetError);
    expect((deletedByOther as MediaAssetError).statusCode).toBe(404);

    const deleted = await deleteMediaAsset(db, {
      assetId: uploaded.asset.assetId,
      userId: 'local-learner-1',
    });
    expect(deleted.status).toBe('deleted');
    expect(deleted.cleanupQueued).toBe(true);
    expect(store.objects.has(uploaded.asset.objectKey)).toBe(true);

    const afterDelete = await authorizeMediaAssetAccess(
      db,
      uploaded.asset.assetId,
      'local-learner-1',
    ).catch((error: unknown) => error);
    expect(afterDelete).toBeInstanceOf(MediaAssetError);
    expect((afterDelete as MediaAssetError).statusCode).toBe(404);

    const cleanup = await processAssetCleanupJobs(db, { store, limit: 10 });
    expect(cleanup.processed).toBeGreaterThanOrEqual(1);
    expect(cleanup.results.some((item) => item.jobId > 0 && item.status === 'succeeded')).toBe(true);
    expect(store.objects.has(uploaded.asset.objectKey)).toBe(false);

    const again = await deleteMediaAsset(db, {
      assetId: uploaded.asset.assetId,
      userId: 'local-learner-1',
    });
    expect(again.alreadyDeleted).toBe(true);
  });

  it('syncs a full track with hash verification and rejects changed local bytes', async () => {
    const sourceDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'inkprep-sync-test-'));
    try {
      const audioBytes = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(252, 7)]);
      fs.writeFileSync(path.join(sourceDir, 'full-track.wav'), audioBytes);
      const sha = sha256Buffer(audioBytes);
      const now = new Date().toISOString();
      const paperId = 'CET4-2025-12-9';
      await db.execute(
        `INSERT INTO papers
           (paper_id, exam_year, actual_exam_date, exam, month, variant, source_index,
            source_confirmed, full_audio_json, current_paper_version, created_at, updated_at)
         VALUES ($1, 2025, '2025-12-13', 'CET4', 12, 9, 'sync-test', 0, $2, 'v1', $3, $3)`,
        [
          paperId,
          JSON.stringify({
            assetId: `${paperId}-full-track`,
            sourceHash: sha,
            durationMs: 1000,
            reviewState: 'reviewed',
            stopWritingVerified: false,
            stopWritingAtMs: null,
          }),
          now,
        ],
      );
      const store = new InMemoryAssetStore({ provider: 'rustfs', bucket: 'test-rustfs' });
      const first = await syncOfficialAudioToStore({
        db,
        store,
        paperId,
        sourceDir,
      });
      expect(first.uploaded).toBe(true);
      expect(first.verified).toBe(true);
      expect(first.sourceHashMatched).toBe(true);
      expect(first.sha256).toBe(sha);
      expect(store.objects.get(first.objectKey)?.data.equals(audioBytes)).toBe(true);

      const second = await syncOfficialAudioToStore({
        db,
        store,
        paperId,
        sourceDir,
      });
      expect(second.uploaded).toBe(false);
      expect(second.reused).toBe(true);
      expect(second.verified).toBe(true);
      expect(second.assetId).toBe(first.assetId);

      const tampered = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(252, 9)]);
      fs.writeFileSync(path.join(sourceDir, 'full-track.wav'), tampered);
      const mismatch = await syncOfficialAudioToStore({
        db,
        store,
        paperId,
        sourceDir,
      }).catch((error: unknown) => error);
      expect(mismatch).toBeInstanceOf(Error);
      expect((mismatch as Error).message).toContain('LOCAL_AUDIO_SHA256_MISMATCH_RECORDED');
    } finally {
      await fsp.rm(sourceDir, { recursive: true, force: true });
    }
  });

  it('reports schema readiness without running DDL or leaking role details', async () => {
    const readiness = await verifySchemaReady(db);
    expect(readiness.ok).toBe(true);
    expect(readiness.missingMigrations).toEqual([]);
    expect(readiness.checksumMismatches).toEqual([]);
    expect(readiness.schema.missing).toEqual([]);
    const role = await inspectDatabaseRole(db);
    expect(role.currentUser.length).toBeGreaterThan(0);
    expect(role.sessionUser.length).toBeGreaterThan(0);
  });
});

describe('optional resident vision processing', () => {
  const visionUser = 'vision-learner';

  async function ensureVisionUser(): Promise<void> {
    await db.execute(
      `INSERT INTO users (user_id, display_name, target_exam, created_at)
       VALUES ($1, 'Vision Learner', 'CET4', $2)
       ON CONFLICT (user_id) DO NOTHING`,
      [visionUser, new Date().toISOString()],
    );
  }

  function enabledVisionEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      ...process.env,
      INKPREP_AI_DISABLED: '',
      INKPREP_AI_LOCAL: '1',
      INKPREP_VISION_BASE_URL: 'http://127.0.0.1:1',
      INKPREP_VISION_MODEL: 'vision-local',
      INKPREP_AI_RESIDENT_MODELS: 'vision-local',
      INKPREP_VISION_TIMEOUT_MS: '5000',
      ...overrides,
    };
  }

  function consentFor(overrides: Record<string, unknown> = {}) {
    return { ...consentLocal, ...overrides };
  }

  it('returns manual_text_only without calling a model when model is disabled or destination is external_cloud', async () => {
    await ensureVisionUser();
    const store = new InMemoryAssetStore({ provider: 'local', bucket: 'vision-test-bucket' });
    const uploaded = await uploadPrivateAttachment(db, store, {
      ownerUserId: visionUser,
      filename: 'vision-manual.png',
      mimeType: 'image/png',
      data: pngBytes,
      consent: consentLocal,
      kind: 'essay_photo',
    });
    let calls = 0;
    const fakeTransport: VisionModelTransportFn = async () => {
      calls += 1;
      return { text: '{"text":"should not run"}' };
    };

    const disabled = await processVisionRequest(
      db,
      {
        userId: visionUser,
        assetId: uploaded.asset.assetId,
        destination: 'local_server',
        purpose: 'essay_annotation',
        contentScopes: ['essay_photo'],
        consent: consentFor(),
      },
      {
        env: { ...enabledVisionEnv(), INKPREP_AI_DISABLED: '1' },
        store,
        modelTransport: fakeTransport,
        requestId: 'req-disabled',
      },
    );
    expect(disabled.statusCode).toBe(200);
    expect(disabled.body).toMatchObject({
      status: 'manual_text_only',
      modelCalled: false,
      requiresUserReview: true,
      text: '',
      annotations: [],
      reason: 'VISION_MODEL_UNAVAILABLE',
    });
    expect(disabled.body.notices).toEqual([expect.stringContaining('未调用模型')]);
    expect(calls).toBe(0);

    const external = await processVisionRequest(
      db,
      {
        userId: visionUser,
        assetId: uploaded.asset.assetId,
        destination: 'external_cloud',
        purpose: 'essay_annotation',
        contentScopes: ['essay_photo'],
        consent: consentFor({ destination: 'external_cloud' }),
      },
      {
        env: enabledVisionEnv(),
        store,
        modelTransport: fakeTransport,
        requestId: 'req-external',
      },
    );
    expect(external.statusCode).toBe(200);
    expect(external.body).toMatchObject({
      status: 'manual_text_only',
      modelCalled: false,
      modelAttempted: false,
      destination: 'external_cloud',
      text: '',
    });
    expect(external.body.notices).toEqual([expect.stringContaining('外部云端视觉处理未启用')]);
    expect(calls).toBe(0);
    const auditRow = await db.queryOne<{ metadata_jsonb: Record<string, unknown> }>(
      `SELECT metadata_jsonb FROM audit_logs
        WHERE action = 'vision.consent.confirm' AND target_id = $1
        ORDER BY audit_id DESC LIMIT 1`,
      [uploaded.asset.assetId],
    );
    expect(auditRow?.metadata_jsonb).toMatchObject({
      requestId: 'req-external',
      destination: 'external_cloud',
      destinationChanged: true,
      previousUploadDestination: 'local_server',
    });
  });

  it('rejects missing/expired consent, scope escalation and non-owner assets before any model call', async () => {
    await ensureVisionUser();
    const store = new InMemoryAssetStore({ provider: 'local', bucket: 'vision-test-bucket' });
    const uploaded = await uploadPrivateAttachment(db, store, {
      ownerUserId: visionUser,
      filename: 'vision-consent.png',
      mimeType: 'image/png',
      data: pngBytes,
      consent: consentFor({ contentScopes: ['essay_photo'] }),
      kind: 'essay_photo',
    });
    let calls = 0;
    const fakeTransport: VisionModelTransportFn = async () => {
      calls += 1;
      return { text: '{"text":"should not run"}' };
    };
    const baseInput = {
      userId: visionUser,
      assetId: uploaded.asset.assetId,
      destination: 'local_server' as const,
      purpose: 'essay_annotation',
      contentScopes: ['essay_photo'],
    };
    const deps = { env: enabledVisionEnv(), store, modelTransport: fakeTransport };

    const missing = await processVisionRequest(db, { ...baseInput, consent: undefined }, deps);
    expect(missing.statusCode).toBe(403);
    expect(missing.body.error).toBe('PRIVACY_CONSENT_REQUIRED');

    const mismatchedPurpose = await processVisionRequest(
      db,
      { ...baseInput, consent: consentFor({ purpose: 'other_purpose' }) },
      deps,
    );
    expect(mismatchedPurpose.statusCode).toBe(403);
    expect(mismatchedPurpose.body.error).toBe('PRIVACY_CONSENT_REQUIRED');

    const scopeEscalation = await processVisionRequest(
      db,
      {
        ...baseInput,
        contentScopes: ['essay_photo', 'handwriting'],
        consent: consentFor({ contentScopes: ['essay_photo', 'handwriting'] }),
      },
      deps,
    );
    expect(scopeEscalation.statusCode).toBe(403);
    expect(scopeEscalation.body.error).toBe('CONSENT_SCOPE_MISMATCH');

    const requestBeyondCallConsent = await processVisionRequest(
      db,
      {
        ...baseInput,
        contentScopes: ['handwriting'],
        consent: consentFor({ contentScopes: ['essay_photo'] }),
      },
      deps,
    );
    expect(requestBeyondCallConsent.statusCode).toBe(403);
    expect(requestBeyondCallConsent.body.error).toBe('PRIVACY_CONSENT_REQUIRED');

    const nonOwner = await processVisionRequest(
      db,
      { ...baseInput, userId: 'other-learner', consent: consentFor() },
      deps,
    );
    expect(nonOwner.statusCode).toBe(404);
    expect(nonOwner.body.error).toBe('ASSET_NOT_FOUND');
    expect(calls).toBe(0);
  });

  it('returns a review-only draft from the injected transport and never writes ink or answers', async () => {
    await ensureVisionUser();
    const store = new InMemoryAssetStore({ provider: 'local', bucket: 'vision-test-bucket' });
    const uploaded = await uploadPrivateAttachment(db, store, {
      ownerUserId: visionUser,
      filename: 'vision-draft.png',
      mimeType: 'image/png',
      data: pngBytes,
      consent: consentFor(),
      kind: 'essay_photo',
    });
    const inkBefore = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM ink_strokes JOIN attempts USING (attempt_id) WHERE user_id = $1`,
      [visionUser],
    );
    const attemptsBefore = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM attempts WHERE user_id = $1`,
      [visionUser],
    );
    const invocations: Array<{ prompt: string; images: Array<{ mimeType: string; base64: string }> }> = [];
    const fakeTransport: VisionModelTransportFn = async (invocation) => {
      invocations.push({ prompt: invocation.prompt, images: invocation.images });
      return {
        text: JSON.stringify({
          text: 'My draft essay text',
          annotations: [
            { id: 'g1', label: 'Grammar', severity: 'warning', text: 'Check the tense.' },
          ],
        }),
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
        finishReason: 'stop',
      };
    };

    const result = await processVisionRequest(
      db,
      {
        userId: visionUser,
        assetId: uploaded.asset.assetId,
        destination: 'local_server',
        purpose: 'essay_annotation',
        contentScopes: ['essay_photo'],
        consent: consentFor(),
      },
      {
        env: enabledVisionEnv(),
        store,
        modelTransport: fakeTransport,
        requestId: 'req-draft',
      },
    );
    expect(result.statusCode).toBe(200);
    expect(result.body).toMatchObject({
      status: 'model_ready',
      modelCalled: true,
      modelAttempted: true,
      requiresUserReview: true,
      applied: false,
      text: 'My draft essay text',
      modelAlias: 'vision-local',
    });
    expect(result.body.annotations).toEqual([
      {
        id: 'g1',
        label: 'Grammar',
        severity: 'warning',
        text: 'Check the tense.',
      },
    ]);
    expect(result.body.notices).toEqual([expect.stringContaining('待核对草稿')]);
    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.prompt).toContain('essay_annotation');
    expect(invocations[0]?.images).toEqual([{ mimeType: 'image/png', base64: pngBase64 }]);

    const inkAfter = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM ink_strokes JOIN attempts USING (attempt_id) WHERE user_id = $1`,
      [visionUser],
    );
    const attemptsAfter = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM attempts WHERE user_id = $1`,
      [visionUser],
    );
    expect(Number(inkAfter?.count)).toBe(Number(inkBefore?.count));
    expect(Number(attemptsAfter?.count)).toBe(Number(attemptsBefore?.count));
    const audit = await db.queryOne<{ metadata_jsonb: Record<string, unknown> }>(
      `SELECT metadata_jsonb FROM audit_logs
        WHERE action = 'vision.process' AND target_id = $1
        ORDER BY audit_id DESC LIMIT 1`,
      [uploaded.asset.assetId],
    );
    expect(audit?.metadata_jsonb).toMatchObject({
      requestId: 'req-draft',
      status: 'model_ready',
      applied: false,
      modelAlias: 'vision-local',
    });
    expect(JSON.stringify(audit?.metadata_jsonb)).not.toContain('My draft essay text');
  });

  it('accepts non-JSON model output as a plain draft with a warning notice', async () => {
    await ensureVisionUser();
    const store = new InMemoryAssetStore({ provider: 'local', bucket: 'vision-test-bucket' });
    const uploaded = await uploadPrivateAttachment(db, store, {
      ownerUserId: visionUser,
      filename: 'vision-plain.png',
      mimeType: 'image/png',
      data: pngBytes,
      consent: consentFor(),
      kind: 'essay_photo',
    });
    const fakeTransport: VisionModelTransportFn = async () => ({ text: '  plain draft text  ' });
    const result = await processVisionRequest(
      db,
      {
        userId: visionUser,
        assetId: uploaded.asset.assetId,
        destination: 'local_server',
        purpose: 'essay_annotation',
        contentScopes: ['essay_photo'],
        consent: consentFor(),
      },
      { env: enabledVisionEnv(), store, modelTransport: fakeTransport, requestId: 'req-plain' },
    );
    expect(result.statusCode).toBe(200);
    expect(result.body).toMatchObject({
      status: 'model_ready',
      text: 'plain draft text',
      annotations: [],
      requiresUserReview: true,
    });
    expect(result.body.notices).toEqual([
      expect.stringContaining('待核对草稿'),
      expect.stringContaining('非结构化文本'),
    ]);
  });

  it('blocks vision with 423 while an exam attempt is in progress and discards drafts if an exam starts or asset is deleted mid-call', async () => {
    await ensureVisionUser();
    const store = new InMemoryAssetStore({ provider: 'local', bucket: 'vision-test-bucket' });
    const uploaded = await uploadPrivateAttachment(db, store, {
      ownerUserId: visionUser,
      filename: 'vision-lock.png',
      mimeType: 'image/png',
      data: pngBytes,
      consent: consentFor(),
      kind: 'essay_photo',
    });
    let calls = 0;
    const fakeTransport: VisionModelTransportFn = async () => {
      calls += 1;
      return { text: '{"text":"draft"}' };
    };
    const baseInput = {
      userId: visionUser,
      assetId: uploaded.asset.assetId,
      destination: 'local_server' as const,
      purpose: 'essay_annotation',
      contentScopes: ['essay_photo'],
      consent: consentFor(),
    };
    const deps = { env: enabledVisionEnv(), store, modelTransport: fakeTransport };
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO attempts
         (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
       VALUES ('vision-exam-lock', $1, 'CET4-2025-12-1', 'v1', 'CET4', 'exam', 'in_progress', $2, $3)`,
      [visionUser, Date.now(), now],
    );
    try {
      const locked = await processVisionRequest(db, baseInput, { ...deps, requestId: 'req-lock' });
      expect(locked.statusCode).toBe(423);
      expect(locked.body).toMatchObject({
        error: 'EXAM_IN_PROGRESS_LOCKED',
        status: 'exam_locked',
        modelCalled: false,
        requiresUserReview: true,
        text: '',
      });
      expect(locked.body.notices).toEqual([expect.stringContaining('模考进行中')]);
      expect(calls).toBe(0);
    } finally {
      await db.execute(`DELETE FROM attempts WHERE attempt_id = 'vision-exam-lock'`);
    }

    // Exam starts while the model is running: discard the returned draft.
    const startsExamDuringCall: VisionModelTransportFn = async () => {
      calls += 1;
      await db.execute(
        `INSERT INTO attempts
           (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms, created_at)
         VALUES ('vision-exam-midcall', $1, 'CET4-2025-12-1', 'v1', 'CET4', 'exam', 'in_progress', $2, $3)`,
        [visionUser, Date.now(), new Date().toISOString()],
      );
      return { text: '{"text":"should be discarded"}' };
    };
    try {
      const discarded = await processVisionRequest(db, baseInput, {
        ...deps,
        modelTransport: startsExamDuringCall,
        requestId: 'req-midcall-exam',
      });
      expect(discarded.statusCode).toBe(423);
      expect(discarded.body.error).toBe('EXAM_IN_PROGRESS_LOCKED');
      expect(String(discarded.body.text ?? '')).not.toContain('should be discarded');
      const audit = await db.queryOne<{ action: string }>(
        `SELECT action FROM audit_logs
          WHERE action = 'vision.process.discarded' AND target_id = $1
          ORDER BY audit_id DESC LIMIT 1`,
        [uploaded.asset.assetId],
      );
      expect(audit?.action).toBe('vision.process.discarded');
    } finally {
      await db.execute(`DELETE FROM attempts WHERE attempt_id = 'vision-exam-midcall'`);
    }

    // Asset revoked/deleted while the model is running: return 404, never the draft.
    const deletedBytes = Buffer.concat([pngBytes, Buffer.from([0])]);
    const toDelete = await uploadPrivateAttachment(db, store, {
      ownerUserId: visionUser,
      filename: 'vision-revoked.png',
      mimeType: 'image/png',
      data: deletedBytes,
      consent: consentFor(),
      kind: 'essay_photo',
    });
    const deleteDuringCall: VisionModelTransportFn = async () => {
      calls += 1;
      await deleteMediaAsset(db, { assetId: toDelete.asset.assetId, userId: visionUser });
      return { text: '{"text":"should be discarded too"}' };
    };
    const discarded = await processVisionRequest(
      db,
      { ...baseInput, assetId: toDelete.asset.assetId },
      { ...deps, modelTransport: deleteDuringCall, requestId: 'req-midcall-delete' },
    );
    expect(discarded.statusCode).toBe(404);
    expect(discarded.body.error).toBe('ASSET_NOT_FOUND');
    expect(String(discarded.body.text ?? '')).not.toContain('should be discarded too');
    expect(calls).toBe(2);
  });

  it('discards a returned draft if the upload-stored consent scopes are revoked mid-call', async () => {
    await ensureVisionUser();
    const store = new InMemoryAssetStore({ provider: 'local', bucket: 'vision-test-bucket' });
    const uploaded = await uploadPrivateAttachment(db, store, {
      ownerUserId: visionUser,
      filename: 'vision-consent-revoked.png',
      mimeType: 'image/png',
      data: Buffer.concat([pngBytes, Buffer.from([2])]),
      consent: consentFor(),
      kind: 'essay_photo',
    });
    let calls = 0;
    const revokeDuringCall: VisionModelTransportFn = async () => {
      calls += 1;
      await db.execute(
        `UPDATE media_assets
            SET metadata_jsonb = jsonb_set(metadata_jsonb, '{consent,contentScopes}', '["other_scope"]'::jsonb),
                updated_at = NOW()
          WHERE asset_id = $1`,
        [uploaded.asset.assetId],
      );
      return { text: '{"text":"revoked draft must not leak"}' };
    };
    const result = await processVisionRequest(
      db,
      {
        userId: visionUser,
        assetId: uploaded.asset.assetId,
        destination: 'local_server',
        purpose: 'essay_annotation',
        contentScopes: ['essay_photo'],
        consent: consentFor(),
      },
      {
        env: enabledVisionEnv(),
        store,
        modelTransport: revokeDuringCall,
        requestId: 'req-midcall-revoke',
      },
    );
    expect(result.statusCode).toBe(403);
    expect(result.body.error).toBe('CONSENT_SCOPE_MISMATCH');
    expect(String(result.body.text ?? '')).not.toContain('revoked draft must not leak');
    expect(calls).toBe(1);
    const audit = await db.queryOne<{ action: string }>(
      `SELECT action FROM audit_logs
        WHERE action = 'vision.process.discarded' AND target_id = $1
        ORDER BY audit_id DESC LIMIT 1`,
      [uploaded.asset.assetId],
    );
    expect(audit?.action).toBe('vision.process.discarded');
  });

  it('degrades to manual text when the model times out or fails, without throwing', async () => {
    await ensureVisionUser();
    const store = new InMemoryAssetStore({ provider: 'local', bucket: 'vision-test-bucket' });
    const uploaded = await uploadPrivateAttachment(db, store, {
      ownerUserId: visionUser,
      filename: 'vision-error.png',
      mimeType: 'image/png',
      data: pngBytes,
      consent: consentFor(),
      kind: 'essay_photo',
    });
    const baseInput = {
      userId: visionUser,
      assetId: uploaded.asset.assetId,
      destination: 'local_server' as const,
      purpose: 'essay_annotation',
      contentScopes: ['essay_photo'],
      consent: consentFor(),
    };
    const timeoutTransport: VisionModelTransportFn = (invocation) =>
      new Promise<{ text: string }>((_, reject) => {
        const onAbort = () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'VISION_TIMEOUT' }));
        };
        if (invocation.signal?.aborted) onAbort();
        else invocation.signal?.addEventListener('abort', onAbort, { once: true });
      });
    const timedOut = await processVisionRequest(db, baseInput, {
      env: enabledVisionEnv({ INKPREP_VISION_TIMEOUT_MS: '30' }),
      store,
      modelTransport: timeoutTransport,
      requestId: 'req-timeout',
    });
    expect(timedOut.statusCode).toBe(200);
    expect(timedOut.body).toMatchObject({
      status: 'degraded',
      modelCalled: false,
      requiresUserReview: true,
      text: '',
      annotations: [],
      reason: 'MODEL_TIMEOUT',
    });
    expect(timedOut.body.notices).toEqual([expect.stringContaining('超时')]);

    const failingTransport: VisionModelTransportFn = async () => {
      throw new Error('model process crashed');
    };
    const degraded = await processVisionRequest(db, baseInput, {
      env: enabledVisionEnv(),
      store,
      modelTransport: failingTransport,
      requestId: 'req-error',
    });
    expect(degraded.statusCode).toBe(200);
    expect(degraded.body).toMatchObject({
      status: 'degraded',
      modelCalled: false,
      requiresUserReview: true,
      text: '',
      annotations: [],
      reason: 'MODEL_ERROR',
    });
    expect(degraded.body.notices).toEqual([expect.stringContaining('未获得可用结果')]);
  });
});

describe('media HTTP routes', () => {
  it('rejects upload without consent and streams/deletes owner attachment with Range support', async () => {
    const missingConsent = await app.inject({
      method: 'POST',
      url: '/api/media/attachments',
      payload: {
        filename: 'no-consent.png',
        mimeType: 'image/png',
        dataBase64: pngBase64,
      },
    });
    expect(missingConsent.statusCode).toBe(403);
    expect(missingConsent.json().error).toBe('PRIVACY_CONSENT_REQUIRED');

    const upload = await app.inject({
      method: 'POST',
      url: '/api/media/attachments',
      payload: {
        filename: 'handwriting.png',
        mimeType: 'image/png',
        dataBase64: pngBase64,
        scope: 'ink_snapshot',
        kind: 'handwriting_crop',
        consent: {
          confirmed: true,
          destination: 'local_server',
          purpose: 'handwriting_crop_review',
          contentScopes: ['handwriting'],
        },
      },
    });
    expect(upload.statusCode).toBe(201);
    const body = upload.json() as { assetId: string; sha256: string; sizeBytes: number };
    expect(body.sha256).toBe(sha256Buffer(pngBytes));
    expect(body.sizeBytes).toBe(pngBytes.length);

    const full = await app.inject({ method: 'GET', url: `/api/media/assets/${body.assetId}` });
    expect(full.statusCode).toBe(200);
    expect(full.headers['content-type']).toContain('image/png');
    expect(full.headers.etag).toBe(`"${body.sha256}"`);
    expect(full.rawPayload.equals(pngBytes)).toBe(true);

    const ranged = await app.inject({
      method: 'GET',
      url: `/api/media/assets/${body.assetId}`,
      headers: { range: 'bytes=0-7' },
    });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.rawPayload.equals(pngBytes.subarray(0, 8))).toBe(true);

    const notAudio = await app.inject({ method: 'GET', url: `/api/media/audio/${body.assetId}` });
    expect(notAudio.statusCode).toBe(415);

    const list = await app.inject({ method: 'GET', url: '/api/media/attachments?scope=ink_snapshot' });
    expect(list.statusCode).toBe(200);
    expect((list.json().assets as Array<{ assetId: string }>).some((item) => item.assetId === body.assetId)).toBe(true);

    const visionRouteBytes = Buffer.concat([pngBytes, Buffer.from([1])]);
    const visionUpload = await app.inject({
      method: 'POST',
      url: '/api/media/attachments',
      payload: {
        filename: 'vision-route.png',
        mimeType: 'image/png',
        dataBase64: visionRouteBytes.toString('base64'),
        scope: 'private_upload',
        kind: 'essay_photo',
        consent: {
          confirmed: true,
          destination: 'local_server',
          purpose: 'essay_annotation',
          contentScopes: ['essay_photo'],
        },
      },
    });
    expect(visionUpload.statusCode).toBe(201);
    const visionAssetId = (visionUpload.json() as { assetId: string }).assetId;
    const visionMissingConsent = await app.inject({
      method: 'POST',
      url: '/api/media/vision/process',
      payload: {
        assetId: visionAssetId,
        destination: 'local_server',
        purpose: 'essay_annotation',
        contentScopes: ['essay_photo'],
      },
    });
    expect(visionMissingConsent.statusCode).toBe(403);
    expect(visionMissingConsent.json().error).toBe('PRIVACY_CONSENT_REQUIRED');
    const visionManual = await app.inject({
      method: 'POST',
      url: '/api/media/vision/process',
      payload: {
        assetId: visionAssetId,
        destination: 'local_server',
        purpose: 'essay_annotation',
        contentScopes: ['essay_photo'],
        consent: {
          confirmed: true,
          destination: 'local_server',
          purpose: 'essay_annotation',
          contentScopes: ['essay_photo'],
        },
      },
    });
    expect(visionManual.statusCode).toBe(200);
    expect(visionManual.json()).toMatchObject({
      status: 'manual_text_only',
      modelCalled: false,
      requiresUserReview: true,
      text: '',
      notices: [expect.stringContaining('未调用模型')],
    });
    const visionScopeMismatch = await app.inject({
      method: 'POST',
      url: '/api/media/vision/process',
      payload: {
        assetId: visionAssetId,
        destination: 'local_server',
        purpose: 'essay_annotation',
        contentScopes: ['handwriting'],
        consent: {
          confirmed: true,
          destination: 'local_server',
          purpose: 'essay_annotation',
          contentScopes: ['handwriting'],
        },
      },
    });
    expect(visionScopeMismatch.statusCode).toBe(403);
    expect(visionScopeMismatch.json().error).toBe('CONSENT_SCOPE_MISMATCH');

    const del = await app.inject({ method: 'DELETE', url: `/api/media/assets/${body.assetId}` });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toMatchObject({
      ok: true,
      assetId: body.assetId,
      status: 'deleted',
      cleanupQueued: true,
    });

    const gone = await app.inject({ method: 'GET', url: `/api/media/assets/${body.assetId}` });
    expect(gone.statusCode).toBe(404);
  });
});
