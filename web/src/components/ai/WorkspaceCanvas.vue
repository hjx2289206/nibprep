<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import {
  Archive,
  ArrowLeft,
  Check,
  History,
  Pin,
  PinOff,
  RefreshCw,
  RotateCcw,
  WifiOff,
} from 'lucide-vue-next';
import { collectUiNodes } from '@shared/ai/uiDocument';
import { useWorkspace } from '../../composables/useWorkspace';
import type { WorkspaceRevision } from '../../api/workspaces';
import type { UiActionBus } from './workspaceContext';
import InkUiRenderer from './InkUiRenderer.vue';

const props = withDefaults(
  defineProps<{ workspaceId: string; embedded?: boolean; syncTick?: number }>(),
  {
    embedded: false,
    syncTick: 0,
  },
);
const emit = defineEmits<{ back: [] }>();
const router = useRouter();

function backToList(): void {
  if (props.embedded) emit('back');
  else void router.push('/ai/workspaces');
}

const ws = useWorkspace(props.workspaceId);
const {
  workspace,
  doc,
  state,
  unlockedNodeIds,
  loading,
  error,
  notice,
  offline,
  pendingCount,
  revisions,
  revisionsLoading,
  acting,
  load,
  loadRevisions,
  restoreRevision,
  updateMeta,
  deleteWorkspace,
  togglePinned,
  isPinned,
  setNotice,
  recordLocalState,
  performAction,
} = ws;

const titleDraft = ref('');
const editingTitle = ref(false);
const titleSaving = ref(false);
const restoringId = ref('');
const archiveBusy = ref(false);
const deleteConfirmOpen = ref(false);
const deleting = ref(false);

watch(
  () => workspace.value?.title,
  (title) => {
    if (typeof title === 'string') titleDraft.value = title;
  },
  { immediate: true },
);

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

const INTERACTIVE_COMPONENTS = new Set([
  'ChoiceDrillBlock',
  'DragReorderBlock',
  'ClozeInputBlock',
  'PairMatchBlock',
  'VocabStudioBlock',
  'StudyPlanBlock',
  'CueAudioBlock',
  'WritingDiffBlock',
]);

const interactiveNodeIds = computed(() => {
  const current = doc.value;
  if (!current) return [] as string[];
  try {
    return collectUiNodes(current)
      .filter((node) => INTERACTIVE_COMPONENTS.has(node.component))
      .map((node) => node.id);
  } catch {
    return [] as string[];
  }
});

function isAnsweredValue(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (obj.submitted === true || obj.checked === true || obj.confirmed === true) return true;
  if (typeof obj.correct === 'boolean') return true;
  if (Array.isArray(obj.answers)) {
    if (obj.answers.some((item) => item && typeof item === 'object' && !Array.isArray(item) && (item as Record<string, unknown>).submitted === true)) {
      return true;
    }
  }
  if (Array.isArray(obj.matched) && obj.matched.length > 0) return true;
  if (obj.ratings && typeof obj.ratings === 'object' && Object.keys(obj.ratings as Record<string, unknown>).length > 0) return true;
  if (Array.isArray(obj.accepted) && obj.accepted.length > 0) return true;
  if (obj.done && typeof obj.done === 'object' && Object.values(obj.done as Record<string, unknown>).some(Boolean)) return true;
  return false;
}

const answeredCount = computed(() => {
  const current = workspace.value;
  if (!current) return 0;
  const seen = new Set<string>();
  for (const [nodeId, entry] of Object.entries(current.progress ?? {})) {
    if (isAnsweredValue(entry?.value)) seen.add(nodeId);
  }
  return seen.size;
});

const totalItems = computed(() => {
  const interactive = interactiveNodeIds.value.length;
  return Math.max(interactive, answeredCount.value);
});

const progressPercent = computed(() => {
  if (totalItems.value <= 0) return 0;
  return Math.min(100, Math.round((answeredCount.value / totalItems.value) * 100));
});

const redactedItems = computed(() => workspace.value?.redactedItems ?? []);
const hasRedaction = computed(() => Boolean(workspace.value?.sanitized) || redactedItems.value.length > 0);

const busyAction = computed(
  () =>
    titleSaving.value ||
    archiveBusy.value ||
    acting.value ||
    deleting.value ||
    Boolean(restoringId.value),
);

