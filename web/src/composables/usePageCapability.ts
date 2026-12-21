import {
  PAGE_ACTIONS,
  PAGE_ACTION_IDS,
  type PageActionId,
} from '@shared/ai/pageActionConstants';
import type { AiClientActionOutcome, AiClientActionPayload } from './useAiRuntime';
import type { AiTeachingScene, AiTeachingSceneStep } from '../api/ai';

export type PracticePageKind = 'reading' | 'listening' | 'writing' | 'slot' | 'exam';

/** Exam simulator must never expose page actions (locked during exam). */
export const EXAM_PAGE_CAPABILITIES: readonly PageActionId[] = Object.freeze([]);

export const PAGE_CAPABILITIES: Record<PracticePageKind, readonly PageActionId[]> = {
  reading: Object.freeze([PAGE_ACTIONS.APPLY_SCENE, PAGE_ACTIONS.CLEAR_SCENE]),
  listening: Object.freeze([
    PAGE_ACTIONS.APPLY_SCENE,
    PAGE_ACTIONS.CLEAR_SCENE,
    PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP,
    PAGE_ACTIONS.AUDIO_SET_RATE,
  ]),
  writing: Object.freeze([PAGE_ACTIONS.APPLY_SCENE, PAGE_ACTIONS.CLEAR_SCENE]),
  slot: Object.freeze([PAGE_ACTIONS.APPLY_SCENE, PAGE_ACTIONS.CLEAR_SCENE]),
  exam: EXAM_PAGE_CAPABILITIES,
};

export function isPageActionId(value: string): value is PageActionId {
  return (PAGE_ACTION_IDS as readonly string[]).includes(value);
}

export function pageCapabilitiesFor(kind: PracticePageKind): PageActionId[] {
  if (kind === 'exam') return [];
  return [...PAGE_CAPABILITIES[kind]];
}

/** Route-level capability lookup; exam simulator always exposes an empty list. */
export function pageCapabilitiesForPath(pathname: string): PageActionId[] {
  if (pathname === '/exam' || pathname.startsWith('/exam/')) return [];
  if (pathname === '/listening' || pathname.startsWith('/listening/')) {
    return pageCapabilitiesFor('listening');
  }
  if (pathname === '/writing' || pathname.startsWith('/writing/')) {
    return pageCapabilitiesFor('writing');
  }
  if (pathname === '/slots' || pathname.startsWith('/slots/')) {
    return pageCapabilitiesFor('slot');
  }
  if (
    pathname === '/practice' ||
    pathname.startsWith('/practice/') ||
    pathname === '/matching' ||
    pathname.startsWith('/matching/')
  ) {
    return pageCapabilitiesFor('reading');
  }
  return [];
}

export interface PageSnapshotLite {
  viewportKind: 'phone' | 'tablet' | 'desktop';
  visibleParagraphIds: string[];
  inkDensity: 'none' | 'light' | 'heavy';
}

export interface SceneTargetScope {
  paperId?: string;
  materialId?: string;
  itemId?: string;
  segmentId?: string;
  /** Items currently loaded on this page (for target item re-authorization). */
  loadedItemIds?: string[];
  allowedPaperIds?: string[];
}

export type SceneTargetCheck =
  | { ok: true }
  | { ok: false; reason: string; notice: string };

/**
 * Target-page re-validation before applying a queued or dispatched TeachingScene.
 * This is a local ownership/route guard; the server already validated unlock state.
 */
export function validateSceneTarget(
  scene: AiTeachingScene,
  scope: SceneTargetScope,
): SceneTargetCheck {
  if (!scene || !Array.isArray(scene.steps) || scene.steps.length === 0) {
    return { ok: false, reason: 'INVALID_SCENE', notice: '讲解场景为空，无法在卷面展示。' };
  }
  const target = scene.target;
  const paperId = target.paperId;
  if (scope.allowedPaperIds && scope.allowedPaperIds.length > 0) {
    if (!scope.allowedPaperIds.includes(paperId)) {
      return { ok: false, reason: 'SCENE_TARGET_MISMATCH', notice: '该讲解不属于当前试卷，已在目标页忽略。' };
    }
  } else if (scope.paperId && paperId !== scope.paperId) {
    return { ok: false, reason: 'SCENE_TARGET_MISMATCH', notice: '该讲解不属于当前试卷，已在目标页忽略。' };
  }
  if (target.materialId && scope.materialId && target.materialId !== scope.materialId) {
    return { ok: false, reason: 'SCENE_TARGET_MISMATCH', notice: '该讲解不属于当前材料，已在目标页忽略。' };
  }
  if (target.segmentId && scope.segmentId && target.segmentId !== scope.segmentId) {
    return { ok: false, reason: 'SCENE_TARGET_MISMATCH', notice: '该讲解不属于当前听力段，已在目标页忽略。' };
  }
  const targetItem = target.itemId;
  if (targetItem && scope.loadedItemIds && scope.loadedItemIds.length > 0) {
    if (!scope.loadedItemIds.includes(targetItem)) {
      return { ok: false, reason: 'SCENE_TARGET_NOT_FOUND', notice: '当前页未载入该讲解题目，已保留文字讲解。' };
    }
  }
  return { ok: true };
}

