export async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (typeof init?.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(path, { ...init, headers });
  const data = await res.json().catch(() => ({}));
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
    const err = new Error(data.message || data.error || `HTTP ${res.status}`) as Error & {
      status?: number;
      code?: string;
      payload?: unknown;
    };
    err.status = res.status;
    err.code = data.error;
    err.payload = data;
    throw err;
  }
  return data as T;
}

export function makeActionId(prefix = 'act'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
