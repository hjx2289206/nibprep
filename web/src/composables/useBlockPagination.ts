import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch, type ComputedRef, type Ref } from 'vue';

export interface PaginationBlock {
  id: string;
  anchorId?: string;
  keepWithNext?: boolean;
  gapBefore?: number;
}

export interface PaginationPage<T extends PaginationBlock = PaginationBlock> {
  index: number;
  blocks: T[];
  height: number;
  overflow: number;
  scrollable: boolean;
}

export interface BlockMeasurement<T extends PaginationBlock = PaginationBlock> {
  block: T;
  height: number;
}

export interface PackBlocksOptions {
  gap?: number;
  minFillRatio?: number;
  maxOverflowRatio?: number;
}

export interface UseBlockPaginationOptions<T extends PaginationBlock = PaginationBlock> {
  blocks: () => readonly T[];
  /** Hidden measurement host; may be an element or a ShadowRoot (closed) used to isolate duplicate DOM. */
  measureHost: { readonly value: ParentNode | null };
  availableHeight: () => number;
  gap?: () => number;
  getHeight?: (block: T) => number;
  minFillRatio?: number;
  maxOverflowRatio?: number;
  revision?: () => unknown;
  heightTolerance?: number;
  debounceMs?: number;
}

export interface UseBlockPaginationReturn<T extends PaginationBlock = PaginationBlock> {
  pages: ComputedRef<PaginationPage<T>[]>;
  pageCount: ComputedRef<number>;
  blockPageIndex: ComputedRef<Record<string, number>>;
  pageOf: (blockId: string) => number;
  ready: Ref<boolean>;
  repaginate: () => Promise<void>;
}

const DEFAULT_GAP = 10;
const DEFAULT_MIN_FILL_RATIO = 0.65;
const DEFAULT_MAX_OVERFLOW_RATIO = 0.12;

/**
 * Pure sequential block packing.
 * - Never splits a block.
 * - keepWithNext binds a block to the following block as one atomic group.
 * - A single giant block gets its own page (scrollable inside the paper).
 * - Allows a slight overflow (default <= 12% of available height) only when the
 *   current page is under-filled (< 65%), so a long paragraph does not leave a
 *   half-empty page and the user can nudge the paper to read the last lines.
 */
export function packBlocks<T extends PaginationBlock>(
  measurements: ReadonlyArray<BlockMeasurement<T>>,
  availableHeight: number,
  options: PackBlocksOptions = {},
): PaginationPage<T>[] {
  const gapDefault = Math.max(0, options.gap ?? DEFAULT_GAP);
  const minFillRatio = options.minFillRatio ?? DEFAULT_MIN_FILL_RATIO;
  const maxOverflowRatio = options.maxOverflowRatio ?? DEFAULT_MAX_OVERFLOW_RATIO;
  const limit = Math.max(1, availableHeight);

  type Atom = { blocks: T[]; height: number };
  const atoms: Atom[] = [];
  for (let i = 0; i < measurements.length; i += 1) {
    const first = measurements[i];
    const blocks: T[] = [first.block];
    let height = Math.max(0, first.height);
    let cursor = i;
    while (
      blocks[blocks.length - 1].keepWithNext &&
      cursor + 1 < measurements.length
    ) {
      cursor += 1;
      const next = measurements[cursor];
      const gap = Math.max(0, next.block.gapBefore ?? gapDefault);
      height += gap + Math.max(0, next.height);
      blocks.push(next.block);
    }
    i = cursor;
    atoms.push({ blocks, height });
  }

  const pages: PaginationPage<T>[] = [];
  let current: PaginationPage<T> = { index: 0, blocks: [], height: 0, overflow: 0, scrollable: false };
  let currentHasAtom = false;

  const pushCurrent = () => {
    pages.push(current);
    current = {
      index: pages.length,
      blocks: [],
      height: 0,
      overflow: 0,
      scrollable: false,
    };
    currentHasAtom = false;
  };

  for (const atom of atoms) {
    const firstGap = currentHasAtom
      ? Math.max(0, atom.blocks[0].gapBefore ?? gapDefault)
      : 0;
    const nextHeight = current.height + firstGap + atom.height;
    const overflow = Math.max(0, nextHeight - limit);
    if (currentHasAtom && overflow > 0) {
      const canAllowOverflow =
        current.height < minFillRatio * limit &&
        overflow <= maxOverflowRatio * limit;
      if (!canAllowOverflow) {
        pushCurrent();
      }
    }
    const gap = currentHasAtom ? Math.max(0, atom.blocks[0].gapBefore ?? gapDefault) : 0;
    current.blocks.push(...atom.blocks);
    current.height += gap + atom.height;
    current.overflow = Math.max(0, current.height - limit);
    current.scrollable = current.overflow > 0;
    currentHasAtom = true;
  }

  if (currentHasAtom || pages.length === 0) {
    pages.push(current);
  }
  return pages;
}

