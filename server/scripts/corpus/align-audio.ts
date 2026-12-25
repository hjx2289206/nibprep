import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

interface SilenceRun {
  startMs: number;
  endMs: number;
  durMs: number;
}

interface AsrWord {
  chunkId: string;
  text: string;
  startMs: number;
  endMs: number;
}

interface AsrChunkOut {
  id: string;
  ok: boolean;
  error: string | null;
  transcript: string;
  words: AsrWord[];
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
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASR_SWIFT_SRC = path.join(__dirname, 'lib', 'asr-chunks.swift');

function ensureAsrBinary(): string | null {
  if (process.platform !== 'darwin' || !fs.existsSync(ASR_SWIFT_SRC)) return null;
  try {
    const srcHash = crypto.createHash('sha256').update(fs.readFileSync(ASR_SWIFT_SRC)).digest('hex').slice(0, 8);
    const binPath = path.join(os.tmpdir(), `inkprep-asr-chunks-${srcHash}`);
    if (fs.existsSync(binPath)) return binPath;
    const tmpBin = `${binPath}.${process.pid}`;
    execFileSync('swiftc', ['-O', ASR_SWIFT_SRC, '-o', tmpBin], { stdio: ['ignore', 'pipe', 'pipe'] });
    fs.renameSync(tmpBin, binPath);
    return binPath;
  } catch (err) {
    console.warn(`[align-audio] SFSpeechRecognizer compile unavailable, falling back to proportional: ${(err as Error).message}`);
    return null;
  }
}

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
  return { sampleRate, pcm, dataStart };
}

function writeWavSlice(
  fullBuf: Buffer,
  dataStart: number,
  sampleRate: number,
  startMs: number,
  endMs: number,
  outPath: string,
) {
  const sFrame = Math.max(0, Math.floor((startMs * sampleRate) / 1000));
  const eFrame = Math.min(Math.floor((fullBuf.length - dataStart) / 2), Math.ceil((endMs * sampleRate) / 1000));
  const pcm = fullBuf.subarray(dataStart + sFrame * 2, dataStart + eFrame * 2);
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0);
  hdr.writeUInt32LE(36 + pcm.length, 4);
  hdr.write('WAVEfmt ', 8);
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(1, 22);
  hdr.writeUInt32LE(sampleRate, 24);
  hdr.writeUInt32LE(sampleRate * 2, 28);
  hdr.writeUInt16LE(2, 32);
  hdr.writeUInt16LE(16, 34);
  hdr.write('data', 36);
  hdr.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(outPath, Buffer.concat([hdr, pcm]));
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

function detectAnsweringPauses(
  paperId: string,
  rms: number[],
  windowMs: number,
  durationMs: number,
): { silences: SilenceRun[]; longPauses: SilenceRun[]; threshold: number; minPauseMs: number } {
  const minPauseCandidates = [8000, 7000, 6000];
  const thresholdCandidates = [120, 160, 220, 300, 400, 500, 650, 800, 1000, 1200, 1500, 1800, 2200];
  let closest = { diff: Infinity, count: 0, threshold: 120, minPauseMs: 8000 };

  for (const minPauseMs of minPauseCandidates) {
    for (const threshold of thresholdCandidates) {
      const silences = detectSilences(rms, windowMs, threshold, 250);
      const longPauses = silences.filter((s) => s.durMs >= minPauseMs);
      const diff = Math.abs(longPauses.length - 25);
      if (diff < closest.diff) {
        closest = { diff, count: longPauses.length, threshold, minPauseMs };
      }
      if (
        longPauses.length === 25 &&
        longPauses[0].startMs >= 15_000 &&
        longPauses[24].endMs >= durationMs * 0.55
      ) {
        return { silences, longPauses, threshold, minPauseMs };
      }
    }
  }
  throw new Error(
    `${paperId}: expected 25 answering pauses, closest=${closest.count} (threshold=${closest.threshold}, minPauseMs=${closest.minPauseMs})`,
  );
}

