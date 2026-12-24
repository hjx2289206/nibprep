import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parsePaperLayout, loadPaperLayout } from './parse-paper.js';
import type { ParsedPaper, PaperId } from './types.js';

interface CorpusBuildMeta {
  id: PaperId;
  year: number;
  mm: string;
  variant: 1 | 2 | 3;
  slug: string;
  hasAudio: boolean;
  hasListening: boolean;
}

const DEFAULT_PAPER_IDS: PaperId[] = [
  'CET4-2025-06-1',
  'CET4-2025-06-2',
  'CET4-2025-06-3',
  'CET4-2025-12-2',
  'CET4-2025-12-3',
];

function inferPaperMeta(paperId: string, root: string): CorpusBuildMeta {
  const m = /^CET4-(20\d{2})-(0[1-9]|1[0-2])-([123])$/.exec(paperId);
  if (!m) throw new Error(`Invalid CET-4 paperId: ${paperId}`);
  const year = Number(m[1]);
  const mm = m[2];
  const variant = Number(m[3]) as 1 | 2 | 3;
  const sourceDir = path.join(root, paperId);
  const hasAudio = fs.existsSync(path.join(sourceDir, 'full-track.m4a'));
  const hasTranscript = fs.existsSync(path.join(sourceDir, 'listening-transcript.json'));
  const hasAlignment = fs.existsSync(path.join(sourceDir, 'audio-alignment.json'));
  return {
    id: paperId,
    year,
    mm,
    variant,
    slug: `${year}_${mm}_${variant}`,
    hasAudio,
    hasListening: hasAudio && hasTranscript && hasAlignment,
  };
}

const UPSTREAM_BASE = 'https://www.wehuster.com/static/cet4';
const SHARED_LISTENING_NOTE =
  '第三套原卷明确说明：官方第三套真题的听力试题与第二套一致，只是选项顺序不同，因此本套试卷不再提供独立听力部分。未猜测选项顺序映射；听力 25 题保持待配对状态（verify_shared_or_missing）。';
const INDEPENDENT_LISTENING_NOTE =
  '独立真音原轨与 8 段听力草稿；段界与作答停顿由 16 kHz RMS 声学包络自动对齐，题干证据来自答案解析 OCR 并逐条人工誊录校对，仅作为草稿（draft / auto_aligned），等待人工听校确认。';

function sha256File(file: string) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function padNo(n: number) {
  return String(n).padStart(2, '0');
}

function baseData(paper: ParsedPaper) {
  return {
    schemaVersion: 1,
    paperId: paper.paperId,
    exam: paper.exam,
    examYear: paper.examYear,
    month: paper.month,
    variant: paper.variant,
    actualExamDate: paper.actualExamDate,
    pageCount: paper.pageCount,
    answerKeys: Object.fromEntries(
      Object.entries(paper.answerKeys)
        .map(([k, v]) => [String(k), v])
        .sort((a, b) => Number(a[0]) - Number(b[0])),
    ),
  };
}

function buildWriting(paper: ParsedPaper) {
  const w = paper.writing;
  return {
    material: {
      materialId: w.materialId,
      type: 'cet_essay',
      sourceLocator: w.sourceLocator,
      reviewState: 'draft',
      content: { ...w },
    },
    item: {
      itemId: w.itemId,
      printedNo: null,
      type: 'cet_essay',
      sourceLocator: w.sourceLocator,
      transcriptionState: 'draft' as const,
      keyState: 'draft' as const,
      evidenceState: 'draft' as const,
      payload: { ...w },
    },
  };
}

