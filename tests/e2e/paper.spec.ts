import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import {
  EXAM_ELAPSED,
  PAPER,
  PAPER_MARGIN_FRACTIONS,
  drawCanvasStroke,
  latestExamAttempt,
  openExamSection,
  penStroke,
  releasePaper,
  setLatestExamElapsed,
  startInMemoryBackend,
  startOfficialExam,
  type InMemoryBackend,
} from './helpers.js';

const PAPER_ID = PAPER;

interface LocalInkRow {
  strokeId: string;
  attemptId: string;
  anchorType: string;
  anchorId: string;
  tool: string;
  width?: number;
  unit?: string;
  anchorBlockId?: string;
  pageNo?: number;
  points: [number, number, number][];
  updatedAt: number;
}

interface CanvasRegion {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface PointGestureOptions {
  pointerId: number;
  pointerType: 'touch' | 'pen';
  pressure: number;
  fractions: [[number, number], [number, number]];
  stylusTouch?: boolean;
  cancelTouch?: boolean;
  interleavePen?: { pointerId: number; fractions: [[number, number], [number, number]] };
}

async function readLocalInkStrokes(page: Page): Promise<LocalInkRow[]> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('inkprep_local_v1');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const tx = db.transaction('inkStrokes', 'readonly');
      return await new Promise<LocalInkRow[]>((resolve, reject) => {
        const getAll = tx.objectStore('inkStrokes').getAll();
        getAll.onsuccess = () => resolve(getAll.result as LocalInkRow[]);
        getAll.onerror = () => reject(getAll.error);
      });
    } finally {
      await db.close();
    }
  });
}

async function addLegacyLocalStroke(
  page: Page,
  template: LocalInkRow,
  strokeId: string,
): Promise<void> {
  await page.evaluate(
    async (input) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('inkprep_local_v1');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const tx = db.transaction('inkStrokes', 'readwrite');
        tx.objectStore('inkStrokes').put({
          strokeId: input.strokeId,
          attemptId: input.attemptId,
          anchorType: 'writing_page',
          anchorId: input.anchorId,
          tool: 'pen',
          color: '#1f2937',
          points: [
            [240, 1496, 0.5],
            [420, 1530, 0.6],
          ],
          synced: false,
          updatedAt: Date.now(),
        });
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
        });
      } finally {
        await db.close();
      }
    },
    { strokeId, attemptId: template.attemptId, anchorId: template.anchorId },
  );
}

async function touchDrag(
  page: Page,
  context: BrowserContext,
  canvas: Locator,
  fractions: Array<[number, number]>,
): Promise<void> {
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  const points = fractions.map(([fx, fy]) => ({
    x: box!.x + box!.width * fx,
    y: box!.y + box!.height * fy,
  }));
  const session = await context.newCDPSession(page);
  try {
    const [first, ...rest] = points;
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: first.x, y: first.y }],
    });
    for (const point of rest) {
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: point.x, y: point.y }],
      });
    }
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await session.detach();
  }
}

async function touchSwipe(
  page: Page,
  context: BrowserContext,
  start: [number, number],
  end: [number, number],
  steps = 6,
): Promise<void> {
  const session = await context.newCDPSession(page);
  try {
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: start[0], y: start[1], id: 1 }],
    });
    for (let i = 1; i <= steps; i += 1) {
      const x = start[0] + ((end[0] - start[0]) * i) / steps;
      const y = start[1] + ((end[1] - start[1]) * i) / steps;
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x, y, id: 1 }],
      });
      await page.waitForTimeout(12);
    }
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await session.detach();
  }
}

async function touchPinch(
  page: Page,
  context: BrowserContext,
  center: [number, number],
  startHalf: number,
  endHalf: number,
  steps = 5,
): Promise<void> {
  const session = await context.newCDPSession(page);
  try {
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [
        { x: center[0] - startHalf, y: center[1], id: 11 },
        { x: center[0] + startHalf, y: center[1], id: 12 },
      ],
    });
    for (let i = 1; i <= steps; i += 1) {
      const half = startHalf + ((endHalf - startHalf) * i) / steps;
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          { x: center[0] - half, y: center[1], id: 11 },
          { x: center[0] + half, y: center[1], id: 12 },
        ],
      });
      await page.waitForTimeout(12);
    }
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await session.detach();
  }
}

/** Dispatches pointer (and optional Touch.touchType) events at exact logical fractions. */
async function pointGesture(
  canvas: Locator,
  options: PointGestureOptions,
): Promise<void> {
  await canvas.evaluate((el: HTMLCanvasElement, opts: PointGestureOptions) => {
    const surface = el.closest('[data-paper-surface]') as HTMLElement | null;
    if (!surface) throw new Error('paper surface missing');
    const rect = el.getBoundingClientRect();
    const at = ([fx, fy]: [number, number]) => ({
      x: rect.left + rect.width * fx,
      y: rect.top + rect.height * fy,
    });
    const fire = (
      target: HTMLElement,
      pointerId: number,
      pointerType: 'touch' | 'pen',
      type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
      point: { x: number; y: number },
      pressure: number,
    ) => {
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId,
          pointerType,
          isPrimary: true,
          button: 0,
          buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
          clientX: point.x,
          clientY: point.y,
          pressure,
        }),
      );
    };
    const touchEvent = (type: string, touchLike: unknown[]) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'changedTouches', { value: touchLike });
      Object.defineProperty(event, 'touches', { value: touchLike });
      return event;
    };

    const start = at(opts.fractions[0]);
    const end = at(opts.fractions[1]);
    fire(surface, opts.pointerId, opts.pointerType, 'pointerdown', start, opts.pressure);
    if (opts.stylusTouch) {
      surface.dispatchEvent(
        touchEvent('touchstart', [
          { identifier: opts.pointerId, touchType: 'stylus', clientX: start.x, clientY: start.y },
        ]),
      );
    }
    fire(surface, opts.pointerId, opts.pointerType, 'pointermove', end, opts.pressure);
    if (opts.interleavePen) {
      const penStart = at(opts.interleavePen.fractions[0]);
      const penEnd = at(opts.interleavePen.fractions[1]);
      fire(surface, opts.interleavePen.pointerId, 'pen', 'pointerdown', penStart, 0.1);
      fire(surface, opts.interleavePen.pointerId, 'pen', 'pointermove', penEnd, 0.1);
      if (opts.cancelTouch) {
        fire(surface, opts.pointerId, opts.pointerType, 'pointercancel', end, 0);
      } else {
        fire(surface, opts.pointerId, opts.pointerType, 'pointerup', end, 0);
      }
      fire(surface, opts.interleavePen.pointerId, 'pen', 'pointermove', penStart, 0.1);
      fire(surface, opts.interleavePen.pointerId, 'pen', 'pointerup', penStart, 0);
    } else {
      fire(surface, opts.pointerId, opts.pointerType, 'pointerup', end, 0);
    }
    if (opts.stylusTouch) {
      surface.dispatchEvent(
        touchEvent('touchend', [
          { identifier: opts.pointerId, touchType: 'stylus', clientX: end.x, clientY: end.y },
        ]),
      );
    }
  }, options);
}

