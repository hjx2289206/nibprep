import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import {
  PAPER,
  choosePaperOption,
  closePaperDrawer,
  startInMemoryBackend,
} from './helpers.js';

const READING_VALUES = {
  paragraphMatch: `${PAPER}|${PAPER}-B`,
  passage1: `${PAPER}|${PAPER}-C1`,
  passage2: `${PAPER}|${PAPER}-C2`,
  matchFixture: 'FIXTURE-CET4-MATCH-DEMO',
  readingFixture: 'FIXTURE-CET4-READING-DEMO',
} as const;

interface QuestionSpec {
  itemId: string;
  printedNo: number;
  initialAnswer: string;
  correctAnswer: string;
}

interface ReadingParaphraseBody {
  phrase: string;
  equivalent: string;
  note: string;
}

interface ReadingRevealedBody {
  answer: string;
  evidenceLocationLabel: string;
  evidenceSentenceIds: string[];
  evidenceExcerpt: string;
  optionsAnalysis: Array<{ key: string; text: string; analysisZh?: string }>;
  reviewedExplanationZh: string;
}

interface ReadingHintBody {
  hintLevel: number;
  maxHintLevel?: number;
  paraphrases?: ReadingParaphraseBody[];
  revealed?: ReadingRevealedBody;
}

interface ReadingCheckResultBody {
  itemId: string;
  selectedAnswer?: string;
  correctAnswer?: string;
  isCorrect?: boolean;
  firstAidType?: string;
  countedAsIndependent?: boolean;
  frozen?: boolean;
  alreadyChecked?: boolean;
  correctionAnswer?: string | null;
  hint?: ReadingHintBody;
}

interface ReadingHintResponseBody {
  currentLevel: number;
  firstAidType?: string;
  preservedDraftAnswer?: string | null;
  hint: ReadingHintBody;
  checkResult?: ReadingCheckResultBody;
}

const C1_QUESTIONS: QuestionSpec[] = [
  { itemId: `${PAPER}-46`, printedNo: 46, initialAnswer: 'B', correctAnswer: 'A' },
  { itemId: `${PAPER}-47`, printedNo: 47, initialAnswer: 'C', correctAnswer: 'C' },
  { itemId: `${PAPER}-48`, printedNo: 48, initialAnswer: 'A', correctAnswer: 'A' },
  { itemId: `${PAPER}-49`, printedNo: 49, initialAnswer: 'B', correctAnswer: 'B' },
  { itemId: `${PAPER}-50`, printedNo: 50, initialAnswer: 'C', correctAnswer: 'C' },
];

function questionCard(page: Page, itemId: string): Locator {
  return page.locator(`.reading-paper-wrap [data-question-id="${itemId}"]`);
}

function dockButton(root: Locator, name: string): Locator {
  return root.locator('[data-match-dock]').getByRole('button', { name, exact: true });
}

async function answerCard(page: Page, question: QuestionSpec): Promise<void> {
  const card = questionCard(page, question.itemId);
  await expect(card).toBeVisible();
  const group = card.locator(`[data-item="${question.itemId}"]`);
  await choosePaperOption(group, question.initialAnswer);
  await expect(
    group.locator(`[data-option="${question.initialAnswer}"]`).first(),
  ).toHaveAttribute('aria-pressed', 'true');
}

async function advanceHintAtLevel(
  page: Page,
  button: Locator,
  expectedLevel: number,
): Promise<ReadingHintResponseBody> {
  const responsePromise = page.waitForResponse((response) => {
    if (response.request().method() !== 'POST') return false;
    if (!new URL(response.url()).pathname.endsWith('/hint')) return false;
    try {
      const payload = response.request().postDataJSON() as { expectedLevel?: number };
      return payload.expectedLevel === expectedLevel;
    } catch {
      return false;
    }
  });
  await button.click();
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  return (await response.json()) as ReadingHintResponseBody;
}

async function clickWholeCheck(page: Page): Promise<void> {
  const checked = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname.endsWith('/reading/check'),
  );
  await page.getByRole('button', { name: '核对整篇', exact: true }).click();
  const response = await checked;
  expect(response.status()).toBe(200);
}

async function createdAttemptAfter(page: Page, action: () => Promise<void>): Promise<string> {
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/attempts',
  );
  await action();
  const response = await created;
  expect(response.status()).toBe(201);
  const body: unknown = await response.json();
  if (!body || typeof body !== 'object' || !('attemptId' in body)) {
    throw new Error('POST /api/attempts did not return an attemptId');
  }
  if (typeof body.attemptId !== 'string' || body.attemptId.length === 0) {
    throw new Error('POST /api/attempts returned an invalid attemptId');
  }
  return body.attemptId;
}

