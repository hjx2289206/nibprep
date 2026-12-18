<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { RefreshCw, RotateCcw, Sparkles } from 'lucide-vue-next';
import { apiRequest } from '../api/client';

interface PolicyTargetOption {
  id: string;
  label: string;
}

interface HintPolicy {
  selfLocateAttemptsBeforeRevealParagraph?: number;
  anchorHintCount?: number;
  defaultTone?: 'socratic_first' | 'concise' | 'direct';
  maxHintLevel?: number;
}

interface FeedbackPolicy {
  autoFallbackOnCorrections?: boolean;
  correctionThreshold?: number;
}

interface PolicyDraft {
  targetSkillId: string;
  hintPolicy?: HintPolicy;
  feedbackPolicy?: FeedbackPolicy;
}

interface SkillPreference {
  id: number;
  targetSkillId: string;
  targetLabel: string;
  version: string;
  reviewState: string;
  isActive: boolean;
  policyOverrides: PolicyDraft;
  hintPolicy: HintPolicy | null;
  feedbackPolicy: FeedbackPolicy | null;
  effectiveness: Record<string, unknown>;
  sourceText: string | null;
  summary: string;
  createdAt: string | null;
  updatedAt: string | null;
}

interface Proposal {
  targetSkillId: string;
  hintPolicy?: HintPolicy;
  feedbackPolicy?: FeedbackPolicy;
  targetLabel: string;
  summary: string;
}

const preferences = ref<SkillPreference[]>([]);
const targets = ref<PolicyTargetOption[]>([]);
const loading = ref(true);
const error = ref('');
const notice = ref('');
const text = ref('');
const proposing = ref(false);
const applying = ref(false);
const proposal = ref<Proposal | null>(null);
const busyTarget = ref('');

const toneLabels: Record<string, string> = {
  socratic_first: '先引导后点拨',
  concise: '讲解简洁',
  direct: '直接给出要点',
};

const stateLabels: Record<string, string> = {
  approved: '已确认',
  archived: '已归档',
  rejected: '已回退',
  pending_review: '待审核',
  baseline: '基线',
};

const EXAMPLES = [
  '以后讲阅读先让我自己找两次依据，还是找不到再告诉我是哪一段',
  '段落匹配每步先给 1 个锚词',
  '讲听力先引导，别直接给答案',
  '以后讲阅读直接告诉我段落',
];

const activePreferences = computed(() => preferences.value.filter((item) => item.isActive));
const inactivePreferences = computed(() =>
  preferences.value.filter((item) => !item.isActive).slice(0, 5),
);

function feedbackCount(pref: SkillPreference, key: string): number {
  const value = Number(pref.effectiveness?.[key] ?? 0);
  return Number.isFinite(value) ? value : 0;
}

