import { expect, test } from '@playwright/test';
import { PAPER, startInMemoryBackend } from './helpers.js';

test.describe('Listening review loading regressions', () => {
  test('loads all 8 segments and 182 cues when structuredClone is unavailable', async ({ page }) => {
    const backend = await startInMemoryBackend(page);
    try {
      const payload = (await backend.app.inject({ url: `/api/workbench/${PAPER}/listening` })).json<{
        segments: Array<{ cues: unknown[] }>;
      }>();
      expect(payload.segments).toHaveLength(8);
      expect(payload.segments.reduce((count, segment) => count + segment.cues.length, 0)).toBe(182);

      await page.addInitScript(() => {
        Object.defineProperty(globalThis, 'structuredClone', {
          value: undefined,
          configurable: true,
          writable: true,
        });
      });
      await page.goto(`/workbench/${PAPER}/listening`);

      await expect(page.getByRole('heading', { name: /听力校对/ })).toContainText(PAPER);
      await expect(page.getByText(/已确认 0 \/ 8 段/)).toBeVisible();
      await expect(page.locator('.review-shell > section:first-child button[aria-pressed]')).toHaveCount(8);
      await expect(page.getByText(/逐句核对 · \d+ 条/)).toBeVisible();
      await expect(page.getByText(/正在加载校对数据/)).toHaveCount(0);
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(page.getByRole('button', { name: '试听本句' })).toBeEnabled();
      await expect(page.getByRole('button', { name: '确认本段听校' })).toBeEnabled();
    } finally {
      await backend.close();
    }
  });

  test('shows a retry action for a failed review request and recovers after retrying', async ({ page }) => {
    const backend = await startInMemoryBackend(page);
    try {
      let failed = false;
      await page.route(`**/api/workbench/${PAPER}/listening`, async (route) => {
        if (route.request().method() === 'GET' && !failed) {
          failed = true;
          await route.abort('failed');
          return;
        }
        await route.fallback();
      });
      await page.goto(`/workbench/${PAPER}/listening`);

      const alert = page.getByRole('alert');
      await expect(alert).toBeVisible();
      await expect(alert).toContainText('网络异常');
      await expect(page.getByRole('button', { name: '重试' })).toBeVisible();
      await expect(page.getByText(/已确认 0 \/ 8 段/)).toHaveCount(0);

      await page.getByRole('button', { name: '重试' }).click();
      await expect(page.getByText(/已确认 0 \/ 8 段/)).toBeVisible();
      await expect(alert).toHaveCount(0);
      await expect(page.locator('.review-shell > section:first-child button[aria-pressed]')).toHaveCount(8);
    } finally {
      await backend.close();
    }
  });
});
