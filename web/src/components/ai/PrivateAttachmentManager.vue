<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { FileImage, LoaderCircle, Paperclip, Trash2, Upload } from 'lucide-vue-next';
import {
  deleteMediaAsset,
  listMediaAttachments,
  mediaAssetUrl,
  uploadMediaAttachment,
  type MediaAsset,
} from '../../api/media';
import {
  privateUploadConsentRequest,
  useOutOfDeviceConsent,
} from '../../composables/useOutOfDeviceConsent';

const props = withDefaults(
  defineProps<{
    kind?: 'essay_photo' | 'handwriting_crop' | 'upload';
    paperId?: string;
    compact?: boolean;
    showList?: boolean;
    title?: string;
  }>(),
  {
    kind: 'essay_photo',
    paperId: undefined,
    compact: false,
    showList: true,
    title: '私有图片与附件',
  },
);

const emit = defineEmits<{ uploaded: [asset: MediaAsset]; deleted: [assetId: string] }>();
const { requestConsent } = useOutOfDeviceConsent();

const inputRef = ref<HTMLInputElement | null>(null);
const assets = ref<MediaAsset[]>([]);
const loading = ref(false);
const uploading = ref(false);
const error = ref('');
const notice = ref('');
let uploadSeq = 0;

async function refresh() {
  if (!props.showList) return;
  loading.value = true;
  try {
    assets.value = await listMediaAttachments();
  } catch {
    assets.value = [];
  } finally {
    loading.value = false;
  }
}

function chooseFile() {
  inputRef.value?.click();
}

async function handleFileChange(event: Event) {
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];
  target.value = '';
  if (!file) return;
  error.value = '';
  notice.value = '';
  if (file.size > 25 * 1024 * 1024) {
    error.value = '文件超过 25MB 上限，未上传。';
    return;
  }
  const seq = ++uploadSeq;
  uploading.value = true;
  try {
    const request = privateUploadConsentRequest({
      filename: file.name,
      kind: props.kind,
      mimeType: file.type || 'application/octet-stream',
      sizeBytes: file.size,
    });
    const decision = await requestConsent(request, { forcePrompt: true });
    if (seq !== uploadSeq) return;
    if (decision !== 'accepted') {
      notice.value = '你未同意上传，文件仅留在当前设备，未上传、不会重试。';
      return;
    }
    const dataBase64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result ?? '');
        const comma = result.indexOf(',');
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = () => reject(new Error('读取文件失败'));
      reader.readAsDataURL(file);
    });
    const asset = await uploadMediaAttachment({
      filename: file.name,
      mimeType: file.type,
      dataBase64,
      scope: request.uploadScope ?? 'private_upload',
      paperId: props.paperId,
      kind: request.uploadKind ?? props.kind,
      consent: {
        confirmed: true,
        destination: request.destinationCode ?? 'local_server',
        purpose: request.purpose.slice(0, 200),
        contentScopes: request.contentScopes ?? ['essay_photo'],
      },
    });
    if (seq !== uploadSeq) return;
    assets.value = [asset, ...assets.value.filter((item) => item.assetId !== asset.assetId)];
    notice.value = `已上传到你的私有附件库：${asset.filename}（仅本人可见，不自动识别）。`;
    emit('uploaded', asset);
  } catch (err) {
    if (seq === uploadSeq) {
      error.value = err instanceof Error ? err.message : '上传失败';
    }
  } finally {
    if (seq === uploadSeq) uploading.value = false;
  }
}

async function removeAsset(asset: MediaAsset) {
  if (!window.confirm(`删除私有附件「${asset.filename}」？删除后无法查看。`)) return;
  error.value = '';
  try {
    await deleteMediaAsset(asset.assetId);
    assets.value = assets.value.filter((item) => item.assetId !== asset.assetId);
    notice.value = `已删除附件 ${asset.filename}。`;
    emit('deleted', asset.assetId);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '删除失败';
  }
}

onMounted(() => {
  void refresh();
});
</script>

