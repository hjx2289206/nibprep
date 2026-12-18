import crypto from 'node:crypto';
import { z } from 'zod';
import type { DbClient } from '../../db/database.js';
import { hasInProgressExam } from '../tutor/examLock.js';
import {
  resolveVisionModelConfig,
  transportVisionPrompt,
} from '../tutor/modelTransport.js';
import { MediaAssetError } from './errors.js';
import { sha256Buffer } from './hash.js';
import {
  authorizeMediaAssetAccess,
  type MediaAssetRecord,
} from './mediaAssets.js';
import {
  assertVisionProcessingAllowed,
  parsePrivacyConsent,
  readStoredConsent,
  VISION_BOUNDARY_VERSION,
  type PrivacyConsent,
  type PrivacyDestination,
} from './privacy.js';
import type { AssetObjectStream, AssetStore } from './storage.js';

export interface VisionProcessInput {
  userId: string;
  assetId: string;
  destination: PrivacyDestination;
  purpose: string;
  contentScopes: string[];
  consent: unknown;
  paperId?: string | null;
  attemptId?: string | null;
}

export type VisionModelTransportFn = (invocation: {
  model: string;
  modelAlias: string;
  system?: string;
  prompt: string;
  images: Array<{ mimeType: string; base64: string }>;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}) => Promise<{
  text: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  finishReason?: string;
}>;

export interface VisionProcessDeps {
  env?: NodeJS.ProcessEnv;
  store?: AssetStore | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxImageBytes?: number;
  requestId?: string;
  /** Test-only adapter forwarded to modelTransport; default adapter is real local HTTP. */
  modelTransport?: VisionModelTransportFn;
}

export interface VisionProcessResult {
  statusCode: number;
  body: Record<string, unknown>;
}

export interface VisionAnnotationDraft {
  id: string;
  label: string;
  severity?: 'info' | 'warning' | 'error';
  text: string;
  anchor?: Record<string, unknown>;
}

const EXAM_LOCKED_NOTICE = '模考进行中，全账号禁止使用 AI、查词与检索。';
const REVIEW_ONLY_NOTICE = '模型结果仅为待核对草稿，未写入原墨迹、答题或正式素材；请本人确认后再使用。';
const MANUAL_MODEL_UNAVAILABLE_NOTICE = '未检测到可用本地视觉模型，未调用模型。请仅使用手动确认文本；系统不会伪造识别结果。';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const IMAGE_MIME_TYPES: Record<string, true> = {
  'image/png': true,
  'image/jpeg': true,
  'image/webp': true,
};

const VisionAnnotationRawSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  label: z.string().trim().min(1).max(120),
  severity: z.enum(['info', 'warning', 'error']).optional(),
  text: z.string().trim().min(1).max(4000),
  anchor: z.record(z.string(), z.unknown()).optional(),
});

const VisionStructuredOutputSchema = z.object({
  text: z.string().max(20_000).optional(),
  annotations: z.array(VisionAnnotationRawSchema).max(100).optional(),
});

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function errorResult(statusCode: number, error: string, message?: string): VisionProcessResult {
  return {
    statusCode,
    body: { error, ...(message ? { message } : {}) },
  };
}

function examLockedResult(): VisionProcessResult {
  return {
    statusCode: 423,
    body: {
      error: 'EXAM_IN_PROGRESS_LOCKED',
      status: 'exam_locked',
      modelCalled: false,
      requiresUserReview: true,
      text: '',
      notices: [EXAM_LOCKED_NOTICE],
    },
  };
}

function commonOutcomeFields(input: {
  assetId: string;
  destination: PrivacyDestination;
  purpose: string;
  contentScopes: string[];
}, requestId: string): Record<string, unknown> {
  return {
    assetId: input.assetId,
    destination: input.destination,
    purpose: input.purpose,
    contentScopes: input.contentScopes,
    requestId,
    requiresUserReview: true,
    applied: false,
  };
}

function manualResult(
  input: VisionProcessInput,
  requestId: string,
  notice: string,
  modelAttempted = false,
): VisionProcessResult {
  return {
    statusCode: 200,
    body: {
      ...commonOutcomeFields(input, requestId),
      status: 'manual_text_only',
      modelCalled: false,
      modelAttempted,
      text: '',
      annotations: [],
      notices: [notice],
      reason: 'VISION_MODEL_UNAVAILABLE',
    },
  };
}