function formatDate(value: string | null): string {
  if (!value) return '';
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return '';
  return new Date(parsed).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function errorMessage(err: unknown): string {
  const typed = err as Error & { status?: number; code?: string };
  if (typed?.status === 423 || typed?.code === 'EXAM_IN_PROGRESS_LOCKED') {
    return '模考进行中，教学策略与偏好接口已锁定。';
  }
  return typed?.message || '教学偏好加载失败';
}

async function loadAll(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const res = await apiRequest<{
      preferences: SkillPreference[];
      targets: PolicyTargetOption[];
    }>('/api/ai/skills/preferences');
    preferences.value = res.preferences ?? [];
    targets.value = res.targets ?? [];
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

async function propose(): Promise<void> {
  const trimmed = text.value.trim();
  if (trimmed.length < 2) {
    error.value = '请用一句话描述你的教学偏好';
    return;
  }
  proposing.value = true;
  error.value = '';
  notice.value = '';
  try {
    const res = await apiRequest<{ proposal: Proposal }>('/api/ai/skills/preferences/propose', {
      method: 'POST',
      body: JSON.stringify({ text: trimmed }),
    });
    proposal.value = res.proposal;
  } catch (err) {
    proposal.value = null;
    error.value = errorMessage(err);
  } finally {
    proposing.value = false;
  }
}

async function confirmProposal(): Promise<void> {
  if (!proposal.value) return;
  applying.value = true;
  error.value = '';
  try {
    const draft: PolicyDraft = {
      targetSkillId: proposal.value.targetSkillId,
      ...(proposal.value.hintPolicy ? { hintPolicy: proposal.value.hintPolicy } : {}),
      ...(proposal.value.feedbackPolicy ? { feedbackPolicy: proposal.value.feedbackPolicy } : {}),
    };
    await apiRequest('/api/ai/skills/preferences', {
      method: 'POST',
      body: JSON.stringify({ ...draft, sourceText: text.value.trim().slice(0, 500) }),
    });
    proposal.value = null;
    text.value = '';
    notice.value = '已确认生效，后续讲解将按此偏好执行';
    await loadAll();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    applying.value = false;
  }
}

async function rollback(targetSkillId: string): Promise<void> {
  busyTarget.value = targetSkillId;
  error.value = '';
  notice.value = '';
  try {
    const res = await apiRequest<{ activePreference: SkillPreference | null }>(
      '/api/ai/skills/preferences/rollback',
      {
        method: 'POST',
        body: JSON.stringify({ targetSkillId }),
      },
    );
    notice.value = res.activePreference ? '已回退到上一条已确认偏好' : '已恢复默认基线策略';
    await loadAll();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    busyTarget.value = '';
  }
}

function useExample(example: string): void {
  text.value = example;
  proposal.value = null;
  notice.value = '';
  error.value = '';
}

onMounted(loadAll);
</script>

<template>
  <section class="panel skill-pref-panel" aria-labelledby="skill-pref-title" data-skill-preferences>
    <header class="skill-pref-head">
      <div>
        <h2 id="skill-pref-title" class="skill-pref-title">
          <Sparkles class="skill-pref-icon" aria-hidden="true" />
          个人教学偏好
        </h2>
        <p class="skill-pref-subtitle">
          用自然语言设定教学方式，确认后由确定性策略执行并可一键回退；模考期间自动锁定。
        </p>
      </div>
      <button type="button" class="btn-muted skill-pref-refresh" :disabled="loading" @click="loadAll">
        <RefreshCw class="skill-pref-icon" :class="{ 'is-spin': loading }" aria-hidden="true" />
        刷新
      </button>
    </header>

    <p v-if="error" class="skill-pref-error" role="alert">{{ error }}</p>
    <p v-if="notice" class="skill-pref-notice" role="status" data-skill-pref-notice>{{ notice }}</p>

    <div class="skill-pref-input-row">
      <label class="sr-only" for="skill-pref-input">描述教学偏好</label>
      <input
        id="skill-pref-input"
        v-model="text"
        type="text"
        class="skill-pref-input"
        maxlength="500"
        placeholder="例如：以后讲阅读先让我自己找两次依据，还是找不到再告诉我是哪一段"
        data-skill-pref-input
        @keydown.enter.prevent="propose"
      />
      <button
        type="button"
        class="btn-muted skill-pref-primary"
        :disabled="proposing || applying"
        data-skill-pref-propose
        @click="propose"
      >
        {{ proposing ? '解析中…' : '生成确认草案' }}
      </button>
    </div>

    <div class="skill-pref-examples" aria-label="偏好示例">
      <button
        v-for="example in EXAMPLES"
        :key="example"
        type="button"
        class="skill-pref-chip"
        @click="useExample(example)"
      >
        {{ example }}
      </button>
    </div>

    <div v-if="proposal" class="skill-pref-proposal" data-skill-pref-proposal>
      <p class="skill-pref-proposal-title">确认预览 · {{ proposal.targetLabel }}</p>
      <p class="skill-pref-proposal-summary">{{ proposal.summary }}</p>
      <ul class="skill-pref-fields">
        <li v-if="proposal.hintPolicy?.selfLocateAttemptsBeforeRevealParagraph !== undefined">
          自主定位次数：{{ proposal.hintPolicy.selfLocateAttemptsBeforeRevealParagraph }}
        </li>
        <li v-if="proposal.hintPolicy?.anchorHintCount !== undefined">
          每步锚词数：{{ proposal.hintPolicy.anchorHintCount }}
        </li>
        <li v-if="proposal.hintPolicy?.defaultTone">
          讲解语气：{{ toneLabels[proposal.hintPolicy.defaultTone] ?? proposal.hintPolicy.defaultTone }}
        </li>
        <li v-if="proposal.hintPolicy?.maxHintLevel !== undefined">
          最高提示等级：{{ proposal.hintPolicy.maxHintLevel }}
        </li>
        <li v-if="proposal.feedbackPolicy?.autoFallbackOnCorrections === false">
          纠正反馈：不自动回退
        </li>
        <li v-else-if="proposal.feedbackPolicy?.autoFallbackOnCorrections">
          连续纠正 {{ proposal.feedbackPolicy.correctionThreshold ?? 2 }} 次后自动回退
        </li>
      </ul>
      <div class="skill-pref-actions">
        <button
          type="button"
          class="btn-muted skill-pref-primary"
          :disabled="applying"
          data-skill-pref-confirm
          @click="confirmProposal"
        >
          {{ applying ? '保存中…' : '确认生效' }}
        </button>
        <button type="button" class="btn-muted" :disabled="applying" @click="proposal = null">取消</button>
      </div>
    </div>

    <div v-if="loading && preferences.length === 0" class="skill-pref-loading" role="status">
      正在加载个人教学偏好…
    </div>

    <template v-else>
      <div class="skill-pref-list" data-skill-pref-active>
        <p v-if="activePreferences.length === 0" class="skill-pref-empty">
          尚未设置个人教学偏好，当前按各 Skill 默认基线策略讲解。
        </p>
        <article
          v-for="pref in activePreferences"
          :key="pref.id"
          class="skill-pref-card is-active"
          :data-skill-pref-target="pref.targetSkillId"
        >
          <div class="skill-pref-card-head">
            <strong>{{ pref.targetLabel }}</strong>
            <span class="skill-pref-badge">{{ stateLabels[pref.reviewState] ?? pref.reviewState }}</span>
          </div>
          <p class="skill-pref-card-summary">{{ pref.summary }}</p>
          <p v-if="pref.sourceText" class="skill-pref-source">原话：{{ pref.sourceText }}</p>
          <p class="skill-pref-meta">
            讲解反馈：已懂 {{ feedbackCount(pref, 'understood') }} · 追问 {{ feedbackCount(pref, 'follow_up') }} ·
            纠正 {{ feedbackCount(pref, 'user_corrected') }} · 跳过 {{ feedbackCount(pref, 'skipped') }}
            <template v-if="Number(pref.effectiveness?.correctionStreak ?? 0) > 0">
              （连续纠正 {{ Number(pref.effectiveness?.correctionStreak ?? 0) }} 次）
            </template>
          </p>
          <div class="skill-pref-actions">
            <button
              type="button"
              class="btn-muted skill-pref-rollback"
              :disabled="busyTarget === pref.targetSkillId"
              :data-skill-pref-rollback="pref.targetSkillId"
              @click="rollback(pref.targetSkillId)"
            >
              <RotateCcw class="skill-pref-icon" aria-hidden="true" />
              {{ busyTarget === pref.targetSkillId ? '回退中…' : '一键回退' }}
            </button>
          </div>
        </article>
      </div>

      <details v-if="inactivePreferences.length > 0" class="skill-pref-history">
        <summary>最近偏好记录（{{ inactivePreferences.length }}）</summary>
        <ul>
          <li v-for="pref in inactivePreferences" :key="pref.id">
            <span class="skill-pref-history-label">{{ pref.targetLabel }}</span>
            <span class="skill-pref-history-state">
              {{ stateLabels[pref.reviewState] ?? pref.reviewState }} · {{ formatDate(pref.updatedAt) }}
            </span>
            <span class="skill-pref-history-summary">{{ pref.summary }}</span>
          </li>
        </ul>
      </details>

      <p v-if="targets.length > 0" class="skill-pref-targets">
        可设置范围：{{ targets.map((item) => item.label).join(' / ') }}
      </p>
    </template>
  </section>
</template>

<style scoped>
.skill-pref-panel {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
  margin-top: 0.7rem;
}

.skill-pref-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.5rem;
}

.skill-pref-title {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  margin: 0;
  font-family: Georgia, "Iowan Old Style", "Times New Roman", "Songti SC", serif;
  font-size: 1rem;
  font-weight: 700;
  color: var(--paper-ink);
}

.skill-pref-icon {
  width: 15px;
  height: 15px;
}

.skill-pref-subtitle,
.skill-pref-meta,
.skill-pref-source,
.skill-pref-targets {
  margin: 0.15rem 0 0;
  color: var(--paper-muted);
  font-size: 0.74rem;
  line-height: 1.5;
}

.skill-pref-refresh,
.skill-pref-primary,
.skill-pref-rollback {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 34px;
  font-size: 0.76rem;
}

.skill-pref-error {
  margin: 0;
  padding: 0.4rem 0.55rem;
  border: 1px solid var(--wrong-bd);
  border-radius: 0.45rem;
  background: var(--wrong-bg);
  color: var(--wrong);
  font-size: 0.78rem;
}

.skill-pref-notice {
  margin: 0;
  padding: 0.4rem 0.55rem;
  border-left: 2px solid var(--ai);
  background: var(--ai-soft);
  color: var(--paper-ink-soft);
  font-size: 0.78rem;
}

.skill-pref-input-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}

