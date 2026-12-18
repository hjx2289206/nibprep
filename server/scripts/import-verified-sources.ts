import fs from 'node:fs';
import path from 'node:path';
import { openDatabase, type DbClient } from '../db/database.js';
import { importManifestIntoDb } from './import-manifest.js';
import { importCorpusIntoDb } from './corpus/import-corpus.js';
import { prepareCet4202512Set1 } from './prepare-cet4-2025-12-1.js';
import { inspectPaper } from '../services/workbenchService.js';
import {
  EXAM_SOURCE_PAPER_IDS,
  verifyExamSource,
  type ExamSourcePaperId,
  type ExamSourceVerification,
} from './verify-exam-sources.js';

interface ImportOutcome {
  paperId: ExamSourcePaperId;
  sourceVerified: boolean;
  sourceErrors: string[];
  independentTrack: boolean;
  sourcePositions: number;
  sourceObjectiveKeys: number;
  sourceAudioDurationMs: number | null;
  imported: boolean;
  importMode:
    | 'verified_transcript'
    | 'corpus'
    | 'already_ready'
    | 'already_seeded'
    | 'skipped_unverified'
    | 'skipped_existing_data';
  examPublishable: boolean | null;
  personalExamReady: boolean | null;
  personalExamDisabledReason: string | null;
  audioAvailable: boolean | null;
  keyedItems: number | null;
  probedDurationMs: number | null;
  durationVerified: boolean | null;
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

interface CliOptions {
  url: string;
  allowDatabase: string | null;
  paperIds: ExamSourcePaperId[];
  root: string;
  manifestPath: string;
}

function parseCli(argv: string[]): CliOptions {
  let url = process.env.DATABASE_URL ?? '';
  let allowDatabase: string | null = null;
  let root = path.resolve('data/sources');
  let manifestPath = path.resolve('data/manifest/InkPrep-2025-transcription-manifest.json');
  const paperIds: ExamSourcePaperId[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url') url = argv[++i] ?? '';
    else if (arg === '--paper') {
      for (const part of (argv[++i] ?? '').split(',')) {
        const id = part.trim();
        if (!id) continue;
        if (!(EXAM_SOURCE_PAPER_IDS as readonly string[]).includes(id)) {
          throw new Error(`Unsupported paper id: ${id}`);
        }
        paperIds.push(id as ExamSourcePaperId);
      }
    } else if (arg === '--allow-database') allowDatabase = argv[++i] ?? null;
    else if (arg === '--root') root = path.resolve(argv[++i] ?? '');
    else if (arg === '--manifest') manifestPath = path.resolve(argv[++i] ?? '');
    else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: tsx server/scripts/import-verified-sources.ts --url <postgres://...>',
          '  [--paper CET4-2025-06-1,...] [--allow-database <name>] [--root data/sources]',
          '  [--manifest data/manifest/InkPrep-2025-transcription-manifest.json]',
          '',
          'Verifies the six on-disk 2025 CET4 sources first, imports only verified sources idempotently,',
          'and reports formal publication readiness separately from personal-exam readiness.',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return {
    url,
    allowDatabase,
    paperIds: paperIds.length ? Array.from(new Set(paperIds)) : [...EXAM_SOURCE_PAPER_IDS],
    root,
    manifestPath,
  };
}

function outcomeBase(
  verification: ExamSourceVerification,
): Pick<
  ImportOutcome,
  | 'paperId'
  | 'sourceVerified'
  | 'sourceErrors'
  | 'independentTrack'
  | 'sourcePositions'
  | 'sourceObjectiveKeys'
  | 'sourceAudioDurationMs'
> {
  return {
    paperId: verification.paperId,
    sourceVerified: verification.sourceVerified,
    sourceErrors: verification.errors,
    independentTrack: verification.independentTrack,
    sourcePositions: verification.positions,
    sourceObjectiveKeys: verification.objectiveKeys,
    sourceAudioDurationMs: verification.audioDurationMs,
  };
}

export async function importVerifiedExamSources(options: {
  db: DbClient;
  paperIds?: ExamSourcePaperId[];
  root?: string;
  manifestPath?: string;
}) {
  const root = options.root ?? path.resolve('data/sources');
  const manifestPath = options.manifestPath ??
    path.resolve('data/manifest/InkPrep-2025-transcription-manifest.json');
  const requested = options.paperIds?.length ? options.paperIds : [...EXAM_SOURCE_PAPER_IDS];
  if (!fs.existsSync(manifestPath)) throw new Error(`Manifest missing: ${manifestPath}`);
  const existingPapers = await options.db.query<{ paper_id: string }>(
    `SELECT paper_id FROM papers WHERE paper_id = ANY($1::text[])`,
    [requested],
  );
  let manifestReport: { manifestHash: string; papersImported: number } | null = null;
  if (existingPapers.length < requested.length) {
    const manifestRaw = fs.readFileSync(manifestPath, 'utf8');
    manifestReport = await importManifestIntoDb(options.db, manifestRaw, manifestPath);
  }

  const outcomes: ImportOutcome[] = [];
  for (const paperId of requested) {
    const verification = verifyExamSource(paperId, root);
    const base = outcomeBase(verification);
    if (!verification.sourceVerified) {
      const audit = await inspectPaper(options.db, paperId);
      outcomes.push({
        ...base,
        imported: false,
        importMode: 'skipped_unverified',
        examPublishable: audit?.examPublishable ?? null,
        personalExamReady: audit?.personalExamReady ?? null,
        personalExamDisabledReason: audit?.personalExamDisabledReason ?? null,
        audioAvailable: audit?.audioAvailable ?? null,
        keyedItems: audit?.personalExamAudit.keyedItems ?? null,
        probedDurationMs: audit?.personalExamAudit.probedDurationMs ?? null,
        durationVerified: audit?.personalExamAudit.durationVerified ?? null,
      });
      continue;
    }

    const alreadyReady = await inspectPaper(options.db, paperId);
    if (alreadyReady?.personalExamReady) {
      outcomes.push({
        ...base,
        imported: false,
        importMode: 'already_ready',
        examPublishable: alreadyReady.examPublishable,
        personalExamReady: true,
        personalExamDisabledReason: null,
        audioAvailable: alreadyReady.audioAvailable,
        keyedItems: alreadyReady.personalExamAudit.keyedItems,
        probedDurationMs: alreadyReady.personalExamAudit.probedDurationMs,
        durationVerified: alreadyReady.personalExamAudit.durationVerified,
      });
      continue;
    }
    if (!verification.independentTrack) {
      const seededCount = await options.db.queryOne<{ c: number | string }>(
        `SELECT COUNT(*) AS c FROM items WHERE paper_id = $1 AND payload_json IS NOT NULL`,
        [paperId],
      );
      if (Number(seededCount?.c ?? 0) >= 32) {
        outcomes.push({
          ...base,
          imported: false,
          importMode: 'already_seeded',
          examPublishable: alreadyReady?.examPublishable ?? null,
          personalExamReady: alreadyReady?.personalExamReady ?? null,
          personalExamDisabledReason: alreadyReady?.personalExamDisabledReason ?? null,
          audioAvailable: alreadyReady?.audioAvailable ?? null,
          keyedItems: alreadyReady?.personalExamAudit.keyedItems ?? null,
          probedDurationMs: alreadyReady?.personalExamAudit.probedDurationMs ?? null,
          durationVerified: alreadyReady?.personalExamAudit.durationVerified ?? null,
        });
        continue;
      }
    }

    const protectedExisting = await options.db.queryOne<{ protected: boolean }>(
      `SELECT (
         EXISTS (SELECT 1 FROM attempts WHERE paper_id = $1)
         OR EXISTS (
           SELECT 1 FROM ink_strokes s
             JOIN attempts a ON a.attempt_id = s.attempt_id
            WHERE a.paper_id = $1
         )
         OR EXISTS (
           SELECT 1 FROM attempt_item_states st
             JOIN attempts a ON a.attempt_id = st.attempt_id
            WHERE a.paper_id = $1
         )
         OR EXISTS (SELECT 1 FROM listening_segments WHERE paper_id = $1)
         OR EXISTS (
           SELECT 1 FROM items
            WHERE paper_id = $1
              AND (
                transcription_state IN ('reviewed', 'blocked')
                OR key_state IN ('reviewed', 'blocked')
                OR evidence_state IN ('reviewed', 'blocked')
                OR ai_review_state IN ('reviewed', 'blocked')
                OR payload_json IS NOT NULL
                OR segment_id IS NOT NULL
              )
         )
         OR EXISTS (
           SELECT 1 FROM materials
            WHERE paper_id = $1
              AND (review_state IN ('reviewed', 'blocked') OR content_json IS NOT NULL)
         )
         OR EXISTS (
           SELECT 1 FROM papers
            WHERE paper_id = $1 AND full_audio_json IS NOT NULL AND full_audio_json <> 'null'
         )
       ) AS protected`,
      [paperId],
    );
    if (protectedExisting?.protected === true) {
      outcomes.push({
        ...base,
        imported: false,
        importMode: 'skipped_existing_data',
        examPublishable: alreadyReady?.examPublishable ?? null,
        personalExamReady: alreadyReady?.personalExamReady ?? null,
        personalExamDisabledReason: alreadyReady?.personalExamDisabledReason ?? null,
        audioAvailable: alreadyReady?.audioAvailable ?? null,
        keyedItems: alreadyReady?.personalExamAudit.keyedItems ?? null,
        probedDurationMs: alreadyReady?.personalExamAudit.probedDurationMs ?? null,
        durationVerified: alreadyReady?.personalExamAudit.durationVerified ?? null,
      });
      continue;
    }

    let importMode: ImportOutcome['importMode'];
    if (paperId === 'CET4-2025-12-1') {
      await prepareCet4202512Set1(options.db, path.join(root, paperId));
      importMode = 'verified_transcript';
    } else {
      await importCorpusIntoDb(options.db, {
        paperIds: [paperId],
        root,
        manifestPath,
      });
      importMode = 'corpus';
    }
    const audit = await inspectPaper(options.db, paperId);
    outcomes.push({
      ...base,
      imported: true,
      importMode,
      examPublishable: audit?.examPublishable ?? null,
      personalExamReady: audit?.personalExamReady ?? null,
      personalExamDisabledReason: audit?.personalExamDisabledReason ?? null,
      audioAvailable: audit?.audioAvailable ?? null,
      keyedItems: audit?.personalExamAudit.keyedItems ?? null,
      probedDurationMs: audit?.personalExamAudit.probedDurationMs ?? null,
      durationVerified: audit?.personalExamAudit.durationVerified ?? null,
    });
  }

  return {
    manifestHash: manifestReport?.manifestHash ?? null,
    manifestImported: Boolean(manifestReport),
    manifestPapers: manifestReport?.papersImported ?? 0,
    importedPapers: outcomes.filter((outcome) => outcome.imported).map((outcome) => outcome.paperId),
    alreadyReadyPapers: outcomes
      .filter((outcome) => outcome.importMode === 'already_ready')
      .map((outcome) => outcome.paperId),
    alreadySeededPapers: outcomes
      .filter((outcome) => outcome.importMode === 'already_seeded')
      .map((outcome) => outcome.paperId),
    skippedExistingDataPapers: outcomes
      .filter((outcome) => outcome.importMode === 'skipped_existing_data')
      .map((outcome) => outcome.paperId),
    personalExamReadyPapers: outcomes
      .filter((outcome) => outcome.personalExamReady === true)
      .map((outcome) => outcome.paperId),
    formalPublishReadyPapers: outcomes
      .filter((outcome) => outcome.examPublishable === true)
      .map((outcome) => outcome.paperId),
    papers: outcomes,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('import-verified-sources.ts');
if (isMain) {
  void (async () => {
    const options = parseCli(process.argv.slice(2));
    if (!options.url) throw new Error('DATABASE_URL or --url is required');
    if (!fs.existsSync(options.manifestPath)) throw new Error(`Manifest missing: ${options.manifestPath}`);
    const dbName = databaseNameFromUrl(options.url);
    if (!dbName) throw new Error('Unable to parse database name from URL');
    if (!isAllowedTarget(dbName, options.allowDatabase)) {
      throw new Error(
        `Refusing to import into database "${dbName}": use an isolated *_dev/*_test database or explicitly pass --allow-database ${dbName} for an authorized isolated acceptance database.`,
      );
    }
    const db = await openDatabase(options.url);
    try {
      const report = await importVerifiedExamSources({
        db,
        paperIds: options.paperIds,
        root: options.root,
        manifestPath: options.manifestPath,
      });
      console.log(JSON.stringify(report, null, 2));
    } finally {
      await db.close();
    }
  })().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
