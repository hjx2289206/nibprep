import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import {
  EXAM_ELAPSED,
  PAPER,
  PAPER_MARGIN_FRACTIONS,
  acceptConsentDialog,
  choosePaperOption,
  drawCanvasStroke,
  latestExamAttempt,
  openExamSection,
  releasePaper,
  setLatestExamElapsed,
  startInMemoryBackend,
  startOfficialExam,
  type InMemoryBackend,
} from './helpers.js';

const paper = PAPER;

interface SnapshotAnswer {
  itemId: string;
  answer: string | null;
  text: string | null;
}

interface SnapshotReviewRow {
  no: number;
  correct: string;
  chosen: string | null;
}

interface SnapshotSection {
  id: string;
  type: string;
  questions: Array<{ id: string; no: number }>;
}

interface FrozenSnapshotView {
  snapshotId: string;
  answeredCount: number;
  answers: SnapshotAnswer[];
  review: SnapshotReviewRow[];
  sections: SnapshotSection[];
  inkByItem: Record<string, Array<{ pageNo: number; tool: string }>>;
  anomalies: Array<{ type: string }>;
}

async function patchExamCard(
  backend: InMemoryBackend,
  itemId: string,
  payload: Record<string, unknown>,
) {
  const attempt = await latestExamAttempt(backend.db);
  return backend.app.inject({
    method: 'PATCH',
    url: `/api/exam/attempts/${attempt.attempt_id}/card`,
    payload: { tabLeaseToken: attempt.tab_lease_token, itemId, ...payload },
  });
}

async function firstItemId(db: InMemoryBackend['db'], type: string, extraWhere = ''): Promise<string> {
  const row = await db.queryOne(`SELECT item_id FROM items WHERE paper_id=$1 AND type=$2 ${extraWhere} ORDER BY paper_order LIMIT 1`, [paper, type]) as { item_id: string } | undefined;
  if (!row) throw new Error(`No item of type ${type}`);
  return row.item_id;
}

test('isolated release simulation: workbench review edits, verifies all listening segments and unlocks the full 57-item paper', async ({
  page,
}) => {
  test.setTimeout(65000);
  page.setDefaultTimeout(6500);
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/workbench/' + paper + '/listening');
    await expect(page.getByRole('heading', { name: /听力校对/ })).toContainText(paper);
    await page.getByPlaceholder('校对人').fill('模拟校对');
    await page.getByRole('button', { name: '试听本句' }).click();
    await page.getByRole('button', { name: '停止', exact: true }).click();
    await page.getByRole('button', { name: '-100', exact: true }).first().click();
    await expect(page.getByLabel('字幕起点')).toHaveValue('0');
    const start = page.getByLabel('字幕起点');
    await start.fill('');
    await start.blur();
    await expect(start).toHaveValue('0');
    await expect(page.getByRole('button', { name: '保存草稿' })).toBeDisabled();
    for (let i = 0; i < 12; i++) await page.getByRole('button', { name: '下一条', exact: true }).click();
    const advance = page.getByRole('button', { name: '+100', exact: true }).last();
    await advance.click();
    await advance.click();
    await expect(page.getByLabel('字幕终点')).toHaveValue('144275');
    await page.getByRole('button', { name: '放弃修改' }).click();
    await page.reload();
    await page.getByPlaceholder('校对人').fill('模拟校对');
    await page.getByLabel('字幕终点').fill('40950');
    await page.getByRole('button', { name: '下一条', exact: true }).click();
    await expect(page.getByLabel('字幕起点')).toHaveValue('41850');
    await page.getByRole('button', { name: '+100', exact: true }).last().click();
    await page.getByRole('button', { name: '保存草稿', exact: true }).click();
    await expect(page.getByText(/已保存草稿/)).toBeVisible();
    await page.reload();
    await expect(page.getByLabel('字幕终点')).toHaveValue('40950');

    interface ReviewSegment {
      id: string;
      cues: Array<{ startMs: number; endMs: number }>;
      [key: string]: unknown;
    }
    const url = '/api/workbench/' + paper + '/listening';
    let review = (await backend.app.inject({ url })).json<{ revision: number; segments: ReviewSegment[] }>();
    expect(review.segments).toHaveLength(8);
    expect(review.segments[0].cues[1].endMs).toBe(49562);
    expect(review.segments[0].cues[2].startMs).toBe(49562);
    for (const segment of review.segments) {
      const result = await backend.app.inject({
        url,
        method: 'PATCH',
        payload: {
          ...segment,
          revision: review.revision,
          editor: '隔离测试',
          verify: true,
          stopMs: segment.id.endsWith('P3') ? 1370150 : undefined,
        },
      });
      expect(result.statusCode, result.body.slice(0, 160)).toBe(200);
      review = result.json();
    }
    const itemCount = await backend.db.queryOne('SELECT SUM(item_publishable) AS n FROM items WHERE paper_id=$1', [paper]) as { n: number };
    expect(itemCount.n).toBe(57);

    const catalog = (
      await backend.app.inject({ url: `/api/official/papers/${paper}/catalog` })
    ).json<{
      examReady: boolean;
      listeningSections: Array<{ publishable: boolean; segments: Array<{ publishable: boolean }> }>;
      validation: { examPublishable: boolean; publishableItems: number; totalItems: number };
    }>();
    expect(catalog.examReady).toBe(true);
    expect(catalog.validation.examPublishable).toBe(true);
    expect(catalog.validation.publishableItems).toBe(57);
    expect(catalog.validation.totalItems).toBe(57);
    expect(catalog.listeningSections.every((s) => s.publishable)).toBe(true);
    expect(catalog.listeningSections.every((s) => s.segments.every((seg) => seg.publishable))).toBe(true);
  } finally {
    await backend.close();
  }
});

