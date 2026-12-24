import { computed, onMounted, shallowRef } from 'vue';
import { apiRequest } from './client';

interface OfficialListeningSegmentMeta {
  type: string | null;
  segmentId: string;
  startMs: number;
  endMs: number;
  cueCount: number;
  timingSource: string;
  practiceTier: 'locked' | 'audio_only' | 'auto_aligned_practice' | 'verified_official';
  practiceReady: boolean;
  reviewState: string;
  totalItems: number;
  publishableItems: number;
  publishable: boolean;
  disabledReason: string | null;
}

export interface OfficialListeningSectionSegmentMeta {
  segmentId: string;
  startMs: number;
  endMs: number;
  numbers: number[];
  publishable: boolean;
  practiceReady: boolean;
}

export interface OfficialListeningSectionMeta {
  id: 'A' | 'B' | 'C';
  title: string;
  publishable: boolean;
  practiceReady: boolean;
  segments: OfficialListeningSectionSegmentMeta[];
}

interface OfficialCatalog {
  paperId: string;
  label: string;
  exam: string;
  canReviewAudio: boolean;
  hasLocalAudio: boolean;
  audioAvailable: boolean;
  wordBank: { paperId: string; title: string } | null;
  readingMaterials: Array<{
    paperId: string;
    materialId: string;
    type: string;
    title: string;
    publishable: boolean;
    disabledReason: string | null;
  }>;
  listeningSegments: OfficialListeningSegmentMeta[];
  listeningSections: OfficialListeningSectionMeta[];
  examReady: boolean;
  examDisabledReason: string | null;
  personalExamReady: boolean;
  personalExamDisabledReason: string | null;
}

// Keep reserved exam flows available only to the development regression suite.
export const previewReserved = import.meta.env.DEV && new URLSearchParams(location.search).has('reserved');
export const inStudyScope = (p: { exam: string }) => p.exam === 'CET4' || previewReserved;

export function studyTitle(title: string) {
  return title.replace(/^四六级/, '');
}

export function paperOption(label: string, title: string) {
  const subject = studyTitle(title).replace(/^\d{4}年\d+月(?:大学英语)?四级第[一二三123]套[ ·-]*/, '');
  return subject ? subject + ' · ' + label : label;
}

// Re-fetch on each page visit so edits from the review workbench take effect.
export function useOfficialCatalog() {
  const papers = shallowRef<OfficialCatalog[]>([]);
  onMounted(async () => {
    try {
      papers.value = (await apiRequest<{ papers: OfficialCatalog[] }>('/api/official/papers')).papers.filter(
        inStudyScope,
      );
    } catch {
      papers.value = [];
    }
  });
  return {
    papers,
    readingMaterials: computed(() =>
      papers.value.flatMap((p) => p.readingMaterials.map((m) => ({ ...m, label: p.label }))),
    ),
    listeningSegments: computed(() =>
      papers.value.flatMap((p) => p.listeningSegments.map((m) => ({ ...m, paperId: p.paperId, label: p.label }))),
    ),
    listeningSections: computed(() =>
      papers.value.flatMap((p) =>
        (p.listeningSections ?? []).map((section) => ({
          ...section,
          paperId: p.paperId,
          label: p.label,
        })),
      ),
    ),
  };
}
