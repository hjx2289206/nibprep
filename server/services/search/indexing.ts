import type { DbClient } from '../../db/database.js';
import { loadSearchConfig, type SearchConfig } from './config.js';
import {
  loadAllPrivateDocumentsForRebuild,
  loadPublicDocuments,
  loadMemoryRowsForUser,
  documentFromMemoryRowForSync,
  privateDocumentRowToDoc,
} from './sources.js';
import { SearchError, type SearchDocumentRecord, type SearchDomain } from './types.js';

export interface QdrantOutboxInput {
  collectionName: string;
  op: 'upsert_point' | 'delete_point' | 'delete_by_filter';
  pointId: string | null;
  payload: Record<string, unknown>;
}

export async function enqueueQdrantOutbox(
  tx: DbClient,
  input: QdrantOutboxInput,
): Promise<number> {
  const row = await tx.queryOne<{ outbox_id: number }>(
    `INSERT INTO qdrant_outbox (collection_name, op, point_id, payload_jsonb)
     VALUES ($1, $2, $3, $4::jsonb)
     RETURNING outbox_id`,
    [
      input.collectionName,
      input.op,
      input.pointId,
      JSON.stringify(input.payload),
    ],
  );
  return Number(row?.outbox_id ?? 0);
}

function outboxUpsertPayload(
  doc: SearchDocumentRecord,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    doc_id: doc.docId,
    domain: doc.domain,
    source_kind: doc.sourceKind,
    source_id: doc.sourceId,
    owner_user_id: doc.ownerUserId,
    user_id: doc.ownerUserId,
    paper_id: doc.paperId,
    item_id: doc.itemId,
    canonical_item_id: doc.canonicalItemId ?? doc.itemId,
    material_id: doc.materialId,
    segment_id: doc.segmentId,
    cue_id: doc.cueId,
    chunk_role: doc.chunkRole,
    content_hash: doc.contentHash,
    content_version: doc.contentVersion,
    collection_name: doc.collectionName,
  };
  if (doc.sourceKind === 'memory') {
    payload.memory_id = doc.sourceId;
    payload.kind = 'memory';
  }
  if (extra) Object.assign(payload, extra);
  return payload;
}

function outboxDeletePayload(doc: {
  docId: string;
  domain: string;
  ownerUserId: string | null;
  sourceKind: string;
  sourceId: string;
  itemId: string | null;
  canonicalItemId: string | null;
  contentHash: string | null;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    doc_id: doc.docId,
    domain: doc.domain,
    source_kind: doc.sourceKind,
    source_id: doc.sourceId,
    content_hash: doc.contentHash,
    deleted: true,
  };
  if (doc.ownerUserId) {
    payload.owner_user_id = doc.ownerUserId;
    payload.user_id = doc.ownerUserId;
  }
  if (doc.itemId) payload.item_id = doc.itemId;
  if (doc.canonicalItemId) payload.canonical_item_id = doc.canonicalItemId;
  if (doc.sourceKind === 'memory') {
    payload.memory_id = doc.sourceId;
    payload.kind = 'memory';
  }
  return payload;
}

export interface WriteDocumentResult {
  enqueued: boolean;
  unchangedIndexed: boolean;
}

/**
 * Upserts one derived index row and, when its content/collection changed (or
 * force=true), enqueues an idempotent outbox upsert in the same transaction.
 */
