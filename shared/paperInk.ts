export const PAPER_STROKE_WIDTH_MIN = 1;
export const PAPER_STROKE_WIDTH_MAX = 48;

/** Legacy page-normalized logical space (kept for old drafts and fallback pages). */
export const PAPER_LOGICAL_WIDTH = 1200;
export const PAPER_LOGICAL_HEIGHT = 1700;

/** Writing/translation line_unit_v2: 1 fixed line spacing = 100 logical units on both axes. */
export const PAPER_LINE_UNIT = 100;
export const PAPER_LINE_PAD_TOP = 24;
export const PAPER_LINE_PAD_BOTTOM = 28;
export const PAPER_LINE_PAD_LEFT = 28;
export const PAPER_LINE_PAD_RIGHT = 28;
export const PAPER_LINE_MIN_LINES = 14;
export const PAPER_LINE_MAX_HEIGHT = 2400;
export const PAPER_LINE_MAX_COORDINATE = 12000;

/** Reading/matching semantic block space: block-local 0..1000; adjacent text may extend a block. */
export const PAPER_BLOCK_UNIT = 1000;
export const PAPER_BLOCK_MIN_COORDINATE = -1000;
export const PAPER_BLOCK_MAX_COORDINATE = 2000;

export const PAPER_PEN_BASE_SIZE = 5.6;
export const PAPER_HIGHLIGHTER_BASE_SIZE = 24;

/** Stable word-order anchor suffix encoded into `anchorBlockId` (e.g. `para-B-3#w12`). */
export const PAPER_WORD_ANCHOR_SEPARATOR = '#w';
/** Synthetic anchor rect size for word anchors: block_1000 units map 1:1 to base CSS pixels. */
export const PAPER_WORD_ANCHOR_UNIT = PAPER_BLOCK_UNIT;
export const PAPER_ANCHOR_BLOCK_ID_MAX_LENGTH = 128;

export type PaperStrokeTool = 'pen' | 'highlighter';
export type PaperInkUnit = 'line_100' | 'block_1000';
export type PaperInkSpace = 'page' | PaperInkUnit;

export interface PaperStroke {
  strokeId: string;
  pageNo: number;
  tool: PaperStrokeTool;
  color: string;
  /** Normalized logical width (1..48). Omitted keeps the legacy per-tool width. */
  width?: number;
  /** New coordinate spaces; omitted keeps legacy 1200x1700 page-normalized points. */
  unit?: PaperInkUnit;
  /** Semantic DOM block anchor id for `block_1000` strokes. */
  anchorBlockId?: string;
  points: [number, number, number][];
}

export interface PaperInkRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PaperInkGeometry {
  width: number;
  height: number;
  lineSpacing?: number;
  lineFitScaleX?: number;
  padTop?: number;
  padLeft?: number;
  padBottom?: number;
  blocks?: Record<string, PaperInkRect>;
}

export interface PaperInkBlockCandidate extends PaperInkRect {
  id: string;
}

export function clampPaperNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function roundPaperCoordinate(value: number): number {
  return Math.round(value * 10) / 10;
}

export function validPaperInkUnit(value: unknown): value is PaperInkUnit {
  return value === 'line_100' || value === 'block_1000';
}

export function encodeWordAnchorBlockId(blockId: string, wordIndex: number): string {
  const safeIndex = Number.isInteger(wordIndex) && wordIndex >= 0 ? wordIndex : 0;
  return `${blockId}${PAPER_WORD_ANCHOR_SEPARATOR}${safeIndex}`;
}

export function encodeWordRangeAnchorBlockId(
  blockId: string,
  startWordIndex: number,
  endWordIndex: number,
): string {
  const start = Number.isInteger(startWordIndex) && startWordIndex >= 0 ? startWordIndex : 0;
  const end = Number.isInteger(endWordIndex) && endWordIndex >= 0 ? endWordIndex : start;
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  return lo === hi
    ? `${blockId}${PAPER_WORD_ANCHOR_SEPARATOR}${lo}`
    : `${blockId}${PAPER_WORD_ANCHOR_SEPARATOR}${lo}-${hi}`;
}

