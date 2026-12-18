import type { DbClient } from '../../db/database.js';
import { loadSearchConfig, type SearchConfig } from './config.js';
import { enqueueQdrantOutbox } from './indexing.js';
import { embedSearchText } from './models.js';
import { buildVectorPayload, vectorStoreFromConfig } from './qdrant.js';
import {
  hintFromDocument,
  hintFromPayload,
  hydrateLiveDocuments,
} from './sources.js';
import type { SearchDocumentRecord, SearchDomain, SearchVectorStore } from './types.js';
import { asString, parseJsonObject } from './text.js';

export interface SearchOutboxOptions {
  limit?: number;
  leaseMs?: number;
  maxAttempts?: number;
  config?: SearchConfig;
  deps?: {
    vectorStore?: SearchVectorStore;
    embed?: (text: string, options?: { signal?: AbortSignal }) => Promise<number[] | null>;
  };
  signal?: AbortSignal;
}

export interface SearchOutboxBatchResult {
  claimed: number;
  done: number;
  retried: number;
  dead: number;
  skipped: number;
  idleReason?: string;
}

interface OutboxRow {
  outbox_id: number;
  collection_name: string;
  op: string;
  point_id: string | null;
  payload_jsonb: Record<string, unknown> | string | null;
  status: string;
  attempts: number;
  available_at: string | Date;
  last_error: string | null;
}

interface SearchDocumentRow {
  doc_id: string;
  domain: string;
  collection_name: string;
  owner_user_id: string | null;
  source_kind: string;
  source_id: string;
  paper_id: string | null;
  item_id: string | null;
  canonical_item_id: string | null;
  material_id: string | null;
  segment_id: string | null;
  cue_id: string | null;
  chunk_role: string;
  title: string;
  body: string;
  content_hash: string;
  content_version: string;
  exam_type: string;
  review_state: string;
  expires_at: string | Date | null;
  deleted_at: string | Date | null;
}

function rowToRecord(row: SearchDocumentRow, config: SearchConfig): SearchDocumentRecord {
  const iso = (v: string | Date | null) => (v instanceof Date ? v.toISOString() : v);
  return {
    docId: row.doc_id,
    domain: row.domain === 'private' ? 'private' : 'public',
    collectionName: row.collection_name || (row.domain === 'private' ? config.privateCollection : config.publicCollection),
    ownerUserId: row.owner_user_id,
    sourceKind: row.source_kind as SearchDocumentRecord['sourceKind'],
    sourceId: row.source_id,
    paperId: row.paper_id,
    itemId: row.item_id,
    canonicalItemId: row.canonical_item_id,
    materialId: row.material_id,
    segmentId: row.segment_id,
    cueId: row.cue_id,
    chunkRole: row.chunk_role as SearchDocumentRecord['chunkRole'],
    title: row.title,
    body: row.body,
    contentHash: row.content_hash,
    contentVersion: row.content_version,
    examType: row.exam_type,
    reviewState: row.review_state,
    expiresAt: iso(row.expires_at),
    deletedAt: iso(row.deleted_at),
  };
}

class PermanentOutboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentOutboxError';
  }
}

function payloadOf(row: OutboxRow): Record<string, unknown> {
  return parseJsonObject(row.payload_jsonb);
}

function domainOf(row: OutboxRow, payload: Record<string, unknown>, config: SearchConfig): SearchDomain {
  if (payload.domain === 'private') return 'private';
  if (payload.domain === 'public') return 'public';
  if (row.collection_name === config.privateCollection || row.collection_name.includes('private')) {
    return 'private';
  }
  return 'public';
}

async function markDone(db: DbClient, outboxId: number): Promise<void> {
  await db.execute(
    `UPDATE qdrant_outbox SET status = 'done', last_error = NULL WHERE outbox_id = $1`,
    [outboxId],
  );
}

async function markDead(db: DbClient, outboxId: number, error: string): Promise<void> {
  await db.execute(
    `UPDATE qdrant_outbox
        SET status = 'dead', last_error = $2
      WHERE outbox_id = $1`,
    [outboxId, error.slice(0, 500)],
  );
}