export async function writeSearchDocument(
  tx: DbClient,
  doc: SearchDocumentRecord,
  options?: { force?: boolean; extraPayload?: Record<string, unknown> },
): Promise<WriteDocumentResult> {
  const force = options?.force === true;
  const existing = await tx.queryOne<{
    content_hash: string;
    collection_name: string;
    qdrant_status: string;
    qdrant_hash: string | null;
    qdrant_synced_at: string | null;
    deleted_at: string | null;
  }>(
    `SELECT content_hash, collection_name, qdrant_status, qdrant_hash, qdrant_synced_at, deleted_at
       FROM search_documents WHERE doc_id = $1`,
    [doc.docId],
  );
  const sameContent = Boolean(
    existing &&
      existing.content_hash === doc.contentHash &&
      existing.collection_name === doc.collectionName &&
      existing.deleted_at === null,
  );
  const keep = sameContent && !force;
  if (keep) {
    // Content already matches: never rewrite search_documents just to re-check.
    if (existing!.qdrant_status === 'indexed') {
      return { enqueued: false, unchangedIndexed: true };
    }
    const pending = await tx.queryOne<{ outbox_id: number }>(
      `SELECT outbox_id FROM qdrant_outbox
        WHERE collection_name = $1
          AND op = 'upsert_point'
          AND point_id = $2
          AND status IN ('pending', 'processing')
          AND payload_jsonb->>'content_hash' = $3
        LIMIT 1`,
      [doc.collectionName, doc.docId, doc.contentHash],
    );
    if (!pending) {
      await enqueueQdrantOutbox(tx, {
        collectionName: doc.collectionName,
        op: 'upsert_point',
        pointId: doc.docId,
        payload: outboxUpsertPayload(doc, options?.extraPayload),
      });
      return { enqueued: true, unchangedIndexed: false };
    }
    return { enqueued: false, unchangedIndexed: false };
  }
  const nextStatus = 'pending';
  const nextHash = null;
  const nextSyncedAt = null;

  await tx.execute(
    `INSERT INTO search_documents
       (doc_id, domain, collection_name, owner_user_id, source_kind, source_id,
        paper_id, item_id, canonical_item_id, material_id, segment_id, cue_id,
        chunk_role, title, body, content_hash, content_version, exam_type,
        review_state, expires_at, deleted_at, qdrant_status, qdrant_hash,
        qdrant_synced_at, created_at, updated_at)
     VALUES
       ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
        $17, $18, $19, $20, NULL, $21, $22, $23, NOW(), NOW())
     ON CONFLICT (doc_id) DO UPDATE SET
       domain = EXCLUDED.domain,
       collection_name = EXCLUDED.collection_name,
       owner_user_id = EXCLUDED.owner_user_id,
       source_kind = EXCLUDED.source_kind,
       source_id = EXCLUDED.source_id,
       paper_id = EXCLUDED.paper_id,
       item_id = EXCLUDED.item_id,
       canonical_item_id = EXCLUDED.canonical_item_id,
       material_id = EXCLUDED.material_id,
       segment_id = EXCLUDED.segment_id,
       cue_id = EXCLUDED.cue_id,
       chunk_role = EXCLUDED.chunk_role,
       title = EXCLUDED.title,
       body = EXCLUDED.body,
       content_hash = EXCLUDED.content_hash,
       content_version = EXCLUDED.content_version,
       exam_type = EXCLUDED.exam_type,
       review_state = EXCLUDED.review_state,
       expires_at = EXCLUDED.expires_at,
       deleted_at = NULL,
       qdrant_status = EXCLUDED.qdrant_status,
       qdrant_hash = EXCLUDED.qdrant_hash,
       qdrant_synced_at = EXCLUDED.qdrant_synced_at,
       updated_at = NOW()`,
    [
      doc.docId,
      doc.domain,
      doc.collectionName,
      doc.ownerUserId,
      doc.sourceKind,
      doc.sourceId,
      doc.paperId,
      doc.itemId,
      doc.canonicalItemId,
      doc.materialId,
      doc.segmentId,
      doc.cueId,
      doc.chunkRole,
      doc.title,
      doc.body,
      doc.contentHash,
      doc.contentVersion,
      doc.examType,
      doc.reviewState,
      doc.expiresAt,
      nextStatus,
      nextHash,
      nextSyncedAt,
    ],
  );

  // Changed (or forced) content: queue an upsert unless the same hash is already queued.
  const pending = await tx.queryOne<{ outbox_id: number }>(
    `SELECT outbox_id FROM qdrant_outbox
      WHERE collection_name = $1
        AND op = 'upsert_point'
        AND point_id = $2
        AND status IN ('pending', 'processing')
        AND payload_jsonb->>'content_hash' = $3
      LIMIT 1`,
    [doc.collectionName, doc.docId, doc.contentHash],
  );
  if (!pending) {
    await enqueueQdrantOutbox(tx, {
      collectionName: doc.collectionName,
      op: 'upsert_point',
      pointId: doc.docId,
      payload: outboxUpsertPayload(doc, options?.extraPayload),
    });
  }
  return { enqueued: !pending, unchangedIndexed: false };
}