export function parseWordRangeAnchorBlockId(
  anchorId: string,
): { blockId: string; startWordIndex: number; endWordIndex: number } | null {
  const separatorAt = anchorId.lastIndexOf(PAPER_WORD_ANCHOR_SEPARATOR);
  if (separatorAt <= 0) return null;
  const rangeRaw = anchorId.slice(separatorAt + PAPER_WORD_ANCHOR_SEPARATOR.length);
  const match = /^(\d+)(?:-(\d+))?$/.exec(rangeRaw);
  if (!match) return null;
  const startWordIndex = Number(match[1]);
  const endWordIndex = match[2] !== undefined ? Number(match[2]) : startWordIndex;
  if (
    !Number.isSafeInteger(startWordIndex) ||
    !Number.isSafeInteger(endWordIndex) ||
    startWordIndex < 0 ||
    endWordIndex < startWordIndex
  ) {
    return null;
  }
  return {
    blockId: anchorId.slice(0, separatorAt),
    startWordIndex,
    endWordIndex,
  };
}

export function parseWordAnchorBlockId(
  anchorId: string,
): { blockId: string; wordIndex: number } | null {
  const range = parseWordRangeAnchorBlockId(anchorId);
  if (!range) return null;
  return { blockId: range.blockId, wordIndex: range.startWordIndex };
}

/**
 * Projects a sequence of anchored word rects into line-wrapped stroke runs in page CSS space.
 * Ensures multi-word highlights and underlines stay aligned to exact words across viewport reflow.
 */
export function projectWordRangeRuns(
  wordRects: readonly PaperInkRect[],
  mode: 'highlight' | 'underline',
): Array<Array<[number, number, number]>> {
  const valid = wordRects.filter((rect) => rect.width > 0 && rect.height > 0);
  if (valid.length === 0) return [];

  interface LineGroup {
    minX: number;
    maxX: number;
    sumCenterY: number;
    maxBottom: number;
    sumHeight: number;
    count: number;
  }

  const lines: LineGroup[] = [];
  for (const rect of valid) {
    const centerY = rect.y + rect.height / 2;
    const bottom = rect.y + rect.height;
    const current = lines[lines.length - 1];
    if (current) {
      const avgCenterY = current.sumCenterY / current.count;
      const avgHeight = current.sumHeight / current.count;
      if (Math.abs(centerY - avgCenterY) <= Math.max(rect.height, avgHeight) * 0.65) {
        current.minX = Math.min(current.minX, rect.x);
        current.maxX = Math.max(current.maxX, rect.x + rect.width);
        current.sumCenterY += centerY;
        current.maxBottom = Math.max(current.maxBottom, bottom);
        current.sumHeight += rect.height;
        current.count += 1;
        continue;
      }
    }
    lines.push({
      minX: rect.x,
      maxX: rect.x + rect.width,
      sumCenterY: centerY,
      maxBottom: bottom,
      sumHeight: rect.height,
      count: 1,
    });
  }

  const padX = mode === 'highlight' ? 2 : 0;
  return lines.map((line) => {
    const x0 = Math.max(0, line.minX - padX);
    const x1 = Math.max(x0 + 2, line.maxX + padX);
    const y =
      mode === 'highlight'
        ? line.sumCenterY / line.count
        : line.maxBottom - 1;
    const midX = (x0 + x1) / 2;
    return [
      [x0, y, 0.5],
      [midX, y, 0.5],
      [x1, y, 0.5],
    ];
  });
}

/**
 * Strictly classifies whether a freehand trajectory in page CSS coordinates is a
 * single-line, monotonic horizontal phrase mark (highlight or underline) rather than
 * a circle, diagonal sweep, zig-zag, or cross-paragraph scribble.
 */
