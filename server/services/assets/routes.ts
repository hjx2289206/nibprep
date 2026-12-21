import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getRequestAuth } from '../../auth/index.js';
import { currentUserId } from '../../auth/identity.js';
import type { DbClient } from '../../db/database.js';
import {
  officialAudio,
  trackHashAsync,
} from '../officialAudio.js';
import { MediaAssetError } from './errors.js';
import { sendAssetStream, type AssetStreamSource } from './http.js';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  authorizeMediaAssetAccess,
  deleteMediaAsset,
  listPrivateAssetsForOwner,
  uploadPrivateAttachment,
} from './mediaAssets.js';
import type { MediaAssetRecord, PrivateAssetScope } from './mediaAssets.js';
import { parsePrivacyConsent } from './privacy.js';
import { createAssetRuntime, type AssetRuntime } from './runtime.js';
import {
  processVisionRequest,
  type VisionModelTransportFn,
} from './vision.js';

const assetIdSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/);
const PRIVATE_LIST_SCOPES = ['private_upload', 'ink_snapshot', 'ai_attachment'] as const;

const uploadBodySchema = z
  .object({
    filename: z.string().trim().min(1).max(200),
    mimeType: z.enum(ALLOWED_ATTACHMENT_MIME_TYPES),
    dataBase64: z.string().min(1),
    scope: z.enum(['private_upload', 'ink_snapshot']).optional(),
    paperId: z.string().trim().min(1).max(160).optional(),
    kind: z.string().trim().min(1).max(80).optional(),
    consent: z.unknown(),
  })
  .strict();

const visionProcessBodySchema = z
  .object({
    assetId: assetIdSchema,
    destination: z.enum(['local_server', 'external_cloud']),
    purpose: z.string().trim().min(1).max(200),
    contentScopes: z.array(z.string().trim().min(1).max(80)).min(1).max(10),
    consent: z.unknown(),
    paperId: z.string().trim().min(1).max(160).nullable().optional(),
    attemptId: z.string().trim().min(1).max(160).nullable().optional(),
  })
  .strict();

const listQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    scope: z.enum(PRIVATE_LIST_SCOPES).optional(),
  })
  .strict();

function requestUserId(req: FastifyRequest): string | null {
  const auth = getRequestAuth(req);
  if (auth?.userId) return auth.userId;
  try {
    return currentUserId();
  } catch {
    return null;
  }
}

function sendRouteError(req: FastifyRequest, reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof MediaAssetError) {
    return reply.code(error.statusCode).send({ error: error.code, message: error.message });
  }
  req.log.error(error);
  return reply.code(500).send({ error: 'INTERNAL_ERROR' });
}

