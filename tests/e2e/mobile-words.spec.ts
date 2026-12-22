import { expect, test, type Page } from '@playwright/test';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { formatClockMs } from '../../shared/audioClock.js';
import type {
  AudioWindow,
  RateWordResult,
  ReviewWord,
  TodaySummary,
} from '../../shared/mobileReview.js';
import {
  PAPER,
  releasePaper,
  startInMemoryBackend,
  type InMemoryBackend,
} from './helpers.js';

async function injectJson<T>(
  app: FastifyInstance,
  options: InjectOptions,
  expectedStatus = 200,
): Promise<T> {
  const res = await app.inject(options);
  expect(res.statusCode, res.body.slice(0, 300)).toBe(expectedStatus);
  return res.json<T>();
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const layout = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth + 1);
}

async function createPracticeAttempt(backend: InMemoryBackend): Promise<string> {
  const body = await injectJson<{ attemptId: string }>(
    backend.app,
    { method: 'POST', url: '/api/attempts', payload: { paperId: PAPER, mode: 'practice' } },
    201,
  );
  return body.attemptId;
}

async function saveWord(
  backend: InMemoryBackend,
  params: {
    word: string;
    sentence: string;
    itemId: string;
    audioTimeMs?: number;
  },
): Promise<string> {
  const res = await backend.app.inject({
    method: 'POST',
    url: '/api/vocab',
    payload: {
      word: params.word,
      sentence: params.sentence,
      paperId: PAPER,
      itemId: params.itemId,
      ...(params.audioTimeMs === undefined ? {} : { audioTimeMs: params.audioTimeMs }),
    },
  });
  expect([200, 201], res.body.slice(0, 200)).toContain(res.statusCode);
  const body = res.json() as { vocabId?: string; entry?: { vocabId?: string } };
  const vocabId = body.vocabId ?? body.entry?.vocabId;
  expect(vocabId, 'saved vocab id').toBeTruthy();
  return vocabId!;
}

async function fetchMobileWords(backend: InMemoryBackend): Promise<ReviewWord[]> {
  const res = await injectJson<{ words: ReviewWord[] }>(backend.app, { url: '/api/mobile/words' });
  return res.words;
}

async function rateWord(page: Page, rating: 'again' | 'hard' | 'known'): Promise<RateWordResult> {
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      /\/api\/mobile\/words\/[^/]+\/rate$/.test(new URL(response.url()).pathname),
  );
  await page.locator(`[data-rating="${rating}"]`).click();
  const response = await responsePromise;
  expect(response.ok()).toBeTruthy();
  return response.json() as Promise<RateWordResult>;
}

