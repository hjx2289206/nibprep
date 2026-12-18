import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import {
  PAPER,
  releasePaper,
  startInMemoryBackend,
} from './helpers.js';

const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082',
  'hex',
);

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const layout = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth + 1);
}

async function drawMouseStrokeOnCanvas(page: Page): Promise<void> {
  const canvas = page.locator('[data-paper-canvas]').first();
  await expect(canvas).toBeVisible();
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  const startX = box!.x + Math.min(box!.width * 0.2, 180);
  const startY = box!.y + Math.min(box!.height * 0.18, 100);
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 80, startY + 24, { steps: 5 });
  await page.mouse.up();
}

test('theme: UI dark and paper dark toggle independently in all four combinations and persist', async ({
  page,
}) => {
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/settings?tab=devices');
    await expect(page.locator('.page-shell').first()).toBeVisible();
    await expect(page.locator('[data-page="settings"]')).toBeVisible();
    const html = page.locator('html');
    await expect(html).toHaveAttribute('data-ui-dark', 'false');
    await expect(html).toHaveAttribute('data-paper-dark', 'false');

    const uiToggle = page.locator('[data-theme-toggle="ui"]').first();
    const paperToggle = page.locator('[data-theme-toggle="paper"]').first();
    await expect(uiToggle).toBeVisible();
    await expect(paperToggle).toBeVisible();
    await expect(uiToggle).toHaveAttribute('aria-pressed', 'false');
    await expect(paperToggle).toHaveAttribute('aria-pressed', 'false');

    const readColors = () =>
      page.evaluate(async () => {
        const shell = document.querySelector('.page-shell');
        await Promise.all([document.body, shell].flatMap(element =>
          element?.getAnimations().map(animation => animation.finished) ?? []));
        const body = getComputedStyle(document.body).backgroundColor;
        const shellBg = shell ? getComputedStyle(shell).backgroundColor : '';
        return { body, shellBg };
      });

    const light = await readColors();
    expect(light.shellBg).not.toBe('');

    // 1) UI dark only: chrome changes while the paper surface stays light.
    await uiToggle.click();
    await expect(html).toHaveAttribute('data-ui-dark', 'true');
    await expect(html).toHaveAttribute('data-paper-dark', 'false');
    await expect(uiToggle).toHaveAttribute('aria-pressed', 'true');
    await expect(paperToggle).toHaveAttribute('aria-pressed', 'false');
    const uiOnly = await readColors();
    expect(uiOnly.body).not.toBe(light.body);
    expect(uiOnly.shellBg).toBe(light.shellBg);

    // 2) Both dark.
    await paperToggle.click();
    await expect(html).toHaveAttribute('data-paper-dark', 'true');
    await expect(paperToggle).toHaveAttribute('aria-pressed', 'true');
    const both = await readColors();
    expect(both.body).toBe(uiOnly.body);
    expect(both.shellBg).not.toBe(light.shellBg);

    // 3) Paper dark only: restore UI light.
    await uiToggle.click();
    await expect(html).toHaveAttribute('data-ui-dark', 'false');
    await expect(html).toHaveAttribute('data-paper-dark', 'true');
    const paperOnly = await readColors();
    expect(paperOnly.body).toBe(light.body);
    expect(paperOnly.shellBg).toBe(both.shellBg);

    // 4) Back to light/light.
    await paperToggle.click();
    await expect(html).toHaveAttribute('data-paper-dark', 'false');
    const back = await readColors();
    expect(back.body).toBe(light.body);
    expect(back.shellBg).toBe(light.shellBg);

    // Persist both flags across reload.
    await uiToggle.click();
    await paperToggle.click();
    await expect(html).toHaveAttribute('data-ui-dark', 'true');
    await expect(html).toHaveAttribute('data-paper-dark', 'true');
    await page.reload();
    await expect(page.locator('.page-shell').first()).toBeVisible();
    await expect(html).toHaveAttribute('data-ui-dark', 'true');
    await expect(html).toHaveAttribute('data-paper-dark', 'true');
    await expect(page.locator('[data-theme-toggle="ui"]').first()).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.locator('[data-theme-toggle="paper"]').first()).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  } finally {
    await backend.close();
  }
});

