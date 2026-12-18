<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Archive,
  ArrowLeft,
  MessageSquare,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
} from 'lucide-vue-next';
import {
  createWorkspace,
  listWorkspaces,
  patchWorkspace,
  workspaceErrorInfo,
  type WorkspaceSummary,
} from '../api/workspaces';
import { listCachedWorkspaces, removeCachedWorkspace } from '../db/workspaceOfflineDb';
import { resolveWorkspaceAccountId } from '../composables/useWorkspace';
import WorkspaceCanvas from '../components/ai/WorkspaceCanvas.vue';

const props = withDefaults(
  defineProps<{
    workspaceId?: string;
    embedded?: boolean;
    syncTick?: number;
  }>(),
  {
    workspaceId: undefined,
    embedded: false,
    syncTick: 0,
  },
);
const emit = defineEmits<{
  selectWorkspace: [workspaceId: string];
  back: [];
}>();

const route = useRoute();
const router = useRouter();

const workspaceId = computed(() => {
  if (props.embedded) return (props.workspaceId ?? '').trim();
  const raw = route.params.id;
  return typeof raw === 'string' ? raw.trim() : '';
});

const summaries = ref<WorkspaceSummary[]>([]);
const loading = ref(false);
const error = ref('');
const notice = ref('');
const offline = ref(false);
const searchText = ref('');
const statusFilter = ref<'active' | 'archived'>('active');
const busyId = ref('');
const creating = ref(false);
const pendingDeleteId = ref('');
const deletingId = ref('');

function messageFor(errorValue: unknown, fallback: string): string {
  const info = workspaceErrorInfo(errorValue);
  if (info.status === 423 || info.code === 'EXAM_IN_PROGRESS_LOCKED') {
    return '模考进行中，学习工作区已锁定。';
  }
  if (info.status === 403) return '当前工作区不可访问。';
  if (errorValue instanceof Error && errorValue.message) return errorValue.message;
  return fallback;
}

function countAnsweredEntries(progress: Record<string, unknown> | undefined, prefix = 'value'): number {
  if (!progress) return 0;
  let count = 0;
  for (const [key, raw] of Object.entries(progress)) {
    if (key.startsWith('_')) continue;
    let value: unknown = raw;
    if (prefix === 'value' && raw && typeof raw === 'object' && !Array.isArray(raw) && 'value' in raw) {
      value = raw.value;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const obj = value as Record<string, unknown>;
    if (
      obj.submitted === true ||
      obj.checked === true ||
      obj.confirmed === true ||
      obj.applied === true ||
      typeof obj.correct === 'boolean' ||
      (Array.isArray(obj.answers) &&
        obj.answers.some((item) => item && typeof item === 'object' && !Array.isArray(item) && (item as Record<string, unknown>).submitted === true)) ||
      (Array.isArray(obj.matched) && obj.matched.length > 0) ||
      (obj.ratings && typeof obj.ratings === 'object' && Object.keys(obj.ratings as Record<string, unknown>).length > 0) ||
      (Array.isArray(obj.accepted) && obj.accepted.length > 0) ||
      (obj.done && typeof obj.done === 'object' && Object.values(obj.done as Record<string, unknown>).some(Boolean))
    ) {
      count += 1;
    }
  }
  return count;
}

function summaryFromCache(workspace: {
  workspaceId: string;
  title: string;
  kind: string;
  status: string;
  pinned?: boolean;
  docVersion: number;
  progressVersion: number;
  runRound?: number;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastOpenedAt?: string | null;
  progress: Record<string, unknown>;
}): WorkspaceSummary {
  const answered = countAnsweredEntries(workspace.progress);
  return {
    workspaceId: workspace.workspaceId,
    title: workspace.title,
    kind: workspace.kind,
    status: workspace.status,
    pinned: workspace.pinned,
    docVersion: workspace.docVersion,
    progressVersion: workspace.progressVersion,
    runRound: workspace.runRound,
    answeredCount: answered,
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt ?? workspace.lastOpenedAt,
  };
}

async function loadList(): Promise<void> {
  loading.value = true;
  error.value = '';
  notice.value = '';
  try {
    const list = await listWorkspaces();
    summaries.value = list;
    offline.value = false;
  } catch (err) {
    const info = workspaceErrorInfo(err);
    if (info.status === 423) {
      error.value = messageFor(err, '模考进行中，学习工作区已锁定。');
      summaries.value = [];
    } else if (info.status === undefined) {
      try {
        const accountId = await resolveWorkspaceAccountId();
        const cached = await listCachedWorkspaces(accountId);
        summaries.value = cached.map((item) => summaryFromCache(item.workspace));
        offline.value = true;
        notice.value = '当前离线，显示本机缓存的学习工作区。';
      } catch {
        offline.value = true;
        error.value = '当前离线，且无法读取本机缓存。';
      }
    } else {
      error.value = messageFor(err, '工作区列表加载失败。');
    }
  } finally {
    loading.value = false;
  }
}

const visibleSummaries = computed(() => {
  const keyword = searchText.value.trim().toLowerCase();
  const filtered = summaries.value.filter((item) => {
    if (item.status === 'deleted') return false;
    const statusOk =
      statusFilter.value === 'archived'
        ? item.status === 'archived'
        : item.status !== 'archived';
    if (!statusOk) return false;
    if (!keyword) return true;
    return (
      item.title.toLowerCase().includes(keyword) ||
      item.kind.toLowerCase().includes(keyword) ||
      item.workspaceId.toLowerCase().includes(keyword)
    );
  });
  return [...filtered].sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff !== 0) return pinDiff;
    const timeA = Date.parse(a.updatedAt ?? a.createdAt ?? '');
    const timeB = Date.parse(b.updatedAt ?? b.createdAt ?? '');
    return (Number.isFinite(timeB) ? timeB : 0) - (Number.isFinite(timeA) ? timeA : 0);
  });
});

