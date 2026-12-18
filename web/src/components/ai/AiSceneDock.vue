<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { ChevronLeft, ChevronRight, ExternalLink, HelpCircle, Pause, Play, RotateCcw, Sparkles, X } from 'lucide-vue-next';
import type { AiTeachingScene } from '../../api/ai';
import InkUiRenderer from './InkUiRenderer.vue';
import { formatPaperItemLabel } from './harness';
import { legacyCardDocument } from './legacyCard';

export interface SceneRealOption {
  key: string;
  text: string;
}

export interface SceneRealItem {
  itemId: string;
  printedNo: number | null;
  stem: string;
  options: SceneRealOption[];
  correctAnswer?: string | null;
}

const props = withDefaults(
  defineProps<{
    scene: AiTeachingScene;
    stepNo: number;
  resolveItem?: (itemId: string) => SceneRealItem | null;
  chatQuery?: Record<string, string>;
  statusHint?: string;
  playing?: boolean;
  waitForUser?: { kind: 'click_next' | 'select_option' | 'check_dictation'; promptLabel: string } | null;
  dockedNotes?: string[];
}>(),
  {
    resolveItem: undefined,
    chatQuery: () => ({}),
    statusHint: '',
    playing: false,
    waitForUser: null,
    dockedNotes: () => [],
  },
);

const emit = defineEmits<{
  'update:stepNo': [value: number];
  exit: [];
  'toggle-play': [];
  replay: [];
  'confirm-wait': [];
}>();

const orderedSteps = computed(() => [...props.scene.steps].sort((a, b) => a.stepNo - b.stepNo));
const currentIndex = computed(() =>
  Math.max(
    0,
    orderedSteps.value.findIndex((step) => step.stepNo === props.stepNo),
  ),
);
const currentStep = computed(() => orderedSteps.value[currentIndex.value] ?? orderedSteps.value[0] ?? null);

const fallback = computed(() => currentStep.value?.crossPageFallback ?? null);
const cardDoc = computed(() =>
  currentStep.value?.card
    ? legacyCardDocument(currentStep.value.card, {
        id: `dock_${props.scene.sceneId}_step_${currentStep.value.stepNo}`,
      })
    : null,
);
const cardReadonly = computed(() => currentStep.value?.card?.type !== 'mini_drill');
const pinnedItem = computed<SceneRealItem | null>(() => {
  const fb = fallback.value;
  if (!fb || !props.resolveItem) return null;
  return props.resolveItem(fb.pinItemId);
});

const pinnedOptions = computed(() => {
  const item = pinnedItem.value;
  if (!item) return [];
  const key = fallback.value?.highlightOptionKey;
  if (!key) return item.options;
  const selected = item.options.filter((opt) => opt.key === key);
  const others = item.options.filter((opt) => opt.key !== key).slice(0, 3);
  return [...selected, ...others];
});

const chatLink = computed(() => ({ path: '/ai', query: { ...props.chatQuery } }));
const askStepLink = computed(() => {
  const stepObj = currentStep.value;
  const prompt = stepObj
    ? `刚才讲到第 ${stepObj.stepNo} 步「${stepObj.title}」我没完全听懂，请换一种更直白的例子帮我把这一步讲透。`
    : '刚才这一步讲解我没完全听懂，请再细讲一下。';
  return {
    path: '/ai',
    query: {
      ...props.chatQuery,
      prompt,
      autoSend: '1',
    },
  };
});

function step(delta: number) {
  const next = currentIndex.value + delta;
  if (next < 0 || next >= orderedSteps.value.length) return;
  emit('update:stepNo', orderedSteps.value[next].stepNo);
}

function optionIsCorrect(key: string): boolean {
  return Boolean(pinnedItem.value?.correctAnswer && pinnedItem.value.correctAnswer === key);
}
</script>

