import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface TranscriptLine {
  speaker: 'M' | 'W' | null;
  text: string;
  evidenceFor: number[];
}

export interface TranscriptSegment {
  segmentId: string;
  title: string;
  type: 'listen_news' | 'listen_conversation' | 'listen_passage';
  initialDirection: string;
  lines: string[];
}

export interface ListeningTranscriptFile {
  paperId: string;
  reviewState: 'draft';
  sourceNote: string;
  segments: TranscriptSegment[];
  spokenQuestions: Record<string, string>;
}

export interface AlignmentCue {
  id: string;
  kind: 'direction' | 'utterance' | 'question' | 'silence';
  speaker?: 'M' | 'W' | null;
  text: string;
  rangeMs: [number, number];
  evidenceFor?: number[];
}

const SEGMENT_META = [
  { suffix: 'N1', title: 'News Report One', type: 'listen_news', count: 2, firstNo: 1 },
  { suffix: 'N2', title: 'News Report Two', type: 'listen_news', count: 2, firstNo: 3 },
  { suffix: 'N3', title: 'News Report Three', type: 'listen_news', count: 3, firstNo: 5 },
  { suffix: 'C1', title: 'Conversation One', type: 'listen_conversation', count: 4, firstNo: 8 },
  { suffix: 'C2', title: 'Conversation Two', type: 'listen_conversation', count: 4, firstNo: 12 },
  { suffix: 'P1', title: 'Passage One', type: 'listen_passage', count: 3, firstNo: 16 },
  { suffix: 'P2', title: 'Passage Two', type: 'listen_passage', count: 3, firstNo: 19 },
  { suffix: 'P3', title: 'Passage Three', type: 'listen_passage', count: 4, firstNo: 22 },
] as const;

const FIRST_OF_SECTION = new Set([0, 3, 5]);

function decodeToWav(m4aPath: string, outWav: string) {
  execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', m4aPath, outWav], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function readWavPcm16(buf: Buffer) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Invalid WAV container');
  }
  let offset = 12;
  let sampleRate = 0;
  let dataStart = -1;
  let dataLen = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'fmt ') sampleRate = buf.readUInt32LE(offset + 12);
    if (id === 'data') {
      dataStart = offset + 8;
      dataLen = Math.min(size, buf.length - dataStart);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (!sampleRate || dataStart < 0) throw new Error('WAV fmt/data chunk missing');
  const frames = Math.floor(dataLen / 2);
  const pcm = new Int16Array(frames);
  for (let i = 0; i < frames; i++) pcm[i] = buf.readInt16LE(dataStart + i * 2);
  return { sampleRate, pcm };
}

function buildRms(pcm: Int16Array, sampleRate: number, windowMs = 25) {
  const win = Math.round((sampleRate * windowMs) / 1000);
  const rms: number[] = [];
  for (let i = 0; i + win <= pcm.length; i += win) {
    let sum = 0;
    for (let j = 0; j < win; j++) {
      const v = pcm[i + j];
      sum += v * v;
    }
    rms.push(Math.sqrt(sum / win));
  }
  return { rms, windowMs };
}

interface SilenceRun {
  startMs: number;
  endMs: number;
  durMs: number;
}

function detectSilences(rms: number[], windowMs: number, threshold: number, minDurMs: number): SilenceRun[] {
  const runs: SilenceRun[] = [];
  let start = -1;
  for (let i = 0; i <= rms.length; i++) {
    const silent = i < rms.length && rms[i] < threshold;
    if (silent && start < 0) start = i;
    else if (!silent && start >= 0) {
      const startMs = start * windowMs;
      const endMs = i * windowMs;
      if (endMs - startMs >= minDurMs) runs.push({ startMs, endMs, durMs: endMs - startMs });
      start = -1;
    }
  }
  return runs;
}