const bus: UiActionBus = {
  performAction: async (nodeId, endpoint, payload) => {
    const result = await performAction(nodeId, endpoint, payload);
    if (!result) return { ok: false, error: error.value || '工作区尚未就绪。' };
    if (result.queued) return { ok: true, queued: true };
    if (result.response) return { ok: true, response: result.response };
    return { ok: false, error: result.error || error.value || '提交失败，请稍后重试。' };
  },
  updateState: (nodeId, value) => {
    void recordLocalState(nodeId, value);
  },
  navigate: (target, params) => {
    navigateTarget(target, params);
  },
  askAi: (request) => {
    void router.push({
      path: '/ai',
      query: {
        workspaceId: props.workspaceId,
        prompt: request.prompt,
        autoSend: '1',
        ...(typeof request.stateSummary?.itemId === 'string'
          ? { itemId: request.stateSummary.itemId }
          : {}),
      },
    });
  },
  notify: (message) => setNotice(message),
};

function navigateTarget(target: string, params: Record<string, string>): void {
  if (target === 'open_workspace') {
    const id = params.workspaceId || params.id;
    if (id && id !== props.workspaceId) void router.push(`/ai/workspaces/${encodeURIComponent(id)}`);
    return;
  }
  const query: Record<string, string> = {};
  for (const key of ['fixture', 'item', 'segment', 'cue', 'paperId', 'materialId', 'itemId', 'segmentId', 'cueId', 'sentenceId']) {
    if (typeof params[key] === 'string' && params[key]) query[key] = params[key];
  }
  if (target === 'open_listening_cue' || params.segmentId || params.cueId) {
    void router.push({ path: '/listening', query });
    return;
  }
  if (params.itemId) {
    void router.push({ path: '/practice', query: { item: params.itemId } });
    return;
  }
  if (params.paperId && params.materialId) {
    void router.push({ path: '/practice', query: { fixture: `${params.paperId}|${params.materialId}` } });
    return;
  }
  if (Object.keys(query).length > 0) {
    void router.push({ path: '/practice', query });
    return;
  }
  setNotice('缺少可跳转的真卷定位信息。');
}

function beginEditTitle(): void {
  if (!workspace.value) return;
  titleDraft.value = workspace.value.title;
  editingTitle.value = true;
}

async function saveTitle(): Promise<void> {
  if (!workspace.value || titleSaving.value) return;
  const nextTitle = titleDraft.value.trim();
  if (!nextTitle) {
    setNotice('工作区标题不能为空。');
    return;
  }
  if (nextTitle === workspace.value.title) {
    editingTitle.value = false;
    return;
  }
  titleSaving.value = true;
  try {
    const ok = await updateMeta({ title: nextTitle });
    if (ok) {
      editingTitle.value = false;
      setNotice('工作区标题已保存。');
    }
  } finally {
    titleSaving.value = false;
  }
}

async function toggleArchive(): Promise<void> {
  if (!workspace.value || archiveBusy.value) return;
  archiveBusy.value = true;
  const nextStatus = workspace.value.status === 'archived' ? 'active' : 'archived';
  try {
    const ok = await updateMeta({ status: nextStatus });
    if (ok) setNotice(nextStatus === 'archived' ? '工作区已归档。' : '工作区已恢复为进行中。');
  } finally {
    archiveBusy.value = false;
  }
}

async function pin(): Promise<void> {
  if (!workspace.value) return;
  await togglePinned();
  setNotice(isPinned(workspace.value) ? '已置顶该工作区。' : '已取消置顶。');
}

async function confirmDelete(): Promise<void> {
  if (deleting.value || !workspace.value) return;
  deleting.value = true;
  try {
    const ok = await deleteWorkspace();
    if (ok) {
      deleteConfirmOpen.value = false;
      if (props.embedded) emit('back');
      else await router.push('/ai/workspaces');
    }
  } finally {
    deleting.value = false;
  }
}

async function restore(revision: WorkspaceRevision): Promise<void> {
  if (restoringId.value) return;
  restoringId.value = revision.revisionId;
  try {
    const ok = await restoreRevision(revision.revisionId);
    if (ok) await loadRevisions();
  } finally {
    restoringId.value = '';
  }
}

function refreshAll(): void {
  void load().then(() => {
    if (workspace.value) void loadRevisions();
  });
}

