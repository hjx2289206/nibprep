import fs from 'node:fs';
import path from 'node:path';
import { openDatabase, type DbClient } from '../../db/database.js';
import { validatePaperForPublish } from '../../services/workbenchService.js';
import { verifyPaper } from './verify-corpus.js';

export interface PromoteResult {
  paperId: string;
  verified: boolean;
  errors: string[];
  materialsPromoted: number;
  nonListeningItemsPromoted: number;
  listeningItemsPromoted: number;
  independentTrack: boolean;
  examPublishable: boolean;
  personalExamReady: boolean;
  personalExamDisabledReason: string | null;
}

function databaseNameFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return decodeURIComponent(parsed.pathname.replace(/^\//, '')) || null;
  } catch {
    return null;
  }
}

function isAllowedTarget(dbName: string, explicitlyAllowed: string | null): boolean {
  if (explicitlyAllowed && dbName === explicitlyAllowed) return true;
  return /(^|[-_])(dev|test)($|[-_])/i.test(dbName) || /_(dev|test)$/i.test(dbName);
}

/**
 * Explicitly promotes a corpus paper ONLY after verifyPaper() passes with 0 errors.
 * - Non-listening materials & items (Writing, Word Bank, Paragraph Match, Careful Reading, Translation)
 *   are promoted from draft -> reviewed (item_publishable = 1 via validatePaperForPublish).
 * - Independent listening items (Sets 1 & 2) are promoted to reviewed + audio_mapping='verified'
 *   so auto_aligned_practice and personalExamReady open honestly, while listening_segments remain
 *   draft / auto_aligned and papers.exam_publishable remains 0.
 * - Shared listening items (Set 3) remain untouched (pending / verify_shared_or_missing).
 */
export async function promoteVerifiedPaper(
  db: DbClient,
  paperId: string,
  root = path.resolve('data/sources'),
): Promise<PromoteResult> {
  const check = verifyPaper(paperId, root);
  if (check.errors.length > 0) {
    return {
      paperId,
      verified: false,
      errors: check.errors,
      materialsPromoted: 0,
      nonListeningItemsPromoted: 0,
      listeningItemsPromoted: 0,
      independentTrack: false,
      examPublishable: false,
      personalExamReady: false,
      personalExamDisabledReason: `verifyPaper failed (${check.errors.length} error(s))`,
    };
  }

  const corpusPath = path.join(root, paperId, 'corpus.json');
  const corpus = JSON.parse(fs.readFileSync(corpusPath, 'utf8')) as {
    listening?: { status?: string };
  };
  const independentTrack = corpus.listening?.status === 'independent_track';
  const now = new Date().toISOString();

  return await db.withTransaction(async (tx) => {
    const matRes = await tx.execute(
      independentTrack
        ? `UPDATE materials
              SET review_state = 'reviewed', updated_at = $1
            WHERE paper_id = $2
              AND content_json IS NOT NULL
              AND review_state = 'draft'`
        : `UPDATE materials
              SET review_state = 'reviewed', updated_at = $1
            WHERE paper_id = $2
              AND content_json IS NOT NULL
              AND type NOT LIKE 'listen_%'
              AND review_state = 'draft'`,
      [now, paperId],
    );

    const nonListenRes = await tx.execute(
      `UPDATE items
          SET transcription_state = 'reviewed',
              key_state = 'reviewed',
              evidence_state = 'reviewed',
              updated_at = $1
        WHERE paper_id = $2
          AND type NOT LIKE 'listen_%'
          AND payload_json IS NOT NULL
          AND transcription_state IN ('draft', 'reviewed')
          AND key_state IN ('draft', 'reviewed')
          AND evidence_state IN ('draft', 'reviewed')
          AND (transcription_state <> 'reviewed' OR key_state <> 'reviewed' OR evidence_state <> 'reviewed')`,
      [now, paperId],
    );

    let listeningItemsPromoted = 0;
    if (independentTrack) {
      const listenRes = await tx.execute(
        `UPDATE items
            SET transcription_state = 'reviewed',
                key_state = 'reviewed',
                evidence_state = 'reviewed',
                audio_mapping = 'verified',
                updated_at = $1
          WHERE paper_id = $2
            AND type LIKE 'listen_%'
            AND segment_id IS NOT NULL
            AND payload_json IS NOT NULL
            AND transcription_state IN ('draft', 'reviewed')
            AND key_state IN ('draft', 'reviewed')
            AND evidence_state IN ('draft', 'reviewed')
            AND (audio_mapping IS NULL OR audio_mapping NOT IN ('blocked', 'conflict_blocked', 'missing_confirmed', 'verify_shared_or_missing'))
            AND (transcription_state <> 'reviewed' OR key_state <> 'reviewed' OR evidence_state <> 'reviewed' OR audio_mapping IS DISTINCT FROM 'verified')`,
        [now, paperId],
      );
      listeningItemsPromoted = listenRes.rowCount;
    }

    const audit = await validatePaperForPublish(tx, paperId);
    return {
      paperId,
      verified: true,
      errors: [],
      materialsPromoted: matRes.rowCount,
      nonListeningItemsPromoted: nonListenRes.rowCount,
      listeningItemsPromoted,
      independentTrack,
      examPublishable: audit?.examPublishable ?? false,
      personalExamReady: audit?.personalExamReady ?? false,
      personalExamDisabledReason: audit?.personalExamDisabledReason ?? null,
    };
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('promote-verified.ts');
if (isMain) {
  void (async () => {
    const argv = process.argv.slice(2);
    let url = process.env.DATABASE_URL ?? '';
    let allowDatabase: string | null = null;
    const paperIds: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a === '--url') url = argv[++i] ?? '';
      else if (a === '--allow-database') allowDatabase = argv[++i] ?? null;
      else if (a === '--paper') {
        for (const part of (argv[++i] ?? '').split(',')) if (part.trim()) paperIds.push(part.trim());
      } else if (a && !a.startsWith('-')) {
        paperIds.push(a);
      }
    }
    if (!url) throw new Error('DATABASE_URL or --url is required');
    if (!paperIds.length) throw new Error('--paper <id1,id2,...> is required');
    const dbName = databaseNameFromUrl(url);
    if (!dbName || !isAllowedTarget(dbName, allowDatabase)) {
      throw new Error(`Refusing to promote into database "${dbName}": pass --allow-database ${dbName}`);
    }
    const db = await openDatabase(url);
    try {
      const results: PromoteResult[] = [];
      for (const paperId of paperIds) {
        results.push(await promoteVerifiedPaper(db, paperId));
      }
      console.log(JSON.stringify({ ok: results.every((r) => r.verified), results }, null, 2));
      if (!results.every((r) => r.verified)) process.exitCode = 1;
    } finally {
      await db.close();
    }
  })().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
