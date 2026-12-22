<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import {
  ArrowLeft,
  CheckCircle2,
  KeyRound,
  Laptop,
  LoaderCircle,
  LogIn,
  ShieldAlert,
  Smartphone,
  Tablet,
  UserPlus,
} from 'lucide-vue-next';
import ThemeToggle from '../components/ThemeToggle.vue';
import { apiRequest } from '../api/client';
import { useAuthStatus, type AuthPlatform } from '../composables/useAuthStatus';
import { useDeviceLayout, type DetectedDevicePlatform } from '../composables/useDeviceLayout';

type AuthTab = 'login' | 'register' | 'pair';

const route = useRoute();
const router = useRouter();
const { status, loading, refreshAuthStatus } = useAuthStatus();
const { detectedPlatform, syncViewport } = useDeviceLayout();

function resolveInitialTab(): AuthTab {
  if (route.path === '/register' || route.query.tab === 'register') return 'register';
  if (route.path === '/pair' || route.query.tab === 'pair') return 'pair';
  return 'login';
}

const activeTab = ref<AuthTab>(resolveInitialTab());

watch(
  () => [route.path, route.query.tab],
  () => {
    activeTab.value = resolveInitialTab();
    error.value = '';
  },
);

// Login fields
const loginIdentifier = ref('');
const loginPassword = ref('');

// Register fields
const regUsername = ref('');
const regEmail = ref('');
const regDisplayName = ref('');
const regPassword = ref('');
const regPasswordConfirm = ref('');

// Pairing fields
const code = ref('');

// Shared device label (platform is ALWAYS determined automatically via CSS Media Queries)
const deviceLabel = ref('');
const deviceLabelTouched = ref(false);
const submitting = ref(false);
const error = ref('');
const checkedOnce = ref(false);

const platform = computed<AuthPlatform>(() => detectedPlatform.value);

function defaultLabel(value: DetectedDevicePlatform): string {
  if (value === 'tablet') return '我的平板';
  if (value === 'phone') return '我的手机';
  return '我的电脑';
}

function platformDisplayName(value: DetectedDevicePlatform): string {
  if (value === 'tablet') return '平板设备';
  if (value === 'phone') return '手机设备';
  return '桌面设备';
}

watch(
  detectedPlatform,
  (next) => {
    if (!deviceLabelTouched.value) {
      deviceLabel.value = defaultLabel(next);
    }
  },
  { immediate: true },
);

const isPaired = computed(
  () => status.value?.mode === 'paired' || status.value?.mode === 'test_bypass',
);
const pairingConfigured = computed(() => status.value?.pairingConfigured !== false);
const showPairingTab = computed(
  () => pairingConfigured.value || route.path === '/pair' || route.query.tab === 'pair',
);

watch(showPairingTab, (visible) => {
  if (!visible && activeTab.value === 'pair') {
    activeTab.value = 'login';
  }
});

const canSubmitLogin = computed(
  () => !submitting.value && loginIdentifier.value.trim().length > 0 && loginPassword.value.length > 0,
);
const canSubmitRegister = computed(
  () =>
    !submitting.value &&
    regUsername.value.trim().length >= 2 &&
    regPassword.value.length >= 6 &&
    regPassword.value === regPasswordConfirm.value,
);
const canSubmitPair = computed(
  () => !submitting.value && code.value.trim().length > 0 && pairingConfigured.value,
);

