import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resolveModelConfig,
  streamModelStep,
  type TransportMessage,
  type TransportTool,
} from '../server/services/tutor/modelTransport.js';

const OPENCODE_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';
const OPENCODE_CHAT_COMPLETIONS_URL =
  'https://opencode.ai/inference/go/openai/v1/chat/completions';
const OPENCODE_USER_AGENT = 'InkPrep/0.1.0';
const OPENCODE_API_KEY = 'opencode-go-test-key';

interface CapturedRequest {
  url: string;
  init: RequestInit;
  headers: Headers;
  body: unknown;
}

interface RequestBody {
  model?: string;
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  thinking?: { type?: string };
  max_tokens?: number;
  messages?: Array<Record<string, unknown>>;
  tools?: Array<Record<string, unknown>>;
}

let captured: CapturedRequest[] = [];
let responses: Response[] = [];

function sseResponse(events: unknown[]): Response {
  const payload =
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') +
    'data: [DONE]\n\n';
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function completionChunk(
  delta: Record<string, unknown>,
  finishReason: string | null = null,
): Record<string, unknown> {
  return {
    id: 'chatcmpl-opencode-test',
    created: 1_700_000_000,
    model: 'deepseek-v4.1-flash',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function usageChunk(inputTokens: number, outputTokens: number, totalTokens?: number): Record<string, unknown> {
  return {
    id: 'chatcmpl-opencode-test',
    created: 1_700_000_000,
    model: 'deepseek-v4.1-flash',
    choices: [],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: totalTokens ?? inputTokens + outputTokens,
    },
  };
}

function textStreamResponse(
  deltas: string[],
  usage = { inputTokens: 12, outputTokens: 5, totalTokens: 17 },
): Response {
  return sseResponse([
    ...deltas.map((delta) => completionChunk({ role: 'assistant', content: delta })),
    completionChunk({}, 'stop'),
    usageChunk(usage.inputTokens, usage.outputTokens, usage.totalTokens),
  ]);
}

function toolCallStreamResponse(input: Record<string, unknown>): Response {
  return sseResponse([
    completionChunk({
      role: 'assistant',
      tool_calls: [
        {
          index: 0,
          id: 'call_vocab_1',
          type: 'function',
          function: {
            name: 'vocab_lookup',
            arguments: JSON.stringify(input),
          },
        },
      ],
    }),
    completionChunk({}, 'tool_calls'),
    usageChunk(21, 9, 30),
  ]);
}

function openCodeEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    INKPREP_AI_PROVIDER: 'opencode-go',
    OPENCODE_API_KEY,
    ...overrides,
  };
}

function enabledOpenCodeConfig(overrides: NodeJS.ProcessEnv = {}) {
  const config = resolveModelConfig(openCodeEnv(overrides));
  expect(config.enabled).toBe(true);
  return config;
}

