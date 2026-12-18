import type { DbClient } from '../../db/database.js';
import type { SearchConfig } from './config.js';
import type { SearchDocumentRecord, SearchDomain } from './types.js';
import {
  asString,
  buildTextCandidatePredicate,
  computeContentHash,
  parseJsonArray,
  parseJsonObject,
} from './text.js';

export interface DocumentHint {
  docId: string;
  sourceKind?: string;
  sourceId?: string;
  paperId?: string;
  itemId?: string;
  materialId?: string;
  segmentId?: string;
  cueId?: string;
  memoryId?: string;
  chunkRole?: string;
}

export interface MemoryRowShape extends Record<string, unknown> {
  memory_id?: unknown;
  user_id?: unknown;
  content?: unknown;
  statement?: unknown;
  category?: unknown;
  status?: unknown;
  active?: unknown;
  deleted_at?: unknown;
  decay_at?: unknown;
  updated_at?: unknown;
}

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  return String(value);
}

function buildDoc(
  config: SearchConfig,
  input: {
    docId: string;
    domain: SearchDomain;
    ownerUserId: string | null;
    sourceKind: SearchDocumentRecord['sourceKind'];
    sourceId: string;
    paperId?: string | null;
    itemId?: string | null;
    canonicalItemId?: string | null;
    materialId?: string | null;
    segmentId?: string | null;
    cueId?: string | null;
    chunkRole: SearchDocumentRecord['chunkRole'];
    title: string;
    body: string;
    contentVersion: string;
    expiresAt?: string | null;
    deletedAt?: string | null;
  },
): SearchDocumentRecord {
  const title = input.title.trim();
  const body = input.body.trim();
  const contentHash = computeContentHash({
    domain: input.domain,
    sourceKind: input.sourceKind,
    sourceId: input.sourceId,
    title,
    body,
    contentVersion: input.contentVersion,
  });
  return {
    docId: input.docId,
    domain: input.domain,
    collectionName: input.domain === 'public' ? config.publicCollection : config.privateCollection,
    ownerUserId: input.ownerUserId,
    sourceKind: input.sourceKind,
    sourceId: input.sourceId,
    paperId: input.paperId ?? null,
    itemId: input.itemId ?? null,
    canonicalItemId: input.canonicalItemId ?? null,
    materialId: input.materialId ?? null,
    segmentId: input.segmentId ?? null,
    cueId: input.cueId ?? null,
    chunkRole: input.chunkRole,
    title,
    body,
    contentHash,
    contentVersion: input.contentVersion,
    examType: 'cet4',
    reviewState: 'reviewed',
    expiresAt: input.expiresAt ?? null,
    deletedAt: input.deletedAt ?? null,
  };
}

const LISTENING_MATERIAL_TYPES_SQL = `('listen_news','listen_conversation','listen_passage','listen_lecture')`;

function materialRowsToDocs(rows: Array<Record<string, unknown>>, config: SearchConfig): SearchDocumentRecord[] {
  const docs: SearchDocumentRecord[] = [];
  for (const row of rows) {
    const materialId = asString(row.material_id);
    const paperId = asString(row.paper_id);
    const content = parseJsonObject(row.content_json);
    const baseTitle = asString(content.title).trim() || `${paperId} · ${materialId}`;
    const versionBase = `${asString(row.current_paper_version) || 'v1'}:${materialId}:${asString(row.transcript_version) || '0'}:${asString(row.updated_at)}`;
    const paragraphs = parseJsonArray(content.paragraphs);
    const pushParagraph = (index: number, label: string, text: string) => {
      const body = text.trim();
      if (!body) return;
      docs.push(
        buildDoc(config, {
          docId: `public:material:${materialId}:paragraph:${index}`,
          domain: 'public',
          ownerUserId: null,
          sourceKind: 'material_paragraph',
          sourceId: `${materialId}:${index}`,
          paperId,
          materialId,
          chunkRole: 'passage_para',
          title: label ? `${baseTitle} · ${label}` : baseTitle,
          body,
          contentVersion: versionBase,
        }),
      );
    };

    let index = 0;
    for (const raw of paragraphs) {
      index++;
      if (typeof raw === 'string') {
        pushParagraph(index, '', raw);
        continue;
      }
      const para = parseJsonObject(raw);
      const label = asString(para.label ?? para.id).trim();
      const direct = asString(para.text).trim();
      let text = direct;
      if (!text) {
        const sentences = parseJsonArray(para.sentences);
        text = sentences
          .map((sentence) =>
            typeof sentence === 'string'
              ? sentence
              : asString(parseJsonObject(sentence).text),
          )
          .filter(Boolean)
          .join(' ');
      }
      pushParagraph(index, label, text);
    }
    if (index === 0) {
      const prompt = asString(content.directions ?? content.chinese ?? content.prompt).trim();
      if (prompt) pushParagraph(1, '', prompt);
    }
  }
  return docs;
}