test('matching entry: dynamic block pagination fills the paper, whole-passage label strikes are reversible, and the single-question dock answers without old jump/dim/pick controls', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 800, height: 1280 });
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/matching');
    const select = page.locator('select[aria-label="选择阅读材料"]');
    await expect(select.locator(`option[value="${READING_VALUES.paragraphMatch}"]`)).toHaveCount(1, {
      timeout: 7000,
    });
    await expect(select).toHaveValue(READING_VALUES.paragraphMatch);
    await expect(select.locator(`option[value="${READING_VALUES.passage1}"]`)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: '段落匹配', exact: true })).toBeVisible();

    const root = page.locator('.reading-shell [data-reading-mode="matching"]');
    await expect(root).toBeVisible({ timeout: 7000 });
    await expect(root).toHaveAttribute('data-match-pages-ready', 'true');
    const paper = root.locator('.match-paper');
    await expect(paper).toBeVisible();
    await expect(paper).toHaveAttribute('data-match-page-index', '0');

    // Report 2: quick jump, dimming and "pick as Qxx" are gone; no separate question table page.
    await expect(root.locator('.match-index')).toHaveCount(0);
    await expect(root.getByText('快速跳段')).toHaveCount(0);
    await expect(root.locator('.passage-dim-button')).toHaveCount(0);
    await expect(root.locator('.passage-label-pick')).toHaveCount(0);
    await expect(root.locator('.passage-match-pick')).toHaveCount(0);
    await expect(root.locator('.match-question-table')).toHaveCount(0);
    await expect(dockButton(root, '题表')).toHaveCount(0);

    const dock = root.locator('[data-match-dock]');
    await expect(dock).toBeVisible();
    await expect(dock).toHaveCSS('position', 'fixed');
    await expect(dock.locator('.match-dock-no')).toHaveText('第 36 题');
    await expect(dock.locator('.match-dock-state')).toHaveText('未答');
    await expect(dock.locator('.match-dock-options')).toBeVisible();
    const totalPages = Number(await root.getAttribute('data-match-page-count'));
    expect(totalPages).toBeGreaterThan(1);
    await expect(dock.locator('.match-dock-page')).toHaveText(`1/${totalPages}`);
    await expect(dock.getByTestId('match-prev-page')).toBeDisabled();
    await expect(dock.getByTestId('match-next-page')).toBeEnabled();

    // Dynamic DOM packing: the first page holds more than the old fixed 4 paragraphs and fills the dock budget.
    const firstParagraphs = paper.locator('.passage-view [data-paragraph-id]');
    const firstCount = await firstParagraphs.count();
    expect(firstCount).toBeGreaterThanOrEqual(4);
    const fill = await page.evaluate(() => {
      const paperEl = document.querySelector<HTMLElement>('.match-paper');
      const dockEl = document.querySelector<HTMLElement>('[data-match-dock]');
      if (!paperEl || !dockEl) return { ratio: 0, overflowRatio: 0 };
      const blocks = paperEl.querySelectorAll<HTMLElement>('[data-match-block-id]');
      const last = blocks[blocks.length - 1];
      if (!last) return { ratio: 0, overflowRatio: 0 };
      const contentTop = paperEl.getBoundingClientRect().top;
      const available = dockEl.getBoundingClientRect().top - contentTop;
      const used = last.getBoundingClientRect().bottom - contentTop;
      return {
        ratio: available > 0 ? used / available : 0,
        overflowRatio: available > 0 ? (used - available) / available : 0,
      };
    });
    expect(fill.ratio).toBeGreaterThan(0.55);
    expect(fill.overflowRatio).toBeLessThanOrEqual(0.14);

    // Whole-passage shared strike: toggles one SVG slash on the label, never dims body text.
    const targetParagraph = firstParagraphs.first();
    const targetLabelButton = targetParagraph.locator('button[data-paragraph-label]');
    await expect(targetLabelButton).toBeVisible();
    const targetLabel = await targetLabelButton.getAttribute('data-paragraph-label');
    expect(targetLabel).toBeTruthy();
    const textColorBefore = await targetParagraph
      .locator('.passage-text')
      .evaluate((el) => getComputedStyle(el).color);
    await expect(targetLabelButton).toHaveAttribute('aria-pressed', 'false');
    await expect(targetLabelButton).toHaveAttribute('data-struck', 'false');
    await targetLabelButton.click();
    await expect(targetLabelButton).toHaveAttribute('aria-pressed', 'true');
    await expect(targetLabelButton).toHaveAttribute('data-struck', 'true');
    await expect(targetLabelButton.locator('[data-paragraph-strike]')).toBeVisible();
    const textColorAfter = await targetParagraph
      .locator('.passage-text')
      .evaluate((el) => getComputedStyle(el).color);
    expect(textColorAfter).toBe(textColorBefore);
    await expect(targetParagraph).not.toHaveClass(/para-dimmed/);

    // Collapse/expand changes the dock only: page count, page index and block layout stay put.
    const beforeBlocks = await paper
      .locator('[data-match-block-id]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-match-block-id')));
    await dock.getByRole('button', { name: '收起', exact: true }).click();
    await expect(dock).toHaveClass(/is-collapsed/);
    await expect(dock.locator('.match-dock-options')).toHaveCount(0);
    await page.waitForTimeout(160);
    await expect(root).toHaveAttribute('data-match-page-count', String(totalPages));
    await expect(root).toHaveAttribute('data-match-page-index', '0');
    await expect(paper).toHaveAttribute('data-match-page-index', '0');
    expect(
      await paper
        .locator('[data-match-block-id]')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-match-block-id'))),
    ).toEqual(beforeBlocks);
    await dock.getByRole('button', { name: '展开', exact: true }).click();
    await expect(dock.locator('.match-dock-options')).toBeVisible();

    const checkButton = dock.getByRole('button', { name: '核对整篇', exact: true });
    await expect(checkButton).toBeVisible();
    const checkBox = await checkButton.boundingBox();
    expect(checkBox).not.toBeNull();
    expect(checkBox!.x).toBeGreaterThan(400);
    expect(checkBox!.y).toBeGreaterThan(1050);

    // Answer Q36 with the first paragraph's label from the dock; the shared label gets a tiny superscript.
    const targetOption = dock.locator(`.match-dock-option[data-option="${targetLabel}"]`);
    await expect(targetOption).toHaveCount(1);
    const saved36 = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' &&
        new URL(response.url()).pathname.endsWith('/draft'),
    );
    await targetOption.click();
    expect((await saved36).ok()).toBeTruthy();
    await expect(dock.locator('.match-dock-state')).toHaveText(`已选 ${targetLabel}`);
    await expect(targetParagraph.locator('.paragraph-label__nos')).toContainText('36');

    // Reading unsure flag persists through the shared attempt-item-state endpoint.
    const dockFlag = dock.locator('[data-unsure-item]');
    await expect(dockFlag).toHaveAttribute('data-unsure', 'false');
    const unsureResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        /\/questions\/[^/]+\/unsure$/.test(new URL(response.url()).pathname),
    );
    await dockFlag.click();
    expect((await unsureResponse).ok()).toBeTruthy();
    await expect(dockFlag).toHaveAttribute('data-unsure', 'true');
    await expect(dockFlag).toHaveAttribute('aria-pressed', 'true');
    await expect(dockFlag).toHaveAccessibleName('取消存疑');

    // Evidence location from the question dock jumps to and highlights the source sentence.
    const dockHint = dock.locator('[data-hint-item]');
    const hintDrawer = page.getByRole('dialog', { name: '提示与讲解' });
    for (const level of ['1', '2', '3']) {
      const hintResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          /\/questions\/.+\/hint$/.test(new URL(response.url()).pathname),
      );
      await dockHint.click();
      expect((await hintResponse).ok()).toBeTruthy();
      await expect(dockHint).toHaveAttribute('data-hint-level', level);
      await expect(hintDrawer).toBeVisible();
      if (level !== '3') {
        await closePaperDrawer(page);
        await expect(hintDrawer).toBeHidden();
      }
    }
    await expect(hintDrawer).toBeVisible();
    await hintDrawer.getByText('点击跳到原文依据句').click();
    await expect(root.locator('.match-paper .evidence-sentence').first()).toBeVisible();
    await closePaperDrawer(page);
    await expect(hintDrawer).toBeHidden();

    // Move to Q37 with the icon arrow, answer with another paragraph, then step back to Q36.
    await dock.getByRole('button', { name: '下一题', exact: true }).click();
    await expect(dock.locator('.match-dock-no')).toHaveText('第 37 题');
    await expect(dock.locator('.match-dock-state')).toHaveText('未答');
    const secondOption = dock.locator('.match-dock-option').nth(1);
    const secondLetter = await secondOption.getAttribute('data-option');
    expect(secondLetter).toBeTruthy();
    const saved37 = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' &&
        new URL(response.url()).pathname.endsWith('/draft'),
    );
    await secondOption.click();
    expect((await saved37).ok()).toBeTruthy();
    await expect(dock.locator('.match-dock-state')).toHaveText(`已选 ${secondLetter}`);
    await dock.getByRole('button', { name: '上一题', exact: true }).click();
    await expect(dock.locator('.match-dock-no')).toHaveText('第 36 题');
    await expect(dock.locator('.match-dock-state')).toHaveText(`已选 ${targetLabel}`);

    // Number grid still lists all 10 questions.
    await dock.getByRole('button', { name: '题号一览', exact: true }).click();
    await expect(dock.getByRole('group', { name: '题号一览' })).toBeVisible();
    await expect(
      dock.getByRole('group', { name: '题号一览' }).locator('[data-grid-item]'),
    ).toHaveCount(10);
    await dock.getByRole('button', { name: '题号一览', exact: true }).click();

    // Step back to page 1: the shared strike persisted across pages; it is reversible.
    while (await dock.getByTestId('match-prev-page').isEnabled()) {
      await dock.getByTestId('match-prev-page').click();
    }
    await expect(root).toHaveAttribute('data-match-page-index', '0');
    const persistedLabel = root.locator(
      `.match-paper button[data-paragraph-label="${targetLabel}"]`,
    );
    await expect(persistedLabel).toHaveAttribute('aria-pressed', 'true');
    await expect(persistedLabel.locator('[data-paragraph-strike]')).toBeVisible();
    await persistedLabel.click();
    await expect(persistedLabel).toHaveAttribute('aria-pressed', 'false');
    await expect(persistedLabel).toHaveAttribute('data-struck', 'false');
    await expect(persistedLabel.locator('[data-paragraph-strike]')).toHaveCount(0);
    // Strike toggling never alters the active answer.
    await expect(dock.locator('.match-dock-no')).toHaveText('第 36 题');
    await expect(dock.locator('.match-dock-state')).toHaveText(`已选 ${targetLabel}`);

    // Walk every page: ordered paragraphs, then divider, then ordered questions 36–45, no old table.
    const blockIds: string[] = [];
    const pageParagraphs: string[] = [];
    for (let p = 0; p < totalPages; p += 1) {
      await expect(root).toHaveAttribute('data-match-page-index', String(p));
      await expect(paper).toHaveAttribute('data-match-page-index', String(p));
      blockIds.push(
        ...(await paper
          .locator('[data-match-block-id]')
          .evaluateAll((els) => els.map((el) => el.getAttribute('data-match-block-id') ?? ''))),
      );
      pageParagraphs.push(
        ...(await paper
          .locator('.passage-view [data-paragraph-id]')
          .evaluateAll((els) => els.map((el) => el.getAttribute('data-paragraph-id') ?? ''))),
      );
      if (p < totalPages - 1) {
        await dock.getByTestId('match-next-page').click();
        await expect(dock.locator('.match-dock-page')).toHaveText(`${p + 2}/${totalPages}`);
      }
    }
    await expect(dock.getByTestId('match-next-page')).toBeDisabled();
    const paraBlocks = blockIds.filter((id) => id.startsWith('para-'));
    const dividerIndex = blockIds.indexOf('match-questions-divider');
    const questionBlocks = blockIds.filter((id) => id.startsWith('q-'));
    expect(paraBlocks.length).toBeGreaterThanOrEqual(4);
    expect(new Set(paraBlocks).size).toBe(paraBlocks.length);
    expect(new Set(pageParagraphs).size).toBe(paraBlocks.length);
    expect(pageParagraphs.length).toBe(paraBlocks.length);
    expect(dividerIndex).toBe(paraBlocks.length);
    expect(questionBlocks).toHaveLength(10);
    expect(blockIds.slice(dividerIndex + 1).every((id) => id.startsWith('q-'))).toBe(true);
  } finally {
    await backend.close();
  }
});

