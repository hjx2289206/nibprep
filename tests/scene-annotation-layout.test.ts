import { describe, expect, it, afterEach, vi } from 'vitest';
import {
  computeAnnotationLayout,
  inkDensityFromBoxes,
  rectsOverlap,
  unionRects,
  type LayoutRect,
} from '../web/src/components/ai/annotationLayout';
import {
  EXAM_PAGE_CAPABILITIES,
  pageCapabilitiesFor,
  pageCapabilitiesForPath,
  validateSceneTarget,
} from '../web/src/composables/usePageCapability';
import {
  clearQueuedPaperScene,
  consumeQueuedPaperScene,
  peekQueuedPaperScene,
  queuePaperScene,
} from '../web/src/stores/ai';
import { PAGE_ACTIONS } from '@shared/ai/pageActions';
import type { AiTeachingScene } from '../web/src/api/ai';

function makeScene(overrides: Partial<AiTeachingScene> = {}): AiTeachingScene {
  return {
    sceneId: 'scene-layout-1',
    version: '1.1',
    target: { paperId: 'CET4-2025-12-1', materialId: 'CET4-2025-12-1-C1', itemId: 'CET4-2025-12-1-46' },
    steps: [
      {
        stepNo: 1,
        title: '定位',
        narration: '先定位原文证据。',
        overlays: [],
        waitForUser: { kind: 'click_next', promptLabel: '看完后继续' },
        onCompleteEvent: { domain: 'reading', eventType: 'reading.choice_submitted' },
      },
    ],
    ...overrides,
  };
}

describe('annotationLayout', () => {
  it('places labels in a free right channel without overlapping ink or other labels', () => {
    const result = computeAnnotationLayout({
      width: 900,
      height: 700,
      inkBoxes: [{ x: 10, y: 400, w: 180, h: 80 }],
      overlays: [
        {
          key: 'a',
          kind: 'underline',
          rects: [{ x: 80, y: 100, w: 240, h: 22 }],
          label: '原文依据',
        },
        {
          key: 'b',
          kind: 'circle',
          rects: [{ x: 80, y: 150, w: 240, h: 22 }],
          label: '同义替换',
        },
      ],
    });
    expect(result.labels).toHaveLength(2);
    expect(result.docked).toEqual([]);
    expect(result.labels.every((label) => label.placement === 'right')).toBe(true);
    expect(rectsOverlap(result.labels[0], result.labels[1], 2)).toBe(false);
    for (const label of result.labels) {
      expect(rectsOverlap(label, { x: 10, y: 400, w: 180, h: 80 })).toBe(false);
    }
  });

  it('avoids dense handwriting by choosing another channel and downgrades to dock when no safe area exists', () => {
    const ink: LayoutRect[] = [
      { x: 320, y: 0, w: 480, h: 600 },
      { x: 0, y: 0, w: 80, h: 600 },
      { x: 0, y: 0, w: 800, h: 70 },
      { x: 0, y: 112, w: 800, h: 488 },
    ];
    const crowded = computeAnnotationLayout({
      width: 800,
      height: 600,
      inkBoxes: ink,
      overlays: [
        { key: 'a', kind: 'underline', rects: [{ x: 90, y: 90, w: 200, h: 20 }], label: '避让失败就进 Dock' },
      ],
    });
    expect(crowded.labels).toHaveLength(0);
    expect(crowded.docked).toEqual(['避让失败就进 Dock']);

    const gapFree = computeAnnotationLayout({
      width: 800,
      height: 600,
      inkBoxes: [{ x: 320, y: 0, w: 480, h: 600 }],
      overlays: [{ key: 'a', kind: 'underline', rects: [{ x: 90, y: 100, w: 200, h: 20 }], label: '左侧留白' }],
    });
    expect(gapFree.labels).toHaveLength(1);
    expect(gapFree.labels[0].placement).toBe('left');
    expect(gapFree.docked).toEqual([]);
  });

  it('merges multi-line rects and classifies ink density', () => {
    const merged = unionRects([
      { x: 10, y: 20, w: 100, h: 18 },
      { x: 10, y: 40, w: 80, h: 18 },
    ]);
    expect(merged).toEqual({ x: 10, y: 20, w: 100, h: 38 });
    expect(inkDensityFromBoxes([])).toBe('none');
    expect(inkDensityFromBoxes([{ x: 0, y: 0, w: 20, h: 20 }])).toBe('light');
    expect(inkDensityFromBoxes([{ x: 0, y: 0, w: 100, h: 300 }])).toBe('heavy');
  });
});