function itemRowsToDocs(rows: Array<Record<string, unknown>>, config: SearchConfig): SearchDocumentRecord[] {
  const docs: SearchDocumentRecord[] = [];
  for (const row of rows) {
    const itemId = asString(row.item_id);
    const paperId = asString(row.paper_id);
    const materialId = asString(row.section_material_id) || null;
    const segmentId = row.segment_id ? asString(row.segment_id) : null;
    const printedNo = row.printed_no === null || row.printed_no === undefined ? '' : asString(row.printed_no);
    const payload = parseJsonObject(row.payload_json);
    const versionBase = `${asString(row.current_paper_version) || 'v1'}:${itemId}:${asString(row.updated_at)}`;
    const title = asString(payload.title).trim() || `${paperId} · 第 ${printedNo || itemId} 题`;

    const stemText = firstNonEmptyText([
      payload.stem,
      payload.directions,
      payload.chinese,
      payload.prompt,
      payload.sourceText,
      payload.spokenQuestion,
    ]);
    const optionLines: string[] = [];
    for (const raw of parseJsonArray(payload.options)) {
      const opt = parseJsonObject(raw);
      const key = asString(opt.key).trim();
      const text = asString(opt.text).trim();
      if (!text) continue;
      optionLines.push(key ? `${key}. ${text}` : text);
    }
    const stemBody = [stemText, ...optionLines].filter(Boolean).join('\n');
    if (stemBody) {
      docs.push(
        buildDoc(config, {
          docId: `public:item:${itemId}:stem`,
          domain: 'public',
          ownerUserId: null,
          sourceKind: 'item_stem',
          sourceId: itemId,
          paperId,
          itemId,
          canonicalItemId: row.canonical_item_id ? asString(row.canonical_item_id) : itemId,
          materialId,
          segmentId,
          chunkRole: 'question_stem',
          title,
          body: stemBody,
          contentVersion: versionBase,
        }),
      );
    }

    const answerLines: string[] = [];
    const answerKey = asString(payload.answerKey).trim();
    if (answerKey) answerLines.push(`答案：${answerKey}`);
    const targetWord = asString(payload.targetWord).trim();
    if (targetWord) answerLines.push(`答案词：${targetWord}`);
    const explanation = firstNonEmptyText([
      payload.reviewedExplanationZh,
      payload.explanation,
      payload.explanationZh,
    ]);
    if (explanation) answerLines.push(`解析：${explanation}`);
    const evidence = firstNonEmptyText([payload.evidenceExcerpt, payload.evidence]);
    if (evidence) answerLines.push(`依据：${evidence}`);
    for (const raw of parseJsonArray(payload.options)) {
      const opt = parseJsonObject(raw);
      const analysis = asString(opt.analysisZh ?? opt.analysis).trim();
      if (!analysis) continue;
      const key = asString(opt.key).trim();
      answerLines.push(key ? `${key} 项解析：${analysis}` : analysis);
    }
    for (const raw of parseJsonArray(payload.requiredPoints)) {
      const point = asString(raw).trim();
      if (point) answerLines.push(`要点：${point}`);
    }
    for (const raw of parseJsonArray(payload.requiredInfoUnits)) {
      const unit = asString(raw).trim();
      if (unit) answerLines.push(`信息点：${unit}`);
    }
    for (const key of ['referenceAnswer', 'sampleEssay', 'modelEssay', 'answerText']) {
      const value = asString(payload[key]).trim();
      if (value) answerLines.push(value);
    }
    const answerBody = answerLines.join('\n');
    if (answerBody) {
      docs.push(
        buildDoc(config, {
          docId: `public:item:${itemId}:answer`,
          domain: 'public',
          ownerUserId: null,
          sourceKind: 'item_answer',
          sourceId: itemId,
          paperId,
          itemId,
          canonicalItemId: row.canonical_item_id ? asString(row.canonical_item_id) : itemId,
          materialId,
          segmentId,
          chunkRole: 'guidance_answer',
          title,
          body: answerBody,
          contentVersion: versionBase,
        }),
      );
    }
  }
  return docs;
}