test('careful reading entry: continuous true-paper flow (no forced pagination), per-question hint/analysis, bottom-right check and corrections', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 800, height: 1280 });
  const checkRequests: string[] = [];
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      new URL(request.url()).pathname.endsWith('/reading/check')
    ) {
      checkRequests.push(request.url());
    }
  });
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/practice');
    const select = page.locator('select[aria-label="选择阅读材料"]');
    await expect(select.locator(`option[value="${READING_VALUES.passage1}"]`)).toHaveCount(1, {
      timeout: 7000,
    });
    await expect(select).toHaveValue(READING_VALUES.passage1);
    await expect(select.locator(`option[value="${READING_VALUES.paragraphMatch}"]`)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: '仔细阅读', exact: true })).toBeVisible();

    const root = page.locator('.reading-shell [data-reading-mode="careful"]');
    await expect(root).toBeVisible({ timeout: 7000 });
    await expect(root).toHaveAttribute('data-reading-layout', 'continuous');
    const nav = root.getByRole('group', { name: '翻页与切篇' });
    const prevReading = nav.getByRole('button', { name: '上一篇', exact: true });
    const nextReading = nav.getByRole('button', { name: '下一篇', exact: true });
    await expect(nav).toBeVisible();
    await expect(prevReading).toBeDisabled();
    await expect(nextReading).toBeEnabled();
    await expect(nav.getByRole('button', { name: '上一页', exact: true })).toHaveCount(0);
    await expect(nav.getByRole('button', { name: '下一页', exact: true })).toHaveCount(0);
    await expect(root.locator('.reading-page-indicator')).toHaveCount(0);
    await expect(root.locator('.passage-view [data-paragraph-id]').first()).toBeVisible();
    await expect(root.locator('[data-question-id]')).toHaveCount(5);
    await expect(questionCard(page, `${PAPER}-46`)).toBeVisible();
    // Questions follow the passage directly in one continuous sheet, with a light divider and block anchors.
    const layoutProof = await root.evaluate((el) => {
      const passage = el.querySelector('.passage-view [data-paragraph-id]');
      const question = el.querySelector('[data-question-id]');
      const page = el.querySelector('.careful-page') as HTMLElement | null;
      const questions = el.querySelectorAll('[data-question-id]');
      return {
        passageBlock: passage?.getAttribute('data-ink-block') ?? '',
        questionBlock: question?.getAttribute('data-ink-block') ?? '',
        ordered: Boolean(
          passage &&
            question &&
            (passage.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING),
        ),
        hasDivider: Boolean(el.querySelector('[data-careful-divider]')),
        fontSize: page ? parseFloat(getComputedStyle(page).fontSize) : 0,
        questionCount: questions.length,
      };
    });
    expect(layoutProof.passageBlock).toMatch(/^para-/);
    expect(layoutProof.questionBlock).toMatch(/^item-/);
    expect(layoutProof.ordered).toBe(true);
    expect(layoutProof.hasDivider).toBe(true);
    expect(layoutProof.fontSize).toBeGreaterThanOrEqual(15);
    expect(layoutProof.questionCount).toBe(5);

    const q46Card = questionCard(page, `${PAPER}-46`);
    const hintButton = q46Card.getByRole('button', { name: '提示', exact: true });
    await expect(hintButton).toBeVisible();
    await expect(hintButton).toHaveAttribute('data-hint-level', '0');
    const hintResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname.endsWith(`/questions/${PAPER}-46/hint`),
    );
    await hintButton.click();
    expect((await hintResponse).ok()).toBeTruthy();
    const drawer = page.getByRole('dialog', { name: '提示与讲解' });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('第 46 题');
    await expect(drawer).toContainText('在全文找原词');
    await expect(hintButton).toHaveAttribute('data-hint-level', '1');
    await closePaperDrawer(page);
    await expect(drawer).toBeHidden();

    const checkButton = page.getByRole('button', { name: '核对整篇', exact: true });
    await expect(checkButton).toBeVisible();
    await expect(checkButton).toHaveCSS('position', 'fixed');
    const checkBox = await checkButton.boundingBox();
    expect(checkBox).not.toBeNull();
    expect(checkBox!.x).toBeGreaterThan(400);
    expect(checkBox!.y).toBeGreaterThan(1000);

    await answerCard(page, C1_QUESTIONS[0]);
    await answerCard(page, C1_QUESTIONS[1]);
    await checkButton.click();
    await expect(page.getByRole('status')).toContainText('第 48、49、50 题未答');
    expect(checkRequests).toHaveLength(0);
    await expect(checkButton).toBeEnabled();

    for (const question of C1_QUESTIONS.slice(2)) await answerCard(page, question);
    await clickWholeCheck(page);
    expect(checkRequests).toHaveLength(1);
    await expect(page.getByRole('status')).toContainText('已核对整篇：答对 4/5 题');
    await expect(checkButton).toBeDisabled();
    await expect(checkButton).toContainText('对 4/5');

    await expect(q46Card).toHaveAttribute('data-checked', 'true');
    await expect(q46Card.locator('.reading-redpen-line')).toContainText('原选 B · ✕ 错误 · 正确答案 A');
    await expect(q46Card.getByRole('button', { name: '提示', exact: true })).toHaveCount(0);
    await expect(q46Card.getByRole('button', { name: '解析', exact: true })).toBeVisible();

    await q46Card.getByRole('button', { name: '解析', exact: true }).click();
    await expect(drawer).toBeVisible();
    const analysis46 = drawer.locator(`[data-local-analysis-item="${PAPER}-46"]`);
    await expect(analysis46).toBeVisible();
    await expect(analysis46).toContainText('第 46 题 · 本地解析');
    await expect(analysis46).toContainText('依据位置：第 1 段第 3 句');
    await expect(analysis46).toContainText(
      'Consequently, all human body functions also follow this daily rhythm',
    );
    await expect(
      analysis46.locator('[data-testid="reading-reviewed-explanation"]'),
    ).toContainText('题干问文章告诉我们行为时机');
    await expect(
      analysis46.locator('[data-testid="reading-reviewed-explanation"]'),
    ).toContainText('故答案为 A');

    // Evidence button smoothly focuses the evidence sentence in the same continuous sheet while the drawer stays open.
    await analysis46
      .getByRole('button', { name: /Consequently, all human body functions/ })
      .click();
    await expect(root.locator('.evidence-sentence').first()).toBeVisible();
    await expect(drawer).toBeVisible();
    await closePaperDrawer(page);
    await expect(drawer).toBeHidden();

    const revised = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname.endsWith(`/questions/${PAPER}-46/revisions`),
    );
    await q46Card.locator(`[data-item="${PAPER}-46"] [data-option="A"] [data-option-trigger]`).first().click();
    expect((await revised).status()).toBe(201);
    await expect(page.getByRole('status')).toContainText('已记录订正 A（原答与成绩不变）。');
    await expect(q46Card).toHaveAttribute('data-correction-answer', 'A');
    await expect(q46Card.locator('.reading-correction-tag')).toHaveText('已订正 A');
    await expect(q46Card).toHaveAttribute('data-original-answer', 'B');

    // Switching passages keeps each passage's checked state on the same continuous sheet.
    await createdAttemptAfter(page, () => nextReading.click());
    await expect(select).toHaveValue(READING_VALUES.passage2);
    await expect(root.locator('.paper-page__sheet')).toHaveAttribute('data-paper-motion', 'article');
    await expect(questionCard(page, `${PAPER}-51`)).toBeVisible();
    await expect(root.locator('[data-question-id]')).toHaveCount(5);

    await prevReading.click();
    await expect(select).toHaveValue(READING_VALUES.passage1);
    await expect(questionCard(page, `${PAPER}-46`)).toBeVisible();
    await expect(q46Card).toHaveAttribute('data-checked', 'true');
    await expect(q46Card.locator('.reading-correction-tag')).toHaveText('已订正 A');

    await nextReading.click();
    await expect(select).toHaveValue(READING_VALUES.passage2);
    await expect(questionCard(page, `${PAPER}-51`)).toBeVisible();
  } finally {
    await backend.close();
  }
});

