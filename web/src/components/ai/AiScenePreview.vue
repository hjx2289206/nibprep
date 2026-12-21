<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ChevronLeft, ChevronRight, ExternalLink, Sparkles } from 'lucide-vue-next';
import type { AiSemanticAnchor, AiTeachingOverlay, AiTeachingScene } from '../../api/ai';
import { PAGE_ACTION_LABELS, type PageActionId } from '@shared/ai/pageActionConstants';
import InkUiRenderer from './InkUiRenderer.vue';
import { legacyCardDocument } from './legacyCard';

const props = defineProps<{
  scene: AiTeachingScene;
  compact?: boolean;
  allowJump?: boolean;
}>();
const emit = defineEmits<{ openPaper: [payload: { itemId?: string; scene: AiTeachingScene }] }>();

const stepNo = ref(1);

watch(
  () => props.scene.sceneId,
  () => {
    stepNo.value = props.scene.steps[0]?.stepNo ?? 1;
  },
  { immediate: true },
);

const orderedSteps = computed(() => [...props.scene.steps].sort((a, b) => a.stepNo - b.stepNo));
const currentIndex = computed(() =>
  Math.max(
    0,
    orderedSteps.value.findIndex((step) => step.stepNo === stepNo.value),
  ),
);
const currentStep = computed(() => orderedSteps.value[currentIndex.value] ?? null);
const cardDoc = computed(() =>
  currentStep.value?.card
    ? legacyCardDocument(currentStep.value.card, {
        id: `scene_${props.scene.sceneId}_step_${currentStep.value.stepNo}`,
      })
    : null,
);
const cardReadonly = computed(() => currentStep.value?.card?.type !== 'mini_drill');

function anchorLabel(anchor: AiSemanticAnchor | undefined): string {
  if (!anchor) return '卷面位置';
  if (anchor.kind === 'paragraph') return `段落 ${anchor.paragraphId ?? ''}`;
  if (anchor.kind === 'sentence') return `句子 ${anchor.sentenceId ?? ''}`;
  if (anchor.kind === 'text_span') return `原句 ${anchor.sentenceId ?? anchor.quote ?? ''}`;
  if (anchor.kind === 'option') return `第 ${anchor.itemId ?? ''} 题选项 ${anchor.optionKey ?? ''}`;
  if (anchor.kind === 'option_span') return `第 ${anchor.itemId ?? ''} 题选项 ${anchor.optionKey ?? ''}`;
  if (anchor.kind === 'cue') return `听力句 ${anchor.cueId ?? ''}`;
  if (anchor.kind === 'ink_box') return `第 ${anchor.pageNo ?? 1} 页手写区域`;
  return '卷面位置';
}

function overlayLabel(overlay: AiTeachingOverlay): string {
  if (overlay.op === 'highlight_sentence') return `高亮：${anchorLabel(overlay.anchor)}`;
  if (overlay.op === 'underline_span') return `划线：${anchorLabel(overlay.anchor)}`;
  if (overlay.op === 'circle_span') return `圈画：${anchorLabel(overlay.anchor)}`;
  if (overlay.op === 'ai_span') return `语义标注：${overlay.quote || anchorLabel(overlay.anchor)}`;
  if (overlay.op === 'connect_arrow') {
    return `连线：${anchorLabel(overlay.from)} → ${anchorLabel(overlay.to)}`;
  }
  return `听力句标注：${overlay.phenomenon ?? overlay.cueId}`;
}

function overlayDetail(overlay: AiTeachingOverlay): string {
  if (overlay.op === 'underline_span' || overlay.op === 'circle_span' || overlay.op === 'connect_arrow') {
    return overlay.label ?? '';
  }
  if (overlay.op === 'ai_span') return overlay.tag ?? overlay.quote ?? '';
  if (overlay.op === 'audio_cue_mark') return overlay.phenomenon ?? '';
  return '';
}