function degradedResult(
  input: VisionProcessInput,
  requestId: string,
  reason: 'MODEL_TIMEOUT' | 'MODEL_ERROR',
  notice: string,
  modelAttempted = true,
): VisionProcessResult {
  return {
    statusCode: 200,
    body: {
      ...commonOutcomeFields(input, requestId),
      status: 'degraded',
      modelCalled: false,
      modelAttempted,
      text: '',
      annotations: [],
      notices: [notice],
      reason,
    },
  };
}

function mapAssetError(error: unknown): VisionProcessResult {
  if (error instanceof MediaAssetError) {
    if (error.code === 'EXAM_IN_PROGRESS_LOCKED' || error.code === 'EXAM_MODE_AI_BLOCKED') {
      return examLockedResult();
    }
    if (error.code === 'CONSENT_SCOPE_MISMATCH' || error.code === 'PRIVACY_CONSENT_SCOPE_MISMATCH') {
      return errorResult(403, 'CONSENT_SCOPE_MISMATCH', '本次内容范围超出上传时的明确同意范围，请重新上传并确认。');
    }
    if (error.code === 'PRIVACY_CONSENT_DESTINATION_MISMATCH') {
      return errorResult(403, 'PRIVACY_CONSENT_REQUIRED', '本次目的地的明确同意与请求不一致。');
    }
    if (error.code === 'ASSET_NOT_FOUND') return errorResult(404, 'ASSET_NOT_FOUND');
    return errorResult(error.statusCode, error.code, error.message);
  }
  throw error;
}

async function writeVisionAudit(
  db: DbClient,
  params: {
    action: string;
    userId: string;
    assetId: string;
    metadata: Record<string, unknown>;
  },
): Promise<void> {
  await db.execute(
    `INSERT INTO audit_logs
       (actor_user_id, action, target_type, target_id, metadata_jsonb)
     VALUES ($1, $2, 'media_asset', $3, $4::jsonb)`,
    [params.userId, params.action, params.assetId, JSON.stringify(params.metadata)],
  );
}

async function loadVisionImage(
  store: AssetStore | null | undefined,
  asset: MediaAssetRecord,
  maxImageBytes: number,
): Promise<Buffer> {
  const mime = asset.mimeType.toLowerCase();
  if (!IMAGE_MIME_TYPES[mime]) {
    throw new MediaAssetError('UNSUPPORTED_MEDIA_TYPE', 415, 'Vision 仅支持 PNG/JPEG/WebP 图片附件。');
  }
  if (asset.sizeBytes > maxImageBytes) {
    throw new MediaAssetError('ASSET_TOO_LARGE', 413, '图片附件超过视觉处理大小上限。');
  }
  if (!store || store.provider !== asset.storageProvider || store.bucket !== asset.bucket) {
    throw new MediaAssetError('ASSET_STORAGE_UNAVAILABLE', 503, '附件存储当前不可用。');
  }
  let object: AssetObjectStream | null;
  try {
    object = await store.getObject(asset.objectKey);
  } catch (error) {
    throw new MediaAssetError('ASSET_STORAGE_UNAVAILABLE', 503, '无法读取附件内容。', { cause: error });
  }
  if (!object) {
    throw new MediaAssetError('ASSET_STORAGE_UNAVAILABLE', 503, '附件对象不存在或不可读。');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of object.stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxImageBytes) {
        object.stream.destroy();
        throw new MediaAssetError('ASSET_TOO_LARGE', 413, '图片附件超过视觉处理大小上限。');
      }
      chunks.push(buffer);
    }
  } finally {
    // If the loop threw early, ensure the source stream is released.
    if (!object.stream.destroyed) object.stream.destroy();
  }
  const data = Buffer.concat(chunks, total);
  if (data.length !== asset.sizeBytes || sha256Buffer(data) !== asset.sha256) {
    throw new MediaAssetError('ASSET_INTEGRITY_MISMATCH', 503, '附件内容校验失败。');
  }
  if (data.length === 0) {
    throw new MediaAssetError('ASSET_TOO_LARGE', 413, '图片附件为空。');
  }
  return data;
}

