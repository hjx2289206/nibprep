import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase, type DbClient } from '../../db/database.js';

export const CORPUS_PAPER_IDS = [
  'CET4-2025-06-1',
  'CET4-2025-06-2',
  'CET4-2025-06-3',
  'CET4-2025-12-2',
  'CET4-2025-12-3',
] as const;

export type CorpusPaperId = string;

interface CorpusSource {
  sourceId: string;
  role: string;
  type: string;
  url?: string;
  localPath?: string | null;
  sha256?: string;
  bytes?: number;
  verified?: boolean;
  httpStatusObserved?: number;
  notes?: string;
  reviewState?: string;
}

interface CorpusItem {
  itemId: string;
  printedNo: number | null;
  type: string;
  segmentId?: string;
  sourceLocator?: string;
  transcriptionState: 'pending' | 'draft' | 'reviewed' | 'blocked';
  keyState: 'pending' | 'draft' | 'reviewed' | 'blocked';
  evidenceState: 'pending' | 'draft' | 'reviewed' | 'blocked';
  audioMapping?: string | null;
  payload: Record<string, unknown> | null;
}

interface CorpusPaper {
  paperId: CorpusPaperId;
  exam: string;
  examYear: number;
  month: number;
  variant: number;
  actualExamDate: string;
  review: { publishable: boolean; humanReviewRequired: boolean; tier: string };
  sources: CorpusSource[];
  answerKeys: Record<string, string>;
  writing: {
    material: { materialId: string; type: string; sourceLocator: string; reviewState: string; content: Record<string, unknown> };
    item: CorpusItem;
  };
  listening: {
    status: 'independent_track' | 'shared_no_independent_track';
    audio: {
      assetId: string;
      file: string;
      sha256: string;
      bytes: number;
      durationMs: number;
      container: string;
      stopWritingCandidateMs: number;
      stopWritingAtMs: null;
      stopWritingVerified: false;
      reviewState: 'draft';
    } | null;
    materials: Array<{ materialId: string; type: string; itemIds: string[] }>;
    segments: Array<{
      segmentId: string;
      title: string;
      type: string;
      startMs: number;
      endMs: number;
      timingSource: string;
      reviewState: string;
      questionNumbers: number[];
      cues: Array<{
        id: string;
        kind: 'direction' | 'utterance' | 'question' | 'silence';
        speaker?: 'M' | 'W' | null;
        text: string;
        rangeMs: [number, number];
      }>;
    }>;
    items: CorpusItem[];
    note: string;
  };
  reading: {
    wordBank: {
      materialId: string;
      type: string;
      title: string;
      sourceLocator: string;
      paragraphs: string[];
      wordBank: string[];
      items: CorpusItem[];
    };
    paragraphMatch: {
      materialId: string;
      type: string;
      title: string;
      sourceLocator: string;
      paragraphs: unknown[];
      items: CorpusItem[];
    };
    carefulReading: Array<{
      materialId: string;
      type: string;
      title: string;
      sourceLocator: string;
      paragraphs: unknown[];
      items: CorpusItem[];
    }>;
  };
  translation: {
    material: { materialId: string; type: string; sourceLocator: string; reviewState: string; content: Record<string, unknown> };
    item: CorpusItem;
  };
}

interface ManifestMaterial {
  material_id: string;
  type: string;
  template: string;
  source_hash: string | null;
  source_locator: string | null;
  canonical_material_id: string | null;
  transcript_ref: string | null;
  review_state: string;
}

interface ManifestItem {
  item_id: string;
  printed_no: number | null;
  material_id: string;
  type: string;
  transcription: string;
  key_or_rubric: string;
  evidence: string;
  ai_review: string;
  publishable: boolean;
  audio_mapping?: string;
}

interface ManifestPaper {
  paper_id: string;
  exam_year: number;
  exam: string;
  month: number | null;
  variant: number | null;
  source_index: string;
  source_confirmed: boolean;
  materials: ManifestMaterial[];
  items: ManifestItem[];
}

