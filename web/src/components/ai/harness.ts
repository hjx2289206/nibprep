import type { AiToolAck, AiToolStep, AiToolStepStatus } from '../../api/ai';

const TOOL_LABELS: Record<string, string> = {
  get_item_detail: '读取真题内容与权限',
  get_learning_summary: '读取学习记录',
  get_vocab_summary: '读取生词本摘要',
  search_items: '检索真题与资料',
  get_current_learning_state: '读取当前学习状态',
  present_teaching_scene: '准备真卷讲解标注',
  clear_teaching_scene: '清除卷面讲解标注',
  memory_save_fact: '保存长期记忆',
  guidance_save_personal_override: '保存个人讲解版本',
  audio_play_cue_loop: '定位并循环原音句',
  audio_set_rate: '调整播放速度',
  present_ai_card: '生成教学卡片',
  drill_create_temp_practice: '生成非官方微训练',
  study_plan_create: '创建学习计划',
  workspace_compose: '生成学习工作区',
  workspace_patch: '更新学习工作区',
};

const TOOL_ERROR_LABELS: Record<string, string> = {
  INVALID_TOOL_ARGS: '工具参数无效',
  UNKNOWN_TOOL: '未知工具',
  CLIENT_ACTION_REJECTED: '当前页面拒绝了该动作',
  CLIENT_ACTION_FAILED: '页面动作执行失败',
  STALE_ROUTE: '页面已切换',
  AUTOPLAY_BLOCKED: '浏览器阻止自动播放',
  EXAM_IN_PROGRESS_LOCKED: '模考进行中已锁定',
  SCENE_ANSWER_LOCKED: '答案尚未解锁',
  USER_REJECTED: '你已取消该操作',
  APPROVAL_TIMEOUT: '等待确认超时',
  TOOL_NOT_EXECUTABLE: '工具不可执行',
  UNSUPPORTED_CLIENT_ACTION: '当前页面不支持该动作',
};

const STEP_STATUSES: readonly AiToolStepStatus[] = [
  'pending',
  'approved',
  'running',
  'succeeded',
  'failed',
  'rejected',
];

const ACK_LABELS: Record<string, string> = {
  applied: '已应用到当前页面',
  deferred: '页面动作已暂缓',
  rejected: '当前页面拒绝了该动作',
  stale_route: '页面已切换，已降级为文字讲解',
  timeout: '页面未及时响应，已降级',
  failed: '页面动作执行失败',
};

export function sanitizeHarnessText(value: unknown, max = 240): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  let text = String(value).replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  text = text
    .replace(/\b(sk|pk|rk|ak)-[A-Za-z0-9_-]{8,}\b/g, '[已脱敏]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[已脱敏]')
    .replace(
      /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)\s*[:=]\s*)[^\s,;]+/gi,
      '$1[已脱敏]',
    )
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > max) text = `${text.slice(0, Math.max(1, max - 1))}…`;
  return text;
}

export function toolLabel(toolName: string): string {
  const mapped = TOOL_LABELS[toolName];
  if (mapped) return mapped;
  return /^[a-z0-9_]{1,60}$/i.test(toolName) ? toolName.replace(/_/g, ' ') : '工具调用';
}

export function toolErrorLabel(error: string | null | undefined): string {
  if (!error) return '';
  const code = String(error).trim();
  return TOOL_ERROR_LABELS[code] ?? sanitizeHarnessText(code, 120);
}

export function ackLabel(ack: AiToolAck | null | undefined): string {
  if (!ack || typeof ack.status !== 'string') return '';
  const base = ACK_LABELS[ack.status] ?? sanitizeHarnessText(ack.status, 60);
  const reason = sanitizeHarnessText(ack.reason ?? '', 120);
  if (!reason || reason === ack.status) return base;
  return `${base}（${reason}）`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) {
    const seconds = ms / 1000;
    return `${Number(seconds.toFixed(seconds < 10 ? 2 : 1))}s`;
  }
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseAck(raw: unknown): AiToolAck | null {
  if (typeof raw === 'string' && raw.trim()) return { status: sanitizeHarnessText(raw, 60) };
  const obj = asRecord(raw);
  if (!obj || typeof obj.status !== 'string' || !obj.status.trim()) return null;
  return {
    status: sanitizeHarnessText(obj.status, 60),
    ...(typeof obj.reason === 'string' && obj.reason.trim()
      ? { reason: sanitizeHarnessText(obj.reason, 160) }
      : {}),
    ...(typeof obj.renderMode === 'string' && obj.renderMode.trim()
      ? { renderMode: sanitizeHarnessText(obj.renderMode, 60) }
      : {}),
    ...(typeof obj.deferredByStylus === 'boolean'
      ? { deferredByStylus: obj.deferredByStylus }
      : {}),
  };
}

