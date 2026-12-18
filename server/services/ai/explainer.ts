import { formatClockMs } from '../../../shared/audioClock.js';
import { getQuestionTypeSpec } from '../../../shared/questionTypes.js';
import { loadReadingGuidance } from '../readingGuidance.js';
import { currentUserId } from '../../auth/identity.js';
import { demoStore } from '../../db/database.js';
import crypto from 'node:crypto';
import type { DbClient } from '../../db/database.js';
import type { AIStatus, ExplanationDepth, FallbackReason } from '../../../shared/schemas/index.js';
import type {
  ListeningFixtureSegment,
  ListeningQuestionSpec,
  ReadingFixtureMaterial,
  ReadingFixtureQuestion,
} from '../../../shared/demo/regressionFixtures.js';
import { listSkillSnapshots, type SkillSnapshotRecord } from './skillUpdater.js';
import { callLlmJson } from './llmAdapter.js';
import { getPedagogyPolicy } from './pedagogyPolicies.js';
import {
  assertAiAllowedInMode,
  validateTutorOutput,
  type TutorResponsePayload,
} from './guardrails.js';
import { buildErrorHypothesis } from './diagnoser.js';
import {
  evaluateClozeContextContrast,
  evaluateHeadingsMainIdea,
  evaluateReadingScopeAndAttribution,
} from './nonListeningPedagogy.js';

export interface ExplainResult {
  turnId: string;
  requestId: string;
  itemId: string;
  action: 'explain' | 'follow_up';
  aiStatus: AIStatus;
  fallbackReason?: FallbackReason;
  modelName: string;
  promptTemplateId: string;
  isAnswerUnlocked: boolean;
  allowTranslation: boolean;
  evidenceLocationLabel?: string;
  evidenceExcerpt?: string;
  groundTruthAnswer?: string;
  optionsAnalysis?: Array<{ key: string; text: string; analysisZh: string; evidenceRelation: string }>;
  payload: TutorResponsePayload;
  cached?: boolean;
}

