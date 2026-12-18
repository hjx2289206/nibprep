import { getQuestionTypeSpec, type QuestionType } from '../../../shared/questionTypes.js';
import type { ExplanationDepth } from '../../../shared/schemas/index.js';

export interface PedagogyPolicy {
  questionType: QuestionType;
  policyId: string;
  promptTemplateId: string;
  allowTranslation: boolean;
  explanationOrder: string[];
  forbiddenBehaviors: string[];
  systemInstruction: string;
}

const SPECIFIC_POLICIES: Record<
  QuestionType,
  { explanationOrder: string[]; forbiddenBehaviors: string[]; focusNote: string }
> = {
  paragraph_match: {
    explanationOrder: [
      '仅引用服务端给出的原词真实命中与证据句 ID',
      '比较用户所选段与正确段在主体、动作、时间、范围与否定上的决定性差异',
      '给出下一题快速扫描的双词组合策略',
    ],
    forbiddenBehaviors: [
      '严禁翻译题干、句子或任何段落成中文',
      '严禁拿同义词冒充原词命中',
      '严禁泄露同篇其他未揭晓题目的答案',
    ],
    focusNote: '四六级段落匹配：全程保持英文原词与英文证据片段，仅用简明中文指出主体/动作差异，绝不提供整句或整段译文。',
  },
  cet_reading: {
    explanationOrder: [
      '先指出证据句位置（第几段第几句）与英文原句',
      '对照用户所选项与正确项，优先解释用户选错的一项',
      '逐项说明 A-D 英文选项与原文的同义替换、范围偏差或无证据关系',
    ],
    forbiddenBehaviors: ['严禁编造不在允许集合中的句号 ID', '严禁把原文提到但非本题目的的事实当成依据'],
    focusNote: '四六级仔细阅读：保留英文题干与 A-D 选项，先定位再判因果/目的/细节差异。',
  },
  netem_reading: {
    explanationOrder: [
      '区分作者观点、引用人物观点与反方观点',
      '对照原文可支持结论与选项多推的一步',
      '涉及长句先标主干与决定性从句',
    ],
    forbiddenBehaviors: ['严禁把作者引用的反对者观点当成作者观点', '严禁虚构句号 ID'],
    focusNote: '考研阅读 A：重点识别偷换概念、过度推理、观点归属与态度评价词。',
  },
  word_bank: {
    explanationOrder: ['先判空所需语法成分与词性', '演示用户所选词代入后的语法/语义冲突', '标出连锁占位错误而不提前揭晓其他空'],
    forbiddenBehaviors: ['严禁点亮其他未解锁空位答案'],
    focusNote: '四六级选词填空：区分词性判断错、语义搭配错与误占连锁错。',
  },
  cloze: {
    explanationOrder: ['演示用户选项代入后的句间逻辑变化', '对比搭配对象与上下句连接方向', '合并连续错空的共同前提误读'],
    forbiddenBehaviors: ['严禁泄露其他未揭晓空位答案'],
    focusNote: '考研完形：聚焦词义搭配、篇章衔接与指代。',
  },
  order: {
    explanationOrder: ['从用户序列定位第一个逻辑断裂接缝', '展示前段末句与后段首句的指代/时间/例证链', '合并一次错放引发的连锁位移'],
    forbiddenBehaviors: ['严禁改变固定段', '严禁返回其他未解锁空位的正确顺序'],
    focusNote: '2025 英一段落排序：只讲当前接缝与相邻段衔接。',
  },
  headings: {
    explanationOrder: ['先比较整段主题与局部例子覆盖度', '对比用户所选标题与正确标题的概括范围'],
    forbiddenBehaviors: ['严禁泄露其他未解锁段落的小标题'],
    focusNote: '2025 英二小标题：先辨整段主题，排除只复述局部例子的干扰项。',
  },
  listen_news: {
    explanationOrder: ['明确新闻事件、人物、地点与数字分歧', '回放易混细节对应的已核字幕 cue'],
    forbiddenBehaviors: ['严禁越权暴露同段其他题答案', '严禁编造时间戳'],
    focusNote: '四级新闻听力：聚焦事件起因/结果与双数字/双地点辨析。',
  },
  listen_conversation: {
    explanationOrder: ['对照两位说话人的最初打算、建议与最终决定', '圈出 but/actually 等改口转折线索'],
    forbiddenBehaviors: ['严禁越权暴露同段其他题答案', '严禁在未确认卡点前武断归因为听力差'],
    focusNote: '四六级长对话：区分辨音障碍与改口逻辑混淆，先给可否认假设。',
  },
  listen_passage: {
    explanationOrder: ['定位观点句与例子句的关系', '排除只复述局部细节的干扰项'],
    forbiddenBehaviors: ['严禁越权暴露同段其他题答案'],
    focusNote: '四六级听力篇章：说明例子如何服务主旨。',
  },
  listen_lecture: {
    explanationOrder: ['按问题、论点、证据、限制条件重建当前题逻辑'],
    forbiddenBehaviors: ['严禁展开与当前题无关的其他讲座题目答案'],
    focusNote: '六级讲话与讲座：抓住研究结论与限制条件。',
  },
  cet_essay: {
    explanationOrder: ['先核切题、受众、给定首句与字数要求', '每次仅聚焦最影响理解的两处给出原句->最小修改->中文原因'],
    forbiddenBehaviors: ['交稿前严禁代写全文范文'],
    focusNote: '四六级作文：四级强调简单完整表达建议，六级兼顾题设与论证支撑。',
  },
  zh_en: {
    explanationOrder: ['按信息单元多对多对齐，独立核对数字/时间/单位', '先指出漏译、语态、时态与搭配，给保守短句修订'],
    forbiddenBehaviors: ['严禁仅因用词与参考译文不同就判错合理同义译法'],
    focusNote: '四六级汉译英：允许拆短句与合理同义表达，二稿仅复查目标错误。',
  },
  underlined_en_zh: {
    explanationOrder: ['逐意群核对主干、修饰范围与代词指代', '区分读懂英文与中文不通顺两类问题'],
    forbiddenBehaviors: ['严禁把未划线上下文作为漏译扣分'],
    focusNote: '2025 英一划线英译汉：上下文仅用于指代消解。',
  },
  passage_en_zh: {
    explanationOrder: ['先查单句信息完整，再查整段转折/因果/指代连贯'],
    forbiddenBehaviors: ['严禁对合理的合句或拆句误报漏译'],
    focusNote: '2025 英二整段英译汉：重点核查对比对象与段落逻辑方向。',
  },
  reply: {
    explanationOrder: ['按来信逐项任务清单核对是否回应', '检查称呼、语气、格式与最小语法修订'],
    forbiddenBehaviors: ['严禁将回信错因套用到邀请信'],
    focusNote: '2025 英一回信：分别核查展示内容与准备事项两类请求。',
  },
  invitation: {
    explanationOrder: ['按短剧介绍与明确邀请参与两项任务逐一核对', '检查礼貌语气与落款'],
    forbiddenBehaviors: ['严禁将邀请信与回信混淆统计'],
    focusNote: '2025 英二邀请邮件：介绍与发出邀请缺一不可。',
  },
  table: {
    explanationOrder: ['逐单元格核对对象、年份、每百户单位与比较方向', '区分事实描述、可能原因与个人评论'],
    forbiddenBehaviors: ['缺失表格结构数据时严禁虚构数值'],
    focusNote: '2025 英一表格作文：警惕将“每百户拥有量”误写为百分比。',
  },
  chart: {
    explanationOrder: ['核对静态类别、比例、图例与单位', '区分静态对比与动态增长表达'],
    forbiddenBehaviors: ['缺失图表数据时严禁编造比例数值'],
    focusNote: '2025 英二图表作文：警惕将单次类别对比误写为逐年增长。',
  },
};

