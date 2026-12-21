import { defineStore } from 'pinia';
import { ref } from 'vue';
import { PAGE_ACTIONS } from '@shared/ai/pageActionConstants';
import type { AiClientContext, AiTeachingScene } from '../api/ai';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidStepPageAction(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  const action = raw.action;
  const mode = raw.mode;
  if (mode !== 'sync_ack' && mode !== 'async_fire') return false;
  if (
    action !== PAGE_ACTIONS.APPLY_SCENE &&
    action !== PAGE_ACTIONS.CLEAR_SCENE &&
    action !== PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP &&
    action !== PAGE_ACTIONS.AUDIO_SET_RATE
  ) {
    return false;
  }
  if (mode === 'sync_ack' && action === PAGE_ACTIONS.APPLY_SCENE) return false;
  const args = raw.args === undefined ? {} : raw.args;
  if (!isRecord(args)) return false;
  if (action === PAGE_ACTIONS.AUDIO_SET_RATE) {
    return typeof args.rate === 'number' && Number.isFinite(args.rate) && args.rate >= 0.5 && args.rate <= 1.25;
  }
  if (action === PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP) {
    if (typeof args.cueId !== 'string' || !args.cueId.trim() || args.cueId.length > 160) return false;
    if (args.segmentId !== undefined && (typeof args.segmentId !== 'string' || args.segmentId.length > 160)) {
      return false;
    }
    if (args.startMs !== undefined && (typeof args.startMs !== 'number' || !Number.isInteger(args.startMs) || args.startMs < 0)) {
      return false;
    }
    if (args.endMs !== undefined && (typeof args.endMs !== 'number' || !Number.isInteger(args.endMs) || args.endMs < 0)) {
      return false;
    }
    if (args.rate !== undefined && (typeof args.rate !== 'number' || !Number.isFinite(args.rate) || args.rate < 0.5 || args.rate > 1.25)) {
      return false;
    }
    return true;
  }
  if (action === PAGE_ACTIONS.APPLY_SCENE) {
    if (args.sceneId !== undefined && (typeof args.sceneId !== 'string' || !args.sceneId.trim() || args.sceneId.length > 120)) {
      return false;
    }
    if (args.scene !== undefined && !isRecord(args.scene)) return false;
    return true;
  }
  return true;
}

const ALLOWED_OVERLAY_OPS = new Set([
  'highlight_sentence',
  'underline_span',
  'circle_span',
  'ai_span',
  'connect_arrow',
  'audio_cue_mark',
]);

function isOptionalBoundedString(value: unknown, maxLen: number): boolean {
  return value === undefined || (typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen);
}

function isValidQueuedOverlay(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  if (typeof raw.op !== 'string' || !ALLOWED_OVERLAY_OPS.has(raw.op)) return false;
  if (raw.op === 'audio_cue_mark') {
    return typeof raw.cueId === 'string' && raw.cueId.trim().length > 0 && raw.cueId.length <= 160;
  }
  if (raw.op === 'connect_arrow') {
    return isRecord(raw.from) && isRecord(raw.to);
  }
  return isRecord(raw.anchor);
}

