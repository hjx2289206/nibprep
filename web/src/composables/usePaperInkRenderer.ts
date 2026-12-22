import { getStroke } from 'perfect-freehand';
import type { Ref } from 'vue';
import {
  PAPER_LINE_PAD_BOTTOM,
  PAPER_LINE_PAD_LEFT,
  PAPER_LINE_PAD_TOP,
  computeLineInkFitScale,
  paperPointToPageCss,
  paperStrokeWidthCss,
  parseWordRangeAnchorBlockId,
  projectWordRangeRuns,
  strokeInkSpace,
  type PaperInkGeometry,
  type PaperInkRect,
  type PaperInkSpace,
  type PaperInkUnit,
  type PaperStroke,
} from '@shared/paperInk';
import { clampPressure } from './usePaperInkStore';

const MAX_CANVAS_DIMENSION = 4096;

function getSvgPathFromStroke(stroke: number[][]): string {
  if (!stroke.length) return '';
  const d = stroke.reduce<Array<string | number>>(
    (acc, [x0, y0], i, arr) => {
      const [x1, y1] = arr[(i + 1) % arr.length];
      acc.push(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
      return acc;
    },
    ['M', ...stroke[0], 'Q'],
  );
  d.push('Z');
  return d.join(' ');
}

export interface PaperInkLineGeometry {
  lineSpacing: number;
  padTop?: number;
  padLeft?: number;
  padBottom?: number;
}

export interface PaperInkRenderOptions {
  getLineGeometry?: () => PaperInkLineGeometry | null;
  getAnchorRect?: (anchorBlockId: string) => PaperInkRect | null;
  getWordRangeRects?: (anchorBlockId: string) => PaperInkRect[] | null;
  /** Resolve the paint color only; stored stroke colors remain untouched. */
  resolveColor?: (color: string) => string;
}

interface RenderFrame {
  canvasWidth: number;
  canvasHeight: number;
  cssWidth: number;
  cssHeight: number;
  geometry: PaperInkGeometry;
}

interface StrokePlacementMeta {
  unit?: PaperInkUnit;
  anchorBlockId?: string;
}

function spaceForMeta(meta: StrokePlacementMeta): PaperInkSpace {
  if (meta.unit === 'block_1000' && meta.anchorBlockId) return 'block_1000';
  if (meta.unit === 'line_100') return 'line_100';
  return 'page';
}

export interface PaperInkRenderer {
  start: () => void;
  dispose: () => void;
  resize: () => void;
  invalidate: () => void;
  setZoom: (zoom: number, immediate?: boolean) => void;
  setLineFitScaleOverride: (scale: number | null) => void;
  setCommitted: (strokes: PaperStroke[]) => void;
  setPending: (
    points: PaperStroke['points'],
    tool: 'pen' | 'highlighter',
    color: string,
    width?: number,
    meta?: StrokePlacementMeta,
  ) => void;
  clearPending: () => void;
  renderNow: () => void;
}

export function usePaperInkRenderer(
  canvasRef: Ref<HTMLCanvasElement | null>,
  surfaceRef: Ref<HTMLElement | null>,
  options: PaperInkRenderOptions = {},
): PaperInkRenderer {
  let baseCanvas: HTMLCanvasElement | null = null;
  let committed: PaperStroke[] = [];
  let pendingPoints: PaperStroke['points'] = [];
  let pendingTool: 'pen' | 'highlighter' = 'pen';
  let pendingColor = '#1f2937';
  let pendingWidth: number | undefined;
  let pendingMeta: StrokePlacementMeta = {};
  let hasPending = false;
  let baseDirty = true;
  let rafId = 0;
  let resizeObserver: ResizeObserver | null = null;
  let started = false;
  let renderZoom = 1;
  let lineFitScaleOverride: number | null = null;
  let zoomSettleTimer = 0;
  let lastFrame: RenderFrame | null = null;
  let lastFrameKey = '';

  function getCanvasScale(cssWidth: number, cssHeight: number): number {
    const maxDimension = Math.max(cssWidth, cssHeight);
    if (maxDimension < 1) return 1;
    const scaleLimit = MAX_CANVAS_DIMENSION / maxDimension;
    const deviceRatio =
      typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    return Math.max(0.05, Math.min(deviceRatio * renderZoom, scaleLimit));
  }

  function scheduleRender(): void {
    if (rafId) return;
    if (typeof requestAnimationFrame !== 'function') {
      renderNow();
      return;
    }
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      renderNow();
    });
  }

  function ensureCanvasSize(): RenderFrame | null {
    const canvas = canvasRef.value;
    if (!canvas) return null;
    // Layout size ignores the CSS zoom transform, so pinch frames stay on a
    // stable backing store until the settled zoom is committed.
    const cssWidth = canvas.offsetWidth;
    const cssHeight = canvas.offsetHeight;
    if (cssWidth < 1 || cssHeight < 1) return null;
    const scale = getCanvasScale(cssWidth, cssHeight);
    const width = Math.max(1, Math.round(cssWidth * scale));
    const height = Math.max(1, Math.round(cssHeight * scale));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    if (!baseCanvas) baseCanvas = document.createElement('canvas');
    if (baseCanvas.width !== width) baseCanvas.width = width;
    if (baseCanvas.height !== height) baseCanvas.height = height;
    const lineGeometry = options.getLineGeometry?.() ?? null;
    const baseGeometry: PaperInkGeometry = {
      width: cssWidth,
      height: cssHeight,
      lineSpacing: lineGeometry?.lineSpacing,
      padTop: lineGeometry?.padTop ?? PAPER_LINE_PAD_TOP,
      padLeft: lineGeometry?.padLeft ?? PAPER_LINE_PAD_LEFT,
      padBottom: lineGeometry?.padBottom ?? PAPER_LINE_PAD_BOTTOM,
    };
    const lineFitScaleX =
      lineFitScaleOverride !== null && Number.isFinite(lineFitScaleOverride) && lineFitScaleOverride > 0
        ? lineFitScaleOverride
        : computeLineInkFitScale(committed, baseGeometry);
    const geometry: PaperInkGeometry = {
      ...baseGeometry,
      lineFitScaleX,
    };
    const frameKey = `${width}x${height}|${cssWidth}x${cssHeight}|${geometry.lineSpacing ?? ''}|${lineFitScaleX.toFixed(3)}|${geometry.padTop}|${geometry.padLeft}`;
    if (!lastFrame || frameKey !== lastFrameKey) {
      lastFrameKey = frameKey;
      baseDirty = true;
    }
    lastFrame = {
      canvasWidth: width,
      canvasHeight: height,
      cssWidth,
      cssHeight,
      geometry,
    };
    return lastFrame;
  }

  function mapPointsToPixels(
    points: PaperStroke['points'],
    space: PaperInkSpace,
    frame: RenderFrame,
    anchorBlockId?: string,
  ): Array<[number, number, number]> {
    let geometry = frame.geometry;
    if (space === 'block_1000') {
      const rect = anchorBlockId ? options.getAnchorRect?.(anchorBlockId) ?? null : null;
      if (!rect) return [];
      geometry = { ...geometry, blocks: { [anchorBlockId as string]: rect } };
    }
    const scaleX = frame.canvasWidth / Math.max(1, frame.cssWidth);
    const scaleY = frame.canvasHeight / Math.max(1, frame.cssHeight);
    const out: Array<[number, number, number]> = [];
    for (const point of points) {
      const mapped = paperPointToPageCss(space, point, geometry, anchorBlockId);
      if (!mapped) continue;
      out.push([
        mapped[0] * scaleX,
        mapped[1] * scaleY,
        clampPressure(mapped[2]),
      ]);
    }
    return out;
  }

  function unitScaleCss(
    space: PaperInkSpace,
    tool: 'pen' | 'highlighter',
    width: number | undefined,
    frame: RenderFrame,
    anchorBlockId?: string,
  ): number {
    let geometry = frame.geometry;
    if (space === 'block_1000') {
      const rect = anchorBlockId ? options.getAnchorRect?.(anchorBlockId) ?? null : null;
      if (!rect) return 0;
      geometry = { ...geometry, blocks: { [anchorBlockId as string]: rect } };
    }
    return paperStrokeWidthCss(tool, width, space, geometry, anchorBlockId);
  }

  /** Perfect-freehand is computed in pixel space so pen width stays isotropic on long pages. */
  function paintStroke(
    ctx: CanvasRenderingContext2D,
    points: PaperStroke['points'],
    tool: 'pen' | 'highlighter',
    color: string,
    width: number | undefined,
    frame: RenderFrame,
    space: PaperInkSpace,
    anchorBlockId?: string,
  ): void {
    if (points.length === 0) return;
    const fallbackColor = color || '#1f2937';
    const paintColor = options.resolveColor ? options.resolveColor(fallbackColor) : fallbackColor;
    const scaleX = frame.canvasWidth / Math.max(1, frame.cssWidth);
    const scaleY = frame.canvasHeight / Math.max(1, frame.cssHeight);

    // Multi-word anchored marks re-project directly onto wrapped word bounding rects so
    // highlights & underlines never drift or overflow across portrait widths.
    const wordRange =
      space === 'block_1000' && anchorBlockId ? parseWordRangeAnchorBlockId(anchorBlockId) : null;
    if (wordRange && wordRange.endWordIndex > wordRange.startWordIndex && options.getWordRangeRects) {
      const rects = options.getWordRangeRects(anchorBlockId!);
      if (rects && rects.length > 0) {
        const runs = projectWordRangeRuns(rects, tool === 'highlighter' ? 'highlight' : 'underline');
        const avgHeight =
          rects.reduce((sum, rect) => sum + rect.height, 0) / Math.max(1, rects.length);
        const widthCss =
          tool === 'highlighter'
            ? Math.max(12, avgHeight * 0.85)
            : Math.max(2, unitScaleCss(space, tool, width, frame, anchorBlockId));
        const size = Math.max(0.8, widthCss * scaleX);
        ctx.save();
        if (tool === 'highlighter') ctx.globalAlpha = 0.32;
        ctx.fillStyle = paintColor;
        for (const run of runs) {
          const pixelRun = run.map<[number, number, number]>(([x, y, p]) => [
            x * scaleX,
            y * scaleY,
            clampPressure(p),
          ]);
          const outline = getStroke(pixelRun, {
            last: true,
            size,
            thinning: 0,
            smoothing: 0.3,
            streamline: 0.3,
            simulatePressure: false,
          });
          if (outline.length) {
            ctx.fill(new Path2D(getSvgPathFromStroke(outline)));
          }
        }
        ctx.restore();
        return;
      }
    }

    const pixelPoints = mapPointsToPixels(points, space, frame, anchorBlockId);
    if (!pixelPoints.length) return;
    const widthCss = unitScaleCss(space, tool, width, frame, anchorBlockId);
    if (!(widthCss > 0)) return;
    const size = Math.max(0.6, widthCss * scaleX);
    const outline = getStroke(pixelPoints, {
      // Use the actual pen tip rather than extrapolating a smoothed endpoint.
      last: true,
      size,
      thinning: tool === 'highlighter' ? 0 : 0.5,
      smoothing: 0.5,
      streamline: tool === 'highlighter' ? 0.6 : 0.5,
      simulatePressure: false,
    });
    if (!outline.length) return;
    const path = new Path2D(getSvgPathFromStroke(outline));
    ctx.save();
    if (tool === 'highlighter') ctx.globalAlpha = 0.32;
    ctx.fillStyle = paintColor;
    ctx.fill(path);
    ctx.restore();
  }

  function buildBase(frame: RenderFrame): void {
    if (!baseCanvas) return;
    const baseCtx = baseCanvas.getContext('2d', { desynchronized: true });
    if (!baseCtx) return;
    baseCtx.setTransform(1, 0, 0, 1, 0, 0);
    baseCtx.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
    for (const stroke of committed) {
      paintStroke(
        baseCtx,
        stroke.points,
        stroke.tool,
        stroke.color,
        stroke.width,
        frame,
        strokeInkSpace(stroke),
        stroke.anchorBlockId,
      );
    }
    baseDirty = false;
  }

  function renderNow(): void {
    const canvas = canvasRef.value;
    if (!canvas) return;
    const frame = ensureCanvasSize();
    if (!frame) return;
    if (baseDirty) buildBase(frame);
    const ctx = canvas.getContext('2d', { desynchronized: true });
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (baseCanvas) ctx.drawImage(baseCanvas, 0, 0);
    if (hasPending && pendingPoints.length > 0) {
      paintStroke(
        ctx,
        pendingPoints,
        pendingTool,
        pendingColor,
        pendingWidth,
        frame,
        spaceForMeta(pendingMeta),
        pendingMeta.anchorBlockId,
      );
    }
  }

  function resize(): void {
    if (!canvasRef.value) return;
    if (ensureCanvasSize()) scheduleRender();
  }

  function invalidate(): void {
    baseDirty = true;
    scheduleRender();
  }

  function setZoom(zoom: number, immediate = false): void {
    const next = Number.isFinite(zoom) ? Math.min(2.5, Math.max(1, zoom)) : 1;
    renderZoom = next;
    if (zoomSettleTimer) {
      window.clearTimeout(zoomSettleTimer);
      zoomSettleTimer = 0;
    }
    if (immediate) {
      resize();
      return;
    }
    zoomSettleTimer = window.setTimeout(() => {
      zoomSettleTimer = 0;
      resize();
    }, 120);
  }

  function setCommitted(strokes: PaperStroke[]): void {
    if (strokes === committed) return;
    // Strokes are immutable. Appending should not retrace an entire handwritten essay.
    if (!baseDirty && baseCanvas && lastFrame && strokes.length >= committed.length &&
        committed.every((stroke, i) => stroke === strokes[i])) {
      if (strokes.length === committed.length) return;
      const ctx = baseCanvas.getContext('2d', { desynchronized: true });
      if (ctx) {
        for (let i = committed.length; i < strokes.length; i++) {
          const stroke = strokes[i];
          paintStroke(
            ctx,
            stroke.points,
            stroke.tool,
            stroke.color,
            stroke.width,
            lastFrame,
            strokeInkSpace(stroke),
            stroke.anchorBlockId,
          );
        }
      } else {
        baseDirty = true;
      }
    } else {
      baseDirty = true;
    }
    committed = strokes;
    scheduleRender();
  }

  function setPending(
    points: PaperStroke['points'],
    tool: 'pen' | 'highlighter',
    color: string,
    width?: number,
    meta?: StrokePlacementMeta,
  ): void {
    pendingPoints = points;
    pendingTool = tool;
    pendingColor = color;
    pendingWidth = width;
    pendingMeta = meta ?? {};
    hasPending = points.length > 0;
    scheduleRender();
  }

  function clearPending(): void {
    pendingPoints = [];
    pendingWidth = undefined;
    pendingMeta = {};
    hasPending = false;
    scheduleRender();
  }

  function handleWindowResize(): void {
    resize();
  }

  function start(): void {
    if (started) return;
    started = true;
    const surface = surfaceRef.value;
    if (surface && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => resize());
      resizeObserver.observe(surface);
    }
    window.addEventListener('resize', handleWindowResize);
    window.addEventListener('orientationchange', handleWindowResize);
    resize();
    renderNow();
  }

  function dispose(): void {
    started = false;
    if (rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = 0;
    if (zoomSettleTimer) window.clearTimeout(zoomSettleTimer);
    zoomSettleTimer = 0;
    renderZoom = 1;
    resizeObserver?.disconnect();
    resizeObserver = null;
    window.removeEventListener('resize', handleWindowResize);
    window.removeEventListener('orientationchange', handleWindowResize);
    committed = [];
    pendingPoints = [];
    pendingWidth = undefined;
    pendingMeta = {};
    hasPending = false;
    baseCanvas = null;
    lastFrame = null;
    lastFrameKey = '';
  }

  function setLineFitScaleOverride(scale: number | null): void {
    const next = scale !== null && Number.isFinite(scale) && scale > 0 ? scale : null;
    if (lineFitScaleOverride === next) return;
    lineFitScaleOverride = next;
    baseDirty = true;
    scheduleRender();
  }

  return {
    start,
    dispose,
    resize,
    invalidate,
    setZoom,
    setLineFitScaleOverride,
    setCommitted,
    setPending,
    clearPending,
    renderNow,
  };
}
