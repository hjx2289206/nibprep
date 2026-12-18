import { QUESTION_TYPE_REGISTRY, type QuestionType } from '@shared/questionTypes';
const labels: Record<string, string> = {
  'listening.detail_location': '听力细节定位',
  'listening.final_decision': '辨别最终决定',
  'listening.speaker_role': '判断说话人身份',
  'listening.time_number': '辨听时间和数字',
  'reading.activity': '阅读理解',
  'reading.detail_purpose': '分析细节与意图',
  'reading.keyword_match': '关键词匹配',
  'reading.paraphrase_match': '同义替换',
  insufficient_sample: '待积累',
  mastered_pending_spaced_check: '待间隔复测',
  priority_training: '优先练习',
  observing: '持续观察',
};

export function learningLabel(text: string) {
  return (
    labels[text] ??
    text.replace(/[a-z]+(?:[._][a-z]+)+/g, (key) => {
      if (labels[key]) return labels[key];
      const [type, skill] = key.split('.');
      const spec = QUESTION_TYPE_REGISTRY[type as QuestionType];
      if (!spec) return key;
      const name = spec.displayName.replace(/^四六级/, '四级');
      if (skill === 'locate_and_verify') return name + '定位与核对';
      if (skill === 'detail_match') return name + '细节匹配';
      return name;
    })
  );
}
