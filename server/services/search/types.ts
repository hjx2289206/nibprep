import type { SearchConfig } from './config.js';

export type SearchDomain = 'public' | 'private';

export type SearchChunkRole =
  | 'passage_para'
  | 'question_stem'
  | 'listening_cue'
  | 'guidance_answer'
  | 'private_note'
  | 'private_material'
  | 'private_memory';

export type SearchSourceKind =
  | 'material_paragraph'
  | 'item_stem'
  | 'item_answer'
  | 'listening_cue'
  | 'memory'
  | 'private_document';

export interface SearchContentResult {
  id: string;
  title: string;
  text: string;
  paperId?: string;
  itemId?: string;
  version: string;
}

export interface SearchContentOptions {
  attemptId?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface SearchDocumentRecord {
  docId: string;
  domain: SearchDomain;
  collectionName: string;
  ownerUserId: string | null;
  sourceKind: SearchSourceKind;
  sourceId: string;
  paperId: string | null;
  itemId: string | null;
  canonicalItemId: string | null;
  materialId: string | null;
  segmentId: string | null;
  cueId: string | null;
  chunkRole: SearchChunkRole;
  title: string;
  body: string;
  contentHash: string;
  contentVersion: string;
  examType: string;
  reviewState: string;
  expiresAt: string | null;
  deletedAt: string | null;
}

export interface SearchVectorHit {
  docId: string;
  score: number;
  payload: Record<string, unknown>;
}

export interface SearchVectorStore {
  ensureCollection(collection: string, dim: number, domain: SearchDomain): Promise<void>;
  upsertPoint(
    collection: string,
    pointId: string,
    vector: number[],
    payload: Record<string, unknown>,
  ): Promise<void>;
  deletePoint(collection: string, pointId: string): Promise<void>;
  deleteByFilter(collection: string, filter: Record<string, unknown>): Promise<void>;
  search(
    collection: string,
    vector: number[],
    filter: Record<string, unknown>,
    limit: number,
    options?: { signal?: AbortSignal },
  ): Promise<SearchVectorHit[]>;
}

export interface SearchRuntimeOverrides {
  config?: Partial<SearchConfig>;
  vectorStore?: SearchVectorStore | null;
  embedQuery?: (text: string, signal?: AbortSignal) => Promise<number[] | null>;
  rerank?: (
    query: string,
    documents: Array<{ id: string; text: string }>,
    signal?: AbortSignal,
  ) => Promise<Map<string, number> | null>;
}

export class SearchError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, statusCode: number, message?: string) {
    super(message ?? code);
    this.name = 'SearchError';
    this.code = code;
    this.statusCode = statusCode;
  }
}
