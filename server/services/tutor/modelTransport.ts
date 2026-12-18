/**
 * The ONLY module importing Vercel AI SDK Core (`ai`) and the OpenAI-compatible
 * provider. All runtime loop, tool policy, exam lock, SSE and persistence logic
 * lives outside this transport adapter.
 */
import { generateText, jsonSchema, stepCountIs, streamText, tool } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { DbClient } from '../../db/database.js';
import { hasInProgressExam, assertExamLockedError } from './examLock.js';
import { withLocalGpuLease } from './gpuLease.js';
import {
  assertLocalModelUrl,
  fetchLocalModelNoRedirect,
  fetchOpenCodeGoNoRedirect,
  isLocalModelUrl,
  ModelEgressError,
  normalizeOpenCodeSessionId,
  OPENCODE_GO_BASE_URL,
  OPENCODE_GO_USER_AGENT,
} from './modelEgress.js';

export const OPENCODE_GO_DEFAULT_MODEL = 'deepseek-v4.1-flash';
export const OPENCODE_GO_MODELS = [
  'deepseek-v4.1-flash',
  'deepseek-v4-pro',
  'deepseek-v4.1-flash-fast',
] as const;

export type ModelDisabledReason =
  | 'disabled'
  | 'local_address_missing'
  | 'missing_base_url'
  | 'missing_model'
  | 'model_not_whitelisted'
  | 'missing_api_key'
  | 'non_local_address'
  | 'unsupported_provider';

export interface TutorModelConfig {
  enabled: boolean;
  reason?: ModelDisabledReason;
  provider: 'local' | 'opencode-go';
  baseUrl: string | null;
  apiKey: string;
  model: string;
  alias: string;
  local: boolean;
  providerName: string;
}

export interface VisionModelConfig {
  enabled: boolean;
  reason?: ModelDisabledReason;
  baseUrl: string | null;
  apiKey: string;
  model: string;
  alias: string;
  supportsVision: boolean;
}

export interface VisionTransportAuthorization {
  allowed: true;
  version: 'vision-boundary-v1';
  assetId: string;
  ownerUserId: string;
  destination: 'local_server';
  purpose: string;
  contentScopes: string[];
  requestId: string;
  note?: string;
}

export type VisionImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

export interface VisionPromptImage {
  mimeType: VisionImageMimeType;
  /** Pure base64 bytes without a `data:` prefix. */
  base64: string;
}

export interface VisionPromptRequest {
  authorization: VisionTransportAuthorization;
  images: VisionPromptImage[];
  prompt: string;
  system?: string;
  maxOutputTokens?: number;
}

