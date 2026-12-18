/**
 * Pure local geometry layout for AI scene annotations.
 * Everything runs in the browser on DOM rects + sampled ink occlusion boxes;
 * no screenshot, stroke points or private content ever leaves the device.
 */

export interface LayoutRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type OverlayLayoutKind =
  | 'highlight'
  | 'underline'
  | 'circle'
  | 'cue'
  | 'arrow';

export interface OverlayLayoutInput {
  key: string;
  kind: OverlayLayoutKind;
  /** One or more per-line rects (text spans split per client rect line). */
  rects: LayoutRect[];
  from?: LayoutRect;
  to?: LayoutRect;
  label?: string;
  tag?: string;
  quote?: string;
  dashed?: boolean;
}

export interface PlacedLabel {
  key: string;
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  placement: 'right' | 'left' | 'top' | 'bottom';
}

export interface AnnotationLayoutResult {
  overlays: OverlayLayoutInput[];
  labels: PlacedLabel[];
  /** Labels that could not be placed without covering ink or text -> bottom Dock. */
  docked: string[];
}

export interface AnnotationLayoutInput {
  width: number;
  height: number;
  overlays: OverlayLayoutInput[];
  inkBoxes: LayoutRect[];
  /** Minimum free channel width in px for a side-margin label. */
  minMarginPx?: number;
  /** Estimated glyph width for Chinese/English labels. */
  charWidthPx?: number;
}

export function rectsOverlap(a: LayoutRect, b: LayoutRect, padding = 0): boolean {
  return (
    a.x < b.x + b.w + padding &&
    a.x + a.w + padding > b.x &&
    a.y < b.y + b.h + padding &&
    a.y + a.h + padding > b.y
  );
}

export function unionRects(rects: LayoutRect[]): LayoutRect | null {
  if (rects.length === 0) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const rect of rects) {
    if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y)) continue;
    left = Math.min(left, rect.x);
    top = Math.min(top, rect.y);
    right = Math.max(right, rect.x + rect.w);
    bottom = Math.max(bottom, rect.y + rect.h);
  }
  if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
  return { x: left, y: top, w: Math.max(1, right - left), h: Math.max(1, bottom - top) };
}