export function resolveHorizontalWordRange(
  pointsCss: readonly [number, number][],
  wordRects: readonly PaperInkRect[],
  blockRect: PaperInkRect | null,
  tool: 'pen' | 'highlighter',
): { startWordIndex: number; endWordIndex: number } | null {
  if (pointsCss.length < 2 || wordRects.length < 2) return null;

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const ys: number[] = [];

  for (const [px, py] of pointsCss) {
    if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
    if (blockRect) {
      if (py < blockRect.y - 8 || py > blockRect.y + blockRect.height + 8) {
        return null;
      }
    }
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
    ys.push(py);
  }

  const first = pointsCss[0];
  const last = pointsCss[pointsCss.length - 1];
  const netDx = last[0] - first[0];
  const absNetDx = Math.abs(netDx);
  const absNetDy = Math.abs(last[1] - first[1]);
  const spanX = maxX - minX;
  const spanY = maxY - minY;

  if (absNetDx < 28) return null;
  if (spanX > absNetDx * 1.15) return null;

  const dirX = netDx >= 0 ? 1 : -1;
  let pathLen = 0;
  let backtrackX = 0;
  for (let i = 1; i < pointsCss.length; i += 1) {
    const dx = pointsCss[i][0] - pointsCss[i - 1][0];
    const dy = pointsCss[i][1] - pointsCss[i - 1][1];
    pathLen += Math.hypot(dx, dy);
    if (dx * dirX < 0) backtrackX += Math.abs(dx);
  }
  if (pathLen > absNetDx * 1.25) return null;
  if (backtrackX > absNetDx * 0.12) return null;

  const validHeights = wordRects.filter((r) => r.height > 0).map((r) => r.height);
  const avgHeight =
    validHeights.length > 0
      ? validHeights.reduce((sum, h) => sum + h, 0) / validHeights.length
      : 18;
  const maxSpanY = Math.max(18, avgHeight * 0.95);
  const maxNetDy = Math.max(14, avgHeight * 0.7);
  if (spanY > maxSpanY || absNetDy > maxNetDy || absNetDx < spanY * 2.2) return null;

  ys.sort((a, b) => a - b);
  const medianY = ys[Math.floor(ys.length / 2)];
  const padY = tool === 'highlighter' ? 2 : 5;

  // Match words along the trajectory's single visual line only (prevents spillover to line 2).
  interface CandidateHit {
    index: number;
    rect: PaperInkRect;
    centerY: number;
    distY: number;
  }
  const hits: CandidateHit[] = [];
  for (let i = 0; i < wordRects.length; i += 1) {
    const rect = wordRects[i];
    if (!(rect.width > 0) || !(rect.height > 0)) continue;
    const overlapsX = rect.x + rect.width >= minX - 1 && rect.x <= maxX + 1;
    const overlapsY = medianY >= rect.y - padY && medianY <= rect.y + rect.height + padY;
    if (!overlapsX || !overlapsY) continue;
    const centerY = rect.y + rect.height / 2;
    hits.push({ index: i, rect, centerY, distY: Math.abs(centerY - medianY) });
  }
  if (hits.length < 2) return null;

  // Anchor to the visual line closest to medianY.
  let bestHit = hits[0];
  for (const hit of hits) {
    if (hit.distY < bestHit.distY) bestHit = hit;
  }
  const lineHits = hits.filter(
    (hit) => Math.abs(hit.centerY - bestHit.centerY) <= Math.max(hit.rect.height, bestHit.rect.height) * 0.55,
  );
  if (lineHits.length < 2) return null;

  const startWordIndex = lineHits[0].index;
  const endWordIndex = lineHits[lineHits.length - 1].index;
  if (endWordIndex <= startWordIndex) return null;

  const matchedMinX = Math.min(...lineHits.map((h) => h.rect.x));
  const matchedMaxX = Math.max(...lineHits.map((h) => h.rect.x + h.rect.width));
  if (matchedMaxX - matchedMinX < absNetDx * 0.45) return null;

  return { startWordIndex, endWordIndex };
}

