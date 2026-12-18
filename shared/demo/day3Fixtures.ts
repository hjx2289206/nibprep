import type { WordBankItem } from '../runtimeContent.js';
export type { WordBankItem } from '../runtimeContent.js';
/**
 * Self-authored regression fixtures strictly tagged isFixture: true.
 * Never mixed into official 2025 bank.
 */

export interface ParagraphOrderItem {
  paperId: string;
  isFixture: boolean;
  fixedAnchors: {
    slotId: string;
    position: number;
    text: string;
  }[];
  movableSlots: {
    slotId: string;
    expectedOrder: number;
    paragraphKey: string;
    text: string;
    seamCue: string;
  }[];
  paragraphs: Record<string, string>;
}

export interface WritingBridgeItem {
  paperId: string;
  itemId: string;
  isFixture: boolean;
  chinese: string;
  requiredInfoUnits: string[];
  simpleReference: string;
}

export interface CetEssayItem {
  paperId: string;
  itemId: string;
  isFixture: boolean;
  prompt: string;
  requiredPoints: string[];
  wordCountMin: number;
  wordCountMax: number;
}

export interface ExamFlowDemoItem {
  paperId: string;
  isFixture: boolean;
  isFlowDemoOnly: boolean;
  audioUrl: string;
  actualListeningStopMs: number;
  tasks: {
    type: 'W' | 'L' | 'R' | 'T';
    id: string;
    description: string;
  }[];
}

/**
 * 1. FIXTURE_WORD_BANK: CET-4 banked cloze mini-regression
 * Includes a part-of-speech ambiguous word like `record` [n./v.] and a chain-conflict test.
 */
export const FIXTURE_WORD_BANK: WordBankItem = {
  paperId: 'FIXTURE-CET4-WORDBANK-DEMO',
  isFixture: true,
  blanks: [
    { id: 'wb-26', targetWord: 'improve', chainConflictHint: 'Putting improve here leaves blank 28 missing it' },
    { id: 'wb-27', targetWord: 'record', posAmbiguity: true, chainConflictHint: 'Ambiguous noun/verb form' },
    { id: 'wb-28', targetWord: 'enhance' },
    { id: 'wb-29', targetWord: 'global' },
  ],
  wordBank: ['A) improve', 'B) record', 'C) enhance', 'D) global', 'E) stable', 'F) rapid'],
};

/**
 * 2. FIXTURE_PARAGRAPH_ORDER: NETEM1 paragraph ordering mini-regression
 * Fixed anchor slots at position 1 and position 4 plus 3 movable slots with pronoun/chronology seam cues.
 */
export const FIXTURE_PARAGRAPH_ORDER: ParagraphOrderItem = {
  paperId: 'FIXTURE-NETEM1-ORDER-DEMO',
  isFixture: true,
  fixedAnchors: [
    { slotId: 'P_FIXED_1', position: 1, text: 'Anchor paragraph 1 establishing the background.' },
    { slotId: 'P_FIXED_4', position: 4, text: 'Anchor paragraph 4 concluding the argument.' },
  ],
  movableSlots: [
    { slotId: 'ord-41', expectedOrder: 2, paragraphKey: 'B', text: 'Movable paragraph B referencing previous findings.', seamCue: 'Pronoun linkage: "These results..."' },
    { slotId: 'ord-42', expectedOrder: 3, paragraphKey: 'C', text: 'Movable paragraph C introducing subsequent contrast.', seamCue: 'Chronology seam: "However, later..."' },
    { slotId: 'ord-43', expectedOrder: 5, paragraphKey: 'D', text: 'Movable paragraph D summarizing transition.', seamCue: 'Transition marker: "Consequently..."' },
  ],
  paragraphs: {
    A: 'Paragraph A distractor option.',
    B: 'Movable paragraph B referencing previous findings.',
    C: 'Movable paragraph C introducing subsequent contrast.',
    D: 'Movable paragraph D summarizing transition.',
  },
};

/**
 * 3. FIXTURE_WRITING_BRIDGE: §6.3 zh_en translation fixture
 */
export const FIXTURE_WRITING_BRIDGE: WritingBridgeItem = {
  paperId: 'FIXTURE-CET4-TRANS-BRIDGE',
  itemId: 'trans-bridge-1',
  isFixture: true,
  chinese: '这座桥于去年建成，现在每天有许多人经过。',
  requiredInfoUnits: [
    'passive was built last year',
    'many people cross it every day',
  ],
  simpleReference: 'The bridge was built last year. Many people cross it every day.',
};

/**
 * 4. FIXTURE_CET_ESSAY: cet_essay fixture
 */
export const FIXTURE_CET_ESSAY: CetEssayItem = {
  paperId: 'FIXTURE-CET4-ESSAY-DEMO',
  itemId: 'essay-demo-1',
  isFixture: true,
  prompt: 'Write an essay suggesting one campus activity to the Student Union and explain how it enriches student life (120-180 words).',
  requiredPoints: [
    'activity name',
    'concrete enrichment explanation',
  ],
  wordCountMin: 120,
  wordCountMax: 180,
};

/**
 * 5. FIXTURE_EXAM_CET4_DEMO: Self-authored minimal flow-demo full exam fixture
 */
export const FIXTURE_EXAM_CET4_DEMO: ExamFlowDemoItem = {
  paperId: 'FIXTURE-EXAM-CET4-FLOW',
  isFixture: true,
  isFlowDemoOnly: true,
  audioUrl: '/api/fixtures/audio/meeting-20s.wav',
  actualListeningStopMs: 20000,
  tasks: [
    { type: 'W', id: 'task-w1', description: 'Writing task placeholder' },
    { type: 'L', id: 'task-l1', description: 'Listening item 1 placeholder' },
    { type: 'L', id: 'task-l2', description: 'Listening item 2 placeholder' },
    { type: 'R', id: 'task-r1', description: 'Reading item 1 placeholder' },
    { type: 'R', id: 'task-r2', description: 'Reading item 2 placeholder' },
    { type: 'T', id: 'task-t1', description: 'Translation task placeholder' },
  ],
};