function buildVisionSystemPrompt(): string {
  return [
    '你是 InkPrep 的家庭学习视觉模型，只能生成待用户本人核对的草稿。',
    '只输出一个 JSON 对象，不要输出 Markdown 代码块或额外解释，格式为：',
    '{"text":"待核对的文本草稿","annotations":[{"id":"可选","label":"简短标签","severity":"info|warning|error","text":"批注内容","anchor":{"可选":"位置信息"}}]}',
    'annotations 可选；text 必须是草稿而非已确认答案。',
    '严禁修改、覆盖或声称修改原墨迹、答题卡、官方素材或审核状态；严禁把结果标记为官方或已审核。',
  ].join('\n');
}

function buildVisionUserPrompt(purpose: string, contentScopes: string[]): string {
  return [
    `本次用途：${purpose}`,
    `本次已确认内容范围：${contentScopes.join(', ')}`,
    '请识别图片中可见的手写/文本内容，按系统格式返回待本人核对的 text 与可选 annotations。',
  ].join('\n');
}

function parseVisionModelText(rawText: string): { text: string; annotations: VisionAnnotationDraft[]; structured: boolean } {
  const trimmed = rawText.trim();
  if (!trimmed) return { text: '', annotations: [], structured: false };
  let candidate: unknown;
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const jsonSlice = trimmed.slice(start, end + 1);
    try {
      candidate = JSON.parse(jsonSlice);
    } catch {
      candidate = undefined;
    }
  } else {
    candidate = undefined;
  }
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    const parsed = VisionStructuredOutputSchema.safeParse(candidate);
    if (parsed.success) {
      const annotations: VisionAnnotationDraft[] = (parsed.data.annotations ?? []).map((item, index) => ({
        id: item.id !== undefined && String(item.id).trim() ? String(item.id).trim() : `ann_${index + 1}`,
        label: item.label,
        ...(item.severity ? { severity: item.severity } : {}),
        text: item.text,
        ...(item.anchor ? { anchor: item.anchor } : {}),
      }));
      const text = parsed.data.text?.trim() ?? '';
      if (text || annotations.length > 0) {
        return { text: text.slice(0, 20_000), annotations, structured: true };
      }
    }
  }
  // Non-structured model output is still only a draft; never pretend it is verified.
  return { text: trimmed.slice(0, 20_000), annotations: [], structured: false };
}

async function invokeTransportWithTimeout(params: {
  db: DbClient;
  env: NodeJS.ProcessEnv;
  request: {
    authorization: {
      allowed: true;
      version: typeof VISION_BOUNDARY_VERSION;
      assetId: string;
      ownerUserId: string;
      destination: 'local_server';
      purpose: string;
      contentScopes: string[];
      requestId: string;
      note?: string;
    };
    images: Array<{ mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; base64: string }>;
    prompt: string;
    system: string;
    maxOutputTokens: number;
  };
  transport?: VisionModelTransportFn;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ text: string; modelAlias: string; usage: { inputTokens: number; outputTokens: number; totalTokens: number }; finishReason: string }> {
  const timeoutError = Object.assign(new Error('Vision model timeout'), {
    name: 'AbortError',
    code: 'VISION_TIMEOUT',
  });
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => {
    controller.abort(Object.assign(new Error('Vision aborted'), { name: 'AbortError', code: 'VISION_ABORTED' }));
  };
  if (params.signal) {
    if (params.signal.aborted) throw timeoutError;
    params.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(timeoutError);
  }, Math.max(1, params.timeoutMs));

  const timeoutPromise = new Promise<never>((_, reject) => {
    const onAbort = () => {
      const reason = controller.signal.reason as { code?: string; name?: string } | undefined;
      reject(
        timedOut
          ? timeoutError
          : Object.assign(new Error('Vision aborted'), {
              name: 'AbortError',
              code: reason?.code ?? 'VISION_ABORTED',
            }),
      );
    };
    if (controller.signal.aborted) onAbort();
    else controller.signal.addEventListener('abort', onAbort, { once: true });
  });

  const invocation = transportVisionPrompt(
    params.db,
    params.request,
    {
      env: params.env,
      signal: controller.signal,
      timeoutMs: params.timeoutMs,
      transport: params.transport,
    },
  );
  invocation.catch(() => undefined);
  try {
    const result = await Promise.race([invocation, timeoutPromise]);
    const usage = result.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    return {
      text: typeof result.text === 'string' ? result.text : '',
      modelAlias: result.modelAlias,
      usage: {
        inputTokens: Number(usage.inputTokens ?? 0) || 0,
        outputTokens: Number(usage.outputTokens ?? 0) || 0,
        totalTokens: Number(usage.totalTokens ?? 0) || 0,
      },
      finishReason: result.finishReason,
    };
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener('abort', onExternalAbort);
  }
}