/**
 * Computes a deterministic horizontal fit scale (<= 1) for `line_100` writing sheets
 * based solely on viewport width vs canonical tablet sheet width (770px), so narrow
 * phone screens view and edit wide-tablet handwriting without clipping or post-erase jump.
 */
export const PAPER_LINE_CANONICAL_WIDTH = 770;

export function computeLineInkFitScale(
  _strokes: readonly PaperStroke[],
  geometry: Pick<PaperInkGeometry, 'width' | 'lineSpacing' | 'padLeft'>,
): number {
  const spacing = geometry.lineSpacing;
  if (!(typeof spacing === 'number' && Number.isFinite(spacing) && spacing > 0)) return 1;
  const padLeft = geometry.padLeft ?? PAPER_LINE_PAD_LEFT;
  const available = geometry.width - padLeft - 10;
  const canonicalExtent = PAPER_LINE_CANONICAL_WIDTH - padLeft - 10;
  if (!(available > 24) || available >= canonicalExtent) return 1;
  return Math.max(0.35, available / canonicalExtent);
}

export function paperAnchorBaseBlockId(anchorId: string): string {
  return parseWordAnchorBlockId(anchorId)?.blockId ?? anchorId;
}

/** DOM client coordinates -> word-anchored base CSS pixel offsets; zoom cancels via zoom factor. */
export function clientPointToWordAnchorUnit(
  clientX: number,
  clientY: number,
  wordRect: { left: number; top: number },
  zoom: number,
): [number, number] {
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return [(clientX - wordRect.left) / z, (clientY - wordRect.top) / z];
}

export function syntheticWordAnchorRect(rect: PaperInkRect): PaperInkRect {
  return { x: rect.x, y: rect.y, width: PAPER_WORD_ANCHOR_UNIT, height: PAPER_WORD_ANCHOR_UNIT };
}

export function wordAnchorPointsInRange(points: PaperStroke['points']): boolean {
  return points.every(
    ([x, y]) =>
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      x >= PAPER_BLOCK_MIN_COORDINATE &&
      x <= PAPER_BLOCK_MAX_COORDINATE &&
      y >= PAPER_BLOCK_MIN_COORDINATE &&
      y <= PAPER_BLOCK_MAX_COORDINATE,
  );
}

export function clampPaperBlockPoints(points: PaperStroke['points']): PaperStroke['points'] {
  return points.map(([x, y, pressure]) => [
    roundPaperCoordinate(clampPaperNumber(x, PAPER_BLOCK_MIN_COORDINATE, PAPER_BLOCK_MAX_COORDINATE)),
    roundPaperCoordinate(clampPaperNumber(y, PAPER_BLOCK_MIN_COORDINATE, PAPER_BLOCK_MAX_COORDINATE)),
    clampPaperNumber(pressure, 0, 1),
  ]);
}

/** Converts word-relative CSS pixel offsets back into paragraph block_1000 coordinates. */
export function convertWordAnchorPointsToBlock(
  points: PaperStroke['points'],
  wordRect: PaperInkRect,
  blockRect: PaperInkRect,
): PaperStroke['points'] | null {
  if (!(wordRect.width > 0) || !(wordRect.height > 0)) return null;
  if (!(blockRect.width > 0) || !(blockRect.height > 0)) return null;
  return clampPaperBlockPoints(
    points.map(([offsetX, offsetY, pressure]) => [
      ((wordRect.x + offsetX - blockRect.x) / blockRect.width) * PAPER_BLOCK_UNIT,
      ((wordRect.y + offsetY - blockRect.y) / blockRect.height) * PAPER_BLOCK_UNIT,
      pressure,
    ]),
  );
}

export function strokeInkSpace(
  stroke: Pick<PaperStroke, 'unit' | 'anchorBlockId'>,
): PaperInkSpace {
  if (stroke.unit === 'block_1000' && stroke.anchorBlockId) return 'block_1000';
  if (stroke.unit === 'line_100') return 'line_100';
  return 'page';
}

