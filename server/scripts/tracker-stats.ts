import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, type DbClient } from '../db/database.js';
import { inspectPaper } from '../services/workbenchService.js';

export interface AcceptanceCase {
  id: string;
  group: string;
  day: number;
  summary: string;
  core_logic: string;
  browser_e2e: string;
  real_device: string;
  real_llm: string;
  overall_status: string;
  evidenceRef: string;
}

export interface AcceptanceTracker {
  schema_version: string;
  source_plan: string;
  total_cases: number;
  updated_at: string;
  build_label: string;
  policy: string;
  dimension_values: string[];
  overall_status_legend: Record<string, string>;
  cases: AcceptanceCase[];
}

export interface TrackerStats {
  totalCases: number;
  overallStatusCounts: Record<string, number>;
  dimensionCounts: {
    core_logic: Record<string, number>;
    browser_e2e: Record<string, number>;
    real_device: Record<string, number>;
    real_llm: Record<string, number>;
  };
  groupCounts: Record<string, number>;
}

export function computeAcceptanceTrackerStats(trackerPath?: string): TrackerStats {
  const resolvedPath = trackerPath || path.resolve(process.cwd(), 'tests/acceptance-tracker.json');
  const rawData = fs.readFileSync(resolvedPath, 'utf-8');
  const tracker: AcceptanceTracker = JSON.parse(rawData);

  if (tracker.cases.length !== 51) {
    console.warn(`Warning: Expected 51 cases, found ${tracker.cases.length}`);
  }

  const overallStatusCounts: Record<string, number> = {};
  const dimensionCounts = {
    core_logic: {} as Record<string, number>,
    browser_e2e: {} as Record<string, number>,
    real_device: {} as Record<string, number>,
    real_llm: {} as Record<string, number>,
  };
  const groupCounts: Record<string, number> = {};

  for (const c of tracker.cases) {
    // overall_status
    overallStatusCounts[c.overall_status] = (overallStatusCounts[c.overall_status] || 0) + 1;

    // dimensions
    dimensionCounts.core_logic[c.core_logic] = (dimensionCounts.core_logic[c.core_logic] || 0) + 1;
    dimensionCounts.browser_e2e[c.browser_e2e] = (dimensionCounts.browser_e2e[c.browser_e2e] || 0) + 1;
    dimensionCounts.real_device[c.real_device] = (dimensionCounts.real_device[c.real_device] || 0) + 1;
    dimensionCounts.real_llm[c.real_llm] = (dimensionCounts.real_llm[c.real_llm] || 0) + 1;

    // group
    groupCounts[c.group] = (groupCounts[c.group] || 0) + 1;
  }

  return {
    totalCases: tracker.cases.length,
    overallStatusCounts,
    dimensionCounts,
    groupCounts,
  };
}

export interface ThreeMetricProgressReport {
  policy: string;
  technicalAcceptance51: TrackerStats;
  itemTranscription784: {
    totalPositions: number;
    reviewStateCounts: Record<string, number>;
    publishableItems: number;
    unpublishableItems: number;
    audioMappingCounts: Record<string, number>;
    listeningSegments: {
      totalSegments: number;
      timingSourceCounts: Record<string, number>;
      reviewStateCounts: Record<string, number>;
      totalCues: number;
    };
  };
  fullPaperPublish14: {
    totalPapers: number;
    examPublishablePapers: number;
    cetPapersRequiringAudio: number;
    cetPapersFullAudioReady: number;
    cetPapersListeningAuditReady: number;
    netemPapersNoListeningRequired: number;
    papers: Array<{
      paperId: string;
      exam: string;
      totalItems: number;
      publishableItems: number;
      listeningRequired: boolean;
      fullAudioReady: boolean;
      listeningAuditReady: boolean;
      examPublishable: boolean;
      segmentTimingSources: Record<string, number>;
    }>;
  };
}