function firstNonEmptyText(values: unknown[]): string {
  for (const value of values) {
    const text = asString(value).trim();
    if (text) return text;
  }
  return '';
}

function cueRowsToDocs(rows: Array<Record<string, unknown>>, config: SearchConfig): SearchDocumentRecord[] {
  const docs: SearchDocumentRecord[] = [];
  for (const row of rows) {
    const cueId = asString(row.cue_id);
    const segmentId = asString(row.segment_id);
    const paperId = asString(row.paper_id);
    const text = asString(row.text).trim();
    if (!text) continue;
    const title = `${paperId} · 听力 ${segmentId}`;
    docs.push(
      buildDoc(config, {
        docId: `public:cue:${cueId}`,
        domain: 'public',
        ownerUserId: null,
        sourceKind: 'listening_cue',
        sourceId: cueId,
        paperId,
        segmentId,
        cueId,
        chunkRole: 'listening_cue',
        title,
        body: text,
        contentVersion: `${asString(row.current_paper_version) || 'v1'}:${segmentId}:${cueId}:${asString(row.segment_updated_at)}`,
      }),
    );
  }
  return docs;
}

async function queryMaterialRows(
  db: DbClient,
  options?: { query?: string; materialIds?: string[]; paperId?: string },
): Promise<Array<Record<string, unknown>>> {
  const params: unknown[] = [];
  const conditions = [
    `p.exam = 'CET4'`,
    `p.exam_year = 2025`,
    `p.is_fixture = 0`,
    `m.review_state = 'reviewed'`,
    `m.type NOT IN ${LISTENING_MATERIAL_TYPES_SQL}`,
  ];
  if (options?.paperId) {
    params.push(options.paperId);
    conditions.push(`p.paper_id = $${params.length}`);
  }
  if (options?.materialIds) {
    params.push(options.materialIds);
    conditions.push(`m.material_id = ANY($${params.length}::text[])`);
  }
  if (options?.query) {
    const predicate = buildTextCandidatePredicate('m.content_json', options.query, params);
    if (predicate) conditions.push(predicate);
  }
  return db.query(
    `SELECT m.material_id, m.paper_id, m.type, m.template, m.transcript_version,
            m.content_json, m.review_state, m.updated_at,
            p.current_paper_version, p.exam, p.exam_year
       FROM materials m
       JOIN papers p ON p.paper_id = m.paper_id
      WHERE ${conditions.join(' AND ')}`,
    params,
  );
}

async function queryItemRows(
  db: DbClient,
  options?: { query?: string; itemIds?: string[]; paperId?: string },
): Promise<Array<Record<string, unknown>>> {
  const params: unknown[] = [];
  const conditions = [
    `p.exam = 'CET4'`,
    `p.exam_year = 2025`,
    `p.is_fixture = 0`,
    `i.transcription_state = 'reviewed'`,
    `i.key_state = 'reviewed'`,
    `i.evidence_state = 'reviewed'`,
    `(
       (i.type NOT LIKE 'listen_%' AND (i.audio_mapping IS NULL OR i.audio_mapping = ''))
       OR (i.audio_mapping = 'verified'
           AND s.segment_id IS NOT NULL
           AND s.review_state = 'reviewed'
           AND s.timing_source = 'human_verified')
     )`,
  ];
  if (options?.paperId) {
    params.push(options.paperId);
    conditions.push(`p.paper_id = $${params.length}`);
  }
  if (options?.itemIds) {
    params.push(options.itemIds);
    conditions.push(`i.item_id = ANY($${params.length}::text[])`);
  }
  if (options?.query) {
    const predicate = buildTextCandidatePredicate('i.payload_json', options.query, params);
    if (predicate) conditions.push(predicate);
  }
  return db.query(
    `SELECT i.*, p.current_paper_version, p.paper_id AS p_paper_id,
            s.review_state AS segment_review_state, s.timing_source AS segment_timing_source
       FROM items i
       JOIN papers p ON p.paper_id = i.paper_id
       LEFT JOIN listening_segments s ON s.segment_id = i.segment_id
      WHERE ${conditions.join(' AND ')}`,
    params,
  );
}