interface ImportResult {
  paperId: string;
  modes: {
    draftItemsUpdated: number;
    protectedItems: number;
    segmentsUpserted: number;
    protectedSegments: number;
    cuesWritten: number;
    sourcesRegistered: number;
    audioUpdated: boolean;
    sharedListeningPendingItems: number;
  };
}

interface ManifestBundle {
  hash: string;
  papers: Map<string, ManifestPaper>;
}

function loadManifest(manifestPath = path.resolve('data/manifest/InkPrep-2025-transcription-manifest.json')): ManifestBundle {
  const raw = fs.readFileSync(manifestPath, 'utf8');
  const parsed = JSON.parse(raw) as { papers: ManifestPaper[] };
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  return { hash, papers: new Map(parsed.papers.map((p) => [p.paper_id, p])) };
}

function paperOrderOf(exam: string, itemId: string, printedNo: number | null): number {
  if (exam === 'CET4' || exam === 'CET6') {
    if (itemId.endsWith('-0W')) return 1;
    if (itemId.endsWith('-0T')) return 57;
    if (printedNo !== null) return printedNo + 1;
  }
  return printedNo ?? 999;
}

function padNo(n: number) {
  return String(n).padStart(2, '0');
}

function segmentMaterialId(paperId: string, segmentId: string): string {
  if (segmentId.includes('-SEG-N')) return `${paperId}-L01`;
  if (segmentId.includes('-SEG-C')) return `${paperId}-L08`;
  if (segmentId.includes('-SEG-P')) return `${paperId}-L16`;
  throw new Error(`Cannot map listening segment to material: ${segmentId}`);
}

function sourceTypeForRole(role: string): string | null {
  if (role === 'original_paper') return 'original_paper';
  if (role === 'original_answers') return 'answer_sheet';
  if (role === 'listening_audio') return 'listening_audio';
  if (role === 'listening_transcript') return 'listening_transcript';
  return null; // derived layout artifacts are not independent source imports
}