.skill-pref-input {
  flex: 1 1 15rem;
  min-width: 0;
  padding: 0.45rem 0.55rem;
  border: 1px solid var(--paper-line, rgba(0, 0, 0, 0.14));
  border-radius: 0.45rem;
  background: transparent;
  color: var(--paper-ink);
  font-size: 0.8rem;
}

.skill-pref-examples {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.skill-pref-chip {
  padding: 0.22rem 0.45rem;
  border: 1px solid var(--paper-line, rgba(0, 0, 0, 0.14));
  border-radius: 999px;
  background: transparent;
  color: var(--paper-ink-soft);
  font-size: 0.7rem;
  cursor: pointer;
}

.skill-pref-proposal {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  padding: 0.55rem 0.65rem;
  border: 1px solid var(--ai);
  border-radius: 0.5rem;
  background: var(--ai-soft);
}

.skill-pref-proposal-title {
  margin: 0;
  font-size: 0.78rem;
  font-weight: 700;
  color: var(--paper-ink);
}

.skill-pref-proposal-summary {
  margin: 0;
  font-size: 0.8rem;
  color: var(--paper-ink);
  line-height: 1.55;
}

.skill-pref-fields {
  margin: 0;
  padding-left: 1.05rem;
  color: var(--paper-ink-soft);
  font-size: 0.74rem;
  line-height: 1.55;
}

.skill-pref-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}

