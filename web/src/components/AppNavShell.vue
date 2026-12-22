<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import {
  ArrowLeft,
  BookOpen,
  CalendarCheck,
  CircleUser,
  ClipboardList,
  Sparkles,
} from 'lucide-vue-next';
import { useDeviceLayout } from '../composables/useDeviceLayout';
import { useExamNavStore } from '../stores/navigation';
import ThemeToggle from './ThemeToggle.vue';

const route = useRoute();
const router = useRouter();
const examNav = useExamNavStore();
const { isCompact, isCompactLandscape } = useDeviceLayout();

// Tablet / desktop top bar: only the four learner entries plus one settings/profile icon.
const navItems = [
  { to: '/', label: '试卷' },
  { to: '/exam', label: '模考' },
  { to: '/review', label: '复习' },
  { to: '/ai', label: 'AI 老师' },
];

// Phone bottom tabs: 今日 / 背词 / 错题 / AI.
const mobileTabs = [
  { to: '/today', label: '今日', icon: CalendarCheck },
  { to: '/words', label: '背词', icon: BookOpen },
  { to: '/mistakes', label: '错题', icon: ClipboardList },
  { to: '/ai', label: 'AI', icon: Sparkles },
];

const MOBILE_PRIMARY_PATHS = new Set(['/today', '/words', '/mistakes', '/intensive', '/ai']);

const hideNav = computed(() => route.meta.hideNav === true);
const isMobilePrimary = computed(() => MOBILE_PRIMARY_PATHS.has(route.path));
const examLocked = computed(() => examNav.locked && route.meta.examRoute === true);
const isPaperChrome = computed(
  () => route.meta.practiceRoute === true && route.meta.examRoute !== true,
);
const embedNav = computed(() => isPaperChrome.value && !examLocked.value);
const showTopbar = computed(() => !hideNav.value && !(isCompact.value && isMobilePrimary.value));
const showMobileTabbar = computed(
  () => !hideNav.value && isCompact.value && MOBILE_PRIMARY_PATHS.has(route.path),
);
const routeTitle = computed(() => String(route.meta.navTitle ?? ''));
const isSettingsCurrent = computed(
  () => route.path === '/settings' || route.path === '/devices' || route.path === '/ai/profile',
);

function isCurrent(path: string) {
  if (path === '/review') {
    return ['/review', '/words', '/mistakes', '/intensive'].some(
      (item) => route.path === item || route.path.startsWith(item + '/'),
    );
  }
  if (path === '/ai') return route.path === '/ai' || route.path.startsWith('/ai/');
  if (path === '/exam') return route.path === '/exam' || route.path.startsWith('/exam/');
  return route.path === path || (path !== '/' && route.path.startsWith(path + '/'));
}

function isMobileTabCurrent(tab: string) {
  if (route.path === '/intensive') {
    if (route.query.from === '/today') return tab === '/today';
    return tab === '/mistakes';
  }
  return route.path === tab;
}

function goBack() {
  const historyState = window.history.state as { back?: string | null } | null;
  if (historyState?.back) {
    router.back();
    return;
  }
  void router.push(isCompact.value ? '/today' : '/');
}

function exitExam() {
  examNav.requestExit();
}
</script>

<template>
  <header
    v-if="showTopbar"
    class="app-nav-shell"
    :class="{
      'is-exam-gate': examLocked,
      'is-embedded': embedNav,
    }"
  >
    <div class="app-nav-inner">
      <template v-if="examLocked">
        <button type="button" class="app-nav-exit" aria-label="退出考场" @click="exitExam">
          退出考场
        </button>
      </template>

      <template v-else-if="isPaperChrome">
        <div class="app-nav-left">
          <button
            type="button"
            class="app-nav-action app-nav-back"
            aria-label="返回"
            title="返回"
            @click="goBack"
          >
            <ArrowLeft class="app-nav-icon" aria-hidden="true" />
            <span>返回</span>
          </button>
          <ThemeToggle compact />
        </div>
      </template>

      <template v-else-if="isCompact">
        <div class="app-nav-left">
          <button
            type="button"
            class="app-nav-action app-nav-back"
            aria-label="返回"
            title="返回"
            @click="goBack"
          >
            <ArrowLeft class="app-nav-icon" aria-hidden="true" />
            <span>返回</span>
          </button>
          <span v-if="routeTitle" class="app-nav-title">{{ routeTitle }}</span>
        </div>
        <div class="app-nav-right">
          <ThemeToggle compact />
          <RouterLink
            to="/settings"
            class="app-nav-action app-nav-settings"
            aria-label="我的与设置"
            title="我的与设置"
            :class="{ 'is-current': isSettingsCurrent }"
          >
            <CircleUser class="app-nav-icon" aria-hidden="true" />
          </RouterLink>
        </div>
      </template>

      <template v-else>
        <RouterLink to="/" class="site-brand" title="返回试卷书架">
          <span class="site-brand-mark">InkPrep</span>
          <span class="site-brand-year">2025 四级</span>
        </RouterLink>
        <nav class="site-nav app-nav-links" aria-label="主导航">
          <RouterLink
            v-for="item in navItems"
            :key="item.to"
            :to="item.to"
            class="site-nav-link"
            :class="{ 'is-current': isCurrent(item.to) }"
            :aria-current="isCurrent(item.to) ? 'page' : undefined"
          >
            {{ item.label }}
          </RouterLink>
        </nav>
        <div class="app-nav-right">
          <ThemeToggle compact />
          <RouterLink
            to="/settings"
            class="app-nav-action app-nav-settings"
            aria-label="我的与设置"
            title="我的与设置"
            :class="{ 'is-current': isSettingsCurrent }"
          >
            <CircleUser class="app-nav-icon" aria-hidden="true" />
          </RouterLink>
        </div>
      </template>
    </div>
  </header>

  <nav
    v-if="showMobileTabbar"
    class="mobile-tabbar"
    :class="{ 'is-rail': isCompactLandscape }"
    aria-label="手机主导航"
  >
    <RouterLink
      v-for="tab in mobileTabs"
      :key="tab.to"
      :to="tab.to"
      class="mobile-tab-link"
      :class="{ 'is-current': isMobileTabCurrent(tab.to) }"
      :aria-current="isMobileTabCurrent(tab.to) ? 'page' : undefined"
      :aria-label="tab.label"
      :title="tab.label"
    >
      <component :is="tab.icon" class="mobile-tab-icon" aria-hidden="true" />
      <span class="mobile-tab-label">{{ tab.label }}</span>
    </RouterLink>
  </nav>
</template>
