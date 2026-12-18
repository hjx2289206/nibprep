import {
  PAPER_ANCHOR_BLOCK_ID_MAX_LENGTH,
  PAPER_BLOCK_MAX_COORDINATE,
  PAPER_BLOCK_MIN_COORDINATE,
  PAPER_LINE_MAX_COORDINATE,
  PAPER_LOGICAL_HEIGHT,
  PAPER_LOGICAL_WIDTH,
  PAPER_STROKE_WIDTH_MAX,
  PAPER_STROKE_WIDTH_MIN,
  validPaperInkUnit,
  type PaperInkUnit,
} from '../../shared/paperInk.js';

export function validInkWidth(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= PAPER_STROKE_WIDTH_MIN && value <= PAPER_STROKE_WIDTH_MAX;
}

export function validInkAnchorBlockId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= PAPER_ANCHOR_BLOCK_ID_MAX_LENGTH
  );
}

export function validInkUnit(value: unknown): value is PaperInkUnit {
  return validPaperInkUnit(value);
}

/** Legacy page coordinates keep 0..1200/1700; line_unit_v2 and block-local spaces use their own bounds. */
export function validInkCoordinates(unit: PaperInkUnit | undefined, x: number, y: number): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (unit === 'line_100') {
    return x >= 0 && x <= PAPER_LINE_MAX_COORDINATE && y >= 0 && y <= PAPER_LINE_MAX_COORDINATE;
  }
  if (unit === 'block_1000') {
    return (
      x >= PAPER_BLOCK_MIN_COORDINATE &&
      x <= PAPER_BLOCK_MAX_COORDINATE &&
      y >= PAPER_BLOCK_MIN_COORDINATE &&
      y <= PAPER_BLOCK_MAX_COORDINATE
    );
  }
  return x >= 0 && x <= PAPER_LOGICAL_WIDTH && y >= 0 && y <= PAPER_LOGICAL_HEIGHT;
}

export interface EncodedInkData {
  points?: unknown;
  width?: number;
  unit?: PaperInkUnit;
  anchorBlockId?: string;
}

// Keep the original points array for old strokes and text ranges; no DB migration.
export function encodeInkData({ points, width, unit, anchorBlockId }: EncodedInkData) {
  const safeWidth = validInkWidth(width) ? width : undefined;
  const safeUnit = validInkUnit(unit) ? unit : undefined;
  const safeAnchor = safeUnit === 'block_1000' && validInkAnchorBlockId(anchorBlockId) ? anchorBlockId : undefined;
  if (safeWidth === undefined && safeUnit === undefined && safeAnchor === undefined) {
    return JSON.stringify(points);
  }
  const payload: Record<string, unknown> = { points };
  if (safeWidth !== undefined) payload.width = safeWidth;
  if (safeUnit !== undefined) payload.unit = safeUnit;
  if (safeAnchor !== undefined) payload.anchorBlockId = safeAnchor;
  return JSON.stringify(payload);
}

export function decodeInkData(json: string): {
  points: unknown;
  width?: number;
  unit?: PaperInkUnit;
  anchorBlockId?: string;
} {
  const data = JSON.parse(json);
  if (Array.isArray(data)) return { points: data };
  if (data && typeof data === 'object' && Array.isArray(data.points)) {
    const width = validInkWidth(data.width) ? data.width : undefined;
    const unit = validInkUnit(data.unit) ? data.unit : undefined;
    if (data.width !== undefined && width === undefined) return { points: data };
    if (data.unit !== undefined && unit === undefined) return { points: data };
    let anchorBlockId: string | undefined;
    if (unit === 'block_1000') {
      if (!validInkAnchorBlockId(data.anchorBlockId)) return { points: data };
      anchorBlockId = data.anchorBlockId;
    } else if (data.anchorBlockId !== undefined) {
      return { points: data };
    }
    if (width === undefined && unit === undefined) return { points: data };
    const result: {
      points: unknown;
      width?: number;
      unit?: PaperInkUnit;
      anchorBlockId?: string;
    } = { points: data.points };
    if (width !== undefined) result.width = width;
    if (unit !== undefined) result.unit = unit;
    if (anchorBlockId !== undefined) result.anchorBlockId = anchorBlockId;
    return result;
  }
  return { points: data };
}