test('isolated release simulation: verified section and segments play the single versioned full track from absolute positions and saved vocabulary jumps back to the absolute segment position', async ({
  page,
}) => {
  test.setTimeout(75000);
  page.setDefaultTimeout(6500);
  const backend = await startInMemoryBackend(page);
  try {
    await releasePaper(backend.app);
    const catalog = (
      await backend.app.inject({ url: `/api/official/papers/${paper}/catalog` })
    ).json<{ validation: { audioUrl?: string | null } }>();
    const trackUrl = catalog.validation.audioUrl ?? '';
    expect(trackUrl).toMatch(new RegExp(`^/api/official/audio/${paper}\\?v=[a-f0-9]+$`));
    const segments = await backend.db.query('SELECT * FROM listening_segments ORDER BY start_ms') as Array<{ segment_id: string; start_ms: number; end_ms: number }>;
    expect(segments).toHaveLength(8);
    await page.goto('/listening');
    const select = page.getByLabel('选择听力练习');
    const audio = page.locator('audio');

    // A ready section uses the single versioned full track, shows all passages, and starts at the section start.
    await select.selectOption(`${paper}|section:A`);
    await expect(audio).toHaveAttribute('src', trackUrl);
    await expect(page.locator('[data-segment]')).toHaveCount(3);
    const firstFlag = page.locator(`[data-unsure-item="${paper}-01"]`);
    await expect(firstFlag).toHaveAttribute('data-unsure', 'false');
    const firstFlagResponse = page.waitForResponse(
      (res) =>
        res.request().method() === 'POST' &&
        new URL(res.url()).pathname.endsWith(`/questions/${paper}-01/unsure`),
    );
    await firstFlag.click();
    expect((await firstFlagResponse).ok()).toBeTruthy();
    await expect(firstFlag).toHaveAttribute('data-unsure', 'true');
    await expect(firstFlag).toHaveAccessibleName('取消存疑');
    await expect(
      page.locator(`button[data-action="hint"][data-question-item="${paper}-01"]`),
    ).toHaveAttribute('aria-label', /开启本段字幕/);
    await expect(page.getByText('正确项：')).toHaveCount(0);
    const sectionStartSec = Math.min(...segments.map((seg) => Number(seg.start_ms))) / 1000;
    await expect
      .poll(() => audio.evaluate((a: HTMLAudioElement) => a.currentTime))
      .toBeLessThan(sectionStartSec + 0.5);
    await page.getByRole('button', { name: '播放整节', exact: true }).first().click();
    await expect
      .poll(() => audio.evaluate((a: HTMLAudioElement) => a.currentTime))
      .toBeGreaterThan(sectionStartSec + 0.06);
    expect(await audio.evaluate((a: HTMLAudioElement) => a.currentTime)).toBeLessThan(sectionStartSec + 3);
    await expect(audio).toHaveAttribute('src', trackUrl);
    await page.getByRole('button', { name: '暂停整节', exact: true }).click();
    await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
    const attemptId = await page.evaluate(
      (paperId) => localStorage.getItem(`inkprep_listen_attempt_paper_${paperId}`),
      paper,
    );
    if (!attemptId) throw new Error('missing listening practice attempt id');
    await expect
      .poll(
        async () =>
          (
            await backend.db.queryOne('SELECT play_position_ms AS ms FROM segment_attempts WHERE attempt_id=$1 AND segment_id=$2', [attemptId, segments[0].segment_id]) as { ms: number } | undefined
          )?.ms ?? -1,
        { timeout: 6000 },
      )
      .toBeGreaterThan(0);

    for (const seg of segments) {
      const savedRow = await backend.db.queryOne('SELECT play_position_ms AS ms FROM segment_attempts WHERE attempt_id=$1 AND segment_id=$2', [attemptId, seg.segment_id]) as { ms: number } | undefined;
      const savedMs = Number(savedRow?.ms ?? 0);
      await select.selectOption(`${paper}|${seg.segment_id}`);
      await expect(audio).toHaveAttribute('src', trackUrl);
      const segment = page.locator(`[data-segment="${seg.segment_id}"]`);
      const segmentPlay = segment.getByRole('button', { name: '播放本篇', exact: true });
      const absoluteStart = Number(seg.start_ms) / 1000;
      const absoluteEnd = Number(seg.end_ms) / 1000;
      const expectedRestoreSec =
        savedMs > Number(seg.start_ms) && savedMs < Number(seg.end_ms)
          ? savedMs / 1000
          : absoluteStart;
      await expect
        .poll(async () => Math.abs((await audio.evaluate((a: HTMLAudioElement) => a.currentTime)) - expectedRestoreSec))
        .toBeLessThan(0.5);
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
      await segmentPlay.click();
      await expect
        .poll(() => audio.evaluate((a: HTMLAudioElement) => a.currentTime))
        .toBeGreaterThan(absoluteStart + 0.06);
      expect(await audio.evaluate((a: HTMLAudioElement) => a.currentTime)).toBeLessThan(absoluteStart + 3);
      await expect(audio).toHaveAttribute('src', trackUrl);
      await audio.evaluate((a: HTMLAudioElement, t) => (a.currentTime = t), absoluteEnd - 0.2);
      await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
      await expect(segmentPlay).toBeVisible();
      expect(
        Math.abs((await audio.evaluate((a: HTMLAudioElement) => a.currentTime)) - absoluteEnd),
      ).toBeLessThan(0.15);
      if (String(seg.segment_id).endsWith('-N2')) {
        await segmentPlay.click();
        await expect
          .poll(() => audio.evaluate((a: HTMLAudioElement) => a.currentTime))
          .toBeLessThan(absoluteStart + 2);
        await segment.getByRole('button', { name: '暂停', exact: true }).click();
        const absolutePositionSec = 161;
        await audio.evaluate((a: HTMLAudioElement, t) => (a.currentTime = t), absolutePositionSec);
        const q3Hint = segment.locator(
          `button[data-action="hint"][data-question-item="${paper}-03"]`,
        );
        await expect(q3Hint).toHaveAttribute('aria-label', /开启本段字幕/);
        await q3Hint.click();
        await expect(q3Hint).toHaveAttribute('aria-label', /标红第 3 题答案句/);
        await expect(segment.locator('button[data-action="subtitles"]')).toHaveAttribute(
          'aria-pressed',
          'true',
        );
        await expect(segment.locator('.listen-transcript .listen-cue').first()).toBeVisible();
        await q3Hint.click();
        await expect(q3Hint).toHaveAttribute('aria-label', /听第 3 题答案句/);
        await page.evaluate(() => {
          const play = AudioBufferSourceNode.prototype.start;
          AudioBufferSourceNode.prototype.start = function (
            when?: number,
            offset?: number,
            duration?: number,
          ) {
            document.body.dataset.playback = JSON.stringify({ offset, duration });
            return play.call(this, when, offset, duration);
          };
        });
        await q3Hint.click();
        await expect(page.locator('body')).toHaveAttribute('data-playback', /offset/);
        const clip = JSON.parse((await page.locator('body').getAttribute('data-playback'))!) as {
          offset: number;
          duration: number;
        };
        expect(clip.offset).toBeGreaterThanOrEqual(absoluteStart);
        expect(clip.offset + clip.duration).toBeLessThanOrEqual(absoluteEnd);
        await page.getByRole('button', { name: '取消并返回原进度' }).click();
        expect(await audio.evaluate((a: HTMLAudioElement) => a.currentTime)).toBeCloseTo(
          absolutePositionSec,
          1,
        );
      }
    }
    // A saved word must reopen the original segment at its absolute full-track position (paused).
    const saved = await backend.app.inject({
      method: 'POST',
      url: '/api/vocab',
      payload: {
        paperId: paper,
        itemId: paper + '-03',
        word: 'sample',
        sentence: 'Sample context.',
        audioTimeMs: 161000,
      },
    });
    expect(saved.statusCode).toBe(201);
    const n2 = segments.find((seg) => String(seg.segment_id).endsWith('-N2'));
    if (!n2) throw new Error('Missing verified N2 segment');
    await page.goto('/review');
    await expect(page.getByText('四级单词本')).toBeVisible();
    await page.getByRole('button', { name: '回跳原卷' }).click();
    await expect(page.getByLabel('选择听力练习')).toHaveValue(`${paper}|${n2.segment_id}`);
    await expect(audio).toHaveAttribute('src', trackUrl);
    await expect
      .poll(() => audio.evaluate((a: HTMLAudioElement) => a.currentTime))
      .toBeCloseTo(161, 1);
    await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
  } finally {
    await backend.close();
  }
});

