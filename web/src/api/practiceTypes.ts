export interface TutorExplainResult {
  turnId: string;
  aiStatus: 'verified_llm' | 'fallback_unverified';
  fallbackReason?: string;
  modelName: string;
  payload: {
    evidenceIds: string[];
    explanation: string;
    minimalContrast?: string;
    strategy?: string;
    diagnosis?: { status: string; tag: string; question?: string };
    checkQuestion?: string;
  };
}

export interface VocabSense {
  pos: string;
  meaningZh: string;
  senseKey?: string;
}

export interface VocabStudyStatus {
  lemma: string;
  inWordbooks: Array<{ bookId: string; title: string }>;
  masteryStatus: 'new' | 'learning' | 'reviewing' | 'mastered';
  reviewCount: number;
  lapseCount: number;
  nextReviewAt: string | null;
  personalNote?: string;
  examFreq2025?: number;
  examAppearances?: Array<{
    paperId: string;
    paperLabel: string;
    sectionLabel: string;
    roleLabel: string;
    sentence: string;
    surfaceForm: string;
  }>;
  examples?: Array<{ en: string; zh: string; surfaceForm?: string; source: 'tatoeba' }>;
  phrases: Array<{ phrase: string; zh: string }>;
}

export interface VocabEntry {
  word: string;
  lemma: string;
  phonetic: string;
  pos: string;
  senseKey: string;
  meaningZh: string;
  primaryMeaningZh?: string;
  extraSenses?: VocabSense[];
  foundInLocalDict?: boolean;
  sentence: string;
  saved: boolean;
  anchorElement?: HTMLElement;
  studyStatus?: VocabStudyStatus | null;
}
