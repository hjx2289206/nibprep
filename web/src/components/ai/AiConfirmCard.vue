<script setup lang="ts">
import { computed } from 'vue';
import { ShieldCheck, X } from 'lucide-vue-next';
import type { AiConfirmState } from '../../composables/useAiRuntime';
import { sanitizeHarnessText } from './harness';

const props = defineProps<{ confirm: AiConfirmState }>();
const emit = defineEmits<{ resolve: [decision: 'approve' | 'reject'] }>();

const toolLabels: Record<string, string> = {
  guidance_save_personal_override: '保存个人讲解版本',
  memory_save_fact: '保存长期记忆',
  study_plan_create: '创建学习计划',
  drill_create_temp_practice: '生成非官方微训练',
};

const toolLabel = computed(
  () => toolLabels[props.confirm.toolName] ?? props.confirm.toolName ?? 'AI 请求写入',
);

const argsText = computed(() => {
  const value = props.confirm.argsPreview;
  if (value === null || value === undefined) return '';
  try {
    return sanitizeHarnessText(JSON.stringify(value), 600);
  } catch {
    return sanitizeHarnessText(String(value), 600);
  }
});
</script>

<template>
  <section class="ai-confirm-card" data-ai-confirm :data-ai-confirm-tool="confirm.toolName">
    <header class="ai-confirm-head">
      <span class="ai-confirm-title">
        <ShieldCheck class="ai-confirm-icon" aria-hidden="true" />
        需要你确认 · {{ toolLabel }}
      </span>
      <span class="ai-confirm-badge">未经确认不会执行</span>
    </header>
    <p class="ai-confirm-summary">{{ confirm.summary }}</p>
    <details v-if="argsText" class="ai-confirm-args">
      <summary>查看操作参数</summary>
      <pre>{{ argsText }}</pre>
    </details>
    <p v-if="confirm.toolName === 'guidance_save_personal_override'" class="ai-confirm-note">
      保存后仅本人可见，标记为未审核个人版本，不会修改官方题目、标准答案或人工审核状态；可在阅读解析区回退。
    </p>
    <p v-if="confirm.error" class="ai-confirm-error" role="alert">{{ confirm.error }}</p>
    <div class="ai-confirm-actions">
      <button
        type="button"
        class="btn-muted"
        data-ai-confirm-reject
        :disabled="confirm.submitting"
        @click="emit('resolve', 'reject')"
      >
        <X class="ai-btn-icon" aria-hidden="true" />
        取消
      </button>
      <button
        type="button"
        class="btn-primary"
        data-ai-confirm-approve
        :disabled="confirm.submitting"
        @click="emit('resolve', 'approve')"
      >
        <ShieldCheck class="ai-btn-icon" aria-hidden="true" />
        {{ confirm.submitting ? '提交确认中…' : '确认执行' }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.ai-confirm-card {
  border: 1px solid var(--ai-bd);
  border-left: 3px solid var(--ai);
  border-radius: 0.65rem;
  background: var(--ai-soft);
  color: var(--paper-ink);
  padding: 0.7rem 0.8rem;
  font-size: 0.78rem;
  line-height: 1.6;
}

.ai-confirm-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem;
}

.ai-confirm-title {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  color: var(--ai);
  font-weight: 700;
}

.ai-confirm-icon {
  width: 15px;
  height: 15px;
}

.ai-confirm-badge {
  color: var(--warn);
  font-size: 0.7rem;
  font-weight: 600;
}

.ai-confirm-summary {
  margin: 0.35rem 0 0;
  font-weight: 600;
}

.ai-confirm-note {
  margin: 0.3rem 0 0;
  color: var(--paper-ink-soft);
  font-size: 0.72rem;
}

.ai-confirm-args {
  margin-top: 0.35rem;
  font-size: 0.7rem;
}

.ai-confirm-args summary {
  cursor: pointer;
  color: var(--paper-muted);
}

.ai-confirm-args pre {
  margin: 0.3rem 0 0;
  max-height: 10rem;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  padding: 0.4rem 0.5rem;
  border-radius: 0.4rem;
  background: var(--paper-surface);
  border: 1px solid var(--paper-rule-soft);
  font-size: 0.68rem;
}

.ai-confirm-error {
  margin: 0.35rem 0 0;
  color: var(--wrong);
}

.ai-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.45rem;
  margin-top: 0.55rem;
}

.ai-btn-icon {
  width: 14px;
  height: 14px;
}
</style>