function authErrorMessage(err: unknown): string {
  const e = err as Error & { code?: string; status?: number };
  const codeValue = e?.code ?? '';
  if (codeValue === 'INVALID_CREDENTIALS') return '用户名/邮箱或密码不正确，请重试。';
  if (codeValue === 'USERNAME_TAKEN') return '该用户名已被注册，请换一个用户名或直接登录。';
  if (codeValue === 'EMAIL_TAKEN') return '该邮箱已被注册，请直接登录或更换邮箱。';
  if (codeValue === 'INVALID_PAIRING_CODE') return '配对码无效或已使用，请向管理员确认一次性配对码。';
  if (codeValue === 'PAIRING_CODE_EXPIRED') return '配对码已过期，请重新生成后再试。';
  if (codeValue === 'PAIRING_NOT_CONFIGURED') return '服务端尚未配置一次性配对码，可使用账号注册登录。';
  if (codeValue === 'TOO_MANY_PAIRING_ATTEMPTS' || codeValue === 'TOO_MANY_AUTH_ATTEMPTS' || e?.status === 429) {
    return '尝试过于频繁，请稍后再试。';
  }
  return e instanceof Error && e.message ? e.message : '认证失败，请稍后重试。';
}

function safeRedirect(): string {
  const raw = route.query.redirect;
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || !value.startsWith('/') || value.startsWith('//') || typeof window === 'undefined') {
    return '/';
  }
  try {
    const parsed = new URL(value, window.location.origin);
    if (parsed.origin !== window.location.origin) return '/';
    const p = parsed.pathname;
    if (!p.startsWith('/') || p === '/pair' || p === '/login' || p === '/register' || p.startsWith('/pair/') || p.startsWith('/login/') || p.startsWith('/register/')) {
      return '/';
    }
    const normalized = `${p}${parsed.search}${parsed.hash}`;
    const resolved = router.resolve(normalized);
    if (!resolved.matched.length) return '/';
    return normalized;
  } catch {
    return '/';
  }
}

function switchTab(next: AuthTab) {
  activeTab.value = next;
  error.value = '';
  const targetPath = next === 'login' ? '/login' : next === 'register' ? '/register' : '/pair';
  if (route.path !== targetPath) {
    void router.replace({ path: targetPath, query: route.query.redirect ? { redirect: route.query.redirect } : {} });
  }
}

async function submitLogin() {
  if (!canSubmitLogin.value) return;
  error.value = '';
  submitting.value = true;
  try {
    const label = deviceLabel.value.trim() || defaultLabel(detectedPlatform.value);
    await apiRequest<{ ok: true }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        identifier: loginIdentifier.value.trim(),
        password: loginPassword.value,
        deviceLabel: label,
        platform: platform.value,
      }),
    });
    window.location.assign(safeRedirect());
  } catch (err) {
    error.value = authErrorMessage(err);
  } finally {
    submitting.value = false;
  }
}

async function submitRegister() {
  if (regPassword.value !== regPasswordConfirm.value) {
    error.value = '两次输入的密码不一致。';
    return;
  }
  if (!canSubmitRegister.value) return;
  error.value = '';
  submitting.value = true;
  try {
    const label = deviceLabel.value.trim() || defaultLabel(detectedPlatform.value);
    await apiRequest<{ ok: true }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        username: regUsername.value.trim(),
        password: regPassword.value,
        ...(regEmail.value.trim() ? { email: regEmail.value.trim() } : {}),
        ...(regDisplayName.value.trim() ? { displayName: regDisplayName.value.trim() } : {}),
        deviceLabel: label,
        platform: platform.value,
      }),
    });
    window.location.assign(safeRedirect());
  } catch (err) {
    error.value = authErrorMessage(err);
  } finally {
    submitting.value = false;
  }
}

async function submitPair() {
  if (!canSubmitPair.value) return;
  error.value = '';
  submitting.value = true;
  try {
    const label = deviceLabel.value.trim() || defaultLabel(detectedPlatform.value);
    await apiRequest<{ ok: true; deviceId: string }>('/api/auth/pair', {
      method: 'POST',
      body: JSON.stringify({
        code: code.value.trim(),
        deviceLabel: label,
        platform: platform.value,
      }),
    });
    window.location.assign(safeRedirect());
  } catch (err) {
    error.value = authErrorMessage(err);
  } finally {
    submitting.value = false;
  }
}

