<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import TimeField from '../components/TimeField.vue';
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRouter } from 'vue-router';
import { ChevronLeft, ChevronRight, Play, Square } from 'lucide-vue-next';
import PaperIconBtn from '../components/PaperIconBtn.vue';
import { validIntervals, type ListeningReview, type TimeRange } from '@shared/listeningReview';
import { apiRequest } from '../api/client';
import { inStudyScope } from '../api/useOfficialCatalog';
import { formatClockMs } from '../stylus/audioTime';
import { WebAudioSnippetPlayer } from '../stylus/webAudioSnippet';
import { useTheme } from '../composables/useTheme';

interface ReviewPaperOption {
  paperId: string;
  label: string;
}

interface OfficialPaperListItem {
  paperId: string;
  label: string;
  exam: string;
  listeningSegments?: unknown[];
}

const props = defineProps<{ paperId: string }>();
const router = useRouter();
const { paperDark } = useTheme();
const reviewUrl = computed(() => '/api/workbench/' + encodeURIComponent(props.paperId) + '/listening');
const trackUrl = computed(() => '/api/official/audio/' + encodeURIComponent(props.paperId));
const player = new WebAudioSnippetPlayer();
const review = ref<ListeningReview>();
const buffer = shallowRef<AudioBuffer>();
const clipAudio = ref<HTMLAudioElement>();
const index = ref(0);
const cursor = ref(0);
const editor = ref(sessionStorage.getItem('reviewEditor') ?? '');
const revokeStop = ref(false);
const stopMs = ref(0);
const confirmStop = ref(false);
const segment = computed(() => review.value?.segments[index.value]);
const cue = computed(() => segment.value?.cues[cursor.value]);
const clipUrl = computed(
  () =>
    '/api/official/audio/' +
    encodeURIComponent(props.paperId) +
    '/clip?segmentId=' +
    encodeURIComponent(segment.value?.id ?? ''),
);
const last = computed(() => index.value + 1 === review.value?.segments.length);
const kinds = { utterance: '正文', direction: '说明', question: '问句', silence: '静音' };
const playing = ref(false);
const busy = ref(false);
const saved = shallowRef<ListeningReview>();
const editing = ref(false);
const stopFor = (data: ListeningReview) =>
  data.stopMs ?? data.candidateMs ?? data.segments.at(-1)?.endMs ?? data.durationMs;
const dirty = computed(
  () =>
    editing.value ||
    (!!saved.value &&
      (revokeStop.value ||
        stopMs.value !== stopFor(saved.value) ||
        JSON.stringify(segment.value) !== JSON.stringify(saved.value.segments[index.value]))),
);
const error = ref('');
const notice = ref('');
const loadError = ref('');
const loading = ref(true);
const waveformLoading = ref(false);
const waveformError = ref('');
const paperOptions = ref<ReviewPaperOption[]>([]);
const canvas = ref<HTMLCanvasElement>();
const bounds = computed(() => ({
  startMs: Math.max(0, (cue.value?.startMs ?? 0) - 1200),
  endMs: Math.min(review.value?.durationMs ?? 0, Number(cue.value?.endMs ?? 0) + 1200),
}));
const emptyReason = computed(() => {
  if (!review.value) return '';
  if (review.value.segments.length === 0) return '本卷暂无可校对的听力分段，请先完成音频登记和分段，或换卷。';
  if (!segment.value?.cues.length) return '本段暂无字幕条目，请选择其他分段。';
  return '';
});

let playToken = 0;
let stopTimer: ReturnType<typeof setTimeout> | undefined;
let loadSeq = 0;

function stop() {
  playToken++;
  if (stopTimer !== undefined) {
    clearTimeout(stopTimer);
    stopTimer = undefined;
  }
  player.stop();
  const audio = clipAudio.value;
  if (audio) {
    audio.pause();
    audio.onended = null;
  }
  playing.value = false;
}