async function canvasAlphaByRegion(
  canvas: Locator,
  regions: Record<string, CanvasRegion>,
): Promise<Record<string, number>> {
  return canvas.evaluate((el: HTMLCanvasElement, input: Record<string, CanvasRegion>) => {
    const ctx = el.getContext('2d');
    if (!ctx) throw new Error('canvas context missing');
    const result: Record<string, number> = {};
    for (const [key, region] of Object.entries(input)) {
      const x = Math.max(0, Math.floor(el.width * region.x0));
      const y = Math.max(0, Math.floor(el.height * region.y0));
      const w = Math.max(1, Math.min(el.width - x, Math.ceil(el.width * (region.x1 - region.x0))));
      const h = Math.max(1, Math.min(el.height - y, Math.ceil(el.height * (region.y1 - region.y0))));
      const data = ctx.getImageData(x, y, w, h).data;
      let sum = 0;
      for (let i = 3; i < data.length; i += 4) sum += data[i];
      result[key] = sum;
    }
    return result;
  }, regions);
}

async function inkBoundsInCssPixels(
  canvas: Locator,
): Promise<{ x: number; y: number; width: number; height: number }> {
  return canvas.evaluate((el: HTMLCanvasElement) => {
    const ctx = el.getContext('2d');
    if (!ctx) throw new Error('canvas context missing');
    const { width, height } = el;
    const data = ctx.getImageData(0, 0, width, height).data;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (data[(y * width + x) * 4 + 3] > 0) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return { x: 0, y: 0, width: 0, height: 0 };
    const rect = el.getBoundingClientRect();
    const sx = rect.width / width;
    const sy = rect.height / height;
    return {
      x: minX * sx,
      y: minY * sy,
      width: (maxX - minX + 1) * sx,
      height: (maxY - minY + 1) * sy,
    };
  });
}

async function inkCount(backend: InMemoryBackend, attemptId: string, anchorId: string): Promise<number> {
  const row = await backend.db.queryOne(`SELECT COUNT(*) AS n FROM ink_strokes WHERE attempt_id=$1 AND anchor_id=$2 AND deleted=0`, [attemptId, anchorId]) as { n: number };
  return row.n;
}

test('PaperPage practice: stylus pen events, browse/draw switching, pen-only defense, multi-page isolation, local reload restore and drawer non-blocking', async ({
  page,
  context,
}) => {
  await page.goto('/slots');
  await expect(page.getByRole('button', { name: '第 26 题', exact: true })).toBeVisible();
  // Non-writing PaperPage defaults to browse: blank selection/word bank remain clickable.
  await page.getByRole('button', { name: '第 26 题', exact: true }).click();
  await expect(page.getByRole('button', { name: '第 26 题', exact: true })).toHaveAttribute(
    'aria-current',
    'true',
  );
  await page.getByRole('button', { name: /^A\)/ }).click();
  await expect(page.getByRole('button', { name: '第 26 题', exact: true })).toContainText('A) approximately');

  // Drawer opens/closes without blocking paper interactions.
  await page.getByRole('button', { name: '第 26 题提示', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '提示与讲解' })).toBeVisible();
  await page.getByRole('dialog', { name: '提示与讲解' }).getByRole('button', { name: '关闭' }).click();
  await expect(page.getByRole('dialog', { name: '提示与讲解' })).toBeHidden();

  // Non-writing paper requires explicit 落笔, then a pen stroke persists locally.
  const slotCanvas = page.locator('[data-paper-canvas]').first();
  await expect(slotCanvas).toBeVisible();
  await page.getByRole('button', { name: '落笔', exact: true }).click();
  const slotBox = await slotCanvas.boundingBox();
  expect(slotBox).not.toBeNull();
  await penStroke(
    page,
    context,
    PAPER_MARGIN_FRACTIONS.map(([fx, fy]) => [
      slotBox!.x + slotBox!.width * fx,
      slotBox!.y + slotBox!.height * fy,
    ]),
  );
  await expect(page.getByText(/已存 1 笔（已保存到本机）/)).toBeVisible();
  // Light tap on an interactive blank still selects it and never adds ink.
  await page.getByRole('button', { name: '第 27 题', exact: true }).click();
  await expect(page.getByRole('button', { name: '第 27 题', exact: true })).toHaveAttribute(
    'aria-current',
    'true',
  );
  await expect(page.getByText(/已存 1 笔（已保存到本机）/)).toBeVisible();

  // Writing paper: multi-page isolation, browse/write mode, pen-only stylus defense.
  await page.goto('/writing');
  const canvas = page.locator('[data-paper-canvas]').first();
  await expect(canvas).toBeVisible();
  await expect(page.getByText(/已存 0 笔（已保存到本机）/)).toBeVisible();
  await page.waitForTimeout(250);

  // Writing defaults to 落笔; real pen pointer sequence creates stroke #1 on page 1.
  await drawCanvasStroke(page, context, canvas, 'pen');
  await expect(page.getByText(/第 1\/1 页 · 已存 1 笔（已保存到本机）/)).toBeVisible();

  // Fixed line-unit strokes must stay at the same physical line/offset across screen rotation
  // instead of jumping to a different row or stretching vertically.
  const size = page.viewportSize()!;
  await expect.poll(async () => (await inkBoundsInCssPixels(canvas)).width).toBeGreaterThan(0);
  const portraitInk = await inkBoundsInCssPixels(canvas);
  await page.setViewportSize({ width: size.height, height: size.width });
  await expect
    .poll(async () => {
      const bounds = await inkBoundsInCssPixels(canvas);
      return (
        bounds.width > 0 &&
        Math.abs(bounds.x - portraitInk.x) < 3 &&
        Math.abs(bounds.y - portraitInk.y) < 3 &&
        Math.abs(bounds.width - portraitInk.width) < 3 &&
        Math.abs(bounds.height - portraitInk.height) < 3
      );
    })
    .toBe(true);
  await page.setViewportSize(size);
  await expect
    .poll(async () => {
      const bounds = await inkBoundsInCssPixels(canvas);
      return (
        bounds.width > 0 &&
        Math.abs(bounds.x - portraitInk.x) < 3 &&
        Math.abs(bounds.y - portraitInk.y) < 3 &&
        Math.abs(bounds.width - portraitInk.width) < 3 &&
        Math.abs(bounds.height - portraitInk.height) < 3
      );
    })
    .toBe(true);

  // Add page 2: page isolation + new page starts empty.
  await page.getByRole('button', { name: '加页', exact: true }).click();
  await expect(page.getByText(/第 2\/2 页 · 已存 0 笔（已保存到本机）/)).toBeVisible();
  await drawCanvasStroke(page, context, canvas, 'pen');
  await expect(page.getByText(/第 2\/2 页 · 已存 1 笔（已保存到本机）/)).toBeVisible();
  await page.getByRole('button', { name: '第 1 页', exact: true }).click();
  await expect(page.getByText(/第 1\/2 页 · 已存 1 笔（已保存到本机）/)).toBeVisible();

  // Browse mode ignores pen input.
  await page.getByRole('button', { name: '浏览', exact: true }).click();
  await drawCanvasStroke(page, context, canvas, 'pen');
  await expect(page.getByText(/第 1\/2 页 · 已存 1 笔（已保存到本机）/)).toBeVisible();
  await page.getByRole('button', { name: '落笔', exact: true }).click();

  // Pen-only defense ignores mouse strokes but accepts real pen.
  await page.getByLabel('书写方式').selectOption('pen_only');
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + 80, box!.y + 100);
  await page.mouse.down();
  await page.mouse.move(box!.x + 160, box!.y + 140, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByText(/第 1\/2 页 · 已存 1 笔（已保存到本机）/)).toBeVisible();
  await drawCanvasStroke(page, context, canvas, 'pen');
  await expect(page.getByText(/第 1\/2 页 · 已存 2 笔（已保存到本机）/)).toBeVisible();

  // Touch/mouse compatibility mode accepts mouse after pen guard debounce.
  await page.getByLabel('书写方式').selectOption('touch_and_mouse');
  await page.waitForTimeout(500);
  await page.mouse.move(box!.x + 80, box!.y + 200);
  await page.mouse.down();
  await page.mouse.move(box!.x + 170, box!.y + 240, { steps: 5 });
  await page.mouse.up();
  await expect(page.getByText(/第 1\/2 页 · 已存 3 笔（已保存到本机）/)).toBeVisible();

  // Undo/redo use exact titles and preserve page-local redo behavior.
  await page.getByTitle('撤销', { exact: true }).click();
  await expect(page.getByText(/第 1\/2 页 · 已存 2 笔（已保存到本机）/)).toBeVisible();
  await page.getByTitle('重做', { exact: true }).click();
  await expect(page.getByText(/第 1\/2 页 · 已存 3 笔（已保存到本机）/)).toBeVisible();

  // Reload restores page count, page isolation and local strokes from IndexedDB.
  await page.reload();
  await expect(page.getByText(/第 1\/2 页 · 已存 3 笔（已保存到本机）/)).toBeVisible();
  await page.getByRole('button', { name: '第 2 页', exact: true }).click();
  await expect(page.getByText(/第 2\/2 页 · 已存 1 笔（已保存到本机）/)).toBeVisible();
});