export interface VisionModelInvocation {
  model: string;
  modelAlias: string;
  system?: string;
  prompt: string;
  images: Array<{ mimeType: VisionImageMimeType; base64: string }>;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

export type VisionModelTransport = (
  invocation: VisionModelInvocation,
) => Promise<{
  text: string;
  usage?: {
    inputTokens?: number | null;
    outputTokens?: number | null;
    totalTokens?: number | null;
  };
  finishReason?: string;
}>;

export interface VisionPromptResult {
  text: string;
  modelAlias: string;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  finishReason: string;
}

export interface TransportVisionOptions {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  model?: string;
  /** Test seam: replaces only the network call after all authz/local/whitelist/exam checks pass. */
  transport?: VisionModelTransport;
}

function envFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

function parseResidentWhitelist(env: NodeJS.ProcessEnv): string[] {
  return (env.INKPREP_AI_RESIDENT_MODELS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function resolveModelConfig(env: NodeJS.ProcessEnv = process.env): TutorModelConfig {
  const rawProvider = (env.INKPREP_AI_PROVIDER ?? '').trim().toLowerCase();
  if (rawProvider === 'opencode-go') {
    // Explicit paid-provider switch: fixed official HTTPS endpoint and independent
    // OPENCODE_API_KEY only. Never inherit local base URL, INKPREP_AI_API_KEY or LLM_*.
    const requestedModel = (env.INKPREP_AI_MODEL ?? '').trim();
    const model = requestedModel || OPENCODE_GO_DEFAULT_MODEL;
    const apiKey = (env.OPENCODE_API_KEY ?? '').trim();
    const disabled = (reason: ModelDisabledReason): TutorModelConfig => ({
      enabled: false,
      reason,
      provider: 'opencode-go',
      baseUrl: OPENCODE_GO_BASE_URL,
      apiKey,
      model,
      alias: 'deterministic_fallback',
      local: false,
      providerName: 'opencode-go',
    });
    if (envFlag(env.INKPREP_AI_DISABLED)) return disabled('disabled');
    if (!(OPENCODE_GO_MODELS as readonly string[]).includes(model)) {
      return disabled('model_not_whitelisted');
    }
    if (!apiKey) return disabled('missing_api_key');
    return {
      enabled: true,
      provider: 'opencode-go',
      baseUrl: OPENCODE_GO_BASE_URL,
      apiKey,
      model,
      alias: model,
      local: false,
      providerName: 'opencode-go',
    };
  }

  // Local/default provider: preserve existing INKPREP_AI_* local-only configuration.
  // Never read legacy LLM_* paid/cloud configuration.
  const baseUrl = (env.INKPREP_AI_BASE_URL ?? '').trim();
  const model = (env.INKPREP_AI_MODEL ?? '').trim();
  const apiKey = (env.INKPREP_AI_API_KEY ?? '').trim();
  const requireLocal = envFlag(env.INKPREP_AI_LOCAL);
  const whitelist = parseResidentWhitelist(env);
  const disabled = (reason: ModelDisabledReason, local = false): TutorModelConfig => ({
    enabled: false,
    reason,
    provider: 'local',
    baseUrl: baseUrl || null,
    apiKey,
    model,
    alias: 'deterministic_fallback',
    local,
    providerName: 'inkprep-local',
  });

  if (envFlag(env.INKPREP_AI_DISABLED)) return disabled('disabled', requireLocal);
  if (rawProvider && rawProvider !== 'local' && rawProvider !== 'inkprep-local') {
    return disabled('unsupported_provider');
  }
  if (requireLocal && !baseUrl) return disabled('local_address_missing', true);
  if (!baseUrl) return disabled('missing_base_url', requireLocal);
  if (!isLocalModelUrl(baseUrl)) return disabled('non_local_address');
  if (!model) return disabled('missing_model', true);
  // Local GPU models may only be called when explicitly allow-listed as already resident.
  // INKPREP_AI_LOCAL cannot bypass the local/LAN egress or whitelist checks.
  if (!whitelist.includes(model)) return disabled('model_not_whitelisted', true);
  return {
    enabled: true,
    provider: 'local',
    baseUrl,
    apiKey,
    model,
    alias: model,
    local: true,
    providerName: 'inkprep-local',
  };
}

/**
 * Resolves the optional home Vision transport. Never throws: every disabled,
 * non-local, missing or non-resident case returns `{ enabled: false, reason }`.
 */
export function resolveVisionModelConfig(
  env: NodeJS.ProcessEnv = process.env,
  modelOverride?: string,
): VisionModelConfig {
  const baseUrl = (env.INKPREP_VISION_BASE_URL ?? env.INKPREP_AI_BASE_URL ?? '').trim();
  const model = (modelOverride ?? env.INKPREP_VISION_MODEL ?? '').trim();
  const apiKey = (env.INKPREP_VISION_API_KEY ?? env.INKPREP_AI_API_KEY ?? '').trim();
  const disabled = (reason: ModelDisabledReason): VisionModelConfig => ({
    enabled: false,
    reason,
    baseUrl: baseUrl || null,
    apiKey,
    model,
    alias: model,
    supportsVision: false,
  });
  try {
    if (envFlag(env.INKPREP_AI_DISABLED)) return disabled('disabled');
    if (!baseUrl) return disabled('missing_base_url');
    if (!isLocalModelUrl(baseUrl)) return disabled('non_local_address');
    if (!model) return disabled('missing_model');
    const whitelist = parseResidentWhitelist(env);
    if (!whitelist.includes(model)) return disabled('model_not_whitelisted');
    return {
      enabled: true,
      baseUrl,
      apiKey,
      model,
      alias: model,
      supportsVision: true,
    };
  } catch {
    return disabled('disabled');
  }
}

function tutorError(code: string, statusCode: number, message: string): Error & { code: string; statusCode: number } {
  return Object.assign(new Error(message), { code, statusCode });
}

function abortError(): Error & { code: string } {
  const err = new Error('Vision request aborted') as Error & { code: string };
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateVisionPromptRequest(request: VisionPromptRequest): {
  images: Array<{ mimeType: VisionImageMimeType; base64: string }>;
  prompt: string;
  system?: string;
  maxOutputTokens?: number;
} {
  if (!request || typeof request !== 'object') {
    throw tutorError('VISION_INVALID_INPUT', 400, 'Vision request is required.');
  }
  const auth = request.authorization;
  if (
    !auth ||
    typeof auth !== 'object' ||
    auth.allowed !== true ||
    auth.version !== 'vision-boundary-v1' ||
    auth.destination !== 'local_server' ||
    !isNonEmptyText(auth.requestId) ||
    !isNonEmptyText(auth.assetId) ||
    !isNonEmptyText(auth.ownerUserId) ||
    !isNonEmptyText(auth.purpose) ||
    !Array.isArray(auth.contentScopes)
  ) {
    throw tutorError(
      'VISION_NOT_AUTHORIZED',
      403,
      'Explicit per-request Vision authorization is required.',
    );
  }
  if (!Array.isArray(request.images) || request.images.length < 1 || request.images.length > 4) {
    throw tutorError('VISION_INVALID_INPUT', 400, 'Vision request requires 1-4 images.');
  }
  const allowedMimes = new Set<VisionImageMimeType>(['image/png', 'image/jpeg', 'image/webp']);
  const images: Array<{ mimeType: VisionImageMimeType; base64: string }> = [];
  const maxBase64Chars = Math.ceil((8 * 1024 * 1024 * 4) / 3);
  for (const image of request.images) {
    if (!image || typeof image !== 'object' || !allowedMimes.has(image.mimeType)) {
      throw tutorError('VISION_INVALID_INPUT', 400, 'Unsupported Vision image type.');
    }
    if (typeof image.base64 !== 'string' || !image.base64.trim()) {
      throw tutorError('VISION_INVALID_INPUT', 400, 'Vision image bytes are missing.');
    }
    if (image.base64.trim().toLowerCase().startsWith('data:')) {
      throw tutorError('VISION_INVALID_INPUT', 400, 'Vision image must be pure base64, not a data URL.');
    }
    const cleaned = image.base64.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length > maxBase64Chars) {
      throw tutorError('VISION_INVALID_INPUT', 400, 'Vision image base64 is invalid or too large.');
    }
    if (Buffer.from(cleaned, 'base64').length === 0) {
      throw tutorError('VISION_INVALID_INPUT', 400, 'Vision image bytes are empty.');
    }
    images.push({ mimeType: image.mimeType, base64: cleaned });
  }
  if (!isNonEmptyText(request.prompt) || request.prompt.trim().length > 8000) {
    throw tutorError('VISION_INVALID_INPUT', 400, 'Vision prompt is required and bounded.');
  }
  if (request.system !== undefined && (typeof request.system !== 'string' || request.system.length > 8000)) {
    throw tutorError('VISION_INVALID_INPUT', 400, 'Vision system prompt is invalid.');
  }
  if (
    request.maxOutputTokens !== undefined &&
    (!Number.isInteger(request.maxOutputTokens) ||
      request.maxOutputTokens < 16 ||
      request.maxOutputTokens > 4096)
  ) {
    throw tutorError('VISION_INVALID_INPUT', 400, 'maxOutputTokens must be an integer between 16 and 4096.');
  }
  return {
    images,
    prompt: request.prompt.trim(),
    system: request.system,
    maxOutputTokens: request.maxOutputTokens,
  };
}

function findEgressError(error: unknown): ModelEgressError | null {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (current instanceof ModelEgressError) return current;
    if (typeof current === 'object' && current !== null) {
      const record = current as { code?: unknown; cause?: unknown; message?: unknown };
      if (
        record.code === 'MODEL_ENDPOINT_NOT_LOCAL' ||
        record.code === 'MODEL_REDIRECT_REJECTED' ||
        record.code === 'MODEL_ENDPOINT_NOT_ALLOWED'
      ) {
        const code = record.code;
        const message =
          typeof record.message === 'string' && record.message
            ? record.message
            : code === 'MODEL_REDIRECT_REJECTED'
              ? 'Model endpoint returned a redirect; redirects are forbidden.'
              : code === 'MODEL_ENDPOINT_NOT_ALLOWED'
                ? 'OpenCode Go requests must use the fixed official HTTPS endpoint.'
                : 'Model endpoint must be a loopback or home-LAN address.';
        return new ModelEgressError(code, message);
      }
      current = record.cause;
    } else {
      break;
    }
  }
  return null;
}

function normalizeModelTransportError(error: unknown): Error {
  const egress = findEgressError(error);
  if (egress) return egress;
  if (error instanceof Error) return error;
  return new Error(String(error));
}

async function defaultVisionModelTransport(
  config: VisionModelConfig,
  invocation: VisionModelInvocation,
): Promise<{
  text: string;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  finishReason: string;
}> {
  if (!config.baseUrl) {
    throw new ModelEgressError('MODEL_ENDPOINT_NOT_LOCAL', 'Vision model base URL is missing.');
  }
  assertLocalModelUrl(config.baseUrl);
  const provider = createOpenAICompatible({
    name: 'inkprep-local-vision',
    baseURL: config.baseUrl,
    apiKey: config.apiKey || undefined,
    includeUsage: true,
    fetch: ((input: string | URL | Request, init?: RequestInit) =>
      fetchLocalModelNoRedirect(input, init)) as never,
  });
  const model = provider.chatModel(config.model);
  const content: Array<
    { type: 'text'; text: string } | { type: 'image'; image: Uint8Array; mediaType: string }
  > = [{ type: 'text', text: invocation.prompt }];
  for (const image of invocation.images) {
    content.push({
      type: 'image',
      image: new Uint8Array(Buffer.from(image.base64, 'base64')),
      mediaType: image.mimeType,
    });
  }
  try {
    const result = await generateText({
      model,
      system: invocation.system,
      messages: [{ role: 'user', content }] as never,
      maxOutputTokens: invocation.maxOutputTokens,
      temperature: 0,
      maxRetries: 0,
      abortSignal: invocation.signal,
    });
    const inputTokens = Number(result.usage?.inputTokens ?? 0) || 0;
    const outputTokens = Number(result.usage?.outputTokens ?? 0) || 0;
    const totalTokens = Number(result.usage?.totalTokens ?? inputTokens + outputTokens) || 0;
    return {
      text: result.text,
      usage: { inputTokens, outputTokens, totalTokens },
      finishReason: String(result.finishReason ?? 'stop'),
    };
  } catch (error) {
    throw normalizeModelTransportError(error);
  }
}

/**
 * Optional home Vision image+prompt transport. Authorization is supplied by the
 * caller (Platform owns authz/routing); this function still requires an explicit
 * fresh authorization object, local-only config, resident whitelist and no exam,
 * and executes under the shared local GPU lease.
 */
export async function transportVisionPrompt(
  db: DbClient,
  request: VisionPromptRequest,
  options: TransportVisionOptions = {},
): Promise<VisionPromptResult> {
  const auth = request?.authorization;
  const validated = validateVisionPromptRequest(request);
  const env = options.env ?? process.env;
  const config = resolveVisionModelConfig(env, options.model);
  if (!config.enabled) {
    throw tutorError(
      'VISION_TRANSPORT_DISABLED',
      503,
      `Vision model transport is disabled (${config.reason ?? 'disabled'}).`,
    );
  }
  const ownerUserId = auth.ownerUserId;
  if (await hasInProgressExam(db, ownerUserId)) {
    throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
  }

  const configuredTimeout = Number(env.INKPREP_VISION_TIMEOUT_MS ?? env.INKPREP_AI_TIMEOUT_MS);
  const timeoutMs =
    options.timeoutMs !== undefined
      ? Math.max(1, Math.floor(options.timeoutMs))
      : Number.isFinite(configuredTimeout) && configuredTimeout > 0
        ? Math.floor(configuredTimeout)
        : 30_000;
  let timedOut = false;
  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    const raw = await withLocalGpuLease(
      db,
      async () => {
        if (combinedSignal.aborted) {
          if (timedOut) throw tutorError('VISION_TIMEOUT', 504, 'Vision model timed out.');
          throw abortError();
        }
        if (await hasInProgressExam(db, ownerUserId)) {
          throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
        }
        const invocation: VisionModelInvocation = {
          model: config.model,
          modelAlias: config.alias,
          system: validated.system,
          prompt: validated.prompt,
          images: validated.images,
          maxOutputTokens: validated.maxOutputTokens,
          signal: combinedSignal,
        };
        const result = options.transport
          ? await options.transport(invocation)
          : await defaultVisionModelTransport(config, invocation);
        if (timedOut) throw tutorError('VISION_TIMEOUT', 504, 'Vision model timed out.');
        if (options.signal?.aborted) throw abortError();
        return result;
      },
      { env, signal: combinedSignal, timeoutMs: timeoutMs + 1000, owner: 'vision' },
    );
    if (timedOut) throw tutorError('VISION_TIMEOUT', 504, 'Vision model timed out.');
    if (options.signal?.aborted) throw abortError();
    // Re-check exam lock before releasing any model text back to the caller.
    if (await hasInProgressExam(db, ownerUserId)) {
      throw assertExamLockedError('EXAM_IN_PROGRESS_LOCKED');
    }
    const inputTokens = Number(raw?.usage?.inputTokens ?? 0) || 0;
    const outputTokens = Number(raw?.usage?.outputTokens ?? 0) || 0;
    const totalTokens = Number(raw?.usage?.totalTokens ?? inputTokens + outputTokens) || 0;
    return {
      text: typeof raw?.text === 'string' ? raw.text : '',
      modelAlias: config.alias,
      usage: { inputTokens, outputTokens, totalTokens },
      finishReason: typeof raw?.finishReason === 'string' && raw.finishReason ? raw.finishReason : 'stop',
    };
  } catch (error) {
    if (timedOut) throw tutorError('VISION_TIMEOUT', 504, 'Vision model timed out.');
    throw normalizeModelTransportError(error);
  } finally {
    clearTimeout(timer);
  }
}

export interface TransportToolCall {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

export interface TransportMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: TransportToolCall[];
  toolCallId?: string;
  toolName?: string;
  toolResult?: unknown;
  /**
   * Same-run DeepSeek `reasoning_content` for assistant tool-call messages.
   * Kept in runner memory only; never emitted to clients or persisted.
   */
  reasoningContent?: string;
}

export interface TransportTool {
  name: string;
  description: string;
  inputJsonSchema: Record<string, unknown>;
}

export interface ModelStepUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ModelStepResult {
  text: string;
  reasoning: string;
  toolCalls: TransportToolCall[];
  usage: ModelStepUsage;
  finishReason: string;
}

function toJsonSafe(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function toSdkMessages(
  messages: TransportMessage[],
  echoReasoning: boolean,
): Array<Record<string, unknown>> {
  const output: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      output.push({ role: 'user', content: msg.content });
    } else if (msg.role === 'assistant') {
      const hasToolCalls = Boolean(msg.toolCalls && msg.toolCalls.length > 0);
      const includeReasoning =
        echoReasoning && typeof msg.reasoningContent === 'string' && msg.reasoningContent.length > 0;
      if (hasToolCalls || includeReasoning) {
        const content: Array<Record<string, unknown>> = [];
        if (includeReasoning) {
          content.push({ type: 'reasoning', text: msg.reasoningContent });
        }
        if (msg.content) content.push({ type: 'text', text: msg.content });
        for (const call of msg.toolCalls ?? []) {
          content.push({
            type: 'tool-call',
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            input: toJsonSafe(call.input),
          });
        }
        output.push({ role: 'assistant', content });
      } else {
        output.push({ role: 'assistant', content: msg.content });
      }
    } else if (msg.role === 'tool') {
      output.push({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: msg.toolCallId ?? 'unknown_call',
            toolName: msg.toolName ?? 'unknown_tool',
            output: { type: 'json', value: toJsonSafe(msg.toolResult) },
          },
        ],
      });
    }
  }
  return output;
}