.skill-pref-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(16rem, 100%), 1fr));
  gap: 0.5rem;
}

.skill-pref-empty,
.skill-pref-loading {
  margin: 0;
  color: var(--paper-muted);
  font-size: 0.78rem;
}

.skill-pref-card {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  padding: 0.55rem 0.65rem;
  border: 1px solid var(--paper-line, rgba(0, 0, 0, 0.12));
  border-radius: 0.5rem;
  background: var(--paper-card, transparent);
  min-width: 0;
}

.skill-pref-card.is-active {
  border-color: var(--ai);
}

.skill-pref-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.35rem;
  font-size: 0.82rem;
  color: var(--paper-ink);
}

.skill-pref-badge {
  padding: 0.08rem 0.35rem;
  border-radius: 999px;
  background: var(--ai-soft);
  color: var(--ai);
  font-size: 0.66rem;
}

.skill-pref-card-summary {
  margin: 0;
  font-size: 0.76rem;
  color: var(--paper-ink-soft);
  line-height: 1.55;
}

.skill-pref-history {
  border-top: 1px solid var(--paper-line, rgba(0, 0, 0, 0.1));
  padding-top: 0.45rem;
  font-size: 0.74rem;
  color: var(--paper-ink-soft);
}

.skill-pref-history summary {
  cursor: pointer;
  color: var(--paper-muted);
}

.skill-pref-history ul {
  margin: 0.35rem 0 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}

.skill-pref-history li {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  align-items: baseline;
}

.skill-pref-history-label {
  font-weight: 600;
  color: var(--paper-ink);
}

.skill-pref-history-state {
  color: var(--paper-muted);
  font-size: 0.68rem;
}

.skill-pref-history-summary {
  flex: 1 1 100%;
  color: var(--paper-muted);
  font-size: 0.7rem;
}

.is-spin {
  animation: skill-pref-spin 1s linear infinite;
}

@keyframes skill-pref-spin {
  to {
    transform: rotate(360deg);
  }
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
</style>