<template>
  <aside class="ai-scene-dock" data-ai-scene-dock :data-ai-scene-id="scene.sceneId">
    <header class="ai-dock-head">
      <div class="ai-dock-title-wrap">
        <span class="ai-dock-title">
          <Sparkles class="ai-dock-icon" aria-hidden="true" />
          AI 正卷面讲解 · 第 {{ currentIndex + 1 }}/{{ orderedSteps.length }} 步
        </span>
        <span v-if="statusHint" class="ai-dock-status">{{ statusHint }}</span>
      </div>
      <div class="ai-dock-actions">
        <button
          type="button"
          class="ai-dock-icon-btn"
          data-ai-scene-toggle-play
          :aria-label="playing ? '暂停讲解' : '继续讲解'"
          @click="emit('toggle-play')"
        >
          <Pause v-if="playing" class="ai-dock-btn-icon" aria-hidden="true" />
          <Play v-else class="ai-dock-btn-icon" aria-hidden="true" />
        </button>
        <button
          type="button"
          class="ai-dock-icon-btn"
          data-ai-scene-replay
          aria-label="重播本步讲解"
          @click="emit('replay')"
        >
          <RotateCcw class="ai-dock-btn-icon" aria-hidden="true" />
        </button>
        <button
          type="button"
          class="ai-dock-icon-btn"
          aria-label="上一步讲解"
          :disabled="currentIndex === 0"
          @click="step(-1)"
        >
          <ChevronLeft class="ai-dock-btn-icon" aria-hidden="true" />
        </button>
        <button
          type="button"
          class="ai-dock-icon-btn"
          aria-label="下一步讲解"
          :disabled="currentIndex >= orderedSteps.length - 1"
          @click="step(1)"
        >
          <ChevronRight class="ai-dock-btn-icon" aria-hidden="true" />
        </button>
        <button type="button" class="btn-muted ai-dock-exit" data-ai-exit-scene @click="emit('exit')">
          <X class="ai-dock-btn-icon" aria-hidden="true" />
          退出讲解并恢复原卷
        </button>
      </div>
    </header>

    <template v-if="currentStep">
      <div class="ai-dock-body">
        <div class="ai-dock-narration-wrap">
          <div class="ai-dock-step-title">
            <span class="ai-dock-step-no">第 {{ currentStep.stepNo }} 步</span>
            {{ currentStep.title }}
          </div>
          <p class="ai-dock-narration">{{ currentStep.narration }}</p>
          <div class="ai-dock-provenance">以上讲解文案为 AI 生成，不代表官方解析；真实原文与选项以真卷为准。</div>
        </div>

        <div v-if="waitForUser" class="ai-wait-bar" data-ai-wait-for-user :data-wait-kind="waitForUser.kind">
          <span class="ai-wait-label">{{ waitForUser.promptLabel }}</span>
          <button type="button" class="btn-ai-outline" data-ai-wait-confirm @click="emit('confirm-wait')">
            我已完成，继续讲解
          </button>
        </div>

        <div v-if="dockedNotes.length" class="ai-docked-notes" data-ai-docked-notes>
          <div class="ai-docked-title">以下标注因墨迹或页边距避让，已收至此处：</div>
          <ul class="ai-docked-list">
            <li v-for="(note, idx) in dockedNotes" :key="idx">{{ note }}</li>
          </ul>
        </div>

        <div v-if="fallback" class="ai-pinned-bar" data-ai-pinned-option-bar>
          <div class="ai-pinned-head">
            <span class="ai-pinned-title">
              临时固定真实选项对照 · {{ formatPaperItemLabel(fallback.pinItemId) }}
            </span>
            <span v-if="fallback.badge" class="ai-pinned-badge">{{ fallback.badge }}</span>
          </div>
          <p v-if="fallback.relationHint" class="ai-pinned-hint">{{ fallback.relationHint }}</p>
          <template v-if="pinnedItem">
            <p class="ai-pinned-stem">{{ pinnedItem.stem }}</p>
            <ul class="ai-pinned-options">
              <li
                v-for="opt in pinnedOptions"
                :key="opt.key"
                class="ai-pinned-option"
                :class="{
                  'is-highlighted': fallback.highlightOptionKey === opt.key,
                  'is-correct': optionIsCorrect(opt.key),
                }"
                :data-ai-pinned-option="opt.key"
              >
                <span class="ai-pinned-key">{{ opt.key }}</span>
                <span class="ai-pinned-text">{{ opt.text }}</span>
                <span v-if="fallback.highlightOptionKey === opt.key && fallback.badge" class="ai-pinned-tag">
                  {{ fallback.badge }}
                </span>
                <span v-if="optionIsCorrect(opt.key)" class="ai-pinned-correct">正确项</span>
              </li>
            </ul>
            <p v-if="fallback.circleQuote" class="ai-pinned-quote">
              AI 圈画原词：{{ fallback.circleQuote }}（原文摘自真实选项）
            </p>
          </template>
          <p v-else class="ai-pinned-missing">
            跨页真实选项暂未载入当前页面；已保留文字对照，请回到真卷查看第 {{ fallback.pinItemId }} 题原文。
            <template v-if="fallback.circleQuote">（圈画词：{{ fallback.circleQuote }}）</template>
          </p>
        </div>

        <InkUiRenderer v-if="cardDoc" :doc="cardDoc" mode="guided_hint" :readonly="cardReadonly" />
      </div>

      <footer class="ai-dock-foot">
        <div class="flex flex-wrap items-center gap-2">
          <RouterLink :to="askStepLink" class="btn-ai-outline" data-ai-dock-ask-step>
            <HelpCircle class="ai-dock-btn-icon" aria-hidden="true" />
            这一步没懂，追问
          </RouterLink>
          <RouterLink :to="chatLink" class="btn-muted" data-ai-dock-chat>
            <ExternalLink class="ai-dock-btn-icon" aria-hidden="true" />
            去独立对话页
          </RouterLink>
        </div>
        <span class="ai-dock-disclaimer">退出讲解不会修改你的手写、选项或作答。</span>
      </footer>
    </template>
  </aside>
