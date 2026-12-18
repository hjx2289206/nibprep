<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { BookMarked, BarChart3 } from 'lucide-vue-next';
import { learningLabel } from '../../learningLabels';
import { apiRequest } from '../../api/client';

interface VocabEntry {
  vocabId: string;
  lemma: string;
  phonetic: string;
  pos: string;
  meaningZh: string;
  contexts: Array<{
    contextId: string;
    surfaceForm: string;
    sentence: string;
    paperId: string;
    itemId: string;
    materialId?: string;
    segmentId?: string;
    audioTimeMs: number | null;
  }>;
}

interface SkillSnap {
  exam: string;
  skillId: string;
  independentCorrect: number;
  independentTotal: number;
  distinctMaterials: number;
  status: string;
  confirmedErrorTags: string[];
}

const router = useRouter();
function examLabel(exam: string) {
  return exam === 'CET4' ? '四级' : exam;
}
function isParagraphMatching(ctx: VocabEntry['contexts'][number]) {
  if (ctx.materialId && /-B(?:$|[-|])/i.test(ctx.materialId)) return true;
  const no = Number(ctx.itemId.split('-').at(-1));
  return Number.isFinite(no) && no >= 36 && no <= 45;
}
function returnTo(ctx: VocabEntry['contexts'][number]) {
  const listening = !!ctx.segmentId || ctx.audioTimeMs != null || ctx.paperId.startsWith('FIXTURE-LISTENING');
  const part = ctx.segmentId ?? ctx.materialId;
  const fixture = part ? ctx.paperId + '|' + part : ctx.paperId;
  const path = listening ? '/listening' : isParagraphMatching(ctx) ? '/matching' : '/practice';
  router.push({
    path,
    query: { fixture, item: ctx.itemId, ms: ctx.audioTimeMs ?? undefined },
  });
}

const demo = ref(false);
const examples = ref<VocabEntry[]>([]);
const vocab = ref<VocabEntry[]>([]);
const skills = ref<SkillSnap[]>([]);

onMounted(async () => {
  const [v, s, d] = await Promise.all([
    apiRequest<{ entries: VocabEntry[] }>('/api/vocab?exam=CET4'),
    apiRequest<{ skills: SkillSnap[] }>('/api/learning/skills?exam=CET4'),
    apiRequest<{ entries: VocabEntry[] }>('/api/vocab?scope=demo'),
  ]);
  examples.value = d.entries;
  vocab.value = v.entries;
  skills.value = s.skills;
});
</script>

<template>
  <div class="review-vocab-panel" data-review-vocab>
    <section class="panel">
      <div class="mb-4 flex items-center gap-2 font-bold text-stone-900">
        <BookMarked class="h-5 w-5 text-stone-500" />
        <span>{{ demo ? '示例收藏' : '四级单词本' }}</span>
        <button v-if="examples.length" class="btn-muted ml-auto" @click="demo = !demo">
          {{ demo ? '返回单词本' : '查看示例收藏' }}
        </button>
      </div>

      <p v-if="demo" class="page-note mb-3">包含旧版示例记录；新增示例仅本次访问有效。</p>
      <div v-if="!demo && !vocab.length" class="rounded-xl bg-paper p-6 text-center text-sm text-stone-500">
        暂无收藏单词。阅读时点击英文词即可收藏。
      </div>

      <div v-else class="grid gap-3 lg:grid-cols-2">
        <div
          v-for="entry in demo ? examples : vocab"
          :key="entry.vocabId"
          class="rounded-xl border border-stone-200 bg-paper p-4"
        >
          <div class="flex flex-wrap items-baseline justify-between gap-2">
            <div class="min-w-0">
              <span class="text-base font-bold text-stone-900">{{ entry.lemma }}</span>
              <span class="ml-2 text-xs text-stone-500">{{ entry.phonetic }}</span>
              <span class="ml-2 rounded bg-stone-200 px-1.5 py-0.5 text-[11px] text-stone-700">{{
                entry.pos
              }}</span>
            </div>
            <span class="text-xs text-stone-600">{{ entry.contexts.length }} 处语境</span>
          </div>
          <p class="mt-1 text-sm text-stone-700">{{ entry.meaningZh }}</p>
          <div class="mt-3 space-y-1.5">
            <div v-for="ctx in entry.contexts" :key="ctx.contextId" class="rounded-lg bg-paper p-2.5 text-xs">
              <p class="paper-serif text-stone-800">{{ ctx.sentence }}</p>
              <div class="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-500">
                <span>{{ ctx.audioTimeMs != null ? '听力原句' : '阅读原句' }}</span>
                <button type="button" class="font-medium text-stone-700 underline" @click="returnTo(ctx)">
                  回跳原卷
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <section class="panel">
      <div class="mb-4 flex items-center gap-2 font-bold text-stone-900">
        <BarChart3 class="h-5 w-5 text-stone-500" />
        <span>能力记录</span>
      </div>

      <div v-if="skills.length === 0" class="rounded-xl bg-paper p-6 text-center text-sm text-stone-500">
        完成一次核对后生成记录。
      </div>

      <div v-else class="grid gap-3 lg:grid-cols-3">
        <div
          v-for="s in skills"
          :key="`${s.exam}-${s.skillId}`"
          class="rounded-xl border border-stone-200 bg-paper p-4 text-sm"
        >
          <div class="font-semibold text-stone-900">{{ learningLabel(s.skillId) }}</div>
          <div class="mt-1 text-xs text-stone-500">{{ examLabel(s.exam) }} · {{ learningLabel(s.status) }}</div>
          <div class="mt-2 text-xs text-stone-700">
            首答正确 {{ s.independentCorrect }} / {{ s.independentTotal }} · {{ s.distinctMaterials }} 篇
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