test('pointer recognition boundary: auto keeps touch out of ink while pen/mouse draw, pen_only isolates stylus, status reports the real input without pressure guessing', async ({
  page,
  context,
}) => {
  test.setTimeout(45000);
  page.setDefaultTimeout(8000);
  await page.goto('/writing');
  const canvas = page.locator('[data-paper-canvas]').first();
  await expect(canvas).toBeVisible();
  await expect(page.getByText(/已存 0 笔（已保存到本机）/)).toBeVisible();
  await expect(page.getByLabel('书写方式')).toHaveValue('auto');
  const kind = page.locator('[data-paper-input-kind]');
  await canvas.scrollIntoViewIfNeeded();
  const box = (await canvas.boundingBox())!;
  const point = (fx: number, fy: number): [number, number] => [
    box.x + box.width * fx,
    box.y + box.height * fy,
  ];

  // auto: ordinary touch pans/clicks but never paints.
  await touchDrag(page, context, canvas, [
    [0.2, 0.2],
    [0.38, 0.24],
  ]);
  await expect(kind).toHaveAttribute('data-paper-input-kind', 'touch');
  await expect(kind).toHaveText('触控');
  await expect(page.getByText(/已存 0 笔（已保存到本机）/)).toBeVisible();

  // A high-pressure touch is still reported as touch and still never paints.
  await pointGesture(canvas, {
    pointerId: 91,
    pointerType: 'touch',
    pressure: 0.96,
    fractions: [
      [0.55, 0.2],
      [0.72, 0.25],
    ],
  });
  await expect(kind).toHaveAttribute('data-paper-input-kind', 'touch');
  await expect(kind).toHaveText('触控');
  await expect(page.getByText(/已存 0 笔（已保存到本机）/)).toBeVisible();

  // Mouse remains available in auto for desktop compatibility.
  await drawCanvasStroke(page, context, canvas, 'mouse', [
    [0.2, 0.35],
    [0.34, 0.38],
    [0.48, 0.42],
  ]);
  await expect(kind).toHaveAttribute('data-paper-input-kind', 'mouse');
  await expect(kind).toHaveText('鼠标');
  await expect(page.getByText(/已存 1 笔（已保存到本机）/)).toBeVisible();

  // OPPO/WebView stylus fallback: pointerType=touch + Touch.touchType=stylus is a pen.
  await pointGesture(canvas, {
    pointerId: 92,
    pointerType: 'touch',
    pressure: 0.35,
    fractions: [
      [0.6, 0.35],
      [0.75, 0.4],
    ],
    stylusTouch: true,
  });
  await expect(kind).toHaveAttribute('data-paper-input-kind', 'pen');
  await expect(kind).toHaveText('手写笔');
  await expect(page.getByText(/已存 2 笔（已保存到本机）/)).toBeVisible();

  // Low-pressure real pen is still a pen.
  await penStroke(page, context, [point(0.2, 0.55), point(0.36, 0.58), point(0.5, 0.62)], 0.04);
  await expect(kind).toHaveAttribute('data-paper-input-kind', 'pen');
  await expect(kind).toHaveText('手写笔');
  await expect(page.getByText(/已存 3 笔（已保存到本机）/)).toBeVisible();

  // pen_only: touch and mouse are rejected (status still reports them honestly), pen draws.
  await page.getByLabel('书写方式').selectOption('pen_only');
  await touchDrag(page, context, canvas, [
    [0.2, 0.72],
    [0.36, 0.76],
  ]);
  await expect(kind).toHaveAttribute('data-paper-input-kind', 'touch');
  await expect(page.getByText(/已存 3 笔（已保存到本机）/)).toBeVisible();
  await drawCanvasStroke(page, context, canvas, 'mouse', [
    [0.52, 0.72],
    [0.66, 0.76],
    [0.8, 0.8],
  ]);
  await expect(kind).toHaveAttribute('data-paper-input-kind', 'mouse');
  await expect(page.getByText(/已存 3 笔（已保存到本机）/)).toBeVisible();
  await penStroke(page, context, [point(0.2, 0.85), point(0.34, 0.87), point(0.46, 0.9)]);
  await expect(kind).toHaveAttribute('data-paper-input-kind', 'pen');
  await expect(page.getByText(/已存 4 笔（已保存到本机）/)).toBeVisible();

  // touch_and_mouse: finger touch draws again after the pen guard window.
  await page.getByLabel('书写方式').selectOption('touch_and_mouse');
  await page.waitForTimeout(550);
  await touchDrag(page, context, canvas, [
    [0.6, 0.55],
    [0.76, 0.58],
  ]);
  await expect(kind).toHaveAttribute('data-paper-input-kind', 'touch');
  await expect(page.getByText(/已存 5 笔（已保存到本机）/)).toBeVisible();

  // Palm touch is preempted by pen down; its up/cancel never aborts the active pen stroke.
  const strokeIdsBeforePalm = new Set((await readLocalInkStrokes(page)).map((row) => row.strokeId));
  await pointGesture(canvas, {
    pointerId: 93,
    pointerType: 'touch',
    pressure: 0.5,
    fractions: [
      [0.15, 0.18],
      [0.3, 0.22],
    ],
    interleavePen: {
      pointerId: 94,
      fractions: [
        [0.62, 0.62],
        [0.78, 0.68],
      ],
    },
    cancelTouch: true,
  });
  await expect(kind).toHaveAttribute('data-paper-input-kind', 'pen');
  await expect(kind).toHaveText('手写笔');
  await expect(page.getByText(/已存 6 笔（已保存到本机）/)).toBeVisible();
  await expect
    .poll(async () => (await readLocalInkStrokes(page)).length)
    .toBe(6);
  const strokesAfterPalm = await readLocalInkStrokes(page);
  const addedByPalmConflict = strokesAfterPalm.filter(
    (row) => !strokeIdsBeforePalm.has(row.strokeId),
  );
  expect(addedByPalmConflict).toHaveLength(1);
  expect(addedByPalmConflict[0].tool).toBe('pen');
  expect(addedByPalmConflict[0].width).toBe(6);
  expect(addedByPalmConflict[0].points.every(([x]) => x > 600)).toBe(true);
});