export async function computeThreeMetricProgressReport(options?: {
  trackerPath?: string;
  db?: DbClient;
  databaseUrl?: string;
}): Promise<ThreeMetricProgressReport> {
  const technicalAcceptance51 = computeAcceptanceTrackerStats(options?.trackerPath);
  const ownsDb = !options?.db;
  let client: DbClient;
  if (options?.db) {
    client = options.db;
  } else {
    const url = options?.databaseUrl ?? process.env.DATABASE_URL;
    if (!url) {
      throw new Error('DATABASE_URL or options.db is required for computeThreeMetricProgressReport');
    }
    client = await openDatabase(url);
  }

  try {
    const itemRows = await client.query<Record<string, unknown>>(
      `SELECT i.transcription_state, i.audio_mapping
       FROM items i
       JOIN papers p ON p.paper_id = i.paper_id
       WHERE p.is_fixture = 0 AND p.exam_year = 2025`,
    );

    const reviewStateCounts: Record<string, number> = {};
    const audioMappingCounts: Record<string, number> = {};

    for (const r of itemRows) {
      const ts = String(r.transcription_state ?? 'pending');
      reviewStateCounts[ts] = (reviewStateCounts[ts] || 0) + 1;
      if (r.audio_mapping) {
        const am = String(r.audio_mapping);
        audioMappingCounts[am] = (audioMappingCounts[am] || 0) + 1;
      }
    }

    const segRows = await client.query<Record<string, unknown>>(
      `SELECT ls.paper_id, ls.timing_source, ls.review_state
       FROM listening_segments ls
       JOIN papers p ON p.paper_id = ls.paper_id
       WHERE p.is_fixture = 0 AND p.exam_year = 2025`,
    );

    const segTimingCounts: Record<string, number> = {};
    const segReviewCounts: Record<string, number> = {};
    const paperSegTimings = new Map<string, Record<string, number>>();
    for (const s of segRows) {
      const ts = String(s.timing_source ?? 'placeholder');
      const rs = String(s.review_state ?? 'pending');
      const pid = String(s.paper_id);
      segTimingCounts[ts] = (segTimingCounts[ts] || 0) + 1;
      segReviewCounts[rs] = (segReviewCounts[rs] || 0) + 1;
      const bucket = paperSegTimings.get(pid) ?? {};
      bucket[ts] = (bucket[ts] || 0) + 1;
      paperSegTimings.set(pid, bucket);
    }

    const cueCountRow = await client.queryOne<{ c: number }>(
      `SELECT COUNT(*) AS c
       FROM listening_cues lc
       JOIN listening_segments ls ON ls.segment_id = lc.segment_id
       JOIN papers p ON p.paper_id = ls.paper_id
       WHERE p.is_fixture = 0 AND p.exam_year = 2025`,
    );
    const totalCues = Number(cueCountRow?.c ?? 0);

    const paperRows = await client.query<{ paper_id: string; exam: string }>(
      `SELECT paper_id, exam FROM papers WHERE is_fixture = 0 AND exam_year = 2025 ORDER BY paper_id ASC`,
    );

    const papers: ThreeMetricProgressReport['fullPaperPublish14']['papers'] = [];
    for (const p of paperRows) {
      const v = await inspectPaper(client, p.paper_id);
      papers.push({
        paperId: p.paper_id,
        exam: p.exam,
        totalItems: v?.totalItems ?? 0,
        publishableItems: v?.publishableItems ?? 0,
        listeningRequired: v?.listeningAudit.required ?? false,
        fullAudioReady: v?.fullAudioReady ?? false,
        listeningAuditReady: v?.listeningAudit.ready ?? false,
        examPublishable: v?.examPublishable ?? false,
        segmentTimingSources: paperSegTimings.get(p.paper_id) ?? {},
      });
    }
    const publishableItems = papers.reduce((sum, p) => sum + p.publishableItems, 0);
    const cetPapers = papers.filter((p) => p.listeningRequired);
    const netemPapers = papers.filter((p) => !p.listeningRequired);

    return {
      policy: 'Strictly separate: (1) 51 technical acceptance cases, (2) 784 official item transcription positions, (3) 14 official full-exam papers. Never mix metrics.',
      technicalAcceptance51,
      itemTranscription784: {
        totalPositions: itemRows.length,
        reviewStateCounts,
        publishableItems,
        unpublishableItems: itemRows.length - publishableItems,
        audioMappingCounts,
        listeningSegments: {
          totalSegments: segRows.length,
          timingSourceCounts: segTimingCounts,
          reviewStateCounts: segReviewCounts,
          totalCues,
        },
      },
      fullPaperPublish14: {
        totalPapers: papers.length,
        examPublishablePapers: papers.filter((p) => p.examPublishable).length,
        cetPapersRequiringAudio: cetPapers.length,
        cetPapersFullAudioReady: cetPapers.filter((p) => p.fullAudioReady).length,
        cetPapersListeningAuditReady: cetPapers.filter((p) => p.listeningAuditReady).length,
        netemPapersNoListeningRequired: netemPapers.length,
        papers,
      },
    };
  } finally {
    if (ownsDb) await client.close();
  }
}

// Executed directly via tsx server/scripts/tracker-stats.ts
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  void (async () => {
    const report = await computeThreeMetricProgressReport();
    const stats = report.technicalAcceptance51;
    console.log('=== [1/3] 51 项技术验收统计 (JSON) ===');
    console.log(JSON.stringify(stats, null, 2));

    console.log('\n=== [1/3] 51 项技术验收汇总表 ===');
    console.log(`Total Cases: ${stats.totalCases} (Asserts === 51: ${stats.totalCases === 51})`);

    console.log('\n--- Overall Status ---');
    for (const [status, count] of Object.entries(stats.overallStatusCounts)) {
      console.log(`| ${status.padEnd(35)} | ${String(count).padStart(3)} |`);
    }

    console.log('\n--- Dimensions ---');
    for (const [dim, counts] of Object.entries(stats.dimensionCounts)) {
      console.log(`  * ${dim}:`);
      for (const [val, count] of Object.entries(counts)) {
        console.log(`    - ${val}: ${count}`);
      }
    }

    console.log('\n=== [2/3] 784 题位转录进度统计（严格独立，不计入 51 项技术验收） ===');
    console.log(JSON.stringify(report.itemTranscription784, null, 2));

    console.log('\n=== [3/3] 14 套整卷发布进度统计（严格独立，不与单题或技术验收混用） ===');
    console.log(
      JSON.stringify(
        {
          totalPapers: report.fullPaperPublish14.totalPapers,
          examPublishablePapers: report.fullPaperPublish14.examPublishablePapers,
          cetPapersRequiringAudio: report.fullPaperPublish14.cetPapersRequiringAudio,
          cetPapersFullAudioReady: report.fullPaperPublish14.cetPapersFullAudioReady,
          cetPapersListeningAuditReady: report.fullPaperPublish14.cetPapersListeningAuditReady,
          netemPapersNoListeningRequired: report.fullPaperPublish14.netemPapersNoListeningRequired,
          cet4Set1: report.fullPaperPublish14.papers.find((p) => p.paperId === 'CET4-2025-12-1') ?? null,
        },
        null,
        2,
      ),
    );
  })().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
