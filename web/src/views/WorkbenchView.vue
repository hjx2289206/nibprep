<script setup lang="ts">
import { useOfficialCatalog } from '../api/useOfficialCatalog';
import { computed, onMounted, ref } from 'vue';
import { CheckCircle2, ClipboardCheck, FileWarning } from 'lucide-vue-next';
import { apiRequest } from '../api/client';

const { papers } = useOfficialCatalog();

interface PaperRow {
  paperId: string;
  exam: string;
  examYear: number;
  actualExamDate: string;
  month: number | null;
  variant: number | null;
  sourceIndex: string;
  sourceConfirmed: boolean;
  currentPaperVersion: string;
  examPublishable: boolean;
  totalItems: number;
  transcribedItems: number;
  reviewedItems: number;
  publishableItems: number;
  priorityAudioItems: number;
  blockedItems: number;
}

interface SummaryRes {
  scope: string;
  totals: {
    paperCount: number;
    positionCount: number;
    transcribedCount: number;
    reviewedCount: number;
    publishableCount: number;
    priorityAudioVerifyCount: number;
    examReadyPapers: number;
  };
  countsByType: Array<{ type: string; count: number; publishable_count: number }>;
  papers: PaperRow[];
}

interface PaperDetailRes {
  paper: Record<string, unknown>;
  materials: Array<Record<string, unknown>>;
  items: Array<Record<string, unknown>>;
}

interface ValidationRes {
  paperId: string;
  totalItems: number;
  publishableItems: number;
  fullAudioReady: boolean;
  examPublishable: boolean;
  gaps: {
    missingTranscriptCount: number;
    missingKeyOrRubricCount: number;
    missingEvidenceCount: number;
    missingAiReviewCount: number;
    unverifiedAudioCount: number;
    blockedItems: string[];
  };
}

type ReviewStatus = '可校对' | '待分段' | '待配对' | '未登记';
const statusClass: Record<ReviewStatus, string> = {
  可校对: 'bg-stone-100 text-stone-900',
  待分段: 'bg-stone-100 text-stone-700',
  待配对: 'bg-amber-100 text-amber-900',
  未登记: 'bg-stone-100 text-stone-500',
};

const summary = ref<SummaryRes | null>(null);
const selectedPaperId = ref<string | null>(null);
const paperDetail = ref<PaperDetailRes | null>(null);
const validationReport = ref<ValidationRes | null>(null);
const loading = ref(true);
const loadError = ref('');
const detailLoading = ref(false);
const detailError = ref('');
const previewPaperId = ref<string | null>(null);
const catalogById = computed(() => new Map(papers.value.map((p) => [p.paperId, p])));
const selectedRow = computed(() => summary.value?.papers.find((p) => p.paperId === selectedPaperId.value));

function paperStatus(row: Pick<PaperRow, 'paperId' | 'priorityAudioItems'>): ReviewStatus {
  const cat = catalogById.value.get(row.paperId);
  if ((cat?.listeningSegments?.length ?? 0) > 0) return '可校对';
  if (cat?.audioAvailable) return '待分段';
  if (row.priorityAudioItems > 0) return '待配对';
  return '未登记';
}
function localAudioAvailable(paperId: string) {
  return Boolean(catalogById.value.get(paperId)?.hasLocalAudio);
}
function statusHint(row: Pick<PaperRow, 'paperId' | 'priorityAudioItems'>) {
  const status = paperStatus(row);
  if (status === '可校对') return '音频与分段已登记，可进入听校。';
  if (status === '待分段') return '音频已登记，待完成分段。';
  if (status === '待配对') return '与第二套共用，选项顺序待核对。';
  return localAudioAvailable(row.paperId) ? '未登记，仅可试听原轨，不可校对。' : '未登记，本地暂无原轨。';
}

async function loadSummary() {
  loading.value = true;
  loadError.value = '';
  try {
    summary.value = await apiRequest<SummaryRes>('/api/workbench/summary?exam=CET4');
    if (summary.value.papers.length > 0 && !selectedPaperId.value) {
      await selectPaper(summary.value.papers[0].paperId);
    }
  } catch (e) {
    loadError.value = '工作台数据加载失败：' + ((e as Error).message || '请稍后重试');
  } finally {
    loading.value = false;
  }
}

onMounted(loadSummary);