test('pen width presets: pen and highlighter remember separate widths, undo/redo keeps stroke width, mixed widths render and restore after reload', async ({
  page,
  context,
}) => {
  test.setTimeout(45000);
  page.setDefaultTimeout(8000);
  await page.goto('/writing');
  const canvas = page.locator('[data-paper-canvas]').first();
  await expect(canvas).toBeVisible();
  await expect(page.getByText(/已存 0 笔（已保存到本机）/)).toBeVisible();
  const widthSelect = page.getByLabel('笔粗');
  await expect(widthSelect).toHaveValue('medium');

  // Thin pen stroke.
  await widthSelect.selectOption('thin');
  await expect(widthSelect).toHaveValue('thin');
  await drawCanvasStroke(page, context, canvas, 'pen', [
    [0.18, 0.12],
    [0.32, 0.14],
    [0.46, 0.16],
  ]);
  await expect(page.getByText(/第 1\/1 页 · 已存 1 笔（已保存到本机）/)).toBeVisible();

  // Highlighter has its own default medium -> thick memory.
  await page.getByRole('button', { name: '荧光笔', exact: true }).click();
  await expect(widthSelect).toHaveValue('medium');
  await widthSelect.selectOption('thick');
  await drawCanvasStroke(page, context, canvas, 'pen', [
    [0.18, 0.32],
    [0.34, 0.36],
    [0.48, 0.38],
  ]);
  await expect(page.getByText(/第 1\/1 页 · 已存 2 笔（已保存到本机）/)).toBeVisible();

  // Black/red pen share their own memory; switch back to pen shows thin, then set thick.
  await page.getByRole('button', { name: '钢笔', exact: true }).click();
  await expect(widthSelect).toHaveValue('thin');
  await page.getByRole('button', { name: '红笔', exact: true }).click();
  await expect(widthSelect).toHaveValue('thin');
  await page.getByRole('button', { name: '钢笔', exact: true }).click();
  await widthSelect.selectOption('thick');
  await drawCanvasStroke(page, context, canvas, 'pen', [
    [0.18, 0.6],
    [0.34, 0.64],
    [0.5, 0.68],
  ]);
  await expect(page.getByText(/第 1\/1 页 · 已存 3 笔（已保存到本机）/)).toBeVisible();

  const penWidths = (rows: LocalInkRow[]) =>
    rows
      .filter((row) => row.tool === 'pen')
      .map((row) => row.width)
      .sort((a, b) => (a ?? 0) - (b ?? 0));
  const highlighterWidths = (rows: LocalInkRow[]) =>
    rows.filter((row) => row.tool === 'highlighter').map((row) => row.width);

  await expect.poll(async () => (await readLocalInkStrokes(page)).length).toBe(3);
  let rows = await readLocalInkStrokes(page);
  expect(penWidths(rows)).toEqual([3, 10]);
  expect(highlighterWidths(rows)).toEqual([36]);

  // Undo/redo preserve the original per-stroke width.
  await page.getByTitle('撤销', { exact: true }).click();
  await expect(page.getByText(/第 1\/1 页 · 已存 2 笔（已保存到本机）/)).toBeVisible();
  await expect.poll(async () => (await readLocalInkStrokes(page)).length).toBe(2);
  await page.getByTitle('重做', { exact: true }).click();
  await expect(page.getByText(/第 1\/1 页 · 已存 3 笔（已保存到本机）/)).toBeVisible();
  await expect.poll(async () => penWidths(await readLocalInkStrokes(page))).toEqual([3, 10]);
  rows = await readLocalInkStrokes(page);
  expect(highlighterWidths(rows)).toEqual([36]);

  const regions: Record<string, CanvasRegion> = {
    thin: { x0: 0.12, y0: 0.08, x1: 0.52, y1: 0.22 },
    thick: { x0: 0.12, y0: 0.55, x1: 0.55, y1: 0.74 },
    legacy: { x0: 0.15, y0: 0.84, x1: 0.42, y1: 0.94 },
  };
  await expect
    .poll(async () => {
      const sums = await canvasAlphaByRegion(canvas, regions);
      return sums.thin > 0 && sums.thick > sums.thin * 1.5;
    }, { timeout: 5000 })
    .toBe(true);
  const beforeReload = await canvasAlphaByRegion(canvas, regions);

  await page.reload();
  await expect(page.getByText(/第 1\/1 页 · 已存 3 笔（已保存到本机）/)).toBeVisible();
  // Saved pen and highlighter width presets persist across reload.
  await expect(page.getByLabel('笔粗')).toHaveValue('thick');
  await page.getByRole('button', { name: '荧光笔', exact: true }).click();
  await expect(page.getByLabel('笔粗')).toHaveValue('thick');
  await page.getByRole('button', { name: '钢笔', exact: true }).click();
  await expect.poll(async () => (await readLocalInkStrokes(page)).length).toBe(3);
  rows = await readLocalInkStrokes(page);
  expect(penWidths(rows)).toEqual([3, 10]);
  expect(highlighterWidths(rows)).toEqual([36]);
  await expect
    .poll(async () => {
      const sums = await canvasAlphaByRegion(canvas, regions);
      const thinStable =
        sums.thin > 0 && Math.abs(sums.thin - beforeReload.thin) <= beforeReload.thin * 0.2 + 80;
      const thickStable =
        sums.thick > 0 && Math.abs(sums.thick - beforeReload.thick) <= beforeReload.thick * 0.2 + 80;
      return thinStable && thickStable && sums.thick > sums.thin * 1.5;
    }, { timeout: 5000 })
    .toBe(true);

  // Local rows written before width existed stay width-less and still render with legacy sizing.
  const legacyStrokeId = 'stk-legacy-no-width';
  await addLegacyLocalStroke(page, rows[0], legacyStrokeId);
  await page.reload();
  await expect(page.getByText(/第 1\/1 页 · 已存 4 笔（已保存到本机）/)).toBeVisible();
  await expect.poll(async () => (await readLocalInkStrokes(page)).length).toBe(4);
  rows = await readLocalInkStrokes(page);
  const legacyRow = rows.find((row) => row.strokeId === legacyStrokeId);
  expect(legacyRow).toBeDefined();
  expect(legacyRow).not.toHaveProperty('width');
  expect(penWidths(rows.filter((row) => row.strokeId !== legacyStrokeId))).toEqual([3, 10]);
  await expect
    .poll(async () => (await canvasAlphaByRegion(canvas, { legacy: regions.legacy })).legacy > 0, {
      timeout: 5000,
    })
    .toBe(true);
});