export interface StaleDocumentRow {
  docId: string;
  domain: string;
  collectionName: string;
  ownerUserId: string | null;
  sourceKind: string;
  sourceId: string;
  itemId: string | null;
  canonicalItemId: string | null;
  contentHash: string | null;
}

export async function deleteSearchDocumentAndEnqueue(
  tx: DbClient,
  row: StaleDocumentRow,
  fallbackCollectionName: string,
): Promise<void> {
  const existing = await tx.queryOne<{
    doc_id: string;
    collection_name: string;
    domain: string;
    owner_user_id: string | null;
    source_kind: string;
    source_id: string;
    item_id: string | null;
    canonical_item_id: string | null;
    content_hash: string;
  }>(
    `SELECT doc_id, collection_name, domain, owner_user_id, source_kind, source_id,
            item_id, canonical_item_id, content_hash
       FROM search_documents WHERE doc_id = $1`,
    [row.docId],
  );
  if (!existing) return;
  await tx.execute('DELETE FROM search_documents WHERE doc_id = $1', [row.docId]);
  const collection = existing.collection_name || row.collectionName || fallbackCollectionName;
  await enqueueQdrantOutbox(tx, {
    collectionName: collection,
    op: 'delete_point',
    pointId: existing.doc_id,
    payload: outboxDeletePayload({
      docId: existing.doc_id,
      domain: existing.domain,
      ownerUserId: existing.owner_user_id,
      sourceKind: existing.source_kind,
      sourceId: existing.source_id,
      itemId: existing.item_id,
      canonicalItemId: existing.canonical_item_id,
      contentHash: existing.content_hash,
    }),
  });
}

export interface PrivateDocumentInput {
  userId: string;
  sourceId: string;
  kind?: 'note' | 'material';
  title: string;
  body: string;
  contentVersion?: string;
  expiresAt?: string | null;
}

export async function upsertPrivateSearchDocument(
  db: DbClient,
  input: PrivateDocumentInput,
): Promise<SearchDocumentRecord> {
  const userId = input.userId?.trim();
  const sourceId = input.sourceId?.trim();
  const title = input.title?.trim() ?? '';
  const body = input.body?.trim() ?? '';
  if (!userId) throw new SearchError('AUTH_REQUIRED', 401, 'Authentication required');
  if (!sourceId || !body) {
    throw new SearchError('INVALID_PRIVATE_DOCUMENT', 400, 'sourceId and body are required');
  }
  const kind = input.kind === 'material' ? 'material' : 'note';
  const expiresAt = input.expiresAt ? input.expiresAt : null;
  if (expiresAt && Number.isNaN(Date.parse(expiresAt))) {
    throw new SearchError('INVALID_EXPIRES_AT', 400, 'Invalid expiresAt');
  }
  const config = loadSearchConfig();

  return db.withTransaction(async (tx) => {
    const existing = await tx.queryOne<{ doc_id: string }>(
      `SELECT doc_id FROM search_private_documents WHERE user_id = $1 AND source_id = $2`,
      [userId, sourceId],
    );
    const docId = existing?.doc_id ?? `private:${userId}:${sourceId}`;
    const row = await tx.queryOne<Record<string, unknown>>(
      `INSERT INTO search_private_documents
         (doc_id, user_id, source_id, kind, title, body, content_version, expires_at, deleted_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NOW())
       ON CONFLICT (user_id, source_id) DO UPDATE SET
         kind = EXCLUDED.kind,
         title = EXCLUDED.title,
         body = EXCLUDED.body,
         content_version = EXCLUDED.content_version,
         expires_at = EXCLUDED.expires_at,
         deleted_at = NULL,
         updated_at = NOW()
       RETURNING *`,
      [docId, userId, sourceId, kind, title, body, input.contentVersion?.trim() || '1', expiresAt],
    );
    const doc = privateDocumentRowToDoc(row!, config);
    if (!doc) throw new SearchError('INVALID_PRIVATE_DOCUMENT', 400, 'Invalid private document');
    await writeSearchDocument(tx, doc);
    return doc;
  });
}