function selectorFor(id: string): string {
  const escaped =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(id)
      : id.replace(/["\\]/g, '\\$&');
  return `[data-paginate-block="${escaped}"]`;
}

export function useBlockPagination<T extends PaginationBlock = PaginationBlock>(
  options: UseBlockPaginationOptions<T>,
): UseBlockPaginationReturn<T> {
  const pages = shallowRef<PaginationPage<T>[]>([]);
  const ready = ref(false);
  const gap = () => Math.max(0, options.gap?.() ?? DEFAULT_GAP);
  const minFillRatio = options.minFillRatio ?? DEFAULT_MIN_FILL_RATIO;
  const maxOverflowRatio = options.maxOverflowRatio ?? DEFAULT_MAX_OVERFLOW_RATIO;
  const debounceMs = options.debounceMs ?? 30;
  const heightTolerance = Math.max(0, options.heightTolerance ?? 0);

  let seq = 0;
  let timer: number | null = null;
  let disposed = false;
  let lastHeight = Number.NaN;

  function measureFromDom(): BlockMeasurement<T>[] {
    const host = options.measureHost.value;
    const out: BlockMeasurement<T>[] = [];
    for (const block of options.blocks()) {
      let height = 0;
      const el = host?.querySelector<HTMLElement>(selectorFor(block.id));
      if (el) {
        height = el.getBoundingClientRect().height || el.offsetHeight || 0;
      }
      if (!height && options.getHeight) {
        height = options.getHeight(block);
      }
      out.push({ block, height });
    }
    return out;
  }

  async function repaginate(): Promise<void> {
    const token = ++seq;
    const host = options.measureHost.value;
    if (
      host &&
      ((typeof ShadowRoot !== 'undefined' && host instanceof ShadowRoot && !host.host.isConnected) ||
        (host instanceof Element && !host.isConnected))
    ) {
      return;
    }
    if (!(options.availableHeight() > 0)) {
      ready.value = false;
      return;
    }
    await nextTick();
    if (token !== seq || disposed) return;
    await nextTick();
    if (token !== seq || disposed) return;
    const available = Math.max(1, options.availableHeight() || 0);
    if (!(available > 0)) return;
    if (Number.isFinite(lastHeight) && Math.abs(available - lastHeight) <= heightTolerance) {
      const next = packBlocks(measureFromDom(), lastHeight, {
        gap: gap(),
        minFillRatio,
        maxOverflowRatio,
      });
      pages.value = next;
      ready.value = true;
      return;
    }
    lastHeight = available;
    const next = packBlocks(measureFromDom(), available, {
      gap: gap(),
      minFillRatio,
      maxOverflowRatio,
    });
    pages.value = next;
    ready.value = true;
  }

  function scheduleRepaginate() {
    if (disposed) return;
    if (timer != null) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      void repaginate();
    }, debounceMs);
  }

  watch(
    () => [
      options.blocks(),
      options.availableHeight(),
      options.gap?.(),
      options.revision?.(),
    ] as const,
    () => scheduleRepaginate(),
    { immediate: false },
  );

  let resizeObserver: ResizeObserver | null = null;
  onMounted(() => {
    disposed = false;
    void document.fonts?.ready.then(() => scheduleRepaginate()).catch(() => {});
    window.addEventListener('resize', scheduleRepaginate);
    window.addEventListener('orientationchange', scheduleRepaginate);
    const host = options.measureHost.value;
    if (typeof ResizeObserver !== 'undefined' && host && host instanceof Element) {
      resizeObserver = new ResizeObserver(() => scheduleRepaginate());
      resizeObserver.observe(host);
    }
    void repaginate();
  });

  onBeforeUnmount(() => {
    disposed = true;
    seq += 1;
    if (timer != null) window.clearTimeout(timer);
    window.removeEventListener('resize', scheduleRepaginate);
    window.removeEventListener('orientationchange', scheduleRepaginate);
    resizeObserver?.disconnect();
    resizeObserver = null;
  });

  const sortedPages = computed(() => {
    const list = pages.value;
    if (list.length > 0) return list;
    return [{ index: 0, blocks: [] as T[], height: 0, overflow: 0, scrollable: false }];
  });

  const blockPageIndex = computed<Record<string, number>>(() => {
    const map: Record<string, number> = {};
    for (const page of sortedPages.value) {
      for (const block of page.blocks) {
        map[block.id] = page.index;
        if (block.anchorId) map[block.anchorId] = page.index;
      }
    }
    return map;
  });

  function pageOf(blockId: string): number {
    return blockPageIndex.value[blockId] ?? 0;
  }

  return {
    pages: sortedPages,
    pageCount: computed(() => Math.max(1, sortedPages.value.length)),
    blockPageIndex,
    pageOf,
    ready,
    repaginate,
  };
}