test('touch scroll, two-finger pinch zoom keeps ink aligned with DOM, and stylus still draws', async ({
  page,
  context,
}) => {
  test.setTimeout(45000);
  page.setDefaultTimeout(8000);
  await page.setViewportSize({ width: 800, height: 820 });
  await page.goto('/writing');
  const sheet = page.locator('[data-paper-surface]').first();
  const canvas = page.locator('[data-paper-canvas]').first();
  await expect(canvas).toBeVisible();
  await expect(page.getByText(/已存 0 笔（已保存到本机）/)).toBeVisible();
  await expect(sheet).toHaveCSS('touch-action', 'pan-y');

  const toolbarBox = await page.locator('.paper-page__toolbar').first().boundingBox();
  expect(toolbarBox).not.toBeNull();
  expect(toolbarBox!.height).toBeLessThanOrEqual(50);

  const scrollOffset = () =>
    page.evaluate(() => {
      const surface = document.querySelector('[data-paper-surface]') as HTMLElement | null;
      return window.scrollY + (surface?.scrollTop ?? 0);
    });

  // auto: one finger scrolls natively (never draws).
  await page.evaluate(() => window.scrollTo(0, 0));
  let box = (await sheet.boundingBox())!;
  const vp = page.viewportSize()!;
  let cx = box.x + box.width / 2;
  let top = Math.max(box.y, 0) + 16;
  let bottom = Math.min(box.y + box.height, vp.height) - 16;
  expect(bottom - top).toBeGreaterThan(120);
  await touchSwipe(
    page,
    context,
    [cx, top + (bottom - top) * 0.75],
    [cx, top + (bottom - top) * 0.25],
  );
  await expect.poll(scrollOffset).toBeGreaterThan(20);
  await expect(page.getByText(/已存 0 笔（已保存到本机）/)).toBeVisible();

  // pen_only: one finger also scrolls natively.
  await page.getByLabel('书写方式').selectOption('pen_only');
  await expect(sheet).toHaveCSS('touch-action', 'pan-y');
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    const surface = document.querySelector('[data-paper-surface]') as HTMLElement | null;
    if (surface) surface.scrollTop = 0;
  });
  box = (await sheet.boundingBox())!;
  cx = box.x + box.width / 2;
  top = Math.max(box.y, 0) + 16;
  bottom = Math.min(box.y + box.height, vp.height) - 16;
  await touchSwipe(
    page,
    context,
    [cx, top + (bottom - top) * 0.75],
    [cx, top + (bottom - top) * 0.25],
  );
  await expect.poll(scrollOffset).toBeGreaterThan(20);

  await page.getByLabel('书写方式').selectOption('auto');
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    const surface = document.querySelector('[data-paper-surface]') as HTMLElement | null;
    if (surface) surface.scrollTop = 0;
  });
  box = (await sheet.boundingBox())!;
  cx = box.x + box.width / 2;
  top = Math.max(box.y, 0) + 16;
  bottom = Math.min(box.y + box.height, vp.height) - 16;
  const centerY = (top + bottom) / 2;
  const initialBacking = await canvas.evaluate((el: HTMLCanvasElement) => el.width);

  await touchPinch(page, context, [cx, centerY], 30, 45, 5);
  await expect(sheet).toHaveAttribute('data-paper-zoom', /1\.[3-7]/);
  const zoom = Number(await sheet.getAttribute('data-paper-zoom'));
  expect(zoom).toBeGreaterThan(1.25);
  expect(zoom).toBeLessThan(1.8);
  await expect(sheet).toHaveClass(/is-zoomed/);
  await expect(sheet).toHaveCSS('touch-action', 'pan-x pan-y');
  await expect
    .poll(async () => canvas.evaluate((el: HTMLCanvasElement) => el.width))
    .toBeGreaterThan(initialBacking * 1.2);

  const alignment = () =>
    page.evaluate(() => {
      const surface = document.querySelector('[data-paper-surface]') as HTMLElement;
      const content = surface.querySelector('.paper-page__content')!.getBoundingClientRect();
      const ink = surface.querySelector('[data-paper-canvas]')!.getBoundingClientRect();
      const surfaceRect = surface.getBoundingClientRect();
      return {
        leftDelta: Math.abs(content.left - ink.left),
        widthDelta: Math.abs(content.width - ink.width),
        topDelta: Math.abs(content.top - ink.top),
        zoomRatio: ink.width / surfaceRect.width,
      };
    });
  let aligned = await alignment();
  expect(aligned.leftDelta).toBeLessThan(1.5);
  expect(aligned.widthDelta).toBeLessThan(1.5);
  expect(aligned.topDelta).toBeLessThan(1.5);
  expect(Math.abs(aligned.zoomRatio - zoom)).toBeLessThan(0.05);

  // Single finger pans the zoomed sheet; canvas and DOM stay in lockstep.
  box = (await sheet.boundingBox())!;
  top = Math.max(box.y, 0) + 16;
  bottom = Math.min(box.y + box.height, vp.height) - 16;
  const beforeSheetScroll = await sheet.evaluate((el: HTMLElement) => el.scrollTop);
  await touchSwipe(
    page,
    context,
    [box.x + box.width / 2, top + (bottom - top) * 0.75],
    [box.x + box.width / 2, top + (bottom - top) * 0.25],
  );
  await expect
    .poll(async () => sheet.evaluate((el: HTMLElement) => el.scrollTop))
    .toBeGreaterThan(beforeSheetScroll + 10);
  aligned = await alignment();
  expect(aligned.leftDelta).toBeLessThan(1.5);
  expect(aligned.widthDelta).toBeLessThan(1.5);
  expect(Math.abs(aligned.zoomRatio - zoom)).toBeLessThan(0.05);

  await expect(page.getByText(/已存 0 笔（已保存到本机）/)).toBeVisible();
  box = (await sheet.boundingBox())!;
  const canvasRect = await canvas.evaluate((el: HTMLCanvasElement) => {
    const rect = el.getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  });
  const strokeStart: [number, number] = [box.x + box.width * 0.2, box.y + 64];
  const strokeEnd: [number, number] = [box.x + box.width * 0.4, box.y + 96];
  await penStroke(page, context, [strokeStart, strokeEnd], 0.55);
  await expect(page.getByText(/已存 1 笔（已保存到本机）/)).toBeVisible();
  const saved = await readLocalInkStrokes(page);
  expect(saved).toHaveLength(1);
  expect(saved[0].points.length).toBeGreaterThan(1);
  expect(saved[0].unit).toBe('line_100');
  const liveZoom = Number(await sheet.getAttribute('data-paper-zoom'));
  expect(liveZoom).toBeGreaterThan(1.25);
  const LINE_SPACING = 36;
  const PAD_LEFT = 28;
  const PAD_TOP = 24;
  const baseCanvasWidth = canvasRect.width / liveZoom;
  const canonicalExtent = 770 - PAD_LEFT - 10;
  const availableExtent = baseCanvasWidth - PAD_LEFT - 10;
  const fitScaleX =
    availableExtent > 24 && availableExtent < canonicalExtent
      ? Math.max(0.35, availableExtent / canonicalExtent)
      : 1;
  const expectedX =
    (((strokeStart[0] - canvasRect.left) / liveZoom - PAD_LEFT) / fitScaleX / LINE_SPACING) * 100;
  const expectedY =
    (((strokeStart[1] - canvasRect.top) / liveZoom - PAD_TOP) / LINE_SPACING) * 100;
  expect(Math.abs(saved[0].points[0][0] - expectedX)).toBeLessThan(4);
  expect(Math.abs(saved[0].points[0][1] - expectedY)).toBeLessThan(4);
});