function buildDeterministicFallbackPayload(params: {
  question: ReadingFixtureQuestion;
  selectedAnswer: string | null;
  isAnswerUnlocked: boolean;
  hintLevel: number;
  action: 'explain' | 'follow_up';
  userMessage?: string;
}): TutorResponsePayload {
  const { question, selectedAnswer, isAnswerUnlocked, hintLevel, action, userMessage } = params;

  // A05: Before answer is unlocked, NEVER reveal the answer or unrevealed evidence!
  if (!isAnswerUnlocked) {
    const kwList = question.keywords.map((k) => k.text).join(', ');
    if (question.type === 'paragraph_match' && userMessage && /翻译|中文|什么意思/.test(userMessage)) {
      return {
        evidenceIds: [],
        explanation:
          '段落匹配练习全程遵循免翻译训练规则：不提供题干或段落译文。请用原词定位并核对主体与动作；遇到单个生词可直接点击该英文词查词卡。',
        strategy: `当前处于第 ${hintLevel} 层提示，建议优先围绕原词（${kwList}）排查主语与动作是否匹配。`,
      };
    }
    return {
      evidenceIds: [],
      explanation: `当前处于第 ${hintLevel} 层提示，尚未核对或揭晓答案，暂时隐藏正确答案与最终依据句。建议先核对题干关键词（${kwList}）在文中的主语、动作和限定范围。`,
      strategy: '如需进一步推进，请主动点击下一层提示或提交核对本题。',
    };
  }

  // Answer is unlocked by checking or the final hint.
  if (question.type === 'paragraph_match' && userMessage && /翻译|中文|什么意思/.test(userMessage)) {
    return {
      evidenceIds: question.evidenceSentenceIds,
      explanation: `段落匹配禁用整句或段落译文。请直接核对 ${question.evidenceLocationLabel} 的英文片段：“${question.evidenceExcerpt}”，并将主体与动作和题干逐词对照。`,
      minimalContrast: selectedAnswer && selectedAnswer !== question.answer
        ? `你选了 ${selectedAnswer}，而本题应为 ${question.answer}：请对比两段中的主语对象是否同时匹配题干。`
        : undefined,
      strategy: '单个不认识的词请直接点击正文单词弹出词卡，不破坏免翻译定位训练。',
    };
  }

  const selectedOpt = selectedAnswer
    ? question.options.find((o) => o.key === selectedAnswer)
    : undefined;
  const hypothesis = buildErrorHypothesis({
    questionType: question.type,
    selectedAnswer,
    correctAnswer: question.answer,
    selectedRelation: selectedOpt?.evidenceRelation,
  });

  // Day 5 #2-4: Wire N03 reading scope & attribution pedagogy directly into tutor explain flow!
  let n03Extra = '';
  if ((question.type === 'cet_reading' || question.type === 'netem_reading') && selectedAnswer && selectedAnswer !== question.answer) {
    const n03 = evaluateReadingScopeAndAttribution({
      questionType: question.type,
      itemId: question.itemId,
      userCircledEvidenceIds: question.evidenceSentenceIds,
      trueEvidenceIds: question.evidenceSentenceIds,
      selectedOption: selectedAnswer,
      correctOption: question.answer,
    });
    n03Extra = ` 【范围与归属辨析】${n03.diagnosisZh}`;
  }

  if (action === 'follow_up' && userMessage) {
    const contrast =
      selectedOpt && selectedAnswer !== question.answer
        ? `你所选 ${selectedAnswer}（${selectedOpt.text}）的核心问题是：${selectedOpt.analysisZh}`
        : `本题正确项为 ${question.answer}，关键依据在 ${question.evidenceLocationLabel}（“${question.evidenceExcerpt}”）。`;
    return {
      evidenceIds: question.evidenceSentenceIds,
      explanation: `${contrast} 针对你的追问「${userMessage}」，请重点对照英文原文中的主语、动作与目的/范围限定词，不要只看是否出现单个重复原词。`,
      minimalContrast: contrast,
      strategy: '可先收起解析，在原文中重新圈出决定性短语，再换下一题检验。',
      diagnosis: hypothesis,
      checkQuestion: '回到依据句，是哪两个英文词直接排除了你原先的选项？',
    };
  }

  const wrongPrefix =
    selectedOpt && selectedAnswer !== question.answer
      ? `你选了 ${selectedAnswer}：${selectedOpt.analysisZh} `
      : selectedAnswer === question.answer
        ? `你选对了 ${question.answer}。`
        : '你主动查看了本题解析。';

  return {
    evidenceIds: question.evidenceSentenceIds,
    explanation: `${wrongPrefix}${question.reviewedExplanationZh}${n03Extra}`,
    minimalContrast:
      selectedOpt && selectedAnswer !== question.answer
        ? `${selectedAnswer} 错因：${selectedOpt.analysisZh}`
        : `正确依据：${question.evidenceLocationLabel}`,
    strategy:
      question.type === 'paragraph_match'
        ? '先用双词组合定位候选段，再核对主体与动作。'
        : '先定位原文依据句，再对照题干设问词排除偷换事实的干扰项。',
    diagnosis: hypothesis,
    checkQuestion: '如果不看选项，你能指出依据句中哪一个短语直接回答了题干吗？',
  };
}

