import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { findFullTrack, trackHash } from '../services/officialAudio.js';
import { probeTrackDurationMs } from '../services/workbenchService.js';
import { verifyPaper } from './corpus/verify-corpus.js';
import type { PaperId } from './corpus/types.js';

export const EXAM_SOURCE_PAPER_IDS = [
  'CET4-2025-06-1',
  'CET4-2025-06-2',
  'CET4-2025-06-3',
  'CET4-2025-12-1',
  'CET4-2025-12-2',
  'CET4-2025-12-3',
] as const;

export type ExamSourcePaperId = (typeof EXAM_SOURCE_PAPER_IDS)[number];

export interface ExamSourceVerification {
  paperId: ExamSourcePaperId;
  sourceVerified: boolean;
  independentTrack: boolean;
  positions: number;
  objectiveKeys: number;
  audioDurationMs: number | null;
  checks: string[];
  errors: string[];
}

const MAX_DURATION_DRIFT_MS = 250;

function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function resolveSourceFile(root: string, paperId: ExamSourcePaperId, localPath: string): string | null {
  const candidates = [
    path.join(root, paperId, path.basename(localPath)),
    path.isAbsolute(localPath) ? localPath : path.resolve(localPath),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function assertDeclaredSource(
  entry: Record<string, unknown>,
  root: string,
  paperId: ExamSourcePaperId,
  errors: string[],
) {
  if (typeof entry.localPath !== 'string' || !entry.localPath.trim()) return;
  const file = resolveSourceFile(root, paperId, entry.localPath);
  if (!file) {
    errors.push(`source file missing: ${entry.localPath}`);
    return;
  }
  const stat = fs.statSync(file);
  if (typeof entry.bytes === 'number' && stat.size !== entry.bytes) {
    errors.push(`source bytes mismatch: ${entry.localPath}`);
  }
  if (typeof entry.sha256 === 'string' && sha256File(file) !== entry.sha256) {
    errors.push(`source sha256 mismatch: ${entry.localPath}`);
  }
}

function verifyVerifiedTranscriptPaper(
  paperId: 'CET4-2025-12-1',
  root: string,
): ExamSourceVerification {
  const checks: string[] = [];
  const errors: string[] = [];
  const sourceDir = path.join(root, paperId);
  let positions = 0;
  let objectiveKeys = 0;
  let audioDurationMs: number | null = null;
  let independentTrack = false;

  try {
    for (const required of ['original-paper.pdf', 'original-answers.pdf', 'verified-transcript.json']) {
      if (!fs.existsSync(path.join(sourceDir, required))) errors.push(`missing ${required}`);
    }
    const track = findFullTrack(sourceDir);
    if (!track) errors.push('full-track audio missing');
    const transcriptPath = path.join(sourceDir, 'verified-transcript.json');
    if (!fs.existsSync(transcriptPath)) {
      return {
        paperId,
        sourceVerified: false,
        independentTrack: false,
        positions: 0,
        objectiveKeys: 0,
        audioDurationMs: null,
        checks,
        errors,
      };
    }
    const transcript = JSON.parse(fs.readFileSync(transcriptPath, 'utf8')) as Record<string, unknown>;
    if (transcript.paperId !== paperId || transcript.exam !== 'CET4' || transcript.examYear !== 2025) {
      errors.push('verified-transcript metadata does not match CET4 2025');
    }

    const declaredSources = Array.isArray(transcript.sources)
      ? (transcript.sources as Array<Record<string, unknown>>)
      : [];
    for (const entry of declaredSources) assertDeclaredSource(entry, root, paperId, errors);
    checks.push('declared source hashes/bytes checked');

    const audioSource = declaredSources.find(
      (entry) => entry.sourceId === 'SRC-AUDIO-FULLTRACK' || entry.type === 'listening_full_track_m4a',
    );
    if (track) {
      const actualHash = trackHash(track);
      if (typeof audioSource?.sha256 === 'string' && audioSource.sha256 !== actualHash) {
        errors.push('full-track sha256 does not match verified transcript');
      }
      if (typeof audioSource?.bytes === 'number' && audioSource.bytes !== track.size) {
        errors.push('full-track bytes do not match verified transcript');
      }
      audioDurationMs = probeTrackDurationMs(
        { file: track.file, version: track.version },
        { preferExternal: true },
      );
      if (audioDurationMs === null) {
        errors.push('unable to probe real full-track duration');
      } else {
        const declaredDurations = [
          transcript.audioAlignment &&
          typeof transcript.audioAlignment === 'object'
            ? Number((transcript.audioAlignment as Record<string, unknown>).probedDurationMs)
            : NaN,
          typeof audioSource?.probedDurationMs === 'number' ? audioSource.probedDurationMs : NaN,
        ].filter((value) => Number.isFinite(value) && value > 0);
        for (const declared of declaredDurations) {
          if (Math.abs(declared - audioDurationMs) > MAX_DURATION_DRIFT_MS) {
            errors.push(`full-track duration mismatch: ${audioDurationMs} vs ${declared}`);
          }
        }
        checks.push('full-track hash and duration verified against source');
      }
    }

    const writing = transcript.writing as Record<string, unknown> | undefined;
    if (!writing || typeof writing.directions !== 'string' || !writing.directions.trim()) {
      errors.push('writing prompt missing');
    } else {
      positions++;
    }
    const translation = transcript.translation as Record<string, unknown> | undefined;
    if (!translation || typeof translation.chinese !== 'string' || !translation.chinese.trim()) {
      errors.push('translation prompt missing');
    } else {
      positions++;
    }

    const segments = Array.isArray(transcript.listeningSegments)
      ? (transcript.listeningSegments as Array<Record<string, unknown>>)
      : [];
    if (segments.length !== 8) errors.push(`expected 8 listening segments, got ${segments.length}`);
    const listeningNumbers: number[] = [];
    for (const segment of segments) {
      const questions = Array.isArray(segment.questions)
        ? (segment.questions as Array<Record<string, unknown>>)
        : [];
      for (const q of questions) {
        positions++;
        const no = Number(q.printedNo);
        listeningNumbers.push(no);
        const options = Array.isArray(q.options)
          ? (q.options as Array<Record<string, unknown>>)
          : [];
        const keys = options.map((option) => String(option.key ?? ''));
        const answerKey = String(q.answerKey ?? '');
        if (options.length !== 4 || keys.slice().sort().join('') !== 'ABCD' ||
            !options.every((option) => typeof option.text === 'string' && option.text.trim()) ||
            !keys.includes(answerKey)) {
          errors.push(`listening Q${no}: invalid options/answerKey`);
        } else {
          objectiveKeys++;
        }
        if (!q.spokenQuestion || !String(q.spokenQuestion).trim()) {
          errors.push(`listening Q${no}: spokenQuestion missing`);
        }
      }
    }
    listeningNumbers.sort((a, b) => a - b);
    if (listeningNumbers.length !== 25 || listeningNumbers.some((no, index) => no !== index + 1)) {
      errors.push('listening question numbers must be 1..25');
    }
    checks.push('listening: 25 questions with options, keys and spoken prompts');

    const reading = (transcript.reading ?? {}) as Record<string, unknown>;
    const wordBank = (reading.wordBank ?? {}) as Record<string, unknown>;
    const wbItems = Array.isArray(wordBank.items) ? (wordBank.items as Array<Record<string, unknown>>) : [];
    if (wbItems.length !== 10) errors.push(`word bank expected 10 items, got ${wbItems.length}`);
    for (const item of wbItems) {
      positions++;
      const key = String(item.key ?? item.answerKey ?? '');
      const word = String(item.word ?? item.targetWord ?? '');
      if (!/^[A-O]$/.test(key) || !word.trim()) errors.push(`word bank Q${item.printedNo}: invalid key/word`);
      else objectiveKeys++;
    }

    const paragraphMatch = (reading.paragraphMatch ?? {}) as Record<string, unknown>;
    const pmItems = Array.isArray(paragraphMatch.items)
      ? (paragraphMatch.items as Array<Record<string, unknown>>)
      : [];
    if (pmItems.length !== 10) errors.push(`paragraph match expected 10 items, got ${pmItems.length}`);
    for (const item of pmItems) {
      positions++;
      if (!/^[A-P]$/.test(String(item.answerKey ?? '')) || !String(item.stem ?? '').trim()) {
        errors.push(`paragraph match Q${item.printedNo}: invalid stem/key`);
      } else {
        objectiveKeys++;
      }
    }

    const careful = Array.isArray(reading.carefulReading)
      ? (reading.carefulReading as Array<Record<string, unknown>>)
      : [];
    const carefulItems = careful.flatMap((passage) =>
      Array.isArray(passage.items) ? (passage.items as Array<Record<string, unknown>>) : [],
    );
    if (careful.length !== 2 || carefulItems.length !== 10) {
      errors.push(`careful reading expected 2 passages / 10 items, got ${careful.length}/${carefulItems.length}`);
    }
    for (const item of carefulItems) {
      positions++;
      const options = Array.isArray(item.options) ? (item.options as Array<Record<string, unknown>>) : [];
      const keys = options.map((option) => String(option.key ?? ''));
      const answerKey = String(item.answerKey ?? '');
      if (options.length !== 4 || keys.slice().sort().join('') !== 'ABCD' ||
          !keys.includes(answerKey) || !String(item.stem ?? '').trim()) {
        errors.push(`careful reading Q${item.printedNo}: invalid stem/options/key`);
      } else {
        objectiveKeys++;
      }
    }
    checks.push('reading: word bank 10, paragraph match 10, careful reading 10');

    if (positions !== 57) errors.push(`expected 57 positions, got ${positions}`);
    if (objectiveKeys !== 55) errors.push(`expected 55 reliable objective keys, got ${objectiveKeys}`);
    independentTrack = true;
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  return {
    paperId,
    sourceVerified: errors.length === 0,
    independentTrack,
    positions,
    objectiveKeys,
    audioDurationMs,
    checks,
    errors,
  };
}

function verifyCorpusPaper(paperId: Exclude<ExamSourcePaperId, 'CET4-2025-12-1'>, root: string): ExamSourceVerification {
  const result = verifyPaper(paperId as PaperId, root);
  const corpusPath = path.join(root, paperId, 'corpus.json');
  let independentTrack = false;
  let positions = 0;
  let objectiveKeys = 0;
  let audioDurationMs: number | null = null;
  if (fs.existsSync(corpusPath)) {
    const corpus = JSON.parse(fs.readFileSync(corpusPath, 'utf8')) as {
      writing?: { item?: unknown };
      translation?: { item?: unknown };
      listening?: { status?: string; audio?: { durationMs?: number } | null; items?: unknown[] };
      reading?: {
        wordBank?: { items?: unknown[] };
        paragraphMatch?: { items?: unknown[] };
        carefulReading?: Array<{ items?: unknown[] }>;
      };
      answerKeys?: Record<string, string>;
    };
    independentTrack = corpus.listening?.status === 'independent_track';
    audioDurationMs = independentTrack ? Number(corpus.listening?.audio?.durationMs ?? 0) || null : null;
    positions =
      (corpus.writing?.item ? 1 : 0) +
      (corpus.translation?.item ? 1 : 0) +
      (corpus.listening?.items?.length ?? 0) +
      (corpus.reading?.wordBank?.items?.length ?? 0) +
      (corpus.reading?.paragraphMatch?.items?.length ?? 0) +
      (corpus.reading?.carefulReading ?? []).reduce((total, passage) => total + (passage.items?.length ?? 0), 0);
    objectiveKeys = Object.keys(corpus.answerKeys ?? {}).length;
  }
  return {
    paperId,
    sourceVerified: result.errors.length === 0,
    independentTrack,
    positions,
    objectiveKeys,
    audioDurationMs,
    checks: result.checks,
    errors: result.errors,
  };
}

export function verifyExamSource(paperId: ExamSourcePaperId, root = path.resolve('data/sources')): ExamSourceVerification {
  return paperId === 'CET4-2025-12-1'
    ? verifyVerifiedTranscriptPaper(paperId, root)
    : verifyCorpusPaper(paperId, root);
}

export function verifyAllExamSources(root = path.resolve('data/sources')) {
  const papers = EXAM_SOURCE_PAPER_IDS.map((paperId) => verifyExamSource(paperId, root));
  const candidates = papers.filter(
    (paper) =>
      paper.sourceVerified &&
      paper.independentTrack &&
      paper.positions === 57 &&
      paper.objectiveKeys === 55,
  );
  return {
    ok: papers.every((paper) => paper.sourceVerified),
    scope: '2025 CET4 six disk sources',
    root,
    papers,
    examSourceCandidates: candidates.map((paper) => paper.paperId),
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('verify-exam-sources.ts');
if (isMain) {
  const report = verifyAllExamSources();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
