import { computed, onBeforeUnmount, ref } from 'vue';
import { PAGE_ACTIONS } from '@shared/ai/pageActionConstants';
import type {
  AiClientActionOutcome,
  AiClientActionPayload,
} from './useAiRuntime';
import type { AiTeachingScene, AiTeachingSceneStep } from '../api/ai';

export type SceneRestorePoint = Record<string, unknown>;

export interface SceneEnterOutcome {
  renderMode: string;
  statusHint?: string;
}

export interface UseTeachingSceneControllerOptions {
  /** Anchor / scroll to the scene target; returns a render mode label. */
  enterScene: (scene: AiTeachingScene, step: AiTeachingSceneStep) => Promise<SceneEnterOutcome> | SceneEnterOutcome;
  /** Optional per-step follow-up when user navigates steps. */
  enterStep?: (scene: AiTeachingScene, step: AiTeachingSceneStep) => Promise<SceneEnterOutcome | void> | SceneEnterOutcome | void;
  captureRestorePoint?: () => SceneRestorePoint;
  restorePoint?: (point: SceneRestorePoint) => Promise<void> | void;
  executePageAction?: (payload: AiClientActionPayload) => Promise<AiClientActionOutcome> | AiClientActionOutcome;
  isWritingNow?: () => boolean;
  onCompleteEvent?: (
    meta: { domain: string; eventType: string },
    scene: AiTeachingScene,
    step: AiTeachingSceneStep,
  ) => void;
  /** Set false to disable automatic step advancement (manual stepping only). */
  autoAdvance?: boolean;
  /** Step narration duration before auto advance; defaults to a reading-speed estimate. */
  stepDurationMs?: (step: AiTeachingSceneStep) => number;
  getRouteEpoch?: () => number;
}

export interface SceneControllerStatus {
  status: 'applied' | 'deferred' | 'stale_route' | 'rejected' | 'failed';
  renderMode: string;
  reason?: string;
  deferredByStylus?: boolean;
  notice?: string;
}

function defaultStepDurationMs(step: AiTeachingSceneStep): number {
  const chars = step.narration.length + step.title.length;
  return Math.min(14000, Math.max(5500, chars * 55));
}

