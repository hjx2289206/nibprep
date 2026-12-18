import Dexie, { type Table } from 'dexie';
import type { Workspace, WorkspaceActionRequest } from '../api/workspaces';

export interface CachedWorkspace {
  workspaceId: string;
  accountId: string;
  workspace: Workspace;
  cachedAt: number;
  updatedAt: number;
}

export interface PendingWorkspaceProgress {
  /** `${accountId}:${workspaceId}:${nodeId}` — one pending patch per node keeps latest state only. */
  id: string;
  accountId: string;
  workspaceId: string;
  nodeId: string;
  value: unknown;
  updatedAtMs: number;
}

export interface PendingWorkspaceAction {
  /** `${accountId}:${clientRequestId}`; clientRequestId is reused on retry for idempotency. */
  id: string;
  accountId: string;
  clientRequestId: string;
  workspaceId: string;
  endpoint: WorkspaceActionRequest['endpoint'];
  nodeId: string;
  payload: Record<string, unknown>;
  createdAt: number;
  attempts: number;
}

class InkPrepWorkspaceDb extends Dexie {
  cachedWorkspaces!: Table<CachedWorkspace, string>;
  pendingProgress!: Table<PendingWorkspaceProgress, string>;
  pendingActions!: Table<PendingWorkspaceAction, string>;

  constructor() {
    super('inkprep_workspace_v1');
    this.version(1).stores({
      cachedWorkspaces: 'workspaceId, updatedAt',
      pendingProgress: 'id, workspaceId, updatedAtMs',
      pendingActions: 'id, workspaceId, createdAt',
    });
    this.version(2).stores({
      cachedWorkspaces: 'workspaceId, accountId, updatedAt',
      pendingProgress: 'id, accountId, workspaceId, updatedAtMs',
      pendingActions: 'id, accountId, workspaceId, createdAt',
    });
  }
}

export const workspaceOfflineDb = new InkPrepWorkspaceDb();

/** Strip Vue reactive proxies before IndexedDB structured cloning. */
function toPlain<T>(value: T): T {
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

export async function cacheWorkspace(accountId: string, workspace: Workspace): Promise<void> {
  const now = Date.now();
  await workspaceOfflineDb.cachedWorkspaces.put({
    workspaceId: workspace.workspaceId,
    accountId,
    workspace: toPlain(workspace),
    cachedAt: now,
    updatedAt: now,
  });
}

export async function readCachedWorkspace(
  accountId: string,
  workspaceId: string,
): Promise<CachedWorkspace | null> {
  const record = await workspaceOfflineDb.cachedWorkspaces.get(workspaceId);
  if (!record || record.accountId !== accountId) return null;
  return record;
}

export async function listCachedWorkspaces(accountId: string): Promise<CachedWorkspace[]> {
  const records = await workspaceOfflineDb.cachedWorkspaces
    .where('accountId')
    .equals(accountId)
    .toArray();
  return records.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function removeCachedWorkspace(accountId: string, workspaceId: string): Promise<void> {
  const existing = await workspaceOfflineDb.cachedWorkspaces.get(workspaceId);
  if (existing && existing.accountId === accountId) {
    await workspaceOfflineDb.cachedWorkspaces.delete(workspaceId);
  }
  const pendingProgress = await workspaceOfflineDb.pendingProgress
    .where('accountId')
    .equals(accountId)
    .and((item) => item.workspaceId === workspaceId)
    .toArray();
  await workspaceOfflineDb.pendingProgress.bulkDelete(pendingProgress.map((item) => item.id));
  const pendingActions = await workspaceOfflineDb.pendingActions
    .where('accountId')
    .equals(accountId)
    .and((item) => item.workspaceId === workspaceId)
    .toArray();
  await workspaceOfflineDb.pendingActions.bulkDelete(pendingActions.map((item) => item.id));
}

export async function queuePendingProgress(
  accountId: string,
  workspaceId: string,
  nodeId: string,
  value: unknown,
  updatedAtMs: number,
): Promise<void> {
  const id = `${accountId}:${workspaceId}:${nodeId}`;
  const existing = await workspaceOfflineDb.pendingProgress.get(id);
  if (existing && existing.accountId === accountId && existing.updatedAtMs > updatedAtMs) return;
  await workspaceOfflineDb.pendingProgress.put({
    id,
    accountId,
    workspaceId,
    nodeId,
    value: toPlain(value),
    updatedAtMs,
  });
}

export async function listPendingProgress(
  accountId: string,
  workspaceId: string,
): Promise<PendingWorkspaceProgress[]> {
  return workspaceOfflineDb.pendingProgress
    .where('accountId')
    .equals(accountId)
    .and((item) => item.workspaceId === workspaceId)
    .toArray();
}

export async function clearPendingProgress(id: string, expectedUpdatedAtMs?: number): Promise<void> {
  const existing = await workspaceOfflineDb.pendingProgress.get(id);
  if (!existing) return;
  if (expectedUpdatedAtMs !== undefined && existing.updatedAtMs > expectedUpdatedAtMs) return;
  await workspaceOfflineDb.pendingProgress.delete(id);
}

export async function queuePendingAction(
  accountId: string,
  action: {
    clientRequestId: string;
    workspaceId: string;
    endpoint: WorkspaceActionRequest['endpoint'];
    nodeId: string;
    payload: Record<string, unknown>;
  },
): Promise<void> {
  const id = `${accountId}:${action.clientRequestId}`;
  const existing = await workspaceOfflineDb.pendingActions.get(id);
  if (existing) return;
  await workspaceOfflineDb.pendingActions.put({
    ...action,
    payload: toPlain(action.payload),
    id,
    accountId,
    createdAt: Date.now(),
    attempts: 0,
  });
}

export async function listPendingActions(
  accountId: string,
  workspaceId: string,
): Promise<PendingWorkspaceAction[]> {
  const rows = await workspaceOfflineDb.pendingActions
    .where('accountId')
    .equals(accountId)
    .and((item) => item.workspaceId === workspaceId)
    .toArray();
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}

export async function bumpPendingActionAttempt(id: string): Promise<void> {
  const existing = await workspaceOfflineDb.pendingActions.get(id);
  if (!existing) return;
  await workspaceOfflineDb.pendingActions.put({ ...existing, attempts: existing.attempts + 1 });
}

export async function removePendingAction(id: string): Promise<void> {
  await workspaceOfflineDb.pendingActions.delete(id);
}

export async function clearAccountWorkspaceCache(accountId: string): Promise<void> {
  await workspaceOfflineDb.cachedWorkspaces.where('accountId').equals(accountId).delete();
  await workspaceOfflineDb.pendingProgress.where('accountId').equals(accountId).delete();
  await workspaceOfflineDb.pendingActions.where('accountId').equals(accountId).delete();
}
