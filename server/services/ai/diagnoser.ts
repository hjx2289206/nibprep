import type { QuestionType } from '../../../shared/questionTypes.js';

export interface ErrorHypothesis {
  status: 'hypothesis' | 'confirmed' | 'not_applicable';
  tag: string;
  question?: string;
}

/**
 * Independent Diagnoser Module (§7.3 & §7.4).
 * Produces explicitly deniable hypotheses rather than asserting learner weakness.
 */
export function buildErrorHypothesis(params: {
  questionType: QuestionType;
  selectedAnswer: string | null;
  correctAnswer: string;
  selectedRelation?: string;
}): ErrorHypothesis {
  if (!params.selectedAnswer) {
    return {
      status: 'not_applicable',
      tag: 'unanswered_or_revealed',
    };
  }
  if (params.selectedAnswer === params.correctAnswer) {
    return {
      status: 'not_applicable',
      tag: 'correct_selection',
    };
  }

  if (params.questionType === 'paragraph_match') {
    if (params.selectedRelation === 'misleading_fact') {
      return {
        status: 'hypothesis',
        tag: 'partial_keyword_overlap',
        question: '你选的段落只命中了部分原词，是没看清主语，还是没有同时核对第二个定位词？',
      };
    }
    return {
      status: 'hypothesis',
      tag: 'keyword_miss_or_paraphrase',
      question: '这道题是没找到定位词，还是把词形相近的词当成了原词？',
    };
  }

  if (params.questionType === 'cet_reading' || params.questionType === 'netem_reading') {
    if (params.selectedRelation === 'misleading_fact') {
      return {
        status: 'hypothesis',
        tag: 'distractor_true_fact_wrong_question',
        question: '这个选项确实在原文出现过，但没有回答题干的设问方向。是定位到了前一句，还是手滑误选？',
      };
    }
    return {
      status: 'hypothesis',
      tag: 'unsupported_inference',
      question: '这个选项在原文中没有直接证据，你是凭常识推断的，还是没定位到依据句？',
    };
  }

  return {
    status: 'hypothesis',
    tag: 'general_mismatch',
    question: '这道题的卡点更接近定位、理解还是误触？你可以直接纠正，系统会据此调整后续建议。',
  };
}