function formatTime(value: string | null | undefined): string {
  if (!value) return '';
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return '';
  const diff = Date.now() - time;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return new Date(time).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

function progressText(item: WorkspaceSummary): string {
  const total = item.progressSummary?.total ?? item.itemCount;
  const answered =
    item.progressSummary?.answered ??
    item.answeredCount ??
    (item.progress ? countAnsweredEntries(item.progress) : undefined);
  if (typeof total === 'number' && total > 0) {
    return `已作答 ${answered ?? 0} / ${total} 项`;
  }
  if (typeof answered === 'number') return `已作答 ${answered} 项`;
  return '尚未开始作答';
}

const KIND_LABELS: Record<string, string> = {
  drill_session: '微训练',
  sentence_anatomy: '长难句',
  listening_dictation: '精听听写',
  vocab_studio: '词汇辨析',
  writing_workshop: '写作工作坊',
  analytics_report: '学情报告',
  interactive_tool: '互动练习',
};

function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

function openWorkspace(item: WorkspaceSummary): void {
  if (props.embedded) {
    emit('selectWorkspace', item.workspaceId);
    return;
  }
  void router.push(`/ai/workspaces/${encodeURIComponent(item.workspaceId)}`);
}

async function pinWorkspace(item: WorkspaceSummary): Promise<void> {
  if (busyId.value) return;
  busyId.value = item.workspaceId;
  const nextPinned = !item.pinned;
  try {
    const updated = await patchWorkspace(item.workspaceId, { pinned: nextPinned });
    summaries.value = summaries.value.map((entry) =>
      entry.workspaceId === item.workspaceId
        ? {
            ...entry,
            pinned: typeof updated.pinned === 'boolean' ? updated.pinned : nextPinned,
            updatedAt: updated.updatedAt ?? entry.updatedAt,
          }
        : entry,
    );
    notice.value = nextPinned ? '已置顶该工作区。' : '已取消置顶。';
  } catch (err) {
    notice.value = workspaceErrorInfo(err).status === undefined
      ? '离线状态下暂不能修改置顶。'
      : messageFor(err, '置顶操作失败。');
  } finally {
    busyId.value = '';
  }
}

async function toggleArchive(item: WorkspaceSummary): Promise<void> {
  if (busyId.value) return;
  busyId.value = item.workspaceId;
  const nextStatus = item.status === 'archived' ? 'active' : 'archived';
  try {
    const updated = await patchWorkspace(item.workspaceId, { status: nextStatus });
    const status = typeof updated.status === 'string' ? updated.status : nextStatus;
    summaries.value = summaries.value.map((entry) =>
      entry.workspaceId === item.workspaceId ? { ...entry, status, updatedAt: updated.updatedAt ?? entry.updatedAt } : entry,
    );
    notice.value = status === 'archived' ? '工作区已归档，可在“已归档”中找回。' : '工作区已恢复为进行中。';
  } catch (err) {
    notice.value = workspaceErrorInfo(err).status === undefined
      ? '离线状态下暂不能修改归档状态。'
      : messageFor(err, '归档操作失败。');
  } finally {
    busyId.value = '';
  }
}

async function confirmDelete(item: WorkspaceSummary): Promise<void> {
  if (deletingId.value) return;
  deletingId.value = item.workspaceId;
  try {
    await patchWorkspace(item.workspaceId, { status: 'deleted' });
    const accountId = await resolveWorkspaceAccountId();
    await removeCachedWorkspace(accountId, item.workspaceId).catch(() => undefined);
    summaries.value = summaries.value.filter((entry) => entry.workspaceId !== item.workspaceId);
    pendingDeleteId.value = '';
    notice.value = `已删除工作区「${item.title}」，学习证据仍保留。`;
  } catch (err) {
    const info = workspaceErrorInfo(err);
    if (info.status === undefined) {
      notice.value = '离线状态下暂不能删除工作区。';
    } else {
      error.value = messageFor(err, '删除工作区失败。');
    }
  } finally {
    deletingId.value = '';
  }
}

async function createNewWorkspace(): Promise<void> {
  if (creating.value) return;
  creating.value = true;
  error.value = '';
  notice.value = '';
  try {
    const created = await createWorkspace({ title: '学习工作区', kind: 'drill_session' });
    if (props.embedded) {
      emit('selectWorkspace', created.workspaceId);
      return;
    }
    await router.push(`/ai/workspaces/${encodeURIComponent(created.workspaceId)}`);
  } catch (err) {
    if (workspaceErrorInfo(err).status === undefined) {
      notice.value = '当前离线，暂时无法新建工作区。';
    } else {
      error.value = messageFor(err, '新建工作区失败。');
    }
  } finally {
    creating.value = false;
  }
}

watch(workspaceId, (id, previous) => {
  if (!id && previous) void loadList();
});

watch(
  () => props.syncTick,
  (next, prev) => {
    if (next && next !== prev && !workspaceId.value) void loadList();
  },
);

function onOnline(): void {
  if (!workspaceId.value) void loadList();
}

onMounted(() => {
  if (!workspaceId.value) void loadList();
  window.addEventListener('online', onOnline);
});

onUnmounted(() => {
  window.removeEventListener('online', onOnline);
});
</script>

<template>
  <div :class="embedded ? 'ai-workspace-embed' : 'page-shell ai-workspace-page'" data-ai-workspace-page>
    <WorkspaceCanvas
      v-if="workspaceId"
      :key="workspaceId"
      :workspace-id="workspaceId"
      :sync-tick="syncTick"
      :embedded="embedded"
      @back="emit('back')"
    />

    <template v-else>
      <header class="ws-list-top panel">
        <div class="ws-list-heading">
          <button
            v-if="!embedded"
            type="button"
            class="btn-muted ws-list-back"
            @click="router.push('/ai')"
          >
            <ArrowLeft class="ws-icon" aria-hidden="true" />
            返回 AI 老师
          </button>
          <div>
            <h1 class="ws-list-title">学习工作区</h1>
            <p class="ws-list-subtitle">保存可复用练习与讲解布局；恢复历史版本不会清除作答记录。</p>
          </div>
        </div>
        <div class="ws-list-actions">
          <span v-if="offline" class="ws-badge is-offline" data-workspace-offline>离线 · 本地缓存</span>
          <button type="button" class="btn-muted ws-list-btn" :disabled="loading" data-workspace-refresh @click="loadList">
            <RefreshCw class="ws-icon" aria-hidden="true" />
            刷新
          </button>
          <button
            type="button"
            class="btn-primary ws-list-btn"
            :disabled="creating"
            data-workspace-new
            @click="createNewWorkspace"
          >
            <Plus class="ws-icon" aria-hidden="true" />
            新建工作区
          </button>
        </div>
      </header>

      <p v-if="error" class="ws-banner is-error" role="alert" data-workspace-error>{{ error }}</p>
      <p v-if="notice" class="ws-banner is-notice" role="status" data-workspace-notice>{{ notice }}</p>

      <div class="ws-list-toolbar panel">
        <label class="ws-search">
          <Search class="ws-icon" aria-hidden="true" />
          <input
            v-model="searchText"
            type="search"
            class="ws-search-input"
            placeholder="搜索工作区标题或类型…"
            aria-label="搜索学习工作区"
            data-workspace-search
          />
        </label>
        <div class="ws-filter" role="group" aria-label="工作区状态">
          <button
            type="button"
            class="ws-filter-btn"
            :class="{ 'is-active': statusFilter === 'active' }"
            data-workspace-filter="active"
            @click="statusFilter = 'active'"
          >
            进行中
          </button>
          <button
            type="button"
            class="ws-filter-btn"
            :class="{ 'is-active': statusFilter === 'archived' }"
            data-workspace-filter="archived"
            @click="statusFilter = 'archived'"
          >
            已归档
          </button>
        </div>
      </div>

      <div v-if="loading && summaries.length === 0" class="ws-list-empty panel">正在加载学习工作区…</div>
      <div v-else-if="visibleSummaries.length === 0" class="ws-list-empty panel" data-workspace-empty>
        <p class="ws-list-empty-title">
          {{ searchText.trim() ? '没有匹配的工作区。' : statusFilter === 'archived' ? '暂无已归档工作区。' : '还没有学习工作区。' }}
        </p>
        <p class="ws-list-empty-hint">
          在 AI 对话中让老师整理微训练、精听或错因诊断时，会自动生成可保存的学习工作区。
        </p>
        <button type="button" class="btn-muted ws-list-btn" @click="router.push('/ai')">
          <MessageSquare class="ws-icon" aria-hidden="true" />
          去 AI 对话
        </button>
      </div>
      <ul v-else class="ws-list" data-workspace-list>
        <li
          v-for="item in visibleSummaries"
          :key="item.workspaceId"
          class="ws-list-item panel"
          data-workspace-list-item
          :data-workspace-id="item.workspaceId"
        >
          <button
            type="button"
            class="ws-list-main"
            data-workspace-open
            @click="openWorkspace(item)"
          >
            <span class="ws-list-item-title">
              <Pin v-if="item.pinned" class="ws-icon ws-pin-icon" aria-hidden="true" />
              {{ item.title }}
            </span>
            <span class="ws-list-item-meta">
              {{ kindLabel(item.kind) }}
              <template v-if="item.status === 'archived'"> · 已归档</template>
              <template v-if="item.pinned"> · 已置顶</template>
              <template v-if="formatTime(item.updatedAt ?? item.createdAt)">
                · {{ formatTime(item.updatedAt ?? item.createdAt) }}
              </template>
            </span>
            <span class="ws-list-item-progress">{{ progressText(item) }}</span>
          </button>
          <div class="ws-list-item-actions">
            <button
              type="button"
              class="btn-muted ws-list-btn"
              :disabled="busyId === item.workspaceId"
              data-workspace-pin
              @click="pinWorkspace(item)"
            >
              <PinOff v-if="item.pinned" class="ws-icon" aria-hidden="true" />
              <Pin v-else class="ws-icon" aria-hidden="true" />
              {{ item.pinned ? '取消置顶' : '置顶' }}
            </button>
            <button
              type="button"
              class="btn-muted ws-list-btn"
              :disabled="busyId === item.workspaceId"
              data-workspace-archive
              @click="toggleArchive(item)"
            >
              <RotateCcw v-if="item.status === 'archived'" class="ws-icon" aria-hidden="true" />
              <Archive v-else class="ws-icon" aria-hidden="true" />
              {{ item.status === 'archived' ? '恢复' : '归档' }}
            </button>
            <button
              type="button"
              class="btn-muted ws-list-btn"
              :disabled="Boolean(deletingId)"
              data-workspace-delete
              @click="pendingDeleteId = item.workspaceId"
            >
              删除
            </button>
          </div>
          <div
            v-if="pendingDeleteId === item.workspaceId"
            class="ws-list-delete-confirm"
            role="alertdialog"
            data-workspace-delete-confirm-wrap
          >
            <span>删除「{{ item.title }}」？工作区会软删除，学习证据仍保留。</span>
            <div class="ws-list-delete-actions">
              <button
                type="button"
                class="btn-muted ws-list-btn"
                :disabled="deletingId === item.workspaceId"
                data-workspace-delete-confirm
                @click="confirmDelete(item)"
              >
                {{ deletingId === item.workspaceId ? '删除中…' : '确认删除' }}
              </button>
              <button
                type="button"
                class="btn-muted ws-list-btn"
                :disabled="deletingId === item.workspaceId"
                @click="pendingDeleteId = ''"
              >
                取消
              </button>
            </div>
          </div>
        </li>
      </ul>
    </template>
  </div>
</template>

<style scoped>
.ai-workspace-page,
.ai-workspace-embed {
  display: grid;
  gap: 0.6rem;
  min-width: 0;
  min-height: 0;
}

.ai-workspace-embed {
  align-content: start;
  padding-bottom: 0.35rem;
}

.ws-list-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.55rem;
}