function synthesizeManifestPaper(corpus: CorpusPaper): ManifestPaper {
  const pid = corpus.paperId;
  const independent = corpus.listening.status === 'independent_track';
  const materials: ManifestMaterial[] = [
    { material_id: `${pid}-W`, type: 'cet_essay', template: 'prompt_and_constraints', source_hash: null, source_locator: null, canonical_material_id: null, transcript_ref: null, review_state: 'pending' },
    { material_id: `${pid}-L01`, type: 'listen_news', template: 'section_split_into_segments_after_verification', source_hash: null, source_locator: null, canonical_material_id: null, transcript_ref: null, review_state: 'pending' },
    { material_id: `${pid}-L08`, type: 'listen_conversation', template: 'section_split_into_segments_after_verification', source_hash: null, source_locator: null, canonical_material_id: null, transcript_ref: null, review_state: 'pending' },
    { material_id: `${pid}-L16`, type: 'listen_passage', template: 'section_split_into_segments_after_verification', source_hash: null, source_locator: null, canonical_material_id: null, transcript_ref: null, review_state: 'pending' },
    { material_id: `${pid}-A`, type: 'word_bank', template: 'bank_and_blanks', source_hash: null, source_locator: null, canonical_material_id: null, transcript_ref: null, review_state: 'pending' },
    { material_id: `${pid}-B`, type: 'paragraph_match', template: 'paragraphs_and_statements', source_hash: null, source_locator: null, canonical_material_id: null, transcript_ref: null, review_state: 'pending' },
    { material_id: `${pid}-C1`, type: 'cet_reading', template: 'text_and_options', source_hash: null, source_locator: null, canonical_material_id: null, transcript_ref: null, review_state: 'pending' },
    { material_id: `${pid}-C2`, type: 'cet_reading', template: 'text_and_options', source_hash: null, source_locator: null, canonical_material_id: null, transcript_ref: null, review_state: 'pending' },
    { material_id: `${pid}-T`, type: 'zh_en', template: 'source_and_information_units', source_hash: null, source_locator: null, canonical_material_id: null, transcript_ref: null, review_state: 'pending' },
  ];
  const items: ManifestItem[] = [
    { item_id: `${pid}-0W`, printed_no: null, material_id: `${pid}-W`, type: 'cet_essay', transcription: 'pending', key_or_rubric: 'pending', evidence: 'pending', ai_review: 'pending', publishable: false },
  ];
  for (let no = 1; no <= 25; no++) {
    items.push({
      item_id: `${pid}-${padNo(no)}`,
      printed_no: no,
      material_id: no <= 7 ? `${pid}-L01` : no <= 15 ? `${pid}-L08` : `${pid}-L16`,
      type: no <= 7 ? 'listen_news' : no <= 15 ? 'listen_conversation' : 'listen_passage',
      transcription: 'pending',
      key_or_rubric: 'pending',
      evidence: 'pending',
      ai_review: 'pending',
      publishable: false,
      audio_mapping: independent ? 'verify_listed' : 'verify_shared_or_missing',
    });
  }
  for (let no = 26; no <= 35; no++) {
    items.push({ item_id: `${pid}-${no}`, printed_no: no, material_id: `${pid}-A`, type: 'word_bank', transcription: 'pending', key_or_rubric: 'pending', evidence: 'pending', ai_review: 'pending', publishable: false });
  }
  for (let no = 36; no <= 45; no++) {
    items.push({ item_id: `${pid}-${no}`, printed_no: no, material_id: `${pid}-B`, type: 'paragraph_match', transcription: 'pending', key_or_rubric: 'pending', evidence: 'pending', ai_review: 'pending', publishable: false });
  }
  for (let no = 46; no <= 50; no++) {
    items.push({ item_id: `${pid}-${no}`, printed_no: no, material_id: `${pid}-C1`, type: 'cet_reading', transcription: 'pending', key_or_rubric: 'pending', evidence: 'pending', ai_review: 'pending', publishable: false });
  }
  for (let no = 51; no <= 55; no++) {
    items.push({ item_id: `${pid}-${no}`, printed_no: no, material_id: `${pid}-C2`, type: 'cet_reading', transcription: 'pending', key_or_rubric: 'pending', evidence: 'pending', ai_review: 'pending', publishable: false });
  }
  items.push({ item_id: `${pid}-0T`, printed_no: null, material_id: `${pid}-T`, type: 'zh_en', transcription: 'pending', key_or_rubric: 'pending', evidence: 'pending', ai_review: 'pending', publishable: false });
  return {
    paper_id: pid,
    exam_year: corpus.examYear,
    exam: corpus.exam,
    month: corpus.month,
    variant: corpus.variant,
    source_index: 'https://www.wehuster.com/cet4',
    source_confirmed: false,
    materials,
    items,
  };
}

