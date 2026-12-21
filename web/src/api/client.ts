export async function apiRequest<T>(
  path: string,
  init?: RequestInit & { timeoutMs?: number },
): Promise<T> {
  const headers = new Headers(init?.headers);
  if (typeof init?.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const { timeoutMs, signal: externalSignal, ...fetchInit } = init ?? {};
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let signal = externalSignal;
  const onExternalAbort = () => controller?.abort(externalSignal?.reason);
  if (typeof timeoutMs === 'number' && timeoutMs > 0) {
    controller = new AbortController();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort(externalSignal.reason);
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    signal = controller.signal;
    timer = setTimeout(() => controller?.abort(new Error('REQUEST_TIMEOUT')), timeoutMs);
  }
  let res: Response;
  let data: Record<string, unknown>;
  try {
    res = await fetch(path, { ...fetchInit, headers, signal });
    data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (externalSignal && controller) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
  if (!res.ok) {
    if (
      res.status === 401 &&
      (data.pairingRequired === true || String(data.error ?? '').startsWith('AUTH_'))
    ) {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('inkprep:auth-required', { detail: { error: data.error } }),
        );
      }
    }
    const err = new Error(
      String(data.message || data.error || `HTTP ${res.status}`),
    ) as Error & {
      status?: number;
      code?: string;
      payload?: unknown;
    };
    err.status = res.status;
    err.code = typeof data.error === 'string' ? data.error : undefined;
    err.payload = data;
    throw err;
  }
  return data as T;
}

export function makeActionId(prefix = 'act'): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 12)
      : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return `${prefix}-${rand}`;
}
