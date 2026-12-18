<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  AlertTriangle,
  CheckCircle2,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  XCircle,
} from 'lucide-vue-next';
import { apiRequest } from '../api/client';
import ThemeToggle from '../components/ThemeToggle.vue';
import { useAuthStatus, type UserDevice } from '../composables/useAuthStatus';
import {
  examInkConsentRequest,
  practiceInkConsentRequest,
  useOutOfDeviceConsent,
  type OutOfDeviceConsentScope,
} from '../composables/useOutOfDeviceConsent';
import PrivateAttachmentManager from '../components/ai/PrivateAttachmentManager.vue';

const { status, refreshAuthStatus } = useAuthStatus();
const { consents, decisionFor, revokeConsent } = useOutOfDeviceConsent();

const devices = ref<UserDevice[]>([]);
const loading = ref(true);
const error = ref('');
const notice = ref('');
const busyDeviceId = ref('');
const confirmingId = ref('');
const loggingOut = ref(false);
const consentBusy = ref('');

const EXTRA_CONSENT_TITLES: Record<string, string> = {
  essay_photo: '作文/翻译手写照片将上传到家庭服务器',
  handwriting_crop: '手写笔迹图片将上传到家庭服务器',
  private_upload: '私有图片/文件将上传到家庭服务器',
  vision_transfer: '图像将发送给家庭 Vision 处理',
};

const consentRows = computed(() => {
  const base = [practiceInkConsentRequest(), examInkConsentRequest()].map((request) => {
    const decision = decisionFor(request.scope);
    return {
      scope: request.scope,
      title: request.title,
      purpose: request.purpose,
      destination: request.destination,
      modeNote: request.modeNote,
      decision,
      record: consents.value[request.scope] ?? null,
    };
  });
  const extra = Object.entries(consents.value)
    .filter(([scope]) => !['practice_ink', 'exam_ink'].includes(scope))
    .map(([scope, record]) => ({
      scope,
      title: EXTRA_CONSENT_TITLES[scope] ?? '私有附件出设备授权',
      purpose: record.purpose,
      destination: record.destination,
      modeNote: '不同意时不会上传，也不会自动重试；图片/文件仅作本人对照，不自动识别。',
      decision: decisionFor(scope as OutOfDeviceConsentScope),
      record,
    }));
  return [...base, ...extra];
});

function platformText(value: string): string {
  if (value === 'tablet') return '平板';
  if (value === 'phone') return '手机';
  if (value === 'desktop') return '电脑';
  return '其他设备';
}

function formatTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function deviceStatusText(device: UserDevice): string {
  return device.revokedAt ? `已撤销 · ${formatTime(device.revokedAt)}` : '会话有效';
}

async function loadDevices() {
  loading.value = true;
  error.value = '';
  try {
    const res = await apiRequest<{ devices: UserDevice[] }>('/api/auth/devices');
    devices.value = res.devices ?? [];
  } catch (err) {
    error.value = err instanceof Error && err.message ? err.message : '设备列表加载失败';
  } finally {
    loading.value = false;
  }
}

async function revokeDevice(device: UserDevice) {
  if (busyDeviceId.value) return;
  busyDeviceId.value = device.deviceId;
  error.value = '';
  notice.value = '';
  try {
    await apiRequest(`/api/auth/devices/${encodeURIComponent(device.deviceId)}/revoke`, {
      method: 'POST',
    });
    if (device.current) {
      window.location.assign('/pair');
      return;
    }
    devices.value = devices.value.map((item) =>
      item.deviceId === device.deviceId
        ? { ...item, revokedAt: new Date().toISOString() }
        : item,
    );
    notice.value = `已撤销设备“${device.deviceLabel}”的会话；该设备需重新配对后才能继续使用。`;
  } catch (err) {
    error.value = err instanceof Error && err.message ? err.message : '撤销设备失败，请稍后重试。';
  } finally {
    busyDeviceId.value = '';
    confirmingId.value = '';
  }
}

async function logoutCurrentDevice() {
  if (loggingOut.value) return;
  loggingOut.value = true;
  error.value = '';
  try {
    await apiRequest('/api/auth/logout', { method: 'POST' });
    window.location.assign('/pair');
  } catch (err) {
    error.value = err instanceof Error && err.message ? err.message : '退出当前会话失败，请稍后重试。';
    loggingOut.value = false;
  }
}

async function toggleConsentRevoke(scope: string) {
  if (consentBusy.value) return;
  consentBusy.value = scope;
  notice.value = '';
  try {
    revokeConsent(scope as OutOfDeviceConsentScope);
    notice.value = '已撤回该范围出设备授权；后续内容仅保存在当前设备本机，不会自动重试上传。';
  } finally {
    consentBusy.value = '';
  }
}

onMounted(async () => {
  await Promise.all([refreshAuthStatus(), loadDevices()]);
});
</script>

