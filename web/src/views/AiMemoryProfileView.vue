<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';
import {
  Archive,
  Brain,
  Check,
  Clock,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-vue-next';
import {
  createAiMemory,
  deleteAiMemory,
  getAiProfile,
  listAiMemories,
  resetAiMemories,
  updateAiMemory,
  type AiMemory,
  type AiProfileResponse,
} from '../api/ai';
import ThemeToggle from '../components/ThemeToggle.vue';
import SkillPreferences from '../components/SkillPreferences.vue';
import type { LearningStateResponse } from '@shared/learning/events';
import {
  clearLearningHistory,
  fetchLearningState,
  setLearningRecordingPaused,
} from '../composables/useLearningTracker';
import {
  epistemicStateLabel,
  formatLearningTime,
  learningDomainLabel,
  learningEventRoute,
  learningEventSummary,
  learningEventTypeLabel,
} from '../learningEvents';

const MEMORY_CATEGORIES: Array<{ value: AiMemory['category']; label: string }> = [
  { value: 'preference', label: '学习偏好' },
  { value: 'goal', label: '学习目标' },
  { value: 'weakness', label: '薄弱点' },
  { value: 'recurring_error', label: '反复出错' },
  { value: 'mastery', label: '已掌握' },
  { value: 'vocab_grammar_note', label: '词汇/语法笔记' },
  { value: 'uploaded_note_ref', label: '上传资料引用' },
];

const sourceLabels: Record<AiMemory['source'], string> = {
  user_explicit: '你主动设定',
  observed_event: '学习行为观测',
  ai_inferred: 'AI 推测 · 可驳回',
};

const aidLabels: Record<string, string> = {
  none: '无辅助独立作答',
  vocab_only: '仅查词',
  hint_1: '提示第 1 步',
  hint_2: '提示第 2 步',
  listening_snippet: '听力回听片段',
  revealed: '揭晓后订正',
  unanswered: '未作答',
};

const sampleLabels: Record<string, string> = {
  no_sample: '暂无样本',
  insufficient: '样本较少',
  preliminary: '初步趋势',
  stable: '样本较稳定',
};

const profile = ref<AiProfileResponse | null>(null);
const memories = ref<AiMemory[]>([]);
const statusFilter = ref<'all' | 'active' | 'archived' | 'rejected' | 'superseded'>('all');
const loading = ref(true);
const error = ref('');
const notice = ref('');
const addOpen = ref(false);
const addCategory = ref<AiMemory['category']>('preference');
const addStatement = ref('');
const addBusy = ref(false);
const addError = ref('');
const editingId = ref<string | null>(null);
const editStatement = ref('');
const editCategory = ref<AiMemory['category']>('preference');
const pendingDeleteId = ref<string | null>(null);
const resetConfirm = ref(false);
const busyId = ref('');
const learningState = ref<LearningStateResponse | null>(null);
const learningLoading = ref(true);
const learningError = ref('');
const learningBusy = ref(false);
const clearHistoryConfirm = ref(false);

const mastery = computed(() => profile.value?.dims.independentMastery ?? null);
const aid = computed(() => profile.value?.dims.aidDependency ?? null);
const retention = computed(() => profile.value?.dims.memoryRetention ?? null);
const transfer = computed(() => profile.value?.dims.crossMaterialTransfer ?? null);

function categoryLabel(category: AiMemory['category']): string {
  return MEMORY_CATEGORIES.find((item) => item.value === category)?.label ?? category;
}

function percentage(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  return `${Math.round(rate * 100)}%`;
}

function formatDate(value: string | null): string {
  if (!value) return '';
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return '';
  return new Date(parsed).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

function masteryGradeLabel(grade: string | null): string {
  if (grade === 'strong') return '稳定掌握';
  if (grade === 'developing') return '发展中';
  if (grade === 'needs_support') return '需要支持';
  return '暂不下结论';
}

async function loadProfile() {
  try {
    profile.value = await getAiProfile();
  } catch (err) {
    error.value = err instanceof Error ? err.message : '学习画像加载失败';
  }
}

async function loadMemories() {
  try {
    memories.value = await listAiMemories(statusFilter.value);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '长期记忆加载失败';
  }
}

async function loadLearning() {
  learningLoading.value = true;
  learningError.value = '';
  try {
    learningState.value = await fetchLearningState();
  } catch (err) {
    learningError.value = err instanceof Error ? err.message : '学习记录加载失败';
  } finally {
    learningLoading.value = false;
  }
}

async function toggleRecording() {
  if (learningBusy.value || !learningState.value) return;
  const next = !learningState.value.recordingPaused;
  learningBusy.value = true;
  learningError.value = '';
  try {
    learningState.value = await setLearningRecordingPaused(next);
    notice.value = next
      ? '已暂停学习记录；新的行为不再采集，已有本地队列不会继续上传。'
      : '已恢复学习记录。';
  } catch (err) {
    learningError.value = err instanceof Error ? err.message : '更新记录开关失败';
  } finally {
    learningBusy.value = false;
  }
}

async function confirmClearHistory() {
  if (learningBusy.value) return;
  learningBusy.value = true;
  learningError.value = '';
  try {
    learningState.value = await clearLearningHistory();
    clearHistoryConfirm.value = false;
    notice.value = '已清空学习行为分析记录（不会删除作答、判分与训练进度）。';
    await loadProfile();
  } catch (err) {
    learningError.value = err instanceof Error ? err.message : '清空学习行为分析记录失败';
  } finally {
    learningBusy.value = false;
  }
}

function eventTime(event: LearningStateResponse['events'][number]): string {
  return formatLearningTime(event.occurredAtMs || Date.parse(event.receivedAt || ''));
}

async function loadAll() {
  loading.value = true;
  error.value = '';
  await Promise.all([loadProfile(), loadMemories(), loadLearning()]);
  loading.value = false;
}

async function changeFilter(next: typeof statusFilter.value) {
  statusFilter.value = next;
  notice.value = '';
  await loadMemories();
}

async function submitAdd() {
  const statement = addStatement.value.trim();
  if (!statement || addBusy.value) return;
  addBusy.value = true;
  addError.value = '';
  try {
    const res = await createAiMemory({
      category: addCategory.value,
      statement,
      source: 'user_explicit',
    });
    addStatement.value = '';
    addOpen.value = false;
    notice.value = res.deduplicated ? '已有相同记忆，已更新确认时间。' : '已保存这条记忆。';
    await loadMemories();
  } catch (err) {
    addError.value = err instanceof Error ? err.message : '保存记忆失败';
  } finally {
    addBusy.value = false;
  }
}

function beginEdit(memory: AiMemory) {
  editingId.value = memory.memoryId;
  editStatement.value = memory.statement;
  editCategory.value = memory.category;
  pendingDeleteId.value = null;
}

async function saveEdit(memory: AiMemory) {
  const statement = editStatement.value.trim();
  if (!statement) {
    error.value = '记忆内容不能为空。';
    return;
  }
  busyId.value = memory.memoryId;
  error.value = '';
  try {
    const updated = await updateAiMemory(memory.memoryId, {
      statement,
      category: editCategory.value,
    });
    memories.value = memories.value.map((item) => (item.memoryId === updated.memoryId ? updated : item));
    editingId.value = null;
    notice.value = '已更新这条记忆。';
  } catch (err) {
    error.value = err instanceof Error ? err.message : '更新记忆失败';
  } finally {
    busyId.value = '';
  }
}

async function setStatus(memory: AiMemory, status: 'active' | 'rejected' | 'archived') {
  busyId.value = memory.memoryId;
  error.value = '';
  try {
    const updated = await updateAiMemory(memory.memoryId, { status });
    memories.value = memories.value.map((item) => (item.memoryId === updated.memoryId ? updated : item));
    notice.value =
      status === 'rejected'
        ? '已驳回；AI 不会再次生成同义推测。'
        : status === 'archived'
          ? '已归档这条记忆。'
          : '已恢复为有效记忆。';
    if (statusFilter.value !== 'all' && updated.status !== statusFilter.value) {
      memories.value = memories.value.filter((item) => item.memoryId !== updated.memoryId);
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '更新状态失败';
  } finally {
    busyId.value = '';
  }
}

async function confirmDelete(memory: AiMemory) {
  busyId.value = memory.memoryId;
  error.value = '';
  try {
    await deleteAiMemory(memory.memoryId);
    memories.value = memories.value.filter((item) => item.memoryId !== memory.memoryId);
    pendingDeleteId.value = null;
    notice.value = '已删除该记忆，并清理相关会话摘要、索引与待执行任务。';
  } catch (err) {
    error.value = err instanceof Error ? err.message : '删除记忆失败';
  } finally {
    busyId.value = '';
  }
}

async function confirmReset() {
  busyId.value = '__reset__';
  error.value = '';
  try {
    const res = await resetAiMemories();
    resetConfirm.value = false;
    memories.value = [];
    notice.value = `已重置记忆${res.deletedCount ? `（${res.deletedCount} 条）` : ''}，相关摘要与缓存已失效。`;
  } catch (err) {
    error.value = err instanceof Error ? err.message : '重置记忆失败';
  } finally {
    busyId.value = '';
  }
}

onMounted(async () => {
  await loadAll();
});
</script>

<template>
  <div class="page-shell ai-profile-page" data-ai-profile-page>
    <header class="ai-profile-top panel">
      <div>
        <h1 class="ai-profile-title">学习档案与 AI 记忆</h1>
        <p class="ai-profile-subtitle">
          只来自你的真实作答与复习记录，不合成黑盒总分；AI 推测可随时纠正、归档、驳回或删除。
        </p>
      </div>
      <div class="ai-profile-top-actions">
        <ThemeToggle surface="paper" />
        <RouterLink to="/ai" class="btn-muted ai-profile-link">返回 AI 对话</RouterLink>
        <button type="button" class="btn-muted ai-profile-refresh" :disabled="loading" @click="loadAll">
          <RefreshCw class="ai-profile-icon" :class="{ 'ai-spin': loading }" aria-hidden="true" />
          刷新
        </button>
      </div>
    </header>

    <p v-if="error" class="ai-profile-error" role="alert">{{ error }}</p>
    <p v-if="notice" class="ai-profile-notice" role="status" data-ai-profile-notice>{{ notice }}</p>

    <div v-if="loading && !profile" class="panel ai-profile-loading" role="status">正在加载学习画像与记忆…</div>

    <template v-else>
      <section v-if="profile && mastery && aid && retention && transfer" class="ai-profile-grid" aria-label="四维学习画像" data-ai-profile-dims>
        <article class="panel ai-dim-card" data-profile-dim="independent-mastery">
          <header class="ai-dim-head">
            <span class="ai-dim-title">1 · 新题首次独立作答</span>
            <span class="ai-dim-sample">{{ sampleLabels[mastery.sampleLevel] ?? '样本状态' }}</span>
          </header>
          <div class="ai-dim-kpi">
            <strong>{{ mastery.k }}</strong>
            <span>/ {{ mastery.n }}</span>
            <em>{{ percentage(mastery.rate) }}</em>
          </div>
          <p v-if="mastery.wilson95" class="ai-dim-meta">
            估计范围：{{ percentage(mastery.wilson95.low) }} – {{ percentage(mastery.wilson95.high) }}（样本越多越窄）
          </p>
          <p v-else class="ai-dim-meta">样本较少，暂不估算范围。</p>
          <details class="ai-dim-note">
            <summary>查看统计依据</summary>
            仅统计首次独立作答（无辅助或仅查词）；复刷 {{ mastery.repeatPracticeIgnored }} 条不计入新证据。
            <template v-if="mastery.sampleLevel === 'stable'">当前判定：{{ masteryGradeLabel(mastery.grade) }}。</template>
            <template v-else>样本较少时不给强/弱结论。</template>
          </details>
        </article>

        <article class="panel ai-dim-card" data-profile-dim="aid-dependency">
          <header class="ai-dim-head">
            <span class="ai-dim-title">2 · 提示与查词使用</span>
            <span class="ai-dim-sample">{{ aid.totalFirstCompleted }} 条首次完成</span>
          </header>
          <ul class="ai-aid-list">
            <li v-for="item in aid.distribution" :key="item.aidType">
              <span>{{ aidLabels[item.aidType] ?? item.aidType }}</span>
              <span class="ai-aid-bar" aria-hidden="true">
                <i :style="{ width: `${Math.round(item.ratio * 100)}%` }"></i>
              </span>
              <span class="ai-aid-value">{{ item.count }} · {{ percentage(item.ratio) }}</span>
            </li>
          </ul>
          <p class="ai-dim-note">
            存疑作答 {{ aid.unsure.count }}/{{ aid.unsure.total }}（{{ percentage(aid.unsure.ratio) }}）。这里只如实展示辅助使用情况。
          </p>
        </article>

        <article class="panel ai-dim-card" data-profile-dim="memory-retention">
          <header class="ai-dim-head">
            <span class="ai-dim-title">3 · 单词记忆保持</span>
            <span class="ai-dim-sample">{{ sampleLabels[retention.sampleLevel] ?? '样本状态' }}</span>
          </header>
          <div class="ai-dim-kpi">
            <strong>{{ retention.knownCount }}</strong>
            <span>/ {{ retention.reviewedWords }} 已复习词</span>
            <em>{{ percentage(retention.recallRate) }}</em>
          </div>
          <p class="ai-dim-meta">
            词库追踪 {{ retention.trackedWords }} 词 · 认识 {{ retention.lastRating.known }} · 模糊 {{ retention.lastRating.hard }} · 不认识 {{ retention.lastRating.again }}
          </p>
          <p class="ai-dim-meta">
            记忆情况：从未忘 {{ retention.lapseDistribution.zero }} · 忘过 1 次 {{ retention.lapseDistribution.one }} · 忘过 2 次以上 {{ retention.lapseDistribution.twoPlus }}
          </p>
          <p class="ai-dim-note">背词与阅读分开统计，不相互抬高。</p>
        </article>

        <article class="panel ai-dim-card" data-profile-dim="cross-material-transfer">
          <header class="ai-dim-head">
            <span class="ai-dim-title">4 · 换一篇材料还能做对吗</span>
            <span class="ai-dim-sample">{{ sampleLabels[transfer.sampleLevel] ?? '样本状态' }}</span>
          </header>
          <div class="ai-dim-kpi">
            <strong>{{ transfer.qualifiedMaterials }}</strong>
            <span>/ {{ transfer.independentMaterials }} 篇达标（≥80%）</span>
          </div>
          <p class="ai-dim-meta">
            {{ transfer.stable ? '已在至少 2 篇独立材料验证。' : '需至少 2 篇不同独立材料达到标准，暂不标为稳定掌握。' }}
          </p>
          <ul v-if="transfer.perMaterial.length" class="ai-material-list">
            <li v-for="mat in transfer.perMaterial" :key="mat.materialKey">
              <span class="ai-material-key">{{ mat.materialKey }}</span>
              <span>{{ mat.k }}/{{ mat.n }} · {{ percentage(mat.accuracy) }}</span>
              <span class="ai-material-badge" :class="{ 'is-qualified': mat.qualified }">
                {{ mat.qualified ? '达标' : '待提升' }}
              </span>
            </li>
          </ul>
          <p class="ai-dim-note">同一篇里的多道题只算一次依据，共用听力段只计一次。</p>
        </article>
      </section>

      <section
        class="panel ai-memory-panel"
        aria-labelledby="learning-timeline-title"
        data-learning-privacy-panel
      >
        <header class="ai-memory-head">
          <div>
            <h2 id="learning-timeline-title" class="ai-memory-title">
              <Clock class="ai-profile-icon" aria-hidden="true" />
              最近学习记录与隐私
            </h2>
            <p class="ai-memory-subtitle">
              仅记录语义 ID 与聚合摘要（选项、有效思考秒数、回听次数等），不采集手写笔迹、截图或原文。可暂停记录，或清空学习行为分析记录（不会删除作答、判分与训练进度）。
            </p>
          </div>
          <div class="ai-memory-head-actions">
            <button
              type="button"
              class="btn-muted"
              data-learning-recording-toggle
              :disabled="learningBusy || !learningState"
              :aria-pressed="Boolean(learningState?.recordingPaused)"
              @click="toggleRecording"
            >
              <Play v-if="learningState?.recordingPaused" class="ai-profile-icon" aria-hidden="true" />
              <Pause v-else class="ai-profile-icon" aria-hidden="true" />
              {{ learningState?.recordingPaused ? '恢复记录' : '暂停记录' }}
            </button>
            <button
              v-if="!clearHistoryConfirm"
              type="button"
              class="btn-muted ai-memory-danger"
              data-learning-clear
              :disabled="learningBusy || !learningState"
              @click="clearHistoryConfirm = true"
            >
              <Trash2 class="ai-profile-icon" aria-hidden="true" />
              清空行为分析
            </button>
            <span v-else class="ai-memory-reset-confirm">
              清空学习行为分析记录（不会删除作答、判分与训练进度）
              <button
                type="button"
                class="btn-primary ai-memory-mini"
                data-learning-clear-confirm
                :disabled="learningBusy"
                @click="confirmClearHistory"
              >
                确认清空分析记录
              </button>
              <button type="button" class="btn-muted ai-memory-mini" @click="clearHistoryConfirm = false">
                取消
              </button>
            </span>
          </div>
        </header>

        <p v-if="learningError" class="ai-memory-error" role="alert" data-learning-error>{{ learningError }}</p>

        <p v-if="learningState?.recordingPaused" class="ai-profile-notice" data-learning-paused-banner>
          学习记录已暂停：新的学习行为不会被采集，已有本地队列也不会继续上传。
        </p>

        <div v-if="learningLoading && !learningState" class="ai-memory-empty">正在加载学习记录…</div>

        <template v-else-if="learningState">
          <div v-if="learningState.recentFocus.length" class="ai-learning-focus" data-learning-recent-focus>
            <span class="ai-memory-subtitle">最近焦点：</span>
            <RouterLink
              v-for="item in learningState.recentFocus.slice(0, 3)"
              :key="item.eventId"
              class="ai-memory-chip ai-learning-focus-link"
              :to="learningEventRoute(item)"
              :data-learning-focus-domain="item.domain"
            >
              {{ learningDomainLabel(item.domain) }} · {{ learningEventSummary(item) }}
            </RouterLink>
          </div>

          <div v-if="learningState.events.length === 0" class="ai-memory-empty" data-learning-timeline-empty>
            暂无学习记录。完成一次阅读、听力、单词或模考后，这里会出现时间线。
          </div>
          <ol v-else class="ai-memory-list" data-learning-timeline>
            <li
              v-for="event in learningState.events.slice(0, 30)"
              :key="event.eventId"
              class="ai-memory-item ai-learning-event"
              :data-learning-event="event.eventType"
              :data-learning-domain="event.domain"
              :data-learning-epistemic="event.epistemicState"
            >
              <div class="ai-memory-info">
                <div class="ai-memory-statement">
                  {{ learningDomainLabel(event.domain) }} · {{ learningEventTypeLabel(event.eventType) }}
                </div>
                <div class="ai-memory-meta">
                  <span v-if="learningEventSummary(event)" class="ai-learning-summary">
                    {{ learningEventSummary(event) }}
                  </span>
                  <span class="ai-memory-chip">{{ epistemicStateLabel(event.epistemicState) }}</span>
                  <span class="ai-memory-chip">{{ eventTime(event) }}</span>
                </div>
              </div>
            </li>
          </ol>
        </template>
      </section>

      <section class="panel ai-memory-panel" aria-labelledby="ai-memory-title" data-ai-memory-panel>
        <header class="ai-memory-head">
          <div>
            <h2 id="ai-memory-title" class="ai-memory-title">
              <Brain class="ai-profile-icon" aria-hidden="true" />
              已保存的长期记忆
            </h2>
            <p class="ai-memory-subtitle">
              可查看、修改、归档、驳回或删除。删除会递增记忆版本并使相关会话摘要、缓存、向量与在途任务失效。
            </p>
          </div>
          <div class="ai-memory-head-actions">
            <button type="button" class="btn-muted" data-ai-memory-add-toggle @click="addOpen = !addOpen">
              <Plus class="ai-profile-icon" aria-hidden="true" />
              手动添加
            </button>
            <button
              v-if="!resetConfirm"
              type="button"
              class="btn-muted ai-memory-reset-btn"
              data-ai-memory-reset
              @click="resetConfirm = true"
            >
              <RotateCcw class="ai-profile-icon" aria-hidden="true" />
              重置全部
            </button>
            <span v-else class="ai-memory-reset-confirm">
              确认清空全部记忆？
              <button
                type="button"
                class="btn-primary ai-memory-mini"
                data-ai-memory-reset-confirm
                :disabled="busyId === '__reset__'"
                @click="confirmReset"
              >
                确认重置
              </button>
              <button type="button" class="btn-muted ai-memory-mini" @click="resetConfirm = false">取消</button>
            </span>
          </div>
        </header>

        <form v-if="addOpen" class="ai-memory-add" data-ai-memory-add-form @submit.prevent="submitAdd">
          <label class="ai-memory-field">
            <span>分类</span>
            <select v-model="addCategory" class="field">
              <option v-for="cat in MEMORY_CATEGORIES" :key="cat.value" :value="cat.value">{{ cat.label }}</option>
            </select>
          </label>
          <label class="ai-memory-field ai-memory-field--grow">
            <span>记忆内容</span>
            <input
              v-model="addStatement"
              class="field"
              maxlength="500"
              placeholder="例如：讲阅读时优先用简明对比，不要整段翻译"
              aria-label="新记忆内容"
              data-ai-memory-input
            />
          </label>
          <button type="submit" class="btn-primary ai-memory-submit" :disabled="addBusy || !addStatement.trim()">
            <Check class="ai-profile-icon" aria-hidden="true" />
            {{ addBusy ? '保存中…' : '保存' }}
          </button>
          <p v-if="addError" class="ai-memory-error" role="alert">{{ addError }}</p>
        </form>

        <div class="ai-memory-tabs" role="group" aria-label="记忆状态筛选">
          <button
            v-for="tab in (['all', 'active', 'archived', 'rejected'] as const)"
            :key="tab"
            type="button"
            class="ai-memory-tab"
            :aria-pressed="statusFilter === tab"
            :data-ai-memory-filter="tab"
            @click="changeFilter(tab)"
          >
            {{ tab === 'all' ? '全部' : tab === 'active' ? '有效' : tab === 'archived' ? '已归档' : '已驳回' }}
          </button>
        </div>

        <div v-if="memories.length === 0" class="ai-memory-empty">
          当前筛选下没有记忆。AI 只有在被你明确要求“记住”或确认推测时才会保存低置信度记忆。
        </div>
        <ul v-else class="ai-memory-list">
          <li
            v-for="memory in memories"
            :key="memory.memoryId"
            class="ai-memory-item"
            :class="{ 'is-rejected': memory.status === 'rejected', 'is-archived': memory.status === 'archived' }"
            :data-ai-memory-id="memory.memoryId"
            :data-ai-memory-source="memory.source"
            :data-ai-memory-status="memory.status"
          >
            <template v-if="editingId === memory.memoryId">
              <div class="ai-memory-edit">
                <select v-model="editCategory" class="field ai-memory-edit-cat" aria-label="记忆分类">
                  <option v-for="cat in MEMORY_CATEGORIES" :key="cat.value" :value="cat.value">{{ cat.label }}</option>
                </select>
                <textarea
                  v-model="editStatement"
                  class="field ai-memory-edit-text"
                  rows="2"
                  maxlength="500"
                  aria-label="编辑记忆内容"
                  data-ai-memory-edit-input
                ></textarea>
                <div class="ai-memory-actions">
                  <button
                    type="button"
                    class="btn-primary ai-memory-mini"
                    data-ai-memory-edit-save
                    :disabled="busyId === memory.memoryId"
                    @click="saveEdit(memory)"
                  >
                    保存
                  </button>
                  <button type="button" class="btn-muted ai-memory-mini" @click="editingId = null">取消</button>
                </div>
              </div>
            </template>
            <template v-else-if="pendingDeleteId === memory.memoryId">
              <div class="ai-memory-delete-confirm">
                <span>删除后不可恢复，并会清理相关索引与摘要。确认删除？</span>
                <div class="ai-memory-actions">
                  <button
                    type="button"
                    class="btn-primary ai-memory-mini"
                    data-ai-memory-delete-confirm
                    :disabled="busyId === memory.memoryId"
                    @click="confirmDelete(memory)"
                  >
                    确认删除
                  </button>
                  <button type="button" class="btn-muted ai-memory-mini" @click="pendingDeleteId = null">取消</button>
                </div>
              </div>
            </template>
            <template v-else>
              <div class="ai-memory-info">
                <div class="ai-memory-statement">{{ memory.statement }}</div>
                <div class="ai-memory-meta">
                  <span class="ai-memory-chip">{{ categoryLabel(memory.category) }}</span>
                  <span class="ai-memory-chip" :class="`is-source-${memory.source}`">{{ sourceLabels[memory.source] }}</span>
                  <span class="ai-memory-chip">置信度 {{ Math.round(memory.confidence * 100) }}%</span>
                  <span v-if="memory.status !== 'active'" class="ai-memory-chip is-status">{{ memory.status === 'rejected' ? '已驳回' : memory.status === 'archived' ? '已归档' : memory.status }}</span>
                  <span v-if="memory.decayAt" class="ai-memory-chip">衰减 {{ formatDate(memory.decayAt) }}</span>
                  <span v-if="memory.hitCount > 0" class="ai-memory-chip">命中 {{ memory.hitCount }} 次</span>
                </div>
              </div>
              <div class="ai-memory-actions">
                <button
                  type="button"
                  class="btn-muted ai-memory-mini"
                  :disabled="busyId === memory.memoryId"
                  data-ai-memory-edit
                  @click="beginEdit(memory)"
                >
                  <Pencil class="ai-profile-icon" aria-hidden="true" />
                  编辑
                </button>
                <button
                  v-if="memory.status === 'active'"
                  type="button"
                  class="btn-muted ai-memory-mini"
                  :disabled="busyId === memory.memoryId"
                  data-ai-memory-archive
                  @click="setStatus(memory, 'archived')"
                >
                  <Archive class="ai-profile-icon" aria-hidden="true" />
                  归档
                </button>
                <button
                  v-else
                  type="button"
                  class="btn-muted ai-memory-mini"
                  :disabled="busyId === memory.memoryId"
                  data-ai-memory-restore
                  @click="setStatus(memory, 'active')"
                >
                  <ShieldCheck class="ai-profile-icon" aria-hidden="true" />
                  恢复有效
                </button>
                <button
                  v-if="memory.status !== 'rejected'"
                  type="button"
                  class="btn-muted ai-memory-mini"
                  :disabled="busyId === memory.memoryId"
                  data-ai-memory-reject
                  @click="setStatus(memory, 'rejected')"
                >
                  <X class="ai-profile-icon" aria-hidden="true" />
                  驳回
                </button>
                <button
                  type="button"
                  class="btn-muted ai-memory-mini ai-memory-danger"
                  :disabled="busyId === memory.memoryId"
                  data-ai-memory-delete
                  @click="pendingDeleteId = memory.memoryId"
                >
                  <Trash2 class="ai-profile-icon" aria-hidden="true" />
                  删除
                </button>
              </div>
            </template>
          </li>
        </ul>
      </section>

      <SkillPreferences />
    </template>
  </div>
</template>

<style scoped>
.ai-profile-page {
  max-width: 74rem;
  padding-top: 0.6rem;
  padding-bottom: 1rem;
}

.ai-profile-top {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.6rem;
  margin-bottom: 0.6rem;
}

.ai-profile-title {
  margin: 0;
  font-family: Georgia, "Iowan Old Style", "Times New Roman", "Songti SC", serif;
  font-size: 1.2rem;
  font-weight: 700;
  color: var(--paper-ink);
}

.ai-profile-subtitle {
  margin: 0.2rem 0 0;
  color: var(--paper-muted);
  font-size: 0.76rem;
  line-height: 1.55;
}

.ai-profile-top-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
}

.ai-profile-link,
.ai-profile-refresh {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 36px;
  text-decoration: none;
  font-size: 0.76rem;
}

.ai-profile-icon {
  width: 15px;
  height: 15px;
}

.ai-spin {
  animation: profile-spin 1s linear infinite;
}

@keyframes profile-spin {
  to {
    transform: rotate(360deg);
  }
}

.ai-profile-error {
  margin: 0 0 0.5rem;
  padding: 0.4rem 0.55rem;
  border: 1px solid var(--wrong-bd);
  border-radius: 0.45rem;
  background: var(--wrong-bg);
  color: var(--wrong);
  font-size: 0.78rem;
}

.ai-profile-notice {
  margin: 0 0 0.5rem;
  padding: 0.4rem 0.55rem;
  border-left: 2px solid var(--ai);
  background: var(--ai-soft);
  color: var(--paper-ink-soft);
  font-size: 0.78rem;
}

.ai-profile-loading {
  padding: 1rem;
  color: var(--paper-muted);
  font-size: 0.82rem;
}

.ai-profile-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(18rem, 100%), 1fr));
  gap: 0.65rem;
  margin-bottom: 0.7rem;
}

