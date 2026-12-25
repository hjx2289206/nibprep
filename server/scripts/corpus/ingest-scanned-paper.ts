import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { alignPaperAudio, parseTranscriptLines } from './align-audio.js';
import { buildCorpusForPaper } from './build-corpus.js';
import { fetchPaperFromWehuster } from './fetch-wehuster.js';
import type { ParsedPaper, ParsedParagraph, ParsedQuestion } from './types.js';
import { verifyPaper } from './verify-corpus.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RENDER_SWIFT = path.join(__dirname, 'lib', 'render-pages.swift');
const OCR_BI_SWIFT = path.join(__dirname, 'lib', 'ocr-bi.swift');
const ENDPOINT = 'https://opencode.ai/inference/go/openai/v1/chat/completions';
const MODEL = 'deepseek-v4.1-flash';
const REASONING_EFFORT = 'high';
const VARIANT_CN: Record<number, string> = { 1: '第一套', 2: '第二套', 3: '第三套' };

const KNOWN_CET4_DATES: Record<string, string> = {
  '2019-06': '2019-06-15',
  '2019-12': '2019-12-14',
  '2020-07': '2020-07-11',
  '2020-09': '2020-09-19',
  '2020-12': '2020-12-12',
  '2021-06': '2021-06-12',
  '2021-12': '2021-12-18',
  '2022-06': '2022-06-11',
  '2022-09': '2022-09-17',
  '2022-12': '2022-12-10',
  '2023-03': '2023-03-11',
  '2023-06': '2023-06-17',
  '2023-12': '2023-12-16',
  '2024-06': '2024-06-15',
  '2024-12': '2024-12-14',
  '2025-06': '2025-06-14',
  '2025-12': '2025-12-13',
  '2026-06': '2026-06-13',
};

const SYS_PROMPT = `You are a precision CET-4 exam-paper OCR & JSON formatter. Transcribe EVERY printed word, letter, number, blank number, punctuation mark, and Chinese character VERBATIM from the provided scanned exam pages. Never summarize, paraphrase, hallucinate missing text, or skip items. Use ASCII punctuation for English options (A), B), C), D) and straight apostrophes '). Output ONLY valid JSON matching the requested schema.`;

let cachedApiKey: string | null = null;
function getApiKey(): string {
  if (cachedApiKey) return cachedApiKey;
  if (process.env.OPENCODE_API_KEY) {
    cachedApiKey = process.env.OPENCODE_API_KEY.trim();
    return cachedApiKey;
  }
  const envGo = path.resolve('.env.go');
  if (fs.existsSync(envGo)) {
    const txt = fs.readFileSync(envGo, 'utf8');
    const m = /^OPENCODE_API_KEY=(.+)$/m.exec(txt);
    if (m) {
      cachedApiKey = m[1].trim().replace(/^["']|["']$/g, '');
      return cachedApiKey;
    }
  }
  throw new Error('OPENCODE_API_KEY not found in env or .env.go');
}

function pageRange(from: number, to: number, maxPage: number): number[] {
  const a = Math.max(1, Math.min(from, maxPage));
  const b = Math.max(a, Math.min(to, maxPage));
  const out: number[] = [];
  for (let p = a; p <= b; p++) out.push(p);
  return out;
}

function extractJson(raw: string): any {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) return JSON.parse(fenced[1].trim());
    const s = trimmed.indexOf('{');
    const e = trimmed.lastIndexOf('}');
    if (s >= 0 && e > s) return JSON.parse(trimmed.slice(s, e + 1));
    throw new Error(`Invalid JSON response (${trimmed.slice(0, 120)})`);
  }
}

interface CallStats {
  costUsd: number;
  allowanceUsd: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  calls: number;
}

async function callDeepSeekVision(
  dir: string,
  pageNos: number[],
  userPrompt: string,
  stats: CallStats,
  maxTokens = 16384,
): Promise<any> {
  const apiKey = getApiKey();
  const content: any[] = [{ type: 'text', text: userPrompt }];
  for (const p of pageNos) {
    const pad = String(p).padStart(2, '0');
    const jpgPath = path.join(dir, `p${pad}.jpg`);
    const pngPath = path.join(dir, `p${pad}.png`);
    const useJpg = fs.existsSync(jpgPath);
    const b64 = fs.readFileSync(useJpg ? jpgPath : pngPath).toString('base64');
    content.push({ type: 'image_url', image_url: { url: `data:${useJpg ? 'image/jpeg' : 'image/png'};base64,${b64}` } });
  }

  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 240_000);
      try {
        const res = await fetch(ENDPOINT, {
          method: 'POST',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
            'User-Agent': 'InkPrep/0.1.0',
            'x-opencode-session': crypto.randomUUID(),
          },
          body: JSON.stringify({
            model: MODEL,
            reasoning_effort: REASONING_EFFORT,
            temperature: 0,
            max_tokens: maxTokens,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: SYS_PROMPT },
              { role: 'user', content },
            ],
          }),
        });
        const text = await res.text();
        if (res.status !== 200) {
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
        }
        const j = JSON.parse(text) as any;
        stats.calls++;
        stats.promptTokens += Number(j.usage?.prompt_tokens ?? 0);
        stats.completionTokens += Number(j.usage?.completion_tokens ?? 0);
        stats.reasoningTokens += Number(j.usage?.completion_tokens_details?.reasoning_tokens ?? 0);
        stats.costUsd += Number(j.usage?.opencode?.list_cost ?? 0);
        stats.allowanceUsd += Number(j.usage?.opencode?.allowance ?? 0);
        const msg = String(j.choices?.[0]?.message?.content ?? '');
        return extractJson(msg);
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      lastErr = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 2500 * attempt));
    }
  }
  throw lastErr;
}

