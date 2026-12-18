import { describe, expect, it } from 'vitest';
import {
  ackLabel,
  formatDurationMs,
  normalizeToolStep,
  normalizeToolSteps,
  runErrorMessage,
  sanitizeHarnessText,
  sanitizeThinkingSummary,
  stepIsFailed,
  summarizeToolSteps,
  toolErrorLabel,
  toolLabel,
  totalDurationMs,
} from '../web/src/components/ai/harness';

describe('AI harness tool-step protocol', () => {
  it('normalizes persisted history steps using callId and sanitized summaries', () => {
    const steps = normalizeToolSteps([
      {
        callId: 'tc_1',
        toolCallId: null,
        toolName: 'get_item_detail',
        side: 'server',
        risk: 'read',
        status: 'succeeded',
        ok: true,
        error: null,
        argsSummary: 'itemId=CET4-2025-12-1-46 · key=sk-secret12345678',
        resultSummary: '已读取第 46 题（Bearer abcdefghijklmnop）',
        ack: null,
        durationMs: 42,
        startedAt: '2026-12-16T10:00:00.000Z',
        finishedAt: '2026-12-16T10:00:00.042Z',
        rawArgs: { secret: 'must not survive' },
      },
      {
        callId: 'tc_2',
        toolCallId: 'call_2',
        toolName: 'audio_play_cue_loop',
        side: 'client',
        risk: 'ui_ephemeral',
        status: 'failed',
        ok: false,
        error: 'AUTOPLAY_BLOCKED',
        argsSummary: 'cueId=cue_12 · 0.85x',
        resultSummary: null,
        ack: { status: 'failed', reason: null, renderMode: null, deferredByStylus: false },
        durationMs: 120,
        startedAt: null,
        finishedAt: null,
      },
    ]);

    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatchObject({
      callId: 'tc_1',
      toolCallId: null,
      toolName: 'get_item_detail',
      status: 'succeeded',
      ok: true,
      error: null,
      durationMs: 42,
      resultSummary: '已读取第 46 题（Bearer [已脱敏]）',
      ack: null,
    });
    expect(steps[0].argsSummary).toContain('[已脱敏]');
    expect(steps[0].argsSummary).not.toContain('sk-secret');
    expect(steps[0]).not.toHaveProperty('rawArgs');
    expect(steps[1]).toMatchObject({
      callId: 'tc_2',
      toolCallId: 'call_2',
      status: 'failed',
      ok: false,
      error: 'AUTOPLAY_BLOCKED',
      ack: { status: 'failed' },
    });
    expect(stepIsFailed(steps[0])).toBe(false);
    expect(stepIsFailed(steps[1])).toBe(true);
    expect(summarizeToolSteps(steps)).toBe('读取真题内容与权限');
    expect(totalDurationMs(steps)).toBe(162);
  });

  it('derives readable status text for tools, errors, acknowledgements and durations', () => {
    expect(toolLabel('workspace_compose')).toBe('生成学习工作区');
    expect(toolLabel('custom_tool_name')).toBe('custom tool name');
    expect(toolLabel('unexpected name with spaces')).toBe('工具调用');
    expect(toolErrorLabel('AUTOPLAY_BLOCKED')).toBe('浏览器阻止自动播放');
    expect(ackLabel({ status: 'applied' })).toBe('已应用到当前页面');
    expect(ackLabel({ status: 'deferred', deferredByStylus: true, reason: '落笔中' })).toBe('页面动作已暂缓（落笔中）');
    expect(formatDurationMs(42)).toBe('42ms');
    expect(formatDurationMs(1900)).toBe('1.9s');
    expect(formatDurationMs(null)).toBe('');
    expect(runErrorMessage('MODEL_TOOL_LOOP')).toContain('循环');
  });

  it('normalizes live SSE results and keeps failures bound to the matching step', () => {
    const started = normalizeToolStep({
      callId: 'tc_live',
      toolCallId: 'call_live',
      toolName: 'present_teaching_scene',
      argsSummary: 'sceneId=scene_1 · step=1',
      startedAt: '2026-12-16T10:00:00.000Z',
    });
    expect(started).toMatchObject({
      callId: 'tc_live',
      toolCallId: 'call_live',
      status: 'running',
      ok: false,
      error: null,
      resultSummary: null,
      durationMs: null,
    });

    const failed = normalizeToolStep({
      callId: 'tc_live',
      toolCallId: 'call_live',
      toolName: 'present_teaching_scene',
      ok: false,
      status: 'rejected',
      error: 'CLIENT_ACTION_REJECTED',
      resultSummary: null,
      ack: { status: 'rejected', reason: 'STALE_ROUTE', renderMode: null, deferredByStylus: false },
      durationMs: 95,
    });
    if (!failed) throw new Error('expected normalized failed step');
    expect(failed).toMatchObject({
      callId: 'tc_live',
      toolCallId: 'call_live',
      status: 'rejected',
      ok: false,
      error: 'CLIENT_ACTION_REJECTED',
      durationMs: 95,
      ack: { status: 'rejected', reason: 'STALE_ROUTE' },
    });
    expect(stepIsFailed(failed)).toBe(true);
    expect(ackLabel(failed.ack)).toContain('当前页面拒绝了该动作');
  });

  it('never surfaces raw chain-of-thought or secret-looking strings', () => {
    expect(sanitizeHarnessText('  forgot  api_key=abc123456  ')).toBe('forgot api_key=[已脱敏]');
    expect(sanitizeHarnessText('deadline sk-1234567890abcdef end')).toBe('deadline [已脱敏] end');
    expect(sanitizeThinkingSummary('已深度思考 1.2s')).toBe('已深度思考 1.2s');
    const longRaw = 'Step 1: hidden chain of thought '.repeat(10);
    expect(sanitizeThinkingSummary(longRaw)).toBe('已深度思考');
    expect(sanitizeThinkingSummary('reasoning raw text')).toBe('已深度思考');
  });
});
