import { ref, type Ref } from 'vue';

export type InkInputMode = 'auto' | 'pen_only' | 'touch_and_mouse';
export type InkPointerKind = 'pen' | 'touch' | 'mouse';

export const INK_INPUT_LABELS: Record<InkPointerKind, string> = {
  pen: '手写笔',
  touch: '触控',
  mouse: '鼠标',
};

function toTouchList(list: unknown): unknown[] {
  if (!list) return [];
  if (Array.isArray(list)) return list;
  if (typeof list !== 'object') return [];
  let length = 0;
  if ('length' in list && typeof list.length === 'number') length = list.length;
  const out: unknown[] = [];
  for (let i = 0; i < length; i += 1) {
    if (i in list) {
      const entry: unknown = Reflect.get(list, i);
      if (entry) out.push(entry);
    }
  }
  return out;
}

function readTouchType(touch: unknown): string | undefined {
  if (typeof touch !== 'object' || touch === null || !('touchType' in touch)) return undefined;
  return typeof touch.touchType === 'string' ? touch.touchType : undefined;
}

function readTouchIdentifier(touch: unknown): number | null {
  if (typeof touch !== 'object' || touch === null || !('identifier' in touch)) return null;
  const id = Number(touch.identifier);
  return Number.isFinite(id) ? id : null;
}

/** Only an explicit Touch.touchType stylus signal counts; pressure is never used to guess a pen. */
export function isExplicitStylusTouch(touch: unknown): boolean {
  return readTouchType(touch) === 'stylus';
}

export function isInkPointerAllowed(kind: InkPointerKind, mode: InkInputMode): boolean {
  if (kind === 'pen') return true;
  if (mode === 'pen_only') return false;
  if (mode === 'auto') return kind === 'mouse';
  return true;
}

function initialPointerKind(): InkPointerKind {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(pointer: coarse)').matches ? 'touch' : 'mouse';
  }
  return 'mouse';
}

function readPointerType(e: Event): string | undefined {
  if ('pointerType' in e && typeof e.pointerType === 'string') return e.pointerType;
  return undefined;
}

function hasStylusTouchType(e: Event): boolean {
  if ('touchType' in e && typeof e.touchType === 'string') return e.touchType === 'stylus';
  return false;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** Android/ColorOS stylus touch ends before the delayed compatibility click arrives. */
export const STYLUS_TOUCH_COOLDOWN_MS = 350;

export interface PaperInkInputTracker {
  lastKind: Ref<InkPointerKind>;
  trackTouchEvent: (e: TouchEvent) => number[];
  resolvePointerKind: (e: PointerEvent | MouseEvent) => InkPointerKind;
}

export function usePaperInkInput(): PaperInkInputTracker {
  const lastKind = ref<InkPointerKind>(initialPointerKind());
  const stylusTouchIds = new Set<number>();
  let stylusTouchCooldownUntil = -Infinity;

  function trackTouchEvent(e: TouchEvent): number[] {
    const changed = toTouchList(e.changedTouches);
    const stylusIds: number[] = [];
    if (e.type === 'touchend' || e.type === 'touchcancel') {
      for (const touch of changed) {
        const id = readTouchIdentifier(touch);
        const key = id === null ? -1 : id;
        const wasStylus = stylusTouchIds.delete(key) || isExplicitStylusTouch(touch);
        if (wasStylus) {
          stylusTouchCooldownUntil = Math.max(stylusTouchCooldownUntil, nowMs() + STYLUS_TOUCH_COOLDOWN_MS);
          stylusIds.push(key);
        }
      }
      if (stylusIds.length > 0) lastKind.value = 'pen';
      return stylusIds;
    }
    const inputs = [...changed, ...toTouchList(e.touches)];
    for (const touch of inputs) {
      const id = readTouchIdentifier(touch);
      const touchType = readTouchType(touch);
      if (touchType === 'stylus') {
        const key = id === null ? -1 : id;
        stylusTouchCooldownUntil = Math.max(stylusTouchCooldownUntil, nowMs() + STYLUS_TOUCH_COOLDOWN_MS);
        if (!stylusTouchIds.has(key)) {
          stylusTouchIds.add(key);
          stylusIds.push(key);
        }
      } else if (typeof touchType === 'string') {
        stylusTouchIds.delete(id === null ? -1 : id);
      }
    }
    if (stylusIds.length > 0) lastKind.value = 'pen';
    return stylusIds;
  }

  function resolvePointerKind(e: PointerEvent | MouseEvent): InkPointerKind {
    const pointerType = readPointerType(e);
    if (pointerType === 'pen' || hasStylusTouchType(e)) return 'pen';
    if (pointerType === 'touch') {
      if ('pointerId' in e && typeof e.pointerId === 'number' && stylusTouchIds.has(e.pointerId)) {
        return 'pen';
      }
      if (stylusTouchIds.size > 0) return 'pen';
      return 'touch';
    }
    if (pointerType === undefined && nowMs() < stylusTouchCooldownUntil) return 'pen';
    return 'mouse';
  }

  return { lastKind, trackTouchEvent, resolvePointerKind };
}
