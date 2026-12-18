import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../server/app.js';
import { createTestDb } from '../server/db/database.js';
import * as model from '../server/services/tutor/modelTransport.js';

// Real PG, permissions, tool execution, run finalization and event stream, no paid request.
async function runLesson(unmetered: boolean, cycle = false) {
  let requests = 0;
  const modelStep = vi.spyOn(model, 'streamModelStep').mockImplementation(async () => {
    requests++;
    const more = requests <= 13;
    return {
      text: more ? '' : '已完成对照', reasoning: '', finishReason: more ? 'tool-calls' : 'stop',
      usage: { inputTokens: 50, outputTokens: 400, totalTokens: 450 },
      toolCalls: more ? [{ toolName: 'search_items', toolCallId: `call-${requests}`,
        input: { query: `term-${cycle ? requests % 2 : requests}` } }] : [],
    };
  });
  const app = await buildApp({ db: await createTestDb(), autoImportManifest: false, env: {
    NODE_ENV: 'test', INKPREP_AI_PROVIDER: 'opencode-go', OPENCODE_API_KEY: 'test-only',
    INKPREP_TUTOR_UNMETERED: unmetered ? '1' : '0',
  } });
  try {
    const start = await app.inject({ method: 'POST', url: '/api/ai/runs', payload: {
      message: '请按顺序检索这些单词。', clientContext: { route: '/ai', routeEpoch: 1, clientSessionId: 'acceptance' },
    } });
    expect(start.statusCode, start.body).toBe(202);
    const { runId, streamUrl } = start.json();
    const stream = await app.inject({ method: 'GET', url: streamUrl });
    expect(stream.statusCode).toBe(200);
    const detail = await app.inject({ method: 'GET', url: `/api/ai/runs/${runId}` });
    return { ...detail.json().run, outputLimit: modelStep.mock.calls[0]?.[0].maxOutputTokens };
  } finally {
    await app.close();
  }
}

describe('tutor acceptance policy', () => {
  afterEach(() => vi.restoreAllMocks());
  it('allows a long lesson without application quotas, while metering usage', async () => {
    expect(await runLesson(true)).toMatchObject({ status: 'completed', maxSteps: null, maxToolCalls: null,
      maxOutputTokens: null, outputLimit: undefined, stepsUsed: 14, toolCallsUsed: 13, completionTokens: 5600 });
  });
  it('still stops repeated A/B tool cycles', async () => {
    expect(await runLesson(true, true)).toMatchObject({ status: 'failed', errorCode: 'MODEL_TOOL_LOOP' });
  });
  it('does not disable the normal server budget by default', async () => {
    expect(await runLesson(false)).toMatchObject({ status: 'quota_stopped', errorCode: 'MAX_STEPS_REACHED' });
  });
});