function transportErrorResult(
  error: unknown,
  input: VisionProcessInput,
  requestId: string,
): VisionProcessResult {
  const err = error as { code?: string; name?: string; statusCode?: number } | undefined;
  const code = typeof err?.code === 'string' ? err.code : '';
  if (code === 'EXAM_IN_PROGRESS_LOCKED' || code === 'EXAM_MODE_AI_BLOCKED') {
    return examLockedResult();
  }
  if (code === 'VISION_NOT_AUTHORIZED') {
    return errorResult(403, 'VISION_NOT_AUTHORIZED', '视觉处理授权校验未通过。');
  }
  if (code === 'VISION_INVALID_INPUT') {
    return errorResult(400, 'VISION_INVALID_INPUT', '视觉模型输入无效。');
  }
  if (code === 'VISION_TRANSPORT_DISABLED' || code === 'MODEL_ENDPOINT_NOT_LOCAL') {
    return manualResult(input, requestId, MANUAL_MODEL_UNAVAILABLE_NOTICE, false);
  }
  if (code === 'VISION_TIMEOUT' || (err?.name === 'AbortError' && code !== 'VISION_ABORTED')) {
    return degradedResult(
      input,
      requestId,
      'MODEL_TIMEOUT',
      '本地视觉模型处理超时，未获得可用结果；请稍后重试或手动核对/输入文本。',
      true,
    );
  }
  if (code === 'LOCAL_GPU_BUSY') {
    return degradedResult(
      input,
      requestId,
      'MODEL_ERROR',
      '本地 GPU 正忙，未获得可用结果；请稍后重试或手动核对/输入文本。',
      true,
    );
  }
  return degradedResult(
    input,
    requestId,
    'MODEL_ERROR',
    '本地视觉模型处理失败，未获得可用结果；请手动核对/输入文本。',
    true,
  );
}

/**
 * Optional resident-home vision processing.
 *
 * Order of checks is security-relevant: owner/revocation/asset state, explicit
 * per-call consent within upload-confirmed scopes, exam lock, model
 * availability, then transport. The transport performs its own GPU lease and
 * exam-lock rechecks; after it returns we re-verify exam lock, owner, asset
 * status and consent and discard the draft if anything was revoked/changed.
 * This function never writes ink_strokes, answers, papers or review states.
 */
