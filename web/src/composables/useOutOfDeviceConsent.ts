import { readonly, ref } from 'vue';

export type OutOfDeviceConsentScope =
  | 'practice_ink'
  | 'exam_ink'
  | 'essay_photo'
  | 'handwriting_crop'
  | 'private_upload'
  | 'vision_transfer';
export type OutOfDeviceConsentStatus = 'granted' | 'declined';

export interface OutOfDeviceConsentRequest {
  scope: OutOfDeviceConsentScope;
  title: string;
  contentSummary: string[];
  purpose: string;
  destination: string;
  modeNote: string;
  acceptLabel?: string;
  declineLabel?: string;
  uploadScope?: 'private_upload' | 'ink_snapshot';
  uploadKind?: string;
  destinationCode?: 'local_server' | 'external_cloud';
  contentScopes?: string[];
}

export interface OutOfDeviceConsentRecord {
  scope: OutOfDeviceConsentScope;
  status: OutOfDeviceConsentStatus;
  contentSummary: string[];
  purpose: string;
  destination: string;
  decidedAt: string;
}

interface PendingConsent {
  request: OutOfDeviceConsentRequest;
  resolve: (decision: 'accepted' | 'declined') => void;
}

const CONSENT_STORAGE_KEY = 'inkprep.privateDataOutOfDeviceConsent.v1';

function loadRecords(): Record<string, OutOfDeviceConsentRecord> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(CONSENT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, OutOfDeviceConsentRecord>)
      : {};
  } catch {
    return {};
  }
}

const records = ref<Record<string, OutOfDeviceConsentRecord>>(loadRecords());
const pending = ref<PendingConsent | null>(null);
const queue: PendingConsent[] = [];

function persistRecords(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CONSENT_STORAGE_KEY, JSON.stringify(records.value));
  } catch {
    // Consent remains effective for this page even if storage is unavailable.
  }
}

export function outOfDeviceDestination(): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'InkPrep 应用服务端';
  return `InkPrep 家庭服务器（应用服务端 ${origin}）`;
}

export function practiceInkConsentRequest(): OutOfDeviceConsentRequest {
  return {
    scope: 'practice_ink',
    title: '练习手写笔迹将上传到家庭服务器',
    contentSummary: [
      '手写笔迹与下划线（含笔画坐标、颜色、粗细）',
      '对应的练习场次编号与题目/段落锚点',
    ],
    purpose: '跨设备同步练习草稿，支持断点续写与换设备恢复。',
    destination: outOfDeviceDestination(),
    modeNote:
      '不同意时，笔迹只保存在当前设备本机，不会上传，也不会自动重试；阅读、听力、选词和确认文本提交仍可使用。',
    declineLabel: '不同意，仅保存在本机',
    acceptLabel: '同意并上传',
  };
}

export function examInkConsentRequest(): OutOfDeviceConsentRequest {
  return {
    scope: 'exam_ink',
    title: '模考手写笔迹将同步到服务器',
    contentSummary: [
      '模考答题卡上的手写笔迹（含笔画坐标、颜色、粗细）',
      '对应场次编号、答题卡题目锚点与交卷快照',
    ],
    purpose: '开考后按考场协议保存答题卡，并保证交卷快照与重连恢复完整。',
    destination: outOfDeviceDestination(),
    modeNote:
      '不同意时不会开始模考；你仍可使用普通练习（笔迹仅保存在当前设备本机），不会静默丢稿。',
    declineLabel: '不同意，暂不开始模考',
    acceptLabel: '同意并继续',
  };
}

export function visionTransferConsentRequest(input: {
  assetId: string;
  filename: string;
  destination: 'local_server' | 'external_cloud';
  purpose: 'essay_annotation' | 'handwriting_ocr' | 'translation_review';
  contentScopes: string[];
}): OutOfDeviceConsentRequest {
  const purposeLabel =
    input.purpose === 'essay_annotation'
      ? '作文/翻译手写照片批注（结果仅作为待核对文本草稿，不写回原稿或答题）'
      : input.purpose === 'translation_review'
        ? '翻译手写稿审阅辅助（结果仅作为待核对文本草稿，不写回原稿或答题）'
        : '手写内容辅助转录（结果仅作为待核对文本草稿，不自动写入笔迹或答题）';
  const destinationLabel =
    input.destination === 'external_cloud'
      ? '外部云模型服务（external_cloud，仅在明确同意后本次发送）'
      : `InkPrep 家庭服务器 · 本地视觉处理（local_server；应用服务端 ${outOfDeviceDestination()})`;
  return {
    scope: 'vision_transfer',
    title: '本次图像将发送给 Vision 处理',
    contentSummary: [
      `附件：${input.filename}（${input.assetId}）`,
      `本次允许传输的内容范围：${input.contentScopes.join('、')}`,
      '仅用于本次模型调用，不写入官方题库、不改写手写笔迹或答题',
    ],
    purpose: purposeLabel,
    destination: destinationLabel,
    modeNote:
      '本次授权仅用于这一次 Vision 调用；不同意时不会调用模型，也不会自动重试。你仍可手动录入并核对确认文本；无可用本地视觉模型时不会伪造识别结果。',
    declineLabel: '不同意，仅手动录入',
    acceptLabel: '同意本次发送',
    destinationCode: input.destination,
    contentScopes: [...input.contentScopes],
  };
}