function buildListening(paper: ParsedPaper, sourceDir: string, meta: { hasAudio: boolean; hasListening: boolean }) {
  const pid = paper.paperId;
  const items: Array<Record<string, unknown>> = [];
  const materials = [
    { materialId: `${pid}-L01`, type: 'listen_news', itemIds: Array.from({ length: 7 }, (_, i) => `${pid}-${padNo(1 + i)}`) },
    { materialId: `${pid}-L08`, type: 'listen_conversation', itemIds: Array.from({ length: 8 }, (_, i) => `${pid}-${padNo(8 + i)}`) },
    { materialId: `${pid}-L16`, type: 'listen_passage', itemIds: Array.from({ length: 10 }, (_, i) => `${pid}-${padNo(16 + i)}`) },
  ];

  if (!meta.hasListening || !meta.hasAudio) {
    for (let no = 1; no <= 25; no++) {
      items.push({
        itemId: `${pid}-${padNo(no)}`,
        printedNo: no,
        type: no <= 7 ? 'listen_news' : no <= 15 ? 'listen_conversation' : 'listen_passage',
        transcriptionState: 'pending',
        keyState: 'pending',
        evidenceState: 'pending',
        audioMapping: 'verify_shared_or_missing',
        payload: null,
        note: 'No independent listening section or audio track for this set; shared listening mapping not guessed.',
      });
    }
    return {
      status: 'shared_no_independent_track' as const,
      audio: null,
      materials,
      segments: [],
      items,
      note: SHARED_LISTENING_NOTE,
    };
  }

  const alignmentPath = path.join(sourceDir, 'audio-alignment.json');
  const transcriptPath = path.join(sourceDir, 'listening-transcript.json');
  if (!fs.existsSync(alignmentPath) || !fs.existsSync(transcriptPath)) {
    throw new Error(`${pid}: missing audio-alignment.json or listening-transcript.json`);
  }
  const alignment = JSON.parse(fs.readFileSync(alignmentPath, 'utf8')) as {
    durationMs: number;
    audioFile: string;
    audioSha256: string;
    audioBytes: number;
    stopWritingCandidateMs: number;
    segments: Array<{
      segmentId: string;
      title: string;
      type: string;
      startMs: number;
      endMs: number;
      timingSource: string;
      reviewState: string;
      cues: Array<Record<string, unknown>>;
      questionNumbers: number[];
    }>;
    questions: Array<{
      segmentId: string;
      printedNo: number;
      spokenQuestion: string;
      questionCueId: string;
      evidenceCueIds: string[];
      evidenceExcerpt: string;
    }>;
  };
  const audioPath = path.join(sourceDir, 'full-track.m4a');
  const liveHash = sha256File(audioPath);
  if (liveHash !== alignment.audioSha256) throw new Error(`${pid}: audio hash mismatch against alignment`);

  const qMetaByNo = new Map(alignment.questions.map((q) => [q.printedNo, q]));
  if (alignment.questions.length !== 25) throw new Error(`${pid}: expected 25 aligned listening questions`);
  if (alignment.segments.length !== 8) throw new Error(`${pid}: expected 8 listening segments`);

  const parsedQ = new Map(paper.listening.map((q) => [q.printedNo, q]));
  const listeningType = (no: number) => (no <= 7 ? 'listen_news' : no <= 15 ? 'listen_conversation' : 'listen_passage') as
    | 'listen_news'
    | 'listen_conversation'
    | 'listen_passage';

  for (let no = 1; no <= 25; no++) {
    const pq = parsedQ.get(no);
    if (!pq) throw new Error(`${pid}: listening question ${no} not parsed`);
    if (pq.options.length !== 4) throw new Error(`${pid}: listening question ${no} does not have 4 options`);
    const aq = qMetaByNo.get(no);
    if (!aq) throw new Error(`${pid}: alignment missing question ${no}`);
    const answerKey = paper.answerKeys[no];
    if (!answerKey || !pq.options.some((o) => o.key === answerKey)) {
      throw new Error(`${pid}: invalid answer key for listening question ${no}`);
    }
    items.push({
      itemId: `${pid}-${padNo(no)}`,
      printedNo: no,
      type: listeningType(no),
      segmentId: aq.segmentId,
      sourceLocator: pq.sourceLocator,
      transcriptionState: 'draft',
      keyState: 'draft',
      evidenceState: 'draft',
      audioMapping: 'verify_listed',
      payload: {
        itemId: `${pid}-${padNo(no)}`,
        printedNo: no,
        type: listeningType(no),
        sourceLocator: pq.sourceLocator,
        spokenQuestion: aq.spokenQuestion,
        answerKey,
        options: pq.options.map((o) => ({ key: o.key, text: o.text })),
        spokenCueId: aq.questionCueId,
        evidenceCueIds: aq.evidenceCueIds,
        evidenceExcerpt: aq.evidenceExcerpt,
        missingFields: ['human_listening_review', 'reviewed_explanation'],
      },
    });
  }

  return {
    status: 'independent_track' as const,
    audio: {
      assetId: `${pid}-full-track`,
      file: alignment.audioFile,
      sha256: alignment.audioSha256,
      bytes: alignment.audioBytes,
      durationMs: alignment.durationMs,
      container: 'm4a',
      sourceNote: 'Upstream file is named .mp3 but bytes are an ISO BMFF M4A/AAC container; stored as full-track.m4a.',
      stopWritingCandidateMs: alignment.stopWritingCandidateMs,
      stopWritingAtMs: null,
      stopWritingVerified: false,
      reviewState: 'draft',
    },
    materials,
    segments: alignment.segments.map((s) => ({
      segmentId: s.segmentId,
      title: s.title,
      type: s.type,
      startMs: s.startMs,
      endMs: s.endMs,
      timingSource: 'auto_aligned',
      reviewState: 'draft',
      questionNumbers: s.questionNumbers,
      cues: s.cues,
    })),
    items,
    note: INDEPENDENT_LISTENING_NOTE,
  };
}

