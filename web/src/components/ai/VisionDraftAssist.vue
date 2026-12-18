<script setup lang="ts">
import { computed, ref } from 'vue';
import { LoaderCircle, ScanText, ShieldCheck } from 'lucide-vue-next';
import {
  mediaAssetUrl,
  processPrivateVision,
  type MediaAsset,
  type VisionDestination,
  type VisionProcessResult,
  type VisionPurpose,
} from '../../api/media';
import {
  visionTransferConsentRequest,
  useOutOfDeviceConsent,
} from '../../composables/useOutOfDeviceConsent';
import PrivateAttachmentManager from './PrivateAttachmentManager.vue';

const props = withDefaults(
  defineProps<{
    kind?: 'essay_photo' | 'handwriting_crop' | 'upload';
    paperId?: string;
    attemptId?: string;
    purpose?: VisionPurpose;
    contentScopes?: string[];
    compact?: boolean;
    title?: string;
  }>(),
  {
    kind: 'essay_photo',
    paperId: undefined,
    attemptId: undefined,
    purpose: 'essay_annotation',
    contentScopes: () => ['essay_photo'],
    compact: true,
    title: '手写稿照片（可选家庭 Vision 辅助，不自动识别）',
  },
);

const emit = defineEmits<{ 'apply-draft': [text: string] }>();
const { requestConsent } = useOutOfDeviceConsent();

// Family Vision runs only on the local family server. External cloud stays an
// explicit destination option in the protocol but is never selected implicitly.
const destination = ref<VisionDestination>('local_server');
const asset = ref<MediaAsset | null>(null);
const busy = ref(false);
const error = ref('');
const declinedNotice = ref('');
const result = ref<VisionProcessResult | null>(null);
const draftText = ref('');

const previewUrl = computed(() =>
  asset.value ? mediaAssetUrl(asset.value.assetId) : '',
);
const isImage = computed(() => Boolean(asset.value?.mimeType.startsWith('image/')));
const canApplyDraft = computed(
  () =>
    result.value?.status === 'model_ready' &&
    result.value.modelCalled === true &&
    draftText.value.trim().length > 0,
);
const notices = computed(() => {
  const list = result.value?.notices ?? [];
  if (result.value?.status === 'manual_text_only') {
    const base = '未检测到可用本地视觉模型，未调用模型。请仅使用手动确认文本；系统不会伪造识别结果。';
    return list.includes(base) ? list : [base, ...list];
  }
  if (result.value?.status === 'degraded') {
    const base = 'Vision 处理未完成，未生成识别文本；请手动录入并确认文本。';
    return list.includes(base) ? list : [base, ...list];
  }
  return list;
});

function onUploaded(next: MediaAsset) {
  asset.value = next;
  error.value = '';
  declinedNotice.value = '';
  result.value = null;
  draftText.value = '';
}

function resetVisionResult() {
  error.value = '';
  declinedNotice.value = '';
  result.value = null;
  draftText.value = '';
}

async function startVision() {
  if (!asset.value || busy.value) return;
  resetVisionResult();
  const current = asset.value;
  const scopes = [...props.contentScopes];
  const request = visionTransferConsentRequest({
    assetId: current.assetId,
    filename: current.filename,
    destination: destination.value,
    purpose: props.purpose,
    contentScopes: scopes,
  });
  const decision = await requestConsent(request, { forcePrompt: true });
  if (decision !== 'accepted') {
    declinedNotice.value =
      '你未同意本次传输，未调用 Vision 模型，也不会自动重试。请仅手动录入并核对确认文本。';
    return;
  }
  busy.value = true;
  try {
    const res = await processPrivateVision({
      assetId: current.assetId,
      destination: destination.value,
      purpose: props.purpose,
      contentScopes: scopes,
      consent: {
        confirmed: true,
        destination: destination.value,
        purpose: props.purpose,
        contentScopes: scopes,
      },
      ...(props.paperId ? { paperId: props.paperId } : {}),
      ...(props.attemptId ? { attemptId: props.attemptId } : {}),
    });
    result.value = res;
    draftText.value =
      res.status === 'model_ready' && res.modelCalled === true ? res.text ?? '' : '';
  } catch (err) {
    const errorLike = err as Error & {
      code?: string;
      status?: number;
      payload?: { status?: string; notices?: unknown; message?: string; error?: string };
    };
    const payload = errorLike.payload;
    const payloadNotices = Array.isArray(payload?.notices)
      ? payload.notices.filter((item): item is string => typeof item === 'string').join(' ')
      : '';
    if (errorLike.code === 'EXAM_IN_PROGRESS_LOCKED' || payload?.status === 'exam_locked') {
      error.value = payloadNotices || '模考进行中，家庭 Vision 已锁定；请仅手动确认文本。';
    } else if (errorLike.code === 'ASSET_NOT_FOUND') {
      error.value = '附件不存在或已删除，未调用模型。请重新上传或手动录入文本。';
    } else if (errorLike.code === 'PRIVACY_CONSENT_REQUIRED') {
      error.value = '本次传输授权未通过校验，未调用模型；请手动确认文本或重新授权。';
    } else if (errorLike.code === 'CONSENT_SCOPE_MISMATCH') {
      error.value = '本次传输范围超出上传时的授权范围，未调用模型；请重新上传或手动确认文本。';
    } else {
      error.value = payloadNotices || errorLike.message || 'Vision 处理失败，未生成识别文本，请手动确认文本。';
    }
  } finally {
    busy.value = false;
  }
}

function applyDraft() {
  if (!canApplyDraft.value) return;
  emit('apply-draft', draftText.value);
}
</script>