</template>

<style scoped>
.ai-scene-dock {
  position: fixed;
  left: 50%;
  bottom: max(0.5rem, env(safe-area-inset-bottom));
  /* Above fixed page check buttons and the practice drawer (70), below writing confirm (80). */
  z-index: 75;
  width: min(74rem, calc(100vw - 1rem));
  max-height: min(46dvh, 30rem);
  overflow: auto;
  transform: translateX(-50%);
  border: 1px solid var(--ai-bd);
  border-radius: 0.85rem;
  background: var(--paper-surface);
  color: var(--paper-ink);
  box-shadow: 0 18px 46px -28px rgba(0, 0, 0, 0.55);
  padding: 0.65rem 0.8rem 0.7rem;
  font-size: 0.8rem;
  line-height: 1.6;
  overscroll-behavior: contain;
}

.ai-dock-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  padding-bottom: 0.45rem;
  border-bottom: 1px solid var(--paper-rule-soft);
}

.ai-dock-title-wrap {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  min-width: 0;
}

.ai-dock-title {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  color: var(--ai);
  font-weight: 700;
}

.ai-dock-icon {
  width: 15px;
  height: 15px;
}

.ai-dock-status {
  color: var(--paper-muted);
  font-size: 0.72rem;
}

.ai-dock-actions {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
}

.ai-dock-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 34px;
  min-height: 34px;
  border: 1px solid var(--paper-rule);
  border-radius: 0.45rem;
  background: var(--paper-surface);
  color: var(--paper-ink-soft);
}

.ai-dock-icon-btn:disabled {
  opacity: 0.4;
}

.ai-dock-btn-icon {
  width: 14px;
  height: 14px;
}

.ai-dock-exit {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 34px;
  font-size: 0.74rem;
}

.ai-dock-body {
  display: grid;
  gap: 0.55rem;
  margin-top: 0.5rem;
}

.ai-dock-step-title {
  font-weight: 700;
}

.ai-dock-step-no {
  margin-right: 0.35rem;
  color: var(--ai);
  font-size: 0.72rem;
}