async function cachedTutorTurn(
  params: { db: DbClient; attemptId: string; question: { itemId: string }; requestId: string; action: string },
  unlocked: boolean,
): Promise<ExplainResult | undefined> {
  const attempt = await params.db.queryOne(
    'SELECT 1 FROM attempts WHERE attempt_id = $1 AND user_id = $2',
    [params.attemptId, currentUserId()],
  );
  if (!attempt) {
    throw Object.assign(new Error('会话不存在或无权访问。'), {
      statusCode: 404, code: 'ATTEMPT_NOT_FOUND',
    });
  }
  const row = await params.db.queryOne('SELECT attempt_id, item_id, action, response_json FROM tutor_turns WHERE request_id = $1', [params.requestId]);
  if (!row) return;
  const saved: ExplainResult = JSON.parse(String(row.response_json));
  if (row.attempt_id !== params.attemptId || row.item_id !== params.question.itemId ||
      row.action !== params.action || (saved.isAnswerUnlocked && !unlocked)) {
    throw Object.assign(new Error('请为当前题目重新发起讲解请求。'), {
      statusCode: 409, code: 'TUTOR_REQUEST_CONFLICT',
    });
  }
  return { ...saved, cached: true };
}

export async function explainOrFollowUp(params: {
  db: DbClient;
  attemptId: string;
  mode: 'practice' | 'exam';
  fixture: ReadingFixtureMaterial;
  question: ReadingFixtureQuestion;
  itemState: {
    hint_level: number;
    draft_answer: string | null;
    revealed_at: string | null;
    checked_at: string | null;
  };
  requestId: string;
  action: 'explain' | 'follow_up';
  depth: ExplanationDepth;
  userMessage?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ExplainResult> {
  assertAiAllowedInMode(params.mode);

  const maxHintLevel = params.fixture.exam === 'CET4' ? getQuestionTypeSpec(params.question.type).maxHintLevel : 3;
  const isAnswerUnlocked =
    params.itemState.hint_level >= maxHintLevel ||
    Boolean(params.itemState.revealed_at) ||
    Boolean(params.itemState.checked_at);
  const cached = await cachedTutorTurn(params, isAnswerUnlocked);
  if (cached) return cached;

  const policy = getPedagogyPolicy(params.question.type, params.depth);
  const allowedEvidenceIds = isAnswerUnlocked ? params.question.evidenceSentenceIds : [];

  const userPrompt = JSON.stringify(
    {
      action: params.action,
      itemId: params.question.itemId,
      questionType: params.question.type,
      stem: params.question.stem,
      options: params.question.options.map((o) => ({ key: o.key, text: o.text })),
      selectedAnswer: params.itemState.draft_answer,
      hintLevel: params.itemState.hint_level,
      isAnswerUnlocked,
      allowedEvidenceIds,
      evidenceExcerpt: isAnswerUnlocked ? params.question.evidenceExcerpt : null,
      groundTruthAnswer: isAnswerUnlocked ? params.question.answer : null,
      allowTranslation: policy.allowTranslation,
      userMessage: params.userMessage ?? null,
      outputSchemaHint:
        '{"evidenceIds": string[], "explanation": string, "minimalContrast"?: string, "strategy"?: string, "checkQuestion"?: string}',
    },
    null,
    2,
  );

  let aiStatus: AIStatus = 'fallback_unverified';
  let fallbackReason: FallbackReason | undefined;
  let modelName = 'reviewed-fallback';
  let latencyMs = 0;
  let finalPayload: TutorResponsePayload | undefined;

  // Attempt up to 2 calls if validation fails once (§7.6)
  for (let attemptNo = 1; attemptNo <= 2; attemptNo++) {
    const llmRes = await callLlmJson(
      [
        { role: 'system', content: policy.systemInstruction },
        { role: 'user', content: userPrompt },
      ],
      params.env,
    );
    modelName = llmRes.model;
    latencyMs += llmRes.latencyMs;

    if (!llmRes.ok || !llmRes.content) {
      aiStatus = 'fallback_unverified';
      fallbackReason = llmRes.fallbackReason ?? 'provider_error';
      break;
    }

    const check = validateTutorOutput(llmRes.content, {
      questionType: params.question.type,
      allowTranslation: policy.allowTranslation,
      allowedEvidenceIds,
      groundTruthAnswer: params.question.answer,
      isAnswerUnlocked,
      mode: params.mode,
    });

    if (check.valid && check.parsed) {
      aiStatus = 'verified_llm';
      fallbackReason = undefined;
      finalPayload = check.parsed;
      break;
    }

    aiStatus = 'fallback_unverified';
    fallbackReason = 'validation_failed';
  }

  if (!finalPayload) {
    const fallbackQuestion =
      isAnswerUnlocked && params.fixture.exam === 'CET4' && params.question.type === 'cet_reading'
        ? {
            ...params.question,
            reviewedExplanationZh: (
              await loadReadingGuidance(params.db, params.question, params.fixture.paperId, params.fixture.paperVersion)
            ).explanation,
          }
        : params.question;
    finalPayload = buildDeterministicFallbackPayload({
      question: fallbackQuestion,
      selectedAnswer: params.itemState.draft_answer,
      isAnswerUnlocked,
      hintLevel: params.itemState.hint_level,
      action: params.action,
      userMessage: params.userMessage,
    });
  }

  const turnId = `turn-${crypto.randomUUID().slice(0, 12)}`;
  const result: ExplainResult = {
    turnId,
    requestId: params.requestId,
    itemId: params.question.itemId,
    action: params.action,
    aiStatus,
    fallbackReason,
    modelName,
    promptTemplateId: policy.promptTemplateId,
    isAnswerUnlocked,
    allowTranslation: policy.allowTranslation,
    evidenceLocationLabel: isAnswerUnlocked ? params.question.evidenceLocationLabel : undefined,
    evidenceExcerpt: isAnswerUnlocked ? params.question.evidenceExcerpt : undefined,
    groundTruthAnswer: isAnswerUnlocked ? params.question.answer : undefined,
    optionsAnalysis: isAnswerUnlocked ? params.question.options : undefined,
    payload: finalPayload,
  };

  const now = new Date().toISOString();
  const inserted = await params.db.execute(`INSERT INTO tutor_turns
        (turn_id, request_id, attempt_id, item_id, action, selected_answer, visible_evidence_json, preference_version, prompt_template_id, model_name, latency_ms, ai_status, fallback_reason, user_message, response_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, $9, $10, $11, $12, $13, $14, $15) ON CONFLICT (request_id) DO NOTHING`, [turnId, params.requestId, params.attemptId, params.question.itemId, params.action, params.itemState.draft_answer, JSON.stringify(allowedEvidenceIds), policy.promptTemplateId, modelName, latencyMs, aiStatus, fallbackReason ?? null, params.userMessage ?? null, JSON.stringify(result), now]);
  if (inserted.rowCount === 0) {
    const existing = await cachedTutorTurn(params, isAnswerUnlocked);
    if (existing) return existing;
  }

  return result;
}

function buildListeningFallbackPayload(params: {
  segment: ListeningFixtureSegment;
  question: ListeningQuestionSpec;
  selectedAnswer: string | null;
  isAnswerUnlocked: boolean;
  hintLevel: number;
  action: 'explain' | 'follow_up';
  userMessage?: string;
  skillSnapshot?: SkillSnapshotRecord;
}): TutorResponsePayload {
  const { segment, question, selectedAnswer, isAnswerUnlocked, hintLevel, action, userMessage, skillSnapshot } =
    params;

  const askedMessage = (userMessage ?? '').trim();
  const askedPreview =
    askedMessage.length > 80 ? `${askedMessage.slice(0, 80)}…` : askedMessage;

  if (!isAnswerUnlocked) {
    if (!segment.isFixture && action === 'follow_up') {
      const listenFocus =
        segment.type === 'listen_conversation'
          ? '留意对话中的改口信号和最终决定'
          : segment.type === 'listen_news'
            ? '抓新闻开头与转折处的主体、动作和数字/时间'
            : '边听边记录题干关键词出现的位置及说话人的最终表述';
      return {
        evidenceIds: [],
        explanation: `当前为离线规则回退（未调用模型），且本题仍在第 ${hintLevel} 层提示，答案与依据句尚未揭晓，不能针对追问${askedPreview ? `「${askedPreview}」` : ''}生成讲解或提前透露答案。请先整段原速盲听，${listenFocus}；需要定点核对时再解锁字幕与证据标红。`,
        strategy: `先关闭字幕整段回听，${listenFocus}，再逐步进入局部回放和第 4 步核对。`,
        checkQuestion: '盲听时你抓住了题干问句指向的关键信息吗？',
      };
    }
    return {
      evidenceIds: [],
      explanation: `当前处于听力第 ${hintLevel} 层提示，本题答案尚未揭晓，暂不透露正确选项或同段其他题答案。可继续按需开启字幕、标红本题答案句或使用第 3 步局部回放。`,
      strategy: '听完当前片段后再核对，避免提前看答案失去辨音与逻辑验证机会。',
    };
  }

  const evCues = segment.cues.filter((c) => question.evidenceCueIds.includes(c.id));
  const timeLabel = evCues
    .map((c) => c.rangeMs.map(formatClockMs).join('–'))
    .join(' / ');
  if (!segment.isFixture) {
    const selected = question.options.find(o => o.key === selectedAnswer);
    const wrong = selected && selected.key !== question.answer;
    const evidence = evCues.map(c => c.text).join(' ');
    if (action === 'follow_up') {
      const evidenceText = evidence.trim();
      const offlineNotice =
        '当前为离线规则回退（未调用模型），不会编造证据句之外的讲解，也无法生成新的模型推理。';
      const questionNote = askedPreview ? `针对你的追问「${askedPreview}」：` : '';
      const selectedNote = wrong
        ? `你选了 ${selectedAnswer}（${selected?.text ?? ''}），本题原卷答案为 ${question.answer}。`
        : selectedAnswer === question.answer
          ? `你选的 ${selectedAnswer} 与本题原卷答案一致。`
          : `本题原卷答案为 ${question.answer}。`;
      if (!evidenceText) {
        return {
          evidenceIds: question.evidenceCueIds,
          explanation: `${offlineNotice}${questionNote}${selectedNote}本题证据句尚未完成对齐，暂无可引用的原文或可靠局部回听区间，请先整段回听当前片段并核对题干问句，待听校完成后再局部回听。`,
          minimalContrast: wrong
            ? `已记录你的选择 ${selectedAnswer}；证据句待校对前请以已核对的原卷答案 ${question.answer} 对照整段录音核对。`
            : undefined,
          strategy: '先关闭字幕整段原速回听，记录题干关键词出现的位置，再回到选项核对是否改写原意。',
          checkQuestion: '整段听完后，你能从原声中找到支持原卷答案的信息吗？',
        };
      }
      const askedSimple = /简单|通俗|简短/.test(askedMessage);
      const recap = askedSimple
        ? `离线规则无法改写为更通俗的模型讲解，只能保留材料原话：${question.reviewedExplanationZh} `
        : '';
      const replayTarget = timeLabel
        ? `${timeLabel} 的原句“${evidenceText}”`
        : `证据原句“${evidenceText}”`;
      return {
        evidenceIds: question.evidenceCueIds,
        explanation: `${offlineNotice}${questionNote}${selectedNote}${recap}现有依据只支持定位到${timeLabel ? ` ${timeLabel} ` : ''}的原句“${evidenceText}”；请关闭字幕局部回听${timeLabel ? ` ${timeLabel} ` : '这'}段原声，核对题干问句指向的人或事，再检查选项是否改变了原句意思。`,
        minimalContrast: wrong
          ? `你选的 ${selectedAnswer}（${selected?.text ?? ''}）与原卷答案 ${question.answer} 的差异，请回到${timeLabel ? ` ${timeLabel} ` : ''}的原句“${evidenceText}”逐词核对。`
          : `关键证据句${timeLabel ? `（${timeLabel}）` : ''}：“${evidenceText}”`,
        strategy: `先关闭字幕回听${replayTarget}，确认题干问句指向的关键词，再对照选项是否改写了原意。`,
        checkQuestion: '不看字幕重听证据句，你能直接说出支持原卷答案的关键词吗？',
      };
    }
    return {
      evidenceIds: question.evidenceCueIds,
      explanation: [timeLabel, question.reviewedExplanationZh].filter(Boolean).join(' · '),
      minimalContrast: wrong ? `你选了 ${selected.key}（${selected.text}）。请对照原句 “${evidence}” 核对差异。` : evidence,
      strategy: '先听清问句指向的人或事，再回听对应原句，检查选项是否改变了原意。',
      checkQuestion: '原句里哪个词或短语能支持这个选择？',
      diagnosis: wrong ? { status: 'hypothesis', tag: 'listening_uncertain_cause', question: '哪一步影响了你的判断？' } : undefined,
    };
  }
  const tags = skillSnapshot?.confirmedErrorTags ?? [];
  const isPerceptionWeak = tags.includes('speech_perception_missed_verb');
  const isRevisionWeak = tags.includes('initial_plan_confusion');

  if (action === 'follow_up' && userMessage) {
    const wantsSimple = /简单|通俗|简短/.test(userMessage);
    if (wantsSimple) {
      return {
        evidenceIds: question.evidenceCueIds,
        explanation: `${timeLabel}。简单说：前面说的是旧计划，But 后面才是改好的最终结果，所以选 ${question.answer}。`,
        strategy: '下次听到 But / actually 时，直接盯紧它后面紧跟的时间或地点。',
      };
    }
    const selOpt = selectedAnswer ? question.options.find((o) => o.key === selectedAnswer) : undefined;
    return {
      evidenceIds: question.evidenceCueIds,
      explanation: `${timeLabel}。${selOpt ? `你选的 ${selectedAnswer}（${selOpt.text}）之所以错：${selOpt.analysisZh}` : ''} 原声关键句是 "${evCues.map((c) => c.text).join(' ')}"，直接对应 ${question.answer}（同段其他题答案保持隐藏）。`,
      minimalContrast: selOpt && selectedAnswer !== question.answer ? selOpt.analysisZh : undefined,
      strategy: isPerceptionWeak
        ? '先关字幕原速回听这两句，专注捕捉动词 moved / 改口关键词。'
        : '听到两个候选词时，先区分“原计划”和“最终决定”再选。',
    };
  }

  // §7.4 Profile-differentiated explanation for A01!
  if (isPerceptionWeak && selectedAnswer !== question.answer) {
    return {
      evidenceIds: question.evidenceCueIds,
      explanation: `${timeLabel}。结合你最近多次「看字幕就能改对、但盲听没听清关键动词」的记录：先用局部原声重听 "${evCues.map((c) => c.text).join(' ')}" 这一小段，关掉字幕再辨认一次改口后的核心信息（正确项 ${question.answer}）。`,
      minimalContrast: '当前优先攻克「弱读与连读辨音」，而非重复讲基础词义。',
      strategy: '局部原速回听（关闭字幕）→ 换一段带时间/地点变更的新对话做盲听复测。',
      diagnosis: {
        status: 'hypothesis',
        tag: 'speech_perception_missed_verb',
        question: '这一次也是没听清 moved / 改口词本身，还是听清了但没反应过来？',
      },
      checkQuestion: '关掉字幕再听这两句，能听出 But 后面紧跟的动词和最终结果吗？',
    };
  }

  if (isRevisionWeak && selectedAnswer !== question.answer) {
    return {
      evidenceIds: question.evidenceCueIds,
      explanation: `${timeLabel}。结合你最近多次「两个信息都听到了，但把原计划当成最终决定」的记录：前面提到的只是最初打算，But 后面的 "${evCues.map((c) => c.text).join(' ')}" 才是最终安排，所以选 ${question.answer}。`,
      minimalContrast: '两个日期/地点都出现时，必须先区分「原计划」与「改口后的最终安排」。',
      strategy: '在新对话中先刻意捕捉 but / actually / instead 等改口信号词，再做选择。',
      diagnosis: {
        status: 'hypothesis',
        tag: 'initial_plan_confusion',
        question: '你是听见了前面那个选项就直接选了，还是不确定问题问的是最终安排？',
      },
      checkQuestion: '请指出原声中哪一个转折词推翻了最初的计划？',
    };
  }

  const selOpt = selectedAnswer ? question.options.find((o) => o.key === selectedAnswer) : undefined;
  return {
    evidenceIds: question.evidenceCueIds,
    explanation: `${timeLabel}。${selOpt && selectedAnswer !== question.answer ? `你选了 ${selectedAnswer}：${selOpt.analysisZh} ` : ''}${question.reviewedExplanationZh}`,
    minimalContrast:
      selOpt && selectedAnswer !== question.answer
        ? `${selectedAnswer} 错因：${selOpt.analysisZh}`
        : `关键证据句：${evCues.map((c) => c.text).join(' ')}`,
    strategy: '可先用第 3 步局部回听对照原声，再换一段新材料独立验证。',
    diagnosis:
      selectedAnswer && selectedAnswer !== question.answer
        ? {
            status: 'hypothesis',
            tag: 'listening_uncertain_cause',
            question: '你是没听清后半句，还是听到了两个选项但没分辨出改口？',
          }
        : undefined,
    checkQuestion: '如果不看字幕重听这两句，你能直接说出决定答案的关键词吗？',
  };
}

export async function explainListeningOrFollowUp(params: {
  db: DbClient;
  userId: string;
  attemptId: string;
  mode: 'practice' | 'exam';
  segment: ListeningFixtureSegment;
  question: ListeningQuestionSpec;
  itemState: {
    hint_level: number;
    draft_answer: string | null;
    revealed_at: string | null;
    checked_at: string | null;
  };
  requestId: string;
  action: 'explain' | 'follow_up';
  depth: ExplanationDepth;
  userMessage?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ExplainResult> {
  assertAiAllowedInMode(params.mode);

  const isAnswerUnlocked =
    params.itemState.hint_level >= 4 ||
    Boolean(params.itemState.revealed_at) ||
    Boolean(params.itemState.checked_at);
  const cached = await cachedTutorTurn(params, isAnswerUnlocked);
  if (cached) return cached;

  const policy = getPedagogyPolicy(params.question.type, params.depth);
  const allowedEvidenceIds = isAnswerUnlocked ? params.question.evidenceCueIds : [];
  const snapshots = await listSkillSnapshots(params.segment.isFixture ? demoStore(params.db) : params.db, params.userId, params.segment.exam);
  const skillSnapshot = snapshots.find((s) => s.skillId === params.question.skillId);

  const spokenCue = params.segment.cues.find((c) => c.id === params.question.spokenCueId);
  const evCues = params.segment.cues.filter((c) => params.question.evidenceCueIds.includes(c.id));

  const userPrompt = JSON.stringify(
    {
      action: params.action,
      segmentId: params.segment.segmentId,
      itemId: params.question.itemId,
      questionType: params.question.type,
      spokenQuestion: isAnswerUnlocked ? spokenCue?.text ?? null : null,
      options: params.question.options.map((o) => ({ key: o.key, text: o.text })),
      selectedAnswer: params.itemState.draft_answer,
      hintLevel: params.itemState.hint_level,
      isAnswerUnlocked,
      allowedEvidenceIds,
      evidenceCues: isAnswerUnlocked ? evCues.map((c) => ({ id: c.id, rangeMs: c.rangeMs, text: c.text })) : [],
      groundTruthAnswer: isAnswerUnlocked ? params.question.answer : null,
      learnerSkillHistory: skillSnapshot
        ? {
            skillId: skillSnapshot.skillId,
            independentCorrect: skillSnapshot.independentCorrect,
            independentTotal: skillSnapshot.independentTotal,
            confirmedErrorTags: skillSnapshot.confirmedErrorTags,
            status: skillSnapshot.status,
          }
        : null,
      userMessage: params.userMessage ?? null,
      outputSchemaHint:
        '{"evidenceIds": string[], "explanation": string, "minimalContrast"?: string, "strategy"?: string, "diagnosis"?: {"status":"hypothesis"|"confirmed"|"not_applicable","tag":string,"question"?:string}, "checkQuestion"?: string}',
    },
    null,
    2,
  );

  let aiStatus: AIStatus = 'fallback_unverified';
  let fallbackReason: FallbackReason | undefined;
  let modelName = 'reviewed-fallback';
  let latencyMs = 0;
  let finalPayload: TutorResponsePayload | undefined;

  for (let attemptNo = 1; attemptNo <= 2; attemptNo++) {
    const llmRes = await callLlmJson(
      [
        { role: 'system', content: policy.systemInstruction },
        { role: 'user', content: userPrompt },
      ],
      params.env,
    );
    modelName = llmRes.model;
    latencyMs += llmRes.latencyMs;

    if (!llmRes.ok || !llmRes.content) {
      aiStatus = 'fallback_unverified';
      fallbackReason = llmRes.fallbackReason ?? 'provider_error';
      break;
    }

    const check = validateTutorOutput(llmRes.content, {
      questionType: params.question.type,
      allowTranslation: policy.allowTranslation,
      allowedEvidenceIds,
      groundTruthAnswer: params.question.answer,
      isAnswerUnlocked,
      mode: params.mode,
    });

    if (check.valid && check.parsed) {
      aiStatus = 'verified_llm';
      fallbackReason = undefined;
      finalPayload = check.parsed;
      break;
    }

    aiStatus = 'fallback_unverified';
    fallbackReason = 'validation_failed';
  }

  if (!finalPayload) {
    finalPayload = buildListeningFallbackPayload({
      segment: params.segment,
      question: params.question,
      selectedAnswer: params.itemState.draft_answer,
      isAnswerUnlocked,
      hintLevel: params.itemState.hint_level,
      action: params.action,
      userMessage: params.userMessage,
      skillSnapshot,
    });
  }

  const turnId = `turn-${crypto.randomUUID().slice(0, 12)}`;
  const result: ExplainResult = {
    turnId,
    requestId: params.requestId,
    itemId: params.question.itemId,
    action: params.action,
    aiStatus,
    fallbackReason,
    modelName,
    promptTemplateId: policy.promptTemplateId,
    isAnswerUnlocked,
    allowTranslation: policy.allowTranslation,
    evidenceLocationLabel: isAnswerUnlocked ? evCues.map((c) => c.id).join(', ') : undefined,
    evidenceExcerpt: isAnswerUnlocked ? evCues.map((c) => c.text).join(' ') : undefined,
    groundTruthAnswer: isAnswerUnlocked ? params.question.answer : undefined,
    optionsAnalysis: isAnswerUnlocked
      ? params.question.options.map((o) => ({ ...o, evidenceRelation: o.key === params.question.answer ? 'supported' : 'distractor' }))
      : undefined,
    payload: finalPayload,
  };

  const now = new Date().toISOString();
  const inserted = await params.db.execute(`INSERT INTO tutor_turns
        (turn_id, request_id, attempt_id, item_id, action, selected_answer, visible_evidence_json, preference_version, prompt_template_id, model_name, latency_ms, ai_status, fallback_reason, user_message, response_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, $9, $10, $11, $12, $13, $14, $15) ON CONFLICT (request_id) DO NOTHING`, [turnId, params.requestId, params.attemptId, params.question.itemId, params.action, params.itemState.draft_answer, JSON.stringify(allowedEvidenceIds), policy.promptTemplateId, modelName, latencyMs, aiStatus, fallbackReason ?? null, params.userMessage ?? null, JSON.stringify(result), now]);
  if (inserted.rowCount === 0) {
    const existing = await cachedTutorTurn(params, isAnswerUnlocked);
    if (existing) return existing;
  }

  return result;
}
