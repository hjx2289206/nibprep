import type { DbClient } from '../../db/database.js';
import { withLocalGpuLease } from '../tutor/gpuLease.js';
import { fetchLocalModelNoRedirect, isLocalModelUrl } from '../tutor/modelEgress.js';
import type { SearchConfig } from './config.js';
import { combineSignals, throwIfAborted } from './text.js';

function endpointForEmbedding(config: SearchConfig): string | null {
  if (!config.embeddingUrl || config.modelCallsDisabled) return null;
  if (config.embeddingFormat !== 'tei' && !config.embeddingModel) return null;
  if (!isLocalModelUrl(config.embeddingUrl)) return null;
  if (config.embeddingFormat === 'tei') return config.embeddingUrl;
  try {
    const url = new URL(config.embeddingUrl);
    const pathname = url.pathname.replace(/\/+$/, '');
    if (pathname.endsWith('/embeddings')) return isLocalModelUrl(url.toString()) ? url.toString() : null;
    if (!pathname) url.pathname = '/v1/embeddings';
    else if (/\/v\d+$/i.test(pathname)) url.pathname = `${pathname}/embeddings`;
    else url.pathname = `${pathname}/embeddings`;
    return isLocalModelUrl(url.toString()) ? url.toString() : null;
  } catch {
    return null;
  }
}

function parseEmbeddingPayload(payload: unknown): number[] | null {
  if (!payload || typeof payload !== 'object') return null;
  if (Array.isArray(payload)) {
    const first = payload[0];
    if (Array.isArray(first) && first.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      return first as number[];
    }
    if (payload.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      return payload as number[];
    }
    return null;
  }
  const obj = payload as Record<string, unknown>;
  const data = obj.data;
  if (Array.isArray(data) && data.length > 0) {
    const first = data[0] as Record<string, unknown> | undefined;
    const emb = first?.embedding;
    if (Array.isArray(emb) && emb.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      return emb as number[];
    }
  }
  const embeddings = obj.embeddings;
  if (Array.isArray(embeddings) && embeddings.length > 0) {
    const first = embeddings[0];
    if (Array.isArray(first) && first.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      return first as number[];
    }
  }
  const single = obj.embedding;
  if (Array.isArray(single) && single.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return single as number[];
  }
  return null;
}

async function requestEmbedding(
  config: SearchConfig,
  text: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<number[] | null> {
  const endpoint = endpointForEmbedding(config);
  if (!endpoint) return null;
  const combined = combineSignals(signal, timeoutMs);
  try {
    const body =
      config.embeddingFormat === 'tei'
        ? { inputs: text }
        : { model: config.embeddingModel, input: text };
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (config.embeddingApiKey) headers.authorization = `Bearer ${config.embeddingApiKey}`;
    const res = await fetchLocalModelNoRedirect(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: combined.signal,
    });
    if (!res.ok) return null;
    const payload: unknown = await res.json();
    return parseEmbeddingPayload(payload);
  } catch {
    throwIfAborted(signal);
    return null;
  } finally {
    combined.cleanup();
  }
}

export async function embedSearchText(
  db: DbClient,
  config: SearchConfig,
  text: string,
  options?: {
    signal?: AbortSignal;
    runtimeEmbed?: (text: string, signal?: AbortSignal) => Promise<number[] | null>;
  },
): Promise<number[] | null> {
  const content = text.trim();
  if (!content) return null;
  throwIfAborted(options?.signal);
  if (options?.runtimeEmbed) {
    const vector = await options.runtimeEmbed(content, options.signal);
    throwIfAborted(options?.signal);
    return validateVector(vector);
  }
  if (!config.embeddingUrl || config.modelCallsDisabled) return null;
  if (config.embeddingFormat !== 'tei' && !config.embeddingModel) return null;
  if (!isLocalModelUrl(config.embeddingUrl)) return null;

  const timeoutMs = config.embeddingTimeoutMs;
  let result: number[] | null = null;
  try {
    result = await withLocalGpuLease(
      db,
      () => requestEmbedding(config, content, timeoutMs, options?.signal),
      { signal: options?.signal, timeoutMs: timeoutMs + 1000, owner: 'search' },
    );
  } catch {
    throwIfAborted(options?.signal);
    return null;
  }
  return validateVector(result);
}