.ws-list-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
}

.ws-list-back,
.ws-list-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 34px;
  font-size: 0.78rem;
  text-decoration: none;
}

.ws-list-title {
  margin: 0;
  font-family: Georgia, "Iowan Old Style", "Times New Roman", "Songti SC", serif;
  font-size: 1.12rem;
  font-weight: 700;
  color: var(--paper-ink);
}

.ws-list-subtitle {
  margin: 0.1rem 0 0;
  color: var(--paper-muted);
  font-size: 0.72rem;
}

.ws-list-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
}

.ws-icon {
  width: 14px;
  height: 14px;
  flex: 0 0 auto;
}

.ws-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  padding: 0.12rem 0.45rem;
  border-radius: 999px;
  border: 1px solid var(--paper-rule);
  background: var(--paper-bg);
  color: var(--paper-muted);
  font-size: 0.7rem;
}

.ws-banner {
  margin: 0;
  padding: 0.45rem 0.65rem;
  border-radius: 0.5rem;
  font-size: 0.78rem;
}

.ws-banner.is-error {
  border: 1px solid rgba(197, 48, 48, 0.4);
  background: rgba(197, 48, 48, 0.08);
  color: #9b2c2c;
}

.ws-banner.is-notice {
  border: 1px solid var(--ai-bd);
  background: var(--ai-soft);
  color: var(--ai);
}