export function useTeachingSceneController(options: UseTeachingSceneControllerOptions) {
  const scene = ref<AiTeachingScene | null>(null);
  const stepNo = ref(1);
  const deferredScene = ref<AiTeachingScene | null>(null);
  const statusHint = ref('');
  const playing = ref(false);
  const waitingForUser = ref<AiTeachingSceneStep['waitForUser'] | null>(null);
  const restorePoint = ref<SceneRestorePoint | null>(null);
  const dockedNotes = ref<string[]>([]);

  let autoTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const completedSteps = new Set<string>();

  const orderedSteps = computed(() =>
    scene.value ? [...scene.value.steps].sort((a, b) => a.stepNo - b.stepNo) : [],
  );
  const currentStep = computed<AiTeachingSceneStep | null>(() => {
    const steps = orderedSteps.value;
    if (steps.length === 0) return null;
    return steps.find((step) => step.stepNo === stepNo.value) ?? steps[0] ?? null;
  });
  const currentIndex = computed(() => {
    const step = currentStep.value;
    return step ? orderedSteps.value.findIndex((item) => item.stepNo === step.stepNo) : -1;
  });
  const canPrev = computed(() => currentIndex.value > 0);
  const canNext = computed(
    () => currentIndex.value >= 0 && currentIndex.value < orderedSteps.value.length - 1,
  );

  function clearAutoTimer(): void {
    if (autoTimer !== null) {
      clearTimeout(autoTimer);
      autoTimer = null;
    }
  }

  function emitCompletion(targetScene: AiTeachingScene, step: AiTeachingSceneStep): void {
    if (!step.onCompleteEvent) return;
    const key = `${targetScene.sceneId}:${step.stepNo}:${step.onCompleteEvent.eventType}`;
    if (completedSteps.has(key)) return;
    completedSteps.add(key);
    options.onCompleteEvent?.(
      { domain: step.onCompleteEvent.domain, eventType: step.onCompleteEvent.eventType },
      targetScene,
      step,
    );
  }

  async function runStepPageActions(
    targetScene: AiTeachingScene,
    step: AiTeachingSceneStep,
  ): Promise<SceneControllerStatus[]> {
    const results: SceneControllerStatus[] = [];
    if (!options.executePageAction || !step.pageActions?.length) return results;
    for (let index = 0; index < step.pageActions.length; index++) {
      const action = step.pageActions[index];
      if (action.action === PAGE_ACTIONS.APPLY_SCENE) continue;
      const payload: AiClientActionPayload = {
        runId: '',
        actionId: `scene_${targetScene.sceneId}_${step.stepNo}_${index}`,
        action: action.action,
        scene: targetScene,
        args: action.args ?? {},
        targetRouteEpoch: options.getRouteEpoch?.() ?? 0,
      };
      if (action.mode === 'async_fire') {
        void Promise.resolve(options.executePageAction(payload)).catch(() => undefined);
        results.push({ status: 'applied', renderMode: 'async_fire' });
        continue;
      }
      try {
        const outcome = await options.executePageAction(payload);
        results.push({
          status: outcome.status ?? 'applied',
          renderMode: outcome.renderMode ?? '',
          reason: outcome.reason,
          notice: outcome.notice,
          deferredByStylus: outcome.deferredByStylus,
        });
      } catch {
        results.push({ status: 'failed', renderMode: 'handler_error', reason: 'HANDLER_ERROR' });
      }
    }
    return results;
  }

  function scheduleAutoAdvance(): void {
    clearAutoTimer();
    if (disposed || options.autoAdvance === false) return;
    if (!playing.value || !scene.value || !currentStep.value) return;
    if (waitingForUser.value) return;
    const step = currentStep.value;
    const duration = options.stepDurationMs?.(step) ?? defaultStepDurationMs(step);
    autoTimer = setTimeout(() => {
      autoTimer = null;
      if (disposed || !playing.value || !scene.value || waitingForUser.value) return;
      if (!canNext.value) {
        playing.value = false;
        return;
      }
      void goToStep(orderedSteps.value[currentIndex.value + 1].stepNo, 'auto');
    }, duration);
  }

  async function enterStep(
    targetScene: AiTeachingScene,
    step: AiTeachingSceneStep,
    initial: boolean,
  ): Promise<SceneEnterOutcome | null> {
    waitingForUser.value = step.waitForUser ?? null;
    if (initial) {
      const result = await options.enterScene(targetScene, step);
      if (result.statusHint) statusHint.value = result.statusHint;
      return result;
    }
    const result = await options.enterStep?.(targetScene, step);
    if (result) {
      if (result.statusHint !== undefined) statusHint.value = result.statusHint;
      return result;
    }
    return null;
  }

  async function applyScene(
    incoming: AiTeachingScene,
  ): Promise<SceneControllerStatus> {
    if (!incoming || !incoming.steps?.length) {
      return { status: 'rejected', reason: 'INVALID_SCENE', renderMode: 'rejected', notice: '讲解场景为空。' };
    }
    if (options.isWritingNow?.()) {
      deferredScene.value = incoming;
      return {
        status: 'deferred',
        deferredByStylus: true,
        renderMode: 'deferred_by_stylus',
        notice: '你正在书写，AI 讲解已暂缓；停笔后点击展示。',
      };
    }
    if (!scene.value && !restorePoint.value && options.captureRestorePoint) {
      restorePoint.value = options.captureRestorePoint();
    }
    const wasDifferentScene = scene.value?.sceneId !== incoming.sceneId;
    scene.value = incoming;
    deferredScene.value = null;
    statusHint.value = '';
    const ordered = [...incoming.steps].sort((a, b) => a.stepNo - b.stepNo);
    const first = ordered[0];
    stepNo.value = first.stepNo;
    playing.value = options.autoAdvance !== false;
    if (wasDifferentScene) completedSteps.clear();
    const enterOutcome = await enterStep(incoming, first, true);
    const actionResults = await runStepPageActions(incoming, first);
    const failedAction = actionResults.find((item) => item.status !== 'applied');
    if (failedAction?.notice) statusHint.value = failedAction.notice;
    scheduleAutoAdvance();
    return {
      status: 'applied',
      renderMode: enterOutcome?.renderMode ?? 'same_page',
      notice: statusHint.value || undefined,
    };
  }

  async function showDeferred(): Promise<SceneControllerStatus | null> {
    const pending = deferredScene.value;
    if (!pending) return null;
    deferredScene.value = null;
    return await applyScene(pending);
  }

  async function goToStep(nextStepNo: number, reason: 'user' | 'auto' = 'user'): Promise<void> {
    const active = scene.value;
    if (!active) return;
    const fromStep = currentStep.value;
    const target = orderedSteps.value.find((step) => step.stepNo === nextStepNo);
    if (!target) return;
    if (fromStep && fromStep.stepNo !== target.stepNo) emitCompletion(active, fromStep);
    stepNo.value = target.stepNo;
    waitingForUser.value = target.waitForUser ?? null;
    if (reason === 'user') statusHint.value = '';
    const enterOutcome = await enterStep(active, target, false);
    if (enterOutcome?.statusHint) statusHint.value = enterOutcome.statusHint;
    const actionResults = await runStepPageActions(active, target);
    const failedAction = actionResults.find((item) => item.status !== 'applied');
    if (failedAction?.notice) statusHint.value = failedAction.notice;
    if (playing.value) scheduleAutoAdvance();
    else clearAutoTimer();
  }

  function pause(): void {
    playing.value = false;
    clearAutoTimer();
  }

  function resume(): void {
    if (!scene.value) return;
    playing.value = true;
    scheduleAutoAdvance();
  }

  async function replay(): Promise<void> {
    const active = scene.value;
    const step = currentStep.value;
    if (!active || !step) return;
    waitingForUser.value = step.waitForUser ?? null;
    playing.value = true;
    clearAutoTimer();
    const enterOutcome = await enterStep(active, step, false);
    if (enterOutcome?.statusHint) statusHint.value = enterOutcome.statusHint;
    await runStepPageActions(active, step);
    scheduleAutoAdvance();
  }

  async function confirmWaitForUser(): Promise<boolean> {
    const active = scene.value;
    const step = currentStep.value;
    if (!active || !step || !waitingForUser.value) return false;
    waitingForUser.value = null;
    emitCompletion(active, step);
    if (canNext.value) {
      await goToStep(orderedSteps.value[currentIndex.value + 1].stepNo, 'user');
      return true;
    }
    playing.value = false;
    clearAutoTimer();
    return false;
  }

  /** Called by page interactions (option choice, dictation check) to release a wait gate. */
  async function notifyUserInteraction(kind?: 'click_next' | 'select_option' | 'check_dictation'): Promise<boolean> {
    const waiting = waitingForUser.value;
    if (!waiting) return false;
    if (kind && waiting.kind !== kind) return false;
    return await confirmWaitForUser();
  }

  function userTakeover(): void {
    clearAutoTimer();
    playing.value = false;
    waitingForUser.value = null;
    restorePoint.value = null;
  }

  async function exitScene(restoreOptions: { restore?: boolean } = {}): Promise<void> {
    clearAutoTimer();
    const point = restorePoint.value;
    const shouldRestore = restoreOptions.restore !== false && point !== null;
    scene.value = null;
    deferredScene.value = null;
    waitingForUser.value = null;
    playing.value = false;
    statusHint.value = '';
    dockedNotes.value = [];
    restorePoint.value = null;
    if (shouldRestore && point && options.restorePoint) {
      await options.restorePoint(point);
    }
  }

  function clearWithoutRestore(): void {
    clearAutoTimer();
    scene.value = null;
    deferredScene.value = null;
    waitingForUser.value = null;
    playing.value = false;
    statusHint.value = '';
    dockedNotes.value = [];
    restorePoint.value = null;
  }

  onBeforeUnmount(() => {
    disposed = true;
    clearAutoTimer();
  });

  return {
    scene,
    stepNo,
    deferredScene,
    statusHint,
    playing,
    waitingForUser,
    restorePoint,
    dockedNotes,
    orderedSteps,
    currentStep,
    currentIndex,
    canPrev,
    canNext,
    applyScene,
    showDeferred,
    goToStep,
    pause,
    resume,
    replay,
    confirmWaitForUser,
    notifyUserInteraction,
    userTakeover,
    exitScene,
    clearWithoutRestore,
  };
}

