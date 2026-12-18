import { defineStore } from 'pinia';
import { ref, shallowRef } from 'vue';

export interface NavMemoryEntry {
  selection?: string;
  pageIndex?: number;
  scrollY?: number;
  audioTimeMs?: number;
  activeItemId?: string;
}

export type NavLeaveFlushHandler = () => void | Promise<void>;

const navLeaveFlushHandlers = new Map<string, NavLeaveFlushHandler>();
let navLeaveFlushSeq = 0;

/**
 * Registers a handler that is awaited before any route navigation commits.
 * Cached (KeepAlive) pages unregister on deactivation and re-register on activation.
 */
export function registerNavLeaveFlush(label: string, handler: NavLeaveFlushHandler): () => void {
  const token = `${label}:${++navLeaveFlushSeq}`;
  navLeaveFlushHandlers.set(token, handler);
  return () => {
    navLeaveFlushHandlers.delete(token);
  };
}

/** Runs every registered leave-flush handler; failures never block navigation. */
export async function runNavLeaveFlush(): Promise<void> {
  if (navLeaveFlushHandlers.size === 0) return;
  const snapshot = [...navLeaveFlushHandlers.values()];
  await Promise.allSettled(
    snapshot.map((handler) => Promise.resolve().then(() => handler())),
  );
}

/** Per-route navigation memory keyed by `route.fullPath`. */
export const useNavMemoryStore = defineStore('navMemory', () => {
  const entries = ref<Record<string, NavMemoryEntry>>({});

  function read(key: string): NavMemoryEntry {
    return entries.value[key] ?? {};
  }

  function remember(key: string, patch: Partial<NavMemoryEntry>): void {
    if (!key) return;
    const next: NavMemoryEntry = { ...(entries.value[key] ?? {}) };
    if (patch.selection !== undefined) next.selection = patch.selection;
    if (patch.pageIndex !== undefined) next.pageIndex = patch.pageIndex;
    if (patch.scrollY !== undefined) next.scrollY = patch.scrollY;
    if (patch.audioTimeMs !== undefined) next.audioTimeMs = patch.audioTimeMs;
    if (patch.activeItemId !== undefined) next.activeItemId = patch.activeItemId;
    entries.value = { ...entries.value, [key]: next };
  }

  function forget(key: string): void {
    if (!(key in entries.value)) return;
    const next = { ...entries.value };
    delete next[key];
    entries.value = next;
  }

  return { entries, read, remember, forget };
});

/**
 * Shared state for the in-progress exam gate. ExamSimulatorView registers its
 * exit handler; AppNavShell hides its menu and renders only [退出考场].
 */
export const useExamNavStore = defineStore('examNav', () => {
  const locked = ref(false);
  const exitHandler = shallowRef<(() => void) | null>(null);

  function setGuard(active: boolean, onExit: (() => void) | null = null): void {
    locked.value = active;
    exitHandler.value = active ? onExit : null;
  }

  function clearGuard(onExit?: (() => void) | null): void {
    if (onExit && exitHandler.value && exitHandler.value !== onExit) return;
    locked.value = false;
    exitHandler.value = null;
  }

  function requestExit(): void {
    exitHandler.value?.();
  }

  return { locked, setGuard, clearGuard, requestExit };
});
