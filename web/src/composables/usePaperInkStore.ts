import { shallowRef } from 'vue';
import {
  PAPER_BLOCK_MAX_COORDINATE,
  PAPER_BLOCK_MIN_COORDINATE,
  PAPER_LINE_MAX_COORDINATE,
  PAPER_LOGICAL_HEIGHT,
  PAPER_LOGICAL_WIDTH,
  PAPER_STROKE_WIDTH_MAX,
  PAPER_STROKE_WIDTH_MIN,
  validPaperInkUnit,
  type PaperInkUnit,
  type PaperStroke,
} from '@shared/paperInk';
import { localDb, type LocalInkRecord } from '../db/localDb';

export { PAPER_LOGICAL_HEIGHT, PAPER_LOGICAL_WIDTH };

/** Non-writing paper pages use an independent anchor prefix under the legacy `reading_range` type. */
const PRACTICE_INK_ANCHOR_PREFIX = 'paper-ink:';
/** Semantic block-box strokes are anchored to the material, not a page, so reflow can move them. */
const PRACTICE_INK_BLOCK_PREFIX = 'paper-ink-block:';

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function roundLogical(value: number): number {
  return Math.round(value * 10) / 10;
}

export function clampPressure(value: number): number {
  const normalized = Number.isFinite(value) && value > 0 ? value : 0.5;
  return Math.round(clampNumber(normalized, 0, 1) * 100) / 100;
}

/** Optional width is normalized to 1..48; absent/invalid input keeps legacy tool sizing. */
export function normalizeStrokeWidth(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return (
    Math.round(clampNumber(value, PAPER_STROKE_WIDTH_MIN, PAPER_STROKE_WIDTH_MAX) * 10) / 10
  );
}

export function clonePoints(points: PaperStroke['points']): PaperStroke['points'] {
  return points.map(([x, y, pressure]) => [Number(x), Number(y), Number(pressure)] as [number, number, number]);
}

function pointBounds(unit: PaperInkUnit | undefined): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} {
  if (unit === 'line_100') {
    return { minX: 0, maxX: PAPER_LINE_MAX_COORDINATE, minY: 0, maxY: PAPER_LINE_MAX_COORDINATE };
  }
  if (unit === 'block_1000') {
    return {
      minX: PAPER_BLOCK_MIN_COORDINATE,
      maxX: PAPER_BLOCK_MAX_COORDINATE,
      minY: PAPER_BLOCK_MIN_COORDINATE,
      maxY: PAPER_BLOCK_MAX_COORDINATE,
    };
  }
  return { minX: 0, maxX: PAPER_LOGICAL_WIDTH, minY: 0, maxY: PAPER_LOGICAL_HEIGHT };
}

