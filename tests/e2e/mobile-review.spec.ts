import { expect, test, type Page, type Request } from '@playwright/test';
import type { FastifyInstance, InjectOptions } from 'fastify';
import {
  PAPER,
  releasePaper,
  startInMemoryBackend,
  type InMemoryBackend,
} from './helpers.js';

interface MobileCueView {
  id: string;
  sentenceId: string | null;
  kind: 'direction' | 'utterance' | 'question' | 'silence';
  speaker?: string;
  startMs: number;
  endMs: number;
  text: string;
}

interface MobileTrackView {
  paperId: string;
  segmentId: string;
  title: string;
  url: string;
  startMs: number;
  endMs: number;
  positionMs: number;
  cues: MobileCueView[];
  paperLabel?: string;
  itemId?: string;
}

async function injectJson<T>(
  app: FastifyInstance,
  options: InjectOptions,
  expectedStatus = 200,
): Promise<T> {
  const res = await app.inject(options);
  expect(res.statusCode, res.body.slice(0, 300)).toBe(expectedStatus);
  return res.json<T>();
}

async function createPracticeAttempt(backend: InMemoryBackend): Promise<string> {
  const body = await injectJson<{ attemptId: string }>(
    backend.app,
    { method: 'POST', url: '/api/attempts', payload: { paperId: PAPER, mode: 'practice' } },
    201,
  );
  return body.attemptId;
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1);
}

async function seedMistakes(backend: InMemoryBackend): Promise<{ attemptId: string; matchItemId: string }> {
  const attemptId = await createPracticeAttempt(backend);
  const check = async (itemId: string, payload: Record<string, unknown>, actionId: string) => {
    await injectJson(
      backend.app,
      {
        method: 'POST',
        url: `/api/attempts/${attemptId}/questions/${itemId}/check`,
        payload: { ...payload, actionId },
      },
      200,
    );
  };
  // Q46: wrong answer (correct A, answered B), no unsure mark.
  await check(`${PAPER}-46`, { selectedAnswer: 'B' }, 'mobile-e2e-q46');
  // Q47: correct answer (C) but marked unsure.
  await check(`${PAPER}-47`, { selectedAnswer: 'C', confidence: 'unsure' }, 'mobile-e2e-q47');

  const matchRow = await backend.db.queryOne(`SELECT item_id, payload_json
       FROM items
       WHERE paper_id = $1 AND type = 'paragraph_match'
         AND transcription_state = 'reviewed' AND key_state = 'reviewed'
         AND evidence_state = 'reviewed'
       ORDER BY printed_no LIMIT 1`, [PAPER]) as { item_id: string; payload_json: string } | undefined;
  expect(matchRow, 'official paper must contain a reviewed paragraph matching item').toBeTruthy();
  const payload = JSON.parse(matchRow!.payload_json) as { answerKey?: string };
  const correctAnswer = String(payload.answerKey || 'A');
  const wrongOption = correctAnswer === 'A' ? 'B' : 'A';
  await check(matchRow!.item_id, { selectedAnswer: wrongOption }, 'mobile-e2e-match');
  return { attemptId, matchItemId: matchRow!.item_id };
}

function displayedCueText(cue: MobileCueView) {
  const explicit = (cue.speaker ?? '').trim();
  if (explicit) return cue.text.trim();
  const match = /^\s*([MW])\s*[:：]\s*/i.exec(cue.text);
  return (match ? cue.text.slice(match[0].length) : cue.text).trim();
}

async function audioState(page: Page) {
  return page.locator('audio').evaluate((el: HTMLAudioElement) => ({
    currentTime: el.currentTime,
    currentMs: el.currentTime * 1000,
    paused: el.paused,
    playbackRate: el.playbackRate,
    readyState: el.readyState,
    src: el.getAttribute('src'),
  }));
}