function splitIntoSpeechIslands(
  startMs: number,
  endMs: number,
  silences: SilenceRun[],
  minGapMs = 280,
  maxChunkMs = 14000,
): Array<[number, number]> {
  const gaps = silences
    .filter((s) => s.durMs >= minGapMs && s.endMs > startMs && s.startMs < endMs)
    .sort((a, b) => a.startMs - b.startMs);
  const raw: Array<[number, number]> = [];
  let cur = startMs;
  for (const g of gaps) {
    const segEnd = Math.min(endMs, g.startMs + 150);
    if (segEnd - cur >= 350) raw.push([cur, segEnd]);
    cur = Math.max(startMs, g.endMs - 150);
  }
  if (endMs - cur >= 350) raw.push([cur, endMs]);

  const out: Array<[number, number]> = [];
  for (const [a, b] of raw) {
    if (b - a <= maxChunkMs) {
      out.push([a, b]);
      continue;
    }
    let pos = a;
    while (pos < b) {
      if (b - pos <= maxChunkMs) {
        out.push([pos, b]);
        break;
      }
      const target = pos + maxChunkMs;
      const cands = silences.filter((s) => {
        const mid = Math.round((s.startMs + s.endMs) / 2);
        return mid > pos + 3500 && mid <= target;
      });
      const best = cands.sort((x, y) => y.durMs - x.durMs)[0];
      const cut = best ? Math.round((best.startMs + best.endMs) / 2) : target;
      out.push([pos, cut]);
      pos = cut;
    }
  }
  return out;
}

function lowestRmsMidpoint(rms: number[], windowMs: number, startMs: number, endMs: number): number {
  const lo = Math.max(0, Math.floor((startMs + (endMs - startMs) * 0.25) / windowMs));
  const hi = Math.min(rms.length - 1, Math.floor((startMs + (endMs - startMs) * 0.75) / windowMs));
  let bestIdx = Math.floor((lo + hi) / 2);
  let bestVal = Infinity;
  for (let i = lo; i <= hi; i++) {
    // 3-frame smoothed RMS avoids clicking on zero-crossings
    const val = (rms[Math.max(0, i - 1)] + rms[i] + rms[Math.min(rms.length - 1, i + 1)]) / 3;
    if (val < bestVal) {
      bestVal = val;
      bestIdx = i;
    }
  }
  return bestIdx * windowMs;
}

function normWord(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9']/g, '')
    .replace(/^'+|'+$/g, '');
}

