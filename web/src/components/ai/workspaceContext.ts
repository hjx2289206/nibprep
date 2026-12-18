import { inject, type InjectionKey } from 'vue';
import type { SafeExpr, UiActionSpec, UiNode } from '@shared/ai/uiDocument';
import type { WorkspaceActionRequest, WorkspaceActionResponse } from '../../api/workspaces';
import { isPlainObject } from './guards';

export interface UiActionResult {
  ok: boolean;
  queued?: boolean;
  response?: WorkspaceActionResponse | null;
  error?: string;
}

export interface UiAskAiRequest {
  prompt: string;
  nodeId: string;
  stateSummary?: Record<string, unknown>;
}

export interface UiActionBus {
  performAction?: (
    nodeId: string,
    endpoint: WorkspaceActionRequest['endpoint'],
    payload: Record<string, unknown>,
  ) => Promise<UiActionResult>;
  updateState?: (nodeId: string, value: unknown) => void;
  navigate?: (target: string, params: Record<string, string>) => void;
  askAi?: (request: UiAskAiRequest) => void;
  notify?: (message: string) => void;
}

export interface UiRenderContext {
  state: Record<string, unknown>;
  mode: 'blind_practice' | 'guided_hint' | 'review' | 'workspace_drill';
  readonly: boolean;
  unlockedNodeIds: Set<string>;
  bus?: UiActionBus;
  updateNodeState(nodeId: string, value: unknown): void;
  callAction(nodeId: string, action: UiActionSpec, payload?: Record<string, unknown>): Promise<UiActionResult>;
  callEvent(nodeId: string, eventName: string, payload?: Record<string, unknown>): Promise<UiActionResult>;
  notify(message: string): void;
}

export function serverPatchFor(result: UiActionResult, nodeId: string): boolean {
  const patch = result.response?.progressPatch;
  return Boolean(
    patch &&
      typeof patch === 'object' &&
      !Array.isArray(patch) &&
      Object.prototype.hasOwnProperty.call(patch, nodeId),
  );
}

export const UI_RENDER_CONTEXT: InjectionKey<UiRenderContext> = Symbol('inkprep-ui-render');

export function useUiRenderContext(): UiRenderContext {
  const ctx = inject(UI_RENDER_CONTEXT, null);
  if (!ctx) {
    throw new Error('UI blocks must be rendered inside InkUiRenderer');
  }
  return ctx;
}

export function useOptionalUiRenderContext(): UiRenderContext | null {
  return inject(UI_RENDER_CONTEXT, null);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

export function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

export function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

export function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === 'string' ? item : isPlainObject(item) ? asString(item.text ?? item.value) : ''))
    .filter(Boolean);
}

function stateRelativePath(path: string): string[] | null {
  if (typeof path !== 'string') return null;
  const trimmed = path.trim();
  if (trimmed === '/state') return [];
  if (!trimmed.startsWith('/state/')) return null;
  const rest = trimmed.slice('/state/'.length);
  if (!rest) return [];
  const segments = rest.split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  if (segments.some((segment) => !segment || segment === '__proto__' || segment === 'constructor' || segment === 'prototype')) {
    return null;
  }
  return segments;
}

export function readStatePath(state: Record<string, unknown>, path: string): unknown {
  const segments = stateRelativePath(path);
  if (!segments) return undefined;
  let cursor: unknown = state;
  for (const segment of segments) {
    if (!isPlainObject(cursor)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cursor, segment)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

export function writeStatePath(
  state: Record<string, unknown>,
  path: string,
  value: unknown,
): boolean {
  const segments = stateRelativePath(path);
  if (!segments || segments.length === 0) return false;
  let cursor: Record<string, unknown> = state;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    const next = cursor[segment];
    if (!isPlainObject(next)) {
      cursor[segment] = {};
    }
    cursor = cursor[segment] as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]] = value;
  return true;
}

export function evaluateSafeExpr(expr: unknown, state: Record<string, unknown>): boolean {
  if (!expr || typeof expr !== 'object') return true;
  const node = expr as Partial<SafeExpr> & Record<string, unknown>;
  const op = typeof node.op === 'string' ? node.op : '';
  if (op === 'and') {
    const operands = Array.isArray(node.operands) ? node.operands : [];
    return operands.every((item) => evaluateSafeExpr(item, state));
  }
  if (op === 'or') {
    const operands = Array.isArray(node.operands) ? node.operands : [];
    return operands.some((item) => evaluateSafeExpr(item, state));
  }
  if (op === 'truthy' || op === 'falsy') {
    const value = readStatePath(state, asString(node.path));
    const truthy = Boolean(value);
    return op === 'truthy' ? truthy : !truthy;
  }
  const path = asString(node.path);
  if (!path) return true;
  const actual = readStatePath(state, path);
  const expected = node.value;
  switch (op) {
    case 'eq':
      return actual === expected;
    case 'neq':
      return actual !== expected;
    case 'gt':
      return typeof actual === 'number' && typeof expected === 'number' && actual > expected;
    case 'gte':
      return typeof actual === 'number' && typeof expected === 'number' && actual >= expected;
    default:
      return false;
  }
}

export function summarizeNode(node: UiNode): string {
  const props = asRecord(node.props);
  const candidates = ['prompt', 'text', 'markdown', 'title', 'heading', 'label', 'question', 'sentence', 'quote'];
  for (const key of candidates) {
    const value = props[key];
    const text = typeof value === 'string' ? value.trim() : '';
    if (text) return text.slice(0, 280);
  }
  if (Array.isArray(props.items) && props.items.length) {
    const first = props.items[0];
    if (typeof first === 'string') return first.slice(0, 280);
    if (isPlainObject(first)) {
      const text = asString(first.text ?? first.label ?? first.phrase ?? first.term);
      if (text) return text.slice(0, 280);
    }
  }
  return '';
}

const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'] as const;

export interface NormalizedOption {
  key: string;
  text: string;
}

export function normalizeOptions(raw: unknown): NormalizedOption[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalizedOption[] = [];
  raw.forEach((item, index) => {
    const fallbackKey = OPTION_LETTERS[index] ?? String(index + 1);
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) out.push({ key: fallbackKey, text: trimmed });
      return;
    }
    if (!isPlainObject(item)) return;
    const key = asString(item.key ?? item.id ?? item.optionKey, fallbackKey).slice(0, 4).toUpperCase() || fallbackKey;
    const text = asString(item.text ?? item.label ?? item.content ?? item.value ?? '').trim();
    if (text) out.push({ key, text });
  });
  return out;
}

export function cloneJson<T>(value: T): T {
  try {
    return JSON.parse(JSON.stringify(value ?? null)) as T;
  } catch {
    return value;
  }
}