async function ensureBasePaper(
  tx: DbClient,
  corpus: CorpusPaper,
  manifestPaper: ManifestPaper,
  manifestHash: string,
  now: string,
) {
  const paperId = corpus.paperId;
  if (manifestPaper.exam !== 'CET4' || manifestPaper.exam_year < 2015 || manifestPaper.exam_year > 2035) {
    throw new Error(`[D01] Refusing unsupported paper in corpus import: ${paperId} (${manifestPaper.exam} ${manifestPaper.exam_year})`);
  }
  const paperVersion = `${paperId}@m1-m5.v1-${manifestHash.slice(0, 8)}`;
  await tx.execute(
    `INSERT INTO papers
      (paper_id, exam_year, actual_exam_date, exam, month, variant, source_index, source_confirmed, full_audio_json, current_paper_version, section_publishable_json, exam_publishable, is_fixture, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, $9, '{}', 0, 0, $10, $10)
     ON CONFLICT (paper_id) DO NOTHING`,
    [
      paperId,
      corpus.examYear,
      corpus.actualExamDate,
      manifestPaper.exam,
      manifestPaper.month,
      manifestPaper.variant,
      manifestPaper.source_index,
      manifestPaper.source_confirmed ? 1 : 0,
      paperVersion,
      now,
    ],
  );
  await tx.execute(
    `INSERT INTO paper_versions
      (paper_version, paper_id, manifest_hash, content_hash, enhancement_version, availability_json, publish_scope, published_at, created_at)
     VALUES ($1, $2, $3, $3, 'm1-m5.v1', $4, 'draft', NULL, $5)
     ON CONFLICT (paper_version) DO NOTHING`,
    [
      paperVersion,
      paperId,
      manifestHash,
      JSON.stringify({
        totalPositions: manifestPaper.items.length,
        transcribed: 0,
        reviewed: 0,
        practicable: 0,
        examReady: false,
      }),
      now,
    ],
  );
  for (const m of manifestPaper.materials) {
    await tx.execute(
      `INSERT INTO materials
        (material_id, paper_id, type, template, source_hash, source_locator, canonical_material_id, transcript_ref, transcript_version, content_json, review_state, needs_recheck, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, NULL, $9, 0, $10)
       ON CONFLICT (material_id) DO NOTHING`,
      [
        m.material_id,
        paperId,
        m.type,
        m.template,
        m.source_hash,
        m.source_locator,
        m.canonical_material_id,
        m.transcript_ref,
        m.review_state,
        now,
      ],
    );
  }
  for (const it of manifestPaper.items) {
    const order = paperOrderOf(manifestPaper.exam, it.item_id, it.printed_no);
    const audioMapping = it.audio_mapping ?? null;
    await tx.execute(
      `INSERT INTO items
        (item_id, paper_id, paper_order, printed_no, section_material_id, segment_id, canonical_item_id, option_order_map_json, type, transcription_state, key_state, evidence_state, ai_review_state, audio_mapping, item_publishable, payload_json, updated_at)
       VALUES ($1, $2, $3, $4, $5, NULL, NULL, NULL, $6, $7, $8, $9, $10, $11, 0, NULL, $12)
       ON CONFLICT (item_id) DO NOTHING`,
      [
        it.item_id,
        paperId,
        order,
        it.printed_no,
        it.material_id,
        it.type,
        it.transcription,
        it.key_or_rubric,
        it.evidence,
        it.ai_review,
        audioMapping,
        now,
      ],
    );
  }
}

async function upsertDraftMaterial(
  tx: DbClient,
  materialId: string,
  contentJson: string,
  sourceLocator: string | null,
  now: string,
): Promise<boolean> {
  const res = await tx.execute(
    `UPDATE materials
     SET content_json = $1,
         source_locator = COALESCE($2::text, source_locator),
         review_state = 'draft',
         updated_at = $3
     WHERE material_id = $4
       AND review_state NOT IN ('reviewed', 'blocked')
       AND (content_json IS DISTINCT FROM $1 OR review_state IS DISTINCT FROM 'draft' OR ($2::text IS NOT NULL AND source_locator IS DISTINCT FROM $2::text))`,
    [contentJson, sourceLocator, now, materialId],
  );
  return res.rowCount > 0;
}