function formatRevisionTime(value: string | null): string {
  if (!value) return '';
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return '';
  return new Date(time).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

watch(
  () => props.syncTick,
  (next, prev) => {
    if (next && next !== prev) refreshAll();
  },
);

onMounted(async () => {
  await load();
  if (workspace.value) void loadRevisions();
});
</script>

<template>
  <div class="ws-canvas" :data-workspace-id="workspaceId" data-workspace-canvas>
    <header class="ws-top panel">
      <div class="ws-top-main">
        <button
          type="button"
          class="btn-muted ws-back"
          data-workspace-back
          @click="backToList"
        >
          <ArrowLeft class="ws-icon" aria-hidden="true" />
          工作区列表
        </button>
        <div v-if="workspace" class="ws-title-wrap">
          <template v-if="editingTitle">
            <input
              v-model="titleDraft"
              class="ws-title-input"
              maxlength="80"
              aria-label="工作区标题"
              data-workspace-title-input
              @keyup.enter="saveTitle"
              @keyup.esc="editingTitle = false"
            />
            <button type="button" class="ws-icon-btn" aria-label="保存标题" data-workspace-title-save @click="saveTitle">
              <Check class="ws-icon" aria-hidden="true" />
            </button>
            <button type="button" class="ws-icon-btn" aria-label="取消编辑" @click="editingTitle = false">×</button>
          </template>
          <template v-else>
            <h1 class="ws-title" data-workspace-title>{{ workspace.title }}</h1>
            <button type="button" class="btn-muted ws-title-edit" aria-label="编辑标题" data-workspace-title-edit @click="beginEditTitle">
              编辑标题
            </button>
          </template>
          <span class="ws-kind">{{ kindLabel(workspace.kind) }}</span>
          <span v-if="workspace.status === 'archived'" class="ws-status">已归档</span>
          <span v-else-if="isPinned(workspace)" class="ws-pin-badge">已置顶</span>
        </div>
        <h1 v-else class="ws-title">学习工作区</h1>
      </div>
      <div class="ws-top-actions">
        <span v-if="offline" class="ws-badge is-offline" data-workspace-offline>
          <WifiOff class="ws-icon" aria-hidden="true" />
          离线 · 本地缓存
        </span>
        <span v-if="pendingCount > 0" class="ws-badge is-pending" data-workspace-pending>
          待同步 {{ pendingCount }} 项
        </span>
        <button type="button" class="btn-muted ws-action" data-workspace-refresh @click="refreshAll">
          <RefreshCw class="ws-icon" aria-hidden="true" />
          刷新
        </button>
        <button
          v-if="workspace"
          type="button"
          class="btn-muted ws-action"
          :disabled="busyAction"
          data-workspace-pin
          @click="pin"
        >
          <PinOff v-if="isPinned(workspace)" class="ws-icon" aria-hidden="true" />
          <Pin v-else class="ws-icon" aria-hidden="true" />
          {{ isPinned(workspace) ? '取消置顶' : '置顶' }}
        </button>
        <button
          v-if="workspace"
          type="button"
          class="btn-muted ws-action"
          :disabled="busyAction"
          data-workspace-archive
          @click="toggleArchive"
        >
          <Archive class="ws-icon" aria-hidden="true" />
          {{ workspace.status === 'archived' ? '恢复进行中' : '归档' }}
        </button>
        <button
          v-if="workspace"
          type="button"
          class="btn-muted ws-action"
          :disabled="busyAction"
          data-workspace-delete
          @click="deleteConfirmOpen = true"
        >
          删除工作区
        </button>
      </div>
    </header>

    <div v-if="deleteConfirmOpen && workspace" class="ws-delete-confirm" role="alertdialog" data-workspace-delete-confirm-wrap>
      <span>删除「{{ workspace.title }}」？工作区会软删除，已发生的学习证据仍保留。</span>
      <div class="ws-delete-actions">
        <button
          type="button"
          class="btn-muted ws-mini-btn"
          :disabled="deleting"
          data-workspace-delete-confirm
          @click="confirmDelete"
        >
          {{ deleting ? '删除中…' : '确认删除' }}
        </button>
        <button type="button" class="btn-muted ws-mini-btn" :disabled="deleting" @click="deleteConfirmOpen = false">
          取消
        </button>
      </div>
    </div>

    <p v-if="error" class="ws-banner is-error" role="alert" data-workspace-error>{{ error }}</p>
    <p v-if="notice" class="ws-banner is-notice" role="status" data-workspace-notice>{{ notice }}</p>

    <div v-if="loading && !workspace" class="ws-empty panel">正在加载学习工作区…</div>
    <div v-else-if="!workspace && error" class="ws-empty panel">
      <p>{{ error }}</p>
      <button type="button" class="btn-muted" @click="refreshAll">重试</button>
    </div>

    <div v-else-if="workspace" class="ws-layout">
      <main class="ws-main panel" data-workspace-main>
        <div v-if="hasRedaction" class="ws-redacted" data-workspace-redacted>
          <p class="ws-redacted-title">权限提示</p>
          <p v-if="workspace.sanitized" class="ws-redacted-text">
            部分题目因涉及未解锁练习或已撤回真题，已自动折叠/脱敏展示。
          </p>
          <ul v-if="redactedItems.length" class="ws-redacted-list">
            <li v-for="item in redactedItems" :key="item.itemId">
              {{ item.itemId }} · {{ item.reason }}
            </li>
          </ul>
        </div>

        <InkUiRenderer
          v-if="doc"
          :doc="doc"
          :state="state"
          :unlocked-node-ids="unlockedNodeIds"
          mode="workspace_drill"
          :bus="bus"
        />
        <p v-else class="ws-empty">该工作区暂无可用内容。</p>
      </main>

      <aside class="ws-aside" data-workspace-aside>
        <section class="panel ws-card" aria-label="学习进度" data-workspace-progress>
          <div class="ws-card-head">
            <h2 class="ws-card-title">学习进度</h2>
            <span class="ws-card-meta">进度版本 v{{ workspace.progressVersion }}</span>
          </div>
          <p class="ws-progress-count">
            已作答 <strong>{{ answeredCount }}</strong> / {{ totalItems }} 项
          </p>
          <div class="ws-progress-track" role="progressbar" :aria-valuenow="progressPercent" aria-valuemin="0" aria-valuemax="100">
            <span class="ws-progress-fill" :style="{ width: `${progressPercent}%` }"></span>
          </div>
          <p class="ws-card-meta">
            布局版本 v{{ workspace.docVersion }}
            <template v-if="typeof workspace.runRound === 'number'"> · 第 {{ workspace.runRound }} 轮</template>
          </p>
          <p class="ws-card-hint">进度与布局版本分开保存；恢复历史布局不会影响已作答记录。</p>
        </section>

        <section class="panel ws-card" aria-label="历史版本" data-workspace-revisions>
          <div class="ws-card-head">
            <h2 class="ws-card-title">
              <History class="ws-icon" aria-hidden="true" />
              历史版本
            </h2>
            <button
              type="button"
              class="btn-muted ws-mini-btn"
              :disabled="revisionsLoading"
              data-workspace-revisions-refresh
              @click="loadRevisions"
            >
              刷新
            </button>
          </div>
          <p v-if="revisionsLoading && revisions.length === 0" class="ws-card-hint">正在加载历史版本…</p>
          <p v-else-if="revisions.length === 0" class="ws-card-hint">还没有布局历史版本。AI 修改工作区布局后会在此保留快照。</p>
          <ul v-else class="ws-revision-list">
            <li
              v-for="revision in revisions"
              :key="revision.revisionId"
              class="ws-revision-item"
              data-workspace-revision
              :data-revision-id="revision.revisionId"
            >
              <div class="ws-revision-main">
                <span class="ws-revision-title">
                  v{{ revision.docVersion }} · {{ revision.summary || '布局快照' }}
                </span>
                <span class="ws-revision-meta">
                  {{ revision.actor || 'system' }}
                  <template v-if="revision.createdAt"> · {{ formatRevisionTime(revision.createdAt) }}</template>
                </span>
              </div>
              <button
                type="button"
                class="btn-muted ws-mini-btn"
                :disabled="Boolean(restoringId) || busyAction"
                data-workspace-restore
                @click="restore(revision)"
              >
                <RotateCcw class="ws-icon" aria-hidden="true" />
                {{ restoringId === revision.revisionId ? '恢复中…' : '恢复此版本' }}
              </button>
            </li>
          </ul>
        </section>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.ws-canvas {
  display: grid;
  gap: 0.6rem;
  min-width: 0;
}

.ws-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.ws-top-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  min-width: 0;
  flex: 1 1 16rem;
}

