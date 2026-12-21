import { ref } from 'vue';
import { apiRequest } from '../api/client';

export type AuthPlatform = 'tablet' | 'phone' | 'desktop' | 'unknown';

export interface AuthStatusResponse {
  mode: 'paired' | 'unpaired' | 'test_bypass';
  authenticated: boolean;
  pairingRequired: boolean;
  pairingConfigured: boolean;
  authType?: 'account' | 'pairing';
  userId?: string;
  isOwner?: boolean;
  username?: string | null;
  email?: string | null;
  displayName?: string | null;
  deviceId?: string | null;
  deviceLabel?: string | null;
  platform?: string | null;
  expiresAt?: string;
}

export interface UserDevice {
  deviceId: string;
  deviceLabel: string;
  platform: string;
  createdAt: string | null;
  lastActiveAt: string | null;
  revokedAt: string | null;
  current: boolean;
}

const status = ref<AuthStatusResponse | null>(null);
const loading = ref(false);
let inflight: Promise<AuthStatusResponse | null> | null = null;

export async function refreshAuthStatus(): Promise<AuthStatusResponse | null> {
  if (inflight) return inflight;
  loading.value = true;
  inflight = apiRequest<AuthStatusResponse>('/api/auth/status')
    .then((res) => {
      status.value = res;
      return res;
    })
    .catch(() => null)
    .finally(() => {
      loading.value = false;
      inflight = null;
    });
  return inflight;
}

export function useAuthStatus() {
  return {
    status,
    loading,
    refreshAuthStatus,
  };
}
