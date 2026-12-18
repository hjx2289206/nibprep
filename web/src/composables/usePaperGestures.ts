import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue';
import { isExplicitStylusTouch } from './usePaperInkInput';

export const PAPER_MIN_ZOOM = 1;
export const PAPER_MAX_ZOOM = 2.5;
const CLICK_GUARD_MS = 450;
const SETTLE_DELAY_MS = 120;

function toTouches(list: unknown): Touch[] {
  if (!list) return [];
  if (Array.isArray(list)) return list as Touch[];
  if (typeof list !== 'object') return [];
  const lengthValue = Reflect.get(list, 'length');
  const length = typeof lengthValue === 'number' ? lengthValue : 0;
  const out: Touch[] = [];
  for (let i = 0; i < length; i += 1) {
    const entry = Reflect.get(list, i) as Touch | undefined;
    if (entry) out.push(entry);
  }
  return out;
}

function touchPoint(touch: Touch): { x: number; y: number } {
  return {
    x: Number.isFinite(touch.clientX) ? touch.clientX : 0,
    y: Number.isFinite(touch.clientY) ? touch.clientY : 0,
  };
}

function midpoint(a: Touch, b: Touch): { x: number; y: number } {
  const pa = touchPoint(a);
  const pb = touchPoint(b);
  return { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
}

function touchDistance(a: Touch, b: Touch): number {
  const pa = touchPoint(a);
  const pb = touchPoint(b);
  return Math.hypot(pa.x - pb.x, pa.y - pb.y);
}

function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return PAPER_MIN_ZOOM;
  return Math.min(PAPER_MAX_ZOOM, Math.max(PAPER_MIN_ZOOM, value));
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

interface PinchState {
  distance0: number;
  zoom0: number;
  anchorX: number;
  anchorY: number;
}

export interface PaperGestureOptions {
  sheetRef: Ref<HTMLElement | null>;
  sizerRef: Ref<HTMLElement | null>;
  stageRef: Ref<HTMLElement | null>;
  contentRef: Ref<HTMLElement | null>;
  writing: () => boolean;
  canWrite?: () => boolean;
  isPenClickAllowed?: (target: EventTarget | null) => boolean;
  onPinchStart: () => void;
  onZoomSettled: (zoom: number, immediate?: boolean) => void;
  onViewInvalidated?: () => void;
}

export interface PaperGestures {
  zoomed: Ref<boolean>;
  pinching: Ref<boolean>;
  penActive: Ref<boolean>;
  isPinchActive: () => boolean;
  getZoom: () => number;
  setPointerPen: (active: boolean) => void;
  resetView: () => void;
  refreshLayout: () => void;
}

/**
 * Controlled pinch-zoom viewport for the paper sheet.
 *
 * - Single-finger scroll stays native (`touch-action: pan-y` in auto / pen_only).
 * - Two non-stylus fingers are captured with non-passive listeners and drive
 *   `.paper-page__zoom-stage` (content + canvas live in the same transformed layer).
 * - Stylus touches are never swallowed by scrolling: touchstart/touchmove call
 *   preventDefault and the sheet flips to `touch-action: none` while a pen is active.
 */
export function usePaperGestures(options: PaperGestureOptions): PaperGestures {
  const zoomed = ref(false);
  const pinching = ref(false);
  const penActive = ref(false);

  let zoom = PAPER_MIN_ZOOM;
  let baseWidth = 0;
  let baseHeight = 0;
  let viewportOuterHeight = 0;
  let sizeReady = false;
  let pinch: PinchState | null = null;
  let pointerPen = false;
  let touchPen = false;
  let windowTouchBound = false;
  let suppressClickUntil = 0;
  let multiTouchSeen = false;
  let started = false;
  let resizeObserver: ResizeObserver | null = null;
  let settleTimer = 0;
  let refreshRaf = 0;

  function canWriteNow(): boolean {
    return options.canWrite ? options.canWrite() : true;
  }

  function isPenInteractiveTarget(target: EventTarget | null): boolean {
    return options.isPenClickAllowed ? options.isPenClickAllowed(target) : false;
  }

  function onWindowPenTouch(e: TouchEvent): void {
    if (!pointerPen && !touchPen) return;
    if (!canWriteNow() || isPenInteractiveTarget(e.target)) return;
    if (e.cancelable) e.preventDefault();
  }

  function setWindowPenTouchGuard(active: boolean): void {
    if (typeof window === 'undefined' || windowTouchBound === active) return;
    windowTouchBound = active;
    if (active) {
      window.addEventListener('touchstart', onWindowPenTouch, { passive: false, capture: true });
      window.addEventListener('touchmove', onWindowPenTouch, { passive: false, capture: true });
    } else {
      window.removeEventListener('touchstart', onWindowPenTouch, true);
      window.removeEventListener('touchmove', onWindowPenTouch, true);
    }
  }

  function syncPenState(): void {
    const active = pointerPen || touchPen;
    if (penActive.value !== active) penActive.value = active;
    const sheet = options.sheetRef.value;
    if (sheet) sheet.classList.toggle('is-pen-active', active);
    if (typeof document !== 'undefined') {
      if (active) document.documentElement.dataset.paperPenActive = 'true';
      else delete document.documentElement.dataset.paperPenActive;
    }
    setWindowPenTouchGuard(active);
  }

  function setPinchClass(active: boolean): void {
    if (pinching.value !== active) pinching.value = active;
    const sheet = options.sheetRef.value;
    if (sheet) sheet.classList.toggle('is-pinching', active);
  }

  function applyLayout(): void {
    const sheet = options.sheetRef.value;
    const sizer = options.sizerRef.value;
    const stage = options.stageRef.value;
    if (!sheet || !sizer || !stage || baseWidth <= 0 || baseHeight <= 0) return;
    const current = Math.round(zoom * 1000) / 1000;
    stage.style.width = `${baseWidth}px`;
    stage.style.height = `${baseHeight}px`;
    stage.style.transform = `scale(${current})`;
    sizer.style.width = `${baseWidth * current}px`;
    sizer.style.height = `${baseHeight * current}px`;
    sheet.style.setProperty('--paper-zoom', String(current));
    sheet.dataset.paperZoom = current.toFixed(3);
    const locked = (current > PAPER_MIN_ZOOM + 0.001 || pinch !== null) && viewportOuterHeight > 0;
    if (locked) {
      if (!sheet.style.height) sheet.style.height = `${viewportOuterHeight}px`;
    } else {
      sheet.style.height = '';
    }
    const isZoomed = current > PAPER_MIN_ZOOM + 0.001;
    if (zoomed.value !== isZoomed) zoomed.value = isZoomed;
    sheet.classList.toggle('is-zoomed', isZoomed);
    options.onViewInvalidated?.();
  }

  function measureLayout(): void {
    if (!started) return;
    const sheet = options.sheetRef.value;
    const content = options.contentRef.value;
    if (!sheet || !content) return;
    const width = sheet.clientWidth;
    const contentHeight = Math.max(1, content.offsetHeight);
    if (width < 1) return;
    if (sizeReady && zoom > PAPER_MIN_ZOOM + 0.001) {
      if (Math.abs(width - baseWidth) > 0.5) baseWidth = width;
      if (contentHeight > baseHeight) baseHeight = contentHeight;
      applyLayout();
      return;
    }
    const vh = sheet.clientHeight;
    const borderY = Math.max(0, sheet.offsetHeight - sheet.clientHeight);
    let nextBaseHeight: number;
    let nextViewportHeight: number;
    let nextOuterHeight: number;
    if (options.writing()) {
      // Writing sheets use a CSS height or flex viewport; capture its viewport
      // height while unzoomed and keep the canvas at least as tall as the lines.
      nextViewportHeight = vh > 0 ? vh : contentHeight;
      nextBaseHeight = Math.max(contentHeight, nextViewportHeight);
      nextOuterHeight = sheet.offsetHeight || nextViewportHeight + borderY;
    } else {
      const constrained = vh > 0 && vh < contentHeight - 1;
      nextViewportHeight = constrained ? vh : Math.max(contentHeight, vh > 0 ? vh : 48);
      nextBaseHeight = Math.max(contentHeight, vh > 0 ? vh : 48);
      nextOuterHeight = constrained
        ? sheet.offsetHeight || vh + borderY
        : nextBaseHeight + borderY;
    }
    const changed =
      !sizeReady ||
      Math.abs(width - baseWidth) > 0.5 ||
      Math.abs(nextBaseHeight - baseHeight) > 0.5 ||
      Math.abs(nextOuterHeight - viewportOuterHeight) > 0.5;
    baseWidth = width;
    baseHeight = nextBaseHeight;
    viewportOuterHeight = nextOuterHeight;
    sizeReady = true;
    if (changed || zoom > PAPER_MIN_ZOOM + 0.001) applyLayout();
  }

  function scheduleMeasure(): void {
    if (refreshRaf || !started) return;
    if (typeof requestAnimationFrame !== 'function') {
      measureLayout();
      return;
    }
    refreshRaf = requestAnimationFrame(() => {
      refreshRaf = 0;
      measureLayout();
    });
  }

  function startPinch(a: Touch, b: Touch): void {
    const sheet = options.sheetRef.value;
    if (!sheet || pinch) return;
    const rect = sheet.getBoundingClientRect();
    const mid = midpoint(a, b);
    const distance0 = touchDistance(a, b);
    if (distance0 < 1) return;
    pinch = {
      distance0,
      zoom0: zoom,
      anchorX: (mid.x - rect.left + sheet.scrollLeft) / zoom,
      anchorY: (mid.y - rect.top + sheet.scrollTop) / zoom,
    };
    multiTouchSeen = true;
    setPinchClass(true);
    options.onPinchStart();
  }

  function updatePinch(a: Touch, b: Touch): void {
    if (!pinch) return;
    const sheet = options.sheetRef.value;
    if (!sheet) return;
    const rect = sheet.getBoundingClientRect();
    const distance = touchDistance(a, b);
    const mid = midpoint(a, b);
    zoom = clampZoom(pinch.zoom0 * (distance / pinch.distance0));
    applyLayout();
    const maxLeft = Math.max(0, sheet.scrollWidth - sheet.clientWidth);
    const maxTop = Math.max(0, sheet.scrollHeight - sheet.clientHeight);
    const desiredLeft = pinch.anchorX * zoom - (mid.x - rect.left);
    const desiredTop = pinch.anchorY * zoom - (mid.y - rect.top);
    sheet.scrollLeft = Math.min(maxLeft, Math.max(0, desiredLeft));
    sheet.scrollTop = Math.min(maxTop, Math.max(0, desiredTop));
  }

  function scheduleSettle(immediate: boolean): void {
    if (settleTimer) {
      window.clearTimeout(settleTimer);
      settleTimer = 0;
    }
    if (immediate) {
      options.onZoomSettled(zoom, true);
      return;
    }
    settleTimer = window.setTimeout(() => {
      settleTimer = 0;
      options.onZoomSettled(zoom, true);
    }, SETTLE_DELAY_MS);
  }

  function endPinch(): void {
    if (!pinch) return;
    pinch = null;
    setPinchClass(false);
    suppressClickUntil = Math.max(suppressClickUntil, nowMs() + CLICK_GUARD_MS);
    if (zoom <= PAPER_MIN_ZOOM + 0.001) {
      zoom = PAPER_MIN_ZOOM;
      const sheet = options.sheetRef.value;
      if (sheet) {
        sheet.scrollLeft = 0;
        sheet.scrollTop = 0;
      }
    }
    applyLayout();
    scheduleSettle(false);
  }

  function resetView(): void {
    if (pinch) {
      pinch = null;
      setPinchClass(false);
    }
    if (settleTimer) {
      window.clearTimeout(settleTimer);
      settleTimer = 0;
    }
    zoom = PAPER_MIN_ZOOM;
    const sheet = options.sheetRef.value;
    if (sheet) {
      sheet.scrollLeft = 0;
      sheet.scrollTop = 0;
    }
    applyLayout();
    options.onZoomSettled(zoom, true);
  }

  function isPinchActive(): boolean {
    return pinch !== null;
  }

  function setPointerPen(active: boolean): void {
    const touchWasActive = !active && touchPen;
    if (!active) touchPen = false;
    if (pointerPen === active && !touchWasActive) return;
    pointerPen = active;
    if (active && pinch) endPinch();
    syncPenState();
  }

  function onTouchStart(e: TouchEvent): void {
    const touches = toTouches(e.touches);
    const changed = toTouches(e.changedTouches);
    const anyStylus = touches.some(isExplicitStylusTouch) || changed.some(isExplicitStylusTouch);
    const allowWrite = canWriteNow();
    const interactive = isPenInteractiveTarget(e.target);
    if (anyStylus) {
      if (!allowWrite || interactive) return;
      touchPen = true;
      syncPenState();
      if (pinch) endPinch();
      if (e.cancelable) e.preventDefault();
      return;
    }
    // On Android Chromium, stylus emits pointerdown(pen) before touchstart while
    // Touch.touchType stays undefined; block scroll while the pen is actively down,
    // and release immediately on pen lift so finger scrolling responds with 0ms delay.
    if (pointerPen || touchPen) {
      if (pinch) endPinch();
      if (allowWrite && !interactive && e.cancelable) e.preventDefault();
      return;
    }
    if (touches.length >= 2) {
      const fingers = touches.filter((touch) => !isExplicitStylusTouch(touch));
      if (fingers.length >= 2) {
        multiTouchSeen = true;
        if (e.cancelable) e.preventDefault();
        if (!pinch && !pointerPen && !touchPen) startPinch(fingers[0], fingers[1]);
      }
      return;
    }
    if (touches.length === 1) multiTouchSeen = false;
  }

  function onTouchMove(e: TouchEvent): void {
    const touches = toTouches(e.touches);
    const changed = toTouches(e.changedTouches);
    const anyStylus = touches.some(isExplicitStylusTouch) || changed.some(isExplicitStylusTouch);
    const allowWrite = canWriteNow();
    const interactive = isPenInteractiveTarget(e.target);
    if (anyStylus) {
      if (!allowWrite || interactive) return;
      if (!touchPen) {
        touchPen = true;
        syncPenState();
      }
      if (pinch) endPinch();
      if (e.cancelable) e.preventDefault();
      return;
    }
    if (pointerPen || touchPen) {
      if (pinch) endPinch();
      if (allowWrite && !interactive && e.cancelable) e.preventDefault();
      return;
    }
    if (pinch) {
      const fingers = touches.filter((touch) => !isExplicitStylusTouch(touch));
      if (fingers.length >= 2) {
        if (e.cancelable) e.preventDefault();
        updatePinch(fingers[0], fingers[1]);
      } else {
        endPinch();
      }
      return;
    }
    if (touches.length >= 2) {
      const fingers = touches.filter((touch) => !isExplicitStylusTouch(touch));
      if (fingers.length >= 2 && !pointerPen && !touchPen) {
        if (e.cancelable) e.preventDefault();
        multiTouchSeen = true;
        startPinch(fingers[0], fingers[1]);
      }
      return;
    }
  }

  function finishTouchEvent(e: TouchEvent): void {
    const remaining = toTouches(e.touches);
    const remainingHasStylus = remaining.some(isExplicitStylusTouch);
    const interactive = isPenInteractiveTarget(e.target);
    if (touchPen && !remainingHasStylus) {
      touchPen = false;
      syncPenState();
      if (e.type === 'touchend' && !interactive && e.cancelable) e.preventDefault();
    } else if (pointerPen) {
      if (e.type === 'touchend' && !interactive && e.cancelable) e.preventDefault();
    }
    if (pinch) {
      const fingers = remaining.filter((touch) => !isExplicitStylusTouch(touch));
      if (fingers.length < 2) {
        if (e.type === 'touchend' && e.cancelable) e.preventDefault();
        endPinch();
      }
    } else if (multiTouchSeen && remaining.length === 0) {
      multiTouchSeen = false;
      suppressClickUntil = Math.max(suppressClickUntil, nowMs() + CLICK_GUARD_MS);
    }
  }

  function onTouchEnd(e: TouchEvent): void {
    finishTouchEvent(e);
  }

  function onTouchCancel(e: TouchEvent): void {
    if (pinch) {
      if (e.cancelable) e.preventDefault();
      endPinch();
    }
    if (!toTouches(e.touches).some(isExplicitStylusTouch) && touchPen) {
      touchPen = false;
      syncPenState();
    }
    multiTouchSeen = false;
  }

  function onClickCapture(e: MouseEvent): void {
    if (pinch || nowMs() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function handleWindowResize(): void {
    scheduleMeasure();
  }

  function handleVisualViewportResize(): void {
    scheduleMeasure();
  }

  function handleOrientation(): void {
    if (pinch) endPinch();
    resetView();
    scheduleMeasure();
  }

  function refreshLayout(): void {
    scheduleMeasure();
  }

  function start(): void {
    if (started) return;
    started = true;
    const sheet = options.sheetRef.value;
    if (sheet) {
      sheet.addEventListener('touchstart', onTouchStart, { passive: false, capture: true });
      sheet.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
      sheet.addEventListener('touchend', onTouchEnd, { passive: false, capture: true });
      sheet.addEventListener('touchcancel', onTouchCancel, { passive: false, capture: true });
      sheet.addEventListener('click', onClickCapture, true);
    }
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => scheduleMeasure());
      const content = options.contentRef.value;
      if (content) resizeObserver.observe(content);
      if (sheet) resizeObserver.observe(sheet);
    }
    window.addEventListener('resize', handleWindowResize);
    window.addEventListener('orientationchange', handleOrientation);
    window.visualViewport?.addEventListener('resize', handleVisualViewportResize);
    measureLayout();
  }

  function dispose(): void {
    started = false;
    const sheet = options.sheetRef.value;
    if (sheet) {
      sheet.removeEventListener('touchstart', onTouchStart, true);
      sheet.removeEventListener('touchmove', onTouchMove, true);
      sheet.removeEventListener('touchend', onTouchEnd, true);
      sheet.removeEventListener('touchcancel', onTouchCancel, true);
      sheet.removeEventListener('click', onClickCapture, true);
    }
    setWindowPenTouchGuard(false);
    if (typeof document !== 'undefined') {
      delete document.documentElement.dataset.paperPenActive;
    }
    resizeObserver?.disconnect();
    resizeObserver = null;
    window.removeEventListener('resize', handleWindowResize);
    window.removeEventListener('orientationchange', handleOrientation);
    window.visualViewport?.removeEventListener('resize', handleVisualViewportResize);
    if (settleTimer) window.clearTimeout(settleTimer);
    settleTimer = 0;
    if (refreshRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(refreshRaf);
    refreshRaf = 0;
    pinch = null;
    pointerPen = false;
    touchPen = false;
  }

  onMounted(start);
  onBeforeUnmount(dispose);

  return {
    zoomed,
    pinching,
    penActive,
    isPinchActive,
    getZoom: () => zoom,
    setPointerPen,
    resetView,
    refreshLayout,
  };
}
