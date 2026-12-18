import { currentUserId } from '../auth/identity.js';
import crypto from 'node:crypto';
import type { DbClient } from '../db/database.js';
import {
  lookupWord as lookupDictionaryWord,
  type WordLookupResult,
} from '../../shared/dictionary.js';

export type { WordLookupResult };

/**
 * 查词入口：word 为原文词形，sentence 为可选当前句语境，用于词形还原与主释义筛选。
 */
export function lookupWord(rawWord: string, sentence?: string): WordLookupResult {
  return lookupDictionaryWord(rawWord, sentence);
}

export interface VocabEntryWithContexts {
  vocabId: string;
  lemma: string;
  senseKey: string;
  phonetic: string;
  pos: string;
  meaningZh: string;
  status: string;
  contexts: Array<{
    contextId: string;
    surfaceForm: string;
    sentence: string;
    paperId: string;
    itemId: string;
    audioTimeMs: number | null;
    createdAt: string;
  }>;
}

/**
 * Saves a word to vocab_entries with deduplication on (user_id, lemma, sense_key)
 * and merges context provenance rows in vocab_contexts (V01).
 */
export async function saveWordWithContext(
  db: DbClient,
  params: {
    userId?: string;
    word: string;
    lemma?: string;
    senseKey?: string;
    meaningZh?: string;
    phonetic?: string;
    pos?: string;
    sentence: string;
    paperId: string;
    itemId: string;
    audioTimeMs?: number | null;
  },
): Promise<{ vocabId: string; deduplicated: boolean; contextCount: number; entry: VocabEntryWithContexts }> {
  const userId = params.userId ?? currentUserId();
  const looked = lookupWord(params.word, params.sentence);
  const lemma = (params.lemma ?? looked.lemma).toLowerCase();
  const senseKey = params.senseKey ?? looked.senseKey;
  const meaningZh = params.meaningZh ?? looked.meaningZh;
  const phonetic = params.phonetic ?? looked.phonetic;
  const pos = params.pos ?? looked.pos;
  const status = looked.foundInLocalDict || params.meaningZh ? 'active' : 'pending_definition';
  const now = new Date().toISOString();
  const isDemo = params.paperId.startsWith('FIXTURE-');

  return await db.withTransaction(async (tx) => {
    let vocabId: string;
    let deduplicated = false;
    const existing = await tx.queryOne(
      `SELECT vocab_id FROM vocab_entries WHERE user_id = $1 AND lemma = $2 AND sense_key = $3 FOR UPDATE`,
      [userId, lemma, senseKey],
    ) as { vocab_id: string } | undefined;

    if (existing) {
      vocabId = String(existing.vocab_id);
      const scopedContext = await tx.queryOne(`SELECT 1 FROM vocab_contexts
           WHERE vocab_id = $1 AND ((paper_id LIKE 'FIXTURE-%') = $2::boolean)
           LIMIT 1`, [vocabId, isDemo]);
      deduplicated = Boolean(scopedContext);
      await tx.execute(`UPDATE vocab_entries SET updated_at = $1 WHERE vocab_id = $2`, [now, vocabId]);
    } else {
      const candidateId = `voc-${crypto.randomUUID().slice(0, 12)}`;
      const inserted = await tx.queryOne(
        `INSERT INTO vocab_entries (vocab_id, user_id, lemma, sense_key, phonetic, pos, meaning_zh, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (user_id, lemma, sense_key) DO NOTHING
         RETURNING vocab_id`,
        [candidateId, userId, lemma, senseKey, phonetic, pos, meaningZh, status, now, now],
      ) as { vocab_id: string } | undefined;
      if (inserted) {
        vocabId = String(inserted.vocab_id);
      } else {
        const raced = await tx.queryOne(
          `SELECT vocab_id FROM vocab_entries WHERE user_id = $1 AND lemma = $2 AND sense_key = $3 FOR UPDATE`,
          [userId, lemma, senseKey],
        ) as { vocab_id: string };
        vocabId = String(raced.vocab_id);
        const scopedContext = await tx.queryOne(`SELECT 1 FROM vocab_contexts
             WHERE vocab_id = $1 AND ((paper_id LIKE 'FIXTURE-%') = $2::boolean)
             LIMIT 1`, [vocabId, isDemo]);
        deduplicated = Boolean(scopedContext);
        await tx.execute(`UPDATE vocab_entries SET updated_at = $1 WHERE vocab_id = $2`, [now, vocabId]);
      }
    }

    // Merge context provenance (deduplicate identical surface_form on same paper+item)
    await tx.execute(`INSERT INTO vocab_contexts
        (context_id, vocab_id, surface_form, sentence, paper_id, item_id, audio_time_ms, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (vocab_id, paper_id, item_id, surface_form) DO NOTHING`, [`ctx-${crypto.randomUUID().slice(0, 12)}`, vocabId, looked.surfaceForm, params.sentence, params.paperId, params.itemId, params.audioTimeMs ?? null, now]);

    const entry = (await getVocabEntryById(tx, vocabId))!;
    return {
      vocabId,
      deduplicated,
      contextCount: entry.contexts.length,
      entry,
    };
  });
}

