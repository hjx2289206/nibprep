import type { DbClient } from '../server/db/database.js';
import { expect, it } from 'vitest';
import { buildApp } from '../server/app.js';
import { DEFAULT_USER_ID, createTestDb } from '../server/db/database.js';
import type { VocabEntryWithContexts } from '../server/services/vocabService.js';

const legacyTime = '2026-12-15T00:00:00.000Z';

async function insertEntry(db: DbClient, vocabId: string, lemma: string, senseKey: string) {
  await db.execute(`INSERT INTO vocab_entries
       (vocab_id, user_id, lemma, sense_key, phonetic, pos, meaning_zh, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, '', '', $5, 'active', $6, $7)`, [vocabId, DEFAULT_USER_ID, lemma, senseKey, lemma, legacyTime, legacyTime]);
}

async function insertContext(
  db: DbClient,
  contextId: string,
  vocabId: string,
  ctx: {
    surfaceForm: string;
    sentence: string;
    paperId: string;
    itemId: string;
    audioTimeMs?: number | null;
    createdAt?: string;
  },
) {
  await db.execute(`INSERT INTO vocab_contexts
       (context_id, vocab_id, surface_form, sentence, paper_id, item_id, audio_time_ms, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [contextId, vocabId, ctx.surfaceForm, ctx.sentence, ctx.paperId, ctx.itemId, ctx.audioTimeMs ?? null, ctx.createdAt ?? legacyTime]);
}

it('shows legacy fixture contexts only in demo scope and preserves stored rows', async () => {
  const db = await createTestDb();
  await insertEntry(db, 'voc-legacy-both', 'moved', 'move.v.1');
  await insertContext(db, 'ctx-leg-demo', 'voc-legacy-both', {
    surfaceForm: 'moved',
    sentence: 'But we moved it to Room 305.',
    paperId: 'FIXTURE-LISTENING-MEETING',
    itemId: 'FIXTURE-LISTENING-MEETING-Q1',
    audioTimeMs: 6000,
  });
  await insertContext(db, 'ctx-leg-off', 'voc-legacy-both', {
    surfaceForm: 'moved',
    sentence: 'The event moved to Saturday in CET4.',
    paperId: 'CET4-2025-12-1',
    itemId: 'CET4-2025-12-1-03',
    audioTimeMs: 165000,
  });
  await insertEntry(db, 'voc-legacy-demo-only', 'library', 'library.n.1');
  await insertContext(db, 'ctx-leg-lib-demo', 'voc-legacy-demo-only', {
    surfaceForm: 'library',
    sentence: 'The campus library opens early.',
    paperId: 'FIXTURE-CET4-READING-DEMO',
    itemId: 'FIXTURE-CET4-READING-DEMO-Q1',
  });
  await insertEntry(db, 'voc-legacy-official-only', 'campus', 'campus.n.1');
  await insertContext(db, 'ctx-leg-official-only', 'voc-legacy-official-only', {
    surfaceForm: 'campus',
    sentence: 'The campus is quiet in winter.',
    paperId: 'CET4-2025-12-1',
    itemId: 'CET4-2025-12-1-46',
  });

  const app = await buildApp({ db, env: { LLM_API_KEY: '' }, autoImportManifest: false });
  try {
    const demo = (await app.inject({ url: '/api/vocab?scope=demo' })).json<{
      entries: VocabEntryWithContexts[];
    }>();
    expect(demo.entries.map((e) => e.lemma).sort()).toEqual(['library', 'moved']);
    const movedDemo = demo.entries.find((e) => e.lemma === 'moved')!;
    expect(movedDemo.contexts).toHaveLength(1);
    expect(movedDemo.contexts[0]).toMatchObject({
      contextId: 'ctx-leg-demo',
      paperId: 'FIXTURE-LISTENING-MEETING',
      sentence: 'But we moved it to Room 305.',
    });
    const libraryDemo = demo.entries.find((e) => e.lemma === 'library')!;
    expect(libraryDemo.contexts).toHaveLength(1);
    expect(libraryDemo.contexts[0].paperId).toBe('FIXTURE-CET4-READING-DEMO');

    const official = (await app.inject({ url: '/api/vocab?exam=CET4' })).json<{
      entries: VocabEntryWithContexts[];
    }>();
    expect(official.entries.map((e) => e.lemma).sort()).toEqual(['campus', 'moved']);
    expect(official.entries.every((e) => e.contexts.every((c) => !c.paperId.startsWith('FIXTURE-')))).toBe(true);
    const movedOfficial = official.entries.find((e) => e.lemma === 'moved')!;
    expect(movedOfficial.contexts).toHaveLength(1);
    expect(movedOfficial.contexts[0].contextId).toBe('ctx-leg-off');

    const stored = await db.query(`SELECT context_id, sentence FROM vocab_contexts ORDER BY context_id`) as Array<{ context_id: string; sentence: string }>;
    expect(stored).toHaveLength(4);
    expect(stored.find((c) => c.context_id === 'ctx-leg-demo')?.sentence).toBe('But we moved it to Room 305.');
    expect(stored.find((c) => c.context_id === 'ctx-leg-lib-demo')?.sentence).toBe(
      'The campus library opens early.',
    );
    const entries = await db.query(`SELECT vocab_id FROM vocab_entries ORDER BY vocab_id`);
    expect(entries).toHaveLength(3);
  } finally {
    await app.close();
  }
});

it('merges legacy and memory demo contexts for the same lemma and sense without duplicates or official leakage', async () => {
  const db = await createTestDb();
  await insertEntry(db, 'voc-legacy-service', 'service', 'service.n.1');
  await insertContext(db, 'ctx-legacy-service-demo', 'voc-legacy-service', {
    surfaceForm: 'service',
    sentence: 'Legacy demo service sentence.',
    paperId: 'FIXTURE-CET4-READING-DEMO',
    itemId: 'FIXTURE-CET4-READING-DEMO-Q1',
  });
  await insertContext(db, 'ctx-legacy-service-off', 'voc-legacy-service', {
    surfaceForm: 'service',
    sentence: 'Legacy official service sentence.',
    paperId: 'CET4-2025-12-1',
    itemId: 'CET4-2025-12-1-46',
  });
  await insertEntry(db, 'voc-legacy-service-verb', 'service', 'service.v.1');
  await insertContext(db, 'ctx-legacy-service-verb-demo', 'voc-legacy-service-verb', {
    surfaceForm: 'service',
    sentence: 'Legacy verb demo service sentence.',
    paperId: 'FIXTURE-CET4-READING-DEMO',
    itemId: 'FIXTURE-CET4-READING-DEMO-Q3',
  });

  const app = await buildApp({ db, env: { LLM_API_KEY: '' }, autoImportManifest: false });
  try {
    const firstDemo = await app.inject({
      method: 'POST',
      url: '/api/vocab',
      payload: {
        word: 'service',
        lemma: 'service',
        senseKey: 'service.n.1',
        meaningZh: '服务',
        sentence: 'Legacy demo service sentence.',
        paperId: 'FIXTURE-CET4-READING-DEMO',
        itemId: 'FIXTURE-CET4-READING-DEMO-Q1',
      },
    });
    expect(firstDemo.statusCode).toBe(201);
    expect(firstDemo.json().deduplicated).toBe(false);

    const secondDemo = await app.inject({
      method: 'POST',
      url: '/api/vocab',
      payload: {
        word: 'service',
        lemma: 'service',
        senseKey: 'service.n.1',
        meaningZh: '服务',
        sentence: 'Newer memory demo service sentence.',
        paperId: 'FIXTURE-CET4-READING-DEMO',
        itemId: 'FIXTURE-CET4-READING-DEMO-Q2',
      },
    });
    expect(secondDemo.statusCode).toBe(200);
    expect(secondDemo.json().deduplicated).toBe(true);

    const demo = (await app.inject({ url: '/api/vocab?scope=demo' })).json<{
      entries: VocabEntryWithContexts[];
    }>();
    const serviceEntries = demo.entries.filter((e) => e.lemma === 'service');
    expect(serviceEntries).toHaveLength(2);
    const noun = serviceEntries.find((e) => e.senseKey === 'service.n.1')!;
    expect(noun.contexts).toHaveLength(2);
    expect(noun.contexts.map((c) => c.itemId).sort()).toEqual([
      'FIXTURE-CET4-READING-DEMO-Q1',
      'FIXTURE-CET4-READING-DEMO-Q2',
    ]);
    expect(noun.contexts.every((c) => c.paperId.startsWith('FIXTURE-'))).toBe(true);
    expect(noun.contexts.some((c) => c.sentence === 'Legacy official service sentence.')).toBe(false);
    const verb = serviceEntries.find((e) => e.senseKey === 'service.v.1')!;
    expect(verb.contexts).toHaveLength(1);
    expect(verb.contexts[0].contextId).toBe('ctx-legacy-service-verb-demo');
  } finally {
    await app.close();
  }
});

it('returns 201 then 200 for official saves onto a legacy fixture-only word while keeping old rows', async () => {
  const db = await createTestDb();
  await insertEntry(db, 'voc-legacy-demo-only', 'library', 'library.n.1');
  await insertContext(db, 'ctx-leg-lib-demo', 'voc-legacy-demo-only', {
    surfaceForm: 'library',
    sentence: 'The campus library opens early.',
    paperId: 'FIXTURE-CET4-READING-DEMO',
    itemId: 'FIXTURE-CET4-READING-DEMO-Q1',
  });
  await insertEntry(db, 'voc-legacy-both', 'moved', 'move.v.1');
  await insertContext(db, 'ctx-leg-moved-demo', 'voc-legacy-both', {
    surfaceForm: 'moved',
    sentence: 'But we moved it to Room 305.',
    paperId: 'FIXTURE-LISTENING-MEETING',
    itemId: 'FIXTURE-LISTENING-MEETING-Q1',
  });
  await insertContext(db, 'ctx-leg-moved-off', 'voc-legacy-both', {
    surfaceForm: 'moved',
    sentence: 'The event moved to Saturday in CET4.',
    paperId: 'CET4-2025-12-1',
    itemId: 'CET4-2025-12-1-03',
  });

  const app = await buildApp({ db, env: { LLM_API_KEY: '' }, autoImportManifest: false });
  try {
    const saveLibrary = (sentence: string, itemId: string) =>
      app.inject({
        method: 'POST',
        url: '/api/vocab',
        payload: {
          word: 'library',
          lemma: 'library',
          senseKey: 'library.n.1',
          meaningZh: '图书馆',
          sentence,
          paperId: 'CET4-2025-12-1',
          itemId,
        },
      });

    const first = await saveLibrary('First official library sentence.', 'CET4-2025-12-1-47');
    expect(first.statusCode).toBe(201);
    const firstBody = first.json<{
      vocabId: string;
      deduplicated: boolean;
      contextCount: number;
      entry: VocabEntryWithContexts;
    }>();
    expect(firstBody.deduplicated).toBe(false);
    expect(firstBody.vocabId).toBe('voc-legacy-demo-only');
    expect(firstBody.contextCount).toBe(1);
    expect(firstBody.entry.contexts).toHaveLength(1);
    expect(firstBody.entry.contexts[0].paperId).toBe('CET4-2025-12-1');

    const second = await saveLibrary('Second official library sentence.', 'CET4-2025-12-1-48');
    expect(second.statusCode).toBe(200);
    expect(second.json().deduplicated).toBe(true);
    expect(second.json().contextCount).toBe(2);

    const saveMoved = await app.inject({
      method: 'POST',
      url: '/api/vocab',
      payload: {
        word: 'moved',
        lemma: 'moved',
        senseKey: 'move.v.1',
        meaningZh: '移动',
        sentence: 'Another official moved sentence.',
        paperId: 'CET4-2025-12-1',
        itemId: 'CET4-2025-12-1-49',
      },
    });
    expect(saveMoved.statusCode).toBe(200);
    expect(saveMoved.json().deduplicated).toBe(true);

    const storedLibrary = await db.query(`SELECT context_id, sentence, paper_id FROM vocab_contexts WHERE vocab_id = $1`, ['voc-legacy-demo-only']) as Array<{ context_id: string; sentence: string; paper_id: string }>;
    expect(storedLibrary.some((c) => c.context_id === 'ctx-leg-lib-demo')).toBe(true);
    expect(storedLibrary.find((c) => c.context_id === 'ctx-leg-lib-demo')).toMatchObject({
      sentence: 'The campus library opens early.',
      paper_id: 'FIXTURE-CET4-READING-DEMO',
    });
    expect(storedLibrary.filter((c) => c.paper_id === 'CET4-2025-12-1')).toHaveLength(2);
    const libraryEntries = await db.query(`SELECT vocab_id FROM vocab_entries WHERE lemma = 'library'`) as Array<{ vocab_id: string }>;
    expect(libraryEntries).toEqual([{ vocab_id: 'voc-legacy-demo-only' }]);

    const official = (await app.inject({ url: '/api/vocab?exam=CET4' })).json<{
      entries: VocabEntryWithContexts[];
    }>();
    const libraryOfficial = official.entries.find((e) => e.lemma === 'library')!;
    expect(libraryOfficial.contexts).toHaveLength(2);
    expect(libraryOfficial.contexts.every((c) => c.paperId === 'CET4-2025-12-1')).toBe(true);

    const demo = (await app.inject({ url: '/api/vocab?scope=demo' })).json<{
      entries: VocabEntryWithContexts[];
    }>();
    const libraryDemo = demo.entries.find((e) => e.lemma === 'library')!;
    expect(libraryDemo.contexts).toHaveLength(1);
    expect(libraryDemo.contexts[0].contextId).toBe('ctx-leg-lib-demo');
  } finally {
    await app.close();
  }
});
