import { expect, test } from '@playwright/test';
import {
  PAPER,
  closePaperDrawer,
  startInMemoryBackend,
  verifyListeningSegments,
} from './helpers.js';

interface CatalogSegment {
  segmentId: string;
  startMs: number;
  endMs: number;
  numbers: number[];
  publishable: boolean;
  practiceReady?: boolean;
}

interface CatalogSection {
  id: string;
  title: string;
  publishable: boolean;
  practiceReady?: boolean;
  segments: CatalogSegment[];
}

interface CatalogListeningSegment {
  segmentId: string;
  practiceReady?: boolean;
  practiceTier?: string;
}

interface OfficialCatalogView {
  listeningSections: CatalogSection[];
  listeningSegments?: CatalogListeningSegment[];
  validation?: { audioUrl?: string | null };
  examReady: boolean;
  personalExamReady: boolean;
}

test.describe('InkPrep 2025 Real Browser E2E (L01, L02, L07, L08, L10 & Async Switch Race)', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      // Clear once per tab so reload tests can verify persisted attempt state.
      if (window.name === 'inkprep-listening-e2e-start') return;
      window.localStorage.clear();
      window.name = 'inkprep-listening-e2e-start';
    });
  });

  test('L01: single <audio> instance continues playing uninterrupted while switching Q8 -> Q9 -> Q10 -> Q11 -> Q8', async ({
    page,
  }) => {
    await page.goto('/listening?fixture=FIXTURE-LISTENING-MEETING');
    const select = page.locator('select').first();
    await expect(select).toHaveValue('FIXTURE-LISTENING-MEETING');
    await select.selectOption('FIXTURE-LISTENING-CONV');
    await expect(page.getByRole('button', { name: '第 8 题' })).toBeVisible();
    await expect(page.locator('audio')).toHaveAttribute('src', '/api/fixtures/audio/conv-8-11-32s.wav');

    // Verify strictly ONE audio element exists
    expect(await page.locator('audio').count()).toBe(1);

    await page.getByRole('button', { name: '播放本篇', exact: true }).click();
    await expect
      .poll(() => page.locator('audio').evaluate((a: HTMLAudioElement) => a.currentTime))
      .toBeGreaterThan(0.1);

    const t1 = await page.evaluate(() => {
      const a = document.querySelector('audio') as HTMLAudioElement;
      return { paused: a.paused, currentTime: a.currentTime };
    });
    expect(t1.paused).toBe(false);
    expect(t1.currentTime).toBeGreaterThan(0.1);

    // Rapidly switch focus across all 4 questions in the conversation
    await page.getByRole('button', { name: '第 9 题', exact: true }).click();
    await page.getByRole('button', { name: '第 10 题', exact: true }).click();
    await page.getByRole('button', { name: '第 11 题', exact: true }).click();
    await page.getByRole('button', { name: '第 8 题', exact: true }).click();
    await expect
      .poll(() => page.locator('audio').evaluate((a: HTMLAudioElement) => a.currentTime))
      .toBeGreaterThan(t1.currentTime);

    const t2 = await page.evaluate(() => {
      const a = document.querySelector('audio') as HTMLAudioElement;
      return { paused: a.paused, currentTime: a.currentTime, count: document.querySelectorAll('audio').length };
    });
    expect(t2.count).toBe(1);
    expect(t2.paused).toBe(false);
    expect(t2.currentTime).toBeGreaterThan(t1.currentTime);
    await page.getByRole('button', { name: '暂停', exact: true }).click();
    await expect.poll(() => page.locator('audio').evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
    await page.getByRole('button', { name: '播放本篇', exact: true }).click();
    await expect.poll(() => page.locator('audio').evaluate((a: HTMLAudioElement) => a.paused)).toBe(false);
  });

  test('L02: subtitles are withheld initially, unlock by segment, show full transcript with active cue highlight, speaker turns and optional spoken questions', async ({
    page,
  }) => {
    await page.goto('/listening?fixture=FIXTURE-LISTENING-MEETING');
    await expect(page.locator('select').first()).toHaveValue('FIXTURE-LISTENING-MEETING');
    await expect(page.locator('audio')).toHaveAttribute('src', '/api/fixtures/audio/meeting-20s.wav');
    await expect(page.locator('.listen-transcript')).toHaveCount(0);
    await expect(page.getByText('We planned to meet on Tuesday.')).toHaveCount(0);
    await expect(page.getByText('When will they meet?')).toHaveCount(0);

    // Unlock subtitles through the real per-segment recording endpoint.
    const subsResponse = page.waitForResponse(
      (r) =>
        r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/segments/meeting/subtitles'),
    );
    await page.locator('button[data-action="subtitles"]').click();
    expect((await subsResponse).ok()).toBeTruthy();
    await expect(page.locator('.listen-transcript')).toBeVisible();
    await expect(page.locator('.listen-transcript')).toContainText('We planned to meet on Tuesday.');
    await expect(page.locator('.listen-transcript')).toContainText('But the meeting has been moved to Thursday.');
    await expect(page.locator('.listen-transcript')).toContainText('When will they meet?');
    await expect(page.locator('.listen-cue[data-cue-id="sil1"]')).toHaveCount(0);

    // Speaker turns: M then W; consecutive W lines stay in the same turn without repeating the badge.
    await expect(page.locator('[data-cue-id="s1"] .listen-speaker')).toHaveText('M');
    await expect(page.locator('[data-cue-id="s2"] .listen-speaker')).toHaveText('W');
    await expect(page.locator('[data-cue-id="s2"]')).toHaveClass(/is-turn-start/);
    await expect(page.locator('[data-cue-id="s3"] .listen-speaker')).toHaveCount(0);
    await expect(page.locator('[data-cue-id="s3"]')).not.toHaveClass(/is-turn-start/);

    await expect.poll(() => page.locator('audio').evaluate((a: HTMLAudioElement) => a.readyState)).toBeGreaterThanOrEqual(1);
    await page.evaluate(() => {
      const a = document.querySelector('audio') as HTMLAudioElement;
      a.currentTime = 1.0;
      a.dispatchEvent(new Event('timeupdate'));
    });
    await expect(page.locator('[data-cue-id="s1"]')).toHaveClass(/is-active/);
    await expect(page.locator('[data-cue-id="q1"]')).not.toHaveClass(/is-active/);

    await page.evaluate(() => {
      const a = document.querySelector('audio') as HTMLAudioElement;
      a.currentTime = 10.8;
      a.dispatchEvent(new Event('timeupdate'));
    });
    await expect(page.locator('[data-cue-id="q1"]')).toHaveClass(/is-active/);

    // Spoken questions can be toggled off/on without refetching subtitles.
    await page.getByRole('button', { name: '问句', exact: true }).click();
    await expect(page.locator('[data-cue-id="q1"]')).toHaveCount(0);
    await expect(page.locator('[data-cue-id="q2"]')).toHaveCount(0);
    await page.getByRole('button', { name: '问句', exact: true }).click();
    await expect(page.locator('[data-cue-id="q1"]')).toBeVisible();
  });

  test('L12: listening per-question unsure flag mirrors reading, survives concurrent switching/reload, serializes double toggles, and never reveals answers', async ({
    page,
  }) => {
    let delayNextPost = true;
    await page.route('**/questions/*/unsure', async (route) => {
      if (route.request().method() === 'POST' && delayNextPost) {
        delayNextPost = false;
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
      await route.continue();
    });
    const unsurePosts: Array<{ pathname: string; body: unknown }> = [];
    let l1Responses = 0;
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (req.method() === 'POST' && url.pathname.endsWith('/unsure')) {
        unsurePosts.push({ pathname: url.pathname, body: req.postDataJSON() });
      }
    });
    page.on('response', (res) => {
      const url = new URL(res.url());
      if (res.request().method() === 'POST' && url.pathname.endsWith('/questions/L1/unsure')) {
        l1Responses += 1;
      }
    });

    await page.goto('/listening?fixture=FIXTURE-LISTENING-MEETING');
    await expect(page.locator('select').first()).toHaveValue('FIXTURE-LISTENING-MEETING');
    const flag1 = page.locator('[data-unsure-item="L1"]');
    const flag2 = page.locator('[data-unsure-item="L2"]');
    await expect(flag1).toBeVisible();
    await expect(flag2).toBeVisible();
    await expect(flag1).toHaveAttribute('data-unsure', 'false');
    await expect(flag1).toHaveAttribute('aria-pressed', 'false');
    await expect(flag1).toHaveAccessibleName('标记存疑');
    await expect(flag2).toHaveAttribute('data-unsure', 'false');
    // Marking unsure must never unlock hints, subtitles or answer keys.
    await expect(page.locator('button[data-action="hint"][data-question-item="L1"]')).toHaveAttribute(
      'aria-label',
      /开启本段字幕（0\/4）/,
    );
    await expect(page.locator('.listen-transcript')).toHaveCount(0);
    await expect(page.getByText('正确项：')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /A\s*Monday/ })).toHaveAttribute('aria-pressed', 'false');

    const firstResponse = page.waitForResponse(
      (res) =>
        res.request().method() === 'POST' &&
        new URL(res.url()).pathname.endsWith('/questions/L1/unsure'),
    );
    await flag1.click();
    await expect(flag1).toHaveAttribute('data-unsure', 'true');
    await expect(flag1).toHaveAttribute('aria-pressed', 'true');
    await expect(flag1).toHaveAccessibleName('取消存疑');
    // Switch question and flag Q2 while the L1 unsure request is still in flight.
    await page.getByRole('button', { name: '第 2 题', exact: true }).click();
    const secondResponse = page.waitForResponse(
      (res) =>
        res.request().method() === 'POST' &&
        new URL(res.url()).pathname.endsWith('/questions/L2/unsure'),
    );
    await flag2.click();
    await expect(flag2).toHaveAttribute('data-unsure', 'true');
    expect((await secondResponse).ok()).toBeTruthy();
    expect((await firstResponse).ok()).toBeTruthy();
    await expect.poll(() => l1Responses).toBeGreaterThanOrEqual(1);
    await expect(flag1).toHaveAttribute('data-unsure', 'true');
    await expect(flag2).toHaveAttribute('data-unsure', 'true');
    await expect(page.locator('button[data-action="hint"][data-question-item="L1"]')).toHaveAttribute(
      'aria-label',
      /开启本段字幕（0\/4）/,
    );
    await expect(page.locator('button[data-action="hint"][data-question-item="L2"]')).toHaveAttribute(
      'aria-label',
      /开启本段字幕（0\/4）/,
    );
    await expect(page.getByText('正确项：')).toHaveCount(0);
    await expect(page.locator('.listen-transcript')).toHaveCount(0);
    const firstL1Post = unsurePosts.find((post) => post.pathname.endsWith('/questions/L1/unsure'));
    const firstL2Post = unsurePosts.find((post) => post.pathname.endsWith('/questions/L2/unsure'));
    expect(firstL1Post?.body).toEqual({ unsure: true });
    expect(firstL2Post?.body).toEqual({ unsure: true });

    // Reload restores both unsure flags from GET /api/attempts/:id/unsure without revealing answers.
    await page.reload();
    await expect(page.locator('select').first()).toHaveValue('FIXTURE-LISTENING-MEETING');
    await expect(page.locator('[data-unsure-item="L1"]')).toHaveAttribute('data-unsure', 'true');
    await expect(page.locator('[data-unsure-item="L1"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-unsure-item="L1"]')).toHaveAccessibleName('取消存疑');
    await expect(page.locator('[data-unsure-item="L2"]')).toHaveAttribute('data-unsure', 'true');
    await expect(page.locator('button[data-action="hint"][data-question-item="L1"]')).toHaveAttribute(
      'aria-label',
      /开启本段字幕（0\/4）/,
    );
    await expect(page.getByText('正确项：')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /A\s*Monday/ })).toHaveAttribute('aria-pressed', 'false');

    // Cancel Q1 then rapid double-toggle the same question while the first POST is delayed:
    // requests stay serialized and the final persisted state matches the last click.
    const cancelResponse = page.waitForResponse(
      (res) =>
        res.request().method() === 'POST' &&
        new URL(res.url()).pathname.endsWith('/questions/L1/unsure'),
    );
    await page.locator('[data-unsure-item="L1"]').click();
    expect((await cancelResponse).ok()).toBeTruthy();
    await expect(page.locator('[data-unsure-item="L1"]')).toHaveAttribute('data-unsure', 'false');
    delayNextPost = true;
    const firstFlag = page.locator('[data-unsure-item="L1"]');
    await firstFlag.click();
    await firstFlag.click();
    await expect.poll(() => l1Responses, { timeout: 8000 }).toBeGreaterThanOrEqual(4);
    await expect(firstFlag).toHaveAttribute('data-unsure', 'false');
    await expect(firstFlag).toHaveAccessibleName('标记存疑');
    await page.reload();
    await expect(page.locator('[data-unsure-item="L1"]')).toHaveAttribute('data-unsure', 'false');
    await expect(page.locator('[data-unsure-item="L2"]')).toHaveAttribute('data-unsure', 'true');
    const l1Bodies = unsurePosts
      .filter((post) => post.pathname.endsWith('/questions/L1/unsure'))
      .map((post) => post.body);
    expect(l1Bodies).toEqual([
      { unsure: true },
      { unsure: false },
      { unsure: true },
      { unsure: false },
    ]);
  });

  test('L07 & L08: Web Audio Step-3 plays exact 00:00–00:07 for L1 and 00:03–00:10 for L2, 3x replay stays at Level 3, and restores 16s main position', async ({
    page,
  }) => {
    // Instrument Web Audio AudioBufferSourceNode.start to verify real audio playback bounds (L07)
    await page.addInitScript(() => {
      const log: Array<{ when: number; offset: number; duration: number }> = [];
      (window as unknown as { __inkprepSnippetStarts: typeof log }).__inkprepSnippetStarts = log;
      const origStart = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (
        when?: number,
        offset?: number,
        duration?: number,
      ) {
        log.push({ when: when ?? 0, offset: offset ?? 0, duration: duration ?? 0 });
        return origStart.apply(this, arguments as unknown as [number?, number?, number?]);
      };
    });

    await page.goto('/listening?fixture=FIXTURE-LISTENING-MEETING');
    await expect(page.locator('audio')).toHaveAttribute('src', '/api/fixtures/audio/meeting-20s.wav');
    await expect(page.locator('button[data-action="subtitles"]')).toBeVisible();
    await expect
      .poll(() => page.locator('audio').evaluate((a: HTMLAudioElement) => a.readyState))
      .toBeGreaterThanOrEqual(1);

    // Simulate main audio paused at 16.0 seconds
    await page.evaluate(() => {
      const a = document.querySelector('audio') as HTMLAudioElement;
      a.currentTime = 16.0;
    });

    // Advance L1: Step 1 -> Step 2 -> Step 3
    await page.locator('button[data-action="subtitles"]').click();
    await expect(page.locator('.listen-transcript')).toBeVisible();
    await page.getByRole('button', { name: /标红第 1 题答案句/ }).click();
    await page.getByRole('button', { name: /听第 1 题答案句/ }).click();

    // Verify L07 exact range 00:00–00:07 for L1 in BOTH UI and actual Web Audio call
    const replayBtnL1 = page.getByRole('button', { name: /再听这两句（00:00–00:07）/ });
    await expect(replayBtnL1).toBeVisible();
    await expect
      .poll(async () =>
        page.evaluate(
          () =>
            (window as unknown as { __inkprepSnippetStarts: Array<{ offset: number; duration: number }> })
              .__inkprepSnippetStarts.length,
        ),
      )
      .toBeGreaterThanOrEqual(1);

    const l1Play = await page.evaluate(
      () =>
        (window as unknown as { __inkprepSnippetStarts: Array<{ offset: number; duration: number }> })
          .__inkprepSnippetStarts[0],
    );
    expect(l1Play.offset).toBeCloseTo(0, 1);
    expect(l1Play.duration).toBeCloseTo(7, 1);

    // L08: Click manual replay 3 times & cancel -> stays at Level 3 (3/4), answer never shown, restores 16s!
    await replayBtnL1.click();
    await replayBtnL1.click();
    await replayBtnL1.click();
    const cancelBtn = page.getByRole('button', { name: '取消并返回原进度' });
    if (await cancelBtn.isVisible()) {
      await cancelBtn.click();
    }

    await expect(page.getByRole('button', { name: /查看第 1 题答案（3\/4）/ })).toBeVisible();
    await expect(page.getByText('正确项：C')).toHaveCount(0);

    const restoredTime = await page.evaluate(
      () => (document.querySelector('audio') as HTMLAudioElement).currentTime,
    );
    expect(Math.abs(restoredTime - 16.0)).toBeLessThan(0.5);

    // Switch to L2 and verify exact 00:03–00:10 actual Web Audio snippet boundary (L07)
    const countBeforeL2 = await page.evaluate(
      () =>
        (window as unknown as { __inkprepSnippetStarts: Array<{ offset: number; duration: number }> })
          .__inkprepSnippetStarts.length,
    );
    await page.getByRole('button', { name: '第 2 题', exact: true }).click();
    await page.getByRole('button', { name: /标红第 2 题答案句/ }).click();
    await page.getByRole('button', { name: /听第 2 题答案句/ }).click();
    await expect(page.getByRole('button', { name: /再听这两句（00:03–00:10）/ })).toBeVisible();

    await expect
      .poll(async () =>
        page.evaluate(
          () =>
            (window as unknown as { __inkprepSnippetStarts: Array<{ offset: number; duration: number }> })
              .__inkprepSnippetStarts.length,
        ),
      )
      .toBeGreaterThan(countBeforeL2);
    const l2Play = await page.evaluate(() => {
      const arr = (
        window as unknown as { __inkprepSnippetStarts: Array<{ offset: number; duration: number }> }
      ).__inkprepSnippetStarts;
      return arr[arr.length - 1];
    });
    expect(l2Play.offset).toBeCloseTo(3, 1);
    expect(l2Play.duration).toBeCloseTo(7, 1);
  });

  test('L10 + Frozen Revision: blind B -> snippet -> change to C -> Step 4 reveals only L1, check freezes 3-axis summary, post-check click records independent revision', async ({
    page,
  }) => {
    await page.goto('/listening?fixture=FIXTURE-LISTENING-MEETING');
    await expect(page.locator('audio')).toHaveAttribute('src', '/api/fixtures/audio/meeting-20s.wav');

    // Blind select B (Tuesday) on L1
    await page.getByRole('button', { name: /B\s*Tuesday/ }).click();

    // Advance L1 to Step 3
    await page.locator('button[data-action="subtitles"]').click();
    await expect(page.locator('.listen-transcript')).toBeVisible();
    await page.getByRole('button', { name: /标红第 1 题答案句/ }).click();
    await page.getByRole('button', { name: /听第 1 题答案句/ }).click();
    await expect(page.getByRole('button', { name: /再听这两句（00:00–00:07）/ })).toBeVisible();
    const cancelBtn = page.getByRole('button', { name: '取消并返回原进度' });
    if (await cancelBtn.isVisible()) await cancelBtn.click();

    // Change selection to C (Thursday), then unlock Step 4 (opens the explanation drawer)
    await page.getByRole('button', { name: /C\s*Thursday/ }).click();
    await page.getByRole('button', { name: /查看第 1 题答案/ }).click();

    await expect(page.getByRole('dialog', { name: '提示与讲解' })).toBeVisible();
    await expect(page.getByText('正确项：C')).toBeVisible();
    await expect(page.getByText('Q: When will they meet?')).toBeVisible();
    await expect(page.getByText('听力讲解与错因分析')).toBeVisible();
    await closePaperDrawer(page);

    // Switch to L2 -> L2 MUST remain unrevealed!
    await page.getByRole('button', { name: '第 2 题', exact: true }).click();
    await expect(page.getByText('正确项：A')).toHaveCount(0);

    // Check this segment (unanswered L2 requires the explicit second confirmation), then open the summary drawer.
    const checkSegmentBtn = page.getByRole('button', { name: '核对本篇', exact: true });
    await checkSegmentBtn.click();
    await expect(page.getByRole('status').filter({ hasText: /本篇还有 \d+ 题未作答/ })).toBeVisible();
    await expect(page.locator('.listen-group-warn')).toContainText('本篇还有');
    await checkSegmentBtn.click();
    await expect(checkSegmentBtn).toBeDisabled();
    await page.locator('.listen-group-result').click();
    await expect(page.getByRole('dialog', { name: '提示与讲解' })).toBeVisible();
    await expect(page.getByText('本篇答题复盘')).toBeVisible();
    await expect(page.getByText(/独立首答 B → 终选 C/)).toBeVisible();
    await expect(page.getByText('辅助效果：提示后自行改对')).toBeVisible();
    await closePaperDrawer(page);

    // Post-check click on option A -> creates independent revision #1, does NOT overwrite frozen original
    await page.getByRole('button', { name: '第 1 题', exact: true }).click();
    await page.getByRole('button', { name: /A\s*Monday/ }).click();
    await expect(page.getByText(/本篇已冻结：已记录独立订正 #1（A）/)).toBeVisible();
  });

  test('Async question-switch race: delayed hint response on L1 and Q36 never hijacks or leaks onto L2 / Q37', async ({
    page,
  }) => {
    // 1. Listening async switch race
    await page.goto('/listening?fixture=FIXTURE-LISTENING-MEETING');
    await expect(page.locator('audio')).toHaveAttribute('src', '/api/fixtures/audio/meeting-20s.wav');
    await page.locator('button[data-action="subtitles"]').click();
    await expect(page.locator('.listen-transcript')).toBeVisible();

    // Delay L1 Step-2 hint response by 500ms
    await page.route('**/segments/meeting/questions/L1/hint', async (route) => {
      await new Promise((r) => setTimeout(r, 500));
      await route.continue();
    });

    await page.getByRole('button', { name: /标红第 1 题答案句/ }).click();
    // Immediately switch to L2 while L1 hint is still in-flight!
    await page.getByRole('button', { name: '第 2 题', exact: true }).click();
    await page.waitForTimeout(700);

    // L2 MUST remain strictly at Level 1 (1/4) and NOT advance!
    await expect(page.getByRole('button', { name: /标红第 2 题答案句（1\/4）/ })).toBeVisible();
    // Switching back to L1 shows L1 cleanly reached Level 2 (2/4)
    await page.getByRole('button', { name: '第 1 题', exact: true }).click();
    await expect(page.getByRole('button', { name: /听第 1 题答案句.*（2\/4）/ })).toBeVisible();

    // 2. Reading async switch race (R03)
    await page.goto('/matching?fixture=FIXTURE-CET4-MATCH-DEMO');
    await page.route('**/questions/match-36/hint', async (route) => {
      await new Promise((r) => setTimeout(r, 500));
      await route.continue();
    });
    const matchDock = page.locator('[data-match-dock]');
    await expect(matchDock).toBeVisible();
    await expect(matchDock.locator('[data-hint-item="match-36"]')).toHaveAttribute('data-hint-level', '0');
    await matchDock.locator('[data-hint-item="match-36"]').click();
    await closePaperDrawer(page);
    await matchDock.getByRole('button', { name: '下一题', exact: true }).click();
    await page.waitForTimeout(700);

    // Q37 MUST remain at 0/3!
    await expect(matchDock.locator('[data-hint-item="match-37"]')).toHaveAttribute('data-hint-level', '0');
    await matchDock.getByRole('button', { name: '上一题', exact: true }).click();
    await expect(matchDock.locator('[data-hint-item="match-36"]')).toHaveAttribute('data-hint-level', '1');
  });

  test('L11: transcript sentence click seeks from max(segStart, cue.start - 500) and pins highlight, word lookup never seeks, manual browsing stops auto-follow until locate, and directions are skipped', async ({
    page,
  }) => {
    await page.route('**/api/vocab/lookup?*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          result: {
            lemma: 'meeting',
            phonetic: '/ˈmiːtɪŋ/',
            pos: 'n.',
            senseKey: 'meeting',
            meaningZh: '会议',
            surfaceForm: 'meeting',
          },
        }),
      });
    });
    await page.goto('/listening?fixture=FIXTURE-LISTENING-MEETING');
    const audio = page.locator('audio');
    await expect(audio).toHaveAttribute('src', '/api/fixtures/audio/meeting-20s.wav');
    await page.locator('button[data-action="subtitles"]').click();
    await expect(page.locator('.listen-transcript')).toBeVisible();
    await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.readyState)).toBeGreaterThanOrEqual(1);
    await page.locator('.listen-rate').selectOption('0.85');

    // Click s2 sentence area (badge, not a word): playback starts at 2500ms and keeps s2 highlighted during the 500ms pre-roll.
    await page.locator('[data-cue-id="s2"] .listen-speaker').click();
    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            const a = document.querySelector('audio') as HTMLAudioElement;
            const t = a.currentTime;
            if (a.paused || t < 2.45 || t >= 2.95) return false;
            const s2 = document.querySelector('[data-cue-id="s2"]');
            const s1 = document.querySelector('[data-cue-id="s1"]');
            return Boolean(s2?.classList.contains('is-active')) && !s1?.classList.contains('is-active');
          }),
        { intervals: [20, 20, 20, 20, 20], timeout: 4000 },
      )
      .toBe(true);
    await expect(page.getByRole('button', { name: '暂停', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '暂停', exact: true }).click();
    await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);

    // Manual browsing disables auto-follow while playing and offers the locate pill.
    await page.locator('button[data-action="play-segment"]').click();
    await expect(page.getByRole('button', { name: '暂停', exact: true })).toBeVisible();
    await page.locator('.listen-transcript-scroll').dispatchEvent('wheel', { deltaY: 60 });
    await expect(page.getByRole('button', { name: '定位到当前句' })).toBeVisible();
    await page.getByRole('button', { name: '定位到当前句' }).click();
    await expect(page.getByRole('button', { name: '定位到当前句' })).toHaveCount(0);
    await page.getByRole('button', { name: '暂停', exact: true }).click();
    await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);

    // Clicking a word looks it up without triggering sentence seek.
    await page.evaluate(() => {
      const a = document.querySelector('audio') as HTMLAudioElement;
      a.currentTime = 1.0;
      a.dispatchEvent(new Event('timeupdate'));
    });
    await expect(page.locator('[data-cue-id="s1"]')).toHaveClass(/is-active/);
      const wordSpan = page
        .locator('[data-cue-id="s2"] [data-word]')
        .filter({ hasText: /^meeting$/i })
        .first();
    await expect(wordSpan).toBeVisible();
    const lookupRequest = page.waitForRequest(
      (r) => new URL(r.url()).pathname === '/api/vocab/lookup' && r.method() === 'GET',
    );
    await wordSpan.click();
    const lookupUrl = new URL((await lookupRequest).url());
    expect(lookupUrl.searchParams.get('word')).toBe('meeting');
    await expect(page.getByRole('button', { name: '加入单词本' })).toBeVisible();
    expect(Math.abs((await audio.evaluate((a: HTMLAudioElement) => a.currentTime)) - 1.0)).toBeLessThan(0.05);
      await expect(page.locator('[data-cue-id="s1"]')).toHaveClass(/is-active/);
      await expect(page.locator('[data-cue-id="s2"]')).not.toHaveClass(/is-active/);

      // Option words also look up without selecting/altering an answer.
      await page.getByRole('button', { name: '收起', exact: true }).click();
      const optionWord = page.locator('.listen-qcell .paper-option-text [data-word]').first();
      await expect(optionWord).toBeVisible();
      const optionWordText = ((await optionWord.textContent()) ?? '').trim();
      const optionLookupRequest = page.waitForRequest(
        (r) =>
          new URL(r.url()).pathname === '/api/vocab/lookup' &&
          new URL(r.url()).searchParams.get('word')?.toLowerCase() === optionWordText.toLowerCase(),
      );
      await optionWord.click();
      await optionLookupRequest;
      await expect(page.getByRole('button', { name: '加入单词本' })).toBeVisible();
      await expect(page.locator('.listen-qcell .paper-option[aria-pressed="true"]')).toHaveCount(0);

      // Conversation fixture: direction cues are skipped and speaker badges distinguish W/M turns.
    await page.locator('select').first().selectOption('FIXTURE-LISTENING-CONV');
    await expect(audio).toHaveAttribute('src', '/api/fixtures/audio/conv-8-11-32s.wav');
    await page.locator('button[data-action="subtitles"]').click();
    await expect(page.locator('.listen-transcript')).toBeVisible();
    await expect(page.locator('.listen-transcript')).not.toContainText('Conversation One.');
    await expect(page.locator('[data-cue-id="u1"] .listen-speaker')).toHaveText('W');
    await expect(page.locator('[data-cue-id="u2"] .listen-speaker')).toHaveText('M');
  });

  test('official listening L2 practice opens whole sections with per-passage real clips, isolated per-segment checks, transcript seek/vocab timing, and hides dev tier terms while marking subtitles pending human review', async ({
    page,
  }) => {
    test.setTimeout(120000);
    page.setDefaultTimeout(12000);
    const backend = await startInMemoryBackend(page);
    try {
      await page.setViewportSize({ width: 800, height: 1280 });
      const checkRequests: string[] = [];
      const clipRequests: string[] = [];
      const trackRequests: string[] = [];
      page.on('request', (req) => {
        const url = new URL(req.url());
        const pathname = url.pathname;
        if (req.method() === 'POST' && /\/api\/attempts\/[^/]+\/segments\/[^/]+\/check$/.test(pathname)) {
          checkRequests.push(pathname);
        }
        if (pathname.startsWith(`/api/official/audio/${PAPER}`)) {
          if (pathname.endsWith('/clip')) clipRequests.push(url.pathname + url.search);
          else trackRequests.push(url.pathname + url.search);
        }
      });
      const catalogUrl = `/api/official/papers/${PAPER}/catalog`;
      const before = (await backend.app.inject({ url: catalogUrl })).json<OfficialCatalogView>();
      const trackUrl = before.validation?.audioUrl ?? '';
      expect(trackUrl).toMatch(new RegExp(`^/api/official/audio/${PAPER}\\?v=[a-f0-9]+$`));
      const papers = (await backend.app.inject({ url: '/api/official/papers' })).json<{
        papers: Array<{ paperId: string; listeningSections: unknown; listeningSegments: unknown }>;
      }>();
      const listed = papers.papers.find((p) => p.paperId === PAPER);
      expect(listed?.listeningSections).toEqual(before.listeningSections);
      const listedSegments = (listed?.listeningSegments ?? []) as CatalogListeningSegment[];
      expect(listedSegments.length).toBeGreaterThan(0);
      expect(listedSegments.every((seg) => seg.practiceReady === true)).toBe(true);
      expect(listedSegments.every((seg) => seg.practiceTier === 'auto_aligned_practice')).toBe(true);

      const sections = before.listeningSections;
      expect(sections.map((s) => s.id)).toEqual(['A', 'B', 'C']);
      const sectionA = sections.find((s) => s.id === 'A')!;
      const sectionB = sections.find((s) => s.id === 'B')!;
      const sectionC = sections.find((s) => s.id === 'C')!;
      expect(sectionA.segments.flatMap((s) => s.numbers)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(sectionB.segments.flatMap((s) => s.numbers)).toEqual([8, 9, 10, 11, 12, 13, 14, 15]);
      expect(sectionC.segments.flatMap((s) => s.numbers)).toEqual([16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
      // L2: practiceReady opens practice while human-review publishable stays false.
      expect(sections.every((s) => !s.publishable)).toBe(true);
      expect(sections.every((s) => s.practiceReady === true)).toBe(true);
      expect(sections.every((s) => s.segments.every((seg) => !seg.publishable && seg.practiceReady === true))).toBe(true);
      expect(before.examReady).toBe(false);
      expect(before.personalExamReady).toBe(true);
      // Metadata-only catalog: never leak cue text, transcripts, questions or answer keys.
      expect(JSON.stringify(before.listeningSections)).not.toMatch(/cues|transcript|answerKey|answer_key|spokenQuestion/i);
      const examBlocked = await backend.app.inject({
        method: 'POST',
        url: '/api/exam/attempts',
        payload: { exam: 'CET4', paperId: PAPER, examMode: 'formal' },
      });
      expect(examBlocked.statusCode).toBe(403);
      expect(examBlocked.json()).toMatchObject({ error: 'PAPER_NOT_PUBLISHABLE_FOR_EXAM' });

      await page.goto('/listening');
      const select = page.locator('select').first();
      const audio = page.locator('audio');
      await expect(select).toHaveValue(`${PAPER}|section:A`);
      await expect(select.locator('optgroup[label="练习示例"]')).toHaveCount(0);
      await expect(select.locator('option[value^="FIXTURE-"]')).toHaveCount(0);
      await expect(page.locator('.listen-preview')).toHaveCount(0);
      await expect(page.getByRole('button', { name: '提示与讲解', exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: '重练本段', exact: true })).toHaveCount(0);
      await expect(audio).toHaveAttribute('src', trackUrl);
      // No dev tier jargon (auto_aligned / timing_source / 自动对齐) is exposed; subtitles only note pending review once opened.
      await expect(page.locator('.listen-auto-note')).toHaveCount(0);
      await expect(page.locator('.listen-page')).not.toContainText(/自动对齐|auto_aligned|timing_source/);
      await expect(page.locator('[data-paper-surface] [data-item]')).toHaveCount(7);
      for (let n = 1; n <= 7; n++) {
        await expect(page.getByRole('button', { name: `第 ${n} 题`, exact: true })).toHaveCount(1);
      }
      // 真卷单列排版: questions stack vertically, and short/long options declare 2x2 or 1x4 layout.
      const qCells = page.locator('.listen-qcell');
      const q1Box = await qCells.nth(0).boundingBox();
      const q2Box = await qCells.nth(1).boundingBox();
      expect(q1Box && q2Box).toBeTruthy();
      expect(q2Box!.y).toBeGreaterThan(q1Box!.y + q1Box!.height - 2);
      expect(Math.abs(q1Box!.x - q2Box!.x)).toBeLessThan(2);
      for (const qCell of await qCells.all()) {
        await expect(qCell).toHaveAttribute('data-options-layout', /^(grid|list)$/);
      }
      const optionLayouts = await qCells.evaluateAll((cells) =>
        cells.map((cell) => {
          const texts = Array.from(cell.querySelectorAll('.paper-option-text')).map((el) =>
            (el.textContent ?? '').trim(),
          );
          const maxLen = texts.reduce((longest, text) => Math.max(longest, text.length), 0);
          const optionsEl = cell.querySelector('.paper-choice-options');
          const cols =
            optionsEl instanceof HTMLElement
              ? getComputedStyle(optionsEl).gridTemplateColumns.split(/\s+/).filter(Boolean).length
              : 0;
          const expected = maxLen <= 34 && window.innerWidth >= 640 ? 2 : 1;
          return { cols, expected };
        }),
      );
      expect(optionLayouts.length).toBeGreaterThan(0);
      for (const layout of optionLayouts) {
        expect(layout.cols).toBe(layout.expected);
      }
      const optionKeySuffix = await page
        .locator('.listen-qcell .paper-option-key')
        .first()
        .evaluate((el) => getComputedStyle(el, '::after').content);
      expect(optionKeySuffix).not.toContain(')');
      await expect(page.locator('[data-unsure-item]')).toHaveCount(7);
      for (let n = 0; n < 7; n++) {
        await expect(page.locator('.listen-qcell').nth(n).locator('[data-unsure-item]')).toHaveCount(1);
      }
      const lastQuestionBox = await page.locator('.listen-qcell').last().boundingBox();
      expect(lastQuestionBox).not.toBeNull();
      expect(lastQuestionBox!.y + lastQuestionBox!.height).toBeLessThanOrEqual(1280);
      const firstSeg = sectionA.segments[0];
      const secondSeg = sectionA.segments[1];
      const firstGroup = page.locator(`[data-segment="${firstSeg.segmentId}"]`);
      const secondGroup = page.locator(`[data-segment="${secondSeg.segmentId}"]`);
      await expect(firstGroup).toBeVisible();
      await expect(secondGroup).toBeVisible();
      await expect(firstGroup.locator('[data-group-intro]')).toContainText('based on the');
      await expect(firstGroup.locator('button[data-action="play-segment"]')).toHaveAccessibleName('播放本篇');
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.readyState)).toBeGreaterThanOrEqual(1);
      expect(await audio.evaluate((a: HTMLAudioElement) => a.currentTime)).toBeLessThan(0.5);
      const uiAttemptId = await page.evaluate(
        (paper) => localStorage.getItem(`inkprep_listen_attempt_paper_${paper}`),
        PAPER,
      );
      if (!uiAttemptId) throw new Error('missing listening attempt id');
      await firstGroup.locator('button[data-action="play-segment"]').click();
      await expect(audio).toHaveAttribute('src', trackUrl);
      await expect
        .poll(() => audio.evaluate((a: HTMLAudioElement) => a.currentTime), { timeout: 15000 })
        .toBeGreaterThan(firstSeg.startMs / 1000 + 0.35);
      expect(await audio.evaluate((a: HTMLAudioElement) => a.currentTime)).toBeLessThan(firstSeg.startMs / 1000 + 3);
      await expect(firstGroup.locator('.listen-segment-clock')).toHaveText(/^00:0\d \/ /);
      await expect(firstGroup.locator('button[data-action="play-segment"]')).toHaveAccessibleName('暂停');
      await firstGroup.locator('button[data-action="play-segment"]').click();
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
      // 断点以绝对毫秒保存到 segment_attempts.play_position_ms。
      await expect
        .poll(
          async () =>
            (
              await backend.db.queryOne('SELECT play_position_ms AS ms FROM segment_attempts WHERE attempt_id=$1 AND segment_id=$2', [uiAttemptId, firstSeg.segmentId]) as { ms: number } | undefined
            )?.ms ?? -1,
          { timeout: 8000 },
        )
        .toBeGreaterThan(firstSeg.startMs + 200);
      const savedFirstMs = (
        await backend.db.queryOne('SELECT play_position_ms AS ms FROM segment_attempts WHERE attempt_id=$1 AND segment_id=$2', [uiAttemptId, firstSeg.segmentId]) as { ms: number }
      ).ms;

      // 选择单篇后整轨音源不变，绝对位置从该篇起点恢复且保持暂停。
      await select.selectOption(`${PAPER}|${secondSeg.segmentId}`);
      await expect(audio).toHaveAttribute('src', trackUrl);
      await expect
        .poll(async () => Math.abs((await audio.evaluate((a: HTMLAudioElement) => a.currentTime)) - secondSeg.startMs / 1000))
        .toBeLessThan(0.5);
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
      // 回选第一篇时恢复绝对断点（不自动播放）。
      await select.selectOption(`${PAPER}|${firstSeg.segmentId}`);
      await expect(audio).toHaveAttribute('src', trackUrl);
      await expect
        .poll(async () => Math.abs((await audio.evaluate((a: HTMLAudioElement) => a.currentTime)) * 1000 - savedFirstMs))
        .toBeLessThan(250);
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
      await page.evaluate(() => {
        const a = document.querySelector('audio') as HTMLAudioElement;
        const w = window as unknown as { __listenPauseCalls: number; __listenLoadStarts: number };
        w.__listenPauseCalls = 0;
        w.__listenLoadStarts = 0;
        const originalPause = a.pause.bind(a);
        a.pause = () => {
          w.__listenPauseCalls++;
          return originalPause();
        };
        (a as unknown as { __cuePauseWrapped?: boolean }).__cuePauseWrapped = true;
        a.addEventListener('loadstart', () => {
          w.__listenLoadStarts++;
        });
      });
      await secondGroup.locator('button[data-action="play-segment"]').click();
      await expect
        .poll(() => audio.evaluate((a: HTMLAudioElement) => a.currentTime), { timeout: 15000 })
        .toBeGreaterThan(secondSeg.startMs / 1000 + 0.05);
      expect(await audio.evaluate((a: HTMLAudioElement) => a.currentTime)).toBeLessThan(secondSeg.startMs / 1000 + 3);
      await expect(page.locator('[data-paper-surface] [data-item]')).toHaveCount(7);
      // 离开前可经 window 事件同步 flush 当前绝对进度。
      const liveSec = await audio.evaluate((a: HTMLAudioElement) => a.currentTime);
      await page.evaluate(() => window.dispatchEvent(new Event('inkprep:flush-listening-progress')));
      await expect
        .poll(
          async () =>
            (
              await backend.db.queryOne('SELECT play_position_ms AS ms FROM segment_attempts WHERE attempt_id=$1 AND segment_id=$2', [uiAttemptId, secondSeg.segmentId]) as { ms: number } | undefined
            )?.ms ?? -1,
          { timeout: 8000 },
        )
        .toBeGreaterThan(Math.round(liveSec * 1000) - 400);

      // 单篇播放中切到播放整节：同一音源、不 pause、不重新加载、不跳回节首。
      const playWhole = page.locator('button[data-action="play-section"]');
      await expect(playWhole).toContainText('播放整节');
      const beforeWholeSec = await audio.evaluate((a: HTMLAudioElement) => a.currentTime);
      await playWhole.click();
      await expect(playWhole).toContainText('暂停整节');
      await expect(audio).toHaveAttribute('src', trackUrl);
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(false);
      const afterWholeSec = await audio.evaluate((a: HTMLAudioElement) => a.currentTime);
      expect(afterWholeSec).toBeGreaterThanOrEqual(beforeWholeSec - 0.05);
      expect(afterWholeSec).toBeLessThan(beforeWholeSec + 2);
      await expect(page.locator('.listen-segment-clock').first()).toHaveText(/^00:\d\d \/ /);
      await page.getByRole('button', { name: '第 3 题', exact: true }).click();
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(false);
      await expect(audio).toHaveAttribute('src', trackUrl);
      await expect(playWhole).toContainText('暂停整节');
      const continuity = await page.evaluate(() => {
        const w = window as unknown as { __listenPauseCalls: number; __listenLoadStarts: number };
        return { pauses: w.__listenPauseCalls, loads: w.__listenLoadStarts };
      });
      expect(continuity.pauses).toBe(0);
      expect(continuity.loads).toBe(0);

      // 暂停后继续原地续播；到达整节终点精准停止并显示整节重听。
      await playWhole.click();
      await expect(playWhole).toContainText('播放整节');
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
      const pausedAtSec = await audio.evaluate((a: HTMLAudioElement) => a.currentTime);
      await playWhole.click();
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(false);
      const resumedAtSec = await audio.evaluate((a: HTMLAudioElement) => a.currentTime);
      expect(resumedAtSec).toBeGreaterThanOrEqual(pausedAtSec - 0.05);
      expect(resumedAtSec).toBeLessThan(pausedAtSec + 2);
      const sectionStartSec = Math.min(...sectionA.segments.map((seg) => seg.startMs)) / 1000;
      const sectionEndSec = Math.max(...sectionA.segments.map((seg) => seg.endMs)) / 1000;
      await audio.evaluate(
        (a: HTMLAudioElement, t) => (a.currentTime = t),
        sectionEndSec - 0.2,
      );
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
      expect(Math.abs((await audio.evaluate((a: HTMLAudioElement) => a.currentTime)) - sectionEndSec)).toBeLessThan(0.15);
      await expect(playWhole).toContainText('整节重听');
      await playWhole.click();
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(false);
      await expect
        .poll(() => audio.evaluate((a: HTMLAudioElement) => a.currentTime))
        .toBeLessThan(sectionStartSec + 3);
      await expect(audio).toHaveAttribute('src', trackUrl);
      await playWhole.click();
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);

      // Per-segment check only freezes that segment; sibling segments stay editable and unchecked.
      const firstCheck = firstGroup.getByRole('button', { name: '核对本篇', exact: true });
      const secondCheck = secondGroup.getByRole('button', { name: '核对本篇', exact: true });
      await expect(firstCheck).toBeEnabled();
      await expect(secondCheck).toBeEnabled();
      await firstCheck.click();
      await expect(page.getByRole('status').filter({ hasText: /本篇还有 \d+ 题未作答/ })).toBeVisible();
      await expect(firstGroup.locator('.listen-group-warn')).toBeVisible();
      await expect(secondGroup.locator('.listen-group-warn')).toHaveCount(0);
      await firstCheck.click();
      await expect(firstCheck).toBeDisabled();
      await expect(firstGroup.getByText(/盲听首答/)).toBeVisible();
      await expect(secondCheck).toBeEnabled();
      await expect(secondGroup.getByText(/盲听首答/)).toHaveCount(0);
      expect(checkRequests.some((path) => path.includes(`/segments/${firstSeg.segmentId}/check`))).toBe(true);
      expect(checkRequests.some((path) => path.includes(`/segments/${secondSeg.segmentId}/check`))).toBe(false);
      const [firstViewRes, secondViewRes] = await Promise.all([
        backend.app.inject({
          url: `/api/attempts/${uiAttemptId}?segmentId=${encodeURIComponent(firstSeg.segmentId)}`,
        }),
        backend.app.inject({
          url: `/api/attempts/${uiAttemptId}?segmentId=${encodeURIComponent(secondSeg.segmentId)}`,
        }),
      ]);
      expect(firstViewRes.statusCode).toBe(200);
      expect(secondViewRes.statusCode).toBe(200);
      const firstView = firstViewRes.json<{
        segment: { segmentChecked: boolean };
        questions: Array<{ isChecked: boolean }>;
      }>();
      const secondView = secondViewRes.json<{
        segment: { segmentChecked: boolean };
        questions: Array<{ isChecked: boolean }>;
      }>();
      expect(firstView.segment.segmentChecked).toBe(true);
      expect(firstView.questions.every((q) => q.isChecked)).toBe(true);
      expect(secondView.segment.segmentChecked).toBe(false);
      expect(secondView.questions.every((q) => !q.isChecked)).toBe(true);

      // Subtitles, seeking and vocabulary lookup stay on the absolute recording timeline.
      const offsetSeg = sectionA.segments[2] ?? sectionA.segments.find((seg) => seg.startMs > 3000);
      expect(offsetSeg).toBeTruthy();
      expect(offsetSeg.startMs).toBeGreaterThan(3000);
      await select.selectOption(`${PAPER}|${offsetSeg.segmentId}`);
      await expect(audio).toHaveAttribute('src', trackUrl);
      await expect
        .poll(() => audio.evaluate((a: HTMLAudioElement) => a.readyState), { timeout: 15000 })
        .toBeGreaterThanOrEqual(1);
      await expect
        .poll(async () => Math.abs((await audio.evaluate((a: HTMLAudioElement) => a.currentTime)) - offsetSeg.startMs / 1000))
        .toBeLessThan(0.5);
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
      const offsetGroup = page.locator(`[data-segment="${offsetSeg.segmentId}"]`);
      await expect(offsetGroup.locator('.listen-segment-clock')).toHaveText(/^00:00 \/ /);
      await offsetGroup.locator('button[data-action="play-segment"]').click();
      await expect
        .poll(() => audio.evaluate((a: HTMLAudioElement) => a.currentTime), { timeout: 15000 })
        .toBeGreaterThan(offsetSeg.startMs / 1000 + 0.05);
      expect(await audio.evaluate((a: HTMLAudioElement) => a.currentTime)).toBeLessThan(offsetSeg.startMs / 1000 + 3);
      await offsetGroup.locator('button[data-action="play-segment"]').click();
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);

      const subsResponse = page.waitForResponse(
        (r) =>
          r.request().method() === 'POST' &&
          new URL(r.url()).pathname === `/api/attempts/${uiAttemptId}/segments/${offsetSeg.segmentId}/subtitles`,
      );
      await offsetGroup.locator('button[data-action="subtitles"]').click();
      const subs = await subsResponse;
      expect(subs.ok()).toBeTruthy();
      const subsBody = (await subs.json()) as {
        cues: Array<{ id: string; kind: string; rangeMs: [number, number]; text: string }>;
      };
      const cue = subsBody.cues.find(
        (item) =>
          item.kind === 'utterance' &&
          item.text.trim().length > 0 &&
          item.rangeMs[1] - item.rangeMs[0] >= 500 &&
          item.rangeMs[0] >= offsetSeg.startMs &&
          item.rangeMs[1] <= offsetSeg.endMs,
      );
      expect(cue).toBeTruthy();
      if (!cue) throw new Error('missing listening cue');
      await expect(offsetGroup.locator('.listen-transcript')).toContainText(cue.text);
      await expect(offsetGroup.locator('.listen-auto-note')).toContainText('字幕待人工校对');
      const cueLocator = offsetGroup.locator(`[data-cue-id="${cue.id}"]`);
      const cueTargetMs = Math.max(offsetSeg.startMs, cue.rangeMs[0] - 500);
      await page.evaluate(() => {
        const a = document.querySelector('audio') as HTMLAudioElement;
        const w = window as unknown as { __listenPauseCalls: number };
        if (!w.__listenPauseCalls) w.__listenPauseCalls = 0;
        if (!(a as unknown as { __cuePauseWrapped?: boolean }).__cuePauseWrapped) {
          (a as unknown as { __cuePauseWrapped?: boolean }).__cuePauseWrapped = true;
          const originalPause = a.pause.bind(a);
          a.pause = () => {
            w.__listenPauseCalls++;
            return originalPause();
          };
        }
        w.__listenPauseCalls = 0;
      });
      // 点字幕句立即从 max(篇首, 句首 - 500ms) 播放，播放中不 pause、不切源。
      await cueLocator.click({ position: { x: 6, y: 8 } });
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(false);
      await expect
        .poll(() => audio.evaluate((a: HTMLAudioElement, target) => Math.abs(a.currentTime * 1000 - target), cueTargetMs), {
          timeout: 5000,
          intervals: [20, 20, 20, 20, 20],
        })
        .toBeLessThan(1200);
      expect(
        await page.evaluate(() => (window as unknown as { __listenPauseCalls: number }).__listenPauseCalls),
      ).toBe(0);
      await expect(audio).toHaveAttribute('src', trackUrl);
      await offsetGroup.locator('button[data-action="play-segment"]').click();
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);

      const cueSec = cue.rangeMs[0] / 1000 + 0.1;
      const mediaBefore = await audio.evaluate((a: HTMLAudioElement, t) => {
        a.currentTime = t;
        a.dispatchEvent(new Event('timeupdate'));
        return a.currentTime;
      }, cueSec);
      await expect(cueLocator).toHaveClass(/is-active/);
      const wordMatch = /[A-Za-z][A-Za-z'-]{2,}/.exec(cue.text);
      expect(wordMatch).not.toBeNull();
      if (!wordMatch) throw new Error('missing cue word');
      const escapedWord = wordMatch[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const wordSpan = cueLocator
        .locator('[data-word]')
        .filter({ hasText: new RegExp(`^${escapedWord}$`) })
        .first();
      await expect(wordSpan).toBeVisible();
      const lookupResponse = page.waitForResponse(
        (r) => new URL(r.url()).pathname === '/api/vocab/lookup' && r.request().method() === 'GET',
      );
      await wordSpan.click();
      expect((await lookupResponse).ok()).toBeTruthy();
      const mediaAfter = await audio.evaluate((a: HTMLAudioElement) => a.currentTime);
      expect(Math.abs(mediaAfter - mediaBefore)).toBeLessThan(0.05);
      await expect(cueLocator).toHaveClass(/is-active/);
      const saveButton = page.getByRole('button', { name: '加入单词本' });
      await expect(saveButton).toBeEnabled();
      const saveRequest = page.waitForRequest(
        (r) => new URL(r.url()).pathname === '/api/vocab' && r.method() === 'POST',
      );
      await saveButton.click();
      const savedPayload = (await saveRequest).postDataJSON() as {
        sentence?: string;
        audioTimeMs?: number;
      };
      const expectedAudioMs = mediaAfter * 1000;
      const savedAudioMs = Number(savedPayload.audioTimeMs);
      expect(savedPayload.sentence).toBe(cue.text);
      expect(typeof savedPayload.audioTimeMs).toBe('number');
      expect(Math.abs(savedAudioMs - expectedAudioMs)).toBeLessThan(600);
      expect(savedAudioMs).toBeGreaterThanOrEqual(cue.rangeMs[0]);
      expect(savedAudioMs).toBeLessThan(cue.rangeMs[1]);

      // Full human verification (L3) keeps practiceReady but removes the auto-aligned label and opens publishable.
      await verifyListeningSegments(backend.app, () => true);
      const full = (await backend.app.inject({ url: catalogUrl })).json<OfficialCatalogView>();
      expect(full.listeningSections.every((s) => s.publishable)).toBe(true);
      expect(full.listeningSections.every((s) => s.practiceReady === true)).toBe(true);
      expect(full.listeningSections.every((s) => s.segments.every((seg) => seg.publishable && seg.practiceReady === true))).toBe(true);
      expect(full.examReady).toBe(true);
      expect(full.personalExamReady).toBe(true);
      const fullTrackUrl = full.validation?.audioUrl ?? '';
      expect(fullTrackUrl).toMatch(new RegExp(`^/api/official/audio/${PAPER}\\?v=[a-f0-9]+$`));
      await page.reload();
      const select2 = page.locator('select').first();
      const audio2 = page.locator('audio');
      await expect(select2).toHaveValue(`${PAPER}|section:A`);
      await expect(select2.locator(`option[value="${PAPER}|section:A"]`)).toBeEnabled();
      await expect(audio2).toHaveAttribute('src', fullTrackUrl);
      await expect(page.locator('.listen-auto-note')).toHaveCount(0);
      await expect(page.locator('.listen-page')).not.toContainText(/自动对齐|auto_aligned|timing_source/);
      await expect(page.locator('[data-paper-surface] [data-item]')).toHaveCount(7);
      // 全程只请求带版本号的整轨原始音频，绝不请求 /clip。
      expect(clipRequests).toEqual([]);
      expect(trackRequests.length).toBeGreaterThan(0);
      expect(trackRequests.every((url) => url === trackUrl || url === fullTrackUrl)).toBe(true);
    } finally {
      await backend.close();
    }
  });
});