async function updateDraftItem(
  tx: DbClient,
  it: CorpusItem,
  now: string,
  opts: { segmentId?: string | null; audioMapping?: string | null; type?: string } = {},
): Promise<'updated' | 'protected' | 'skipped'> {
  if (it.transcriptionState === 'pending' && it.payload === null) return 'skipped';
  const existing = await tx.queryOne(
    `SELECT transcription_state, key_state, evidence_state, audio_mapping
     FROM items WHERE item_id = $1`,
    [it.itemId],
  );
  if (!existing) throw new Error(`Base item missing after manifest seed: ${it.itemId}`);
  const protectedExisting =
    ['reviewed', 'blocked'].includes(String(existing.transcription_state)) ||
    ['reviewed', 'blocked'].includes(String(existing.key_state)) ||
    ['reviewed', 'blocked'].includes(String(existing.evidence_state)) ||
    String(existing.audio_mapping ?? '') === 'verified';
  if (protectedExisting) return 'protected';

  const payload = JSON.stringify(it.payload);
  const transcription = it.transcriptionState === 'pending' ? 'draft' : it.transcriptionState;
  const keyState = it.keyState === 'pending' ? 'draft' : it.keyState;
  const evidence = it.evidenceState === 'pending' ? 'draft' : it.evidenceState;
  const audioMapping = opts.audioMapping ?? null;
  const segmentId = opts.segmentId ?? null;
  const res = await tx.execute(
    `UPDATE items
     SET payload_json = $1,
         transcription_state = $2,
         key_state = $3,
         evidence_state = $4,
         segment_id = COALESCE($5::text, segment_id),
         audio_mapping = CASE WHEN $6::text IS NOT NULL THEN $6::text ELSE audio_mapping END,
         item_publishable = 0,
         updated_at = $7
     WHERE item_id = $8
       AND transcription_state NOT IN ('reviewed', 'blocked')
       AND key_state NOT IN ('reviewed', 'blocked')
       AND evidence_state NOT IN ('reviewed', 'blocked')
       AND (audio_mapping IS NULL OR audio_mapping <> 'verified')`,
    [payload, transcription, keyState, evidence, segmentId, audioMapping, now, it.itemId],
  );
  return res.rowCount > 0 ? 'updated' : 'protected';
}