.ai-dim-card {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  min-width: 0;
}

.ai-dim-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.35rem;
}

.ai-dim-title {
  font-size: 0.84rem;
  font-weight: 700;
  color: var(--paper-ink);
}

.ai-dim-sample {
  color: var(--paper-muted);
  font-size: 0.7rem;
}

.ai-dim-kpi {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.35rem;
}

.ai-dim-kpi strong {
  font-size: 1.45rem;
  line-height: 1.1;
  color: var(--paper-ink);
}

.ai-dim-kpi span {
  color: var(--paper-muted);
  font-size: 0.76rem;
}

.ai-dim-kpi em {
  margin-left: auto;
  color: var(--ai);
  font-size: 1rem;
  font-style: normal;
  font-weight: 700;
}

.ai-dim-meta,
.ai-dim-note {
  margin: 0;
  color: var(--paper-ink-soft);
  font-size: 0.73rem;
  line-height: 1.55;
}

.ai-dim-note {
  color: var(--paper-muted);
}

.ai-aid-list {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: 0.74rem;
}

.ai-aid-list li {
  display: grid;
  grid-template-columns: minmax(5rem, 7rem) minmax(0, 1fr) auto;
  align-items: center;
  gap: 0.4rem;
}

.ai-aid-bar {
  height: 7px;
  border-radius: 999px;
  background: var(--paper-subtle);
  overflow: hidden;
}

