import type { ListeningCueSpec, ListeningQuestionSpec, ListeningFixtureSegment } from '../runtimeContent.js';
export type { ListeningCueSpec, ListeningQuestionSpec, ListeningFixtureSegment } from '../runtimeContent.js';
import type {
  ReadingKeywordSpec,
  ReadingOptionSpec,
  ReadingFixtureQuestion,
  ReadingFixtureMaterial,
} from '../runtimeContent.js';
export type {
  ReadingKeywordSpec,
  ReadingOptionSpec,
  ReadingFixtureQuestion,
  ReadingFixtureMaterial,
} from '../runtimeContent.js';
/**
 * Self-authored regression fixtures (§3.1, §3.2, §4.5, §6.3).
 * Strictly isolated from official 2025 exam bank (isFixture: true).
 */

export const FIXTURE_PARAGRAPH_MATCH: ReadingFixtureMaterial = {
  fixtureId: 'fixture-reading-match',
  paperId: 'FIXTURE-CET4-MATCH-DEMO',
  paperVersion: 'fixture-match-v1',
  exam: 'CET4',
  title: '回归测试包 · 段落匹配（第 36–38 题）',
  materialId: 'school',
  type: 'paragraph_match',
  isFixture: true,
  allowParagraphReuse: true,
  paragraphs: [
    {
      id: 'A',
      label: 'A',
      sentences: [{ id: 'A.1', text: 'The company set new targets for the year.' }],
    },
    {
      id: 'B',
      label: 'B',
      sentences: [{ id: 'B.1', text: 'The pupils celebrated their achievements.' }],
    },
    {
      id: 'C',
      label: 'C',
      sentences: [
        {
          id: 'C.1',
          text: 'To help children achieve their reading targets, the school opened a reading room.',
        },
      ],
    },
    {
      id: 'D',
      label: 'D',
      sentences: [{ id: 'D.1', text: 'What can families achieve together?' }],
    },
  ],
  questions: [
    {
      itemId: 'match-36',
      printedNo: 36,
      type: 'paragraph_match',
      materialId: 'school',
      stem: 'The school helped children achieve their reading targets.',
      keywords: [
        { text: 'achieve', start: 27, end: 34 },
        { text: 'targets', start: 49, end: 56 },
      ],
      options: [
        {
          key: 'A',
          text: 'Paragraph A',
          analysisZh: 'A 段只出现 targets，主语是 company，不含 school 和 children。',
          evidenceRelation: 'misleading_fact',
        },
        {
          key: 'B',
          text: 'Paragraph B',
          analysisZh: 'B 段是 achievements（词形不同），且无 school 开设阅读室或帮助达标的信息。',
          evidenceRelation: 'not_mentioned',
        },
        {
          key: 'C',
          text: 'Paragraph C',
          analysisZh: 'C.1 同时命中 achieve 与 targets，且主语 the school 与对象 children 完全对应。',
          evidenceRelation: 'supported',
        },
        {
          key: 'D',
          text: 'Paragraph D',
          analysisZh: 'D 段只有 achieve，讨论对象是 families 而非 school 和 children。',
          evidenceRelation: 'misleading_fact',
        },
      ],
      answer: 'C',
      evidenceSentenceIds: ['C.1'],
      evidenceExcerpt: 'help children achieve their reading targets',
      evidenceLocationLabel: '36 → C → 第 1 句',
      allowTranslation: false,
      skillId: 'reading.keyword_match',
      reviewedExplanationZh:
        '36 → C → 第 1 句。原文对应片段：help children achieve their reading targets。判断依据：A 只有 targets（主体为 company），D 只有 achieve（主体为 families），只有 C 同时匹配 school、children 与两个原词。',
    },
    {
      itemId: 'match-37',
      printedNo: 37,
      type: 'paragraph_match',
      materialId: 'school',
      stem: 'A business announced annual goals for its staff.',
      keywords: [
        { text: 'business', start: 2, end: 10 },
        { text: 'goals', start: 28, end: 33 },
      ],
      options: [
        {
          key: 'A',
          text: 'Paragraph A',
          analysisZh: 'A.1 中 company 对应 business，new targets for the year 对应 annual goals。',
          evidenceRelation: 'supported',
        },
        {
          key: 'B',
          text: 'Paragraph B',
          analysisZh: 'B 段主语是 pupils，与 business 无关。',
          evidenceRelation: 'not_mentioned',
        },
        {
          key: 'C',
          text: 'Paragraph C',
          analysisZh: 'C 段讨论 school 与 children 的阅读目标，不是商业机构年度目标。',
          evidenceRelation: 'misleading_fact',
        },
        {
          key: 'D',
          text: 'Paragraph D',
          analysisZh: 'D 段讨论 families，无年度目标信息。',
          evidenceRelation: 'not_mentioned',
        },
      ],
      answer: 'A',
      evidenceSentenceIds: ['A.1'],
      evidenceExcerpt: 'The company set new targets for the year.',
      evidenceLocationLabel: '37 → A → 第 1 句',
      zeroHitExclusionTip: '核对是谁制定了年度目标（商业组织 vs 学校/家庭），注意同义改写。',
      allowTranslation: false,
      skillId: 'reading.paraphrase_match',
      reviewedExplanationZh:
        '37 → A → 第 1 句。全文无 business / goals 原词，此处通过同义改写定位：company 对应 business，new targets for the year 对应 annual goals。',
    },
    {
      itemId: 'match-38',
      printedNo: 38,
      type: 'paragraph_match',
      materialId: 'school',
      stem: 'Young learners marked what they had accomplished.',
      keywords: [{ text: 'accomplished', start: 36, end: 48 }],
      options: [
        {
          key: 'A',
          text: 'Paragraph A',
          analysisZh: 'A 段主体为 company，并非年轻学习者。',
          evidenceRelation: 'not_mentioned',
        },
        {
          key: 'B',
          text: 'Paragraph B',
          analysisZh:
            'B.1 中 pupils 对应 young learners，celebrated their achievements 对应 marked what they had accomplished。',
          evidenceRelation: 'supported',
        },
        {
          key: 'C',
          text: 'Paragraph C',
          analysisZh: 'C 段说的是学校开办阅读室，不是庆祝已有成就。',
          evidenceRelation: 'misleading_fact',
        },
        {
          key: 'D',
          text: 'Paragraph D',
          analysisZh: 'D 段提问家庭共同目标，未提及庆祝成就。',
          evidenceRelation: 'not_mentioned',
        },
      ],
      answer: 'B',
      evidenceSentenceIds: ['B.1'],
      evidenceExcerpt: 'The pupils celebrated their achievements.',
      evidenceLocationLabel: '38 → B → 第 1 句',
      zeroHitExclusionTip: '核对哪一段描写了“学生”和“庆祝已有成果”。',
      allowTranslation: false,
      skillId: 'reading.paraphrase_match',
      reviewedExplanationZh:
        '38 → B → 第 1 句。原文对应片段：The pupils celebrated their achievements. pupils 对应 young learners，celebrated their achievements 对应 marked what they had accomplished。',
    },
  ],
};

