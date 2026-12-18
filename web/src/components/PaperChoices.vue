<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ChevronDown, ChevronUp } from 'lucide-vue-next';
import PaperIconBtn from './PaperIconBtn.vue';
import WordTokens from './WordTokens.vue';

interface ChoiceOption {
  key: string;
  text: string;
}

const props = withDefaults(
  defineProps<{
    id: string;
    no: number;
    options: ChoiceOption[];
    stem?: string;
    value?: string | null;
    correct?: string | null;
    disabled?: boolean;
    active?: boolean;
    lookupEnabled?: boolean;
  }>(),
  {
    stem: '',
    value: null,
    correct: null,
    disabled: false,
    active: false,
    lookupEnabled: false,
  },
);

const emit = defineEmits<{
  (e: 'choose', key: string): void;
  (e: 'focusQuestion'): void;
  (e: 'lookupWord', payload: { word: string; sentence: string; sentenceId?: string; anchor: HTMLElement }): void;
}>();

// A–D 直接铺在题号旁；超过四项的长字母表折叠为原位弹出层。
const LONG_OPTION_THRESHOLD = 4;
const expanded = ref(false);
const rootRef = ref<HTMLElement | null>(null);
const moreButtonRef = ref<InstanceType<typeof PaperIconBtn> | null>(null);
const popoverStyle = ref<Record<string, string>>({});
const popoverId = `paper-choice-options-${Math.random().toString(36).slice(2, 9)}`;

const isLong = computed(() => props.options.length > LONG_OPTION_THRESHOLD);
const hasCorrect = computed(() => typeof props.correct === 'string' && props.correct.length > 0);

function isCorrect(opt: ChoiceOption) {
  return hasCorrect.value && props.correct === opt.key;
}

function isChosenWrong(opt: ChoiceOption) {
  return (
    hasCorrect.value &&
    props.value !== null &&
    props.value !== undefined &&
    props.value === opt.key &&
    props.correct !== opt.key
  );
}

function optionAriaLabel(opt: ChoiceOption) {
  return `${opt.key} ${opt.text}`;
}

function choose(key: string) {
  if (props.disabled) return;
  expanded.value = false;
  emit('choose', key);
}

function updatePopoverPosition() {
  const buttonEl = moreButtonRef.value?.$el;
  const rect = buttonEl instanceof HTMLElement ? buttonEl.getBoundingClientRect() : null;
  if (!rect) return;
  const margin = 8;
  const gap = 6;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const width = Math.min(512, Math.max(220, viewportWidth - margin * 2));
  const left = Math.min(
    Math.max(rect.left, margin),
    Math.max(margin, viewportWidth - width - margin),
  );
  const below = viewportHeight - rect.bottom - margin - gap;
  const above = rect.top - margin - gap;
  const maxHeightLimit = Math.min(viewportHeight * 0.6, 384);
  const placeBelow = below >= 160 || below >= above;

  if (placeBelow) {
    popoverStyle.value = {
      left: `${left}px`,
      top: `${rect.bottom + gap}px`,
      right: 'auto',
      bottom: 'auto',
      width: `${width}px`,
      maxHeight: `${Math.max(120, Math.min(maxHeightLimit, below))}px`,
    };
  } else {
    popoverStyle.value = {
      left: `${left}px`,
      top: 'auto',
      right: 'auto',
      bottom: `${viewportHeight - rect.top + gap}px`,
      width: `${width}px`,
      maxHeight: `${Math.max(120, Math.min(maxHeightLimit, above))}px`,
    };
  }
}

function toggleOptions() {
  // 只读复盘仍要能展开长字母表查看红笔，仅选项按钮保持不可作答。
  if (expanded.value) {
    expanded.value = false;
    return;
  }
  updatePopoverPosition();
  expanded.value = true;
}

function focusQuestion() {
  if (props.disabled) return;
  emit('focusQuestion');
}

function closeOnOutside(event: PointerEvent) {
  if (!expanded.value) return;
  const target = event.target as Node | null;
  if (target && rootRef.value?.contains(target)) return;
  expanded.value = false;
}

function closeOnEscape(event: KeyboardEvent) {
  if (event.key === 'Escape' && expanded.value) {
    expanded.value = false;
  }
}

watch(
  () => props.options.length,
  (length) => {
    if (length <= LONG_OPTION_THRESHOLD) {
      expanded.value = false;
    }
  },
);

watch(
  () => props.value,
  () => {
    expanded.value = false;
  },
);

watch(expanded, (isOpen, _, onCleanup) => {
  if (!isOpen) return;
  document.addEventListener('pointerdown', closeOnOutside);
  document.addEventListener('keydown', closeOnEscape);
  window.addEventListener('resize', updatePopoverPosition);
  window.addEventListener('scroll', updatePopoverPosition, true);
  onCleanup(() => {
    document.removeEventListener('pointerdown', closeOnOutside);
    document.removeEventListener('keydown', closeOnEscape);
    window.removeEventListener('resize', updatePopoverPosition);
    window.removeEventListener('scroll', updatePopoverPosition, true);
  });
});
</script>

