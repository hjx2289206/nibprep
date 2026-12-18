import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase, type DbClient } from '../db/database.js';
import { importManifestIntoDb } from './import-manifest.js';
import { findFullTrack, trackHash } from '../services/officialAudio.js';
import {
  GuidanceContentMismatchError,
  GuidanceVersionConflictError,
  seedSystemGuidanceForPaper,
  type GuidanceSeedResult,
} from '../services/readingGuidance.js';
import {
  patchPaperFullAudio,
  probeTrackDurationMs,
  registerSourceImport,
  splitMaterialIntoSegments,
  validatePaperForPublish,
} from '../services/workbenchService.js';

/**
 * Probes real media duration in milliseconds (P1-2: NEVER hardcodes 25 minutes!).
 * Uses the pure local M4A/WAV parser first, then afinfo/ffprobe as a fallback.
 * Returns null if the file is missing or cannot be decoded accurately.
 */
export function probeAudioDurationMs(filePath: string): number | null {
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  return probeTrackDurationMs(
    {
      file: filePath,
      version: `${stat.ino}:${stat.size}:${stat.ctimeMs}:${stat.mtimeMs}`,
    },
    { preferExternal: true },
  );
}

/**
 * Priority 2025 Paper Transcription Closure Pipeline: CET4-2025-12-1 (§1.2, §4.1, P0-2 & P1-2).
 *
 * - Protects any existing human-reviewed segments or verified millisecond boundaries (`seedPlaceholderOnly: true`).
 * - Explicitly tags initial 8-segment estimates as `timingSource: 'placeholder'`.
 * - Probes REAL audio duration when local audio exists; never fabricates 25 minutes or marks draft tracks ready.
 * - Wraps first-paper writes in one PostgreSQL transaction. Nested calls into
 *   importManifestIntoDb/splitMaterialIntoSegments use SAVEPOINTs.
 */