test('isolated release simulation: all CET4 phases gate visibility and writes, handwriting/annotation ink syncs, 57 answers freeze and 55 questions review readonly', async ({
  page,
  context,
}) => {
  test.setTimeout(90000);
  page.setDefaultTimeout(8000);
  const backend = await startInMemoryBackend(page);
  try {
    await releasePaper(backend.app);
    await startOfficialExam(page, paper);
    const booklet = page.locator('[data-exam-booklet]');

    // --- PRE_CHECK: writing only, readonly ---
    await expect(page.getByText(/当前阶段：/)).toContainText('发卷核对');
    await expect(page.locator('[data-exam-booklet]')).toBeVisible();
    await expect(page.getByText(/发卷核对阶段/).first()).toContainText('仅可查看写作部分');
    const preTextarea = page.locator('textarea').first();
    await expect(preTextarea).toBeDisabled();
    await expect(page.getByRole('navigation', { name: '试卷分区' }).getByRole('button')).toHaveCount(1);
    await expect(page.getByText('翻译文本草稿')).toHaveCount(0);
    const essayItem = `${paper}-0W`;
    const listeningItem = await firstItemId(backend.db, 'listen_news');
    const readingItem = await firstItemId(backend.db, 'cet_reading');
    const preBlocked = await patchExamCard(backend, essayItem, { textDraft: 'blocked before writing' });
    expect(preBlocked.statusCode).toBe(403);
    expect(preBlocked.json()).toMatchObject({ error: 'STOP_WRITING_LOCKED' });

    // --- WRITING: only essay writable + ink annotation ---
    await setLatestExamElapsed(backend.db, EXAM_ELAPSED.writing);
    await expect(page.locator('textarea').first()).toBeEnabled();
    await expect(page.locator('[data-exam-booklet] [data-paper-page="writing"]')).toHaveAttribute(
      'data-paper-line-spacing',
      '36',
    );
    await expect(page.getByText('发卷核对阶段')).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: '试卷分区' }).getByRole('button')).toHaveCount(1);
    const writingListening = await patchExamCard(backend, listeningItem, { answerValue: 'A' });
    expect(writingListening.statusCode).toBe(403);
    expect(writingListening.json()).toMatchObject({ error: 'LISTENING_NOT_OPEN' });
    const writingReading = await patchExamCard(backend, readingItem, { answerValue: 'A' });
    expect(writingReading.statusCode).toBe(403);
    expect(writingReading.json()).toMatchObject({ error: 'CARD_2_NOT_OPEN' });

    const essayArea = page.locator('textarea').first();
    await essayArea.fill('Formal paper essay.');
    await essayArea.blur();
    const attempt = await latestExamAttempt(backend.db);
    await expect
      .poll(async () =>
        await backend.db.queryOne('SELECT draft_text FROM attempt_item_states WHERE attempt_id=$1 AND item_id=$2', [attempt.attempt_id, essayItem]) as { draft_text: string } | undefined,
      )
      .toMatchObject({ draft_text: 'Formal paper essay.' });

    // Controlled handwriting page: real pen pointer events persist ink for the essay anchor.
    await drawCanvasStroke(
      page,
      context,
      page.locator('[data-paper-canvas]').first(),
      'pen',
      PAPER_MARGIN_FRACTIONS,
    );
    await expect
      .poll(
        async () =>
          (
            await backend.db.queryOne(`SELECT COUNT(*) AS n FROM ink_strokes WHERE attempt_id=$1 AND anchor_id=$2 AND deleted=0`, [attempt.attempt_id, `${essayItem}:page-1`]) as { n: number }
          ).n,
      )
      .toBe(1);

    // --- LISTENING: only 25 listening items writable; full track plays once at 1x; section annotation ink ---
    await setLatestExamElapsed(backend.db, EXAM_ELAPSED.listening);
    await expect(
      page.getByRole('navigation', { name: '试卷分区' }).getByRole('button', { name: /短篇新闻 1–7/ }),
    ).toBeVisible();
    await expect(page.getByText('发卷核对阶段')).toHaveCount(0);
    await expect(page.locator('textarea')).toHaveCount(0);
    const lessonBlocked = await patchExamCard(backend, essayItem, { textDraft: 'late essay edit' });
    expect(lessonBlocked.statusCode).toBe(403);
    expect(lessonBlocked.json()).toMatchObject({ error: 'STOP_WRITING_LOCKED' });

    const examAudio = page.locator('audio');
    await expect(examAudio).toHaveAttribute('src', `/api/official/audio/${paper}`);
    await expect.poll(() => examAudio.evaluate((a: HTMLAudioElement) => a.playbackRate)).toBe(1);
    await expect
      .poll(() => examAudio.evaluate((a: HTMLAudioElement) => a.paused), { timeout: 12000 })
      .toBe(false);
    await expect
      .poll(() => examAudio.evaluate((a: HTMLAudioElement) => a.currentTime), { timeout: 12000 })
      .toBeGreaterThan(60);

    const listeningSections: Array<[RegExp, number]> = [
      [/短篇新闻 1–7/, 7],
      [/长对话 8–15/, 8],
      [/听力篇章 16–25/, 10],
    ];
    for (const [name, count] of listeningSections) {
      await openExamSection(page, name);
      const groups = page.locator('[data-exam-booklet] [data-item]');
      await expect(groups).toHaveCount(count);
      await expect(booklet.locator('[data-question-id]')).toHaveCount(count);
      // 考试听力同样单列逐题纵向排版：前两题左对齐且第二题在第一题下方。
      const firstBox = await groups.nth(0).boundingBox();
      const secondBox = await groups.nth(1).boundingBox();
      expect(firstBox).not.toBeNull();
      expect(secondBox).not.toBeNull();
      expect(Math.abs(firstBox!.x - secondBox!.x)).toBeLessThan(2);
      expect(secondBox!.y).toBeGreaterThan(firstBox!.y + 4);
      for (let i = 0; i < count; i++) {
        await choosePaperOption(groups.nth(i), 'A');
      }
    }
    await expect
      .poll(
        async () =>
          (
            await backend.db.queryOne(`SELECT COUNT(*) AS n FROM attempt_item_states s
                 JOIN items i ON i.item_id = s.item_id
                 WHERE s.attempt_id=$1 AND i.type LIKE 'listen_%' AND s.draft_answer='A'`, [attempt.attempt_id]) as { n: number }
          ).n,
      )
      .toBe(25);

    // Annotate the first listening section; ink is anchored on that section's first item.
    await openExamSection(page, /短篇新闻 1–7/);
    await page.getByRole('button', { name: '落笔', exact: true }).click();
    await drawCanvasStroke(
      page,
      context,
      page.locator('[data-paper-canvas]').first(),
      'pen',
      PAPER_MARGIN_FRACTIONS,
    );
    await expect
      .poll(
        async () =>
          (
            await backend.db.queryOne(`SELECT COUNT(*) AS n FROM ink_strokes WHERE attempt_id=$1 AND anchor_id=$2 AND deleted=0`, [attempt.attempt_id, `${listeningItem}:page-1`]) as { n: number }
          ).n,
      )
      .toBe(1);
    await expect(page.getByRole('button', { name: /选词填空/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /写作 1|^写作$/ })).toHaveCount(0);

    // --- LISTENING_BUFFER: 20s readonly, no playback, writes blocked ---
    await setLatestExamElapsed(backend.db, EXAM_ELAPSED.listeningBuffer);
    await expect(page.getByText(/听力结束/).first()).toContainText('禁止作答或重播');
    await expect.poll(() => examAudio.evaluate((a: HTMLAudioElement) => a.paused)).toBe(true);
    await expect(page.getByRole('button', { name: '落笔', exact: true })).toBeDisabled();
    await expect(page.getByText('只读阅卷')).toBeVisible();
    await expect(page.locator('[data-exam-booklet] [data-option]').first()).toBeDisabled();
    const bufferBlocked = await patchExamCard(backend, listeningItem, { answerValue: 'B' });
    expect(bufferBlocked.statusCode).toBe(403);
    expect(bufferBlocked.json()).toMatchObject({ error: 'STOP_WRITING_LOCKED' });

    // --- COLLECT_CARD_1 until 10:10: only second-half sections visible readonly ---
    await setLatestExamElapsed(backend.db, EXAM_ELAPSED.collectCard1);
    await expect(page.getByText(/全场停止作答/).first()).toBeVisible();
    await expect(
      page.getByRole('navigation', { name: '试卷分区' }).getByRole('button', { name: /选词填空 26–35/ }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /短篇新闻 1–7/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^写作$/ })).toHaveCount(0);
    await expect(page.locator('[data-exam-booklet] .paper-blank').first()).toBeDisabled();
    await openExamSection(page, /翻译$/);
    await expect(page.locator('textarea').first()).toBeDisabled();
    // 停笔阶段：段落标号不可划除，点击不会改变划除态。
    await openExamSection(page, /段落匹配 36–45/);
    const stoppedLabel = booklet.locator('[data-paragraph-label]').first();
    await expect(stoppedLabel).toBeVisible();
    await expect(booklet.getByRole('button', { name: /段落 A/ })).toHaveCount(0);
    await expect(stoppedLabel).toHaveAttribute('data-struck', 'false');
    expect(await stoppedLabel.evaluate((el) => el.tagName)).toBe('SPAN');
    await stoppedLabel.click();
    await expect(stoppedLabel).toHaveAttribute('data-struck', 'false');
    const collectBlocked = await patchExamCard(backend, readingItem, { answerValue: 'A' });
    expect(collectBlocked.statusCode).toBe(403);
    expect(collectBlocked.json()).toMatchObject({ error: 'STOP_WRITING_LOCKED' });

    // --- READING_TRANSLATION: second half writable, first half locked ---
    await setLatestExamElapsed(backend.db, EXAM_ELAPSED.readingTranslation);
    await expect(
      page.getByRole('navigation', { name: '试卷分区' }).getByRole('button', { name: /选词填空 26–35/ }),
    ).toBeVisible();
    await expect(page.getByText(/全场停止作答/)).toHaveCount(0);
    const card1Late = await patchExamCard(backend, essayItem, { textDraft: 'after card1 collected' });
    expect(card1Late.statusCode).toBe(403);
    expect(card1Late.json()).toMatchObject({ error: 'CARD_1_LOCKED' });

    // Word bank: 10 blanks
    await openExamSection(page, /选词填空 26–35/);
    await expect(page.getByText(/maximize their ___26___/)).toBeVisible();
    await expect(page.locator('[data-exam-booklet] .paper-blank')).toHaveCount(10);
    await expect(page.locator('[data-exam-booklet] .paper-blank').first()).toBeEnabled();
    const bankWords = page.getByRole('group', { name: '词表' });
    await expect(bankWords.getByRole('button')).toHaveCount(15);
    for (let i = 0; i < 10; i++) {
      await page.getByRole('button', { name: `第 ${26 + i} 题`, exact: true }).click();
      await bankWords.getByRole('button').nth(i).click();
    }

    // Paragraph matching keeps original print order with measured whole-paragraph paging;
    // the remaining height after the final paragraph naturally continues with 36–45.
    const matchSource = JSON.parse(
      readFileSync(`data/sources/${paper}/verified-transcript.json`, 'utf8'),
    ) as {
      reading: {
        paragraphMatch: {
          paragraphs: Array<{ label: string; sentences: Array<{ text: string }> }>;
        };
      };
    };
    const matchParagraphLabels = matchSource.reading.paragraphMatch.paragraphs.map(
      (paragraph) => paragraph.label,
    );
    const matchParagraphTexts = new Map(
      matchSource.reading.paragraphMatch.paragraphs.map((paragraph) => [
        paragraph.label,
        paragraph.sentences.map((sentence) => sentence.text).join(' '),
      ]),
    );
    await openExamSection(page, /段落匹配 36–45/);
    await expect(booklet).toHaveAttribute('data-page-role', 'passage');
    await expect(booklet.getByText(/Five years ago, the city of Queens/)).toBeVisible();
    await expect(booklet.locator('[data-item]')).toHaveCount(0);
    await expect(booklet.locator('[data-match-dock]')).toHaveCount(0);
    const nextMatchPage = page.getByRole('button', { name: '下一页', exact: true });
    const prevMatchPage = page.getByRole('button', { name: '上一页', exact: true });
    await expect(nextMatchPage.locator('svg')).toHaveCount(1);
    const seenParagraphLabels: string[] = [];
    const seenQuestionNos: number[] = [];
    let matchPages = 0;
    let paragraphAfterQuestion = false;
    let sawStrikeToggle = false;
    let currentMatchKey = await booklet.getAttribute('data-page-key');
    while (true) {
      const role = await booklet.getAttribute('data-page-role');
      if (!role || !['passage', 'mixed', 'questions'].includes(role)) break;
      await expect(booklet.locator('.exam-booklet__match-block').first()).toBeVisible();
      matchPages += 1;
      expect(matchPages, '段落匹配动态分页页数应有限').toBeLessThan(20);
      const blockKinds = await booklet.locator('.exam-booklet__match-block').evaluateAll((els) =>
        els.map((el) =>
          el.querySelector('[data-paragraph-id]') ? 'p' : el.querySelector('[data-item]') ? 'q' : 'd',
        ),
      );
      let sawQuestionBlock = false;
      for (const kind of blockKinds) {
        if (kind === 'q') sawQuestionBlock = true;
        if (kind === 'p' && sawQuestionBlock) paragraphAfterQuestion = true;
      }
      const paragraphBlocks = await booklet.locator('[data-paragraph-id]').evaluateAll((els) =>
        els.map((el) => ({
          label: el.querySelector('[data-paragraph-label]')?.getAttribute('data-paragraph-label') ?? '',
          text: (el.querySelector('.exam-booklet__match-paragraph-text')?.textContent ?? '').trim(),
        })),
      );
      const labels = paragraphBlocks.map((paragraph) => paragraph.label).filter(Boolean);
      seenParagraphLabels.push(...labels);
      for (const paragraph of paragraphBlocks) {
        expect(paragraph.text.length).toBeGreaterThan(20);
        if (paragraph.label) expect(paragraph.text).toBe(matchParagraphTexts.get(paragraph.label));
      }
      const groups = booklet.locator('[data-item]');
      const groupCount = await groups.count();
      const nos = await groups.evaluateAll((els) =>
        els.map((el) => Number(el.querySelector('.paper-choice-no')?.textContent?.trim() ?? 0)),
      );
      seenQuestionNos.push(...nos);
      if (nos.includes(36)) await expect(booklet.getByText(/An increasing amount of data/)).toBeVisible();
      // Paragraph label strikeout: shared across the whole passage and reversible while writing is open.
      if (!sawStrikeToggle && labels.length > 0) {
        const labelButton = booklet.getByRole('button', { name: '段落 A，未划除' });
        await expect(labelButton).toBeVisible();
        await labelButton.click();
        await expect(booklet.locator('[data-paragraph-label="A"]')).toHaveAttribute('data-struck', 'true');
        await booklet.locator('[data-paragraph-label="A"]').click();
        await expect(booklet.locator('[data-paragraph-label="A"]')).toHaveAttribute('data-struck', 'false');
        sawStrikeToggle = true;
      }
      for (let i = 0; i < groupCount; i++) await choosePaperOption(groups.nth(i), 'A');
      if (await nextMatchPage.isDisabled()) break;
      await nextMatchPage.click();
      await expect.poll(() => booklet.getAttribute('data-page-key')).not.toBe(currentMatchKey);
      currentMatchKey = await booklet.getAttribute('data-page-key');
    }
    expect(sawStrikeToggle).toBe(true);
    expect(seenParagraphLabels).toEqual(matchParagraphLabels);
    expect(seenQuestionNos).toEqual([36, 37, 38, 39, 40, 41, 42, 43, 44, 45]);
    expect(paragraphAfterQuestion).toBe(false);
    // Page jump: chapter navigation returns to the first passage page; prev/next toggles pages.
    await openExamSection(page, /段落匹配 36–45/);
    await expect(booklet).toHaveAttribute('data-page-role', 'passage');
    await expect(booklet.locator('[data-item]')).toHaveCount(0);
    await nextMatchPage.click();
    await expect(prevMatchPage).toBeEnabled();
    await prevMatchPage.click();
    await expect(booklet).toHaveAttribute('data-page-role', 'passage');
    await expect(booklet.locator('[data-item]')).toHaveCount(0);
    await nextMatchPage.click();
    await expect(prevMatchPage).toBeEnabled();
    // With ample remaining height after the last paragraph, question 36 joins the same page naturally.
    const lastParagraphLabel = matchParagraphLabels[matchParagraphLabels.length - 1];
    await page.setViewportSize({ width: 1280, height: 2000 });
    await openExamSection(page, /段落匹配 36–45/);
    await expect(booklet).toHaveAttribute('data-page-role', 'mixed');
    await expect(booklet.locator(`[data-paragraph-label="${lastParagraphLabel}"]`)).toBeVisible();
    await expect(
      booklet.locator('[data-item]').filter({ has: page.getByRole('button', { name: '第 36 题', exact: true }) }),
    ).toHaveCount(1);
    const joinedKinds = await booklet.locator('.exam-booklet__match-block').evaluateAll((els) =>
      els.map((el) =>
        el.querySelector('[data-paragraph-id]') ? 'p' : el.querySelector('[data-item]') ? 'q' : 'd',
      ),
    );
    expect(joinedKinds.lastIndexOf('p')).toBeLessThan(joinedKinds.indexOf('q'));
    expect(joinedKinds.indexOf('q')).toBeGreaterThan(-1);
    await page.setViewportSize({ width: 1280, height: 720 });

    // Careful reading: 46–50 and 51–55
    for (const [name, count] of [
      [/仔细阅读 46–50/, 5],
      [/仔细阅读 51–55/, 5],
    ] as Array<[RegExp, number]>) {
      await openExamSection(page, name);
      const groups = page.locator('[data-exam-booklet] [data-item]');
      await expect(groups).toHaveCount(count);
      for (let i = 0; i < count; i++) {
        await choosePaperOption(groups.nth(i), 'A');
      }
    }
    await expect
      .poll(
        async () =>
          (
            await backend.db.queryOne(`SELECT COUNT(*) AS n FROM attempt_item_states s
                 JOIN items i ON i.item_id = s.item_id
                 WHERE s.attempt_id=$1 AND i.printed_no IS NOT NULL AND s.draft_answer IS NOT NULL`, [attempt.attempt_id]) as { n: number }
          ).n,
      )
      .toBe(55);

    // Translation
    await openExamSection(page, /^翻译$/);
    await expect(page.getByText(/5700万/)).toBeVisible();
    await expect(page.locator('[data-exam-booklet] [data-paper-page="writing"]')).toHaveAttribute(
      'data-paper-line-spacing',
      '38',
    );
    const translationArea = page.locator('textarea').first();
    await translationArea.fill('My translation.');
    await translationArea.blur();
    await expect
      .poll(async () =>
        await backend.db.queryOne('SELECT draft_text FROM attempt_item_states WHERE attempt_id=$1 AND item_id=$2', [attempt.attempt_id, `${paper}-0T`]) as { draft_text: string } | undefined,
      )
      .toMatchObject({ draft_text: 'My translation.' });

    // --- Submit via UI: 57 answers frozen, 55 review rows with red pen across all sections ---
    await page.getByRole('button', { name: '确认交卷' }).click();
    await expect(page.locator('[data-snapshot^="snap-"]')).toBeVisible({ timeout: 12000 });
    await expect(page.getByText(/已提交 57 项/)).toBeVisible();

    const snapshot = JSON.parse(
      String(
        (
          await backend.db.queryOne(`SELECT frozen_snapshot_json FROM attempts WHERE mode='exam'`) as { frozen_snapshot_json: string }
        ).frozen_snapshot_json,
      ),
    ) as FrozenSnapshotView;
    expect(snapshot.answeredCount).toBe(57);
    expect(snapshot.answers).toHaveLength(57);
    expect(snapshot.review).toHaveLength(55);
    expect(snapshot.review.every((r) => r.chosen !== null)).toBe(true);
    expect(snapshot.sections.flatMap((section) => section.questions)).toHaveLength(57);
    expect(snapshot.inkByItem[essayItem]?.length).toBe(1);
    expect(snapshot.inkByItem[listeningItem]?.length).toBe(1);

    interface TranscriptItem {
      printedNo: number;
      answerKey?: string;
      key?: string;
    }
    const source = JSON.parse(
      readFileSync(`data/sources/${paper}/verified-transcript.json`, 'utf8'),
    ) as {
      listeningSegments: Array<{ questions: TranscriptItem[] }>;
      reading: {
        wordBank: { items: TranscriptItem[] };
        paragraphMatch: { items: TranscriptItem[] };
        carefulReading: Array<{ items: TranscriptItem[] }>;
      };
    };
    const expected: TranscriptItem[] = [
      ...source.listeningSegments.flatMap((s) => s.questions),
      ...source.reading.wordBank.items,
      ...source.reading.paragraphMatch.items,
      ...source.reading.carefulReading.flatMap((m) => m.items),
    ];
    expect(expected).toHaveLength(55);
    for (const item of expected) {
      expect(snapshot.review).toContainEqual(
        expect.objectContaining({ no: item.printedNo, correct: item.answerKey ?? item.key }),
      );
    }
    const keys = await backend.db.query(`SELECT printed_no, (payload_json::jsonb ->> 'answerKey') AS key
         FROM items WHERE paper_id=$1 AND printed_no IS NOT NULL`, [paper]) as Array<{ printed_no: number; key: string }>;
    for (const { printed_no, key } of keys) {
      expect(snapshot.review).toContainEqual(
        expect.objectContaining({ no: Number(printed_no), correct: key }),
      );
    }
    const allItemIds = (await backend.db.query('SELECT item_id FROM items WHERE paper_id=$1 ORDER BY item_id', [paper]) as Array<{ item_id: string }>).map((r) => r.item_id);
    expect(snapshot.answers.map((a) => a.itemId).sort()).toEqual(allItemIds);

    // UI readonly review: walk every section/page, assert 57 question positions and 55 review rows with red ink.
    await expect(page.locator('[data-exam-booklet]')).toBeVisible();
    await expect(page.getByText('只读阅卷').first()).toBeVisible();
    let questionPositions = 0;
    const reviewIds = new Set<string>();
    let redPenMarks = 0;
    let correctOptionMarks = 0;
    for (let pageIndex = 0; pageIndex < 40; pageIndex++) {
      questionPositions += await page.locator('[data-exam-booklet] [data-item]').count();
      questionPositions += await page.locator('[data-exam-booklet] .paper-blank').count();
      questionPositions += await page.locator('[data-exam-booklet] textarea').count();
      const pageReviewIds = await page
        .locator('[data-exam-booklet] [data-review-item]')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-review-item') ?? ''));
      for (const id of pageReviewIds) if (id) reviewIds.add(id);
      redPenMarks += await page.locator('[data-exam-booklet] .paper-redpen').count();
      correctOptionMarks += await page.locator('[data-exam-booklet] [data-correct="true"]').count();
      const next = page.getByRole('button', { name: '下一页', exact: true });
      if (await next.isDisabled()) break;
      await next.click();
    }
    expect(questionPositions).toBe(57);
    expect(reviewIds.size).toBe(55);
    expect(redPenMarks).toBeGreaterThan(0);
    expect(correctOptionMarks).toBeGreaterThan(0);
    expect(await page.locator('[data-exam-booklet] textarea:not([disabled])').count()).toBe(0);
    await expect(page.getByRole('button', { name: '落笔', exact: true })).toBeDisabled();
    // Readonly review: dynamic paragraph pages stay read-only, labels cannot be struck, and 36–45 review rows remain.
    await openExamSection(page, /段落匹配 36–45/);
    await expect(booklet).toHaveAttribute('data-page-role', 'passage');
    await expect(booklet.getByRole('button', { name: /段落 A/ })).toHaveCount(0);
    let reviewMatchNos = 0;
    let reviewMatchRows = 0;
    let reviewParagraphLabels = 0;
    let reviewPages = 0;
    let checkedReviewQuestion = false;
    let reviewMatchKey = await booklet.getAttribute('data-page-key');
    while (true) {
      const reviewRole = await booklet.getAttribute('data-page-role');
      if (!reviewRole || !['passage', 'mixed', 'questions'].includes(reviewRole)) break;
      await expect(booklet.locator('.exam-booklet__match-block').first()).toBeVisible();
      reviewPages += 1;
      expect(reviewPages, '复盘段落匹配页数应有限').toBeLessThan(20);
      const labels = booklet.locator('[data-paragraph-label]');
      const labelCount = await labels.count();
      reviewParagraphLabels += labelCount;
      if (labelCount > 0) {
        const firstLabel = labels.first();
        await expect(firstLabel).toHaveAttribute('data-struck', 'false');
        expect(await firstLabel.evaluate((el) => el.tagName)).toBe('SPAN');
        await firstLabel.click();
        await expect(firstLabel).toHaveAttribute('data-struck', 'false');
      }
      const groups = booklet.locator('[data-item]');
      const groupCount = await groups.count();
      reviewMatchNos += groupCount;
      reviewMatchRows += await booklet.locator('[data-review-item]').count();
      if (groupCount > 0 && !checkedReviewQuestion) {
        const firstMatchQuestion = groups.first();
        await firstMatchQuestion.getByRole('button', { name: '展开选项' }).click();
        await expect(firstMatchQuestion.locator('[data-option]').first()).toBeDisabled();
        await expect(firstMatchQuestion.locator('[data-correct="true"]')).toHaveCount(1);
        checkedReviewQuestion = true;
      }
      const next = page.getByRole('button', { name: '下一页', exact: true });
      if (await next.isDisabled()) break;
      await next.click();
      await expect.poll(() => booklet.getAttribute('data-page-key')).not.toBe(reviewMatchKey);
      reviewMatchKey = await booklet.getAttribute('data-page-key');
    }
    expect(reviewMatchNos).toBe(10);
    expect(reviewMatchRows).toBe(10);
    expect(reviewParagraphLabels).toBe(matchParagraphLabels.length);
    expect(checkedReviewQuestion).toBe(true);
  } finally {
    await backend.close();
  }
});