/** Computes how many fixed-spacing lines fit in the available paper height (min 14, max height 2400px). */
export function computeWritingLines(availHeight: number, lineSpacing: number): number {
  const spacing =
    Number.isFinite(lineSpacing) && lineSpacing > 0 ? lineSpacing : PAPER_LINE_PAD_TOP + PAPER_LINE_PAD_BOTTOM;
  const usable = Number.isFinite(availHeight) ? Math.max(0, availHeight) : 0;
  const padding = PAPER_LINE_PAD_TOP + PAPER_LINE_PAD_BOTTOM;
  const maxLines = Math.max(
    PAPER_LINE_MIN_LINES,
    Math.floor((PAPER_LINE_MAX_HEIGHT - padding) / spacing),
  );
  const fitted = Math.floor((usable - padding) / spacing);
  return Math.min(maxLines, Math.max(PAPER_LINE_MIN_LINES, fitted));
}

export function writingPageHeight(lines: number, lineSpacing: number): number {
  const safeLines = Number.isFinite(lines)
    ? Math.max(PAPER_LINE_MIN_LINES, Math.floor(lines))
    : PAPER_LINE_MIN_LINES;
  const spacing = Number.isFinite(lineSpacing) && lineSpacing > 0 ? lineSpacing : 36;
  return safeLines * spacing + PAPER_LINE_PAD_TOP + PAPER_LINE_PAD_BOTTOM;
}

/** DOM client coordinates -> line_unit_v2 logical coordinates (document zoom & fitScaleX cancel). */
export function clientPointToLineUnit(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number },
  zoom: number,
  lineSpacing: number,
  fitScaleX = 1,
): [number, number] {
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const spacing = Number.isFinite(lineSpacing) && lineSpacing > 0 ? lineSpacing : 36;
  const safeFitX = Number.isFinite(fitScaleX) && fitScaleX > 0 ? fitScaleX : 1;
  const x =
    ((clientX - rect.left - PAPER_LINE_PAD_LEFT * z) / (spacing * z * safeFitX)) * PAPER_LINE_UNIT;
  const y =
    ((clientY - rect.top - PAPER_LINE_PAD_TOP * z) / (spacing * z)) * PAPER_LINE_UNIT;
  return [
    clampPaperNumber(x, 0, PAPER_LINE_MAX_COORDINATE),
    clampPaperNumber(y, 0, PAPER_LINE_MAX_COORDINATE),
  ];
}

/** DOM client coordinates -> block_1000 local coordinates relative to a semantic block rect. */
export function clientPointToBlockUnit(
  clientX: number,
  clientY: number,
  blockRect: { left: number; top: number; width: number; height: number },
): [number, number] {
  const width = Math.max(1, blockRect.width);
  const height = Math.max(1, blockRect.height);
  const x = ((clientX - blockRect.left) / width) * PAPER_BLOCK_UNIT;
  const y = ((clientY - blockRect.top) / height) * PAPER_BLOCK_UNIT;
  return [
    clampPaperNumber(x, PAPER_BLOCK_MIN_COORDINATE, PAPER_BLOCK_MAX_COORDINATE),
    clampPaperNumber(y, PAPER_BLOCK_MIN_COORDINATE, PAPER_BLOCK_MAX_COORDINATE),
  ];
}

/** Chooses the tightest containing semantic block, else the nearest adjacent block rect. */
export function pickInkBlockAt<T extends PaperInkBlockCandidate>(
  blocks: readonly T[],
  x: number,
  y: number,
): T | null {
  if (blocks.length === 0) return null;
  let containing: T | null = null;
  let containingArea = Number.POSITIVE_INFINITY;
  let nearest: T | null = null;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const block of blocks) {
    if (!(block.width > 0) || !(block.height > 0)) continue;
    const dx =
      x < block.x ? block.x - x : x > block.x + block.width ? x - (block.x + block.width) : 0;
    const dy =
      y < block.y ? block.y - y : y > block.y + block.height ? y - (block.y + block.height) : 0;
    const distance = dx * dx + dy * dy;
    if (distance === 0) {
      const area = block.width * block.height;
      if (area < containingArea) {
        containing = block;
        containingArea = area;
      }
    }
    if (distance < nearestDistance) {
      nearest = block;
      nearestDistance = distance;
    }
  }
  return containing ?? nearest;
}