function waitForMetadata(audio: HTMLAudioElement) {
  if (audio.readyState >= 1) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      audio.removeEventListener('loadedmetadata', onLoaded);
      audio.removeEventListener('error', onError);
    };
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('音频加载失败'));
    };
    audio.addEventListener('loadedmetadata', onLoaded);
    audio.addEventListener('error', onError);
    audio.load();
  });
}

async function startAudio(
  audio: HTMLAudioElement,
  url: string,
  startMs: number,
  endMs: number,
  token: number,
) {
  if (audio.getAttribute('src') !== url) audio.src = url;
  await waitForMetadata(audio);
  if (token !== playToken) return;
  const startSec = Math.max(0, startMs / 1000);
  const endSec = Math.max(startSec, endMs / 1000);
  try {
    audio.currentTime = startSec;
  } catch {
    // Seeking before the browser has fully prepared the clip falls back to the start.
  }
  if (stopTimer !== undefined) {
    clearTimeout(stopTimer);
    stopTimer = undefined;
  }
  stopTimer = setTimeout(
    () => {
      if (token !== playToken) return;
      audio.pause();
      playing.value = false;
    },
    Math.max(60, Math.ceil((endSec - startSec) * 1000)) + 150,
  );
  audio.onended = () => {
    if (token !== playToken) return;
    if (stopTimer !== undefined) {
      clearTimeout(stopTimer);
      stopTimer = undefined;
    }
    playing.value = false;
  };
  try {
    await audio.play();
  } catch (err) {
    if (stopTimer !== undefined) {
      clearTimeout(stopTimer);
      stopTimer = undefined;
    }
    audio.onended = null;
    throw err;
  }
  if (token !== playToken) audio.pause();
}

async function play(range: TimeRange) {
  if (!validIntervals([range], 0, review.value!.durationMs)) {
    error.value = '请检查起止时间。';
    return;
  }
  stop();
  error.value = '';
  const token = ++playToken;
  playing.value = true;
  if (buffer.value) {
    try {
      await player.playInterval({
        audioUrl: trackUrl.value,
        ...range,
        onEnded: () => {
          if (token === playToken) playing.value = false;
        },
      });
      return;
    } catch {
      if (token !== playToken) return;
    }
  }
  const s = segment.value!;
  const audio = clipAudio.value;
  if (!audio) {
    stop();
    error.value = '音频无法播放，请检查整轨文件。';
    return;
  }
  const clipStart = Math.max(s.startMs, range.startMs);
  const clipEnd = Math.min(s.endMs, range.endMs);
  try {
    if (clipEnd <= clipStart) throw new Error('片段超出本段');
    await startAudio(audio, clipUrl.value, clipStart - s.startMs, clipEnd - s.startMs, token);
    return;
  } catch {
    if (token !== playToken) return;
  }
  try {
    await startAudio(audio, trackUrl.value, range.startMs, range.endMs, token);
  } catch {
    if (token !== playToken) return;
    stop();
    error.value = '音频无法播放，请检查整轨文件。';
  }
}

function load(data: ListeningReview) {
  stop();
  saved.value = data;
  review.value = JSON.parse(JSON.stringify(data)) as ListeningReview;
  stopMs.value = stopFor(data);
  confirmStop.value = false;
  revokeStop.value = false;
  editing.value = false;
}

async function loadWaveform() {
  if (waveformLoading.value) return;
  const seq = loadSeq;
  waveformLoading.value = true;
  waveformError.value = '';
  try {
    const loaded = await player.loadAudioBuffer(trackUrl.value);
    if (seq !== loadSeq) return;
    buffer.value = loaded;
  } catch {
    if (seq !== loadSeq) return;
    buffer.value = undefined;
    waveformError.value = '整轨解码失败，可按片段试听。';
  } finally {
    if (seq === loadSeq) waveformLoading.value = false;
  }
}

function describeLoadError(e: unknown) {
  const message = e instanceof Error ? e.message : '';
  if (!message || /failed to fetch|network|load failed/i.test(message)) return '网络异常，校对数据加载失败。';
  return '校对数据加载失败：' + message;
}

