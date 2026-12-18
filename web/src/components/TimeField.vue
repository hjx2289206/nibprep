<script setup lang="ts">
import { ref, watch } from 'vue';

const props = defineProps<{ ms: number }>();
const emit = defineEmits<{ editing: [active: boolean]; commit: [ms: number] }>();
// Keep partially typed digits separate until the boundary can be clamped as a whole.
const draft = ref<number | string>(props.ms);
watch(
  () => props.ms,
  (ms) => (draft.value = ms),
);
function commit() {
  emit('editing', false);
  const value = draft.value;
  draft.value = props.ms;
  if (typeof value === 'number' && Number.isFinite(value)) emit('commit', value);
}
</script>

<template>
  <input
    class="field"
    type="number"
    min="0"
    v-model.number="draft"
    @input="emit('editing', true)"
    @blur="commit"
    @keydown.enter="($event.target as HTMLInputElement).blur()"
  />
</template>