async function selectPaper(paperId: string) {
  selectedPaperId.value = paperId;
  validationReport.value = null;
  detailError.value = '';
  detailLoading.value = true;
  paperDetail.value = null;
  try {
    paperDetail.value = await apiRequest<PaperDetailRes>(`/api/workbench/papers/${paperId}`);
  } catch (e) {
    detailError.value = '试卷详情加载失败：' + ((e as Error).message || '请稍后重试');
  } finally {
    detailLoading.value = false;
  }
}

async function runValidate() {
  if (!selectedPaperId.value) return;
  detailError.value = '';
  try {
    validationReport.value = await apiRequest<ValidationRes>(
      `/api/papers/${selectedPaperId.value}/validate`,
      { method: 'POST' },
    );
  } catch (e) {
    detailError.value = '校验失败：' + ((e as Error).message || '请稍后重试');
  }
}
</script>

<template>
  <div class="page-shell">
    <div class="panel">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 class="page-title">2025 转录工作台</h1>
          <p class="page-note">四级 6 套试卷的音频登记、分段与校对状态。</p>
        </div>
        <div v-if="summary" class="flex flex-wrap gap-2 text-xs">
          <span class="rounded-lg bg-stone-100 px-3 py-1.5 font-semibold text-stone-800">
            {{ summary.totals.paperCount }} 套卷
          </span>
          <span class="rounded-lg bg-stone-100 px-3 py-1.5 font-semibold text-stone-800">
            {{ summary.totals.positionCount }} 作答位置
          </span>
          <span class="rounded-lg bg-amber-100 px-3 py-1.5 font-semibold text-amber-900">
            待配对听力：{{ summary.totals.priorityAudioVerifyCount }}
          </span>
          <span class="rounded-lg bg-stone-100 px-3 py-1.5 font-semibold text-stone-900">
            可模考卷数：{{ summary.totals.examReadyPapers }}
          </span>
        </div>
      </div>
      <p v-if="loading" role="status" class="page-note mt-3">正在加载工作台数据…</p>
      <div
        v-if="loadError"
        role="alert"
        class="mt-3 flex flex-wrap items-center gap-2 rounded-xl bg-red-50 p-3 text-sm text-red-800"
      >
        <span>{{ loadError }}</span>
        <button type="button" class="btn-muted" :disabled="loading" @click="loadSummary">重试</button>
      </div>
    </div>

    <div v-if="summary" class="grid gap-4 lg:grid-cols-12">
      <!-- Left: 6 CET4 Papers List -->
      <div class="space-y-2 lg:col-span-5">
        <div
          v-for="p in summary.papers"
          :key="p.paperId"
          :data-paper-id="p.paperId"
          class="rounded-xl border p-3.5 transition-colors"
              :class="
                selectedPaperId === p.paperId
                  ? 'border-stone-900 bg-stone-100'
                  : 'border-stone-200 bg-paper hover:bg-stone-50'
              "
        >
          <button type="button" class="w-full text-left" @click="selectPaper(p.paperId)">
            <div class="flex items-center justify-between gap-2">
              <span class="font-semibold text-stone-900">{{ p.paperId }}</span>
              <span class="rounded px-1.5 py-0.5 text-[11px] font-medium" :class="statusClass[paperStatus(p)]">
                {{ paperStatus(p) }}
              </span>
            </div>
            <div class="mt-1.5 flex flex-wrap gap-2 text-[11px] text-stone-600">
              <span>位置 {{ p.totalItems }}</span>
              <span>已转录 {{ p.transcribedItems }}</span>
              <span>可练 {{ p.publishableItems }}</span>
              <span v-if="p.priorityAudioItems > 0" class="font-medium text-amber-700">
                待配对听力 {{ p.priorityAudioItems }}
              </span>
            </div>
          </button>
          <div class="mt-2 flex flex-wrap items-center gap-2">
            <RouterLink
              v-if="paperStatus(p) === '可校对'"
              class="btn-primary"
              :to="`/workbench/${p.paperId}/listening`"
            >
              听力校对 · {{ catalogById.get(p.paperId)?.label ?? p.paperId }}
            </RouterLink>
            <template v-else-if="paperStatus(p) === '未登记' && localAudioAvailable(p.paperId)">
              <button
                type="button"
                class="btn-muted"
                @click="previewPaperId = previewPaperId === p.paperId ? null : p.paperId"
              >
                {{ previewPaperId === p.paperId ? '收起试听' : '试听原轨' }}
              </button>
              <span class="text-[11px] text-stone-500">未登记，仅可试听，不可校对</span>
            </template>
            <span v-else class="text-[11px] text-stone-500">{{ statusHint(p) }}</span>
          </div>
          <audio
            v-if="previewPaperId === p.paperId"
            class="mt-2 w-full"
            controls
            preload="none"
            :src="'/api/official/audio/' + encodeURIComponent(p.paperId)"
            :aria-label="`试听原轨 ${p.paperId}`"
          ></audio>
        </div>
      </div>

      <!-- Right: Paper Detail + Ordered Items + Validation -->
      <div class="space-y-4 lg:col-span-7">
        <p v-if="detailLoading" role="status" class="panel text-sm text-stone-600">正在加载试卷详情…</p>
        <div
          v-if="detailError"
          role="alert"
          class="rounded-xl bg-red-50 p-3 text-sm text-red-800"
        >
          {{ detailError }}
        </div>
        <div v-if="paperDetail" class="panel">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div class="flex flex-wrap items-center gap-2">
                <h2 class="text-lg font-bold text-stone-900">{{ paperDetail.paper.paper_id }}</h2>
                <span
                  v-if="selectedRow"
                  class="rounded px-1.5 py-0.5 text-[11px] font-medium"
                  :class="statusClass[paperStatus(selectedRow)]"
                >
                  {{ paperStatus(selectedRow) }}
                </span>
              </div>
              <p class="text-xs text-stone-500">
                版本：{{ paperDetail.paper.current_paper_version }} · 实考日期：{{ paperDetail.paper.actual_exam_date }}
              </p>
              <p v-if="selectedRow" class="mt-1 text-xs text-stone-500">{{ statusHint(selectedRow) }}</p>
            </div>
            <button type="button" class="btn-primary" @click="runValidate">
              <ClipboardCheck class="h-4 w-4" />
              执行发布前校验
            </button>
          </div>

          <div
            v-if="validationReport"
            class="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-950"
          >
            <div class="flex items-center gap-1.5 font-semibold">
              <CheckCircle2 v-if="validationReport.examPublishable" class="h-4 w-4 text-emerald-600" />
              <FileWarning v-else class="h-4 w-4 text-amber-600" />
              <span>
                {{ validationReport.examPublishable ? '已通过整卷模考校验' : '尚未满足发布条件（缺口如下）' }}
              </span>
            </div>
            <div class="mt-2 grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              <div>待转录：{{ validationReport.gaps.missingTranscriptCount }}</div>
              <div>待核答案/量表：{{ validationReport.gaps.missingKeyOrRubricCount }}</div>
              <div>待核证据：{{ validationReport.gaps.missingEvidenceCount }}</div>
              <div>待审 AI 教学：{{ validationReport.gaps.missingAiReviewCount }}</div>
              <div>待核音频：{{ validationReport.gaps.unverifiedAudioCount }}</div>
              <div>整轨就绪：{{ validationReport.fullAudioReady ? '是' : '否' }}</div>
            </div>
          </div>

          <div class="mt-4 max-h-[520px] overflow-auto rounded-xl border border-stone-200">
            <table class="w-full text-left text-xs">
              <thead class="sticky top-0 bg-stone-100 text-stone-600">
                <tr>
                  <th class="px-3 py-2">卷序</th>
                  <th class="px-3 py-2">item_id</th>
                  <th class="px-3 py-2">题型</th>
                  <th class="px-3 py-2">材料组</th>
                  <th class="px-3 py-2">音频配对</th>
                  <th class="px-3 py-2">状态</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-stone-100">
                <tr v-for="it in paperDetail.items" :key="String(it.item_id)" class="hover:bg-stone-50">
                  <td class="px-3 py-1.5 font-mono text-stone-500">{{ it.paper_order }}</td>
                  <td class="px-3 py-1.5 font-mono text-stone-800">{{ it.item_id }}</td>
                  <td class="px-3 py-1.5">{{ it.type }}</td>
                  <td class="px-3 py-1.5 font-mono text-[11px] text-stone-500">{{ it.section_material_id }}</td>
                  <td class="px-3 py-1.5">
                    <span
                      v-if="it.audio_mapping"
                      class="rounded px-1.5 py-0.5 text-[10px]"
                      :class="
                        it.audio_mapping === 'verify_shared_or_missing'
                          ? 'bg-amber-100 text-amber-900'
                          : 'bg-stone-100 text-stone-700'
                      "
                    >
                      {{ it.audio_mapping }}
                    </span>
                    <span v-else class="text-stone-300">-</span>
                  </td>
                  <td class="px-3 py-1.5 text-stone-500">{{ it.transcription_state }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