describe('page capabilities and target re-authorization', () => {
  it('exposes fixed capabilities per practice page and keeps exam empty', () => {
    expect(EXAM_PAGE_CAPABILITIES).toEqual([]);
    expect(pageCapabilitiesFor('exam')).toEqual([]);
    expect(pageCapabilitiesForPath('/exam')).toEqual([]);
    expect(pageCapabilitiesForPath('/practice')).toEqual([PAGE_ACTIONS.APPLY_SCENE, PAGE_ACTIONS.CLEAR_SCENE]);
    expect(pageCapabilitiesForPath('/matching')).toEqual(pageCapabilitiesFor('reading'));
    expect(pageCapabilitiesFor('listening')).toEqual([
      PAGE_ACTIONS.APPLY_SCENE,
      PAGE_ACTIONS.CLEAR_SCENE,
      PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP,
      PAGE_ACTIONS.AUDIO_SET_RATE,
    ]);
    expect(pageCapabilitiesFor('writing')).not.toContain(PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP);
    expect(pageCapabilitiesFor('slot')).not.toContain(PAGE_ACTIONS.AUDIO_SET_RATE);
  });

  it('rejects scenes targeting another paper/material/item', () => {
    const scene = makeScene();
    expect(
      validateSceneTarget(scene, {
        paperId: 'CET4-2025-12-1',
        materialId: 'CET4-2025-12-1-C1',
        loadedItemIds: ['CET4-2025-12-1-46'],
      }),
    ).toEqual({ ok: true });
    expect(validateSceneTarget(scene, { paperId: 'OTHER-PAPER' })).toMatchObject({
      ok: false,
      reason: 'SCENE_TARGET_MISMATCH',
    });
    expect(
      validateSceneTarget(scene, { paperId: 'CET4-2025-12-1', materialId: 'CET4-2025-12-1-C2' }),
    ).toMatchObject({ ok: false, reason: 'SCENE_TARGET_MISMATCH' });
    expect(
      validateSceneTarget(scene, { paperId: 'CET4-2025-12-1', loadedItemIds: ['CET4-2025-12-1-99'] }),
    ).toMatchObject({ ok: false, reason: 'SCENE_TARGET_NOT_FOUND' });
  });
});

describe('paper scene queue', () => {
  afterEach(() => {
    clearQueuedPaperScene();
    vi.useRealTimers();
  });

  it('validates scenes before queueing and consumes only for the matching page scope', () => {
    queuePaperScene({ sceneId: '' } as unknown as AiTeachingScene);
    expect(peekQueuedPaperScene()).toBeNull();

    const scene = makeScene();
    queuePaperScene(scene);
    expect(peekQueuedPaperScene()?.sceneId).toBe('scene-layout-1');
    expect(consumeQueuedPaperScene({ paperId: 'OTHER-PAPER' })).toBeNull();
    expect(peekQueuedPaperScene()?.sceneId).toBe('scene-layout-1');
    expect(consumeQueuedPaperScene({ paperId: 'CET4-2025-12-1', materialId: 'CET4-2025-12-1-C1' })?.sceneId).toBe(
      'scene-layout-1',
    );
    expect(consumeQueuedPaperScene({ paperId: 'CET4-2025-12-1' })).toBeNull();
  });

  it('rejects scenes with invalid pageActions before entering the store', () => {
    const invalid = makeScene({
      steps: [
        {
          stepNo: 1,
          title: '非法动作',
          narration: '参数不合法',
          overlays: [],
          pageActions: [{ action: PAGE_ACTIONS.AUDIO_SET_RATE, mode: 'sync_ack', args: { rate: 9 } }],
        },
      ],
    });
    queuePaperScene(invalid);
    expect(peekQueuedPaperScene()).toBeNull();
  });

  it('expires stale queued scenes after the ttl', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T00:00:00.000Z'));
    queuePaperScene(makeScene());
    expect(peekQueuedPaperScene()).not.toBeNull();
    vi.setSystemTime(new Date('2026-12-16T00:11:00.000Z'));
    expect(peekQueuedPaperScene()).toBeNull();
  });
});
