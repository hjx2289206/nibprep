import type { EpistemicState, LearningDomain, RecentFocusItem } from '@shared/learning/events';

export const LEARNING_DOMAIN_LABELS: Record<LearningDomain, string> = {
  reading: '阅读',
  listening: '听力',
  vocab: '单词',
  writing: '写作与翻译',
  exam: '模考',
  ai: 'AI 讲解',
  workspace: '训练工作区',
};

const EVENT_TYPE_LABELS: Record<string, string> = {
  'reading.item_focused': '聚焦题目',
  'reading.choice_submitted': '提交作答',
  'reading.hint_used': '使用提示',
  'reading.vocab_looked_up': '作答前查词',
  'reading.evidence_revisited': '回看依据',
  'reading.item_revised': '修改作答',
  'listening.item_focused': '聚焦题目',
  'listening.choice_submitted': '提交作答',
  'listening.hint_used': '使用听力提示',
  'listening.segment_checked': '核对听力段',
  'listening_segment_checked': '核对听力段',
  'listening.window_played': '播放片段',
  'listening.cue_replayed': '回听句子',
  'listening.subtitle_toggled': '字幕开关',
  'listening.dictation_checked': '听写核对',
  'reading.material_checked': '核对阅读篇目',
  'vocab.lookup': '查词',
  'vocab.saved': '收藏单词',
  'vocab.unsaved': '取消收藏',
  'vocab.reviewed': '复习单词',
  'vocab.study_rated': '背词评分',
  'vocab.independent_encounter': '独立遇词',
  'writing.draft_saved': '保存草稿',
  'writing.review_feedback_applied': '应用写作反馈',
  'exam.stage_completed': '完成阶段',
  'exam.submitted': '交卷',
  'exam.post_review_opened': '打开复盘',
  'ai.session_asked': '发起提问',
  'ai.explanation_feedback': '讲解反馈',
  'ai.post_coaching_transfer': '迁移验证',
  'workspace.drill_submitted': '提交训练题',
  'workspace.drill_graded': '训练判分',
  'workspace.action': '工作区操作',
  'workspace.composed': '生成工作区',
  'workspace.patched': '调整工作区',
  'workspace.restored': '恢复工作区',
};

const EPISTEMIC_LABELS: Record<EpistemicState, string> = {
  observed: '客观观测',
  derived: '规则推算',
  self_reported: '本人自述',
  inferred: 'AI 推测',
  confirmed: '已确认',
  retracted: '已撤回',
  uncertain: '证据不足',
};

const FEEDBACK_LABELS: Record<string, string> = {
  understood: '听懂了',
  follow_up: '需追问',
  user_corrected: '纠正了 AI',
  skipped: '跳过',
};

const RATING_LABELS: Record<string, string> = {
  again: '不认识',
  unfamiliar: '不熟',
  hard: '模糊',
  known: '认识',
  easy: '熟练',
};

export function learningDomainLabel(domain: string): string {
  return LEARNING_DOMAIN_LABELS[domain as LearningDomain] ?? domain;
}

export function learningEventTypeLabel(eventType: string): string {
  return EVENT_TYPE_LABELS[eventType] ?? eventType;
}

export function epistemicStateLabel(state: string): string {
  return EPISTEMIC_LABELS[state as EpistemicState] ?? state;
}

function shortId(value: unknown, max = 18): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  const trimmed = value.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function formatHumanRef(value: unknown, kind: 'item' | 'segment' | 'cue'): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  const trimmed = value.trim();
  const segMatch = /^CET4-2025-(06|12)-([123])-SEG-([A-Za-z0-9]+)$/.exec(trimmed);
  if (segMatch) return `${Number(segMatch[1])}月第${segMatch[2]}套 · 听力 ${segMatch[3]}`;
  const itemMatch = /^CET4-2025-(06|12)-([123])-(\d{1,2})$/.exec(trimmed);
  if (itemMatch) return `${Number(itemMatch[1])}月第${itemMatch[2]}套 · 第${Number(itemMatch[3])}题`;
  const partMatch = /^CET4-2025-(06|12)-([123])-([A-Za-z0-9]+)$/.exec(trimmed);
  if (partMatch) return `${Number(partMatch[1])}月第${partMatch[2]}套 · ${partMatch[3]}`;
  const paperMatch = /^CET4-2025-(06|12)-([123])$/.exec(trimmed);
  if (paperMatch) return `${Number(paperMatch[1])}月第${paperMatch[2]}套`;
  if (kind === 'cue') return `句子 ${shortId(trimmed, 14)}`;
  if (kind === 'segment') return `片段 ${shortId(trimmed, 14)}`;
  return shortId(trimmed, 16);
}

