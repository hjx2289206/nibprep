import { isLocalModelUrl } from '../tutor/modelEgress.js';

export const DEFAULT_PUBLIC_COLLECTION = 'inkprep_public_v1';
export const DEFAULT_PRIVATE_COLLECTION = 'inkprep_private_v1';

export interface SearchConfig {
  publicCollection: string;
  privateCollection: string;
  qdrantUrl: string | null;
  qdrantApiKey: string | null;
  embeddingUrl: string | null;
  embeddingModel: string | null;
  embeddingDim: number | null;
  embeddingFormat: 'openai' | 'tei';
  embeddingApiKey: string | null;
  embeddingTimeoutMs: number;
  rerankUrl: string | null;
  rerankModel: string | null;
  rerankFormat: 'auto' | 'cohere' | 'tei';
  rerankApiKey: string | null;
  rerankTimeoutMs: number;
  vectorLimit: number;
  lexicalLimit: number;
  candidateLimit: number;
  rerankCandidateLimit: number;
  outboxLeaseMs: number;
  outboxMaxAttempts: number;
  jobLeaseMs: number;
  jobMaxAttempts: number;
  workerPollMs: number;
  syncIntervalMs: number;
  modelCallsDisabled: boolean;
}

function envText(env: NodeJS.ProcessEnv, key: string): string | null {
  const raw = env[key]?.trim();
  return raw ? raw : null;
}

function envFlag(env: NodeJS.ProcessEnv, key: string): boolean {
  const raw = envText(env, key)?.toLowerCase();
  return raw === '1' || raw === 'true';
}

function envNumber(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = envText(env, key);
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function envPositiveIntOrNull(env: NodeJS.ProcessEnv, key: string): number | null {
  const raw = envText(env, key);
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Model egress is local/LAN only; public endpoints are discarded (lexical fallback stays available). */
function localModelUrlOrNull(raw: string | null): string | null {
  if (!raw) return null;
  return isLocalModelUrl(raw) ? raw : null;
}

export function isVectorIndexingConfigured(config: SearchConfig): boolean {
  return Boolean(config.qdrantUrl && config.embeddingUrl && !config.modelCallsDisabled);
}

export function isVectorStoreConfigured(config: SearchConfig): boolean {
  return Boolean(config.qdrantUrl);
}

export function loadSearchConfig(env: NodeJS.ProcessEnv = process.env): SearchConfig {
  const qdrantUrl = envText(env, 'QDRANT_URL')?.replace(/\/+$/, '') ?? null;
  const rawEmbeddingUrl =
    envText(env, 'INKPREP_EMBEDDING_URL') ?? envText(env, 'LOCAL_EMBED_BASE_URL');
  const rawRerankUrl = envText(env, 'INKPREP_RERANK_URL') ?? envText(env, 'BGE_RERANKER_URL');
  // INKPREP_AI_DISABLED disables every model class (chat, vision, embedding, rerank).
  const modelCallsDisabled = envFlag(env, 'INKPREP_AI_DISABLED');
  const embedFormat = envText(env, 'INKPREP_EMBEDDING_FORMAT')?.toLowerCase() === 'tei' ? 'tei' : 'openai';
  const embeddingModel = envText(env, 'INKPREP_EMBEDDING_MODEL');
  // Never guess a default embedding model (previously defaulted to bge-m3).
  // OpenAI-compatible calls require an explicit INKPREP_EMBEDDING_MODEL (models.ts
  // refuses to call without it); TEI endpoints carry their model server-side.
  const embeddingUrl = modelCallsDisabled ? null : localModelUrlOrNull(rawEmbeddingUrl);
  const rerankUrl = modelCallsDisabled ? null : localModelUrlOrNull(rawRerankUrl);
  const rerankFormatRaw = envText(env, 'INKPREP_RERANK_FORMAT')?.toLowerCase();
  const rerankFormat =
    rerankFormatRaw === 'tei' || rerankFormatRaw === 'cohere' ? rerankFormatRaw : 'auto';

  return {
    publicCollection: envText(env, 'INKPREP_SEARCH_PUBLIC_COLLECTION') ?? DEFAULT_PUBLIC_COLLECTION,
    privateCollection: envText(env, 'INKPREP_SEARCH_PRIVATE_COLLECTION') ?? DEFAULT_PRIVATE_COLLECTION,
    qdrantUrl: envFlag(env, 'INKPREP_SEARCH_QDRANT_DISABLED') ? null : qdrantUrl,
    qdrantApiKey: envText(env, 'QDRANT_API_KEY'),
    embeddingUrl,
    embeddingModel,
    embeddingDim: envPositiveIntOrNull(env, 'INKPREP_EMBEDDING_DIM'),
    embeddingFormat: embedFormat,
    embeddingApiKey: envText(env, 'INKPREP_EMBEDDING_API_KEY'),
    embeddingTimeoutMs: envNumber(env, 'INKPREP_EMBEDDING_TIMEOUT_MS', 10_000),
    rerankUrl,
    rerankModel: envText(env, 'INKPREP_RERANK_MODEL'),
    rerankFormat,
    rerankApiKey: envText(env, 'INKPREP_RERANK_API_KEY'),
    rerankTimeoutMs: envNumber(
      env,
      'INKPREP_RERANK_TIMEOUT_MS',
      envNumber(env, 'RERANK_TIMEOUT_MS', 3000),
    ),
    vectorLimit: Math.min(envNumber(env, 'INKPREP_SEARCH_VECTOR_LIMIT', 30), 100),
    lexicalLimit: Math.min(envNumber(env, 'INKPREP_SEARCH_LEXICAL_LIMIT', 50), 100),
    candidateLimit: Math.min(envNumber(env, 'INKPREP_SEARCH_CANDIDATE_LIMIT', 30), 60),
    rerankCandidateLimit: Math.min(envNumber(env, 'INKPREP_SEARCH_RERANK_LIMIT', 30), 60),
    outboxLeaseMs: envNumber(env, 'INKPREP_SEARCH_OUTBOX_LEASE_MS', 60_000),
    outboxMaxAttempts: envNumber(env, 'INKPREP_SEARCH_OUTBOX_MAX_ATTEMPTS', 5),
    jobLeaseMs: envNumber(env, 'INKPREP_SEARCH_JOB_LEASE_MS', 120_000),
    jobMaxAttempts: envNumber(env, 'INKPREP_SEARCH_JOB_MAX_ATTEMPTS', 5),
    workerPollMs: envNumber(env, 'INKPREP_SEARCH_WORKER_POLL_MS', 1500),
    syncIntervalMs: envNumber(env, 'INKPREP_SEARCH_SYNC_INTERVAL_MS', 30_000),
    modelCallsDisabled,
  };
}