function mapVocabContext(c: Record<string, unknown>) {
  return {
    contextId: String(c.context_id),
    surfaceForm: String(c.surface_form),
    sentence: String(c.sentence),
    paperId: String(c.paper_id),
    itemId: String(c.item_id),
    audioTimeMs: c.audio_time_ms === null || c.audio_time_ms === undefined ? null : Number(c.audio_time_ms),
    createdAt: String(c.created_at),
  };
}

function mapVocabEntry(
  row: Record<string, unknown>,
  ctxRows: Array<Record<string, unknown>>,
): VocabEntryWithContexts {
  return {
    vocabId: String(row.vocab_id),
    lemma: String(row.lemma),
    senseKey: String(row.sense_key),
    phonetic: String(row.phonetic ?? ''),
    pos: String(row.pos ?? ''),
    meaningZh: String(row.meaning_zh),
    status: String(row.status),
    contexts: ctxRows.map(mapVocabContext),
  };
}

export async function getVocabEntryById(
  db: DbClient,
  vocabId: string,
): Promise<VocabEntryWithContexts | null> {
  const row = await db.queryOne(`SELECT * FROM vocab_entries WHERE vocab_id = $1`, [vocabId]) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  const ctxRows = await db.query(`SELECT * FROM vocab_contexts WHERE vocab_id = $1 ORDER BY created_at DESC, context_id DESC`, [vocabId]) as Array<Record<string, unknown>>;
  return mapVocabEntry(row, ctxRows);
}

export async function listVocabEntries(
  db: DbClient,
  userId: string = currentUserId(),
): Promise<VocabEntryWithContexts[]> {
  const rows = await db.query(`SELECT * FROM vocab_entries WHERE user_id = $1 ORDER BY updated_at DESC`, [userId]) as Array<Record<string, unknown>>;
  if (!rows.length) return [];
  const ids = rows.map((r) => String(r.vocab_id));
  const ctxRows = await db.query(
    `SELECT * FROM vocab_contexts WHERE vocab_id = ANY($1::text[]) ORDER BY created_at DESC, context_id DESC`,
    [ids],
  ) as Array<Record<string, unknown>>;
  const contextsByVocab = new Map<string, Array<Record<string, unknown>>>();
  for (const c of ctxRows) {
    const vid = String(c.vocab_id);
    const list = contextsByVocab.get(vid) ?? [];
    list.push(c);
    contextsByVocab.set(vid, list);
  }
  return rows.map((row) => mapVocabEntry(row, contextsByVocab.get(String(row.vocab_id)) ?? []));
}

export function mergeDemoVocabEntries(
  current: VocabEntryWithContexts[],
  legacy: VocabEntryWithContexts[],
): VocabEntryWithContexts[] {
  const merged = new Map<string, { entry: VocabEntryWithContexts; seen: Set<string> }>();
  for (const source of [current, legacy]) {
    for (const entry of source) {
      const key = `${entry.lemma}\0${entry.senseKey}`;
      let item = merged.get(key);
      if (!item) {
        item = { entry: { ...entry, contexts: [] }, seen: new Set() };
        merged.set(key, item);
      }
      for (const ctx of entry.contexts) {
        const ctxKey = `${ctx.paperId}\0${ctx.itemId}\0${ctx.surfaceForm}`;
        if (item.seen.has(ctxKey)) continue;
        item.seen.add(ctxKey);
        item.entry.contexts.push(ctx);
      }
    }
  }
  for (const { entry } of merged.values()) {
    entry.contexts.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  return [...merged.values()].map((item) => item.entry);
}