<template>
  <section class="private-attachments" :class="{ 'is-compact': compact }" data-private-attachments>
    <header class="private-att-head">
      <span class="private-att-title">
        <Paperclip class="private-att-icon" aria-hidden="true" />
        {{ title }}
      </span>
      <button
        type="button"
        class="btn-muted private-att-upload"
        data-private-upload-trigger
        :disabled="uploading"
        @click="chooseFile"
      >
        <LoaderCircle v-if="uploading" class="private-att-icon ai-spin" aria-hidden="true" />
        <Upload v-else class="private-att-icon" aria-hidden="true" />
        {{ uploading ? '上传中…' : '上传图片/文件' }}
      </button>
      <input
        ref="inputRef"
        type="file"
        class="private-att-input"
        accept="image/png,image/jpeg,image/webp,application/pdf"
        aria-label="选择要上传的私有图片或文件"
        data-private-upload-input
        @change="handleFileChange"
      />
    </header>
    <p class="private-att-note">
      上传前会展示内容范围、用途和目的地并要求你明确同意；不同意时不上传、不重试。上传本身不会自动识别；若之后选择家庭 Vision 辅助，每次调用前都会再次单独确认本次目的地、用途与范围；无可用模型时仅手动确认文本。
    </p>
    <p v-if="notice" class="private-att-notice" role="status">{{ notice }}</p>
    <p v-if="error" class="private-att-error" role="alert">{{ error }}</p>
    <div v-if="showList" class="private-att-list" data-private-attachment-list>
      <div v-if="loading" class="private-att-empty">正在读取私有附件…</div>
      <div v-else-if="assets.length === 0" class="private-att-empty">还没有私有附件。</div>
      <article v-for="asset in assets" :key="asset.assetId" class="private-att-item" :data-private-asset-id="asset.assetId">
        <FileImage class="private-att-item-icon" aria-hidden="true" />
        <div class="private-att-meta">
          <div class="private-att-name">{{ asset.filename }}</div>
          <div class="private-att-sub">
            {{ asset.mimeType }} · {{ (asset.sizeBytes / 1024).toFixed(1) }} KB · {{ asset.scope }}
          </div>
        </div>
        <a
          class="btn-muted private-att-open"
          :href="mediaAssetUrl(asset.assetId)"
          target="_blank"
          rel="noopener"
          :data-private-asset-open="asset.assetId"
        >
          查看
        </a>
        <button
          type="button"
          class="btn-muted private-att-delete"
          :aria-label="`删除附件 ${asset.filename}`"
          :data-private-asset-delete="asset.assetId"
          @click="removeAsset(asset)"
        >
          <Trash2 class="private-att-icon" aria-hidden="true" />
        </button>
      </article>
    </div>
  </section>
</template>

<style scoped>
.private-attachments {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: 0.7rem 0.8rem;
  border: 1px solid var(--paper-rule);
  border-radius: 0.65rem;
  background: var(--paper-surface);
  color: var(--paper-ink);
  font-size: 0.78rem;
}

.private-att-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
}

.private-att-title {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  font-weight: 700;
}

.private-att-icon {
  width: 15px;
  height: 15px;
}

.private-att-upload {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  min-height: 34px;
  font-size: 0.74rem;
}

.private-att-input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.private-att-note {
  margin: 0;
  color: var(--paper-muted);
  font-size: 0.72rem;
  line-height: 1.55;
}

.private-att-notice {
  margin: 0;
  color: var(--paper-ink-soft);
  font-size: 0.72rem;
}

.private-att-error {
  margin: 0;
  color: var(--wrong);
  font-size: 0.74rem;
}

.private-att-list {
  display: grid;
  gap: 0.35rem;
}

.private-att-empty {
  padding: 0.4rem 0;
  color: var(--paper-muted);
  font-size: 0.74rem;
}

.private-att-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
  padding: 0.4rem 0.5rem;
  border: 1px solid var(--paper-rule-soft);
  border-radius: 0.45rem;
  background: var(--paper-bg);
}

.private-att-item-icon {
  width: 15px;
  height: 15px;
  flex: none;
  color: var(--paper-muted);
}

.private-att-meta {
  flex: 1 1 10rem;
  min-width: 0;
}

.private-att-name {
  font-weight: 600;
  overflow-wrap: anywhere;
}

.private-att-sub {
  color: var(--paper-muted);
  font-size: 0.68rem;
}

.private-att-open,
.private-att-delete {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 0 0.45rem;
  font-size: 0.72rem;
  text-decoration: none;
}

.ai-spin {
  animation: private-spin 1s linear infinite;
}

@keyframes private-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