async function markRetryOrDead(
  db: DbClient,
  row: OutboxRow,
  error: string,
  maxAttempts: number,
): Promise<'retried' | 'dead'> {
  const attempts = Number(row.attempts ?? 1);
  if (attempts >= maxAttempts) {
    await markDead(db, row.outbox_id, error);
    return 'dead';
  }
  const backoffSeconds = Math.min(300, Math.max(2, 2 ** Math.min(8, attempts)));
  await db.execute(
    `UPDATE qdrant_outbox
        SET status = 'pending',
            available_at = NOW() + ($3::bigint * INTERVAL '1 second'),
            last_error = $2
      WHERE outbox_id = $1`,
    [row.outbox_id, error.slice(0, 500), backoffSeconds],
  );
  return 'retried';
}

async function releaseClaimedRow(db: DbClient, outboxId: number): Promise<void> {
  await db
    .execute(
      `UPDATE qdrant_outbox
          SET status = 'pending', available_at = NOW(), last_error = 'worker_aborted'
        WHERE outbox_id = $1 AND status = 'processing'`,
      [outboxId],
    )
    .catch(() => undefined);
}

async function loadDerivedDocument(
  db: DbClient,
  docId: string,
): Promise<SearchDocumentRow | undefined> {
  return db.queryOne<SearchDocumentRow>(
    `SELECT doc_id, domain, collection_name, owner_user_id, source_kind, source_id,
            paper_id, item_id, canonical_item_id, material_id, segment_id, cue_id,
            chunk_role, title, body, content_hash, content_version, exam_type,
            review_state, expires_at, deleted_at
       FROM search_documents WHERE doc_id = $1`,
    [docId],
  );
}

async function deleteDerivedRow(db: DbClient, docId: string): Promise<void> {
  await db.execute('DELETE FROM search_documents WHERE doc_id = $1', [docId]);
}

function embeddingTextFor(doc: SearchDocumentRecord): string {
  return `${doc.title}\n${doc.body}`;
}

/**
 * Processes a batch of ops.qdrant_outbox rows. Qdrant outages or missing
 * embedding config degrade retrieval (which keeps using PG lexical search);
 * outbox rows retry with backoff and dead-letter after maxAttempts.
 */
export async function processSearchOutboxBatch(
  db: DbClient,
  options: SearchOutboxOptions = {},
): Promise<SearchOutboxBatchResult> {
  const config = options.config ?? loadSearchConfig();
  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  const leaseMs = options.leaseMs ?? config.outboxLeaseMs;
  const maxAttempts = options.maxAttempts ?? config.outboxMaxAttempts;
  const store = options.deps?.vectorStore ?? vectorStoreFromConfig(config);
  if (!store) {
    return { claimed: 0, done: 0, retried: 0, dead: 0, skipped: 0, idleReason: 'qdrant_unconfigured' };
  }
  const canEmbed = Boolean(options.deps?.embed || (config.embeddingUrl && !config.modelCallsDisabled));

  const claimed = await db.withTransaction(async (tx) => {
    return tx.query<OutboxRow>(
      `WITH candidates AS (
         SELECT outbox_id
           FROM qdrant_outbox
          WHERE ((status = 'pending' AND available_at <= NOW())
                 OR (status = 'processing' AND available_at <= NOW()))
            AND ($3::boolean OR op <> 'upsert_point')
          ORDER BY CASE WHEN op = 'upsert_point' THEN 1 ELSE 0 END ASC, outbox_id ASC
          FOR UPDATE SKIP LOCKED
          LIMIT $1
       )
       UPDATE qdrant_outbox o
          SET status = 'processing',
              attempts = o.attempts + 1,
              available_at = NOW() + ($2::bigint * INTERVAL '1 millisecond')
         FROM candidates c
        WHERE o.outbox_id = c.outbox_id
       RETURNING o.*`,
      [limit, leaseMs, canEmbed],
    );
  });

  const result: SearchOutboxBatchResult = {
    claimed: claimed.length,
    done: 0,
    retried: 0,
    dead: 0,
    skipped: 0,
  };
  if (claimed.length === 0) return result;

  for (const row of claimed) {
    if (options.signal?.aborted) {
      await releaseClaimedRow(db, row.outbox_id);
      continue;
    }
    if (Number(row.attempts) > maxAttempts) {
      await markDead(db, row.outbox_id, 'max_attempts_exceeded');
      result.dead++;
      continue;
    }
    const payload = payloadOf(row);
    const collection = row.collection_name;
    const domain = domainOf(row, payload, config);
    try {
      const outcome = await processOutboxRow(db, config, store, row, payload, collection, domain, options, canEmbed);
      await markDone(db, row.outbox_id);
      result.done++;
      if (outcome === 'skipped') result.skipped++;
    } catch (err) {
      if (row.op === 'upsert_point' && !canEmbed) {
        await releaseClaimedRow(db, row.outbox_id);
        continue;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof PermanentOutboxError) {
        await markDead(db, row.outbox_id, message);
        result.dead++;
        continue;
      }
      const outcome = await markRetryOrDead(db, row, message, maxAttempts);
      if (outcome === 'dead') result.dead++;
      else result.retried++;
    }
  }
  return result;
}