function decodeBase64Strict(raw: string): Buffer {
  const compact = raw.replace(/\s+/g, '');
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new MediaAssetError('INVALID_BASE64', 400, 'dataBase64 must be standard base64.');
  }
  const stripped = compact.replace(/=+$/, '');
  if (stripped.length % 4 === 1) {
    throw new MediaAssetError('INVALID_BASE64', 400, 'dataBase64 must be standard base64.');
  }
  const padded = stripped + '='.repeat((4 - (stripped.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

function estimateBase64Bytes(raw: string): number {
  const compact = raw.replace(/\s+/g, '');
  const stripped = compact.replace(/=+$/, '');
  return Math.floor((stripped.length * 3) / 4);
}

function filenameForAsset(asset: MediaAssetRecord): string {
  const fromMetadata = asset.metadata.filename;
  if (typeof fromMetadata === 'string' && fromMetadata.trim()) return fromMetadata.trim();
  return asset.assetId;
}

function uploadDto(asset: MediaAssetRecord) {
  return {
    assetId: asset.assetId,
    scope: asset.scope,
    ownerUserId: asset.ownerUserId,
    mimeType: asset.mimeType,
    sizeBytes: asset.sizeBytes,
    sha256: asset.sha256,
    filename: filenameForAsset(asset),
    status: asset.status,
    createdAt: asset.createdAt,
  };
}

function listDto(asset: MediaAssetRecord) {
  return {
    assetId: asset.assetId,
    scope: asset.scope,
    ownerUserId: asset.ownerUserId,
    mimeType: asset.mimeType,
    sizeBytes: asset.sizeBytes,
    sha256: asset.sha256,
    filename: filenameForAsset(asset),
    kind: typeof asset.metadata.kind === 'string' ? asset.metadata.kind : null,
    paperId: asset.paperId,
    status: asset.status,
    createdAt: asset.createdAt,
  };
}

async function resolveAssetSource(
  asset: MediaAssetRecord,
  env: NodeJS.ProcessEnv,
  store: AssetRuntime['store'],
): Promise<AssetStreamSource> {
  const storeMatches = Boolean(
    store &&
      store.provider === asset.storageProvider &&
      store.bucket === asset.bucket,
  );
  const matchingLocalTrack = async (): Promise<{ file: string; size: number } | undefined> => {
    if (asset.scope !== 'official_audio' || !asset.paperId) return undefined;
    const local = officialAudio(asset.paperId, env);
    if (!local) return undefined;
    return (await trackHashAsync(local)) === asset.sha256 ? { file: local.file, size: local.size } : undefined;
  };

  if (storeMatches && store) {
    const local = await matchingLocalTrack();
    return {
      sha256: asset.sha256,
      sizeBytes: asset.sizeBytes,
      mimeType: asset.mimeType,
      localFile: local && asset.sizeBytes === local.size ? local.file : undefined,
      remote: { store, bucket: asset.bucket, objectKey: asset.objectKey },
    };
  }

  if (asset.scope === 'official_audio') {
    const local = await matchingLocalTrack();
    if (local) {
      return {
        sha256: asset.sha256,
        sizeBytes: asset.sizeBytes,
        mimeType: asset.mimeType,
        localFile: local.file,
      };
    }
  }

  throw new MediaAssetError('ASSET_STORAGE_UNAVAILABLE', 503, 'Asset storage is unavailable.');
}

export interface RegisterAssetRoutesOptions {
  runtime?: AssetRuntime;
  manageLifecycle?: boolean;
  /** Test-only adapter for the resident vision model transport. */
  visionTransport?: VisionModelTransportFn;
}

export function registerAssetRoutes(
  app: FastifyInstance,
  db: DbClient,
  env: NodeJS.ProcessEnv = process.env,
  options: RegisterAssetRoutesOptions = {},
): void {
  const runtime = options.runtime ?? createAssetRuntime(env);
  const store = runtime.store;
  const maxUploadBytes = runtime.config.maxUploadBytes;
  const manageLifecycle = options.manageLifecycle ?? !options.runtime;
  if (manageLifecycle) {
    app.addHook('onClose', async () => {
      await store?.close?.();
    });
  }

  app.post(
    '/api/media/attachments',
    { bodyLimit: Math.ceil(maxUploadBytes * 1.5) + 64 * 1024 },
    async (req, reply) => {
      const rawBody = req.body;
      const rawObject =
        rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : null;
      // Consent is checked before schema/bytes handling so an unconfirmed
      // upload can never reach storage or the database.
      let consent: ReturnType<typeof parsePrivacyConsent>;
      try {
        consent = parsePrivacyConsent(rawObject?.consent);
      } catch (error) {
        return sendRouteError(req, reply, error);
      }
      const parsed = uploadBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
      }
      const userId = requestUserId(req);
      if (!userId) {
        return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      }
      if (!store) {
        return reply.code(503).send({ error: 'ASSET_STORAGE_NOT_CONFIGURED' });
      }
      const estimated = estimateBase64Bytes(parsed.data.dataBase64);
      if (estimated > maxUploadBytes) {
        return reply.code(413).send({ error: 'ASSET_TOO_LARGE' });
      }
      try {
        const data = decodeBase64Strict(parsed.data.dataBase64);
        if (data.length === 0) {
          return reply.code(400).send({ error: 'EMPTY_ASSET' });
        }
        if (data.length > maxUploadBytes) {
          return reply.code(413).send({ error: 'ASSET_TOO_LARGE' });
        }
        const result = await uploadPrivateAttachment(db, store, {
          ownerUserId: userId,
          scope: parsed.data.scope ?? 'private_upload',
          filename: parsed.data.filename,
          mimeType: parsed.data.mimeType,
          data,
          consent,
          kind: parsed.data.kind,
          paperId: parsed.data.paperId ?? null,
          maxUploadBytes,
        });
        return reply.code(201).send(uploadDto(result.asset));
      } catch (error) {
        return sendRouteError(req, reply, error);
      }
    },
  );

  app.get('/api/media/attachments', async (req, reply) => {
    const userId = requestUserId(req);
    if (!userId) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
    const parsed = listQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_QUERY', details: parsed.error.issues });
    }
    try {
      const assets = await listPrivateAssetsForOwner(db, userId, {
        scope: parsed.data.scope as PrivateAssetScope | undefined,
        limit: parsed.data.limit,
      });
      return { assets: assets.map(listDto) };
    } catch (error) {
      return sendRouteError(req, reply, error);
    }
  });

  const streamAssetById = async (
    req: FastifyRequest,
    reply: FastifyReply,
    options: { requireAudio: boolean; allowDownload: boolean },
  ): Promise<FastifyReply> => {
    const userId = requestUserId(req);
    if (!userId) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
    const { assetId } = req.params as { assetId: string };
    const parsedId = assetIdSchema.safeParse(assetId);
    if (!parsedId.success) {
      return reply.code(404).send({ error: 'ASSET_NOT_FOUND' });
    }
    try {
      const asset = await authorizeMediaAssetAccess(db, parsedId.data, userId, {
        requireAudio: options.requireAudio,
      });
      const source = await resolveAssetSource(asset, env, store);
      const query = req.query as Record<string, unknown>;
      const downloadFileName =
        options.allowDownload && query.download === '1' ? filenameForAsset(asset) : null;
      return await sendAssetStream(req, reply, source, {
        cacheControl: 'private, no-cache',
        notFoundError: 'ASSET_NOT_FOUND',
        unavailableError: 'ASSET_STORAGE_UNAVAILABLE',
        downloadFileName,
        noSniff: true,
      });
    } catch (error) {
      return sendRouteError(req, reply, error);
    }
  };

  app.get('/api/media/assets/:assetId', async (req, reply) =>
    streamAssetById(req, reply, { requireAudio: false, allowDownload: true }),
  );

  app.get('/api/media/audio/:assetId', async (req, reply) =>
    streamAssetById(req, reply, { requireAudio: true, allowDownload: false }),
  );

  app.post('/api/media/vision/process', async (req, reply) => {
    const rawBody = req.body;
    const rawObject =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : null;
    // Per-call consent is required before any asset/model work.
    try {
      parsePrivacyConsent(rawObject?.consent);
    } catch (error) {
      return sendRouteError(req, reply, error);
    }
    const parsed = visionProcessBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_BODY', details: parsed.error.issues });
    }
    const userId = requestUserId(req);
    if (!userId) return reply.code(401).send({ error: 'AUTH_REQUIRED' });

    const controller = new AbortController();
    const onAborted = () => controller.abort();
    req.raw.once('aborted', onAborted);
    try {
      const result = await processVisionRequest(
        db,
        {
          userId,
          assetId: parsed.data.assetId,
          destination: parsed.data.destination,
          purpose: parsed.data.purpose,
          contentScopes: parsed.data.contentScopes,
          consent: parsed.data.consent,
          paperId: parsed.data.paperId ?? null,
          attemptId: parsed.data.attemptId ?? null,
        },
        {
          env,
          store: store ?? null,
          signal: controller.signal,
          modelTransport: options.visionTransport,
        },
      );
      return reply.code(result.statusCode).send(result.body);
    } catch (error) {
      req.log.error(error);
      return reply.code(500).send({ error: 'INTERNAL_ERROR' });
    } finally {
      req.raw.off('aborted', onAborted);
    }
  });

  app.delete('/api/media/assets/:assetId', async (req, reply) => {
    const userId = requestUserId(req);
    if (!userId) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
    const { assetId } = req.params as { assetId: string };
    const parsedId = assetIdSchema.safeParse(assetId);
    if (!parsedId.success) {
      return reply.code(404).send({ error: 'ASSET_NOT_FOUND' });
    }
    try {
      const result = await deleteMediaAsset(db, { assetId: parsedId.data, userId });
      return reply.code(200).send({
        ok: true,
        assetId: result.assetId,
        status: result.status,
        cleanupQueued: result.cleanupQueued,
      });
    } catch (error) {
      return sendRouteError(req, reply, error);
    }
  });
}
