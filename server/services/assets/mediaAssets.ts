import crypto from 'node:crypto';
import type { DbClient } from '../../db/database.js';
import { loadAssetStoreConfig } from './config.js';
import { MediaAssetError } from './errors.js';
import { sha256Buffer, sha256Text } from './hash.js';
import { parsePrivacyConsent } from './privacy.js';
import type { PrivacyConsent } from './privacy.js';
import { createAssetStore } from './storage.js';
import type { AssetStorageProvider, AssetStore } from './storage.js';

export type MediaAssetScope =
  | 'official_audio'
  | 'official_pdf'
  | 'private_upload'
  | 'ink_snapshot'
  | 'ai_attachment';

export type PrivateAssetScope = 'private_upload' | 'ink_snapshot' | 'ai_attachment';
export type MediaAssetStatus = 'pending' | 'active' | 'deleting' | 'deleted';

export interface MediaAssetRecord {
  assetId: string;
  ownerUserId: string | null;
  scope: MediaAssetScope;
  paperId: string | null;
  exam: string | null;
  sha256: string;
  mimeType: string;
  sizeBytes: number;
  bucket: string;
  objectKey: string;
  storageProvider: AssetStorageProvider;
  status: MediaAssetStatus;
  refCount: number;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

interface MediaAssetRow {
  asset_id: string;
  owner_user_id: string | null;
  scope: MediaAssetScope;
  paper_id: string | null;
  exam: string | null;
  sha256: string;
  mime_type: string;
  size_bytes: number | string;
  bucket: string;
  object_key: string;
  storage_provider: AssetStorageProvider;
  status: MediaAssetStatus;
  ref_count: number | string;
  metadata_jsonb: unknown;
  created_at: Date | string;
  updated_at: Date | string;
  deleted_at: Date | string | null;
}

export interface RegisterMediaAssetInput {
  assetId?: string;
  scope: MediaAssetScope;
  ownerUserId?: string | null;
  paperId?: string | null;
  exam?: string | null;
  sha256: string;
  mimeType: string;
  sizeBytes: number;
  bucket: string;
  objectKey: string;
  storageProvider?: AssetStorageProvider;
  metadata?: Record<string, unknown>;
  refCount?: number;
  incrementExistingRefCount?: boolean;
}

export interface UploadPrivateAttachmentInput {
  ownerUserId: string;
  scope?: PrivateAssetScope;
  filename: string;
  mimeType: string;
  data: Buffer;
  consent: unknown;
  kind?: string;
  paperId?: string | null;
  metadata?: Record<string, unknown>;
  maxUploadBytes?: number;
}

const PRIVATE_SCOPES: MediaAssetScope[] = ['private_upload', 'ink_snapshot', 'ai_attachment'];
const OFFICIAL_SCOPES: MediaAssetScope[] = ['official_audio', 'official_pdf'];
const ALL_SCOPES: MediaAssetScope[] = [...OFFICIAL_SCOPES, ...PRIVATE_SCOPES];
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ASSET_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/;

export const ALLOWED_ATTACHMENT_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'text/plain',
] as const;

const EXTENSION_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
  'text/plain': 'txt',
};

export function isPrivateScope(scope: MediaAssetScope): scope is PrivateAssetScope {
  return PRIVATE_SCOPES.includes(scope);
}

export function isOfficialScope(scope: MediaAssetScope): boolean {
  return OFFICIAL_SCOPES.includes(scope);
}

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function normalizeMetadata(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through to empty metadata
    }
  }
  return {};
}

function toMediaAsset(row: MediaAssetRow): MediaAssetRecord {
  return {
    assetId: String(row.asset_id),
    ownerUserId: row.owner_user_id === null ? null : String(row.owner_user_id),
    scope: row.scope,
    paperId: row.paper_id === null ? null : String(row.paper_id),
    exam: row.exam === null ? null : String(row.exam),
    sha256: String(row.sha256),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    bucket: String(row.bucket),
    objectKey: String(row.object_key),
    storageProvider: row.storage_provider,
    status: row.status,
    refCount: Number(row.ref_count),
    metadata: normalizeMetadata(row.metadata_jsonb),
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: toIso(row.updated_at) ?? new Date(0).toISOString(),
    deletedAt: toIso(row.deleted_at),
  };
}