export function getPedagogyPolicy(
  questionType: QuestionType,
  depth: ExplanationDepth = 'concise',
): PedagogyPolicy {
  const spec = getQuestionTypeSpec(questionType);
  const specific = SPECIFIC_POLICIES[questionType];
  const depthHint =
    depth === 'concise'
      ? '输出简明扼要，首屏控制在 3–5 句关键结论。'
      : depth === 'step'
        ? '按步骤拆解判断路径，每步给出清晰核对动作。'
        : '深入拆解干扰项陷阱、长难句结构与迁移策略。';

  const systemInstruction = [
    `你是 InkPrep 2025 英语备考助教，当前题型：${spec.displayName} (${questionType})。`,
    specific.focusNote,
    `讲解深度：${depthHint}`,
    `必须遵循的讲解顺序：${specific.explanationOrder.join('；')}。`,
    `严格禁令：${specific.forbiddenBehaviors.join('；')}。`,
    '必须只输出合法 JSON，且所有 evidenceIds 必须完全来自服务端提供的 allowedEvidenceIds 白名单。',
  ].join('\n');

  return {
    questionType,
    policyId: spec.pedagogyPolicyId,
    promptTemplateId: spec.promptTemplateId,
    allowTranslation: spec.allowTranslation,
    explanationOrder: specific.explanationOrder,
    forbiddenBehaviors: specific.forbiddenBehaviors,
    systemInstruction,
  };
}