async function processOutboxRow(
  db: DbClient,
  config: SearchConfig,
  store: SearchVectorStore,
  row: OutboxRow,
  payload: Record<string, unknown>,
  collection: string,
  domain: SearchDomain,
  options: SearchOutboxOptions,
  canEmbed: boolean,
): Promise<'applied' | 'skipped'> {
  if (row.op === 'upsert_point') {
    return applyUpsert(db, config, store, row, payload, collection, domain, options, canEmbed);
  }
  if (row.op === 'delete_point') {
    return applyDeletePoint(db, config, store, row, payload, collection, domain);
  }
  if (row.op === 'delete_by_filter') {
    return applyDeleteByFilter(db, config, store, row, payload, collection, domain);
  }
  throw new PermanentOutboxError(`UNSUPPORTED_OUTBOX_OP: ${row.op}`);
}

async function applyUpsert(
  db: DbClient,
  config: SearchConfig,
  store: SearchVectorStore,
  row: OutboxRow,
  payload: Record<string, unknown>,
  collection: string,
  domain: SearchDomain,
  options: SearchOutboxOptions,
  canEmbed: boolean,
): Promise<'applied' | 'skipped'> {
  const docId = asString(payload.doc_id ?? row.point_id).trim();
  if (!docId) throw new PermanentOutboxError('UPSERT_MISSING_POINT_ID');
  const derived = await loadDerivedDocument(db, docId);
  if (!derived || derived.deleted_at) {
    await store.deletePoint(collection, docId);
    if (derived) await deleteDerivedRow(db, docId);
    return 'skipped';
  }
  const doc = rowToRecord(derived, config);
  if (doc.expiresAt && Date.parse(doc.expiresAt) <= Date.now()) {
    await store.deletePoint(collection, docId);
    await deleteDerivedRow(db, docId);
    return 'skipped';
  }
  const payloadHash = asString(payload.content_hash);
  if (payloadHash && payloadHash !== doc.contentHash) {
    // Old outbox op must never overwrite a newer version.
    return 'skipped';
  }

  const ownerId = doc.ownerUserId ?? '';
  const hydrated = await hydrateLiveDocuments(db, ownerId, config, [hintFromDocument(doc)]);
  const fresh = hydrated.get(docId);
  if (!fresh) {
    await store.deletePoint(collection, docId);
    await deleteDerivedRow(db, docId);
    return 'skipped';
  }
  if (fresh.contentHash !== doc.contentHash) {
    // Live source changed after this op was queued; delete the stale vector and
    // let the next sync/rebuild enqueue the current content.
    await store.deletePoint(collection, docId);
    await db.execute(
      `UPDATE search_documents
          SET qdrant_status = 'stale', qdrant_hash = NULL, updated_at = NOW()
        WHERE doc_id = $1 AND content_hash = $2`,
      [docId, doc.contentHash],
    );
    return 'skipped';
  }

  if (!canEmbed) throw new Error('EMBEDDING_UNAVAILABLE');
  const text = embeddingTextFor(doc);
  const vector = options.deps?.embed
    ? await options.deps.embed(text, { signal: options.signal })
    : await embedSearchText(db, config, text, { signal: options.signal });
  if (!vector || vector.length === 0) throw new Error('EMBEDDING_UNAVAILABLE');

  try {
    await store.ensureCollection(collection, vector.length, domain);
    await store.upsertPoint(collection, docId, vector, buildVectorPayload(doc));
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('QDRANT_DIM_MISMATCH')) {
      throw new PermanentOutboxError(err.message);
    }
    throw err;
  }
  await db.execute(
    `UPDATE search_documents
        SET qdrant_status = 'indexed',
            qdrant_hash = content_hash,
            qdrant_synced_at = NOW(),
            updated_at = NOW()
      WHERE doc_id = $1 AND content_hash = $2`,
    [docId, doc.contentHash],
  );
  return 'applied';
}

