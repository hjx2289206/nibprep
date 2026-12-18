import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type DbClient } from '../server/db/database.js';
import {
  cleanupExpiredSearchDocuments,
  deletePrivateSearchDocument,
  enqueueSearchJob,
  executeSearchContent,
  loadSearchConfig,
  processSearchJobsBatch,
  processSearchOutboxBatch,
  rebuildSearchIndex,
  runSearchWorkerTick,
  searchContent,
  syncUserMemories,
  upsertPrivateSearchDocument,
  type SearchVectorHit,
  type SearchVectorStore,
} from '../server/services/search/index.js';
import { buildPublicVectorFilters, buildPrivateVectorFilter } from '../server/services/search/qdrant.js';
import { reciprocalRankFusion } from '../server/services/search/rank.js';

const USER_A = 'local-learner-1';
const USER_B = 'search-user-b';
const PAPER = 'CET4-2025-12-1';
const FIXTURE_PAPER = 'FIXTURE-SECRET';
const CET6_PAPER = 'CET6-2025-12-1';
const MATERIAL = 'CET4-2025-12-1-M1';
const ITEM_LOCKED = 'CET4-2025-12-1-47';
const ITEM_CHECKED = 'CET4-2025-12-1-46';
const SEGMENT = 'CET4-2025-12-1-S1';
const CUE = 'CET4-2025-12-1-S1-C1';

const NETWORK_ENV_KEYS = [
  'QDRANT_URL',
  'QDRANT_API_KEY',
  'INKPREP_EMBEDDING_URL',
  'LOCAL_EMBED_BASE_URL',
  'INKPREP_RERANK_URL',
  'BGE_RERANKER_URL',
  'INKPREP_AI_DISABLED',
  'INKPREP_SEARCH_QDRANT_DISABLED',
];

let savedEnv: Record<string, string | undefined> = {};
let db: DbClient;

