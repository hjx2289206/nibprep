import { z } from 'zod';
import { MediaAssetError } from './errors.js';

export const PrivacyConsentSchema = z
  .object({
    confirmed: z.literal(true),
    destination: z.enum(['local_server', 'external_cloud']),
    purpose: z.string().trim().min(1).max(200),
    contentScopes: z.array(z.string().trim().min(1).max(80)).min(1).max(10),
  })
  .strict();

export type PrivacyConsent = z.infer<typeof PrivacyConsentSchema>;
export type PrivacyDestination = PrivacyConsent['destination'];

export function parsePrivacyConsent(raw: unknown): PrivacyConsent {
  const parsed = PrivacyConsentSchema.safeParse(raw);
  if (!parsed.success) {
    throw new MediaAssetError(
      'PRIVACY_CONSENT_REQUIRED',
      403,
      'Explicit confirmation of content scope, purpose and destination is required before upload.',
    );
  }
  return {
    confirmed: true,
    destination: parsed.data.destination,
    purpose: parsed.data.purpose.trim(),
    contentScopes: [...new Set(parsed.data.contentScopes.map((value) => value.trim()))],
  };
}

function parseStoredConsentMetadata(metadata: unknown): PrivacyConsent | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const raw = (metadata as Record<string, unknown>).consent;
  const parsed = PrivacyConsentSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function readStoredConsent(metadata: unknown): PrivacyConsent | null {
  return parseStoredConsentMetadata(metadata);
}

export const VISION_BOUNDARY_VERSION = 'vision-boundary-v1' as const;

export interface VisionAssetBoundaryView {
  assetId: string;
  ownerUserId: string | null;
  scope: string;
  status: string;
  mimeType: string;
  metadata: Record<string, unknown>;
}

export interface VisionBoundaryRequest {
  asset: VisionAssetBoundaryView;
  userId: string;
  destination: PrivacyDestination;
  purpose: string;
  contentScopes?: string[];
  /**
   * Per-call explicit consent for this model invocation. When supplied it is
   * authoritative for destination/purpose/contentScopes (and must stay within
   * the scopes confirmed at upload). Legacy boundary checks may omit it.
   */
  consent?: unknown;
}

export interface VisionBoundaryDecision {
  allowed: true;
  version: typeof VISION_BOUNDARY_VERSION;
  assetId: string;
  ownerUserId: string;
  destination: PrivacyDestination;
  purpose: string;
  contentScopes: string[];
  note: 'LOCAL_BOUNDARY_CHECK_ONLY_NO_MODEL_CALL';
}

const PRIVATE_VISION_SCOPES: Record<string, true> = {
  private_upload: true,
  ink_snapshot: true,
  ai_attachment: true,
};
const VISION_MIME_ALLOWLIST: Record<string, true> = {
  'image/png': true,
  'image/jpeg': true,
  'image/webp': true,
  'application/pdf': true,
};

/**
 * M5 Vision boundary. This function performs no network or model call; it only
 * proves that a private asset belongs to the current user, is eligible for
 * image/PDF processing, and was explicitly confirmed for the requested
 * destination/purpose. Any transfer to a model/OCR worker must pass this gate
 * immediately before sending bytes off the current device.
 */
export function assertVisionProcessingAllowed(request: VisionBoundaryRequest): VisionBoundaryDecision {
  const { asset, userId, destination } = request;
  if (!userId || typeof userId !== 'string') {
    throw new MediaAssetError('AUTHENTICATION_REQUIRED', 401, 'Authentication is required.');
  }
  if (asset.status !== 'active') {
    throw new MediaAssetError('ASSET_NOT_FOUND', 404, 'Asset not found.');
  }
  if (!PRIVATE_VISION_SCOPES[asset.scope]) {
    throw new MediaAssetError('VISION_SCOPE_FORBIDDEN', 403, 'Only private user assets may enter Vision processing.');
  }
  if (asset.ownerUserId !== userId) {
    throw new MediaAssetError('ASSET_NOT_FOUND', 404, 'Asset not found.');
  }
  if (!VISION_MIME_ALLOWLIST[asset.mimeType.toLowerCase()]) {
    throw new MediaAssetError('UNSUPPORTED_MEDIA_TYPE', 415, 'Only image or PDF assets are eligible for Vision.');
  }
  const purpose = request.purpose?.trim();
  if (!purpose || purpose.length > 200) {
    throw new MediaAssetError('INVALID_PURPOSE', 400, 'A bounded purpose is required.');
  }
  const stored = parseStoredConsentMetadata(asset.metadata);
  if (!stored) {
    throw new MediaAssetError('PRIVACY_CONSENT_REQUIRED', 403, 'No explicit upload consent is recorded for this asset.');
  }

  let effective = stored;
  if (request.consent !== undefined) {
    effective = parsePrivacyConsent(request.consent);
    if (effective.destination !== destination) {
      throw new MediaAssetError(
        'PRIVACY_CONSENT_DESTINATION_MISMATCH',
        403,
        'Requested destination does not match this call\'s explicit consent.',
      );
    }
    if (effective.purpose !== purpose) {
      throw new MediaAssetError(
        'PRIVACY_CONSENT_REQUIRED',
        403,
        'Requested purpose does not match this call\'s explicit consent.',
      );
    }
    const beyondUpload = effective.contentScopes.filter((scope) => !stored.contentScopes.includes(scope));
    if (beyondUpload.length > 0) {
      throw new MediaAssetError(
        'CONSENT_SCOPE_MISMATCH',
        403,
        `Requested content scope exceeds upload consent: ${beyondUpload.join(', ')}`,
      );
    }
  } else if (stored.destination !== destination) {
    throw new MediaAssetError(
      'PRIVACY_CONSENT_DESTINATION_MISMATCH',
      403,
      'The requested destination is not covered by the explicit upload consent.',
    );
  }

  const requestedScopes = request.contentScopes && request.contentScopes.length > 0
    ? [...new Set(request.contentScopes.map((scope) => scope.trim()).filter(Boolean))]
    : [...effective.contentScopes];
  const missing = requestedScopes.filter((scope) => !effective.contentScopes.includes(scope));
  if (missing.length > 0) {
    throw new MediaAssetError(
      'CONSENT_SCOPE_MISMATCH',
      403,
      `Requested content scope is not covered by explicit consent: ${missing.join(', ')}`,
    );
  }
  return {
    allowed: true,
    version: VISION_BOUNDARY_VERSION,
    assetId: asset.assetId,
    ownerUserId: asset.ownerUserId,
    destination,
    purpose,
    contentScopes: requestedScopes,
    note: 'LOCAL_BOUNDARY_CHECK_ONLY_NO_MODEL_CALL',
  };
}
