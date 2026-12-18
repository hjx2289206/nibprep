/**
 * Dynamic DeepSeek thinking policy for OpenCode Go.
 *
 * Default is normal (thinking disabled) for everyday questions. Thinking is
 * only enabled for complex diagnostic / essay-grading tasks, once per run, so
 * the same run can safely replay `reasoning_content` in memory without
 * retrying or paying twice. Other providers never enable it.
 */

export type ThinkingMode = 'off' | 'auto' | 'deep';
export type TeachingStyle = 'socratic' | 'direct';

export interface ThinkingPolicyInput {
  provider: 'local' | 'opencode-go';
  message: string;
  skillId?: string | null;
  route?: string | null;
  thinkingMode?: ThinkingMode | null;
}

const DEEP_SKILLS: Record<string, true> = {
  'general/mistake-diagnosis-drill': true,
  'reading/distractor-analysis': true,
  'reading/sentence-anatomy': true,
  'vocab/confusable-words': true,
  'writing/essay-and-translation': true,
};

const DEEP_MESSAGE_PATTERN =
  /(诊断|错因|为什么.{0,12}(错|选错)|综合分析|系统分析|全面分析|跨(卷|题|材料)|整卷.{0,6}(分析|复盘|诊断)|薄弱(点|项)|专项(训练|计划)|作文|写作|批改|润色|评分|点评|范文|长难句|句子结构|语法结构|干扰项|易混词|近义词辨析)/i;

const WRITING_EVALUATION_PATTERN =
  /(批改|修改|润色|评价|点评|评分|建议|改进|优化|反馈|看看|看下|看一下|检查|写得怎么样|怎么样)/;

const ESSAY_LIKE_PATTERN = /(作文|写作|翻译|essay|writing)/i;

export function shouldEnableDeepThinking(input: ThinkingPolicyInput): boolean {
  const mode: ThinkingMode =
    input.thinkingMode === 'off' || input.thinkingMode === 'deep' || input.thinkingMode === 'auto'
      ? input.thinkingMode
      : 'auto';
  if (mode === 'off') return false;
  if (input.provider !== 'opencode-go') return false;
  if (mode === 'deep') return true;
  const message = String(input.message ?? '').trim();
  if (!message) return false;
  const skillId = typeof input.skillId === 'string' ? input.skillId : '';
  if (skillId && DEEP_SKILLS[skillId]) return true;
  if (DEEP_MESSAGE_PATTERN.test(message)) return true;
  const route = typeof input.route === 'string' ? input.route : '';
  if (/writing/i.test(route) && WRITING_EVALUATION_PATTERN.test(message)) return true;
  // A pasted essay/translation draft in a writing context benefits from deep
  // review even when the request is short (e.g. “帮我看看”).
  if (/writing/i.test(route) && message.length >= 160) return true;
  if (ESSAY_LIKE_PATTERN.test(message) && WRITING_EVALUATION_PATTERN.test(message)) return true;
  return false;
}

/** Safe human-facing summary only; never contains raw reasoning content. */
export function formatThinkingSummary(durationMs: number): string {
  const safeMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  return `已深度思考 ${(safeMs / 1000).toFixed(1)}s`;
}

export const THOUGHT_RECORD_SEPARATOR = '\n<!--ink-thought-->\n';
const MAX_STORED_REASONING_CHARS = 2400;

export function sanitizeDisplayReasoning(raw: string, maxChars = MAX_STORED_REASONING_CHARS): string {
  let text = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\b(sk|pk|rk|ak)-[A-Za-z0-9_-]{8,}\b/g, '[已脱敏]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[已脱敏]')
    .replace(
      /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)\s*[:=]\s*)[^\s,;]+/gi,
      '$1[已脱敏]',
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(1, maxChars - 1))}…`;
  }
  return text;
}

export function encodeReasoningRecord(summary: string | null, reasoningText: string | null): string | null {
  const cleanSummary = typeof summary === 'string' ? summary.trim() : '';
  if (!cleanSummary) return null;
  const cleanContent = reasoningText ? sanitizeDisplayReasoning(reasoningText) : '';
  if (!cleanContent) return cleanSummary;
  return `${cleanSummary}${THOUGHT_RECORD_SEPARATOR}${cleanContent}`;
}

export function decodeReasoningRecord(raw: unknown): { summary: string | null; content: string | null } {
  if (typeof raw !== 'string') return { summary: null, content: null };
  const text = raw.trim();
  if (!text) return { summary: null, content: null };
  const sepIdx = text.indexOf(THOUGHT_RECORD_SEPARATOR);
  const head = (sepIdx >= 0 ? text.slice(0, sepIdx) : text).trim();
  if (!/^已深度思考(?: \d+(?:\.\d+)?s)?$/.test(head)) {
    return { summary: null, content: null };
  }
  if (sepIdx < 0) return { summary: head, content: null };
  const body = sanitizeDisplayReasoning(text.slice(sepIdx + THOUGHT_RECORD_SEPARATOR.length));
  return { summary: head, content: body || null };
}