test('practice ink consent: decline stays local, explicit consent uploads, and revoke requires consent again', async ({
  page,
}) => {
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/writing?demo');
    const modeSelect = page.locator('select').first();
    await expect(modeSelect.locator('option[value="zh_en"]')).toHaveCount(1, { timeout: 6000 });
    await modeSelect.selectOption('zh_en');
    await expect(page.locator('[data-paper-canvas]').first()).toBeVisible();
    await page.waitForTimeout(250);

    await drawMouseStrokeOnCanvas(page);
    const dialog = page.locator('[data-consent-dialog][data-consent-scope="practice_ink"]');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('内容范围');
    await expect(dialog).toContainText('用途');
    await expect(dialog.locator('[data-consent-destination]')).toContainText('家庭服务器');
    await expect(dialog.locator('[data-consent-accept]')).toBeDisabled();
    await dialog.locator('[data-consent-decline]').click();
    await expect(dialog).toBeHidden();
    await expect(page.locator('[data-ink-consent-note]')).toContainText('仅保存在当前设备本机');

    await page.waitForTimeout(250);
    const before = await backend.db.queryOne<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM ink_strokes WHERE anchor_type = $1 AND deleted = 0`,
      ['writing_page'],
    );
    expect(Number(before?.n ?? 0)).toBe(0);

    // Explicit re-consent still requires checking the acknowledgement box.
    await page.locator('[data-ink-consent-allow]').click();
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('[data-consent-accept]')).toBeDisabled();
    await dialog.locator('[data-consent-ack]').check();
    await dialog.locator('[data-consent-accept]').click();
    await expect(dialog).toBeHidden();
    await drawMouseStrokeOnCanvas(page);
    await expect
      .poll(async () => {
        const row = await backend.db.queryOne<{ n: number | string }>(
          `SELECT COUNT(*) AS n FROM ink_strokes WHERE anchor_type = $1 AND deleted = 0`,
          ['writing_page'],
        );
        return Number(row?.n ?? 0);
      })
      .toBeGreaterThan(0);

    // Revoke the stored consent from the privacy page; a new stroke must prompt again.
    await page.goto('/devices');
    const consentRow = page.locator('[data-consent-row="practice_ink"]');
    await expect(consentRow).toContainText('已授权');
    await consentRow.locator('[data-consent-revoke="practice_ink"]').click();
    await expect(consentRow).toContainText('尚未决定');
    await expect(consentRow).toContainText('未授权时不会上传');

    await page.goto('/writing?demo');
    await expect(page.locator('select').first().locator('option[value="zh_en"]')).toHaveCount(1, {
      timeout: 6000,
    });
    await page.locator('select').first().selectOption('zh_en');
    await expect(page.locator('[data-paper-canvas]').first()).toBeVisible();
    await page.waitForTimeout(300);
    await drawMouseStrokeOnCanvas(page);
    const revokedDialog = page.locator('[data-consent-dialog][data-consent-scope="practice_ink"]');
    await expect(revokedDialog).toBeVisible();
    await revokedDialog.locator('[data-consent-decline]').click();
    await expect(revokedDialog).toBeHidden();
  } finally {
    await backend.close();
  }
});

test('exam ink consent: decline does not start the exam; explicit accept starts it', async ({
  page,
}) => {
  test.setTimeout(45000);
  const backend = await startInMemoryBackend(page);
  try {
    await releasePaper(backend.app);
    await page.goto('/exam');
    const select = page.locator('select').first();
    await expect(select.locator(`option[value="${PAPER}"]`)).toHaveCount(1, { timeout: 7000 });
    await select.selectOption(PAPER);

    await page.getByRole('button', { name: '开始仿真' }).click();
    const dialog = page.locator('[data-consent-dialog][data-consent-scope="exam_ink"]');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('模考手写笔迹');
    await expect(dialog).toContainText('不同意时不会开始模考');
    await expect(dialog.locator('[data-consent-accept]')).toBeDisabled();
    await dialog.locator('[data-consent-decline]').click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(/未同意模考手写笔迹同步，未开始模考/)).toBeVisible();
    await expect(page.getByRole('button', { name: '确认交卷' })).toHaveCount(0);
    const before = await backend.db.queryOne<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM attempts WHERE mode = 'exam'`,
    );
    expect(Number(before?.n ?? 0)).toBe(0);

    await page.getByRole('button', { name: '开始仿真' }).click();
    await expect(dialog).toBeVisible();
    await dialog.locator('[data-consent-ack]').check();
    await dialog.locator('[data-consent-accept]').click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('button', { name: '确认交卷' })).toBeVisible({ timeout: 10000 });
    await expect
      .poll(async () => {
        const row = await backend.db.queryOne<{ n: number | string }>(
          `SELECT COUNT(*) AS n FROM attempts WHERE mode = 'exam'`,
        );
        return Number(row?.n ?? 0);
      })
      .toBe(1);
  } finally {
    await backend.close();
  }
});