.ws-top-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
}

.ws-back,
.ws-action,
.ws-title-edit,
.ws-mini-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 34px;
  font-size: 0.78rem;
  text-decoration: none;
}

.ws-mini-btn {
  min-height: 30px;
  font-size: 0.74rem;
  padding: 0.2rem 0.5rem;
}

.ws-icon {
  width: 14px;
  height: 14px;
  flex: 0 0 auto;
}

.ws-title-wrap {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
  min-width: 0;
  flex: 1 1 auto;
}

.ws-title {
  margin: 0;
  font-family: Georgia, "Iowan Old Style", "Times New Roman", "Songti SC", serif;
  font-size: 1.08rem;
  font-weight: 700;
  color: var(--paper-ink);
  overflow-wrap: anywhere;
}

.ws-title-input {
  flex: 1 1 10rem;
  min-width: 0;
  min-height: 34px;
  padding: 0.2rem 0.5rem;
  border: 1px solid var(--paper-rule);
  border-radius: 0.45rem;
  background: var(--paper-bg);
  color: var(--paper-ink);
  font-size: 0.9rem;
}

.ws-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: 1px solid var(--paper-rule);
  border-radius: 0.45rem;
  background: var(--paper-bg);
  color: var(--paper-ink);
  cursor: pointer;
}