onMounted(async () => {
  syncViewport();
  const res = await refreshAuthStatus();
  if (res?.deviceLabel && !deviceLabelTouched.value) {
    deviceLabel.value = res.deviceLabel;
  }
  checkedOnce.value = true;
});
</script>

<template>
  <div class="pair-page" data-page="device-pair">
    <header class="pair-topbar">
      <div class="pair-brand">
        <span class="pair-brand-mark">InkPrep</span>
      </div>
      <ThemeToggle compact />
    </header>

    <main class="pair-main">
      <section v-if="loading && !checkedOnce" class="pair-card" role="status">
        <LoaderCircle class="pair-spin" aria-hidden="true" />
        <p>正在检查账号与设备会话状态…</p>
      </section>

      <section v-else-if="isPaired && status" class="pair-card" data-pair-state="paired">
        <div class="pair-card-head">
          <CheckCircle2 class="pair-status-icon is-ok" aria-hidden="true" />
          <div>
            <h1>{{ status.displayName || status.username || '已登录 InkPrep' }}</h1>
            <p class="pair-subtitle">
              <template v-if="status.mode === 'test_bypass'">当前为测试环境身份绕过，无需登录或配对。</template>
              <template v-else>
                <span v-if="status.username">@{{ status.username }} · </span>
                {{ status.deviceLabel || '当前设备' }}（{{ platformDisplayName(detectedPlatform) }}）· 会话有效
              </template>
            </p>
          </div>
        </div>
        <div class="pair-actions">
          <RouterLink to="/" class="pair-btn pair-btn--solid">
            <ArrowLeft class="pair-btn-icon" aria-hidden="true" /> 进入 InkPrep
          </RouterLink>
          <RouterLink to="/settings?tab=devices" class="pair-btn">账号与设备管理</RouterLink>
        </div>
      </section>

      <section v-else class="pair-card" data-pair-state="unpaired">
        <div class="auth-tabs" role="tablist" aria-label="认证方式">
          <button
            type="button"
            role="tab"
            class="auth-tab"
            :class="{ 'is-active': activeTab === 'login' }"
            :aria-selected="activeTab === 'login'"
            data-auth-tab="login"
            @click="switchTab('login')"
          >
            <LogIn class="auth-tab-icon" aria-hidden="true" />
            账号登录
          </button>
          <button
            type="button"
            role="tab"
            class="auth-tab"
            :class="{ 'is-active': activeTab === 'register' }"
            :aria-selected="activeTab === 'register'"
            data-auth-tab="register"
            @click="switchTab('register')"
          >
            <UserPlus class="auth-tab-icon" aria-hidden="true" />
            注册账号
          </button>
          <button
            v-if="showPairingTab"
            type="button"
            role="tab"
            class="auth-tab"
            :class="{ 'is-active': activeTab === 'pair' }"
            :aria-selected="activeTab === 'pair'"
            data-auth-tab="pair"
            @click="switchTab('pair')"
          >
            <KeyRound class="auth-tab-icon" aria-hidden="true" />
            配对码
          </button>
        </div>

        <div class="detected-device-banner" data-detected-platform-banner :data-detected-platform="detectedPlatform">
          <Smartphone v-if="detectedPlatform === 'phone'" class="detected-device-icon" aria-hidden="true" />
          <Tablet v-else-if="detectedPlatform === 'tablet'" class="detected-device-icon" aria-hidden="true" />
          <Laptop v-else class="detected-device-icon" aria-hidden="true" />
          <div class="detected-device-body">
            <span class="detected-device-title">
              当前设备：<strong>{{ platformDisplayName(detectedPlatform) }}</strong>
            </span>
          </div>
        </div>

        <!-- Tab 1: Login -->
        <template v-if="activeTab === 'login'">
          <div class="pair-card-head">
            <LogIn class="pair-status-icon" aria-hidden="true" />
            <div>
              <h1>登录 InkPrep</h1>
            </div>
          </div>

          <form class="pair-form" @submit.prevent="submitLogin">
            <label class="pair-field">
              <span>用户名或邮箱</span>
              <input
                v-model="loginIdentifier"
                type="text"
                name="identifier"
                autocomplete="username"
                placeholder="输入用户名或邮箱"
                aria-label="用户名或邮箱"
                data-login-identifier
                :disabled="submitting"
              />
            </label>

            <label class="pair-field">
              <span>密码</span>
              <input
                v-model="loginPassword"
                type="password"
                name="password"
                autocomplete="current-password"
                placeholder="输入登录密码"
                aria-label="密码"
                data-login-password
                :disabled="submitting"
              />
            </label>

            <label class="pair-field">
              <span>本设备备注名（可选）</span>
              <input
                v-model="deviceLabel"
                type="text"
                name="deviceLabel"
                maxlength="80"
                :placeholder="defaultLabel(detectedPlatform)"
                aria-label="设备名称"
                data-pair-label
                :disabled="submitting"
                @input="deviceLabelTouched = true"
              />
            </label>

            <p v-if="error" class="pair-error" role="alert" data-pair-error>{{ error }}</p>

            <button
              type="submit"
              class="pair-btn pair-btn--solid pair-submit"
              data-login-submit
              :disabled="!canSubmitLogin"
            >
              <LoaderCircle v-if="submitting" class="pair-btn-icon pair-spin" aria-hidden="true" />
              <LogIn v-else class="pair-btn-icon" aria-hidden="true" />
              {{ submitting ? '正在登录…' : '立即登录' }}
            </button>
          </form>
        </template>

        <!-- Tab 2: Register -->
        <template v-else-if="activeTab === 'register'">
          <div class="pair-card-head">
            <UserPlus class="pair-status-icon" aria-hidden="true" />
            <div>
              <h1>创建新学习账号</h1>
            </div>
          </div>

          <form class="pair-form" @submit.prevent="submitRegister">
            <label class="pair-field">
              <span>用户名（2–32 位，支持中英文、数字与 _ . -）</span>
              <input
                v-model="regUsername"
                type="text"
                name="username"
                autocomplete="username"
                placeholder="例如：cet4_learner"
                aria-label="用户名"
                data-register-username
                :disabled="submitting"
              />
            </label>

            <div class="pair-field-grid">
              <label class="pair-field">
                <span>昵称（可选）</span>
                <input
                  v-model="regDisplayName"
                  type="text"
                  name="displayName"
                  maxlength="40"
                  placeholder="用于学习报告称呼"
                  aria-label="昵称"
                  data-register-display-name
                  :disabled="submitting"
                />
              </label>

              <label class="pair-field">
                <span>邮箱（可选，可用于登录）</span>
                <input
                  v-model="regEmail"
                  type="email"
                  name="email"
                  autocomplete="email"
                  placeholder="name@example.com"
                  aria-label="邮箱"
                  data-register-email
                  :disabled="submitting"
                />
              </label>
            </div>

            <div class="pair-field-grid">
              <label class="pair-field">
                <span>设置密码（至少 6 位）</span>
                <input
                  v-model="regPassword"
                  type="password"
                  name="newPassword"
                  autocomplete="new-password"
                  placeholder="输入 6 位以上密码"
                  aria-label="设置密码"
                  data-register-password
                  :disabled="submitting"
                />
              </label>

              <label class="pair-field">
                <span>确认密码</span>
                <input
                  v-model="regPasswordConfirm"
                  type="password"
                  name="confirmPassword"
                  autocomplete="new-password"
                  placeholder="再次输入密码"
                  aria-label="确认密码"
                  data-register-password-confirm
                  :disabled="submitting"
                />
              </label>
            </div>

            <p v-if="regPasswordConfirm && regPassword !== regPasswordConfirm" class="pair-warning" role="status">
              两次输入的密码尚不一致。
            </p>

            <p v-if="error" class="pair-error" role="alert" data-pair-error>{{ error }}</p>

            <button
              type="submit"
              class="pair-btn pair-btn--solid pair-submit"
              data-register-submit
              :disabled="!canSubmitRegister"
            >
              <LoaderCircle v-if="submitting" class="pair-btn-icon pair-spin" aria-hidden="true" />
              <UserPlus v-else class="pair-btn-icon" aria-hidden="true" />
              {{ submitting ? '正在创建账号…' : '注册并进入学习' }}
            </button>
          </form>
        </template>

        <!-- Tab 3: Pairing Code (Family / Local Quick Pair) -->
        <template v-else>
          <div class="pair-card-head">
            <KeyRound class="pair-status-icon" aria-hidden="true" />
            <div>
              <h1>一次性配对码登录</h1>
            </div>
          </div>

          <p v-if="!pairingConfigured" class="pair-warning" role="alert">
            <ShieldAlert class="pair-warning-icon" aria-hidden="true" />
            服务端尚未配置一次性配对码，请切换至“账号登录”或“注册账号”。
          </p>

          <form class="pair-form" @submit.prevent="submitPair">
            <label class="pair-field">
              <span>一次性配对码</span>
              <input
                v-model="code"
                type="text"
                name="pairingCode"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                placeholder="输入家庭管理员提供的一次性配对码"
                aria-label="一次性配对码"
                data-pair-code
                :disabled="submitting || !pairingConfigured"
              />
            </label>

            <label class="pair-field">
              <span>设备名称</span>
              <input
                v-model="deviceLabel"
                type="text"
                name="deviceLabel"
                maxlength="80"
                placeholder="例如：书房平板"
                aria-label="设备名称"
                data-pair-label
                :disabled="submitting || !pairingConfigured"
                @input="deviceLabelTouched = true"
              />
            </label>

            <p v-if="error" class="pair-error" role="alert" data-pair-error>{{ error }}</p>

            <button
              type="submit"
              class="pair-btn pair-btn--solid pair-submit"
              data-pair-submit
              :disabled="!canSubmitPair"
            >
              <LoaderCircle v-if="submitting" class="pair-btn-icon pair-spin" aria-hidden="true" />
              <KeyRound v-else class="pair-btn-icon" aria-hidden="true" />
              {{ submitting ? '正在配对…' : '完成配对' }}
            </button>
          </form>
        </template>
      </section>
    </main>
  </div>