test('sealed FINISHED waiting hides paper and answers, rejects pendingDrafts, and returns full sections only after submit', async ({
  page,
}) => {
  const backend = await startInMemoryBackend(page);
  try {
    await releasePaper(backend.app);
    const created = await backend.app.inject({
      method: 'POST',
      url: '/api/exam/attempts',
      payload: { exam: 'CET4', paperId: paper },
    });
    expect(created.statusCode).toBe(201);
    const { attemptId, tabLeaseToken } = created.json<{ attemptId: string; tabLeaseToken: string }>();
    await backend.db.execute(`UPDATE attempts SET started_at_ms=$1 WHERE attempt_id=$2`, [Date.now() - EXAM_ELAPSED.finished, attemptId]);

    const stateUrl = `/api/exam/attempts/${attemptId}/state?tabLeaseToken=${tabLeaseToken}`;
    const sealed = (await backend.app.inject({ url: stateUrl })).json<{
      status: string;
      clock: { phase: string };
      sections?: unknown[];
      answers: unknown[];
      inkByItem: Record<string, unknown>;
      frozenSnapshot: unknown;
    }>();
    expect(sealed.clock.phase).toBe('FINISHED');
    expect(sealed.status).toBe('in_progress');
    expect(sealed.sections ?? []).toEqual([]);
    expect(sealed.answers).toEqual([]);
    expect(sealed.inkByItem).toEqual({});
    expect(sealed.frozenSnapshot).toBeFalsy();

    const patchBlocked = await backend.app.inject({
      method: 'PATCH',
      url: `/api/exam/attempts/${attemptId}/card`,
      payload: {
        tabLeaseToken,
        itemId: `${paper}-0W`,
        textDraft: 'after deadline',
        clientEditedAtMs: Date.now(),
      },
    });
    expect(patchBlocked.statusCode).toBe(403);
    expect(patchBlocked.json()).toMatchObject({ error: 'STOP_WRITING_LOCKED' });

    const submitBypass = await backend.app.inject({
      method: 'POST',
      url: `/api/exam/attempts/${attemptId}/submit`,
      payload: {
        tabLeaseToken,
        pendingDrafts: [{ itemId: `${paper}-0W`, textDraft: 'pending bypass' }],
      },
    });
    expect(submitBypass.statusCode).toBe(403);
    expect(submitBypass.json()).toMatchObject({ error: 'POST_DEADLINE_DRAFT_REJECTED' });

    const submitted = await backend.app.inject({
      method: 'POST',
      url: `/api/exam/attempts/${attemptId}/submit`,
      payload: { tabLeaseToken },
    });
    expect(submitted.statusCode).toBe(200);
    const snapshot = submitted.json<FrozenSnapshotView>();
    expect(snapshot.sections.flatMap((s) => s.questions)).toHaveLength(57);
    expect(snapshot.review).toHaveLength(55);
    expect(snapshot.answers).toEqual([]);

    const afterSubmit = (await backend.app.inject({ url: stateUrl })).json<{
      status: string;
      sections?: SnapshotSection[];
      frozenSnapshot?: FrozenSnapshotView;
    }>();
    expect(afterSubmit.status).toBe('submitted');
    expect(afterSubmit.sections?.flatMap((s) => s.questions)).toHaveLength(57);
    expect(afterSubmit.frozenSnapshot?.review).toHaveLength(55);
  } finally {
    await backend.close();
  }
});