function tokenizeCanon(text: string): string[] {
  const expanded = text
    .replace(/[—–-]/g, ' ')
    .replace(/\bper cent\b/gi, 'percent');
  return expanded.split(/\s+/).map(normWord).filter(Boolean);
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function wordScore(canon: string, asr: string): number {
  if (canon === asr) return 3.0;
  if (canon.replace(/'/g, '') === asr.replace(/'/g, '')) return 2.8;
  const maxLen = Math.max(canon.length, asr.length);
  if (maxLen <= 1) return -1.5;
  const sim = 1 - levenshtein(canon, asr) / maxLen;
  if (sim >= 0.75) return 2.2 * sim;
  if (sim >= 0.5 && maxLen >= 4) return 0.9 * sim;
  return -1.4;
}

function alignWordsDP(
  canonWords: string[],
  asrWords: Array<{ norm: string; startMs: number; endMs: number }>,
): Array<number | null> {
  const M = canonWords.length;
  const N = asrWords.length;
  if (M === 0 || N === 0) return new Array(M).fill(null);

  const GAP_CANON = -1.6;
  const GAP_ASR = -0.9;
  const W = N + 1;
  const dp = new Float32Array((M + 1) * W);
  const bt = new Uint8Array((M + 1) * W); // 1=diag, 2=up, 3=left

  for (let j = 0; j <= N; j++) {
    dp[j] = 0;
    bt[j] = 3;
  }
  for (let i = 1; i <= M; i++) {
    dp[i * W] = dp[(i - 1) * W] + GAP_CANON;
    bt[i * W] = 2;
  }
  for (let i = 1; i <= M; i++) {
    const cw = canonWords[i - 1];
    const rowOff = i * W;
    const prevOff = (i - 1) * W;
    for (let j = 1; j <= N; j++) {
      const diag = dp[prevOff + j - 1] + wordScore(cw, asrWords[j - 1].norm);
      const up = dp[prevOff + j] + GAP_CANON;
      const left = dp[rowOff + j - 1] + GAP_ASR;
      if (diag >= up && diag >= left) {
        dp[rowOff + j] = diag;
        bt[rowOff + j] = 1;
      } else if (up >= left) {
        dp[rowOff + j] = up;
        bt[rowOff + j] = 2;
      } else {
        dp[rowOff + j] = left;
        bt[rowOff + j] = 3;
      }
    }
  }

  let bestJ = N;
  let bestScore = dp[M * W + N];
  for (let j = 0; j < N; j++) {
    const sc = dp[M * W + j];
    if (sc > bestScore) {
      bestScore = sc;
      bestJ = j;
    }
  }

  const mapping = new Array<number | null>(M).fill(null);
  let i = M;
  let j = bestJ;
  while (i > 0) {
    const dir = bt[i * W + j];
    if (dir === 1 && j > 0) {
      if (wordScore(canonWords[i - 1], asrWords[j - 1].norm) > 0) mapping[i - 1] = j - 1;
      i--;
      j--;
    } else if (dir === 2) {
      i--;
    } else if (j > 0) {
      j--;
    } else {
      i--;
    }
  }
  return mapping;
}

function snapToSilenceStart(tMs: number, silences: SilenceRun[], maxDistMs = 450): number {
  let best = tMs;
  let bestD = maxDistMs;
  for (const s of silences) {
    const d = Math.abs(s.endMs - tMs);
    if (d < bestD) {
      bestD = d;
      best = s.endMs;
    }
  }
  return best;
}

function snapToSilenceEnd(tMs: number, silences: SilenceRun[], maxDistMs = 450): number {
  let best = tMs;
  let bestD = maxDistMs;
  for (const s of silences) {
    const d = Math.abs(s.startMs - tMs);
    if (d < bestD) {
      bestD = d;
      best = s.startMs;
    }
  }
  return best;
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
    const fullBuf = fs.readFileSync(wavPath);
    const { sampleRate, pcm, dataStart } = readWavPcm16(fullBuf);
    const durationMs = Math.round((pcm.length / sampleRate) * 1000);
    const { rms, windowMs } = buildRms(pcm, sampleRate, 25);
    const { silences, longPauses, threshold: pauseThreshold, minPauseMs } = detectAnsweringPauses(
      paperId,
      rms,
      windowMs,
      durationMs,
    );
    if (pauseThreshold !== 120 || minPauseMs !== 8000) {
      console.warn(`[align] ${paperId}: adaptive pause detection matched threshold=${pauseThreshold}, minPauseMs=${minPauseMs}`);
    }

    const audioSha256 = crypto.createHash('sha256').update(fs.readFileSync(audioPath)).digest('hex');
    const audioBytes = fs.statSync(audioPath).size;

    const segBounds: Array<{ startMs: number; endMs: number; pauses: SilenceRun[] }> = [];
    let pauseIdx = 0;
    let cursorMs = 0;
    for (let si = 0; si < SEGMENT_META.length; si++) {
      const meta = SEGMENT_META[si];
      const segPauses = longPauses.slice(pauseIdx, pauseIdx + meta.count);
      pauseIdx += meta.count;
      const segStartMs = cursorMs;
      const segEndMs = segPauses[segPauses.length - 1].endMs;
      cursorMs = segEndMs;
      segBounds.push({ startMs: segStartMs, endMs: segEndMs, pauses: segPauses });
    }

    const asrBin = ensureAsrBinary();
    const asrBySeg = new Map<string, Array<{ norm: string; text: string; startMs: number; endMs: number }>>();
    let usedAsr = false;

    if (asrBin) {
      try {
        const manifest: Array<{ id: string; wavPath: string; startMs: number; endMs: number }> = [];
        for (let si = 0; si < SEGMENT_META.length; si++) {
          const meta = SEGMENT_META[si];
          const { startMs: segStartMs, pauses: segPauses } = segBounds[si];
          const bodyChunks = splitIntoSpeechIslands(segStartMs, segPauses[0].startMs, silences, 280, 14000);
          bodyChunks.forEach(([a, b], ci) => {
            const id = `${meta.suffix}-b${ci}`;
            const chunkWav = path.join(tmpDir, `${id}.wav`);
            writeWavSlice(fullBuf, dataStart, sampleRate, a, b, chunkWav);
            manifest.push({ id, wavPath: chunkWav, startMs: a, endMs: b });
          });
          for (let qi = 1; qi < meta.count; qi++) {
            const qa = Math.max(segPauses[qi - 1].endMs - 200, segStartMs);
            const qb = segPauses[qi].startMs;
            const id = `${meta.suffix}-q${meta.firstNo + qi}`;
            const chunkWav = path.join(tmpDir, `${id}.wav`);
            writeWavSlice(fullBuf, dataStart, sampleRate, qa, qb, chunkWav);
            manifest.push({ id, wavPath: chunkWav, startMs: qa, endMs: qb });
          }
        }

        const runAsrBatch = (items: typeof manifest, tag: string): AsrChunkOut[] => {
          if (!items.length) return [];
          const mPath = path.join(tmpDir, `manifest-${tag}.json`);
          const oPath = path.join(tmpDir, `asr-out-${tag}.json`);
          fs.writeFileSync(mPath, JSON.stringify(items));
          execFileSync(asrBin, [mPath, oPath], { stdio: ['ignore', 'ignore', 'pipe'] });
          return JSON.parse(fs.readFileSync(oPath, 'utf8')) as AsrChunkOut[];
        };

        const firstPass = runAsrBatch(manifest, 'p1');
        // Low-rate split-retry: if any body chunk >= 4000ms returned < 1.5 words/sec,
        // split at its lowest-RMS midpoint into 2 sub-chunks and re-recognize.
        const retryItems: typeof manifest = [];
        const retryParentIds = new Set<string>();
        const manifestById = new Map(manifest.map((m) => [m.id, m]));
        for (const co of firstPass) {
          if (!co.id.includes('-b')) continue;
          const m = manifestById.get(co.id);
          if (!m) continue;
          const durMs = m.endMs - m.startMs;
          const wps = co.words.length / Math.max(0.001, durMs / 1000);
          if (durMs >= 4000 && wps < 1.5) {
            const mid = lowestRmsMidpoint(rms, windowMs, m.startMs, m.endMs);
            if (mid > m.startMs + 600 && mid < m.endMs - 600) {
              retryParentIds.add(co.id);
              const parts: Array<[number, number, string]> = [
                [m.startMs, Math.min(m.endMs, mid + 100), `${co.id}_r1`],
                [Math.max(m.startMs, mid - 100), m.endMs, `${co.id}_r2`],
              ];
              for (const [pa, pb, pid] of parts) {
                const pw = path.join(tmpDir, `${pid}.wav`);
                writeWavSlice(fullBuf, dataStart, sampleRate, pa, pb, pw);
                retryItems.push({ id: pid, wavPath: pw, startMs: pa, endMs: pb });
              }
            }
          }
        }

        const retryOut = runAsrBatch(retryItems, 'p2');
        const allOuts: AsrChunkOut[] = [];
        const retryByParent = new Map<string, AsrChunkOut[]>();
        for (const ro of retryOut) {
          const parent = ro.id.replace(/_r[12]$/, '');
          if (!retryByParent.has(parent)) retryByParent.set(parent, []);
          retryByParent.get(parent)!.push(ro);
        }
        for (const co of firstPass) {
          if (retryParentIds.has(co.id)) {
            const subs = retryByParent.get(co.id) ?? [];
            const subWords = subs.reduce((n, s) => n + s.words.length, 0);
            if (subWords > co.words.length) allOuts.push(...subs);
            else allOuts.push(co);
          } else {
            allOuts.push(co);
          }
        }

        for (const co of allOuts) {
          const suffix = co.id.split('-')[0];
          if (!asrBySeg.has(suffix)) asrBySeg.set(suffix, []);
          for (const w of co.words) {
            for (const piece of w.text.replace(/[—–-]/g, ' ').split(/\s+/).filter(Boolean)) {
              const nw = normWord(piece);
              if (nw) asrBySeg.get(suffix)!.push({ norm: nw, text: piece, startMs: w.startMs, endMs: w.endMs });
            }
          }
        }
        // Keep chronological order after retry replacements
        for (const list of asrBySeg.values()) list.sort((a, b) => a.startMs - b.startMs);
        usedAsr = true;
      } catch (err) {
        console.warn(`[align-audio] ASR alignment failed for ${paperId}, falling back to proportional: ${(err as Error).message}`);
      }
    }

    const segmentsOut: Array<Record<string, unknown>> = [];
    const questionMeta: Array<Record<string, unknown>> = [];

    for (let si = 0; si < SEGMENT_META.length; si++) {
      const meta = SEGMENT_META[si];
      const transcriptSeg = transcript.segments[si];
      if (transcriptSeg.segmentId !== `${paperId}-SEG-${meta.suffix}`) {
        throw new Error(`${paperId}: transcript segment order mismatch at ${si}`);
      }
      const { startMs: segStartMs, endMs: segEndMs, pauses: segPauses } = segBounds[si];
      const segSilences = silences.filter((s) => s.startMs >= segStartMs && s.endMs <= segEndMs);
      const parsedLines = parseTranscriptLines(transcriptSeg.lines);
      if (parsedLines.length < 2) throw new Error(`${paperId}: too few transcript lines in ${meta.suffix}`);

      const qIntroText = `Questions ${meta.firstNo} to ${meta.firstNo + meta.count - 1} are based on the ${
        meta.type === 'listen_news' ? 'news report' : meta.type === 'listen_conversation' ? 'conversation' : 'passage'
      } you have just heard.`;

      const cues: AlignmentCue[] = [];
      let asrMatchPct: number | null = null;

      if (usedAsr && (asrBySeg.get(meta.suffix)?.length ?? 0) > 10) {
        const allAsr = asrBySeg.get(meta.suffix)!;
        const bodyAsr = allAsr.filter((w) => w.endMs <= segPauses[0].startMs + 200);
        const q1Text = transcript.spokenQuestions[String(meta.firstNo)];

        const units: Array<{ id: string; words: string[] }> = [];
        parsedLines.forEach((l, idx) => units.push({ id: `s${idx + 1}`, words: tokenizeCanon(l.text) }));
        units.push({ id: 'qintro', words: tokenizeCanon(qIntroText) });
        units.push({ id: `q${meta.firstNo}`, words: tokenizeCanon(`Question ${meta.firstNo} ${q1Text}`) });

        const canonAll: string[] = [];
        const unitSlices: Array<{ id: string; startIdx: number; endIdx: number }> = [];
        for (const u of units) {
          const startIdx = canonAll.length;
          canonAll.push(...u.words);
          unitSlices.push({ id: u.id, startIdx, endIdx: canonAll.length });
        }

        const map = alignWordsDP(canonAll, bodyAsr);
        const matchedWords = map.filter((x) => x !== null).length;
        asrMatchPct = Math.round((matchedWords / Math.max(1, canonAll.length)) * 1000) / 10;

        const rawRanges: Array<[number, number] | null> = unitSlices.map((u) => {
          const hits: number[] = [];
          for (let k = u.startIdx; k < u.endIdx; k++) {
            const mj = map[k];
            if (mj !== null) hits.push(mj);
          }
          if (!hits.length) return null;
          return [bodyAsr[hits[0]].startMs, bodyAsr[hits[hits.length - 1]].endMs];
        });

        const resolved: Array<[number, number]> = new Array(rawRanges.length);
        for (let i = 0; i < rawRanges.length; i++) {
          if (rawRanges[i]) {
            resolved[i] = [...rawRanges[i]!] as [number, number];
          } else {
            let p = i - 1;
            while (p >= 0 && !rawRanges[p]) p--;
            let n = i + 1;
            while (n < rawRanges.length && !rawRanges[n]) n++;
            const lo = p >= 0 ? rawRanges[p]![1] : segStartMs + 1000;
            const hi = n < rawRanges.length ? rawRanges[n]![0] : segPauses[0].startMs;
            const span = Math.max(200, hi - lo);
            const cnt = n - p - 1;
            const idx = i - p - 1;
            const a = Math.round(lo + (span * idx) / cnt);
            const b = Math.round(lo + (span * (idx + 1)) / cnt);
            resolved[i] = [a, Math.max(a + 100, b)];
          }
        }

        for (let i = 0; i < resolved.length; i++) {
          const prevEnd = i > 0 ? resolved[i - 1][1] : segStartMs + 500;
          const nextStart = i + 1 < resolved.length ? resolved[i + 1][0] : segPauses[0].startMs;
          let s = snapToSilenceStart(resolved[i][0], segSilences, 450);
          let e = snapToSilenceEnd(resolved[i][1], segSilences, 450);
          if (s < prevEnd) s = Math.max(prevEnd, resolved[i][0]);
          if (e > nextStart) e = Math.min(nextStart, resolved[i][1]);
          if (e <= s) {
            s = Math.max(prevEnd, resolved[i][0]);
            e = Math.max(s + 50, Math.min(nextStart, resolved[i][1]));
          }
          resolved[i] = [Math.round(s), Math.round(e)];
        }
        // Strictly enforce monotonic non-overlapping ranges within [segStartMs, segPauses[0].startMs]
        let monoCursor = segStartMs + 100;
        for (let i = 0; i < resolved.length; i++) {
          const maxEnd = segPauses[0].startMs - (resolved.length - 1 - i);
          const s = Math.max(monoCursor, Math.min(maxEnd - 1, resolved[i][0]));
          const e = Math.max(s + 1, Math.min(maxEnd, resolved[i][1]));
          resolved[i] = [s, e];
          monoCursor = e;
        }
        const q1Idx = resolved.length - 1;
        if (Math.abs(segPauses[0].startMs - resolved[q1Idx][1]) < 1500) {
          resolved[q1Idx][1] = segPauses[0].startMs;
        }

        cues.push({
          id: `${transcriptSeg.segmentId}-dir`,
          kind: 'direction',
          text: transcriptSeg.initialDirection || meta.title,
          rangeMs: [segStartMs, Math.max(segStartMs + 1, resolved[0][0])],
        });
        let prevSpeaker: 'M' | 'W' | null = null;
        parsedLines.forEach((line, idx) => {
          const cueText = line.speaker && line.speaker !== prevSpeaker ? `${line.speaker}: ${line.text}` : line.text;
          prevSpeaker = line.speaker;
          cues.push({
            id: `${transcriptSeg.segmentId}-s${idx + 1}`,
            kind: 'utterance',
            speaker: line.speaker,
            text: cueText,
            rangeMs: resolved[idx],
            evidenceFor: line.evidenceFor,
          });
        });
        cues.push({
          id: `${transcriptSeg.segmentId}-qintro`,
          kind: 'direction',
          text: qIntroText,
          rangeMs: resolved[parsedLines.length],
        });
        cues.push({
          id: `${transcriptSeg.segmentId}-q${meta.firstNo}`,
          kind: 'question',
          text: q1Text,
          rangeMs: resolved[q1Idx],
        });
        cues.push({
          id: `${transcriptSeg.segmentId}-sil1`,
          kind: 'silence',
          text: '',
          rangeMs: [segPauses[0].startMs, segPauses[0].endMs],
        });

        for (let qi = 1; qi < meta.count; qi++) {
          const qNo = meta.firstNo + qi;
          const qText = transcript.spokenQuestions[String(qNo)];
          const qWords = allAsr.filter((w) => w.endMs >= segPauses[qi - 1].endMs - 200 && w.endMs <= segPauses[qi].startMs + 200);
          let qStart = qWords.length ? snapToSilenceStart(qWords[0].startMs, segSilences, 400) : segPauses[qi - 1].endMs + 200;
          qStart = Math.max(segPauses[qi - 1].endMs, Math.min(segPauses[qi].startMs - 500, qStart));
          cues.push({
            id: `${transcriptSeg.segmentId}-q${qNo}`,
            kind: 'question',
            text: qText,
            rangeMs: [Math.round(qStart), Math.round(segPauses[qi].startMs)],
          });
          cues.push({
            id: `${transcriptSeg.segmentId}-sil${qi + 1}`,
            kind: 'silence',
            text: '',
            rangeMs: [segPauses[qi].startMs, segPauses[qi].endMs],
          });
        }
      } else {
        // Fallback: proportional allocation (non-macOS or ASR unavailable)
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

        const qSpans: Array<{ no: number; startMs: number; endMs: number }> = [];
        for (let qi = 0; qi < meta.count; qi++) {
          const qNo = meta.firstNo + qi;
          const qText = transcript.spokenQuestions[String(qNo)];
          const pause = segPauses[qi];
          const minStart = qi === 0 ? bodyStartMs + 1500 : segPauses[qi - 1].endMs + 200;
          const startMs = Math.max(minStart, pause.startMs - estimateQuestionMs(qText));
          if (startMs >= pause.startMs - 200) throw new Error(`${paperId}: invalid question span ${qNo}`);
          qSpans.push({ no: qNo, startMs, endMs: pause.startMs });
        }
        const qIntroEst = Math.round(wordCount(qIntroText) * 430 + 350);
        const qIntroEnd = Math.max(bodyStartMs + 500, qSpans[0].startMs - 250);
        const qIntroStart = Math.max(bodyStartMs + 300, qIntroEnd - qIntroEst);
        const bodyEndMs = Math.max(bodyStartMs + 200, qIntroStart - 150);

        cues.push({
          id: `${transcriptSeg.segmentId}-dir`,
          kind: 'direction',
          text: transcriptSeg.initialDirection || meta.title,
          rangeMs: [segStartMs, bodyStartMs],
        });
        const bodySpans = allocateByWeight(bodyStartMs, bodyEndMs, parsedLines.map((l) => Math.max(8, l.text.length)));
        let prevSpeaker: 'M' | 'W' | null = null;
        parsedLines.forEach((line, idx) => {
          const cueText = line.speaker && line.speaker !== prevSpeaker ? `${line.speaker}: ${line.text}` : line.text;
          prevSpeaker = line.speaker;
          cues.push({
            id: `${transcriptSeg.segmentId}-s${idx + 1}`,
            kind: 'utterance',
            speaker: line.speaker,
            text: cueText,
            rangeMs: bodySpans[idx],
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
          cues.push({
            id: `${transcriptSeg.segmentId}-q${span.no}`,
            kind: 'question',
            text: transcript.spokenQuestions[String(span.no)],
            rangeMs: [span.startMs, span.endMs],
          });
          cues.push({
            id: `${transcriptSeg.segmentId}-sil${qi + 1}`,
            kind: 'silence',
            text: '',
            rangeMs: [segPauses[qi].startMs, segPauses[qi].endMs],
          });
        }
      }

      for (let qi = 0; qi < meta.count; qi++) {
        const qNo = meta.firstNo + qi;
        const qCueId = `${transcriptSeg.segmentId}-q${qNo}`;
        const evidenceCues = cues.filter((c) => c.kind === 'utterance' && c.evidenceFor?.includes(qNo));
        if (!evidenceCues.length) throw new Error(`${paperId}: no transcript evidence cue for question ${qNo}`);
        questionMeta.push({
          segmentId: transcriptSeg.segmentId,
          printedNo: qNo,
          spokenQuestion: transcript.spokenQuestions[String(qNo)],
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
        asrMatchPct,
        cues: cues.map((c) => ({
          ...c,
          rangeMs: [c.rangeMs[0], c.rangeMs[1]] as [number, number],
        })),
        questionNumbers: Array.from({ length: meta.count }, (_, qi) => meta.firstNo + qi),
      });
    }

    return {
      schemaVersion: 1,
      paperId,
      method: usedAsr ? 'macos_sfspeech_ondevice_dp_rms25' : 'acoustic_vad_16k_rms_25ms',
      timingSource: 'auto_aligned',
      humanVerified: false,
      durationMs,
      audioFile: 'full-track.m4a',
      audioSha256,
      audioBytes,
      stopWritingCandidateMs: cursorMs,
      stopWritingAtMs: null,
      stopWritingVerified: false,
      note: usedAsr
        ? 'Segment boundaries and answering pauses derive from a 16 kHz mono RMS envelope (25 ms frames); sentence and question cues are force-aligned locally via macOS on-device SFSpeechRecognizer word timestamps + monotonic DP + RMS silence snapping. Draft only; awaits human listening review.'
        : 'Segment boundaries and answering pauses derive from a 16 kHz mono RMS envelope (25 ms frames); proportional fallback used because SFSpeechRecognizer was unavailable.',
      segments: segmentsOut,
      questions: questionMeta,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('align-audio.ts');
if (isMain) {
  const argv = process.argv.slice(2);
  const ids: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--paper') {
      for (const p of (argv[++i] ?? '').split(',')) if (p.trim()) ids.push(p.trim());
    } else if (argv[i] && !argv[i].startsWith('-')) {
      ids.push(argv[i]);
    }
  }
  const targets = ids.length ? ids : ['CET4-2025-06-1', 'CET4-2025-06-2', 'CET4-2025-12-2'];
  const root = path.resolve('data/sources');
  for (const id of targets) {
    const dir = path.join(root, id);
    const angle = alignPaperAudio(id, dir);
    fs.writeFileSync(path.join(dir, 'audio-alignment.json'), JSON.stringify(angle, null, 2) + '\n');
    console.log(JSON.stringify({
      paperId: id,
      method: angle.method,
      durationMs: angle.durationMs,
      stopWritingCandidateMs: angle.stopWritingCandidateMs,
      matchPcts: angle.segments.map((s: any) => `${s.segmentId.split('-').pop()}:${s.asrMatchPct ?? 'na'}%`),
    }));
  }
}