async function queryCueRows(
  db: DbClient,
  options?: { query?: string; cueIds?: string[]; segmentId?: string },
): Promise<Array<Record<string, unknown>>> {
  const params: unknown[] = [];
  const conditions = [
    `p.exam = 'CET4'`,
    `p.exam_year = 2025`,
    `p.is_fixture = 0`,
    `s.review_state = 'reviewed'`,
    `s.timing_source = 'human_verified'`,
    `c.kind IN ('utterance', 'question')`,
  ];
  if (options?.cueIds) {
    params.push(options.cueIds);
    conditions.push(`c.cue_id = ANY($${params.length}::text[])`);
  }
  if (options?.segmentId) {
    params.push(options.segmentId);
    conditions.push(`c.segment_id = $${params.length}`);
  }
  if (options?.query) {
    const predicate = buildTextCandidatePredicate('c.text', options.query, params);
    if (predicate) conditions.push(predicate);
  }
  return db.query(
    `SELECT c.cue_id, c.segment_id, c.sentence_id, c.kind, c.speaker, c.start_ms, c.end_ms,
            c.text, c.order_index, s.paper_id, s.review_state AS segment_review_state,
            s.timing_source, s.updated_at AS segment_updated_at,
            p.current_paper_version
       FROM listening_cues c
       JOIN listening_segments s ON s.segment_id = c.segment_id
       JOIN papers p ON p.paper_id = s.paper_id
      WHERE ${conditions.join(' AND ')}`,
    params,
  );
}

export async function loadPublicDocuments(
  db: DbClient,
  config: SearchConfig,
  options?: { query?: string; paperId?: string },
): Promise<SearchDocumentRecord[]> {
  const [materials, items, cues] = await Promise.all([
    queryMaterialRows(db, options),
    queryItemRows(db, options),
    queryCueRows(db, options),
  ]);
  return [
    ...materialRowsToDocs(materials, config),
    ...itemRowsToDocs(items, config),
    ...cueRowsToDocs(cues, config),
  ];
}

export function privateDocumentRowToDoc(
  row: Record<string, unknown>,
  config: SearchConfig,
): SearchDocumentRecord | null {
  const docId = asString(row.doc_id);
  const userId = asString(row.user_id);
  const title = asString(row.title).trim();
  const body = asString(row.body).trim();
  if (!docId || !userId || !body) return null;
  const kind = asString(row.kind) === 'material' ? 'material' : 'note';
  return buildDoc(config, {
    docId,
    domain: 'private',
    ownerUserId: userId,
    sourceKind: 'private_document',
    sourceId: asString(row.source_id),
    chunkRole: kind === 'material' ? 'private_material' : 'private_note',
    title: title || '个人资料',
    body,
    contentVersion: asString(row.content_version) || '1',
    expiresAt: isoOrNull(row.expires_at),
    deletedAt: isoOrNull(row.deleted_at),
  });
}

async function queryPrivateDocumentRows(
  db: DbClient,
  userId: string,
  options?: { query?: string; docIds?: string[] },
): Promise<Array<Record<string, unknown>>> {
  const params: unknown[] = [userId];
  const conditions = [
    `d.user_id = $1`,
    `d.deleted_at IS NULL`,
    `(d.expires_at IS NULL OR d.expires_at > NOW())`,
  ];
  if (options?.docIds) {
    params.push(options.docIds);
    conditions.push(`d.doc_id = ANY($${params.length}::text[])`);
  }
  if (options?.query) {
    const predicate = buildTextCandidatePredicate(
      `(coalesce(d.title, '') || ' ' || coalesce(d.body, ''))`,
      options.query,
      params,
    );
    if (predicate) conditions.push(predicate);
  }
  return db.query(
    `SELECT d.* FROM search_private_documents d WHERE ${conditions.join(' AND ')}`,
    params,
  );
}

