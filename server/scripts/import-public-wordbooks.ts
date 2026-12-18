import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PaperAppearanceSection, PaperWordIndexBundle } from './build-cet4-paper-index.js';

interface QwertyEntry {
  name?: string;
  trans?: string[];
  usphone?: string;
  ukphone?: string;
}

interface KyleEntry {
  word?: string;
  translations?: Array<{ translation?: string; type?: string }>;
  phrases?: Array<{ phrase?: string; translation?: string }>;
}

interface DictSense {
  senseKey: string;
  pos: string;
  meaningZh: string;
}

interface LocalDict {
  words: Record<string, { phonetic?: string; senses?: DictSense[] }>;
  forms?: Record<string, string>;
}

interface WordbookSenseOut {
  pos: string;
  meaningZh: string;
}

interface WordbookExampleOut {
  en: string;
  zh: string;
  surfaceForm?: string;
  source: 'tatoeba';
}

interface WordbookEntryOut {
  lemma: string;
  phoneticUs: string;
  phoneticUk: string;
  pos: string;
  meaningZh: string;
  senses: WordbookSenseOut[];
  inflections: string[];
  wordFamily: string[];
  phrases: Array<{ phrase: string; zh: string }>;
  examples: WordbookExampleOut[];
  examFreq2025: number;
  examSections2025: PaperAppearanceSection[];
}