export function parseTranscriptLines(lines: string[]): TranscriptLine[] {
  return lines.map((raw) => {
    let text = raw.trim();
    let speaker: 'M' | 'W' | null = null;
    const sp = /^([MW]):\s*/.exec(text);
    if (sp) {
      speaker = sp[1] as 'M' | 'W';
      text = text.slice(sp[0].length);
    }
    const evidenceFor: number[] = [];
    const marker = /^((?:\[\d{1,2}\])+)\s*/.exec(text);
    if (marker) {
      for (const m of marker[1].matchAll(/\[(\d{1,2})\]/g)) evidenceFor.push(Number(m[1]));
      text = text.slice(marker[0].length);
    }
    if (/\[\d{1,2}\]/.test(text)) {
      throw new Error(`Evidence marker must be at line start: ${raw}`);
    }
    return { speaker, text: text.trim(), evidenceFor };
  });
}

function wordCount(text: string) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function estimateQuestionMs(text: string) {
  // Draft pacing estimate anchored to each measured answering pause; not a human-verified cue.
  const ms = Math.round(wordCount(text) * 430 + 350);
  return Math.max(1200, Math.min(9000, ms));
}

function allocateByWeight(startMs: number, endMs: number, weights: number[]): Array<[number, number]> {
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  const out: Array<[number, number]> = [];
  let acc = 0;
  let prev = startMs;
  for (let i = 0; i < weights.length; i++) {
    acc += weights[i];
    const end =
      i === weights.length - 1
        ? endMs
        : Math.min(endMs - (weights.length - 1 - i), Math.max(prev + 1, Math.round(startMs + ((endMs - startMs) * acc) / total)));
    out.push([prev, Math.max(prev + 1, end)]);
    prev = Math.max(prev + 1, end);
  }
  return out;
}

