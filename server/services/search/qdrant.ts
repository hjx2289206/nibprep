import crypto from 'node:crypto';
import type { SearchConfig } from './config.js';
import type {
  SearchDocumentRecord,
  SearchDomain,
  SearchVectorHit,
  SearchVectorStore,
} from './types.js';
import { combineSignals } from './text.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Qdrant accepts UUID or unsigned int point ids. Outbox rows keep readable
 * string ids (`memory:<id>`, `public:item:...`); map them deterministically to
 * UUIDs and retain the original id in payload.doc_id so upsert/delete match.
 */
export function qdrantPointUuid(pointId: string): string {
  if (UUID_RE.test(pointId)) return pointId.toLowerCase();
  const hex = crypto.createHash('sha256').update(pointId).digest('hex').slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const h = hex.join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export function buildVectorPayload(doc: SearchDocumentRecord): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    doc_id: doc.docId,
    domain: doc.domain,
    source_kind: doc.sourceKind,
    source_id: doc.sourceId,
    chunk_role: doc.chunkRole,
    content_hash: doc.contentHash,
    content_version: doc.contentVersion,
    exam_type: doc.examType,
    exam_year: 2025,
    is_fixture: 0,
    review_state: doc.reviewState,
    visibility: doc.domain,
    publish_state: 'published',
  };
  if (doc.paperId) payload.paper_id = doc.paperId;
  if (doc.itemId) payload.item_id = doc.itemId;
  if (doc.canonicalItemId ?? doc.itemId) payload.canonical_item_id = doc.canonicalItemId ?? doc.itemId;
  if (doc.materialId) payload.material_id = doc.materialId;
  if (doc.segmentId) payload.segment_id = doc.segmentId;
  if (doc.cueId) payload.cue_id = doc.cueId;
  if (doc.ownerUserId) {
    payload.owner_user_id = doc.ownerUserId;
    payload.user_id = doc.ownerUserId;
  }
  if (doc.sourceKind === 'memory') {
    payload.memory_id = doc.sourceId;
    payload.kind = 'memory';
  } else if (doc.domain === 'private') {
    payload.kind = doc.sourceKind;
  }
  if (doc.chunkRole === 'listening_cue') {
    payload.verification_status = 'human_verified';
  }
  return payload;
}

export function buildPublicVectorFilters(unlockedItemIds: string[]): {
  base: Record<string, unknown>;
  answers: Record<string, unknown> | null;
} {
  const must: Array<Record<string, unknown>> = [
    { key: 'domain', match: { value: 'public' } },
    { key: 'review_state', match: { value: 'reviewed' } },
    { key: 'exam_type', match: { value: 'cet4' } },
    { key: 'exam_year', match: { value: 2025 } },
    { key: 'is_fixture', match: { value: 0 } },
    { key: 'visibility', match: { value: 'public' } },
  ];
  const base = {
    must,
    must_not: [{ key: 'chunk_role', match: { value: 'guidance_answer' } }],
  };
  const unlocked = [...new Set(unlockedItemIds)].filter(Boolean);
  const answers =
    unlocked.length > 0
      ? {
          must: [
            ...must,
            { key: 'chunk_role', match: { value: 'guidance_answer' } },
            { key: 'item_id', match: { any: unlocked } },
          ],
        }
      : null;
  return { base, answers };
}

export function buildPrivateVectorFilter(userId: string): Record<string, unknown> {
  return {
    must: [
      { key: 'domain', match: { value: 'private' } },
      { key: 'user_id', match: { value: userId } },
    ],
  };
}

export interface QdrantClientOptions {
  url: string;
  apiKey?: string | null;
  timeoutMs?: number;
}

export class QdrantClient implements SearchVectorStore {
  private readonly baseUrl: string;
  private readonly apiKey: string | null;
  private readonly timeoutMs: number;
  private readonly ensured = new Set<string>();