export async function processVisionRequest(
  db: DbClient,
  input: VisionProcessInput,
  deps: VisionProcessDeps = {},
): Promise<VisionProcessResult> {
  const env = deps.env ?? process.env;
  const userId = typeof input.userId === 'string' ? input.userId.trim() : '';
  if (!userId) return errorResult(401, 'AUTH_REQUIRED');
  const requestId = deps.requestId ?? `vis_${crypto.randomUUID()}`;

  let consent: PrivacyConsent;
  try {
    consent = parsePrivacyConsent(input.consent);
  } catch (error) {
    if (error instanceof MediaAssetError) return errorResult(error.statusCode, error.code);
    throw error;
  }

  const destination = input.destination;
  const purpose = typeof input.purpose === 'string' ? input.purpose.trim() : '';
  const contentScopes = Array.isArray(input.contentScopes)
    ? [...new Set(input.contentScopes.filter((scope): scope is string => typeof scope === 'string').map((scope) => scope.trim()).filter(Boolean))]
    : [];
  if (
    (destination !== 'local_server' && destination !== 'external_cloud') ||
    !purpose ||
    purpose.length > 200 ||
    contentScopes.length === 0
  ) {
    return errorResult(400, 'INVALID_VISION_REQUEST', '图像视觉请求字段无效。');
  }
  if (consent.destination !== destination || consent.purpose !== purpose) {
    return errorResult(403, 'PRIVACY_CONSENT_REQUIRED', '本次同意字段与请求不一致。');
  }
  if (contentScopes.some((scope) => !consent.contentScopes.includes(scope))) {
    return errorResult(403, 'PRIVACY_CONSENT_REQUIRED', '本次请求的内容范围未被本次同意覆盖。');
  }

  if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(input.assetId)) {
    return errorResult(404, 'ASSET_NOT_FOUND');
  }

  let asset: MediaAssetRecord;
  try {
    asset = await authorizeMediaAssetAccess(db, input.assetId, userId);
  } catch (error) {
    return mapAssetError(error);
  }

  if (await hasInProgressExam(db, userId)) {
    return examLockedResult();
  }

  const storedConsent = readStoredConsent(asset.metadata);
  if (!storedConsent) {
    return errorResult(403, 'PRIVACY_CONSENT_REQUIRED', '附件缺少上传时的明确同意记录。');
  }
  if (contentScopes.some((scope) => !storedConsent.contentScopes.includes(scope))) {
    return errorResult(403, 'CONSENT_SCOPE_MISMATCH', '本次内容范围超出上传时的明确同意范围，请重新上传并确认。');
  }

  try {
    assertVisionProcessingAllowed({
      asset,
      userId,
      destination,
      purpose,
      contentScopes,
      consent,
    });
  } catch (error) {
    return mapAssetError(error);
  }

  await writeVisionAudit(db, {
    action: 'vision.consent.confirm',
    userId,
    assetId: asset.assetId,
    metadata: {
      requestId,
      destination,
      purpose,
      contentScopes,
      previousUploadDestination: storedConsent.destination,
      destinationChanged: storedConsent.destination !== destination,
      paperId: input.paperId ?? null,
      attemptId: input.attemptId ?? null,
    },
  });

  // Resident home vision transport only accepts local_server. Never call a
  // remote/cloud model just because the user picked external_cloud.
  if (destination !== 'local_server') {
    return manualResult(
      { ...input, destination, purpose, contentScopes },
      requestId,
      '当前仅支持已驻留家庭本地视觉模型；外部云端视觉处理未启用，未调用模型；请手动核对并输入文本。',
      false,
    );
  }

  let config: ReturnType<typeof resolveVisionModelConfig>;
  try {
    config = resolveVisionModelConfig(env);
  } catch {
    return manualResult(
      { ...input, destination, purpose, contentScopes },
      requestId,
      MANUAL_MODEL_UNAVAILABLE_NOTICE,
      false,
    );
  }
  if (!config || !config.enabled || !config.supportsVision) {
    return manualResult(
      { ...input, destination, purpose, contentScopes },
      requestId,
      MANUAL_MODEL_UNAVAILABLE_NOTICE,
      false,
    );
  }

  if (!IMAGE_MIME_TYPES[asset.mimeType.toLowerCase()]) {
    return errorResult(415, 'UNSUPPORTED_MEDIA_TYPE', 'Vision 仅支持 PNG/JPEG/WebP 图片附件。');
  }

  const timeoutMs = positiveInt(
    env.INKPREP_VISION_TIMEOUT_MS,
    deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  const maxImageBytes = deps.maxImageBytes ?? positiveInt(env.INKPREP_VISION_MAX_IMAGE_BYTES, DEFAULT_MAX_IMAGE_BYTES);

  let imageBytes: Buffer;
  try {
    imageBytes = await loadVisionImage(deps.store, asset, maxImageBytes);
  } catch (error) {
    if (error instanceof MediaAssetError) {
      return errorResult(error.statusCode, error.code, error.message);
    }
    throw error;
  }

  // Re-check immediately before model invocation (owner/consent/revocation/exam).
  if (await hasInProgressExam(db, userId)) {
    return examLockedResult();
  }
  let freshBefore: MediaAssetRecord;
  try {
    freshBefore = await authorizeMediaAssetAccess(db, input.assetId, userId);
    assertVisionProcessingAllowed({
      asset: freshBefore,
      userId,
      destination,
      purpose,
      contentScopes,
      consent,
    });
  } catch (error) {
    return mapAssetError(error);
  }
  if (deps.signal?.aborted) {
    return degradedResult(
      { ...input, destination, purpose, contentScopes },
      requestId,
      'MODEL_TIMEOUT',
      '请求已取消，未获得模型结果；请手动核对并输入文本。',
      false,
    );
  }

  const mimeType = freshBefore.mimeType.toLowerCase() as 'image/png' | 'image/jpeg' | 'image/webp';
  const authorization = {
    allowed: true as const,
    version: VISION_BOUNDARY_VERSION,
    assetId: freshBefore.assetId,
    ownerUserId: userId,
    destination: 'local_server' as const,
    purpose,
    contentScopes,
    requestId,
    note: 'Per-call explicit vision consent validated; local resident model only.',
  };

  let modelResult: Awaited<ReturnType<typeof invokeTransportWithTimeout>>;
  try {
    modelResult = await invokeTransportWithTimeout({
      db,
      env,
      request: {
        authorization,
        images: [{ mimeType, base64: imageBytes.toString('base64') }],
        prompt: buildVisionUserPrompt(purpose, contentScopes),
        system: buildVisionSystemPrompt(),
        maxOutputTokens: 2048,
      },
      transport: deps.modelTransport,
      timeoutMs,
      signal: deps.signal,
    });
  } catch (error) {
    const result = transportErrorResult(error, { ...input, destination, purpose, contentScopes }, requestId);
    const code = (error as { code?: string } | undefined)?.code ?? 'MODEL_ERROR';
    const examLocked =
      result.statusCode === 423 ||
      code === 'EXAM_IN_PROGRESS_LOCKED' ||
      code === 'EXAM_MODE_AI_BLOCKED';
    await writeVisionAudit(db, {
      action: examLocked ? 'vision.process.discarded' : 'vision.process',
      userId,
      assetId: freshBefore.assetId,
      metadata: {
        requestId,
        destination,
        purpose,
        contentScopes,
        status: result.statusCode === 200 ? result.body.status : 'error',
        reason: result.body.reason ?? result.body.error ?? code,
        modelAttempted: result.body.modelAttempted ?? false,
      },
    });
    return result;
  }

  // Re-check after model returns: if exam started or asset/consent was revoked,
  // discard the draft instead of exposing it.
  if (await hasInProgressExam(db, userId)) {
    await writeVisionAudit(db, {
      action: 'vision.process.discarded',
      userId,
      assetId: freshBefore.assetId,
      metadata: { requestId, reason: 'EXAM_IN_PROGRESS_LOCKED' },
    });
    return examLockedResult();
  }
  try {
    const freshAfter = await authorizeMediaAssetAccess(db, input.assetId, userId);
    assertVisionProcessingAllowed({
      asset: freshAfter,
      userId,
      destination,
      purpose,
      contentScopes,
      consent,
    });
  } catch (error) {
    const discarded = mapAssetError(error);
    await writeVisionAudit(db, {
      action: 'vision.process.discarded',
      userId,
      assetId: freshBefore.assetId,
      metadata: {
        requestId,
        reason: typeof discarded.body.error === 'string' ? discarded.body.error : 'ASSET_OR_CONSENT_REVOKED',
      },
    });
    return discarded;
  }
  if (deps.signal?.aborted) {
    return degradedResult(
      { ...input, destination, purpose, contentScopes },
      requestId,
      'MODEL_TIMEOUT',
      '请求已取消，未返回模型草稿；请手动核对并输入文本。',
      true,
    );
  }

  const parsed = parseVisionModelText(modelResult.text);
  if (!parsed.text && parsed.annotations.length === 0) {
    await writeVisionAudit(db, {
      action: 'vision.process',
      userId,
      assetId: freshBefore.assetId,
      metadata: {
        requestId,
        destination,
        purpose,
        contentScopes,
        status: 'degraded',
        reason: 'MODEL_ERROR',
        modelAlias: modelResult.modelAlias,
      },
    });
    return degradedResult(
      { ...input, destination, purpose, contentScopes },
      requestId,
      'MODEL_ERROR',
      '本地视觉模型未返回可用文本或批注，未写入任何内容；请手动核对并输入文本。',
      true,
    );
  }

  const notices = [REVIEW_ONLY_NOTICE];
  if (!parsed.structured) {
    notices.push('模型返回了非结构化文本，已仅作为待核对草稿展示。');
  }
  await writeVisionAudit(db, {
    action: 'vision.process',
    userId,
    assetId: freshBefore.assetId,
    metadata: {
      requestId,
      destination,
      purpose,
      contentScopes,
      status: 'model_ready',
      modelAlias: modelResult.modelAlias,
      finishReason: modelResult.finishReason,
      annotationCount: parsed.annotations.length,
      applied: false,
    },
  });

  return {
    statusCode: 200,
    body: {
      ...commonOutcomeFields({ assetId: freshBefore.assetId, destination, purpose, contentScopes }, requestId),
      status: 'model_ready',
      modelCalled: true,
      modelAttempted: true,
      requiresUserReview: true,
      text: parsed.text,
      annotations: parsed.annotations,
      notices,
      modelAlias: modelResult.modelAlias,
      finishReason: modelResult.finishReason,
      usage: modelResult.usage,
      draftOnly: true,
    },
  };
}
