import { expect, test, type Page } from '@playwright/test';
import {
  acceptPracticeInkConsentIfPrompted,
  choosePaperOption,
  closePaperDrawer,
  startOfficialExam,
} from './helpers.js';

async function selectDemoWritingMode(page: Page): Promise<void> {
  const modeSelect = page.locator('select').first();
  await expect(modeSelect.locator('option[value="CET4-2025-12-1-0W"]')).toHaveCount(1, { timeout: 6000 });
  await expect(modeSelect).toHaveValue('CET4-2025-12-1-0W');
  await modeSelect.selectOption('zh_en');
}

test.describe('InkPrep 2025 Day 3 & 3.5 Browser E2E (W01 Freeze/Reload, T01 Slots, E01/E04/E05 Exam Hardening)', () => {
  test('W01 + Day 3.5 #2: custom first draft, strokes, freeze state, evaluations & second draft all persist across reload', async ({
    page,
  }) => {
    await page.goto('/writing?demo');
    await selectDemoWritingMode(page);
    const canvas = page.locator('[data-paper-canvas]').first();
    await expect(canvas).toBeVisible();
    await expect(page.getByText(/已存 0 笔/)).toBeVisible();
    // Let the IndexedDB store finish its initial hydration before drawing the first stroke.
    await page.waitForTimeout(250);
    const writingSheet = page.locator('[data-paper-surface]').first();
    await expect(writingSheet).toHaveAttribute('data-paper-line-spacing', '38');
    await expect(writingSheet.locator('.paper-page__lines')).toHaveCount(1);
    // Handwriting focuses on the fixed-px ruled paper: inline textarea stays hidden until confirmation.
    await expect(page.locator('textarea')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '提交批改', exact: true })).toBeVisible();
    const hintButton = page.getByRole('button', { name: '提示', exact: true });
    await expect(hintButton.locator('svg')).toHaveCount(1);
    await expect(page.getByRole('button', { name: '提示与讲解', exact: true }).locator('svg')).toHaveCount(1);

    // 题旁提示入口按需打开底部讲解抽屉，关闭后不阻挡卷面。
    await hintButton.click();
    const writingDrawer = page.getByRole('dialog', { name: '提示与讲解' });
    await expect(writingDrawer).toBeVisible();
    await writingDrawer.getByRole('button', { name: '看一步提示（0/3）' }).click();
    await expect(writingDrawer.getByRole('button', { name: '看一步提示（1/3）' })).toBeVisible();
    await writingDrawer.getByRole('button', { name: '关闭' }).click();
    await expect(writingDrawer).toBeHidden();

    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    // Draw one stroke using mouse/pointer events (default mode is touch_and_mouse + writing 落笔)
    await page.mouse.move(box!.x + 60, box!.y + 80);
    await page.mouse.down();
    await page.mouse.move(box!.x + 180, box!.y + 110, { steps: 6 });
    await page.mouse.up();
    await acceptPracticeInkConsentIfPrompted(page);
    await expect(page.getByText(/已存 1 笔/)).toBeVisible();

    await page.getByTitle('撤销', { exact: true }).click();
    await page.getByRole('button', { name: '加页', exact: true }).click();
    await expect(page.getByText(/第 2\/2 页 · 已存 0 笔/)).toBeVisible();
    await expect(writingSheet).toHaveAttribute('data-paper-line-spacing', '38');
    await expect(page.getByTitle('重做', { exact: true })).toBeDisabled();
    await page.getByRole('button', { name: '第 1 页', exact: true }).click();
    await page.getByTitle('重做', { exact: true }).click();
    await expect(page.getByText(/第 1\/2 页 · 已存 1 笔/)).toBeVisible();

    // Handwriting submit opens a bottom confirmation layer; text is entered by the user, never fabricated.
    await page.getByRole('button', { name: '提交批改', exact: true }).click();
    const confirmDialog = page.getByRole('dialog', { name: '确认提交文本' });
    await expect(confirmDialog).toBeVisible();
    const confirmText = confirmDialog.locator('textarea');
    await expect(confirmText).toHaveValue('');
    await expect(confirmText).toHaveAttribute('placeholder', /请对照手写稿/);
    await expect(page.locator('[data-paper-readonly]')).toHaveCount(0);
    await confirmText.fill('Custom bridge draft v1.');
    await expect(confirmDialog.getByRole('button', { name: '确认并提交', exact: true })).toBeEnabled();
    await confirmDialog.getByRole('button', { name: '确认并提交', exact: true }).click();
    await expect(confirmDialog).toBeHidden();
    await expect(page.locator('[data-paper-readonly]')).toBeVisible();
    await expect(page.getByRole('button', { name: '提交批改', exact: true })).toHaveCount(0);
    const firstDraft = page.locator('textarea').first();
    await expect(firstDraft).toHaveValue('Custom bridge draft v1.');
    await expect(firstDraft).toBeDisabled();
    await page.getByRole('button', { name: '查看评阅', exact: true }).click();
    const reviewDrawer = page.getByRole('dialog', { name: '初稿评阅' });
    await expect(reviewDrawer).toBeVisible();
    await expect(reviewDrawer.getByText('初稿评阅反馈')).toBeVisible();
    await reviewDrawer.getByRole('button', { name: '关闭' }).click();
    await expect(reviewDrawer).toBeHidden();
    const secondDraft = page.getByRole('textbox', { name: '二稿订正文本' });
    await expect(secondDraft).toBeVisible();
    await expect(page.getByRole('button', { name: '落笔', exact: true })).toBeDisabled();
    await expect(page.getByTitle('撤销', { exact: true })).toBeDisabled();
    await expect(page.getByTitle('清空本页', { exact: true })).toBeDisabled();

    // Reload page -> custom first draft, frozen state, strokes, eval & second-draft area MUST all restore!
    await page.reload();
    await selectDemoWritingMode(page);
    await expect(page.getByText(/已存 1 笔/)).toBeVisible();
    await expect(page.locator('[data-paper-readonly]')).toBeVisible();
    await expect(firstDraft).toHaveValue('Custom bridge draft v1.');
    await expect(firstDraft).toBeDisabled();
    await page.getByRole('button', { name: '查看评阅', exact: true }).click();
    const restoredReviewDrawer = page.getByRole('dialog', { name: '初稿评阅' });
    await expect(restoredReviewDrawer.getByText('初稿评阅反馈')).toBeVisible();
    await restoredReviewDrawer.getByRole('button', { name: '关闭' }).click();
    await expect(restoredReviewDrawer).toBeHidden();
    await expect(secondDraft).toBeVisible();

    // Submit independent second draft & verify persistence across a second reload
    await secondDraft.fill('The bridge was built last year. Many people cross it every day.');
    const secondReview = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/tutor/review-draft') &&
        r.request().method() === 'POST' &&
        (r.request().postData() ?? '').includes('"draftStage":"second"'),
    );
    await page.getByRole('button', { name: '提交二稿复核' }).click();
    expect((await secondReview).ok()).toBeTruthy();
    await expect(page.getByText('二稿复核结果')).toBeVisible();

    await page.reload();
    await selectDemoWritingMode(page);
    await expect(firstDraft).toHaveValue('Custom bridge draft v1.');
    await expect(secondDraft).toHaveValue('The bridge was built last year. Many people cross it every day.');
    await expect(page.getByText('二稿复核结果')).toBeVisible();
  });

  test('T01: word_bank per-slot hint advances only the active slot without lighting up siblings', async ({ page }) => {
    await page.goto('/slots?demo');
    const slotSelect = page.locator('select').first();
    await expect(slotSelect.locator('option[value="word_bank"]')).toHaveCount(1);
    await expect(slotSelect.locator('option[value="CET4-2025-12-1"]')).toHaveCount(1, { timeout: 6000 });
    await expect(slotSelect).toHaveValue('CET4-2025-12-1');
    await slotSelect.selectOption('word_bank');
    await expect(page.getByRole('button', { name: '第 26 题', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '第 26 题提示', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '核对本组', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '第 26 题提示', exact: true }).click();

    await page.getByRole('button', { name: '下一步提示' }).click();
    await expect(page.getByText('提示层 1/3')).toBeVisible();

    // Switch to sibling wb-27 -> must stay at 0/3
    await page.getByRole('button', { name: '第 27 题', exact: true }).click();
    await expect(page.getByText('当前焦点：第 27 题')).toBeVisible();
    await expect(page.getByText('提示层 0/3')).toBeVisible();
  });

  test('R12 Slots: paper-style A–O word bank on top (3 columns), inline blanks fill/advance/toggle, used words strike, whole check gives per-blank parse and passage/bank lookup with vocab save works', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1200, height: 900 });
    await page.goto('/slots');
    const bank = page.locator('.paper-bank--stacked');
    await expect(bank).toBeVisible({ timeout: 8000 });
    await expect(bank.locator('.paper-word')).toHaveCount(15);
    const bankBox = await bank.locator('.paper-bank-side').boundingBox();
    const passageBox = await bank.locator('.paper-bank-passage').boundingBox();
    expect(bankBox).not.toBeNull();
    expect(passageBox).not.toBeNull();
    expect(bankBox!.y).toBeLessThan(passageBox!.y);
    const columnCount = await bank
      .locator('.paper-word-bank')
      .evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').filter(Boolean).length);
    expect(columnCount).toBe(3);

    const blank26 = bank.getByRole('button', { name: '第 26 题', exact: true });
    const blank27 = bank.getByRole('button', { name: '第 27 题', exact: true });
    await expect(blank26).toContainText('___26___');
    await blank26.click();
    await expect(page.locator('[data-slot-current]')).toContainText('第 26 题');

    const entryA = bank.locator('.paper-word[data-word-key="A"]');
    const entryB = bank.locator('.paper-word[data-word-key="B"]');
    const keyA = (await entryA.getAttribute('data-word-key'))!;
    const textA = (await entryA.locator('.paper-word-label').innerText()).trim();
    const textB = (await entryB.locator('.paper-word-label').innerText()).trim();

    // Fill active blank, strike the used bank word, and auto-advance to the next empty blank.
    await entryA.locator('.paper-word-choose').click();
    await expect(blank26).toContainText(`${keyA}) ${textA}`);
    await expect(entryA).toHaveClass(/is-used/);
    await expect(entryA.locator('.paper-word-label')).toHaveCSS('position', 'relative');
    await expect(page.locator('[data-slot-current]')).toContainText('第 27 题');

    // Tapping the same word again in its blank withdraws it.
    await blank26.click();
    await entryA.locator('.paper-word-choose').click();
    await expect(blank26).toContainText('___26___');
    await expect(entryA).not.toHaveClass(/is-used/);

    // Refill 26 and fill 27 from the bank.
    await entryA.locator('.paper-word-choose').click();
    await entryB.locator('.paper-word-choose').click();
    await expect(blank26).toContainText(`${keyA}) ${textA}`);
    await expect(blank27).toContainText(`B) ${textB}`);
    await expect(entryA).toHaveClass(/is-used/);
    await expect(entryB).toHaveClass(/is-used/);
    await expect(page.locator('[data-slot-current]')).toContainText('第 28 题');

    // Bank word lookup reuses VocabPopover.
    await entryA.locator('.paper-word-lookup').click();
    const popover = page.getByRole('dialog', { name: '单词释义' });
    await expect(popover).toBeVisible();
    await expect(popover).toContainText(textA);
    await popover.getByRole('button', { name: '加入单词本' }).click();
    await expect(popover.getByRole('button', { name: '已收藏' })).toBeVisible();
    await popover.getByRole('button', { name: '收起' }).click();
    await expect(popover).toBeHidden();

    // Passage word lookup on the inline tokenized word.
    const passageWord = bank.locator('.paper-bank-passage [data-word]').filter({ hasText: /^maximize$/ }).first();
    await expect(passageWord).toBeVisible();
    await passageWord.click();
    await expect(popover).toBeVisible();
    await expect(popover).toContainText(/maximize/i);
    await popover.getByRole('button', { name: '收起' }).click();
    await expect(popover).toBeHidden();

    // Whole-passage check locks filling while keeping blanks focusable for per-blank analysis.
    const checked = page.waitForResponse(
      (r) => r.url().includes('/slots/check') && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: '核对本组', exact: true }).click();
    expect((await checked).ok()).toBeTruthy();
    await expect(page.getByRole('button', { name: /^对 \d+\/10 · 解析$/ })).toBeVisible();
    await expect(bank.locator('.paper-word-choose').first()).toBeDisabled();
    await expect(page.locator('[data-slot-current]')).toContainText('第 28 题');

    await blank27.click();
    const drawer = page.getByRole('dialog', { name: '提示与讲解' });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('第 27 题 · 解析');
    await expect(drawer.locator('.slot-result-row')).toHaveCount(10);
    await drawer.locator('.slot-result-row', { hasText: '第 28 题' }).click();
    await expect(drawer).toContainText('第 28 题 · 解析');
    await closePaperDrawer(page);
    await expect(drawer).toBeHidden();
  });

  test('E01 & E05 + Day 3.5 #1: 500ms delayed PATCH /card completes before submit with zero essay loss and zero 409', async ({
    page,
  }) => {
    const patchStatuses: number[] = [];
    await page.route('**/api/exam/attempts/*/card', async (route) => {
      await new Promise((r) => setTimeout(r, 500));
      const resp = await route.fetch();
      patchStatuses.push(resp.status());
      await route.fulfill({ response: resp });
    });

    await startOfficialExam(page, 'CET4', { debug: true, timeScale: 300 });

    await expect(page.getByText('辅助功能已锁定')).toBeVisible();
    // Wait for PRE_CHECK -> WRITING: Card 1 writing opens, second-half sections stay out of the booklet.
    const essayArea = page.locator('textarea').first();
    await expect(essayArea).toBeEnabled({ timeout: 8000 });
    await expect(page.getByRole('navigation', { name: '试卷分区' }).getByRole('button')).toHaveCount(1);
    await expect(page.getByText('翻译文本草稿')).toHaveCount(0);
    await expect(page.getByText('仔细阅读')).toHaveCount(0);

    // Type essay and IMMEDIATELY click submit without waiting or manually blurring
    await essayArea.fill('Delayed save essay must survive submit.');
    await page.getByRole('button', { name: '确认交卷' }).click();

    // Snapshot MUST preserve the essay text and have ZERO 409 card-save failures
    await expect(page.locator('[data-snapshot^="snap-"]')).toBeVisible({ timeout: 8000 });
    await expect(page.getByText(/已提交 1 项/)).toBeVisible();
    await expect(page.getByText(/写作：Delayed save essay must survive submit\./)).toBeVisible();
    await expect(page.locator('textarea:not([disabled])')).toHaveCount(0);
    await expect(page.locator('[data-paper-readonly]')).toBeVisible();
    await expect(page.getByRole('button', { name: '确认交卷' })).toHaveCount(0);
    expect(patchStatuses.length).toBeGreaterThanOrEqual(1);
    expect(patchStatuses.every((s) => s === 200)).toBe(true);
  });

  test('E04 + Day 3.5 #4: reload restores active exam, answers & PAGE_RELOAD anomaly; second tab is strictly read-only', async ({
    page,
    context,
  }) => {
    await startOfficialExam(page, 'CET4', { debug: true, timeScale: 300 });

    const essayArea = page.locator('textarea').first();
    await expect(essayArea).toBeEnabled({ timeout: 8000 });
    await essayArea.fill('Essay persisted across reload.');
    await essayArea.blur();
    // Wait briefly for save to land on server
    await page.waitForTimeout(300);

    // Reload same tab -> active exam + saved essay MUST restore, and PAGE_RELOAD anomaly recorded!
    await page.reload();
    await expect(page.getByText(/恢复进行中的模考/)).toBeVisible({ timeout: 8000 });
    await expect(page.locator('textarea').first()).toHaveValue('Essay persisted across reload.');

    // Open a second tab in the same BrowserContext -> MUST enter read-only mode and block edits/submit!
    const secondTab = await context.newPage();
    await secondTab.goto('/exam');
    await expect(secondTab.getByText(/当前页只读/)).toBeVisible({ timeout: 8000 });
    await expect(secondTab.locator('textarea').first()).toBeDisabled();
    await expect(secondTab.getByRole('button', { name: '确认交卷' })).toBeDisabled();
    await secondTab.close();

    // Submit on owner tab -> frozen snapshot shows PAGE_RELOAD anomaly & preserves essay!
    await page.getByRole('button', { name: '确认交卷' }).click();
    await expect(page.locator('[data-snapshot^="snap-"]')).toBeVisible({ timeout: 8000 });
    await expect(page.locator('[data-anomaly="PAGE_RELOAD"]')).toBeVisible();
    await expect(page.getByText(/写作：Essay persisted across reload\./)).toBeVisible();
  });

  test('Day 4 #2 (E05): HTTP 503 on objective save retains unsynced answer, blocks empty submit, and recovers on retry', async ({
    page,
  }) => {
    let failSaves = true;
    await page.route('**/api/exam/attempts/*/card', async (route) => {
      if (failSaves) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'SERVICE_UNAVAILABLE', message: '模拟服务端临时不可用' }),
        });
      } else {
        await route.continue();
      }
    });

    await startOfficialExam(page, 'NETEM1', { reserved: true });
    // NETEM1 FREE_EXAM opens objective options immediately
    await expect(page.getByText('答题卡 2 · 阅读与翻译')).toBeVisible();

    // Click option A on task-r1 while server returns 503
    const r1Row = page.getByRole('group', { name: '第 3 题' });
    await r1Row.getByRole('button', { name: 'A', exact: true }).click();

    // Retry banner MUST appear and manual submit MUST be blocked from creating an empty snapshot!
    await expect(page.getByRole('button', { name: /重试同步未保存作答（1）/ })).toBeVisible({ timeout: 6000 });
    await page.getByRole('button', { name: '确认交卷' }).click();
    await expect(page.getByText(/已阻止空卷交卷/)).toBeVisible({ timeout: 6000 });
    await expect(page.locator('[data-snapshot^="snap-"]')).toHaveCount(0);

    // Day 5 #2-2: RELOAD PAGE while 503 is STILL active -> IndexedDB MUST restore unsynced task-r1: A and retry banner!
    await page.reload();
    await expect(page.getByRole('button', { name: /重试同步未保存作答（1）/ })).toBeVisible({ timeout: 8000 });

    // Recover server -> retry sync -> submit succeeds with task-r1: A preserved!
    failSaves = false;
    await page.getByRole('button', { name: /重试同步未保存作答（1）/ }).click();
    await expect(page.getByRole('button', { name: /重试同步未保存作答/ })).toHaveCount(0, { timeout: 6000 });

    await page.getByRole('button', { name: '确认交卷' }).click();
    await expect(page.locator('[data-snapshot^="snap-"]')).toBeVisible({ timeout: 8000 });
    await expect(page.getByText(/已提交 1 项/)).toBeVisible();
    await expect(page.getByText('阅读 1：A')).toBeVisible();
  });

  test('Day 4 #3 (E05): accelerated deadline edit old->latest with 750ms save delay freezes latest & marks SAVE_DELAYED_AT_DEADLINE', async ({
    page,
  }) => {
    // Accelerate NETEM1 create request to 3600x (180m = 3.0s real time) so deadline triggers cleanly in browser
    await page.route('**/api/exam/attempts', async (route) => {
      if (route.request().method() === 'POST') {
        const postData = JSON.parse(route.request().postData() || '{}');
        postData.timeScale = 3600;
        await route.continue({ postData: JSON.stringify(postData) });
      } else {
        await route.continue();
      }
    });

    let delayCardPatchMs = 0;
    await page.route('**/api/exam/attempts/*/card', async (route) => {
      if (delayCardPatchMs > 0) {
        await new Promise((r) => setTimeout(r, delayCardPatchMs));
      }
      await route.continue();
    });

    const createResPromise = page.waitForResponse(
      (r) => r.url().includes('/api/exam/attempts') && r.request().method() === 'POST',
    );
    await startOfficialExam(page, 'NETEM1', { reserved: true });
    const createBody = (await (await createResPromise).json()) as { examEndRealMs: number };

    const essayArea = page.locator('textarea').first();
    await expect(essayArea).toBeEnabled({ timeout: 5000 });

    // Save `old` cleanly first
    await essayArea.fill('old');
    await essayArea.blur();
    await page.waitForTimeout(250);

    // Wait deterministically until ~350ms before exact examEndRealMs, arm 750ms delay, and change old -> latest!
    const waitMs = Math.max(0, createBody.examEndRealMs - Date.now() - 350);
    if (waitMs > 0) await page.waitForTimeout(waitMs);
    delayCardPatchMs = 750;
    await essayArea.fill('latest');
    await essayArea.blur();

    // Auto-submit MUST complete promptly, freeze `latest` (NOT `old`!), and record SAVE_DELAYED_AT_DEADLINE (NOT strict completion!)
    await expect(page.locator('[data-snapshot^="snap-"]')).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('写作：latest')).toBeVisible();
    await expect(page.locator('[data-anomaly="SAVE_DELAYED_AT_DEADLINE"]')).toBeVisible();
    await expect(page.getByText(/含 \d+ 条异常中断记录/)).toBeVisible();
    await expect(page.locator('[data-snapshot^="snap-"]')).toHaveText('已交卷');
  });

  test('R12 writing: photo assist camera opens the authorized Vision confirm layer and diff reuses shared content', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1200, height: 900 });
    await page.goto('/writing?demo');
    await selectDemoWritingMode(page);
    const photoBtn = page.getByRole('button', { name: '拍照辅助', exact: true });
    await expect(photoBtn).toBeVisible();
    await expect(photoBtn.locator('svg')).toHaveCount(1);
    await photoBtn.click();
    const confirmDialog = page.getByRole('dialog', { name: '确认提交文本' });
    await expect(confirmDialog).toBeVisible();
    // Photo Vision still lives behind explicit consent; no auto-recognition or request on open.
    await expect(confirmDialog.locator('[data-vision-assist] [data-private-upload-input]')).toHaveCount(1);
    await expect(confirmDialog.locator('[data-vision-draft-text]')).toHaveCount(0);
    // Handwriting confirm submits the manually entered text and shows the shared diff content afterwards.
    await confirmDialog.locator('textarea').fill('Custom bridge draft v2.');
    await confirmDialog.getByRole('button', { name: '确认并提交', exact: true }).click();
    await expect(confirmDialog).toBeHidden();
    await page.locator('[data-writing-diff-toggle]').click();
    const diff = page.locator('.writing-revision [data-writing-diff]');
    await expect(diff).toBeVisible();
    await expect(diff.locator('[data-writing-diff-content]')).toHaveCount(1);
    await expect(diff.locator('[data-writing-diff-item]').first()).toBeVisible();
    await expect(diff.locator('[data-writing-diff-item] [data-writing-accept]')).toHaveCount(0);
  });

  test('Day 4 Mainline: official 2025 CET4-2025-12-1-0W essay renders real directions and persists frozen draft across reload', async ({
    page,
  }) => {
    const created = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/attempts') &&
        r.request().method() === 'POST' &&
        (r.request().postData() ?? '').includes('"paperId":"CET4-2025-12-1"'),
    );
    await page.goto('/writing');
    const modeSelect = page.locator('select').first();
    await expect(modeSelect.locator('option[value="CET4-2025-12-1-0W"]')).toHaveCount(1, { timeout: 6000 });
    await expect(modeSelect).toHaveValue('CET4-2025-12-1-0W');
    await modeSelect.selectOption('CET4-2025-12-1-0W');
    await created;

    await expect(page.getByText(/Suppose the student union of your university is collecting opinions/)).toBeVisible();
    const essaySheet = page.locator('[data-paper-surface]').first();
    await expect(essaySheet).toHaveAttribute('data-paper-line-spacing', '36');
    await expect(essaySheet.locator('.paper-page__lines')).toHaveCount(1);
    await expect(page.locator('textarea')).toHaveCount(0);

    // Keyboard mode remains available alongside the handwriting paper.
    await page.getByRole('button', { name: '键盘输入', exact: true }).click();
    const essayDraft = page.locator('textarea').first();
    await expect(essayDraft).toHaveValue('');
    await essayDraft.fill('Official 2025 essay custom draft.');
    await page.getByRole('button', { name: '提交初稿评阅' }).click();
    await expect(essayDraft).toBeDisabled();

    await page.reload();
    await expect(modeSelect.locator('option[value="CET4-2025-12-1-0W"]')).toHaveCount(1, { timeout: 6000 });
    await modeSelect.selectOption('CET4-2025-12-1-0W');
    await expect(page.locator('textarea').first()).toHaveValue('Official 2025 essay custom draft.');
    await expect(page.locator('textarea').first()).toBeDisabled();
  });

  test('P-05: writing/translation fixed-px ruled paper fills tablet portrait, uses 36/38 line spacing, keeps keyboard mode and honest handwrite confirmation', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 800, height: 1280 });
    await page.goto('/writing?demo');
    await selectDemoWritingMode(page);
    const sheet = page.locator('[data-paper-surface]').first();
    await expect(sheet).toBeVisible();
    await expect(sheet).toHaveAttribute('data-paper-line-spacing', '38');
    await expect(sheet.locator('.paper-page__lines')).toHaveCount(1);

    const readPaperMetrics = async () =>
      sheet.evaluate((el) => {
        const root = el.closest('.paper-page') as HTMLElement;
        const rootStyle = getComputedStyle(root);
        const box = el.getBoundingClientRect();
        return {
          lines: Number.parseFloat(rootStyle.getPropertyValue('--paper-lines')),
          spacing: Number.parseFloat(rootStyle.getPropertyValue('--paper-line-spacing')),
          sheetHeight: box.height,
          sheetTop: box.top,
          sheetBottom: box.bottom,
        };
      });

    await expect
      .poll(async () => {
        const metrics = await readPaperMetrics();
        return (
          metrics.spacing === 38 &&
          metrics.lines >= 14 &&
          Math.abs(metrics.sheetHeight - (metrics.lines * metrics.spacing + 52)) <= 2
        );
      })
      .toBe(true);
    const portrait = await readPaperMetrics();
    const vp = page.viewportSize()!;
    expect(portrait.sheetHeight).toBeGreaterThan(600);
    expect(portrait.sheetTop).toBeGreaterThanOrEqual(0);
    expect(portrait.sheetBottom).toBeLessThanOrEqual(vp.height + 2);

    // Auxiliary actions are SVG icon buttons while preserving accessible names.
    for (const name of ['提示', '收起题干', '提示与讲解', '新建练习']) {
      const button = page.getByRole('button', { name, exact: true });
      await expect(button).toBeVisible();
      await expect(button.locator('svg')).toHaveCount(1);
    }
    // Collapsing the prompt frees height without altering the fixed-px rules.
    await page.getByRole('button', { name: '收起题干', exact: true }).click();
    await expect(page.locator('.writing-prompt')).toHaveClass(/is-collapsed/);
    await expect(page.getByRole('button', { name: '展开题干', exact: true })).toBeVisible();
    await expect(sheet).toHaveAttribute('data-paper-line-spacing', '38');

    // Translation -> essay switches fixed line spacing from 38px to 36px; rotation keeps line-unit paper intact.
    const modeSelect = page.locator('select').first();
    await modeSelect.selectOption('cet_essay');
    await expect(sheet).toHaveAttribute('data-paper-line-spacing', '36');
    await expect
      .poll(async () => {
        const metrics = await readPaperMetrics();
        return (
          metrics.spacing === 36 &&
          metrics.lines >= 14 &&
          Math.abs(metrics.sheetHeight - (metrics.lines * metrics.spacing + 52)) <= 2
        );
      })
      .toBe(true);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect
      .poll(async () => {
        const metrics = await readPaperMetrics();
        return (
          metrics.spacing === 36 &&
          metrics.lines >= 14 &&
          metrics.sheetHeight > 500 &&
          Math.abs(metrics.sheetHeight - (metrics.lines * metrics.spacing + 52)) <= 2
        );
      })
      .toBe(true);

    // Keyboard mode stays available and reuses the same draft; handwrite confirmation never fakes recognized text.
    const handwriteConfirm = page.getByRole('button', { name: '提交批改', exact: true });
    await expect(handwriteConfirm).toBeVisible();
    await handwriteConfirm.click();
    const confirmDialog = page.getByRole('dialog', { name: '确认提交文本' });
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog.locator('textarea')).toHaveValue('');
    await confirmDialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(confirmDialog).toBeHidden();

    await page.getByRole('button', { name: '键盘输入', exact: true }).click();
    const keyboardDraft = page.locator('textarea').first();
    await expect(keyboardDraft).toBeVisible();
    await expect(keyboardDraft).toBeEnabled();
    await keyboardDraft.fill('Keyboard draft stays available.');
    await expect(page.getByRole('button', { name: '提交初稿评阅', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '平板手写纸', exact: true }).click();
    await handwriteConfirm.click();
    await expect(confirmDialog.locator('textarea')).toHaveValue('Keyboard draft stays available.');
  });

  test('Day 5 + Day 6 Official Bank UI: real CET4-2025-12-1 reading, non-leaking word bank + attempt diagnosis, isolated translation grading & dynamic disabled listening/exam', async ({
    page,
  }) => {
    // 1. Official Reading: Paragraph Match (36-45) & Careful Reading (C1 Q46 check)
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/matching');
    const readSel = page.locator('select[aria-label="选择阅读材料"]');
    await expect(readSel.locator('option[value="CET4-2025-12-1|CET4-2025-12-1-B"]')).toHaveCount(1, { timeout: 6000 });
    await readSel.selectOption('CET4-2025-12-1|CET4-2025-12-1-B');
    const matchRoot = page.locator('.match-shell[data-reading-mode="matching"]');
    await expect(matchRoot).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole('button', { name: '题表', exact: true })).toHaveCount(0);
    await expect(page.getByText('快速跳段')).toHaveCount(0);
    await expect(page.locator('.match-index-btn')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /选为第/ })).toHaveCount(0);
    // Dynamic pagination spreads paragraphs/questions over pages; walk pages to the real sentence.
    const bikeSentence = page
      .getByText(/An increasing amount of data indicates that installing bike lanes/)
      .first();
    const matchNext = page.getByTestId('match-next-page');
    for (let guard = 0; guard < 12; guard += 1) {
      if (await bikeSentence.isVisible().catch(() => false)) break;
      if (await matchNext.isDisabled()) break;
      const before = await matchRoot.getAttribute('data-match-page-index');
      await matchNext.click();
      await expect(matchRoot).not.toHaveAttribute('data-match-page-index', before ?? '0');
    }
    await expect(bikeSentence).toBeVisible();
    await page.goto('/practice');
    const sheet = page.locator('[data-paper-surface]');
    const carefulRoot = page.locator('.reading-shell [data-reading-mode="careful"]');
    await expect(carefulRoot).toHaveAttribute('data-reading-layout', 'continuous');

    for (const passage of ['C2', 'C1']) {
      await readSel.selectOption(`CET4-2025-12-1|CET4-2025-12-1-${passage}`);
      const first = passage === 'C2' ? 51 : 46;
      await expect(sheet.getByRole('button', { name: `第 ${first} 题`, exact: true })).toBeVisible();
      await expect(sheet.locator('[data-item]')).toHaveCount(5);
      // Continuous true-paper flow: no forced pager; the five questions follow the passage in the same sheet.
      await expect(page.getByRole('button', { name: '下一页', exact: true })).toHaveCount(0);
      const continuousOrder = await sheet.evaluate((el) => {
        const paragraph = el.querySelector('[data-paragraph-id]');
        const question = el.querySelector('[data-item]');
        return Boolean(
          paragraph &&
            question &&
            (paragraph.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING),
        );
      });
      expect(continuousOrder).toBe(true);
    }
    await expect(sheet.getByText(/All living organisms on Earth are exposed to a 24-hour day-night cycle/)).toBeVisible();
    const questions = sheet.locator('[data-item]');
    await expect(questions).toHaveCount(5);
    for (let i = 0; i < 5; i++) {
      const group = questions.nth(i);
      let keyTrigger = group.locator('[data-option="A"] [data-option-trigger]');
      if ((await keyTrigger.count()) === 0) {
        await group.getByRole('button', { name: '展开选项' }).click();
        keyTrigger = group.locator('[data-option="A"] [data-option-trigger]');
      }
      // Finger lookup lives on the option text; selection happens on the option-key label.
      await keyTrigger.first().click();
      await expect(group.locator('[data-option="A"]').first()).toHaveAttribute('aria-pressed', 'true');
    }
    const checked = page.waitForResponse(
      (r) => r.url().endsWith('/reading/check') && r.request().method() === 'POST',
    );
    await page.getByRole('button', { name: '核对整篇' }).click();
    expect((await checked).ok()).toBeTruthy();
    await expect(sheet.locator('[data-question-id][data-checked="true"]')).toHaveCount(5);
    await sheet.locator('[data-question-id]').first().getByRole('button', { name: '解析', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '提示与讲解' })).toBeVisible();
    await expect(page.getByText(/依据位置：/)).toBeVisible({ timeout: 5000 });
    await expect(page.getByText('阅读讲解与追问')).toBeVisible();

    // 2. Official Word Bank (Q26-Q35): real attempt_slot diagnosis (no answer leak at L0); fixed N02 demo restricted to fixture mode
    await page.goto('/slots');
    const slotSel = page.locator('select').first();
    await expect(slotSel.locator('option[value="CET4-2025-12-1"]')).toHaveCount(1, { timeout: 6000 });
    await expect(slotSel).toHaveValue('CET4-2025-12-1');
    await slotSel.selectOption('CET4-2025-12-1');
    await expect(page.locator('.paper-bank-passage')).toContainText(/maximize their\s*___26___\s*of making the best decision/);
    await expect(page.getByRole('button', { name: '第 26 题提示', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '核对本组', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '第 26 题提示', exact: true }).click();
    await expect(page.getByRole('button', { name: /完形上下句逻辑诊断/ })).toHaveCount(0);
    await page.getByRole('button', { name: /诊断当前空位作答（第 26 题）/ }).click();
    await expect(page.getByText(/提示层 0\/3.*不透露答案词/)).toBeVisible();

    // Switch back to fixture mode to confirm regression N02 demo stays isolated there
    await page.goto('/slots?reserved');
    await expect(slotSel.locator('option[value="word_bank"]')).toHaveCount(1);
    await expect(slotSel).toHaveValue('CET4-2025-12-1');
    await slotSel.selectOption('word_bank');
    await page.getByRole('button', { name: '第 26 题提示', exact: true }).click();
    await page.getByRole('button', { name: /完形上下句逻辑诊断/ }).click();
    await expect(page.getByText(/结合上下文逻辑词「However」/)).toBeVisible();
    await closePaperDrawer(page);

    // 3. Official Translation (CET4-2025-12-1-0T 民营经济): isolated from bridge fixture
    await page.goto('/writing');
    const writeSel = page.locator('select').first();
    await expect(writeSel.locator('option[value="CET4-2025-12-1-0T"]')).toHaveCount(1, { timeout: 6000 });
    await expect(writeSel).toHaveValue('CET4-2025-12-1-0W');
    await expect(page.getByRole('button', { name: '提交批改', exact: true })).toBeVisible();
    await expect(page.locator('textarea')).toHaveCount(0);
    const translationCreated = page.waitForResponse(
      (r) =>
        r.url().endsWith('/api/attempts') &&
        r.request().method() === 'POST' &&
        (r.request().postData() ?? '').includes('"paperId":"CET4-2025-12-1"'),
    );
    await writeSel.selectOption('CET4-2025-12-1-0T');
    await translationCreated;
    const translationSheet = page.locator('[data-paper-surface]').first();
    await expect(translationSheet).toHaveAttribute('data-paper-line-spacing', '38');
    await expect(translationSheet.locator('.paper-page__lines')).toHaveCount(1);
    await page.getByRole('button', { name: '提交批改', exact: true }).click();
    const translationConfirm = page.getByRole('dialog', { name: '确认提交文本' });
    await expect(translationConfirm).toBeVisible();
    await expect(translationConfirm.getByText('提交文本（提交后不可改）')).toBeVisible();
    const translationConfirmText = translationConfirm.locator('textarea');
    // Official translation has no prefilled/stroke-recognized text: confirmation starts empty.
    await expect(translationConfirmText).toHaveValue('');
    await translationConfirmText.fill(
      'Since reform and opening-up, private economy has developed rapidly in China.',
    );
    await translationConfirm.getByRole('button', { name: '确认并提交', exact: true }).click();
    await expect(translationConfirm).toBeHidden();
    await expect(page.locator('textarea').first()).toHaveValue(
      'Since reform and opening-up, private economy has developed rapidly in China.',
    );
    await expect(page.locator('textarea').first()).toBeDisabled();
    await page.getByRole('button', { name: '查看评阅', exact: true }).click();
    const translationReview = page.getByRole('dialog', { name: '初稿评阅' });
    await expect(translationReview).toBeVisible();
    await expect(translationReview.getByText('初稿评阅反馈')).toBeVisible();
    await translationReview.getByRole('button', { name: '关闭' }).click();
    await expect(translationReview).toBeHidden();
    await expect(page.locator('body')).toContainText('民营经济');
    await expect(page.locator('body')).not.toContainText('Many people cross it every day');
    await expect(page.locator('body')).not.toContainText('现在每天有许多人经过');

    // Reviewed questions with automatically aligned cues are practice-only.
    await page.goto('/listening');
    await expect(page.locator('[data-paper-surface] [data-item]')).toHaveCount(7);
    await page.goto('/exam');
    // R12 personal mock: reliably complete 2025 CET4 papers are selectable instead of only a formal-publish gate.
    const examSelect = page.locator('select').first();
    const examOpt = examSelect.locator('option[value="CET4-2025-12-1"]');
    await expect(examOpt).toHaveCount(1, { timeout: 6000 });
    await expect(examOpt).toBeEnabled();
    await expect(page.getByText('考中禁用 AI 与查词')).toBeVisible();
  });
});
