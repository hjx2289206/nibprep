import { apiRequest } from './client';

export type GuidanceSourceKind =
  | 'official_human_reviewed'
  | 'system_authored_unreviewed'
  | 'ai_candidate'
  | 'user_personal';

export interface GuidanceParaphrase {
  phrase: string;
  equivalent: string;
  note: string;
}

export interface GuidanceView {
  guidanceId: string;
  itemId: string;
  applicablePaperVersion: string;
  sourceKind: GuidanceSourceKind;
  reviewState: 'unreviewed' | 'reviewed' | 'rejected';
  parentGuidanceId: string | null;
  isActive: boolean;
  createdAt: string;
  explanation?: string;
  paraphrases?: GuidanceParaphrase[];
}

export interface ItemGuidanceResponse {
  itemId: string;
  attemptId: string;
  paperVersion: string;
  unlocked: boolean;
  active: GuidanceView | null;
  versions: GuidanceView[];
}

export interface GuidanceEffectResponse {
  status: 'insufficient_sample' | 'observed';
  guidanceId: string;
  skillId: string;
  pre: { independentCorrect: number; independentTotal: number };
  post: { independentCorrect: number; independentTotal: number };
  rateDelta: number | null;
  note: string;
}

function attemptQuery(attemptId: string): string {
  return `?attemptId=${encodeURIComponent(attemptId)}`;
}

export async function getItemGuidance(itemId: string, attemptId: string): Promise<ItemGuidanceResponse> {
  return apiRequest<ItemGuidanceResponse>(
    `/api/coaching/items/${encodeURIComponent(itemId)}/guidance${attemptQuery(attemptId)}`,
  );
}

export async function savePersonalGuidance(
  itemId: string,
  body: {
    attemptId: string;
    actionId: string;
    explanationMd: string;
    paraphrases?: GuidanceParaphrase[];
  },
): Promise<{ guidanceId: string; itemId: string; active: GuidanceView; idempotentReplay?: boolean }> {
  return apiRequest(`/api/coaching/items/${encodeURIComponent(itemId)}/guidance`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function rollbackItemGuidance(
  itemId: string,
  body: { attemptId: string; actionId: string; targetGuidanceId?: string },
): Promise<{ ok: boolean; active: GuidanceView; idempotentReplay?: boolean }> {
  return apiRequest(`/api/coaching/items/${encodeURIComponent(itemId)}/guidance/rollback`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function submitGuidanceFeedback(
  guidanceId: string,
  body: { attemptId: string; actionId: string; helpful: boolean; reason?: string },
): Promise<{ ok: boolean; feedbackId: string; guidanceId: string; helpful: boolean; idempotentReplay?: boolean }> {
  return apiRequest(`/api/coaching/guidance/${encodeURIComponent(guidanceId)}/feedback`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function getGuidanceEffect(itemId: string, attemptId: string): Promise<GuidanceEffectResponse> {
  return apiRequest<GuidanceEffectResponse>(
    `/api/coaching/items/${encodeURIComponent(itemId)}/guidance/effect${attemptQuery(attemptId)}`,
  );
}