/** Maps a stored ink point in any space to CSS pixel coordinates relative to the page/canvas. */
export function paperPointToPageCss(
  space: PaperInkSpace,
  point: [number, number, number],
  geometry: PaperInkGeometry,
  anchorBlockId?: string,
): [number, number, number] | null {
  const pressure = Number.isFinite(point[2]) ? clampPaperNumber(point[2], 0, 1) : 0.5;
  if (space === 'line_100') {
    const spacing = geometry.lineSpacing;
    if (!(typeof spacing === 'number' && Number.isFinite(spacing) && spacing > 0)) return null;
    const padLeft = geometry.padLeft ?? PAPER_LINE_PAD_LEFT;
    const padTop = geometry.padTop ?? PAPER_LINE_PAD_TOP;
    const fitX =
      typeof geometry.lineFitScaleX === 'number' &&
      Number.isFinite(geometry.lineFitScaleX) &&
      geometry.lineFitScaleX > 0
        ? geometry.lineFitScaleX
        : 1;
    return [
      padLeft + (point[0] / PAPER_LINE_UNIT) * spacing * fitX,
      padTop + (point[1] / PAPER_LINE_UNIT) * spacing,
      pressure,
    ];
  }
  if (space === 'block_1000') {
    const rect = anchorBlockId ? geometry.blocks?.[anchorBlockId] : undefined;
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
    return [
      rect.x + (point[0] / PAPER_BLOCK_UNIT) * rect.width,
      rect.y + (point[1] / PAPER_BLOCK_UNIT) * rect.height,
      pressure,
    ];
  }
  const width = geometry.width > 0 ? geometry.width : 1;
  const height = geometry.height > 0 ? geometry.height : 1;
  return [
    (point[0] / PAPER_LOGICAL_WIDTH) * width,
    (point[1] / PAPER_LOGICAL_HEIGHT) * height,
    pressure,
  ];
}

/** Base stroke width in CSS pixels for the active coordinate space (renderer scales by DPR). */
export function paperStrokeWidthCss(
  tool: PaperStrokeTool,
  width: number | undefined,
  space: PaperInkSpace,
  geometry: PaperInkGeometry,
  anchorBlockId?: string,
): number {
  const fallback = tool === 'highlighter' ? PAPER_HIGHLIGHTER_BASE_SIZE : PAPER_PEN_BASE_SIZE;
  const base =
    typeof width === 'number' && Number.isFinite(width)
      ? clampPaperNumber(width, PAPER_STROKE_WIDTH_MIN, PAPER_STROKE_WIDTH_MAX)
      : fallback;
  if (space === 'line_100') {
    const spacing =
      typeof geometry.lineSpacing === 'number' && geometry.lineSpacing > 0
        ? geometry.lineSpacing
        : 36;
    return base * (spacing / PAPER_LINE_UNIT);
  }
  if (space === 'block_1000') {
    if (anchorBlockId && parseWordAnchorBlockId(anchorBlockId)) {
      return base * ((geometry.width || 1) / PAPER_LOGICAL_WIDTH);
    }
    const rect = anchorBlockId ? geometry.blocks?.[anchorBlockId] : undefined;
    const widthRef = rect && rect.width > 0 ? rect.width : (geometry.width || 1) * 0.4;
    return base * (widthRef / PAPER_BLOCK_UNIT);
  }
  return base * ((geometry.width || 1) / PAPER_LOGICAL_WIDTH);
}