export function normalizeToolStep(raw: unknown, index = 0): AiToolStep | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const toolName = sanitizeHarnessText(
    stringOf(obj.toolName) || stringOf(obj.tool) || stringOf(obj.name),
    80,
  );
  if (!toolName) return null;
  const toolCallId = stringOf(obj.toolCallId).trim()
    ? sanitizeHarnessText(obj.toolCallId, 120)
    : null;
  const callId = stringOf(obj.callId).trim()
    ? sanitizeHarnessText(obj.callId, 120)
    : toolCallId ?? `step_${index}`;

  const rawStatus = stringOf(obj.status);
  let status: AiToolStepStatus = 'running';
  if ((STEP_STATUSES as readonly string[]).includes(rawStatus)) {
    status = rawStatus as AiToolStepStatus;
  } else if (obj.ok === true) {
    status = 'succeeded';
  } else if (obj.ok === false) {
    status = 'failed';
  } else if (obj.error) {
    status = 'failed';
  }

  const error = obj.error == null || obj.error === ''
    ? null
    : sanitizeHarnessText(obj.error, 160);
  const ok = typeof obj.ok === 'boolean' ? obj.ok : status === 'succeeded';
  const argsSummary = sanitizeHarnessText(obj.argsSummary ?? '', 240);
  const resultSummaryRaw = obj.resultSummary;
  const resultSummary = resultSummaryRaw == null || resultSummaryRaw === ''
    ? null
    : sanitizeHarnessText(resultSummaryRaw, 240);
  const durationRaw = obj.durationMs;
  const durationMs = typeof durationRaw === 'number' && Number.isFinite(durationRaw) && durationRaw >= 0
    ? durationRaw
    : null;
  const explicitAck = parseAck(obj.ack);
  const fallbackAck = explicitAck ?? parseAck({
    status: stringOf(obj.ackStatus),
    reason: stringOf(obj.reason),
    renderMode: stringOf(obj.renderMode),
  });
  const ack = fallbackAck && fallbackAck.status ? fallbackAck : null;

  return {
    callId,
    toolCallId,
    toolName,
    ...(stringOf(obj.side) ? { side: sanitizeHarnessText(obj.side, 20) } : {}),
    ...(typeof obj.risk === 'string' ? { risk: sanitizeHarnessText(obj.risk, 30) } : {}),
    status,
    ok,
    error,
    argsSummary,
    resultSummary,
    ack,
    durationMs,
    startedAt: typeof obj.startedAt === 'string' && obj.startedAt ? obj.startedAt : null,
    finishedAt: typeof obj.finishedAt === 'string' && obj.finishedAt ? obj.finishedAt : null,
  };
}

export function normalizeToolSteps(raw: unknown): AiToolStep[] {
  if (!Array.isArray(raw)) return [];
  const steps: AiToolStep[] = [];
  raw.forEach((entry, index) => {
    const step = normalizeToolStep(entry, index);
    if (step) steps.push(step);
  });
  return steps;
}

export function stepKey(step: AiToolStep): string {
  return step.callId || step.toolCallId || `${step.toolName}_${step.startedAt ?? ''}`;
}

export function stepIsFailed(step: AiToolStep): boolean {
  return step.status === 'failed' || step.status === 'rejected' || step.ok === false || Boolean(step.error);
}

export function stepIsActive(step: AiToolStep): boolean {
  return step.status === 'running' || step.status === 'pending' || step.status === 'approved';
}

export function summarizeToolSteps(steps: AiToolStep[]): string {
  const labels: string[] = [];
  for (const step of steps) {
    if (stepIsFailed(step) || step.ok !== true) continue;
    const label = toolLabel(step.toolName);
    if (!labels.includes(label)) labels.push(label);
  }
  return labels.slice(0, 2).join(' · ');
}

export function totalDurationMs(steps: AiToolStep[]): number | undefined {
  let total = 0;
  let found = false;
  for (const step of steps) {
    if (typeof step.durationMs === 'number' && Number.isFinite(step.durationMs)) {
      total += step.durationMs;
      found = true;
    }
  }
  return found ? total : undefined;
}

export function sanitizeThinkingSummary(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const text = sanitizeHarnessText(raw, 80);
  if (!text) return '';
  if (/^已深度思考/.test(text) || /^正在(?:深度思考|安全分析思路)/.test(text)) return text;
  return '已深度思考';
}

/** Formats raw internal item/paper IDs (e.g. CET4-2025-12-1-48) into clean learner-facing labels. */
export function formatPaperItemLabel(rawId: string): string {
  const id = String(rawId ?? '').trim();
  if (!id) return '';
  const itemMatch = /^CET([46])-(\d{4})-(\d{2})-(\d+)-(?:Q?(\d+)|0W|0T)$/i.exec(id);
  if (itemMatch) {
    const year = itemMatch[2];
    const month = Number(itemMatch[3]);
    const setNo = itemMatch[4];
    if (id.endsWith('-0W')) return `${year}年${month}月第${setNo}套 · 写作`;
    if (id.endsWith('-0T')) return `${year}年${month}月第${setNo}套 · 翻译`;
    return `${year}年${month}月第${setNo}套 · 第${itemMatch[5]}题`;
  }
  const paperMatch = /^CET([46])-(\d{4})-(\d{2})-(\d+)$/i.exec(id);
  if (paperMatch) {
    return `${paperMatch[2]}年${Number(paperMatch[3])}月第${paperMatch[4]}套`;
  }
  return id;
}

export function runErrorMessage(errorCode: string): string {
  if (errorCode === 'MODEL_TOOL_LOOP') return 'AI 工具调用出现循环，已停止本次回答。';
  if (errorCode === 'MAX_TOOL_CALLS_REACHED') return '已达到工具调用上限，回答已收束。';
  if (errorCode === 'MAX_OUTPUT_TOKENS') return '已达到输出上限，回答已收束。';
  if (errorCode === 'EXAM_IN_PROGRESS_LOCKED') return '模考进行中，AI 已锁定。';
  return errorCode || 'AI 运行失败';
}