.ai-aid-bar i {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--ai);
}

.ai-aid-value {
  color: var(--paper-muted);
  font-size: 0.7rem;
  font-variant-numeric: tabular-nums;
}

.ai-material-list {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: 0.72rem;
}

.ai-material-list li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
  padding: 0.25rem 0.35rem;
  border-radius: 0.35rem;
  background: var(--paper-bg);
}

.ai-material-key {
  flex: 1 1 8rem;
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--paper-ink-soft);
}

.ai-material-badge {
  padding: 0.05rem 0.35rem;
  border-radius: 999px;
  background: var(--paper-subtle);
  color: var(--paper-muted);
  font-size: 0.66rem;
}

.ai-material-badge.is-qualified {
  background: var(--correct-bg);
  color: var(--correct);
}

.ai-memory-panel {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
}

.ai-memory-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.5rem;
}

.ai-memory-title {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  margin: 0;
  font-size: 0.9rem;
  font-weight: 700;
  color: var(--paper-ink);
}

.ai-memory-subtitle {
  margin: 0.2rem 0 0;
  max-width: 42rem;
  color: var(--paper-muted);
  font-size: 0.73rem;
  line-height: 1.55;
}

.ai-memory-head-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
}

.ai-memory-head-actions button,
.ai-memory-reset-confirm {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 34px;
  font-size: 0.74rem;
}