function goStep(delta: number) {
  const next = currentIndex.value + delta;
  if (next < 0 || next >= orderedSteps.value.length) return;
  stepNo.value = orderedSteps.value[next].stepNo;
}

function openPaper() {
  emit('openPaper', {
    itemId: props.scene.target.itemId ?? currentStep.value?.crossPageFallback?.pinItemId,
    scene: props.scene,
  });
}
</script>

<template>
  <section class="ai-scene-preview" :class="{ 'is-compact': compact }" data-ai-scene :data-ai-scene-id="scene.sceneId">
    <header class="ai-scene-head">
      <span class="ai-scene-title">
        <Sparkles class="ai-scene-icon" aria-hidden="true" />
        AI 分步讲解 · {{ scene.steps.length }} 步
      </span>
      <div class="ai-scene-controls">
        <button
          type="button"
          class="ai-scene-nav"
          aria-label="上一步讲解"
          :disabled="currentIndex === 0"
          @click="goStep(-1)"
        >
          <ChevronLeft class="ai-btn-icon" aria-hidden="true" />
        </button>
        <span class="ai-scene-step">{{ currentIndex + 1 }} / {{ orderedSteps.length }}</span>
        <button
          type="button"
          class="ai-scene-nav"
          aria-label="下一步讲解"
          :disabled="currentIndex >= orderedSteps.length - 1"
          @click="goStep(1)"
        >
          <ChevronRight class="ai-btn-icon" aria-hidden="true" />
        </button>
      </div>
    </header>

    <template v-if="currentStep">
      <div class="ai-scene-step-title">
        <span class="ai-scene-step-no">第 {{ currentStep.stepNo }} 步</span>
        {{ currentStep.title }}
      </div>
      <p class="ai-scene-narration">{{ currentStep.narration }}</p>

      <div v-if="currentStep.pageActions?.length" class="ai-scene-fallback">
        <div class="ai-scene-fallback-title">本步将执行页面动作</div>
        <ul class="ai-scene-overlays">
          <li v-for="(action, idx) in currentStep.pageActions" :key="idx">
            <span class="ai-scene-tag">{{ PAGE_ACTION_LABELS[action.action as PageActionId] ?? action.action }}</span>
            <span class="ai-scene-label">{{ action.mode === 'sync_ack' ? '等待页面回执' : '异步触发' }}</span>
          </li>
        </ul>
      </div>
      <div v-if="currentStep.waitForUser" class="ai-scene-fallback" data-ai-scene-wait>
        <div class="ai-scene-fallback-title">等待你完成</div>
        <p class="ai-scene-hint">{{ currentStep.waitForUser.promptLabel }}</p>
      </div>
      <ul v-if="currentStep.overlays.length" class="ai-scene-overlays">
        <li v-for="(overlay, idx) in currentStep.overlays" :key="idx">
          <span class="ai-scene-tag">{{ overlayLabel(overlay) }}</span>
          <span v-if="overlay.op !== 'ai_span' && overlayDetail(overlay)" class="ai-scene-label">
            {{ overlayDetail(overlay) }}
          </span>
          <span v-if="overlay.op === 'ai_span' && overlay.tag" class="ai-scene-label">{{ overlay.tag }}</span>
        </li>
      </ul>

      <div v-if="currentStep.crossPageFallback" class="ai-scene-fallback">
        <div class="ai-scene-fallback-title">
          跨页对照 · 第 {{ currentStep.crossPageFallback.pinItemId }} 题
          <span v-if="currentStep.crossPageFallback.badge" class="ai-scene-badge">
            {{ currentStep.crossPageFallback.badge }}
          </span>
        </div>
        <p v-if="currentStep.crossPageFallback.relationHint" class="ai-scene-hint">
          {{ currentStep.crossPageFallback.relationHint }}
        </p>
        <p v-if="currentStep.crossPageFallback.circleQuote" class="ai-scene-quote">
          圈画原词：{{ currentStep.crossPageFallback.circleQuote }}
        </p>
        <p v-if="currentStep.crossPageFallback.highlightOptionKey" class="ai-scene-hint">
          对照选项：{{ currentStep.crossPageFallback.highlightOptionKey }}
        </p>
      </div>

      <InkUiRenderer v-if="cardDoc" :doc="cardDoc" mode="guided_hint" :readonly="cardReadonly" />

      <div v-if="allowJump !== false" class="ai-scene-foot">
        <button type="button" class="btn-ai-outline" data-ai-open-paper @click="openPaper">
          <ExternalLink class="ai-btn-icon" aria-hidden="true" />
          回到真卷对照真实原文
        </button>
        <span class="ai-scene-disclaimer">讲解文案由 AI 生成，原文与选项以真卷为准</span>
      </div>
    </template>
  </section>