export const FIXTURE_CAREFUL_READING: ReadingFixtureMaterial = {
  fixtureId: 'fixture-reading-careful',
  paperId: 'FIXTURE-CET4-READING-DEMO',
  paperVersion: 'fixture-reading-v1',
  exam: 'CET4',
  title: '回归测试包 · 仔细阅读（图书馆样例）',
  materialId: 'library',
  type: 'cet_reading',
  isFixture: true,
  allowParagraphReuse: false,
  paragraphs: [
    {
      id: 'P1',
      label: '1',
      sentences: [
        {
          id: 'P1.1',
          text: 'Many public spaces in the city have changed their schedules over the past decade.',
        },
      ],
    },
    {
      id: 'P2',
      label: '2',
      sentences: [
        { id: 'P2.1', text: 'The library was popular with tourists.' },
        {
          id: 'P2.2',
          text: 'It extended its opening hours so that students could study after work.',
        },
      ],
    },
  ],
  questions: [
    {
      itemId: 'reading-46',
      printedNo: 46,
      type: 'cet_reading',
      materialId: 'library',
      stem: 'Why did the library extend its opening hours?',
      keywords: [
        { text: 'library', start: 12, end: 19 },
        { text: 'opening', start: 31, end: 38 },
        { text: 'hours', start: 39, end: 44 },
      ],
      options: [
        {
          key: 'A',
          text: 'To attract more tourists.',
          analysisZh: '第 2 段第 1 句提到游客，但不能由此推出延长开放时间的目的。',
          evidenceRelation: 'misleading_fact',
        },
        {
          key: 'B',
          text: 'To give working students time to study.',
          analysisZh: '第 2 段第 2 句中 after work 对应 working students，so that 引出明确目的。',
          evidenceRelation: 'supported',
        },
        {
          key: 'C',
          text: 'To cut staff costs.',
          analysisZh: '原文没有成本证据。',
          evidenceRelation: 'not_mentioned',
        },
        {
          key: 'D',
          text: 'To prepare for a festival.',
          analysisZh: '原文没有节日信息。',
          evidenceRelation: 'not_mentioned',
        },
      ],
      answer: 'B',
      evidenceSentenceIds: ['P2.2'],
      evidenceExcerpt: 'It extended its opening hours so that students could study after work.',
      evidenceLocationLabel: '第 2 段第 2 句',
      allowTranslation: true,
      skillId: 'reading.detail_purpose',
      reviewedExplanationZh:
        '证据位于第 2 段第 2 句：It extended its opening hours so that students could study after work. 其中 so that 明确引出目的，after work 对应 working students，故正确答案为 B。A 项偷换了第 1 句的游客事实；C、D 原文未提。',
    },
  ],
};