export interface StreamModelStepParams {
  config: TutorModelConfig;
  system: string;
  messages: TransportMessage[];
  tools: TransportTool[];
  abortSignal?: AbortSignal;
  maxOutputTokens?: number;
  temperature?: number;
  /** Stable conversation/session id used as x-opencode-session for external calls. */
  sessionId?: string;
  /**
   * Enable DeepSeek thinking for this call. Decided once per run; default false.
   * Only same-run tool-loop reasoning is echoed back in memory, never history.
   */
  thinkingEnabled?: boolean;
  onTextDelta?: (delta: string) => void | Promise<void>;
  onReasoningDelta?: (delta: string) => void | Promise<void>;
}

const EXTERNAL_PRIVATE_KEYS: Record<string, true> = {
  attachment: true,
  attachments: true,
  attachmentid: true,
  image: true,
  images: true,
  imagedata: true,
  imagebase64: true,
  imageurl: true,
  rawimage: true,
  base64: true,
  dataurl: true,
  file: true,
  files: true,
  fileid: true,
  filename: true,
  filecontent: true,
  filedata: true,
  rawfile: true,
  mimetype: true,
  document: true,
  documents: true,
  documentid: true,
  documentdata: true,
  privatedocument: true,
  privatedocuments: true,
  uploadeddocument: true,
  uploadeddocuments: true,
  uploadednote: true,
  handwritingimage: true,
  strokes: true,
  rawstrokes: true,
  inkstrokes: true,
  rawink: true,
};