</template>

<style scoped>
.pair-page {
  min-height: 100dvh;
  background: var(--ui-bg);
  color: var(--ui-ink);
}

.pair-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  max-width: 44rem;
  margin-inline: auto;
  padding: max(0.65rem, env(safe-area-inset-top)) 1rem 0;
}

.pair-brand {
  display: inline-flex;
  align-items: baseline;
  gap: 0.5rem;
}

.pair-brand-mark {
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 1rem;
  font-weight: 700;
}

.pair-brand-sub {
  color: var(--ui-muted);
  font-size: 0.74rem;
  letter-spacing: 0.04em;
}

.pair-main {
  max-width: 44rem;
  margin-inline: auto;
  padding: 1.25rem 1rem calc(2.5rem + env(safe-area-inset-bottom));
}

.pair-card {
  padding: clamp(1.1rem, 2.5vw, 1.8rem);
  border: 1px solid var(--ui-border);
  border-radius: 12px;
  background: var(--ui-surface);
  box-shadow: 0 18px 44px -34px rgba(0, 0, 0, 0.5);
}

.auth-tabs {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.25rem;
  padding: 0.2rem;
  margin-bottom: 0.9rem;
  border: 1px solid var(--ui-border);
  border-radius: 9px;
  background: var(--ui-subtle);
}

