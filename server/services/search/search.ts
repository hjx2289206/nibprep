import type { DbClient } from '../../db/database.js';
import { loadSearchConfig, type SearchConfig } from './config.js';
import { embedSearchText, rerankSearchDocuments } from './models.js';
import {
  isDocumentAuthorized,
  resolveSearchAccess,
  type SearchAccessContext,
} from './permissions.js';
import {
  buildPrivateVectorFilter,
  buildPublicVectorFilters,
  vectorStoreFromConfig,
} from './qdrant.js';
import { clampSearchLimit, RRF_K, reciprocalRankFusion, sortByRrf } from './rank.js';
import {
  hintFromDocument,
  hintFromPayload,
  hydrateLiveDocuments,
  loadPrivateDocuments,
  loadPublicDocuments,
  type DocumentHint,
} from './sources.js';
import {
  SearchError,
  type SearchContentOptions,
  type SearchContentResult,
  type SearchDocumentRecord,
  type SearchRuntimeOverrides,
  type SearchVectorHit,
} from './types.js';
import {
  normalizeSearchQuery,
  scoreLexicalDocument,
  throwIfAborted,
} from './text.js';

export interface SearchDiagnostics {
  lexicalCandidates: number;
  vectorCandidates: number;
  hydratedCandidates: number;
  reranked: boolean;
  degradedReasons: string[];
}

export interface SearchExecution {
  results: SearchContentResult[];
  diagnostics: SearchDiagnostics;
}

function mergeConfig(overrides?: Partial<SearchConfig>): SearchConfig {
  return overrides ? { ...loadSearchConfig(), ...overrides } : loadSearchConfig();
}

async function collectVectorCandidates(
  db: DbClient,
  userId: string,
  query: string,
  access: SearchAccessContext,
  config: SearchConfig,
  options: SearchContentOptions,
  overrides: SearchRuntimeOverrides,
  hints: Map<string, DocumentHint>,
  diagnostics: SearchDiagnostics,
): Promise<string[]> {
  const store =
    overrides.vectorStore !== undefined ? overrides.vectorStore : vectorStoreFromConfig(config);
  if (!store) {
    diagnostics.degradedReasons.push('qdrant_unconfigured');
    return [];
  }
  const canEmbed = Boolean(overrides.embedQuery) || (Boolean(config.embeddingUrl) && !config.modelCallsDisabled);
  if (!canEmbed) {
    diagnostics.degradedReasons.push('embedding_unconfigured');
    return [];
  }

  try {
    const vector = overrides.embedQuery
      ? await overrides.embedQuery(query, options.signal)
      : await embedSearchText(db, config, query, { signal: options.signal });
    throwIfAborted(options.signal);
    if (!vector || vector.length === 0) {
      diagnostics.degradedReasons.push('embedding_unavailable');
      return [];
    }
    const filters = buildPublicVectorFilters([...access.unlockedItemIds]);
    const privateFilter = buildPrivateVectorFilter(userId);
    const searches: Array<Promise<SearchVectorHit[]>> = [
      store.search(config.publicCollection, vector, filters.base, config.vectorLimit, {
        signal: options.signal,
      }),
      store.search(config.privateCollection, vector, privateFilter, config.vectorLimit, {
        signal: options.signal,
      }),
    ];
    if (filters.answers) {
      searches.push(
        store.search(config.publicCollection, vector, filters.answers, config.vectorLimit, {
          signal: options.signal,
        }),
      );
    }
    const settled = await Promise.allSettled(searches);
    throwIfAborted(options.signal);
    const merged = new Map<string, SearchVectorHit>();
    for (let i = 0; i < settled.length; i++) {
      const outcome = settled[i];
      if (outcome.status === 'rejected') {
        diagnostics.degradedReasons.push(`vector_search_${i}_failed`);
        continue;
      }
      for (const hit of outcome.value) {
        if (!hit.docId) continue;
        const prev = merged.get(hit.docId);
        if (!prev || hit.score > prev.score) merged.set(hit.docId, hit);
        if (!hints.has(hit.docId)) hints.set(hit.docId, hintFromPayload(hit.docId, hit.payload));
      }
    }
    const ordered = [...merged.values()]
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.docId.localeCompare(b.docId)))
      .slice(0, config.vectorLimit)
      .map((hit) => hit.docId);
    diagnostics.vectorCandidates = ordered.length;
    return ordered;
  } catch (err) {
    throwIfAborted(options.signal);
    diagnostics.degradedReasons.push('vector_search_failed');
    return [];
  }
}

