export type PaperId =
  | 'CET4-2025-06-1'
  | 'CET4-2025-06-2'
  | 'CET4-2025-06-3'
  | 'CET4-2025-12-2'
  | 'CET4-2025-12-3';

export type DraftState = 'draft' | 'pending';

export interface LayoutLine {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LayoutPage {
  page: number;
  width: number;
  height: number;
  lines: LayoutLine[];
}

export interface ParsedOption {
  key: 'A' | 'B' | 'C' | 'D';
  text: string;
}

export interface ParsedQuestion {
  printedNo: number;
  stem: string;
  options: ParsedOption[];
  sourceLocator: string;
}

export interface ParsedWriting {
  itemId: string;
  materialId: string;
  type: 'cet_essay';
  sourceLocator: string;
  title: string;
  directions: string;
  requiredPoints: string[];
  wordCountMin: number;
  wordCountMax: number;
  transcriptionState: DraftState;
  keyState: DraftState;
  evidenceState: DraftState;
  missingFields: string[];
}

export interface ParsedWordBank {
  materialId: string;
  sourceLocator: string;
  title: string;
  paragraphs: string[];
  wordBank: string[];
}

export interface ParsedParagraph {
  id: string;
  label: string;
  sentences: Array<{ id: string; text: string }>;
}

export interface ParsedParagraphMatch {
  materialId: string;
  sourceLocator: string;
  title: string;
  paragraphs: ParsedParagraph[];
}

export interface ParsedCarefulReadingPassage {
  materialId: string;
  sourceLocator: string;
  title: string;
  paragraphs: ParsedParagraph[];
}

export interface ParsedTranslation {
  itemId: string;
  materialId: string;
  type: 'zh_en';
  sourceLocator: string;
  title: string;
  chinese: string;
  requiredInfoUnits: string[];
  transcriptionState: DraftState;
  keyState: DraftState;
  evidenceState: DraftState;
  missingFields: string[];
}

export interface ParsedPaper {
  paperId: PaperId;
  exam: 'CET4';
  examYear: 2025;
  month: 6 | 12;
  variant: 1 | 2 | 3;
  actualExamDate: '2025-06-14' | '2025-12-13';
  pageCount: number;
  hasIndependentListening: boolean;
  writing: ParsedWriting;
  listening: ParsedQuestion[];
  reading: {
    wordBank: ParsedWordBank;
    wordBankItems: Array<{ printedNo: number; sourceLocator: string }>;
    paragraphMatch: ParsedParagraphMatch;
    paragraphMatchItems: ParsedQuestion[];
    carefulReading: ParsedCarefulReadingPassage[];
    carefulReadingItems: ParsedQuestion[];
  };
  translation: ParsedTranslation;
  answerKeys: Record<number, string>;
}
