import { computed, ref } from 'vue';

export type DeviceMode = 'compact' | 'tablet' | 'desktop';
export type DetectedDevicePlatform = 'phone' | 'tablet' | 'desktop';

export interface MediaQuerySnapshot {
  phonePortrait: boolean;
  phoneLandscape: boolean;
  tabletViewport: boolean;
  touchTabletWide: boolean;
  coarsePointer: boolean;
  hoverCapable: boolean;
  platform: DetectedDevicePlatform;
  matchedQuery: string;
}

const MQ_PHONE_PORTRAIT = '(max-width: 639px)';
const MQ_PHONE_LANDSCAPE = '(max-height: 500px) and (max-width: 1023px) and (orientation: landscape) and (pointer: coarse)';
const MQ_TABLET_VIEWPORT = '(min-width: 640px) and (max-width: 1023px)';
const MQ_TOUCH_TABLET_WIDE = '(min-width: 640px) and (max-width: 1366px) and (pointer: coarse) and (hover: none)';
const MQ_COARSE_POINTER = '(pointer: coarse)';
const MQ_HOVER_CAPABLE = '(hover: hover) and (pointer: fine)';

function viewportWidth(): number {
  return typeof window === 'undefined' ? 1280 : window.innerWidth;
}

function viewportHeight(): number {
  return typeof window === 'undefined' ? 800 : window.innerHeight;
}

function matchMediaSafe(query: string): boolean | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  try {
    return window.matchMedia(query).matches;
  } catch {
    return null;
  }
}

/**
 * Phone landscape detection: phones (not short desktop/window viewports such as
 * 1280x420 or 800x420 practice/one-screen test layouts) fold the bottom bar into a rail.
 */
export function isPhoneLandscapeViewport(
  width = viewportWidth(),
  height = viewportHeight(),
): boolean {
  if (width < 640 || width >= 1024 || width <= height || height > 500) return false;
  return height <= 400 || width / height >= 2;
}

/** True for phone portrait/small windows AND phone landscape. */
export function isCompactViewport(width = viewportWidth(), height = viewportHeight()): boolean {
  const mqPortrait = matchMediaSafe(MQ_PHONE_PORTRAIT);
  if (mqPortrait === true) return true;
  const mqLandscape = matchMediaSafe(MQ_PHONE_LANDSCAPE);
  if (mqLandscape === true && isPhoneLandscapeViewport(width, height)) return true;
  return width < 640 || isPhoneLandscapeViewport(width, height);
}

/**
 * Pure CSS Media Query device classifier (phone / tablet / desktop).
 * Never requires manual user selection or fragile User-Agent sniffing.
 */
export function readMediaQuerySnapshot(
  w = viewportWidth(),
  h = viewportHeight(),
): MediaQuerySnapshot {
  const phonePortrait = matchMediaSafe(MQ_PHONE_PORTRAIT) ?? w < 640;
  const phoneLandscape =
    (matchMediaSafe(MQ_PHONE_LANDSCAPE) ?? false) || isPhoneLandscapeViewport(w, h);
  const coarsePointer = matchMediaSafe(MQ_COARSE_POINTER) ?? false;
  const hoverCapable = matchMediaSafe(MQ_HOVER_CAPABLE) ?? !coarsePointer;
  const tabletViewport = matchMediaSafe(MQ_TABLET_VIEWPORT) ?? (w >= 640 && w < 1024);
  const touchTabletWide = matchMediaSafe(MQ_TOUCH_TABLET_WIDE) ?? false;

  if (phonePortrait || phoneLandscape) {
    return {
      phonePortrait,
      phoneLandscape,
      tabletViewport,
      touchTabletWide,
      coarsePointer,
      hoverCapable,
      platform: 'phone',
      matchedQuery: phonePortrait ? MQ_PHONE_PORTRAIT : MQ_PHONE_LANDSCAPE,
    };
  }
  if (tabletViewport || touchTabletWide) {
    return {
      phonePortrait,
      phoneLandscape,
      tabletViewport,
      touchTabletWide,
      coarsePointer,
      hoverCapable,
      platform: 'tablet',
      matchedQuery: touchTabletWide ? MQ_TOUCH_TABLET_WIDE : MQ_TABLET_VIEWPORT,
    };
  }
  return {
    phonePortrait,
    phoneLandscape,
    tabletViewport,
    touchTabletWide,
    coarsePointer,
    hoverCapable,
    platform: 'desktop',
    matchedQuery: hoverCapable ? MQ_HOVER_CAPABLE : '(min-width: 1024px)',
  };
}

export function detectPlatformByMediaQuery(): DetectedDevicePlatform {
  return readMediaQuerySnapshot().platform;
}

const width = ref(viewportWidth());
const height = ref(viewportHeight());
const mediaSnapshot = ref<MediaQuerySnapshot>(readMediaQuerySnapshot());
let installed = false;

function syncViewport(): void {
  width.value = viewportWidth();
  height.value = viewportHeight();
  mediaSnapshot.value = readMediaQuerySnapshot(width.value, height.value);
}

function install(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const onResize = () => syncViewport();
  window.addEventListener('resize', onResize, { passive: true });
  window.addEventListener('orientationchange', onResize);
  window.visualViewport?.addEventListener('resize', onResize);
  if (typeof window.matchMedia === 'function') {
    for (const query of [
      MQ_PHONE_PORTRAIT,
      MQ_PHONE_LANDSCAPE,
      MQ_TABLET_VIEWPORT,
      MQ_TOUCH_TABLET_WIDE,
      MQ_COARSE_POINTER,
      MQ_HOVER_CAPABLE,
    ]) {
      try {
        const mql = window.matchMedia(query);
        if (typeof mql.addEventListener === 'function') {
          mql.addEventListener('change', onResize);
        }
      } catch {
        // ignore unsupported media query environments
      }
    }
  }
  syncViewport();
}

const isPhoneLandscape = computed(() => mediaSnapshot.value.phoneLandscape);
const isCompact = computed(() => mediaSnapshot.value.platform === 'phone');
const isTablet = computed(() => mediaSnapshot.value.platform === 'tablet');
const isDesktop = computed(() => mediaSnapshot.value.platform === 'desktop');
const isCompactLandscape = computed(() => isCompact.value && width.value > height.value);
const detectedPlatform = computed<DetectedDevicePlatform>(() => mediaSnapshot.value.platform);

const mode = computed<DeviceMode>(() => {
  if (isCompact.value) return 'compact';
  return isTablet.value ? 'tablet' : 'desktop';
});

export function useDeviceLayout() {
  install();
  return {
    width,
    height,
    mode,
    detectedPlatform,
    mediaSnapshot,
    isCompact,
    isTablet,
    isDesktop,
    isCompactLandscape,
    isPhoneLandscape,
    syncViewport,
  };
}