async function runSearch(
  db: DbClient,
  userId: string,
  query: string,
  options: SearchContentOptions = {},
  overrides: SearchRuntimeOverrides = {},
): Promise<SearchExecution> {
  throwIfAborted(options.signal);
  if (typeof query !== 'string') {
    throw new SearchError('INVALID_QUERY', 400, 'query must be a string');
  }
  const config = mergeConfig(overrides.config);
  const normalizedQuery = normalizeSearchQuery(query);
  const limit = clampSearchLimit(options.limit, 8, 30);
  const diagnostics: SearchDiagnostics = {
    lexicalCandidates: 0,
    vectorCandidates: 0,
    hydratedCandidates: 0,
    reranked: false,
    degradedReasons: [],
  };

  // Permission firewall first: auth, whole-account exam lock, attempt ownership.
  let access = await resolveSearchAccess(db, userId, options.attemptId);
  if (!normalizedQuery) return { results: [], diagnostics };

  // Route 1: live PostgreSQL lexical retrieval (always available, no model dependency).
  const [publicDocs, privateDocs] = await Promise.all([
    loadPublicDocuments(db, config, { query: normalizedQuery }),
    loadPrivateDocuments(db, config, { userId, query: normalizedQuery }),
  ]);
  throwIfAborted(options.signal);

  const hints = new Map<string, DocumentHint>();
  const scored: Array<{ doc: SearchDocumentRecord; score: number }> = [];
  for (const doc of [...publicDocs, ...privateDocs]) {
    if (!isDocumentAuthorized(doc, access)) continue;
    const score = scoreLexicalDocument(doc, normalizedQuery);
    if (!score.matched) continue;
    scored.push({ doc, score: score.score });
  }
  scored.sort((a, b) => b.score - a.score || a.doc.docId.localeCompare(b.doc.docId));
  const lexicalTop = scored.slice(0, config.lexicalLimit);
  const lexicalIds = lexicalTop.map((entry) => entry.doc.docId);
  for (const entry of lexicalTop) hints.set(entry.doc.docId, hintFromDocument(entry.doc));
  diagnostics.lexicalCandidates = lexicalIds.length;

  // Route 2: Qdrant vector recall when embedding + Qdrant are configured.
  const vectorIds = await collectVectorCandidates(
    db,
    userId,
    normalizedQuery,
    access,
    config,
    options,
    overrides,
    hints,
    diagnostics,
  );
  // RRF fusion (k=60), preserve lexical order as deterministic tie-breaker.
  const rrf = reciprocalRankFusion([lexicalIds, vectorIds], RRF_K);
  const orderHint = new Map<string, number>();
  lexicalIds.forEach((id, index) => orderHint.set(id, index));
  vectorIds.forEach((id, index) => {
    if (!orderHint.has(id)) orderHint.set(id, lexicalIds.length + index);
  });
  const candidateIds = sortByRrf(rrf, orderHint, config.candidateLimit);
  if (candidateIds.length === 0) return { results: [], diagnostics };

  // Second defense: re-check live PG permissions and source state BEFORE rerank/model.
  access = await resolveSearchAccess(db, userId, options.attemptId);
  throwIfAborted(options.signal);
  const preHints = candidateIds.map((id) => hints.get(id) ?? { docId: id });
  const hydrated = await hydrateLiveDocuments(db, userId, config, preHints);
  throwIfAborted(options.signal);
  const authorizedDocs: SearchDocumentRecord[] = [];
  for (const id of candidateIds) {
    const doc = hydrated.get(id);
    if (!doc) continue;
    if (!isDocumentAuthorized(doc, access)) continue;
    authorizedDocs.push(doc);
  }
  diagnostics.hydratedCandidates = authorizedDocs.length;
  if (authorizedDocs.length === 0) return { results: [], diagnostics };

  // BGE reranker (3s timeout) or deterministic RRF degradation.
  let orderedDocs = authorizedDocs;
  const rerankInput = authorizedDocs.slice(0, config.rerankCandidateLimit);
  if (rerankInput.length > 1) {
    let scores: Map<string, number> | null = null;
    try {
      const payload = rerankInput.map((doc) => ({
        id: doc.docId,
        text: `${doc.title}\n${doc.body}`,
      }));
      scores = overrides.rerank
        ? await overrides.rerank(normalizedQuery, payload, options.signal)
        : await rerankSearchDocuments(db, config, normalizedQuery, payload, {
            signal: options.signal,
          });
      throwIfAborted(options.signal);
    } catch {
      throwIfAborted(options.signal);
      scores = null;
    }
    if (scores && scores.size > 0) {
      const baseOrder = new Map(orderedDocs.map((doc, index) => [doc.docId, index]));
      orderedDocs = [...orderedDocs].sort((a, b) => {
        const sa = scores!.get(a.docId) ?? Number.NEGATIVE_INFINITY;
        const sb = scores!.get(b.docId) ?? Number.NEGATIVE_INFINITY;
        if (sa !== sb) return sb - sa;
        return (baseOrder.get(a.docId) ?? 0) - (baseOrder.get(b.docId) ?? 0);
      });
      diagnostics.reranked = true;
    } else {
      diagnostics.degradedReasons.push(
        overrides.rerank || (config.rerankUrl && !config.modelCallsDisabled)
          ? 'rerank_failed_fallback_rrf'
          : 'rerank_unconfigured',
      );
    }
  }

  // Third defense: re-validate live permission/source again when assembling citations.
  throwIfAborted(options.signal);
  access = await resolveSearchAccess(db, userId, options.attemptId);
  const finalHints = orderedDocs.map(hintFromDocument);
  const finalHydrated = await hydrateLiveDocuments(db, userId, config, finalHints);
  const results: SearchContentResult[] = [];
  for (const doc of orderedDocs) {
    if (results.length >= limit) break;
    const fresh = finalHydrated.get(doc.docId);
    if (!fresh) continue;
    if (!isDocumentAuthorized(fresh, access)) continue;
    const result: SearchContentResult = {
      id: fresh.docId,
      title: fresh.title,
      text: fresh.body,
      version: fresh.contentVersion,
    };
    if (fresh.paperId) result.paperId = fresh.paperId;
    if (fresh.itemId) result.itemId = fresh.itemId;
    results.push(result);
  }
  throwIfAborted(options.signal);
  return { results, diagnostics };
}

/** Public search contract consumed by Tutor tools and routes. */
export async function searchContent(
  db: DbClient,
  userId: string,
  query: string,
  options: SearchContentOptions = {},
): Promise<SearchContentResult[]> {
  const execution = await runSearch(db, userId, query, options);
  return execution.results;
}

/** Same pipeline with diagnostics/injection seams for tests and health checks. */
export async function executeSearchContent(
  db: DbClient,
  userId: string,
  query: string,
  options: SearchContentOptions = {},
  overrides: SearchRuntimeOverrides = {},
): Promise<SearchExecution> {
  return runSearch(db, userId, query, options, overrides);
}