function validateCommonAssetInput(input: RegisterMediaAssetInput): void {
  if (!ALL_SCOPES.includes(input.scope)) {
    throw new MediaAssetError('INVALID_ASSET_SCOPE', 400);
  }
  if (!SHA256_PATTERN.test(input.sha256)) {
    throw new MediaAssetError('INVALID_ASSET_SHA256', 400);
  }
  if (!input.mimeType || input.mimeType.length > 200) {
    throw new MediaAssetError('INVALID_ASSET_MIME_TYPE', 400);
  }
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0) {
    throw new MediaAssetError('INVALID_ASSET_SIZE', 400);
  }
  if (!input.bucket || !input.objectKey || input.bucket.length > 200 || input.objectKey.length > 500) {
    throw new MediaAssetError('INVALID_ASSET_OBJECT_KEY', 400);
  }
  if (input.assetId !== undefined && !ASSET_ID_PATTERN.test(input.assetId)) {
    throw new MediaAssetError('INVALID_ASSET_ID', 400);
  }
  if (isPrivateScope(input.scope)) {
    if (!input.ownerUserId || typeof input.ownerUserId !== 'string') {
      throw new MediaAssetError('PRIVATE_ASSET_OWNER_REQUIRED', 400);
    }
  } else if (input.ownerUserId) {
    throw new MediaAssetError('OFFICIAL_ASSET_OWNER_FORBIDDEN', 400);
  }
}

export async function getMediaAssetById(db: DbClient, assetId: string): Promise<MediaAssetRecord | null> {
  if (!ASSET_ID_PATTERN.test(assetId)) return null;
  const row = await db.queryOne<MediaAssetRow>(
    `SELECT * FROM media_assets WHERE asset_id = $1`,
    [assetId],
  );
  return row ? toMediaAsset(row) : null;
}

export async function findOfficialAssetForPaper(
  db: DbClient,
  paperId: string,
  expectedSha256?: string,
): Promise<MediaAssetRecord | null> {
  const row = await db.queryOne<MediaAssetRow>(
    `SELECT *
       FROM media_assets
      WHERE scope = 'official_audio'
        AND paper_id = $1
        AND status = 'active'
        AND ($2::text IS NULL OR sha256 = $2::text)
      ORDER BY updated_at DESC
      LIMIT 1`,
    [paperId, expectedSha256 ?? null],
  );
  return row ? toMediaAsset(row) : null;
}

async function findActiveDuplicate(
  db: DbClient,
  input: RegisterMediaAssetInput,
): Promise<MediaAssetRecord | null> {
  const row = isPrivateScope(input.scope)
    ? await db.queryOne<MediaAssetRow>(
        `SELECT *
           FROM media_assets
          WHERE owner_user_id = $1
            AND scope = $2
            AND sha256 = $3
            AND status = 'active'
          FOR UPDATE`,
        [input.ownerUserId, input.scope, input.sha256],
      )
    : await db.queryOne<MediaAssetRow>(
        `SELECT *
           FROM media_assets
          WHERE scope = $1
            AND paper_id IS NOT DISTINCT FROM $2::text
            AND sha256 = $3
            AND status = 'active'
          FOR UPDATE`,
        [input.scope, input.paperId ?? null, input.sha256],
      );
  return row ? toMediaAsset(row) : null;
}