export const ALL_READING_FIXTURES: ReadingFixtureMaterial[] = [FIXTURE_PARAGRAPH_MATCH, FIXTURE_CAREFUL_READING];

export const FIXTURE_LISTENING_MEETING: ListeningFixtureSegment = {
  segmentId: 'meeting',
  paperId: 'FIXTURE-LISTENING-MEETING',
  paperVersion: 'fixture-listening-meeting-v1',
  exam: 'CET4',
  title: '回归测试包 · 20 秒双题听力（§4.5 日期与地点变更）',
  type: 'listen_conversation',
  audioAssetId: 'meeting-20s',
  audioUrl: '/api/fixtures/audio/meeting-20s.wav',
  rangeMs: [0, 20000],
  isFixture: true,
  cues: [
    {
      id: 's1',
      sentenceId: 's1',
      kind: 'utterance',
      speaker: 'M',
      rangeMs: [0, 3000],
      text: 'We planned to meet on Tuesday.',
    },
    {
      id: 's2',
      sentenceId: 's2',
      kind: 'utterance',
      speaker: 'W',
      rangeMs: [3000, 7000],
      text: 'But the meeting has been moved to Thursday.',
    },
    {
      id: 's3',
      sentenceId: 's3',
      kind: 'utterance',
      speaker: 'W',
      rangeMs: [7000, 10000],
      text: "We'll meet in the library.",
    },
    {
      id: 'q1',
      sentenceId: 'q1',
      kind: 'question',
      speaker: 'Q',
      rangeMs: [10000, 13000],
      text: 'When will they meet?',
    },
    { id: 'sil1', sentenceId: null, kind: 'silence', rangeMs: [13000, 15000], text: '' },
    {
      id: 'q2',
      sentenceId: 'q2',
      kind: 'question',
      speaker: 'Q',
      rangeMs: [15000, 18000],
      text: 'Where will they meet?',
    },
    { id: 'sil2', sentenceId: null, kind: 'silence', rangeMs: [18000, 20000], text: '' },
  ],
  questions: [
    {
      itemId: 'L1',
      printedNo: 1,
      type: 'listen_conversation',
      spokenCueId: 'q1',
      evidenceCueIds: ['s2'],
      answer: 'C',
      skillId: 'listening.final_decision',
      options: [
        { key: 'A', text: 'Monday', analysisZh: '录音中未提及 Monday。' },
        {
          key: 'B',
          text: 'Tuesday',
          analysisZh: 'Tuesday 是最初计划（We planned to meet on Tuesday），随后被 But 改口推翻。',
        },
        {
          key: 'C',
          text: 'Thursday',
          analysisZh: 's2 明确说明 But the meeting has been moved to Thursday，为最终时间。',
        },
        { key: 'D', text: 'Friday', analysisZh: '录音中未提及 Friday。' },
      ],
      reviewedExplanationZh:
        '00:03–00:07。Tuesday 是原计划，But 后面的 moved to Thursday 才是最终安排，问题问 When will they meet，故正确答案为 C。',
    },
    {
      itemId: 'L2',
      printedNo: 2,
      type: 'listen_conversation',
      spokenCueId: 'q2',
      evidenceCueIds: ['s3'],
      answer: 'A',
      skillId: 'listening.detail_location',
      options: [
        { key: 'A', text: 'In the library.', analysisZh: "s3 直接说明 We'll meet in the library，为正确地点。" },
        { key: 'B', text: 'At a café.', analysisZh: '录音中未提及 café。' },
        { key: 'C', text: 'At home.', analysisZh: '录音中未提及 home。' },
        { key: 'D', text: 'In a park.', analysisZh: '录音中未提及 park。' },
      ],
      reviewedExplanationZh:
        "00:07–00:10。原文明确说 We'll meet in the library，问题问 Where will they meet，故正确答案为 A。",
    },
  ],
};