.ws-list-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.45rem;
  padding: 0.5rem 0.6rem;
}

.ws-search {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  flex: 1 1 12rem;
  min-width: 0;
  padding: 0 0.55rem;
  min-height: 34px;
  border: 1px solid var(--paper-rule);
  border-radius: 0.45rem;
  background: var(--paper-bg);
  color: var(--paper-muted);
}

.ws-search-input {
  flex: 1 1 auto;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--paper-ink);
  font-size: 0.8rem;
  outline: none;
}

.ws-filter {
  display: inline-flex;
  gap: 0.25rem;
}

.ws-filter-btn {
  min-height: 32px;
  padding: 0.2rem 0.6rem;
  border: 1px solid var(--paper-rule);
  border-radius: 0.45rem;
  background: var(--paper-bg);
  color: var(--paper-muted);
  font-size: 0.76rem;
  font-weight: 600;
  cursor: pointer;
}

.ws-filter-btn.is-active {
  border-color: var(--ai-bd);
  background: var(--ai-soft);
  color: var(--ai);
}

.ws-list-empty {
  display: grid;
  gap: 0.35rem;
  justify-items: center;
  text-align: center;
  padding: 1.3rem 0.8rem;
  color: var(--paper-muted);
  font-size: 0.8rem;
}

.ws-list-empty-title {
  margin: 0;
  font-weight: 700;
  color: var(--paper-ink);
}