export function inkDensityFromBoxes(boxes: LayoutRect[]): 'none' | 'light' | 'heavy' {
  if (boxes.length === 0) return 'none';
  const area = boxes.reduce((sum, box) => sum + Math.max(0, box.w) * Math.max(0, box.h), 0);
  return area >= 24000 ? 'heavy' : 'light';
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Places short annotation labels in free margin channels while avoiding local ink
 * boxes and previously placed labels. When no safe slot exists the label is
 * downgraded to the bottom Dock instead of covering handwriting or text.
 */
export function computeAnnotationLayout(input: AnnotationLayoutInput): AnnotationLayoutResult {
  const width = Math.max(1, input.width);
  const height = Math.max(1, input.height);
  const minMargin = input.minMarginPx ?? 48;
  const charWidth = input.charWidthPx ?? 10;
  const inkBoxes = input.inkBoxes.filter(
    (box) => box.w > 0 && box.h > 0 && Number.isFinite(box.x) && Number.isFinite(box.y),
  );
  const labels: PlacedLabel[] = [];
  const docked: string[] = [];
  const labelHeight = 18;

  for (const overlay of input.overlays) {
    const text = (overlay.label || overlay.quote || '').trim();
    if (!text) continue;
    if (overlay.kind === 'highlight' && !overlay.label) continue;
    const anchor = overlay.kind === 'arrow'
      ? unionRects([overlay.from, overlay.to].filter((rect): rect is LayoutRect => Boolean(rect)))
      : unionRects(overlay.rects);
    if (!anchor) {
      docked.push(text);
      continue;
    }
    // Merge adjacent line rects so a multi-line highlight gets one anchor box for label search.
    const labelWidth = Math.min(220, Math.max(36, Math.ceil(text.length * charWidth) + 14));
    const rightSpace = width - (anchor.x + anchor.w);
    const leftSpace = anchor.x;

    const candidates: Array<{ placement: PlacedLabel['placement']; x: number; y: number }> = [];
    // 1) Right margin channel
    if (rightSpace >= Math.max(minMargin, labelWidth + 8)) {
      candidates.push({
        placement: 'right',
        x: anchor.x + anchor.w + 6,
        y: anchor.y + anchor.h / 2 - labelHeight / 2,
      });
    }
    // 2) Left margin channel
    if (leftSpace >= Math.max(minMargin, labelWidth + 8)) {
      candidates.push({
        placement: 'left',
        x: anchor.x - labelWidth - 6,
        y: anchor.y + anchor.h / 2 - labelHeight / 2,
      });
    }
    // 3) Inter-line top gap (just above the anchor)
    if (anchor.y - labelHeight - 4 >= 0) {
      candidates.push({
        placement: 'top',
        x: clamp(anchor.x + 2, 2, Math.max(2, width - labelWidth - 2)),
        y: anchor.y - labelHeight - 4,
      });
    }
    // 4) Bottom gap below the anchor
    if (anchor.y + anchor.h + labelHeight + 4 <= height) {
      candidates.push({
        placement: 'bottom',
        x: clamp(anchor.x + 2, 2, Math.max(2, width - labelWidth - 2)),
        y: anchor.y + anchor.h + 4,
      });
    }

    let placed: PlacedLabel | null = null;
    for (const candidate of candidates) {
      const x = clamp(candidate.x, 2, Math.max(2, width - labelWidth - 2));
      const rect: LayoutRect = { x, y: Math.max(2, candidate.y), w: labelWidth, h: labelHeight };
      // Clamp vertically / horizontally; reject if clamping pushed it off page.
      if (rect.y + rect.h > height - 1 || rect.x + rect.w > width - 1) continue;
      if (input.overlays.some(other => other.rects?.some(box => rectsOverlap(rect, box, 1)))) continue;
      const hitsInk = inkBoxes.some((box) => rectsOverlap(rect, box, 2));
      if (hitsInk) continue;
      const hitsLabel = labels.some((label) =>
        rectsOverlap(rect, { x: label.x, y: label.y, w: label.w, h: label.h }, 4),
      );
      if (hitsLabel) continue;
      placed = { key: overlay.key, text, ...rect, placement: candidate.placement };
      break;
    }

    if (placed) labels.push(placed);
    else docked.push(text);
  }

  return { overlays: input.overlays, labels, docked };
}

/**
 * Local ink occupancy sampling: downsample the ink canvas into a small grid and
 * return merged cell runs as AABB boxes in CSS-pixel page coordinates.
 */
export function sampleInkOccupancyFromCanvas(
  canvas: HTMLCanvasElement,
  cellPx = 32,
): LayoutRect[] {
  try {
    const width = canvas.offsetWidth || 0;
    const height = canvas.offsetHeight || 0;
    if (width <= 0 || height <= 0 || canvas.width <= 0 || canvas.height <= 0) return [];
    const gridW = Math.max(1, Math.min(160, Math.ceil(width / cellPx)));
    const gridH = Math.max(1, Math.min(240, Math.ceil(height / cellPx)));
    const probe = document.createElement('canvas');
    probe.width = gridW;
    probe.height = gridH;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    if (!ctx) return [];
    ctx.drawImage(canvas, 0, 0, gridW, gridH);
    const data = ctx.getImageData(0, 0, gridW, gridH).data;
    const boxes: LayoutRect[] = [];
    const cellW = width / gridW;
    const cellH = height / gridH;
    for (let row = 0; row < gridH; row++) {
      let runStart = -1;
      for (let col = 0; col <= gridW; col++) {
        const occupied =
          col < gridW && data[(row * gridW + col) * 4 + 3] > 8;
        if (occupied && runStart < 0) runStart = col;
        if (!occupied && runStart >= 0) {
          boxes.push({
            x: runStart * cellW,
            y: row * cellH,
            w: (col - runStart) * cellW,
            h: cellH,
          });
          runStart = -1;
          if (boxes.length >= 120) return boxes;
        }
      }
    }
    return boxes;
  } catch {
    return [];
  }
}
