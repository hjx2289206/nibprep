import { apiRequest } from './client';

export interface MediaAsset {
  assetId: string;
  scope: 'private_upload' | 'ink_snapshot' | 'official_audio' | 'official_pdf';
  ownerUserId: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  filename: string;
  status: string;
  createdAt: string;
}

export const MEDIA_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

export async function fileToBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function uploadMediaAttachment(input: {
  filename: string;
  mimeType: string;
  dataBase64: string;
  scope?: 'private_upload' | 'ink_snapshot';
  paperId?: string;
  kind?: string;
  consent: {
    confirmed: true;
    destination: 'local_server' | 'external_cloud';
    purpose: string;
    contentScopes: string[];
  };
}): Promise<MediaAsset> {
  return apiRequest<MediaAsset>('/api/media/attachments', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function listMediaAttachments(scope?: string): Promise<MediaAsset[]> {
  const qs = scope ? `?scope=${encodeURIComponent(scope)}` : '';
  const res = await apiRequest<{ assets: MediaAsset[] }>(`/api/media/attachments${qs}`);
  return res.assets ?? [];
}

export function mediaAssetUrl(assetId: string): string {
  return `/api/media/assets/${encodeURIComponent(assetId)}`;
}

export type VisionDestination = 'local_server' | 'external_cloud';
export type VisionPurpose = 'essay_annotation' | 'handwriting_ocr' | 'translation_review';
export type VisionProcessStatus = 'model_ready' | 'manual_text_only' | 'degraded' | 'exam_locked';

export interface VisionAnnotation {
  id: string;
  label: string;
  severity?: string;
  text: string;
  anchor?: Record<string, unknown>;
}

export interface VisionProcessResult {
  status: VisionProcessStatus;
  modelCalled: boolean;
  text: string;
  annotations?: VisionAnnotation[];
  requiresUserReview: true;
  notices: string[];
  reason?: string;
  modelAttempted?: boolean;
  modelAlias?: string | null;
  requestId?: string;
}

export interface VisionProcessInput {
  assetId: string;
  destination: VisionDestination;
  purpose: VisionPurpose;
  contentScopes: string[];
  consent: {
    confirmed: true;
    destination: VisionDestination;
    purpose: VisionPurpose;
    contentScopes: string[];
  };
  paperId?: string;
  attemptId?: string;
}

export async function processPrivateVision(input: VisionProcessInput): Promise<VisionProcessResult> {
  return apiRequest<VisionProcessResult>('/api/media/vision/process', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function deleteMediaAsset(assetId: string): Promise<void> {
  await apiRequest(`/api/media/assets/${encodeURIComponent(assetId)}`, { method: 'DELETE' });
}