export async function deletePrivateSearchDocument(
  db: DbClient,
  input: { userId: string; sourceId: string },
): Promise<boolean> {
  const config = loadSearchConfig();
  return db.withTransaction(async (tx) => {
    const row = await tx.queryOne<{ doc_id: string; user_id: string }>(
      `SELECT doc_id, user_id FROM search_private_documents
        WHERE user_id = $1 AND source_id = $2
        FOR UPDATE`,
      [input.userId, input.sourceId],
    );
    if (!row) return false;
    await tx.execute(
      `UPDATE search_private_documents
          SET deleted_at = COALESCE(deleted_at, NOW()), updated_at = NOW()
        WHERE doc_id = $1`,
      [row.doc_id],
    );
    const doc = await tx.queryOne<{
      doc_id: string;
      collection_name: string;
      domain: string;
      owner_user_id: string | null;
      source_kind: string;
      source_id: string;
      item_id: string | null;
      canonical_item_id: string | null;
      content_hash: string;
    }>(
      `SELECT doc_id, collection_name, domain, owner_user_id, source_kind, source_id,
              item_id, canonical_item_id, content_hash
         FROM search_documents WHERE doc_id = $1`,
      [row.doc_id],
    );
    if (doc) {
      await deleteSearchDocumentAndEnqueue(
        tx,
        {
          docId: doc.doc_id,
          domain: doc.domain,
          collectionName: doc.collection_name,
          ownerUserId: doc.owner_user_id,
          sourceKind: doc.source_kind,
          sourceId: doc.source_id,
          itemId: doc.item_id,
          canonicalItemId: doc.canonical_item_id,
          contentHash: doc.content_hash,
        },
        config.privateCollection,
      );
    } else {
      await enqueueQdrantOutbox(tx, {
        collectionName: config.privateCollection,
        op: 'delete_point',
        pointId: row.doc_id,
        payload: {
          doc_id: row.doc_id,
          domain: 'private',
          source_kind: 'private_document',
          source_id: input.sourceId,
          owner_user_id: input.userId,
          user_id: input.userId,
          deleted: true,
        },
      });
    }
    return true;
  });
}

async function memoryEpochs(db: DbClient, userIds?: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  try {
    const rows = userIds && userIds.length > 0
      ? await db.query<{ user_id: string; memory_epoch: number | null }>(
          'SELECT user_id, memory_epoch FROM users WHERE user_id = ANY($1::text[])',
          [userIds],
        )
      : await db.query<{ user_id: string; memory_epoch: number | null }>(
          'SELECT user_id, memory_epoch FROM users',
        );
    for (const row of rows) map.set(String(row.user_id), Number(row.memory_epoch ?? 0));
  } catch {
    // memory_epoch is added by 0002; older isolated fixtures may lack it.
  }
  return map;
}

