<script setup lang="ts">
import { FileText, Moon, Sun } from 'lucide-vue-next';
import { useTheme } from '../composables/useTheme';

withDefaults(
  defineProps<{
    compact?: boolean;
    surface?: 'ui' | 'paper';
  }>(),
  { compact: false, surface: 'ui' },
);

const { uiDark, paperDark, toggleUiDark, togglePaperDark } = useTheme();
</script>

<template>
  <div
    class="theme-toggle"
    :class="{ 'is-compact': compact, 'is-paper': surface === 'paper' }"
    role="group"
    aria-label="深色模式"
  >
    <button
      type="button"
      class="theme-toggle-btn"
      :class="{ 'is-on': uiDark }"
      :aria-pressed="uiDark"
      :aria-label="`深色界面：${uiDark ? '开' : '关'}`"
      :title="uiDark ? '深色界面：开（点击关闭）' : '深色界面：关（点击打开）'"
      data-theme-toggle="ui"
      @click="toggleUiDark"
    >
      <Sun v-if="uiDark" class="theme-toggle-icon" aria-hidden="true" />
      <Moon v-else class="theme-toggle-icon" aria-hidden="true" />
      <span v-if="!compact" class="theme-toggle-label">深色界面</span>
    </button>
    <button
      type="button"
      class="theme-toggle-btn"
      :class="{ 'is-on': paperDark }"
      :aria-pressed="paperDark"
      :aria-label="`深色试卷：${paperDark ? '开' : '关'}`"
      :title="paperDark ? '深色试卷：开（点击关闭）' : '深色试卷：关（点击打开）'"
      data-theme-toggle="paper"
      @click="togglePaperDark"
    >
      <FileText class="theme-toggle-icon" aria-hidden="true" />
      <span v-if="!compact" class="theme-toggle-label">深色试卷</span>
    </button>
  </div>
</template>

<style scoped>
.theme-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}

.theme-toggle-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 36px;
  min-height: 36px;
  padding: 0 9px;
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  background: transparent;
  color: var(--ui-ink-soft);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  transition:
    background-color 0.14s ease,
    border-color 0.14s ease,
    color 0.14s ease;
}

.theme-toggle-btn:hover {
  background: var(--ui-subtle);
  color: var(--ui-ink);
}

.theme-toggle-btn.is-on {
  border-color: var(--ui-select-bd);
  background: var(--ui-select-bg);
  color: var(--ui-select-fg);
  font-weight: 600;
}

.theme-toggle.is-paper .theme-toggle-btn {
  border-color: var(--paper-rule);
  color: var(--paper-ink-soft);
}

.theme-toggle.is-paper .theme-toggle-btn:hover {
  background: var(--select-bg);
  color: var(--paper-ink);
}

.theme-toggle.is-paper .theme-toggle-btn.is-on {
  border-color: var(--select-bd);
  background: var(--select-bg);
  color: var(--select-fg);
}

.theme-toggle-icon {
  width: 15px;
  height: 15px;
  flex: none;
  stroke-width: 1.75;
}

.theme-toggle.is-compact {
  gap: 2px;
}

.theme-toggle.is-compact .theme-toggle-btn {
  min-width: 40px;
  min-height: 40px;
  padding: 0;
}

.theme-toggle-label {
  display: inline;
}
</style>