beforeEach(() => {
  captured = [];
  responses = [];
  const stub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    let body: unknown = null;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    captured.push({ url, init: init ?? {}, headers, body });
    const next = responses.shift();
    if (!next) throw new Error(`Unexpected model network request to ${url}`);
    return next;
  });
  vi.stubGlobal('fetch', stub);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('opencode-go tutor model transport', () => {
  it('resolves fixed endpoint, strict credential source, default and allowed models', () => {
    const config = resolveModelConfig({
      INKPREP_AI_PROVIDER: ' opencode-go ',
      OPENCODE_API_KEY: ` ${OPENCODE_API_KEY} `,
      INKPREP_AI_BASE_URL: 'http://127.0.0.1:11434/v1',
      INKPREP_AI_API_KEY: 'local-key-must-not-leak',
      LLM_API_KEY: 'legacy-key-must-not-leak',
      LLM_BASE_URL: 'https://legacy.example.com/v1',
      INKPREP_AI_LOCAL: '1',
      INKPREP_AI_RESIDENT_MODELS: 'qwen-local',
      INKPREP_AI_MODEL: '',
    });
    expect(config).toMatchObject({
      enabled: true,
      provider: 'opencode-go',
      providerName: 'opencode-go',
      local: false,
      baseUrl: OPENCODE_BASE_URL,
      apiKey: OPENCODE_API_KEY,
      model: 'deepseek-v4.1-flash',
      alias: 'deepseek-v4.1-flash',
    });

    for (const model of [
      'deepseek-v4.1-flash',
      'deepseek-v4-pro',
      'deepseek-v4.1-flash-fast',
    ]) {
      const resolved = resolveModelConfig(
        openCodeEnv({ INKPREP_AI_MODEL: model }),
      );
      expect(resolved, model).toMatchObject({
        enabled: true,
        provider: 'opencode-go',
        providerName: 'opencode-go',
        local: false,
        baseUrl: OPENCODE_BASE_URL,
        model,
        alias: model,
      });
    }

    const unsupportedModel = resolveModelConfig(
      openCodeEnv({ INKPREP_AI_MODEL: 'gpt-4o-mini' }),
    );
    expect(unsupportedModel).toMatchObject({
      enabled: false,
      reason: 'model_not_whitelisted',
      providerName: 'opencode-go',
      local: false,
      baseUrl: OPENCODE_BASE_URL,
      alias: 'deterministic_fallback',
    });

    const missingKey = resolveModelConfig({
      INKPREP_AI_PROVIDER: 'opencode-go',
      OPENCODE_API_KEY: '   ',
      INKPREP_AI_API_KEY: 'local-key-must-not-fallback',
      LLM_API_KEY: 'legacy-key-must-not-fallback',
      INKPREP_AI_MODEL: 'deepseek-v4-pro',
    });
    expect(missingKey).toMatchObject({
      enabled: false,
      reason: 'missing_api_key',
      providerName: 'opencode-go',
      local: false,
      baseUrl: OPENCODE_BASE_URL,
      alias: 'deterministic_fallback',
    });
    expect(missingKey.apiKey).toBe('');

    const disabled = resolveModelConfig(
      openCodeEnv({
        INKPREP_AI_DISABLED: '1',
        INKPREP_AI_MODEL: 'deepseek-v4-pro',
      }),
    );
    expect(disabled).toMatchObject({ enabled: false, reason: 'disabled' });

    const unknownProvider = resolveModelConfig({
      INKPREP_AI_PROVIDER: 'some-other-provider',
      OPENCODE_API_KEY,
      INKPREP_AI_BASE_URL: 'http://127.0.0.1:11434/v1',
      INKPREP_AI_MODEL: 'qwen-local',
      INKPREP_AI_RESIDENT_MODELS: 'qwen-local',
    });
    expect(unknownProvider).toMatchObject({
      enabled: false,
      reason: 'unsupported_provider',
    });
  });

  it('uses the real AI SDK via captured fetch with fixed URL, exact headers and text streaming', async () => {
    const config = enabledOpenCodeConfig({
      INKPREP_AI_BASE_URL: 'https://wrong.example.com/v1',
      INKPREP_AI_MODEL: 'deepseek-v4-pro',
    });
    responses.push(textStreamResponse(['你好', '，世界']));

    const deltas: string[] = [];
    const result = await streamModelStep({
      config,
      sessionId: 'ses_cloud_header_01',
      system: '你是学习助手',
      messages: [{ role: 'user', content: '写一句问候' }],
      tools: [],
      maxOutputTokens: 128,
      onTextDelta: (delta) => {
        deltas.push(delta);
      },
    });

    expect(deltas).toEqual(['你好', '，世界']);
    expect(result).toMatchObject({
      text: '你好，世界',
      toolCalls: [],
      usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 },
      finishReason: 'stop',
    });
    expect(captured).toHaveLength(1);

    const request = captured[0];
    expect(request.url).toBe(OPENCODE_CHAT_COMPLETIONS_URL);
    expect(request.init.method).toBe('POST');
    expect(request.init.redirect).toBe('manual');
    expect(request.headers.get('authorization')).toBe(`Bearer ${OPENCODE_API_KEY}`);
    expect(request.headers.get('content-type')).toContain('application/json');
    expect(request.headers.get('user-agent')).toBe(OPENCODE_USER_AGENT);
    expect(request.headers.get('x-opencode-session')).toBe('ses_cloud_header_01');

    const body = request.body as RequestBody;
    expect(body).toMatchObject({
      model: 'deepseek-v4-pro',
      stream: true,
      stream_options: { include_usage: true },
      thinking: { type: 'disabled' },
      max_tokens: 128,
    });
    expect(body.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'system', content: '你是学习助手' }),
        expect.objectContaining({ role: 'user', content: '写一句问候' }),
      ]),
    );
  });

  it('supports tool-call rounds followed by tool results with a stable conversation session', async () => {
    const config = enabledOpenCodeConfig({
      INKPREP_AI_MODEL: 'deepseek-v4.1-flash',
    });
    const tools: TransportTool[] = [
      {
        name: 'vocab_lookup',
        description: 'Look up an English vocabulary entry',
        inputJsonSchema: {
          type: 'object',
          properties: {
            word: { type: 'string' },
          },
          required: ['word'],
          additionalProperties: false,
        },
      },
    ];
    responses.push(toolCallStreamResponse({ word: 'abandon' }));
    responses.push(textStreamResponse(['释义：', '放弃']));

    const first = await streamModelStep({
      config,
      sessionId: 'ses_tool_round_01',
      system: '需要查词时调用工具',
      messages: [{ role: 'user', content: '解释 abandon' }],
      tools,
    });
    expect(first).toMatchObject({
      text: '',
      toolCalls: [
        {
          toolCallId: 'call_vocab_1',
          toolName: 'vocab_lookup',
          input: { word: 'abandon' },
        },
      ],
      usage: { inputTokens: 21, outputTokens: 9, totalTokens: 30 },
      finishReason: 'tool-calls',
    });

    const toolRoundMessages: TransportMessage[] = [
      { role: 'user', content: '解释 abandon' },
      {
        role: 'assistant',
        content: '',
        toolCalls: first.toolCalls,
      },
      {
        role: 'tool',
        content: '',
        toolCallId: 'call_vocab_1',
        toolName: 'vocab_lookup',
        toolResult: { ok: true, meaning: '放弃' },
      },
    ];

    const deltas: string[] = [];
    const second = await streamModelStep({
      config,
      sessionId: 'ses_tool_round_01',
      system: '需要查词时调用工具',
      messages: toolRoundMessages,
      tools,
      onTextDelta: (delta) => {
        deltas.push(delta);
      },
    });
    expect(deltas).toEqual(['释义：', '放弃']);
    expect(second).toMatchObject({
      text: '释义：放弃',
      toolCalls: [],
      usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 },
      finishReason: 'stop',
    });
    expect(captured).toHaveLength(2);

    for (const request of captured) {
      expect(request.url).toBe(OPENCODE_CHAT_COMPLETIONS_URL);
      expect(request.init.redirect).toBe('manual');
      expect(request.headers.get('authorization')).toBe(`Bearer ${OPENCODE_API_KEY}`);
      expect(request.headers.get('user-agent')).toBe(OPENCODE_USER_AGENT);
      expect(request.headers.get('x-opencode-session')).toBe('ses_tool_round_01');
    }

    const firstBody = captured[0].body as RequestBody;
    expect(firstBody.tools).toEqual([
      expect.objectContaining({
        type: 'function',
        function: expect.objectContaining({
          name: 'vocab_lookup',
          description: 'Look up an English vocabulary entry',
        }),
      }),
    ]);

    const secondBody = captured[1].body as RequestBody;
    const assistantMessage = (secondBody.messages ?? []).find(
      (message) => message.role === 'assistant',
    );
    const assistantToolCalls = assistantMessage?.tool_calls as
      | Array<{
          id?: string;
          type?: string;
          function?: { name?: string; arguments?: string };
        }>
      | undefined;
    expect(assistantToolCalls?.[0]).toMatchObject({
      id: 'call_vocab_1',
      type: 'function',
      function: { name: 'vocab_lookup' },
    });
    expect(
      JSON.parse(String(assistantToolCalls?.[0]?.function?.arguments ?? '{}')),
    ).toEqual({ word: 'abandon' });

    const toolMessage = (secondBody.messages ?? []).find(
      (message) => message.role === 'tool',
    );
    expect(toolMessage).toMatchObject({
      role: 'tool',
      tool_call_id: 'call_vocab_1',
    });
    expect(String(toolMessage?.content ?? '')).toContain('放弃');
    expect(secondBody.tools).toHaveLength(1);
  });

  it('enables thinking only on demand and echoes same-run reasoning_content without duplicate requests', async () => {
    const config = enabledOpenCodeConfig({ INKPREP_AI_MODEL: 'deepseek-v4.1-flash' });
    const tools: TransportTool[] = [
      {
        name: 'vocab_lookup',
        description: 'Look up an English vocabulary entry',
        inputJsonSchema: {
          type: 'object',
          properties: { word: { type: 'string' } },
          required: ['word'],
          additionalProperties: false,
        },
      },
    ];
    responses.push(
      sseResponse([
        completionChunk({ role: 'assistant', reasoning_content: '内部推理：先查词' }),
        completionChunk({
          tool_calls: [
            {
              index: 0,
              id: 'call_think_1',
              type: 'function',
              function: { name: 'vocab_lookup', arguments: JSON.stringify({ word: 'abandon' }) },
            },
          ],
        }),
        completionChunk({}, 'tool_calls'),
        usageChunk(10, 5, 15),
      ]),
      textStreamResponse(['释义：放弃'], { inputTokens: 8, outputTokens: 3, totalTokens: 11 }),
    );

    const first = await streamModelStep({
      config,
      sessionId: 'ses_think_01',
      system: '深度诊断',
      messages: [{ role: 'user', content: '深度诊断 abandon 的用法' }],
      tools,
      thinkingEnabled: true,
    });
    expect(first).toMatchObject({
      text: '',
      reasoning: '内部推理：先查词',
      toolCalls: [
        { toolCallId: 'call_think_1', toolName: 'vocab_lookup', input: { word: 'abandon' } },
      ],
    });
    expect(captured).toHaveLength(1);
    expect((captured[0].body as RequestBody).thinking).toEqual({ type: 'enabled' });

    const followUp: TransportMessage[] = [
      { role: 'user', content: '深度诊断 abandon 的用法' },
      {
        role: 'assistant',
        content: '',
        toolCalls: first.toolCalls,
        reasoningContent: first.reasoning,
      },
      {
        role: 'tool',
        content: '',
        toolCallId: 'call_think_1',
        toolName: 'vocab_lookup',
        toolResult: { ok: true, meaning: '放弃' },
      },
    ];
    const second = await streamModelStep({
      config,
      sessionId: 'ses_think_01',
      system: '深度诊断',
      messages: followUp,
      tools,
      thinkingEnabled: true,
    });
    expect(second).toMatchObject({
      text: '释义：放弃',
      reasoning: '',
      toolCalls: [],
    });
    expect(captured).toHaveLength(2);
    const followBody = captured[1].body as RequestBody;
    expect(followBody.thinking).toEqual({ type: 'enabled' });
    const assistant = (followBody.messages ?? []).find((message) => message.role === 'assistant');
    expect(assistant).toMatchObject({
      role: 'assistant',
      reasoning_content: '内部推理：先查词',
    });
    const toolMessage = (followBody.messages ?? []).find((message) => message.role === 'tool');
    expect(toolMessage).toMatchObject({ role: 'tool', tool_call_id: 'call_think_1' });

    // Normal mode (default): thinking disabled and reasoning_content never echoed.
    responses.push(textStreamResponse(['普通回答']));
    await streamModelStep({
      config,
      sessionId: 'ses_think_02',
      system: '日常问答',
      messages: [
        { role: 'user', content: '解释 abandon' },
        {
          role: 'assistant',
          content: '',
          toolCalls: first.toolCalls,
          reasoningContent: '不应回传的历史推理',
        },
        {
          role: 'tool',
          content: '',
          toolCallId: 'call_think_1',
          toolName: 'vocab_lookup',
          toolResult: { ok: true, meaning: '放弃' },
        },
      ],
      tools,
    });
    expect(captured).toHaveLength(3);
    const normalBody = captured[2].body as RequestBody;
    expect(normalBody.thinking).toEqual({ type: 'disabled' });
    const normalAssistant = (normalBody.messages ?? []).find(
      (message) => message.role === 'assistant',
    );
    expect(normalAssistant?.reasoning_content).toBeUndefined();
  });

  it('fails closed without OPENCODE_API_KEY and rejects forged cloud configs before fetch', async () => {
    const disabledConfig = resolveModelConfig({
      INKPREP_AI_PROVIDER: 'opencode-go',
      INKPREP_AI_API_KEY: 'local-key-must-not-work',
      LLM_API_KEY: 'legacy-key-must-not-work',
      INKPREP_AI_MODEL: 'deepseek-v4-pro',
    });
    expect(disabledConfig).toMatchObject({
      enabled: false,
      reason: 'missing_api_key',
    });

    await expect(
      streamModelStep({
        config: disabledConfig,
        system: '',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      }),
    ).rejects.toMatchObject({ code: 'MODEL_DISABLED' });
    expect(captured).toHaveLength(0);

    const validConfig = enabledOpenCodeConfig();
    await expect(
      streamModelStep({
        config: { ...validConfig, baseUrl: 'http://127.0.0.1:11434/v1' },
        system: '',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      }),
    ).rejects.toMatchObject({
      code: 'MODEL_ENDPOINT_NOT_ALLOWED',
      statusCode: 503,
    });
    expect(captured).toHaveLength(0);

    await expect(
      streamModelStep({
        config: { ...validConfig, apiKey: '' },
        system: '',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      }),
    ).rejects.toMatchObject({ code: 'MODEL_API_KEY_MISSING' });
    expect(captured).toHaveLength(0);
  });

  it('rejects redirects without following them or issuing another request', async () => {
    const config = enabledOpenCodeConfig();
    responses.push(
      new Response(null, {
        status: 302,
        headers: { location: 'https://opencode.ai/inference/go/openai/v1/redirected' },
      }),
    );

    await expect(
      streamModelStep({
        config,
        sessionId: 'ses_redirect_01',
        system: '',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      }),
    ).rejects.toMatchObject({
      code: 'MODEL_REDIRECT_REJECTED',
      statusCode: 502,
    });
    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe(OPENCODE_CHAT_COMPLETIONS_URL);
    expect(captured[0].init.redirect).toBe('manual');
  });

  it('keeps the local provider isolated from cloud credentials, headers and endpoint', async () => {
    const localEnv: NodeJS.ProcessEnv = {
      INKPREP_AI_PROVIDER: 'local',
      INKPREP_AI_BASE_URL: 'http://127.0.0.1:11434/v1',
      INKPREP_AI_MODEL: 'qwen-local',
      INKPREP_AI_RESIDENT_MODELS: 'qwen-local',
      INKPREP_AI_API_KEY: 'local-only-key',
      OPENCODE_API_KEY,
    };
    const localConfig = resolveModelConfig(localEnv);
    expect(localConfig).toMatchObject({
      enabled: true,
      provider: 'local',
      providerName: 'inkprep-local',
      local: true,
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'local-only-key',
      model: 'qwen-local',
    });

    const localWithoutOwnKey = resolveModelConfig({
      ...localEnv,
      INKPREP_AI_API_KEY: '',
    });
    expect(localWithoutOwnKey.apiKey).toBe('');
    expect(localWithoutOwnKey.apiKey).not.toBe(OPENCODE_API_KEY);

    const localPointingAtCloud = resolveModelConfig({
      ...localEnv,
      INKPREP_AI_BASE_URL: OPENCODE_BASE_URL,
    });
    expect(localPointingAtCloud.enabled).toBe(false);
    expect(localPointingAtCloud.reason).toBe('non_local_address');

    responses.push(textStreamResponse(['本地回答']));
    const result = await streamModelStep({
      config: localConfig,
      system: '',
      messages: [{ role: 'user', content: '你好' }],
      tools: [],
    });
    expect(result.text).toBe('本地回答');
    expect(captured).toHaveLength(1);

    const request = captured[0];
    expect(request.url).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(request.init.redirect).toBe('manual');
    expect(request.headers.get('authorization')).toBe('Bearer local-only-key');
    expect(request.headers.get('x-opencode-session')).toBeNull();
    expect(request.headers.get('user-agent') ?? '').not.toContain(OPENCODE_USER_AGENT);
    const body = request.body as RequestBody;
    expect(body.model).toBe('qwen-local');
  });
});