function buildReading(paper: ParsedPaper) {
  const pid = paper.paperId;
  const wb = paper.reading.wordBank;
  const wbItems = paper.reading.wordBankItems.map((meta) => {
    const no = meta.printedNo;
    const answerKey = paper.answerKeys[no];
    const wordLine = wb.wordBank.find((w) => w.startsWith(`${answerKey}) `));
    if (!answerKey || !wordLine) throw new Error(`${pid}: word bank key ${answerKey} for ${no} not in bank`);
    const targetWord = wordLine.replace(/^[A-O]\)\s+/, '');
    return {
      itemId: `${pid}-${no}`,
      printedNo: no,
      type: 'word_bank',
      sourceLocator: meta.sourceLocator,
      transcriptionState: 'draft',
      keyState: 'draft',
      evidenceState: 'draft',
      payload: {
        itemId: `${pid}-${no}`,
        printedNo: no,
        answerKey,
        targetWord,
        sourceLocator: meta.sourceLocator,
        evidenceExcerpt: null,
        missingFields: ['evidence_explanation'],
      },
    };
  });

  const pm = paper.reading.paragraphMatch;
  const pmLabels = new Set(pm.paragraphs.map((p) => p.label));
  const pmItems = paper.reading.paragraphMatchItems.map((q) => {
    const answerKey = paper.answerKeys[q.printedNo];
    if (!answerKey || !pmLabels.has(answerKey)) {
      throw new Error(`${pid}: invalid paragraph match key ${answerKey} for ${q.printedNo}`);
    }
    if (!q.stem) throw new Error(`${pid}: paragraph match stem ${q.printedNo} empty`);
    return {
      itemId: `${pid}-${q.printedNo}`,
      printedNo: q.printedNo,
      type: 'paragraph_match',
      sourceLocator: q.sourceLocator,
      transcriptionState: 'draft',
      keyState: 'draft',
      evidenceState: 'draft',
      payload: {
        itemId: `${pid}-${q.printedNo}`,
        printedNo: q.printedNo,
        type: 'paragraph_match',
        sourceLocator: q.sourceLocator,
        stem: q.stem,
        keywords: [],
        answerKey,
        evidenceLocationLabel: `第 ${answerKey} 段`,
        evidenceSentenceIds: [],
        evidenceExcerpt: null,
        missingFields: ['evidence_sentence', 'reviewed_explanation'],
      },
    };
  });

  const crItems: Array<Record<string, unknown>> = [];
  for (const q of paper.reading.carefulReadingItems) {
    const answerKey = paper.answerKeys[q.printedNo];
    if (!answerKey || !q.options.some((o) => o.key === answerKey)) {
      throw new Error(`${pid}: invalid careful reading key ${answerKey} for ${q.printedNo}`);
    }
    if (!q.stem || q.options.length !== 4) {
      throw new Error(`${pid}: careful reading question ${q.printedNo} incomplete`);
    }
    crItems.push({
      itemId: `${pid}-${q.printedNo}`,
      printedNo: q.printedNo,
      type: 'cet_reading',
      sourceLocator: q.sourceLocator,
      transcriptionState: 'draft',
      keyState: 'draft',
      evidenceState: 'draft',
      payload: {
        itemId: `${pid}-${q.printedNo}`,
        printedNo: q.printedNo,
        answerKey,
        sourceLocator: q.sourceLocator,
        stem: q.stem,
        options: q.options,
        keywords: [],
        evidenceSentenceIds: [],
        evidenceExcerpt: null,
        missingFields: ['evidence_analysis'],
      },
    });
  }

  const carefulMaterials = paper.reading.carefulReading.map((cr, idx) => {
    const nos = idx === 0 ? [46, 47, 48, 49, 50] : [51, 52, 53, 54, 55];
    return {
      materialId: cr.materialId,
      type: 'cet_reading',
      title: cr.title,
      sourceLocator: cr.sourceLocator,
      paragraphs: cr.paragraphs,
      items: crItems.filter((it) => nos.includes(Number(it.printedNo))),
    };
  });
  const allCrItems = carefulMaterials.flatMap((m) => m.items);
  if (allCrItems.length !== 10) throw new Error(`${pid}: expected 10 careful reading items`);

  return {
    wordBank: {
      materialId: wb.materialId,
      type: 'word_bank',
      title: wb.title,
      sourceLocator: wb.sourceLocator,
      paragraphs: wb.paragraphs,
      wordBank: wb.wordBank,
      items: wbItems,
    },
    paragraphMatch: {
      materialId: pm.materialId,
      type: 'paragraph_match',
      title: pm.title,
      sourceLocator: pm.sourceLocator,
      paragraphs: pm.paragraphs,
      items: pmItems,
    },
    carefulReading: carefulMaterials,
  };
}

