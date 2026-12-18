import type { QuestionType, ExamKind } from './questionTypes.js';
import type { PassageParagraph } from './textIndex.js';

export interface ReadingKeywordSpec {
  text: string;
  start: number;
  end: number;
}

export interface ReadingOptionSpec {
  key: string;
  text: string;
  analysisZh: string;
  evidenceRelation: 'supported' | 'misleading_fact' | 'not_mentioned' | 'contradicted';
}

export interface ReadingFixtureQuestion {
  itemId: string;
  printedNo: number;
  type: Extract<QuestionType, 'paragraph_match' | 'cet_reading' | 'netem_reading' | 'cloze' | 'headings'>;
  materialId: string;
  stem: string;
  keywords: ReadingKeywordSpec[];
  options: ReadingOptionSpec[];
  answer: string;
  evidenceSentenceIds: string[];
  evidenceExcerpt: string;
  evidenceLocationLabel: string;
  zeroHitExclusionTip?: string;
  allowTranslation: boolean;
  skillId: string;
  reviewedExplanationZh: string;
}

export interface ReadingFixtureMaterial {
  fixtureId: string;
  paperId: string;
  paperVersion: string;
  exam: ExamKind;
  title: string;
  materialId: string;
  type: ReadingFixtureQuestion['type'];
  isFixture: boolean;
  allowParagraphReuse: boolean;
  paragraphs: PassageParagraph[];
  questions: ReadingFixtureQuestion[];
}

export interface ListeningCueSpec {
  id: string;
  sentenceId: string | null;
  kind: 'direction' | 'utterance' | 'question' | 'silence';
  speaker?: string;
  rangeMs: [number, number];
  text: string;
}

export interface ListeningQuestionSpec {
  itemId: string;
  printedNo: number;
  type: Extract<QuestionType, 'listen_news' | 'listen_conversation' | 'listen_passage' | 'listen_lecture'>;
  spokenCueId: string | null;
  evidenceCueIds: string[];
  answer: string;
  skillId: string;
  options: Array<{ key: string; text: string; analysisZh: string }>;
  reviewedExplanationZh: string;
}

export interface ListeningFixtureSegment {
  segmentId: string;
  paperId: string;
  paperVersion: string;
  exam: ExamKind;
  title: string;
  type: Extract<QuestionType, 'listen_news' | 'listen_conversation' | 'listen_passage' | 'listen_lecture'>;
  audioAssetId: string;
  audioUrl: string;
  rangeMs: [number, number];
  isFixture: boolean;
  timelineVerified?: boolean;
  cues: ListeningCueSpec[];
  questions: ListeningQuestionSpec[];
}

export type ListeningPracticeTier = 'locked' | 'audio_only' | 'auto_aligned_practice' | 'verified_official';

export interface WordBankItem {
  paperId: string;
  isFixture: boolean;
  blanks: {
    id: string;
    targetWord: string;
    posAmbiguity?: boolean;
    chainConflictHint?: string;
  }[];
  wordBank: string[];
}
