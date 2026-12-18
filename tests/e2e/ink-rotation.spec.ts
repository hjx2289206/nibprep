import { expect, test, type Locator, type Page } from '@playwright/test';
import { PAPER, penStroke, startInMemoryBackend } from './helpers.js';

const ITEM_ESSAY = `${PAPER}-0W`;
const ITEM_TRANSLATION = `${PAPER}-0T`;
const MATCH_MATERIAL = `${PAPER}-B`;
const LINE_PAD_TOP = 24;
const LINE_PAD_LEFT = 28;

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

interface CssInkBounds {
  x: number;
  y: number;
  width: number;
  height: number;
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

async function inkBoundsInCssPixels(canvas: Locator): Promise<CssInkBounds> {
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


async function canvasAlphaAtClientPoint(
  canvas: Locator,
  clientX: number,
  clientY: number,
  radiusCss = 12,
): Promise<number> {
  return canvas.evaluate(
    (el: HTMLCanvasElement, point) => {
      const ctx = el.getContext('2d');
      if (!ctx) throw new Error('canvas context missing');
      const rect = el.getBoundingClientRect();
      const sx = el.width / Math.max(1, rect.width);
      const sy = el.height / Math.max(1, rect.height);
      const cx = Math.round((point.clientX - rect.left) * sx);
      const cy = Math.round((point.clientY - rect.top) * sy);
      const rx = Math.max(1, Math.round(point.radiusCss * sx));
      const ry = Math.max(1, Math.round(point.radiusCss * sy));
      const x0 = Math.max(0, cx - rx);
      const y0 = Math.max(0, cy - ry);
      const x1 = Math.min(el.width, cx + rx + 1);
      const y1 = Math.min(el.height, cy + ry + 1);
      if (x1 <= x0 || y1 <= y0) return 0;
      const data = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
      let sum = 0;
      for (let i = 3; i < data.length; i += 4) sum += data[i];
      return sum;
    },
    { clientX, clientY, radiusCss },
  );
}

async function canvasAlphaAtBlockCoordinates(
  page: Page,
  anchorSelector: string,
  blockX: number,
  blockY: number,
  radiusCss = 14,
): Promise<number> {
  return page.evaluate(
    ({ selector, x, y, radius }) => {
      const canvas = document.querySelector('[data-paper-canvas]') as HTMLCanvasElement | null;
      const anchor = document.querySelector(selector) as HTMLElement | null;
      if (!canvas || !anchor) return 0;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas context missing');
      const blockRect = anchor.getBoundingClientRect();
      const canvasRect = canvas.getBoundingClientRect();
      const clientX = blockRect.left + (x / 1000) * blockRect.width;
      const clientY = blockRect.top + (y / 1000) * blockRect.height;
      const sx = canvas.width / Math.max(1, canvasRect.width);
      const sy = canvas.height / Math.max(1, canvasRect.height);
      const cx = Math.round((clientX - canvasRect.left) * sx);
      const cy = Math.round((clientY - canvasRect.top) * sy);
      const rx = Math.max(1, Math.round(radius * sx));
      const ry = Math.max(1, Math.round(radius * sy));
      const x0 = Math.max(0, cx - rx);
      const y0 = Math.max(0, cy - ry);
      const x1 = Math.min(canvas.width, cx + rx + 1);
      const y1 = Math.min(canvas.height, cy + ry + 1);
      if (x1 <= x0 || y1 <= y0) return 0;
      const data = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
      let sum = 0;
      for (let i = 3; i < data.length; i += 4) sum += data[i];
      return sum;
    },
    { selector: anchorSelector, x: blockX, y: blockY, radius: radiusCss },
  );
}

async function canvasAlphaAtWordAnchor(
  page: Page,
  paragraphId: string,
  wordIndex: number,
  offsetX: number,
  offsetY: number,
  radiusCss = 12,
): Promise<number> {
  return page.evaluate(
    ({ paragraphId: id, wordIndex: index, offsetX: x, offsetY: y, radius }) => {
      const canvas = document.querySelector('[data-paper-canvas]') as HTMLCanvasElement | null;
      const paragraph = document.querySelector(
        `.match-paper [data-paragraph-id="${id}"]`,
      ) as HTMLElement | null;
      if (!canvas || !paragraph) return 0;
      const word = paragraph.querySelectorAll<HTMLElement>('[data-word]')[index];
      if (!word) return 0;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas context missing');
      const wordRect = word.getBoundingClientRect();
      const canvasRect = canvas.getBoundingClientRect();
      const clientX = wordRect.left + x;
      const clientY = wordRect.top + y;
      const sx = canvas.width / Math.max(1, canvasRect.width);
      const sy = canvas.height / Math.max(1, canvasRect.height);
      const cx = Math.round((clientX - canvasRect.left) * sx);
      const cy = Math.round((clientY - canvasRect.top) * sy);
      const rx = Math.max(1, Math.round(radius * sx));
      const ry = Math.max(1, Math.round(radius * sy));
      const x0 = Math.max(0, cx - rx);
      const y0 = Math.max(0, cy - ry);
      const x1 = Math.min(canvas.width, cx + rx + 1);
      const y1 = Math.min(canvas.height, cy + ry + 1);
      if (x1 <= x0 || y1 <= y0) return 0;
      const data = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
      let sum = 0;
      for (let i = 3; i < data.length; i += 4) sum += data[i];
      return sum;
    },
    {
      paragraphId,
      wordIndex,
      offsetX,
      offsetY,
      radius: radiusCss,
    },
  );
}

async function writingLineLayout(page: Page) {
  return page.evaluate(() => {
    const sheet = document.querySelector('[data-paper-surface]') as HTMLElement | null;
    const root = sheet?.closest('.paper-page') as HTMLElement | null;
    const lines = sheet?.querySelector('[data-paper-lines]') as HTMLElement | null;
    if (!sheet || !root || !lines) throw new Error('writing line layout missing');
    const rootStyle = getComputedStyle(root);
    const lineStyle = getComputedStyle(lines);
    const sheetBox = sheet.getBoundingClientRect();
    const lineBox = lines.getBoundingClientRect();
    return {
      spacing: rootStyle.getPropertyValue('--paper-line-spacing').trim(),
      lines: Number(rootStyle.getPropertyValue('--paper-lines')),
      height: Number(rootStyle.getPropertyValue('--paper-writing-height').replace('px', '')),
      linesBackground: lineStyle.backgroundImage,
      sheetHeight: sheetBox.height,
      linesHeight: lineBox.height,
      aspectRatio: getComputedStyle(sheet).aspectRatio,
    };
  });
}

async function waitWritingItem(page: Page, itemId: string): Promise<void> {
  const select = page.getByLabel('选择题型');
  await expect(select.locator(`option[value="${itemId}"]`)).toHaveCount(1, { timeout: 8000 });
  if ((await select.inputValue()) !== itemId) {
    await select.selectOption(itemId);
    await expect(select).toHaveValue(itemId);
    await expect
      .poll(() =>
        page.evaluate(
          (item) =>
            Object.keys(localStorage).some(
              (key) => key.startsWith('inkprep_write_') && key.endsWith(`_${item}`),
            ),
          itemId,
        ),
      )
      .toBe(true);
  }
  await expect(page.locator('[data-paper-canvas]').first()).toBeVisible({ timeout: 8000 });
  await expect(page.locator('.paper-page--writing').first()).toHaveAttribute(
    'data-paper-line-spacing',
    itemId === ITEM_TRANSLATION ? '38' : '36',
  );
  await expect(page.getByText(/已存 0 笔（已保存到本机）/)).toBeVisible();
}

async function matchPageCount(page: Page): Promise<number> {
  return Number(
    await page.locator('.match-shell[data-reading-mode="matching"]').getAttribute('data-match-page-count'),
  );
}

async function gotoMatchPage(page: Page, target: number): Promise<void> {
  const shell = page.locator('.match-shell[data-reading-mode="matching"]');
  const buttonId = target > Number(await shell.getAttribute('data-match-page-index'))
    ? 'match-next-page'
    : 'match-prev-page';
  const button = page.getByTestId(buttonId);
  for (let guard = 0; guard < 40; guard += 1) {
    const current = Number(await shell.getAttribute('data-match-page-index'));
    if (current === target) break;
    const before = await shell.getAttribute('data-match-page-index');
    await button.click();
    await expect(shell).not.toHaveAttribute('data-match-page-index', before ?? '0');
  }
  await expect(shell).toHaveAttribute('data-match-page-index', String(target));
  await expect(page.locator(`.match-paper[data-match-page-index="${target}"]`)).toBeVisible();
}

async function findMatchPage(
  page: Page,
  attribute: 'data-paragraph-id' | 'data-question-id',
  id: string,
): Promise<number> {
  const count = await matchPageCount(page);
  for (let index = 0; index < count; index += 1) {
    await gotoMatchPage(page, index);
    if ((await page.locator(`.match-paper [${attribute}="${id}"]`).count()) > 0) return index;
  }
  return -1;
}


test('essay fixed 36px ruled paper keeps line_100 strokes on their rule and keeps glyph shape through rotation and reload', async ({
  page,
  context,
}) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(8000);
  await page.setViewportSize({ width: 800, height: 1280 });
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/writing');
    await waitWritingItem(page, ITEM_ESSAY);
    const root = page.locator('.paper-page--writing').first();
    const sheet = page.locator('[data-paper-surface]').first();
    const canvas = page.locator('[data-paper-canvas]').first();
    await expect(root).toHaveAttribute('data-paper-line-spacing', '36');
    await expect(sheet).toHaveAttribute('data-paper-ink-space', 'line_100');
    await expect(sheet.locator('[data-paper-lines]')).toBeAttached();
    await expect(page.getByText(/已存 0 笔（已保存到本机）/)).toBeVisible();

    const layout = await writingLineLayout(page);
    expect(layout.spacing).toBe('36px');
    expect(layout.aspectRatio).not.toBe('12 / 17');
    expect(layout.lines).toBeGreaterThanOrEqual(14);
    expect(layout.height).toBeCloseTo(layout.lines * 36 + 52, 1);
    expect(layout.sheetHeight).toBeGreaterThanOrEqual(layout.lines * 36);
    expect(Math.abs(layout.linesHeight - layout.sheetHeight)).toBeLessThan(8);
    expect(layout.linesBackground).toContain('repeating-linear-gradient');
    expect(layout.linesBackground).toContain('36px');

    await canvas.scrollIntoViewIfNeeded();
    await expect
      .poll(async () => Number(await sheet.getAttribute('data-paper-zoom')))
      .toBeCloseTo(1, 2);
    const rect = await canvas.evaluate((el: HTMLCanvasElement) => {
      const box = el.getBoundingClientRect();
      return { left: box.left, top: box.top };
    });
    // L-shaped glyph on rule 3: 72px horizontal + 24px vertical (3:1 aspect).
    const start: [number, number] = [rect.left + LINE_PAD_LEFT + 36 * 2, rect.top + LINE_PAD_TOP + 36 * 3];
    const down: [number, number] = [start[0], start[1] + 24];
    const end: [number, number] = [start[0] + 72, start[1] + 24];
    await penStroke(page, context, [start, down, end], 0.6);
    await expect(page.getByText(/第 1\/1 页 · 已存 1 笔（已保存到本机）/)).toBeVisible();
    await expect.poll(async () => (await readLocalInkStrokes(page)).length).toBe(1);
    const row = (await readLocalInkStrokes(page))[0];
    expect(row.anchorType).toBe('writing_page');
    expect(row.anchorId).toBe(`${ITEM_ESSAY}:page-1`);
    expect(row.unit).toBe('line_100');
    expect(row.points.length).toBeGreaterThanOrEqual(2);
    expect(Math.abs(row.points[0][0] - 200)).toBeLessThan(5);
    expect(Math.abs(row.points[0][1] - 300)).toBeLessThan(5);
    expect(Math.abs(row.points[row.points.length - 1][0] - 400)).toBeLessThan(6);
    expect(Math.abs(row.points[row.points.length - 1][1] - (300 + (24 / 36) * 100))).toBeLessThan(6);

    await expect.poll(async () => (await inkBoundsInCssPixels(canvas)).width).toBeGreaterThan(0);
    const portrait = await inkBoundsInCssPixels(canvas);
    expect(portrait.x).toBeGreaterThan(90);
    expect(portrait.x).toBeLessThan(108);
    expect(portrait.y).toBeGreaterThan(120);
    expect(portrait.y).toBeLessThan(138);
    expect(portrait.width).toBeGreaterThan(66);
    expect(portrait.height).toBeGreaterThan(18);
    expect(portrait.width / portrait.height).toBeGreaterThan(2.1);

    const stableBounds = async (expected: CssInkBounds) =>
      expect
        .poll(async () => {
          try {
            const bounds = await inkBoundsInCssPixels(canvas);
            return (
              bounds.width > 0 &&
              Math.abs(bounds.x - expected.x) < 4 &&
              Math.abs(bounds.y - expected.y) < 4 &&
              Math.abs(bounds.width - expected.width) < 4 &&
              Math.abs(bounds.height - expected.height) < 4
            );
          } catch {
            return false;
          }
        })
        .toBe(true);

    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(canvas).toBeVisible();
    await expect(sheet).toHaveAttribute('data-paper-line-spacing', '36');
    await expect(sheet).toHaveAttribute('data-paper-ink-space', 'line_100');
    await stableBounds(portrait);

    await page.reload();
    await expect(page.getByLabel('选择题型')).toHaveValue(ITEM_ESSAY, { timeout: 8000 });
    await expect(canvas).toBeVisible();
    await expect(sheet).toHaveAttribute('data-paper-line-spacing', '36');
    await expect(sheet).toHaveAttribute('data-paper-ink-space', 'line_100');
    await expect.poll(async () => (await readLocalInkStrokes(page)).filter((r) => r.unit === 'line_100').length).toBe(1);
    const restored = await readLocalInkStrokes(page);
    expect(restored[0].points[0][0]).toBeCloseTo(200, 0);
    expect(restored[0].points[0][1]).toBeCloseTo(300, 0);
    await stableBounds(portrait);

    await page.setViewportSize({ width: 800, height: 1280 });
    await expect(canvas).toBeVisible();
    await stableBounds(portrait);
  } finally {
    await backend.close();
  }
});