test('careful reading ancillary flows: word lookup stays outside the drawer and anchors to the clicked word, landscape uses two columns, and explicit fixtures remain available', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 800, height: 1280 });
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto(`/practice?fixture=${READING_VALUES.readingFixture}`);
    const select = page.locator('select[aria-label="选择阅读材料"]');
    await expect(select).toHaveValue(READING_VALUES.readingFixture);
    await expect(select.locator(`option[value="${READING_VALUES.readingFixture}"]`)).toHaveCount(1);

    const word = page.locator('.passage-view [data-word="library"]').first();
    await expect(word).toBeVisible({ timeout: 7000 });
    const lookupRequest = page.waitForRequest(
      (request) =>
        request.url().includes('/api/vocab/lookup') &&
        new URL(request.url()).searchParams.get('word') === 'library',
    );
    await word.click();
    await lookupRequest;
    const popover = page.getByRole('dialog', { name: '单词释义' });
    await expect(popover).toBeVisible();
    await expect(page.getByRole('dialog', { name: '提示与讲解' })).toBeHidden();

    await expect
      .poll(async () => {
        const wordBox = await word.boundingBox();
        const popoverBox = await popover.boundingBox();
        if (!wordBox || !popoverBox) return Number.POSITIVE_INFINITY;
        const distanceBelow = Math.abs(popoverBox.y - (wordBox.y + wordBox.height));
        const distanceAbove = Math.abs(wordBox.y - (popoverBox.y + popoverBox.height));
        return Math.min(distanceBelow, distanceAbove);
      })
      .toBeLessThan(40);

    const savedWord = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/vocab',
    );
    await popover.getByRole('button', { name: '加入单词本', exact: true }).click();
    expect((await savedWord).ok()).toBeTruthy();
    await expect(popover.getByRole('button', { name: '已收藏', exact: true })).toBeDisabled();

    // Micro-scroll (<12px) keeps the lookup popover open; a meaningful scroll closes it.
    await page.evaluate(() => {
      document.body.style.paddingBottom = '1200px';
      window.scrollBy(0, 3);
    });
    await page.waitForTimeout(80);
    await expect(popover).toBeVisible();
    await page.evaluate(() => window.scrollBy(0, 60));
    await expect(popover).toHaveCount(0);
    await page.evaluate(() => {
      document.body.style.paddingBottom = '';
    });

    // Question stem and option words all look up without selecting an option.
    const stemWord = page.locator('.paper-choice-stem [data-word]').first();
    await expect(stemWord).toBeVisible();
    const stemWordText = ((await stemWord.textContent()) ?? '').trim();
    const stemLookup = page.waitForRequest(
      (request) =>
        request.url().includes('/api/vocab/lookup') &&
        new URL(request.url()).searchParams.get('word')?.toLowerCase() === stemWordText.toLowerCase(),
    );
    await stemWord.click();
    await stemLookup;
    await expect(page.getByRole('dialog', { name: '单词释义' })).toBeVisible();
    await page.getByRole('dialog', { name: '单词释义' }).getByRole('button', { name: '收起', exact: true }).click();

    const optionWord = page.locator('.paper-option-text [data-word]').first();
    await expect(optionWord).toBeVisible();
    const optionWordText = ((await optionWord.textContent()) ?? '').trim();
    const optionLookup = page.waitForRequest(
      (request) =>
        request.url().includes('/api/vocab/lookup') &&
        new URL(request.url()).searchParams.get('word')?.toLowerCase() === optionWordText.toLowerCase(),
    );
    await optionWord.click();
    await optionLookup;
    await expect(page.getByRole('dialog', { name: '单词释义' })).toBeVisible();
    await expect(page.locator('.paper-option[aria-pressed="true"]')).toHaveCount(0);
    await page.getByRole('dialog', { name: '单词释义' }).getByRole('button', { name: '收起', exact: true }).click();

    // Landscape compatibility: independently scrollable dual columns with both article and questions.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload();
    const landscapeRoot = page.locator('.reading-shell [data-reading-mode="careful"]');
    await expect(landscapeRoot).toBeVisible({ timeout: 7000 });
    await expect(landscapeRoot.locator('.careful-page.is-two-col')).toBeVisible();
    await expect(landscapeRoot.locator('.passage-view [data-paragraph-id]').first()).toBeVisible();
    await expect(questionCard(page, 'reading-46')).toBeVisible();
    const nav = landscapeRoot.getByRole('group', { name: '翻页与切篇' });
    await expect(nav.locator('.reading-page-indicator')).toHaveCount(0);
    await expect(nav.getByRole('button', { name: '下一页', exact: true })).toHaveCount(0);

    // Official careful passages keep both columns rendered with a readable fixed font size.
    await page.goto('/practice');
    const officialSelect = page.locator('select[aria-label="选择阅读材料"]');
    await expect(officialSelect.locator(`option[value="${READING_VALUES.passage1}"]`)).toHaveCount(1, {
      timeout: 7000,
    });
    const fitSheet = page.locator('[data-paper-surface]');
    const expectFit = async (firstPrintedNo: number) => {
      await expect(fitSheet.getByRole('button', { name: `第 ${firstPrintedNo} 题`, exact: true })).toBeVisible();
      await expect(fitSheet.locator('[data-item]')).toHaveCount(5);
      await expect(fitSheet.locator('.passage-view [data-paragraph-id]').first()).toBeVisible();
      const font = await fitSheet
        .locator('.careful-page')
        .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
      expect(font).toBeGreaterThanOrEqual(15);
      await expect(page.getByRole('button', { name: '下一页', exact: true })).toHaveCount(0);
    };
    await expectFit(46);
    const officialTitleWord = fitSheet.locator('.careful-passage-title [data-word]').first();
    await expect(officialTitleWord).toBeVisible();
    const officialTitleText = ((await officialTitleWord.textContent()) ?? '').trim();
    const officialTitleLookup = page.waitForRequest(
      (request) =>
        request.url().includes('/api/vocab/lookup') &&
        new URL(request.url()).searchParams.get('word')?.toLowerCase() ===
          officialTitleText.toLowerCase(),
    );
    await officialTitleWord.click();
    await officialTitleLookup;
    await expect(page.getByRole('dialog', { name: '单词释义' })).toBeVisible();
    await page
      .getByRole('dialog', { name: '单词释义' })
      .getByRole('button', { name: '收起', exact: true })
      .click();
    await expect(page.getByRole('dialog', { name: '单词释义' })).toHaveCount(0);
    await officialSelect.selectOption(READING_VALUES.passage2);
    await expectFit(51);
    await officialSelect.selectOption(READING_VALUES.passage1);
    await expectFit(46);

    // Explicit matching fixture URL remains supported; short materials flow naturally on one page.
    await page.goto(`/matching?fixture=${READING_VALUES.matchFixture}`);
    await expect(select).toHaveValue(READING_VALUES.matchFixture);
    const matchRoot = page.locator('.reading-shell [data-reading-mode="matching"]');
    await expect(matchRoot).toBeVisible({ timeout: 7000 });
    await expect(matchRoot).toHaveAttribute('data-match-pages-ready', 'true');
    const matchPaper = matchRoot.locator('.match-paper');
    await expect(matchPaper).toHaveAttribute('data-match-page-count', '1');
    await expect(matchPaper).toHaveAttribute('data-match-page-index', '0');
    await expect(matchRoot.locator('.match-question-table')).toHaveCount(0);
    await expect(matchRoot.locator('.match-index')).toHaveCount(0);
    await expect(matchPaper.locator('.passage-view [data-paragraph-id]')).toHaveCount(4);
    await expect(matchPaper.locator('[data-question-id]')).toHaveCount(3);
    const fixtureBlocks = await matchPaper
      .locator('[data-match-block-id]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-match-block-id') ?? ''));
    expect(fixtureBlocks.slice(0, 4).every((id) => id.startsWith('para-'))).toBe(true);
    expect(fixtureBlocks[4]).toBe('match-questions-divider');
    expect(fixtureBlocks.slice(5).every((id) => id.startsWith('q-'))).toBe(true);
    await expect(matchRoot.locator('.match-question-divider')).toContainText('Questions 36–38');
    await expect(matchRoot.locator('.match-dock-no')).toHaveText('第 36 题');
    await expect(matchRoot.locator('.match-dock-page')).toHaveText('1/1');
    await expect(matchRoot.getByTestId('match-prev-page')).toBeDisabled();
    await expect(matchRoot.getByTestId('match-next-page')).toBeDisabled();

    // Legacy explicit fixture query on /practice still resolves to the requested fixture material.
    await page.goto(`/practice?fixture=${READING_VALUES.matchFixture}`);
    await expect(page.locator('select[aria-label="选择阅读材料"]')).toHaveValue(
      READING_VALUES.matchFixture,
    );
    await expect(page.locator('.reading-shell [data-reading-mode="matching"]')).toBeVisible({
      timeout: 7000,
    });
    await expect(page.locator('.reading-shell [data-reading-mode="matching"]')).toHaveAttribute(
      'data-match-pages-ready',
      'true',
    );
    await expect(page.locator('.match-question-table')).toHaveCount(0);
    await expect(page.locator('.match-index')).toHaveCount(0);
    await expect(page.locator('.match-paper .passage-view [data-paragraph-id]')).toHaveCount(4);
    await expect(page.locator('.match-paper [data-question-id]')).toHaveCount(3);
  } finally {
    await backend.close();
  }
});