.ai-dock-narration {
  margin: 0.25rem 0 0;
  padding-left: 0.6rem;
  border-left: 2px solid var(--ai);
  white-space: pre-wrap;
}

 .ai-wait-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  padding: 0.35rem 0.5rem;
  border: 1px dashed var(--ai-bd);
  border-radius: 0.45rem;
  background: var(--ai-soft);
  font-size: 0.74rem;
}
.ai-wait-label {
  font-weight: 600;
}
.ai-docked-notes {
  padding: 0.35rem 0.5rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 0.45rem;
  background: var(--paper-surface);
  font-size: 0.72rem;
}
.ai-docked-title {
  color: var(--paper-muted);
  margin-bottom: 0.15rem;
}
.ai-docked-list {
  margin: 0;
  padding-left: 1rem;
  display: grid;
  gap: 0.12rem;
}
.ai-dock-provenance {
  margin-top: 0.25rem;
  color: var(--paper-muted);
  font-size: 0.68rem;
}

.ai-pinned-bar {
  padding: 0.5rem 0.6rem;
  border: 1px solid var(--evidence-bd);
  border-radius: 0.55rem;
  background: var(--evidence-bg);
}

.ai-pinned-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem;
}

.ai-pinned-title {
  color: var(--paper-ink);
  font-weight: 700;
  font-size: 0.76rem;
}

.ai-pinned-badge {
  padding: 0.05rem 0.4rem;
  border-radius: 999px;
  background: var(--ai);
  color: #fffdf7;
  font-size: 0.68rem;
  font-weight: 600;
}

.ai-pinned-hint {
  margin: 0.25rem 0 0;
  color: var(--paper-ink-soft);
  font-size: 0.74rem;
}

.ai-pinned-stem {
  margin: 0.35rem 0 0;
  font-family: Georgia, "Iowan Old Style", "Times New Roman", "Songti SC", serif;
  font-size: 0.82rem;
  font-weight: 600;
}

.ai-pinned-options {
  display: grid;
  gap: 0.25rem;
  margin: 0.35rem 0 0;
  padding: 0;
  list-style: none;
}

.ai-pinned-option {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.35rem;
  padding: 0.3rem 0.45rem;
  border: 1px solid transparent;
  border-radius: 0.4rem;
  background: color-mix(in srgb, var(--paper-surface) 86%, transparent);
  font-family: Georgia, "Iowan Old Style", "Times New Roman", "Songti SC", serif;
  font-size: 0.78rem;
}

.ai-pinned-option.is-highlighted {
  border-color: var(--ai);
  background: color-mix(in srgb, var(--ai) 8%, var(--paper-surface));
}

.ai-pinned-option.is-correct {
  border-color: var(--correct-bd);
  background: var(--correct-bg);
}

.ai-pinned-option.is-correct.is-highlighted {
  border-color: var(--correct-bd);
  background: var(--correct-bg);
  outline: 1.5px dashed var(--ai);
  outline-offset: 2px;
}

.ai-pinned-key {
  flex: none;
  font-weight: 700;
}

.ai-pinned-text {
  flex: 1 1 12rem;
  min-width: 0;
}

.ai-pinned-tag,
.ai-pinned-correct {
  flex: none;
  padding: 0.05rem 0.35rem;
  border-radius: 999px;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
  font-size: 0.66rem;
  font-weight: 600;
}

.ai-pinned-tag {
  background: var(--ai-soft);
  color: var(--ai);
}

.ai-pinned-correct {
  background: var(--correct-bg);
  color: var(--correct);
}

.ai-pinned-quote,
.ai-pinned-missing {
  margin: 0.35rem 0 0;
  color: var(--paper-ink-soft);
  font-size: 0.72rem;
}

.ai-dock-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.45rem;
  margin-top: 0.55rem;
  padding-top: 0.45rem;
  border-top: 1px solid var(--paper-rule-soft);
}

.btn-ai-outline {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 34px;
  padding: 0 0.6rem;
  border: 1px solid var(--ai-bd);
  border-radius: 0.45rem;
  background: var(--paper-surface);
  color: var(--ai);
  font-size: 0.74rem;
  font-weight: 600;
  text-decoration: none;
}

.ai-dock-disclaimer {
  color: var(--paper-muted);
  font-size: 0.68rem;
}
</style>