test('pen+touch mode prioritises two-finger zoom over drawing, swallows release click, and keeps pen input', async ({
  page,
  context,
}) => {
  test.setTimeout(45000);
  page.setDefaultTimeout(8000);
  await page.setViewportSize({ width: 800, height: 820 });
  await page.goto('/writing');
  const sheet = page.locator('[data-paper-surface]').first();
  const canvas = page.locator('[data-paper-canvas]').first();
  await expect(canvas).toBeVisible();
  await page.getByLabel('书写方式').selectOption('touch_and_mouse');
  await expect(sheet).toHaveCSS('touch-action', 'none');

  const box = (await sheet.boundingBox())!;
  const vp = page.viewportSize()!;
  const cx = box.x + box.width / 2;
  const top = Math.max(box.y, 0) + 16;
  const bottom = Math.min(box.y + box.height, vp.height) - 16;
  const centerY = (top + bottom) / 2;

  await touchPinch(page, context, [cx, centerY], 30, 45, 5);
  const suppressedClick = await page.evaluate(() => {
    const surface = document.querySelector('[data-paper-surface]') as HTMLElement;
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    surface.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(suppressedClick).toBe(true);
  await expect(sheet).toHaveAttribute('data-paper-zoom', /1\.[3-7]/);
  await expect(sheet).toHaveClass(/is-zoomed/);
  await expect(page.getByText(/已存 0 笔（已保存到本机）/)).toBeVisible();

  // Pen still writes above the zoomed canvas after the pinch.
  const penPoints: Array<[number, number]> = [
    [box.x + box.width * 0.22, box.y + 60],
    [box.x + box.width * 0.42, box.y + 92],
  ];
  await penStroke(page, context, penPoints, 0.6);
  await expect(page.getByText(/已存 1 笔（已保存到本机）/)).toBeVisible();
});

test('page turns animate shortly in the travel direction and reduced motion disables the animation; reading routes split careful reading and paragraph matching with adjacent hint buttons', async ({
  page,
}) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(8000);
  await page.goto('/writing');
  const sheet = page.locator('[data-paper-surface]').first();
  await expect(page.locator('[data-paper-canvas]').first()).toBeVisible();
  await expect(sheet).toHaveAttribute('data-paper-motion', 'none');

  const transitionState = () =>
    sheet.evaluate((surface: HTMLElement) => {
      const layer = surface.querySelector('.paper-page__motion') as HTMLElement;
      return {
        motion: surface.getAttribute('data-paper-motion'),
        turning: layer.classList.contains('is-turning'),
        animationName: getComputedStyle(layer).animationName,
      };
    });

  await page.getByRole('button', { name: '加页', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-paper-motion', 'forward');
  const forward = await transitionState();
  expect(forward.turning).toBe(true);
  expect(forward.animationName).toContain('paper-page-forward');
  await page.waitForTimeout(320);

  await page.getByRole('button', { name: '第 1 页', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-paper-motion', 'backward');
  const backward = await transitionState();
  expect(backward.turning).toBe(true);
  expect(backward.animationName).toContain('paper-page-backward');
  await page.waitForTimeout(320);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: '第 2 页', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-paper-motion', 'forward');
  const reduced = await transitionState();
  expect(reduced.turning).toBe(false);
  expect(reduced.animationName).toBe('none');

  // Reading routes and per-question hint placement.
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 800, height: 1280 });
  await page.goto('/practice');
  await expect(page.locator('[data-reading-mode="careful"]')).toBeVisible({ timeout: 10000 });
  await expect(page.locator('[data-reading-mode="matching"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '提示与讲解' })).toHaveCount(0);
  await expect(page.locator('[data-testid="reading-next-page"]')).toHaveCount(0);
  const carefulHint = page.locator('.reading-hint-btn').first();
  await expect(carefulHint).toBeVisible({ timeout: 10000 });
  await expect(carefulHint).toHaveAttribute('data-hint-item', /.+/);
  await expect(carefulHint.locator('svg')).toHaveCount(1);
  await expect(carefulHint).toHaveAttribute('aria-label', /.+/);
  const carefulQuestion = page.locator('[data-question-id]').first();
  await expect(carefulQuestion.locator('.reading-hint-btn')).toBeVisible();

  // Switching careful-reading material keeps the sheet mounted and plays the article transition.
  const materialSelect = page.locator('select[aria-label="选择阅读材料"]');
  const currentMaterial = await materialSelect.inputValue();
  for (const candidate of [`${PAPER}|${PAPER}-C2`, `${PAPER}|${PAPER}-C1`]) {
    if (candidate === currentMaterial) continue;
    const option = materialSelect.locator(`option[value="${candidate}"]`);
    if ((await option.count()) === 0) continue;
    if (await option.evaluate((el) => (el as HTMLOptionElement).disabled)) continue;
    await materialSelect.selectOption(candidate);
    await expect(sheet).toHaveAttribute('data-paper-motion', 'article', { timeout: 10000 });
    break;
  }

  await page.goto('/matching');
  const matchingRoot = page.locator('.match-shell[data-reading-mode="matching"]');
  await expect(matchingRoot).toBeVisible({ timeout: 10000 });
  await expect(page.locator('[data-reading-mode="careful"]')).toHaveCount(0);
  await expect(page.locator('[data-match-dock]')).toBeVisible({ timeout: 10000 });

  // Quick-jump strip, paragraph dimming and “选为第XX题” buttons are gone; clicking a
  // paragraph label toggles a whole-material handwriting strikeout without dimming text.
  await expect(page.locator('.match-index')).toHaveCount(0);
  await expect(page.locator('.match-index-btn')).toHaveCount(0);
  await expect(page.getByText('快速跳段')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /选为第/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /淡化/ })).toHaveCount(0);
  await expect(page.locator('.para-dimmed')).toHaveCount(0);
  const labelA = page.locator('[data-paragraph-label="A"]').first();
  await expect(labelA).toBeVisible();
  await expect(labelA).toHaveAttribute('aria-pressed', 'false');
  await expect(labelA).toHaveAttribute('data-struck', 'false');
  await labelA.click();
  await expect(labelA).toHaveAttribute('aria-pressed', 'true');
  await expect(labelA).toHaveAttribute('data-struck', 'true');
  await labelA.click();
  await expect(labelA).toHaveAttribute('aria-pressed', 'false');
  await expect(labelA).toHaveAttribute('data-struck', 'false');

  // Unified SVG icon buttons keep accessible names and remain adjacent to questions.
  const dockHint = page.locator('[data-match-dock] [data-hint-item]').first();
  await expect(dockHint).toBeVisible();
  await expect(dockHint.locator('svg')).toHaveCount(1);
  await expect(dockHint).toHaveAttribute('aria-label', /.+/);

  // Dynamic single-stream pagination: no standalone question-table page; paragraphs and
  // questions flow in original order and populate the page count/index hooks.
  await expect
    .poll(async () => Number(await matchingRoot.getAttribute('data-match-page-count')))
    .toBeGreaterThan(1);
  const matchPageCount = Number(await matchingRoot.getAttribute('data-match-page-count'));
  const matchNext = page.getByTestId('match-next-page');
  const matchPrev = page.getByTestId('match-prev-page');
  await expect(page.getByRole('button', { name: '题表', exact: true })).toHaveCount(0);
  while (!(await matchPrev.isDisabled())) {
    const before = await matchingRoot.getAttribute('data-match-page-index');
    await matchPrev.click();
    await expect(matchingRoot).not.toHaveAttribute('data-match-page-index', before ?? '0');
  }
  let lastParagraphPage = -1;
  let firstQuestionPage = Number.POSITIVE_INFINITY;
  for (let pageIdx = 0; pageIdx < matchPageCount; pageIdx += 1) {
    await expect(matchingRoot).toHaveAttribute('data-match-page-index', String(pageIdx));
    const pagePaper = page.locator(`.match-paper[data-match-page-index="${pageIdx}"]`);
    await expect(pagePaper).toBeVisible();
    const paras = pagePaper.locator('[data-paragraph-id]');
    const questionsOnPage = pagePaper.locator('[data-question-id]');
    const paraCount = await paras.count();
    const questionCount = await questionsOnPage.count();
    if (paraCount > 0) lastParagraphPage = pageIdx;
    if (questionCount > 0 && firstQuestionPage === Number.POSITIVE_INFINITY) {
      firstQuestionPage = pageIdx;
    }
    if (paraCount > 0 && questionCount > 0) {
      const ordered = await pagePaper.evaluate((paper) => {
        const paragraphs = paper.querySelectorAll('[data-paragraph-id]');
        const questions = paper.querySelectorAll('[data-question-id]');
        const lastParagraph = paragraphs[paragraphs.length - 1];
        const firstQuestion = questions[0];
        if (!lastParagraph || !firstQuestion) return false;
        return Boolean(
          lastParagraph.compareDocumentPosition(firstQuestion) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        );
      });
      expect(ordered).toBe(true);
    }
    if (pageIdx < matchPageCount - 1) {
      await expect(matchNext).toBeEnabled();
      const before = await matchingRoot.getAttribute('data-match-page-index');
      await matchNext.click();
      await expect(matchingRoot).not.toHaveAttribute('data-match-page-index', before ?? '0');
    } else {
      await expect(matchNext).toBeDisabled();
    }
  }
  expect(lastParagraphPage).toBeGreaterThanOrEqual(0);
  expect(firstQuestionPage).toBeLessThanOrEqual(matchPageCount - 1);
  expect(lastParagraphPage).toBeLessThanOrEqual(firstQuestionPage);
  await expect(page.locator('.match-paper [data-question-id]').last()).toBeVisible();
  await expect(
    page.locator('.match-paper [data-question-id]').last().locator('.reading-hint-btn'),
  ).toBeVisible();
  await expect(
    page.locator('.match-paper [data-question-id]').last().locator('.reading-hint-btn svg'),
  ).toHaveCount(1);
});

test('ColorOS touch fallback cancels cleanly, paints red and highlights, then erases without selecting an answer', async ({ page, context }) => {
  await page.goto('/slots');
  // 自动模式默认拒绝普通触控落笔；ColorOS 触控回退用例需显式启用笔+手指兼容。
  await page.getByLabel('书写方式').selectOption('touch_and_mouse');
  const canvas = page.locator('[data-paper-canvas]');
  await page.getByRole('button', { name: '红笔' }).click();
  const target = page.getByRole('button', { name: '第 27 题', exact: true });
  const box = (await target.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const session = await context.newCDPSession(page);
  const touch = async (cancel: boolean) => {
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 45, y }] });
    await session.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
  };
  try {
    await touch(true);
    await expect(page.getByText(/已存 0 笔/)).toBeVisible();
    await touch(false);
    await expect(page.getByText(/已存 1 笔/)).toBeVisible();
    await expect(target).not.toHaveAttribute('aria-current', 'true');
    await expect.poll(() => canvas.evaluate((el: HTMLCanvasElement) => {
      const pixels = el.getContext('2d')!.getImageData(0, 0, el.width, el.height).data;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3] > 100 && pixels[i] > pixels[i + 1] * 2) return true;
      }
      return false;
    })).toBe(true);
    await page.getByRole('button', { name: '整笔橡皮' }).click();
    await touch(false);
    await expect(page.getByText(/已存 0 笔/)).toBeVisible();
    await page.getByRole('button', { name: '荧光笔' }).click();
    await touch(false);
    await expect(page.getByText(/已存 1 笔/)).toBeVisible();
    await page.getByRole('button', { name: '清空本页' }).click();
    await expect(page.getByText(/已存 0 笔/)).toBeVisible();
  } finally {
    await session.detach();
  }
});