/** Concise Chinese summary derived from refs/payload only (never raw content). */
export function learningEventSummary(item: Pick<RecentFocusItem, 'domain' | 'eventType' | 'refs' | 'payload'>): string {
  const parts: string[] = [];
  const refs = item.refs ?? {};
  const payload = item.payload ?? {};

  if (typeof payload.lemma === 'string' && payload.lemma.trim()) {
    parts.push(payload.lemma.trim());
  } else if (typeof payload.word === 'string' && payload.word.trim()) {
    parts.push(payload.word.trim());
  } else {
    const itemLabel = formatHumanRef(refs.itemId, 'item');
    const segmentLabel = formatHumanRef(refs.segmentId ?? refs.materialId, 'segment');
    const cueLabel = formatHumanRef(refs.cueId ?? payload.cueId, 'cue');
    if (itemLabel) parts.push(itemLabel);
    else if (segmentLabel) parts.push(segmentLabel);
    else if (cueLabel) parts.push(cueLabel);
    else if (refs.workspaceId) parts.push(shortId(refs.workspaceId));
  }

  const finalChoice =
    typeof payload.finalChoice === 'string'
      ? payload.finalChoice
      : typeof payload.choice === 'string'
        ? payload.choice
        : '';
  if (finalChoice) {
    const firstChoice = typeof payload.firstChoice === 'string' ? payload.firstChoice : finalChoice;
    const changeCount = Number(payload.changeCount ?? 0);
    let choiceText = `选 ${finalChoice}`;
    if (Number.isFinite(changeCount) && changeCount > 0) choiceText += `（改选 ${changeCount} 次）`;
    if (firstChoice && firstChoice !== finalChoice) choiceText += `，首答 ${firstChoice}`;
    parts.push(choiceText);
  }
  if (typeof payload.activeThinkSec === 'number' && payload.activeThinkSec > 0) {
    parts.push(`有效思考 ${Math.round(payload.activeThinkSec)}s${payload.capped ? '（封顶）' : ''}`);
  }
  if (typeof payload.rating === 'string' && payload.rating) {
    parts.push(`评分 ${RATING_LABELS[payload.rating] ?? payload.rating}`);
  }
  if (typeof payload.feedback === 'string' && payload.feedback) {
    parts.push(FEEDBACK_LABELS[payload.feedback] ?? payload.feedback);
  }
  if (typeof payload.level === 'number' && payload.level > 0 && item.eventType === 'reading.hint_used') {
    parts.push(`第 ${payload.level} 级`);
  }
  if (item.eventType === 'listening.cue_replayed') {
    const count = Number(payload.count ?? 1);
    if (Number.isFinite(count) && count > 1) parts.push(`×${count}`);
    if (typeof payload.minRate === 'number' && payload.minRate < 1) parts.push(`${payload.minRate}x`);
  }
  if (typeof payload.timing === 'string' && payload.timing) {
    parts.push(payload.timing === 'before_answer' ? '答前' : '答后');
  }
  if (item.eventType === 'listening.window_played' && typeof payload.source === 'string') {
    parts.push(payload.source === 'cue_loop' ? '单句循环' : payload.source === 'manual_seek' ? '手动定位' : '自然播放');
  }
  if (item.eventType === 'exam.stage_completed' && typeof payload.stage === 'string') {
    parts.push(payload.stage);
  }
  if (typeof payload.result === 'string' && payload.result) {
    parts.push(payload.result === 'correct' ? '答对' : payload.result === 'wrong' ? '答错' : String(payload.result));
  }
  return parts.join(' · ');
}

/** The shelf and Today need a destination, not a log of the learner's answers. */
export function resumeLabel({ domain, refs, payload }: Pick<RecentFocusItem, 'domain' | 'refs' | 'payload'>) {
  const label = learningDomainLabel(domain);
  if (domain === 'vocab') {
    const word = payload?.lemma ?? payload?.word;
    if (typeof word === 'string' && word.trim()) return `${label} · ${word.trim()}`;
  }
  const paper = /^CET4-2025-(06|12)-([123])$/.exec(refs?.paperId ?? '');
  const question = /-(\d{1,2})$/.exec(refs?.itemId ?? '');
  const parts = [label];
  if (paper) parts.push(`${Number(paper[1])}月第${paper[2]}套`);
  if (question) parts.push(`第${Number(question[1])}题`);
  return parts.join(' · ');
}

export function learningEventRoute(
  item: Pick<RecentFocusItem, 'domain' | 'eventType' | 'refs'>,
): { path: string; query?: Record<string, string> } {
  const refs = item.refs ?? {};
  switch (item.domain) {
    case 'reading': {
      const path = item.eventType.includes('matching') ? '/matching' : '/practice';
      if (!refs.paperId) return { path };
      const fixture = refs.materialId ? `${refs.paperId}|${refs.materialId}` : refs.paperId;
      const query: Record<string, string> = { fixture };
      if (refs.itemId) query.item = refs.itemId;
      return { path, query };
    }
    case 'listening': {
      if (!refs.paperId) return { path: '/listening' };
      const part = refs.segmentId ?? refs.materialId;
      const query: Record<string, string> = {};
      if (part) query.fixture = `${refs.paperId}|${part}`;
      if (refs.itemId) query.item = refs.itemId;
      return { path: '/listening', query };
    }
    case 'vocab':
      return { path: '/words' };
    case 'writing':
      return { path: '/writing' };
    case 'exam':
      return { path: '/exam' };
    case 'workspace':
      return refs.workspaceId ? { path: `/ai/workspaces/${encodeURIComponent(refs.workspaceId)}` } : { path: '/ai/workspaces' };
    default:
      return { path: '/ai' };
  }
}

export function formatLearningTime(ms: number, now = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const diff = Math.max(0, now - ms);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return new Date(ms).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}
