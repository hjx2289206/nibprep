import { QUESTION_TYPE_REGISTRY, type QuestionType } from './questionTypes.js';
// The exam client receives only the visible portion of the paper, never tutor payloads.
export interface ExamQuestion {
  id: string;
  no: number;
  stem: string;
  options: { key: string; text: string }[];
  choices: string[];
}

export interface ExamSection {
  id: string;
  title: string;
  type: string;
  paragraphs: { label: string; text: string }[];
  words: string[];
  questions: ExamQuestion[];
}

export function examSectionTitle(type: string) {
  switch (type) {
    case 'cet_essay':
      return '写作';
    case 'zh_en':
      return '翻译';
    case 'word_bank':
      return '选词填空';
    case 'paragraph_match':
      return '段落匹配';
    case 'cet_reading':
      return '仔细阅读';
    case 'listen_news':
      return '短篇新闻';
    case 'listen_conversation':
      return '长对话';
    case 'listen_passage':
      return '听力篇章';
    default:
      return QUESTION_TYPE_REGISTRY[type as QuestionType]?.displayName ?? type;
  }
}
