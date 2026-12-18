import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mountedCallbacks: Array<() => void> = [];
const unmountCallbacks: Array<() => void> = [];

vi.mock('vue', async () => {
  const actual = await vi.importActual<typeof import('vue')>('vue');
  return {
    ...actual,
    onMounted: (fn: () => void) => {
      mountedCallbacks.push(fn);
    },
    onBeforeUnmount: (fn: () => void) => {
      unmountCallbacks.push(fn);
    },
  };
});

import { ref } from 'vue';
import { usePaperGestures, type PaperGestures } from '../web/src/composables/usePaperGestures.js';

type ListenerEntry = {
  handler: (event: unknown) => void;
  capture: boolean;
  passive?: boolean;
};

class FakeClassList {
  private readonly items = new Set<string>();
  add(name: string): void {
    this.items.add(name);
  }
  remove(name: string): void {
    this.items.delete(name);
  }
  toggle(name: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.items.has(name)) {
        this.items.delete(name);
        return false;
      }
      this.items.add(name);
      return true;
    }
    if (force) this.items.add(name);
    else this.items.delete(name);
    return force;
  }
  contains(name: string): boolean {
    return this.items.has(name);
  }
}

class FakeTarget {
  readonly listeners = new Map<string, ListenerEntry[]>();
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  readonly style = {
    width: '',
    height: '',
    transform: '',
    setProperty: vi.fn(),
    removeProperty: vi.fn(),
  };
  clientWidth = 800;
  clientHeight = 1000;
  offsetHeight = 1000;
  scrollWidth = 800;
  scrollHeight = 1600;
  scrollLeft = 0;
  scrollTop = 0;

  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight };
  }

  addEventListener(
    type: string,
    handler: (event: unknown) => void,
    options?: boolean | AddEventListenerOptions,
  ): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const passive = typeof options === 'object' ? options?.passive : undefined;
    const list = this.listeners.get(type) ?? [];
    list.push({ handler, capture, passive });
    this.listeners.set(type, list);
  }

  removeEventListener(
    type: string,
    handler: (event: unknown) => void,
    options?: boolean | EventListenerOptions,
  ): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((entry) => !(entry.handler === handler && entry.capture === capture)),
    );
  }

  dispatch(type: string, event: Record<string, unknown>): { defaultPrevented: boolean } {
    let defaultPrevented = false;
    const full = {
      type,
      cancelable: true,
      target: this,
      preventDefault() {
        defaultPrevented = true;
      },
      stopPropagation: vi.fn(),
      ...event,
    };
    for (const entry of [...(this.listeners.get(type) ?? [])]) {
      entry.handler(full);
    }
    return { defaultPrevented };
  }
}