test('device pairing with a one-time code, session persistence, and self-revoke back to pairing', async ({
  page,
}) => {
  test.setTimeout(45000);
  const backend = await startInMemoryBackend(page, {
    env: {
      INKPREP_TEST_PAIRING: '1',
      INKPREP_PAIRING_CODE: 'PAIR-1234',
    },
  });
  try {
    await page.goto('/pair');
    await expect(page.locator('[data-pair-state="unpaired"]')).toBeVisible({ timeout: 10000 });
    await page.locator('[data-pair-platform]').selectOption('tablet');
    await page.locator('[data-pair-label]').fill('书房平板');

    await page.locator('[data-pair-code]').fill('WRONG-CODE');
    await page.locator('[data-pair-submit]').click();
    await expect(page.locator('[data-pair-error]')).toContainText('配对码无效', { timeout: 6000 });

    await page.locator('[data-pair-code]').fill('PAIR-1234');
    await page.locator('[data-pair-submit]').click();
    await expect(page).toHaveURL(/\/$/, { timeout: 10000 });
    await expect(page.locator('.app-nav-shell')).toBeVisible({ timeout: 10000 });

    await page.goto('/devices');
    const deviceRow = page.locator('[data-device-id]').filter({ hasText: '书房平板' });
    await expect(deviceRow).toContainText('书房平板', { timeout: 10000 });
    await expect(deviceRow).toContainText('当前设备');
    await deviceRow.locator('[data-device-revoke]').click();
    await deviceRow.locator('[data-device-confirm-revoke]').click();

    await expect(page).toHaveURL(/\/pair$/, { timeout: 10000 });
    await expect(page.locator('[data-pair-state="unpaired"]')).toBeVisible({ timeout: 10000 });

    const device = await backend.db.queryOne<{ device_id: string; revoked_at: unknown }>(
      `SELECT device_id, revoked_at FROM user_devices WHERE device_label = $1 ORDER BY created_at DESC LIMIT 1`,
      ['书房平板'],
    );
    expect(device?.revoked_at).toBeTruthy();
    const session = await backend.db.queryOne<{ revoked_at: unknown }>(
      `SELECT revoked_at FROM user_sessions WHERE device_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [device?.device_id],
    );
    expect(session?.revoked_at).toBeTruthy();
  } finally {
    await backend.close();
  }
});

test('mobile Today exposes four tabs and settings entry; theme toggles live in settings without overflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/today');
    await expect(page.getByRole('heading', { name: '今日复习', exact: true })).toBeVisible();
    const html = page.locator('html');
    const tabbar = page.getByRole('navigation', { name: '手机主导航' });
    await expect(tabbar).toBeVisible();
    await expect(tabbar.getByRole('link', { name: 'AI', exact: true })).toHaveAttribute('href', '/ai');
    await expect(tabbar.getByRole('link', { name: '背词', exact: true })).toHaveAttribute('href', '/words');
    await expect(tabbar.getByRole('link', { name: '错题', exact: true })).toHaveAttribute('href', '/mistakes');
    await expect(page.locator('[data-today-settings-link]')).toHaveAttribute('href', '/settings');
    await expect(page.locator('[data-mobile-ai-link]')).toHaveCount(0);
    await expect(page.locator('[data-mobile-profile-link]')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    await tabbar.getByRole('link', { name: 'AI', exact: true }).click();
    await expect(page).toHaveURL(/\/ai$/);
    await expect(page.getByRole('heading', { name: 'AI 老师' })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await tabbar.getByRole('link', { name: '今日', exact: true }).click();
    await expect(page).toHaveURL(/\/today$/);
    await page.locator('[data-today-settings-link]').click();
    await expect(page).toHaveURL(/\/settings$/);
    await page.getByRole('tab', { name: '设备、隐私与主题', exact: true }).click();
    await expect(page).toHaveURL(/\/settings\?tab=devices$/);
    const uiToggle = page.locator('[data-theme-toggle="ui"]').first();
    const paperToggle = page.locator('[data-theme-toggle="paper"]').first();
    await expect(uiToggle).toBeVisible();
    await expect(paperToggle).toBeVisible();

    await uiToggle.click();
    await expect(html).toHaveAttribute('data-ui-dark', 'true');
    await paperToggle.click();
    await expect(html).toHaveAttribute('data-paper-dark', 'true');
    await expectNoHorizontalOverflow(page);

    await page.reload();
    await expect(page.locator('[data-page="devices"]')).toBeVisible();
    await expect(html).toHaveAttribute('data-ui-dark', 'true');
    await expect(html).toHaveAttribute('data-paper-dark', 'true');
    await expectNoHorizontalOverflow(page);
  } finally {
    await backend.close();
  }
});

test('AI no-model fallback is explicit and independent session lifecycle works', async ({ page }) => {
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/ai');
    await expect(page.locator('[data-ai-chat-page]')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'AI 老师' })).toBeVisible();
    const sidebar = page.locator('[data-ai-session-sidebar]');
    await expect(sidebar).toBeHidden();
    await page.locator('[data-ai-history-toggle]').click();
    await expect(sidebar).toBeVisible();
    await expect(page.locator('.ai-session-empty')).toContainText('还没有历史会话');
    await page.locator('.ai-session-close').click();
    await expect(sidebar).toBeHidden();

    const input = page.locator('[data-ai-input]');
    await input.fill('帮我梳理今天的四级复习步骤');
    await page.locator('[data-ai-send]').click();

    const assistant = page.locator('[data-ai-message="assistant"]');
    await expect(assistant).toHaveCount(1, { timeout: 10000 });
    await expect(assistant).toHaveAttribute('data-ai-status', 'fallback_unverified', {
      timeout: 10000,
    });
    await expect(assistant.locator('[data-ai-provenance]')).toContainText('非 AI 生成');
    await expect(assistant.locator('[data-ai-message-content]')).toContainText('AI 暂不可用');
    await expect(page.locator('[data-ai-run-error]')).toHaveCount(0);

    await page.locator('[data-ai-history-toggle]').click();
    const sessionItems = page.locator('.ai-session-item');
    await expect(sessionItems).toHaveCount(1, { timeout: 10000 });
    const firstItem = sessionItems.first();
    await firstItem.getByRole('button', { name: /重命名会话/ }).click();
    await page.locator('[data-ai-rename-input]').fill('四级复习计划');
    await page.locator('[data-ai-rename-save]').click();
    await expect(firstItem.locator('.ai-session-main')).toContainText('四级复习计划');
    await page.locator('.ai-session-close').click();
    await expect(sidebar).toBeHidden();

    // One-click new session has no native prompt; the first question creates and auto-names it.
    let nativeDialogSeen = false;
    page.on('dialog', (dialog) => {
      nativeDialogSeen = true;
      void dialog.dismiss();
    });
    await page.locator('[data-ai-new-session]').click();
    await expect(sidebar).toBeHidden();
    await expect(page.locator('.ai-thread-empty')).toBeVisible();
    await expect(sessionItems).toHaveCount(1);
    await input.fill('第二个会话');
    await page.locator('[data-ai-send]').click();
    const secondAssistant = page.locator('[data-ai-message="assistant"]');
    await expect(secondAssistant).toHaveCount(1, { timeout: 10000 });
    await expect(secondAssistant).toHaveAttribute('data-ai-status', 'fallback_unverified', {
      timeout: 10000,
    });
    await expect(page.locator('.ai-chat-subtitle')).toContainText('第二个会话', { timeout: 10000 });
    expect(nativeDialogSeen).toBe(false);

    await page.locator('[data-ai-history-toggle]').click();
    await expect(sessionItems).toHaveCount(2, { timeout: 10000 });
    const secondItem = sessionItems.filter({ hasText: '第二个会话' });
    await expect(secondItem).toHaveCount(1);
    await secondItem.getByRole('button', { name: /删除会话/ }).click();
    await secondItem.locator('[data-ai-delete-confirm]').click();
    await expect(secondItem).toHaveCount(0);
    await expect(sessionItems).toHaveCount(1);
  } finally {
    await backend.close();
  }
});

test('family Vision: refusing transfer sends no machine request; no-model stays manual-text-only', async ({
  page,
}) => {
  test.setTimeout(45000);
  const localRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'inkprep-vision-e2e-'));
  const backend = await startInMemoryBackend(page, { env: { ASSET_LOCAL_DIR: localRoot } });
  try {
    const visionRequests: Array<Record<string, unknown>> = [];
    page.on('request', (request) => {
      if (request.method() !== 'POST') return;
      if (new URL(request.url()).pathname !== '/api/media/vision/process') return;
      try {
        visionRequests.push(request.postDataJSON() as Record<string, unknown>);
      } catch {
        visionRequests.push({});
      }
    });

    await page.goto('/writing?demo');
    const modeSelect = page.locator('select').first();
    await expect(modeSelect.locator('option[value="zh_en"]')).toHaveCount(1, { timeout: 6000 });
    await modeSelect.selectOption('zh_en');
    await page.getByRole('button', { name: '提交批改', exact: true }).click();
    const confirmDialog = page.getByRole('dialog', { name: '确认提交文本' });
    await expect(confirmDialog).toBeVisible();

    const uploadInput = confirmDialog.locator('[data-vision-assist] [data-private-upload-input]');
    await uploadInput.setInputFiles({
      name: 'essay.png',
      mimeType: 'image/png',
      buffer: PNG_BYTES,
    });
    const uploadDialog = page.locator('[data-consent-dialog][data-consent-scope="essay_photo"]');
    await expect(uploadDialog).toBeVisible();
    await expect(uploadDialog.locator('[data-consent-accept]')).toBeDisabled();
    await uploadDialog.locator('[data-consent-ack]').check();
    await uploadDialog.locator('[data-consent-accept]').click();
    await expect(uploadDialog).toBeHidden();
    await expect(confirmDialog.locator('[data-vision-uploaded]')).toBeVisible({ timeout: 10000 });
    await expect(confirmDialog.locator('[data-vision-preview]')).toBeVisible();

    // Refusing this transfer must not invoke the Vision endpoint or fabricate text.
    await confirmDialog.locator('[data-vision-start]').click();
    const transferDialog = page.locator('[data-consent-dialog][data-consent-scope="vision_transfer"]');
    await expect(transferDialog).toBeVisible();
    await expect(transferDialog).toContainText('本次图像将发送给 Vision 处理');
    await expect(transferDialog.locator('[data-consent-destination]')).toContainText('local_server');
    await expect(transferDialog.locator('[data-consent-accept]')).toBeDisabled();
    await transferDialog.locator('[data-consent-decline]').click();
    await expect(transferDialog).toBeHidden();
    await expect(confirmDialog.locator('[data-vision-notice="declined"]')).toContainText(
      '未调用 Vision 模型',
    );
    await page.waitForTimeout(150);
    expect(visionRequests).toHaveLength(0);
    await expect(confirmDialog.locator('textarea').first()).toHaveValue('');
    await expect(confirmDialog.locator('[data-vision-draft-text]')).toHaveCount(0);

    // Each transfer is authorized separately; accepting in no-model mode returns manual-only.
    await confirmDialog.locator('[data-vision-start]').click();
    await expect(transferDialog).toBeVisible();
    await transferDialog.locator('[data-consent-ack]').check();
    await transferDialog.locator('[data-consent-accept]').click();
    await expect(transferDialog).toBeHidden();

    const result = confirmDialog.locator('[data-vision-result]');
    await expect(result).toBeVisible({ timeout: 10000 });
    await expect(result).toHaveAttribute('data-vision-status', 'manual_text_only');
    await expect(result.locator('[data-vision-notices]')).toContainText(
      '未检测到可用本地视觉模型，未调用模型',
    );
    await expect(confirmDialog.locator('[data-vision-draft-text]')).toHaveCount(0);
    await expect(confirmDialog.locator('[data-vision-apply-draft]')).toHaveCount(0);
    await expect(confirmDialog.locator('textarea').first()).toHaveValue('');
    expect(visionRequests).toHaveLength(1);
    expect(visionRequests[0]).toMatchObject({
      destination: 'local_server',
      purpose: 'translation_review',
      contentScopes: ['essay_photo'],
      consent: {
        confirmed: true,
        destination: 'local_server',
        purpose: 'translation_review',
        contentScopes: ['essay_photo'],
      },
    });
    expect(typeof visionRequests[0]?.assetId).toBe('string');

    // Manual confirmation remains available and required.
    const manual = confirmDialog.locator('textarea').first();
    await manual.fill('Manual confirmed translation text.');
    await expect(confirmDialog.getByRole('button', { name: '确认并提交', exact: true })).toBeEnabled();
  } finally {
    await backend.close();
    await fsp.rm(localRoot, { recursive: true, force: true });
  }
});

test('AI page fills tablet portrait height, slides history, switches workspace fullscreen and keeps desktop split', async ({
  page,
}) => {
  const backend = await startInMemoryBackend(page);
  try {
    await page.setViewportSize({ width: 820, height: 1180 });
    await page.goto('/ai');
    await expect(page.locator('[data-ai-chat-page]')).toBeVisible();
    await expect(page.locator('[data-ai-chat-main]')).toBeVisible();

    const tablet = await page.evaluate(() => {
      const pageEl = document.querySelector('[data-ai-chat-page]') as HTMLElement;
      const main = document.querySelector('[data-ai-chat-main]') as HTMLElement;
      const composer = document.querySelector('.ai-chat-composer-wrap') as HTMLElement;
      const pageRect = pageEl.getBoundingClientRect();
      const mainRect = main.getBoundingClientRect();
      const composerRect = composer.getBoundingClientRect();
      return {
        pageHeight: pageRect.height,
        mainHeight: mainRect.height,
        composerBottom: composerRect.bottom,
        innerHeight: window.innerHeight,
        scrollHeight: document.documentElement.scrollHeight,
      };
    });
    expect(tablet.pageHeight).toBeGreaterThan(1180 - 48 - 24);
    expect(tablet.mainHeight).toBeGreaterThan(880);
    expect(Math.abs(tablet.composerBottom - tablet.innerHeight)).toBeLessThan(32);
    expect(tablet.scrollHeight).toBeLessThanOrEqual(tablet.innerHeight + 1);

    const sidebar = page.locator('[data-ai-session-sidebar]');
    await expect(sidebar).toBeHidden();
    await page.locator('[data-ai-history-toggle]').click();
    await expect(sidebar).toBeVisible();
    const sidebarBox = await sidebar.boundingBox();
    expect(sidebarBox?.width).toBeGreaterThan(240);
    await page.locator('.ai-sidebar-backdrop').click({ position: { x: 700, y: 500 } });
    await expect(sidebar).toBeHidden();

    await page.goto('/ai?view=workspace');
    await expect(page.locator('[data-ai-workspace-pane]')).toBeVisible();
    await expect(page.locator('[data-ai-chat-main]')).toBeHidden();
    const paneBox = await page.locator('[data-ai-workspace-pane]').boundingBox();
    expect(paneBox?.width).toBeGreaterThan(740);
    await page.locator('[data-ai-mode-chat]').click();
    await expect(page.locator('[data-ai-chat-main]')).toBeVisible();
    await expect(page.locator('[data-ai-workspace-pane]')).toBeHidden();

    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto('/ai');
    const desktopMain = await page.locator('[data-ai-chat-main]').boundingBox();
    const desktopPane = await page.locator('[data-ai-workspace-pane]').boundingBox();
    expect(desktopMain?.width).toBeGreaterThan(440);
    expect(desktopPane?.width).toBeGreaterThan(360);
    expect((desktopMain?.x ?? 0) + (desktopMain?.width ?? 0)).toBeLessThanOrEqual((desktopPane?.x ?? 0) + 2);
    await expect(page.locator('[data-ai-session-sidebar]')).toBeHidden();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/ai');
    await expect(page.locator('[data-ai-chat-main]')).toBeVisible();
    await expect(page.locator('[data-ai-workspace-pane]')).toBeHidden();
    await expectNoHorizontalOverflow(page);
    const mobile = await page.evaluate(() => {
      const composer = document.querySelector('.ai-chat-composer-wrap')?.getBoundingClientRect();
      return {
        bottom: composer?.bottom ?? 0,
        innerHeight: window.innerHeight,
        scrollHeight: document.documentElement.scrollHeight,
      };
    });
    expect(mobile.bottom).toBeLessThanOrEqual(mobile.innerHeight);
    expect(mobile.bottom).toBeGreaterThan(mobile.innerHeight - 140);
    expect(mobile.scrollHeight).toBeLessThanOrEqual(mobile.innerHeight + 1);
  } finally {
    await backend.close();
  }
});

test('AI harness expands while running, collapses to one line with visible errors, and replays persisted history', async ({
  page,
}) => {
  interface HarnessEvent {
    event: string;
    seq: number;
    data: Record<string, unknown>;
  }
  const sseBody = (events: HarnessEvent[]) =>
    events
      .map(
        (item) =>
          `event: ${item.event}\nid: ${item.seq}\ndata: ${JSON.stringify({ ...item.data, seq: item.seq })}\n\n`,
      )
      .join('');
  const startedAt = '2026-12-16T10:00:00.000Z';
  const finishedAt = '2026-12-16T10:00:00.042Z';
  const historySteps = [
    {
      callId: 'tc_1',
      toolCallId: null,
      toolName: 'get_item_detail',
      side: 'server',
      risk: 'read',
      status: 'succeeded',
      ok: true,
      error: null,
      argsSummary: 'itemId=CET4-2025-12-1-46',
      resultSummary: '已读取第 46 题题干与选项',
      ack: null,
      durationMs: 42,
      startedAt,
      finishedAt,
    },
    {
      callId: 'tc_2',
      toolCallId: null,
      toolName: 'audio_play_cue_loop',
      side: 'client',
      risk: 'ui_ephemeral',
      status: 'failed',
      ok: false,
      error: 'AUTOPLAY_BLOCKED',
      argsSummary: 'cueId=cue_12 · 0.85x',
      resultSummary: null,
      ack: { status: 'failed', reason: null, renderMode: null, deferredByStylus: false },
      durationMs: 120,
      startedAt,
      finishedAt: '2026-12-16T10:00:00.162Z',
    },
  ];
  let streamCalls = 0;
  const backend = await startInMemoryBackend(page);
  await page.route('**/api/ai/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathName = url.pathname;
    if (request.method() === 'POST' && pathName === '/api/ai/runs') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          runId: 'run_harness_e2e',
          sessionId: 'sess_harness_e2e',
          assistantMessageId: 'msg_harness_e2e',
          status: 'streaming',
          modelAlias: 'test-model',
          streamUrl: '/api/ai/runs/run_harness_e2e/stream',
        }),
      });
      return;
    }
    if (request.method() === 'GET' && pathName === '/api/ai/runs/run_harness_e2e/stream') {
      streamCalls += 1;
      const events: HarnessEvent[] = streamCalls === 1
        ? [
            { event: 'run_started', seq: 1, data: { runId: 'run_harness_e2e', modelAlias: 'test-model' } },
            {
              event: 'tool_call_requested',
              seq: 2,
              data: {
                runId: 'run_harness_e2e',
                toolCallId: 'call_1',
                callId: 'tc_1',
                toolName: 'get_item_detail',
                side: 'server',
                risk: 'read',
                argsSummary: 'itemId=CET4-2025-12-1-46',
                startedAt,
              },
            },
            {
              event: 'tool_call_result',
              seq: 3,
              data: {
                runId: 'run_harness_e2e',
                toolCallId: 'call_1',
                callId: 'tc_1',
                toolName: 'get_item_detail',
                ok: true,
                status: 'succeeded',
                error: null,
                argsSummary: 'itemId=CET4-2025-12-1-46',
                resultSummary: '已读取第 46 题题干与选项',
                ack: null,
                durationMs: 42,
                startedAt,
                finishedAt,
              },
            },
            {
              event: 'tool_call_requested',
              seq: 4,
              data: {
                runId: 'run_harness_e2e',
                toolCallId: 'call_2',
                callId: 'tc_2',
                toolName: 'audio_play_cue_loop',
                side: 'client',
                risk: 'ui_ephemeral',
                argsSummary: 'cueId=cue_12 · 0.85x',
                startedAt,
              },
            },
            {
              event: 'tool_call_result',
              seq: 5,
              data: {
                runId: 'run_harness_e2e',
                toolCallId: 'call_2',
                callId: 'tc_2',
                toolName: 'audio_play_cue_loop',
                ok: false,
                status: 'failed',
                error: 'AUTOPLAY_BLOCKED',
                argsSummary: 'cueId=cue_12 · 0.85x',
                resultSummary: null,
                ack: { status: 'failed', reason: null, renderMode: null, deferredByStylus: false },
                durationMs: 120,
                startedAt,
                finishedAt: '2026-12-16T10:00:00.162Z',
              },
            },
            { event: 'thinking_status', seq: 6, data: { runId: 'run_harness_e2e', enabled: true, durationMs: 1200, summary: '已深度思考 1.2s' } },
            { event: 'reasoning_delta', seq: 7, data: { runId: 'run_harness_e2e', delta: '内部思维链原文不应出现' } },
            { event: 'text_delta', seq: 8, data: { runId: 'run_harness_e2e', delta: '已定位到第 46 题的关键证据。' } },
          ]
        : [{ event: 'run_finished', seq: 9, data: { runId: 'run_harness_e2e', status: 'completed' } }];
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
        body: sseBody(events),
      });
      return;
    }
    if (request.method() === 'GET' && pathName === '/api/ai/runs/run_harness_e2e') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          run: {
            runId: 'run_harness_e2e',
            sessionId: 'sess_harness_e2e',
            status: 'streaming',
            modelAlias: 'test-model',
            assistantMessageId: 'msg_harness_e2e',
            errorCode: null,
            cancelReason: null,
            stepsUsed: 1,
            maxSteps: 2,
            toolCallsUsed: 2,
            maxToolCalls: 8,
            maxOutputTokens: 2048,
            promptTokens: 0,
            completionTokens: 0,
            routeEpoch: 0,
            lastEventSeq: 8,
            detachDeadlineAt: null,
          },
        }),
      });
      return;
    }
    if (request.method() === 'GET' && pathName === '/api/ai/sessions/sess_harness_e2e') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          session: {
            sessionId: 'sess_harness_e2e',
            title: 'Harness 历史会话',
            contextScope: {},
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          messages: [
            {
              messageId: 'msg_harness_user',
              sessionId: 'sess_harness_e2e',
              runId: null,
              role: 'user',
              contentMd: '讲一下第 46 题',
              reasoningSummary: null,
              attachments: [],
              scene: null,
              cards: [],
              referencedItems: [],
              usedMemoryIds: [],
              provenanceKind: 'ai_generated',
              aiStatus: 'user_input',
              modelAlias: null,
              tokenIn: 0,
              tokenOut: 0,
              createdAt: startedAt,
              toolSteps: [],
            },
            {
              messageId: 'msg_harness_e2e',
              sessionId: 'sess_harness_e2e',
              runId: 'run_harness_e2e',
              role: 'assistant',
              contentMd: '已定位到第 46 题的关键证据。',
              reasoningSummary: '已深度思考 1.2s',
              attachments: [],
              scene: null,
              cards: [],
              referencedItems: [],
              usedMemoryIds: [],
              provenanceKind: 'ai_generated',
              aiStatus: 'verified_llm',
              modelAlias: 'test-model',
              tokenIn: 0,
              tokenOut: 0,
              createdAt: startedAt,
              toolSteps: historySteps,
            },
          ],
        }),
      });
      return;
    }
    await route.fallback();
  });

  try {
    await page.setViewportSize({ width: 900, height: 1280 });
    await page.goto('/ai');
    await page.locator('[data-ai-input]').fill('讲一下第 46 题');
    await page.locator('[data-ai-send]').click();

    const runningHarness = page.locator('[data-ai-harness][data-ai-harness-state="running"]');
    await expect(runningHarness).toBeVisible({ timeout: 8000 });
    await expect(runningHarness).toHaveAttribute('data-ai-harness-expanded', 'true');
    await expect(runningHarness.locator('[data-ai-harness-step]')).toHaveCount(2);

    const doneHarness = page.locator('[data-ai-harness][data-ai-harness-state="done"]');
    await expect(doneHarness).toBeVisible({ timeout: 12000 });
    await expect(doneHarness).toHaveAttribute('data-ai-harness-expanded', 'false');
    await expect(doneHarness.locator('[data-ai-harness-summary]')).toContainText('已完成 2 步操作');
    await expect(doneHarness.locator('[data-ai-harness-summary]')).toContainText('1 步未完成');
    await expect(doneHarness.locator('[data-ai-harness-error]')).toContainText('浏览器阻止自动播放');
    await expect(page.locator('[data-ai-thinking-summary]')).toContainText('已深度思考 1.2s');
    expect(await page.locator('body').innerText()).not.toContain('内部思维链原文不应出现');

    await doneHarness.locator('[data-ai-harness-toggle]').click();
    await expect(doneHarness).toHaveAttribute('data-ai-harness-expanded', 'true');
    await doneHarness.locator('[data-ai-harness-tool="get_item_detail"]').click();
    const detail = doneHarness.locator('[data-ai-harness-detail]');
    await expect(detail).toContainText('get_item_detail');
    await expect(detail).toContainText('itemId=CET4-2025-12-1-46');
    await expect(detail).toContainText('已读取第 46 题题干与选项');
    await expect(detail).toContainText('42ms');
    await doneHarness.locator('[data-ai-harness-tool="audio_play_cue_loop"]').click();
    await expect(doneHarness.locator('[data-ai-harness-detail]')).toContainText('AUTOPLAY_BLOCKED');
    await expect(doneHarness.locator('[data-ai-harness-detail]')).toContainText('页面动作执行失败');

    await page.reload();
    const historyHarness = page.locator('[data-ai-harness][data-ai-harness-state="done"]');
    await expect(historyHarness).toBeVisible({ timeout: 8000 });
    await expect(historyHarness).toHaveAttribute('data-ai-harness-expanded', 'false');
    await expect(historyHarness.locator('[data-ai-harness-error]')).toContainText('浏览器阻止自动播放');
    await historyHarness.locator('[data-ai-harness-toggle]').click();
    await expect(historyHarness.locator('[data-ai-harness-step]')).toHaveCount(2);
    await historyHarness.locator('[data-ai-harness-tool="get_item_detail"]').click();
    await expect(historyHarness.locator('[data-ai-harness-detail]')).toContainText('itemId=CET4-2025-12-1-46');
    await expect(historyHarness.locator('[data-ai-harness-detail]')).toContainText('已读取第 46 题题干与选项');
    await expect(page.locator('body')).not.toContainText('内部思维链原文不应出现');
  } finally {
    await backend.close();
  }
});