.auth-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  min-height: 38px;
  padding: 0 0.5rem;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--ui-muted);
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
}

.auth-tab.is-active {
  background: var(--ui-surface);
  color: var(--ui-ink);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}

.auth-tab-icon {
  width: 0.95rem;
  height: 0.95rem;
  flex: none;
}

.detected-device-banner {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  margin-bottom: 1rem;
  padding: 0.55rem 0.75rem;
  border: 1px solid var(--ui-ai-bd);
  border-radius: 8px;
  background: var(--ui-ai-soft);
}

.detected-device-icon {
  width: 1.15rem;
  height: 1.15rem;
  flex: none;
  color: var(--ui-ai);
}

.detected-device-body {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
  min-width: 0;
}

.detected-device-title {
  font-size: 0.78rem;
  color: var(--ui-ink);
}

.detected-device-meta {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.68rem;
  color: var(--ui-muted);
  overflow-wrap: anywhere;
}

.pair-card-head {
  display: flex;
  align-items: flex-start;
  gap: 0.75rem;
}

.pair-status-icon {
  width: 1.45rem;
  height: 1.45rem;
  margin-top: 0.15rem;
  flex: none;
  color: var(--ui-ai);
}

.pair-card h1 {
  margin: 0;
  font-family: Georgia, 'Iowan Old Style', 'Times New Roman', 'Songti SC', serif;
  font-size: 1.32rem;
  font-weight: 700;
  line-height: 1.3;
}

