import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { groupLayoutRows, loadPaperLayout } from './parse-paper.js';
import type { LayoutPage, PaperId } from './types.js';

const PAPER_IDS: PaperId[] = [
  'CET4-2025-06-1',
  'CET4-2025-06-2',
  'CET4-2025-06-3',
  'CET4-2025-12-2',
  'CET4-2025-12-3',
];

const EXPECTED_SEGMENT_SUFFIXES = ['N1', 'N2', 'N3', 'C1', 'C2', 'P1', 'P2', 'P3'];
const EXPECTED_SEGMENT_COUNTS = [2, 2, 3, 4, 4, 3, 3, 4];

function sha256File(file: string) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function normalize(text: string) {
  return text.replace(/\s+/g, '');
}

function probeAfinfoMs(file: string): number | null {
  try {
    const out = execFileSync('afinfo', [file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /estimated duration:\s*([\d.]+)\s*sec/i.exec(out);
    return m ? Math.round(Number(m[1]) * 1000) : null;
  } catch {
    return null;
  }
}

interface CheckResult {
  paperId: string;
  checks: string[];
  errors: string[];
}

function verifyIndependentListening(
  paper: any,
  sourceDir: string,
  sourceNorm: string | null,
  res: CheckResult,
) {
  const listening = paper.listening;
  if (listening.status !== 'independent_track') throw new Error('status is not independent_track');
  if (!listening.audio || typeof listening.audio !== 'object') throw new Error('audio metadata missing');
  const audio = listening.audio;
  const audioFile = path.join(sourceDir, 'full-track.m4a');
  if (!fs.existsSync(audioFile)) throw new Error('full-track.m4a missing');
  if (sha256File(audioFile) !== audio.sha256) throw new Error('audio sha256 mismatch');
  if (fs.statSync(audioFile).size !== audio.bytes) throw new Error('audio bytes mismatch');
  const magic = fs.readFileSync(audioFile).subarray(4, 12).toString('ascii');
  if (!magic.startsWith('ftyp')) throw new Error('audio is not ISO BMFF/M4A container');
  if (!(audio.durationMs > 0) || !Number.isInteger(audio.durationMs)) throw new Error('invalid audio duration');
  if (!(audio.stopWritingCandidateMs > 0 && audio.stopWritingCandidateMs <= audio.durationMs)) {
    throw new Error('invalid stopWritingCandidateMs');
  }
  if (audio.stopWritingAtMs !== null || audio.stopWritingVerified !== false || audio.reviewState !== 'draft') {
    throw new Error('audio must not claim verified stop-writing/review');
  }
  const probed = probeAfinfoMs(audioFile);
  if (probed !== null && Math.abs(probed - audio.durationMs) > 100) {
    throw new Error(`audio duration ${audio.durationMs} does not match afinfo ${probed}`);
  }

  if (!Array.isArray(listening.segments) || listening.segments.length !== 8) throw new Error('expected 8 listening segments');
  if (!Array.isArray(listening.items) || listening.items.length !== 25) throw new Error('expected 25 listening items');

  const cueIds = new Set<string>();
  const segById = new Map<string, any>();
  const questionCueById = new Map<string, { segId: string; cue: any }>();
  let prevEnd = 0;
  let totalQuestionCues = 0;
  for (let i = 0; i < 8; i++) {
    const s = listening.segments[i];
    const suffix = EXPECTED_SEGMENT_SUFFIXES[i];
    const expectedId = `${paper.paperId}-SEG-${suffix}`;
    if (s.segmentId !== expectedId) throw new Error(`segment ${i} id ${s.segmentId} != ${expectedId}`);
    if (s.timingSource !== 'auto_aligned' || s.reviewState !== 'draft') throw new Error(`${s.segmentId}: not draft auto_aligned`);
    if (!Number.isInteger(s.startMs) || !Number.isInteger(s.endMs) || s.endMs <= s.startMs) throw new Error(`${s.segmentId}: invalid bounds`);
    if (s.startMs !== prevEnd) throw new Error(`${s.segmentId}: non-contiguous start ${s.startMs} != ${prevEnd}`);
    if (s.endMs > audio.durationMs) throw new Error(`${s.segmentId}: end exceeds audio duration`);
    prevEnd = s.endMs;
    segById.set(s.segmentId, s);
    if (!Array.isArray(s.cues) || s.cues.length < 4) throw new Error(`${s.segmentId}: missing cues`);
    let cPrev = s.startMs;
    let qCues = 0;
    for (const c of s.cues) {
      if (cueIds.has(c.id)) throw new Error(`duplicate cue id ${c.id}`);
      cueIds.add(c.id);
      if (!['direction', 'utterance', 'question', 'silence'].includes(c.kind)) throw new Error(`bad cue kind ${c.kind}`);
      if (!Array.isArray(c.rangeMs) || c.rangeMs.length !== 2) throw new Error(`bad cue range ${c.id}`);
      const [a, b] = c.rangeMs;
      if (!Number.isInteger(a) || !Number.isInteger(b) || b <= a) throw new Error(`invalid cue interval ${c.id}`);
      if (a < cPrev || b > s.endMs) throw new Error(`cue ${c.id} out of order/bounds (${a}-${b})`);
      cPrev = b;
      if (c.kind === 'question') {
        qCues++;
        totalQuestionCues++;
        if (!c.text || !c.text.trim()) throw new Error(`empty question cue ${c.id}`);
        questionCueById.set(c.id, { segId: s.segmentId, cue: c });
      }
      if (c.kind === 'utterance' && (!c.text || !c.text.trim())) throw new Error(`empty utterance cue ${c.id}`);
    }
    if (qCues !== EXPECTED_SEGMENT_COUNTS[i]) throw new Error(`${s.segmentId}: expected ${EXPECTED_SEGMENT_COUNTS[i]} question cues, got ${qCues}`);
    if (!s.cues.some((c: any) => c.kind === 'direction')) throw new Error(`${s.segmentId}: missing direction cue`);
  }
  if (prevEnd !== audio.stopWritingCandidateMs) throw new Error('last segment end != stopWritingCandidateMs');
  if (totalQuestionCues !== 25) throw new Error(`expected 25 question cues, got ${totalQuestionCues}`);

  const parsedListening = new Map<number, { options: Array<{ key: string; text: string }> }>();
  // Re-read PDF-derived option text from corpus payload only; source text is checked below against PDF layout.
  for (const it of listening.items) {
    const no = Number(it.printedNo);
    if (!Number.isInteger(no) || no < 1 || no > 25) throw new Error(`bad listening printedNo ${it.printedNo}`);
    if (it.itemId !== `${paper.paperId}-${String(no).padStart(2, '0')}`) throw new Error(`bad itemId ${it.itemId}`);
    if (it.transcriptionState !== 'draft' || it.keyState !== 'draft' || it.evidenceState !== 'draft') {
      throw new Error(`${it.itemId}: listening states must be draft`);
    }
    if (it.audioMapping !== 'verify_listed') throw new Error(`${it.itemId}: audioMapping must be verify_listed`);
    if (!it.payload) throw new Error(`${it.itemId}: payload missing`);
    const p = it.payload;
    if (p.printedNo !== no) throw new Error(`${it.itemId}: payload printedNo mismatch`);
    if (!it.segmentId || !segById.has(it.segmentId)) throw new Error(`${it.itemId}: segment missing`);
    if (!p.spokenQuestion || !p.spokenQuestion.includes('?')) throw new Error(`${it.itemId}: spokenQuestion missing`);
    if (!Array.isArray(p.options) || p.options.length !== 4) throw new Error(`${it.itemId}: expected 4 options`);
    const keys = p.options.map((o: any) => o.key).sort().join('');
    if (keys !== 'ABCD') throw new Error(`${it.itemId}: option keys ${keys}`);
    for (const o of p.options) {
      if (!o.text || o.text.length < 2) throw new Error(`${it.itemId}: empty option ${o.key}`);
      if (sourceNorm !== null && !sourceNorm.includes(normalize(o.text))) throw new Error(`${it.itemId}: option ${o.key} not verbatim in PDF`);
    }
    if (!p.answerKey || !p.options.some((o: any) => o.key === p.answerKey)) throw new Error(`${it.itemId}: bad answerKey`);
    if (!Array.isArray(p.evidenceCueIds) || p.evidenceCueIds.length === 0) throw new Error(`${it.itemId}: evidenceCueIds missing`);
    const seg = segById.get(it.segmentId);
    for (const cid of p.evidenceCueIds) {
      const cue = seg.cues.find((c: any) => c.id === cid);
      if (!cue || cue.kind !== 'utterance') throw new Error(`${it.itemId}: evidence cue ${cid} not utterance in segment`);
    }
    if (!p.evidenceExcerpt || !p.evidenceExcerpt.trim()) throw new Error(`${it.itemId}: evidenceExcerpt missing`);
    const qCueInfo = questionCueById.get(p.spokenCueId);
    if (!qCueInfo) throw new Error(`${it.itemId}: spokenCueId not found`);
    if (qCueInfo.segId !== it.segmentId) throw new Error(`${it.itemId}: spoken question cue in other segment`);
    if (qCueInfo.cue.text !== p.spokenQuestion) throw new Error(`${it.itemId}: spokenQuestion != question cue text`);
    if (!seg.questionNumbers.includes(no)) throw new Error(`${it.itemId}: segment questionNumbers missing ${no}`);
    if (paper.answerKeys[String(no)] !== p.answerKey) throw new Error(`${it.itemId}: answerKeys mismatch`);
    parsedListening.set(no, p);
  }
  for (let no = 1; no <= 25; no++) if (!parsedListening.has(no)) throw new Error(`listening item ${no} missing`);
  res.checks.push(
    sourceNorm !== null
      ? 'independent listening: audio hash/duration, 8 segments, 25 questions/evidence cues, verbatim options'
      : 'independent listening (scanned VLM): audio hash/duration, 8 segments, 25 questions/evidence cues, structural checks',
  );
}

function verifySharedListening(paper: any, sourceDir: string, res: CheckResult) {
  const listening = paper.listening;
  if (listening.status !== 'shared_no_independent_track') throw new Error('expected shared_no_independent_track');
  if (listening.audio !== null) throw new Error('shared listening set must not carry audio');
  if (Array.isArray(listening.segments) && listening.segments.length > 0) throw new Error('shared listening set must not carry segments/cues');
  if (fs.existsSync(path.join(sourceDir, 'full-track.m4a'))) throw new Error('shared listening set unexpectedly has full-track.m4a');
  if (!listening.note || !listening.note.includes('未猜测')) throw new Error('shared listening note missing no-guess statement');
  if (!Array.isArray(listening.items) || listening.items.length !== 25) throw new Error('expected 25 pending listening items');
  for (let no = 1; no <= 25; no++) {
    const it = listening.items.find((x: any) => x.printedNo === no);
    if (!it) throw new Error(`pending listening item ${no} missing`);
    if (it.transcriptionState !== 'pending' || it.keyState !== 'pending' || it.evidenceState !== 'pending') {
      throw new Error(`listening ${no}: shared set item must stay pending`);
    }
    if (it.audioMapping !== 'verify_shared_or_missing') throw new Error(`listening ${no}: audioMapping must be verify_shared_or_missing`);
    if (it.payload !== null) throw new Error(`listening ${no}: shared set must not fabricate payload/options`);
    if (paper.answerKeys[String(no)]) throw new Error(`listening ${no}: shared set must not carry guessed answer key`);
  }
  const audioSource = paper.sources.find((s: any) => s.role === 'listening_audio');
  if (!audioSource || audioSource.type !== 'listening_audio_unavailable') {
    throw new Error('shared set missing upstream audio-unavailable provenance');
  }
  if (fs.existsSync(path.join(sourceDir, 'paper-layout.json'))) {
    const layoutText = normalize(
      (JSON.parse(fs.readFileSync(path.join(sourceDir, 'paper-layout.json'), 'utf8')) as LayoutPage[])
        .map((p) => p.lines.map((l) => l.text).join(' '))
        .join(' '),
    );
    if (layoutText && (!layoutText.includes('第三套') || !layoutText.includes('听力'))) {
      throw new Error('paper PDF does not contain the third-set no-listening statement');
    }
  } else if (!fs.existsSync(path.join(sourceDir, 'parsed-paper.json'))) {
    throw new Error('shared set missing paper-layout.json and parsed-paper.json');
  }
  res.checks.push('shared listening: no invented transcript/options/keys, pending verify_shared_or_missing');
}

function checkTextInSource(sourceNorm: string | null, label: string, text: string, errors: string[]) {
  if (!text || !text.trim()) errors.push(`${label}: empty text`);
  else if (sourceNorm !== null && !sourceNorm.includes(normalize(text))) errors.push(`${label}: text not verbatim in PDF layout`);
}

function verifyStaticReading(paper: any, sourceNorm: string | null, res: CheckResult) {
  // Writing
  const w = paper.writing;
  if (!w.item || w.item.itemId !== `${paper.paperId}-0W`) throw new Error('writing item missing');
  if (!w.material || w.material.materialId !== `${paper.paperId}-W`) throw new Error('writing material missing');
  if (w.item.type !== 'cet_essay' || w.item.transcriptionState !== 'draft' || w.item.keyState !== 'draft') throw new Error('writing state wrong');
  if (!w.item.payload || !w.item.payload.directions) throw new Error('writing payload missing');
  checkTextInSource(sourceNorm, 'writing.directions', w.item.payload.directions, res.errors);

  // Translation
  const t = paper.translation;
  if (!t.item || t.item.itemId !== `${paper.paperId}-0T`) throw new Error('translation item missing');
  if (!t.material || t.material.materialId !== `${paper.paperId}-T`) throw new Error('translation material missing');
  if (t.item.type !== 'zh_en' || t.item.transcriptionState !== 'draft') throw new Error('translation state wrong');
  if (!t.item.payload || !t.item.payload.chinese || t.item.payload.chinese.length < 20) throw new Error('translation chinese missing');
  checkTextInSource(sourceNorm, 'translation.chinese', t.item.payload.chinese, res.errors);

  // Word bank
  const wb = paper.reading.wordBank;
  if (wb.items.length !== 10) throw new Error('word bank items != 10');
  if (!Array.isArray(wb.wordBank) || wb.wordBank.length !== 15) throw new Error('word bank words != 15');
  const bankMap = new Map<string, string>();
  wb.wordBank.forEach((line: string, i: number) => {
    const m = /^([A-O])\)\s+([A-Za-z][A-Za-z-]*)$/.exec(line);
    if (!m || m[1] !== 'ABCDEFGHIJKLMNO'[i]) throw new Error(`bad word bank entry ${line}`);
    bankMap.set(m[1], m[2]);
    checkTextInSource(sourceNorm, `wordBank.${m[1]}`, m[2], res.errors);
  });
  for (const p of wb.paragraphs) checkTextInSource(sourceNorm, 'wordBank.paragraph', p, res.errors);
  for (let no = 26; no <= 35; no++) {
    const marker = `___${no}___`;
    const count = wb.paragraphs.reduce((n: number, p: string) => n + p.split(marker).length - 1, 0);
    if (count !== 1) throw new Error(`blank ${no} occurs ${count} times in word bank passage`);
    const it = wb.items.find((x: any) => x.printedNo === no);
    if (!it) throw new Error(`word bank item ${no} missing`);
    if (it.transcriptionState !== 'draft' || it.keyState !== 'draft' || it.evidenceState !== 'draft') throw new Error(`word bank ${no} state`);
    const key = paper.answerKeys[String(no)];
    if (!key || !bankMap.has(key)) throw new Error(`word bank ${no} key invalid`);
    if (it.payload.answerKey !== key) throw new Error(`word bank ${no} payload key mismatch`);
    if (it.payload.targetWord !== bankMap.get(key)) throw new Error(`word bank ${no} targetWord mismatch`);
  }
  res.checks.push('word bank: 15 options, 10 blanks/keys, passage verbatim');

  // Paragraph matching
  const pm = paper.reading.paragraphMatch;
  if (pm.items.length !== 10) throw new Error('paragraph match items != 10');
  if (pm.paragraphs.length < 10) throw new Error('paragraph match paragraphs < 10');
  const labels = pm.paragraphs.map((p: any) => p.label);
  labels.forEach((label: string, i: number) => {
    if (label !== 'ABCDEFGHIJKLMNOPQRST'[i]) throw new Error(`paragraph label order wrong at ${i}: ${label}`);
  });
  for (const para of pm.paragraphs) {
    if (!para.sentences.length) throw new Error(`paragraph ${para.id} empty`);
    const text = para.sentences.map((s: any) => s.text).join(' ');
    if (!text.trim()) throw new Error(`paragraph ${para.id} text empty`);
    checkTextInSource(sourceNorm, `paragraphMatch.${para.id}`, text, res.errors);
  }
  for (let no = 36; no <= 45; no++) {
    const it = pm.items.find((x: any) => x.printedNo === no);
    if (!it) throw new Error(`paragraph match item ${no} missing`);
    if (!it.payload.stem) throw new Error(`paragraph match ${no} stem empty`);
    checkTextInSource(sourceNorm, `paragraphMatch.stem.${no}`, it.payload.stem, res.errors);
    const key = paper.answerKeys[String(no)];
    if (!key || !labels.includes(key)) throw new Error(`paragraph match ${no} key invalid`);
    if (it.payload.answerKey !== key) throw new Error(`paragraph match ${no} payload key mismatch`);
    if (it.transcriptionState !== 'draft' || it.keyState !== 'draft' || it.evidenceState !== 'draft') throw new Error(`paragraph match ${no} state`);
  }
  res.checks.push(`paragraph match: ${pm.paragraphs.length} passages, 10 stems/keys, verbatim`);

  // Careful reading
  const cr = paper.reading.carefulReading;
  if (!Array.isArray(cr) || cr.length !== 2) throw new Error('careful reading expected 2 passages');
  const crItems = cr.flatMap((m: any) => m.items);
  if (crItems.length !== 10) throw new Error('careful reading items != 10');
  cr.forEach((m: any, idx: number) => {
    if (m.type !== 'cet_reading') throw new Error('careful reading material type');
    if (m.materialId !== `${paper.paperId}-C${idx + 1}`) throw new Error('careful reading material id');
    for (const para of m.paragraphs) {
      const text = para.sentences.map((s: any) => s.text).join(' ');
      if (!text.trim()) throw new Error(`careful reading ${m.materialId} ${para.id} empty`);
      checkTextInSource(sourceNorm, `${m.materialId}.${para.id}`, text, res.errors);
    }
    const expectedNos = idx === 0 ? [46, 47, 48, 49, 50] : [51, 52, 53, 54, 55];
    if (m.items.map((x: any) => x.printedNo).join(',') !== expectedNos.join(',')) throw new Error(`careful reading ${m.materialId} item range wrong`);
  });
  for (let no = 46; no <= 55; no++) {
    const it = crItems.find((x: any) => x.printedNo === no);
    if (!it) throw new Error(`careful reading ${no} missing`);
    const p = it.payload;
    checkTextInSource(sourceNorm, `carefulReading.stem.${no}`, p.stem, res.errors);
    if (!Array.isArray(p.options) || p.options.length !== 4) throw new Error(`careful reading ${no} options != 4`);
    if (p.options.map((o: any) => o.key).sort().join('') !== 'ABCD') throw new Error(`careful reading ${no} option keys`);
    for (const o of p.options) {
      if (!o.text) throw new Error(`careful reading ${no} empty option`);
      checkTextInSource(sourceNorm, `carefulReading.${no}.${o.key}`, o.text, res.errors);
    }
    const key = paper.answerKeys[String(no)];
    if (!key || !p.options.some((o: any) => o.key === key)) throw new Error(`careful reading ${no} key invalid`);
    if (p.answerKey !== key) throw new Error(`careful reading ${no} payload key mismatch`);
    if (it.transcriptionState !== 'draft' || it.keyState !== 'draft' || it.evidenceState !== 'draft') throw new Error(`careful reading ${no} state`);
  }
  res.checks.push('careful reading: 2 passages, 10 MCQs/options/keys, verbatim');
}

function verifySources(paper: any, sourceDir: string, res: CheckResult) {
  const roles = new Set(paper.sources.map((s: any) => s.role));
  for (const required of ['original_paper', 'original_answers', 'listening_audio']) {
    if (!roles.has(required)) throw new Error(`missing source role ${required}`);
  }
  const files = new Set<string>();
  for (const s of paper.sources) {
    if (!s.localPath) continue;
    const abs = path.resolve(s.localPath);
    if (!abs.startsWith(sourceDir + path.sep) && abs !== sourceDir) throw new Error(`source path escapes source dir: ${s.localPath}`);
    if (!fs.existsSync(abs)) throw new Error(`source file missing ${s.localPath}`);
    if (fs.statSync(abs).size !== s.bytes) throw new Error(`source size mismatch ${s.localPath}`);
    if (sha256File(abs) !== s.sha256) throw new Error(`source sha256 mismatch ${s.localPath}`);
    files.add(path.basename(abs));
  }
  const pdfHash = paper.sources.find((s: any) => s.role === 'original_paper')?.sha256;
  const ansHash = paper.sources.find((s: any) => s.role === 'original_answers')?.sha256;
  if (!pdfHash || !ansHash) throw new Error('missing PDF hashes');
  if (paper.review.publishable !== false || paper.review.humanReviewRequired !== true) {
    throw new Error('review flags must not claim publishable/human verified');
  }
  const serialized = JSON.stringify(paper);
  if (/"state":"reviewed"|humanVerified":true|"timingSource":"human_verified"|"reviewState":"reviewed"/.test(serialized)) {
    throw new Error('corpus must not contain reviewed/human_verified states');
  }
  res.checks.push('provenance: source hashes/bytes and unreviewed policy');
}

export function verifyPaper(paperId: PaperId, root = path.resolve('data/sources')): CheckResult {
  const res: CheckResult = { paperId, checks: [], errors: [] };
  try {
    const sourceDir = path.join(root, paperId);
    const corpusPath = path.join(sourceDir, 'corpus.json');
    if (!fs.existsSync(corpusPath)) throw new Error('corpus.json missing');
    const paper = JSON.parse(fs.readFileSync(corpusPath, 'utf8')) as any;
    const m = /^CET4-(20\d{2})-(0[1-9]|1[0-2])-([123])$/.exec(paperId);
    if (!m) throw new Error(`invalid CET-4 paperId ${paperId}`);
    const expectYear = Number(m[1]);
    const expectMonth = Number(m[2]);
    const expectVariant = Number(m[3]);
    if (paper.paperId !== paperId) throw new Error('paperId mismatch');
    if (paper.exam !== 'CET4' || paper.examYear !== expectYear || expectYear < 2015 || expectYear > 2035) {
      throw new Error(`scope must be CET4 2015-2035 (got ${paper.exam} ${paper.examYear})`);
    }
    if (paper.month !== expectMonth || paper.variant !== expectVariant) throw new Error('month/variant mismatch');
    if (typeof paper.actualExamDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(paper.actualExamDate)) {
      throw new Error('exam date wrong');
    }
    verifySources(paper, sourceDir, res);

    const layoutPath = path.join(sourceDir, 'paper-layout.json');
    let sourceNorm: string | null = null;
    if (fs.existsSync(layoutPath)) {
      const pages = loadPaperLayout(paperId, root);
      const layoutRows = groupLayoutRows(pages);
      const norm = normalize(
        layoutRows
          .map((r) => r.text)
          .join(' ')
          .replace(/_{2,}\s*(\d{1,2})\s*_{2,}/g, '___$1___'),
      );
      if (norm.length > 500) sourceNorm = norm;
    }
    if (sourceNorm === null && !fs.existsSync(path.join(sourceDir, 'parsed-paper.json'))) {
      throw new Error('missing usable paper-layout.json or parsed-paper.json');
    }
    const expectedKeys = paper.listening.status === 'independent_track' ? 55 : 30;
    if (Object.keys(paper.answerKeys).length !== expectedKeys) throw new Error(`answer key count ${Object.keys(paper.answerKeys).length} != ${expectedKeys}`);
    for (const [no, key] of Object.entries(paper.answerKeys)) {
      const n = Number(no);
      if (n >= 1 && n <= 25 && !/^[A-D]$/.test(key as string)) throw new Error(`listening key ${no} invalid`);
    if (n >= 26 && n <= 35 && !/^[A-O]$/.test(key as string)) throw new Error(`reading key ${no} invalid`);
    if (n >= 36 && n <= 45 && !/^[A-T]$/.test(key as string)) throw new Error(`reading key ${no} invalid`);
      if (n >= 46 && n <= 55 && !/^[A-D]$/.test(key as string)) throw new Error(`reading key ${no} invalid`);
    }
    res.checks.push(`answer keys: ${expectedKeys} present and well-formed`);

    verifyStaticReading(paper, sourceNorm, res);
    if (paper.listening.status === 'independent_track') {
      verifyIndependentListening(paper, sourceDir, sourceNorm, res);
    } else {
      verifySharedListening(paper, sourceDir, res);
    }
  } catch (err) {
    res.errors.push((err as Error).message);
  }
  return res;
}

export function verifyAllCorpus(root = path.resolve('data/sources')) {
  const results = PAPER_IDS.map((id) => verifyPaper(id, root));
  return {
    ok: results.every((r) => r.errors.length === 0),
    scope: 'CET4 2025 expansion (5 papers)',
    papers: results,
    totals: {
      papers: results.length,
      errors: results.reduce((n, r) => n + r.errors.length, 0),
      independentListeningPapers: 3,
      sharedListeningUnmappedPapers: 2,
      nonListeningDraftItemsPerPaper: 32,
      independentListeningDraftItems: 75,
      sharedPendingListeningItems: 50,
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('verify-corpus.ts');
if (isMain) {
  const argv = process.argv.slice(2);
  const only: PaperId[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--paper') {
      for (const p of (argv[++i] ?? '').split(',')) if (p.trim()) only.push(p.trim());
    } else if (argv[i] && !argv[i].startsWith('-')) {
      only.push(argv[i]);
    }
  }
  const report = only.length
    ? { ok: true, papers: only.map((id) => verifyPaper(id)), totals: {} }
    : verifyAllCorpus();
  if (only.length) report.ok = report.papers.every((r) => r.errors.length === 0);
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