export function privateUploadConsentRequest(input: {
  filename: string;
  kind: 'essay_photo' | 'handwriting_crop' | 'upload';
  mimeType: string;
  sizeBytes: number;
  uploadScope?: 'private_upload' | 'ink_snapshot';
}): OutOfDeviceConsentRequest {
  const localScope: OutOfDeviceConsentScope =
    input.kind === 'essay_photo'
      ? 'essay_photo'
      : input.kind === 'handwriting_crop'
        ? 'handwriting_crop'
        : 'private_upload';
  const kindLabel =
    input.kind === 'essay_photo'
      ? '作文/翻译手写照片'
      : input.kind === 'handwriting_crop'
        ? '手写笔迹图片'
        : '私有图片/文件';
  const sizeMb = (input.sizeBytes / (1024 * 1024)).toFixed(2);
  const contentScopes =
    input.kind === 'essay_photo'
      ? ['essay_photo']
      : input.kind === 'handwriting_crop'
        ? ['handwriting']
        : ['private_upload'];
  const purpose =
    input.kind === 'essay_photo'
      ? '供你本人在写作/翻译批改时对照查看，不公开、不写入官方题库。'
      : input.kind === 'handwriting_crop'
        ? '供你本人在学习记录或 AI 参考中使用，不公开、不写入官方题库。'
        : '保存在你的私有附件库，仅本人可查看或删除。';
  return {
    scope: localScope,
    title: `${kindLabel}将上传到家庭服务器`,
    contentSummary: [
      `文件：${input.filename}（${input.mimeType}，约 ${sizeMb} MB）`,
      '原图/原文件字节与哈希（仅保存在你的私有空间，其他账号不可读取）',
    ],
    purpose,
    destination: outOfDeviceDestination(),
    modeNote:
      '不同意时不会上传，也不会自动重试；你仍可使用手动确认文本批注、练习与复习。当前不会自动 OCR 或把手写图片当成已识别文本。',
    declineLabel: '不同意，仅留在本机',
    acceptLabel: '同意并上传',
    uploadScope: input.uploadScope ?? (input.kind === 'handwriting_crop' ? 'ink_snapshot' : 'private_upload'),
    uploadKind: input.kind,
    destinationCode: 'local_server',
    contentScopes,
  };
}

function showNext(): void {
  if (pending.value || queue.length === 0) return;
  pending.value = queue.shift() ?? null;
}

export function hasOutOfDeviceConsent(scope: OutOfDeviceConsentScope): boolean {
  const record = records.value[scope];
  return record?.status === 'granted' && record.destination === outOfDeviceDestination();
}

export function outOfDeviceConsentDecision(
  scope: OutOfDeviceConsentScope,
): OutOfDeviceConsentStatus | 'undecided' {
  const record = records.value[scope];
  if (!record || record.destination !== outOfDeviceDestination()) return 'undecided';
  return record.status;
}

export function requestOutOfDeviceConsent(
  request: OutOfDeviceConsentRequest,
  options: { forcePrompt?: boolean } = {},
): Promise<'accepted' | 'declined'> {
  const destinationMatches = request.destination === outOfDeviceDestination();
  if (!options.forcePrompt && destinationMatches) {
    const record = records.value[request.scope];
    if (record?.status === 'granted') return Promise.resolve('accepted');
    if (record?.status === 'declined') return Promise.resolve('declined');
  }
  let settle!: (decision: 'accepted' | 'declined') => void;
  const promise = new Promise<'accepted' | 'declined'>((resolve) => {
    settle = resolve;
  });
  const entry: PendingConsent = {
    request,
    resolve: (decision) => {
      records.value = {
        ...records.value,
        [request.scope]: {
          scope: request.scope,
          status: decision === 'accepted' ? 'granted' : 'declined',
          contentSummary: request.contentSummary,
          purpose: request.purpose,
          destination: request.destination,
          decidedAt: new Date().toISOString(),
        },
      };
      persistRecords();
      settle(decision);
    },
  };
  queue.push(entry);
  showNext();
  return promise;
}

export function resolvePendingOutOfDeviceConsent(decision: 'accepted' | 'declined'): void {
  const current = pending.value;
  if (!current) return;
  pending.value = null;
  current.resolve(decision);
  showNext();
}

export function revokeOutOfDeviceConsent(scope: OutOfDeviceConsentScope): void {
  if (!(scope in records.value)) return;
  const next = { ...records.value };
  delete next[scope];
  records.value = next;
  persistRecords();
}

export function useOutOfDeviceConsent() {
  return {
    consents: readonly(records),
    pendingRequest: readonly(pending),
    hasConsent: hasOutOfDeviceConsent,
    decisionFor: outOfDeviceConsentDecision,
    requestConsent: requestOutOfDeviceConsent,
    resolvePending: resolvePendingOutOfDeviceConsent,
    revokeConsent: revokeOutOfDeviceConsent,
  };
}
