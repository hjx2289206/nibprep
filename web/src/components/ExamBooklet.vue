<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ChevronLeft, ChevronRight } from 'lucide-vue-next';
import type { ExamQuestion, ExamSection } from '@shared/examPaper';
import type { PaperStroke } from '@shared/paperInk';
import { QUESTION_TYPE_REGISTRY, type QuestionType } from '@shared/questionTypes';
import { useBlockPagination, type PaginationBlock } from '../composables/useBlockPagination';
import ParagraphLabel from './ParagraphLabel.vue';
import PaperPage from './PaperPage.vue';
import PaperChoices from './PaperChoices.vue';
import PaperBank from './PaperBank.vue';
import PaperIconBtn from './PaperIconBtn.vue';

interface ReviewItem {
  no: number;
  correct: string;
  chosen: string | null;
}

type ParagraphBlock = ExamSection['paragraphs'][number];
type PageKind = 'subjective' | 'word_bank' | 'choices';
type MatchRole = 'passage' | 'questions' | 'mixed';

interface MatchParagraphBlock extends PaginationBlock {
  kind: 'paragraph';
  id: string;
  sectionId: string;
  sectionIndex: number;
  paragraph: ParagraphBlock;
  paragraphIndex: number;
  label: string;
  anchorId: string;
}

interface MatchDividerBlock extends PaginationBlock {
  kind: 'divider';
  id: string;
  sectionId: string;
  sectionIndex: number;
  rangeLabel: string;
}

interface MatchQuestionBlock extends PaginationBlock {
  kind: 'question';
  id: string;
  sectionId: string;
  sectionIndex: number;
  question: ExamQuestion;
  anchorId: string;
}

type MatchBlock = MatchParagraphBlock | MatchDividerBlock | MatchQuestionBlock;

interface BookletPage {
  key: string;
  sectionId: string;
  sectionIndex: number;
  pageInSection: number;
  pagesInSection: number;
  section: ExamSection;
  paragraphs: ParagraphBlock[];
  questions: ExamQuestion[];
  kind: PageKind;
  question?: ExamQuestion;
  annotationAnchorId: string;
  matchRole?: MatchRole;
  matchBlocks?: MatchBlock[];
}

const props = defineProps<{
  attemptId: string;
  sections: ExamSection[];
  answers: Record<string, string>;
  texts: Record<string, string>;
  inkByItem: Record<string, PaperStroke[]>;
  readonly: boolean;
  review?: ReviewItem[];
  aiExplain?: boolean;
}>();

const emit = defineEmits<{
  choose: [id: string, key: string];
  text: [id: string, value: string];
  blurText: [id: string, value: string];
  inkChange: [id: string, strokes: PaperStroke[]];
  explain: [itemId: string];
}>();

const PARA_BUDGET = 2200;
const PARA_SPLIT_THRESHOLD = 2800;
const MATCH_BLOCK_GAP = 10;
/** 考场底部分页栏 52px + 纸面状态下沿留白（不依赖练习浮栏）。 */
const MATCH_BOTTOM_RESERVE = 80;
const MATCH_HEIGHT_TOLERANCE = 80;

function questionHasChoices(question: ExamQuestion): boolean {
  return question.options.length > 0 || question.choices.length > 0;
}

function isSubjectiveSection(section: ExamSection): boolean {
  if (section.type === 'cet_essay' || section.type === 'zh_en') return true;
  const spec = QUESTION_TYPE_REGISTRY[section.type as QuestionType];
  if (!spec?.isSubjective) return false;
  return section.questions.length === 0 || section.questions.every((q) => !questionHasChoices(q));
}

function isListeningSection(section: ExamSection): boolean {
  return (
    section.type.startsWith('listen_') ||
    Boolean(QUESTION_TYPE_REGISTRY[section.type as QuestionType]?.isListening)
  );
}