.ws-kind,
.ws-status,
.ws-pin-badge {
  padding: 0.08rem 0.4rem;
  border-radius: 999px;
  border: 1px solid var(--paper-rule);
  background: var(--paper-bg);
  color: var(--paper-muted);
  font-size: 0.68rem;
}

.ws-pin-badge {
  border-color: var(--ai-bd);
  color: var(--ai);
  background: var(--ai-soft);
}

.ws-badge {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  padding: 0.12rem 0.45rem;
  border-radius: 999px;
  font-size: 0.7rem;
}

.ws-badge.is-offline {
  border: 1px solid var(--paper-rule);
  background: var(--paper-bg);
  color: var(--paper-muted);
}

.ws-badge.is-pending {
  border: 1px solid var(--ai-bd);
  background: var(--ai-soft);
  color: var(--ai);
}

.ws-banner {
  margin: 0;
  padding: 0.45rem 0.65rem;
  border-radius: 0.5rem;
  font-size: 0.78rem;
}

.ws-delete-confirm {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  padding: 0.45rem 0.6rem;
  border: 1px solid rgba(197, 48, 48, 0.35);
  border-radius: 0.5rem;
  background: rgba(197, 48, 48, 0.07);
  color: var(--paper-ink);
  font-size: 0.78rem;
}

.ws-delete-actions {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 0.3rem;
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

.ws-empty {
  color: var(--paper-muted);
  font-size: 0.82rem;
  text-align: center;
  padding: 1.2rem 0.8rem;
}

.ws-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 19rem;
  gap: 0.65rem;
  align-items: start;
  min-width: 0;
}

.ws-main {
  display: grid;
  gap: 0.6rem;
  min-width: 0;
  padding: 0.65rem;
}

.ws-aside {
  display: grid;
  gap: 0.55rem;
  min-width: 0;
  position: sticky;
  top: 0.5rem;
}

.ws-card {
  display: grid;
  gap: 0.4rem;
  padding: 0.65rem;
  min-width: 0;
}

.ws-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem;
}

.ws-card-title {
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  font-size: 0.82rem;
  font-weight: 700;
  color: var(--paper-ink);
}

.ws-card-meta,
.ws-card-hint {
  margin: 0;
  color: var(--paper-muted);
  font-size: 0.7rem;
  line-height: 1.55;
}

.ws-progress-count {
  margin: 0;
  font-size: 0.82rem;
  color: var(--paper-ink);
}

.ws-progress-track {
  height: 8px;
  border-radius: 999px;
  background: var(--paper-rule-soft);
  overflow: hidden;
}

.ws-progress-fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: var(--ai);
  transition: width 0.25s ease;
}

.ws-revision-list {
  display: grid;
  gap: 0.4rem;
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 22rem;
  overflow: auto;
}

.ws-revision-item {
  display: grid;
  gap: 0.3rem;
  padding: 0.4rem 0.5rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 0.45rem;
  background: var(--paper-surface);
}

.ws-revision-main {
  display: grid;
  gap: 0.12rem;
  min-width: 0;
}

.ws-revision-title {
  font-size: 0.76rem;
  font-weight: 600;
  color: var(--paper-ink);
  overflow-wrap: anywhere;
}

.ws-revision-meta {
  color: var(--paper-muted);
  font-size: 0.68rem;
}

.ws-redacted {
  padding: 0.45rem 0.55rem;
  border: 1px solid var(--ai-bd);
  border-radius: 0.5rem;
  background: var(--ai-soft);
  color: var(--paper-ink);
  font-size: 0.76rem;
  display: grid;
  gap: 0.25rem;
}

.ws-redacted-title {
  margin: 0;
  font-weight: 700;
  color: var(--ai);
}

.ws-redacted-text {
  margin: 0;
}

.ws-redacted-list {
  margin: 0;
  padding-left: 1.1rem;
  font-size: 0.72rem;
  color: var(--paper-muted);
}

/* Tablet portrait: main on top, auxiliary below. */
@media (max-width: 1023px) {
  .ws-layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .ws-aside {
    position: static;
    grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr));
  }
}

/* Phone: full-screen workspace, compact chrome. */
@media (max-width: 640px) {
  .ws-top {
    padding: 0.5rem;
  }

  .ws-main {
    padding: 0.5rem;
  }

  .ws-aside {
    grid-template-columns: minmax(0, 1fr);
  }

  .ws-action,
  .ws-back {
    min-height: 32px;
    font-size: 0.74rem;
  }
}
</style>