async function loadReview() {
  stop();
  const seq = ++loadSeq;
  loading.value = true;
  loadError.value = '';
  error.value = '';
  notice.value = '';
  waveformError.value = '';
  waveformLoading.value = false;
  buffer.value = undefined;
  saved.value = undefined;
  review.value = undefined;
  index.value = 0;
  cursor.value = 0;
  confirmStop.value = false;
  revokeStop.value = false;
  editing.value = false;
  try {
    const data = await apiRequest<ListeningReview>(reviewUrl.value);
    if (seq !== loadSeq) return;
    if (!data || !Array.isArray(data.segments)) throw new Error('校对数据为空');
    load(data);
  } catch (e) {
    if (seq !== loadSeq) return;
    review.value = undefined;
    saved.value = undefined;
    loadError.value = describeLoadError(e);
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

async function loadPaperOptions() {
  try {
    const data = await apiRequest<{ papers: OfficialPaperListItem[] }>('/api/official/papers');
    paperOptions.value = data.papers
      .filter((p) => inStudyScope(p))
      .filter((p) => (p.listeningSegments?.length ?? 0) > 0)
      .map((p) => ({ paperId: p.paperId, label: p.label }));
  } catch {
    paperOptions.value = [];
  }
}

function changePaper(event: Event) {
  const select = event.target as HTMLSelectElement;
  const next = select.value;
  if (busy.value || next === props.paperId) {
    select.value = props.paperId;
    return;
  }
  if (dirty.value) {
    if (!window.confirm('换卷将放弃未保存的时间调整，继续吗？')) {
      select.value = props.paperId;
      return;
    }
    if (saved.value) reset();
  }
  void router.push('/workbench/' + next + '/listening');
}

onMounted(() => {
  void loadPaperOptions();
  void loadReview();
});
watch(
  () => props.paperId,
  () => void loadReview(),
);
function warnBeforeUnload(e: BeforeUnloadEvent) {
  if (dirty.value) {
    e.preventDefault();
    e.returnValue = '';
  }
}
window.addEventListener('beforeunload', warnBeforeUnload);
onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', warnBeforeUnload);
  stop();
  player.dispose();
});

const linkEdges = ref(true);
type Edge = keyof TimeRange;
function adjust(key: Edge, value: number, whole = false) {
  const s = segment.value!;
  const c = whole ? (key === 'startMs' ? s.cues[0] : s.cues.at(-1)!) : cue.value!;
  const start = key === 'startMs';
  const prev = s.cues[s.cues.indexOf(c) + (start ? -1 : 1)];
  const other = start ? 'endMs' : 'startMs';
  const tied = linkEdges.value && prev && prev[other] === c[key];
  const outer = !prev && linkEdges.value && c[key] === s[key];
  const baseline = saved.value!.segments[index.value][key];
  const neighbor = saved.value!.segments[index.value + (start ? -1 : 1)];
  const adjacent = start ? neighbor?.cues.at(-1) : neighbor?.cues[0];
  let limit = start ? 0 : review.value!.durationMs;
  if (!whole && !outer) limit = prev ? (tied ? prev[key] + (start ? 1 : -1) : prev[other]) : s[key];
  else if (neighbor)
    limit =
      linkEdges.value && !neighbor.blocked && neighbor[other] === baseline && adjacent
        ? adjacent[other] === baseline
          ? adjacent[key] + (start ? 1 : -1)
          : adjacent[other]
        : neighbor[other];
  const inside = whole && !outer ? c[key] : c[other] + (start ? -1 : 1);
  const next = Math.min(Math.max(Math.round(value), start ? limit : inside), start ? inside : limit);
  if (whole || outer) s[key] = next;
  if (!whole || outer) c[key] = next;
  if (tied && !whole) prev[other] = next;
  change();
}
const linkedSegments = computed(() => {
  if (!linkEdges.value || !saved.value || !segment.value) return [];
  const original = saved.value;
  const i = index.value;
  return (['startMs', 'endMs'] as const).flatMap((key) => {
    const start = key === 'startMs';
    const n = original.segments[i + (start ? -1 : 1)];
    const edge = original.segments[i][key];
    return n && n[start ? 'endMs' : 'startMs'] === edge && segment.value![key] !== edge
      ? [n.id.split('-').at(-1)]
      : [];
  });
});
onBeforeRouteLeave(() => !dirty.value || window.confirm('离开将放弃未保存的时间调整，继续吗？'));
onBeforeRouteUpdate((to) => {
  const next = String(to.params.paperId ?? '');
  return next === props.paperId || !dirty.value || window.confirm('换卷将放弃未保存的时间调整，继续吗？');
});
function selectSegment(i: number) {
  if (dirty.value || busy.value) return;
  confirmStop.value = false;
  revokeStop.value = false;
  index.value = i;
  cursor.value = 0;
  notice.value = '';
  error.value = '';
}
function change() {
  stop();
  editing.value = false;
  notice.value = '';
}
function reset() {
  load(saved.value!);
  error.value = '';
}
watch([cursor, index], stop);