interface CompactWordbookBundle {
  schemaVersion: '2.1';
  generatedAt: string;
  sources: Array<{ name: string; repo: string; license: string }>;
  entries: Record<string, WordbookEntryOut>;
  books: Array<{
    bookId: string;
    title: string;
    subtitle: string;
    level: 'CET4';
    category: 'core' | 'exam' | 'syllabus' | 'collocation';
    sourceLabel: string;
    lemmas: string[];
  }>;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(THIS_DIR, '../..');
const OUT_FILE = path.join(ROOT_DIR, 'shared', 'wordbooks', 'cet4-wordbooks.json');
const PAPER_INDEX_FILE = path.join(ROOT_DIR, 'shared', 'wordbooks', 'cet4-paper-index.json');

// Traditional-only characters used to prefer Simplified Chinese Tatoeba translations
const TRADITIONAL_CHAR_RE = /[們這說為會學時後對裡麼個開國來還經從發過讓給問問題實動關點機書長無進見應當該沒讓點東車門馬鳥魚風雲龍電氣體愛樂與萬業兩嚴麗舉義習買賣親視記話語請讀變讓責質車轉輕載農近遠選還醫錢錯長門開關間隊際離難雲電面響頁順頭題風飛食馬體高魚鳥黃點]/g;

// Basic elementary/middle-school glue words excluded from CET-4 core & exam focus lists
const ELEMENTARY_EXCLUDE = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'have', 'from', 'they', 'will', 'what', 'when', 'your',
  'been', 'were', 'their', 'there', 'about', 'would', 'which', 'could', 'other', 'these', 'some', 'into',
  'more', 'than', 'then', 'also', 'only', 'just', 'very', 'much', 'most', 'such', 'even', 'many', 'each',
  'here', 'both', 'does', 'done', 'made', 'make', 'take', 'give', 'come', 'know', 'good', 'well', 'like',
  'time', 'year', 'work', 'first', 'after', 'still', 'being', 'where', 'while', 'should', 'through',
  'before', 'between', 'because', 'without', 'people', 'think', 'thing', 'around', 'every', 'under',
  'over', 'might', 'must', 'never', 'always', 'often', 'really', 'want', 'need', 'find', 'tell', 'ask',
  'say', 'said', 'them', 'those', 'whose', 'whom', 'something', 'anything', 'nothing', 'everything',
  'someone', 'anyone', 'everyone', 'another', 'however', 'therefore', 'although', 'though', 'whether',
  'either', 'neither', 'since', 'until', 'during', 'within', 'among', 'across', 'against', 'behind',
  'beyond', 'toward', 'towards', 'along', 'great', 'little', 'small', 'large', 'different', 'important',
  'right', 'left', 'back', 'down', 'away', 'again', 'already', 'today', 'yesterday', 'tomorrow', 'week',
  'month', 'morning', 'night', 'place', 'world', 'life', 'number', 'part', 'point', 'case', 'fact',
  'question', 'answer', 'problem', 'study', 'student', 'school', 'university', 'company', 'country',
  'family', 'friend', 'woman', 'child', 'person', 'group', 'system', 'water', 'money', 'story', 'book',
  'house', 'home', 'room', 'hand', 'head', 'face', 'eye', 'body', 'name', 'word', 'city', 'state', 'area',
  'side', 'kind', 'way', 'day', 'man', 'men', 'boy', 'girl', 'mother', 'father', 'parent', 'teacher',
  'look', 'seem', 'feel', 'try', 'leave', 'call', 'keep', 'let', 'begin', 'help', 'talk', 'turn', 'start',
  'show', 'hear', 'play', 'run', 'move', 'live', 'believe', 'hold', 'bring', 'happen', 'write', 'sit',
  'stand', 'lose', 'pay', 'meet', 'read', 'learn', 'change', 'lead', 'watch', 'follow', 'stop', 'open',
  'walk', 'win', 'offer', 'remember', 'love', 'buy', 'wait', 'serve', 'die', 'send', 'build', 'stay',
  'fall', 'cut', 'reach', 'kill', 'spend', 'grow', 'draw', 'break', 'wear', 'choose', 'eat', 'drink',
  'sleep', 'drive', 'ride', 'fly', 'swim', 'sing', 'dance', 'cook', 'clean', 'wash', 'can', 'may', 'but',
  'not', 'all', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'hundred',
  'thousand', 'million', 'second', 'third', 'last', 'next', 'early', 'late', 'young', 'old', 'new', 'long',
  'short', 'high', 'low', 'big', 'hard', 'easy', 'fast', 'slow', 'hot', 'cold', 'warm', 'cool', 'dark',
  'light', 'white', 'black', 'red', 'blue', 'green', 'yellow', 'happy', 'sad', 'nice', 'bad', 'best',
  'better', 'worse', 'worst', 'full', 'empty', 'free', 'busy', 'sure', 'true', 'real', 'able', 'possible',
  'ready', 'sorry', 'thank', 'please', 'hello', 'yes', 'no', 'now', 'soon', 'ago', 'yet', 'too', 'very',
  'quite', 'almost', 'enough', 'together', 'alone', 'inside', 'outside', 'above', 'below', 'near', 'far',
  'close', 'own', 'same', 'whole', 'both', 'half', 'few', 'less', 'least', 'several', 'food', 'fruit',
  'apple', 'bread', 'milk', 'coffee', 'tea', 'car', 'bus', 'train', 'plane', 'road', 'street', 'door',
  'window', 'table', 'chair', 'bed', 'paper', 'pen', 'music', 'movie', 'game', 'sport', 'news', 'letter',
  'phone', 'computer', 'email', 'internet', 'shop', 'store', 'market', 'bank', 'hospital', 'hotel',
  'park', 'garden', 'tree', 'flower', 'animal', 'dog', 'cat', 'bird', 'fish', 'sun', 'moon', 'star',
  'sky', 'rain', 'snow', 'wind', 'fire', 'earth', 'sea', 'river', 'mountain', 'winter', 'spring',
  'summer', 'autumn', 'hour', 'minute', 'clock', 'color', 'sound', 'voice', 'heart', 'mind', 'idea',
]);

