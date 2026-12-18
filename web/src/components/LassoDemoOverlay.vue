<script setup lang="ts">
import { Sparkles } from 'lucide-vue-next';

withDefaults(defineProps<{ label?: string }>(), {
  label: '用笔圈选原文词句或选项，交给 AI 讲解',
});
</script>

<template>
  <div class="lasso-demo" data-lasso-onboarding role="status" aria-live="polite">
    <div class="lasso-demo__card">
      <svg class="lasso-demo__svg" viewBox="0 0 220 112" aria-hidden="true">
        <rect x="18" y="34" width="184" height="45" rx="10" fill="none" stroke="currentColor" stroke-width="1.4" opacity="0.22" />
        <path
          class="lasso-demo__line"
          d="M178 24 C62 4, 14 42, 48 78 C88 112, 190 92, 198 52 C202 30, 168 14, 108 16"
          fill="none"
          stroke="currentColor"
          stroke-width="3"
          stroke-linecap="round"
          pathLength="100"
        />
        <circle class="lasso-demo__dot" cx="108" cy="16" r="4.5" fill="currentColor" />
      </svg>
      <p class="lasso-demo__label">
        <Sparkles class="h-3.5 w-3.5" aria-hidden="true" />
        {{ label }}
      </p>
    </div>
  </div>
</template>

<style scoped>
.lasso-demo {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  pointer-events: none;
}

.lasso-demo__card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 12px 18px 10px;
  border: 1px solid var(--ai-bd, rgba(91, 83, 230, 0.35));
  border-radius: 16px;
  background: color-mix(in srgb, var(--paper-surface) 95%, transparent);
  box-shadow: 0 12px 34px -18px rgba(40, 36, 90, 0.45);
  color: var(--ai, #5b53e6);
  animation: lasso-demo-card 2500ms ease both;
}

.lasso-demo__svg {
  width: min(230px, 58vw);
  height: auto;
}

.lasso-demo__line {
  stroke-dasharray: 100;
  stroke-dashoffset: 100;
  animation: lasso-demo-draw 1650ms cubic-bezier(0.32, 0.72, 0.28, 1) 120ms forwards;
}

.lasso-demo__dot {
  opacity: 0;
  animation: lasso-demo-dot 350ms ease 1500ms forwards;
}

.lasso-demo__label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin: 0;
  color: var(--paper-ink-soft, #4b4740);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
  text-align: center;
}

@keyframes lasso-demo-draw {
  to {
    stroke-dashoffset: 0;
  }
}

@keyframes lasso-demo-dot {
  to {
    opacity: 1;
  }
}

@keyframes lasso-demo-card {
  0% {
    opacity: 0;
    transform: translateY(6px) scale(0.98);
  }
  12%,
  82% {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
  100% {
    opacity: 0;
    transform: translateY(-3px) scale(0.99);
  }
}

@media (prefers-reduced-motion: reduce) {
  .lasso-demo__line {
    stroke-dashoffset: 0;
    animation: none;
  }
  .lasso-demo__dot {
    opacity: 1;
    animation: none;
  }
  .lasso-demo__card {
    animation: lasso-demo-static 2500ms linear both;
  }
  @keyframes lasso-demo-static {
    0%,
    90% {
      opacity: 1;
    }
    100% {
      opacity: 0;
    }
  }
}
</style>