// Prioritize boundaries with continuous sound. This is a listening aid, never a review verdict.
const candidates = computed(() => {
  const b = buffer.value;
  if (!b || !segment.value) return [];
  const samples = b.getChannelData(0);
  const rms = (ms: number) => {
    const start = Math.round((ms * b.sampleRate) / 1000);
    const n = Math.round(b.sampleRate * 0.025);
    let energy = 0;
    for (let i = start; i < start + n; i++) energy += (samples[i] ?? 0) ** 2;
    return Math.sqrt(energy / n);
  };
  return segment.value.cues.flatMap((c, i) =>
    c.kind === 'utterance' && [-50, -25, 0, 25].every((dt) => rms(c.endMs + dt) > 300 / 32768) ? [i] : [],
  );
});

watch(
  [buffer, canvas, cue, bounds, paperDark],
  () => {
    const b = buffer.value;
    const ctx = canvas.value?.getContext('2d');
    if (!b || !ctx || !cue.value) return;
    const style = getComputedStyle(ctx.canvas);
    const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
    const regionFill = token('--evidence-bg', '#faf0c8');
    const waveActive = token('--paper-ink-soft', '#4a4741');
    const waveIdle = token('--paper-muted', '#7a756b');
    const edgeColor = token('--paper-ink', '#1c1b19');
    const { width, height } = ctx.canvas;
    const { startMs, endMs } = bounds.value;
    const x = (ms: number) => (width * (ms - startMs)) / (endMs - startMs);
    ctx.clearRect(0, 0, width, height);
    if (endMs <= startMs) return;
    const left = x(cue.value.startMs),
      right = x(cue.value.endMs);
    ctx.fillStyle = regionFill;
    ctx.fillRect(left, 0, right - left, height);
    const samples = b.getChannelData(0);
    const step = ((endMs - startMs) * b.sampleRate) / 1000 / width;
    const offset = (startMs * b.sampleRate) / 1000;
    for (let i = 0; i < width; i++) {
      let peak = 0;
      for (let j = Math.floor(offset + i * step); j < offset + (i + 1) * step; j++)
        peak = Math.max(peak, Math.abs(samples[j] ?? 0));
      ctx.fillStyle = i < left || i > right ? waveIdle : waveActive;
      const h = Math.min(height, Math.max(1, peak * height * 1.8));
      ctx.fillRect(i, (height - h) / 2, 1, h);
    }
    ctx.fillStyle = edgeColor;
    for (const edge of [left, right]) ctx.fillRect(edge, 0, 2, height);
  },
  { flush: 'post' },
);