.ai-memory-reset-confirm {
  flex-wrap: wrap;
  color: var(--wrong);
}

.ai-memory-add {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 0.45rem;
  padding: 0.55rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 0.5rem;
  background: var(--paper-bg);
}

.ai-memory-field {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  font-size: 0.72rem;
  color: var(--paper-muted);
}

.ai-memory-field--grow {
  flex: 1 1 14rem;
  min-width: 0;
}

.ai-memory-submit {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 38px;
}

.ai-memory-error {
  flex-basis: 100%;
  margin: 0;
  color: var(--wrong);
  font-size: 0.74rem;
}

.ai-memory-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.ai-memory-tab {
  min-height: 32px;
  padding: 0 0.55rem;
  border: 1px solid var(--paper-rule);
  border-radius: 999px;
  background: var(--paper-surface);
  color: var(--paper-ink-soft);
  font-size: 0.72rem;
}

.ai-memory-tab[aria-pressed="true"] {
  border-color: var(--select-bd);
  background: var(--select-bg);
  color: var(--select-fg);
  font-weight: 600;
}

.ai-memory-empty {
  padding: 0.7rem 0.2rem;
  color: var(--paper-muted);
  font-size: 0.78rem;
  line-height: 1.6;
}

.ai-memory-list {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ai-memory-item {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.45rem;
  padding: 0.5rem 0.55rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 0.5rem;
  background: var(--paper-surface);
}

.ai-memory-item.is-rejected {
  opacity: 0.72;
  border-style: dashed;
}

.ai-memory-info {
  flex: 1 1 16rem;
  min-width: 0;
}

.ai-memory-statement {
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--paper-ink);
  overflow-wrap: anywhere;
}