<template>
  <div class="page-shell devices-page" data-page="devices">
    <section class="panel">
      <div class="devices-head">
        <div>
          <h1 class="page-title">设备与隐私</h1>
          <p class="page-note">管理已配对设备、当前会话，以及私人内容离开当前设备的授权。</p>
        </div>
        <div class="devices-head-actions">
          <ThemeToggle surface="paper" />
          <button type="button" class="btn-muted" :disabled="loading" @click="loadDevices">
            <RefreshCw class="devices-icon" aria-hidden="true" /> 刷新设备
          </button>
          <button type="button" class="btn-muted" :disabled="loggingOut" @click="logoutCurrentDevice">
            <LogOut class="devices-icon" aria-hidden="true" />
            {{ loggingOut ? '正在退出…' : '退出当前设备' }}
          </button>
        </div>
      </div>

      <p v-if="status?.mode === 'test_bypass'" class="devices-banner devices-banner--neutral" role="status">
        当前为测试环境身份绕过，无需一次性配对码；设备会话功能在正式家庭模式下生效。
      </p>
      <p v-if="notice" class="devices-banner devices-banner--neutral" role="status">{{ notice }}</p>
      <p v-if="error" class="devices-banner devices-banner--error" role="alert">{{ error }}</p>
    </section>

    <section class="panel" aria-labelledby="devices-list-title">
      <h2 id="devices-list-title" class="devices-section-title">
        <Smartphone class="devices-section-icon" aria-hidden="true" /> 已配对设备
      </h2>
      <p class="page-note">
        每台设备使用一次性配对码完成首次配对，随后保持会话；撤销后该设备的会话立即失效，需重新配对。撤销不会删除已上传的学习数据。
      </p>

      <p v-if="loading" class="page-note mt-3" role="status">正在加载设备列表…</p>
      <p v-else-if="!devices.length" class="page-note mt-3">暂无已配对设备。</p>
      <ul v-else class="devices-list">
        <li
          v-for="device in devices"
          :key="device.deviceId"
          class="devices-row"
          :class="{ 'is-current': device.current, 'is-revoked': Boolean(device.revokedAt) }"
          :data-device-id="device.deviceId"
        >
          <div class="devices-row-main">
            <div class="devices-row-title">
              <strong>{{ device.deviceLabel || '未命名设备' }}</strong>
              <span v-if="device.current" class="devices-tag">当前设备</span>
              <span v-if="device.revokedAt" class="devices-tag devices-tag--revoked">已撤销</span>
            </div>
            <p class="devices-row-meta">
              {{ platformText(device.platform) }} · 配对于 {{ formatTime(device.createdAt) }} · 最近活动
              {{ formatTime(device.lastActiveAt) }}
            </p>
            <p class="devices-row-meta">{{ deviceStatusText(device) }}</p>
          </div>

          <div class="devices-row-actions">
            <template v-if="!device.revokedAt">
              <template v-if="confirmingId === device.deviceId">
                <span class="devices-confirm-text">确认撤销此设备？</span>
                <button
                  type="button"
                  class="btn-primary devices-danger-btn"
                  :disabled="busyDeviceId === device.deviceId"
                  data-device-confirm-revoke
                  @click="revokeDevice(device)"
                >
                  {{ busyDeviceId === device.deviceId ? '撤销中…' : '确认撤销' }}
                </button>
                <button type="button" class="btn-muted" @click="confirmingId = ''">取消</button>
              </template>
              <button
                v-else
                type="button"
                class="btn-muted"
                data-device-revoke
                @click="confirmingId = device.deviceId"
              >
                撤销设备
              </button>
            </template>
            <span v-else class="devices-row-revoked">
              <XCircle class="devices-icon" aria-hidden="true" /> 已失效
            </span>
          </div>
        </li>
      </ul>
    </section>

    <section class="panel" aria-labelledby="consents-title">
      <h2 id="consents-title" class="devices-section-title">
        <ShieldCheck class="devices-section-icon" aria-hidden="true" /> 私人内容出设备授权
      </h2>
      <p class="page-note">
        手写笔迹等私人内容离开当前设备前，会展示内容范围、用途和目的地并要求明确同意；未同意时仅保存在当前设备本机，不上传也不自动重试。
      </p>

      <ul class="consents-list">
        <li
          v-for="row in consentRows"
          :key="row.scope"
          class="consents-row"
          :data-consent-row="row.scope"
        >
          <div class="consents-row-main">
            <div class="consents-row-title">
              <strong>{{ row.title }}</strong>
              <span
                class="consents-status"
                :class="{
                  'is-granted': row.decision === 'granted',
                  'is-declined': row.decision === 'declined',
                }"
              >
                <CheckCircle2
                  v-if="row.decision === 'granted'"
                  class="devices-icon"
                  aria-hidden="true"
                />
                <AlertTriangle
                  v-else-if="row.decision === 'declined'"
                  class="devices-icon"
                  aria-hidden="true"
                />
                {{
                  row.decision === 'granted'
                    ? '已授权'
                    : row.decision === 'declined'
                      ? '已拒绝'
                      : '尚未决定'
                }}
              </span>
            </div>
            <p class="devices-row-meta">用途：{{ row.purpose }}</p>
            <p class="devices-row-meta">目的地：{{ row.destination }}</p>
            <p class="devices-row-meta">
              决定时间：{{ formatTime(row.record?.decidedAt) }} · {{ row.modeNote }}
            </p>
          </div>
          <div class="devices-row-actions">
            <button
              v-if="row.decision === 'granted'"
              type="button"
              class="btn-muted"
              :disabled="consentBusy === row.scope"
              :data-consent-revoke="row.scope"
              @click="toggleConsentRevoke(row.scope)"
            >
              撤回授权
            </button>
            <span v-else class="devices-row-meta">未授权时不会上传</span>
          </div>
        </li>
      </ul>
    </section>

    <section class="panel" aria-labelledby="private-assets-title">
      <h2 id="private-assets-title" class="devices-section-title">
        <ShieldCheck class="devices-section-icon" aria-hidden="true" /> 私有图片与附件
      </h2>
      <p class="page-note">
        作文手写照片、手写笔迹图片或个人文件会先展示内容范围、用途和目的地，得到你的明确同意后才上传到家庭服务器；仅本人可查看或删除，未同意时不会上传或重试。
      </p>
      <PrivateAttachmentManager title="私有图片与附件" kind="upload" show-list />
    </section>
  </div>
