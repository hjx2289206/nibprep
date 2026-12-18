import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  RawManifestSchema,
  computePaperOrder,
  resolveActualExamDate,
  type RawManifest,
} from '../../shared/schemas/index.js';
import { openDatabase, type DbClient } from '../db/database.js';

export interface ManifestImportReport {
  manifestHash: string;
  enhancementVersion: string;
  papersImported: number;
  materialsImported: number;
  itemsImported: number;
  priorityAudioVerifyCount: number;
  rejectedNon2025Papers: string[];
  countsByType: Record<string, number>;
}

/**
 * Versioned manifest import pipeline (M1-M5):
 * - Keeps the raw JSON file untouched.
 * - Enforces strict 2025 exam_year scope (D01).
 * - Adds versioned enhancements: actual_exam_date (M1), segment_id slot (M2),
 *   paper_order & option_order_map slots (M3), full_audio slot (M4), tiered publishability (M5).
 * - Runs inside the caller's transaction when db is a transaction client (savepoint).
 */
export async function importManifestIntoDb(
  db: DbClient,
  manifestRawText: string,
  sourcePath = 'data/manifest/InkPrep-2025-transcription-manifest.json',
): Promise<ManifestImportReport> {
  const parsedJson = JSON.parse(manifestRawText);
  const manifest: RawManifest = RawManifestSchema.parse(parsedJson);
  const manifestHash = crypto.createHash('sha256').update(manifestRawText).digest('hex');
  const enhancementVersion = 'm1-m5.v1';
  const now = new Date().toISOString();

  const rejectedNon2025Papers: string[] = [];
  for (const paper of manifest.papers) {
    if (paper.exam_year !== 2025) {
      rejectedNon2025Papers.push(paper.paper_id);
    }
  }
  if (rejectedNon2025Papers.length > 0) {
    throw new Error(
      `[D01 Scope Violation] Official bank strictly allows exam_year=2025 only. Rejected: ${rejectedNon2025Papers.join(', ')}`,
    );
  }

  let materialsImported = 0;
  let itemsImported = 0;
  let priorityAudioVerifyCount = 0;
  const countsByType: Record<string, number> = {};

  await db.withTransaction(async (tx) => {
    const importId = `manifest-${manifestHash.slice(0, 12)}`;
    await tx.execute(
      `INSERT INTO source_imports
        (import_id, paper_id, exam_year, actual_exam_date, source_type, source_url_or_path, source_hash, schema_version, status, report_json, created_at)
       VALUES ($1, NULL, 2025, '2025-01-01', 'manifest_queue', $2, $3, $4, 'imported', $5, $6)
       ON CONFLICT DO NOTHING`,
      [
        importId,
        sourcePath,
        manifestHash,
        manifest.schema_version,
        JSON.stringify({ paper_count: manifest.paper_count, position_count: manifest.position_count }),
        now,
      ],
    );

    for (const paper of manifest.papers) {
      const actualExamDate = resolveActualExamDate(paper);
      const paperVersion = `${paper.paper_id}@${enhancementVersion}-${manifestHash.slice(0, 8)}`;

      await tx.execute(
        `INSERT INTO papers
          (paper_id, exam_year, actual_exam_date, exam, month, variant, source_index, source_confirmed, full_audio_json, current_paper_version, section_publishable_json, exam_publishable, is_fixture, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, $9, '{}', 0, 0, $10, $11)
         ON CONFLICT(paper_id) DO UPDATE SET
          actual_exam_date = excluded.actual_exam_date,
          source_index = excluded.source_index,
          updated_at = excluded.updated_at`,
        [
          paper.paper_id,
          paper.exam_year,
          actualExamDate,
          paper.exam,
          paper.month,
          paper.variant,
          paper.source_index,
          paper.source_confirmed ? 1 : 0,
          paperVersion,
          now,
          now,
        ],
      );

      await tx.execute(
        `INSERT INTO paper_versions
          (paper_version, paper_id, manifest_hash, content_hash, enhancement_version, availability_json, publish_scope, published_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'draft', NULL, $7)
         ON CONFLICT (paper_version) DO NOTHING`,
        [
          paperVersion,
          paper.paper_id,
          manifestHash,
          manifestHash,
          enhancementVersion,
          JSON.stringify({
            totalPositions: paper.items.length,
            transcribed: 0,
            reviewed: 0,
            practicable: 0,
            examReady: false,
          }),
          now,
        ],
      );

      for (const m of paper.materials) {
        await tx.execute(
          `INSERT INTO materials
            (material_id, paper_id, type, template, source_hash, source_locator, canonical_material_id, transcript_ref, transcript_version, content_json, review_state, needs_recheck, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, NULL, $9, 0, $10)
           ON CONFLICT(material_id) DO NOTHING`,
          [
            m.material_id,
            paper.paper_id,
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
        materialsImported++;

        const jobId = `job-${m.material_id}-register`;
        const idemKey = `${manifestHash.slice(0, 12)}:${m.material_id}:register:v1`;
        await tx.execute(
          `INSERT INTO transcription_jobs
            (job_id, idempotency_key, paper_id, material_id, item_id, stage, processor_version, status, error_message, cost_cents, created_at, updated_at)
           VALUES ($1, $2, $3, $4, NULL, 'register', 'v1', 'pending', NULL, 0, $5, $6)
           ON CONFLICT DO NOTHING`,
          [jobId, idemKey, paper.paper_id, m.material_id, now, now],
        );
      }

      for (const it of paper.items) {
        const paperOrder = computePaperOrder(paper.exam, it.item_id, it.printed_no);
        await tx.execute(
          `INSERT INTO items
            (item_id, paper_id, paper_order, printed_no, section_material_id, segment_id, canonical_item_id, option_order_map_json, type, transcription_state, key_state, evidence_state, ai_review_state, audio_mapping, item_publishable, payload_json, updated_at)
           VALUES ($1, $2, $3, $4, $5, NULL, NULL, NULL, $6, $7, $8, $9, $10, $11, 0, NULL, $12)
           ON CONFLICT(item_id) DO NOTHING`,
          [
            it.item_id,
            paper.paper_id,
            paperOrder,
            it.printed_no,
            it.material_id,
            it.type,
            it.transcription,
            it.key_or_rubric,
            it.evidence,
            it.ai_review,
            it.audio_mapping ?? null,
            now,
          ],
        );
        itemsImported++;
        countsByType[it.type] = (countsByType[it.type] ?? 0) + 1;
        if (it.audio_mapping === 'verify_shared_or_missing') {
          priorityAudioVerifyCount++;
        }
      }
    }
  });

  return {
    manifestHash,
    enhancementVersion,
    papersImported: manifest.papers.length,
    materialsImported,
    itemsImported,
    priorityAudioVerifyCount,
    rejectedNon2025Papers,
    countsByType,
  };
}

// CLI entry point
const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('import-manifest.ts');
if (isMain) {
  void (async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is required (PostgreSQL connection string)');
    const manifestPath = path.resolve(
      process.cwd(),
      'data/manifest/InkPrep-2025-transcription-manifest.json',
    );
    const rawText = fs.readFileSync(manifestPath, 'utf8');
    const db = await openDatabase(url);
    try {
      const report = await importManifestIntoDb(
        db,
        rawText,
        'data/manifest/InkPrep-2025-transcription-manifest.json',
      );
      console.log('Versioned Manifest Import Report:');
      console.log(JSON.stringify(report, null, 2));
    } finally {
      await db.close();
    }
  })().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