export async function registerMediaAsset(
  db: DbClient,
  input: RegisterMediaAssetInput,
): Promise<{ asset: MediaAssetRecord; created: boolean }> {
  validateCommonAssetInput(input);
  const assetId = input.assetId ?? `asset_${crypto.randomUUID()}`;
  const storageProvider = input.storageProvider ?? 'rustfs';
  const metadata = input.metadata ?? {};
  const refCount = input.refCount ?? 1;

  return db.withTransaction(async (tx) => {
    const inserted = await tx.queryOne<MediaAssetRow>(
      `INSERT INTO media_assets
         (asset_id, owner_user_id, scope, paper_id, exam, sha256, mime_type, size_bytes,
          bucket, object_key, storage_provider, status, ref_count, metadata_jsonb)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'active', $12, $13::jsonb)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [
        assetId,
        input.ownerUserId ?? null,
        input.scope,
        input.paperId ?? null,
        input.exam ?? null,
        input.sha256,
        input.mimeType,
        input.sizeBytes,
        input.bucket,
        input.objectKey,
        storageProvider,
        refCount,
        JSON.stringify(metadata),
      ],
    );
    if (inserted) return { asset: toMediaAsset(inserted), created: true };

    const existing = await findActiveDuplicate(tx, input);
    if (!existing) {
      const idConflict = await tx.queryOne<{ asset_id: string }>(
        `SELECT asset_id FROM media_assets WHERE asset_id = $1`,
        [assetId],
      );
      if (idConflict) {
        throw new MediaAssetError('ASSET_ID_CONFLICT', 409, `Asset id already exists: ${assetId}`);
      }
      throw new MediaAssetError('ASSET_REGISTER_CONFLICT', 409);
    }
    if (input.incrementExistingRefCount) {
      const updated = await tx.queryOne<MediaAssetRow>(
        `UPDATE media_assets
            SET ref_count = ref_count + 1, updated_at = NOW()
          WHERE asset_id = $1
          RETURNING *`,
        [existing.assetId],
      );
      if (updated) return { asset: toMediaAsset(updated), created: false };
    }
    return { asset: existing, created: false };
  });
}

export async function authorizeMediaAssetAccess(
  db: DbClient,
  assetId: string,
  userId: string,
  options: { requireAudio?: boolean } = {},
): Promise<MediaAssetRecord> {
  if (!userId || typeof userId !== 'string') {
    throw new MediaAssetError('AUTHENTICATION_REQUIRED', 401, 'Authentication is required.');
  }
  const asset = await getMediaAssetById(db, assetId);
  if (!asset || asset.status !== 'active') {
    throw new MediaAssetError('ASSET_NOT_FOUND', 404, 'Asset not found.');
  }
  if (isPrivateScope(asset.scope)) {
    // Cross-user private lookups are indistinguishable from missing rows.
    if (asset.ownerUserId !== userId) {
      throw new MediaAssetError('ASSET_NOT_FOUND', 404, 'Asset not found.');
    }
  } else if (!isOfficialScope(asset.scope)) {
    throw new MediaAssetError('ASSET_NOT_FOUND', 404, 'Asset not found.');
  }
  if (options.requireAudio && !asset.mimeType.toLowerCase().startsWith('audio/')) {
    throw new MediaAssetError('UNSUPPORTED_MEDIA_TYPE', 415, 'Asset is not audio.');
  }
  return asset;
}

export async function listPrivateAssetsForOwner(
  db: DbClient,
  ownerUserId: string,
  options: { scope?: PrivateAssetScope; limit?: number } = {},
): Promise<MediaAssetRecord[]> {
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const rows = options.scope
    ? await db.query<MediaAssetRow>(
        `SELECT *
           FROM media_assets
          WHERE owner_user_id = $1
            AND scope = $2
            AND status = 'active'
          ORDER BY created_at DESC, asset_id ASC
          LIMIT $3`,
        [ownerUserId, options.scope, limit],
      )
    : await db.query<MediaAssetRow>(
        `SELECT *
           FROM media_assets
          WHERE owner_user_id = $1
            AND scope = ANY($2::text[])
            AND status = 'active'
          ORDER BY created_at DESC, asset_id ASC
          LIMIT $3`,
        [ownerUserId, PRIVATE_SCOPES, limit],
      );
  return rows.map(toMediaAsset);
}

function safeKeySegment(value: string): string {
  const replaced = value.replace(/[^A-Za-z0-9_-]/g, '_');
  if (!replaced || replaced === '.' || replaced === '..') return 'user';
  return replaced.slice(0, 100);
}

function privateObjectDirectory(scope: PrivateAssetScope): string {
  if (scope === 'ink_snapshot') return 'ink-snapshots';
  if (scope === 'ai_attachment') return 'ai-attachments';
  return 'uploads';
}

export async function uploadPrivateAttachment(
  db: DbClient,
  store: AssetStore,
  input: UploadPrivateAttachmentInput,
): Promise<{ asset: MediaAssetRecord; created: boolean }> {
  if (!input.ownerUserId || typeof input.ownerUserId !== 'string') {
    throw new MediaAssetError('AUTHENTICATION_REQUIRED', 401, 'Authentication is required.');
  }
  const scope = input.scope ?? 'private_upload';
  if (!isPrivateScope(scope)) {
    throw new MediaAssetError('INVALID_ASSET_SCOPE', 400, 'Client uploads may only use private scopes.');
  }
  if (!ALLOWED_ATTACHMENT_MIME_TYPES.includes(input.mimeType as (typeof ALLOWED_ATTACHMENT_MIME_TYPES)[number])) {
    throw new MediaAssetError('UNSUPPORTED_MEDIA_TYPE', 415);
  }
  if (!input.data || input.data.length === 0) {
    throw new MediaAssetError('EMPTY_ASSET', 400);
  }
  if (input.maxUploadBytes && input.data.length > input.maxUploadBytes) {
    throw new MediaAssetError('ASSET_TOO_LARGE', 413);
  }
  const consent = parsePrivacyConsent(input.consent);
  const sha256 = sha256Buffer(input.data);
  const filename = input.filename.trim().slice(0, 200) || 'upload';

  const existing = await db.queryOne<MediaAssetRow>(
    `SELECT *
       FROM media_assets
      WHERE owner_user_id = $1
        AND scope = $2
        AND sha256 = $3
        AND status = 'active'
      LIMIT 1`,
    [input.ownerUserId, scope, sha256],
  );
  if (existing) {
    const mergedMetadata = {
      ...normalizeMetadata(existing.metadata_jsonb),
      ...(input.metadata ?? {}),
      filename,
      ...(input.kind ? { kind: input.kind } : {}),
      consent,
    };
    const updated = await db.queryOne<MediaAssetRow>(
      `UPDATE media_assets
          SET metadata_jsonb = $1::jsonb,
              paper_id = COALESCE($2::text, paper_id),
              updated_at = NOW()
        WHERE asset_id = $3
        RETURNING *`,
      [JSON.stringify(mergedMetadata), input.paperId ?? null, existing.asset_id],
    );
    if (updated) return { asset: toMediaAsset(updated), created: false };
  }

  const ext = EXTENSION_BY_MIME[input.mimeType] ?? 'bin';
  const ownerSegment = `${safeKeySegment(input.ownerUserId)}_${sha256Text(input.ownerUserId).slice(0, 12)}`;
  const objectKey = `private/${ownerSegment}/${privateObjectDirectory(scope)}/${sha256}.${ext}`;
  const metadata: Record<string, unknown> = {
    ...(input.metadata ?? {}),
    filename,
    ...(input.kind ? { kind: input.kind } : {}),
    consent,
  };

  try {
    await store.putObject(objectKey, input.data, {
      contentType: input.mimeType,
      sha256,
      metadata: { scope, owner: input.ownerUserId },
    });
  } catch (error) {
    throw new MediaAssetError('ASSET_STORAGE_ERROR', 503, 'Asset upload failed.', { cause: error });
  }

  try {
    const registered = await registerMediaAsset(db, {
      assetId: `asset_${crypto.randomUUID()}`,
      scope,
      ownerUserId: input.ownerUserId,
      paperId: input.paperId ?? null,
      sha256,
      mimeType: input.mimeType,
      sizeBytes: input.data.length,
      bucket: store.bucket,
      objectKey,
      storageProvider: store.provider,
      metadata,
      refCount: 1,
    });
    if (!registered.created && registered.asset.metadata.consent === undefined) {
      const mergedMetadata = { ...registered.asset.metadata, ...metadata };
      const updated = await db.queryOne<MediaAssetRow>(
        `UPDATE media_assets SET metadata_jsonb = $1::jsonb, updated_at = NOW()
          WHERE asset_id = $2 RETURNING *`,
        [JSON.stringify(mergedMetadata), registered.asset.assetId],
      );
      if (updated) return { asset: toMediaAsset(updated), created: false };
    }
    return registered;
  } catch (error) {
    await store.deleteObject(objectKey).catch(() => undefined);
    throw error;
  }
}

export interface AssetDeleteJobPayload {
  assetId: string;
  bucket: string;
  objectKey: string;
  sha256?: string;
}

export interface AssetDeleteJobLike {
  job_id?: number | string;
  payload_jsonb?: unknown;
  payload?: unknown;
}

export interface DeleteMediaAssetResult {
  assetId: string;
  status: 'deleted';
  cleanupQueued: boolean;
  alreadyDeleted: boolean;
}

async function enqueueAssetDeleteJob(
  tx: DbClient,
  userId: string,
  payload: AssetDeleteJobPayload,
): Promise<boolean> {
  const dedupeKey = `asset-object-delete:${payload.assetId}`;
  const inserted = await tx.queryOne<{ job_id: number | string }>(
    `INSERT INTO ai_jobs
       (queue_lane, job_type, user_id, dedupe_key, priority, max_attempts, payload_jsonb)
     VALUES ('maintenance', 'asset_object_delete', $1, $2, 40, 5, $3::jsonb)
     ON CONFLICT DO NOTHING
     RETURNING job_id`,
    [userId, dedupeKey, JSON.stringify(payload)],
  );
  if (inserted) return true;
  const existing = await tx.queryOne<{ job_id: number | string }>(
    `SELECT job_id
       FROM ai_jobs
      WHERE dedupe_key = $1
        AND status IN ('queued', 'running', 'retry_wait')
      LIMIT 1`,
    [dedupeKey],
  );
  return Boolean(existing);
}

/**
 * Deletes a private asset row logically first (making it immediately
 * unreachable through routes), then enqueues a maintenance job for the
 * RustFS object. Official assets cannot be deleted through private routes.
 */
export async function deleteMediaAsset(
  db: DbClient,
  params: { assetId: string; userId: string },
): Promise<DeleteMediaAssetResult> {
  if (!params.userId) {
    throw new MediaAssetError('AUTHENTICATION_REQUIRED', 401, 'Authentication is required.');
  }
  if (!ASSET_ID_PATTERN.test(params.assetId)) {
    throw new MediaAssetError('ASSET_NOT_FOUND', 404, 'Asset not found.');
  }
  return db.withTransaction<DeleteMediaAssetResult>(async (tx) => {
    const row = await tx.queryOne<MediaAssetRow>(
      `SELECT * FROM media_assets WHERE asset_id = $1 FOR UPDATE`,
      [params.assetId],
    );
    if (!row) throw new MediaAssetError('ASSET_NOT_FOUND', 404, 'Asset not found.');
    if (!isPrivateScope(row.scope) || row.owner_user_id !== params.userId) {
      throw new MediaAssetError('ASSET_NOT_FOUND', 404, 'Asset not found.');
    }
    if (row.status === 'deleted') {
      return { assetId: row.asset_id, status: 'deleted', cleanupQueued: false, alreadyDeleted: true };
    }
    const payload: AssetDeleteJobPayload = {
      assetId: row.asset_id,
      bucket: row.bucket,
      objectKey: row.object_key,
      sha256: row.sha256,
    };
    const cleanupQueued = await enqueueAssetDeleteJob(tx, params.userId, payload);
    await tx.execute(
      `UPDATE media_assets
          SET status = 'deleted',
              ref_count = 0,
              deleted_at = NOW(),
              updated_at = NOW()
        WHERE asset_id = $1`,
      [row.asset_id],
    );
    return {
      assetId: row.asset_id,
      status: 'deleted',
      cleanupQueued,
      alreadyDeleted: false,
    };
  });
}

function normalizeJobPayload(job: AssetDeleteJobLike): AssetDeleteJobPayload {
  let raw = job.payload_jsonb ?? job.payload;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new MediaAssetError('INVALID_ASSET_DELETE_JOB', 400);
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MediaAssetError('INVALID_ASSET_DELETE_JOB', 400);
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.objectKey !== 'string' || !record.objectKey || typeof record.assetId !== 'string') {
    throw new MediaAssetError('INVALID_ASSET_DELETE_JOB', 400);
  }
  return {
    assetId: record.assetId,
    bucket: typeof record.bucket === 'string' ? record.bucket : '',
    objectKey: record.objectKey,
    sha256: typeof record.sha256 === 'string' ? record.sha256 : undefined,
  };
}

/**
 * Backend tutor/jobs maintenance branch calls this as
 * `handleAssetObjectDeleteJob(db, job)` with the full JobRow. Object deletion
 * happens here; the surrounding job runner records success/retry state.
 */
export async function handleAssetObjectDeleteJob(
  db: DbClient,
  job: AssetDeleteJobLike,
  options: { env?: NodeJS.ProcessEnv; store?: AssetStore | null } = {},
): Promise<void> {
  void db;
  const payload = normalizeJobPayload(job);
  const store =
    options.store !== undefined
      ? options.store
      : createAssetStore(loadAssetStoreConfig(options.env ?? process.env));
  if (!store) {
    throw new MediaAssetError('ASSET_STORAGE_NOT_CONFIGURED', 503, 'Asset storage is not configured.');
  }
  if (payload.bucket && store.bucket && payload.bucket !== store.bucket) {
    throw new MediaAssetError(
      'ASSET_BUCKET_MISMATCH',
      503,
      `Asset delete job targets bucket ${payload.bucket}, but runtime store is ${store.bucket}.`,
    );
  }
  await store.deleteObject(payload.objectKey);
}

export interface AssetCleanupResult {
  jobId: number;
  status: 'succeeded' | 'retry_wait' | 'dead';
  error?: string;
}

export async function processAssetCleanupJobs(
  db: DbClient,
  options: {
    env?: NodeJS.ProcessEnv;
    store?: AssetStore | null;
    limit?: number;
    owner?: string;
  } = {},
): Promise<{ processed: number; results: AssetCleanupResult[] }> {
  const store =
    options.store !== undefined
      ? options.store
      : createAssetStore(loadAssetStoreConfig(options.env ?? process.env));
  if (!store) {
    throw new MediaAssetError('ASSET_STORAGE_NOT_CONFIGURED', 503, 'Asset storage is not configured.');
  }
  const limit = Math.min(100, Math.max(1, options.limit ?? 10));
  const owner = options.owner ?? `asset-gc-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const jobs = await db.withTransaction(async (tx) =>
    tx.query<{
      job_id: number | string;
      attempts: number | string;
      max_attempts: number | string;
      payload_jsonb: unknown;
    }>(
      `WITH candidate AS (
         SELECT job_id
           FROM ai_jobs
          WHERE queue_lane = 'maintenance'
            AND job_type = 'asset_object_delete'
            AND status IN ('queued', 'retry_wait')
            AND run_after <= NOW()
          ORDER BY priority DESC, run_after ASC, job_id ASC
          LIMIT $1
          FOR UPDATE SKIP LOCKED
       )
       UPDATE ai_jobs j
          SET status = 'running',
              lease_owner = $2,
              lease_until = NOW() + INTERVAL '60 seconds',
              attempts = j.attempts + 1,
              updated_at = NOW()
         FROM candidate c
        WHERE j.job_id = c.job_id
       RETURNING j.job_id, j.attempts, j.max_attempts, j.payload_jsonb`,
      [limit, owner],
    ),
  );

  const results: AssetCleanupResult[] = [];
  for (const job of jobs) {
    const jobId = Number(job.job_id);
    try {
      await handleAssetObjectDeleteJob(db, job, { store });
      await db.execute(
        `UPDATE ai_jobs
            SET status = 'succeeded',
                progress_pct = 100,
                lease_owner = NULL,
                lease_until = NULL,
                last_error = NULL,
                updated_at = NOW()
          WHERE job_id = $1 AND lease_owner = $2 AND status = 'running'`,
        [jobId, owner],
      );
      results.push({ jobId, status: 'succeeded' });
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
      const dead = Number(job.attempts) >= Number(job.max_attempts);
      const nextStatus = dead ? 'dead' : 'retry_wait';
      await db.execute(
        `UPDATE ai_jobs
            SET status = $3,
                lease_owner = NULL,
                lease_until = NULL,
                last_error = $4,
                run_after = CASE WHEN $3 = 'retry_wait' THEN NOW() + INTERVAL '30 seconds' ELSE run_after END,
                updated_at = NOW()
          WHERE job_id = $1 AND lease_owner = $2 AND status = 'running'`,
        [jobId, owner, nextStatus, message],
      );
      results.push({ jobId, status: nextStatus, error: message });
    }
  }
  return { processed: results.length, results };
}

export function attachmentConsentFromAsset(asset: MediaAssetRecord): PrivacyConsent | null {
  const raw = asset.metadata.consent;
  if (!raw) return null;
  try {
    return parsePrivacyConsent(raw);
  } catch {
    return null;
  }
}
