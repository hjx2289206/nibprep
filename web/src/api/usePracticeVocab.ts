import { ref, watch, onBeforeUnmount, markRaw, type Ref } from 'vue';
import { apiRequest, makeActionId } from './client';
import type { VocabEntry, VocabSense, VocabStudyStatus } from './practiceTypes';
import { trackLearning } from '../composables/useLearningTracker';
import { LEARNING_EVENT_TYPE } from '@shared/learning/events';

type Context = {
  attemptId: string;
  paperId: string;
  exam?: string;
  itemId?: string;
  skillId?: string;
  materialFingerprint: string;
};
type Entry = VocabEntry & Context & { audioTimeMs?: number };
type LookupPayload = Pick<
  VocabEntry,
  'lemma' | 'phonetic' | 'pos' | 'senseKey' | 'meaningZh' | 'primaryMeaningZh' | 'extraSenses' | 'foundInLocalDict'
> & {
  surfaceForm: string;
};

export function usePracticeVocab(context: () => Context | null, toast: Ref<string>) {
  const vocabPopover = ref<Entry | null>(null);
  const saving = ref(false);
  let token = 0;
  function closeVocab() {
    token++;
    vocabPopover.value = null;
  }
  watch(() => [context()?.attemptId, context()?.materialFingerprint], closeVocab, { flush: 'sync' });
  onBeforeUnmount(closeVocab);
  async function lookup(
    word: string,
    sentence: string,
    audioTimeMs?: number,
    anchorElement?: HTMLElement,
  ) {
    const ctx = context();
    if (!ctx) return;
    closeVocab();
    const request = token;
    try {
      const query = new URLSearchParams({
        word,
        attemptId: ctx.attemptId,
      });
      if (ctx.itemId) query.set('itemId', ctx.itemId);
      if (sentence) query.set('sentence', sentence);
      const { result, studyStatus } = await apiRequest<{
        result: LookupPayload;
        studyStatus?: VocabStudyStatus | null;
      }>('/api/vocab/lookup?' + query);
      if (request === token) {
        const extraSenses: VocabSense[] = result.extraSenses ?? [];
        trackLearning(
          LEARNING_EVENT_TYPE.vocab.lookup,
          {
            attemptId: ctx.attemptId,
            paperId: ctx.paperId,
            ...(ctx.itemId ? { itemId: ctx.itemId } : {}),
            ...(ctx.skillId ? { skillId: ctx.skillId } : {}),
            materialFingerprint: ctx.materialFingerprint,
          },
          {
            lemma: result.lemma,
            surfaceForm: result.surfaceForm || word,
            senseKey: result.senseKey,
            foundInLocalDict: Boolean(result.foundInLocalDict),
            hasAudioWindow: audioTimeMs !== undefined,
            occurrence: 'practice',
          },
        );
        vocabPopover.value = {
          ...ctx,
          ...result,
          word: result.surfaceForm,
          meaningZh: result.primaryMeaningZh ?? result.meaningZh,
          extraSenses,
          sentence,
          audioTimeMs,
          anchorElement: anchorElement ? markRaw(anchorElement) : undefined,
          saved: false,
          studyStatus: studyStatus ?? null,
        };
      }
    } catch {
      if (request === token) toast.value = '查词失败，请稍后再试。';
    }
  }
  async function saveWord() {
    const entry = vocabPopover.value;
    if (!entry || entry.saved || saving.value) return;
    saving.value = true;
    try {
      const { word, lemma, senseKey, meaningZh, phonetic, pos, sentence, paperId, itemId, audioTimeMs } = entry;
      await apiRequest('/api/vocab', {
        method: 'POST',
        body: JSON.stringify({
          word,
          lemma,
          senseKey,
          meaningZh,
          phonetic,
          pos,
          sentence,
          paperId,
          itemId,
          audioTimeMs,
        }),
      });
      trackLearning(
        LEARNING_EVENT_TYPE.vocab.saved,
        {
          attemptId: entry.attemptId,
          paperId: entry.paperId,
          ...(entry.itemId ? { itemId: entry.itemId } : {}),
          ...(entry.skillId ? { skillId: entry.skillId } : {}),
          materialFingerprint: entry.materialFingerprint,
        },
        {
          lemma,
          senseKey,
          audioTimeMs: audioTimeMs ?? null,
          demo: paperId.startsWith('FIXTURE-'),
        },
      );
      if (entry === vocabPopover.value) {
        entry.saved = true;
        toast.value = paperId.startsWith('FIXTURE-')
          ? '已存入示例收藏，不计入四级单词本。'
          : '已收藏「' + lemma + '」和原句。';
      }
    } catch {
      if (entry === vocabPopover.value) toast.value = '未能收藏，请重试。';
    } finally {
      saving.value = false;
    }
  }
  async function reportCorrection(tag: string) {
    const ctx = context();
    if (!ctx) return;
    try {
      await apiRequest('/api/learning/events', {
        method: 'POST',
        body: JSON.stringify({
          ...ctx,
          eventId: makeActionId('corr'),
          eventType: 'user_error_correction',
          sourceKind: 'user_correction',
          payload: { itemId: ctx.itemId, correctedTag: tag },
        }),
      });
        const current = context();
      if (current && current.attemptId === ctx.attemptId && current.itemId === ctx.itemId)
        toast.value = ctx.paperId.startsWith('FIXTURE-') ? '反馈已保存到示例会话。' : '已记录本题错因反馈。';
    } catch {
      const current = context();
      if (current && current.attemptId === ctx.attemptId && current.itemId === ctx.itemId)
        toast.value = '反馈未保存，请重试。';
    }
  }
  return { vocabPopover, saving, closeVocab, lookup, saveWord, reportCorrection };
}