function chunkParagraphs(paragraphs: ParagraphBlock[]): ParagraphBlock[][] {
  if (paragraphs.length <= 1) return [paragraphs];
  const total = paragraphs.reduce((sum, p) => sum + p.label.length + p.text.length + 4, 0);
  if (total <= PARA_SPLIT_THRESHOLD) return [paragraphs];

  const chunks: ParagraphBlock[][] = [];
  let current: ParagraphBlock[] = [];
  let length = 0;
  for (const p of paragraphs) {
    const size = p.label.length + p.text.length + 4;
    if (current.length > 0 && length + size > PARA_BUDGET) {
      chunks.push(current);
      current = [];
      length = 0;
    }
    current.push(p);
    length += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks.length > 0 ? chunks : [paragraphs];
}

function splitQuestions(questions: ExamQuestion[], partCount: number): ExamQuestion[][] {
  if (partCount <= 1) return [questions];
  const base = Math.floor(questions.length / partCount);
  const remainder = questions.length % partCount;
  const groups: ExamQuestion[][] = [];
  let cursor = 0;
  for (let part = 0; part < partCount; part++) {
    const size = base + (part < remainder ? 1 : 0);
    groups.push(questions.slice(cursor, cursor + size));
    cursor += size;
  }
  return groups;
}

const pages = computed<BookletPage[]>(() => {
  const result: BookletPage[] = [];

  props.sections.forEach((section, sectionIndex) => {
    const questions = section.questions;
    const paragraphs = section.paragraphs;
    const sectionId = section.id;
    const anchorId = questions[0]?.id ?? sectionId;

    if (isSubjectiveSection(section)) {
      const items: (ExamQuestion | undefined)[] = questions.length > 0 ? questions : [undefined];
      items.forEach((question, index) => {
        result.push({
          key: `${sectionId}:subjective:${question?.id ?? index}`,
          sectionId,
          sectionIndex,
          pageInSection: index,
          pagesInSection: items.length,
          section,
          paragraphs,
          questions: question ? [question] : [],
          kind: 'subjective',
          question,
          annotationAnchorId: question?.id ?? anchorId,
        });
      });
      return;
    }

    if (section.type === 'word_bank') {
      result.push({
        key: `${sectionId}:bank:0`,
        sectionId,
        sectionIndex,
        pageInSection: 0,
        pagesInSection: 1,
        section,
        paragraphs,
        questions,
        kind: 'word_bank',
        annotationAnchorId: anchorId,
      });
      return;
    }

    if (section.type === 'paragraph_match') {
      for (const matchPage of matchBookletPages.value) {
        if (matchPage.sectionIndex === sectionIndex) result.push(matchPage);
      }
      return;
    }

    const chunks = chunkParagraphs(paragraphs);
    const questionGroups = splitQuestions(questions, chunks.length);
    chunks.forEach((chunk, index) => {
      result.push({
        key: `${sectionId}:page:${index}`,
        sectionId,
        sectionIndex,
        pageInSection: index,
        pagesInSection: chunks.length,
        section,
        paragraphs: chunk,
        questions: questionGroups[index] ?? [],
        kind: 'choices',
        annotationAnchorId: anchorId,
      });
    });
  });

  return result;
});

const pageIndex = ref(0);
const pinnedPageKey = ref<string | null>(null);
const safePageIndex = computed(() => {
  const length = pages.value.length;
  if (length === 0) return 0;
  return Math.min(Math.max(0, pageIndex.value), length - 1);
});
const currentPage = computed<BookletPage | null>(() => pages.value[safePageIndex.value] ?? null);

const sectionNav = computed(() => {
  const navs: { key: string; sectionIndex: number; label: string }[] = [];
  const seen = new Set<number>();
  pages.value.forEach((page) => {
    if (seen.has(page.sectionIndex)) return;
    seen.add(page.sectionIndex);
    const numbers = page.section.questions.map((q) => Number(q.no)).filter((n) => n > 0);
    const base = String(page.section.title || page.section.type || '试题').split(' · ')[0].trim();
    const minNo = numbers.length > 0 ? Math.min(...numbers) : 0;
    const maxNo = numbers.length > 0 ? Math.max(...numbers) : 0;
    const range = numbers.length > 0 ? (minNo === maxNo ? `${minNo}` : `${minNo}–${maxNo}`) : '';
    navs.push({
      key: `${page.sectionIndex}:${page.sectionId}`,
      sectionIndex: page.sectionIndex,
      label: range ? `${base} ${range}` : base,
    });
  });
  return navs;
});

const currentPageTitle = computed(() => {
  const page = currentPage.value;
  if (!page) return '';
  const title = String(page.section.title || page.section.type || '试题');
  if (page.pagesInSection > 1) {
    return `${title}（本区第 ${page.pageInSection + 1} / ${page.pagesInSection} 页）`;
  }
  return title;
});

const activeQuestionId = ref<string | null>(null);
const activeBlankId = ref<string | null>(null);

const reviewMap = computed(() => {
  const map = new Map<number, ReviewItem>();
  for (const item of props.review ?? []) map.set(item.no, item);
  return map;
});
const hasReview = computed(() => (props.review?.length ?? 0) > 0);

function reviewItemFor(question: ExamQuestion | undefined): ReviewItem | undefined {
  if (!question || !hasReview.value) return undefined;
  return reviewMap.value.get(question.no);
}

function valueFor(question: ExamQuestion): string | null {
  return props.answers[question.id] ?? reviewItemFor(question)?.chosen ?? null;
}

function correctFor(question: ExamQuestion): string | null {
  return reviewItemFor(question)?.correct ?? null;
}

function optionsFor(question: ExamQuestion): { key: string; text: string }[] {
  if (question.options.length > 0) return question.options;
  return question.choices.map((key) => ({ key, text: '' }));
}

function questionStem(question: ExamQuestion): string | undefined {
  return question.stem || undefined;
}

function reviewLine(question: ExamQuestion): string {
  const item = reviewItemFor(question);
  if (!item) return '';
  return item.chosen ? `所选 ${item.chosen} · 正解 ${item.correct}` : `未答 · 正解 ${item.correct}`;
}

function reviewToneClass(question: ExamQuestion): string {
  const item = reviewItemFor(question);
  if (!item) return '';
  return item.chosen && item.chosen === item.correct ? 'text-emerald-700' : 'text-red-700';
}

function bankParagraphs(page: BookletPage): string[] {
  return page.paragraphs.map((p) => p.text);
}

function bankBlanks(page: BookletPage): { id: string; no: number }[] {
  return page.questions.map((q) => ({ id: q.id, no: q.no }));
}

function bankCorrect(page: BookletPage): Record<string, string> | undefined {
  if (!hasReview.value) return undefined;
  const result: Record<string, string> = {};
  for (const question of page.questions) {
    const item = reviewItemFor(question);
    if (item) result[question.id] = item.correct;
  }
  return result;
}

const matchBlocks = computed<MatchBlock[]>(() => {
  const blocks: MatchBlock[] = [];
  props.sections.forEach((section, sectionIndex) => {
    if (section.type !== 'paragraph_match') return;
    section.paragraphs.forEach((paragraph, paragraphIndex) => {
      blocks.push({
        id: `${section.id}:block:p:${paragraphIndex}`,
        anchorId: `${section.id}:p-${paragraph.label || paragraphIndex}`,
        kind: 'paragraph',
        sectionId: section.id,
        sectionIndex,
        paragraph,
        paragraphIndex,
        label: paragraph.label,
      });
    });
    if (section.questions.length > 0) {
      const numbers = section.questions.map((q) => Number(q.no)).filter((n) => n > 0);
      const minNo = numbers.length > 0 ? Math.min(...numbers) : 0;
      const maxNo = numbers.length > 0 ? Math.max(...numbers) : 0;
      const rangeLabel = minNo > 0 ? (minNo === maxNo ? `${minNo}` : `${minNo}–${maxNo}`) : '';
      blocks.push({
        id: `${section.id}:block:divider`,
        kind: 'divider',
        sectionId: section.id,
        sectionIndex,
        rangeLabel,
        keepWithNext: true,
      });
      section.questions.forEach((question) => {
        blocks.push({
          id: `${section.id}:block:q:${question.id}`,
          anchorId: question.id,
          kind: 'question',
          sectionId: section.id,
          sectionIndex,
          question,
        });
      });
    }
  });
  return blocks;
});

const rootRef = ref<HTMLElement | null>(null);
const measureHostRef = ref<HTMLElement | null>(null);
const viewportHeight = ref(typeof window !== 'undefined' ? window.innerHeight : 800);
const layoutTick = ref(0);
const measureWidth = ref(0);

function measureContentWidth(): number {
  const root = rootRef.value;
  if (!root) return 0;
  const content = root.querySelector<HTMLElement>('[data-paper-surface] .paper-page__content');
  const subjective = currentPage.value?.kind === 'subjective';
  if (content && !subjective) {
    const rect = content.getBoundingClientRect();
    const style = window.getComputedStyle(content);
    const paddingX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    if (rect.width > 0) return Math.max(200, Math.round(rect.width - paddingX));
  }
  // 主观题纸面位于右侧窄列；按整卷全宽估算客观题纸面内容宽度（纸面边框 2px + 内容左右内边距 20.8px）。
  return Math.max(200, Math.round(root.clientWidth - 23));
}

function updateMeasureGeometry() {
  viewportHeight.value = window.visualViewport?.height ?? window.innerHeight;
  const width = measureContentWidth();
  if (width > 0) measureWidth.value = width;
  layoutTick.value += 1;
}

const availableMatchHeight = computed(() => {
  layoutTick.value;
  viewportHeight.value;
  const root = rootRef.value;
  const content = root?.querySelector<HTMLElement>('[data-paper-surface] .paper-page__content');
  if (!root || !content) return 420;
  const contentRect = content.getBoundingClientRect();
  const embeddedReview = props.review !== undefined || hasReview.value;
  // 独立考场按卷面在文档中的位置扣除顶栏；嵌在交卷复盘页内的卷面按视口内卷面高度取整屏可用高度。
  const topCost = embeddedReview
    ? contentRect.top - root.getBoundingClientRect().top
    : contentRect.top + window.scrollY;
  return Math.max(220, Math.round(viewportHeight.value - topCost - MATCH_BOTTOM_RESERVE));
});

const matchRevision = computed(() => {
  const parts: string[] = [String(measureWidth.value)];
  for (const block of matchBlocks.value) {
    if (block.kind !== 'question') continue;
    const question = block.question;
    const item = reviewItemFor(question);
    parts.push(
      `${question.id}:${props.answers[question.id] ?? ''}:${item?.chosen ?? ''}:${item?.correct ?? ''}`,
    );
  }
  return parts.join('|');
});

const matchPagination = useBlockPagination<MatchBlock>({
  blocks: () => matchBlocks.value,
  measureHost: measureHostRef,
  availableHeight: () => availableMatchHeight.value,
  gap: () => MATCH_BLOCK_GAP,
  revision: () => matchRevision.value,
  heightTolerance: MATCH_HEIGHT_TOLERANCE,
  debounceMs: 30,
});

const matchBookletPages = computed<BookletPage[]>(() => {
  const matchSections = props.sections
    .map((section, sectionIndex) => ({ section, sectionIndex }))
    .filter((entry) => entry.section.type === 'paragraph_match');
  if (matchSections.length === 0) return [];
  const fallbackSection = matchSections[0];
  const rawPages = matchPagination.pages.value;
  const built = rawPages.map((paginationPage, index) => {
    let blocks = paginationPage.blocks;
    let primarySectionIndex = blocks[0]?.sectionIndex ?? fallbackSection.sectionIndex;
    if (blocks.length === 0) {
      blocks = matchBlocks.value.filter((block) => block.sectionIndex === fallbackSection.sectionIndex);
      primarySectionIndex = fallbackSection.sectionIndex;
    }
    const section = props.sections[primarySectionIndex] ?? fallbackSection.section;
    const paragraphs = blocks
      .filter((block): block is MatchParagraphBlock => block.kind === 'paragraph')
      .map((block) => block.paragraph);
    const questions = blocks
      .filter((block): block is MatchQuestionBlock => block.kind === 'question')
      .map((block) => block.question);
    const role: MatchRole =
      paragraphs.length > 0 && questions.length > 0
        ? 'mixed'
        : questions.length > 0
          ? 'questions'
          : 'passage';
    const page: BookletPage = {
      key: `${section.id}:match:${index}`,
      sectionId: section.id,
      sectionIndex: primarySectionIndex,
      pageInSection: index,
      pagesInSection: rawPages.length,
      section,
      paragraphs,
      questions,
      kind: 'choices',
      annotationAnchorId: section.questions[0]?.id ?? section.id,
      matchRole: role,
      matchBlocks: blocks,
    };
    return page;
  });
  const totals = new Map<number, number>();
  const running = new Map<number, number>();
  for (const page of built) totals.set(page.sectionIndex, (totals.get(page.sectionIndex) ?? 0) + 1);
  for (const page of built) {
    const pageInSection = running.get(page.sectionIndex) ?? 0;
    running.set(page.sectionIndex, pageInSection + 1);
    page.pageInSection = pageInSection;
    page.pagesInSection = totals.get(page.sectionIndex) ?? 1;
  }
  return built;
});

const matchAssignments = computed<Record<string, Record<string, number[]>>>(() => {
  const map: Record<string, Record<string, number[]>> = {};
  for (const section of props.sections) {
    if (section.type !== 'paragraph_match') continue;
    const byLabel: Record<string, number[]> = {};
    for (const question of section.questions) {
      const chosen = props.answers[question.id] ?? reviewItemFor(question)?.chosen ?? null;
      if (!chosen) continue;
      (byLabel[chosen] ??= []).push(question.no);
    }
    map[section.id] = byLabel;
  }
  return map;
});

function assignedNosFor(sectionId: string, label: string): number[] {
  return matchAssignments.value[sectionId]?.[label] ?? [];
}

const struckBySection = ref<Record<string, Record<string, boolean>>>({});

function isStruck(sectionId: string, label: string): boolean {
  return Boolean(struckBySection.value[sectionId]?.[label]);
}

function toggleStruck(sectionId: string, label: string) {
  if (props.readonly || !label) return;
  const current = { ...(struckBySection.value[sectionId] ?? {}) };
  if (current[label]) delete current[label];
  else current[label] = true;
  struckBySection.value = { ...struckBySection.value, [sectionId]: current };
}

let geometryObserver: ResizeObserver | null = null;
let geometryFrame = 0;

function scheduleGeometryUpdate() {
  if (geometryFrame) return;
  geometryFrame = window.requestAnimationFrame(() => {
    geometryFrame = 0;
    updateMeasureGeometry();
  });
}

onMounted(async () => {
  updateMeasureGeometry();
  await nextTick();
  updateMeasureGeometry();
  void matchPagination.repaginate();
  window.addEventListener('resize', scheduleGeometryUpdate);
  window.addEventListener('orientationchange', scheduleGeometryUpdate);
  window.visualViewport?.addEventListener('resize', scheduleGeometryUpdate);
  if (typeof ResizeObserver !== 'undefined' && rootRef.value) {
    geometryObserver = new ResizeObserver(() => updateMeasureGeometry());
    geometryObserver.observe(rootRef.value);
  }
});

onBeforeUnmount(() => {
  if (geometryFrame) window.cancelAnimationFrame(geometryFrame);
  window.removeEventListener('resize', scheduleGeometryUpdate);
  window.removeEventListener('orientationchange', scheduleGeometryUpdate);
  window.visualViewport?.removeEventListener('resize', scheduleGeometryUpdate);
  geometryObserver?.disconnect();
  geometryObserver = null;
});

function objectiveClasses(page: BookletPage) {
  const listening = isListeningSection(page.section);
  return {
    'exam-booklet__objective--reading': !listening && page.paragraphs.length > 0 && page.questions.length > 0,
    'exam-booklet__objective--listening': listening,
  };
}

function isParagraphMatchPage(page: BookletPage): boolean {
  return page.section.type === 'paragraph_match';
}

const subjectivePageNo = ref<Record<string, number>>({});
const subjectivePageExtra = ref<Record<string, number>>({});

function paperPageCount(itemId: string): number {
  let max = 1;
  for (const stroke of props.inkByItem[itemId] ?? []) {
    if (stroke.pageNo > max) max = stroke.pageNo;
  }
  return Math.max(max, subjectivePageExtra.value[itemId] ?? 1);
}

function paperPageNo(itemId: string): number {
  const current = subjectivePageNo.value[itemId] ?? 1;
  return Math.min(Math.max(1, current), paperPageCount(itemId));
}

function changeWritingPage(itemId: string, delta: number) {
  const next = Math.min(Math.max(1, paperPageNo(itemId) + delta), paperPageCount(itemId));
  subjectivePageNo.value = { ...subjectivePageNo.value, [itemId]: next };
}

function addWritingPage(itemId: string) {
  if (props.readonly) return;
  const next = paperPageCount(itemId) + 1;
  subjectivePageExtra.value = { ...subjectivePageExtra.value, [itemId]: next };
  subjectivePageNo.value = { ...subjectivePageNo.value, [itemId]: next };
}

function pageAnchorId(page: BookletPage): string {
  return page.kind === 'subjective' ? page.question?.id || page.annotationAnchorId : page.annotationAnchorId;
}

function pageQuestionId(page: BookletPage): string {
  return page.question?.id ?? page.annotationAnchorId;
}

function pageQuestionStem(page: BookletPage): string | undefined {
  return page.question ? questionStem(page.question) : undefined;
}

function pageQuestionNo(page: BookletPage): number {
  return page.question?.no ?? 0;
}

function pagePaperNo(page: BookletPage): number {
  return page.kind === 'subjective' ? paperPageNo(pageAnchorId(page)) : page.pageInSection + 1;
}

function pagePaperCount(page: BookletPage): number {
  return page.kind === 'subjective' ? paperPageCount(pageAnchorId(page)) : page.pagesInSection;
}

function pageInk(page: BookletPage): PaperStroke[] {
  return props.inkByItem[pageAnchorId(page)] ?? [];
}

function handlePageInk(strokes: PaperStroke[]) {
  const page = currentPage.value;
  if (!page || props.readonly) return;
  const anchor = pageAnchorId(page);
  if (!anchor) return;
  emit('inkChange', anchor, strokes);
}

const sectionsSignature = computed(() =>
  props.sections.map((section) => `${section.id}:${section.type}:${section.questions.length}`).join('|'),
);

watch(sectionsSignature, () => {
  pageIndex.value = 0;
  pinnedPageKey.value = null;
  activeBlankId.value = null;
  activeQuestionId.value = null;
});

// 重排（旋屏/窗口变化）后按页面 key 保持当前题页，避免匹配分页数量变化导致跳到相邻分区。
watch(
  () => pages.value.map((page) => page.key),
  (keys) => {
    if (keys.length <= 0) {
      pageIndex.value = 0;
      pinnedPageKey.value = null;
      return;
    }
    if (pinnedPageKey.value) {
      const index = keys.indexOf(pinnedPageKey.value);
      if (index >= 0) {
        if (pageIndex.value !== index) pageIndex.value = index;
        return;
      }
    }
    const clamped = Math.min(Math.max(0, pageIndex.value), keys.length - 1);
    if (pageIndex.value !== clamped) pageIndex.value = clamped;
    pinnedPageKey.value = keys[clamped] ?? null;
  },
);

watch(
  () => currentPage.value?.key ?? '',
  async () => {
    await nextTick();
    updateMeasureGeometry();
  },
);

function goPage(delta: number) {
  const length = pages.value.length;
  if (length === 0) return;
  const next = Math.min(Math.max(0, safePageIndex.value + delta), length - 1);
  if (next === pageIndex.value) return;
  pageIndex.value = next;
  pinnedPageKey.value = pages.value[next]?.key ?? null;
  activeQuestionId.value = null;
  activeBlankId.value = null;
}

function jumpToSection(sectionIndex: number) {
  const index = pages.value.findIndex((page) => page.sectionIndex === sectionIndex);
  if (index < 0) return;
  pageIndex.value = index;
  pinnedPageKey.value = pages.value[index]?.key ?? null;
  activeQuestionId.value = null;
  activeBlankId.value = null;
}

function onChoose(id: string, key: string) {
  if (props.readonly) return;
  activeQuestionId.value = id;
  activeBlankId.value = id;
  emit('choose', id, key);
}

function onBankChoose(id: string, key: string) {
  if (props.readonly) return;
  activeBlankId.value = id;
  emit('choose', id, key);
  const page = currentPage.value;
  if (!page || page.kind !== 'word_bank') return;
  const startIndex = page.questions.findIndex((question) => question.id === id);
  if (startIndex < 0) return;
  const effectiveAnswers: Record<string, string> = { ...props.answers, [id]: key };
  for (let step = 1; step < page.questions.length; step++) {
    const next = page.questions[(startIndex + step) % page.questions.length];
    if (!effectiveAnswers[next.id]) {
      activeBlankId.value = next.id;
      break;
    }
  }
}

function onFocusQuestion(id: string) {
  activeQuestionId.value = id;
}

function onFocusBlank(id: string) {
  activeBlankId.value = id;
}

function textValue(id: string): string {
  return props.texts[id] ?? '';
}

function onTextInput(id: string, event: Event) {
  if (props.readonly) return;
  const target = event.target as HTMLTextAreaElement | null;
  emit('text', id, target?.value ?? '');
}

function onTextBlur(id: string, event: Event) {
  if (props.readonly) return;
  const target = event.target as HTMLTextAreaElement | null;
  emit('blurText', id, target?.value ?? '');
}
</script>

<template>
  <article
    ref="rootRef"
    class="paper-shell exam-booklet min-w-0"
    data-exam-booklet
    :data-page-count="pages.length"
    :data-page-key="currentPage ? currentPage.key : ''"
    :data-page-role="currentPage && currentPage.matchRole ? currentPage.matchRole : ''"
    :data-section-type="currentPage ? currentPage.section.type : ''"
  >
    <template v-if="currentPage">
      <header class="paper-bar exam-booklet__bar flex flex-wrap items-center gap-2 border-b border-stone-200 pb-2">
        <div class="mr-auto min-w-0">
          <h2 class="paper-title text-base font-bold text-stone-900">{{ currentPageTitle }}</h2>
          <p class="mt-0.5 text-[11px] text-stone-500">
            第 {{ safePageIndex + 1 }} / {{ pages.length }} 页
            <template v-if="hasReview"> · 红笔复盘</template>
          </p>
        </div>

        <nav class="exam-booklet__nav flex flex-wrap items-center gap-1" aria-label="试卷分区">
          <button
            v-for="nav in sectionNav"
            :key="nav.key"
            type="button"
            class="btn-muted exam-booklet__nav-btn min-h-9 px-2.5 py-1 text-xs"
            :aria-pressed="currentPage.sectionIndex === nav.sectionIndex"
            :data-section-jump="nav.sectionIndex"
            @click="jumpToSection(nav.sectionIndex)"
          >
            {{ nav.label }}
          </button>
        </nav>

        <div class="exam-booklet__pager flex items-center gap-1">
          <PaperIconBtn label="上一页" :disabled="safePageIndex <= 0" @click="goPage(-1)">
            <ChevronLeft />
          </PaperIconBtn>
          <PaperIconBtn
            label="下一页"
            :disabled="safePageIndex >= pages.length - 1"
            @click="goPage(1)"
          >
            <ChevronRight />
          </PaperIconBtn>
        </div>
      </header>

      <div v-if="currentPage.kind === 'subjective'" class="exam-booklet__subjective">
        <div class="exam-booklet__subjective-left">
          <div
            v-if="currentPage.paragraphs.length"
            class="paper-text paper-serif exam-booklet__subjective-text space-y-2 text-[15px] leading-7 text-stone-800"
          >
            <p
              v-for="(paragraph, index) in currentPage.paragraphs"
              :key="index"
              :data-paragraph-id="`${currentPage.sectionId}:p-${paragraph.label || index}`"
            >
              <b v-if="paragraph.label">{{ paragraph.label }}. </b>{{ paragraph.text }}
            </p>
          </div>

          <template v-if="currentPage.question">
            <p
              v-if="pageQuestionStem(currentPage)"
              class="paper-text paper-serif text-sm font-semibold"
            >
              {{ pageQuestionNo(currentPage) > 0 ? pageQuestionNo(currentPage) + '. ' : ''
              }}{{ pageQuestionStem(currentPage) }}
            </p>

            <label class="block text-xs font-semibold text-stone-600">
              {{ currentPage.section.type === 'zh_en' ? '翻译文本草稿' : '作文文本草稿' }}
              <textarea
                :value="textValue(pageQuestionId(currentPage))"
                :disabled="readonly"
                rows="4"
                class="mt-1 block w-full rounded-xl border border-stone-300 bg-paper p-3 text-sm text-stone-900 disabled:opacity-60"
                :placeholder="
                  currentPage.section.type === 'zh_en'
                    ? '输入翻译文本（纸面手写另存）'
                    : '输入作文文本（纸面手写另存）'
                "
                @input="onTextInput(pageQuestionId(currentPage), $event)"
                @blur="onTextBlur(pageQuestionId(currentPage), $event)"
              />
            </label>

            <div class="exam-booklet__writing-pager flex flex-wrap items-center gap-2 text-xs text-stone-600">
              <PaperIconBtn
                label="书写纸上一页"
                :disabled="paperPageNo(pageQuestionId(currentPage)) <= 1"
                @click="changeWritingPage(pageQuestionId(currentPage), -1)"
              >
                <ChevronLeft />
              </PaperIconBtn>
              <span>书写纸 {{ paperPageNo(pageQuestionId(currentPage)) }} / {{ paperPageCount(pageQuestionId(currentPage)) }} 页</span>
              <PaperIconBtn
                label="书写纸下一页"
                :disabled="paperPageNo(pageQuestionId(currentPage)) >= paperPageCount(pageQuestionId(currentPage))"
                @click="changeWritingPage(pageQuestionId(currentPage), 1)"
              >
                <ChevronRight />
              </PaperIconBtn>
              <button
                v-if="!readonly"
                type="button"
                class="btn-muted min-h-9 px-2.5 py-1 text-xs"
                @click="addWritingPage(pageQuestionId(currentPage))"
              >
                书写纸加页
              </button>
              <button
                v-if="aiExplain && hasReview && pageQuestionId(currentPage)"
                type="button"
                class="exam-booklet__ai-btn"
                :data-ai-explain-item="pageQuestionId(currentPage)"
                @click="emit('explain', pageQuestionId(currentPage))"
              >
                AI 讲解
              </button>
            </div>
          </template>
        </div>

        <div class="exam-booklet__subjective-right">
          <PaperPage
            :attempt-id="attemptId"
            :anchor-id="pageAnchorId(currentPage)"
            :page-no="pagePaperNo(currentPage)"
            :readonly="readonly"
            :ink="pageInk(currentPage)"
            :writing="true"
            :line-spacing="currentPage.section.type === 'zh_en' ? 38 : 36"
            :page-count="pagePaperCount(currentPage)"
            @ink-change="handlePageInk"
          />
        </div>
      </div>

      <PaperPage
        v-else
        :attempt-id="attemptId"
        :anchor-id="pageAnchorId(currentPage)"
        :page-no="pagePaperNo(currentPage)"
        :readonly="readonly"
        :ink="pageInk(currentPage)"
        :page-count="pagePaperCount(currentPage)"
        @ink-change="handlePageInk"
      >
        <div v-if="currentPage.kind === 'word_bank'" class="exam-booklet__bank min-w-0">
          <PaperBank
            :paragraphs="bankParagraphs(currentPage)"
            :words="currentPage.section.words"
            :blanks="bankBlanks(currentPage)"
            :answers="answers"
            :active-id="activeBlankId || undefined"
            :disabled="readonly"
            :correct="bankCorrect(currentPage)"
            @choose="onBankChoose"
            @focus-blank="onFocusBlank"
          />
          <div v-if="hasReview" class="exam-booklet__bank-review mt-3 space-y-1 border-t border-stone-200 pt-2">
            <div
              v-for="question in currentPage.questions"
              :key="'review-' + question.id"
              class="exam-booklet__review-row flex flex-wrap items-center justify-between gap-2"
            >
              <p
                class="text-xs font-semibold"
                :class="reviewToneClass(question)"
                :data-review-item="question.id"
                :data-chosen="reviewItemFor(question)?.chosen || ''"
                :data-correct="reviewItemFor(question)?.correct || ''"
              >
                {{ reviewLine(question) }}
              </p>
              <button
                v-if="aiExplain"
                type="button"
                class="exam-booklet__ai-btn"
                :data-ai-explain-item="question.id"
                @click="emit('explain', question.id)"
              >
                AI 讲解
              </button>
            </div>
          </div>
        </div>

        <template v-else-if="isParagraphMatchPage(currentPage)">
          <div class="exam-booklet__objective exam-booklet__objective--match min-w-0">
            <div class="exam-booklet__blocks paper-serif">
              <div
                v-for="block in currentPage.matchBlocks ?? []"
                :key="block.id"
                class="exam-booklet__match-block"
                :class="`exam-booklet__match-block--${block.kind}`"
              >
                <template v-if="block.kind === 'paragraph'">
                  <div class="exam-booklet__match-paragraph" :data-paragraph-id="block.anchorId">
                    <ParagraphLabel
                      v-if="block.label"
                      :label="block.label"
                      :struck="isStruck(block.sectionId, block.label)"
                      :assigned-nos="assignedNosFor(block.sectionId, block.label)"
                      :interactive="!readonly"
                      :disabled="readonly"
                      @toggle="toggleStruck(block.sectionId, block.label)"
                    />
                    <span class="exam-booklet__match-paragraph-text">{{ block.paragraph.text }}</span>
                  </div>
                </template>
                <div
                  v-else-if="block.kind === 'divider'"
                  class="exam-booklet__match-divider"
                  role="separator"
                >
                  <span v-if="block.rangeLabel" class="exam-booklet__match-divider-label"
                    >Questions {{ block.rangeLabel }}</span
                  >
                </div>
                <div v-else class="exam-booklet__question" :data-question-id="block.question.id">
                  <template v-if="questionHasChoices(block.question)">
                    <PaperChoices
                      :id="block.question.id"
                      :no="block.question.no"
                      :options="optionsFor(block.question)"
                      :stem="questionStem(block.question)"
                      :value="valueFor(block.question)"
                      :correct="correctFor(block.question)"
                      :disabled="readonly"
                      :active="activeQuestionId === block.question.id"
                      @choose="(key) => onChoose(block.question.id, key)"
                      @focus-question="onFocusQuestion(block.question.id)"
                    />
                  </template>
                  <template v-else>
                    <p v-if="questionStem(block.question)" class="paper-serif text-sm font-semibold">
                      {{ block.question.no > 0 ? block.question.no + '. ' : ''
                      }}{{ questionStem(block.question) }}
                    </p>
                    <textarea
                      :value="textValue(block.question.id)"
                      :disabled="readonly"
                      rows="4"
                      class="block w-full rounded-xl border border-stone-300 bg-paper p-3 text-sm disabled:opacity-60"
                      @input="onTextInput(block.question.id, $event)"
                      @blur="onTextBlur(block.question.id, $event)"
                    />
                  </template>
                  <div
                    v-if="reviewItemFor(block.question)"
                    class="exam-booklet__review-row flex flex-wrap items-center justify-between gap-2"
                  >
                    <p
                      class="exam-booklet__review-line text-xs font-semibold"
                      :class="reviewToneClass(block.question)"
                      :data-review-item="block.question.id"
                      :data-chosen="reviewItemFor(block.question)?.chosen || ''"
                      :data-correct="reviewItemFor(block.question)?.correct || ''"
                    >
                      {{ reviewLine(block.question) }}
                    </p>
                    <button
                      v-if="aiExplain"
                      type="button"
                      class="exam-booklet__ai-btn"
                      :data-ai-explain-item="block.question.id"
                      @click="emit('explain', block.question.id)"
                    >
                      AI 讲解
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </template>

        <div v-else class="exam-booklet__objective min-w-0" :class="objectiveClasses(currentPage)">
          <div
            v-if="currentPage.paragraphs.length"
            class="paper-text paper-serif exam-booklet__passage space-y-3 text-[15px] leading-7 text-stone-800"
          >
            <p
              v-for="(paragraph, index) in currentPage.paragraphs"
              :key="index"
              :data-paragraph-id="`${currentPage.sectionId}:p-${paragraph.label || index}`"
            >
              <b v-if="paragraph.label">{{ paragraph.label }}. </b>{{ paragraph.text }}
            </p>
          </div>

          <div
            v-if="currentPage.section.words.length"
            class="paper-serif flex flex-wrap gap-x-4 gap-y-1 rounded-xl bg-stone-100/70 p-3 text-sm"
          >
            <span v-for="word in currentPage.section.words" :key="word">{{ word }}</span>
          </div>

          <div
            v-if="currentPage.questions.length"
            class="exam-booklet__questions"
          >
            <div
              v-for="question in currentPage.questions"
              :key="question.id"
              class="exam-booklet__question"
              :data-question-id="question.id"
            >
              <template v-if="questionHasChoices(question)">
                <PaperChoices
                  :id="question.id"
                  :no="question.no"
                  :options="optionsFor(question)"
                  :stem="questionStem(question)"
                  :value="valueFor(question)"
                  :correct="correctFor(question)"
                  :disabled="readonly"
                  :active="activeQuestionId === question.id"
                  @choose="(key) => onChoose(question.id, key)"
                  @focus-question="onFocusQuestion(question.id)"
                />
              </template>
              <template v-else>
                <p v-if="questionStem(question)" class="paper-serif text-sm font-semibold">
                  {{ question.no > 0 ? question.no + '. ' : '' }}{{ questionStem(question) }}
                </p>
                <textarea
                  :value="textValue(question.id)"
                  :disabled="readonly"
                  rows="4"
                  class="block w-full rounded-xl border border-stone-300 bg-paper p-3 text-sm disabled:opacity-60"
                  @input="onTextInput(question.id, $event)"
                  @blur="onTextBlur(question.id, $event)"
                />
              </template>

              <div
                v-if="reviewItemFor(question)"
                class="exam-booklet__review-row flex flex-wrap items-center justify-between gap-2"
              >
                <p
                  class="exam-booklet__review-line text-xs font-semibold"
                  :class="reviewToneClass(question)"
                  :data-review-item="question.id"
                  :data-chosen="reviewItemFor(question)?.chosen || ''"
                  :data-correct="reviewItemFor(question)?.correct || ''"
                >
                  {{ reviewLine(question) }}
                </p>
                <button
                  v-if="aiExplain"
                  type="button"
                  class="exam-booklet__ai-btn"
                  :data-ai-explain-item="question.id"
                  @click="emit('explain', question.id)"
                >
                  AI 讲解
                </button>
              </div>
            </div>
          </div>

          <p
            v-if="currentPage.pagesInSection > 1 && currentPage.pageInSection < currentPage.pagesInSection - 1"
            class="exam-booklet__continue text-xs text-stone-500"
          >
            本区未完，请点「下一页」继续。
          </p>
        </div>
      </PaperPage>
    </template>

    <p v-else class="p-4 text-sm text-stone-500">暂无试题。</p>

    <Teleport to="body">
      <div
        v-if="matchBlocks.length > 0"
        ref="measureHostRef"
        class="exam-booklet paper-shell exam-booklet__measure-host"
        aria-hidden="true"
        inert
        :style="{ width: (measureWidth || 640) + 'px' }"
      >
        <div class="exam-booklet__objective exam-booklet__objective--match min-w-0">
          <div class="exam-booklet__blocks paper-serif">
            <div
              v-for="block in matchBlocks"
              :key="block.id"
              class="exam-booklet__match-block"
              :class="`exam-booklet__match-block--${block.kind}`"
              :data-paginate-block="block.id"
            >
              <template v-if="block.kind === 'paragraph'">
                <div class="exam-booklet__match-paragraph">
                  <ParagraphLabel v-if="block.label" :label="block.label" :interactive="false" />
                  <span class="exam-booklet__match-paragraph-text">{{ block.paragraph.text }}</span>
                </div>
              </template>
              <div
                v-else-if="block.kind === 'divider'"
                class="exam-booklet__match-divider"
                role="separator"
              >
                <span v-if="block.rangeLabel" class="exam-booklet__match-divider-label"
                  >Questions {{ block.rangeLabel }}</span
                >
              </div>
              <div v-else class="exam-booklet__question">
                <template v-if="questionHasChoices(block.question)">
                  <PaperChoices
                    :id="block.question.id"
                    :no="block.question.no"
                    :options="optionsFor(block.question)"
                    :stem="questionStem(block.question)"
                    :value="valueFor(block.question)"
                    :correct="correctFor(block.question)"
                    :disabled="readonly"
                    :active="false"
                  />
                </template>
                <template v-else>
                  <p v-if="questionStem(block.question)" class="paper-serif text-sm font-semibold">
                    {{ block.question.no > 0 ? block.question.no + '. ' : ''
                    }}{{ questionStem(block.question) }}
                  </p>
                  <textarea
                    :value="textValue(block.question.id)"
                    disabled
                    rows="4"
                    class="block w-full rounded-xl border border-stone-300 bg-paper p-3 text-sm disabled:opacity-60"
                  />
                </template>
                <p
                  v-if="reviewItemFor(block.question)"
                  class="exam-booklet__review-line text-xs font-semibold"
                  :class="reviewToneClass(block.question)"
                >
                  {{ reviewLine(block.question) }}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
  </article>
</template>

<style scoped>
.exam-booklet.paper-shell {
  width: 100%;
  max-width: none;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

@media (min-width: 768px) {
  .exam-booklet.paper-shell {
    margin: 0;
    border: 0;
    box-shadow: none;
  }
}

.exam-booklet__bar {
  margin: 0 0 0.25rem;
  padding: 0 0 0.25rem;
  gap: 0.15rem 0.45rem;
}

.exam-booklet__bar .paper-title {
  font-size: 0.95rem;
  line-height: 1.15;
}

.exam-booklet__bar p {
  margin: 0;
  font-size: 10px;
  line-height: 1.2;
}

.exam-booklet__nav,
.exam-booklet__pager {
  gap: 2px;
}

.exam-booklet__pager {
  gap: 8px;
}

.exam-booklet__nav-btn {
  min-width: 0;
  min-height: 24px;
  padding: 1px 7px;
  font-size: 11px;
  line-height: 1.25;
  border-radius: 4px;
}

/* PaperPage 在考卷内收紧工具栏、状态与徽标，避免占用单屏高度或遮挡题面 */
.exam-booklet :deep(.paper-page) {
  gap: 0.2rem;
}

.exam-booklet :deep(.paper-page__toolbar-wrap) {
  position: static;
}

.exam-booklet :deep(.paper-page__toolbar) {
  gap: 2px;
  padding: 2px 3px;
  border-radius: 6px;
  font-size: 10px;
  line-height: 1;
}

.exam-booklet :deep(.paper-page__toolbar button) {
  min-width: 24px;
  min-height: 24px;
  padding: 0 4px;
  font-size: 10px;
  border-radius: 4px;
}

.exam-booklet :deep(.paper-page__group) {
  gap: 1px;
  padding: 1px;
  border-radius: 5px;
}

.exam-booklet :deep(.paper-page__icon-btn) {
  width: 24px;
  padding: 0;
}

.exam-booklet :deep(.paper-page__toggle) {
  padding: 0 4px;
}

.exam-booklet :deep(.paper-page__select) {
  min-height: 24px;
  height: 24px;
  max-width: 6.5rem;
  padding: 0 2px;
  font-size: 10px;
  border-radius: 4px;
}

.exam-booklet :deep(.paper-page__sheet) {
  border-radius: 0.5rem;
}

.exam-booklet :deep(.paper-page__content) {
  padding: 0.45rem 0.65rem;
}

.exam-booklet :deep(.paper-page__status) {
  font-size: 10px;
  line-height: 1.15;
}

.exam-booklet :deep(.paper-page__badge) {
  position: static;
  display: flex;
  width: max-content;
  margin: 0 0 0 auto;
  padding: 0 4px;
  border-radius: 3px;
  font-size: 9px;
  line-height: 1.35;
}

.exam-booklet__subjective {
  display: grid;
  grid-template-columns: minmax(0, 1fr) clamp(240px, 40vh, 360px);
  gap: 0.85rem;
  align-items: start;
}

.exam-booklet__subjective-left {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  min-width: 0;
}

.exam-booklet__subjective-text {
  margin: 0;
  font-size: 0.86rem;
  line-height: 1.55;
}

.exam-booklet__subjective-text p {
  margin: 0;
}

.exam-booklet__subjective-left textarea {
  min-height: 0;
  padding: 0.45rem 0.55rem;
  font-size: 0.84rem;
  line-height: 1.45;
}

.exam-booklet__review-row {
  margin-top: 0.25rem;
}

.exam-booklet__ai-btn {
  flex-shrink: 0;
  min-height: 28px;
  border: 1px solid var(--ai-bd, #d8ccf5);
  border-radius: 999px;
  background: var(--ai-soft, #f5f0ff);
  padding: 0.15rem 0.6rem;
  font-size: 0.7rem;
  font-weight: 600;
  line-height: 1.25;
  color: var(--ai, #5b3fd6);
}

.exam-booklet__ai-btn:hover {
  border-color: var(--ai, #5b3fd6);
}

.exam-booklet__writing-pager {
  gap: 0.25rem 0.4rem;
  font-size: 0.72rem;
}

.exam-booklet__writing-pager button {
  min-width: 0;
  min-height: 24px;
  padding: 1px 7px;
  font-size: 11px;
  line-height: 1.25;
  border-radius: 4px;
}

.exam-booklet__subjective-right {
  min-width: 0;
}

.exam-booklet__subjective-right :deep(.paper-page__sheet--writing) {
  width: 100%;
}

/* 客观题：阅读正文与题目左右列；听力整节单列逐题纵向排版 */
.exam-booklet__objective {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  min-width: 0;
}

.exam-booklet__objective .paper-text {
  margin: 0;
  font-size: 0.8rem;
  line-height: 1.42;
}

.exam-booklet__objective .paper-text p {
  margin: 0;
}

.exam-booklet__objective .paper-text p + p {
  margin-top: 0.35rem;
}

.exam-booklet__objective--reading {
  display: grid;
  grid-template-columns: minmax(0, 1.08fr) minmax(0, 0.92fr);
  gap: 0.35rem 0.9rem;
  align-items: start;
}

.exam-booklet__objective--reading .exam-booklet__passage {
  min-width: 0;
}

.exam-booklet__objective--reading .exam-booklet__questions {
  min-width: 0;
}

.exam-booklet__objective--listening .exam-booklet__questions {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  align-items: stretch;
}

/* 段落匹配：实测整段顺序装箱，段落与 36–45 题在同一纸面单列流中自然衔接 */
.exam-booklet__objective--match {
  display: block;
}

.exam-booklet__blocks {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  color: var(--paper-ink, #1d1b18);
}

.exam-booklet__match-block {
  min-width: 0;
}

.exam-booklet__match-paragraph {
  display: flex;
  align-items: flex-start;
  gap: 0.45rem;
  margin: 0;
  font-size: 0.8rem;
  line-height: 1.42;
}

.exam-booklet__match-paragraph-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
}

.exam-booklet__match-divider {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding-top: 0.3rem;
  border-top: 1px solid var(--paper-rule, #d8d0c1);
  color: var(--paper-muted, #756f65);
  font-size: 0.7rem;
  line-height: 1.25;
  letter-spacing: 0.03em;
}

.exam-booklet__match-divider-label {
  min-width: 0;
  white-space: nowrap;
}

.exam-booklet__objective--match .exam-booklet__question {
  break-inside: avoid;
}

.exam-booklet__measure-host {
  position: absolute;
  top: 0;
  left: 0;
  z-index: -1;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  box-shadow: none;
  visibility: hidden;
  pointer-events: none;
  color: var(--paper-ink, #1c1917);
  font-size: 12px;
  line-height: 1;
  overflow-wrap: anywhere;
}

.exam-booklet__continue {
  margin: 0;
  font-size: 11px;
}

.exam-booklet__questions {
  display: flex;
  flex-direction: column;
  gap: 0.12rem;
  min-width: 0;
}

.exam-booklet__question {
  min-width: 0;
}

.exam-booklet__review-line {
  margin: 0.05rem 0 0;
  font-size: 0.68rem;
  line-height: 1.25;
}

/* PaperChoices 紧凑化：避免 44px 默认最小高度与多余 padding 造成空白 */
.exam-booklet :deep(.paper-choice) {
  gap: 0.3rem;
  padding: 0.16rem 0;
}

.exam-booklet :deep(.paper-choice-no) {
  width: 26px;
  min-width: 26px;
  min-height: 26px;
  padding: 0;
  font-size: 0.8rem;
  border-radius: 3px;
}

.exam-booklet :deep(.paper-choice-content) {
  gap: 0 0.35rem;
}

.exam-booklet :deep(.paper-choice-stem) {
  font-size: 0.83rem;
  line-height: 1.38;
}

.exam-booklet :deep(.paper-choice-options) {
  flex: 1 1 12rem;
  gap: 0 0.4rem;
}

.exam-booklet :deep(.paper-option) {
  min-width: 0;
  min-height: 0;
  padding: 0.04rem 0.18rem;
  font-size: 0.82rem;
  line-height: 1.32;
}

.exam-booklet :deep(.paper-option-key) {
  min-width: 0.95em;
  font-size: 0.8em;
}

.exam-booklet :deep(.paper-choice-long) {
  gap: 0.15rem 0.4rem;
}

.exam-booklet :deep(.paper-choice-summary) {
  font-size: 0.7rem;
  line-height: 1.25;
}

.exam-booklet :deep(.paper-choice-more) {
  min-width: 0;
  min-height: 24px;
  padding: 0 0.35rem;
  font-size: 0.72rem;
}

/* PaperBank 紧凑两栏 */
.exam-booklet :deep(.paper-bank-grid) {
  display: grid;
  grid-template-columns: minmax(0, 1.6fr) minmax(220px, 0.9fr);
  gap: 0.35rem 1.1rem;
  align-items: start;
}

.exam-booklet :deep(.paper-bank-side) {
  margin-top: 0;
  padding-top: 0;
  border-top: 0;
}

.exam-booklet :deep(.paper-bank-side-title) {
  margin-bottom: 0.2rem;
  font-size: 0.66rem;
}

.exam-booklet :deep(.paper-bank-passage) {
  font-size: 0.84rem;
  line-height: 1.5;
}

.exam-booklet :deep(.paper-bank-paragraph) {
  margin: 0 0 0.45rem;
  font-size: 0.84rem;
  line-height: 1.5;
}

.exam-booklet :deep(.paper-word-bank) {
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 7.5rem), 1fr));
  gap: 0.05rem 0.45rem;
}

.exam-booklet :deep(.paper-word) {
  min-width: 0;
  min-height: 24px;
  padding: 0.05rem 0.25rem;
  font-size: 0.82rem;
  line-height: 1.25;
}

.exam-booklet :deep(.paper-blank) {
  font-size: 0.84rem;
  line-height: 1.4;
}

@media (max-width: 960px) {
  .exam-booklet__subjective,
  .exam-booklet__objective--reading {
    grid-template-columns: minmax(0, 1fr);
  }

  .exam-booklet :deep(.paper-bank-grid) {
    display: block;
  }

  .exam-booklet :deep(.paper-bank-side) {
    margin-top: 0.5rem;
    padding-top: 0.4rem;
    border-top: 1px solid var(--paper-rule, #d8d0c1);
  }
}
</style>
