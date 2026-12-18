import { examSectionTitle, type ExamSection } from '../examPaper.js';

/**
 * Public, answer-free content for the self-authored CET4 flow demo.
 * Kept separate from regression fixtures so the frontend bundle never receives
 * fixture answer keys, explanations or evidence payloads.
 */
export const DEMO_CET4_EXAM_PAPER_ID = 'FIXTURE-EXAM-CET4-FLOW';
export const DEMO_CET4_EXAM_AUDIO_URL = '/api/fixtures/audio/meeting-20s.wav';
export const DEMO_CET4_EXAM_ACTUAL_LISTENING_STOP_MS = 20000;

export const DEMO_CET4_EXAM_SECTIONS: ExamSection[] = [
  {
    id: 'task-w1',
    title: examSectionTitle('cet_essay'),
    type: 'cet_essay',
    paragraphs: [
      {
        label: '',
        text: 'Directions: For this part, you are allowed 30 minutes to write an essay suggesting one campus activity to the Student Union and explain how it enriches student life. You should write at least 120 words but no more than 180 words.',
      },
    ],
    words: [],
    questions: [{ id: 'task-w1', no: 0, stem: '', options: [], choices: [] }],
  },
  {
    id: 'demo-listening',
    title: examSectionTitle('listen_conversation'),
    type: 'listen_conversation',
    paragraphs: [
      {
        label: '',
        text: 'Directions: In this section, you will hear one conversation. At the end of the conversation, you will hear two questions. Choose the best answer from the four choices marked A), B), C) and D).',
      },
    ],
    words: [],
    questions: [
      {
        id: 'task-l1',
        no: 1,
        stem: '',
        options: [
          { key: 'A', text: 'Monday' },
          { key: 'B', text: 'Tuesday' },
          { key: 'C', text: 'Thursday' },
          { key: 'D', text: 'Friday' },
        ],
        choices: ['A', 'B', 'C', 'D'],
      },
      {
        id: 'task-l2',
        no: 2,
        stem: '',
        options: [
          { key: 'A', text: 'In the library.' },
          { key: 'B', text: 'At a café.' },
          { key: 'C', text: 'At home.' },
          { key: 'D', text: 'In a park.' },
        ],
        choices: ['A', 'B', 'C', 'D'],
      },
    ],
  },
  {
    id: 'demo-reading',
    title: examSectionTitle('cet_reading'),
    type: 'cet_reading',
    paragraphs: [
      {
        label: '1',
        text: 'Many public spaces in the city have changed their schedules over the past decade.',
      },
      {
        label: '2',
        text: 'The library was popular with tourists. It extended its opening hours so that students could study after work.',
      },
    ],
    words: [],
    questions: [
      {
        id: 'task-r1',
        no: 3,
        stem: 'Why did the library extend its opening hours?',
        options: [
          { key: 'A', text: 'To attract more tourists.' },
          { key: 'B', text: 'To give working students time to study.' },
          { key: 'C', text: 'To cut staff costs.' },
          { key: 'D', text: 'To prepare for a festival.' },
        ],
        choices: ['A', 'B', 'C', 'D'],
      },
      {
        id: 'task-r2',
        no: 4,
        stem: 'What change is mentioned about public spaces in the city?',
        options: [
          { key: 'A', text: 'They have shortened their opening hours.' },
          { key: 'B', text: 'They have changed their schedules.' },
          { key: 'C', text: 'They have closed their reading rooms.' },
          { key: 'D', text: 'They have stopped welcoming tourists.' },
        ],
        choices: ['A', 'B', 'C', 'D'],
      },
    ],
  },
  {
    id: 'task-t1',
    title: examSectionTitle('zh_en'),
    type: 'zh_en',
    paragraphs: [
      { label: '', text: 'Directions: Translate the following passage into English.' },
      { label: '', text: '这座桥于去年建成，现在每天有许多人经过。' },
    ],
    words: [],
    questions: [{ id: 'task-t1', no: 0, stem: '', options: [], choices: [] }],
  },
];
