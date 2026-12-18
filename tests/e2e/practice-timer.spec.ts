import { expect, test } from '@playwright/test';
import { choosePaperOption, startInMemoryBackend } from './helpers.js';

test('计时暂停、续计、刷新与到时提醒均不锁定答卷', async ({ page }) => {
  const backend = await startInMemoryBackend(page);
  try {
    await page.clock.install();
    await page.setViewportSize({ width: 800, height: 1280 });
    await page.goto('/practice');
    const timer = page.getByRole('button', { name: '练习计时', exact: true });
    const form = page.getByRole('form', { name: '设置练习计时' });
    await timer.click();
    await form.getByLabel('练习分钟数').fill('1');
    await form.getByText('开始').click();
    await page.clock.fastForward(10_000);
    await timer.click();
    await form.getByText('暂停').click();
    const paused = await timer.innerText();
    await page.clock.fastForward(65_000);
    await expect(timer).toHaveText(paused);
    await form.getByText('继续').click();
    await page.reload();
    await expect(timer).toContainText('0:');
    await page.clock.fastForward(55_000);
    await expect(timer).toHaveText('时间到');
    const questions = page.locator('[data-paper-surface] [data-item]');
    await expect(questions).toHaveCount(5);
    for (let i = 0; i < 5; i++) await choosePaperOption(questions.nth(i), 'A');
    const checkButton = page.getByRole('button', { name: '核对整篇', exact: true });
    await expect(checkButton).toBeVisible();
    await expect(checkButton.locator('svg')).toHaveCount(1);
    await checkButton.click();
    await expect(page.locator('[data-paper-surface] [data-question-id][data-checked="true"]')).toHaveCount(5);
    await timer.click();
    await form.getByText('重置').click();
    await expect(timer).toHaveText('计时');
    await page.goto('/exam');
    await expect(timer).toHaveCount(0);
  } finally {
    await backend.close();
  }
});