  constructor(options: QdrantClientOptions) {
    this.baseUrl = options.url.replace(/\/+$/, '');
    this.apiKey = options.apiKey ?? null;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  private async request(
    method: string,
    path: string,
    body: unknown,
    options?: { signal?: AbortSignal; timeoutMs?: number; allow404?: boolean },
  ): Promise<{ status: number; payload: unknown }> {
    const combined = combineSignals(options?.signal, options?.timeoutMs ?? this.timeoutMs);
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (this.apiKey) headers['api-key'] = this.apiKey;
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: combined.signal,
      });
      if (res.status === 404 && options?.allow404) {
        await res.text().catch(() => '');
        return { status: 404, payload: null };
      }
      const text = await res.text().catch(() => '');
      if (!res.ok) {
        throw new Error(`QDRANT_HTTP_${res.status}: ${text.slice(0, 300)}`);
      }
      let payload: unknown = null;
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = null;
        }
      }
      return { status: res.status, payload };
    } finally {
      combined.cleanup();
    }
  }

  private async ensurePayloadIndexes(collection: string, domain: SearchDomain): Promise<void> {
    const fields: Array<{ field: string; schema: Record<string, unknown> }> = [
      { field: 'domain', schema: { type: 'keyword' } },
      { field: 'source_kind', schema: { type: 'keyword' } },
      { field: 'chunk_role', schema: { type: 'keyword' } },
      { field: 'doc_id', schema: { type: 'keyword' } },
    ];
    if (domain === 'public') {
      fields.push(
        { field: 'exam_type', schema: { type: 'keyword' } },
        { field: 'exam_year', schema: { type: 'integer' } },
        { field: 'is_fixture', schema: { type: 'integer' } },
        { field: 'review_state', schema: { type: 'keyword' } },
        { field: 'visibility', schema: { type: 'keyword' } },
        { field: 'paper_id', schema: { type: 'keyword' } },
        { field: 'item_id', schema: { type: 'keyword' } },
        { field: 'canonical_item_id', schema: { type: 'keyword' } },
      );
    } else {
      fields.push(
        { field: 'user_id', schema: { type: 'keyword', is_tenant: true } },
        { field: 'memory_id', schema: { type: 'keyword' } },
      );
    }
    for (const item of fields) {
      try {
        await this.request(
          'PUT',
          `/collections/${encodeURIComponent(collection)}/index?wait=true`,
          { field_name: item.field, field_schema: item.schema },
          { timeoutMs: 5000 },
        );
      } catch (err) {
        if (item.field === 'user_id' && item.schema.is_tenant) {
          // Older Qdrant without tenant-localised HNSW still supports keyword filtering.
          await this.request(
            'PUT',
            `/collections/${encodeURIComponent(collection)}/index?wait=true`,
            { field_name: item.field, field_schema: { type: 'keyword' } },
            { timeoutMs: 5000 },
          ).catch(() => undefined);
          continue;
        }
        // Index creation is best-effort: filtering still works without payload indexes.
        if (err instanceof Error && err.message.startsWith('QDRANT_HTTP_401')) throw err;
      }
    }
  }

  async ensureCollection(collection: string, dim: number, domain: SearchDomain): Promise<void> {
    const key = `${collection}:${dim}:${domain}`;
    if (this.ensured.has(key)) return;
    const create = await this.request(
      'PUT',
      `/collections/${encodeURIComponent(collection)}`,
      { vectors: { size: dim, distance: 'Cosine' } },
      { allow404: true },
    ).catch((err: unknown) => {
      if (err instanceof Error && /QDRANT_HTTP_409/.test(err.message)) return { status: 409, payload: null };
      throw err;
    });
    if (create.status === 409) {
      // Collection already exists; make sure its dimension matches this model.
      try {
        const info = await this.request(
          'GET',
          `/collections/${encodeURIComponent(collection)}`,
          undefined,
          { allow404: true, timeoutMs: 5000 },
        );
        const size = (info.payload as { result?: { config?: { params?: { vectors?: { size?: number } } } } } | null)
          ?.result?.config?.params?.vectors?.size;
        if (typeof size === 'number' && size !== dim) {
          throw new Error(`QDRANT_DIM_MISMATCH: collection=${collection} existing=${size} expected=${dim}`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('QDRANT_DIM_MISMATCH')) throw err;
      }
    }
    await this.ensurePayloadIndexes(collection, domain);
    this.ensured.add(key);
  }

  async upsertPoint(
    collection: string,
    pointId: string,
    vector: number[],
    payload: Record<string, unknown>,
  ): Promise<void> {
    const pointPayload = { ...payload, doc_id: pointId, source_point_id: pointId };
    await this.request(
      'PUT',
      `/collections/${encodeURIComponent(collection)}/points?wait=true`,
      { points: [{ id: qdrantPointUuid(pointId), vector, payload: pointPayload }] },
    );
  }

  async deletePoint(collection: string, pointId: string): Promise<void> {
    await this.request(
      'POST',
      `/collections/${encodeURIComponent(collection)}/points/delete?wait=true`,
      { points: [qdrantPointUuid(pointId)] },
      { allow404: true },
    );
  }

  async deleteByFilter(collection: string, filter: Record<string, unknown>): Promise<void> {
    await this.request(
      'POST',
      `/collections/${encodeURIComponent(collection)}/points/delete?wait=true`,
      { filter },
      { allow404: true },
    );
  }

  async search(
    collection: string,
    vector: number[],
    filter: Record<string, unknown>,
    limit: number,
    options?: { signal?: AbortSignal },
  ): Promise<SearchVectorHit[]> {
    const res = await this.request(
      'POST',
      `/collections/${encodeURIComponent(collection)}/points/search`,
      { vector, filter, limit, with_payload: true },
      { signal: options?.signal, allow404: true, timeoutMs: 5000 },
    );
    if (res.status === 404) return [];
    const payload = res.payload as { result?: unknown } | null;
    const result = Array.isArray(payload?.result) ? payload.result : [];
    const hits: SearchVectorHit[] = [];
    for (const item of result) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const score = typeof row.score === 'number' ? row.score : Number(row.score);
      if (!Number.isFinite(score)) continue;
      const hitPayload =
        row.payload && typeof row.payload === 'object' ? (row.payload as Record<string, unknown>) : {};
      const docId = typeof hitPayload.doc_id === 'string' ? hitPayload.doc_id : '';
      if (!docId) continue;
      hits.push({ docId, score, payload: hitPayload });
    }
    return hits;
  }
}

export function vectorStoreFromConfig(config: SearchConfig): SearchVectorStore | null {
  if (!config.qdrantUrl) return null;
  return new QdrantClient({ url: config.qdrantUrl, apiKey: config.qdrantApiKey });
}