/** Syncs one user's live memories into search_documents + outbox. */
export async function syncUserMemories(
  db: DbClient,
  userId: string,
  options?: { force?: boolean; config?: SearchConfig },
): Promise<{ upserted: number; enqueued: number; deleted: number }> {
  const config = options?.config ?? loadSearchConfig();
  const force = options?.force === true;
  return db.withTransaction(async (tx) => {
    const epochs = await memoryEpochs(tx, [userId]);
    const memoryEpoch = epochs.get(userId) ?? 0;
    const rows = await loadMemoryRowsForUser(tx, userId);
    const liveIds = new Set<string>();
    let upserted = 0;
    let enqueued = 0;
    for (const row of rows) {
      const doc = documentFromMemoryRowForSync(row, config);
      if (!doc) continue;
      liveIds.add(doc.docId);
      const result = await writeSearchDocument(tx, doc, {
        force,
        extraPayload: { memory_epoch: memoryEpoch },
      });
      upserted++;
      if (result.enqueued) enqueued++;
    }
    const existing = await tx.query<{
      doc_id: string;
      collection_name: string;
      domain: string;
      owner_user_id: string | null;
      source_kind: string;
      source_id: string;
      item_id: string | null;
      canonical_item_id: string | null;
      content_hash: string;
    }>(
      `SELECT doc_id, collection_name, domain, owner_user_id, source_kind, source_id,
              item_id, canonical_item_id, content_hash
         FROM search_documents
        WHERE domain = 'private' AND owner_user_id = $1 AND source_kind = 'memory'`,
      [userId],
    );
    let deleted = 0;
    for (const row of existing) {
      if (liveIds.has(row.doc_id)) continue;
      await deleteSearchDocumentAndEnqueue(
        tx,
        {
          docId: row.doc_id,
          domain: row.domain,
          collectionName: row.collection_name,
          ownerUserId: row.owner_user_id,
          sourceKind: row.source_kind,
          sourceId: row.source_id,
          itemId: row.item_id,
          canonicalItemId: row.canonical_item_id,
          contentHash: row.content_hash,
        },
        config.privateCollection,
      );
      deleted++;
    }
    return { upserted, enqueued, deleted };
  });
}

export interface RebuildResult {
  scanned: number;
  upserted: number;
  enqueued: number;
  deleted: number;
}

export interface RebuildOptions {
  domains?: SearchDomain[];
  userId?: string;
  force?: boolean;
  config?: SearchConfig;
  batchSize?: number;
}

/**
 * Rebuilds the PG derived index from authoritative core/private sources.
 * Qdrant writes are queued through ops.qdrant_outbox; PG permissions always win
 * and stale/deleted rows are removed with matching outbox delete operations.
 */