function normalizeQueuedTeachingScene(value: unknown): AiTeachingScene | null {
  if (!isRecord(value)) return null;
  if (typeof value.sceneId !== 'string' || !value.sceneId.trim() || value.sceneId.length > 120) return null;
  if (value.version !== undefined && value.version !== '1.0' && value.version !== '1.1') return null;
  if (!isRecord(value.target)) return null;
  if (typeof value.target.paperId !== 'string' || !value.target.paperId.trim() || value.target.paperId.length > 160) {
    return null;
  }
  if (
    !isOptionalBoundedString(value.target.materialId, 160) ||
    !isOptionalBoundedString(value.target.itemId, 160) ||
    !isOptionalBoundedString(value.target.segmentId, 160)
  ) {
    return null;
  }
  if (!Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > 8) return null;
  const seenStepNos = new Set<number>();
  const normalizedSteps: AiTeachingScene['steps'] = [];
  for (const step of value.steps) {
    if (!isRecord(step)) return null;
    const stepNo = step.stepNo;
    if (typeof stepNo !== 'number' || !Number.isInteger(stepNo) || stepNo < 1 || stepNo > 20) return null;
    if (seenStepNos.has(stepNo)) return null;
    seenStepNos.add(stepNo);
    if (typeof step.title !== 'string' || !step.title.trim() || step.title.length > 120) return null;
    if (typeof step.narration !== 'string' || !step.narration.trim() || step.narration.length > 1600) return null;
    if (step.overlays !== undefined) {
      if (!Array.isArray(step.overlays) || step.overlays.length > 4) return null;
      for (const overlay of step.overlays) {
        if (!isValidQueuedOverlay(overlay)) return null;
      }
    }
    if (step.pageActions !== undefined) {
      if (!Array.isArray(step.pageActions) || step.pageActions.length > 4) return null;
      for (const action of step.pageActions) {
        if (!isValidStepPageAction(action)) return null;
      }
    }
    normalizedSteps.push({
      ...(step as unknown as AiTeachingScene['steps'][number]),
      overlays: Array.isArray(step.overlays)
        ? (step.overlays as AiTeachingScene['steps'][number]['overlays'])
        : [],
    });
  }
  return {
    ...(value as unknown as AiTeachingScene),
    version: (value.version as '1.0' | '1.1' | undefined) ?? '1.0',
    steps: normalizedSteps,
  };
}

const CLIENT_SESSION_KEY = 'inkprep.ai.clientSessionId';
const ROUTE_EPOCH_KEY = 'inkprep.ai.routeEpoch';
const QUEUED_SCENE_KEY = 'inkprep.ai.queuedPaperScene';
const QUEUED_SCENE_TTL_MS = 10 * 60_000;

function readSessionStorage(key: string): string {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage.getItem(key) ?? '' : '';
  } catch {
    return '';
  }
}

function writeSessionStorage(key: string, value: string): void {
  try {
    if (typeof window !== 'undefined') window.sessionStorage.setItem(key, value);
  } catch {
    // Session storage may be unavailable (private mode); the in-memory id still works.
  }
}

function createClientSessionId(): string {
  const existing = readSessionStorage(CLIENT_SESSION_KEY);
  if (existing) return existing;
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const id = `tab_${random}`;
  writeSessionStorage(CLIENT_SESSION_KEY, id);
  return id;
}

function loadRouteEpoch(): number {
  const raw = Number(readSessionStorage(ROUTE_EPOCH_KEY));
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
}

interface QueuedPaperSceneEntry {
  scene: AiTeachingScene;
  queuedAtMs: number;
  expiresAtMs: number;
}

let queuedPaperSceneMemory: QueuedPaperSceneEntry | null | undefined;

function readQueuedPaperSceneEntry(): QueuedPaperSceneEntry | null {
  if (queuedPaperSceneMemory !== undefined) {
    const cached = queuedPaperSceneMemory;
    if (!cached) return null;
    if (cached.expiresAtMs > Date.now()) return cached;
    queuedPaperSceneMemory = null;
    try {
      window.sessionStorage.removeItem(QUEUED_SCENE_KEY);
    } catch {
      // best-effort
    }
    return null;
  }
  try {
    const raw = typeof window !== 'undefined' ? window.sessionStorage.getItem(QUEUED_SCENE_KEY) : null;
    if (!raw) {
      queuedPaperSceneMemory = null;
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<QueuedPaperSceneEntry>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.expiresAtMs !== 'number' ||
      parsed.expiresAtMs <= Date.now() ||
      !parsed.scene
    ) {
      queuedPaperSceneMemory = null;
      return null;
    }
    const normalized = normalizeQueuedTeachingScene(parsed.scene);
    if (!normalized) {
      queuedPaperSceneMemory = null;
      return null;
    }
    const entry: QueuedPaperSceneEntry = {
      scene: normalized,
      queuedAtMs: Number(parsed.queuedAtMs ?? Date.now()),
      expiresAtMs: parsed.expiresAtMs,
    };
    queuedPaperSceneMemory = entry;
    return entry;
  } catch {
    queuedPaperSceneMemory = null;
    return null;
  }
}