function clearNetworkEnv(): void {
  savedEnv = {};
  for (const key of NETWORK_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
}

function restoreEnv(): void {
  for (const key of NETWORK_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

async function seedBase(database: DbClient): Promise<void> {
  const now = '2025-12-16T00:00:00.000Z';
  await database.execute(
    `INSERT INTO users (user_id, display_name, target_exam, created_at)
     VALUES ($1, 'Other User', 'CET4', $2)`,
    [USER_B, now],
  );

  await database.execute(
    `INSERT INTO papers
       (paper_id, exam_year, actual_exam_date, exam, month, variant, source_index, source_confirmed,
        current_paper_version, section_publishable_json, exam_publishable, is_fixture, created_at, updated_at)
     VALUES ($1, 2025, '2025-12-13', 'CET4', 12, 1, 'official', 1,
             'CET4-2025-12-1@v1', '{}', 1, 0, $2, $2)`,
    [PAPER, now],
  );
  await database.execute(
    `INSERT INTO papers
       (paper_id, exam_year, actual_exam_date, exam, month, variant, source_index, source_confirmed,
        current_paper_version, section_publishable_json, exam_publishable, is_fixture, created_at, updated_at)
     VALUES ($1, 2025, '2025-12-13', 'CET4', 12, 2, 'fixture', 1,
             'fixture@v1', '{}', 1, 1, $2, $2)`,
    [FIXTURE_PAPER, now],
  );
  await database.execute(
    `INSERT INTO papers
       (paper_id, exam_year, actual_exam_date, exam, month, variant, source_index, source_confirmed,
        current_paper_version, section_publishable_json, exam_publishable, is_fixture, created_at, updated_at)
     VALUES ($1, 2025, '2025-12-13', 'CET6', 12, 1, 'official', 1,
             'cet6@v1', '{}', 1, 0, $2, $2)`,
    [CET6_PAPER, now],
  );

  const materialContent = {
    title: 'Antibiotic Resistance',
    paragraphs: [
      { id: 'P1', label: 'A', sentences: [{ text: 'Antibiotic overuse accelerates resistance in bacteria.' }] },
      { id: 'P2', label: 'B', sentences: [{ text: 'Doctors should prescribe antibiotics carefully.' }] },
    ],
  };
  await database.execute(
    `INSERT INTO materials
       (material_id, paper_id, type, template, transcript_version, content_json, review_state, updated_at)
     VALUES ($1, $2, 'cet_reading', 'reading', 1, $3, 'reviewed', $4)`,
    [MATERIAL, PAPER, JSON.stringify(materialContent), now],
  );

  const item46Payload = {
    stem: 'What mainly accelerates antibiotic resistance?',
    options: [
      { key: 'A', text: 'Overuse of antibiotics', analysisZh: 'Correct because overuse accelerates resistance.' },
      { key: 'B', text: 'Vaccination schedules', analysisZh: 'Vaccination is not discussed.' },
    ],
    answerKey: 'A',
    reviewedExplanationZh: 'The passage explicitly states antibiotic overuse accelerates resistance.',
    evidenceExcerpt: 'Antibiotic overuse accelerates resistance',
  };
  const item47Payload = {
    stem: 'Why should doctors prescribe antibiotics carefully?',
    options: [
      { key: 'A', text: 'To slow resistance', analysisZh: 'Unique explanation seconditemexplanation.' },
      { key: 'B', text: 'To reduce cost', analysisZh: 'Not stated.' },
    ],
    answerKey: 'A',
    reviewedExplanationZh: 'Unique explanation seconditemexplanation.',
    evidenceExcerpt: 'Doctors should prescribe carefully',
  };
  await database.execute(
    `INSERT INTO items
       (item_id, paper_id, paper_order, printed_no, section_material_id, type,
        transcription_state, key_state, evidence_state, item_publishable, payload_json, updated_at)
     VALUES ($1, $2, 1, 46, $3, 'cet_reading', 'reviewed', 'reviewed', 'reviewed', 1, $4, $5),
            ($6, $2, 2, 47, $3, 'cet_reading', 'reviewed', 'reviewed', 'reviewed', 1, $7, $5)`,
    [ITEM_CHECKED, PAPER, MATERIAL, JSON.stringify(item46Payload), now, ITEM_LOCKED, JSON.stringify(item47Payload)],
  );

  // Fixture and CET6 content must never appear in public CET4-2025 search.
  await database.execute(
    `INSERT INTO materials
       (material_id, paper_id, type, template, transcript_version, content_json, review_state, updated_at)
     VALUES ('FIXTURE-M1', $1, 'cet_reading', 'reading', 1, $2, 'reviewed', $3),
            ('CET6-M1', $4, 'cet_reading', 'reading', 1, $5, 'reviewed', $3)`,
    [
      FIXTURE_PAPER,
      JSON.stringify({ title: 'Fixture', paragraphs: ['excludedfixturetoken secret passage'] }),
      now,
      CET6_PAPER,
      JSON.stringify({ title: 'CET6', paragraphs: ['excludedcet6token secret passage'] }),
    ],
  );
  await database.execute(
    `INSERT INTO items
       (item_id, paper_id, paper_order, printed_no, section_material_id, type,
        transcription_state, key_state, evidence_state, item_publishable, payload_json, updated_at)
     VALUES ('FIXTURE-01', $1, 1, 1, 'FIXTURE-M1', 'cet_reading', 'reviewed', 'reviewed', 'reviewed', 1, $3, $4),
            ('CET6-01', $2, 1, 1, 'CET6-M1', 'cet_reading', 'reviewed', 'reviewed', 'reviewed', 1, $5, $4)`,
    [
      FIXTURE_PAPER,
      CET6_PAPER,
      JSON.stringify({ stem: 'excludedfixturetoken question', options: [], answerKey: 'A' }),
      now,
      JSON.stringify({ stem: 'excludedcet6token question', options: [], answerKey: 'A' }),
    ],
  );

  // Reviewed human-verified listening segment + cue + item.
  await database.execute(
    `INSERT INTO materials
       (material_id, paper_id, type, template, transcript_version, content_json, review_state, updated_at)
     VALUES ('CET4-2025-12-1-L1', $1, 'listen_news', 'listening', 1, '{}', 'reviewed', $2)`,
    [PAPER, now],
  );
  await database.execute(
    `INSERT INTO listening_segments
       (segment_id, paper_id, section_material_id, audio_asset_id, track_offset_ms, start_ms, end_ms,
        timing_source, review_state, updated_at)
     VALUES ($1, $2, 'CET4-2025-12-1-L1', 'audio-1', 0, 0, 30000, 'human_verified', 'reviewed', $3)`,
    [SEGMENT, PAPER, now],
  );
  await database.execute(
    `INSERT INTO listening_cues
       (cue_id, segment_id, sentence_id, kind, speaker, start_ms, end_ms, text, order_index)
     VALUES ($1, $2, $1, 'utterance', NULL, 1000, 4000, 'The lecture explains renewable energy storage clearly.', 0)`,
    [CUE, SEGMENT],
  );
  await database.execute(
    `INSERT INTO items
       (item_id, paper_id, paper_order, printed_no, section_material_id, segment_id, type,
        transcription_state, key_state, evidence_state, audio_mapping, item_publishable, payload_json, updated_at)
     VALUES ('CET4-2025-12-1-16', $1, 3, 16, 'CET4-2025-12-1-L1', $2, 'listen_news',
             'reviewed', 'reviewed', 'reviewed', 'verified', 1, $3, $4)`,
    [
      PAPER,
      SEGMENT,
      JSON.stringify({
        stem: 'What does the lecture explain?',
        options: [
          { key: 'A', text: 'Renewable energy storage', analysisZh: 'hearsay-locked-answer' },
          { key: 'B', text: 'Traffic rules', analysisZh: 'wrong' },
        ],
        answerKey: 'A',
        reviewedExplanationZh: 'The cue says renewable energy storage.',
        evidenceExcerpt: 'renewable energy storage',
      }),
      now,
    ],
  );

  // Unreviewed material/item must be excluded from official public index.
  await database.execute(
    `INSERT INTO materials
       (material_id, paper_id, type, template, transcript_version, content_json, review_state, updated_at)
     VALUES ('CET4-2025-12-1-M2', $1, 'cet_reading', 'reading', 1, $2, 'draft', $3)`,
    [PAPER, JSON.stringify({ title: 'Draft', paragraphs: ['draftonlytoken unreviewed'] }), now],
  );
  await database.execute(
    `INSERT INTO items
       (item_id, paper_id, paper_order, printed_no, section_material_id, type,
        transcription_state, key_state, evidence_state, item_publishable, payload_json, updated_at)
     VALUES ('CET4-2025-12-1-48', $1, 4, 48, 'CET4-2025-12-1-M2', 'cet_reading',
             'draft', 'draft', 'draft', 0, $2, $3)`,
    [PAPER, JSON.stringify({ stem: 'draftitemtoken unreviewed', options: [] }), now],
  );
}

async function insertAttempt(
  database: DbClient,
  input: {
    id: string;
    userId?: string;
    paperId?: string;
    mode: 'practice' | 'exam';
    status?: 'in_progress' | 'submitted' | 'aborted';
  },
): Promise<void> {
  const now = '2025-12-16T00:00:00.000Z';
  await database.execute(
    `INSERT INTO attempts
       (attempt_id, user_id, paper_id, paper_version, exam, mode, status, started_at_ms,
        time_scale, stage_deadlines_json, anomalies_json, created_at, submitted_at)
     VALUES ($1, $2, $3, 'CET4-2025-12-1@v1', 'CET4', $4, $5, 0, 1, '{}', '[]', $6, NULL)`,
    [input.id, input.userId ?? USER_A, input.paperId ?? PAPER, input.mode, input.status ?? 'in_progress', now],
  );
}

class StubVectorStore implements SearchVectorStore {
  upserts: Array<{ collection: string; pointId: string; vector: number[]; payload: Record<string, unknown> }> = [];
  deletes: Array<{ collection: string; pointId: string }> = [];
  filters: Record<string, unknown>[] = [];
  searchHits: Array<{ collection: string; hits: SearchVectorHit[] }> = [];
  failUpsert = false;

  async ensureCollection(): Promise<void> {}

  async upsertPoint(
    collection: string,
    pointId: string,
    vector: number[],
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (this.failUpsert) throw new Error('qdrant down');
    this.upserts.push({ collection, pointId, vector, payload });
  }

  async deletePoint(collection: string, pointId: string): Promise<void> {
    this.deletes.push({ collection, pointId });
  }

  async deleteByFilter(): Promise<void> {}

  async search(
    collection: string,
    _vector: number[],
    filter: Record<string, unknown>,
  ): Promise<SearchVectorHit[]> {
    this.filters.push({ collection, filter });
    const group = this.searchHits.find((entry) => entry.collection === collection);
    return group?.hits ?? [];
  }
}

beforeEach(async () => {
  clearNetworkEnv();
  db = await createTestDb();
  await seedBase(db);
});

afterEach(async () => {
  await db.close();
  restoreEnv();
});

describe('searchContent PG firewall and lexical retrieval', () => {
  it('retrieves reviewed CET4 2025 public content only and never locked answers', async () => {
    const results = await searchContent(db, USER_A, 'antibiotic resistance');
    expect(results.length).toBeGreaterThan(0);
    const ids = results.map((row) => row.id);
    expect(ids).toContain(`public:material:${MATERIAL}:paragraph:1`);
    expect(ids).toContain(`public:item:${ITEM_CHECKED}:stem`);
    expect(ids).not.toContain(`public:item:${ITEM_CHECKED}:answer`);
    expect(results.every((row) => row.paperId === PAPER || row.paperId === undefined)).toBe(true);
    expect(results.some((row) => row.text.includes('The passage explicitly states'))).toBe(false);

    const answerOnly = await searchContent(db, USER_A, 'explicitly states antibiotic overuse');
    expect(answerOnly).toEqual([]);
    const analysisOnly = await searchContent(db, USER_A, 'Unique explanation seconditemexplanation');
    expect(analysisOnly).toEqual([]);

    const fixture = await searchContent(db, USER_A, 'excludedfixturetoken');
    expect(fixture).toEqual([]);
    const cet6 = await searchContent(db, USER_A, 'excludedcet6token');
    expect(cet6).toEqual([]);
    const draft = await searchContent(db, USER_A, 'draftonlytoken');
    expect(draft).toEqual([]);
    const draftItem = await searchContent(db, USER_A, 'draftitemtoken');
    expect(draftItem).toEqual([]);

    const listening = await searchContent(db, USER_A, 'renewable energy storage');
    expect(listening.map((row) => row.id)).toContain(`public:cue:${CUE}`);
    expect(listening.some((row) => row.id.endsWith(':answer'))).toBe(false);

    const empty = await searchContent(db, USER_A, '   ');
    expect(empty).toEqual([]);
  });

  it('unlocks only checked/revealed items of an owned attempt and blocks foreign attempts', async () => {
    await insertAttempt(db, { id: 'att-practice', mode: 'practice' });
    await insertAttempt(db, { id: 'att-practice-b', mode: 'practice', userId: USER_B });
    await db.execute(
      `INSERT INTO attempt_item_states (attempt_id, item_id, checked_at, updated_at)
       VALUES ('att-practice', $1, $2, $2)`,
      [ITEM_CHECKED, '2025-12-16T00:00:00.000Z'],
    );

    const withAttempt = await searchContent(db, USER_A, 'overuse accelerates resistance', {
      attemptId: 'att-practice',
      limit: 10,
    });
    expect(withAttempt.map((row) => row.id)).toContain(`public:item:${ITEM_CHECKED}:answer`);
    const withoutAttempt = await searchContent(db, USER_A, 'overuse accelerates resistance', { limit: 10 });
    expect(withoutAttempt.map((row) => row.id)).not.toContain(`public:item:${ITEM_CHECKED}:answer`);

    // Second item is still locked even with the attempt bound.
    const locked = await searchContent(db, USER_A, 'seconditemexplanation', { attemptId: 'att-practice' });
    expect(locked).toEqual([]);
    await db.execute(
      `INSERT INTO attempt_item_states (attempt_id, item_id, revealed_at, updated_at)
       VALUES ('att-practice', $1, $2, $2)
       ON CONFLICT (attempt_id, item_id) DO UPDATE SET revealed_at = EXCLUDED.revealed_at`,
      [ITEM_LOCKED, '2025-12-16T00:01:00.000Z'],
    );
    const revealed = await searchContent(db, USER_A, 'seconditemexplanation', { attemptId: 'att-practice' });
    expect(revealed.map((row) => row.id)).toContain(`public:item:${ITEM_LOCKED}:answer`);

    // User B cannot borrow user A's attempt to unlock answers.
    await expect(
      searchContent(db, USER_B, 'overuse accelerates resistance', { attemptId: 'att-practice' }),
    ).rejects.toMatchObject({ code: 'ATTEMPT_NOT_FOUND', statusCode: 404 });
    // User B does not inherit user A's checked state without an owned attempt.
    const userB = await searchContent(db, USER_B, 'overuse accelerates resistance');
    expect(userB.map((row) => row.id)).not.toContain(`public:item:${ITEM_CHECKED}:answer`);
  });

  it('blocks all devices while any in-progress exam exists and re-checks at return time', async () => {
    await insertAttempt(db, { id: 'att-exam', mode: 'exam', status: 'in_progress' });
    await expect(searchContent(db, USER_A, 'antibiotic resistance')).rejects.toMatchObject({
      code: 'EXAM_IN_PROGRESS_LOCKED',
      statusCode: 403,
    });
    // Other accounts are unaffected.
    const other = await searchContent(db, USER_B, 'antibiotic resistance');
    expect(other.length).toBeGreaterThan(0);

    await db.execute(`UPDATE attempts SET status = 'submitted' WHERE attempt_id = 'att-exam'`);
    const afterSubmit = await searchContent(db, USER_A, 'overuse accelerates resistance', {
      attemptId: 'att-exam',
      limit: 10,
    });
    expect(afterSubmit.map((row) => row.id)).toContain(`public:item:${ITEM_CHECKED}:answer`);

    // Exam starting during rerank must block before citations are returned.
    await db.execute(`DELETE FROM attempts WHERE attempt_id = 'att-exam'`);
    await expect(
      executeSearchContent(
        db,
        USER_A,
        'antibiotic resistance',
        {},
        {
          rerank: async () => {
            await insertAttempt(db, { id: 'att-exam-late', mode: 'exam', status: 'in_progress' });
            return new Map<string, number>();
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'EXAM_IN_PROGRESS_LOCKED', statusCode: 403 });
  });

  it('streams private docs and memories only to their owner with expiry and deletion propagation', async () => {
    const future = new Date(Date.now() + 3600_000).toISOString();
    await upsertPrivateSearchDocument(db, {
      userId: USER_A,
      sourceId: 'note-1',
      kind: 'note',
      title: 'My grammar note',
      body: 'privatealpha token about subjunctive mood',
      expiresAt: future,
    });
    const a = await searchContent(db, USER_A, 'privatealpha');
    expect(a.map((row) => row.id)).toContain(`private:${USER_A}:note-1`);
    const b = await searchContent(db, USER_B, 'privatealpha');
    expect(b).toEqual([]);

    // Expired private doc is immediately excluded by live queries.
    await db.execute(
      `UPDATE search_private_documents SET expires_at = NOW() - INTERVAL '1 minute'
        WHERE user_id = $1 AND source_id = 'note-1'`,
      [USER_A],
    );
    expect(await searchContent(db, USER_A, 'privatealpha')).toEqual([]);
    const cleanup = await cleanupExpiredSearchDocuments(db);
    expect(cleanup.expiredPrivateDocs).toBeGreaterThanOrEqual(1);
    expect(cleanup.enqueued).toBeGreaterThanOrEqual(1);

    const deleted = await deletePrivateSearchDocument(db, { userId: USER_A, sourceId: 'note-1' });
    expect(deleted).toBe(true);
    expect(await searchContent(db, USER_A, 'privatealpha')).toEqual([]);
    const outbox = await db.query<{ op: string; point_id: string }>(
      `SELECT op, point_id FROM qdrant_outbox WHERE point_id = $1 ORDER BY outbox_id DESC LIMIT 1`,
      [`private:${USER_A}:note-1`],
    );
    expect(outbox[0]?.op).toBe('delete_point');

    await db.execute(
      `INSERT INTO user_memories (memory_id, user_id, category, statement, source)
       VALUES ('mem_search_1', $1, 'preference', 'memorytokentea prefers concise notes', 'user_explicit')`,
      [USER_A],
    );
    const memoryA = await searchContent(db, USER_A, 'memorytokentea');
    expect(memoryA.map((row) => row.id)).toContain('memory:mem_search_1');
    expect(await searchContent(db, USER_B, 'memorytokentea')).toEqual([]);

    await db.execute(
      `UPDATE user_memories
          SET deleted_at = NOW(), statement = '[DELETED]', status = 'deleted', active = FALSE
        WHERE memory_id = 'mem_search_1'`,
    );
    expect(await searchContent(db, USER_A, 'memorytokentea')).toEqual([]);
  });

  it('revalidates vector candidates through PG before returning or reranking', async () => {
    await insertAttempt(db, { id: 'att-vector', mode: 'practice' });
    await db.execute(
      `INSERT INTO user_memories (memory_id, user_id, category, statement, source)
       VALUES ('mem_b_private', $1, 'preference', 'crossusersecret memory', 'user_explicit')`,
      [USER_B],
    );
    const store = new StubVectorStore();
    store.searchHits = [
      {
        collection: 'inkprep_private_v1',
        hits: [
          {
            docId: 'memory:mem_b_private',
            score: 0.99,
            payload: { doc_id: 'memory:mem_b_private', source_kind: 'memory', memory_id: 'mem_b_private' },
          },
        ],
      },
      {
        collection: 'inkprep_public_v1',
        hits: [
          {
            docId: `public:item:${ITEM_CHECKED}:answer`,
            score: 0.98,
            payload: {
              doc_id: `public:item:${ITEM_CHECKED}:answer`,
              source_kind: 'item_answer',
              item_id: ITEM_CHECKED,
              chunk_role: 'guidance_answer',
            },
          },
        ],
      },
    ];
    const result = await executeSearchContent(
      db,
      USER_A,
      'crossusersecret',
      {},
      {
        vectorStore: store,
        embedQuery: async () => [0.1, 0.2, 0.3],
        rerank: async (_query, docs) => new Map(docs.map((doc) => [doc.id, 1])),
      },
    );
    expect(result.results).toEqual([]);

    // Server constructs tenant/scope filters itself; never trusts request input.
    const privateFilter = buildPrivateVectorFilter(USER_A);
    expect(JSON.stringify(privateFilter)).toContain(USER_A);
    const filters = buildPublicVectorFilters([]);
    expect(JSON.stringify(filters.base)).toContain('guidance_answer');
    expect(filters.answers).toBeNull();
    const withUnlocked = buildPublicVectorFilters([ITEM_CHECKED]);
    expect(JSON.stringify(withUnlocked.answers)).toContain(ITEM_CHECKED);
    expect(store.filters.some((entry) => entry.collection === 'inkprep_private_v1')).toBe(true);
  });

  it('merges RRF deterministically and degrades reranker failures to RRF order', async () => {
    const fused = reciprocalRankFusion([['a', 'b'], ['b', 'c']]);
    expect(fused.get('b')!).toBeGreaterThan(fused.get('a')!);
    expect(fused.get('b')!).toBeGreaterThan(fused.get('c')!);

    const degraded = await executeSearchContent(
      db,
      USER_A,
      'antibiotic resistance',
      { limit: 2 },
      {
        rerank: async () => {
          throw new Error('bge timeout');
        },
      },
    );
    expect(degraded.results.length).toBe(2);
    expect(degraded.diagnostics.reranked).toBe(false);
    expect(degraded.diagnostics.degradedReasons).toContain('rerank_failed_fallback_rrf');
  });
});

describe('search index rebuild and outbox worker', () => {
  it('rebuilds PG derived index from reviewed sources, queues outbox, and handles stale versions', async () => {
    const first = await rebuildSearchIndex(db, { domains: ['public'], force: true });
    expect(first.scanned).toBeGreaterThan(0);
    expect(first.enqueued).toBeGreaterThan(0);
    const derived = await db.query<{ doc_id: string }>(
      `SELECT doc_id FROM search_documents WHERE domain = 'public'`,
    );
    const ids = derived.map((row) => row.doc_id);
    expect(ids).toContain(`public:material:${MATERIAL}:paragraph:1`);
    expect(ids).toContain(`public:item:${ITEM_CHECKED}:stem`);
    expect(ids).toContain(`public:cue:${CUE}`);
    expect(ids.some((id) => id.includes('FIXTURE'))).toBe(false);
    expect(ids.some((id) => id.includes('CET6'))).toBe(false);
    expect(ids.some((id) => id.includes('48'))).toBe(false);

    const store = new StubVectorStore();
    const firstBatch = await processSearchOutboxBatch(db, {
      limit: 100,
      deps: { vectorStore: store, embed: async () => [0.5, 0.5] },
    });
    expect(firstBatch.done).toBeGreaterThan(0);
    expect(store.upserts.length).toBeGreaterThan(0);
    const publicUpsert = store.upserts.find(
      (entry) => entry.pointId === `public:item:${ITEM_CHECKED}:stem`,
    );
    expect(publicUpsert?.collection).toBe('inkprep_public_v1');
    expect(publicUpsert?.payload.exam_type).toBe('cet4');
    expect(publicUpsert?.payload.review_state).toBe('reviewed');

    const indexedRow = await db.queryOne<{ qdrant_status: string; qdrant_hash: string }>(
      `SELECT qdrant_status, qdrant_hash FROM search_documents WHERE doc_id = $1`,
      [`public:item:${ITEM_CHECKED}:stem`],
    );
    expect(indexedRow?.qdrant_status).toBe('indexed');

    // Old queued upsert for an outdated content hash must not overwrite/upsert.
    const freshRow = await db.queryOne<{ content_hash: string; content_version: string }>(
      `SELECT content_hash, content_version FROM search_documents WHERE doc_id = $1`,
      [`public:item:${ITEM_CHECKED}:stem`],
    );
    const oldHash = '0'.repeat(64);
    const payload = {
      doc_id: `public:item:${ITEM_CHECKED}:stem`,
      domain: 'public',
      content_hash: oldHash,
      content_version: 'old',
    };
    const inserted = await db.queryOne<{ outbox_id: number }>(
      `INSERT INTO qdrant_outbox (collection_name, op, point_id, payload_jsonb)
       VALUES ('inkprep_public_v1', 'upsert_point', $1, $2::jsonb)
       RETURNING outbox_id`,
      [`public:item:${ITEM_CHECKED}:stem`, JSON.stringify(payload)],
    );
    expect(inserted).toBeTruthy();
    const storeBefore = store.upserts.length;
    await processSearchOutboxBatch(db, {
      limit: 100,
      deps: { vectorStore: store, embed: async () => [0.5, 0.5] },
    });
    expect(store.upserts.length).toBe(storeBefore);

    // Withdrawing a reviewed material removes stale docs and queues delete_point.
    await db.execute(
      `UPDATE materials SET review_state = 'draft' WHERE material_id = $1`,
      [MATERIAL],
    );
    const second = await rebuildSearchIndex(db, { domains: ['public'], force: false });
    expect(second.deleted).toBeGreaterThan(0);
    const staleRow = await db.queryOne(
      `SELECT doc_id FROM search_documents WHERE doc_id = $1`,
      [`public:material:${MATERIAL}:paragraph:1`],
    );
    expect(staleRow).toBeUndefined();
    const deleteRow = await db.queryOne<{ op: string }>(
      `SELECT op FROM qdrant_outbox
        WHERE point_id = $1 AND op = 'delete_point'
        ORDER BY outbox_id DESC LIMIT 1`,
      [`public:material:${MATERIAL}:paragraph:1`],
    );
    expect(deleteRow?.op).toBe('delete_point');
    expect(freshRow?.content_hash).not.toBe(oldHash);
  });

  it('processes memory upsert/delete outbox with deduped point id and live PG validation', async () => {
    await db.execute(
      `INSERT INTO user_memories (memory_id, user_id, category, statement, source)
       VALUES ('mem_worker_1', $1, 'preference', 'workermemorytoken prefers examples', 'user_explicit')`,
      [USER_A],
    );
    const synced = await syncUserMemories(db, USER_A, { force: true });
    expect(synced.upserted).toBe(1);
    expect(synced.enqueued).toBe(1);

    const store = new StubVectorStore();
    const up = await processSearchOutboxBatch(db, {
      limit: 10,
      deps: { vectorStore: store, embed: async () => [0.2, 0.3] },
    });
    expect(up.done).toBeGreaterThanOrEqual(1);
    const memoryUpsert = store.upserts.find((entry) => entry.pointId === 'memory:mem_worker_1');
    expect(memoryUpsert).toBeTruthy();
    expect(memoryUpsert?.collection).toBe('inkprep_private_v1');
    expect(memoryUpsert?.payload.kind).toBe('memory');
    expect(memoryUpsert?.payload.user_id).toBe(USER_A);
    expect(memoryUpsert?.payload.memory_id).toBe('mem_worker_1');
    const docRow = await db.queryOne<{ qdrant_status: string }>(
      `SELECT qdrant_status FROM search_documents WHERE doc_id = 'memory:mem_worker_1'`,
    );
    expect(docRow?.qdrant_status).toBe('indexed');

    // Simulate Backend memory deletion: soft-delete + outbox delete_point.
    await db.execute(
      `UPDATE user_memories
          SET deleted_at = NOW(), statement = '[DELETED]', status = 'deleted', active = FALSE
        WHERE memory_id = 'mem_worker_1'`,
    );
    await db.execute(
      `INSERT INTO qdrant_outbox (collection_name, op, point_id, payload_jsonb)
       VALUES ('inkprep_private_v1', 'delete_point', 'memory:mem_worker_1', $1::jsonb)`,
      [JSON.stringify({ user_id: USER_A, memory_id: 'mem_worker_1', kind: 'memory' })],
    );
    const del = await processSearchOutboxBatch(db, { limit: 10, deps: { vectorStore: store } });
    expect(del.done).toBeGreaterThanOrEqual(1);
    expect(store.deletes.some((entry) => entry.pointId === 'memory:mem_worker_1')).toBe(true);
    const gone = await db.queryOne(
      `SELECT doc_id FROM search_documents WHERE doc_id = 'memory:mem_worker_1'`,
    );
    expect(gone).toBeUndefined();

    // Without Qdrant configured, pending outbox rows stay pending (never falsely done/dead).
    await db.execute(
      `INSERT INTO qdrant_outbox (collection_name, op, point_id, payload_jsonb)
       VALUES ('inkprep_private_v1', 'delete_point', 'memory:none', '{}'::jsonb)`,
    );
    const idle = await processSearchOutboxBatch(db, {});
    expect(idle.idleReason).toBe('qdrant_unconfigured');
    const pending = await db.queryOne<{ status: string }>(
      `SELECT status FROM qdrant_outbox WHERE point_id = 'memory:none'`,
    );
    expect(pending?.status).toBe('pending');
  });

  it('claims and runs search.rebuild jobs with dedupe, lease and success status', async () => {
    const queued = await enqueueSearchJob(db, {
      type: 'search.rebuild',
      payload: { domains: ['public'], force: true },
      dedupeKey: 'test:search:rebuild:public',
    });
    expect(queued.deduplicated).toBe(false);
    const duplicate = await enqueueSearchJob(db, {
      type: 'search.rebuild',
      payload: { domains: ['public'], force: true },
      dedupeKey: 'test:search:rebuild:public',
    });
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.jobId).toBe(queued.jobId);

    const batch = await processSearchJobsBatch(db, {
      heartbeat: false,
      config: {
        ...loadSearchConfig(),
        qdrantUrl: 'http://127.0.0.1:6333',
        embeddingUrl: 'http://127.0.0.1:9999/v1',
      },
    });
    expect(batch.claimed).toBe(1);
    expect(batch.succeeded).toBe(1);
    const job = await db.queryOne<{ status: string; attempts: number; progress_pct: number }>(
      `SELECT status, attempts, progress_pct FROM ai_jobs WHERE job_id = $1`,
      [queued.jobId],
    );
    expect(job?.status).toBe('succeeded');
    expect(job?.attempts).toBe(1);
    expect(job?.progress_pct).toBe(100);
    const derived = await db.queryOne(
      `SELECT doc_id FROM search_documents WHERE doc_id = $1`,
      [`public:material:${MATERIAL}:paragraph:1`],
    );
    expect(derived).toBeTruthy();
  });

  it('worker skips vector index writes when unconfigured and auto-syncs changed sources when configured', async () => {
    // Vector stack unconfigured: lexical reads live PG, worker performs no index writes.
    const beforeDocs = await db.queryOne<{ c: number }>('SELECT COUNT(*)::int AS c FROM search_documents');
    const beforeOutbox = await db.queryOne<{ c: number }>('SELECT COUNT(*)::int AS c FROM qdrant_outbox');
    await db.execute(
      `UPDATE materials SET content_json = $2, updated_at = '2025-12-16T00:10:00.000Z'
        WHERE material_id = $1`,
      [
        MATERIAL,
        JSON.stringify({
          title: 'Antibiotic Resistance',
          paragraphs: ['Antibiotic overuse accelerates resistance; freshtoken update.'],
        }),
      ],
    );
    const disabledTick = await runSearchWorkerTick(db, { state: {} });
    expect(disabledTick.sync.skippedReason).toBe('vector_index_not_configured');
    expect(disabledTick.outbox.idleReason).toBe('qdrant_unconfigured');
    const afterDocs = await db.queryOne<{ c: number }>('SELECT COUNT(*)::int AS c FROM search_documents');
    const afterOutbox = await db.queryOne<{ c: number }>('SELECT COUNT(*)::int AS c FROM qdrant_outbox');
    expect(afterDocs?.c).toBe(beforeDocs?.c);
    expect(afterOutbox?.c).toBe(beforeOutbox?.c);
    const live = await searchContent(db, USER_A, 'freshtoken');
    expect(live.map((row) => row.id)).toContain(`public:material:${MATERIAL}:paragraph:1`);

    // Vector stack configured: first tick syncs incrementally, second unchanged tick is read-only no-op.
    const store = new StubVectorStore();
    const config = {
      ...loadSearchConfig(),
      qdrantUrl: 'http://127.0.0.1:6333',
      embeddingUrl: 'http://127.0.0.1:9999/v1',
    };
    const state = {};
    let now = 1_000_000;
    const first = await runSearchWorkerTick(db, {
      config,
      state,
      nowMs: () => now,
      deps: { vectorStore: store, embed: async () => [0.2, 0.2] },
    });
    expect(first.sync.ran).toBe(true);
    expect(first.outbox.done).toBeGreaterThan(0);
    const indexedCount = await db.queryOne<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM search_documents WHERE qdrant_status = 'indexed'`,
    );
    expect(indexedCount?.c).toBeGreaterThan(0);

    now += config.syncIntervalMs + 1;
    const upsertsBefore = store.upserts.length;
    const second = await runSearchWorkerTick(db, {
      config,
      state,
      nowMs: () => now,
      deps: { vectorStore: store, embed: async () => [0.2, 0.2] },
    });
    expect(second.sync.ran).toBe(false);
    expect(second.sync.skippedReason).toBe('unchanged');
    expect(store.upserts.length).toBe(upsertsBefore);

    await db.execute(
      `UPDATE materials SET content_json = $2, updated_at = '2025-12-16T00:20:00.000Z'
        WHERE material_id = $1`,
      [
        MATERIAL,
        JSON.stringify({
          title: 'Antibiotic Resistance',
          paragraphs: ['Antibiotic overuse accelerates resistance; secondtoken update.'],
        }),
      ],
    );
    now += config.syncIntervalMs + 1;
    const third = await runSearchWorkerTick(db, {
      config,
      state,
      nowMs: () => now,
      deps: { vectorStore: store, embed: async () => [0.2, 0.2] },
    });
    expect(third.sync.ran).toBe(true);
    expect((third.sync.result?.enqueued ?? 0)).toBeGreaterThan(0);
    expect(store.upserts.length).toBeGreaterThan(upsertsBefore);
  });

  it('dead-letters outbox failures with retry backoff after max attempts', async () => {
    const store = new StubVectorStore();
    store.failUpsert = true;
    await db.execute(
      `INSERT INTO user_memories (memory_id, user_id, category, statement, source)
       VALUES ('mem_fail_1', $1, 'preference', 'failtoken memory statement', 'user_explicit')`,
      [USER_A],
    );
    await syncUserMemories(db, USER_A, { force: true });
    const row = await db.queryOne<{ outbox_id: number; attempts: number }>(
      `SELECT outbox_id, attempts FROM qdrant_outbox WHERE point_id = 'memory:mem_fail_1' ORDER BY outbox_id DESC LIMIT 1`,
    );
    expect(row).toBeTruthy();
    for (let i = 0; i < 5; i++) {
      await db.execute(
        `UPDATE qdrant_outbox SET status = 'pending', available_at = NOW() - INTERVAL '1 minute'
          WHERE outbox_id = $1`,
        [row!.outbox_id],
      );
      await processSearchOutboxBatch(db, {
        limit: 10,
        maxAttempts: 5,
        deps: { vectorStore: store, embed: async () => [0.1] },
      });
    }
    const dead = await db.queryOne<{ status: string; attempts: number; last_error: string }>(
      `SELECT status, attempts, last_error FROM qdrant_outbox WHERE outbox_id = $1`,
      [row!.outbox_id],
    );
    expect(dead?.status).toBe('dead');
    expect(dead?.attempts).toBeGreaterThanOrEqual(5);
    expect(dead?.last_error).toContain('qdrant down');
  });
});