.ws-list-empty-hint {
  margin: 0;
  max-width: 28rem;
  line-height: 1.6;
  font-size: 0.76rem;
}

.ws-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(17rem, 1fr));
  gap: 0.55rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.ws-list-item {
  display: grid;
  gap: 0.4rem;
  padding: 0.6rem 0.65rem;
  min-width: 0;
}

.ws-list-main {
  display: grid;
  gap: 0.22rem;
  width: 100%;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
  min-width: 0;
}

.ws-list-item-title {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  font-size: 0.9rem;
  font-weight: 700;
  color: var(--paper-ink);
  overflow-wrap: anywhere;
}

.ws-pin-icon {
  color: var(--ai);
}

.ws-list-item-meta,
.ws-list-item-progress {
  color: var(--paper-muted);
  font-size: 0.72rem;
  overflow-wrap: anywhere;
}

.ws-list-item-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.ws-list-delete-confirm {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem;
  padding: 0.4rem 0.45rem;
  border: 1px solid rgba(197, 48, 48, 0.35);
  border-radius: 0.45rem;
  background: rgba(197, 48, 48, 0.07);
  font-size: 0.74rem;
}

.ws-list-delete-actions {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

@media (max-width: 640px) {
  .ws-list {
    grid-template-columns: minmax(0, 1fr);
  }

  .ws-list-top {
    padding: 0.5rem 0.55rem;
  }

  .ws-list-toolbar {
    padding: 0.45rem 0.5rem;
  }
}
</style>