function writeQueuedPaperSceneEntry(entry: QueuedPaperSceneEntry | null): void {
  queuedPaperSceneMemory = entry;
  try {
    if (typeof window === 'undefined') return;
    if (!entry) window.sessionStorage.removeItem(QUEUED_SCENE_KEY);
    else window.sessionStorage.setItem(QUEUED_SCENE_KEY, JSON.stringify(entry));
  } catch {
    // Session storage unavailable: the in-memory queue still survives route changes.
  }
}

/**
 * Queues a validated TeachingScene handed off by the chat page to a practice page.
 * Route changes keep Pinia/module memory; sessionStorage keeps it across reloads.
 */
export function queuePaperScene(scene: AiTeachingScene): void {
  const normalized = normalizeQueuedTeachingScene(scene);
  if (!normalized) return;
  const now = Date.now();
  writeQueuedPaperSceneEntry({
    scene: normalized,
    queuedAtMs: now,
    expiresAtMs: now + QUEUED_SCENE_TTL_MS,
  });
}

export function peekQueuedPaperScene(): AiTeachingScene | null {
  return readQueuedPaperSceneEntry()?.scene ?? null;
}

/**
 * Consumes the queued scene when its target matches this page (paper/material/segment).
 * Returns null on mismatch so it stays available for the intended practice page.
 */
export function consumeQueuedPaperScene(scope?: {
  paperId?: string;
  materialId?: string;
  segmentId?: string;
}): AiTeachingScene | null {
  const entry = readQueuedPaperSceneEntry();
  if (!entry) return null;
  const target = entry.scene.target;
  if (scope?.paperId && target.paperId && target.paperId !== scope.paperId) return null;
  if (scope?.materialId && target.materialId && target.materialId !== scope.materialId) return null;
  if (scope?.segmentId && target.segmentId && target.segmentId !== scope.segmentId) return null;
  writeQueuedPaperSceneEntry(null);
  return entry.scene;
}

export function clearQueuedPaperScene(): void {
  writeQueuedPaperSceneEntry(null);
}

export function currentDeviceKind(): 'tablet' | 'phone' | 'desktop' {
  if (typeof window === 'undefined') return 'desktop';
  const width = window.innerWidth;
  const height = window.innerHeight;
  if (width < 640 || (width < 1024 && width > height && height <= 400)) return 'phone';
  if (width < 1024) return 'tablet';
  return 'desktop';
}

type RecentAction = NonNullable<AiClientContext['recentActions']>[number];

export const useAiStore = defineStore('ai', () => {
  const clientSessionId = ref<string>(createClientSessionId());
  const routeEpoch = ref<number>(loadRouteEpoch());
  const recentActions = ref<RecentAction[]>([]);

  function bumpRouteEpoch(): number {
    routeEpoch.value += 1;
    writeSessionStorage(ROUTE_EPOCH_KEY, String(routeEpoch.value));
    return routeEpoch.value;
  }

  function noteAction(type: string, refId?: string, meta?: Record<string, string>): void {
    const entry: RecentAction = {
      type,
      ...(refId ? { refId } : {}),
      ...(meta ? { meta } : {}),
      atMs: Date.now(),
    };
    recentActions.value = [...recentActions.value.slice(-9), entry];
  }

  function clearRecentActions(): void {
    recentActions.value = [];
  }

  function buildContext(extra: Partial<AiClientContext> = {}): AiClientContext {
    const base: AiClientContext = {
      clientSessionId: clientSessionId.value,
      deviceKind: currentDeviceKind(),
      route: typeof window !== 'undefined' ? window.location.pathname : '/',
      routeEpoch: routeEpoch.value,
      recentActions: recentActions.value.slice(-8),
      ...extra,
    };
    if (extra.visibleAnchors) {
      base.visibleAnchors = { ...extra.visibleAnchors };
    }
    if (extra.recentActions && extra.recentActions.length > 0) {
      base.recentActions = extra.recentActions.slice(-8);
    }
    return base;
  }

  return {
    clientSessionId,
    routeEpoch,
    recentActions,
    bumpRouteEpoch,
    noteAction,
    clearRecentActions,
    buildContext,
  };
});
