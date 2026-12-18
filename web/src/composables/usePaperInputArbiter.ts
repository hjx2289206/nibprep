import { inject, type InjectionKey, type Ref } from 'vue';
import type { InkPointerKind } from './usePaperInkInput';

/** Word/option tap details passed from descendants back to the single PaperPage arbiter. */
export interface PaperTapPoint {
  x: number;
  y: number;
}

export interface PaperInputArbiter {
  lassoActive: Ref<boolean>;
  resolvePointerKind: (e: PointerEvent | MouseEvent) => InkPointerKind;
  trackTouchEvent: (e: TouchEvent) => number[];
  /** True only for a real non-pen tap (< 8px) outside pen/palm cooldown and lasso mode. */
  canTapWord: (e: PointerEvent | MouseEvent, start: PaperTapPoint | null) => boolean;
  /** True for an intentional non-pen tap on an option/control trigger. */
  canTapOption: (e: PointerEvent | MouseEvent, start: PaperTapPoint | null) => boolean;
}

export const PAPER_INPUT_ARBITER_KEY: InjectionKey<PaperInputArbiter> = Symbol('paper-input-arbiter');

export function usePaperInputArbiterOptional(): PaperInputArbiter | null {
  return inject(PAPER_INPUT_ARBITER_KEY, null);
}
