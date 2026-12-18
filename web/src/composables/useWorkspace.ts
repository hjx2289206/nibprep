import { computed, onUnmounted, ref } from 'vue';
import type { InkUiDocument } from '@shared/ai/uiDocument';
import {
  getWorkspace,
  listWorkspaceRevisions,
  patchWorkspace,
  postWorkspaceAction,
  restoreWorkspaceRevision,
  workspaceErrorInfo,
  type Workspace,
  type WorkspaceActionRequest,
  type WorkspaceActionResponse,
  type WorkspaceProgress,
  type WorkspaceProgressEntry,
  type WorkspaceRevision,
} from '../api/workspaces';
import {
  bumpPendingActionAttempt,
  cacheWorkspace,
  clearPendingProgress,
  listPendingActions,
  listPendingProgress,
  queuePendingAction,
  queuePendingProgress,
  readCachedWorkspace,
  removeCachedWorkspace,
  removePendingAction,
} from '../db/workspaceOfflineDb';
import { refreshAuthStatus, useAuthStatus } from './useAuthStatus';

const PINNED_STORAGE_KEY = 'inkprep.workspace.pinned.v1';

export async function resolveWorkspaceAccountId(): Promise<string> {
  const existing = useAuthStatus().status.value?.userId;
  if (typeof existing === 'string' && existing.trim()) return existing.trim();
  const fresh = await refreshAuthStatus().catch(() => null);
  const userId = fresh?.userId;
  return typeof userId === 'string' && userId.trim() ? userId.trim() : 'anonymous';
}

export function normalizeProgressEntry(raw: unknown): WorkspaceProgressEntry {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if ('value' in obj && typeof obj.updatedAtMs === 'number') {
      return { value: obj.value, updatedAtMs: obj.updatedAtMs };
    }
  }
  return { value: raw, updatedAtMs: 0 };
}

export function normalizeWorkspaceProgress(raw: unknown): WorkspaceProgress {
  const out: WorkspaceProgress = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key.startsWith('_')) continue;
    out[key] = normalizeProgressEntry(value);
  }
  return out;
}

export function mergeProgressPatch(
  current: WorkspaceProgress,
  patch: unknown,
  fallbackUpdatedAtMs = Date.now(),
): WorkspaceProgress {
  const next: WorkspaceProgress = { ...current };
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return next;
  for (const [nodeId, raw] of Object.entries(patch as Record<string, unknown>)) {
    if (nodeId.startsWith('_')) continue;
    const incoming = normalizeProgressEntry(raw);
    const entry: WorkspaceProgressEntry = {
      value: incoming.value,
      updatedAtMs: incoming.updatedAtMs > 0 ? incoming.updatedAtMs : fallbackUpdatedAtMs,
    };
    if (entry.updatedAtMs >= (next[nodeId]?.updatedAtMs ?? 0)) {
      next[nodeId] = entry;
    }
  }
  return next;
}

export interface WorkspaceActionResult {
  response: WorkspaceActionResponse | null;
  queued: boolean;
  error?: string;
}

function makeClientRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `ws-act-${crypto.randomUUID()}`;
  }
  return `ws-act-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function isNetworkFailure(error: unknown): boolean {
  const info = workspaceErrorInfo(error);
  return info.status === undefined;
}

function messageForError(error: unknown, fallback: string): string {
  const info = workspaceErrorInfo(error);
  if (info.status === 423 || info.code === 'EXAM_IN_PROGRESS_LOCKED') {
    return '模考进行中，学习工作区已锁定。';
  }
  if (info.status === 403) return '当前工作区不可访问或已撤回。';
  if (info.status === 404) return '工作区不存在或已删除。';
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function readLocalPinnedIds(): string[] {
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage.getItem(PINNED_STORAGE_KEY) : null;
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function writeLocalPinnedIds(ids: string[]): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(ids));
    }
  } catch {
    // best-effort local preference
  }
}

export function useWorkspace(workspaceId: string) {
  const workspace = ref<Workspace | null>(null);
  const progress = ref<WorkspaceProgress>({});
  const doc = computed<InkUiDocument | null>(() => workspace.value?.doc ?? null);
  const stateValues = computed<Record<string, unknown>>(() => {
    const out: Record<string, unknown> = {};
    for (const [nodeId, entry] of Object.entries(progress.value)) {
      out[nodeId] = entry.value;
    }
    return out;
  });
  const loading = ref(false);
  const error = ref('');
  const notice = ref('');
  const offline = ref(false);
  const offlineReady = ref(false);
  const pendingCount = ref(0);
  const revisions = ref<WorkspaceRevision[]>([]);
  const revisionsLoading = ref(false);
  const acting = ref(false);
  const unlockedNodeIds = ref<string[]>([]);
  const localPinnedIds = ref<string[]>(readLocalPinnedIds());

  let flushTimer: number | null = null;
  let flushing = false;
  let disposed = false;
  let accountId = '';

  async function getAccountId(): Promise<string> {
    if (accountId) return accountId;
    accountId = await resolveWorkspaceAccountId();
    return accountId;
  }

  function setWorkspace(next: Workspace): void {
    workspace.value = next;
    progress.value = normalizeWorkspaceProgress(next.progress);
  }

  async function refreshPendingCount(): Promise<void> {
    const scope = await getAccountId();
    const [p, a] = await Promise.all([
      listPendingProgress(scope, workspaceId),
      listPendingActions(scope, workspaceId),
    ]);
    pendingCount.value = p.length + a.length;
  }

  async function persistCache(): Promise<void> {
    const current = workspace.value;
    if (!current) return;
    const snapshot: Workspace = {
      ...current,
      progress: { ...progress.value },
    };
    workspace.value = snapshot;
    try {
      const scope = await getAccountId();
      await cacheWorkspace(scope, snapshot);
    } catch {
      // IndexedDB may be unavailable in private mode; server copy remains authoritative.
    }
  }

  /** Merge a server snapshot with newer local pending progress entries. */
  async function applyServerWorkspace(next: Workspace): Promise<void> {
    if (disposed) return;
    const scope = await getAccountId();
    const serverProgress = normalizeWorkspaceProgress(next.progress);
    const pending = await listPendingProgress(scope, workspaceId).catch(() => []);
    const merged: WorkspaceProgress = { ...serverProgress };
    for (const item of pending) {
      const localUpdated = item.updatedAtMs;
      const remoteUpdated = serverProgress[item.nodeId]?.updatedAtMs ?? 0;
      if (localUpdated > remoteUpdated) {
        merged[item.nodeId] = { value: item.value, updatedAtMs: localUpdated };
      } else {
        await clearPendingProgress(item.id, localUpdated).catch(() => undefined);
      }
    }
    workspace.value = { ...next, progress: merged };
    progress.value = merged;
    await persistCache();
    await refreshPendingCount();
  }

  async function applyFromCache(): Promise<boolean> {
    const scope = await getAccountId();
    const cached = await readCachedWorkspace(scope, workspaceId).catch(() => null);
    if (!cached) return false;
    offlineReady.value = true;
    await applyServerWorkspace(cached.workspace);
    return true;
  }

  function scheduleFlush(delay = 650): void {
    if (typeof window === 'undefined') return;
    if (flushTimer !== null) window.clearTimeout(flushTimer);
    flushTimer = window.setTimeout(() => {
      flushTimer = null;
      void flushPending();
    }, delay);
  }

  async function flushPending(): Promise<void> {
    if (flushing || disposed) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      offline.value = true;
      return;
    }
    if (!workspace.value) return;
    flushing = true;
    const scope = await getAccountId();
    try {
      // 1) Progress patches (per nodeId, newer wins).
      const pendingProgress = await listPendingProgress(scope, workspaceId).catch(() => []);
      for (const item of pendingProgress) {
        if (disposed) return;
        try {
          let response = await patchWorkspace(workspaceId, {
            progressPatch: {
              [item.nodeId]: { value: item.value, updatedAtMs: item.updatedAtMs },
            },
            baseProgressVersion: workspace.value?.progressVersion,
          }).catch(async (err) => {
            const info = workspaceErrorInfo(err);
            if (info.status === 409) {
              const previousVersion = workspace.value?.progressVersion;
              const latest = info.payload?.workspace as Workspace | undefined;
              if (latest) await applyServerWorkspace(latest);
              if (latest && previousVersion !== latest.progressVersion) {
                return patchWorkspace(workspaceId, {
                  progressPatch: {
                    [item.nodeId]: { value: item.value, updatedAtMs: item.updatedAtMs },
                  },
                  baseProgressVersion: workspace.value?.progressVersion,
                });
              }
            }
            throw err;
          });
          offline.value = false;
          await clearPendingProgress(item.id, item.updatedAtMs).catch(() => undefined);
          await applyServerWorkspace(response);
        } catch (err) {
          const info = workspaceErrorInfo(err);
          if (isNetworkFailure(err)) {
            offline.value = true;
            break;
          }
          if (info.status === 423) {
            error.value = messageForError(err, '模考进行中，学习工作区已锁定。');
            break;
          }
          // Stale/retracted workspace: try next entry only if it might succeed.
          if (info.status === 404 || info.status === 403) {
            error.value = messageForError(err, '工作区不可用。');
            break;
          }
        }
      }
      // 2) Queued deterministic actions (idempotent by clientRequestId).
      const pendingActions = await listPendingActions(scope, workspaceId).catch(() => []);
      for (const action of pendingActions) {
        if (disposed) return;
        try {
          const response = await postWorkspaceAction(workspaceId, {
            endpoint: action.endpoint,
            nodeId: action.nodeId,
            payload: action.payload,
            clientRequestId: action.clientRequestId,
          });
          await removePendingAction(action.id).catch(() => undefined);
          offline.value = false;
          await mergeActionResponse(response);
          notice.value = '离线期间的作答已同步判分。';
        } catch (err) {
          const info = workspaceErrorInfo(err);
          if (isNetworkFailure(err)) {
            offline.value = true;
            await bumpPendingActionAttempt(action.id).catch(() => undefined);
            break;
          }
          if (info.status === 423) {
            error.value = messageForError(err, '模考进行中，学习工作区已锁定。');
            break;
          }
          if (info.status === 400 || info.status === 404 || info.status === 403) {
            await removePendingAction(action.id).catch(() => undefined);
            notice.value = messageForError(err, '离线作答同步失败，已跳过。');
            continue;
          }
          await bumpPendingActionAttempt(action.id).catch(() => undefined);
        }
      }
      await refreshPendingCount();
    } finally {
      flushing = false;
    }
  }

  async function mergeActionResponse(response: WorkspaceActionResponse): Promise<void> {
    const ids = Array.isArray(response.unlockNodeIds) ? response.unlockNodeIds : [];
    if (ids.length) {
      const next = new Set([...unlockedNodeIds.value, ...ids]);
      unlockedNodeIds.value = [...next];
    }
    const patch = response.progressPatch;
    if (patch && typeof patch === 'object') {
      const scope = await getAccountId();
      progress.value = mergeProgressPatch(progress.value, patch, Date.now());
      const pending = await listPendingProgress(scope, workspaceId).catch(() => []);
      for (const nodeId of Object.keys(patch)) {
        const finalUpdatedAtMs = progress.value[nodeId]?.updatedAtMs ?? 0;
        const pendingItem = pending.find((item) => item.nodeId === nodeId);
        if (pendingItem && pendingItem.updatedAtMs <= finalUpdatedAtMs) {
          await clearPendingProgress(pendingItem.id, pendingItem.updatedAtMs).catch(() => undefined);
        }
      }
      if (workspace.value) {
        workspace.value = {
          ...workspace.value,
          progress: { ...progress.value },
          progressVersion: Number(response.progressVersion ?? workspace.value.progressVersion),
        };
        await persistCache();
      }
    } else if (workspace.value && typeof response.progressVersion === 'number') {
      workspace.value = { ...workspace.value, progressVersion: response.progressVersion };
      await persistCache();
    }
    await refreshPendingCount();
  }

  async function load(): Promise<void> {
    loading.value = true;
    error.value = '';
    const scope = await getAccountId();
    try {
      const fresh = await getWorkspace(workspaceId);
      offline.value = false;
      await applyServerWorkspace(fresh);
      await flushPending();
    } catch (err) {
      const info = workspaceErrorInfo(err);
      if (info.status === 423) {
        // Exam lock must never fall back to a cached unlocked document.
        workspace.value = null;
        progress.value = {};
        offlineReady.value = false;
        await removeCachedWorkspace(scope, workspaceId).catch(() => undefined);
        error.value = messageForError(err, '模考进行中，学习工作区已锁定。');
      } else if (!isNetworkFailure(err)) {
        // Revoked/deleted/unauthorized workspaces must not echo stale answers from cache.
        workspace.value = null;
        progress.value = {};
        offlineReady.value = false;
        if (info.status === 403 || info.status === 404) {
          await removeCachedWorkspace(scope, workspaceId).catch(() => undefined);
        }
        error.value = messageForError(err, '工作区加载失败');
      } else {
        const fromCache = await applyFromCache();
        if (fromCache) {
          offline.value = true;
          notice.value = '当前离线，已载入本地缓存；作答会先保存在本机并自动同步。';
        } else {
          offline.value = true;
          error.value = '当前离线，且本机尚未缓存该工作区。联网后再打开即可。';
        }
      }
    } finally {
      loading.value = false;
    }
  }

  async function recordLocalState(nodeId: string, value: unknown): Promise<void> {
    if (!workspace.value) return;
    const scope = await getAccountId();
    const updatedAtMs = Date.now();
    progress.value = {
      ...progress.value,
      [nodeId]: { value, updatedAtMs },
    };
    await persistCache();
    await queuePendingProgress(scope, workspaceId, nodeId, value, updatedAtMs).catch(() => undefined);
    await refreshPendingCount();
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      offline.value = true;
      return;
    }
    scheduleFlush(650);
  }

  async function performAction(
    nodeId: string,
    endpoint: WorkspaceActionRequest['endpoint'],
    payload: Record<string, unknown>,
  ): Promise<WorkspaceActionResult | null> {
    if (!workspace.value) return null;
    acting.value = true;
    error.value = '';
    const clientRequestId = makeClientRequestId();
    try {
      const response = await postWorkspaceAction(workspaceId, {
        endpoint,
        nodeId,
        payload,
        clientRequestId,
      });
      offline.value = false;
      await mergeActionResponse(response);
      return { response, queued: false };
    } catch (err) {
      const info = workspaceErrorInfo(err);
      if (isNetworkFailure(err)) {
        offline.value = true;
        const scope = await getAccountId();
        await queuePendingAction(scope, {
          clientRequestId,
          workspaceId,
          endpoint,
          nodeId,
          payload,
        }).catch(() => undefined);
        await refreshPendingCount();
        notice.value = '当前离线，作答已保存在本机，联网后自动判分并同步。';
        return { response: null, queued: true };
      }
      let message = '提交失败，请稍后重试。';
      if (info.status === 423) {
        error.value = messageForError(err, '模考进行中，学习工作区已锁定。');
        message = error.value;
      } else if (info.code === 'WORKSPACE_VERSION_CONFLICT' || info.code === 'DOC_VERSION_CONFLICT' || info.status === 409) {
        const latest = info.payload?.workspace as Workspace | undefined;
        if (latest) await applyServerWorkspace(latest);
        notice.value = '工作区已更新，请再试一次。';
        message = '工作区已更新，请再试一次。';
      } else {
        error.value = messageForError(err, '提交失败，请稍后重试。');
        message = error.value;
      }
      return { response: null, queued: false, error: message };
    } finally {
      acting.value = false;
    }
  }

  async function loadRevisions(): Promise<void> {
    revisionsLoading.value = true;
    try {
      revisions.value = await listWorkspaceRevisions(workspaceId);
    } catch (err) {
      notice.value = messageForError(err, '版本列表加载失败');
    } finally {
      revisionsLoading.value = false;
    }
  }

  async function restoreRevision(revisionId: string): Promise<boolean> {
    acting.value = true;
    error.value = '';
    try {
      const restored = await restoreWorkspaceRevision(workspaceId, revisionId);
      await applyServerWorkspace(restored);
      notice.value = '已恢复所选布局版本，你的作答与学习进度保持不变。';
      return true;
    } catch (err) {
      const info = workspaceErrorInfo(err);
      if (isNetworkFailure(err)) {
        notice.value = '当前离线，版本恢复需要联网后再试。';
      } else if (info.status === 423) {
        error.value = messageForError(err, '模考进行中，学习工作区已锁定。');
      } else {
        error.value = messageForError(err, '版本恢复失败');
      }
      return false;
    } finally {
      acting.value = false;
    }
  }

  async function updateMeta(input: { title?: string; status?: string }): Promise<boolean> {
    if (!workspace.value) return false;
    try {
      const updated = await patchWorkspace(workspaceId, input);
      await applyServerWorkspace(updated);
      return true;
    } catch (err) {
      notice.value = isNetworkFailure(err)
        ? '离线状态下暂不能修改工作区信息。'
        : messageForError(err, '保存失败');
      return false;
    }
  }

  async function deleteWorkspace(): Promise<boolean> {
    if (!workspace.value) return false;
    error.value = '';
    try {
      const deleted = await patchWorkspace(workspaceId, { status: 'deleted' });
      const scope = await getAccountId();
      await removeCachedWorkspace(scope, workspaceId).catch(() => undefined);
      workspace.value = { ...deleted, status: 'deleted' };
      return true;
    } catch (err) {
      const info = workspaceErrorInfo(err);
      if (isNetworkFailure(err)) {
        notice.value = '离线状态下暂不能删除工作区。';
      } else if (info.status === 423) {
        error.value = messageForError(err, '模考进行中，学习工作区已锁定。');
      } else {
        notice.value = messageForError(err, '删除工作区失败。');
      }
      return false;
    }
  }

  async function togglePinned(): Promise<void> {
    if (!workspace.value) return;
    const nextPinned = !isPinned(workspace.value);
    const ids = new Set(localPinnedIds.value);
    if (nextPinned) ids.add(workspaceId);
    else ids.delete(workspaceId);
    localPinnedIds.value = [...ids];
    writeLocalPinnedIds(localPinnedIds.value);
    try {
      const updated = await patchWorkspace(workspaceId, { pinned: nextPinned });
      await applyServerWorkspace({ ...updated, pinned: nextPinned });
    } catch (err) {
      const info = workspaceErrorInfo(err);
      if (info.status === 423) {
        error.value = messageForError(err, '模考进行中，学习工作区已锁定。');
        return;
      }
      if (info.status === 403 || info.status === 404) {
        notice.value = messageForError(err, '置顶操作失败。');
        return;
      }
      workspace.value = { ...workspace.value, pinned: nextPinned };
      await persistCache();
    }
  }

  function isPinned(item: Pick<Workspace, 'workspaceId' | 'pinned'>): boolean {
    if (item.pinned === true) return true;
    return localPinnedIds.value.includes(item.workspaceId);
  }

  function onOnline(): void {
    offline.value = false;
    void flushPending();
  }

  function onOffline(): void {
    offline.value = true;
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
  }

  onUnmounted(() => {
    disposed = true;
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      if (flushTimer !== null) {
        window.clearTimeout(flushTimer);
        flushTimer = null;
      }
    }
  });

  return {
    workspaceId,
    workspace,
    progress,
    doc,
    state: stateValues,
    unlockedNodeIds,
    loading,
    error,
    notice,
    offline,
    offlineReady,
    pendingCount,
    revisions,
    revisionsLoading,
    acting,
    load,
    flushPending,
    recordLocalState,
    performAction,
    loadRevisions,
    restoreRevision,
    updateMeta,
    deleteWorkspace,
    togglePinned,
    isPinned,
    refreshPendingCount,
    setNotice: (message: string) => {
      notice.value = message;
    },
    clearNotice: () => {
      notice.value = '';
    },
  };
}