export async function hasUserMemoriesTable(db: DbClient): Promise<boolean> {
  const row = await db.queryOne<{ reg: string | null }>(
    `SELECT to_regclass('user_memories')::text AS reg`,
  );
  return Boolean(row?.reg);
}

/**
 * Cheap aggregate signature used by the worker to detect source changes
 * without rebuilding/rewriting the vector index when nothing changed.
 */
export async function computeSearchSourceSignature(db: DbClient): Promise<string> {
  const memoryTable = await hasUserMemoriesTable(db);
  const memorySubquery = memoryTable
    ? `(SELECT COUNT(*)::text || ':' || COALESCE(MAX(updated_at::text), '') || ':' || COALESCE(SUM(CASE WHEN status = 'active' AND active = TRUE AND deleted_at IS NULL THEN 1 ELSE 0 END),0)::text
          FROM user_memories)`
    : `'no_memories'`;
  const row = await db.queryOne<Record<string, unknown>>(
    `SELECT
       (SELECT COUNT(*)::text || ':' || COALESCE(MAX(updated_at::text), '')
          FROM papers
         WHERE exam = 'CET4' AND exam_year = 2025 AND is_fixture = 0) AS papers,
       (SELECT COUNT(*)::text || ':' || COALESCE(MAX(m.updated_at::text), '') || ':' || COALESCE(SUM(CASE WHEN m.review_state = 'reviewed' THEN 1 ELSE 0 END),0)::text
          FROM materials m
          JOIN papers p ON p.paper_id = m.paper_id
         WHERE p.exam = 'CET4' AND p.exam_year = 2025 AND p.is_fixture = 0) AS materials,
       (SELECT COUNT(*)::text || ':' || COALESCE(MAX(i.updated_at::text), '')
          FROM items i
          JOIN papers p ON p.paper_id = i.paper_id
         WHERE p.exam = 'CET4' AND p.exam_year = 2025 AND p.is_fixture = 0) AS items,
       (SELECT COUNT(*)::text || ':' || COALESCE(MAX(s.updated_at::text), '')
          FROM listening_segments s
          JOIN papers p ON p.paper_id = s.paper_id
         WHERE p.exam = 'CET4' AND p.exam_year = 2025 AND p.is_fixture = 0) AS segments,
       (SELECT COUNT(*)::text || ':' || COALESCE(SUM(length(c.text)),0)::text
          FROM listening_cues c
          JOIN listening_segments s ON s.segment_id = c.segment_id
          JOIN papers p ON p.paper_id = s.paper_id
         WHERE p.exam = 'CET4' AND p.exam_year = 2025 AND p.is_fixture = 0) AS cues,
       (SELECT COUNT(*)::text || ':' || COALESCE(MAX(updated_at::text), '') || ':' || COALESCE(SUM(CASE WHEN deleted_at IS NULL AND (expires_at IS NULL OR expires_at > NOW()) THEN 1 ELSE 0 END),0)::text
          FROM search_private_documents) AS private_docs,
       ${memorySubquery} AS memories,
       (SELECT COALESCE(SUM(memory_epoch),0)::text FROM users) AS memory_epochs`,
    [],
  );
  return [
    row?.papers,
    row?.materials,
    row?.items,
    row?.segments,
    row?.cues,
    row?.private_docs,
    row?.memories,
    row?.memory_epochs,
  ]
    .map((value) => asString(value))
    .join('|');
}

function memoryRowToDoc(row: MemoryRowShape, config: SearchConfig): SearchDocumentRecord | null {
  const memoryId = asString(row.memory_id ?? row.id);
  const userId = asString(row.user_id);
  const body = asString(row.content ?? row.statement).trim();
  if (!memoryId || !userId || !body || body === '[DELETED]') return null;
  const category = asString(row.category).trim();
  const version = isoOrNull(row.updated_at) ?? '1';
  return buildDoc(config, {
    docId: `memory:${memoryId}`,
    domain: 'private',
    ownerUserId: userId,
    sourceKind: 'memory',
    sourceId: memoryId,
    chunkRole: 'private_memory',
    title: category ? `记忆 · ${category}` : '长期记忆',
    body,
    contentVersion: version,
  });
}