async function importPaper(tx: DbClient, corpus: CorpusPaper, manifest: ManifestBundle): Promise<ImportResult> {
  const paperId = corpus.paperId;
  if (corpus.exam !== 'CET4' || corpus.examYear < 2015 || corpus.examYear > 2035) {
    throw new Error(`[D01] Corpus scope must be CET4 2015-2035: ${paperId}`);
  }
  if (corpus.review?.publishable !== false || corpus.review?.humanReviewRequired !== true) {
    throw new Error(`Corpus ${paperId} must stay unreviewed/non-publishable`);
  }
  const manifestPaper = manifest.papers.get(paperId) ?? synthesizeManifestPaper(corpus);
  const now = new Date().toISOString();
  const result: ImportResult = {
    paperId,
    modes: {
      draftItemsUpdated: 0,
      protectedItems: 0,
      segmentsUpserted: 0,
      protectedSegments: 0,
      cuesWritten: 0,
      sourcesRegistered: 0,
      audioUpdated: false,
      sharedListeningPendingItems: 0,
    },
  };

  await ensureBasePaper(tx, corpus, manifestPaper, manifest.hash, now);

  // Source provenance records (idempotent on deterministic import_id).
  for (const s of corpus.sources) {
    const sourceType = sourceTypeForRole(s.role);
    if (!sourceType) continue;
    const unavailable = s.type === 'listening_audio_unavailable';
    const importId = `corpus-${paperId}-${s.role}`;
    const sourceUrlOrPath = s.url ?? s.localPath ?? `corpus:${s.sourceId}`;
    const sourceHash = s.sha256 ?? crypto.createHash('sha256').update(sourceUrlOrPath).digest('hex');
    const res = await tx.execute(
      `INSERT INTO source_imports
        (import_id, paper_id, exam_year, actual_exam_date, source_type, source_url_or_path, source_hash, schema_version, status, report_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, '1.0', $8, $9, $10)
       ON CONFLICT (import_id) DO NOTHING`,
      [
        importId,
        paperId,
        corpus.examYear,
        corpus.actualExamDate,
        sourceType,
        sourceUrlOrPath,
        sourceHash,
        unavailable ? 'missing_confirmed' : 'registered',
        JSON.stringify({
          sourceId: s.sourceId,
          localPath: s.localPath ?? null,
          bytes: s.bytes ?? null,
          verified: s.verified ?? false,
          httpStatusObserved: s.httpStatusObserved ?? null,
          reviewState: s.reviewState ?? null,
          notes: s.notes ?? 'registered by server/scripts/corpus/import-corpus.ts',
        }),
        now,
      ],
    );
    if (res.rowCount > 0) result.modes.sourcesRegistered++;
  }

  // Writing
  await upsertDraftMaterial(
    tx,
    corpus.writing.material.materialId,
    JSON.stringify(corpus.writing.material.content),
    corpus.writing.material.sourceLocator,
    now,
  );
  const wRes = await updateDraftItem(tx, corpus.writing.item, now);
  if (wRes === 'updated') result.modes.draftItemsUpdated++;
  else if (wRes === 'protected') result.modes.protectedItems++;

  // Translation
  await upsertDraftMaterial(
    tx,
    corpus.translation.material.materialId,
    JSON.stringify(corpus.translation.material.content),
    corpus.translation.material.sourceLocator,
    now,
  );
  const tRes = await updateDraftItem(tx, corpus.translation.item, now);
  if (tRes === 'updated') result.modes.draftItemsUpdated++;
  else if (tRes === 'protected') result.modes.protectedItems++;

  // Reading: word bank, paragraph match, careful reading
  const wb = corpus.reading.wordBank;
  await upsertDraftMaterial(
    tx,
    wb.materialId,
    JSON.stringify({ title: wb.title, sourceLocator: wb.sourceLocator, paragraphs: wb.paragraphs, wordBank: wb.wordBank }),
    wb.sourceLocator,
    now,
  );
  for (const it of wb.items) {
    const r = await updateDraftItem(tx, it, now);
    if (r === 'updated') result.modes.draftItemsUpdated++;
    else if (r === 'protected') result.modes.protectedItems++;
  }
  const pm = corpus.reading.paragraphMatch;
  await upsertDraftMaterial(
    tx,
    pm.materialId,
    JSON.stringify({ title: pm.title, sourceLocator: pm.sourceLocator, paragraphs: pm.paragraphs }),
    pm.sourceLocator,
    now,
  );
  for (const it of pm.items) {
    const r = await updateDraftItem(tx, it, now);
    if (r === 'updated') result.modes.draftItemsUpdated++;
    else if (r === 'protected') result.modes.protectedItems++;
  }
  for (const cr of corpus.reading.carefulReading) {
    await upsertDraftMaterial(
      tx,
      cr.materialId,
      JSON.stringify({ title: cr.title, sourceLocator: cr.sourceLocator, paragraphs: cr.paragraphs }),
      cr.sourceLocator,
      now,
    );
    for (const it of cr.items) {
      const r = await updateDraftItem(tx, it, now);
      if (r === 'updated') result.modes.draftItemsUpdated++;
      else if (r === 'protected') result.modes.protectedItems++;
    }
  }

  // Listening
  const listening = corpus.listening;
  if (listening.status === 'independent_track') {
    if (!listening.audio) throw new Error(`${paperId}: independent listening missing audio`);
    const existingPaper = await tx.queryOne(`SELECT full_audio_json FROM papers WHERE paper_id = $1`, [paperId]);
    let existingAudio: Record<string, unknown> | null = null;
    try {
      existingAudio = existingPaper?.full_audio_json ? JSON.parse(String(existingPaper.full_audio_json)) : null;
    } catch {
      existingAudio = null;
    }
    const audioProtected =
      existingAudio &&
      (existingAudio.reviewState === 'reviewed' ||
        existingAudio.reviewState === 'blocked' ||
        existingAudio.stopWritingVerified === true);
    if (!audioProtected) {
      const nextAudio = {
        assetId: listening.audio.assetId,
        sourceHash: listening.audio.sha256,
        durationMs: listening.audio.durationMs,
        candidateMs: listening.audio.stopWritingCandidateMs,
        stopWritingAtMs: null,
        stopWritingVerified: false,
        reviewState: 'draft',
      };
      const nextJson = JSON.stringify(nextAudio);
      if (String(existingAudio ? JSON.stringify(existingAudio) : '') !== nextJson) {
        await tx.execute(`UPDATE papers SET full_audio_json = $1, updated_at = $2 WHERE paper_id = $3`, [
          nextJson,
          now,
          paperId,
        ]);
        result.modes.audioUpdated = true;
      }
    }

    const protectedSegments = new Set<string>();
    for (const seg of listening.segments) {
      const existing = await tx.queryOne(
        `SELECT review_state, timing_source FROM listening_segments WHERE segment_id = $1`,
        [seg.segmentId],
      );
      if (
        existing &&
        (['reviewed', 'blocked'].includes(String(existing.review_state)) ||
          String(existing.timing_source) === 'human_verified')
      ) {
        protectedSegments.add(seg.segmentId);
        result.modes.protectedSegments++;
        continue;
      }
      const sectionMaterialId = segmentMaterialId(paperId, seg.segmentId);
      const questionIds = seg.questionNumbers.map((no) => `${paperId}-${padNo(no)}`);
      await tx.execute(
        `INSERT INTO listening_segments
          (segment_id, paper_id, section_material_id, canonical_segment_id, audio_asset_id, track_offset_ms, start_ms, end_ms, timing_source, question_ids_json, review_state, updated_at)
         VALUES ($1, $2, $3, NULL, $4, $5, $5, $6, 'auto_aligned', $7, 'draft', $8)
         ON CONFLICT (segment_id) DO UPDATE SET
           audio_asset_id = EXCLUDED.audio_asset_id,
           track_offset_ms = EXCLUDED.track_offset_ms,
           start_ms = EXCLUDED.start_ms,
           end_ms = EXCLUDED.end_ms,
           timing_source = EXCLUDED.timing_source,
           question_ids_json = EXCLUDED.question_ids_json,
           review_state = EXCLUDED.review_state,
           updated_at = EXCLUDED.updated_at
         WHERE listening_segments.review_state NOT IN ('reviewed', 'blocked')
           AND listening_segments.timing_source <> 'human_verified'`,
        [
          seg.segmentId,
          paperId,
          sectionMaterialId,
          listening.audio.assetId,
          seg.startMs,
          seg.endMs,
          JSON.stringify(questionIds),
          now,
        ],
      );
      await tx.execute(`DELETE FROM listening_cues WHERE segment_id = $1`, [seg.segmentId]);
      for (let idx = 0; idx < seg.cues.length; idx++) {
        const c = seg.cues[idx];
        await tx.execute(
          `INSERT INTO listening_cues
            (cue_id, segment_id, sentence_id, kind, speaker, start_ms, end_ms, text, order_index)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            c.id,
            seg.segmentId,
            c.kind === 'silence' ? null : c.id,
            c.kind,
            c.speaker ?? null,
            c.rangeMs[0],
            c.rangeMs[1],
            c.text ?? '',
            idx,
          ],
        );
        result.modes.cuesWritten++;
      }
      result.modes.segmentsUpserted++;
    }

    // Listening material draft markers (protected materials remain untouched).
    for (const m of listening.materials) {
      const segIds = listening.segments
        .filter((s) => segmentMaterialId(paperId, s.segmentId) === m.materialId)
        .map((s) => s.segmentId);
      await upsertDraftMaterial(
        tx,
        m.materialId,
        JSON.stringify({ listeningStatus: listening.status, segmentIds: segIds, note: listening.note }),
        null,
        now,
      );
    }

    for (const it of listening.items) {
      if (it.segmentId && protectedSegments.has(it.segmentId)) {
        result.modes.protectedItems++;
        continue;
      }
      const r = await updateDraftItem(tx, it, now, {
        segmentId: it.segmentId,
        audioMapping: 'verify_listed',
      });
      if (r === 'updated') result.modes.draftItemsUpdated++;
      else if (r === 'protected') result.modes.protectedItems++;
    }
  } else {
    // Third-set shared listening: never guess options, segments, cues, or keys.
    for (const it of listening.items) {
      if (it.transcriptionState !== 'pending' || it.payload !== null) {
        throw new Error(`${paperId}: shared listening item ${it.itemId} must stay pending without payload`);
      }
      const existing = await tx.queryOne(
        `SELECT transcription_state, key_state, evidence_state, audio_mapping FROM items WHERE item_id = $1`,
        [it.itemId],
      );
      if (!existing) throw new Error(`Base item missing: ${it.itemId}`);
      const isProtected =
        ['reviewed', 'blocked'].includes(String(existing.transcription_state)) ||
        ['reviewed', 'blocked'].includes(String(existing.key_state)) ||
        ['reviewed', 'blocked'].includes(String(existing.evidence_state));
      if (isProtected) {
        result.modes.protectedItems++;
        continue;
      }
      await tx.execute(
        `UPDATE items
         SET audio_mapping = 'verify_shared_or_missing',
             segment_id = NULL,
             option_order_map_json = NULL,
             item_publishable = 0,
             updated_at = $1
         WHERE item_id = $2
           AND transcription_state = 'pending'
           AND key_state = 'pending'
           AND evidence_state = 'pending'
           AND (audio_mapping IS DISTINCT FROM 'verify_shared_or_missing' OR segment_id IS NOT NULL OR option_order_map_json IS NOT NULL)`,
        [now, it.itemId],
      );
      result.modes.sharedListeningPendingItems++;
    }
  }

  return result;
}

export async function importCorpusIntoDb(
  db: DbClient,
  options: { paperIds?: readonly string[]; root?: string; manifestPath?: string } = {},
): Promise<{ papers: ImportResult[] }> {
  const root = options.root ?? path.resolve('data/sources');
  const manifest = loadManifest(options.manifestPath);
  const ids = options.paperIds?.length ? options.paperIds : [...CORPUS_PAPER_IDS];
  const papers: ImportResult[] = [];
  for (const paperId of ids) {
    if (!/^CET4-(20\d{2})-(0[1-9]|1[0-2])-([123])$/.test(paperId)) {
      throw new Error(`Unsupported corpus paper id: ${paperId}`);
    }
    const corpusPath = path.join(root, paperId, 'corpus.json');
    if (!fs.existsSync(corpusPath)) throw new Error(`Missing corpus artifact: ${corpusPath}`);
    const corpus = JSON.parse(fs.readFileSync(corpusPath, 'utf8')) as CorpusPaper;
    if (corpus.paperId !== paperId) throw new Error(`Corpus paperId mismatch for ${paperId}`);
    const result = await db.withTransaction(async (tx) => importPaper(tx, corpus, manifest));
    papers.push(result);
  }
  return { papers };
}

function databaseNameFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const name = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
    return name || null;
  } catch {
    return null;
  }
}

function isAllowedTarget(dbName: string, explicitlyAllowed: string | null): boolean {
  if (explicitlyAllowed && dbName === explicitlyAllowed) return true;
  return /(^|[-_])(dev|test)($|[-_])/i.test(dbName) || /_(dev|test)$/i.test(dbName);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('import-corpus.ts');
async function runCli() {
  const argv = process.argv.slice(2);
  let url = process.env.DATABASE_URL ?? '';
  let allowDatabase: string | null = null;
  const paperIds: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url') url = argv[++i] ?? '';
    else if (a === '--paper') {
      for (const part of (argv[++i] ?? '').split(',')) if (part.trim()) paperIds.push(part.trim());
    } else if (a === '--allow-database') allowDatabase = argv[++i] ?? null;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: tsx server/scripts/corpus/import-corpus.ts --url <postgres://...> [--paper CET4-2025-06-1,...] [--allow-database <name>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (!url) throw new Error('DATABASE_URL or --url is required');
  const dbName = databaseNameFromUrl(url);
  if (!dbName) throw new Error('Unable to parse database name from URL');
  if (!isAllowedTarget(dbName, allowDatabase)) {
    throw new Error(
      `Refusing to import into database "${dbName}": corpus import is restricted to dev/test databases (for example *_dev or *_test). Pass --allow-database ${dbName} only for an explicitly authorized isolated database.`,
    );
  }
  const db = await openDatabase(url);
  try {
    const report = await importCorpusIntoDb(db, { paperIds });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await db.close();
  }
}
if (isMain) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