test('careful reading four-step flow: paraphrase stays answer-free, final step waits for draft and reuses checkResult, expands analysis, and reopens/corrects after reload', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 800, height: 1280 });
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/practice');
    const select = page.locator('select[aria-label="选择阅读材料"]');
    await expect(select.locator(`option[value="${READING_VALUES.passage1}"]`)).toHaveCount(1, {
      timeout: 7000,
    });
    await expect(select).toHaveValue(READING_VALUES.passage1);
    const root = page.locator('.reading-shell [data-reading-mode="careful"]');
    await expect(root).toBeVisible({ timeout: 7000 });
    const q46Card = questionCard(page, `${PAPER}-46`);
    await expect(q46Card).toBeVisible();

    const draftOrder: string[] = [];
    let releaseDraft!: () => void;
    const draftGate = new Promise<void>((resolve) => {
      releaseDraft = resolve;
    });
    const draftRoute = async (route: Route) => {
      if (route.request().method() !== 'PATCH') {
        await route.continue();
        return;
      }
      draftOrder.push('draft-request');
      await draftGate;
      const { pathname } = new URL(route.request().url());
      const response = await route.fetch({ url: backend.origin + pathname });
      draftOrder.push('draft-response');
      await route.fulfill({ response });
    };
    await page.route('**/api/attempts/*/draft', draftRoute);

    const singleCheckRequests: string[] = [];
    const hintRequests: string[] = [];
    page.on('request', (request) => {
      if (request.method() !== 'POST') return;
      const path = new URL(request.url()).pathname;
      if (/\/questions\/[^/]+\/hint$/.test(path)) {
        hintRequests.push(path);
        try {
          const payload = request.postDataJSON() as { expectedLevel?: number };
          draftOrder.push(`hint-${payload.expectedLevel}-request`);
        } catch {
          // request body is always JSON in this flow
        }
      }
      if (/\/questions\/[^/]+\/check$/.test(path)) singleCheckRequests.push(path);
    });

    await answerCard(page, C1_QUESTIONS[0]);
    const drawer = page.getByRole('dialog', { name: '提示与讲解' });
    await expect.poll(() => draftOrder.includes('draft-request')).toBe(true);

    const l1 = await advanceHintAtLevel(
      page,
      q46Card.getByRole('button', { name: '提示', exact: true }),
      0,
    );
    expect(l1.currentLevel).toBe(1);
    await expect(drawer).toBeVisible();
    await expect(q46Card).toHaveAttribute('data-hint-level', '1');

    const l2 = await advanceHintAtLevel(
      page,
      drawer.getByRole('button', { name: /在全文找原词/ }),
      1,
    );
    expect(l2.currentLevel).toBe(2);
    const l3 = await advanceHintAtLevel(
      page,
      drawer.getByRole('button', { name: /查看同义替换/ }),
      2,
    );
    expect(l3.currentLevel).toBe(3);
    expect(l3.hint.hintLevel).toBe(3);
    expect(l3.hint.revealed).toBeUndefined();
    expect(l3.hint.paraphrases?.length ?? 0).toBeGreaterThan(0);
    expect(l3.hint.paraphrases?.some((item) => /timing/i.test(item.phrase))).toBe(true);
    for (const item of l3.hint.paraphrases ?? []) {
      const text = `${item.phrase} ${item.equivalent} ${item.note}`;
      expect(text).not.toMatch(/Consequently, all human body functions/i);
      expect(text).not.toMatch(/第\s*1\s*段第\s*3\s*句/);
      expect(text).not.toMatch(/(^|[^A-Za-z])[A-D]([^A-Za-z]|$)/);
    }
    await expect(drawer.getByTestId('reading-paraphrases')).toBeVisible();
    const firstParaphrase = drawer.locator('[data-paraphrase-item]').first();
    await expect(firstParaphrase).toContainText('timing');
    await expect(firstParaphrase).toContainText('when something is done');
    await expect(firstParaphrase).toContainText('题干问的是行为发生的时间点');
    await expect(drawer.locator(`[data-local-analysis-item="${PAPER}-46"]`)).toHaveCount(0);
    await expect(drawer.getByText('点击跳到原文依据句')).toHaveCount(0);
    await expect(root.locator('.evidence-sentence')).toHaveCount(0);
    await expect(q46Card).toHaveAttribute('data-hint-level', '3');
    await expect(q46Card).toHaveAttribute('data-revealed', 'false');
    const finalButton = drawer.getByRole('button', { name: /订正答案与详细解析/ });
    await expect(finalButton).toContainText('（3/4）');
    await expect(finalButton).toBeEnabled();

    const l4Promise = page.waitForResponse((response) => {
      if (response.request().method() !== 'POST') return false;
      if (!new URL(response.url()).pathname.endsWith('/hint')) return false;
      try {
        const payload = response.request().postDataJSON() as { expectedLevel?: number };
        return payload.expectedLevel === 3;
      } catch {
        return false;
      }
    });
    await finalButton.click();
    await expect(drawer.getByRole('button', { name: /订正答案与详细解析/ })).toBeDisabled();
    expect(draftOrder).not.toContain('hint-3-request');
    releaseDraft();
    const l4Response = await l4Promise;
    expect(l4Response.status()).toBe(200);
    const l4 = (await l4Response.json()) as ReadingHintResponseBody;
    expect(draftOrder.indexOf('draft-response')).toBeGreaterThanOrEqual(0);
    expect(draftOrder.indexOf('draft-response')).toBeLessThan(
      draftOrder.indexOf('hint-3-request'),
    );
    await page.unroute('**/api/attempts/*/draft', draftRoute);

    expect(l4.currentLevel).toBe(4);
    expect(l4.hint.revealed?.answer).toBe('A');
    expect(l4.hint.revealed?.optionsAnalysis).toHaveLength(4);
    expect(l4.hint.revealed?.reviewedExplanationZh).toContain('题干问文章告诉我们行为时机');
    expect(l4.checkResult).toMatchObject({
      itemId: `${PAPER}-46`,
      selectedAnswer: 'B',
      correctAnswer: 'A',
      isCorrect: false,
      firstAidType: 'revealed',
      countedAsIndependent: false,
      frozen: true,
    });
    await expect(drawer).toBeVisible();
    const analysis46 = drawer.locator(`[data-local-analysis-item="${PAPER}-46"]`);
    await expect(analysis46).toBeVisible();
    await expect(analysis46).toContainText('正确项：A');
    await expect(analysis46).toContainText('依据位置：第 1 段第 3 句');
    await expect(analysis46).toContainText('Consequently, all human body functions');
    await expect(analysis46).toContainText('故答案为 A');
    const optionsBox = drawer.getByTestId('reading-options-analysis');
    await expect(optionsBox).toBeVisible();
    await expect(optionsBox.locator('[data-option-analysis]')).toHaveCount(4);
    await expect(optionsBox.locator('[data-option-analysis="A"]')).toContainText(
      'It has a considerable impact on our health.',
    );
    await expect(optionsBox.locator('[data-option-analysis="B"]')).toContainText(
      'It confines us to a 24-hour day-night cycle.',
    );
    await expect(drawer.getByRole('button', { name: '收起选项分析' })).toBeVisible();

    await expect(q46Card).toHaveAttribute('data-checked', 'true');
    await expect(q46Card).toHaveAttribute('data-revealed', 'true');
    await expect(q46Card).toHaveAttribute('data-hint-level', '4');
    await expect(q46Card).toHaveAttribute('data-original-answer', 'B');
    await expect(q46Card).toHaveAttribute('data-correct-answer', 'A');
    await expect(q46Card).toHaveAttribute('data-is-correct', 'false');
    await expect(q46Card.locator('.reading-redpen-line')).toHaveText(
      '原选 B · ✕ 错误 · 正确答案 A',
    );
    await expect(q46Card.locator('.reading-correction-tag')).toHaveCount(0);
    await expect(q46Card.getByRole('button', { name: '提示', exact: true })).toHaveCount(0);
    await expect(q46Card.getByRole('button', { name: '解析', exact: true })).toBeVisible();
    const group46 = q46Card.locator(`[data-item="${PAPER}-46"]`);
    await expect(group46.locator('[data-option="A"]')).toHaveAttribute('data-correct', 'true');
    await expect(group46.locator('[data-option="B"]')).toHaveAttribute('data-chosen-wrong', 'true');
    await expect(group46.locator('[data-option="B"]')).toHaveAttribute('aria-pressed', 'true');
    expect(singleCheckRequests).toHaveLength(0);

    await closePaperDrawer(page);
    await expect(drawer).toBeHidden();
    const hintsBeforeReopen = hintRequests.length;
    await q46Card.getByRole('button', { name: '解析', exact: true }).click();
    await expect(drawer).toBeVisible();
    await expect(drawer.locator(`[data-local-analysis-item="${PAPER}-46"]`)).toBeVisible();
    await expect(
      drawer.getByTestId('reading-options-analysis').locator('[data-option-analysis]'),
    ).toHaveCount(4);
    expect(hintRequests.length).toBe(hintsBeforeReopen);
    await closePaperDrawer(page);

    const revisionWait = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname.endsWith(`/questions/${PAPER}-46/revisions`),
    );
    await q46Card.locator(`[data-item="${PAPER}-46"] [data-option="A"] [data-option-trigger]`).first().click();
    expect((await revisionWait).status()).toBe(201);
    await expect(page.getByRole('status')).toContainText('已记录订正 A（原答与成绩不变）。');
    await expect(q46Card.locator('.reading-correction-tag')).toHaveText('已订正 A');
    await expect(q46Card).toHaveAttribute('data-original-answer', 'B');
    await expect(q46Card).toHaveAttribute('data-is-correct', 'false');

    await page.reload();
    await expect(root).toBeVisible({ timeout: 7000 });
    await expect(select).toHaveValue(READING_VALUES.passage1);
    await expect(q46Card).toBeVisible();
    await expect(q46Card).toHaveAttribute('data-checked', 'true');
    await expect(q46Card).toHaveAttribute('data-revealed', 'true');
    await expect(q46Card).toHaveAttribute('data-hint-level', '4');
    await expect(q46Card).toHaveAttribute('data-original-answer', 'B');
    await expect(q46Card).toHaveAttribute('data-correct-answer', 'A');
    await expect(q46Card).toHaveAttribute('data-is-correct', 'false');
    await expect(q46Card.locator('.reading-redpen-line')).toHaveText(
      '原选 B · ✕ 错误 · 正确答案 A',
    );
    await expect(q46Card.locator('.reading-correction-tag')).toHaveText('已订正 A');
    const hintsAfterReload = hintRequests.length;
    await q46Card.getByRole('button', { name: '解析', exact: true }).click();
    await expect(drawer).toBeVisible();
    await expect(drawer.locator(`[data-local-analysis-item="${PAPER}-46"]`)).toContainText(
      '题干问文章告诉我们行为时机',
    );
    await expect(
      drawer.getByTestId('reading-options-analysis').locator('[data-option-analysis]'),
    ).toHaveCount(4);
    expect(hintRequests.length).toBe(hintsAfterReload);
    await closePaperDrawer(page);

    for (const question of C1_QUESTIONS.slice(1)) await answerCard(page, question);
    const checkResponsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname.endsWith('/reading/check'),
    );
    await page.getByRole('button', { name: '核对整篇', exact: true }).click();
    const checkResponse = await checkResponsePromise;
    expect(checkResponse.status()).toBe(200);
    const checkBody = (await checkResponse.json()) as { results: ReadingCheckResultBody[] };
    const result46 = checkBody.results.find((item) => item.itemId === `${PAPER}-46`);
    expect(result46).toMatchObject({
      selectedAnswer: 'B',
      correctAnswer: 'A',
      isCorrect: false,
      firstAidType: 'revealed',
      frozen: true,
      alreadyChecked: true,
    });
    await expect(page.getByRole('status')).toContainText('已核对整篇：答对 4/5 题');
    const checkButton = page.locator('.careful-check-btn');
    await expect(checkButton).toBeDisabled();
    await expect(checkButton).toContainText('对 4/5');
    await expect(q46Card).toHaveAttribute('data-is-correct', 'false');
    await expect(q46Card.locator('.reading-redpen-line')).toHaveText(
      '原选 B · ✕ 错误 · 正确答案 A',
    );
    await expect(q46Card.locator('.reading-correction-tag')).toHaveText('已订正 A');
    expect(singleCheckRequests).toHaveLength(0);
  } finally {
    await backend.close();
  }
});