function memoryRowIsLive(row: MemoryRowShape, nowMs = Date.now()): boolean {
  const status = asString(row.status).trim();
  if (status && status !== 'active') return false;
  if (row.active === false || row.active === 0 || row.active === 'false') return false;
  if (row.deleted_at !== null && row.deleted_at !== undefined && String(row.deleted_at).trim() !== '') return false;
  const content = asString(row.content ?? row.statement).trim();
  if (!content || content === '[DELETED]') return false;
  const decayRaw = row.decay_at;
  if (decayRaw !== null && decayRaw !== undefined && String(decayRaw).trim() !== '') {
    const decayMs = decayRaw instanceof Date ? decayRaw.getTime() : Date.parse(String(decayRaw));
    if (Number.isFinite(decayMs) && decayMs <= nowMs) return false;
  }
  return true;
}

async function queryMemoryRows(
  db: DbClient,
  options: { userId?: string; memoryIds?: string[] },
): Promise<MemoryRowShape[]> {
  if (!(await hasUserMemoriesTable(db))) return [];
  const params: unknown[] = [];
  const conditions = [
    `status = 'active'`,
    `active = TRUE`,
    `deleted_at IS NULL`,
  ];
  if (options.userId) {
    params.push(options.userId);
    conditions.push(`user_id = $${params.length}`);
  }
  if (options.memoryIds) {
    params.push(options.memoryIds);
    conditions.push(`memory_id = ANY($${params.length}::text[])`);
  }
  const rows = await db.query<MemoryRowShape>(
    `SELECT * FROM user_memories WHERE ${conditions.join(' AND ')}`,
    params,
  );
  return rows.filter((row) => memoryRowIsLive(row));
}

export async function loadPrivateDocuments(
  db: DbClient,
  config: SearchConfig,
  options: { userId?: string; query?: string } = {},
): Promise<SearchDocumentRecord[]> {
  const userId = options.userId;
  if (!userId) return [];
  const [docRows, memoryRows] = await Promise.all([
    queryPrivateDocumentRows(db, userId, { query: options.query }),
    queryMemoryRows(db, { userId }),
  ]);
  const docs: SearchDocumentRecord[] = [];
  for (const row of docRows) {
    const doc = privateDocumentRowToDoc(row, config);
    if (doc) docs.push(doc);
  }
  for (const row of memoryRows) {
    const doc = memoryRowToDoc(row, config);
    if (doc) docs.push(doc);
  }
  return docs;
}

export async function loadAllPrivateDocumentsForRebuild(
  db: DbClient,
  config: SearchConfig,
  options?: { userId?: string },
): Promise<SearchDocumentRecord[]> {
  const params: unknown[] = [];
  const conditions = [
    `d.deleted_at IS NULL`,
    `(d.expires_at IS NULL OR d.expires_at > NOW())`,
  ];
  if (options?.userId) {
    params.push(options.userId);
    conditions.push(`d.user_id = $${params.length}`);
  }
  const docRows = await db.query(
    `SELECT d.* FROM search_private_documents d WHERE ${conditions.join(' AND ')}`,
    params,
  );
  const memoryRows = await queryMemoryRows(db, { userId: options?.userId });
  const byId = new Map<string, SearchDocumentRecord>();
  for (const row of docRows) {
    const doc = privateDocumentRowToDoc(row, config);
    if (doc) byId.set(doc.docId, doc);
  }
  for (const row of memoryRows) {
    const doc = memoryRowToDoc(row, config);
    if (doc) byId.set(doc.docId, doc);
  }
  return [...byId.values()];
}