function splitSentences(text: string): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  const out: string[] = [];
  let buf = '';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    buf += ch;
    if (ch === '.' || ch === '!' || ch === '?') {
      let j = i + 1;
      while (j < normalized.length && /[”’"')\]]/.test(normalized[j])) {
        buf += normalized[j];
        j++;
      }
      const rest = normalized.slice(j);
      const next = rest.match(/^\s+([A-Z“"‘'(])/);
      const lastWord = buf.slice(0, -1).match(/([A-Za-z.]+)$/)?.[1] ?? '';
      const isAbbrev =
        /^(Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|vs|etc|e\.g|i\.e|U\.S|U\.K|B\.C|A\.D|No|Co)$/i.test(lastWord) ||
        /^[A-Z]$/.test(lastWord);
      i = j - 1;
      if (next && !isAbbrev) {
        out.push(buf.trim());
        buf = '';
      }
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out.length ? out : [normalized];
}

function normalizeMcqOptions(
  rawOptions: any[],
  printedNo: number,
  warnings: string[],
): Array<{ key: 'A' | 'B' | 'C' | 'D'; text: string }> {
  const opts = (rawOptions ?? []).map((o: any) => ({
    key: String(o.key ?? '').trim().toUpperCase(),
    text: String(o.text ?? '').replace(/\s+/g, ' ').trim(),
  }));
  const origKeys = opts.map((o) => o.key).join('');
  if (opts.length === 4 && opts.every((o) => o.text.length > 0) && origKeys !== 'ABCD' && [...origKeys].sort().join('') !== 'ABCD') {
    warnings.push(`Normalized 4-option typo keys for Q${printedNo}: ${origKeys} -> ABCD`);
    return opts.map((o, i) => ({ key: 'ABCD'[i] as 'A' | 'B' | 'C' | 'D', text: o.text }));
  }
  return opts.map((o) => ({ key: o.key as 'A' | 'B' | 'C' | 'D', text: o.text }));
}

function makeParsedParagraphs(rawParas: Array<{ label?: string; text: string }>, prefix: string): ParsedParagraph[] {
  return rawParas
    .map((p, idx) => {
      const text = String(p.text ?? '').replace(/\s+/g, ' ').trim();
      const label = p.label ? String(p.label).trim().replace(/[)）.]$/, '') : String(idx + 1);
      return {
        id: `${prefix}${label}`,
        label,
        sentences: splitSentences(text).map((s, si) => ({ id: `${prefix}${label}.${si + 1}`, text: s })),
      };
    })
    .filter((p) => p.sentences.length > 0);
}

function splitOcrPages(txt: string): Array<{ page: number; text: string }> {
  const parts = txt.split(/===== PAGE (\d+) =====/);
  const out: Array<{ page: number; text: string }> = [];
  for (let i = 1; i < parts.length; i += 2) {
    out.push({ page: Number(parts[i]), text: (parts[i + 1] ?? '').trim() });
  }
  return out;
}

function findFirstPage(pages: Array<{ page: number; text: string }>, re: RegExp, fromPage = 1): number | null {
  for (const p of pages) {
    if (p.page >= fromPage && re.test(p.text)) return p.page;
  }
  return null;
}

function normalizeTranscriptLine(raw: string): string {
  const trimmed = raw
    .trim()
    .replace(/［/g, '[')
    .replace(/］/g, ']')
    .replace(/（(\d{1,2})(?:-\d+)?）/g, '[$1]')
    .replace(/\[(\d{1,2})-\d+\]/g, '[$1]');
  try {
    parseTranscriptLines([trimmed]);
    return trimmed;
  } catch {
    const sp = /^([MW]:\s*)(.*)$/.exec(trimmed);
    const prefix = sp ? sp[1] : '';
    const body = sp ? sp[2] : trimmed;
    const tags = [...body.matchAll(/\[\d{1,2}\]/g)].map((m) => m[0]).join('');
    const cleaned = body.replace(/\s*\[\d{1,2}\]\s*/g, ' ').replace(/\s+/g, ' ').trim();
    return `${prefix}${tags} ${cleaned}`.trim();
  }
}

function normWordBankChoice(raw: string, idx: number): string {
  const letter = 'ABCDEFGHIJKLMNO'[idx];
  const m = /^[A-O][)）.．]?\s*([A-Za-z][A-Za-z-]*)/.exec(raw.trim());
  const word = m ? m[1] : raw.trim().replace(/^[A-O][)）.．]\s*/, '').split(/\s+/)[0];
  return `${letter}) ${word}`;
}

function extractVisionExplanationKeys(ansPages: Array<{ page: number; text: string }>): Record<string, string> {
  const full = ansPages.map((p) => p.text).join('\n');
  const found: Record<string, string> = {};
  for (let no = 1; no <= 55; no++) {
    const re = new RegExp(`(?:^|\\n)\\s*${no}[.．、\\s][\\s\\S]{0,600}?(?:故(?:选|答案[为是]|选项)?\\s*([A-O])|答案[为是：:]\\s*([A-O])|选(?:择)?\\s*([A-O])\\s*项)`, 'm');
    const m = re.exec(full);
    if (m) found[String(no)] = (m[1] || m[2] || m[3] || '').toUpperCase();
  }
  return found;
}

function detectPaperRanges(paperPages: Array<{ page: number; text: string }>, maxP: number) {
  const partIII = findFirstPage(paperPages, /Part\s+(?:III|I{2,3}|3)\b[\s\S]{0,20}Reading|Reading\s+Comprehension/i)
    ?? findFirstPage(paperPages, /Section\s+A[\s\S]{0,120}ten\s+blanks/i)
    ?? Math.min(3, maxP);
  const secB = findFirstPage(paperPages, /Section\s+B[\s\S]{0,120}ten\s+statements|36\.\s/i, partIII) ?? Math.min(partIII + 1, maxP);
  const secC = findFirstPage(paperPages, /Section\s+C[\s\S]{0,120}(?:2\s+passages|Passage\s+One)|Passage\s+One/i, secB) ?? Math.min(secB + 2, maxP);
  const partIV = findFirstPage(paperPages, /Part\s+(?:IV|4)\b[\s\S]{0,20}Translation|translate\s+a\s+passage/i, secC) ?? maxP;
  const keysPage = findFirstPage(paperPages, /(?:^|\n)\s*KEYS\s*(?:\n|$)/, partIV);
  const lastContentPage = keysPage && keysPage > partIV ? keysPage - 1 : maxP;
  const hasSharedNotice = paperPages.some((p) => /第三套.{0,20}听力|不再提供(?:独立)?听力|听力试题与第二套/.test(p.text));
  const hasListeningQuestions = paperPages.slice(0, partIII).some((p) => /\b25[.．]|\b22[.．]|\b15[.．]/.test(p.text) && /News\s+Report|Conversation\s+One|Section\s+A[\s\S]{0,80}news\s+reports/i.test(paperPages.slice(0, partIII).map((x) => x.text).join('\n')));

  return {
    writingPages: pageRange(1, 1, maxP),
    listeningPages: pageRange(1, Math.min(partIII, maxP), maxP),
    wordBankPages: pageRange(partIII, Math.min(secB, maxP), maxP),
    matchPages: pageRange(secB, Math.min(secC, maxP), maxP),
    carefulTransPages: pageRange(secC, lastContentPage, maxP),
    keysPage,
    hasSharedNotice,
    hasListeningQuestions,
  };
}

function detectAnswerRanges(ansPages: Array<{ page: number; text: string }>, maxA: number, independent: boolean) {
  const chunkPages = (a: number, b: number, size = 4): number[][] => {
    const all = pageRange(a, b, maxA);
    const out: number[][] = [];
    for (let i = 0; i < all.length; i += size) out.push(all.slice(i, i + size));
    return out;
  };
  const hasSummaryPage1 = /客观题答案速查|答案速查/.test(ansPages[0]?.text ?? '');
  const startPage = hasSummaryPage1 ? 2 : 1;

  if (!independent) {
    const readingStart = findFirstPage(ansPages, /Reading\s+Comprehension|选词填空|26[.．]\s/i, startPage)
      ?? startPage;
    const secCStart = findFirstPage(ansPages, /Section\s+C|Passage\s+One|46[.．]\s/i, readingStart + 1)
      ?? Math.min(maxA, readingStart + Math.max(2, Math.floor((maxA - readingStart) * 0.55)));
    return {
      summaryKeyPage: hasSummaryPage1 ? 1 : null,
      listenN: [] as number[],
      listenC: [] as number[],
      listenP: [] as number[],
      readingABChunks: chunkPages(readingStart, Math.min(maxA, secCStart), 4),
      readingCChunks: chunkPages(secCStart, maxA, 4),
    };
  }

  // Locate listening sections robustly across BOTH publisher styles:
  // Style A: "News Report One" / "Conversation One" / "Passage One"
  // Style B: "Section A" / "Section B" / "Section C" / "Questions 8 to 11" / "16. What..."
  const n1 = findFirstPage(ansPages, /News\s+Report\s+One|Questions\s+1\s+(?:and|to)\s+2|Part\s+II\b/i, startPage) ?? Math.min(maxA, startPage + 1);
  const c1 = findFirstPage(ansPages, /Conversation\s+One|Questions\s+8\s+to\s+11|Section\s+B\b|(?<=^|\n)\s*8[.．]\s/i, n1)
    ?? Math.min(maxA, n1 + 2);
  const p1 = findFirstPage(ansPages, /Passage\s+One|Questions\s+16\s+to\s+18|Section\s+C\b|(?<=^|\n)\s*16[.．]\s/i, c1)
    ?? Math.min(maxA, c1 + 2);
  const q22 = findFirstPage(ansPages, /Passage\s+Three|Questions\s+22\s+to\s+25|(?<=^|\n)\s*22[.．]\s/i, p1) ?? p1;
  // Reading MUST start at or after Q22!
  const readingStart = findFirstPage(ansPages, /Reading\s+Comprehension|选词填空|Part\s+III\b/i, q22)
    ?? findFirstPage(ansPages, /Section\s+A\b/i, q22)
    ?? findFirstPage(ansPages, /(?<=^|\n)\s*26[.．]\s/i, q22)
    ?? Math.min(maxA, q22 + 1);
  // Careful Reading MUST start after Reading starts!
  const secCStart = findFirstPage(ansPages, /Section\s+C\b|Passage\s+One|(?<=^|\n)\s*46[.．]\s/i, readingStart + 1)
    ?? Math.min(maxA, readingStart + Math.max(2, Math.floor((maxA - readingStart) * 0.55)));

  // Include boundary overlap of +1 page on listenN/C/P so split items are never missed!
  return {
    summaryKeyPage: hasSummaryPage1 ? 1 : null,
    listenN: pageRange(n1, Math.min(readingStart, c1), maxA),
    listenC: pageRange(c1, Math.min(readingStart, p1), maxA),
    listenP: pageRange(p1, Math.min(maxA, readingStart), maxA),
    readingABChunks: chunkPages(readingStart, Math.min(maxA, secCStart), 4),
    readingCChunks: chunkPages(secCStart, maxA, 4),
  };
}

function validateParsedPaper(paper: ParsedPaper, transcript: any | null): string[] {
  const errs: string[] = [];
  if (!paper.writing?.directions || paper.writing.directions.length < 30) errs.push('writing.directions too short');
  if (!paper.translation?.chinese || (paper.translation.chinese.match(/[\u4e00-\u9fff]/g)?.length ?? 0) < 40) {
    errs.push('translation.chinese too short');
  }
  const wb = paper.reading.wordBank;
  if (wb.wordBank.length !== 15) errs.push(`wordBank choices=${wb.wordBank.length} != 15`);
  const wbMap = new Map<string, string>();
  wb.wordBank.forEach((w, i) => {
    const m = /^([A-O])\)\s+([A-Za-z][A-Za-z-]*)$/.exec(w);
    if (!m || m[1] !== 'ABCDEFGHIJKLMNO'[i]) errs.push(`wordBank bad entry ${w}`);
    else wbMap.set(m[1], m[2]);
  });
  for (let n = 26; n <= 35; n++) {
    const cnt = wb.paragraphs.reduce((acc, p) => acc + p.split(`___${n}___`).length - 1, 0);
    if (cnt !== 1) errs.push(`wordBank blank ___${n}___ count=${cnt}`);
    const k = paper.answerKeys[n];
    if (!k || !wbMap.has(k)) errs.push(`wordBank key ${n}=${k} invalid`);
  }
  const pm = paper.reading.paragraphMatch;
  if (pm.paragraphs.length < 8) errs.push(`paragraphMatch paragraphs=${pm.paragraphs.length} < 8`);
  const labels = pm.paragraphs.map((p) => p.label);
  labels.forEach((l, i) => {
    if (l !== 'ABCDEFGHIJKLMNOPQRST'[i]) errs.push(`paragraphMatch label order at ${i}: ${l}`);
  });
  if (paper.reading.paragraphMatchItems.length !== 10) errs.push(`paragraphMatch items=${paper.reading.paragraphMatchItems.length}`);
  for (let n = 36; n <= 45; n++) {
    const k = paper.answerKeys[n];
    if (!k || !labels.includes(k)) errs.push(`paragraphMatch key ${n}=${k} not in labels`);
  }
  if (paper.reading.carefulReading.length !== 2) errs.push('carefulReading passages != 2');
  if (paper.reading.carefulReadingItems.length !== 10) errs.push(`carefulReading items=${paper.reading.carefulReadingItems.length}`);
  for (const it of paper.reading.carefulReadingItems) {
    if (it.options.length !== 4 || it.options.map((o) => o.key).sort().join('') !== 'ABCD') {
      errs.push(`carefulReading item ${it.printedNo} options invalid`);
    }
    const k = paper.answerKeys[it.printedNo];
    if (!k || !/^[A-D]$/.test(k)) errs.push(`carefulReading key ${it.printedNo}=${k} invalid`);
  }
  if (paper.hasIndependentListening) {
    if (paper.listening.length !== 25) errs.push(`listening items=${paper.listening.length} != 25`);
    for (let n = 1; n <= 25; n++) {
      const it = paper.listening.find((x) => x.printedNo === n);
      if (!it || it.options.length !== 4 || it.options.map((o) => o.key).sort().join('') !== 'ABCD') {
        errs.push(`listening item ${n} options invalid`);
      }
      const k = paper.answerKeys[n];
      if (!k || !/^[A-D]$/.test(k)) errs.push(`listening key ${n}=${k} invalid`);
    }
    if (!transcript || transcript.segments?.length !== 8) {
      errs.push('transcript segments != 8');
    } else {
      const expectedCounts = [2, 2, 3, 4, 4, 3, 3, 4];
      const seenMarkers = new Set<number>();
      transcript.segments.forEach((seg: any, i: number) => {
        try {
          const parsed = parseTranscriptLines(seg.lines);
          for (const l of parsed) for (const ev of l.evidenceFor) seenMarkers.add(ev);
        } catch (err) {
          errs.push(`transcript seg ${seg.segmentId}: ${(err as Error).message}`);
        }
        const firstNo = [1, 3, 5, 8, 12, 16, 19, 22][i];
        for (let qi = 0; qi < expectedCounts[i]; qi++) {
          const qText = transcript.spokenQuestions?.[String(firstNo + qi)];
          if (!qText || !qText.includes('?')) errs.push(`spokenQuestion ${firstNo + qi} missing/?`);
        }
      });
      for (let n = 1; n <= 25; n++) if (!seenMarkers.has(n)) errs.push(`missing evidence marker [${n}]`);
    }
  }
  return errs;
}

