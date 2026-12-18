import { defineStore } from 'pinia';
import { ref } from 'vue';
import { TeachingSceneSchema } from '@shared/ai/teachingScene';
import type { AiClientContext, AiTeachingScene } from '../api/ai';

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
    const checked = TeachingSceneSchema.safeParse(parsed.scene);
    if (!checked.success) {
      queuedPaperSceneMemory = null;
      return null;
    }
    const entry: QueuedPaperSceneEntry = {
      scene: checked.data as unknown as AiTeachingScene,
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
  const parsed = TeachingSceneSchema.safeParse(scene);
  if (!parsed.success) return;
  const now = Date.now();
  writeQueuedPaperSceneEntry({
    scene: parsed.data as unknown as AiTeachingScene,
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