.ai-memory-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
  margin-top: 0.3rem;
}

.ai-memory-chip {
  padding: 0.05rem 0.4rem;
  border-radius: 999px;
  background: var(--paper-subtle);
  color: var(--paper-muted);
  font-size: 0.66rem;
}

.ai-memory-chip.is-source-ai_inferred {
  background: var(--ai-soft);
  color: var(--ai);
}

.ai-memory-chip.is-source-user_explicit {
  background: var(--select-bg);
  color: var(--select-fg);
}

.ai-memory-chip.is-status {
  background: var(--warn-bg);
  color: var(--warn);
}

.ai-memory-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem;
}

.ai-memory-mini {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  min-height: 32px;
  padding: 0 0.45rem;
  font-size: 0.7rem;
}

.ai-memory-danger {
  color: var(--wrong);
}

.ai-memory-edit {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  width: 100%;
}

.ai-memory-edit-cat {
  max-width: 12rem;
}

.ai-memory-edit-text {
  width: 100%;
  resize: vertical;
}

.ai-memory-delete-confirm {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  width: 100%;
  color: var(--wrong);
  font-size: 0.76rem;
}

.ai-learning-focus {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
}

.ai-learning-focus-link {
  text-decoration: none;
  min-height: 26px;
  display: inline-flex;
  align-items: center;
}

.ai-learning-event {
  align-items: center;
}

.ai-learning-summary {
  color: var(--paper-ink-soft);
  font-size: 0.74rem;
  overflow-wrap: anywhere;
}
</style>