function validateVector(vector: unknown): number[] | null {
  if (!Array.isArray(vector) || vector.length === 0) return null;
  if (!vector.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  return vector as number[];
}

function parseRerankScores(payload: unknown, documents: Array<{ id: string; text: string }>): Map<string, number> | null {
  const scores = new Map<string, number>();
  let items: unknown[] | null = null;
  if (Array.isArray(payload)) {
    items = payload;
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.results)) items = obj.results;
    else if (Array.isArray(obj.data)) items = obj.data;
    else if (Array.isArray(obj.scores)) {
      const numeric = obj.scores;
      for (let i = 0; i < numeric.length && i < documents.length; i++) {
        const value = numeric[i];
        if (typeof value === 'number' && Number.isFinite(value)) scores.set(documents[i].id, value);
      }
      return scores.size > 0 ? scores : null;
    }
  }
  if (!items) return null;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (typeof item === 'number' && Number.isFinite(item)) {
      if (i < documents.length) scores.set(documents[i].id, item);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const index = Number(obj.index ?? i);
    if (!Number.isInteger(index) || index < 0 || index >= documents.length) continue;
    const rawScore = obj.relevance_score ?? obj.score ?? obj.similarity;
    const score = typeof rawScore === 'number' ? rawScore : Number(rawScore);
    if (Number.isFinite(score)) scores.set(documents[index].id, score);
  }
  return scores.size > 0 ? scores : null;
}

async function requestRerank(
  config: SearchConfig,
  query: string,
  documents: Array<{ id: string; text: string }>,
  signal: AbortSignal,
): Promise<Map<string, number> | null> {
  if (!config.rerankUrl || config.modelCallsDisabled) return null;
  if (!isLocalModelUrl(config.rerankUrl)) return null;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (config.rerankApiKey) headers.authorization = `Bearer ${config.rerankApiKey}`;

  const post = async (body: Record<string, unknown>) => {
    const res = await fetchLocalModelNoRedirect(config.rerankUrl as string, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) return { ok: false as const, status: res.status, payload: null };
    const payload: unknown = await res.json().catch(() => null);
    return { ok: true as const, status: res.status, payload };
  };

  const cohereBody: Record<string, unknown> = {
    query,
    documents: documents.map((doc) => doc.text),
    top_n: documents.length,
  };
  if (config.rerankModel) cohereBody.model = config.rerankModel;
  const teiBody: Record<string, unknown> = {
    query,
    texts: documents.map((doc) => doc.text),
    truncate: true,
  };

  const attempts: Array<{ body: Record<string, unknown> }> =
    config.rerankFormat === 'cohere'
      ? [{ body: cohereBody }]
      : config.rerankFormat === 'tei'
        ? [{ body: teiBody }]
        : [{ body: cohereBody }, { body: teiBody }];

  for (let i = 0; i < attempts.length; i++) {
    const response = await post(attempts[i].body);
    if (response.ok) {
      const parsed = parseRerankScores(response.payload, documents);
      if (parsed) return parsed;
      return null;
    }
    const retryable = response.status === 400 || response.status === 404 || response.status === 415 || response.status === 422;
    if (!retryable || i === attempts.length - 1) return null;
  }
  return null;
}

export async function rerankSearchDocuments(
  db: DbClient,
  config: SearchConfig,
  query: string,
  documents: Array<{ id: string; text: string }>,
  options?: {
    signal?: AbortSignal;
    runtimeRerank?: (
      query: string,
      documents: Array<{ id: string; text: string }>,
      signal?: AbortSignal,
    ) => Promise<Map<string, number> | null>;
  },
): Promise<Map<string, number> | null> {
  if (documents.length === 0) return null;
  throwIfAborted(options?.signal);
  if (options?.runtimeRerank) {
    const scores = await options.runtimeRerank(query, documents, options.signal);
    throwIfAborted(options?.signal);
    return scores instanceof Map ? scores : null;
  }
  if (!config.rerankUrl || config.modelCallsDisabled) return null;
  if (!isLocalModelUrl(config.rerankUrl)) return null;

  const timeoutMs = config.rerankTimeoutMs;
  const combined = combineSignals(options?.signal, timeoutMs);
  try {
    const scores = await withLocalGpuLease(
      db,
      () => requestRerank(config, query, documents, combined.signal),
      { signal: options?.signal, timeoutMs, owner: 'search' },
    );
    throwIfAborted(options?.signal);
    return scores;
  } catch {
    throwIfAborted(options?.signal);
    return null;
  } finally {
    combined.cleanup();
  }
}
