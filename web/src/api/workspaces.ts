import type { InkUiDocument } from '@shared/ai/uiDocument';
import { apiRequest } from './client';

export interface WorkspaceProgressEntry {
  value: unknown;
  updatedAtMs: number;
}

export type WorkspaceProgress = Record<string, WorkspaceProgressEntry>;

export interface WorkspaceRedactedItem {
  itemId: string;
  reason: string;
}

export interface Workspace {
  workspaceId: string;
  title: string;
  kind: string;
  status: 'active' | 'archived' | 'deleted' | string;
  pinned?: boolean;
  doc: InkUiDocument;
  progress: WorkspaceProgress;
  docVersion: number;
  progressVersion: number;
  runRound?: number;
  redactedItems?: WorkspaceRedactedItem[];
  sanitized?: boolean;
  sourceSessionId?: string | null;
  sourceMessageId?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastOpenedAt?: string | null;
}

export interface WorkspaceSummary {
  workspaceId: string;
  title: string;
  kind: string;
  status: string;
  pinned?: boolean;
  docVersion?: number;
  progressVersion?: number;
  runRound?: number;
  itemCount?: number;
  answeredCount?: number;
  progressSummary?: { answered?: number; total?: number };
  progress?: WorkspaceProgress;
  doc?: InkUiDocument;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastOpenedAt?: string | null;
}

export interface WorkspaceRevision {
  revisionId: string;
  docVersion: number;
  actor: string;
  summary: string;
  createdAt: string | null;
}

export interface WorkspaceActionRequest {
  endpoint:
    | 'grade_drill'
    | 'rate_vocab'
    | 'save_vocab'
    | 'check_reorder'
    | 'check_dictation'
    | 'apply_plan'
    | 'accept_writing_edit'
    | 'record_event';
  nodeId: string;
  payload: Record<string, unknown>;
  clientRequestId?: string;
}

export interface GradedResult {
  correct?: boolean;
  answerKey?: string;
  explanationZh?: string;
  score?: number;
  results?: unknown[];
  [key: string]: unknown;
}

export interface WorkspaceActionResponse {
  progressPatch: Record<string, WorkspaceProgressEntry | unknown>;
  gradedResult?: GradedResult;
  unlockNodeIds: string[];
  progressVersion: number;
}

export interface WorkspacePatchRequest {
  title?: string;
  status?: string;
  pinned?: boolean;
  progressPatch?: Record<string, WorkspaceProgressEntry>;
  baseDocVersion?: number;
  baseProgressVersion?: number;
}

export interface WorkspaceCreateRequest {
  title?: string;
  kind: string;
  doc?: InkUiDocument;
  sourceSessionId?: string;
  sourceMessageId?: string;
  referencedItemIds?: string[];
}

export interface WorkspaceErrorInfo {
  status?: number;
  code?: string;
  payload?: Record<string, unknown>;
}

export function workspaceErrorInfo(error: unknown): WorkspaceErrorInfo {
  if (!error || typeof error !== 'object') return {};
  const err = error as { status?: number; code?: string; payload?: unknown };
  return {
    status: typeof err.status === 'number' ? err.status : undefined,
    code: typeof err.code === 'string' ? err.code : undefined,
    payload:
      err.payload && typeof err.payload === 'object' && !Array.isArray(err.payload)
        ? (err.payload as Record<string, unknown>)
        : undefined,
  };
}

export async function listWorkspaces(status?: 'active' | 'pinned' | 'archived'): Promise<WorkspaceSummary[]> {
  const query = status ? `?status=${encodeURIComponent(status)}` : '';
  const data = await apiRequest<{ workspaces?: WorkspaceSummary[] }>(`/api/ai/workspaces${query}`);
  return Array.isArray(data.workspaces) ? data.workspaces : [];
}

export async function createWorkspace(input: WorkspaceCreateRequest): Promise<Workspace> {
  const data = await apiRequest<{ workspace: Workspace }>('/api/ai/workspaces', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.workspace;
}

export async function getWorkspace(id: string): Promise<Workspace> {
  const data = await apiRequest<{ workspace: Workspace }>(`/api/ai/workspaces/${encodeURIComponent(id)}`);
  return data.workspace;
}

export async function patchWorkspace(id: string, input: WorkspacePatchRequest): Promise<Workspace> {
  const data = await apiRequest<{ workspace: Workspace }>(`/api/ai/workspaces/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
  return data.workspace;
}

export async function postWorkspaceAction(
  id: string,
  input: WorkspaceActionRequest,
): Promise<WorkspaceActionResponse> {
  return apiRequest<WorkspaceActionResponse>(
    `/api/ai/workspaces/${encodeURIComponent(id)}/actions`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
}

export async function listWorkspaceRevisions(id: string): Promise<WorkspaceRevision[]> {
  const data = await apiRequest<{ revisions?: WorkspaceRevision[] }>(
    `/api/ai/workspaces/${encodeURIComponent(id)}/revisions`,
  );
  return Array.isArray(data.revisions) ? data.revisions : [];
}

export async function restoreWorkspaceRevision(id: string, revisionId: string): Promise<Workspace> {
  const data = await apiRequest<{ workspace: Workspace }>(
    `/api/ai/workspaces/${encodeURIComponent(id)}/restore`,
    {
      method: 'POST',
      body: JSON.stringify({ revisionId }),
    },
  );
  return data.workspace;
}