test('exam controlled ink: pen writing counts as a subjective answer, objective section annotation anchors on first item without counting, readonly tabs/review restore frozen ink', async ({
  page,
  context,
}) => {
  test.setTimeout(65000);
  page.setDefaultTimeout(8000);
  const backend = await startInMemoryBackend(page);
  try {
    await releasePaper(backend.app);
    await startOfficialExam(page, PAPER_ID);

    // 考中不渲染练习辅助（提示与讲解 / 查词 / 抽屉）。
    await expect(page.getByRole('button', { name: '提示与讲解' })).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: '提示与讲解' })).toHaveCount(0);

    await setLatestExamElapsed(backend.db, EXAM_ELAPSED.writing);
    await expect(page.locator('textarea').first()).toBeEnabled();
    const attempt = await latestExamAttempt(backend.db);
    const essayAnchor = `${PAPER_ID}-0W`;
    const carefulFirstRow = await backend.db.queryOne(`SELECT item_id FROM items WHERE paper_id=$1 AND type='cet_reading' AND printed_no BETWEEN 46 AND 50 ORDER BY paper_order LIMIT 1`, [PAPER_ID]) as { item_id: string };
    const carefulAnchor = carefulFirstRow.item_id;

    // Controlled writing paper: status has no local-save suffix; thick pen width reaches the server.
    const essayCanvas = page.locator('[data-paper-canvas]').first();
    await expect(page.getByLabel('笔粗')).toBeEnabled();
    await page.getByLabel('笔粗').selectOption('thick');
    await drawCanvasStroke(page, context, essayCanvas, 'pen', PAPER_MARGIN_FRACTIONS);
    await expect(page.getByText(/第 1\/1 页 · 已存 1 笔/)).toBeVisible();
    await expect(page.getByText(/已保存到本机/)).toHaveCount(0);
    await expect
      .poll(async () => await inkCount(backend, attempt.attempt_id, `${essayAnchor}:page-1`))
      .toBe(1);

    // Second tab is strictly readonly and must not be able to draw onto frozen/controlled ink.
    const secondTab = await context.newPage();
    await secondTab.goto('/exam');
    await expect(secondTab.getByText(/当前页只读/)).toBeVisible({ timeout: 8000 });
    await expect(secondTab.getByText('只读阅卷')).toBeVisible();
    await expect(secondTab.getByRole('button', { name: '落笔', exact: true })).toBeDisabled();
    await expect(secondTab.getByLabel('笔粗')).toBeDisabled();
    await expect(secondTab.getByText(/第 1\/1 页 · 已存 1 笔/)).toBeVisible();
    const box2 = await secondTab.locator('[data-paper-canvas]').first().boundingBox();
    if (box2) {
      await secondTab.mouse.move(box2.x + 50, box2.y + 50);
      await secondTab.mouse.down();
      await secondTab.mouse.move(box2.x + 150, box2.y + 90, { steps: 4 });
      await secondTab.mouse.up();
    }
    await expect(secondTab.getByText(/第 1\/1 页 · 已存 1 笔/)).toBeVisible();
    await secondTab.close();

    // Owner reload restores interactive exam + server-controlled stroke (never local IDB override).
    await page.reload();
    await expect(page.getByText(/已恢复进行中的模考并记录刷新中断/)).toBeVisible({
      timeout: 8000,
    });
    await expect(page.locator('textarea').first()).toBeEnabled();
    await expect(page.getByText(/第 1\/1 页 · 已存 1 笔/)).toBeVisible();
    await expect(page.getByText(/已保存到本机/)).toHaveCount(0);

    // Reading phase: annotate an objective section without choosing any answer.
    await setLatestExamElapsed(backend.db, EXAM_ELAPSED.readingTranslation);
    await expect(
      page.getByRole('navigation', { name: '试卷分区' }).getByRole('button', { name: /仔细阅读 46–50/ }),
    ).toBeVisible();
    await openExamSection(page, /仔细阅读 46–50/);
    await expect(page.getByRole('button', { name: '落笔', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '落笔', exact: true }).click();
    await page.getByLabel('笔粗').selectOption('thin');
    const readingCanvas = page.locator('[data-paper-canvas]').first();
    await drawCanvasStroke(page, context, readingCanvas, 'pen', PAPER_MARGIN_FRACTIONS);
    await expect
      .poll(async () => await inkCount(backend, attempt.attempt_id, `${carefulAnchor}:page-1`))
      .toBe(1);
    await expect(page.locator('[data-exam-booklet] [data-item] [data-option][aria-pressed="true"]')).toHaveCount(0);

    await page.getByRole('button', { name: '确认交卷' }).click();
    await expect(page.locator('[data-snapshot^="snap-"]')).toBeVisible({ timeout: 12000 });
    await expect(page.getByText(/已提交 1 项/)).toBeVisible();

    interface SnapshotInk {
      answeredCount: number;
      answers: Array<{ itemId: string; answer: string | null; text: string | null }>;
      review: Array<{ no: number; correct: string; chosen: string | null }>;
      inkByItem: Record<
        string,
        Array<{ pageNo: number; tool: string; width?: number }>
      >;
    }
    const snapshot = JSON.parse(
      String(
        (
          await backend.db.queryOne(`SELECT frozen_snapshot_json FROM attempts WHERE mode='exam'`) as { frozen_snapshot_json: string }
        ).frozen_snapshot_json,
      ),
    ) as SnapshotInk;
    expect(snapshot.answeredCount).toBe(1);
    expect(snapshot.answers.map((a) => a.itemId)).toEqual([essayAnchor]);
    expect(snapshot.answers[0].text).toBeNull();
    expect(snapshot.inkByItem[essayAnchor]).toHaveLength(1);
    expect(snapshot.inkByItem[essayAnchor][0].width).toBe(10);
    expect(snapshot.inkByItem[carefulAnchor]).toHaveLength(1);
    expect(snapshot.inkByItem[carefulAnchor][0].width).toBe(3);
    expect(snapshot.review).toHaveLength(55);
    expect(snapshot.review.every((r) => r.chosen === null)).toBe(true);

    // Frozen readonly review keeps all ink and shows unanswered red-pen review lines.
    await expect(page.getByText('只读阅卷').first()).toBeVisible();
    await expect(page.getByRole('button', { name: '落笔', exact: true })).toBeDisabled();
    await expect(page.getByLabel('笔粗')).toBeDisabled();
    await expect(page.getByText(/第 1\/1 页 · 已存 1 笔/)).toBeVisible();
    await openExamSection(page, /仔细阅读 46–50/);
    await expect(page.getByText(/第 1\/1 页 · 已存 1 笔/)).toBeVisible();
    const reviewLines = page.locator('[data-exam-booklet] [data-review-item]');
    await expect(reviewLines).toHaveCount(5);
    await expect(reviewLines.first()).toContainText(/未答 · 正解/);
    await expect(reviewLines.first()).toHaveAttribute('data-chosen', '');
    await expect(page.getByRole('button', { name: '落笔', exact: true })).toBeDisabled();
  } finally {
    await backend.close();
  }
});