test('switching questions discards the previous dictionary response', async ({ page }) => {
  await page.goto('/matching?fixture=FIXTURE-CET4-MATCH-DEMO');
  const matchDock = page.locator('[data-match-dock]');
  await expect(matchDock).toBeVisible();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/vocab/lookup?*', async (route) => {
    await gate;
    await route.continue();
  });
  const requested = page.waitForRequest('**/api/vocab/lookup?*');
  await page.locator('[data-word]').first().click();
  await requested;
  await matchDock.getByRole('button', { name: '下一题', exact: true }).click();
  const completed = page.waitForResponse('**/api/vocab/lookup?*');
  release();
  expect((await completed).ok()).toBeTruthy();
  const save = page.getByRole('button', { name: '加入单词本' });
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await expect(save).toHaveCount(0);
  await page.locator('[data-word]').first().click();
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.getByRole('button', { name: '已收藏' })).toBeDisabled();
  await page.goto('/review');
  await expect(page.getByRole('button', { name: '回跳原卷' })).toHaveCount(0);
  await page.getByRole('button', { name: '查看示例收藏' }).click();
  await page.getByRole('button', { name: '回跳原卷' }).first().click();
  await expect(page.locator('[data-match-dock] .match-dock-no')).toHaveText('第 37 题');
});