export function normalizeStoredPoints(
  raw: unknown,
  unit?: PaperInkUnit,
): PaperStroke['points'] {
  if (!Array.isArray(raw)) return [];
  const bounds = pointBounds(unit);
  const points: PaperStroke['points'] = [];
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const x = Number(entry[0]);
    const y = Number(entry[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const pressure = entry.length > 2 ? Number(entry[2]) : 0.5;
    points.push([
      roundLogical(clampNumber(x, bounds.minX, bounds.maxX)),
      roundLogical(clampNumber(y, bounds.minY, bounds.maxY)),
      clampPressure(pressure),
    ]);
  }
  return points;
}

export function newStrokeId(): string {
  return `stk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface PaperInkStoreOptions {
  attemptId: () => string;
  anchorId: () => string;
  writing: () => boolean;
  isControlled: () => boolean;
}

interface ParsedStoredStroke {
  stroke: PaperStroke;
  updatedAt: number;
}

interface StoredLocalInkRecord extends LocalInkRecord {
  unit?: PaperInkUnit;
  anchorBlockId?: string;
  pageNo?: number;
}

/**
 * Local persistence for PaperPage.
 *
 * - Controlled mode (`ink` prop supplied) never reads or writes IndexedDB, so an exam
 *   frozen sheet can never be overwritten by local leftovers.
 * - `writing` keeps the legacy `writing_page` / `${itemId}:page-${pageNo}` anchor; new
 *   fixed-line strokes add `unit: 'line_100'`, old drafts stay width/unit-less and load
 *   through the legacy 1200x1700 path.
 * - Other paper pages use `reading_range` with a `paper-ink:` prefix for legacy page
 *   strokes and `paper-ink-block:` for semantic block-anchored strokes that survive
 *   page reflow.
 */
export function usePaperInkStore(options: PaperInkStoreOptions) {
  const allStrokes = shallowRef<PaperStroke[]>([]);
  const pending = shallowRef(0);
  const failed = shallowRef(false);
  const loading = shallowRef(false);
  let loadVersion = 0;

  function anchorPrefix(): string {
    return options.writing()
      ? `${options.anchorId()}:page-`
      : `${PRACTICE_INK_ANCHOR_PREFIX}${options.anchorId()}:page-`;
  }

  function blockAnchorId(): string {
    return `${PRACTICE_INK_BLOCK_PREFIX}${options.anchorId()}`;
  }

  function parseRow(row: LocalInkRecord): ParsedStoredStroke | null {
    if (!row || row.attemptId !== options.attemptId()) return null;
    const expectedType = options.writing() ? 'writing_page' : 'reading_range';
    if (row.anchorType !== expectedType) return null;
    const anchorId = options.anchorId();
    if (!anchorId) return null;
    const stored = row as StoredLocalInkRecord;
    let pageNo = 1;
    let unit: PaperInkUnit | undefined;
    let anchorBlockId: string | undefined;

    if (options.writing()) {
      const prefix = anchorPrefix();
      if (!row.anchorId.startsWith(prefix)) return null;
      const pageRaw = row.anchorId.slice(prefix.length);
      if (!/^\d+$/.test(pageRaw)) return null;
      pageNo = Number(pageRaw);
      if (!Number.isInteger(pageNo) || pageNo < 1) return null;
      unit = stored.unit === 'line_100' ? 'line_100' : undefined;
    } else if (row.anchorId === blockAnchorId()) {
      if (stored.unit !== 'block_1000') return null;
      if (typeof stored.anchorBlockId !== 'string' || stored.anchorBlockId.length === 0) return null;
      unit = 'block_1000';
      anchorBlockId = stored.anchorBlockId;
      const storedPage = Number(stored.pageNo);
      pageNo = Number.isInteger(storedPage) && storedPage >= 1 ? storedPage : 1;
    } else {
      const prefix = anchorPrefix();
      if (!row.anchorId.startsWith(prefix)) return null;
      const pageRaw = row.anchorId.slice(prefix.length);
      if (!/^\d+$/.test(pageRaw)) return null;
      pageNo = Number(pageRaw);
      if (!Number.isInteger(pageNo) || pageNo < 1) return null;
    }

    const points = normalizeStoredPoints(row.points, unit);
    if (points.length === 0) return null;
    const tool: PaperStroke['tool'] = row.tool === 'highlighter' ? 'highlighter' : 'pen';
    const width = normalizeStrokeWidth(row.width);
    const updatedAt = Number.isFinite(row.updatedAt) ? row.updatedAt : 0;
    const stroke: PaperStroke = {
      strokeId: row.strokeId,
      pageNo,
      tool,
      color: row.color || '#1f2937',
      points,
    };
    if (width !== undefined) stroke.width = width;
    if (unit) stroke.unit = unit;
    if (anchorBlockId) stroke.anchorBlockId = anchorBlockId;
    return { updatedAt, stroke };
  }

  async function load(): Promise<boolean> {
    const version = ++loadVersion;
    allStrokes.value = [];
    failed.value = false;
    loading.value = !options.isControlled() && !!options.attemptId() && !!options.anchorId();
    if (!loading.value) return false;
    try {
      const rows = await localDb.inkStrokes.where('attemptId').equals(options.attemptId()).toArray();
      if (version !== loadVersion || options.isControlled()) return false;
      const parsed: ParsedStoredStroke[] = [];
      for (const row of rows) {
        const item = parseRow(row);
        if (item) parsed.push(item);
      }
      parsed.sort(
        (a, b) =>
          a.stroke.pageNo - b.stroke.pageNo ||
          a.updatedAt - b.updatedAt ||
          a.stroke.strokeId.localeCompare(b.stroke.strokeId),
      );
      allStrokes.value = parsed.map((item) => item.stroke);
      return true;
    } catch {
      if (version === loadVersion) failed.value = true;
      return false;
    } finally {
      if (version === loadVersion) loading.value = false;
    }
  }

  async function saveStroke(stroke: PaperStroke): Promise<void> {
    if (options.isControlled() || !options.attemptId() || !options.anchorId()) return;
    pending.value++;
    try {
      const width = normalizeStrokeWidth(stroke.width);
      const unit = validPaperInkUnit(stroke.unit) ? stroke.unit : undefined;
      const isBlock =
        !options.writing() &&
        unit === 'block_1000' &&
        typeof stroke.anchorBlockId === 'string' &&
        stroke.anchorBlockId.length > 0;
      const record = {
        strokeId: stroke.strokeId,
        attemptId: options.attemptId(),
        anchorType: options.writing() ? 'writing_page' : 'reading_range',
        anchorId: isBlock ? blockAnchorId() : `${anchorPrefix()}${stroke.pageNo}`,
        tool: stroke.tool === 'highlighter' ? 'highlighter' : 'pen',
        color: stroke.color,
        points: clonePoints(stroke.points),
        synced: false,
        updatedAt: Date.now(),
      } as StoredLocalInkRecord;
      if (width !== undefined) record.width = width;
      if (isBlock) {
        record.unit = 'block_1000';
        record.anchorBlockId = stroke.anchorBlockId;
        record.pageNo = stroke.pageNo;
      } else if (options.writing() && unit === 'line_100') {
        record.unit = 'line_100';
      }
      await localDb.inkStrokes.put(record);
    } catch {
      failed.value = true;
    } finally {
      pending.value--;
    }
  }

  async function deleteStrokes(strokeIds: readonly string[]): Promise<void> {
    if (options.isControlled() || strokeIds.length === 0) return;
    pending.value++;
    try {
      await localDb.inkStrokes.bulkDelete([...strokeIds]);
    } catch {
      failed.value = true;
    } finally {
      pending.value--;
    }
  }

  return { allStrokes, loading, pending, failed, load, saveStroke, deleteStrokes };
}