test.describe('Mobile Today & Words E2E (round 6, 390x844)', () => {
  test('M-01/M-02/M-05 Today empty state, full-practice entry, cross-device progress, reload and landscape', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const backend = await startInMemoryBackend(page);
    try {
      // Empty library: Today renders zero counts and an explicit empty resume state.
      await page.goto('/today');
      await expect(page.locator('.mobile-review.mobile-today')).toBeVisible();
      await expect(page.getByRole('heading', { name: '今日复习', exact: true })).toBeVisible();
      await expect(page.getByTestId('today-due-count')).toHaveText('0');
      await expect(page.getByTestId('today-mistake-count')).toHaveText('0');
      await expect(page.locator('[data-today-quick-practice]')).toBeVisible();
      await expect(page.getByRole('link', { name: /开始背词/ })).toHaveAttribute('href', '/words');
      await expect(page.getByRole('link', { name: /重刷错题/ })).toHaveAttribute('href', '/mistakes');
      await expect(page.locator('[data-today-intensive-link]')).toHaveAttribute('href', '/intensive');
      await expect(page.locator('[data-today-settings-link]')).toHaveAttribute('href', '/settings');
      await expect(page.locator('[data-today-full-link]')).toHaveAttribute('href', '/?full=1');
      await expect(page.locator('.mobile-tabbar')).toBeVisible();
      await expect(page.locator('.mobile-tab-link')).toHaveCount(4);
      await expectNoHorizontalOverflow(page);

      // Empty words library: explicit empty state with real-practice collection entry.
      await page.goto('/words');
      const emptyWords = page.getByTestId('words-empty');
      await expect(emptyWords).toBeVisible();
      await expect(emptyWords).toContainText('词本还是空的');
      await expect(page.getByRole('link', { name: '去阅读收藏' })).toHaveAttribute('href', '/practice');
      await expect(page.getByRole('link', { name: '去听力收藏' })).toHaveAttribute('href', '/listening');
      await expectNoHorizontalOverflow(page);

      await page.goto('/today');
      // Seed the same formal data a tablet practice would write: 3 saved words, 1 wrong answer, 1 listening position.
      await releasePaper(backend.app);
      const attemptId = await createPracticeAttempt(backend);
      const segment = await backend.db.queryOne(`SELECT segment_id, start_ms, end_ms FROM listening_segments
           WHERE paper_id = $1 ORDER BY start_ms ASC LIMIT 1`, [PAPER]) as { segment_id: string; start_ms: number; end_ms: number };
      expect(segment).toBeTruthy();
      const progressMs = Math.max(
        1_000,
        Math.min(Math.round(segment.end_ms) - 1_000, Math.round(segment.start_ms) + 45_000),
      );
      await injectJson(
        backend.app,
        {
          method: 'POST',
          url: `/api/attempts/${attemptId}/segments/${encodeURIComponent(segment.segment_id)}/progress`,
          payload: { playPositionMs: progressMs },
        },
        200,
      );
      await injectJson(
        backend.app,
        {
          method: 'POST',
          url: `/api/attempts/${attemptId}/questions/${PAPER}-46/check`,
          payload: { selectedAnswer: 'B', actionId: 'mobile-e2e-today-wrong' },
        },
        200,
      );
      await saveWord(backend, {
        word: 'accomplish',
        sentence: 'Students can accomplish more when goals are clear.',
        itemId: `${PAPER}-46`,
      });
      await saveWord(backend, {
        word: 'abandon',
        sentence: 'Do not abandon your plan when it gets difficult.',
        itemId: `${PAPER}-46`,
      });
      await saveWord(backend, {
        word: 'benefit',
        sentence: 'Many students benefit from reading every day.',
        itemId: `${PAPER}-46`,
      });

      // Mobile refresh/return sees tablet progress immediately.
      await page.reload();
      await expect(page.getByTestId('today-due-count')).toHaveText('3');
      await expect(page.getByTestId('today-mistake-count')).toHaveText('1');
      await expect(page.getByTestId('today-resume-position')).toContainText(
        `已听到 ${formatClockMs(progressMs)}`,
      );
      const resumeLink = page.getByRole('link', { name: '继续精听' });
      await expect(resumeLink).toHaveAttribute(
        'href',
        `/intensive?segment=${encodeURIComponent(segment.segment_id)}`,
      );
      const today = await injectJson<TodaySummary>(backend.app, { url: '/api/mobile/today' });
      expect(today.dueCount).toBe(3);
      expect(today.mistakeCount).toBe(1);
      expect(today.resume?.segmentId).toBe(segment.segment_id);
      expect(today.resume?.positionMs).toBe(progressMs);

      // Compact landscape: no horizontal overflow, bottom navigation folds into the icon rail.
      await page.setViewportSize({ width: 844, height: 390 });
      await expect(page.locator('.mobile-review.mobile-today')).toBeVisible();
      await expect(page.getByTestId('today-due-count')).toBeVisible();
      await expect(page.locator('.mobile-tabbar.is-rail')).toBeVisible();
      await expectNoHorizontalOverflow(page);
    } finally {
      await backend.close();
    }
  });

  test('M-03 Words flip card, 3-card reappearance after 不认识, SRS persistence and 易错 filter', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const backend = await startInMemoryBackend(page);
    try {
      await saveWord(backend, {
        word: 'abandon',
        sentence: 'Do not abandon your plan when it gets difficult.',
        itemId: `${PAPER}-46`,
      });
      await saveWord(backend, {
        word: 'accomplish',
        sentence: 'Students can accomplish more when goals are clear.',
        itemId: `${PAPER}-46`,
      });
      await saveWord(backend, {
        word: 'benefit',
        sentence: 'Many students benefit from reading every day.',
        itemId: `${PAPER}-46`,
      });
      await saveWord(backend, {
        word: 'consistent',
        sentence: 'Her effort is consistent and impressive.',
        itemId: `${PAPER}-46`,
      });

      await page.goto('/words');
      await expect(page.locator('.mobile-review.mobile-words')).toBeVisible();
      await expect(page.locator('[data-testid="words-progress"]')).toHaveText('0 / 4');
      await expectNoHorizontalOverflow(page);

      const flash = page.getByTestId('flashcard');
      await expect(flash).toBeVisible();
      const firstWord = await flash.getAttribute('data-word');
      expect(firstWord).toBeTruthy();
      await expect(flash.locator('.mobile-context strong')).toHaveCount(1);
      await expect(flash.getByRole('button', { name: '点击翻面看释义' })).toBeVisible();

      // Flip card shows the CET4 primary meaning and lapse meta.
      await flash.getByRole('button', { name: '点击翻面看释义' }).click();
      const meaning = page.getByTestId('word-meaning');
      await expect(meaning).toBeVisible();
      expect((await meaning.textContent())?.trim().length ?? 0).toBeGreaterThan(0);
      await expect(page.getByTestId('word-meta')).toContainText('已忘 0 次');
      await flash.getByRole('button', { name: '点击返回正面' }).click();
      await expect(flash.getByRole('button', { name: '点击翻面看释义' })).toBeVisible();

      // 不认识: unified SRS sets stage=1 / lapse +1 / 10min cross-session interval and reappears after 3 cards.
      const againResult = await rateWord(page, 'again');
      expect(againResult.stage).toBe(1);
      expect(againResult.lapseCount).toBe(1);
      expect(againResult.dueAtMs).toBeGreaterThan(Date.now());
      expect(againResult.dueAtMs).toBeLessThanOrEqual(Date.now() + 11 * 60_000);
      await expect(page.getByRole('status')).toContainText('3 张卡后');
      await expect(page.locator('[data-testid="words-progress"]')).toHaveText('0 / 4');
      await expect(flash).not.toHaveAttribute('data-word', firstWord!);

      for (let count = 0; count < 3; count += 1) {
        const currentWord = await flash.getAttribute('data-word');
        expect(currentWord).toBeTruthy();
        expect(currentWord).not.toBe(firstWord);
        const result = await rateWord(page, 'known');
        expect(result.stage).toBe(1);
        expect(result.dueAtMs - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
        await expect(flash).not.toHaveAttribute('data-word', currentWord!);
      }

      // After exactly 3 other cards the forgotten card returns in the same session.
      await expect(flash).toHaveAttribute('data-word', firstWord!);
      await expect(page.locator('[data-testid="words-progress"]')).toHaveText('3 / 4');

      const finalResult = await rateWord(page, 'known');
      expect(finalResult.stage).toBe(2);
      expect(finalResult.lapseCount).toBe(1);
      await expect(page.locator('[data-testid="words-progress"]')).toHaveText('4 / 4');
      await expect(page.getByTestId('words-empty')).toContainText('今日待复习已完成');

      const wordsAfter = await fetchMobileWords(backend);
      const forgotten = wordsAfter.find((word) => word.word === firstWord);
      expect(forgotten?.stage).toBe(2);
      expect(forgotten?.lapseCount).toBe(1);
      expect(forgotten?.dueAtMs).toBeGreaterThan(Date.now());
      expect(wordsAfter.filter((word) => word.stage >= 1)).toHaveLength(4);
      const today = await injectJson<TodaySummary>(backend.app, { url: '/api/mobile/today' });
      expect(today.dueCount).toBe(0);

      // Reload keeps the SRS progress: no due cards left today.
      await page.reload();
      await expect(page.getByTestId('words-empty')).toContainText('今日暂无到期单词');

      // 易错 filter surfaces only the forgotten word with its lapse count.
      await page.getByRole('button', { name: '易错', exact: true }).click();
      await expect(flash).toHaveAttribute('data-word', firstWord!);
      await expect(page.locator('.mobile-stage-chip')).toContainText('阶段 2/5');
      await expect(page.locator('[data-testid="words-progress"]')).toHaveText('0 / 1');
      await flash.getByRole('button', { name: '点击翻面看释义' }).click();
      await expect(page.getByTestId('word-meta')).toContainText('已忘 1 次');
      const secondAgain = await rateWord(page, 'again');
      expect(secondAgain.stage).toBe(1);
      expect(secondAgain.lapseCount).toBe(2);
      await flash.getByRole('button', { name: '点击翻面看释义' }).click();
      await expect(page.getByTestId('word-meta')).toContainText('已忘 2 次');
      await expect(page.locator('.mobile-stage-chip')).toContainText('阶段 1/5');
      const finalWords = await fetchMobileWords(backend);
      expect(finalWords.find((word) => word.word === firstWord)?.lapseCount).toBe(2);
    } finally {
      await backend.close();
    }
  });

  test('M-03 Words 查义, 6-stage SRS progression, hard downgrade, listening original sentence and landscape', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 390, height: 844 });
    const backend = await startInMemoryBackend(page);
    try {
      await saveWord(backend, {
        word: 'abandon',
        sentence: 'Do not abandon your plan when it gets difficult.',
        itemId: `${PAPER}-46`,
      });
      const listeningSentence =
        'A terrified cat has survived a five-mile round trip under the engine cover of a car on a school run.';
      await saveWord(backend, {
        word: 'survive',
        sentence: listeningSentence,
        itemId: 'CET4-2025-12-1-01',
      });

      const seeded = await fetchMobileWords(backend);
      const surviveWord = seeded.find((word) => word.word === 'survive');
      expect(surviveWord?.audio, 'listening word must carry an audio window').toBeTruthy();
      if (!surviveWord?.audio) throw new Error('listening word must carry an audio window');
      const audioWindow: AudioWindow = surviveWord.audio;
      expect(audioWindow.url).toContain(`/api/official/audio/${PAPER}`);
      expect(audioWindow.endMs).toBeGreaterThan(audioWindow.startMs);

      // Stub media playback so the test verifies window seeking without decoding the real 4MB track.
      await page.addInitScript(() => {
        // Test hook for media playback; the page only needs to record the requested src/time.
        const state = window as Window & {
          __mobileAudioPlays?: Array<{ src: string | null; currentTime: number }>;
        };
        state.__mobileAudioPlays = [];
        HTMLMediaElement.prototype.play = function play(this: HTMLMediaElement) {
          state.__mobileAudioPlays?.push({
            src: this.getAttribute('src'),
            currentTime: this.currentTime,
          });
          // CueAudioPlayer checks `el.paused` after play() resolves; emulate an active media element.
          Object.defineProperty(this, 'paused', { configurable: true, value: false });
          return Promise.resolve();
        };
      });

      await page.goto('/words');
      await page.getByRole('button', { name: '词表', exact: true }).click();

      // 词表搜索 → 单卡复习 → 查义 panel from the real local CET4 dictionary.
      const search = page.getByRole('searchbox', { name: '搜索词表' });
      await search.fill('abandon');
      const abandonRow = page.getByRole('button', { name: '复习单词 abandon' });
      await expect(abandonRow).toBeVisible();
      await expect(page.getByRole('button', { name: '复习单词 survive' })).toHaveCount(0);
      await abandonRow.click();

      const flash = page.getByTestId('flashcard');
      await expect(flash).toHaveAttribute('data-word', 'abandon');
      await expect(flash.locator('.mobile-context strong')).toHaveText('abandon');
      await expect(page.locator('.mobile-phonetic')).toHaveText('/əˈbændən/');

      const lookupPromise = page.waitForResponse(
        (response) =>
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname === '/api/vocab/lookup' &&
          (new URL(response.url()).searchParams.get('word') ?? '').includes('abandon'),
      );
      await flash.getByRole('button', { name: '查义' }).click();
      expect((await lookupPromise).ok()).toBeTruthy();
      const lookupPanel = page.getByRole('region', { name: '词典查义' });
      await expect(lookupPanel).toBeVisible();
      await expect(lookupPanel).toContainText('查义 · abandon');
      await expect(lookupPanel).toContainText('/əˈbændən/');
      await expect(lookupPanel).toContainText('放弃');
      await expect(lookupPanel).toContainText('放任');
      await lookupPanel.getByRole('button', { name: '收起' }).click();
      await expect(lookupPanel).toBeHidden();

      // Unified SRS progression: 0 -> 1 (1d) -> 2 (4d) -> 3 (9d) -> 4 (20+d) -> 5 (30+d) -> 5 (30+d).
      const knownSteps = [
        { currentStage: 0, preview: '1 天后', nextStage: 1, label: '初识', minDays: 0.9 },
        { currentStage: 1, preview: '4 天后', nextStage: 2, label: '巩固', minDays: 3.9 },
        { currentStage: 2, preview: '9 天后', nextStage: 3, label: '熟悉', minDays: 8.9 },
        { currentStage: 3, preview: '20+ 天后', nextStage: 4, label: '牢记', minDays: 14 },
        { currentStage: 4, preview: '30+ 天后', nextStage: 5, label: '已掌握', minDays: 29 },
        { currentStage: 5, preview: '30+ 天后', nextStage: 5, label: '已掌握', minDays: 29 },
      ];
      for (const step of knownSteps) {
        if (step.currentStage !== 0) {
          await page.getByRole('button', { name: '复习单词 abandon' }).click();
        }
        await expect(flash).toHaveAttribute('data-stage', String(step.currentStage));
        await expect(page.locator('.mobile-stage-chip')).toContainText(`阶段 ${step.currentStage}/5`);
        await expect(
          page.locator('[data-rating="known"] .mobile-rating-hint'),
        ).toHaveText(step.preview);
        const result = await rateWord(page, 'known');
        expect(result.stage).toBe(step.nextStage);
        expect(result.dueAtMs - Date.now()).toBeGreaterThan(step.minDays * 24 * 60 * 60 * 1000);
        const row = page.getByRole('button', { name: '复习单词 abandon' });
        await expect(row).toBeVisible();
        await expect(row.locator('.mobile-word-row-side strong')).toHaveText(step.label);
      }

      // At stage 5, 模糊 downgrades into short-term consolidation (stage 2, 1 day) under unified SRS.
      await page.getByRole('button', { name: '复习单词 abandon' }).click();
      await expect(page.locator('[data-rating="hard"] .mobile-rating-hint')).toHaveText('1 天后');
      const hardResult = await rateWord(page, 'hard');
      expect(hardResult.stage).toBe(2);
      expect(hardResult.dueAtMs - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
      const downgradedRow = page.getByRole('button', { name: '复习单词 abandon' });
      await expect(downgradedRow.locator('.mobile-word-row-side strong')).toHaveText('巩固');

      // Listening-sourced word: original sentence highlight + CueAudioPlayer window playback and end stop.
      await search.fill('survive');
      await page.getByRole('button', { name: '复习单词 survive' }).click();
      await expect(flash).toHaveAttribute('data-word', 'survive');
      await expect(flash.locator('.mobile-context strong')).toHaveText(/survive/i);
      const player = flash.locator('[data-cue-audio-player]');
      await expect(player).toBeVisible();
      const audioToggle = player.locator('[data-cue-audio-toggle]');
      await expect(audioToggle).toHaveAttribute('aria-label', '播放音频');
      await audioToggle.click();
      await expect(audioToggle).toHaveAttribute('aria-label', '暂停音频');
      const plays = await page.evaluate(() => {
        // Read the playback log installed by the init script above.
        const state = window as Window & {
          __mobileAudioPlays?: Array<{ src: string | null; currentTime: number }>;
        };
        return state.__mobileAudioPlays ?? [];
      });
      expect(plays.length).toBeGreaterThan(0);
      expect(plays.at(-1)?.src).toBe(audioWindow.url);
      expect(plays.at(-1)?.currentTime).toBeCloseTo(audioWindow.startMs / 1000, 2);
      await player.locator('audio.cue-audio__el').evaluate((el: HTMLAudioElement, endMs: number) => {
        Object.defineProperty(el, 'currentTime', {
          value: endMs / 1000,
          configurable: true,
        });
        el.dispatchEvent(new Event('timeupdate'));
      }, audioWindow.endMs);
      await expect(audioToggle).toHaveAttribute('aria-label', '播放音频');
      await expectNoHorizontalOverflow(page);

      // Compact landscape: card and rating remain usable and never overflow horizontally.
      await page.setViewportSize({ width: 844, height: 390 });
      await expect(flash).toBeVisible();
      const knownButton = page.locator('[data-rating="known"]');
      await knownButton.scrollIntoViewIfNeeded();
      await expect(knownButton).toBeInViewport();
      await expectNoHorizontalOverflow(page);
    } finally {
      await backend.close();
    }
  });
});
