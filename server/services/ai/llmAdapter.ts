import type { AIStatus, FallbackReason } from '../../../shared/schemas/index.js';

export interface LlmConfig {
  provider: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  vlmModel: string;
}

export interface LlmConfigStatus {
  configured: boolean;
  provider: string;
  baseUrl: string;
  model: string;
  vlmConfigured: boolean;
  aiStatusDefault: AIStatus;
  notice: string;
}

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmCallResult {
  ok: boolean;
  content?: string;
  model: string;
  latencyMs: number;
  aiStatus: AIStatus;
  fallbackReason?: FallbackReason;
  errorDetail?: string;
}

export function loadLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  return {
    provider: env.LLM_PROVIDER?.trim() || 'openai-compatible',
    baseUrl: (env.LLM_BASE_URL?.trim() || 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
    apiKey: env.LLM_API_KEY?.trim() || '',
    model: env.LLM_MODEL?.trim() || 'deepseek-chat',
    timeoutMs: Number(env.LLM_TIMEOUT_MS || 25000) || 25000,
    vlmModel: env.VLM_MODEL?.trim() || '',
  };
}

export function getLlmConfigStatus(env: NodeJS.ProcessEnv = process.env): LlmConfigStatus {
  const cfg = loadLlmConfig(env);
  const configured = cfg.apiKey.length > 0;
  return {
    configured,
    provider: cfg.provider,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    vlmConfigured: configured && cfg.vlmModel.length > 0,
    aiStatusDefault: configured ? 'verified_llm' : 'fallback_unverified',
    notice: configured
      ? `已配置真实大模型接口 (${cfg.model})`
      : '未配置 LLM_API_KEY：当前使用审校解析与确定性规则回退，真实模型能力标注为「待验」',
  };
}

/**
 * OpenAI-compatible JSON completion caller.
 * Never throws unhandled network errors; returns explicit aiStatus + fallbackReason.
 */
export async function callLlmJson(
  messages: LlmChatMessage[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<LlmCallResult> {
  const cfg = loadLlmConfig(env);
  const start = Date.now();

  if (!cfg.apiKey) {
    return {
      ok: false,
      model: cfg.model,
      latencyMs: Date.now() - start,
      aiStatus: 'fallback_unverified',
      fallbackReason: 'missing_api_key',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);

  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages,
      }),
      signal: controller.signal,
    });

    const latencyMs = Date.now() - start;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return {
        ok: false,
        model: cfg.model,
        latencyMs,
        aiStatus: 'fallback_unverified',
        fallbackReason: 'provider_error',
        errorDetail: `HTTP ${res.status}: ${text.slice(0, 200)}`,
      };
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      return {
        ok: false,
        model: cfg.model,
        latencyMs,
        aiStatus: 'fallback_unverified',
        fallbackReason: 'provider_error',
        errorDetail: 'Empty completion content',
      };
    }

    return {
      ok: true,
      content,
      model: cfg.model,
      latencyMs,
      aiStatus: 'verified_llm',
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      model: cfg.model,
      latencyMs: Date.now() - start,
      aiStatus: 'fallback_unverified',
      fallbackReason: isAbort ? 'timeout' : 'provider_error',
      errorDetail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
