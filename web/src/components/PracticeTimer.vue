<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Timer, X } from 'lucide-vue-next';
import PaperIconBtn from './PaperIconBtn.vue';

const props = defineProps<{ attemptId: string }>();
const host = ref<HTMLElement>();
const open = ref(false);
const minutes = ref(15);
const remaining = ref(0);
const deadline = ref(0);
const started = ref(false);
const due = computed(() => started.value && remaining.value === 0);
const seconds = computed(() => Math.ceil(remaining.value / 1000));
const clock = computed(() => `${Math.floor(seconds.value / 60)}:${String(seconds.value % 60).padStart(2, '0')}`);
let interval: number | undefined;
let key = '';

function save() {
  sessionStorage.setItem(key, JSON.stringify({ minutes: minutes.value, remaining: remaining.value, deadline: deadline.value }));
}
function stopTicking() {
  window.clearInterval(interval);
  interval = undefined;
}
function tick() {
  remaining.value = Math.max(0, deadline.value - Date.now());
  if (!remaining.value) {
    stopTicking();
    deadline.value = 0;
    save();
  }
}
function run() {
  tick();
  if (deadline.value) interval = window.setInterval(tick, 500);
}
function toggle() {
  if (deadline.value) {
    tick();
    stopTicking();
    deadline.value = 0;
  } else {
    if (!started.value) remaining.value = minutes.value * 60000;
    started.value = true;
    deadline.value = Date.now() + remaining.value;
    run();
    open.value = false;
  }
  save();
}
function reset() {
  stopTicking();
  deadline.value = 0;
  remaining.value = 0;
  started.value = false;
  sessionStorage.removeItem(key);
}
watch(() => props.attemptId, (id) => {
  stopTicking();
  open.value = false;
  key = `inkprep:timer:${id}`;
  const saved = sessionStorage.getItem(key);
  const state = saved && JSON.parse(saved);
  minutes.value = state?.minutes ?? 15;
  started.value = !!state;
  remaining.value = state?.remaining ?? 0;
  deadline.value = state?.deadline ?? 0;
  if (deadline.value) run();
}, { immediate: true });
function closeOutside(e: Event) {
  if (open.value && !host.value?.contains(e.target as Node)) open.value = false;
}
onMounted(() => document.addEventListener('pointerdown', closeOutside));
onBeforeUnmount(() => {
  stopTicking();
  document.removeEventListener('pointerdown', closeOutside);
});
</script>

<template>
  <div ref="host" class="timer" @keydown.esc="open = false">
    <button type="button" class="btn-muted" :class="{ due }" :aria-expanded="open" aria-label="练习计时" @click="open = !open">
      <Timer class="size-4" />
      <span v-if="due" role="status">时间到</span>
      <span v-else>{{ !started ? '计时' : deadline ? clock : `已暂停 ${clock}` }}</span>
    </button>
    <form v-if="open" class="timer-options" aria-label="设置练习计时" @submit.prevent="toggle">
      <PaperIconBtn class="float-right" label="关闭计时设置" @click="open = false"><X /></PaperIconBtn>
      <label v-if="!started"><input v-model.number="minutes" type="number" required min="1" max="180" step="1" inputmode="numeric" aria-label="练习分钟数" /> 分钟</label>
      <strong v-else>{{ due ? '时间到' : clock }}</strong>
      <div class="mt-3 flex gap-2">
        <button v-if="!due" type="submit" class="btn-primary">{{ deadline ? '暂停' : started ? '继续' : '开始' }}</button>
        <button v-if="started" type="button" class="btn-muted" @click="reset">重置</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.timer { position: relative; font-size: .8rem; font-variant-numeric: tabular-nums; white-space: nowrap; }
.timer .due { color: var(--warn); background: var(--warn-bg); }
.timer > button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.28rem;
  height: var(--bar-ctl-h, 36px);
  min-height: var(--bar-ctl-h, 36px);
  padding: 0 0.6rem;
  border-radius: var(--ctl-radius, 8px);
  box-sizing: border-box;
  line-height: 1;
  font-size: 0.78rem;
}
.timer > button svg {
  width: 14px;
  height: 14px;
  flex: none;
}
.timer-options { position: absolute; top: calc(100% + 5px); right: 0; z-index: 75; padding: .9rem; min-width: 12rem; background: var(--paper-surface); border: 1px solid var(--paper-rule); border-radius: .65rem; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22); }
.timer-options input { width: 4rem; padding: .4rem; border: 1px solid var(--paper-rule); border-radius: .35rem; background: var(--paper-surface); color: var(--paper-ink); }
.timer-options strong { font-size: 1.25rem; }
@media (max-width: 600px) { .timer-options { position: fixed; top: 12vh; right: 1rem; } }
</style>
