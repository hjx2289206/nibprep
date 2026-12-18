import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type PaperAppearanceSection =
  | 'listening'
  | 'word_bank'
  | 'paragraph_match'
  | 'careful_reading'
  | 'writing'
  | 'translation';

export type PaperAppearanceRole =
  | 'answer_key'
  | 'evidence'
  | 'word_bank_option'
  | 'stem_option'
  | 'passage'
  | 'transcript'
  | 'prompt';

export interface PaperWordAppearance {
  paperId: string;
  paperLabel: string;
  section: PaperAppearanceSection;
  sectionLabel: string;
  materialId?: string;
  itemId?: string;
  printedNo?: number;
  segmentId?: string;
  segmentStartMs?: number;
  startMs?: number;
  endMs?: number;
  hasAudio?: boolean;
  role: PaperAppearanceRole;
  roleLabel: string;
  surfaceForm: string;
  sentence: string;
}

export interface PaperWordIndexEntry {
  lemma: string;
  totalHits: number;
  papers: string[];
  sections: PaperAppearanceSection[];
  appearances: PaperWordAppearance[];
}

export interface PaperWordIndexBundle {
  schemaVersion: '1.0';
  generatedAt: string;
  paperCount: number;
  papers: Array<{ paperId: string; label: string; hasAudio: boolean }>;
  totalIndexedWords: number;
  words: Record<string, PaperWordIndexEntry>;
  paperTopWords: Record<string, string[]>;
}

interface DictFile {
  words: Record<string, { phonetic?: string; senses?: Array<{ pos: string; meaningZh: string }> }>;
  forms: Record<string, string>;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(THIS_DIR, '../..');
const SOURCES_DIR = path.join(ROOT_DIR, 'data', 'sources');
const DICT_PATH = path.join(ROOT_DIR, 'shared', 'cet4-dictionary.json');
const OUT_PATH = path.join(ROOT_DIR, 'shared', 'wordbooks', 'cet4-paper-index.json');

const PAPER_LABELS: Record<string, string> = {
  'CET4-2025-06-1': '2025.06 卷一',
  'CET4-2025-06-2': '2025.06 卷二',
  'CET4-2025-06-3': '2025.06 卷三',
  'CET4-2025-12-1': '2025.12 卷一',
  'CET4-2025-12-2': '2025.12 卷二',
  'CET4-2025-12-3': '2025.12 卷三',
};

const STOP_FOR_TOP = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'have', 'from', 'they', 'will', 'what', 'when', 'your',
  'been', 'were', 'their', 'there', 'about', 'would', 'which', 'could', 'other', 'these', 'some', 'into',
  'more', 'than', 'then', 'also', 'only', 'just', 'very', 'much', 'most', 'such', 'even', 'many', 'each',
  'here', 'both', 'does', 'done', 'made', 'make', 'take', 'give', 'come', 'know', 'good', 'well', 'like',
  'time', 'year', 'work', 'first', 'after', 'still', 'being', 'where', 'while', 'should', 'through',
  'before', 'between', 'because', 'without', 'people', 'think', 'thing', 'things', 'around', 'every',
  'under', 'over', 'might', 'must', 'never', 'always', 'often', 'really', 'going', 'want', 'need',
  'find', 'found', 'tell', 'told', 'asked', 'said', 'says', 'them', 'those', 'whose', 'whom', 'myself',
  'yourself', 'himself', 'herself', 'itself', 'ourselves', 'themselves', 'something', 'anything',
  'nothing', 'everything', 'someone', 'anyone', 'everyone', 'another', 'however', 'therefore', 'although',
  'though', 'whether', 'either', 'neither', 'since', 'until', 'during', 'within', 'among', 'across',
  'against', 'behind', 'beyond', 'toward', 'towards', 'along', 'whose', 'great', 'little', 'small',
  'large', 'different', 'important', 'right', 'left', 'back', 'down', 'away', 'again', 'already',
  'today', 'yesterday', 'tomorrow', 'week', 'month', 'morning', 'night', 'place', 'world', 'life',
  'number', 'part', 'point', 'case', 'fact', 'question', 'answer', 'problem', 'study', 'research',
  'student', 'students', 'school', 'university', 'company', 'country', 'family', 'friend', 'friends',
  'woman', 'women', 'child', 'children', 'person', 'group', 'system', 'water', 'money', 'story',
]);

