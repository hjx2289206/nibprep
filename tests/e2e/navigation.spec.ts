import { expect, test, type Page } from '@playwright/test';
import {
  EXAM_ELAPSED,
  PAPER,
  releasePaper,
  setLatestExamElapsed,
  startInMemoryBackend,
  startOfficialExam,
} from './helpers.js';

/** Isolates the mobile shell from backend review-route availability. */
async function mockMobileApis(page: Page): Promise<void> {
  await page.route('**/api/mobile/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/mobile/today') {
      await route.fulfill({ json: { dueCount: 3, mistakeCount: 2, resume: null } });
      return;
    }
    if (url.pathname === '/api/mobile/words') {
      await route.fulfill({ json: { words: [] } });
      return;
    }
    if (url.pathname === '/api/mobile/mistakes') {
      await route.fulfill({ json: { items: [] } });
      return;
    }
    if (url.pathname === '/api/mobile/tracks') {
      await route.fulfill({ json: { tracks: [] } });
      return;
    }
    await route.fulfill({ json: {} });
  });
}

test('手机默认进入今日四 Tab；精听一键进入；完整练习入口仍保留', async ({ page }) => {
  const backend = await startInMemoryBackend(page);
  try {
    await mockMobileApis(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await expect(page).toHaveURL(/\/today$/);
    await expect(page.getByRole('heading', { name: '今日复习' })).toBeVisible();

    const tabbar = page.getByRole('navigation', { name: '手机主导航' });
    await expect(tabbar).toBeVisible();
    await expect(tabbar.getByRole('link')).toHaveCount(4);
    await expect(page.locator('.app-nav-shell')).toHaveCount(0);
    const tabBox = (await tabbar.boundingBox())!;
    expect(tabBox.height).toBeGreaterThanOrEqual(56);
    expect(Math.abs(tabBox.y + tabBox.height - 844)).toBeLessThanOrEqual(2);
    for (const label of ['今日', '背词', '错题', 'AI']) {
      await expect(tabbar.getByRole('link', { name: label, exact: true })).toBeVisible();
    }

    for (const [label, path] of [
      ['背词', '/words'],
      ['错题', '/mistakes'],
      ['AI', '/ai'],
    ] as const) {
      await tabbar.getByRole('link', { name: label, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`${path}$`));
      await expect(tabbar.getByRole('link', { name: label, exact: true })).toHaveAttribute(
        'aria-current',
        'page',
      );
    }
    await tabbar.getByRole('link', { name: '今日', exact: true }).click();
    await expect(page).toHaveURL(/\/today$/);
    await expect(tabbar.getByRole('link', { name: '今日', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );

    // 精听 is one tap from Today; the bottom bar stays available and marks 错题's review area.
    await page.locator('[data-today-intensive-link]').click();
    await expect(page).toHaveURL(/\/intensive$/);
    await expect(page.locator('.mobile-review.mobile-intensive')).toBeVisible();
    await expect(tabbar).toBeVisible();
    await expect(tabbar.getByRole('link', { name: '错题', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );

    // Full-paper entry survives the /today default redirect.
    await page.goto('/today');
    await page.locator('[data-today-full-link]').click();
    await expect(page).toHaveURL(/\/\?full=1$/);
    await expect(tabbar).toHaveCount(0);
    await expect(page.locator('.home-shelf')).toBeVisible();
    await expect(page.getByRole('heading', { name: '2025 年英语四级真题' })).toBeVisible();
    await expect(page.getByRole('button', { name: '返回', exact: true })).toBeVisible();
    await expect(page.locator('.app-nav-shell')).toBeVisible();
  } finally {
    await backend.close();
  }
});

test('手机横屏折为 48px 左侧图标轨；窄窗与平板分屏切入紧凑模式', async ({ page }) => {
  const backend = await startInMemoryBackend(page);
  try {
    await mockMobileApis(page);
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto('/');
    await expect(page).toHaveURL(/\/today$/);
    const tabbar = page.getByRole('navigation', { name: '手机主导航' });
    await expect(tabbar).toHaveClass(/is-rail/);
    const railBox = (await tabbar.boundingBox())!;
    expect(Math.round(railBox.width)).toBe(48);
    expect(Math.round(railBox.x)).toBe(0);
    expect(Math.round(railBox.height)).toBe(390);
    const mainPaddingLeft = await page
      .locator('.app-main')
      .evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
    expect(mainPaddingLeft).toBeGreaterThanOrEqual(48);
    const labelDisplay = await tabbar
      .locator('.mobile-tab-label')
      .first()
      .evaluate((el) => getComputedStyle(el).display);
    expect(labelDisplay).toBe('none');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

    // Narrow portrait window stays compact with the bottom tab bar.
    await page.setViewportSize({ width: 480, height: 820 });
    await page.goto('/');
    await expect(page).toHaveURL(/\/today$/);
    await expect(tabbar).not.toHaveClass(/is-rail/);
    await expect(page.locator('.app-frame')).toHaveClass(/is-compact/);

    // Desktop home resized to a narrow split window switches smoothly into Today.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('.app-frame')).toHaveClass(/is-desktop/);
    await expect(page.locator('.home-shelf')).toBeVisible();
    await page.setViewportSize({ width: 520, height: 800 });
    await expect(page).toHaveURL(/\/today$/);
    await expect(page.locator('.app-frame')).toHaveClass(/is-compact/);
    await expect(page.locator('.app-frame')).not.toHaveClass(/is-compact-landscape/);
  } finally {
    await backend.close();
  }
});

test('首页书架按套卷进入试卷册，按题型专练直达五个题型入口', async ({ page }) => {
  const backend = await startInMemoryBackend(page);
  try {
    await page.setViewportSize({ width: 820, height: 1180 });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: '2025 年英语四级真题' })).toBeVisible();
    const firstPaper = page.locator('[data-paper-card]').first();
    await expect(firstPaper).toBeVisible({ timeout: 10000 });
    await firstPaper.click();
    await expect(page.locator('[data-booklet-exam]')).toHaveAttribute('href', /^\/exam\?paperId=CET4-/);
    await expect(page.locator('[data-booklet-entry]').first()).toBeVisible();
    await page.locator('[data-booklet-back]').click();
    await expect(page.locator('[data-paper-card]').first()).toBeVisible();

    await page.getByRole('button', { name: '按题型专练', exact: true }).click();
    await expect(page.locator('[data-section-entry]')).toHaveCount(5);
    for (const [path, label] of [
      ['/practice', '仔细阅读'],
      ['/matching', '段落匹配'],
      ['/slots', '选词填空'],
      ['/listening', '真题听力'],
      ['/writing', '写作与翻译'],
    ] as const) {
      await expect(page.locator(`[data-section-entry="${path}"]`)).toContainText(label);
      await expect(page.locator(`[data-section-entry="${path}"]`)).toHaveAttribute('href', path);
    }
  } finally {
    await backend.close();
  }
});

test('平板与电脑顶栏仅四入口加设置；真卷内只留返回；管理入口仅电脑端设置深处', async ({ page }) => {
  const backend = await startInMemoryBackend(page);
  try {
    await page.setViewportSize({ width: 800, height: 1280 });
    await page.goto('/');
    const shell = page.locator('.app-nav-shell');
    await expect(shell).toBeVisible();
    expect(Math.round((await shell.boundingBox())!.height)).toBe(48);
    const nav = page.getByRole('navigation', { name: '主导航' });
    await expect(nav).toBeVisible();
    await expect(nav.getByRole('link')).toHaveCount(4);
    for (const label of ['试卷', '模考', '复习', 'AI 老师']) {
      await expect(nav.getByRole('link', { name: label, exact: true })).toBeVisible();
    }
    await expect(nav.getByRole('link', { name: '试卷进度', exact: true })).toHaveCount(0);
    await expect(nav.getByRole('link', { name: '设备与隐私', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '打开导航菜单', exact: true })).toHaveCount(0);
    await expect(page.locator('.mobile-tabbar')).toHaveCount(0);
    const settingsLink = page.getByRole('link', { name: '我的与设置', exact: true });
    await expect(settingsLink).toHaveAttribute('href', '/settings');

    // Unified review center: 背词 / 错题 / 精听 tabs in one page.
    await nav.getByRole('link', { name: '复习', exact: true }).click();
    await expect(page).toHaveURL(/\/review$/);
    await expect(page.locator('[data-page="review-center"]')).toBeVisible();
    await expect(page.getByRole('tab', { name: '背词', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('[data-vocab-study-hub]')).toBeVisible();
    await page.getByRole('tab', { name: '错题', exact: true }).click();
    await expect(page).toHaveURL(/\/review\?tab=mistakes$/);
    await expect(page.locator('.mobile-review.mobile-mistakes')).toBeVisible();
    await page.getByRole('tab', { name: '精听', exact: true }).click();
    await expect(page).toHaveURL(/\/review\?tab=intensive$/);
    await expect(page.locator('.mobile-review.mobile-intensive')).toBeVisible();

    // Paper pages: no global nav, only the back affordance, padding keeps the paper bar clear.
    await page.goto('/practice');
    await expect(shell).toBeVisible();
    await expect(shell).toHaveClass(/is-embedded/);
    await expect(shell.getByRole('button', { name: '返回', exact: true })).toBeVisible();
    await expect(page.getByRole('navigation', { name: '主导航' })).toHaveCount(0);
    const paperBar = page.locator('.paper-bar').first();
    await expect(paperBar).toBeVisible();
    const navBox = (await shell.boundingBox())!;
    const barBox = (await paperBar.boundingBox())!;
    expect(Math.round(navBox.height)).toBe(48);
    expect(barBox.y).toBeLessThan(48);
    const barPadLeft = await paperBar.evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
    expect(barPadLeft).toBeGreaterThanOrEqual(80);
    const backBox = (await page.getByRole('button', { name: '返回', exact: true }).boundingBox())!;
    expect(barBox.x + barPadLeft).toBeGreaterThanOrEqual(backBox.x + backBox.width);
    await expect(page.locator('.paper-quicknav')).toHaveCount(0);
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await expect(page).toHaveURL(/\/$/);

    // Tablet settings never expose the desktop-only workbench entry.
    await page.goto('/devices');
    await expect(page).toHaveURL(/\/settings\?tab=devices$/);
    await expect(page.locator('[data-page="devices"]')).toBeVisible();
    await expect(page.locator('[data-settings-admin]')).toHaveCount(0);
    await page.goto('/ai/profile');
    await expect(page).toHaveURL(/\/settings\?tab=profile$/);
    await expect(page.locator('[data-ai-profile-page]')).toBeVisible();

    // Desktop: four-entry top bar + settings tabs + desktop-only management entry.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await expect(page.locator('.home-shelf')).toBeVisible();
    const desktopNav = page.getByRole('navigation', { name: '主导航' });
    await expect(desktopNav.getByRole('link')).toHaveCount(4);
    await page.getByRole('link', { name: '我的与设置', exact: true }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.locator('[data-page="settings"]')).toBeVisible();
    await page.getByRole('tab', { name: '设备与隐私', exact: true }).click();
    await expect(page).toHaveURL(/\/settings\?tab=devices$/);
    const admin = page.locator('[data-settings-admin]');
    await expect(admin).toBeVisible();
    await admin.getByRole('link', { name: /管理工作台/ }).click();
    await expect(page).toHaveURL(/\/workbench$/);
    await expect(page.locator('.app-nav-shell')).toBeVisible();
  } finally {
    await backend.close();
  }
});

test('手机真卷内同样只保留返回且不显示底部导航', async ({ page }) => {
  const backend = await startInMemoryBackend(page);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/practice');
    const shell = page.locator('.app-nav-shell');
    await expect(shell).toBeVisible();
    await expect(shell).toHaveClass(/is-embedded/);
    await expect(shell.getByRole('button', { name: '返回', exact: true })).toBeVisible();
    await expect(page.locator('.mobile-tabbar')).toHaveCount(0);
    await expect(page.getByRole('link', { name: '我的与设置', exact: true })).toHaveCount(0);
    const paperBar = page.locator('.paper-bar').first();
    await expect(paperBar).toBeVisible();
    const padLeft = await paperBar.evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
    expect(padLeft).toBeGreaterThanOrEqual(80);
    await page.getByRole('button', { name: '返回', exact: true }).click();
    await expect(page).toHaveURL(/\/today$/);
  } finally {
    await backend.close();
  }
});

test('切页恢复滚动位置（电脑与手机底栏 Tab）', async ({ page }) => {
  const backend = await startInMemoryBackend(page);
  try {
    await page.setViewportSize({ width: 1280, height: 420 });
    await page.goto('/workbench');
    await expect(page.locator('[data-paper-id]').first()).toBeVisible({ timeout: 10000 });
    await page.evaluate(() => window.scrollTo(0, 260));
    const before = await page.evaluate(() => window.scrollY);
    expect(before).toBeGreaterThan(120);

    const desktopNav = page.getByRole('navigation', { name: '主导航' });
    await desktopNav.getByRole('link', { name: '复习', exact: true }).click();
    await expect(page).toHaveURL(/\/review$/);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await page.goBack();
    await expect(page).toHaveURL(/\/workbench$/);
    await expect(page.locator('[data-paper-id]').first()).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(150);

    // Mobile tab bar: switching tabs restores each page's scroll position.
    await mockMobileApis(page);
    await page.setViewportSize({ width: 390, height: 400 });
    await page.goto('/today');
    await expect(page.getByRole('heading', { name: '今日复习' })).toBeVisible();
    const tabbar = page.getByRole('navigation', { name: '手机主导航' });
    await expect(tabbar).toBeVisible();
    await expect(page.locator('.mobile-action-words')).toBeVisible();
    await page.evaluate(() => {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      window.scrollTo(0, Math.max(0, Math.min(180, max - 10)));
    });
    const mobileBefore = await page.evaluate(() => window.scrollY);
    expect(mobileBefore).toBeGreaterThan(20);
    await tabbar.getByRole('link', { name: '背词', exact: true }).click();
    await expect(page).toHaveURL(/\/words$/);
    await tabbar.getByRole('link', { name: '今日', exact: true }).click();
    await expect(page).toHaveURL(/\/today$/);
    await expect(page.getByRole('heading', { name: '今日复习' })).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.scrollY))
      .toBeGreaterThanOrEqual(Math.max(1, mobileBefore - 5));
  } finally {
    await backend.close();
  }
});

test('KeepAlive 恢复阅读选择与写作草稿，切页不丢编辑态', async ({ page }) => {
  const backend = await startInMemoryBackend(page);
  try {
    await page.setViewportSize({ width: 800, height: 1280 });
    await page.goto('/');
    await page.getByRole('button', { name: '按题型专练', exact: true }).click();
    await page.locator('[data-section-entry="/practice"]').click();
    await expect(page).toHaveURL(/\/practice$/);
    const select = page.locator('select.reading-select');
    await expect(select).toBeVisible({ timeout: 10000 });
    await expect
      .poll(async () =>
        select.locator('option').evaluateAll((nodes) =>
          nodes
            .map((node) => (node as HTMLOptionElement).value)
            .filter((value) => value && value.startsWith('CET4-')).length,
        ),
      )
      .toBeGreaterThan(0);
    const options = await select.locator('option').evaluateAll((nodes) =>
      nodes
        .map((node) => (node as HTMLOptionElement).value)
        .filter((value) => value && value.startsWith('CET4-')),
    );
    expect(options.length).toBeGreaterThan(0);
    const selectedMaterial = options.length > 1 ? options[1] : options[0];
    await select.selectOption(selectedMaterial);

    await page.getByRole('button', { name: '返回', exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '复习', exact: true }).click();
    await expect(page).toHaveURL(/\/review$/);
    await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '试卷', exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.getByRole('button', { name: '按题型专练', exact: true }).click();
    await page.locator('[data-section-entry="/practice"]').click();
    await expect(page).toHaveURL(/\/practice$/);
    await expect(page.locator('select.reading-select')).toHaveValue(selectedMaterial);

    await page.getByRole('button', { name: '返回', exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.getByRole('button', { name: '按题型专练', exact: true }).click();
    await page.locator('[data-section-entry="/writing"]').click();
    await expect(page).toHaveURL(/\/writing$/);
    await page.getByRole('button', { name: '键盘输入', exact: true }).click();
    const draft = page.locator('#first-draft-text');
    await expect(draft).toBeVisible();
    await draft.fill('Navigation keeps this draft across routes.');

    await page.getByRole('button', { name: '返回', exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '复习', exact: true }).click();
    await expect(page).toHaveURL(/\/review$/);
    await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '试卷', exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.getByRole('button', { name: '按题型专练', exact: true }).click();
    await page.locator('[data-section-entry="/writing"]').click();
    await expect(page).toHaveURL(/\/writing$/);
    await expect(page.locator('#first-draft-text')).toHaveValue('Navigation keeps this draft across routes.');
  } finally {
    await backend.close();
  }
});

test('听力离开即停返回不自动播且保留播放位置', async ({ page }) => {
  const backend = await startInMemoryBackend(page);
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/?demo');
    await page.getByRole('button', { name: '按题型专练', exact: true }).click();
    await page.getByRole('button', { name: '示例 · 听力', exact: true }).click();
    await expect(page).toHaveURL(/\/listening\?fixture=FIXTURE-LISTENING-MEETING$/);
    const select = page.locator('select').first();
    await expect(select).toHaveValue('FIXTURE-LISTENING-MEETING');
    await page.getByRole('button', { name: '播放本篇', exact: true }).click();
    const audio = page.locator('audio');
    await expect(audio).toHaveCount(1);
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(0.3);
    const timeBeforeLeave = await audio.evaluate((el: HTMLAudioElement) => el.currentTime);

    await page.getByRole('button', { name: '返回', exact: true }).click();
    await expect(page).toHaveURL(/\/\?demo$/);
    await expect
      .poll(() =>
        page.evaluate(() => [...document.querySelectorAll('audio')].some((el) => !(el as HTMLAudioElement).paused)),
      )
      .toBe(false);

    await page.goForward();
    await expect(page).toHaveURL(/\/listening\?fixture=FIXTURE-LISTENING-MEETING$/);
    await expect(page.locator('audio')).toHaveCount(1);
    const resumed = await page.locator('audio').evaluate((el: HTMLAudioElement) => ({
      paused: el.paused,
      time: el.currentTime,
    }));
    expect(resumed.paused).toBe(true);
    expect(resumed.time).toBeGreaterThanOrEqual(Math.max(0, timeBeforeLeave - 0.5));
    await page.waitForTimeout(300);
    const stillThere = await page.locator('audio').evaluate((el: HTMLAudioElement) => el.currentTime);
    expect(Math.abs(stillThere - resumed.time)).toBeLessThan(0.05);
  } finally {
    await backend.close();
  }
});

test('考中隐藏切换菜单，仅留退出考场；取消留下，确认先等在途保存再离场', async ({ page }) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(8000);
  const backend = await startInMemoryBackend(page);
  try {
    await releasePaper(backend.app);
    await page.setViewportSize({ width: 800, height: 1280 });
    await startOfficialExam(page, PAPER);
    await expect(page.getByRole('button', { name: '确认交卷' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: '主导航' })).toHaveCount(0);
    const exitButton = page.getByRole('button', { name: '退出考场', exact: true });
    await expect(exitButton).toBeVisible();

    await exitButton.click();
    const dialog = page.getByRole('dialog', { name: /退出考场/ });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('考场计时由服务端推进，离开不会暂停，确认退出？');
    await dialog.getByRole('button', { name: '继续作答', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/exam$/);

    await setLatestExamElapsed(backend.db, EXAM_ELAPSED.writing);
    let cardPatches = 0;
    let completedPatches = 0;
    await page.route('**/api/exam/attempts/*/card', async (route) => {
      if (route.request().method() !== 'PATCH') {
        await route.fallback();
        return;
      }
      cardPatches++;
      await new Promise((resolve) => setTimeout(resolve, 500));
      await route.fallback();
      completedPatches++;
    });

    const textarea = page.locator('.exam-booklet textarea').first();
    await expect(textarea).toBeEnabled({ timeout: 10000 });
    await textarea.fill('In-flight writing answer must be flushed before exit.');
    await exitButton.click();
    const confirmDialog = page.getByRole('dialog', { name: /退出考场/ });
    await expect(confirmDialog).toBeVisible();
    const startedAt = Date.now();
    await confirmDialog.getByRole('button', { name: '确认退出', exact: true }).click();
    await expect(confirmDialog.getByRole('button', { name: '正在保存…', exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(350);
    expect(cardPatches).toBeGreaterThanOrEqual(1);
    expect(completedPatches).toBeGreaterThanOrEqual(1);
    await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  } finally {
    await backend.close();
  }
});