const EXTERNAL_DATA_URL_PATTERN =
  /data:[\w.+-]+\/[\w.+-]+(?:;[\w.-]+=[\w.-]+)*;base64,[A-Za-z0-9+/=]+/gi;

function redactExternalText(text: string): string {
  if (!text) return text;
  return text.replace(EXTERNAL_DATA_URL_PATTERN, '[私有附件内容已省略]');
}

function sanitizeExternalValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return undefined;
  if (typeof value === 'string') return redactExternalText(value);
  if (Array.isArray(value)) {
    return value
      .slice(0, 200)
      .map((entry) => sanitizeExternalValue(entry, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      const normalized = key.toLowerCase().replace(/[_\-\s]/g, '');
      if (EXTERNAL_PRIVATE_KEYS[normalized]) continue;
      const cleaned = sanitizeExternalValue(inner, depth + 1);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  }
  return value;
}

function prepareExternalMessages(messages: TransportMessage[]): TransportMessage[] {
  return messages.map((message) => {
    const out: TransportMessage = { ...message, content: redactExternalText(message.content) };
    if (message.toolCalls) {
      out.toolCalls = message.toolCalls.map((call) => ({
        ...call,
        input: sanitizeExternalValue(call.input),
      }));
    }
    if (message.toolResult !== undefined) {
      out.toolResult = sanitizeExternalValue(message.toolResult);
    }
    if (typeof message.reasoningContent === 'string') {
      out.reasoningContent = redactExternalText(message.reasoningContent);
    }
    return out;
  });
}

function sanitizeCloudTransportError(error: unknown, apiKey: string): Error {
  const egress = findEgressError(error);
  if (egress) return egress;
  if (error instanceof Error && error.name === 'AbortError') return error;
  const record =
    error && typeof error === 'object'
      ? (error as { statusCode?: unknown; status?: unknown; message?: unknown })
      : null;
  const status =
    typeof record?.statusCode === 'number'
      ? record.statusCode
      : typeof record?.status === 'number'
        ? record.status
        : undefined;
  if (status === 401 || status === 403) {
    return Object.assign(new Error('OpenCode Go authentication failed.'), {
      code: 'AUTH_REQUIRED',
      statusCode: status,
    });
  }
  if (status === 429) {
    return Object.assign(new Error('OpenCode Go rate limit reached.'), {
      code: 'MODEL_RATE_LIMITED',
      statusCode: status,
    });
  }
  if (typeof status === 'number' && status >= 400) {
    return Object.assign(new Error(`OpenCode Go request failed (HTTP ${status}).`), {
      code: 'MODEL_PROVIDER_ERROR',
      statusCode: status,
    });
  }
  const rawMessage = error instanceof Error ? error.message : String(error ?? '');
  const redacted = apiKey ? rawMessage.split(apiKey).join('[REDACTED]') : rawMessage;
  return Object.assign(
    new Error(redacted ? redacted.slice(0, 200) : 'OpenCode Go request failed.'),
    { code: 'MODEL_NETWORK_ERROR' },
  );
}

export async function streamModelStep(params: StreamModelStepParams): Promise<ModelStepResult> {
  const { config } = params;
  if (!config.enabled || !config.baseUrl) {
    throw Object.assign(new Error(`Model transport disabled: ${config.reason ?? 'unknown'}`), {
      code: 'MODEL_DISABLED',
    });
  }
  const isOpenCodeGo =
    config.provider === 'opencode-go' || config.providerName === 'opencode-go';
  const baseUrl = config.baseUrl;
  const model = (() => {
    if (isOpenCodeGo) {
      // Defense in depth: fixed official HTTPS endpoint only; never honor INKPREP_AI_BASE_URL.
      if (baseUrl !== OPENCODE_GO_BASE_URL) {
        throw new ModelEgressError(
          'MODEL_ENDPOINT_NOT_ALLOWED',
          'OpenCode Go requests must use the fixed official HTTPS endpoint.',
        );
      }
      if (!config.apiKey.trim()) {
        throw Object.assign(new Error('OpenCode Go API key is missing.'), {
          code: 'MODEL_API_KEY_MISSING',
          statusCode: 503,
        });
      }
      const sessionId = normalizeOpenCodeSessionId(params.sessionId);
      const provider = createOpenAICompatible({
        name: 'opencode-go',
        baseURL: OPENCODE_GO_BASE_URL,
        apiKey: config.apiKey,
        includeUsage: true,
        headers: {
          'User-Agent': OPENCODE_GO_USER_AGENT,
          'x-opencode-session': sessionId,
        },
        // DeepSeek tool calls require reasoning_content echo when thinking is enabled.
        // Everyday turns stay on normal mode (disabled); deep tasks enable it per run.
        transformRequestBody: (args: Record<string, unknown>) => ({
          ...args,
          thinking: { type: params.thinkingEnabled === true ? 'enabled' : 'disabled' },
        }),
        fetch: ((input: string | URL | Request, init?: RequestInit) =>
          fetchOpenCodeGoNoRedirect(input, init, { sessionId })) as never,
      });
      return provider.chatModel(config.model);
    }
    // Defense in depth: even a manually forged config may only target loopback/home LAN.
    if (!isLocalModelUrl(baseUrl)) {
      throw new ModelEgressError(
        'MODEL_ENDPOINT_NOT_LOCAL',
        'Model endpoint must be a loopback or home-LAN address.',
      );
    }
    const provider = createOpenAICompatible({
      name: config.providerName,
      baseURL: baseUrl,
      apiKey: config.apiKey || undefined,
      includeUsage: true,
      fetch: ((input: string | URL | Request, init?: RequestInit) =>
        fetchLocalModelNoRedirect(input, init)) as never,
    });
    return provider.chatModel(config.model);
  })();

  const sdkTools =
    params.tools.length > 0
      ? Object.fromEntries(
          params.tools.map((spec) => [
            spec.name,
            tool({
              description: spec.description,
              inputSchema: jsonSchema(spec.inputJsonSchema as never),
            }),
          ]),
        )
      : undefined;

  // SDK messages are pass-through unions; our boundary converter emits the SDK shapes above.
  const sdkMessages = toSdkMessages(
    isOpenCodeGo ? prepareExternalMessages(params.messages) : params.messages,
    params.thinkingEnabled === true,
  ) as NonNullable<Parameters<typeof streamText>[0]['messages']>;
  const result = streamText({
    model,
    system: isOpenCodeGo ? redactExternalText(params.system) : params.system,
    messages: sdkMessages,
    tools: sdkTools,
    stopWhen: stepCountIs(1),
    abortSignal: params.abortSignal,
    maxOutputTokens: params.maxOutputTokens,
    temperature: params.temperature ?? 0.2,
    maxRetries: 0,
  });

  let text = '';
  let reasoning = '';
  const toolCalls: TransportToolCall[] = [];
  let finishReason = 'stop';
  let usage: ModelStepUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  try {
    for await (const part of result.fullStream) {
      if (part.type === 'text-delta') {
        text += part.text;
        await params.onTextDelta?.(part.text);
      } else if (part.type === 'reasoning-delta') {
        reasoning += part.text;
        await params.onReasoningDelta?.(part.text);
      } else if (part.type === 'tool-call') {
        if ('toolCallId' in part && 'toolName' in part) {
          const toolCallId =
            typeof part.toolCallId === 'string' && part.toolCallId
              ? part.toolCallId
              : `call_${toolCalls.length + 1}`;
          const toolName = typeof part.toolName === 'string' ? part.toolName : '';
          const input = 'input' in part ? part.input : {};
          toolCalls.push({ toolCallId, toolName, input });
        }
      } else if (part.type === 'finish') {
        finishReason = String(part.finishReason ?? 'stop');
        const total = part.totalUsage as {
          inputTokens?: number | null;
          outputTokens?: number | null;
          totalTokens?: number | null;
        };
        usage = {
          inputTokens: Number(total?.inputTokens ?? 0) || 0,
          outputTokens: Number(total?.outputTokens ?? 0) || 0,
          totalTokens: Number(total?.totalTokens ?? 0) || 0,
        };
      } else if (part.type === 'abort') {
        const err = new Error('Model stream aborted');
        err.name = 'AbortError';
        throw err;
      } else if (part.type === 'error') {
        const rawErr = part.error;
        if (params.abortSignal?.aborted) {
          const err = new Error('Model stream aborted');
          err.name = 'AbortError';
          throw err;
        }
        if (rawErr instanceof Error) throw rawErr;
        const message =
          typeof rawErr === 'object' && rawErr !== null && 'message' in rawErr
            ? String(rawErr.message)
            : String(rawErr);
        throw new Error(message);
      }
    }
  } catch (error) {
    if (params.abortSignal?.aborted) {
      const err = new Error('Model stream aborted');
      err.name = 'AbortError';
      throw err;
    }
    throw isOpenCodeGo
      ? sanitizeCloudTransportError(error, config.apiKey)
      : normalizeModelTransportError(error);
  }

  if (params.abortSignal?.aborted) {
    const err = new Error('Model stream aborted');
    err.name = 'AbortError';
    throw err;
  }

  if (usage.totalTokens === 0 && (usage.inputTokens === 0 || usage.outputTokens === 0)) {
    try {
      const total = (await result.totalUsage) as {
        inputTokens?: number | null;
        outputTokens?: number | null;
        totalTokens?: number | null;
      };
      const inputTokens = Number(total?.inputTokens ?? 0) || 0;
      const outputTokens = Number(total?.outputTokens ?? 0) || 0;
      usage = {
        inputTokens,
        outputTokens,
        totalTokens: Number(total?.totalTokens ?? inputTokens + outputTokens) || 0,
      };
    } catch {
      // Usage metadata is best-effort; stream content is already authoritative.
    }
  }

  return { text, reasoning, toolCalls, usage, finishReason };
}