function rolePriority(a: PaperWordAppearance): number {
  let score = 0;
  switch (a.role) {
    case 'answer_key':
      score = 100;
      break;
    case 'evidence':
      score = 92;
      break;
    case 'word_bank_option':
      score = 80;
      break;
    case 'transcript':
      score = a.hasAudio ? 74 : 58;
      break;
    case 'stem_option':
      score = 64;
      break;
    case 'passage':
      score = 52;
      break;
    case 'prompt':
      score = 40;
      break;
  }
  if (a.hasAudio && a.startMs !== undefined && a.endMs !== undefined && a.endMs > a.startMs) {
    score += 8;
  }
  // Prefer crisp, well-formed sentences between 40 and 210 chars
  if (a.sentence.length >= 45 && a.sentence.length <= 200) score += 6;
  return score;
}

function cleanSentence(raw: string): string {
  return raw.replace(/\s+/g, ' ').replace(/\u00a0/g, ' ').trim();
}

function splitSentences(text: string): string[] {
  return cleanSentence(text)
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"“‘(])/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 18 && s.length <= 360);
}

function segmentTypeLabel(rawType: string | undefined): string {
  switch (rawType) {
    case 'listen_news':
      return '听力新闻';
    case 'listen_conversation':
      return '听力长对话';
    case 'listen_passage':
      return '听力短文';
    default:
      return '听力真题';
  }
}

function formatItemId(paperId: string, printedNo: number): string {
  return `${paperId}-${String(printedNo).padStart(2, '0')}`;
}