export async function rebuildSearchIndex(
  db: DbClient,
  options: RebuildOptions = {},
): Promise<RebuildResult> {
  const config = options.config ?? loadSearchConfig();
  const domains = options.domains ?? (['public', 'private'] as SearchDomain[]);
  const force = options.force !== false;
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 50, 200));

  const existingBefore = await db.query<{
    doc_id: string;
    domain: string;
    collection_name: string;
    owner_user_id: string | null;
    source_kind: string;
    source_id: string;
    item_id: string | null;
    canonical_item_id: string | null;
    content_hash: string;
    qdrant_status: string;
    deleted_at: string | Date | null;
  }>(
    `SELECT doc_id, domain, collection_name, owner_user_id, source_kind, source_id,
            item_id, canonical_item_id, content_hash, qdrant_status, deleted_at
       FROM search_documents`,
  );
  const existingById = new Map(existingBefore.map((row) => [row.doc_id, row]));

  const allDocs: SearchDocumentRecord[] = [];
  if (domains.includes('public')) {
    allDocs.push(...(await loadPublicDocuments(db, config)));
  }
  if (domains.includes('private')) {
    allDocs.push(...(await loadAllPrivateDocumentsForRebuild(db, config, { userId: options.userId })));
  }
  const uniqueDocs = new Map<string, SearchDocumentRecord>();
  for (const doc of allDocs) uniqueDocs.set(doc.docId, doc);
  const liveDocs = [...uniqueDocs.values()];

  const userIds = new Set<string>();
  for (const doc of liveDocs) if (doc.domain === 'private' && doc.ownerUserId) userIds.add(doc.ownerUserId);
  const epochs = await memoryEpochs(db, [...userIds]);

  let upserted = 0;
  let enqueued = 0;
  let didWrite = false;
  for (let i = 0; i < liveDocs.length; i += batchSize) {
    const batch = liveDocs.slice(i, i + batchSize);
    const candidates = batch.filter((doc) => {
      if (force) return true;
      const existing = existingById.get(doc.docId);
      if (!existing) return true;
      const sameContent =
        existing.content_hash === doc.contentHash &&
        existing.collection_name === doc.collectionName &&
        existing.deleted_at === null;
      if (!sameContent) return true;
      return existing.qdrant_status !== 'indexed';
    });
    if (candidates.length === 0) continue;
    await db.withTransaction(async (tx) => {
      for (const doc of candidates) {
        const existing = existingById.get(doc.docId);
        const sameContent = Boolean(
          existing &&
            existing.content_hash === doc.contentHash &&
            existing.collection_name === doc.collectionName &&
            existing.deleted_at === null,
        );
        const extra =
          doc.sourceKind === 'memory'
            ? { memory_epoch: epochs.get(doc.ownerUserId ?? '') ?? 0 }
            : undefined;
        const result = await writeSearchDocument(tx, doc, { force, extraPayload: extra });
        if (force || !sameContent) {
          upserted++;
          didWrite = true;
        }
        if (result.enqueued) {
          enqueued++;
          didWrite = true;
        }
      }
    });
  }

  // Existing rows in scope compared against live set; stale rows deleted + outbox delete.
  const existingRows = existingBefore;
  const liveIds = new Set(liveDocs.map((doc) => doc.docId));
  const staleRows = existingRows.filter((row) => {
    if (liveIds.has(row.doc_id)) return false;
    if (row.domain === 'public') return domains.includes('public');
    if (row.domain === 'private') {
      if (!domains.includes('private')) return false;
      if (options.userId && row.owner_user_id !== options.userId) return false;
      return true;
    }
    return false;
  });

  let deleted = 0;
  for (let i = 0; i < staleRows.length; i += batchSize) {
    const batch = staleRows.slice(i, i + batchSize);
    await db.withTransaction(async (tx) => {
      for (const row of batch) {
        await deleteSearchDocumentAndEnqueue(
          tx,
          {
            docId: row.doc_id,
            domain: row.domain,
            collectionName: row.collection_name,
            ownerUserId: row.owner_user_id,
            sourceKind: row.source_kind,
            sourceId: row.source_id,
            itemId: row.item_id,
            canonicalItemId: row.canonical_item_id,
            contentHash: row.content_hash,
          },
          row.domain === 'public' ? config.publicCollection : config.privateCollection,
        );
        deleted++;
        didWrite = true;
      }
    });
  }

  if (force || didWrite) {
    await db.withTransaction(async (tx) => {
      const collections: Array<{ name: string; domain: SearchDomain }> = [];
      if (domains.includes('public')) collections.push({ name: config.publicCollection, domain: 'public' });
      if (domains.includes('private')) collections.push({ name: config.privateCollection, domain: 'private' });
      for (const col of collections) {
        const current = await tx.queryOne<{ generation: number }>(
          'SELECT generation FROM search_index_state WHERE collection_name = $1',
          [col.name],
        );
        const generation = Number(current?.generation ?? 0) + 1;
        await tx.execute(
          `INSERT INTO search_index_state
             (collection_name, domain, embedding_model, embedding_dim, generation, last_rebuilt_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
           ON CONFLICT (collection_name) DO UPDATE SET
             domain = EXCLUDED.domain,
             embedding_model = EXCLUDED.embedding_model,
             embedding_dim = EXCLUDED.embedding_dim,
             generation = EXCLUDED.generation,
             last_rebuilt_at = NOW(),
             updated_at = NOW()`,
          [
            col.name,
            col.domain,
            config.embeddingModel,
            config.embeddingDim,
            generation,
          ],
        );
      }
    });
  }

  return { scanned: liveDocs.length, upserted, enqueued, deleted };
}