describe('usePaperGestures stylus scroll lock', () => {
  let fakeWindow: FakeTarget & {
    setTimeout: typeof globalThis.setTimeout;
    clearTimeout: typeof globalThis.clearTimeout;
    visualViewport?: { addEventListener: ReturnType<typeof vi.fn>; removeEventListener: ReturnType<typeof vi.fn> };
  };
  let fakeDocEl: FakeTarget;
  let sheet: FakeTarget;
  let sizer: FakeTarget;
  let stage: FakeTarget;
  let content: FakeTarget;
  let gestures: PaperGestures;
  let writable = true;
  let interactiveTarget: FakeTarget;
  let onPinchStart: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    mountedCallbacks.length = 0;
    unmountCallbacks.length = 0;
    writable = true;

    fakeWindow = Object.assign(new FakeTarget(), {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      visualViewport: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    fakeDocEl = new FakeTarget();
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('document', { documentElement: fakeDocEl });

    sheet = new FakeTarget();
    sizer = new FakeTarget();
    stage = new FakeTarget();
    content = new FakeTarget();
    interactiveTarget = new FakeTarget();
    onPinchStart = vi.fn();

    gestures = usePaperGestures({
      sheetRef: ref(sheet as unknown as HTMLElement),
      sizerRef: ref(sizer as unknown as HTMLElement),
      stageRef: ref(stage as unknown as HTMLElement),
      contentRef: ref(content as unknown as HTMLElement),
      writing: () => false,
      canWrite: () => writable,
      isPenClickAllowed: (target) => target === (interactiveTarget as unknown as EventTarget),
      onPinchStart,
      onZoomSettled: vi.fn(),
    });
    for (const cb of mountedCallbacks) cb();
  });

  afterEach(() => {
    for (const cb of unmountCallbacks) cb();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('prevents native scroll on touchstart/touchmove/touchend when Chromium emits pointerdown(pen) without Touch.touchType=stylus', () => {
    gestures.setPointerPen(true);
    expect(sheet.classList.contains('is-pen-active')).toBe(true);
    expect(fakeDocEl.dataset.paperPenActive).toBe('true');

    // Android Chrome often omits Touch.touchType ('stylus') even when pointerType === 'pen'.
    const touch = { identifier: 7, clientX: 120, clientY: 220 };
    const startRes = sheet.dispatch('touchstart', { touches: [touch], changedTouches: [touch] });
    const moveRes = sheet.dispatch('touchmove', {
      touches: [{ identifier: 7, clientX: 120, clientY: 360 }],
      changedTouches: [{ identifier: 7, clientX: 120, clientY: 360 }],
    });
    const winMoveRes = fakeWindow.dispatch('touchmove', {
      touches: [{ identifier: 7, clientX: 120, clientY: 420 }],
      changedTouches: [{ identifier: 7, clientX: 120, clientY: 420 }],
    });
    const endRes = sheet.dispatch('touchend', { touches: [], changedTouches: [touch] });

    expect(startRes.defaultPrevented).toBe(true);
    expect(moveRes.defaultPrevented).toBe(true);
    expect(winMoveRes.defaultPrevented).toBe(true);
    expect(endRes.defaultPrevented).toBe(true);

    gestures.setPointerPen(false);
    expect(sheet.classList.contains('is-pen-active')).toBe(false);
    expect(fakeDocEl.dataset.paperPenActive).toBeUndefined();
    expect(fakeWindow.listeners.get('touchmove') ?? []).toHaveLength(0);
  });

  it('releases touch scrolling immediately (0ms) after pen lift so switching to finger scroll works on the first swipe', () => {
    gestures.setPointerPen(true);
    const penTouch = { identifier: 7, clientX: 120, clientY: 220 };
    expect(
      sheet.dispatch('touchstart', { touches: [penTouch], changedTouches: [penTouch] }).defaultPrevented,
    ).toBe(true);

    // Lift pen, then immediately swipe with a finger (0ms later).
    gestures.setPointerPen(false);
    expect(sheet.classList.contains('is-pen-active')).toBe(false);
    expect(fakeDocEl.dataset.paperPenActive).toBeUndefined();

    const finger = { identifier: 12, clientX: 200, clientY: 400 };
    const scrollStart = sheet.dispatch('touchstart', { touches: [finger], changedTouches: [finger] });
    const scrollMove = sheet.dispatch('touchmove', {
      touches: [{ identifier: 12, clientX: 200, clientY: 260 }],
      changedTouches: [{ identifier: 12, clientX: 200, clientY: 260 }],
    });
    expect(scrollStart.defaultPrevented).toBe(false);
    expect(scrollMove.defaultPrevented).toBe(false);

    // Two-finger pinch also works immediately after switching to touch.
    const t1 = { identifier: 10, clientX: 100, clientY: 200 };
    const t2 = { identifier: 11, clientX: 180, clientY: 200 };
    const pinchStart = sheet.dispatch('touchstart', { touches: [t1, t2], changedTouches: [t1, t2] });
    expect(pinchStart.defaultPrevented).toBe(true);
    expect(onPinchStart).toHaveBeenCalledTimes(1);
  });

  it('keeps viewport-constrained paper sheets scrolling inside the sheet instead of expanding outer height on zoom', () => {
    sheet.clientHeight = 700;
    sheet.offsetHeight = 702;
    content.offsetHeight = 2200;
    gestures.refreshLayout();

    // Unzoomed: stage matches full content height so .paper-page__sheet scrolls internally.
    expect(stage.style.height).toBe('2200px');
    expect(sizer.style.height).toBe('2200px');
    expect(sheet.style.height).toBe('');

    // Zooming locks the sheet outer height to the constrained viewport (~702px), not 2200px.
    const t1 = { identifier: 20, clientX: 200, clientY: 300 };
    const t2 = { identifier: 21, clientX: 300, clientY: 300 };
    sheet.dispatch('touchstart', { touches: [t1, t2], changedTouches: [t1, t2] });
    sheet.dispatch('touchmove', {
      touches: [
        { identifier: 20, clientX: 150, clientY: 300 },
        { identifier: 21, clientX: 350, clientY: 300 },
      ],
      changedTouches: [],
    });
    expect(sheet.style.height).toBe('702px');
  });

  it('does not swallow interactive whitelisted pen targets or browse-mode touches', () => {
    gestures.setPointerPen(true);
    const touch = { identifier: 3, clientX: 50, clientY: 50 };
    const interactiveRes = sheet.dispatch('touchstart', {
      target: interactiveTarget,
      touches: [touch],
      changedTouches: [touch],
    });
    expect(interactiveRes.defaultPrevented).toBe(false);

    writable = false;
    const browseMove = sheet.dispatch('touchmove', {
      touches: [{ identifier: 3, clientX: 50, clientY: 120 }],
      changedTouches: [{ identifier: 3, clientX: 50, clientY: 120 }],
    });
    expect(browseMove.defaultPrevented).toBe(false);
  });

  it('keeps explicit ColorOS Touch.touchType=stylus blocking intact', () => {
    const stylus = { identifier: 9, touchType: 'stylus', clientX: 150, clientY: 200 };
    const startRes = sheet.dispatch('touchstart', { touches: [stylus], changedTouches: [stylus] });
    const moveRes = sheet.dispatch('touchmove', {
      touches: [{ identifier: 9, touchType: 'stylus', clientX: 150, clientY: 340 }],
      changedTouches: [{ identifier: 9, touchType: 'stylus', clientX: 150, clientY: 340 }],
    });
    expect(startRes.defaultPrevented).toBe(true);
    expect(moveRes.defaultPrevented).toBe(true);
    expect(sheet.classList.contains('is-pen-active')).toBe(true);
  });
});