export function buildCet4PaperIndex(): PaperWordIndexBundle {
  const dict = JSON.parse(fs.readFileSync(DICT_PATH, 'utf8')) as DictFile;
  const dictWords = dict.words;
  const dictForms = dict.forms ?? {};
  Object.setPrototypeOf(dictWords, null);
  Object.setPrototypeOf(dictForms, null);

  function resolveLemma(tokenRaw: string): string | null {
    const token = tokenRaw.toLowerCase();
    if (token.length < 3 || !/^[a-z]+$/.test(token)) return null;
    if (dictForms[token] && dictWords[dictForms[token]]) {
      return dictForms[token];
    }
    if (dictWords[token]) {
      return token;
    }
    // Lightweight suffix fallback if not in forms table
    if (token.endsWith('ies') && token.length > 5) {
      const cand = `${token.slice(0, -3)}y`;
      if (dictWords[cand]) return cand;
    }
    if (token.endsWith('ed') && token.length > 4) {
      const c1 = token.slice(0, -2);
      const c2 = token.slice(0, -1);
      if (dictWords[c1]) return c1;
      if (dictWords[c2]) return c2;
    }
    if (token.endsWith('ing') && token.length > 5) {
      const c1 = token.slice(0, -3);
      const c2 = `${c1}e`;
      if (dictWords[c1]) return c1;
      if (dictWords[c2]) return c2;
    }
    if (token.endsWith('s') && token.length > 4) {
      const c1 = token.slice(0, -1);
      const c2 = token.endsWith('es') ? token.slice(0, -2) : '';
      if (dictWords[c1]) return c1;
      if (c2 && dictWords[c2]) return c2;
    }
    return null;
  }

  const hitsByLemma = new Map<string, PaperWordAppearance[]>();
  const paperScores = new Map<string, Map<string, number>>();
  const paperMetaList: Array<{ paperId: string; label: string; hasAudio: boolean }> = [];

  function addAppearance(lemma: string, app: PaperWordAppearance, weightBoost = 0) {
    let list = hitsByLemma.get(lemma);
    if (!list) {
      list = [];
      hitsByLemma.set(lemma, list);
    }
    // Deduplicate identical (paperId, sentence, role)
    const dup = list.find(
      (x) =>
        x.paperId === app.paperId &&
        x.sentence === app.sentence &&
        x.section === app.section &&
        (x.role === app.role || rolePriority(x) >= rolePriority(app)),
    );
    if (!dup) {
      list.push(app);
    }

    if (!STOP_FOR_TOP.has(lemma) && lemma.length >= 4) {
      let scoreMap = paperScores.get(app.paperId);
      if (!scoreMap) {
        scoreMap = new Map();
        paperScores.set(app.paperId, scoreMap);
      }
      const addScore =
        (app.role === 'answer_key'
          ? 25
          : app.role === 'evidence'
            ? 18
            : app.role === 'word_bank_option'
              ? 14
              : app.role === 'transcript'
                ? 8
                : app.role === 'stem_option'
                  ? 7
                  : 4) + weightBoost;
      scoreMap.set(lemma, (scoreMap.get(lemma) ?? 0) + addScore);
    }
  }

  function indexSentence(
    sentenceRaw: string,
    base: Omit<PaperWordAppearance, 'surfaceForm' | 'sentence'>,
    onlyLemmas?: Set<string>,
  ) {
    const sentence = cleanSentence(sentenceRaw);
    if (sentence.length < 15) return;
    const matches = sentence.match(/[A-Za-z]{3,}/g);
    if (!matches) return;
    const seenInSentence = new Set<string>();
    for (const surface of matches) {
      const lemma = resolveLemma(surface);
      if (!lemma || seenInSentence.has(lemma)) continue;
      if (onlyLemmas && !onlyLemmas.has(lemma)) continue;
      seenInSentence.add(lemma);
      addAppearance(lemma, {
        ...base,
        surfaceForm: surface,
        sentence,
      });
    }
  }

  const paperDirs = fs
    .readdirSync(SOURCES_DIR)
    .filter((d) => d.startsWith('CET4-2025-'))
    .sort();

  for (const paperId of paperDirs) {
    const dir = path.join(SOURCES_DIR, paperId);
    const hasAudio = fs.existsSync(path.join(dir, 'full-track.m4a'));
    const paperLabel = PAPER_LABELS[paperId] ?? paperId;
    paperMetaList.push({ paperId, label: paperLabel, hasAudio });

    const corpusPath = path.join(dir, 'corpus.json');
    const verifiedPath = path.join(dir, 'verified-transcript.json');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let doc: any = null;
    if (fs.existsSync(corpusPath)) {
      doc = JSON.parse(fs.readFileSync(corpusPath, 'utf8'));
    } else if (fs.existsSync(verifiedPath)) {
      doc = JSON.parse(fs.readFileSync(verifiedPath, 'utf8'));
    }
    if (!doc) continue;

    // 1. Listening segments + cues + items
    const listeningSegments = Array.isArray(doc.listening?.segments)
      ? doc.listening.segments
      : Array.isArray(doc.listeningSegments)
        ? doc.listeningSegments
        : [];

    for (const seg of listeningSegments) {
      const segId = String(seg.segmentId ?? '');
      const segStartMs = typeof seg.startMs === 'number' ? seg.startMs : 0;
      const secLabel = segmentTypeLabel(seg.type);
      const cues = Array.isArray(seg.cues) ? seg.cues : [];

      for (const cue of cues) {
        if (!cue || cue.kind === 'direction' || cue.kind === 'silence') continue;
        const text = cleanSentence(String(cue.text ?? ''));
        if (text.length < 18) continue;
        const range = Array.isArray(cue.rangeMs) ? cue.rangeMs : null;
        const startMs = range && typeof range[0] === 'number' ? range[0] : typeof cue.startMs === 'number' ? cue.startMs : undefined;
        const endMs = range && typeof range[1] === 'number' ? range[1] : typeof cue.endMs === 'number' ? cue.endMs : undefined;
        const evList: number[] = Array.isArray(cue.evidenceFor) ? cue.evidenceFor.filter((n: unknown) => typeof n === 'number') : [];
        const isEvidence = evList.length > 0;
        const printedNo = isEvidence ? evList[0] : undefined;

        indexSentence(text, {
          paperId,
          paperLabel,
          section: 'listening',
          sectionLabel: secLabel,
          segmentId: segId || undefined,
          segmentStartMs: segStartMs,
          startMs,
          endMs,
          hasAudio: Boolean(hasAudio && segId && startMs !== undefined && endMs !== undefined && endMs > startMs),
          itemId: printedNo !== undefined ? formatItemId(paperId, printedNo) : undefined,
          printedNo,
          role: isEvidence ? 'evidence' : 'transcript',
          roleLabel: isEvidence ? `听力 Q${printedNo} 答案定位句` : `${secLabel}原文`,
        });
      }

      // 12-1 style inline questions inside segment
      if (Array.isArray(seg.questions)) {
        for (const q of seg.questions) {
          const printedNo = typeof q.printedNo === 'number' ? q.printedNo : typeof q.questionNo === 'number' ? q.questionNo : undefined;
          const itemId = q.itemId || (printedNo !== undefined ? formatItemId(paperId, printedNo) : undefined);
          const opts = Array.isArray(q.options) ? q.options : [];
          for (const opt of opts) {
            const optText = typeof opt === 'string' ? opt : String(opt?.text ?? '');
            if (optText.length >= 16) {
              indexSentence(optText, {
                paperId,
                paperLabel,
                section: 'listening',
                sectionLabel: secLabel,
                segmentId: segId || undefined,
                segmentStartMs: segStartMs,
                hasAudio: false,
                itemId,
                printedNo,
                role: 'stem_option',
                roleLabel: printedNo ? `听力 Q${printedNo} 选项` : '听力选项',
              });
            }
          }
        }
      }
    }

    // Standard corpus listening.items
    const listeningItems = Array.isArray(doc.listening?.items) ? doc.listening.items : [];
    for (const item of listeningItems) {
      const printedNo = typeof item.printedNo === 'number' ? item.printedNo : undefined;
      const itemId = item.itemId || (printedNo !== undefined ? formatItemId(paperId, printedNo) : undefined);
      const segId = item.segmentId;
      const opts = Array.isArray(item.payload?.options) ? item.payload.options : [];
      for (const opt of opts) {
        const optText = typeof opt === 'string' ? opt : String(opt?.text ?? '');
        if (optText.length >= 16) {
          indexSentence(optText, {
            paperId,
            paperLabel,
            section: 'listening',
            sectionLabel: segmentTypeLabel(item.type),
            segmentId: segId || undefined,
            hasAudio: false,
            itemId,
            printedNo,
            role: 'stem_option',
            roleLabel: printedNo ? `听力 Q${printedNo} 选项` : '听力选项',
          });
        }
      }
    }

    // 2. Reading Section A: Word Bank (选词填空)
    const wb = doc.reading?.wordBank;
    if (wb) {
      const materialId = wb.materialId as string | undefined;
      const answerByNo = new Map<number, { word: string; itemId?: string }>();
      const wbItems = Array.isArray(wb.items) ? wb.items : [];
      for (const item of wbItems) {
        const printedNo = typeof item.printedNo === 'number' ? item.printedNo : undefined;
        const targetWord = String(item.payload?.targetWord ?? item.targetWord ?? '').trim();
        if (printedNo !== undefined && targetWord) {
          answerByNo.set(printedNo, { word: targetWord, itemId: item.itemId || formatItemId(paperId, printedNo) });
        }
      }

      const rawParagraphs: string[] = Array.isArray(wb.paragraphs)
        ? wb.paragraphs.map((p: unknown) => (typeof p === 'string' ? p : String((p as { text?: string })?.text ?? '')))
        : [];
      const fullPassageFilled: string[] = [];

      for (const para of rawParagraphs) {
        // Fill ___26___ placeholders with actual answer words for clean reading, and record answer_key sentences
        const sents = splitSentences(para);
        for (const rawSent of sents) {
          const blankMatches = [...rawSent.matchAll(/_{2,}(\d+)_{2,}/g)];
          const filledSent = rawSent.replace(/_{2,}(\d+)_{2,}/g, (_m, numStr) => {
            const ans = answerByNo.get(Number(numStr));
            return ans ? ans.word : `(${numStr})`;
          });
          fullPassageFilled.push(filledSent);

          for (const bm of blankMatches) {
            const printedNo = Number(bm[1]);
            const ans = answerByNo.get(printedNo);
            if (!ans) continue;
            const lemma = resolveLemma(ans.word);
            if (lemma) {
              addAppearance(
                lemma,
                {
                  paperId,
                  paperLabel,
                  section: 'word_bank',
                  sectionLabel: '选词填空',
                  materialId,
                  itemId: ans.itemId,
                  printedNo,
                  role: 'answer_key',
                  roleLabel: `选词填空 Q${printedNo} 答案词`,
                  surfaceForm: ans.word,
                  sentence: filledSent,
                },
                10,
              );
            }
          }

          indexSentence(filledSent, {
            paperId,
            paperLabel,
            section: 'word_bank',
            sectionLabel: '选词填空',
            materialId,
            role: 'passage',
            roleLabel: '选词填空原文',
          });
        }
      }

      // Also index unused 15-option word bank words (distractors are still high-value CET-4 test words!)
      const rawBank: unknown[] = Array.isArray(wb.wordBank) ? wb.wordBank : Array.isArray(wb.options) ? wb.options : [];
      const answeredWords = new Set([...answerByNo.values()].map((x) => x.word.toLowerCase()));
      const leadSentence = fullPassageFilled[0] ?? `${paperLabel} Section A 选词填空 15 选 10 候选词库`;
      for (const entry of rawBank) {
        const rawStr = typeof entry === 'string' ? entry : String((entry as { word?: string; text?: string })?.word ?? (entry as { text?: string })?.text ?? '');
        const cleanWord = rawStr.replace(/^[A-O]\)\s*/i, '').trim();
        if (!cleanWord || answeredWords.has(cleanWord.toLowerCase())) continue;
        const lemma = resolveLemma(cleanWord);
        if (lemma) {
          addAppearance(lemma, {
            paperId,
            paperLabel,
            section: 'word_bank',
            sectionLabel: '选词填空',
            materialId,
            role: 'word_bank_option',
            roleLabel: '选词填空 15 选 10 备选词',
            surfaceForm: cleanWord,
            sentence: `【选词词库 · ${rawStr.trim()}】${leadSentence}`,
          });
        }
      }
    }

    // 3. Reading Section B: Paragraph Matching (段落匹配)
    const pm = doc.reading?.paragraphMatch;
    if (pm) {
      const materialId = pm.materialId as string | undefined;
      const pmItems = Array.isArray(pm.items) ? pm.items : [];
      const evidenceParaToItem = new Map<string, { itemId?: string; printedNo?: number }>();
      for (const item of pmItems) {
        const printedNo = typeof item.printedNo === 'number' ? item.printedNo : undefined;
        const itemId = item.itemId || (printedNo !== undefined ? formatItemId(paperId, printedNo) : undefined);
        const stem = cleanSentence(String(item.payload?.stem ?? item.stem ?? ''));
        const answerKey = String(item.payload?.answerKey ?? item.answerKey ?? '').trim();
        if (answerKey) {
          evidenceParaToItem.set(answerKey, { itemId, printedNo });
        }
        if (stem.length >= 18) {
          indexSentence(stem, {
            paperId,
            paperLabel,
            section: 'paragraph_match',
            sectionLabel: '段落匹配',
            materialId,
            itemId,
            printedNo,
            role: 'stem_option',
            roleLabel: printedNo ? `段落匹配 Q${printedNo} 题干` : '段落匹配题干',
          });
        }
      }

      const paras = Array.isArray(pm.paragraphs) ? pm.paragraphs : [];
      for (const para of paras) {
        const pLabel = String(para.label ?? para.id ?? '');
        const matchedItem = evidenceParaToItem.get(pLabel);
        const sents = Array.isArray(para.sentences) ? para.sentences : [];
        for (const s of sents) {
          const text = typeof s === 'string' ? s : String(s?.text ?? '');
          indexSentence(text, {
            paperId,
            paperLabel,
            section: 'paragraph_match',
            sectionLabel: '段落匹配',
            materialId,
            itemId: matchedItem?.itemId,
            printedNo: matchedItem?.printedNo,
            role: 'passage',
            roleLabel: pLabel ? `段落匹配 第 ${pLabel} 段` : '段落匹配原文',
          });
        }
      }
    }

    // 4. Reading Section C: Careful Reading (仔细阅读)
    const crList = Array.isArray(doc.reading?.carefulReading) ? doc.reading.carefulReading : [];
    for (const passage of crList) {
      const materialId = passage.materialId as string | undefined;
      const crItems = Array.isArray(passage.items) ? passage.items : [];
      const evSentMap = new Map<string, { itemId?: string; printedNo?: number }>();

      for (const item of crItems) {
        const printedNo = typeof item.printedNo === 'number' ? item.printedNo : undefined;
        const itemId = item.itemId || (printedNo !== undefined ? formatItemId(paperId, printedNo) : undefined);
        const evIds: string[] = Array.isArray(item.payload?.evidenceSentenceIds)
          ? item.payload.evidenceSentenceIds
          : Array.isArray(item.evidenceSentenceIds)
            ? item.evidenceSentenceIds
            : [];
        for (const sid of evIds) {
          evSentMap.set(String(sid), { itemId, printedNo });
        }

        const stem = cleanSentence(String(item.payload?.stem ?? item.stem ?? ''));
        if (stem.length >= 16) {
          indexSentence(stem, {
            paperId,
            paperLabel,
            section: 'careful_reading',
            sectionLabel: '仔细阅读',
            materialId,
            itemId,
            printedNo,
            role: 'stem_option',
            roleLabel: printedNo ? `仔细阅读 Q${printedNo} 题干` : '仔细阅读题干',
          });
        }
        const opts = Array.isArray(item.payload?.options) ? item.payload.options : Array.isArray(item.options) ? item.options : [];
        for (const opt of opts) {
          const optText = typeof opt === 'string' ? opt : String(opt?.text ?? '');
          if (optText.length >= 16) {
            indexSentence(optText, {
              paperId,
              paperLabel,
              section: 'careful_reading',
              sectionLabel: '仔细阅读',
              materialId,
              itemId,
              printedNo,
              role: 'stem_option',
              roleLabel: printedNo ? `仔细阅读 Q${printedNo} 选项` : '仔细阅读选项',
            });
          }
        }
      }

      const paras = Array.isArray(passage.paragraphs) ? passage.paragraphs : [];
      for (const para of paras) {
        const sents = Array.isArray(para.sentences) ? para.sentences : [];
        for (const s of sents) {
          const sid = typeof s === 'object' && s?.id ? String(s.id) : '';
          const text = typeof s === 'string' ? s : String(s?.text ?? '');
          const ev = sid ? evSentMap.get(sid) : undefined;
          indexSentence(text, {
            paperId,
            paperLabel,
            section: 'careful_reading',
            sectionLabel: '仔细阅读',
            materialId,
            itemId: ev?.itemId ?? crItems[0]?.itemId,
            printedNo: ev?.printedNo,
            role: ev ? 'evidence' : 'passage',
            roleLabel: ev?.printedNo ? `仔细阅读 Q${ev.printedNo} 定位句` : '仔细阅读原文',
          });
        }
      }
    }

    // 5. Writing directions
    const writingDirs =
      doc.writing?.material?.content?.directions ??
      doc.writing?.directions ??
      '';
    if (typeof writingDirs === 'string' && writingDirs.length > 25) {
      for (const sent of splitSentences(writingDirs)) {
        indexSentence(sent, {
          paperId,
          paperLabel,
          section: 'writing',
          sectionLabel: '写作真题',
          materialId: doc.writing?.material?.materialId,
          role: 'prompt',
          roleLabel: '写作真题题干',
        });
      }
    }
  }

  // Build final compact index: top 5 diverse appearances per lemma
  const wordsOut: Record<string, PaperWordIndexEntry> = {};
  for (const [lemma, rawList] of [...hitsByLemma.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sorted = [...rawList].sort((a, b) => rolePriority(b) - rolePriority(a));
    const chosen: PaperWordAppearance[] = [];
    const usedPaperSection = new Set<string>();

    // First pass: maximize paper + section diversity
    for (const app of sorted) {
      const key = `${app.paperId}:${app.section}`;
      if (!usedPaperSection.has(key)) {
        chosen.push(app);
        usedPaperSection.add(key);
        if (chosen.length >= 5) break;
      }
    }
    // Second pass: fill up to 5 if needed
    if (chosen.length < 5) {
      for (const app of sorted) {
        if (!chosen.includes(app)) {
          chosen.push(app);
          if (chosen.length >= 5) break;
        }
      }
    }

    const papers = [...new Set(rawList.map((x) => x.paperId))];
    const sections = [...new Set(rawList.map((x) => x.section))];

    wordsOut[lemma] = {
      lemma,
      totalHits: rawList.length,
      papers,
      sections,
      appearances: chosen,
    };
  }

  // Build per-paper top 120 high-value vocabulary list for pre-exam warm-up study
  const paperTopWords: Record<string, string[]> = {};
  for (const { paperId } of paperMetaList) {
    const scoreMap = paperScores.get(paperId) ?? new Map<string, number>();
    paperTopWords[paperId] = [...scoreMap.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 120)
      .map(([lemma]) => lemma);
  }

  const bundle: PaperWordIndexBundle = {
    schemaVersion: '1.0',
    generatedAt: new Date().toISOString(),
    paperCount: paperMetaList.length,
    papers: paperMetaList,
    totalIndexedWords: Object.keys(wordsOut).length,
    words: wordsOut,
    paperTopWords,
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(bundle), 'utf8');
  return bundle;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = buildCet4PaperIndex();
  const withAudio = Object.values(result.words).filter((w) => w.appearances.some((a) => a.hasAudio)).length;
  const answerKeys = Object.values(result.words).filter((w) => w.appearances.some((a) => a.role === 'answer_key')).length;
  console.log(
    JSON.stringify(
      {
        outFile: path.relative(ROOT_DIR, OUT_PATH),
        paperCount: result.paperCount,
        totalIndexedWords: result.totalIndexedWords,
        wordsWithListeningAudio: withAudio,
        wordsAsWordBankAnswerKey: answerKeys,
        samplePaperTopCount: Object.fromEntries(
          Object.entries(result.paperTopWords).map(([k, v]) => [k, v.length]),
        ),
      },
      null,
      2,
    ),
  );
}