/** Loads fresh, live, permission-scoped source documents for candidate ids. */
export async function hydrateLiveDocuments(
  db: DbClient,
  userId: string,
  config: SearchConfig,
  hints: DocumentHint[],
): Promise<Map<string, SearchDocumentRecord>> {
  const out = new Map<string, SearchDocumentRecord>();
  if (hints.length === 0) return out;

  const materialIds = new Set<string>();
  const itemIds = new Set<string>();
  const cueIds = new Set<string>();
  const privateDocIds = new Set<string>();
  const memoryIds = new Set<string>();

  for (const hint of hints) {
    const kind = hint.sourceKind;
    if (kind === 'material_paragraph' || hint.docId.startsWith('public:material:')) {
      const id = hint.materialId || /^public:material:(.+):paragraph:\d+$/.exec(hint.docId)?.[1];
      if (id) materialIds.add(id);
    } else if (kind === 'item_stem' || kind === 'item_answer' || hint.docId.startsWith('public:item:')) {
      const id = hint.itemId || /^public:item:(.+):(?:stem|answer)$/.exec(hint.docId)?.[1];
      if (id) itemIds.add(id);
    } else if (kind === 'listening_cue' || hint.docId.startsWith('public:cue:')) {
      const id = hint.cueId || /^public:cue:(.+)$/.exec(hint.docId)?.[1];
      if (id) cueIds.add(id);
    } else if (kind === 'memory' || hint.docId.startsWith('memory:')) {
      const id = hint.memoryId || hint.docId.slice('memory:'.length);
      if (id) memoryIds.add(id);
    } else if (kind === 'private_document' || hint.docId.startsWith('private:')) {
      privateDocIds.add(hint.docId);
    }
  }

  if (materialIds.size > 0) {
    const rows = await queryMaterialRows(db, { materialIds: [...materialIds] });
    for (const doc of materialRowsToDocs(rows, config)) out.set(doc.docId, doc);
  }
  if (itemIds.size > 0) {
    const rows = await queryItemRows(db, { itemIds: [...itemIds] });
    for (const doc of itemRowsToDocs(rows, config)) out.set(doc.docId, doc);
  }
  if (cueIds.size > 0) {
    const rows = await queryCueRows(db, { cueIds: [...cueIds] });
    for (const doc of cueRowsToDocs(rows, config)) out.set(doc.docId, doc);
  }
  if (privateDocIds.size > 0 && userId) {
    const rows = await queryPrivateDocumentRows(db, userId, { docIds: [...privateDocIds] });
    for (const row of rows) {
      const doc = privateDocumentRowToDoc(row, config);
      if (doc) out.set(doc.docId, doc);
    }
  }
  if (memoryIds.size > 0 && userId) {
    const rows = await queryMemoryRows(db, { userId, memoryIds: [...memoryIds] });
    for (const row of rows) {
      const doc = memoryRowToDoc(row, config);
      if (doc) out.set(doc.docId, doc);
    }
  }
  return out;
}

export function hintFromDocument(doc: SearchDocumentRecord): DocumentHint {
  return {
    docId: doc.docId,
    sourceKind: doc.sourceKind,
    sourceId: doc.sourceId,
    paperId: doc.paperId ?? undefined,
    itemId: doc.itemId ?? undefined,
    materialId: doc.materialId ?? undefined,
    segmentId: doc.segmentId ?? undefined,
    cueId: doc.cueId ?? undefined,
    chunkRole: doc.chunkRole,
  };
}

export function hintFromPayload(docId: string, payload: Record<string, unknown>): DocumentHint {
  return {
    docId,
    sourceKind: asString(payload.source_kind) || undefined,
    sourceId: asString(payload.source_id) || undefined,
    paperId: asString(payload.paper_id) || undefined,
    itemId: asString(payload.item_id) || undefined,
    materialId: asString(payload.material_id) || undefined,
    segmentId: asString(payload.segment_id) || undefined,
    cueId: asString(payload.cue_id) || undefined,
    memoryId: asString(payload.memory_id) || undefined,
    chunkRole: asString(payload.chunk_role) || undefined,
  };
}

export function documentFromMemoryRowForSync(
  row: MemoryRowShape,
  config: SearchConfig,
): SearchDocumentRecord | null {
  if (!memoryRowIsLive(row)) return null;
  return memoryRowToDoc(row, config);
}

export async function loadMemoryRowsForUser(
  db: DbClient,
  userId: string,
): Promise<MemoryRowShape[]> {
  return queryMemoryRows(db, { userId });
}
