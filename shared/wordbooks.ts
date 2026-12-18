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

export interface WordbookPhrase {
  phrase: string;
  zh: string;
}

export interface WordbookSense {
  pos: string;
  meaningZh: string;
}

export interface WordbookExample {
  en: string;
  zh: string;
  surfaceForm?: string;
  source: 'tatoeba';
}

export interface WordbookEntry {
  lemma: string;
  phoneticUs: string;
  phoneticUk: string;
  pos: string;
  meaningZh: string;
  senses: WordbookSense[];
  inflections: string[];
  wordFamily: string[];
  phrases: WordbookPhrase[];
  examples: WordbookExample[];
  examFreq2025: number;
  examSections2025: PaperAppearanceSection[];
}

export interface WordbookCatalogItem {
  bookId: string;
  title: string;
  subtitle: string;
  level: 'CET4';
  category: 'core' | 'exam' | 'syllabus' | 'collocation';
  sourceLabel: string;
  words: WordbookEntry[];
}

interface RawCompactWordbookBundle {
  schemaVersion: string;
  generatedAt: string;
  sources: Array<{ name: string; repo: string; license: string }>;
  entries?: Record<string, WordbookEntry>;
  books: Array<{
    bookId: string;
    title: string;
    subtitle: string;
    level: 'CET4';
    category: 'core' | 'exam' | 'syllabus' | 'collocation';
    sourceLabel: string;
    lemmas?: string[];
    words?: WordbookEntry[];
  }>;
}

export interface WordbookBundle {
  schemaVersion: string;
  generatedAt: string;
  sources: Array<{ name: string; repo: string; license: string }>;
  books: WordbookCatalogItem[];
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE_PATH = path.join(THIS_DIR, 'wordbooks', 'cet4-wordbooks.json');
const PAPER_INDEX_PATH = path.join(THIS_DIR, 'wordbooks', 'cet4-paper-index.json');

let cachedBundle: WordbookBundle | null = null;
let cachedByBook: Map<string, WordbookCatalogItem> | null = null;
let cachedWordMap: Map<string, { entry: WordbookEntry; bookIds: string[] }> | null = null;
let cachedPaperIndex: PaperWordIndexBundle | null = null;

function hydrateEntry(raw: Partial<WordbookEntry> & { lemma: string }): WordbookEntry {
  return {
    lemma: raw.lemma,
    phoneticUs: raw.phoneticUs ?? '',
    phoneticUk: raw.phoneticUk ?? raw.phoneticUs ?? '',
    pos: raw.pos ?? 'vocab',
    meaningZh: raw.meaningZh ?? '',
    senses: Array.isArray(raw.senses) && raw.senses.length > 0
      ? raw.senses
      : [{ pos: raw.pos ?? 'vocab', meaningZh: raw.meaningZh ?? '' }],
    inflections: Array.isArray(raw.inflections) ? raw.inflections : [],
    wordFamily: Array.isArray(raw.wordFamily) ? raw.wordFamily : [],
    phrases: Array.isArray(raw.phrases) ? raw.phrases : [],
    examples: Array.isArray(raw.examples) ? raw.examples : [],
    examFreq2025: Number(raw.examFreq2025 ?? 0),
    examSections2025: Array.isArray(raw.examSections2025) ? raw.examSections2025 : [],
  };
}

export function loadWordbookBundle(): WordbookBundle {
  if (cachedBundle) return cachedBundle;
  const raw = JSON.parse(fs.readFileSync(BUNDLE_PATH, 'utf8')) as RawCompactWordbookBundle;
  const entries = raw.entries ?? {};
  Object.setPrototypeOf(entries, null);

  const books: WordbookCatalogItem[] = raw.books.map((book) => {
    const words: WordbookEntry[] = Array.isArray(book.words)
      ? book.words.map((w) => hydrateEntry(w))
      : (book.lemmas ?? [])
          .map((lemma) => entries[lemma])
          .filter((w): w is WordbookEntry => Boolean(w))
          .map((w) => hydrateEntry(w));
    return {
      bookId: book.bookId,
      title: book.title,
      subtitle: book.subtitle,
      level: book.level,
      category: book.category,
      sourceLabel: book.sourceLabel,
      words,
    };
  });

  cachedBundle = {
    schemaVersion: raw.schemaVersion,
    generatedAt: raw.generatedAt,
    sources: raw.sources,
    books,
  };
  return cachedBundle;
}

export function loadPaperWordIndex(): PaperWordIndexBundle {
  if (cachedPaperIndex) return cachedPaperIndex;
  if (!fs.existsSync(PAPER_INDEX_PATH)) {
    cachedPaperIndex = {
      schemaVersion: '1.0',
      generatedAt: '',
      paperCount: 0,
      papers: [],
      totalIndexedWords: 0,
      words: Object.create(null),
      paperTopWords: Object.create(null),
    };
    return cachedPaperIndex;
  }
  const parsed = JSON.parse(fs.readFileSync(PAPER_INDEX_PATH, 'utf8')) as PaperWordIndexBundle;
  Object.setPrototypeOf(parsed.words, null);
  Object.setPrototypeOf(parsed.paperTopWords, null);
  cachedPaperIndex = parsed;
  return cachedPaperIndex;
}

export function listPublicWordbooks(): WordbookCatalogItem[] {
  return loadWordbookBundle().books;
}

export function getPublicWordbook(bookId: string): WordbookCatalogItem | undefined {
  if (!cachedByBook) {
    cachedByBook = new Map();
    for (const book of loadWordbookBundle().books) {
      cachedByBook.set(book.bookId, book);
    }
  }
  return cachedByBook.get(bookId);
}

export function lookupWordbookEntry(lemmaRaw: string): { entry: WordbookEntry; bookIds: string[] } | undefined {
  const lemma = lemmaRaw.trim().toLowerCase();
  if (!lemma) return undefined;
  if (!cachedWordMap) {
    cachedWordMap = new Map();
    for (const book of loadWordbookBundle().books) {
      for (const entry of book.words) {
        const existing = cachedWordMap.get(entry.lemma);
        if (existing) {
          existing.bookIds.push(book.bookId);
        } else {
          cachedWordMap.set(entry.lemma, { entry, bookIds: [book.bookId] });
        }
      }
    }
  }
  return cachedWordMap.get(lemma);
}

export function lookupPaperWordIndex(lemmaRaw: string): PaperWordIndexEntry | undefined {
  const lemma = lemmaRaw.trim().toLowerCase();
  if (!lemma) return undefined;
  return loadPaperWordIndex().words[lemma];
}

export function getPaperTopWords(paperId: string): string[] {
  return loadPaperWordIndex().paperTopWords[paperId] ?? [];
}

export function listIndexedPapers(): Array<{ paperId: string; label: string; hasAudio: boolean }> {
  return loadPaperWordIndex().papers;
}
