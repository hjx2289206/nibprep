<script setup lang="ts">
defineProps<{
  rows: { id: string; no: number; choices: string[] }[];
  answers: Record<string, string>;
  disabled: boolean;
}>();
defineEmits<{ choose: [id: string, choice: string] }>();
</script>

<template>
  <div class="divide-y divide-stone-100">
    <div
      v-for="row in rows"
      :key="row.id"
      :data-item="row.id"
      class="flex items-start gap-2 py-2 text-xs"
      role="group"
      :aria-label="'第 ' + (row.no || row.id) + ' 题'"
    >
      <span class="min-w-8 py-2 font-mono font-bold">{{ row.no || row.id }}</span>
      <div :class="row.choices.length > 8 ? 'grid grid-cols-4 min-[390px]:grid-cols-5 gap-1' : 'flex flex-wrap gap-1'">
        <button
          v-for="choice in row.choices"
          :key="choice"
          type="button"
          :disabled="disabled"
          :aria-pressed="answers[row.id] === choice"
          class="answer-grid-choice size-11 rounded-full border font-semibold"
          @click="$emit('choose', row.id, choice)"
        >
          {{ choice }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.answer-grid-choice {
  border-color: var(--paper-rule);
  background-color: transparent;
  color: var(--paper-ink);
}

.answer-grid-choice:hover:not(:disabled) {
  border-color: var(--select-bd);
}

.answer-grid-choice[aria-pressed="true"] {
  border-color: var(--select-bd);
  background-color: var(--select-bg);
  color: var(--select-fg);
}
</style>