test('careful reading unanswered reveal keeps 未答, reopens analysis, answers normally, and whole check records revealed', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 800, height: 1280 });
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/practice');
    const select = page.locator('select[aria-label="选择阅读材料"]');
    await expect(select.locator(`option[value="${READING_VALUES.passage1}"]`)).toHaveCount(1, {
      timeout: 7000,
    });
    await expect(select).toHaveValue(READING_VALUES.passage1);
    const root = page.locator('.reading-shell [data-reading-mode="careful"]');
    await expect(root).toBeVisible({ timeout: 7000 });
    const q46Card = questionCard(page, `${PAPER}-46`);
    await expect(q46Card).toBeVisible();

    const draftRequests: string[] = [];
    const revisionRequests: string[] = [];
    const hintRequests: string[] = [];
    const wholeCheckRequests: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'PATCH' && path.endsWith('/draft')) draftRequests.push(path);
      if (request.method() === 'POST' && path.endsWith('/revisions')) revisionRequests.push(path);
      if (request.method() === 'POST' && path.endsWith('/hint')) hintRequests.push(path);
      if (request.method() === 'POST' && path.endsWith('/reading/check')) {
        wholeCheckRequests.push(path);
      }
    });

    const drawer = page.getByRole('dialog', { name: '提示与讲解' });
    const l1 = await advanceHintAtLevel(
      page,
      q46Card.getByRole('button', { name: '提示', exact: true }),
      0,
    );
    expect(l1.currentLevel).toBe(1);
    await expect(drawer).toBeVisible();
    const l2 = await advanceHintAtLevel(
      page,
      drawer.getByRole('button', { name: /在全文找原词/ }),
      1,
    );
    expect(l2.currentLevel).toBe(2);
    const l3 = await advanceHintAtLevel(
      page,
      drawer.getByRole('button', { name: /查看同义替换/ }),
      2,
    );
    expect(l3.currentLevel).toBe(3);
    await expect(drawer.getByTestId('reading-paraphrases')).toBeVisible();
    const l4 = await advanceHintAtLevel(
      page,
      drawer.getByRole('button', { name: /订正答案与详细解析/ }),
      3,
    );
    expect(l4.currentLevel).toBe(4);
    expect(l4.checkResult).toBeUndefined();
    expect(l4.hint.revealed?.answer).toBe('A');
    expect(l4.preservedDraftAnswer ?? null).toBeNull();

    await expect(q46Card).toHaveAttribute('data-checked', 'false');
    await expect(q46Card).toHaveAttribute('data-revealed', 'true');
    await expect(q46Card).toHaveAttribute('data-hint-level', '4');
    await expect(q46Card).toHaveAttribute('data-original-answer', '');
    await expect(q46Card).toHaveAttribute('data-correct-answer', 'A');
    await expect(q46Card.locator('.reading-redpen-line')).toHaveText(
      '原选 未答 · 正确答案 A',
    );
    await expect(q46Card.locator('.reading-correction-tag')).toHaveCount(0);
    await expect(q46Card.getByRole('button', { name: '提示', exact: true })).toHaveCount(0);
    await expect(q46Card.getByRole('button', { name: '解析', exact: true })).toBeVisible();
    const group46 = q46Card.locator(`[data-item="${PAPER}-46"]`);
    await expect(group46.locator('[data-option="A"]')).toHaveAttribute('data-correct', 'true');
    for (const key of ['A', 'B', 'C', 'D']) {
      await expect(group46.locator(`[data-option="${key}"]`)).toHaveAttribute(
        'aria-pressed',
        'false',
      );
    }
    await expect(group46.locator('[data-chosen-wrong]')).toHaveCount(0);
    expect(draftRequests).toHaveLength(0);

    const revealed46 = drawer.locator(`[data-local-analysis-item="${PAPER}-46"]`);
    await expect(revealed46).toBeVisible();
    await expect(revealed46).toContainText('依据位置：第 1 段第 3 句');
    await expect(revealed46).toContainText('题干问文章告诉我们行为时机');
    await expect(
      drawer.getByTestId('reading-options-analysis').locator('[data-option-analysis]'),
    ).toHaveCount(4);

    await closePaperDrawer(page);
    const hintsBeforeReopen = hintRequests.length;
    await q46Card.getByRole('button', { name: '解析', exact: true }).click();
    await expect(drawer).toBeVisible();
    await expect(drawer.locator(`[data-local-analysis-item="${PAPER}-46"]`)).toBeVisible();
    await expect(
      drawer.getByTestId('reading-options-analysis').locator('[data-option-analysis]'),
    ).toHaveCount(4);
    expect(hintRequests.length).toBe(hintsBeforeReopen);
    await closePaperDrawer(page);

    for (const question of C1_QUESTIONS.slice(1)) await answerCard(page, question);
    await page.getByRole('button', { name: '核对整篇', exact: true }).click();
    await expect(page.getByRole('status')).toContainText('第 46 题未答');
    expect(wholeCheckRequests).toHaveLength(0);

    const draftSaved = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' &&
        new URL(response.url()).pathname.endsWith('/draft'),
    );
    await answerCard(page, C1_QUESTIONS[0]);
    expect((await draftSaved).status()).toBe(200);
    expect(revisionRequests).toHaveLength(0);
    await expect(q46Card).toHaveAttribute('data-checked', 'false');
    await expect(q46Card).toHaveAttribute('data-revealed', 'true');
    await expect(q46Card).toHaveAttribute('data-original-answer', 'B');
    await expect(q46Card.locator('.reading-redpen-line')).toHaveText(
      '原选 B · ✕ 错误 · 正确答案 A',
    );
    await expect(q46Card.locator('.reading-correction-tag')).toHaveCount(0);
    await expect(group46.locator('[data-option="B"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(group46.locator('[data-option="B"]')).toHaveAttribute('data-chosen-wrong', 'true');

    const wholeWait = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname.endsWith('/reading/check'),
    );
    await page.getByRole('button', { name: '核对整篇', exact: true }).click();
    const wholeResponse = await wholeWait;
    expect(wholeResponse.status()).toBe(200);
    const wholeBody = (await wholeResponse.json()) as { results: ReadingCheckResultBody[] };
    const result46 = wholeBody.results.find((item) => item.itemId === `${PAPER}-46`);
    expect(result46).toMatchObject({
      selectedAnswer: 'B',
      correctAnswer: 'A',
      isCorrect: false,
      firstAidType: 'revealed',
      countedAsIndependent: false,
      frozen: true,
    });
    await expect(page.getByRole('status')).toContainText('已核对整篇：答对 4/5 题');
    const checkButton = page.locator('.careful-check-btn');
    await expect(checkButton).toBeDisabled();
    await expect(checkButton).toContainText('对 4/5');
    await expect(q46Card).toHaveAttribute('data-checked', 'true');
    await expect(q46Card).toHaveAttribute('data-is-correct', 'false');
    await expect(q46Card).toHaveAttribute('data-original-answer', 'B');
    await expect(q46Card.locator('.reading-redpen-line')).toHaveText(
      '原选 B · ✕ 错误 · 正确答案 A',
    );
    await expect(q46Card.locator('.reading-correction-tag')).toHaveCount(0);
    expect(revisionRequests).toHaveLength(0);

    const revised = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname.endsWith('/revisions'),
    );
    await q46Card.locator(`[data-item="${PAPER}-46"] [data-option="A"] [data-option-trigger]`).first().click();
    expect((await revised).status()).toBe(201);
    await expect(q46Card.locator('.reading-correction-tag')).toHaveText('已订正 A');
    await expect(q46Card).toHaveAttribute('data-original-answer', 'B');
    await expect(q46Card).toHaveAttribute('data-is-correct', 'false');
  } finally {
    await backend.close();
  }
});