async function save(verify: boolean) {
  const s = segment.value!;
  if (!editor.value.trim()) {
    error.value = '请填写校对人。';
    return;
  }
  if (
    verify &&
    !window.confirm('确认已逐句听校本段原声、问句及证据？' + (confirmStop.value ? ' 将同时确认停笔点。' : ''))
  )
    return;
  if (
    linkedSegments.value.length &&
    !window.confirm('移动共用边界会将相邻段 ' + linkedSegments.value.join('、') + ' 转为待复核，继续吗？')
  )
    return;
  if (last.value && revokeStop.value && !window.confirm('确认撤销已核准的停笔点？')) return;
  sessionStorage.setItem('reviewEditor', editor.value.trim());
  busy.value = true;
  error.value = '';
  try {
    const data = await apiRequest<ListeningReview>(reviewUrl.value, {
      method: 'PATCH',
      body: JSON.stringify({
        id: s.id,
        revision: review.value!.revision,
        editor: editor.value,
        linkEdges: linkEdges.value,
        revokeStop: last.value && revokeStop.value,
        verify,
        startMs: s.startMs,
        endMs: s.endMs,
        cues: s.cues.map(({ id, startMs, endMs }) => ({ id, startMs, endMs })),
        candidateMs: last.value ? stopMs.value : undefined,
        stopMs: last.value && verify && confirmStop.value ? stopMs.value : undefined,
      }),
    });
    load(data);
    notice.value = verify ? '已记录人工听校。' : '已保存草稿，本段待听校。';
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="page-shell review-shell">
    <section class="panel">
      <div class="review-head flex flex-wrap items-start justify-between gap-3">
        <div>
          <RouterLink to="/workbench" class="inline-flex min-h-11 items-center text-xs text-stone-500"
            >← 转录工作台</RouterLink
          >
          <h1 class="page-title mt-2">
            听力校对 <span class="text-sm font-normal text-stone-500">{{ paperId }}</span>
          </h1>
        </div>
        <label class="text-xs text-stone-500">
          换卷
          <select
            class="field mt-1 w-48 max-w-full"
            aria-label="换卷"
            :value="paperId"
            :disabled="busy || loading"
            @change="changePaper"
          >
            <option v-if="!paperOptions.some((p) => p.paperId === paperId)" :value="paperId">
              {{ paperId }}
            </option>
            <option v-for="p in paperOptions" :key="p.paperId" :value="p.paperId">{{ p.label }}</option>
          </select>
        </label>
      </div>
      <p v-if="review" class="page-note review-summary">
        已确认 {{ review.segments.filter((s) => s.verified).length }} / {{ review.segments.length }} 段 · 全长
        {{ formatClockMs(review.durationMs) }} · {{ review.stopMs ? '已确认停笔时间' : '停笔时间待确认' }}
      </p>
      <div v-if="review?.segments.length" class="review-segments mt-4 flex flex-wrap gap-2">
        <button
          v-for="(s, i) in review.segments"
          :key="s.id"
          class="btn-muted"
          :disabled="dirty || busy"
          :aria-pressed="i === index"
          @click="selectSegment(i)"
        >
          {{ s.id.split('-').at(-1) }} {{ s.verified ? '✓' : '' }}
        </button>
      </div>
    </section>
    <p v-if="loading" role="status" class="rounded-xl bg-stone-100 p-3 text-sm text-stone-600">
      正在加载校对数据…
    </p>
    <div
      v-if="loadError"
      role="alert"
      class="flex flex-wrap items-center gap-2 rounded-xl bg-red-50 p-3 text-sm text-red-800"
    >
      <span>{{ loadError }}</span>
      <button type="button" class="btn-muted" :disabled="loading" @click="loadReview">重试</button>
    </div>
    <p v-if="review && emptyReason" role="status" class="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
      {{ emptyReason }}
    </p>
    <p v-if="error" role="alert" class="rounded-xl bg-red-50 p-3 text-sm text-red-800">{{ error }}</p>
    <audio ref="clipAudio" class="hidden" preload="metadata"></audio>
    <div
      v-if="review && segment && cue"
      class="grid items-start gap-4 lg:grid-cols-[minmax(280px,2fr)_minmax(0,3fr)]"
    >
      <section class="panel max-h-[42vh] overflow-auto lg:max-h-[calc(100dvh-15rem)] max-lg:order-last">
        <header class="sticky -top-5 z-10 -mt-5 mb-2 bg-paper py-3">
          <h2 class="font-semibold">逐句核对 · {{ segment.cues.length }} 条</h2>
          <p class="page-note">
            {{
              buffer
                ? '橙点表示边界附近有连续声音，建议试听。'
                : '加载整轨波形后可标记连续声音边界；未加载时按片段试听。'
            }}
          </p>
          <button
            v-if="candidates.length"
            class="btn-muted mt-2"
            @click="cursor = candidates.find((i) => i > cursor) ?? candidates[0]"
          >
            下一处建议试听 · {{ candidates.length }}
          </button>
        </header>
        <button
          v-for="(c, i) in segment.cues"
          :key="c.id"
          class="block w-full rounded-xl p-3 text-left text-sm hover:bg-stone-100 aria-pressed:bg-stone-100"
          :aria-pressed="cursor === i"
          @click="cursor = i"
        >
          <span class="text-xs text-stone-500"
            >{{ formatClockMs(c.startMs) }} · {{ kinds[c.kind] }}
            <span v-if="c.evidenceFor.length" class="text-stone-700">
              · 第 {{ c.evidenceFor.join('、') }} 题证据</span
            >
            <span v-if="candidates.includes(i)" class="text-amber-600"> ●</span>
          </span>
          <span class="mt-1 line-clamp-2">{{ c.text || '答题留白' }}</span>
        </button>
      </section>
      <section class="panel min-w-0 space-y-4">
        <div class="flex items-center justify-between">
          <b>{{ kinds[cue.kind] }} · {{ cursor + 1 }} / {{ segment.cues.length }}</b>
          <div class="flex gap-2">
            <PaperIconBtn label="上一条" :disabled="!cursor" @click="cursor--">
              <ChevronLeft />
            </PaperIconBtn>
            <PaperIconBtn
              label="下一条"
              :disabled="cursor === segment.cues.length - 1"
              @click="cursor++"
            >
              <ChevronRight />
            </PaperIconBtn>
          </div>
        </div>
        <p class="paper-serif text-lg leading-7">{{ cue.text || '答题留白' }}</p>
        <div class="overflow-hidden rounded-xl bg-stone-100">
          <canvas
            v-if="buffer"
            ref="canvas"
            width="1200"
            height="230"
            class="w-full"
            aria-label="高亮区域为当前字幕，左右各显示最多 1.2 秒原声"
          ></canvas>
          <div v-else class="flex flex-wrap items-center gap-2 p-3 text-sm text-stone-600">
            <span>{{ waveformLoading ? '正在加载整轨波形…' : waveformError || '整轨波形按需加载。' }}</span>
            <button type="button" class="btn-muted" :disabled="waveformLoading" @click="loadWaveform">
              {{ waveformLoading ? '加载中…' : waveformError ? '重新加载波形' : '加载整轨波形' }}
            </button>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <PaperIconBtn
            :label="playing ? '停止' : '试听本句'"
            :active="playing"
            @click="playing ? stop() : play(cue)"
          >
            <component :is="playing ? Square : Play" />
          </PaperIconBtn>
          <button class="btn-muted" @click="play(bounds)">含前后 1.2 秒</button>
          <button class="btn-muted" @click="play(segment)">试听本段</button>
        </div>
        <fieldset :disabled="busy || segment.blocked" class="space-y-4 border-t border-stone-200 pt-4">
          <label class="flex gap-2 text-sm"
            ><input type="checkbox" v-model="linkEdges" :disabled="dirty" />联动相接的字幕和分段边界</label
          >
          <p v-if="linkedSegments.length" class="text-sm text-amber-800">
            相邻段 {{ linkedSegments.join('、') }} 将同步调整并转为待复核。
          </p>
          <div class="grid gap-3 sm:grid-cols-2">
            <div v-for="key in ['startMs', 'endMs'] as const" :key="key">
              <label class="text-xs font-semibold"
                >字幕{{ key === 'startMs' ? '起点' : '终点' }}（毫秒）
                <TimeField
                  class="mt-1 w-full"
                  :ms="cue[key]"
                  @editing="editing = $event"
                  @commit="adjust(key, $event)"
                />
              </label>
              <div class="mt-2 flex gap-1">
                <button
                  v-for="delta in [-100, -10, 10, 100]"
                  :key="delta"
                  class="btn-muted grow !px-1"
                  @click="adjust(key, cue[key] + delta)"
                >
                  {{ delta > 0 ? '+' : '' }}{{ delta }}
                </button>
              </div>
            </div>
          </div>
          <details>
            <summary class="cursor-pointer text-sm font-medium">
              整段范围 · {{ segment.startMs }} – {{ segment.endMs }} ms
            </summary>
            <div class="mt-2 flex gap-2">
              <TimeField
                v-for="key in ['startMs', 'endMs'] as const"
                :key="key"
                class="min-w-0"
                :ms="segment[key]"
                :aria-label="key === 'startMs' ? '段起点' : '段终点'"
                @editing="editing = $event"
                @commit="adjust(key, $event, true)"
              />
            </div>
          </details>
          <div v-if="last" class="space-y-2 rounded-xl bg-stone-50 p-3 text-sm">
            <button
              class="btn-muted"
              @click="
                play({ startMs: Math.max(0, stopMs - 4500), endMs: Math.min(review.durationMs, stopMs + 1000) })
              "
            >
              试听收尾提示
            </button>
            <label class="block"
              >候选停笔点（毫秒）
              <TimeField
                class="w-32"
                :ms="stopMs"
                @editing="editing = $event"
                @commit="
                  stopMs = Math.max(1, Math.min(review.durationMs, $event));
                  change();
                "
            /></label>
            <label
              ><input type="checkbox" v-model="confirmStop" :disabled="revokeStop" />
              已听校停笔点，随本段一起确认</label
            >
            <label v-if="review.stopMs" class="block"
              ><input type="checkbox" v-model="revokeStop" :disabled="confirmStop" @change="change" />
              撤销已确认的停笔点</label
            >
            <p class="page-note">保存草稿或重审会保留原停笔点。调整停笔点后请重新确认或撤销。</p>
          </div>
          <input v-model="editor" class="field w-full" aria-label="校对人" placeholder="校对人" />
          <div class="flex flex-wrap gap-2 py-2">
            <button class="btn-muted" :disabled="!dirty" @click="reset">放弃修改</button>
            <button class="btn-muted" :disabled="!dirty" @click="save(false)">保存草稿</button>
            <button class="btn-primary" @click="save(true)">确认本段听校</button>
          </div>
          <p class="page-note">
            {{
              dirty
                ? '有未保存的调整，请先保存或放弃。'
                : notice || (segment.verified ? '本段已人工确认。' : '本段待人工听校。')
            }}
          </p>
        </fieldset>
        <details v-if="review.history.length" class="text-xs text-stone-600">
          <summary class="cursor-pointer">最近校对记录</summary>
          <p v-for="h in review.history" :key="h.date" class="mt-2">
            {{ new Date(h.date).toLocaleString() }} · {{ h.editor }} · {{ h.reason }}
          </p>
        </details>
      </section>
    </div>
  </div>
</template>

<style scoped>
@media (min-width: 1024px) {
  .review-shell > section:first-child {
    padding-block: 0.75rem;
  }
  .review-head {
    align-items: center;
  }
  .review-head h1 {
    margin: 0;
  }
  .review-summary {
    margin: 0.5rem 0 0;
  }
}
</style>