export async function prepareCet4202512Set1(
  db: DbClient,
  sourceDir = path.resolve(process.cwd(), 'data/sources/CET4-2025-12-1'),
) {
  return await db.withTransaction(async (tx) => {
    const paperId = 'CET4-2025-12-1';

    const paper = await tx.queryOne<{ paper_id: string; full_audio_json: string | null }>(
      `SELECT paper_id, full_audio_json FROM papers WHERE paper_id = $1`,
      [paperId],
    );
    if (!paper) {
      const manifestPath = path.resolve(
        process.cwd(),
        'data/manifest/InkPrep-2025-transcription-manifest.json',
      );
      await importManifestIntoDb(tx, fs.readFileSync(manifestPath, 'utf8'));
    }

    const discoverySources = [
      {
        sourceType: 'original_paper' as const,
        sourceUrlOrPath: 'https://www.wehuster.com/cet4/cet4_2025_12_1',
        notes: 'WeHUSTER 2025-12 四级第 1 套索引入口（待本地源文件核验）',
      },
      {
        sourceType: 'listening_audio' as const,
        sourceUrlOrPath: 'https://www.yingyuzhenti.com/cet-4/papers/88/listening',
        notes: '公开 8 段听力结构与参考时长索引（实际边界须以本地整轨听校为准）',
      },
      {
        sourceType: 'original_paper' as const,
        sourceUrlOrPath: 'https://cet4-6.xdf.cn/202512/15047574.html',
        notes: '2025-12 四级听力原文与问题对照参考索引',
      },
    ];

    const existingSourceRows = await tx.query<{ source_url_or_path: string }>(
      `SELECT source_url_or_path FROM source_imports WHERE paper_id = $1`,
      [paperId],
    );
    const existingSources = new Set(existingSourceRows.map((r) => r.source_url_or_path));

    let sourcesRegistered = 0;
    for (const s of discoverySources) {
      if (existingSources.has(s.sourceUrlOrPath)) continue;
      const res = await registerSourceImport(tx, {
        paperId,
        examYear: 2025,
        actualExamDate: '2025-12-13',
        sourceType: s.sourceType,
        sourceUrlOrPath: s.sourceUrlOrPath,
        sourceHash: crypto.createHash('sha256').update(s.sourceUrlOrPath).digest('hex').slice(0, 16),
        notes: s.notes,
      });
      if (res.statusCode === 201) sourcesRegistered++;
    }

    // P0-2 & P1-2: Seed 8 placeholder segments ONLY via INSERT ... ON CONFLICT DO NOTHING (never overwrite human-verified timings!)
    const splitL01 = await splitMaterialIntoSegments(
      tx,
      `${paperId}-L01`,
      [
        { segmentId: `${paperId}-SEG-N1`, audioAssetId: `${paperId}-full-track`, trackOffsetMs: 0, startMs: 0, endMs: 87_000, timingSource: 'placeholder', itemIds: [`${paperId}-01`, `${paperId}-02`], reviewState: 'pending' },
        { segmentId: `${paperId}-SEG-N2`, audioAssetId: `${paperId}-full-track`, trackOffsetMs: 87_000, startMs: 87_000, endMs: 180_000, timingSource: 'placeholder', itemIds: [`${paperId}-03`, `${paperId}-04`], reviewState: 'pending' },
        { segmentId: `${paperId}-SEG-N3`, audioAssetId: `${paperId}-full-track`, trackOffsetMs: 180_000, startMs: 180_000, endMs: 304_000, timingSource: 'placeholder', itemIds: [`${paperId}-05`, `${paperId}-06`, `${paperId}-07`], reviewState: 'pending' },
      ],
      { seedPlaceholderOnly: true },
    );

    const splitL08 = await splitMaterialIntoSegments(
      tx,
      `${paperId}-L08`,
      [
        { segmentId: `${paperId}-SEG-C1`, audioAssetId: `${paperId}-full-track`, trackOffsetMs: 304_000, startMs: 304_000, endMs: 482_000, timingSource: 'placeholder', itemIds: [`${paperId}-08`, `${paperId}-09`, `${paperId}-10`, `${paperId}-11`], reviewState: 'pending' },
        { segmentId: `${paperId}-SEG-C2`, audioAssetId: `${paperId}-full-track`, trackOffsetMs: 482_000, startMs: 482_000, endMs: 656_000, timingSource: 'placeholder', itemIds: [`${paperId}-12`, `${paperId}-13`, `${paperId}-14`, `${paperId}-15`], reviewState: 'pending' },
      ],
      { seedPlaceholderOnly: true },
    );

    const splitL16 = await splitMaterialIntoSegments(
      tx,
      `${paperId}-L16`,
      [
        { segmentId: `${paperId}-SEG-P1`, audioAssetId: `${paperId}-full-track`, trackOffsetMs: 656_000, startMs: 656_000, endMs: 801_000, timingSource: 'placeholder', itemIds: [`${paperId}-16`, `${paperId}-17`, `${paperId}-18`], reviewState: 'pending' },
        { segmentId: `${paperId}-SEG-P2`, audioAssetId: `${paperId}-full-track`, trackOffsetMs: 801_000, startMs: 801_000, endMs: 955_000, timingSource: 'placeholder', itemIds: [`${paperId}-19`, `${paperId}-20`, `${paperId}-21`], reviewState: 'pending' },
        { segmentId: `${paperId}-SEG-P3`, audioAssetId: `${paperId}-full-track`, trackOffsetMs: 955_000, startMs: 955_000, endMs: 1_129_000, timingSource: 'placeholder', itemIds: [`${paperId}-22`, `${paperId}-23`, `${paperId}-24`, `${paperId}-25`], reviewState: 'pending' },
      ],
      { seedPlaceholderOnly: true },
    );

    // Day 5: Load verified-transcript.json (100% verbatim from local original-paper.pdf + real XDF transcript)
    // Strictly protects ANY existing blocked, reviewed, or human_verified materials, segments, and items!
    const verifiedPath = path.join(sourceDir, 'verified-transcript.json');
    let alignment: { autoAlignedStopWritingAtMs: number; probedDurationMs: number } | undefined;
    let structuredItemsUpdated = 0;
    let structuredItemsProtected = 0;
    let structuredSegmentsUpdated = 0;
    const nowIso = new Date().toISOString();

    const isItemProtected = async (itemId: string): Promise<boolean> => {
      const row = await tx.queryOne<{
        transcription_state: string;
        key_state: string;
        evidence_state: string;
      }>(
        `SELECT transcription_state, key_state, evidence_state FROM items WHERE item_id = $1`,
        [itemId],
      );
      if (!row) return false;
      return (
        row.transcription_state === 'reviewed' ||
        row.transcription_state === 'blocked' ||
        row.key_state === 'reviewed' ||
        row.key_state === 'blocked' ||
        row.evidence_state === 'reviewed' ||
        row.evidence_state === 'blocked'
      );
    };

    const isMaterialProtected = async (materialId: string): Promise<boolean> => {
      const row = await tx.queryOne<{ review_state: string }>(
        `SELECT review_state FROM materials WHERE material_id = $1`,
        [materialId],
      );
      return Boolean(row && (row.review_state === 'reviewed' || row.review_state === 'blocked'));
    };

    if (fs.existsSync(verifiedPath)) {
      const pkg = JSON.parse(fs.readFileSync(verifiedPath, 'utf8')) as {
        audioAlignment?: typeof alignment;
        writing?: {
          itemId: string;
          materialId: string;
          title: string;
          directions: string;
          requiredPoints: string[];
          wordCountMin: number;
          wordCountMax: number;
          sourceLocator: string;
        };
        listeningSegments?: Array<{
          segmentId: string;
          title: string;
          startMs?: number;
          endMs?: number;
          timingSource?: 'placeholder' | 'auto_aligned' | 'human_verified';
          cues: unknown[];
          questions: Array<{
            itemId: string;
            printedNo: number;
            spokenQuestion: string;
            answerKey: string;
            options: Array<{ key: string; text: string; analysisZh: string }>;
            evidenceCueIds: string[];
            evidenceExcerpt: string | null;
            sourceConflict?: unknown;
            missingFields: string[];
          }>;
        }>;
        reading?: {
          wordBank?: {
            materialId: string;
            title: string;
            sourceLocator: string;
            paragraphs: string[];
            wordBank: string[];
            items: Array<{ printedNo: number; key: string; word: string; evidence: string }>;
          };
          paragraphMatch?: {
            materialId: string;
            title: string;
            sourceLocator: string;
            paragraphs: unknown[];
            items: Array<Record<string, unknown>>;
          };
          carefulReading?: Array<{
            materialId: string;
            title: string;
            sourceLocator: string;
            paragraphs: unknown[];
            items: Array<Record<string, unknown>>;
          }>;
        };
        translation?: {
          itemId: string;
          materialId: string;
          title: string;
          sourceLocator: string;
          chinese: string;
          requiredInfoUnits: string[];
        };
      };

      alignment = pkg.audioAlignment;

      // 1. Official Writing (Position 1: 0W)
      if (pkg.writing) {
        if (!(await isMaterialProtected(pkg.writing.materialId))) {
          await tx.execute(
            `UPDATE materials SET content_json = $1, review_state = 'reviewed', updated_at = $2 WHERE material_id = $3`,
            [JSON.stringify(pkg.writing), nowIso, pkg.writing.materialId],
          );
        }
        if (await isItemProtected(pkg.writing.itemId)) {
          structuredItemsProtected++;
        } else {
          await tx.execute(
            `UPDATE items SET payload_json = $1, transcription_state = 'reviewed', key_state = 'reviewed', evidence_state = 'reviewed', updated_at = $2 WHERE item_id = $3`,
            [JSON.stringify(pkg.writing), nowIso, pkg.writing.itemId],
          );
          structuredItemsUpdated++;
        }
      }

      // 2. 8 Verbatim Listening Segments + 25 Items (applies real auto_aligned ms timelines while NEVER marking human_verified!)
      for (const seg of pkg.listeningSegments ?? []) {
        const existingSeg = await tx.queryOne<{
          review_state: string;
          timing_source: string;
          start_ms: number;
          end_ms: number;
        }>(
          `SELECT review_state, timing_source, start_ms, end_ms FROM listening_segments WHERE segment_id = $1`,
          [seg.segmentId],
        );
        if (
          existingSeg &&
          !(await tx.queryOne(
            `SELECT 1 FROM material_revisions WHERE (after_json::jsonb ->> 'id') = $1 AND reason LIKE '听校 %'`,
            [seg.segmentId],
          )) &&
          existingSeg.review_state !== 'reviewed' &&
          existingSeg.review_state !== 'blocked' &&
          existingSeg.timing_source !== 'human_verified'
        ) {
          const segStart = typeof seg.startMs === 'number' ? seg.startMs : Number(existingSeg.start_ms);
          const segEnd = typeof seg.endMs === 'number' ? seg.endMs : Number(existingSeg.end_ms);
          const segTiming = seg.timingSource === 'auto_aligned' ? 'auto_aligned' : 'placeholder';
          await tx.execute(
            `UPDATE listening_segments
             SET start_ms = $1, end_ms = $2, track_offset_ms = $3, timing_source = $4, review_state = 'draft', updated_at = $5
             WHERE segment_id = $6`,
            [segStart, segEnd, segStart, segTiming, nowIso, seg.segmentId],
          );
          await tx.execute(`DELETE FROM listening_cues WHERE segment_id = $1`, [seg.segmentId]);
          for (let idx = 0; idx < seg.cues.length; idx++) {
            const c = seg.cues[idx] as { id: string; kind?: string; text?: string; rangeMs?: [number, number] | null };
            const sMs = Array.isArray(c.rangeMs) ? c.rangeMs[0] : segStart + idx * 1000;
            const eMs = Array.isArray(c.rangeMs) ? c.rangeMs[1] : sMs + 1000;
            const kind =
              c.kind === 'question'
                ? 'question'
                : c.kind === 'silence'
                  ? 'silence'
                  : c.kind === 'direction'
                    ? 'direction'
                    : 'utterance';
            await tx.execute(
              `INSERT INTO listening_cues (cue_id, segment_id, sentence_id, kind, speaker, start_ms, end_ms, text, order_index)
               VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8)`,
              [c.id, seg.segmentId, kind === 'silence' ? null : c.id, kind, sMs, eMs, String(c.text ?? ''), idx],
            );
          }
          structuredSegmentsUpdated++;
        }

        for (const q of seg.questions) {
          if (await isItemProtected(q.itemId)) {
            structuredItemsProtected++;
            continue;
          }
          // Verbatim options, PDF keys, and transcript evidence are verified, while audio_mapping stays unverified until human ms check!
          await tx.execute(
            `UPDATE items
             SET payload_json = $1,
                 transcription_state = 'reviewed',
                 key_state = 'reviewed',
                 evidence_state = $2,
                 updated_at = $3
             WHERE item_id = $4`,
            [JSON.stringify(q), q.evidenceCueIds.length > 0 ? 'reviewed' : 'pending', nowIso, q.itemId],
          );
          structuredItemsUpdated++;
        }
      }

      // 3. Banked Cloze (Positions 27–36: Q26–Q35, 100% verbatim PDF Page 3)
      if (pkg.reading?.wordBank) {
        const wb = pkg.reading.wordBank;
        if (!(await isMaterialProtected(wb.materialId))) {
          await tx.execute(
            `UPDATE materials SET content_json = $1, review_state = 'reviewed', updated_at = $2 WHERE material_id = $3`,
            [
              JSON.stringify({ title: wb.title, sourceLocator: wb.sourceLocator, paragraphs: wb.paragraphs, wordBank: wb.wordBank }),
              nowIso,
              wb.materialId,
            ],
          );
        }
        for (const it of wb.items) {
          const itemId = `${paperId}-${String(it.printedNo).padStart(2, '0')}`;
          if (await isItemProtected(itemId)) {
            structuredItemsProtected++;
            continue;
          }
          await tx.execute(
            `UPDATE items SET payload_json = $1, transcription_state = 'reviewed', key_state = 'reviewed', evidence_state = 'reviewed', updated_at = $2 WHERE item_id = $3`,
            [
              JSON.stringify({ printedNo: it.printedNo, answerKey: it.key, targetWord: it.word, evidenceExcerpt: it.evidence, sourceLocator: wb.sourceLocator }),
              nowIso,
              itemId,
            ],
          );
          structuredItemsUpdated++;
        }
      }

      // 4. Paragraph Matching (Positions 37–46: Q36–Q45, 100% verbatim PDF Pages 3–5)
      if (pkg.reading?.paragraphMatch) {
        const pm = pkg.reading.paragraphMatch;
        if (!(await isMaterialProtected(pm.materialId))) {
          await tx.execute(
            `UPDATE materials SET content_json = $1, review_state = 'reviewed', updated_at = $2 WHERE material_id = $3`,
            [
              JSON.stringify({ title: pm.title, sourceLocator: pm.sourceLocator, paragraphs: pm.paragraphs }),
              nowIso,
              pm.materialId,
            ],
          );
        }
        for (const it of pm.items) {
          const itemId = String(it.itemId);
          if (await isItemProtected(itemId)) {
            structuredItemsProtected++;
            continue;
          }
          await tx.execute(
            `UPDATE items SET payload_json = $1, transcription_state = 'reviewed', key_state = 'reviewed', evidence_state = 'reviewed', updated_at = $2 WHERE item_id = $3`,
            [JSON.stringify(it), nowIso, itemId],
          );
          structuredItemsUpdated++;
        }
      }

      // 5. Careful Reading Passages One & Two (Positions 47–56: Q46–Q55, 100% verbatim PDF Pages 5–7)
      for (const cr of pkg.reading?.carefulReading ?? []) {
        if (!(await isMaterialProtected(cr.materialId))) {
          await tx.execute(
            `UPDATE materials SET content_json = $1, review_state = 'reviewed', updated_at = $2 WHERE material_id = $3`,
            [
              JSON.stringify({ title: cr.title, sourceLocator: cr.sourceLocator, paragraphs: cr.paragraphs }),
              nowIso,
              cr.materialId,
            ],
          );
        }
        for (const it of cr.items) {
          const itemId = String(it.itemId);
          if (await isItemProtected(itemId)) {
            structuredItemsProtected++;
            continue;
          }
          await tx.execute(
            `UPDATE items SET payload_json = $1, transcription_state = 'reviewed', key_state = 'reviewed', evidence_state = 'reviewed', updated_at = $2 WHERE item_id = $3`,
            [JSON.stringify(it), nowIso, itemId],
          );
          structuredItemsUpdated++;
        }
      }

      // 6. Official Translation (Position 57: 0T, 100% verbatim PDF Page 7)
      if (pkg.translation) {
        if (!(await isMaterialProtected(pkg.translation.materialId))) {
          await tx.execute(
            `UPDATE materials SET content_json = $1, review_state = 'reviewed', updated_at = $2 WHERE material_id = $3`,
            [JSON.stringify(pkg.translation), nowIso, pkg.translation.materialId],
          );
        }
        if (await isItemProtected(pkg.translation.itemId)) {
          structuredItemsProtected++;
        } else {
          await tx.execute(
            `UPDATE items SET payload_json = $1, transcription_state = 'reviewed', key_state = 'reviewed', evidence_state = 'reviewed', updated_at = $2 WHERE item_id = $3`,
            [JSON.stringify(pkg.translation), nowIso, pkg.translation.itemId],
          );
          structuredItemsUpdated++;
        }
      }
    }

    // Probe real audio duration without overwriting already-reviewed full_audio_json
    const currentPaper = await tx.queryOne<{ full_audio_json: string | null }>(
      `SELECT full_audio_json FROM papers WHERE paper_id = $1`,
      [paperId],
    );
    if (!currentPaper) throw new Error(`PAPER_NOT_FOUND: ${paperId}`);
    const existingAudio = currentPaper.full_audio_json ? JSON.parse(currentPaper.full_audio_json) : null;
    const track = findFullTrack(sourceDir);
    const detectedAudioFile = track?.file ?? null;
    let probedDurationMs: number | null = null;
    const missingLocalAssets: string[] = [];
    if (!track) {
      missingLocalAssets.push('data/sources/CET4-2025-12-1/full-track.m4a (真实整轨录音)');
    } else if (existingAudio?.sourceHash && existingAudio.sourceHash !== trackHash(track)) {
      missingLocalAssets.push('整轨文件与入库哈希不符，保留原听校记录，请核对音源。');
    } else if (existingAudio?.reviewState !== 'reviewed' && existingAudio?.reviewState !== 'blocked') {
      probedDurationMs = probeAudioDurationMs(track.file);
      const suggested = alignment?.autoAlignedStopWritingAtMs;
      const candidateMs = existingAudio?.candidateMs ??
        (alignment?.probedDurationMs === probedDurationMs && typeof suggested === 'number' &&
         Number.isSafeInteger(suggested) && suggested > 0 && suggested <= probedDurationMs ? suggested : undefined);
      if (!existingAudio || existingAudio.durationMs !== probedDurationMs || existingAudio.candidateMs !== candidateMs) {
        await patchPaperFullAudio(tx, paperId, {
          assetId: `${paperId}-full-track`,
          sourceHash: trackHash(track),
          durationMs: probedDurationMs,
          candidateMs,
          stopWritingAtMs: null,
          stopWritingVerified: false,
          reviewState: 'draft',
        });
      }
    }
    if (!fs.existsSync(path.join(sourceDir, 'original-paper.pdf'))) {
      missingLocalAssets.push('data/sources/CET4-2025-12-1/original-paper.pdf (原卷扫描或PDF)');
    }
    if (!fs.existsSync(path.join(sourceDir, 'verified-transcript.json'))) {
      missingLocalAssets.push('data/sources/CET4-2025-12-1/verified-transcript.json (经人工核对的全题转录 JSON)');
    }

    let guidanceSeed:
      | GuidanceSeedResult
      | {
          status: 'skipped_content_mismatch' | 'skipped_existing_conflict';
          paperId: string;
          paperVersion: null;
          firstPaperVersion: null;
          insertedItemIds: string[];
          unchangedItemIds: string[];
          error: string;
        };
    try {
      guidanceSeed = await seedSystemGuidanceForPaper(tx, paperId);
    } catch (error) {
      if (
        error instanceof GuidanceContentMismatchError ||
        error instanceof GuidanceVersionConflictError
      ) {
        guidanceSeed = {
          status:
            error instanceof GuidanceContentMismatchError
              ? 'skipped_content_mismatch'
              : 'skipped_existing_conflict',
          paperId,
          paperVersion: null,
          firstPaperVersion: null,
          insertedItemIds: [],
          unchangedItemIds: [],
          error: error.message,
        };
      } else {
        throw error;
      }
    }

    const validation = await validatePaperForPublish(tx, paperId);

    return {
      paperId,
      sourcesRegistered,
      segmentsSplit:
        Number(splitL01.body.segmentsCreated ?? 0) +
        Number(splitL08.body.segmentsCreated ?? 0) +
        Number(splitL16.body.segmentsCreated ?? 0),
      segmentsProtected:
        Number(splitL01.body.segmentsProtected ?? 0) +
        Number(splitL08.body.segmentsProtected ?? 0) +
        Number(splitL16.body.segmentsProtected ?? 0),
      listeningItemsBound:
        Number(splitL01.body.itemsBound ?? 0) +
        Number(splitL08.body.itemsBound ?? 0) +
        Number(splitL16.body.itemsBound ?? 0),
      detectedAudioFile,
      probedDurationMs,
      structuredItemsUpdated,
      structuredItemsProtected,
      structuredSegmentsUpdated,
      missingLocalAssets,
      guidanceSeed,
      validation,
    };
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('prepare-cet4-2025-12-1.ts');
if (isMain) {
  void (async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is required (PostgreSQL connection string)');
    const db = await openDatabase(url);
    try {
      const report = await prepareCet4202512Set1(db);
      console.log('CET4-2025-12-1 Transcription Pipeline Report:');
      console.log(JSON.stringify(report, null, 2));
    } finally {
      await db.close();
    }
  })().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