.pair-subtitle {
  margin: 0.3rem 0 0;
  color: var(--ui-muted);
  font-size: 0.83rem;
  line-height: 1.6;
}

.pair-note,
.pair-privacy-note {
  margin: 0.9rem 0 0;
  color: var(--ui-ink-soft);
  font-size: 0.8rem;
  line-height: 1.65;
}

.pair-privacy-note {
  padding-top: 0.75rem;
  border-top: 1px solid var(--ui-border-soft);
  color: var(--ui-muted);
}

.pair-form {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  margin-top: 0.95rem;
}

.pair-field-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.75rem;
}

@media (max-width: 639px) {
  .pair-field-grid {
    grid-template-columns: 1fr;
  }
}

.pair-field {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--ui-ink-soft);
}

.pair-field input {
  min-height: 44px;
  padding: 0.45rem 0.65rem;
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  background: var(--ui-bg);
  color: var(--ui-ink);
  font-size: 0.88rem;
  font-weight: 500;
}

.pair-field input:focus-visible {
  outline: 2px solid var(--ui-select-bd);
  outline-offset: 2px;
}

.pair-warning,
.pair-error {
  display: flex;
  align-items: flex-start;
  gap: 0.4rem;
  margin: 0.35rem 0 0;
  padding: 0.55rem 0.7rem;
  border: 1px solid var(--warn-bd);
  border-radius: 6px;
  background: var(--warn-bg);
  color: var(--warn);
  font-size: 0.8rem;
  line-height: 1.5;
}

.pair-error {
  border-color: var(--wrong-bd);
  background: var(--wrong-bg);
  color: var(--wrong);
}

.pair-warning-icon {
  width: 1rem;
  height: 1rem;
  margin-top: 0.1rem;
  flex: none;
}

.pair-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-top: 1rem;
}

.pair-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  min-height: 44px;
  padding: 0 0.95rem;
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  background: transparent;
  color: var(--ui-ink);
  font-size: 0.84rem;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
}

.pair-btn:hover {
  background: var(--ui-subtle);
}

.pair-btn--solid {
  border-color: var(--ui-brand);
  background: var(--ui-brand);
  color: var(--ui-brand-fg);
}

.pair-btn--solid:hover {
  background: var(--ui-brand-hover);
}

.pair-btn:disabled {
  opacity: 0.52;
  cursor: not-allowed;
}

.pair-submit {
  width: 100%;
  margin-top: 0.15rem;
}

.pair-btn-icon {
  width: 1rem;
  height: 1rem;
}

.pair-spin {
  animation: pair-spin 0.9s linear infinite;
}

@keyframes pair-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .pair-spin {
    animation: none;
  }
}
</style>