test('R12 personal mock: entry lists only reliable papers and the score page opens per-question real-runtime AI explanations for writing, listening and translation', async ({
  page,
}) => {
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/exam');
    const select = page.locator('select').first();
    await expect(select.locator(`option[value="${paper}"]`)).toHaveCount(1, { timeout: 7000 });
    await expect(select.locator('option[value="CET4-2025-06-3"]')).toHaveCount(0);
    await expect(page.getByText('考中禁用 AI 与查词')).toBeVisible();
    await select.selectOption(paper);

    const createdRequest = page.waitForRequest(
      (request) =>
        request.method() === 'POST' && new URL(request.url()).pathname === '/api/exam/attempts',
    );
    await page.getByRole('button', { name: '开始仿真' }).click();
    await acceptConsentDialog(page, 'exam_ink');
    expect((await createdRequest).postDataJSON()).toMatchObject({
      exam: 'CET4',
      paperId: paper,
      examMode: 'personal',
    });
    await expect(page.getByRole('button', { name: '确认交卷' })).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-ai-explain-item]')).toHaveCount(0);

    await page.getByRole('button', { name: '确认交卷' }).click();
    await expect(page.locator('[data-snapshot^="snap-"]')).toBeVisible({ timeout: 12000 });
    await expect(page.locator(`[data-ai-explain-item="${paper}-0W"]`)).toBeVisible();

    const runResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/ai/runs',
    );
    await page.locator(`[data-ai-explain-item="${paper}-0W"]`).click();
    expect((await runResponse).status()).toBe(202);
    const aiPanel = page.locator('[data-review-ai-panel]');
    await expect(aiPanel).toBeVisible();
    await expect(aiPanel).toContainText('写作讲解');
    await aiPanel.getByRole('button', { name: /收起/ }).click();

    await openExamSection(page, /短篇新闻/);
    await expect(page.locator(`[data-ai-explain-item="${paper}-01"]`)).toBeVisible();
    await openExamSection(page, /翻译/);
    await expect(page.locator(`[data-ai-explain-item="${paper}-0T"]`)).toBeVisible();
  } finally {
    await backend.close();
  }
});

