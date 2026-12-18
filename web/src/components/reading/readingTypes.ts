import type { KeywordMatch, PassageParagraph } from '@shared/textIndex';
import type { QuestionType } from '@shared/questionTypes';

export interface ReadingOptionItem {
  key: string;
  text: string;
  analysisZh?: string;
  evidenceRelation?: string;
}

export interface ReadingParaphraseItem {
  phrase: string;
  equivalent: string;
  note: string;
}

export interface ReadingQuestionHint {
  hintLevel: number;
  maxHintLevel: number;
  allowTranslation: boolean;
  stemKeywords?: Array<{ text: string; start: number; end: number }>;
  passageMatches?: {
    totalHits: number;
    hitsByKeyword: Record<string, number>;
    matches: KeywordMatch[];
  };
  zeroHitNotice?: string;
  zeroHitExclusionTip?: string;
  paraphrases?: ReadingParaphraseItem[];
  revealed?: {
    answer: string;
    evidenceLocationLabel: string;
    evidenceSentenceIds: string[];
    evidenceExcerpt: string;
    optionsAnalysis: ReadingOptionItem[];
    reviewedExplanationZh: string;
  };
}

export interface ReadingQuestionView {
  itemId: string;
  skillId: string;
  printedNo: number;
  type: QuestionType;
  stem: string;
  options: ReadingOptionItem[];
  allowTranslation: boolean;
  draftAnswer: string | null;
  correctionAnswer: string | null;
  correctAnswer?: string | null;
  firstAidType: string;
  hintLevel: number;
  isChecked: boolean;
  isCorrect: boolean | null;
  confidence?: 'sure' | 'unsure' | 'guess' | null;
  hint: ReadingQuestionHint | null;
}

export interface ReadingAttemptResponse {
  attempt: {
    attemptId: string;
    paperId: string;
    exam: string;
    mode: 'practice' | 'exam';
    status: string;
  };
  material: {
    title: string;
    materialId: string;
    type: QuestionType;
    allowParagraphReuse: boolean;
    paragraphs: PassageParagraph[];
  };
  questions: ReadingQuestionView[];
}

export interface ReadingCheckResult {
  itemId: string;
  selectedAnswer?: string;
  correctAnswer?: string;
  isCorrect?: boolean;
  firstAidType?: string;
  correctionAnswer?: string | null;
  hint?: ReadingQuestionView['hint'];
  attemptId?: string;
  countedAsIndependent?: boolean;
  frozen?: boolean;
  alreadyChecked?: boolean;
}

export interface ReadingHintResponse {
  attemptId?: string;
  itemId: string;
  previousLevel?: number;
  currentLevel: number;
  firstAidType: string;
  preservedDraftAnswer?: string | null;
  hint: ReadingQuestionView['hint'];
  checkResult?: ReadingCheckResult | null;
}