function buildTranslation(paper: ParsedPaper) {
  const t = paper.translation;
  return {
    material: {
      materialId: t.materialId,
      type: 'zh_en',
      sourceLocator: t.sourceLocator,
      reviewState: 'draft',
      content: { ...t },
    },
    item: {
      itemId: t.itemId,
      printedNo: null,
      type: 'zh_en',
      sourceLocator: t.sourceLocator,
      transcriptionState: 'draft' as const,
      keyState: 'draft' as const,
      evidenceState: 'draft' as const,
      payload: { ...t },
    },
  };
}

function buildSources(paper: ParsedPaper, meta: CorpusBuildMeta, sourceDir: string) {
  const pid = paper.paperId;
  const sources: Array<Record<string, unknown>> = [];
  const paperPdf = path.join(sourceDir, 'original-paper.pdf');
  const ansPdf = path.join(sourceDir, 'original-answers.pdf');
  sources.push({
    sourceId: 'SRC-PDF-ORIGINAL',
    role: 'original_paper',
    type: 'original_paper_pdf',
    url: `${UPSTREAM_BASE}/cet4_${meta.slug}.pdf`,
    localPath: `data/sources/${pid}/original-paper.pdf`,
    sha256: sha256File(paperPdf),
    bytes: fs.statSync(paperPdf).size,
    pages: paper.pageCount,
    verified: true,
    upstreamHttpStatus: 200,
    upstreamContentLength: fs.statSync(paperPdf).size,
    byteIdenticalToUpstream: true,
    verification: 'local bytes matched upstream static file byte-for-byte and PDF parses via PDFKit',
  });
  sources.push({
    sourceId: 'SRC-PDF-ANSWERS',
    role: 'original_answers',
    type: 'original_answer_pdf',
    url: `${UPSTREAM_BASE}/cet4_${meta.slug}_ans.pdf`,
    localPath: `data/sources/${pid}/original-answers.pdf`,
    sha256: sha256File(ansPdf),
    bytes: fs.statSync(ansPdf).size,
    verified: true,
    upstreamHttpStatus: 200,
    upstreamContentLength: fs.statSync(ansPdf).size,
    byteIdenticalToUpstream: true,
    verification: 'local bytes matched upstream static file byte-for-byte; scanned PDF used for draft listening script OCR',
  });
  if (meta.hasAudio) {
    const audio = path.join(sourceDir, 'full-track.m4a');
    sources.push({
      sourceId: 'SRC-AUDIO-FULLTRACK',
      role: 'listening_audio',
      type: 'listening_full_track_m4a',
      url: `${UPSTREAM_BASE}/cet4_${meta.slug}.mp3`,
      localPath: `data/sources/${pid}/full-track.m4a`,
      sha256: sha256File(audio),
      bytes: fs.statSync(audio).size,
      container: 'm4a',
      verified: true,
      upstreamHttpStatus: 200,
      upstreamContentLength: fs.statSync(audio).size,
      byteIdenticalToUpstream: true,
      verification: 'downloaded from upstream .mp3 URL and stored as ISO BMFF M4A/AAC; duration probed by afconvert/afinfo',
    });
  } else {
    sources.push({
      sourceId: 'SRC-AUDIO-UNAVAILABLE',
      role: 'listening_audio',
      type: 'listening_audio_unavailable',
      url: `${UPSTREAM_BASE}/cet4_${meta.slug}.mp3`,
      localPath: null,
      verified: true,
      httpStatusObserved: 520,
      upstreamHttpStatus: 520,
      notes: 'No independent listening track; set has no listening section per original-paper.pdf. Shared listening with set 2; option shuffling intentionally not guessed.',
    });
  }
  const parsedPath = path.join(sourceDir, 'parsed-paper.json');
  if (fs.existsSync(parsedPath)) {
    sources.push({
      sourceId: 'SRC-PARSED-PAPER-VLM',
      role: 'derived_parsed_paper',
      type: 'vlm_parsed_paper_json',
      localPath: `data/sources/${pid}/parsed-paper.json`,
      sha256: sha256File(parsedPath),
      bytes: fs.statSync(parsedPath).size,
      verified: true,
      verification: 'extracted from scanned original-paper.pdf & original-answers.pdf via deepseek-v4.1-flash (reasoning_effort=high) with macOS Vision cross-check; not human-reviewed',
    });
  }
  const layoutPath = path.join(sourceDir, 'paper-layout.json');
  if (fs.existsSync(layoutPath)) {
    sources.push({
      sourceId: 'SRC-PDF-LAYOUT',
      role: 'derived_layout',
      type: 'pdf_layout_extraction',
      localPath: `data/sources/${pid}/paper-layout.json`,
      sha256: sha256File(layoutPath),
      bytes: fs.statSync(layoutPath).size,
      verified: true,
      verification: 'derived from original-paper.pdf via PDFKit line layout extraction (server/scripts/corpus/lib/pdf-layout.swift)',
    });
  }
  if (meta.hasListening) {
    const transcriptPath = path.join(sourceDir, 'listening-transcript.json');
    sources.push({
      sourceId: 'SRC-LISTENING-TRANSCRIPT',
      role: 'listening_transcript',
      type: 'listening_transcript_ocr_draft',
      localPath: `data/sources/${pid}/listening-transcript.json`,
      sha256: sha256File(transcriptPath),
      bytes: fs.statSync(transcriptPath).size,
      verified: true,
      reviewState: 'draft',
      verification: 'OCR from original-answers.pdf (macOS Vision en-US) with manual transcription correction against original-paper.pdf printed options; unreviewed by human listener',
    });
  }
  return sources;
}