<template>
  <div
    ref="rootRef"
    class="paper-choice"
    :class="{
      'is-active': active,
      'is-disabled': disabled,
      'is-answered': value !== null && value !== undefined,
    }"
    role="group"
    :aria-label="`第 ${no} 题`"
    :data-active="active ? 'true' : undefined"
    :data-item="id"
  >
    <button
      type="button"
      class="paper-choice-no"
      :aria-label="`第 ${no} 题`"
      :disabled="disabled"
      @click="focusQuestion"
    >
      {{ no }}
    </button>

    <div class="paper-choice-content">
      <span v-if="stem" class="paper-choice-stem">
        <WordTokens
          :text="stem"
          :sentence="stem"
          :interactive="lookupEnabled"
          :stop-tap="lookupEnabled"
          :disabled="disabled || !lookupEnabled"
          @word-click="(payload) => emit('lookupWord', payload)"
        />
      </span>

      <div v-if="!isLong" class="paper-choice-options">
        <button
          v-for="opt in options"
          :key="opt.key"
          type="button"
          class="paper-option"
          :class="{ 'is-correct': isCorrect(opt), 'is-wrong': isChosenWrong(opt) }"
          :data-option="opt.key"
          :data-correct="isCorrect(opt) ? 'true' : undefined"
          :data-chosen-wrong="isChosenWrong(opt) ? 'true' : undefined"
          :aria-label="optionAriaLabel(opt)"
          :aria-pressed="value === opt.key"
          :disabled="disabled"
          @click="choose(opt.key)"
        >
          <span class="paper-option-key" data-option-trigger aria-hidden="true">{{ opt.key }}</span>
          <WordTokens
            class="paper-option-text"
            :text="opt.text"
            :sentence="opt.text"
            :interactive="lookupEnabled"
            :stop-tap="lookupEnabled"
            :disabled="disabled || !lookupEnabled"
            @word-click="(payload) => emit('lookupWord', payload)"
          />
          <span v-if="isCorrect(opt)" class="paper-pen-mark" aria-hidden="true">✓</span>
          <span v-else-if="isChosenWrong(opt)" class="paper-pen-mark" aria-hidden="true">✕</span>
        </button>
      </div>

      <div v-else class="paper-choice-long">
        <span
          v-if="value"
          class="paper-choice-summary"
          :class="{
            'is-selected': !hasCorrect || value === correct,
            'is-correct': hasCorrect && value === correct,
            'is-wrong': hasCorrect && value !== correct,
          }"
        >
          已选 {{ value }}
        </span>
        <span v-if="hasCorrect && correct !== value" class="paper-choice-summary is-correct">
          正解 {{ correct }}
        </span>
        <PaperIconBtn
          ref="moreButtonRef"
          class="paper-choice-more"
          :label="expanded ? '收起选项' : '展开选项'"
          :active="expanded"
          :aria-expanded="expanded"
          :aria-controls="expanded ? popoverId : undefined"
          @click="toggleOptions"
        >
          <ChevronUp v-if="expanded" />
          <ChevronDown v-else />
        </PaperIconBtn>
      </div>
    </div>

    <div
      v-if="isLong && expanded"
      :id="popoverId"
      class="paper-choice-popover"
      :style="popoverStyle"
      role="group"
      :aria-label="`第 ${no} 题选项`"
    >
      <button
        v-for="opt in options"
        :key="opt.key"
        type="button"
        class="paper-option"
        :class="{ 'is-correct': isCorrect(opt), 'is-wrong': isChosenWrong(opt) }"
        :data-option="opt.key"
        :data-correct="isCorrect(opt) ? 'true' : undefined"
        :data-chosen-wrong="isChosenWrong(opt) ? 'true' : undefined"
        :aria-label="optionAriaLabel(opt)"
        :aria-pressed="value === opt.key"
        :disabled="disabled"
        @click="choose(opt.key)"
      >
        <span class="paper-option-key" data-option-trigger aria-hidden="true">{{ opt.key }}</span>
        <WordTokens
          class="paper-option-text"
          :text="opt.text"
          :sentence="opt.text"
          :interactive="lookupEnabled"
          :stop-tap="lookupEnabled"
          :disabled="disabled || !lookupEnabled"
          @word-click="(payload) => emit('lookupWord', payload)"
        />
        <span v-if="isCorrect(opt)" class="paper-pen-mark" aria-hidden="true">✓</span>
        <span v-else-if="isChosenWrong(opt)" class="paper-pen-mark" aria-hidden="true">✕</span>
      </button>
    </div>
  </div>
</template>
