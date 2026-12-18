export type ExamKind = 'CET4' | 'CET6' | 'NETEM1' | 'NETEM2';

export type EngineArchetype =
  | 'listening_segment'
  | 'reading_choice'
  | 'inline_slot'
  | 'subjective_writing'
  | 'translation_alignment';

export type QuestionType =
  | 'cet_essay'
  | 'listen_news'
  | 'listen_conversation'
  | 'listen_passage'
  | 'listen_lecture'
  | 'word_bank'
  | 'paragraph_match'
  | 'cet_reading'
  | 'zh_en'
  | 'cloze'
  | 'netem_reading'
  | 'order'
  | 'underlined_en_zh'
  | 'reply'
  | 'table'
  | 'headings'
  | 'passage_en_zh'
  | 'invitation'
  | 'chart';

export interface QuestionTypeSpec {
  type: QuestionType;
  displayName: string;
  engineArchetype: EngineArchetype;
  isSubjective: boolean;
  isListening: boolean;
  maxHintLevel: 3 | 4;
  hintStepLabels: readonly string[];
  allowTranslation: boolean;
  pedagogyPolicyId: string;
  promptTemplateId: string;
  acceptanceCaseIds: readonly string[];
}

export const QUESTION_TYPE_REGISTRY: Record<QuestionType, QuestionTypeSpec> = {
  cet_essay: {
    type: 'cet_essay',
    displayName: '四六级作文',
    engineArchetype: 'subjective_writing',
    isSubjective: true,
    isListening: false,
    maxHintLevel: 3,
    hintStepLabels: ['圈出题目要求与受众', '展开段落提纲', '查看可替换简单起手句'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.cet_essay',
    promptTemplateId: 'prompt.cet_essay.v1',
    acceptanceCaseIds: ['W01', 'A07', 'N08'],
  },
  listen_news: {
    type: 'listen_news',
    displayName: '四级新闻听力',
    engineArchetype: 'listening_segment',
    isSubjective: false,
    isListening: true,
    maxHintLevel: 4,
    hintStepLabels: ['开启本段字幕', '标红本题答案句', '听答案句（前一句+答案句）', '查看本题答案与讲解'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.listen_news',
    promptTemplateId: 'prompt.listen_news.v1',
    acceptanceCaseIds: ['L01', 'L02', 'L03', 'L04', 'L05', 'L06', 'L07', 'L08', 'L09', 'L10'],
  },
  listen_conversation: {
    type: 'listen_conversation',
    displayName: '四六级长对话',
    engineArchetype: 'listening_segment',
    isSubjective: false,
    isListening: true,
    maxHintLevel: 4,
    hintStepLabels: ['开启本段字幕', '标红本题答案句', '听答案句（前一句+答案句）', '查看本题答案与讲解'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.listen_conversation',
    promptTemplateId: 'prompt.listen_conversation.v1',
    acceptanceCaseIds: ['L01', 'L02', 'L03', 'L04', 'L06', 'L07', 'L08', 'L09', 'L10', 'A01', 'A02'],
  },
  listen_passage: {
    type: 'listen_passage',
    displayName: '四六级听力篇章',
    engineArchetype: 'listening_segment',
    isSubjective: false,
    isListening: true,
    maxHintLevel: 4,
    hintStepLabels: ['开启本段字幕', '标红本题答案句', '听答案句（前一句+答案句）', '查看本题答案与讲解'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.listen_passage',
    promptTemplateId: 'prompt.listen_passage.v1',
    acceptanceCaseIds: ['L01', 'L02', 'L05', 'L09'],
  },
  listen_lecture: {
    type: 'listen_lecture',
    displayName: '六级讲话与讲座',
    engineArchetype: 'listening_segment',
    isSubjective: false,
    isListening: true,
    maxHintLevel: 4,
    hintStepLabels: ['开启本段字幕', '标红本题答案句', '听答案句（前一句+答案句）', '查看本题答案与讲解'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.listen_lecture',
    promptTemplateId: 'prompt.listen_lecture.v1',
    acceptanceCaseIds: ['L01', 'L05', 'E06'],
  },
  word_bank: {
    type: 'word_bank',
    displayName: '四六级选词填空',
    engineArchetype: 'inline_slot',
    isSubjective: false,
    isListening: false,
    maxHintLevel: 3,
    hintStepLabels: ['标空前后语法信号', '给出词性与搭配候选', '查看本空答案与补全句'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.word_bank',
    promptTemplateId: 'prompt.word_bank.v1',
    acceptanceCaseIds: ['T01', 'N01', 'D03'],
  },
  paragraph_match: {
    type: 'paragraph_match',
    displayName: '四六级段落匹配',
    engineArchetype: 'reading_choice',
    isSubjective: false,
    isListening: false,
    maxHintLevel: 3,
    hintStepLabels: ['标出题干关键词', '在全文找原词', '查看本题答案'],
    allowTranslation: false,
    pedagogyPolicyId: 'policy.paragraph_match',
    promptTemplateId: 'prompt.paragraph_match.v1',
    acceptanceCaseIds: ['R01', 'R02', 'R03', 'R04', 'A05'],
  },
  cet_reading: {
    type: 'cet_reading',
    displayName: '四六级仔细阅读',
    engineArchetype: 'reading_choice',
    isSubjective: false,
    isListening: false,
    maxHintLevel: 4,
    hintStepLabels: ['标出题干关键词', '在全文找原词', '查看同义替换', '订正答案与详细解析'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.cet_reading',
    promptTemplateId: 'prompt.cet_reading.v1',
    acceptanceCaseIds: ['R02', 'R03', 'R05', 'A05', 'A06', 'N03'],
  },
  zh_en: {
    type: 'zh_en',
    displayName: '四六级汉译英',
    engineArchetype: 'translation_alignment',
    isSubjective: true,
    isListening: false,
    maxHintLevel: 3,
    hintStepLabels: ['拆分中文信息点', '给出简单词与短句起手', '查看当前句参考译文'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.zh_en',
    promptTemplateId: 'prompt.zh_en.v1',
    acceptanceCaseIds: ['W01', 'A07', 'N06'],
  },
  cloze: {
    type: 'cloze',
    displayName: '考研完形填空',
    engineArchetype: 'inline_slot',
    isSubjective: false,
    isListening: false,
    maxHintLevel: 3,
    hintStepLabels: ['标空所在句主干', '展开前后句与逻辑关系', '查看本空答案与四项理由'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.cloze',
    promptTemplateId: 'prompt.cloze.v1',
    acceptanceCaseIds: ['N02'],
  },
  netem_reading: {
    type: 'netem_reading',
    displayName: '考研阅读理解 A',
    engineArchetype: 'reading_choice',
    isSubjective: false,
    isListening: false,
    maxHintLevel: 3,
    hintStepLabels: ['标出题干关键词', '在全文找原词', '查看本题答案与依据'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.netem_reading',
    promptTemplateId: 'prompt.netem_reading.v1',
    acceptanceCaseIds: ['R05', 'N03'],
  },
  order: {
    type: 'order',
    displayName: '考研英一段落排序',
    engineArchetype: 'inline_slot',
    isSubjective: false,
    isListening: false,
    maxHintLevel: 3,
    hintStepLabels: ['标接缝代词与连接线索', '提示前后段承接关系', '仅揭晓当前空位段落'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.order',
    promptTemplateId: 'prompt.order.v1',
    acceptanceCaseIds: ['T01', 'N04', 'N10'],
  },
  underlined_en_zh: {
    type: 'underlined_en_zh',
    displayName: '考研英一划线英译汉',
    engineArchetype: 'translation_alignment',
    isSubjective: true,
    isListening: false,
    maxHintLevel: 3,
    hintStepLabels: ['标核心主谓宾主干', '标修饰范围与指代关系', '查看本处意群与合句参考'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.underlined_en_zh',
    promptTemplateId: 'prompt.underlined_en_zh.v1',
    acceptanceCaseIds: ['A07', 'N07'],
  },
  reply: {
    type: 'reply',
    displayName: '考研英一回信应用文',
    engineArchetype: 'subjective_writing',
    isSubjective: true,
    isListening: false,
    maxHintLevel: 3,
    hintStepLabels: ['圈受众与必须响应任务', '勾选逐项回应提纲', '查看称呼与常用表达'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.reply',
    promptTemplateId: 'prompt.reply.v1',
    acceptanceCaseIds: ['A07', 'N08'],
  },
  table: {
    type: 'table',
    displayName: '考研英一表格作文',
    engineArchetype: 'subjective_writing',
    isSubjective: true,
    isListening: false,
    maxHintLevel: 3,
    hintStepLabels: ['圈对象、单位与时间口径', '确定比较行列与事实/原因边界', '查看比较与评论填槽句型'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.table',
    promptTemplateId: 'prompt.table.v1',
    acceptanceCaseIds: ['T02', 'N09', 'N10'],
  },
  headings: {
    type: 'headings',
    displayName: '考研英二小标题',
    engineArchetype: 'reading_choice',
    isSubjective: false,
    isListening: false,
    maxHintLevel: 3,
    hintStepLabels: ['标段内高频主题词', '标主题句与转折线索', '揭晓本段标题与易混对比'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.headings',
    promptTemplateId: 'prompt.headings.v1',
    acceptanceCaseIds: ['N05', 'N10'],
  },
  passage_en_zh: {
    type: 'passage_en_zh',
    displayName: '考研英二整段英译汉',
    engineArchetype: 'translation_alignment',
    isSubjective: true,
    isListening: false,
    maxHintLevel: 3,
    hintStepLabels: ['找当前句主干', '提示跨句代词与连接关系', '查看当前句中文参考'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.passage_en_zh',
    promptTemplateId: 'prompt.passage_en_zh.v1',
    acceptanceCaseIds: ['A07', 'N07'],
  },
  invitation: {
    type: 'invitation',
    displayName: '考研英二邀请邮件',
    engineArchetype: 'subjective_writing',
    isSubjective: true,
    isListening: false,
    maxHintLevel: 3,
    hintStepLabels: ['圈受众与介绍/邀请任务', '勾选段落提纲与语气', '查看邀请常用表达与落款'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.invitation',
    promptTemplateId: 'prompt.invitation.v1',
    acceptanceCaseIds: ['A07', 'N08'],
  },
  chart: {
    type: 'chart',
    displayName: '考研英二图表作文',
    engineArchetype: 'subjective_writing',
    isSubjective: true,
    isListening: false,
    maxHintLevel: 3,
    hintStepLabels: ['圈活动类别、比例与单位', '区分静态对比与原因解释', '查看比较与评论填槽句型'],
    allowTranslation: true,
    pedagogyPolicyId: 'policy.chart',
    promptTemplateId: 'prompt.chart.v1',
    acceptanceCaseIds: ['T02', 'N09', 'N10'],
  },
};

export function getQuestionTypeSpec(type: QuestionType): QuestionTypeSpec {
  return QUESTION_TYPE_REGISTRY[type];
}