async function applyDeletePoint(
  db: DbClient,
  config: SearchConfig,
  store: SearchVectorStore,
  row: OutboxRow,
  payload: Record<string, unknown>,
  collection: string,
  _domain: SearchDomain,
): Promise<'applied' | 'skipped'> {
  const docId = asString(payload.doc_id ?? row.point_id).trim();
  if (!docId) throw new PermanentOutboxError('DELETE_MISSING_POINT_ID');

  const derived = await loadDerivedDocument(db, docId);
  let liveExists = false;
  if (derived) {
    const doc = rowToRecord(derived, config);
    const hydrated = await hydrateLiveDocuments(db, doc.ownerUserId ?? '', config, [hintFromDocument(doc)]);
    liveExists = hydrated.has(docId);
  } else {
    const owner = asString(payload.user_id ?? payload.owner_user_id);
    const hint = hintFromPayload(docId, payload);
    if (!hint.sourceKind && !hint.memoryId && docId.startsWith('memory:')) {
      hint.sourceKind = 'memory';
      hint.memoryId = docId.slice('memory:'.length);
    }
    const hydrated = await hydrateLiveDocuments(db, owner, config, [hint]);
    liveExists = hydrated.has(docId);
  }
  if (liveExists) {
    // Deletion is stale: current live content must win.
    return 'skipped';
  }
  await store.deletePoint(collection, docId);
  if (derived) await deleteDerivedRow(db, docId);
  return 'applied';
}

async function applyDeleteByFilter(
  db: DbClient,
  config: SearchConfig,
  store: SearchVectorStore,
  row: OutboxRow,
  payload: Record<string, unknown>,
  collection: string,
  _domain: SearchDomain,
): Promise<'applied' | 'skipped'> {
  const itemId = asString(payload.canonical_item_id ?? payload.item_id).trim();
  let filter: Record<string, unknown> | null = null;
  if (payload.filter && typeof payload.filter === 'object' && !Array.isArray(payload.filter)) {
    filter = payload.filter as Record<string, unknown>;
  } else if (itemId) {
    filter = {
      must: [
        { key: 'domain', match: { value: 'public' } },
        { key: 'canonical_item_id', match: { value: itemId } },
      ],
    };
  }
  if (!filter) throw new PermanentOutboxError('DELETE_FILTER_MISSING');

  if (itemId) {
    const hydrated = await hydrateLiveDocuments(db, '', config, [
      { docId: `public:item:${itemId}:stem`, sourceKind: 'item_stem', itemId },
      { docId: `public:item:${itemId}:answer`, sourceKind: 'item_answer', itemId },
    ]);
    if (hydrated.size > 0) return 'skipped';
  }
  await store.deleteByFilter(collection, filter);
  if (itemId) {
    await db.execute(
      `DELETE FROM search_documents
        WHERE domain = 'public' AND (item_id = $1 OR canonical_item_id = $1)`,
      [itemId],
    );
  }
  return 'applied';
}

export async function enqueueDeleteByCanonicalItem(
  tx: DbClient,
  itemId: string,
  config: SearchConfig = loadSearchConfig(),
): Promise<void> {
  await enqueueQdrantOutbox(tx, {
    collectionName: config.publicCollection,
    op: 'delete_by_filter',
    pointId: null,
    payload: {
      domain: 'public',
      canonical_item_id: itemId,
      item_id: itemId,
      deleted: true,
    },
  });
}