test('translation ruled paper uses fixed 38px line spacing and line_100 scaling', async ({ page, context }) => {
  test.setTimeout(45000);
  page.setDefaultTimeout(8000);
  await page.setViewportSize({ width: 800, height: 1280 });
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/writing');
    await waitWritingItem(page, ITEM_TRANSLATION);
    const root = page.locator('.paper-page--writing').first();
    const sheet = page.locator('[data-paper-surface]').first();
    const canvas = page.locator('[data-paper-canvas]').first();
    await expect(root).toHaveAttribute('data-paper-line-spacing', '38');
    await expect(sheet).toHaveAttribute('data-paper-ink-space', 'line_100');
    await expect(sheet.locator('[data-paper-lines]')).toBeAttached();
    await expect(page.getByText(/已存 0 笔（已保存到本机）/)).toBeVisible();

    const layout = await writingLineLayout(page);
    expect(layout.spacing).toBe('38px');
    expect(layout.lines).toBeGreaterThanOrEqual(14);
    expect(layout.height).toBeCloseTo(layout.lines * 38 + 52, 1);
    expect(layout.sheetHeight).toBeGreaterThanOrEqual(layout.lines * 38);
    expect(layout.linesBackground).toContain('38px');

    await canvas.scrollIntoViewIfNeeded();
    const rect = await canvas.evaluate((el: HTMLCanvasElement) => {
      const box = el.getBoundingClientRect();
      return { left: box.left, top: box.top };
    });
    const start: [number, number] = [rect.left + LINE_PAD_LEFT + 38, rect.top + LINE_PAD_TOP + 38 * 2];
    await penStroke(
      page,
      context,
      [start, [start[0] + 60, start[1] + 4]],
      0.6,
    );
    await expect(page.getByText(/第 1\/1 页 · 已存 1 笔（已保存到本机）/)).toBeVisible();
    await expect.poll(async () => (await readLocalInkStrokes(page)).length).toBe(1);
    const row = (await readLocalInkStrokes(page))[0];
    expect(row.anchorId).toBe(`${ITEM_TRANSLATION}:page-1`);
    expect(row.unit).toBe('line_100');
    expect(Math.abs(row.points[0][0] - 100)).toBeLessThan(5);
    expect(Math.abs(row.points[0][1] - 200)).toBeLessThan(5);
    const bounds = await inkBoundsInCssPixels(canvas);
    expect(bounds.width).toBeGreaterThan(50);
    expect(bounds.y).toBeGreaterThan(85);
    expect(bounds.y).toBeLessThan(115);
  } finally {
    await backend.close();
  }
});