/**
 * Expires private documents / memories: removes derived rows and queues Qdrant
 * deletes. Search already excludes them via live filters before cleanup runs.
 */
export async function cleanupExpiredSearchDocuments(
  db: DbClient,
  options?: { config?: SearchConfig },
): Promise<{ expiredPrivateDocs: number; expiredMemories: number; enqueued: number }> {
  const config = options?.config ?? loadSearchConfig();
  let expiredPrivateDocs = 0;
  let expiredMemories = 0;
  let enqueued = 0;

  await db.withTransaction(async (tx) => {
    const expiredDocs = await tx.query<{ doc_id: string }>(
      `UPDATE search_private_documents d
          SET deleted_at = NOW(), updated_at = NOW()
         WHERE d.deleted_at IS NULL
           AND d.expires_at IS NOT NULL
           AND d.expires_at <= NOW()
         RETURNING d.doc_id`,
    );
    const ids = expiredDocs.map((row) => row.doc_id);
    if (ids.length > 0) {
      const indexRows = await tx.query<{
        doc_id: string;
        collection_name: string;
        domain: string;
        owner_user_id: string | null;
        source_kind: string;
        source_id: string;
        item_id: string | null;
        canonical_item_id: string | null;
        content_hash: string;
      }>(
        `SELECT doc_id, collection_name, domain, owner_user_id, source_kind, source_id,
                item_id, canonical_item_id, content_hash
           FROM search_documents
          WHERE doc_id = ANY($1::text[])`,
        [ids],
      );
      for (const row of indexRows) {
        await deleteSearchDocumentAndEnqueue(
          tx,
          {
            docId: row.doc_id,
            domain: row.domain,
            collectionName: row.collection_name,
            ownerUserId: row.owner_user_id,
            sourceKind: row.source_kind,
            sourceId: row.source_id,
            itemId: row.item_id,
            canonicalItemId: row.canonical_item_id,
            contentHash: row.content_hash,
          },
          config.privateCollection,
        );
        expiredPrivateDocs++;
        enqueued++;
      }
      // Private docs that were expired before ever entering search_documents.
      expiredPrivateDocs = Math.max(expiredPrivateDocs, ids.length);
    }

    const hasMemories = await tx.queryOne<{ reg: string | null }>(
      `SELECT to_regclass('user_memories')::text AS reg`,
    );
    if (hasMemories?.reg) {
      const deadMemories = await tx.query<{ memory_id: string }>(
        `SELECT memory_id FROM user_memories
          WHERE deleted_at IS NOT NULL
             OR status <> 'active'
             OR active = FALSE
             OR statement = '[DELETED]'
             OR (decay_at IS NOT NULL AND decay_at <= NOW())`,
      );
      if (deadMemories.length > 0) {
        const memoryDocIds = deadMemories.map((row) => `memory:${row.memory_id}`);
        const indexRows = await tx.query<{
          doc_id: string;
          collection_name: string;
          domain: string;
          owner_user_id: string | null;
          source_kind: string;
          source_id: string;
          item_id: string | null;
          canonical_item_id: string | null;
          content_hash: string;
        }>(
          `SELECT doc_id, collection_name, domain, owner_user_id, source_kind, source_id,
                  item_id, canonical_item_id, content_hash
             FROM search_documents
            WHERE doc_id = ANY($1::text[])`,
          [memoryDocIds],
        );
        for (const row of indexRows) {
          await deleteSearchDocumentAndEnqueue(
            tx,
            {
              docId: row.doc_id,
              domain: row.domain,
              collectionName: row.collection_name,
              ownerUserId: row.owner_user_id,
              sourceKind: row.source_kind,
              sourceId: row.source_id,
              itemId: row.item_id,
              canonicalItemId: row.canonical_item_id,
              contentHash: row.content_hash,
            },
            config.privateCollection,
          );
          expiredMemories++;
          enqueued++;
        }
      }
    }
  });

  return { expiredPrivateDocs, expiredMemories, enqueued };
}