export type PageActionHandler = (
  payload: AiClientActionPayload,
) => Promise<AiClientActionOutcome> | AiClientActionOutcome;

export interface UsePageCapabilityOptions {
  isWritingNow?: () => boolean;
  canApplyScene?: (scene: AiTeachingScene) => SceneTargetCheck;
  getSnapshot?: () => Partial<PageSnapshotLite>;
}

function normalizeOutcome(outcome: AiClientActionOutcome | undefined): AiClientActionOutcome {
  if (!outcome || typeof outcome !== 'object') {
    return { status: 'failed', reason: 'EMPTY_OUTCOME', renderMode: 'handler_error' };
  }
  return outcome;
}

function estimateViewportKind(): PageSnapshotLite['viewportKind'] {
  if (typeof window === 'undefined') return 'desktop';
  const width = window.innerWidth;
  const height = window.innerHeight;
  if (width < 640 || (width < 1024 && width > height && height <= 400)) return 'phone';
  if (width < 1024) return 'tablet';
  return 'desktop';
}

/**
 * Per-practice-page capability registry + action executor.
 * Handles stale/unsupported rejection and stylus deferral before calling handlers.
 */
export function usePageCapability(
  kind: PracticePageKind,
  handlers: Partial<Record<PageActionId, PageActionHandler>> = {},
  options: UsePageCapabilityOptions = {},
) {
  const capabilities: readonly PageActionId[] =
    kind === 'exam' ? EXAM_PAGE_CAPABILITIES : PAGE_CAPABILITIES[kind];

  function supported(action: string): action is PageActionId {
    return isPageActionId(action) && capabilities.includes(action);
  }

  async function execute(payload: AiClientActionPayload): Promise<AiClientActionOutcome> {
    if (!supported(payload.action)) {
      return {
        status: 'rejected',
        reason: 'ACTION_NOT_SUPPORTED',
        renderMode: 'unsupported',
        notice: payload.action.startsWith('audio.')
          ? '该音频控制需在对应听力练习页执行。'
          : '当前页面不支持该卷面指令。',
      };
    }
    if (payload.action === PAGE_ACTIONS.APPLY_SCENE) {
      if (!payload.scene) {
        return {
          status: 'rejected',
          reason: 'MISSING_SCENE',
          renderMode: 'missing_scene',
          notice: '缺少卷面讲解场景。',
        };
      }
      if (options.canApplyScene) {
        const check = options.canApplyScene(payload.scene);
        if (!check.ok) {
          return {
            status: 'rejected',
            reason: check.reason,
            renderMode: 'rejected',
            notice: check.notice,
          };
        }
      }
      if (options.isWritingNow?.()) {
        return {
          status: 'deferred',
          deferredByStylus: true,
          renderMode: 'deferred_by_stylus',
          notice: '你正在书写，AI 讲解已暂缓；停笔后可点击展示。',
        };
      }
    }
    const handler = handlers[payload.action];
    if (!handler) {
      return {
        status: 'rejected',
        reason: 'ACTION_NOT_SUPPORTED',
        renderMode: 'unsupported',
        notice: '当前页面未接入该动作。',
      };
    }
    try {
      return normalizeOutcome(await handler(payload));
    } catch {
      return { status: 'failed', reason: 'HANDLER_ERROR', renderMode: 'handler_error' };
    }
  }

  async function executeSceneStepActions(
    step: AiTeachingSceneStep | null | undefined,
    scene: AiTeachingScene | null | undefined,
    targetRouteEpoch = 0,
  ): Promise<AiClientActionOutcome[]> {
    if (!step || !scene || !step.pageActions?.length) return [];
    const outcomes: AiClientActionOutcome[] = [];
    for (let index = 0; index < step.pageActions.length; index++) {
      const pageAction = step.pageActions[index];
      if (pageAction.action === PAGE_ACTIONS.APPLY_SCENE) continue;
      if (pageAction.mode === 'async_fire') {
        void execute({
          runId: '',
          actionId: `scene_${scene.sceneId}_${step.stepNo}_${index}`,
          action: pageAction.action,
          scene,
          args: pageAction.args ?? {},
          targetRouteEpoch,
        });
        outcomes.push({ status: 'applied', renderMode: 'async_fire' });
        continue;
      }
      const outcome = await execute({
        runId: '',
        actionId: `scene_${scene.sceneId}_${step.stepNo}_${index}`,
        action: pageAction.action,
        scene,
        args: pageAction.args ?? {},
        targetRouteEpoch,
      });
      outcomes.push(outcome);
    }
    return outcomes;
  }

  function getSnapshot(): PageSnapshotLite {
    const base = options.getSnapshot?.() ?? {};
    const paragraphs =
      typeof document !== 'undefined'
        ? Array.from(document.querySelectorAll<HTMLElement>('[data-paragraph-id]'))
            .map((node) => node.dataset.paragraphId ?? '')
            .filter(Boolean)
            .slice(0, 40)
        : [];
    return {
      viewportKind: base.viewportKind ?? estimateViewportKind(),
      visibleParagraphIds: base.visibleParagraphIds ?? paragraphs,
      inkDensity: base.inkDensity ?? 'none',
    };
  }

  return {
    kind,
    capabilities,
    supported,
    execute,
    executeSceneStepActions,
    getSnapshot,
  };
}