export function alignPaperAudio(paperId: string, sourceDir: string) {
  const audioPath = path.join(sourceDir, 'full-track.m4a');
  const transcriptPath = path.join(sourceDir, 'listening-transcript.json');
  if (!fs.existsSync(audioPath)) throw new Error(`Missing full-track.m4a for ${paperId}`);
  const transcript = JSON.parse(fs.readFileSync(transcriptPath, 'utf8')) as ListeningTranscriptFile;
  if (transcript.segments.length !== 8) throw new Error(`${paperId}: expected 8 transcript segments`);
  for (let q = 1; q <= 25; q++) {
    if (!transcript.spokenQuestions[String(q)]) throw new Error(`${paperId}: spoken question ${q} missing`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `inkprep-align-${paperId}-`));
  const wavPath = path.join(tmpDir, 'track.wav');
  try {
    decodeToWav(audioPath, wavPath);
    const buf = fs.readFileSync(wavPath);
    const { sampleRate, pcm } = readWavPcm16(buf);
    const durationMs = Math.round((pcm.length / sampleRate) * 1000);
    const { rms, windowMs } = buildRms(pcm, sampleRate, 25);
    const silences = detectSilences(rms, windowMs, 120, 300);
    const longPauses = silences.filter((s) => s.durMs >= 8000);
    if (longPauses.length !== 25) {
      throw new Error(`${paperId}: expected 25 answering pauses >=8s, found ${longPauses.length}`);
    }

    const audioSha256 = crypto.createHash('sha256').update(fs.readFileSync(audioPath)).digest('hex');
    const audioBytes = fs.statSync(audioPath).size;

    let pauseIdx = 0;
    let cursorMs = 0;
    const segmentsOut: Array<Record<string, unknown>> = [];
    const questionMeta: Array<Record<string, unknown>> = [];

    for (let si = 0; si < SEGMENT_META.length; si++) {
      const meta = SEGMENT_META[si];
      const transcriptSeg = transcript.segments[si];
      if (transcriptSeg.segmentId !== `${paperId}-SEG-${meta.suffix}`) {
        throw new Error(`${paperId}: transcript segment order mismatch at ${si}`);
      }
      const segPauses = longPauses.slice(pauseIdx, pauseIdx + meta.count);
      pauseIdx += meta.count;
      const segStartMs = cursorMs;
      const segEndMs = segPauses[segPauses.length - 1].endMs;
      cursorMs = segEndMs;

      const segSilences = silences.filter((s) => s.startMs >= segStartMs && s.endMs <= segEndMs);
      // Detect where the spoken body begins after the section/title announcement.
      let bodyStartMs: number;
      if (FIRST_OF_SECTION.has(si)) {
        const candidates = segSilences.filter(
          (s) => s.startMs >= segStartMs && s.startMs <= segStartMs + 60000 && s.durMs >= 900,
        );
        const best = [...candidates].sort((a, b) => b.durMs - a.durMs)[0];
        bodyStartMs = best ? best.endMs : segStartMs + 30000;
      } else {
        const first = segSilences.find(
          (s) => s.startMs >= segStartMs + 300 && s.durMs >= 600 && s.startMs <= segStartMs + 12000,
        );
        bodyStartMs = first ? first.endMs : segStartMs + 1300;
      }
      if (bodyStartMs <= segStartMs + 200) bodyStartMs = segStartMs + 500;
      if (bodyStartMs >= segEndMs - 1000) throw new Error(`${paperId}: invalid body start for ${meta.suffix}`);

      const parsedLines = parseTranscriptLines(transcriptSeg.lines);
      if (parsedLines.length < 2) throw new Error(`${paperId}: too few transcript lines in ${meta.suffix}`);

      // Question cues are anchored to measured answering-pause starts.
      const qNo = meta.firstNo;
      const qSpans: Array<{ no: number; startMs: number; endMs: number }> = [];
      for (let qi = 0; qi < meta.count; qi++) {
        const qText = transcript.spokenQuestions[String(qNo + qi)];
        const pause = segPauses[qi];
        const endMs = pause.startMs;
        const est = estimateQuestionMs(qText);
        const minStart = qi === 0 ? bodyStartMs + 1500 : segPauses[qi - 1].endMs + 200;
        const startMs = Math.max(minStart, endMs - est);
        if (startMs >= endMs - 200) throw new Error(`${paperId}: invalid question span ${qNo + qi}`);
        qSpans.push({ no: qNo + qi, startMs, endMs });
      }
      const firstQStart = qSpans[0].startMs;

      // Reserve the spoken "Questions X to Y are based on..." lead-in before the first question.
      const qIntroText = `Questions ${meta.firstNo} to ${meta.firstNo + meta.count - 1} are based on the recording you have just heard.`;
      const qIntroEst = Math.round(wordCount(qIntroText) * 430 + 350);
      const qIntroEnd = Math.max(bodyStartMs + 500, firstQStart - 250);
      const qIntroStart = Math.max(bodyStartMs + 300, qIntroEnd - qIntroEst);
      const bodyEndMs = Math.max(bodyStartMs + 200, qIntroStart - 150);
      if (bodyEndMs >= qIntroStart) throw new Error(`${paperId}: body/qintro overlap in ${meta.suffix}`);

      const cues: AlignmentCue[] = [];
      cues.push({
        id: `${transcriptSeg.segmentId}-dir`,
        kind: 'direction',
        text: transcriptSeg.initialDirection || meta.title,
        rangeMs: [segStartMs, bodyStartMs],
      });

      // Partition the body span across transcript sentences proportionally to text length.
      const bodyWeights = parsedLines.map((l) => Math.max(8, l.text.length));
      const bodySpans = allocateByWeight(bodyStartMs, bodyEndMs, bodyWeights);
      let prevSpeaker: 'M' | 'W' | null = null;
      parsedLines.forEach((line, idx) => {
        const [s, e] = bodySpans[idx];
        const cueText =
          line.speaker && line.speaker !== prevSpeaker
            ? `${line.speaker}: ${line.text}`
            : line.text;
        prevSpeaker = line.speaker;
        cues.push({
          id: `${transcriptSeg.segmentId}-s${idx + 1}`,
          kind: 'utterance',
          speaker: line.speaker,
          text: cueText,
          rangeMs: [s, e],
          evidenceFor: line.evidenceFor,
        });
      });

      cues.push({
        id: `${transcriptSeg.segmentId}-qintro`,
        kind: 'direction',
        text: qIntroText,
        rangeMs: [qIntroStart, qIntroEnd],
      });

      for (let qi = 0; qi < meta.count; qi++) {
        const span = qSpans[qi];
        const qText = transcript.spokenQuestions[String(span.no)];
        const qCueId = `${transcriptSeg.segmentId}-q${span.no}`;
        cues.push({
          id: qCueId,
          kind: 'question',
          text: qText,
          rangeMs: [span.startMs, span.endMs],
        });
        const pause = segPauses[qi];
        cues.push({
          id: `${transcriptSeg.segmentId}-sil${qi + 1}`,
          kind: 'silence',
          text: '',
          rangeMs: [pause.startMs, pause.endMs],
        });
        const evidenceCues = cues.filter((c) => c.kind === 'utterance' && c.evidenceFor?.includes(span.no));
        if (evidenceCues.length === 0) {
          throw new Error(`${paperId}: no transcript evidence cue for question ${span.no}`);
        }
        questionMeta.push({
          segmentId: transcriptSeg.segmentId,
          printedNo: span.no,
          spokenQuestion: qText,
          questionCueId: qCueId,
          evidenceCueIds: evidenceCues.map((c) => c.id),
          evidenceExcerpt: evidenceCues.map((c) => c.text.replace(/^[MW]:\s*/, '')).join(' '),
        });
      }

      segmentsOut.push({
        segmentId: transcriptSeg.segmentId,
        title: transcriptSeg.title,
        type: transcriptSeg.type,
        startMs: segStartMs,
        endMs: segEndMs,
        timingSource: 'auto_aligned',
        reviewState: 'draft',
        cues: cues.map((c) => ({
          ...c,
          rangeMs: [c.rangeMs[0], c.rangeMs[1]] as [number, number],
        })),
        questionNumbers: qSpans.map((q) => q.no),
      });
    }

    const angle = {
      schemaVersion: 1,
      paperId,
      method: 'acoustic_vad_16k_rms_25ms',
      timingSource: 'auto_aligned',
      humanVerified: false,
      durationMs,
      audioFile: 'full-track.m4a',
      audioSha256,
      audioBytes,
      stopWritingCandidateMs: cursorMs,
      stopWritingAtMs: null,
      stopWritingVerified: false,
      note: 'Segment boundaries and answering pauses derive from a 16 kHz mono RMS envelope (25 ms frames); spoken questions and utterance sentences are proportionally allocated inside the body span and anchored to measured answer-pause starts. Draft only; awaits human listening review.',
      segments: segmentsOut,
      questions: questionMeta,
    };
    return angle;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('align-audio.ts');
if (isMain) {
  const ids = process.argv.slice(2);
  const targets = ids.length ? ids : ['CET4-2025-06-1', 'CET4-2025-06-2', 'CET4-2025-12-2'];
  const root = path.resolve('data/sources');
  for (const id of targets) {
    const dir = path.join(root, id);
    const angle = alignPaperAudio(id, dir);
    fs.writeFileSync(path.join(dir, 'audio-alignment.json'), JSON.stringify(angle, null, 2) + '\n');
    console.log(JSON.stringify({
      paperId: id,
      durationMs: angle.durationMs,
      stopWritingCandidateMs: angle.stopWritingCandidateMs,
      segments: angle.segments.map((s: any) => ({
        id: s.segmentId,
        startMs: s.startMs,
        endMs: s.endMs,
        cues: s.cues.length,
      })),
    }));
  }
}