</template>

<style scoped>
.devices-page {
  display: flex;
  flex-direction: column;
  gap: 0;
}

.devices-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
}

.devices-head-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
}

.devices-icon {
  width: 0.95rem;
  height: 0.95rem;
  flex: none;
}

.devices-banner {
  margin: 0.7rem 0 0;
  padding: 0.55rem 0.75rem;
  border: 1px solid var(--paper-rule);
  border-radius: 6px;
  background: var(--paper-subtle);
  color: var(--paper-ink-soft);
  font-size: 0.8rem;
  line-height: 1.5;
}

.devices-banner--error {
  border-color: var(--wrong-bd);
  background: var(--wrong-bg);
  color: var(--wrong);
}

.devices-section-title {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin: 0 0 0.35rem;
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 1.02rem;
  font-weight: 700;
}

.devices-section-icon {
  width: 1.1rem;
  height: 1.1rem;
  color: var(--paper-muted);
}

.devices-list,
.consents-list {
  display: flex;
  flex-direction: column;
  gap: 0;
  margin: 0.75rem 0 0;
  padding: 0;
  list-style: none;
}

.devices-row,
.consents-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.6rem 1rem;
  padding: 0.75rem 0;
  border-top: 1px solid var(--paper-rule-soft);
}

.devices-row:first-child,
.consents-row:first-child {
  border-top: 0;
}

.devices-row.is-current {
  background: var(--paper-subtle);
  padding-inline: 0.55rem;
  margin-inline: -0.55rem;
  border-radius: 6px;
}

.devices-row.is-revoked {
  color: var(--paper-muted);
}

.devices-row-main,
.consents-row-main {
  min-width: 0;
  flex: 1 1 18rem;
}

.devices-row-title,
.consents-row-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
  font-size: 0.9rem;
}

.devices-tag {
  display: inline-flex;
  align-items: center;
  padding: 0.05rem 0.45rem;
  border: 1px solid var(--select-bd);
  border-radius: 999px;
  background: var(--select-bg);
  color: var(--select-fg);
  font-size: 0.68rem;
  font-weight: 600;
}

.devices-tag--revoked {
  border-color: var(--paper-rule);
  background: var(--paper-subtle);
  color: var(--paper-muted);
}

.devices-row-meta {
  margin: 0.25rem 0 0;
  color: var(--paper-muted);
  font-size: 0.76rem;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.devices-row-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
}

.devices-confirm-text {
  color: var(--warn);
  font-size: 0.78rem;
  font-weight: 600;
}

.devices-danger-btn {
  border-color: var(--wrong);
  background: var(--wrong);
  color: var(--wrong-fg);
}

.devices-danger-btn:hover:not(:disabled) {
  border-color: var(--wrong);
  background: var(--wrong);
  opacity: 0.9;
}

.devices-row-revoked {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  color: var(--paper-muted);
  font-size: 0.76rem;
}

.consents-status {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.05rem 0.45rem;
  border: 1px solid var(--paper-rule);
  border-radius: 999px;
  background: var(--paper-subtle);
  color: var(--paper-ink-soft);
  font-size: 0.68rem;
  font-weight: 600;
}

.consents-status.is-granted {
  border-color: var(--ai-bd);
  background: var(--ai-soft);
  color: var(--ai);
}

.consents-status.is-declined {
  border-color: var(--warn-bd);
  background: var(--warn-bg);
  color: var(--warn);
}
</style>