test('FREE_EXAM restores seven independent subjective answers without duplicate cards', async ({ page }) => {
  const backend = await startInMemoryBackend(page);
  try {
    await backend.db.execute(`UPDATE items SET transcription_state='reviewed', key_state='reviewed', evidence_state='reviewed',
      payload_json=CASE WHEN type IN ('cloze','order','netem_reading')
      THEN '{"options":[{"key":"A","text":"Sample option"}]}' ELSE '{}' END WHERE paper_id='NETEM1-2025'`);
    await page.goto('/exam?reserved');
    await expect(page.getByRole('heading', { name: '仿真考场' })).toBeVisible();
    await page.locator('select').first().selectOption('NETEM1-2025', { timeout: 4500 });
    await page.getByRole('button', { name: '开始仿真' }).click();
    await acceptConsentDialog(page, 'exam_ink');
    const fields = page.locator('textarea');
    await expect(fields).toHaveCount(7);
    await expect(page.locator('[data-item]')).toHaveCount(45);
    for (let i = 0; i < 7; i++) {
      const saved = page.waitForResponse(
        (r) => r.url().endsWith('/card') && r.request().method() === 'PATCH',
      );
      await fields.nth(i).fill('draft ' + i);
      await fields.nth(i).blur();
      expect((await saved).ok()).toBeTruthy();
    }
    await page.reload();
    for (let i = 0; i < 7; i++) await expect(fields.nth(i)).toHaveValue('draft ' + i);
  } finally {
    await backend.close();
  }
});