/**
 * 4-question Long Conversation fixture (Q8–Q11, §4.2, L01, L06, A09).
 * Note: Q8 and Q9 intentionally share evidence cue `u2` to test A09 (shared evidence
 * marks sibling question as seen_related_evidence and excludes it from independent retest).
 */
export const FIXTURE_LISTENING_CONV_8_11: ListeningFixtureSegment = {
  segmentId: 'conv-8-11',
  paperId: 'FIXTURE-LISTENING-CONV',
  paperVersion: 'fixture-listening-conv-v1',
  exam: 'CET4',
  title: '回归测试包 · 长对话 1（第 8–11 题 · 含共享证据句与改口数字）',
  type: 'listen_conversation',
  audioAssetId: 'conv-8-11-32s',
  audioUrl: '/api/fixtures/audio/conv-8-11-32s.wav',
  rangeMs: [0, 32000],
  isFixture: true,
  cues: [
    { id: 'd0', sentenceId: null, kind: 'direction', rangeMs: [0, 2000], text: 'Conversation One.' },
    {
      id: 'u1',
      sentenceId: 'u1',
      kind: 'utterance',
      speaker: 'W',
      rangeMs: [2000, 6000],
      text: 'Tom, did we book the science hall for Friday morning?',
    },
    {
      id: 'u2',
      sentenceId: 'u2',
      kind: 'utterance',
      speaker: 'M',
      rangeMs: [6000, 10000],
      text: 'We reserved it first, but the Dean moved the workshop to Saturday in Room 302.',
    },
    {
      id: 'u3',
      sentenceId: 'u3',
      kind: 'utterance',
      speaker: 'W',
      rangeMs: [10000, 14000],
      text: 'Good thing we checked. How many students signed up so far?',
    },
    {
      id: 'u4',
      sentenceId: 'u4',
      kind: 'utterance',
      speaker: 'M',
      rangeMs: [14000, 18000],
      text: 'Forty signed up online, though five canceled, so expect thirty five.',
    },
    {
      id: 'q8',
      sentenceId: 'q8',
      kind: 'question',
      speaker: 'Q',
      rangeMs: [18000, 21000],
      text: 'Question 8. Where will the workshop be held?',
    },
    { id: 'sil8', sentenceId: null, kind: 'silence', rangeMs: [21000, 22000], text: '' },
    {
      id: 'q9',
      sentenceId: 'q9',
      kind: 'question',
      speaker: 'Q',
      rangeMs: [22000, 25000],
      text: 'Question 9. When will the workshop take place?',
    },
    { id: 'sil9', sentenceId: null, kind: 'silence', rangeMs: [25000, 26000], text: '' },
    {
      id: 'q10',
      sentenceId: 'q10',
      kind: 'question',
      speaker: 'Q',
      rangeMs: [26000, 29000],
      text: 'Question 10. Who asked to change the schedule?',
    },
    { id: 'sil10', sentenceId: null, kind: 'silence', rangeMs: [29000, 29500], text: '' },
    {
      id: 'q11',
      sentenceId: 'q11',
      kind: 'question',
      speaker: 'Q',
      rangeMs: [29500, 31500],
      text: 'Question 11. How many students are expected?',
    },
    { id: 'sil11', sentenceId: null, kind: 'silence', rangeMs: [31500, 32000], text: '' },
  ],
  questions: [
    {
      itemId: 'conv-8',
      printedNo: 8,
      type: 'listen_conversation',
      spokenCueId: 'q8',
      evidenceCueIds: ['u2'],
      answer: 'C',
      skillId: 'listening.final_decision',
      options: [
        { key: 'A', text: 'In the science hall.', analysisZh: 'science hall 是最初预订的地点，已被变更。' },
        { key: 'B', text: 'In the main library.', analysisZh: '录音未提及图书馆。' },
        { key: 'C', text: 'In Room 302.', analysisZh: 'u2 明确指出 moved the workshop to Saturday in Room 302。' },
        { key: 'D', text: 'Online only.', analysisZh: 'online 仅指报名方式，并非举办地点。' },
      ],
      reviewedExplanationZh: '00:06–00:10。原订 science hall，但 but 后改为 Room 302，故第 8 题选 C。',
    },
    {
      itemId: 'conv-9',
      printedNo: 9,
      type: 'listen_conversation',
      spokenCueId: 'q9',
      evidenceCueIds: ['u2'],
      answer: 'B',
      skillId: 'listening.final_decision',
      options: [
        { key: 'A', text: 'Friday morning.', analysisZh: 'Friday morning 是最初打算，已被院长改期。' },
        { key: 'B', text: 'Saturday.', analysisZh: 'u2 中 moved the workshop to Saturday 为最终时间。' },
        { key: 'C', text: 'Sunday afternoon.', analysisZh: '录音未提及周日。' },
        { key: 'D', text: 'Monday morning.', analysisZh: '录音未提及周一。' },
      ],
      reviewedExplanationZh: '00:06–00:10。u2 同时给出最终时间 Saturday，故第 9 题选 B。',
    },
    {
      itemId: 'conv-10',
      printedNo: 10,
      type: 'listen_conversation',
      spokenCueId: 'q10',
      evidenceCueIds: ['u2'],
      answer: 'A',
      skillId: 'listening.speaker_role',
      options: [
        { key: 'A', text: 'The Dean.', analysisZh: 'u2 明确说明 the Dean moved the workshop。' },
        { key: 'B', text: 'Tom.', analysisZh: 'Tom 只是转述改期通知。' },
        { key: 'C', text: 'The students.', analysisZh: '学生只是报名，未要求改期。' },
        { key: 'D', text: 'The librarian.', analysisZh: '录音未提及图书管理员。' },
      ],
      reviewedExplanationZh: '00:06–00:10。主语是 the Dean，故第 10 题选 A。',
    },
    {
      itemId: 'conv-11',
      printedNo: 11,
      type: 'listen_conversation',
      spokenCueId: 'q11',
      evidenceCueIds: ['u4'],
      answer: 'D',
      skillId: 'listening.time_number',
      options: [
        { key: 'A', text: '5.', analysisZh: '5 是取消报名的人数，非预计到场人数。' },
        { key: 'B', text: '30.', analysisZh: '计算偏差，40 减 5 应为 35。' },
        { key: 'C', text: '40.', analysisZh: '40 是最初线上报名总数，忽略了 though five canceled。' },
        { key: 'D', text: '35.', analysisZh: 'u4 明确给出 so expect thirty five，故第 11 题选 D。' },
      ],
      reviewedExplanationZh: '00:14–00:18。最初 40 人报名，但 5 人取消，最终预计 35 人，故第 11 题选 D。',
    },
  ],
};