</template>

<style scoped>
.ai-scene-preview {
  border: 1px solid var(--ai-bd);
  border-radius: 0.7rem;
  background: var(--paper-surface);
  color: var(--paper-ink);
  padding: 0.7rem 0.8rem;
  font-size: 0.8rem;
  line-height: 1.65;
}

.ai-scene-preview.is-compact {
  padding: 0.55rem 0.65rem;
  font-size: 0.76rem;
}

.ai-scene-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.45rem;
  margin-bottom: 0.35rem;
}

.ai-scene-title {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  color: var(--ai);
  font-weight: 700;
}

.ai-scene-icon {
  width: 15px;
  height: 15px;
}

.ai-scene-controls {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
}

.ai-scene-nav {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 32px;
  min-height: 32px;
  border: 1px solid var(--paper-rule);
  border-radius: 0.4rem;
  background: var(--paper-surface);
  color: var(--paper-ink-soft);
}

.ai-scene-nav:disabled {
  opacity: 0.45;
}

.ai-btn-icon {
  width: 14px;
  height: 14px;
}

.ai-scene-step {
  min-width: 2.6rem;
  text-align: center;
  color: var(--paper-muted);
  font-variant-numeric: tabular-nums;
}

.ai-scene-step-title {
  font-weight: 700;
}

.ai-scene-step-no {
  display: inline-block;
  margin-right: 0.35rem;
  color: var(--ai);
  font-size: 0.72rem;
}

.ai-scene-narration {
  margin: 0.3rem 0 0.45rem;
  white-space: pre-wrap;
}

.ai-scene-overlays {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  margin: 0 0 0.45rem;
  padding: 0;
  list-style: none;
}

.ai-scene-overlays li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
  padding: 0.25rem 0.45rem;
  border-left: 2px solid var(--ai);
  background: var(--ai-soft);
  border-radius: 0.35rem;
  font-size: 0.74rem;
}

.ai-scene-tag {
  color: var(--ai);
  font-weight: 600;
}

.ai-scene-label {
  color: var(--paper-ink-soft);
}

.ai-scene-fallback {
  margin: 0.4rem 0;
  padding: 0.45rem 0.55rem;
  border: 1px solid var(--evidence-bd);
  background: var(--evidence-bg);
  border-radius: 0.45rem;
  font-size: 0.75rem;
}

.ai-scene-fallback-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
  font-weight: 700;
}

.ai-scene-badge {
  padding: 0.05rem 0.35rem;
  border-radius: 999px;
  background: var(--paper-surface);
  color: var(--ai);
  font-size: 0.68rem;
}

.ai-scene-hint,
.ai-scene-quote {
  margin: 0.2rem 0 0;
}

.ai-scene-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  margin-top: 0.5rem;
}

.btn-ai-outline {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 36px;
  padding: 0 0.6rem;
  border: 1px solid var(--ai-bd);
  border-radius: 0.45rem;
  background: var(--paper-surface);
  color: var(--ai);
  font-size: 0.75rem;
  font-weight: 600;
}

.ai-scene-disclaimer {
  color: var(--paper-muted);
  font-size: 0.68rem;
}
</style>