<template>
  <section class="vision-assist" :class="{ 'is-compact': compact }" data-vision-assist>
    <PrivateAttachmentManager
      :kind="kind"
      :paper-id="paperId"
      compact
      :show-list="false"
      :title="title"
      @uploaded="onUploaded"
    />

    <div v-if="asset" class="vision-panel" data-vision-uploaded :data-vision-asset-id="asset.assetId">
      <div class="vision-preview" data-vision-preview>
        <img v-if="isImage" :src="previewUrl" :alt="asset.filename" />
        <a v-else :href="previewUrl" target="_blank" rel="noopener">{{ asset.filename }}</a>
        <div class="vision-preview-meta">
          <strong>{{ asset.filename }}</strong>
          <span>{{ asset.mimeType }} · {{ (asset.sizeBytes / 1024).toFixed(1) }} KB</span>
          <span>处理方式：本地图像识别</span>
        </div>
      </div>

      <p class="vision-note">
        图片不会自动识别；启用图像识别前会再次确认传输范围与用途。结果仅作待核对文本草稿，由你确认后再填入，不会改动原手写笔迹或正式答案。
      </p>

      <button
        type="button"
        class="btn-muted vision-start"
        data-vision-start
        :disabled="busy"
        @click="startVision"
      >
        <LoaderCircle v-if="busy" class="vision-icon ai-spin" aria-hidden="true" />
        <ScanText v-else class="vision-icon" aria-hidden="true" />
        {{ busy ? '正在识别图片内容…' : '识别手写 / 图片文字（需本次确认）' }}
      </button>

      <p v-if="declinedNotice" class="vision-declined" data-vision-notice="declined" role="status">
        {{ declinedNotice }}
      </p>
      <p v-if="error" class="vision-error" data-vision-error role="alert">{{ error }}</p>

      <div v-if="result" class="vision-result" data-vision-result :data-vision-status="result.status">
        <div class="vision-result-head">
          <ShieldCheck class="vision-icon" aria-hidden="true" />
          <strong>
            {{
              result.status === 'model_ready'
                ? '识别结果（待核对草稿）'
                : result.status === 'manual_text_only'
                  ? '仅手动确认文本（未调用模型）'
                  : result.status === 'exam_locked'
                    ? '模考进行中，已锁定'
                    : '图片识别未完成'
            }}
          </strong>
        </div>
        <ul v-if="notices.length" class="vision-notices" data-vision-notices>
          <li v-for="(notice, idx) in notices" :key="idx">{{ notice }}</li>
        </ul>
        <template v-if="result.status === 'model_ready' && result.modelCalled">
          <textarea
            v-model="draftText"
            class="field vision-draft"
            rows="5"
            aria-label="识别待核对草稿文本"
            data-vision-draft-text
          ></textarea>
          <ul v-if="result.annotations?.length" class="vision-annotations" data-vision-annotations>
            <li v-for="annotation in result.annotations" :key="annotation.id">
              <strong>{{ annotation.label }}</strong>
              <span>{{ annotation.text }}</span>
            </li>
          </ul>
          <button
            type="button"
            class="btn-primary vision-apply"
            data-vision-apply-draft
            :disabled="!canApplyDraft"
            @click="applyDraft"
          >
            填入待核对确认文本（需你核对修改）
          </button>
        </template>
      </div>
    </div>
  </section>
</template>

<style scoped>
.vision-assist {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
  min-width: 0;
}

.vision-panel {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: 0.65rem 0.7rem;
  border: 1px solid var(--ai-bd);
  border-radius: 0.65rem;
  background: var(--paper-bg);
  color: var(--paper-ink);
  font-size: 0.76rem;
}

.vision-preview {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 0.55rem;
}

.vision-preview img {
  display: block;
  width: 7.5rem;
  height: auto;
  max-height: 9rem;
  object-fit: contain;
  border: 1px solid var(--paper-rule);
  border-radius: 0.4rem;
  background: var(--paper-surface);
}

.vision-preview-meta {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  min-width: 0;
  color: var(--paper-ink-soft);
  font-size: 0.72rem;
  overflow-wrap: anywhere;
}

.vision-preview-meta strong {
  color: var(--paper-ink);
}

.vision-note,
.vision-declined,
.vision-error {
  margin: 0;
  line-height: 1.55;
}

.vision-note {
  color: var(--paper-muted);
  font-size: 0.72rem;
}

.vision-declined {
  padding: 0.35rem 0.45rem;
  border-left: 2px solid var(--warn-bd);
  background: var(--warn-bg);
  color: var(--warn);
}

.vision-error {
  padding: 0.35rem 0.45rem;
  border-left: 2px solid var(--wrong);
  background: var(--wrong-bg);
  color: var(--wrong);
}

.vision-start,
.vision-apply {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.3rem;
  align-self: flex-start;
  min-height: 36px;
  padding: 0 0.65rem;
  font-size: 0.75rem;
}

.vision-icon {
  width: 15px;
  height: 15px;
  flex: none;
}

.vision-result {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  padding: 0.5rem;
  border: 1px solid var(--paper-rule);
  border-radius: 0.5rem;
  background: var(--paper-surface);
}

.vision-result[data-vision-status='model_ready'] {
  border-color: var(--ai-bd);
}

.vision-result[data-vision-status='manual_text_only'],
.vision-result[data-vision-status='degraded'],
.vision-result[data-vision-status='exam_locked'] {
  border-color: var(--warn-bd);
  background: var(--warn-bg);
}

.vision-result-head {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  color: var(--paper-ink);
}

.vision-notices,
.vision-annotations {
  margin: 0;
  padding-left: 1.05rem;
  line-height: 1.55;
  color: var(--paper-ink-soft);
}

.vision-draft {
  width: 100%;
  resize: vertical;
  font-size: 0.78rem;
}

.vision-annotations li {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
}
</style>
