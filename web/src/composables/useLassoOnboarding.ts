import { onBeforeUnmount, ref } from 'vue';

export const LASSO_ONBOARDING_STORAGE_KEY = 'inkprep.lassoOnboarding.v1';
export const LASSO_ONBOARDING_DURATION_MS = 2500;

/**
 * First-use-only lasso circle teaching animation. Later activations stay silent;
 * persisted per device so the gesture demo never repeats.
 */
export function useLassoOnboarding() {
  const show = ref(false);
  let timer: ReturnType<typeof setTimeout> | null = null;

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function dismiss() {
    clearTimer();
    show.value = false;
  }

  function startIfFirst(): boolean {
    if (typeof window !== 'undefined') {
      try {
        if (window.localStorage.getItem(LASSO_ONBOARDING_STORAGE_KEY) === '1') return false;
        window.localStorage.setItem(LASSO_ONBOARDING_STORAGE_KEY, '1');
      } catch {
        // Storage may be blocked; still show once per mount.
      }
    }
    show.value = true;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      show.value = false;
    }, LASSO_ONBOARDING_DURATION_MS);
    return true;
  }

  onBeforeUnmount(clearTimer);

  return { show, startIfFirst, dismiss };
}