export const ALL_LISTENING_FIXTURES: ListeningFixtureSegment[] = [
  FIXTURE_LISTENING_MEETING,
  FIXTURE_LISTENING_CONV_8_11,
];

/**
 * Two distinct preset learning histories for A01 verification (§1.3 & §7.4):
 * - Profile A: perception_weak (3 prior segments: blind wrong -> corrected immediately after subtitles)
 * - Profile B: revision_logic_weak (3 prior segments: chose initial plan even after reading subtitles)
 */
export const SEED_PROFILES = {
  perception_weak: {
    id: 'perception_weak',
    label: '画像 A · 辨音弱（看字幕即改对，确认没听清 moved）',
    exam: 'CET4',
    skillId: 'listening.final_decision',
    events: [
      {
        eventId: 'seed-a-1',
        materialFingerprint: 'hist-seg-a1',
        skillId: 'listening.final_decision',
        eventType: 'segment_checked',
        sourceKind: 'user_self_report' as const,
        payload: {
          isCorrect: false,
          firstAidType: 'none',
          afterSubtitleCorrect: true,
          errorTag: 'speech_perception_missed_verb',
        },
      },
      {
        eventId: 'seed-a-2',
        materialFingerprint: 'hist-seg-a2',
        skillId: 'listening.final_decision',
        eventType: 'segment_checked',
        sourceKind: 'user_self_report' as const,
        payload: {
          isCorrect: false,
          firstAidType: 'none',
          afterSubtitleCorrect: true,
          errorTag: 'speech_perception_missed_verb',
        },
      },
      {
        eventId: 'seed-a-3',
        materialFingerprint: 'hist-seg-a3',
        skillId: 'listening.final_decision',
        eventType: 'segment_checked',
        sourceKind: 'user_self_report' as const,
        payload: {
          isCorrect: false,
          firstAidType: 'none',
          afterSubtitleCorrect: true,
          errorTag: 'speech_perception_missed_verb',
        },
      },
    ],
  },
  revision_logic_weak: {
    id: 'revision_logic_weak',
    label: '画像 B · 改口判断弱（看字幕仍选原计划 Tuesday）',
    exam: 'CET4',
    skillId: 'listening.final_decision',
    events: [
      {
        eventId: 'seed-b-1',
        materialFingerprint: 'hist-seg-b1',
        skillId: 'listening.final_decision',
        eventType: 'segment_checked',
        sourceKind: 'user_self_report' as const,
        payload: {
          isCorrect: false,
          firstAidType: 'none',
          afterSubtitleCorrect: false,
          errorTag: 'initial_plan_confusion',
        },
      },
      {
        eventId: 'seed-b-2',
        materialFingerprint: 'hist-seg-b2',
        skillId: 'listening.final_decision',
        eventType: 'segment_checked',
        sourceKind: 'user_self_report' as const,
        payload: {
          isCorrect: false,
          firstAidType: 'none',
          afterSubtitleCorrect: false,
          errorTag: 'initial_plan_confusion',
        },
      },
      {
        eventId: 'seed-b-3',
        materialFingerprint: 'hist-seg-b3',
        skillId: 'listening.final_decision',
        eventType: 'segment_checked',
        sourceKind: 'user_self_report' as const,
        payload: {
          isCorrect: false,
          firstAidType: 'none',
          afterSubtitleCorrect: false,
          errorTag: 'initial_plan_confusion',
        },
      },
    ],
  },
};