test.describe('Mobile review E2E (mistakes & intensive listening, 390x844)', () => {
  test('M-04 mistakes: type/unsure filters, re-answer without mutating original, evidence/explanation, mastery persistence', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const backend = await startInMemoryBackend(page);
    try {
      const { attemptId, matchItemId } = await seedMistakes(backend);
      const originalBefore = await backend.db.queryOne(`SELECT draft_answer, first_independent_answer, is_correct, confidence, checked_at
           FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [attemptId, `${PAPER}-46`]);

      const mistakes = await injectJson<{
        items: Array<{ itemId: string; context: string; options: Array<{ key: string; text: string }> }>;
      }>(backend.app, { url: '/api/mobile/mistakes' });
      const q46Item = mistakes.items.find((item) => item.itemId === `${PAPER}-46`);
      expect(q46Item, 'Q46 wrong answer should be aggregated').toBeTruthy();
      expect(mistakes.items.some((item) => item.itemId === `${PAPER}-47`)).toBeTruthy();
      expect(mistakes.items.some((item) => item.itemId === matchItemId)).toBeTruthy();
      expect(q46Item!.context.trim().length).toBeGreaterThan(0);

      await page.goto('/mistakes');
      await expect(page.locator('.mobile-review.mobile-mistakes')).toBeVisible();
      await expect(page.getByRole('heading', { name: '错题与存疑' })).toBeVisible();
      await expectNoHorizontalOverflow(page);

      const card46 = page.locator(`[data-mistake-item="${PAPER}-46"]`);
      const card47 = page.locator(`[data-mistake-item="${PAPER}-47"]`);
      const cardMatch = page.locator(`[data-mistake-item="${matchItemId}"]`);
      await expect(card46).toBeVisible();
      await expect(card47).toBeVisible();
      await expect(cardMatch).toBeVisible();
      await expect(card46).toHaveAttribute('data-unsure', 'false');
      await expect(card47).toHaveAttribute('data-unsure', 'true');

      // Filter: unsure shows only Q47.
      await page.locator('[data-filter="unsure"]').click();
      await expect(card47).toBeVisible();
      await expect(card46).toHaveCount(0);
      await expect(cardMatch).toHaveCount(0);

      // Filter: paragraph matching shows only the matching item.
      await page.locator('[data-filter="matching"]').click();
      await expect(cardMatch).toBeVisible();
      await expect(card46).toHaveCount(0);
      await expect(card47).toHaveCount(0);

      // Filter: listening has no items in this seed and shows an explicit empty state.
      await page.locator('[data-filter="listening"]').click();
      await expect(page.locator('[data-empty="filter"]')).toContainText('当前筛选下暂无题目');
      await page.getByRole('button', { name: '查看全部' }).click();

      // Filter: reading shows Q46 + Q47 only.
      await page.locator('[data-filter="reading"]').click();
      await expect(card46).toBeVisible();
      await expect(card47).toBeVisible();
      await expect(cardMatch).toHaveCount(0);
      await page.locator('[data-filter="all"]').click();

      // Evidence context expands from the original source, without leaking before check.
      await card46.getByRole('button', { name: '展开原文依据' }).click();
      const contextText = card46.locator('.mistake-context blockquote');
      await expect(contextText).toBeVisible();
      const normalizedContext = q46Item!.context.trim().replace(/\s+/g, ' ');
      await expect(contextText).toContainText(normalizedContext.slice(0, 12));
      await card46.getByRole('button', { name: '收起原文依据' }).click();
      await expect(contextText).toHaveCount(0);

      // Wrong re-answer via the mobile check endpoint (B is wrong, correct is A).
      await card46.locator('[data-option="B"]').click();
      await card46.getByRole('button', { name: '核对答案' }).click();
      const resultWrong = card46.locator('[role="status"]');
      await expect(resultWrong).toBeVisible();
      await expect(resultWrong).toContainText('回答错误');
      await expect(resultWrong).toContainText('正确答案');
      await expect(resultWrong).toContainText('解析');

      // Original attempt state is never modified by mobile re-answering.
      const originalAfterWrong = await backend.db.queryOne(`SELECT draft_answer, first_independent_answer, is_correct, confidence, checked_at
           FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [attemptId, `${PAPER}-46`]);
      expect(originalAfterWrong).toEqual(originalBefore);

      // Redo and answer correctly; explanation + correct answer shown.
      await card46.getByRole('button', { name: '重做本题' }).click();
      await card46.locator('[data-option="A"]').click();
      await card46.getByRole('button', { name: '核对答案' }).click();
      const resultRight = card46.locator('[role="status"]');
      await expect(resultRight).toContainText('回答正确');
      await expect(resultRight).toContainText('正确答案');
      const originalAfterRight = await backend.db.queryOne(`SELECT draft_answer, first_independent_answer, is_correct, confidence, checked_at
           FROM attempt_item_states WHERE attempt_id = $1 AND item_id = $2`, [attemptId, `${PAPER}-46`]);
      expect(originalAfterRight).toEqual(originalBefore);

      // Mastery toggle persists across reload.
      const masterResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === `/api/mobile/mistakes/${PAPER}-46/master`,
      );
      await card46.getByRole('button', { name: '标为已掌握' }).click();
      expect((await masterResponse).ok()).toBeTruthy();
      await expect(card46).toHaveAttribute('data-mastered', 'true');
      await expect(card46).toContainText('已掌握');
      await expect(card46.getByRole('button', { name: '仍需复习' })).toBeVisible();

      await page.reload();
      const reloaded46 = page.locator(`[data-mistake-item="${PAPER}-46"]`);
      await expect(reloaded46).toBeVisible();
      await expect(reloaded46).toHaveAttribute('data-mastered', 'true');
      const unmasterResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === `/api/mobile/mistakes/${PAPER}-46/master`,
      );
      await reloaded46.getByRole('button', { name: '仍需复习' }).click();
      expect((await unmasterResponse).ok()).toBeTruthy();
      await expect(reloaded46).toHaveAttribute('data-mastered', 'false');
      await expect(reloaded46.getByRole('button', { name: '标为已掌握' })).toBeVisible();
    } finally {
      await backend.close();
    }
  });

  test('M-04 mistakes empty/error states and narrow viewport', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const backend = await startInMemoryBackend(page);
    try {
      let failed = false;
      await page.route('**/api/mobile/mistakes', async (route) => {
        if (route.request().method() === 'GET' && !failed) {
          failed = true;
          await route.abort('failed');
          return;
        }
        await route.fallback();
      });
      await page.goto('/mistakes');
      const alert = page.getByRole('alert');
      await expect(alert).toBeVisible();
      await expect(alert).toContainText('错题加载失败');
      await page.getByRole('button', { name: '重试' }).click();
      const empty = page.locator('[data-empty="all"]');
      await expect(empty).toBeVisible();
      await expect(empty).toContainText('暂无错题与存疑');
      await expect(empty.getByRole('link', { name: '去做阅读' })).toBeVisible();
      await expect(empty.getByRole('link', { name: '去做听力' })).toBeVisible();
      await expectNoHorizontalOverflow(page);
    } finally {
      await backend.close();
    }
  });

  test('M-04 intensive: single-track playback, speed, sentence loop, cue seek, tap-word save, progress resume & original jump', async ({
    page,
  }) => {
    test.setTimeout(65_000);
    await page.setViewportSize({ width: 390, height: 844 });
    const backend = await startInMemoryBackend(page);
    try {
      await releasePaper(backend.app);
      const { tracks } = await injectJson<{ tracks: MobileTrackView[] }>(backend.app, {
        url: '/api/mobile/tracks',
      });
      expect(tracks.length).toBeGreaterThan(1);
      const track = tracks[0];
      expect(track.url).toContain(`/api/official/audio/${PAPER}`);
      const playableCues = track.cues.filter(
        (cue) =>
          cue.kind !== 'silence' && cue.kind !== 'direction' && displayedCueText(cue).length > 0,
      );
      expect(playableCues.length).toBeGreaterThan(2);
      const firstCue =
        playableCues.find((cue) => cue.kind === 'utterance' && cue.endMs - cue.startMs >= 1200) ??
        playableCues[0];
      const secondCue =
        playableCues.find((cue) => cue.id !== firstCue.id && cue.endMs - cue.startMs >= 1200) ??
        playableCues[1];

      await page.goto(`/intensive?segment=${encodeURIComponent(track.segmentId)}`);
      await expect(page.locator('.mobile-review.mobile-intensive')).toBeVisible();
      const select = page.getByLabel('选择精听篇目');
      await expect(select).toHaveValue(track.segmentId);
      await expect(select.locator('option')).toHaveCount(tracks.length);
      await expect(page.locator('audio')).toHaveCount(1);
      await expect(page.locator('audio')).toHaveAttribute('src', track.url);
      await expect(page.locator('.listen-transcript')).toBeVisible();
      await expect(page.locator('.listen-cue')).toHaveCount(playableCues.length);
      const firstCueText = displayedCueText(firstCue);
      await expect(page.locator(`.listen-cue[data-cue-id="${firstCue.id}"]`)).toContainText(
        firstCueText.slice(0, 10),
      );
      await expectNoHorizontalOverflow(page);

      // Initial resume is at segment start (never played), paused, no autoplay.
      await expect.poll(async () => (await audioState(page)).readyState).toBeGreaterThanOrEqual(1);
      const initial = await audioState(page);
      expect(initial.paused).toBe(true);
      expect(Math.abs(initial.currentMs - track.startMs)).toBeLessThan(800);
      await expect(page.locator('.intensive-clock')).toContainText('00:00');

      // Play the segment window from the full-track audio source.
      await page.getByRole('button', { name: '播放', exact: true }).click();
      await expect.poll(async () => (await audioState(page)).paused, { timeout: 15_000 }).toBe(false);
      await expect
        .poll(async () => (await audioState(page)).currentMs, { timeout: 15_000 })
        .toBeGreaterThan(track.startMs + 800);

      // Playback speed cycle 1.0x -> 1.15x -> 0.85x -> 1.0x.
      const rateBtn = page.getByRole('button', { name: /播放倍速/ });
      await expect(rateBtn).toHaveAttribute('data-rate', '1');
      await rateBtn.click();
      await expect(rateBtn).toHaveAttribute('data-rate', '1.15');
      await expect(rateBtn).toHaveText('1.15x');
      expect((await audioState(page)).playbackRate).toBeCloseTo(1.15, 2);
      await rateBtn.click();
      await expect(rateBtn).toHaveAttribute('data-rate', '0.85');
      expect((await audioState(page)).playbackRate).toBeCloseTo(0.85, 2);
      await rateBtn.click();
      await expect(rateBtn).toHaveAttribute('data-rate', '1');
      expect((await audioState(page)).playbackRate).toBeCloseTo(1, 2);

      // Single-sentence loop: jump near first cue end and verify it wraps back to cue start.
      await page.evaluate((ms) => {
        const audio = document.querySelector('audio') as HTMLAudioElement;
        audio.currentTime = ms / 1000;
      }, firstCue.startMs + 250);
      await expect
        .poll(async () => (await audioState(page)).currentMs, { timeout: 5000 })
        .toBeGreaterThan(firstCue.startMs);
      await expect
        .poll(async () => (await audioState(page)).currentMs, { timeout: 5000 })
        .toBeLessThan(firstCue.endMs);
      await page.getByRole('button', { name: '单句循环' }).click();
      await expect(page.getByRole('button', { name: '单句循环' })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('[data-loop-cue]')).toContainText(firstCueText.slice(0, 10));
      await expect
        .poll(async () => (await audioState(page)).currentMs, { timeout: 8000 })
        .toBeGreaterThanOrEqual(firstCue.startMs - 50);
      await expect
        .poll(async () => (await audioState(page)).currentMs, { timeout: 8000 })
        .toBeLessThan(firstCue.endMs);
      await page.evaluate((ms) => {
        const audio = document.querySelector('audio') as HTMLAudioElement;
        audio.currentTime = Math.max(0, ms / 1000 - 0.08);
      }, firstCue.endMs);
      await expect
        .poll(
          async () => {
            const ms = (await audioState(page)).currentMs;
            return ms < firstCue.endMs - 200 && ms >= firstCue.startMs - 50;
          },
          { timeout: 5000 },
        )
        .toBe(true);
      expect((await audioState(page)).paused).toBe(false);

      // Clicking another subtitle sentence while looping moves the loop window to that sentence.
      const secondLocator = page.locator(`.listen-cue[data-cue-id="${secondCue.id}"]`);
      await secondLocator.click({ position: { x: 4, y: 8 } });
      const secondCueText = displayedCueText(secondCue);
      await expect(page.locator('[data-loop-cue]')).toContainText(secondCueText.slice(0, 10));
      await expect
        .poll(async () => (await audioState(page)).currentMs, { timeout: 5000 })
        .toBeGreaterThanOrEqual(secondCue.startMs - 50);
      await expect
        .poll(async () => (await audioState(page)).currentMs, { timeout: 5000 })
        .toBeLessThan(secondCue.endMs + 1500);
      await page.getByRole('button', { name: '单句循环' }).click();
      await expect(page.getByRole('button', { name: '单句循环' })).toHaveAttribute('aria-pressed', 'false');
      await expect(page.locator('[data-loop-cue]')).toHaveCount(0);

      // Clicking a subtitle sentence seeks directly to (cue.startMs - 500ms) and highlights it.
      await secondLocator.click({ position: { x: 4, y: 8 } });
      const seekTarget = Math.max(track.startMs, secondCue.startMs - 500);
      await expect
        .poll(async () => Math.abs((await audioState(page)).currentMs - seekTarget), { timeout: 5000 })
        .toBeLessThan(1600);
      await expect(secondLocator).toHaveClass(/is-active/);

      // Tap a subtitle word: popover opens and saving persists to the vocab book.
      const wordSpan = page.locator('.listen-cue .cursor-pointer').first();
      await wordSpan.click();
      const popover = page.locator('[role="dialog"][aria-label="单词释义"]');
      await expect(popover).toBeVisible();
      await expect(popover.getByRole('button', { name: '加入单词本' })).toBeVisible();
      expect((await popover.innerText()).trim().length).toBeGreaterThan(2);
      const saveResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/vocab',
      );
      const saveRequest = page.waitForRequest(
        (request) =>
          request.method() === 'POST' && new URL(request.url()).pathname === '/api/vocab',
      );
      await popover.getByRole('button', { name: '加入单词本' }).click();
      const saved = await saveResponse;
      expect(saved.ok()).toBeTruthy();
      const payload = (await saveRequest).postDataJSON() as {
        paperId: string;
        itemId: string;
        sentence: string;
      };
      expect(payload.paperId).toBe(track.paperId);
      expect(payload.itemId).toBe(track.itemId ?? track.segmentId);
      expect(payload.sentence.length).toBeGreaterThan(0);
      await expect(popover.getByRole('button', { name: '已收藏' })).toBeVisible();
      const vocab = await injectJson<{
        entries: Array<{ lemma: string; contexts: Array<{ paperId: string; sentence: string }> }>;
      }>(backend.app, { url: '/api/vocab?exam=CET4' });
      expect(
        vocab.entries.some((entry) =>
          entry.contexts.some((context) => context.paperId === track.paperId),
        ),
      ).toBeTruthy();
      await popover.getByRole('button', { name: '收起' }).click();
      await expect(popover).toHaveCount(0);

      // Ensure playback progress, pause -> progress POST -> reload resumes at saved position without autoplay.
      await expect
        .poll(async () => (await audioState(page)).currentMs, { timeout: 10_000 })
        .toBeGreaterThan(track.startMs + 1400);
      const progressBodies: number[] = [];
      const progressPath = `/api/mobile/tracks/${encodeURIComponent(track.segmentId)}/progress`;
      const onProgressRequest = (request: Request) => {
        if (request.method() !== 'POST') return;
        if (new URL(request.url()).pathname !== progressPath) return;
        try {
          const body = request.postDataJSON() as { positionMs?: number };
          if (typeof body.positionMs === 'number') progressBodies.push(body.positionMs);
        } catch {
          // Ignore non-JSON keepalive bodies.
        }
      };
      page.on('request', onProgressRequest);
      await page.getByRole('button', { name: '暂停', exact: true }).click();
      await expect.poll(async () => (await audioState(page)).paused).toBe(true);
      const pausedMs = Math.round((await audioState(page)).currentMs);
      await expect
        .poll(
          () => progressBodies.some((ms) => ms >= track.startMs + 1000 && ms <= track.endMs),
          { timeout: 3000 },
        )
        .toBe(true);
      let savedPosition = 0;
      await expect
        .poll(
          async () => {
            const synced = await injectJson<{ tracks: MobileTrackView[] }>(backend.app, {
              url: '/api/mobile/tracks',
            });
            savedPosition =
              synced.tracks.find((item) => item.segmentId === track.segmentId)?.positionMs ?? 0;
            return Math.abs(savedPosition - pausedMs);
          },
          { timeout: 6000 },
        )
        .toBeLessThan(1500);
      expect(savedPosition).toBeGreaterThanOrEqual(track.startMs + 1000);
      page.off('request', onProgressRequest);

      await page.reload();
      await expect(page.getByLabel('选择精听篇目')).toHaveValue(track.segmentId);
      await expect.poll(async () => (await audioState(page)).readyState).toBeGreaterThanOrEqual(1);
      await expect
        .poll(async () => Math.abs((await audioState(page)).currentMs - savedPosition), {
          timeout: 8000,
        })
        .toBeLessThan(1600);
      expect((await audioState(page)).paused).toBe(true);
      const resumedClock = (await page.locator('.intensive-clock').innerText()).trim();
      expect(resumedClock.startsWith('00:00')).toBe(false);

      // Jump back to the original listening question while saving the current position.
      const jumpProgress = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname ===
            `/api/mobile/tracks/${encodeURIComponent(track.segmentId)}/progress`,
      );
      await page.getByRole('button', { name: '跳转原题' }).click();
      expect((await jumpProgress).ok()).toBeTruthy();
      await page.waitForURL(/\/listening\?/);
      const url = new URL(page.url());
      expect(url.pathname).toBe('/listening');
      expect(url.searchParams.get('fixture')).toBe(`${track.paperId}|${track.segmentId}`);
      expect(Number(url.searchParams.get('ms'))).toBeGreaterThanOrEqual(track.startMs);
      if (track.itemId) expect(url.searchParams.get('item')).toBe(track.itemId);
    } finally {
      await backend.close();
    }
  });

  test('M-04 intensive empty/error states, narrow viewport and switching tracks', async ({ page }) => {
    test.setTimeout(45_000);
    await page.setViewportSize({ width: 390, height: 844 });
    const backend = await startInMemoryBackend(page);
    try {
      await releasePaper(backend.app);
      const { tracks } = await injectJson<{ tracks: MobileTrackView[] }>(backend.app, {
        url: '/api/mobile/tracks',
      });
      expect(tracks.length).toBeGreaterThan(1);
      const first = tracks[0];
      const second = tracks[1];

      let mode: 'error' | 'empty' | 'real' = 'error';
      await page.route('**/api/mobile/tracks', async (route) => {
        if (route.request().method() !== 'GET') return route.fallback();
        if (mode === 'error') {
          mode = 'empty';
          await route.abort('failed');
          return;
        }
        if (mode === 'empty') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ tracks: [] }),
          });
          return;
        }
        await route.fallback();
      });

      await page.goto('/intensive');
      const alert = page.getByRole('alert');
      await expect(alert).toBeVisible();
      await expect(alert).toContainText('精听列表加载失败');
      await page.getByRole('button', { name: '重试' }).click();
      const empty = page.locator('[data-empty="tracks"]');
      await expect(empty).toBeVisible();
      await expect(empty).toContainText('暂无可精听的真题');
      await expect(empty.getByRole('link', { name: '去听力练习' })).toBeVisible();
      await expectNoHorizontalOverflow(page);

      // Recovery to real tracks and switching to a second segment without reloading the page.
      mode = 'real';
      await page.reload();
      const select = page.getByLabel('选择精听篇目');
      await expect(select).toHaveValue(first.segmentId);
      await select.selectOption(second.segmentId);
      await expect(page.locator('.intensive-player')).toHaveAttribute(
        'data-track-segment',
        second.segmentId,
      );
      await expect(page.getByLabel('选择精听篇目')).toHaveValue(second.segmentId);
      await expect(page.locator('audio')).toHaveCount(1);
      expect((await audioState(page)).paused).toBe(true);
      await expectNoHorizontalOverflow(page);
    } finally {
      await backend.close();
    }
  });
});