test('legacy revealed careful reading level is treated as fourth-step reveal without writes on read', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 800, height: 1280 });
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/practice');
    const root = page.locator('.reading-shell [data-reading-mode="careful"]');
    await expect(root).toBeVisible({ timeout: 7000 });
    const select = page.locator('select[aria-label="选择阅读材料"]');
    await expect(select).toHaveValue(READING_VALUES.passage1);

    const attempt = await backend.db.queryOne(`SELECT attempt_id FROM attempts WHERE paper_id = $1 ORDER BY created_at DESC,attempt_id DESC LIMIT 1`, [PAPER]) as { attempt_id: string } | undefined;
    expect(attempt?.attempt_id).toBeTruthy();
    const now = new Date().toISOString();
    await backend.db.execute(`INSERT INTO attempt_item_states
           (attempt_id, item_id, hint_level, first_aid_type, revealed_at, updated_at)
         VALUES ($1, $2, 3, 'revealed', $3, $4)
         ON CONFLICT(attempt_id, item_id) DO UPDATE SET
           hint_level = 3,
           first_aid_type = 'revealed',
           revealed_at = excluded.revealed_at,
           checked_at = NULL,
           frozen_check_result_json = NULL,
           updated_at = excluded.updated_at`, [attempt!.attempt_id, `${PAPER}-46`, now, now]);
    const itemStateQuery = `SELECT hint_level, first_aid_type, revealed_at, checked_at,
              frozen_check_result_json, draft_answer, version, updated_at
       FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`;
    const beforeRead = await backend.db.queryOne(itemStateQuery, [attempt!.attempt_id, `${PAPER}-46`]);

    const hintRequests: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/hint')) {
        hintRequests.push(request.url());
      }
    });

    await page.reload();
    const reloadedRoot = page.locator('.reading-shell [data-reading-mode="careful"]');
    await expect(reloadedRoot).toBeVisible({ timeout: 7000 });
    const q46Card = questionCard(page, `${PAPER}-46`);
    await expect(q46Card).toBeVisible();
    await expect(q46Card).toHaveAttribute('data-revealed', 'true');
    await expect(q46Card).toHaveAttribute('data-checked', 'false');
    await expect(q46Card).toHaveAttribute('data-hint-level', '4');
    await expect(q46Card).toHaveAttribute('data-correct-answer', 'A');
    await expect(q46Card).toHaveAttribute('data-original-answer', '');
    await expect(q46Card.locator('.reading-redpen-line')).toHaveText(
      '原选 未答 · 正确答案 A',
    );
    await expect(q46Card.getByRole('button', { name: '提示', exact: true })).toHaveCount(0);
    await expect(q46Card.getByRole('button', { name: '解析', exact: true })).toBeVisible();
    await expect(
      q46Card.locator(`[data-item="${PAPER}-46"] [data-option="A"]`),
    ).toHaveAttribute('data-correct', 'true');

    await q46Card.getByRole('button', { name: '解析', exact: true }).click();
    const drawer = page.getByRole('dialog', { name: '提示与讲解' });
    await expect(drawer).toBeVisible();
    const analysis46 = drawer.locator(`[data-local-analysis-item="${PAPER}-46"]`);
    await expect(analysis46).toContainText('正确项：A');
    await expect(analysis46).toContainText('题干问文章告诉我们行为时机');
    await expect(
      drawer.getByTestId('reading-options-analysis').locator('[data-option-analysis]'),
    ).toHaveCount(4);
    expect(hintRequests).toHaveLength(0);
    expect(await backend.db.queryOne(itemStateQuery, [attempt!.attempt_id, `${PAPER}-46`])).toEqual(beforeRead);
  } finally {
    await backend.close();
  }
});