function normalizePhone(raw: string | undefined): string {
  if (!raw) return '';
  const cleaned = raw.trim().replace(/^\/+|\/+$/g, '').replace(/'/g, 'ˈ');
  return cleaned ? `/${cleaned}/` : '';
}

function cleanLemma(raw: string | undefined): string {
  return (raw ?? '').trim().toLowerCase();
}

function normalizePos(raw: string | undefined): string {
  const s = (raw ?? '').trim().replace(/\.$/, '').toLowerCase();
  if (!s) return '';
  return `${s}.`;
}

function scoreTatoebaPair(en: string, zh: string): number {
  let score = 0;
  if (en.length >= 32 && en.length <= 120) score += 25;
  else if (en.length >= 22 && en.length <= 160) score += 12;
  else score -= 10;

  if (/[.?!]$/.test(en)) score += 6;
  if (/^[A-Z]/.test(en)) score += 4;
  const tradCount = (zh.match(TRADITIONAL_CHAR_RE) ?? []).length;
  score -= tradCount * 12;
  if (/\b(Tom|Mary|Sami|Layla|Muiriel)\b/.test(en)) score -= 8;
  if (/[0-9]{4,}|http|@|\*/.test(en)) score -= 15;
  return score;
}

const DERIVATIONAL_SUFFIXES = [
  'ization', 'isation', 'ational', 'iveness', 'fulness', 'ousness',
  'ically', 'iously', 'lessly', 'ment', 'tion', 'sion', 'ness', 'ship',
  'able', 'ible', 'ical', 'ious', 'eous', 'less', 'ward', 'wise', 'hood',
  'ance', 'ence', 'ancy', 'ency', 'ative', 'itive', 'ality', 'ility',
  'ity', 'ing', 'ous', 'ive', 'ful', 'ish', 'ize', 'ise', 'ify', 'ate',
  'ist', 'ism', 'ary', 'ory', 'ery', 'ant', 'ent', 'age', 'ure', 'dom',
  'al', 'ic', 'ly', 'er', 'or', 'ed', 'en', 'y', 'e',
];

function computeWordRoot(lemma: string): string {
  let stem = lemma;
  for (let pass = 0; pass < 2; pass++) {
    let changed = false;
    for (const suf of DERIVATIONAL_SUFFIXES) {
      if (stem.length - suf.length >= 4 && stem.endsWith(suf)) {
        stem = stem.slice(0, -suf.length);
        if (stem.endsWith('i') && stem.length >= 4) {
          stem = `${stem.slice(0, -1)}y`;
        } else if (
          stem.length >= 5 &&
          stem[stem.length - 1] === stem[stem.length - 2] &&
          /[bdfglmnprst]/.test(stem[stem.length - 1])
        ) {
          stem = stem.slice(0, -1);
        }
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  return stem.length >= 4 ? stem : lemma;
}

async function main() {
  const dictPath = path.join(ROOT_DIR, 'shared', 'cet4-dictionary.json');
  const localDict = JSON.parse(fs.readFileSync(dictPath, 'utf8')) as LocalDict;
  const dictForms = localDict.forms ?? {};
  Object.setPrototypeOf(localDict.words, null);
  Object.setPrototypeOf(dictForms, null);

  if (!fs.existsSync(PAPER_INDEX_FILE)) {
    throw new Error(`Missing ${PAPER_INDEX_FILE}. Run build-cet4-paper-index.ts first.`);
  }
  const paperIndex = JSON.parse(fs.readFileSync(PAPER_INDEX_FILE, 'utf8')) as PaperWordIndexBundle;
  Object.setPrototypeOf(paperIndex.words, null);

  const inflectionsByLemma = new Map<string, string[]>();
  for (const [surface, targetLemma] of Object.entries(dictForms)) {
    if (!surface || !targetLemma || surface === targetLemma) continue;
    let list = inflectionsByLemma.get(targetLemma);
    if (!list) {
      list = [];
      inflectionsByLemma.set(targetLemma, list);
    }
    if (list.length < 6 && !list.includes(surface)) {
      list.push(surface);
    }
  }

  console.log('Fetching MIT wordbooks + CC-BY Tatoeba EN-ZH parallel corpus...');
  const [qwertyRes, kyleRes, tatoebaRes] = await Promise.all([
    fetch('https://raw.githubusercontent.com/Kaiyiwing/qwerty-learner/master/public/dicts/CET4_T.json', {
      headers: { 'User-Agent': 'inkprep-wordbook-import' },
    }),
    fetch('https://raw.githubusercontent.com/KyleBing/english-vocabulary/master/json/3-CET4-%E9%A1%BA%E5%BA%8F.json', {
      headers: { 'User-Agent': 'inkprep-wordbook-import' },
    }),
    fetch('https://raw.githubusercontent.com/leonsilicon/tatoeba-sentence-pairs-in-mandarin-chinese-english/master/sentences.json', {
      headers: { 'User-Agent': 'inkprep-wordbook-import' },
    }),
  ]);
  if (!qwertyRes.ok) throw new Error(`Failed to fetch CET4_T.json: ${qwertyRes.status}`);
  if (!kyleRes.ok) throw new Error(`Failed to fetch 3-CET4-顺序.json: ${kyleRes.status}`);
  if (!tatoebaRes.ok) throw new Error(`Failed to fetch Tatoeba sentences.json: ${tatoebaRes.status}`);

  const qwertyRaw = (await qwertyRes.json()) as QwertyEntry[];
  const kyleRaw = (await kyleRes.json()) as KyleEntry[];
  const tatoebaRaw = (await tatoebaRes.json()) as Array<[string, string, string, string]>;
  console.log(`Loaded ${qwertyRaw.length} qwerty, ${kyleRaw.length} kyle, ${tatoebaRaw.length} Tatoeba pairs.`);

  const qwertyMap = new Map<string, QwertyEntry>();
  for (const q of qwertyRaw) {
    const lemma = cleanLemma(q.name);
    if (!lemma || !/^[a-z][a-z'-]{1,30}$/.test(lemma)) continue;
    if (!qwertyMap.has(lemma)) qwertyMap.set(lemma, q);
  }

  const kyleMap = new Map<string, KyleEntry>();
  for (const item of kyleRaw) {
    const lemma = cleanLemma(item.word);
    if (!lemma || !/^[a-z][a-z'-]{1,30}$/.test(lemma)) continue;
    if (!kyleMap.has(lemma)) kyleMap.set(lemma, item);
  }

  // Build candidate lemma universe:
  // 1) All CET4_T.json genuine CET-4 syllabus words (2600+)
  // 2) Supplement from KyleBing CET-4 with >= 3 phrases (excluding elementary glue words)
  // 3) All substantive 2025 real exam words (len >= 4, not in ELEMENTARY_EXCLUDE, present in kyle/dict)
  const candidateOrder: string[] = [];
  const seenCandidate = new Set<string>();
  function addCandidate(lemma: string) {
    if (seenCandidate.has(lemma)) return;
    seenCandidate.add(lemma);
    candidateOrder.push(lemma);
  }

  for (const lemma of qwertyMap.keys()) {
    addCandidate(lemma);
  }
  for (const [lemma, k] of kyleMap.entries()) {
    if (ELEMENTARY_EXCLUDE.has(lemma) || lemma.length < 4) continue;
    if ((k.phrases?.length ?? 0) >= 3) {
      addCandidate(lemma);
    }
    if (candidateOrder.length >= 3400) break;
  }
  for (const lemma of Object.keys(paperIndex.words)) {
    if (ELEMENTARY_EXCLUDE.has(lemma) || lemma.length < 4 || !/^[a-z]+$/.test(lemma)) continue;
    if (kyleMap.has(lemma) || localDict.words[lemma]) {
      addCandidate(lemma);
    }
  }

  // Index CC-BY Tatoeba EN-ZH sentences for all target lemmas (including inflections!)
  const targetLemmas = new Set(candidateOrder);
  const bestExamples = new Map<string, Array<{ score: number; en: string; zh: string; surfaceForm: string }>>();
  const seenEnPairs = new Set<string>();

  for (const pair of tatoebaRaw) {
    if (!Array.isArray(pair) || pair.length < 4) continue;
    const zh = String(pair[1] ?? '').trim();
    const enId = String(pair[2] ?? '');
    const en = String(pair[3] ?? '').trim();
    if (!en || !zh || en.length < 20 || en.length > 180 || zh.length < 4 || zh.length > 120) continue;
    const pairKey = `${enId}:${zh.slice(0, 12)}`;
    if (seenEnPairs.has(pairKey)) continue;
    seenEnPairs.add(pairKey);

    const score = scoreTatoebaPair(en, zh);
    if (score < -25) continue;

    const tokens = en.match(/[A-Za-z]{3,}/g);
    if (!tokens) continue;
    const matchedInSent = new Set<string>();
    for (const rawTok of tokens) {
      const low = rawTok.toLowerCase();
      const lemma = targetLemmas.has(low)
        ? low
        : dictForms[low] && targetLemmas.has(dictForms[low])
          ? dictForms[low]
          : null;
      if (!lemma || matchedInSent.has(lemma)) continue;
      matchedInSent.add(lemma);

      const finalScore = score + (low === lemma ? 3 : 0);
      let bucket = bestExamples.get(lemma);
      if (!bucket) {
        bucket = [{ score: finalScore, en, zh, surfaceForm: rawTok }];
        bestExamples.set(lemma, bucket);
      } else if (bucket.some((x) => x.en === en)) {
        const idx = bucket.findIndex((x) => x.en === en);
        if (idx >= 0 && finalScore > bucket[idx].score) {
          bucket[idx] = { score: finalScore, en, zh, surfaceForm: rawTok };
        }
      } else if (bucket.length < 2) {
        bucket.push({ score: finalScore, en, zh, surfaceForm: rawTok });
        bucket.sort((a, b) => b.score - a.score);
      } else if (finalScore > bucket[bucket.length - 1].score) {
        bucket[bucket.length - 1] = { score: finalScore, en, zh, surfaceForm: rawTok };
        bucket.sort((a, b) => b.score - a.score);
      }
    }
  }

  function buildEntry(lemma: string): WordbookEntryOut | null {
    const q = qwertyMap.get(lemma);
    const k = kyleMap.get(lemma);
    const local = localDict.words[lemma];

    const senses: WordbookSenseOut[] = [];
    const seenPosMeaning = new Set<string>();

    function pushSense(posRaw: string | undefined, meaningRaw: string | undefined) {
      const meaning = (meaningRaw ?? '').trim();
      if (!meaning) return;
      const pos = normalizePos(posRaw) || 'vocab';
      const key = `${pos}:${meaning.slice(0, 14)}`;
      if (seenPosMeaning.has(key)) return;
      seenPosMeaning.add(key);
      senses.push({ pos, meaningZh: meaning.slice(0, 90) });
    }

    if (k?.translations?.length) {
      for (const t of k.translations.slice(0, 4)) {
        pushSense(t.type, t.translation);
      }
    }
    if (local?.senses?.length) {
      for (const s of local.senses.slice(0, 4)) {
        const normPos = normalizePos(s.pos);
        if (senses.length < 4 && (!senses.some((x) => x.pos === normPos) || senses.length === 0)) {
          pushSense(s.pos, s.meaningZh);
        }
      }
    }
    if (senses.length === 0 && q?.trans?.length) {
      for (const tr of q.trans.slice(0, 3)) {
        const cleaned = tr.trim();
        const m = /^([a-z]{1,5}\.)\s*(.+)$/i.exec(cleaned);
        if (m) pushSense(m[1], m[2]);
        else pushSense('', cleaned);
      }
    }
    if (senses.length === 0) return null;

    const posList = [...new Set(senses.map((s) => s.pos).filter((p) => p && p !== 'vocab'))];
    const meaningParts = senses.slice(0, 3).map((s) => (s.pos && s.pos !== 'vocab' ? `${s.pos} ${s.meaningZh}` : s.meaningZh));

    const phoneticUs = normalizePhone(q?.usphone) || normalizePhone(local?.phonetic);
    const phoneticUk = normalizePhone(q?.ukphone) || phoneticUs;

    const phrases: Array<{ phrase: string; zh: string }> = [];
    const seenPhrase = new Set<string>();
    for (const p of k?.phrases ?? []) {
      const phrase = (p.phrase ?? '').trim();
      const zh = (p.translation ?? '').trim();
      if (!phrase || !zh || phrase.length > 52 || zh.length > 52) continue;
      const key = phrase.toLowerCase();
      if (seenPhrase.has(key)) continue;
      seenPhrase.add(key);
      phrases.push({ phrase, zh });
      if (phrases.length >= 4) break;
    }

    const examples: WordbookExampleOut[] = (bestExamples.get(lemma) ?? []).map((x) => ({
      en: x.en,
      zh: x.zh,
      surfaceForm: x.surfaceForm,
      source: 'tatoeba',
    }));

    const examHit = paperIndex.words[lemma];
    const inflections = (inflectionsByLemma.get(lemma) ?? []).slice(0, 4);

    return {
      lemma,
      phoneticUs,
      phoneticUk,
      pos: posList.slice(0, 2).join(' / ') || 'vocab',
      meaningZh: meaningParts.join('；').slice(0, 150),
      senses: senses.slice(0, 4),
      inflections,
      wordFamily: [],
      phrases,
      examples,
      examFreq2025: examHit?.totalHits ?? 0,
      examSections2025: examHit?.sections ?? [],
    };
  }

  const entryByLemma = new Map<string, WordbookEntryOut>();
  for (const lemma of candidateOrder) {
    const entry = buildEntry(lemma);
    if (entry) entryByLemma.set(lemma, entry);
  }

  // Populate morphological word families across all built entries
  const byRoot = new Map<string, string[]>();
  for (const lemma of entryByLemma.keys()) {
    if (lemma.length < 4) continue;
    const root = computeWordRoot(lemma);
    if (root.length < 4) continue;
    let group = byRoot.get(root);
    if (!group) {
      group = [];
      byRoot.set(root, group);
    }
    group.push(lemma);
  }
  for (const entry of entryByLemma.values()) {
    const root = computeWordRoot(entry.lemma);
    const siblings = (byRoot.get(root) ?? [])
      .filter((other) => other !== entry.lemma && other.startsWith(root.slice(0, 4)))
      .sort((a, b) => {
        const fa = entryByLemma.get(a)?.examFreq2025 ?? 0;
        const fb = entryByLemma.get(b)?.examFreq2025 ?? 0;
        return fb - fa || a.length - b.length;
      })
      .slice(0, 4);
    entry.wordFamily = siblings;
  }

  function examRankScore(w: WordbookEntryOut): number {
    const hit = paperIndex.words[w.lemma];
    let score = Math.min(w.examFreq2025, 18) * 8;
    if (hit) {
      score += hit.papers.length * 16;
      score += hit.sections.length * 10;
      if (hit.appearances.some((a) => a.role === 'answer_key')) score += 90;
      if (hit.appearances.some((a) => a.role === 'evidence')) score += 45;
      if (hit.appearances.some((a) => a.role === 'word_bank_option')) score += 35;
      if (hit.appearances.some((a) => a.hasAudio)) score += 20;
    }
    if (w.examples.length > 0) score += 10;
    if (w.phrases.length >= 2) score += 8;
    if (w.wordFamily.length > 0) score += 5;
    if (qwertyMap.has(w.lemma)) score += 12;
    return score;
  }

  const allGenuineEntries = [...entryByLemma.values()].filter(
    (w) => !ELEMENTARY_EXCLUDE.has(w.lemma) && w.lemma.length >= 4 && w.phoneticUs,
  );

  // 1) Default B: Core High-Frequency CET4 (1200 genuine CET-4 words, 2025 exam hits ranked FIRST!)
  const corePool = allGenuineEntries.filter(
    (w) => (qwertyMap.has(w.lemma) || w.examFreq2025 > 0) && (w.phrases.length >= 1 || w.examFreq2025 > 0),
  );
  const coreWords = [...corePool]
    .sort((a, b) => {
      const aExam = a.examFreq2025 > 0 ? 1 : 0;
      const bExam = b.examFreq2025 > 0 ? 1 : 0;
      if (aExam !== bExam) return bExam - aExam;
      return examRankScore(b) - examRankScore(a) || a.lemma.localeCompare(b.lemma);
    })
    .slice(0, 1200);

  // 2) NEW Book: 2025 CET-4 Real Exam High-Frequency Words (strictly genuine CET-4 words appearing in 2025 papers!)
  const examFreqWords = allGenuineEntries
    .filter((w) => w.examFreq2025 > 0)
    .sort((a, b) => examRankScore(b) - examRankScore(a) || a.lemma.localeCompare(b.lemma))
    .slice(0, 1500);

  // 3) Complete Syllabus (3200 words, 2025 exam hits prioritized first)
  const syllabusWords = [...entryByLemma.values()]
    .filter((w) => !ELEMENTARY_EXCLUDE.has(w.lemma) || qwertyMap.has(w.lemma))
    .sort((a, b) => {
      const aExam = a.examFreq2025 > 0 ? 1 : 0;
      const bExam = b.examFreq2025 > 0 ? 1 : 0;
      if (aExam !== bExam) return bExam - aExam;
      return examRankScore(b) - examRankScore(a) || a.lemma.localeCompare(b.lemma);
    })
    .slice(0, 3200);

  // 4) High-Frequency Collocations & Cloze Pack (600 genuine CET-4 words with >= 3 phrases)
  const collocationWords = allGenuineEntries
    .filter((w) => w.phrases.length >= 3)
    .sort((a, b) => examRankScore(b) - examRankScore(a) || a.lemma.localeCompare(b.lemma))
    .slice(0, 600);

  // Store only referenced entries once in entries map (compact, fast load)
  const referenced = new Set<string>();
  for (const list of [coreWords, examFreqWords, syllabusWords, collocationWords]) {
    for (const w of list) referenced.add(w.lemma);
  }
  const entriesOut: Record<string, WordbookEntryOut> = {};
  for (const lemma of [...referenced].sort()) {
    const entry = entryByLemma.get(lemma);
    if (entry) entriesOut[lemma] = entry;
  }

  const bundle: CompactWordbookBundle = {
    schemaVersion: '2.1',
    generatedAt: new Date().toISOString(),
    sources: [
      {
        name: 'Qwerty Learner CET4_T',
        repo: 'https://github.com/Kaiyiwing/qwerty-learner',
        license: 'MIT',
      },
      {
        name: 'KyleBing English Vocabulary (3-CET4-顺序)',
        repo: 'https://github.com/KyleBing/english-vocabulary',
        license: 'MIT',
      },
      {
        name: 'ECDICT Local Dictionary & Inflections',
        repo: 'https://github.com/skywind3000/ECDICT',
        license: 'MIT',
      },
      {
        name: 'Tatoeba Mandarin-English Parallel Sentences',
        repo: 'https://github.com/leonsilicon/tatoeba-sentence-pairs-in-mandarin-chinese-english (Tatoeba.org)',
        license: 'CC-BY 2.0 FR',
      },
      {
        name: 'InkPrep 2025 CET-4 Official Exam Corpus (6 Papers)',
        repo: 'local://data/sources/CET4-2025-*',
        license: 'Local Corpus Index',
      },
    ],
    entries: entriesOut,
    books: [
      {
        bookId: 'cet4_core_high_freq',
        title: '四级核心高频词',
        subtitle: '精选 1200 四级核心词，2025 真题考过的词优先排前（含真题原句、听力切片与双语例句）',
        level: 'CET4',
        category: 'core',
        sourceLabel: 'MIT 词库 + 2025 真题倒排 + Tatoeba CC-BY',
        lemmas: coreWords.map((w) => w.lemma),
      },
      {
        bookId: 'cet4_2025_exam_freq',
        title: '2025 真题高频考点词',
        subtitle: '100% 出自 6 套 2025 四级真题，按选词答案词、定位句与听力考频排序',
        level: 'CET4',
        category: 'exam',
        sourceLabel: '2025 四级真题库倒排 + MIT 词库',
        lemmas: examFreqWords.map((w) => w.lemma),
      },
      {
        bookId: 'cet4_complete_syllabus',
        title: '四级大纲完整词库',
        subtitle: '覆盖 3200 四级大纲词，含多词性释义、屈折词形、同根词族与双语例句',
        level: 'CET4',
        category: 'syllabus',
        sourceLabel: 'MIT 大纲词库 + Tatoeba CC-BY',
        lemmas: syllabusWords.map((w) => w.lemma),
      },
      {
        bookId: 'cet4_phrases_collocations',
        title: '高频搭配与选词词包',
        subtitle: '每词精选 ≥3 组四级固定搭配，专攻选词填空、翻译与写作表达',
        level: 'CET4',
        category: 'collocation',
        sourceLabel: 'MIT 搭配词库 + 2025 真题',
        lemmas: collocationWords.map((w) => w.lemma),
      },
    ],
  };

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(bundle), 'utf8');

  const coreExamHits = coreWords.filter((w) => w.examFreq2025 > 0).length;
  const coreWithExamples = coreWords.filter((w) => w.examples.length > 0).length;
  const coreWithAnySentence = coreWords.filter((w) => w.examples.length > 0 || w.examFreq2025 > 0).length;
  const coreWithFamily = coreWords.filter((w) => w.wordFamily.length > 0).length;

  console.log(
    JSON.stringify(
      {
        outFile: path.relative(ROOT_DIR, OUT_FILE),
        sizeKB: Math.round(fs.statSync(OUT_FILE).size / 1024),
        uniqueEntries: Object.keys(entriesOut).length,
        books: bundle.books.map((b) => ({ bookId: b.bookId, title: b.title, count: b.lemmas.length })),
        coreStats: {
          total: coreWords.length,
          with2025Exam: coreExamHits,
          withTatoebaExample: coreWithExamples,
          withAnySentence: coreWithAnySentence,
          withWordFamily: coreWithFamily,
        },
        first10Core: coreWords.slice(0, 10).map((w) => ({
          lemma: w.lemma,
          pos: w.pos,
          examFreq2025: w.examFreq2025,
          examples: w.examples.length,
          senses: w.senses.length,
          family: w.wordFamily,
        })),
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