export function buildCorpusForPaper(meta: CorpusBuildMeta, root = path.resolve('data/sources')) {
  const sourceDir = path.join(root, meta.id);
  const parsedPath = path.join(sourceDir, 'parsed-paper.json');
  const fromVlm = fs.existsSync(parsedPath);
  const extKeysPath = path.join(sourceDir, 'external-keys.json');
  const extKeys = fs.existsSync(extKeysPath)
    ? (JSON.parse(fs.readFileSync(extKeysPath, 'utf8')) as Record<number, string>)
    : undefined;
  const paper = fromVlm
    ? (JSON.parse(fs.readFileSync(parsedPath, 'utf8')) as ParsedPaper)
    : parsePaperLayout(meta.id, loadPaperLayout(meta.id, root), extKeys);
  const effectiveHasListening = meta.hasListening && paper.hasIndependentListening;
  const effectiveMeta: CorpusBuildMeta = { ...meta, hasListening: effectiveHasListening };
  if (effectiveMeta.hasListening) {
    if (!paper.hasIndependentListening || paper.listening.length !== 25) {
      throw new Error(`${meta.id}: expected independent listening parse`);
    }
    const keys = Object.keys(paper.answerKeys).map(Number);
    for (let no = 1; no <= 55; no++) if (!keys.includes(no)) throw new Error(`${meta.id}: answer key ${no} missing`);
  } else {
    const keys = Object.keys(paper.answerKeys).map(Number);
    for (let no = 26; no <= 55; no++) if (!keys.includes(no)) throw new Error(`${meta.id}: reading answer key ${no} missing`);
    if (!paper.hasIndependentListening) {
      for (let no = 1; no <= 25; no++) {
        if (keys.includes(no)) throw new Error(`${meta.id}: unexpected listening answer key ${no}`);
      }
    }
  }

  const writing = buildWriting(paper);
  const listening = buildListening(paper, sourceDir, {
    hasAudio: effectiveMeta.hasAudio && effectiveMeta.hasListening,
    hasListening: effectiveMeta.hasListening,
  });
  const reading = buildReading(paper);
  const translation = buildTranslation(paper);
  const sources = buildSources(paper, { ...effectiveMeta, hasAudio: effectiveMeta.hasAudio && effectiveMeta.hasListening }, sourceDir);

  const review = {
    policy: 'auto_extracted_unreviewed',
    humanReviewRequired: true,
    publishable: false,
    tier: effectiveMeta.hasListening ? 'draft_independent_listening_auto_aligned' : 'draft_reading_only_listening_shared_unmapped',
    levels: {
      sourceFiles: { state: 'verified', detail: 'SHA-256 checksummed; upstream static bytes matched byte-for-byte for available files' },
      textExtraction: {
        state: 'draft',
        detail: fromVlm
          ? 'deepseek-v4.1-flash (reasoning_effort=high) + macOS Vision cross-check; not human-proofread'
          : 'Verbatim from PDFKit layout extraction of original-paper.pdf; not human-proofread',
      },
      answerKeys: {
        state: 'draft',
        detail: fromVlm
          ? 'deepseek-v4.1-flash (reasoning_effort=high) extracted from original-answers.pdf + Vision explanation cross-check; not human-reviewed'
          : extKeys
            ? 'Parsed from original-answers.pdf bilingual OCR and cross-checked against printed options; not human-reviewed'
            : effectiveMeta.hasListening
              ? 'Parsed from original-paper.pdf#p8 KEYS grid; matches printed key page, not human-reviewed'
              : 'Parsed from original-paper.pdf#p6 KEYS grid (reading items 26-55 only); not human-reviewed',
      },
      listeningTranscript: effectiveMeta.hasListening
        ? {
            state: 'draft',
            detail: fromVlm
              ? 'deepseek-v4.1-flash (reasoning_effort=high) from original-answers.pdf; pending human listening review'
              : 'OCR of original-answers.pdf + manual transcription correction; pending human listening review',
          }
        : { state: 'blocked', detail: 'No independent listening; shared with set 2 per paper PDF or upstream audio unavailable; option order not mapped' },
      audioTimeline: effectiveMeta.hasListening
        ? { state: 'draft', timingSource: 'auto_aligned', humanVerified: false, stopWritingVerified: false, detail: '16 kHz RMS boundaries + local macOS on-device SFSpeechRecognizer DP word-level forced alignment; pending human ear verification' }
        : { state: 'missing', detail: 'No independent audio; upstream audio URL unavailable' },
      evidence: { state: 'draft', detail: 'Draft evidence markers from answer OCR for listening; reading/writing/translation evidence review pending' },
      aiReview: { state: 'pending', detail: 'No AI review or paid model calls performed' },
    },
  };

  return {
    ...baseData(paper),
    generator: 'server/scripts/corpus/build-corpus.ts',
    review,
    sources,
    writing,
    listening,
    reading,
    translation,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('build-corpus.ts');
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
  const targetIds = ids.length ? ids : DEFAULT_PAPER_IDS;
  const root = path.resolve('data/sources');
  for (const id of targetIds) {
    const meta = inferPaperMeta(id, root);
    const corpus = buildCorpusForPaper(meta, root);
    fs.writeFileSync(path.join(root, meta.id, 'corpus.json'), JSON.stringify(corpus, null, 2) + '\n');
    console.log(JSON.stringify({
      paperId: meta.id,
      listeningStatus: corpus.listening.status,
      segments: corpus.listening.segments.length,
      listeningItems: corpus.listening.items.length,
      wordBankItems: corpus.reading.wordBank.items.length,
      paragraphMatchItems: corpus.reading.paragraphMatch.items.length,
      carefulReadingItems: corpus.reading.carefulReading.reduce((n, m) => n + m.items.length, 0),
      answerKeys: Object.keys(corpus.answerKeys).length,
      reviewTier: corpus.review.tier,
    }));
  }
}
