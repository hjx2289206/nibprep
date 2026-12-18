import { expect, type BrowserContext, type Locator, type Page } from '@playwright/test';
import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../../server/db/database.js';
import { buildApp } from '../../server/app.js';
import { createTestDb } from '../../server/db/database.js';

export const PAPER = 'CET4-2025-12-1';
/** Safe stroke coordinates in the PaperPage sheet padding (never over interactive content). */
export const PAPER_MARGIN_FRACTIONS: Array<[number, number]> = [
  [0.012, 0.05],
  [0.015, 0.07],
  [0.018, 0.09],
];
/** Real full-track duration of the first 2025 CET4 paper (full-track.m4a). */
export const TRACK_DURATION_MS = 1_371_089;
export const LISTENING_BUFFER_MS = 20_000;
export const MINUTE = 60_000;

export interface InMemoryBackend {
  db: DbClient;
  app: FastifyInstance;
  origin: string;
  close: () => Promise<void>;
}

/**
 * Boots an isolated PostgreSQL schema (auto-imports manifest + first CET4 paper)
 * and forwards every browser /api request to it. Shared server/database are untouched.
 */
export async function startInMemoryBackend(
  page: Page,
  options?: { env?: Record<string, string | undefined> },
): Promise<InMemoryBackend> {
  const db = await createTestDb();
  const app = await buildApp({
    db,
    env: { LLM_API_KEY: '', NODE_ENV: 'test', ...(options?.env ?? {}) },
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  await page.context().route('/api/**', (route) => {
    const url = new URL(route.request().url());
    return route.continue({ url: origin + url.pathname + url.search });
  });
  return {
    db, app, origin,
    async close() {
      // Chrome can leave a paused full-track audio range request open.
      app.server.closeAllConnections();
      await app.close();
    },
  };
}

interface ReviewSegment {
  id?: string;
  segmentId?: string;
  [key: string]: unknown;
}

/** Verifies matching 2025-12-1 listening segments through the real workbench API. */
export async function verifyListeningSegments(
  app: FastifyInstance,
  match: (segment: ReviewSegment) => boolean = () => true,
  paper = PAPER,
): Promise<{ revision: number; segments: ReviewSegment[] }> {
  const url = `/api/workbench/${paper}/listening`;
  let review = (await app.inject({ url })).json<{ revision: number; segments: ReviewSegment[] }>();
  for (const segment of review.segments) {
    if (!match(segment)) continue;
    const rawId = String(segment.id ?? segment.segmentId ?? '');
    const result = await app.inject({
      url,
      method: 'PATCH',
      payload: {
        ...segment,
        revision: review.revision,
        editor: '隔离测试',
        verify: true,
        stopMs: rawId.endsWith('P3') ? 1370150 : undefined,
      },
    });
    expect(result.statusCode, result.body.slice(0, 200)).toBe(200);
    review = result.json();
  }
  return review;
}

export async function releasePaper(app: FastifyInstance, paper = PAPER): Promise<void> {
  await verifyListeningSegments(app, () => true, paper);
}

export async function setLatestExamElapsed(db: DbClient, elapsedMs: number): Promise<void> {
  const row = await db.queryOne(`SELECT attempt_id FROM attempts WHERE mode='exam' ORDER BY created_at DESC,attempt_id DESC LIMIT 1`) as { attempt_id: string } | undefined;
  if (!row) throw new Error('No exam attempt exists yet');
  await db.execute(`UPDATE attempts SET started_at_ms=$1 WHERE attempt_id=$2`, [Date.now() - elapsedMs, row.attempt_id]);
}

export async function latestExamAttempt(db: DbClient): Promise<{ attempt_id: string; tab_lease_token: string }> {
  const row = await db.queryOne(`SELECT attempt_id, tab_lease_token FROM attempts WHERE mode='exam' ORDER BY created_at DESC,attempt_id DESC LIMIT 1`) as { attempt_id: string; tab_lease_token: string } | undefined;
  if (!row) throw new Error('No exam attempt exists yet');
  return row;
}

export const EXAM_ELAPSED = {
  preCheck: 5 * MINUTE,
  writing: 20 * MINUTE,
  listening: 40 * MINUTE + MINUTE,
  /** During the 20s LISTENING_BUFFER window after the real track duration. */
  listeningBuffer: 40 * MINUTE + TRACK_DURATION_MS + 5_000,
  /** After the full track and buffer, before reading unlocks at +70min. */
  collectCard1: 65 * MINUTE,
  readingTranslation: 75 * MINUTE,
  finished: 140 * MINUTE,
} as const;

/** Starts an exam flow; demo/debug/reserved queries are opt-in, official papers stay on /exam. */
export async function startOfficialExam(
  page: Page,
  paper = PAPER,
  options?: { reserved?: boolean; demo?: boolean; debug?: boolean; timeScale?: number },
): Promise<void> {
  const entry = options?.reserved ? 'reserved' : options?.debug ? 'debug' : options?.demo ? 'demo' : '';
  await page.goto(entry ? `/exam?${entry}` : '/exam');
  const select = page.locator('select').first();
  await expect(select.locator(`option[value="${paper}"]`)).toHaveCount(1, { timeout: 7000 });
  await select.selectOption(paper);
  if (options?.timeScale !== undefined) {
    await page.locator('select').nth(1).selectOption(String(options.timeScale));
  }
  await page.getByRole('button', { name: '开始仿真' }).click();
  const created = page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/exam/attempts');
  await acceptConsentDialog(page, 'exam_ink');
  expect((await created).status()).toBe(201);
}

export async function acceptConsentDialog(
  page: Page,
  scope: string,
  timeout = 4000,
): Promise<void> {
  const dialog = page.locator(`[data-consent-dialog][data-consent-scope="${scope}"]`);
  await expect(dialog).toBeVisible({ timeout });
  const accept = dialog.locator('[data-consent-accept]');
  await expect(accept).toBeDisabled();
  await dialog.locator('[data-consent-ack]').check();
  await expect(accept).toBeEnabled();
  await accept.click();
  await expect(dialog).toBeHidden();
}

export async function declineConsentDialog(
  page: Page,
  scope: string,
  timeout = 4000,
): Promise<void> {
  const dialog = page.locator(`[data-consent-dialog][data-consent-scope="${scope}"]`);
  await expect(dialog).toBeVisible({ timeout });
  await dialog.locator('[data-consent-decline]').click();
  await expect(dialog).toBeHidden();
}

export async function acceptConsentIfPrompted(
  page: Page,
  scope: string,
  timeout = 500,
): Promise<boolean> {
  const dialog = page.locator(`[data-consent-dialog][data-consent-scope="${scope}"]`);
  if (!(await dialog.isVisible().catch(() => false))) {
    try {
      await dialog.waitFor({ state: 'visible', timeout });
    } catch {
      return false;
    }
  }
  await acceptConsentDialog(page, scope, 1000);
  return true;
}

async function practiceInkConsentState(page: Page): Promise<'granted' | 'declined' | 'undecided'> {
  return page.evaluate(() => {
    try {
      const raw = window.localStorage.getItem('inkprep.privateDataOutOfDeviceConsent.v1');
      const parsed = raw ? (JSON.parse(raw) as Record<string, { status?: string }>) : {};
      const status = parsed?.practice_ink?.status;
      return status === 'granted' || status === 'declined' ? status : 'undecided';
    } catch {
      return 'undecided';
    }
  });
}

/** Accepts the real first-use practice ink consent only when that page flow can prompt it. */
export async function acceptPracticeInkConsentIfPrompted(page: Page): Promise<boolean> {
  const path = await page.evaluate(() => window.location.pathname);
  if (!['/writing', '/practice', '/matching'].includes(path)) return false;
  if ((await practiceInkConsentState(page)) !== 'undecided') return false;
  return acceptConsentIfPrompted(page, 'practice_ink', 900);
}

export async function openExamSection(page: Page, name: RegExp | string): Promise<void> {
  const nav = page.getByRole('navigation', { name: '试卷分区' });
  await nav.getByRole('button', { name }).click();
}

export async function closePaperDrawer(page: Page): Promise<void> {
  const dialog = page.getByRole('dialog', { name: '提示与讲解' });
  if (await dialog.isVisible()) {
    await dialog.getByRole('button', { name: '关闭' }).click();
  }
}

/** Clicks a PaperChoices option by key within a question group, expanding long option lists if needed. */
export async function choosePaperOption(group: Locator, key: string): Promise<void> {
  const option = group.locator(`[data-option="${key}"]`);
  if ((await option.count()) === 0) {
    const expand = group.getByRole('button', { name: '展开选项' });
    if ((await expand.count()) > 0) await expand.click();
  }
  // The option body may now contain several independent dictionary targets.
  const label = option.first().locator('[data-option-trigger]');
  await ((await label.count()) ? label : option.first()).click();
}

export async function clickExamPageNext(page: Page): Promise<boolean> {
  const next = page.getByRole('button', { name: '下一页', exact: true }).last();
  if ((await next.count()) === 0 || (await next.isDisabled())) return false;
  await next.click();
  return true;
}

/**
 * Sends a real pen pointer sequence through Chrome DevTools (pointerType='pen'),
 * so pointer capture behaves like a stylus rather than a synthetic DOM event.
 */
export async function penStroke(
  page: Page,
  context: BrowserContext,
  points: Array<[number, number]>,
  pressure = 0.6,
): Promise<void> {
  const cdp = await context.newCDPSession(page);
  try {
    const [first, ...rest] = points;
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: first[0],
      y: first[1],
      button: 'left',
      buttons: 1,
      clickCount: 1,
      pointerType: 'pen',
      force: pressure,
    });
    for (const [x, y] of rest) {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button: 'left',
        buttons: 1,
        pointerType: 'pen',
        force: pressure,
      });
    }
    const last = points.at(-1)!;
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: last[0],
      y: last[1],
      button: 'left',
      buttons: 0,
      clickCount: 1,
      pointerType: 'pen',
      force: 0,
    });
  } finally {
    await cdp.detach();
  }
  await acceptPracticeInkConsentIfPrompted(page);
}

export async function drawCanvasStroke(
  page: Page,
  context: BrowserContext,
  canvas: Locator,
  pointer: 'pen' | 'mouse' = 'pen',
  fractions: Array<[number, number]> = [
    [0.2, 0.25],
    [0.35, 0.3],
    [0.5, 0.35],
  ],
): Promise<void> {
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  const pts: Array<[number, number]> = fractions.map(([fx, fy]) => [
    box!.x + box!.width * fx,
    box!.y + box!.height * fy,
  ]);
  if (pointer === 'pen') {
    await penStroke(page, context, pts);
    return;
  }
  await page.mouse.move(pts[0][0], pts[0][1]);
  await page.mouse.down();
  await page.mouse.move(pts[1][0], pts[1][1], { steps: 4 });
  await page.mouse.move(pts[2][0], pts[2][1], { steps: 4 });
  await page.mouse.up();
  await acceptPracticeInkConsentIfPrompted(page);
}