export interface IngestPaperResult {
  paperId: string;
  ok: boolean;
  independentListening: boolean;
  asrMatchPcts: string[];
  costUsd: number;
  allowanceUsd: number;
  calls: number;
  warnings: string[];
  errors: string[];
}

export async function ingestScannedPaper(paperId: string, root = path.resolve('data/sources')): Promise<IngestPaperResult> {
  const m = /^CET4-(20\d{2})-(0[1-9]|1[0-2])-([123])$/.exec(paperId);
  if (!m) throw new Error(`Invalid CET-4 paperId: ${paperId}`);
  const examYear = Number(m[1]);
  const mm = m[2];
  const month = Number(mm);
  const variant = Number(m[3]) as 1 | 2 | 3;
  const actualExamDate = KNOWN_CET4_DATES[`${examYear}-${mm}`] ?? `${examYear}-${mm}-15`;
  const sourceDir = path.join(root, paperId);
  const stats: CallStats = { costUsd: 0, allowanceUsd: 0, promptTokens: 0, completionTokens: 0, reasoningTokens: 0, calls: 0 };
  const warnings: string[] = [];

  // 1. Ensure assets exist locally
  const paperPdf = path.join(sourceDir, 'original-paper.pdf');
  const ansPdf = path.join(sourceDir, 'original-answers.pdf');
  const audioFile = path.join(sourceDir, 'full-track.m4a');
  if (!fs.existsSync(paperPdf) || !fs.existsSync(ansPdf)) {
    const fetched = fetchPaperFromWehuster(paperId, root);
    if (!fetched.paperPdf.ok || !fetched.answersPdf.ok) {
      return {
        paperId, ok: false, independentListening: false, asrMatchPcts: [],
        costUsd: 0, allowanceUsd: 0, calls: 0, warnings,
        errors: [`Download failed: paper=${fetched.paperPdf.ok} ans=${fetched.answersPdf.ok}`],
      };
    }
  }
  const hasAudio = fs.existsSync(audioFile);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `inkprep-scan-${paperId}-`));
  const pPngDir = path.join(tmpDir, 'paper-pages');
  const aPngDir = path.join(tmpDir, 'ans-pages');
  const pOcrTxt = path.join(tmpDir, 'paper-bi.txt');
  const aOcrTxt = path.join(tmpDir, 'ans-bi.txt');

  try {
    // 2. Render JPEGs (capped <=2200px) & run fast macOS Vision OCR for page mapping + cross-check
    execFileSync('swift', [RENDER_SWIFT, paperPdf, pPngDir, '2.0', 'jpg'], { stdio: ['ignore', 'ignore', 'pipe'] });
    execFileSync('swift', [RENDER_SWIFT, ansPdf, aPngDir, '2.0', 'jpg'], { stdio: ['ignore', 'ignore', 'pipe'] });
    execFileSync('swift', [OCR_BI_SWIFT, paperPdf, pOcrTxt, '1'], { stdio: ['ignore', 'ignore', 'pipe'] });
    execFileSync('swift', [OCR_BI_SWIFT, ansPdf, aOcrTxt, '1'], { stdio: ['ignore', 'ignore', 'pipe'] });

    const paperOcrPages = splitOcrPages(fs.readFileSync(pOcrTxt, 'utf8'));
    const ansOcrPages = splitOcrPages(fs.readFileSync(aOcrTxt, 'utf8'));
    const maxP = paperOcrPages.length;
    const maxA = ansOcrPages.length;

    const hasReadingSection = paperOcrPages.some((p) =>
      /Reading\s+Comprehension|Section\s+A[\s\S]{0,120}ten\s+blanks|Section\s+B[\s\S]{0,120}ten\s+statements|Passage\s+One/i.test(p.text),
    );
    if (!hasReadingSection) {
      return {
        paperId, ok: false, independentListening: false, asrMatchPcts: [],
        costUsd: 0, allowanceUsd: 0, calls: 0, warnings,
        errors: ['SKIP_PARTIAL_STUB: PDF contains no Reading Comprehension section (Writing+Translation only)'],
      };
    }

    const pRanges = detectPaperRanges(paperOcrPages, maxP);
    const independent = hasAudio && !pRanges.hasSharedNotice && pRanges.hasListeningQuestions;
    if (hasAudio && !independent) {
      warnings.push('Audio file present but paper PDF lacks independent listening; treating as reading-only');
    } else if (!hasAudio && !pRanges.hasSharedNotice && variant !== 3) {
      warnings.push('Upstream audio unavailable; treating as reading-only without fabricating listening');
    }
    const aRanges = detectAnswerRanges(ansOcrPages, maxA, independent);

    // 3. Extract Paper PDF sections in parallel via DeepSeek V4.1 Flash (high)
    const [a1, a2, a3, a4] = await Promise.all([
      callDeepSeekVision(
        pPngDir,
        independent ? pRanges.listeningPages : pRanges.writingPages,
        independent
          ? `Transcribe Part I Writing (directions verbatim) and ALL 25 Part II Listening Comprehension items (questions 1 to 25, options A, B, C, D verbatim). Ignore any Part III content.
Return JSON: { "writing": { "directions": "..." }, "listening": [{ "printedNo": 1, "options": [{ "key": "A", "text": "..." }, { "key": "B", "text": "..." }, { "key": "C", "text": "..." }, { "key": "D", "text": "..." }] }] }`
          : `Transcribe ONLY Part I Writing (directions verbatim). Ignore all other parts.
Return JSON: { "writing": { "directions": "..." }, "listening": [] }`,
        stats,
      ),
      callDeepSeekVision(
        pPngDir,
        pRanges.wordBankPages,
        `Transcribe ONLY Part III Reading Comprehension Section A (banked cloze passage with blanks 26 to 35, and 15 word-bank choices A to O). Ignore other sections.
Represent EVERY blank EXACTLY as ___26___, ___27___, ..., ___35___. Keep paragraph breaks as separate array elements.
Return JSON: { "paragraphs": ["..."], "wordBank": ["A) word1", "B) word2", "... up to O)"] }`,
        stats,
      ),
      callDeepSeekVision(
        pPngDir,
        pRanges.matchPages,
        `Transcribe ONLY Part III Reading Comprehension Section B (Long Reading Matching: passage title if printed, EVERY paragraph labeled A, B, C, ... verbatim, and ALL 10 statements numbered 36 to 45 verbatim). Keep any printed Chinese parenthetical glosses. Ignore Section A and Section C.
Return JSON: { "title": "...", "paragraphs": [{ "label": "A", "text": "..." }], "statements": [{ "printedNo": 36, "text": "..." }] }`,
        stats,
      ),
      callDeepSeekVision(
        pPngDir,
        pRanges.carefulTransPages,
        `Transcribe ONLY Part III Reading Comprehension Section C (Passage One + questions 46-50, Passage Two + questions 51-55) AND Part IV Translation (Chinese passage verbatim). Keep any printed Chinese parenthetical glosses inside English passages. Ignore Section B.
Return JSON: {
  "carefulReading": [
    { "passage": "One", "paragraphs": ["..."], "questions": [{ "printedNo": 46, "stem": "...", "options": [{ "key": "A", "text": "..." }, { "key": "B", "text": "..." }, { "key": "C", "text": "..." }, { "key": "D", "text": "..." }] }] },
    { "passage": "Two", "paragraphs": ["..."], "questions": [...] }
  ],
  "translation": { "directions": "...", "chinese": "exact Chinese passage verbatim, no line breaks inside sentences" }
}`,
        stats,
      ),
    ]);

    // 4. Extract Answer Keys + Listening Transcripts in parallel
    const listenCalls = independent
      ? [
          callDeepSeekVision(
            aPngDir,
            aRanges.listenN,
            `From these CET-4 answer/explanation pages, transcribe verbatim ONLY the English listening transcripts, spoken questions (ending with ?), official answer keys (A/B/C/D), and evidence markers [1]..[7] for News Report One (Q1-2), News Report Two (Q3-4), and News Report Three (Q5-7). Some publishers print markers as (2-1)/[2-1] or bold/underline — normalize them to [n] placed strictly at the start of the supporting sentence line, ensuring EVERY number 1..7 appears at least once. Ignore Chinese translations/explanations except to verify the answer letter.
Return JSON: { "answerKeys": { "1": "A", ..., "7": "D" }, "segments": [{ "key": "N1", "title": "News Report One", "lines": ["[1] ..."], "spokenQuestions": [{ "no": 1, "text": "...?" }] }, { "key": "N2", ... }, { "key": "N3", ... }] }`,
            stats,
          ),
          callDeepSeekVision(
            aPngDir,
            aRanges.listenC,
            `From these CET-4 answer/explanation pages, transcribe verbatim ONLY the English listening transcripts, spoken questions (ending with ?), official answer keys (A/B/C/D), and evidence markers [8]..[15] for Conversation One (Q8-11) and Conversation Two (Q12-15). Keep speaker prefixes M: / W: and normalize any (n-1)/[n-1] markers to [n] placed immediately after M: or W: on its line, ensuring EVERY number 8..15 appears at least once. Ignore Chinese explanations except to verify the answer letter.
Return JSON: { "answerKeys": { "8": "A", ..., "15": "D" }, "segments": [{ "key": "C1", "title": "Conversation One", "lines": ["W: ...", "M: [8] ..."], "spokenQuestions": [{ "no": 8, "text": "...?" }] }, { "key": "C2", ... }] }`,
            stats,
          ),
          callDeepSeekVision(
            aPngDir,
            aRanges.listenP,
            `From these CET-4 answer/explanation pages, transcribe verbatim ONLY the English listening transcripts, spoken questions (ending with ?), official answer keys (A/B/C/D), and evidence markers [16]..[25] for Passage One (Q16-18), Passage Two (Q19-21), and Passage Three (Q22-25). Normalize any (n-1)/[n-1] markers to [n] placed strictly at the start of its supporting sentence line, ensuring EVERY number 16..25 appears at least once. Ignore Chinese explanations except to verify the answer letter.
Return JSON: { "answerKeys": { "16": "A", ..., "25": "D" }, "segments": [{ "key": "P1", "title": "Passage One", "lines": ["[16] ..."], "spokenQuestions": [{ "no": 16, "text": "...?" }] }, { "key": "P2", ... }, { "key": "P3", ... }] }`,
            stats,
          ),
        ]
      : [];

    const readABPromises = aRanges.readingABChunks.map((chunk) =>
      callDeepSeekVision(
        aPngDir,
        chunk,
        `From these CET-4 answer/explanation pages, extract ANY official answer keys present on these pages for Reading Section A (Q26-35: letter A-O and target word) and Reading Section B (Q36-45: paragraph letter A-Z). Return ONLY keys actually shown on these pages (omit questions not on these pages).
Return JSON: { "answerKeys": { "26": "F" }, "wordBankWords": { "26": "impact" } }`,
        stats,
        4096,
      ),
    );
    const readCPromises = aRanges.readingCChunks.map((chunk) =>
      callDeepSeekVision(
        aPngDir,
        chunk,
        `From these CET-4 answer/explanation pages, extract ANY official answer keys present on these pages for Reading Section C (Q46-55: letter A-D). Return ONLY keys actually shown on these pages (omit questions not on these pages).
Return JSON: { "answerKeys": { "46": "A" } }`,
        stats,
        4096,
      ),
    );

    const [listenResults, readABResults, readCResults] = await Promise.all([
      Promise.all(listenCalls),
      Promise.all(readABPromises),
      Promise.all(readCPromises),
    ]);

    // Merge answer keys
    const answerKeys: Record<number, string> = {};
    for (const r of [...listenResults, ...readABResults, ...readCResults]) {
      for (const [k, v] of Object.entries(r?.answerKeys ?? {})) {
        const n = Number(k);
        const letter = String(v ?? '').trim().toUpperCase().replace(/[^A-Z]/g, '');
        if (!Number.isInteger(n) || n < 1 || n > 55 || !letter) continue;
        if (!independent && n <= 25) continue;
        answerKeys[n] = letter[0];
      }
    }

    // If answer PDF starts with a summary answer key table (e.g. 客观题答案速查), extract keys to cross-check/fill
    if (aRanges.summaryKeyPage) {
      const sGrid = await callDeepSeekVision(
        aPngDir,
        [aRanges.summaryKeyPage],
        `Read the official objective answer key summary table (客观题答案速查) on this page. Return JSON: { "answerKeys": { "1": "A", ... } }. Only include question numbers actually printed in the table.`,
        stats,
        2048,
      );
      for (const [k, v] of Object.entries(sGrid?.answerKeys ?? {})) {
        const n = Number(k);
        const letter = String(v ?? '').trim().toUpperCase().replace(/[^A-Z]/g, '');
        if (!Number.isInteger(n) || n < 1 || n > 55 || !letter || (!independent && n <= 25)) continue;
        answerKeys[n] = letter[0];
      }
    }

    // If paper PDF itself has a KEYS page, double-check/fill any missing key from it!
    if (pRanges.keysPage) {
      const kGrid = await callDeepSeekVision(
        pPngDir,
        [pRanges.keysPage],
        `Read the official KEYS answer table on this page. Return JSON: { "answerKeys": { "1": "A", ... } }. Only include numbers actually printed in the table.`,
        stats,
        2048,
      );
      for (const [k, v] of Object.entries(kGrid?.answerKeys ?? {})) {
        const n = Number(k);
        const letter = String(v ?? '').trim().toUpperCase().replace(/[^A-Z]/g, '');
        if (!Number.isInteger(n) || !letter || (!independent && n <= 25)) continue;
        answerKeys[n] = letter[0];
      }
    }

    // Cross-check keys against Vision OCR explanation prose (warn & fill missing)
    const visionKeys = extractVisionExplanationKeys(ansOcrPages);
    const keyDiffs: string[] = [];
    for (let n = independent ? 1 : 26; n <= 55; n++) {
      if (!answerKeys[n] && visionKeys[String(n)]) {
        answerKeys[n] = visionKeys[String(n)];
        warnings.push(`Filled missing key ${n}=${answerKeys[n]} from Vision OCR`);
      } else if (answerKeys[n] && visionKeys[String(n)] && answerKeys[n] !== visionKeys[String(n)]) {
        keyDiffs.push(`Q${n}: ds=${answerKeys[n]} vision=${visionKeys[String(n)]}`);
      }
    }
    // Targeted auto-repair for ANY still-missing answer key (e.g., boundary page misses)
    const missingKeyNos: number[] = [];
    for (let n = independent ? 1 : 26; n <= 55; n++) if (!answerKeys[n]) missingKeyNos.push(n);
    if (missingKeyNos.length) {
      const scanPages = [...aRanges.readingABChunks.flat(), ...aRanges.readingCChunks.flat()];
      const minReadPage = scanPages.length ? Math.min(...scanPages) : 1;
      const uniqueScan = pageRange(minReadPage, maxA, maxA);
      const chunks: number[][] = [];
      for (let i = 0; i < uniqueScan.length; i += 6) chunks.push(uniqueScan.slice(i, i + 6));
      for (const ch of chunks) {
        const stillMissing = missingKeyNos.filter((n) => !answerKeys[n]);
        if (!stillMissing.length) break;
        const fix = await callDeepSeekVision(
          aPngDir,
          ch,
          `Find ONLY the official answer keys for question number(s): ${stillMissing.join(', ')}. Look closely at headings, tables, or explanations on these pages. Return JSON: { "answerKeys": { "${stillMissing[0]}": "LETTER" } }. Omit any question not shown on these pages.`,
          stats,
          2048,
        );
        for (const [k, v] of Object.entries(fix?.answerKeys ?? {})) {
          const n = Number(k);
          const letter = String(v ?? '').trim().toUpperCase().replace(/[^A-Z]/g, '');
          if (stillMissing.includes(n) && letter) {
            answerKeys[n] = letter[0];
            warnings.push(`Recovered missing key Q${n}=${letter[0]} via targeted retry`);
          }
        }
      }
    }
    if (keyDiffs.length) warnings.push(`Vision key prose diffs (${keyDiffs.length}): ${keyDiffs.slice(0, 8).join(', ')}`);

    // Assemble ParsedPaper
    const wDir = String(a1?.writing?.directions ?? '').replace(/\s+/g, ' ').trim();
    const wc = /at least\s+(\d+)\s+words?\s+but\s+no(?:t)? more than\s+(\d+)\s+words?/i.exec(wDir);
    const listeningItems: ParsedQuestion[] = independent
      ? (a1?.listening ?? []).map((it: any) => {
          const printedNo = Number(it.printedNo);
          return {
            printedNo,
            stem: '',
            options: normalizeMcqOptions(it.options ?? [], printedNo, warnings),
            sourceLocator: `original-paper.pdf#p1-p${Math.max(...pRanges.listeningPages)}`,
          };
        }).sort((x: ParsedQuestion, y: ParsedQuestion) => x.printedNo - y.printedNo)
      : [];

    const wbBank = (a2?.wordBank ?? []).map((w: string, idx: number) => normWordBankChoice(String(w), idx));
    const wbParas = (a2?.paragraphs ?? []).map((p: string) => String(p).replace(/\s+/g, ' ').trim());
    const pmParas = makeParsedParagraphs((a3?.paragraphs ?? []), 'P');
    const pmItems: ParsedQuestion[] = (a3?.statements ?? []).map((s: any) => ({
      printedNo: Number(s.printedNo),
      stem: String(s.text ?? '').replace(/\s+/g, ' ').trim(),
      options: [],
      sourceLocator: `original-paper.pdf#p${pRanges.matchPages[0]}-p${pRanges.matchPages[pRanges.matchPages.length - 1]}`,
    })).sort((x: ParsedQuestion, y: ParsedQuestion) => x.printedNo - y.printedNo);

    const crPassagesRaw: any[] = a4?.carefulReading ?? [];
    const crPassages = crPassagesRaw.slice(0, 2).map((cp: any, idx: number) => ({
      materialId: `${paperId}-C${idx + 1}`,
      sourceLocator: `original-paper.pdf#p${pRanges.carefulTransPages[0]}-p${pRanges.carefulTransPages[pRanges.carefulTransPages.length - 1]}`,
      title: `${examYear}年${month}月四级${VARIANT_CN[variant]} · Section C 仔细阅读 Passage ${idx === 0 ? 'One' : 'Two'}`,
      paragraphs: makeParsedParagraphs((cp.paragraphs ?? []).map((txt: string) => ({ text: String(txt) })), 'P'),
    }));
    const crItems: ParsedQuestion[] = crPassagesRaw.slice(0, 2).flatMap((cp: any) =>
      (cp.questions ?? []).map((q: any) => {
        const printedNo = Number(q.printedNo);
        return {
          printedNo,
          stem: String(q.stem ?? '').replace(/\s+/g, ' ').trim(),
          options: normalizeMcqOptions(q.options ?? [], printedNo, warnings),
          sourceLocator: `original-paper.pdf#p${pRanges.carefulTransPages[0]}-p${pRanges.carefulTransPages[pRanges.carefulTransPages.length - 1]}`,
        };
      }),
    ).sort((x: ParsedQuestion, y: ParsedQuestion) => x.printedNo - y.printedNo);

    const parsedPaper: ParsedPaper = {
      paperId,
      exam: 'CET4',
      examYear,
      month,
      variant,
      actualExamDate,
      pageCount: maxP,
      hasIndependentListening: independent,
      writing: {
        itemId: `${paperId}-0W`,
        materialId: `${paperId}-W`,
        type: 'cet_essay',
        sourceLocator: 'original-paper.pdf#p1',
        title: `${examYear}年${month}月大学英语四级${VARIANT_CN[variant]} · Part I Writing`,
        directions: wDir,
        requiredPoints: [],
        wordCountMin: wc ? Number(wc[1]) : 120,
        wordCountMax: wc ? Number(wc[2]) : 180,
        transcriptionState: 'draft',
        keyState: 'draft',
        evidenceState: 'draft',
        missingFields: ['required_points', 'reference_essay'],
      },
      listening: listeningItems,
      reading: {
        wordBank: {
          materialId: `${paperId}-A`,
          sourceLocator: `original-paper.pdf#p${pRanges.wordBankPages[0]}-p${pRanges.wordBankPages[pRanges.wordBankPages.length - 1]}`,
          title: `${examYear}年${month}月四级${VARIANT_CN[variant]} · Section A 选词填空`,
          paragraphs: wbParas,
          wordBank: wbBank,
        },
        wordBankItems: Array.from({ length: 10 }, (_, i) => ({
          printedNo: 26 + i,
          sourceLocator: `original-paper.pdf#p${pRanges.wordBankPages[0]}-p${pRanges.wordBankPages[pRanges.wordBankPages.length - 1]}`,
        })),
        paragraphMatch: {
          materialId: `${paperId}-B`,
          sourceLocator: `original-paper.pdf#p${pRanges.matchPages[0]}-p${pRanges.matchPages[pRanges.matchPages.length - 1]}`,
          title: `${examYear}年${month}月四级${VARIANT_CN[variant]} · Section B 段落匹配${a3?.title ? ` · ${String(a3.title).trim()}` : ''}`,
          paragraphs: pmParas,
        },
        paragraphMatchItems: pmItems,
        carefulReading: crPassages,
        carefulReadingItems: crItems,
      },
      translation: {
        itemId: `${paperId}-0T`,
        materialId: `${paperId}-T`,
        type: 'zh_en',
        sourceLocator: `original-paper.pdf#p${pRanges.carefulTransPages[pRanges.carefulTransPages.length - 1]}`,
        title: `${examYear}年${month}月四级${VARIANT_CN[variant]} · Part IV Translation`,
        chinese: String(a4?.translation?.chinese ?? '').replace(/\s+/g, '').trim(),
        requiredInfoUnits: [],
        transcriptionState: 'draft',
        keyState: 'draft',
        evidenceState: 'draft',
        missingFields: ['required_info_units', 'reference_translation'],
      },
      answerKeys,
    };

    // Assemble Listening Transcript
    let transcriptObj: any = null;
    if (independent) {
      const segKeys = ['N1', 'N2', 'N3', 'C1', 'C2', 'P1', 'P2', 'P3'] as const;
      const segMeta: Record<string, { title: string; type: 'listen_news' | 'listen_conversation' | 'listen_passage' }> = {
        N1: { title: 'News Report One', type: 'listen_news' },
        N2: { title: 'News Report Two', type: 'listen_news' },
        N3: { title: 'News Report Three', type: 'listen_news' },
        C1: { title: 'Conversation One', type: 'listen_conversation' },
        C2: { title: 'Conversation Two', type: 'listen_conversation' },
        P1: { title: 'Passage One', type: 'listen_passage' },
        P2: { title: 'Passage Two', type: 'listen_passage' },
        P3: { title: 'Passage Three', type: 'listen_passage' },
      };
      const allRawSegs = listenResults.flatMap((r) => r?.segments ?? []);
      const spokenQuestions: Record<string, string> = {};
      const segments = segKeys.map((key) => {
        const src = allRawSegs.find((s: any) => String(s?.key ?? '').toUpperCase() === key);
        for (const q of src?.spokenQuestions ?? []) {
          const no = Number(q.no);
          if (Number.isInteger(no) && no >= 1 && no <= 25 && q.text) {
            spokenQuestions[String(no)] = String(q.text).replace(/\s+/g, ' ').trim();
          }
        }
        return {
          segmentId: `${paperId}-SEG-${key}`,
          title: segMeta[key].title,
          type: segMeta[key].type,
          initialDirection: segMeta[key].title,
          lines: (src?.lines ?? []).map((l: string) => normalizeTranscriptLine(String(l))).filter(Boolean),
        };
      });
      transcriptObj = {
        paperId,
        reviewState: 'draft' as const,
        sourceNote: `Extracted from scanned original-answers.pdf via ${MODEL} (reasoning_effort=${REASONING_EFFORT}); pending human listening review`,
        segments,
        spokenQuestions,
      };
    }

    const structErrs = validateParsedPaper(parsedPaper, transcriptObj);
    if (structErrs.length) {
      return {
        paperId, ok: false, independentListening: independent, asrMatchPcts: [],
        costUsd: Number(stats.costUsd.toFixed(5)), allowanceUsd: Number(stats.allowanceUsd.toFixed(5)),
        calls: stats.calls, warnings, errors: structErrs,
      };
    }

    // Write derived files
    fs.writeFileSync(path.join(sourceDir, 'parsed-paper.json'), JSON.stringify(parsedPaper, null, 2) + '\n');
    let asrMatchPcts: string[] = [];
    if (independent && transcriptObj) {
      fs.writeFileSync(path.join(sourceDir, 'listening-transcript.json'), JSON.stringify(transcriptObj, null, 2) + '\n');
      const aligned = alignPaperAudio(paperId, sourceDir);
      fs.writeFileSync(path.join(sourceDir, 'audio-alignment.json'), JSON.stringify(aligned, null, 2) + '\n');
      asrMatchPcts = (aligned.segments as any[]).map((s) => `${s.segmentId.split('-').pop()}:${s.asrMatchPct ?? 'na'}%`);
      const lowSegs = (aligned.segments as any[]).filter((s) => s.asrMatchPct !== null && s.asrMatchPct < 85);
      if (lowSegs.length) {
        warnings.push(`Low ASR match segments: ${lowSegs.map((s) => `${s.segmentId.split('-').pop()}=${s.asrMatchPct}%`).join(', ')}`);
      }
    }

    // Build & verify corpus.json
    const meta = {
      id: paperId,
      year: examYear,
      mm,
      variant,
      slug: `${examYear}_${mm}_${variant}`,
      hasAudio: hasAudio && independent,
      hasListening: hasAudio && independent,
    };
    const corpus = buildCorpusForPaper(meta, root);
    fs.writeFileSync(path.join(sourceDir, 'corpus.json'), JSON.stringify(corpus, null, 2) + '\n');
    const verify = verifyPaper(paperId, root);

    fs.writeFileSync(
      path.join(sourceDir, 'audit-report.json'),
      JSON.stringify({ paperId, model: MODEL, reasoningEffort: REASONING_EFFORT, independent, stats, warnings, asrMatchPcts, verify }, null, 2) + '\n',
    );

    return {
      paperId,
      ok: verify.errors.length === 0,
      independentListening: independent,
      asrMatchPcts,
      costUsd: Number(stats.costUsd.toFixed(5)),
      allowanceUsd: Number(stats.allowanceUsd.toFixed(5)),
      calls: stats.calls,
      warnings,
      errors: verify.errors,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('ingest-scanned-paper.ts');
if (isMain) {
  void (async () => {
    const argv = process.argv.slice(2);
    const ids: string[] = [];
    let concurrency = 2;
    let skipExisting = false;
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a === '--paper') {
        for (const p of (argv[++i] ?? '').split(',')) if (p.trim()) ids.push(p.trim());
      } else if (a === '--concurrency') {
        concurrency = Math.max(1, Math.min(4, Number(argv[++i]) || 2));
      } else if (a === '--skip-existing') {
        skipExisting = true;
      } else if (a && !a.startsWith('-')) {
        ids.push(a);
      }
    }
    if (!ids.length) throw new Error('Usage: tsx server/scripts/corpus/ingest-scanned-paper.ts --paper <id1,id2,...> [--concurrency 2] [--skip-existing]');

    const root = path.resolve('data/sources');
    const queue = [...ids];
    const results: IngestPaperResult[] = [];

    const worker = async () => {
      while (queue.length) {
        const paperId = queue.shift()!;
        if (skipExisting && fs.existsSync(path.join(root, paperId, 'corpus.json'))) {
          const check = verifyPaper(paperId, root);
          if (check.errors.length === 0) {
            console.log(`[SKIP] ${paperId} already verified`);
            results.push({ paperId, ok: true, independentListening: fs.existsSync(path.join(root, paperId, 'full-track.m4a')), asrMatchPcts: [], costUsd: 0, allowanceUsd: 0, calls: 0, warnings: ['skipped existing'], errors: [] });
            continue;
          }
        }
        console.log(`[START] ${paperId}`);
        const t0 = Date.now();
        try {
          const res = await ingestScannedPaper(paperId, root);
          console.log(`[${res.ok ? 'OK' : 'FAIL'}] ${paperId} (${Math.round((Date.now() - t0) / 1000)}s, $${res.costUsd}, indep=${res.independentListening}) errs=${res.errors.length} warns=${res.warnings.length}${res.asrMatchPcts.length ? ' asr=' + res.asrMatchPcts.join(',') : ''}`);
          if (res.errors.length) console.log(`  ERRORS(${paperId}): ${res.errors.join(' | ')}`);
          results.push(res);
        } catch (err) {
          const msg = (err as Error).message;
          console.log(`[ERROR] ${paperId} (${Math.round((Date.now() - t0) / 1000)}s): ${msg}`);
          results.push({ paperId, ok: false, independentListening: false, asrMatchPcts: [], costUsd: 0, allowanceUsd: 0, calls: 0, warnings: [], errors: [msg] });
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
    const summary = {
      ok: results.every((r) => r.ok),
      total: results.length,
      passed: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).map((r) => r.paperId),
      totalCostUsd: Number(results.reduce((n, r) => n + r.costUsd, 0).toFixed(4)),
      totalAllowanceUsd: Number(results.reduce((n, r) => n + r.allowanceUsd, 0).toFixed(4)),
    };
    console.log('\n=== WAVE SUMMARY ===');
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.ok) process.exitCode = 1;
  })().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
