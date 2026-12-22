<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { RouterView, useRoute, useRouter } from 'vue-router';
import AppNavShell from './components/AppNavShell.vue';
import OutOfDeviceConsentDialog from './components/OutOfDeviceConsentDialog.vue';
import { useDeviceLayout } from './composables/useDeviceLayout';
import { refreshAuthStatus } from './composables/useAuthStatus';
import { runNavLeaveFlush, useNavMemoryStore } from './stores/navigation';
import { useAiStore } from './stores/ai';
import { initLearningTracker, flushLearningEvents } from './composables/useLearningTracker';
import { exitPracticeFocusMode, usePracticeFocusMode } from './composables/usePracticeFocusMode';
import './styles/mobile.css';

const route = useRoute();
const router = useRouter();
const navMemory = useNavMemoryStore();
const aiStore = useAiStore();
const { isFocused: practiceFocused } = usePracticeFocusMode();
const { isCompact, isTablet, isDesktop, isCompactLandscape, syncViewport } = useDeviceLayout();

// Phone bottom tabs: 今日 / 背词 / 错题 / AI, plus 精听 as a one-tap review sub-view
// (keep the tab bar visible there so 错题 -> 精听 stays one tap away).
const MOBILE_PRIMARY_PATHS = new Set(['/today', '/words', '/mistakes', '/intensive', '/ai']);
const KEEP_ALIVE_NAMES = [
  'TodayView',
  'WordsView',
  'MistakesView',
  'IntensiveView',
  'ReadingPracticeView',
  'ListeningPracticeView',
  'WritingPracticeView',
  'SlotPracticeView',
];
const SESSION_QUERY_KEYS = ['fixture', 'item', 'ms', 'demo', 'debug', 'reserved'];

const isMobilePrimary = computed(
  () => isCompact.value && MOBILE_PRIMARY_PATHS.has(route.path),
);
const hideNav = computed(() => route.meta.hideNav === true);
const hasTopbar = computed(() => !isMobilePrimary.value && !hideNav.value);
// Paper pages keep only the back affordance, never global navigation.
const embedNav = computed(
  () => route.meta.practiceRoute === true && route.meta.examRoute !== true,
);
const isAiRoute = computed(() => route.path === '/ai');
const isPaperViewport = computed(
  () => route.meta.practiceRoute === true && route.meta.examRoute !== true,
);

const rootClasses = computed(() => ({
  'is-compact': isCompact.value,
  'is-tablet': isTablet.value,
  'is-desktop': isDesktop.value,
  'is-compact-landscape': isCompactLandscape.value,
  'is-mobile-primary': isMobilePrimary.value,
  'has-topbar': hasTopbar.value,
  'has-mobile-tabbar': isMobilePrimary.value,
  'nav-embedded': embedNav.value,
  'is-ai-route': isAiRoute.value,
  'is-paper-viewport': isPaperViewport.value,
}));

function viewKey(target: typeof route): string {
  const hasSessionQuery = SESSION_QUERY_KEYS.some((key) => key in target.query);
  return hasSessionQuery ? target.fullPath : target.path;
}

let scrollRestoreToken = 0;

function restoreScroll(fullPath: string) {
  if (typeof window === 'undefined') return;
  const token = ++scrollRestoreToken;
  const saved = navMemory.read(fullPath).scrollY;
  const target = typeof saved === 'number' && Number.isFinite(saved) && saved > 0 ? saved : 0;
  const apply = (attempt: number) => {
    if (token !== scrollRestoreToken) return;
    window.scrollTo({ top: target, left: 0, behavior: 'auto' });
    if (attempt < 8 && target > 0 && Math.abs(window.scrollY - target) > 2) {
      window.setTimeout(() => apply(attempt + 1), 100);
    }
  };
  // A delayed reset to the top can undo the user's first scroll.
  if (target === 0 || typeof window.requestAnimationFrame !== 'function') {
    apply(0);
  } else {
    window.requestAnimationFrame(() => apply(0));
  }
}

const removeBeforeEach = router.beforeEach(async (to, from) => {
  if (to.fullPath !== from.fullPath) {
    exitPracticeFocusMode();
    navMemory.remember(from.fullPath, { scrollY: Math.round(window.scrollY) });
    if (from.path === '/listening') {
      window.dispatchEvent(new Event('inkprep:flush-listening-progress'));
    }
    void flushLearningEvents();
    await runNavLeaveFlush();
  }
  return true;
});

const removeAfterEach = router.afterEach((to, _from, failure) => {
  if (failure) return;
  aiStore.bumpRouteEpoch();
  syncViewport();
  void nextTick(() => restoreScroll(to.fullPath));
});

watch(
  [isCompact, () => route.path, () => route.query.full],
  () => {
    if (isCompact.value && route.path === '/' && !('full' in route.query)) {
      void router.replace('/today');
    }
  },
);

const AUTH_ROUTES = new Set(['/pair', '/login', '/register']);
const authGateReady = ref(false);
let capturedInitialTarget =
  typeof window !== 'undefined'
    ? `${window.location.pathname}${window.location.search}${window.location.hash}`
    : '';

function isOnAuthRoute(): boolean {
  const locPath = typeof window !== 'undefined' ? window.location.pathname : '';
  return AUTH_ROUTES.has(route.path) || AUTH_ROUTES.has(locPath);
}

function resolveCurrentTarget(explicitTarget?: string): string {
  const candidate =
    explicitTarget ||
    (typeof window !== 'undefined'
      ? `${window.location.pathname}${window.location.search}${window.location.hash}`
      : route.fullPath);
  if (!candidate || candidate === '/') return '';
  const pathOnly = candidate.split(/[?#]/)[0] ?? '';
  if (AUTH_ROUTES.has(pathOnly)) return '';
  return candidate;
}

function handleAuthRequired(event?: Event | string) {
  if (isOnAuthRoute()) return;
  const explicitTarget = typeof event === 'string' ? event : '';
  const redirectTarget = resolveCurrentTarget(explicitTarget);
  void router.replace({
    path: '/login',
    query: redirectTarget ? { redirect: redirectTarget } : {},
  });
}

async function checkPairingGate() {
  await router.isReady();
  const status = await refreshAuthStatus();
  if (status?.mode === 'unpaired' && !isOnAuthRoute()) {
    handleAuthRequired(capturedInitialTarget || route.fullPath);
  } else if (status?.mode !== 'unpaired') {
    void initLearningTracker();
  }
  capturedInitialTarget = '';
  authGateReady.value = true;
}

onMounted(() => {
  aiStore.bumpRouteEpoch();
  syncViewport();
  restoreScroll(route.fullPath);
  window.addEventListener('inkprep:auth-required', handleAuthRequired);
  void checkPairingGate();
});

onBeforeUnmount(() => {
  window.removeEventListener('inkprep:auth-required', handleAuthRequired);
  removeBeforeEach();
  removeAfterEach();
});
</script>

<template>
  <div class="app-frame" :class="rootClasses">
    <AppNavShell />
    <main class="app-main">
      <RouterView v-if="authGateReady || isOnAuthRoute()" v-slot="{ Component, route: currentRoute }">
        <KeepAlive :include="KEEP_ALIVE_NAMES" :max="6">
          <component :is="Component" :key="viewKey(currentRoute)" />
        </KeepAlive>
      </RouterView>
    </main>
    <button
      v-if="practiceFocused"
      type="button"
      class="practice-focus-exit"
      data-practice-focus-exit
      aria-label="退出专注模式"
      @click="exitPracticeFocusMode"
    >
      退出专注
    </button>
    <OutOfDeviceConsentDialog />
  </div>
</template>