test('reading paragraph and question annotations stay block-anchored across dynamic page reflow and rotation', async ({
  page,
  context,
}) => {
  test.setTimeout(70000);
  page.setDefaultTimeout(8000);
  await page.setViewportSize({ width: 800, height: 1280 });
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/matching');
    const select = page.locator('select[aria-label="选择阅读材料"]');
    await expect(select.locator(`option[value="${PAPER}|${MATCH_MATERIAL}"]`)).toHaveCount(1, {
      timeout: 8000,
    });
    await select.selectOption(`${PAPER}|${MATCH_MATERIAL}`);
    const shell = page.locator('.match-shell[data-reading-mode="matching"]');
    await expect(shell).toBeVisible({ timeout: 10000 });
    await expect
      .poll(async () => Number(await shell.getAttribute('data-match-page-count')))
      .toBeGreaterThan(1);
    const sheet = page.locator('[data-paper-surface]').first();
    const canvas = page.locator('[data-paper-canvas]').first();
    await expect(canvas).toBeVisible();
    await expect(sheet).toHaveAttribute('data-paper-ink-space', 'block_1000');

    // Place the annotation on the last paragraph of the first page: shrinking the
    // viewport must push this exact paragraph onto a later page.
    const paragraph = page.locator('.match-paper [data-paragraph-id]').last();
    await expect(paragraph).toBeVisible();
    await paragraph.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const paragraphId = (await paragraph.getAttribute('data-paragraph-id'))!;
    const paragraphPageBefore = Number(await shell.getAttribute('data-match-page-index'));
    const pagesBefore = Number(await shell.getAttribute('data-match-page-count'));
    const passageBox = (await paragraph.locator('.passage-text').boundingBox())!;
    const paraStart: [number, number] = [
      passageBox.x + Math.min(30, passageBox.width * 0.12),
      passageBox.y + Math.min(14, passageBox.height * 0.35),
    ];
    const paraEnd: [number, number] = [
      paraStart[0] + Math.min(80, passageBox.width * 0.3),
      paraStart[1] + 4,
    ];
    await penStroke(
      page,
      context,
      [paraStart, [(paraStart[0] + paraEnd[0]) / 2, paraStart[1] + 2], paraEnd],
      0.6,
    );
    await expect.poll(async () => (await readLocalInkStrokes(page)).filter((r) => r.unit === 'block_1000').length).toBe(1);
    const paragraphRow = (await readLocalInkStrokes(page)).find((r) => r.unit === 'block_1000')!;
    expect(paragraphRow.anchorType).toBe('reading_range');
    expect(paragraphRow.anchorId).toBe(`paper-ink-block:${MATCH_MATERIAL}`);
    // Paragraphs with [data-word] anchor strokes to a stable word order and store
    // translation-invariant CSS-pixel offsets relative to that word.
    expect(paragraphRow.anchorBlockId).toMatch(new RegExp(`^${paragraphId}#w\\d+$`));
    const wordIndex = Number(paragraphRow.anchorBlockId!.split('#w').pop());
    const wordBox = await paragraph.evaluate((el, index) => {
      const word = el.querySelectorAll<HTMLElement>('[data-word]')[index];
      if (!word) throw new Error('anchor word missing');
      const rect = word.getBoundingClientRect();
      return { left: rect.left, top: rect.top };
    }, wordIndex);
    const paraExpectedX = paraStart[0] - wordBox.left;
    const paraExpectedY = paraStart[1] - wordBox.top;
    expect(Math.abs(paragraphRow.points[0][0] - paraExpectedX)).toBeLessThan(8);
    expect(Math.abs(paragraphRow.points[0][1] - paraExpectedY)).toBeLessThan(8);
    expect(paragraphRow.points[0][0]).toBeGreaterThan(-1000);
    expect(paragraphRow.points[0][0]).toBeLessThan(2000);
    await expect
      .poll(() => canvasAlphaAtClientPoint(canvas, paraStart[0], paraStart[1], 12))
      .toBeGreaterThan(0);

    await page.setViewportSize({ width: 800, height: 600 });
    await expect
      .poll(async () => Number(await shell.getAttribute('data-match-page-count')))
      .toBeGreaterThan(pagesBefore);
    const paragraphPageAfter = await findMatchPage(page, 'data-paragraph-id', paragraphId);
    expect(paragraphPageAfter).toBeGreaterThan(paragraphPageBefore);
    const paragraphSelector = `.match-paper [data-paragraph-id="${paragraphId}"]`;
    const movedParagraph = page.locator(paragraphSelector);
    await expect(movedParagraph).toBeVisible();
    const paragraphAnchorX = paragraphRow.points[0][0];
    const paragraphAnchorY = paragraphRow.points[0][1];
    const paragraphLast = paragraphRow.points[paragraphRow.points.length - 1];
    await expect
      .poll(() =>
        canvasAlphaAtWordAnchor(page, paragraphId, wordIndex, paragraphAnchorX, paragraphAnchorY),
      )
      .toBeGreaterThan(0);
    await expect
      .poll(() =>
        canvasAlphaAtWordAnchor(page, paragraphId, wordIndex, paragraphLast[0], paragraphLast[1]),
      )
      .toBeGreaterThan(0);

    // A page without the anchored paragraph must not show its ink at the old page location.
    await gotoMatchPage(page, paragraphPageBefore);
    await expect
      .poll(() =>
        canvas.evaluate((el: HTMLCanvasElement) => {
          const ctx = el.getContext('2d');
          if (!ctx) throw new Error('canvas context missing');
          const data = ctx.getImageData(0, 0, el.width, el.height).data;
          let sum = 0;
          for (let i = 3; i < data.length; i += 4) sum += data[i];
          return sum;
        }),
      )
      .toBe(0);
    await gotoMatchPage(page, paragraphPageAfter);
    await expect
      .poll(() =>
        canvasAlphaAtWordAnchor(page, paragraphId, wordIndex, paragraphAnchorX, paragraphAnchorY),
      )
      .toBeGreaterThan(0);

    // Rotate to landscape: the paragraph keeps its annotation mapped to the same block coordinates.
    const pagesNarrow = await matchPageCount(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect
      .poll(
        async () =>
          Number(await shell.getAttribute('data-match-page-count')) !== pagesNarrow,
      )
      .toBe(true);
    const rotatedParaPage = await findMatchPage(page, 'data-paragraph-id', paragraphId);
    expect(rotatedParaPage).toBeGreaterThanOrEqual(0);
    await expect(movedParagraph).toBeVisible();
    await expect
      .poll(() =>
        canvasAlphaAtWordAnchor(page, paragraphId, wordIndex, paragraphAnchorX, paragraphAnchorY),
      )
      .toBeGreaterThan(0);

    // Annotate a question stem on the last page, then rotate back: the question block
    // keeps its ink anchored when dynamic pagination reassigns question pages.
    const landscapePages = await matchPageCount(page);
    await gotoMatchPage(page, landscapePages - 1);
    const question = page.locator('.match-paper [data-question-id]').last();
    await expect(question).toBeVisible();
    await question.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const questionId = (await question.getAttribute('data-question-id'))!;
    const questionBox = (await question.boundingBox())!;
    const stemBox = (await question.locator('.paper-choice-stem').first().boundingBox())!;
    const stemStart: [number, number] = [
      stemBox.x + Math.min(16, stemBox.width * 0.2),
      stemBox.y + Math.min(10, stemBox.height * 0.5),
    ];
    const stemEnd: [number, number] = [
      stemStart[0] + Math.min(70, stemBox.width * 0.3),
      stemStart[1] + 3,
    ];
    await penStroke(page, context, [stemStart, stemEnd], 0.6);
    await expect.poll(async () => (await readLocalInkStrokes(page)).filter((r) => r.unit === 'block_1000').length).toBe(2);
    const questionRow = (await readLocalInkStrokes(page)).find((r) => r.anchorBlockId === questionId)!;
    expect(questionRow).toBeDefined();
    expect(questionRow.anchorId).toBe(`paper-ink-block:${MATCH_MATERIAL}`);
    expect(questionRow.anchorType).toBe('reading_range');
    const questionExpectedX = ((stemStart[0] - questionBox.x) / questionBox.width) * 1000;
    const questionExpectedY = ((stemStart[1] - questionBox.y) / questionBox.height) * 1000;
    expect(Math.abs(questionRow.points[0][0] - questionExpectedX)).toBeLessThan(8);
    expect(Math.abs(questionRow.points[0][1] - questionExpectedY)).toBeLessThan(8);
    await expect
      .poll(() => canvasAlphaAtClientPoint(canvas, stemStart[0], stemStart[1], 12))
      .toBeGreaterThan(0);

    await page.setViewportSize({ width: 800, height: 1280 });
    await page.waitForTimeout(200);
    const portraitQuestionPage = await findMatchPage(page, 'data-question-id', questionId);
    expect(portraitQuestionPage).toBeGreaterThanOrEqual(0);
    const questionSelector = `.match-paper [data-question-id="${questionId}"]`;
    const restoredQuestion = page.locator(questionSelector);
    await expect(restoredQuestion).toBeVisible();
    await expect
      .poll(() =>
        canvasAlphaAtBlockCoordinates(
          page,
          questionSelector,
          questionRow.points[0][0],
          questionRow.points[0][1],
        ),
      )
      .toBeGreaterThan(0);
  } finally {
    await backend.close();
  }
});