test('input arbiter: pen, palm and short strokes never lookup or select; only option labels accept pen selection; lasso teaching shows once and legacy ink restores', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 800, height: 1280 });
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto(`/practice?fixture=${READING_VALUES.readingFixture}`);
    const word = page.locator('.passage-view [data-word="library"]').first();
    await expect(word).toBeVisible({ timeout: 7000 });
    const lookupRequests: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/vocab/lookup')) lookupRequests.push(request.url());
    });

    type DispatchOptions = { pointerType: 'pen' | 'touch' | 'mouse'; holdPen?: boolean; withClick?: boolean };
    const tap = async (selector: string, opts: DispatchOptions) =>
      await page.evaluate(
        ({ selector: sel, options }) => {
          const el = document.querySelector<HTMLElement>(sel);
          if (!el) throw new Error(`missing target ${sel}`);
          el.scrollIntoView({ block: 'center' });
          const rect = el.getBoundingClientRect();
          const x = rect.left + rect.width / 2;
          const y = rect.top + rect.height / 2;
          const pointerId = options.pointerType === 'pen' ? 71 : 73;
          const fire = (type: 'pointerdown' | 'pointerup') =>
            el.dispatchEvent(
              new PointerEvent(type, {
                bubbles: true,
                cancelable: true,
                pointerId,
                pointerType: options.pointerType,
                isPrimary: true,
                button: 0,
                buttons: type === 'pointerdown' ? 1 : 0,
                pressure: options.pointerType === 'pen' ? 0.6 : 0.5,
                clientX: x,
                clientY: y,
              }),
            );
          fire('pointerdown');
          if (options.holdPen) return { clickPrevented: null as boolean | null };
          fire('pointerup');
          let clickPrevented: boolean | null = null;
          if (options.withClick) {
            const click = new MouseEvent('click', {
              bubbles: true,
              cancelable: true,
              clientX: x,
              clientY: y,
            });
            el.dispatchEvent(click);
            clickPrevented = click.defaultPrevented;
          }
          return { clickPrevented };
        },
        { selector, options: opts },
      );

    // 1) Short pen tap on a passage word: no lookup, shields the synthetic click and leaves ink.
    expect((await tap('.passage-view [data-word="library"]', { pointerType: 'pen', withClick: true })).clickPrevented).toBe(true);
    await expect(page.getByText(/已存 1 笔/)).toBeVisible();
    await page.waitForTimeout(120);
    expect(lookupRequests).toHaveLength(0);

    // 2) Palm touch concurrent with an active pen stroke is ignored and click-shielded.
    await page.evaluate(() => {
      const wordEl = document.querySelector<HTMLElement>('.passage-view [data-word="library"]');
      if (!wordEl) throw new Error('missing word');
      const rect = wordEl.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const pointer = (id: number, pointerType: 'pen' | 'touch', type: 'pointerdown' | 'pointerup', pressure: number) =>
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: id,
          pointerType,
          isPrimary: true,
          button: 0,
          buttons: type === 'pointerdown' ? 1 : 0,
          pressure,
          clientX: x,
          clientY: y,
        });
      wordEl.dispatchEvent(pointer(71, 'pen', 'pointerdown', 0.6));
      wordEl.dispatchEvent(pointer(73, 'touch', 'pointerdown', 0.5));
      wordEl.dispatchEvent(pointer(73, 'touch', 'pointerup', 0));
      const click = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y });
      wordEl.dispatchEvent(click);
      if (!click.defaultPrevented) throw new Error('palm click was not shielded');
      wordEl.dispatchEvent(pointer(71, 'pen', 'pointerup', 0));
    });
    await page.waitForTimeout(120);
    expect(lookupRequests).toHaveLength(0);

    // 3) Pen on option text draws ink and never selects the option.
    const optionTextWord = page
      .locator('.reading-question-entry [data-item="reading-46"] .paper-option-text [data-word]')
      .first();
    await expect(optionTextWord).toBeVisible();
    expect(
      (
        await tap('.reading-question-entry [data-item="reading-46"] .paper-option-text [data-word]', {
          pointerType: 'pen',
          withClick: true,
        })
      ).clickPrevented,
    ).toBe(true);
    await expect(page.locator('.paper-option[aria-pressed="true"]')).toHaveCount(0);
    await expect(page.getByText(/已存 3 笔/)).toBeVisible();
    await page.waitForTimeout(120);
    expect(lookupRequests).toHaveLength(0);

    // 4) Pen on the option label is the only pen target that selects an answer.
    const optionLabel = page
      .locator('.reading-question-entry [data-item="reading-46"] .paper-option-key[data-option-trigger]')
      .first();
    const optionLabelTap = await tap(
      '.reading-question-entry [data-item="reading-46"] .paper-option-key[data-option-trigger]',
      { pointerType: 'pen', withClick: true },
    );
    expect(optionLabelTap.clickPrevented).toBe(false);
    await expect(optionLabel).toBeVisible();
    await expect(
      page.locator('.reading-question-entry [data-item="reading-46"] .paper-option').first(),
    ).toHaveAttribute('aria-pressed', 'true');

    // 5) After the pen palm-cooldown, a real finger tap on a word opens lookup.
    await page.waitForTimeout(320);
    const lookupWait = page.waitForRequest(
      (request) =>
        request.url().includes('/api/vocab/lookup') &&
        new URL(request.url()).searchParams.get('word') === 'library',
    );
    await tap('.passage-view [data-word="library"]', { pointerType: 'touch' });
    await lookupWait;
    await expect(page.getByRole('dialog', { name: '单词释义' })).toBeVisible();

    // 6) Lasso onboarding animation appears only on first activation; later toggles stay silent.
    const lassoToggle = page.locator('[data-ai-lasso-toggle]');
    await lassoToggle.click();
    const onboarding = page.locator('[data-lasso-onboarding]');
    await expect(onboarding).toBeVisible();
    await expect(onboarding).toContainText(/圈选/);
    await expect(onboarding).toHaveCount(0, { timeout: 4500 });
    await lassoToggle.click();
    await lassoToggle.click();
    await expect(onboarding).toHaveCount(0);

    // 7) Legacy underline records still render and block-anchored ink restores after reload.
    const statusBefore = (await page.locator('.paper-page__status').first().textContent()) ?? '';
    const inkCount = Number(/已存 (\d+) 笔/.exec(statusBefore)?.[1] ?? '0');
    expect(inkCount).toBeGreaterThanOrEqual(3);
    await page.evaluate(async () => {
      const selection = localStorage.getItem('inkprep_attempt_FIXTURE-CET4-READING-DEMO') ??
        Object.keys(localStorage)
          .filter((key) => key.startsWith('inkprep_attempt_'))
          .map((key) => localStorage.getItem(key))
          .find((value): value is string => Boolean(value));
      const attemptId = selection ?? '';
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('inkprep_local_v1');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const tx = db.transaction('inkStrokes', 'readwrite');
        tx.objectStore('inkStrokes').put({
          strokeId: 'legacy-reading-underline',
          attemptId,
          anchorType: 'reading_range',
          anchorId: 'P2.2',
          tool: 'pen',
          color: '#2563eb',
          points: [{ start: 0, end: 24 }],
          synced: false,
          updatedAt: Date.now(),
        });
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    });
    await page.reload();
    await expect(word).toBeVisible({ timeout: 7000 });
    await expect(page.getByText(new RegExp(`已存 ${inkCount} 笔`))).toBeVisible();
    await expect(page.locator('.passage-view .user-underline').first()).toBeVisible();
  } finally {
    await backend.close();
  }
});
