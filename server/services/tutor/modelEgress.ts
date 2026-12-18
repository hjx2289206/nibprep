/**
 * Shared model-egress guard for every model call (local chat/vision/embedding/
 * reranker and the fixed HTTPS OpenCode Go paid text endpoint).
 * Local addresses are restricted to loopback/home-LAN; the external provider is
 * pinned to one official HTTPS URL. HTTP redirects are rejected everywhere.
 */
import { randomUUID } from 'node:crypto';

export type ModelEgressErrorCode =
  | 'MODEL_ENDPOINT_NOT_LOCAL'
  | 'MODEL_REDIRECT_REJECTED'
  | 'MODEL_ENDPOINT_NOT_ALLOWED';

export const OPENCODE_GO_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';
export const OPENCODE_GO_CHAT_COMPLETIONS_URL =
  'https://opencode.ai/inference/go/openai/v1/chat/completions';
export const OPENCODE_GO_USER_AGENT = 'InkPrep/0.1.0';

export class ModelEgressError extends Error {
  readonly code: ModelEgressErrorCode;
  readonly statusCode: number;

  constructor(code: ModelEgressErrorCode, message: string) {
    super(message);
    this.name = 'ModelEgressError';
    this.code = code;
    this.statusCode = code === 'MODEL_REDIRECT_REJECTED' ? 502 : 503;
  }
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const numbers: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    numbers.push(value);
  }
  return numbers as [number, number, number, number];
}

function isLocalHostname(hostname: string): boolean {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.length > '.local'.length && host.endsWith('.local')) return true;

  if (host.includes(':')) {
    if (host === '::1' || host === '::') return true;
    const first = host.split(':')[0];
    if (!/^[0-9a-f]{1,4}$/.test(first)) return false;
    const value = Number.parseInt(first, 16);
    // IPv6 unique local (fc00::/7) and link-local (fe80::/10).
    if ((value & 0xfe00) === 0xfc00) return true;
    if ((value & 0xffc0) === 0xfe80) return true;
    // IPv4-mapped loopback/private forms (::ffff:127.0.0.1 or normalized hex).
    if (host.startsWith('::ffff:')) {
      const mapped = host.slice('::ffff:'.length);
      if (mapped === '127.0.0.1') return true;
      if (/^7f00:[0-9a-f]{1,4}$/.test(mapped)) return true;
    }
    return false;
  }

  const ipv4 = parseIpv4(host);
  if (ipv4) {
    const [a, b, c, d] = ipv4;
    if (a === 0 && b === 0 && c === 0 && d === 0) return true;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    // IPv4 link-local (169.254.0.0/16) is commonly used for local appliances.
    if (a === 169 && b === 254) return true;
    return false;
  }
  return false;
}

export function isLocalModelHostname(hostname: string): boolean {
  return isLocalHostname(hostname);
}

export function parseLocalModelUrl(raw: string): URL | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!isLocalHostname(url.hostname)) return null;
  return url;
}

export function isLocalModelUrl(raw: string): boolean {
  return parseLocalModelUrl(raw) !== null;
}

export function assertLocalModelUrl(raw: string): URL {
  const parsed = parseLocalModelUrl(raw);
  if (!parsed) {
    throw new ModelEgressError(
      'MODEL_ENDPOINT_NOT_LOCAL',
      'Model endpoint must be a loopback or home-LAN address.',
    );
  }
  return parsed;
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

export function parseOpenCodeGoEndpoint(raw: string): URL | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;
  if (url.origin !== 'https://opencode.ai') return null;
  if (url.pathname !== '/inference/go/openai/v1/chat/completions') return null;
  return url;
}

export function isOpenCodeGoEndpoint(raw: string): boolean {
  return parseOpenCodeGoEndpoint(raw) !== null;
}

export function assertOpenCodeGoEndpoint(raw: string): URL {
  const parsed = parseOpenCodeGoEndpoint(raw);
  if (!parsed || parsed.toString() !== OPENCODE_GO_CHAT_COMPLETIONS_URL) {
    throw new ModelEgressError(
      'MODEL_ENDPOINT_NOT_ALLOWED',
      'OpenCode Go requests must use the fixed official HTTPS endpoint.',
    );
  }
  return parsed;
}

export function normalizeOpenCodeSessionId(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (/^[A-Za-z0-9._:-]{1,160}$/.test(value)) return value;
  return randomUUID();
}

function buildOpenCodeGoHeaders(
  init: RequestInit | undefined,
  sessionId: string,
): Record<string, string> {
  const incoming = new Headers(init?.headers);
  const headers: Record<string, string> = {};
  const contentType = incoming.get('content-type');
  if (contentType) headers['Content-Type'] = contentType;
  const authorization = incoming.get('authorization');
  if (authorization) headers['Authorization'] = authorization;
  // Pin our real client identity; never forward SDK suffix or caller-supplied UA.
  headers['User-Agent'] = OPENCODE_GO_USER_AGENT;
  headers['x-opencode-session'] = sessionId;
  return headers;
}

/**
 * Fetch wrapper for local model endpoints: validates the destination on every call
 * and uses manual redirect handling so any 3xx response is rejected without following.
 */
export async function fetchLocalModelNoRedirect(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const target = assertLocalModelUrl(requestUrl(input)).toString();
  const response = await fetch(target, { ...(init ?? {}), redirect: 'manual' });
  if (
    response.type === 'opaqueredirect' ||
    response.redirected ||
    (response.status >= 300 && response.status < 400)
  ) {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore body cancellation errors while rejecting the redirect.
    }
    throw new ModelEgressError(
      'MODEL_REDIRECT_REJECTED',
      `Model endpoint returned a redirect (${response.status}); redirects are forbidden.`,
    );
  }
  return response;
}

/**
 * Fetch wrapper for the single fixed OpenCode Go HTTPS endpoint. It rejects any
 * other URL, removes SDK/caller User-Agent and unknown headers, enforces the real
 * InkPrep User-Agent and x-opencode-session id, and never follows redirects.
 */
export async function fetchOpenCodeGoNoRedirect(
  input: string | URL | Request,
  init?: RequestInit,
  options: { sessionId?: string } = {},
): Promise<Response> {
  const target = assertOpenCodeGoEndpoint(requestUrl(input));
  const incoming = new Headers(init?.headers);
  const rawSession = options.sessionId ?? incoming.get('x-opencode-session') ?? undefined;
  const sessionId = normalizeOpenCodeSessionId(rawSession);
  const { headers: _headers, redirect: _redirect, ...rest } = init ?? {};
  const response = await fetch(target.toString(), {
    ...rest,
    headers: buildOpenCodeGoHeaders(init, sessionId),
    redirect: 'manual',
  });
  if (
    response.type === 'opaqueredirect' ||
    response.redirected ||
    (response.status >= 300 && response.status < 400)
  ) {
    try {
      await response.body?.cancel();
    } catch {
      // Ignore body cancellation errors while rejecting the redirect.
    }
    throw new ModelEgressError(
      'MODEL_REDIRECT_REJECTED',
      `Model endpoint returned a redirect (${response.status}); redirects are forbidden.`,
    );
  }
  return response;
}
