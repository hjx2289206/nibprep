import { expect, test, type Page } from '@playwright/test';
import { PAPER, startInMemoryBackend, type InMemoryBackend } from './helpers.js';

interface QueuedLearningEvent {
  eventId: string;
  domain: string;
  eventType: string;
  ownerUserId?: string;
  generation?: number;
  payload: Record<string, unknown>;
  refs: Record<string, unknown>;
}

interface LearningStateLike {
  recordingPaused: boolean;
  recentFocus: unknown[];
  events: Array<Record<string, unknown>>;
  generation: number;
}

async function readLearningQueue(page: Page): Promise<QueuedLearningEvent[]> {
  return page.evaluate(
    () =>
      new Promise<QueuedLearningEvent[]>((resolve, reject) => {
        const request = indexedDB.open('inkprep_local_v1');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('learningEventQueue')) {
            resolve([]);
            return;
          }
          const tx = db.transaction('learningEventQueue', 'readonly');
          const all = tx.objectStore('learningEventQueue').getAll();
          all.onsuccess = () => {
            resolve(all.result as QueuedLearningEvent[]);
          };
          all.onerror = () => reject(all.error);
        };
      }),
  );
}

async function waitForOwner(page: Page, owner: string): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => window.localStorage.getItem('inkprep.learning.owner') ?? ''), {
      timeout: 10_000,
    })
    .toBe(owner);
}

async function openReadingQuestions(page: Page): Promise<void> {
  await page.goto('/practice');
  const root = page.locator('.reading-shell [data-reading-mode="careful"]');
  await expect(root).toBeVisible({ timeout: 10_000 });
  await expect(root).toHaveAttribute('data-reading-layout', 'continuous');
  const nav = root.getByRole('group', { name: '翻页与切篇' });
  await expect(nav).toBeVisible({ timeout: 8000 });
  await expect(nav.getByRole('button', { name: '下一页', exact: true })).toHaveCount(0);
  await expect(
    page.locator(`.reading-paper-wrap [data-question-id="${PAPER}-46"]`),
  ).toBeVisible({ timeout: 8000 });
}

async function clickOption(page: Page, itemId: string, optionKey: string): Promise<void> {
  const option = page
    .locator(`.reading-paper-wrap [data-question-id="${itemId}"] [data-option="${optionKey}"]`)
    .first();
  const trigger = option.locator('[data-option-trigger]');
  await ((await trigger.count()) ? trigger.first() : option).click();
}

async function countBehaviorEvents(backend: InMemoryBackend): Promise<number> {
  const row = await backend.db.queryOne<{ c: number }>(
    `SELECT COUNT(*) AS c FROM learning_events
      WHERE user_id = $1 AND schema_version = '2.0'`,
    ['local-learner-1'],
  );
  return Number(row?.c ?? 0);
}

async function countAttempts(backend: InMemoryBackend): Promise<number> {
  const row = await backend.db.queryOne<{ c: number }>(
    `SELECT COUNT(*) AS c FROM attempts WHERE user_id = $1`,
    ['local-learner-1'],
  );
  return Number(row?.c ?? 0);
}

async function latestChoiceSubmitted(backend: InMemoryBackend): Promise<Record<string, unknown> | null> {
  const row = await backend.db.queryOne<{ payload_json: unknown }>(
    `SELECT payload_json FROM learning_events
      WHERE user_id = $1 AND event_type = 'reading.choice_submitted'
      ORDER BY received_at DESC, event_id DESC LIMIT 1`,
    ['local-learner-1'],
  );
  return parsePayloadJson(row?.payload_json);
}

async function choicePayloadForItem(
  backend: InMemoryBackend,
  itemId: string,
): Promise<Record<string, unknown> | null> {
  const row = await backend.db.queryOne<{ payload_json: unknown }>(
    `SELECT payload_json FROM learning_events
      WHERE user_id = $1 AND event_type = 'reading.choice_submitted' AND item_id = $2
      ORDER BY received_at DESC, event_id DESC LIMIT 1`,
    ['local-learner-1', itemId],
  );
  return parsePayloadJson(row?.payload_json);
}

function parsePayloadJson(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') return JSON.parse(raw) as Record<string, unknown>;
  return raw as Record<string, unknown>;
}

test.describe('Learning events privacy & offline isolation (R11-1)', () => {
  test('reading interactions while offline queue locally and sync idempotently after reconnect', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 800, height: 1280 });
    const backend = await startInMemoryBackend(page);
    try {
      await openReadingQuestions(page);
      await waitForOwner(page, 'local-learner-1');

      // Server-side owner guard: a batch claiming another account is rejected (403) and not stored.
      const forbiddenBatch = await backend.app.inject({
        method: 'POST',
        url: '/api/learning/events/batch',
        payload: {
          ownerUserId: 'some-other-account',
          generation: 1,
          events: [
            {
              eventId: 'evt-owner-mismatch',
              domain: 'vocab',
              eventType: 'vocab.lookup',
              epistemicState: 'observed',
              payload: { lemma: 'cross-account' },
            },
          ],
        },
      });
      expect(forbiddenBatch.statusCode).toBe(403);
      expect(forbiddenBatch.json()).toMatchObject({ error: 'CLIENT_OWNER_FORBIDDEN' });
      const mismatchRow = await backend.db.queryOne<{ c: number }>(
        `SELECT COUNT(*) AS c FROM learning_events WHERE event_id = 'evt-owner-mismatch'`,
      );
      expect(Number(mismatchRow?.c ?? 0)).toBe(0);

      await page.context().setOffline(true);
      await clickOption(page, `${PAPER}-46`, 'A');
      await clickOption(page, `${PAPER}-46`, 'C');
      // Switching to the next question auto-finalizes the previous item's aggregated choice.
      await clickOption(page, `${PAPER}-47`, 'B');
      await clickOption(page, `${PAPER}-48`, 'C');
      await clickOption(page, `${PAPER}-49`, 'D');
      await clickOption(page, `${PAPER}-50`, 'A');
      // Finalize item 50 by focusing item 46 again.
      await clickOption(page, `${PAPER}-46`, 'A');

      await expect
        .poll(async () => (await readLearningQueue(page)).map((event) => event.eventType), {
          timeout: 8000,
        })
        .toContain('reading.choice_submitted');

      const queuedOffline = await readLearningQueue(page);
      expect(queuedOffline.length).toBeGreaterThan(0);
      expect(queuedOffline.every((event) => event.ownerUserId === 'local-learner-1')).toBe(true);
      expect(queuedOffline.every((event) => event.generation === 1)).toBe(true);
      const offlineChoices = queuedOffline.filter((event) => event.eventType === 'reading.choice_submitted');
      expect(offlineChoices).toHaveLength(5);
      const offlineChoiceItems = offlineChoices
        .map((event) => String(event.refs.itemId ?? ''))
        .sort();
      expect(offlineChoiceItems).toEqual(
        [46, 47, 48, 49, 50].map((no) => `${PAPER}-${no}`).sort(),
      );
      const choiceEvent = offlineChoices.find((event) => event.refs.itemId === `${PAPER}-46`);
      expect(choiceEvent).toBeTruthy();
      expect(choiceEvent?.payload).toMatchObject({
        firstChoice: 'A',
        finalChoice: 'C',
        changeCount: 1,
      });
      // No raw ink/private payload fields may enter the learning queue.
      expect(JSON.stringify(choiceEvent?.payload ?? {})).not.toMatch(/strokes|points|handwriting|screenshot/i);
      expect((await latestChoiceSubmitted(backend))).toBeNull();

      const batchResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === '/api/learning/events/batch' &&
          response.ok(),
        { timeout: 10_000 },
      );
      await page.context().setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await batchResponse;

      await expect
        .poll(async () => (await readLearningQueue(page)).length, { timeout: 10_000 })
        .toBe(0);
      await expect
        .poll(async () => countBehaviorEvents(backend), { timeout: 10_000 })
        .toBeGreaterThanOrEqual(queuedOffline.length);

      // All five offline choices arrived exactly once with no loss or duplication.
      const choiceRows = await backend.db.query<{ item_id: string; c: number }>(
        `SELECT item_id, COUNT(*) AS c FROM learning_events
          WHERE user_id = $1 AND schema_version = '2.0' AND event_type = 'reading.choice_submitted'
          GROUP BY item_id ORDER BY item_id`,
        ['local-learner-1'],
      );
      expect(choiceRows).toHaveLength(5);
      expect(choiceRows.map((row) => row.item_id)).toEqual(
        [46, 47, 48, 49, 50].map((no) => `${PAPER}-${no}`).sort(),
      );
      expect(choiceRows.every((row) => Number(row.c) === 1)).toBe(true);

      const payload = await choicePayloadForItem(backend, `${PAPER}-46`);
      expect(payload).toMatchObject({
        firstChoice: 'A',
        finalChoice: 'C',
        changeCount: 1,
      });
      expect(typeof payload?.activeThinkSec).toBe('number');
      expect(JSON.stringify(payload ?? {})).not.toMatch(/strokes|points|handwriting|screenshot/i);

      const duplicate = await backend.db.queryOne<{ c: number }>(
        `SELECT COUNT(*) AS c FROM learning_events
          WHERE user_id = $1 AND event_id = $2`,
        ['local-learner-1', choiceEvent!.eventId],
      );
      expect(Number(duplicate?.c ?? 0)).toBe(1);
    } finally {
      await backend.close();
    }
  });

  test('profile pause blocks recording and clear removes only behavior analytics', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 800, height: 1280 });
    const backend = await startInMemoryBackend(page);
    try {
      await openReadingQuestions(page);
      await waitForOwner(page, 'local-learner-1');
      await clickOption(page, `${PAPER}-46`, 'A');
      await clickOption(page, `${PAPER}-46`, 'C');
      await clickOption(page, `${PAPER}-47`, 'B');

      await page.goto('/ai/profile');
      await expect(page.locator('[data-learning-privacy-panel]')).toBeVisible({ timeout: 10_000 });
      await expect.poll(() => countBehaviorEvents(backend), { timeout: 10_000 }).toBeGreaterThan(0);
      await page.locator('.ai-profile-refresh').click();
      await expect(
        page.locator('[data-learning-timeline] [data-learning-event]').first(),
      ).toBeVisible({ timeout: 8000 });

      const eventsBeforePause = await countBehaviorEvents(backend);

      const pauseResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' &&
          new URL(response.url()).pathname === '/api/learning/state',
      );
      await page.locator('[data-learning-recording-toggle]').click();
      const paused = (await (await pauseResponse).json()) as LearningStateLike;
      expect(paused.recordingPaused).toBe(true);
      await expect(page.locator('[data-learning-paused-banner]')).toBeVisible();

      const serverStatePaused = (
        await backend.app.inject({ method: 'GET', url: '/api/learning/state' })
      ).json() as LearningStateLike;
      expect(serverStatePaused.recordingPaused).toBe(true);

      // While paused, further reading interactions must not enqueue or upload events.
      await openReadingQuestions(page);
      await clickOption(page, `${PAPER}-46`, 'A');
      expect(await readLearningQueue(page)).toHaveLength(0);
      expect(await countBehaviorEvents(backend)).toBe(eventsBeforePause);

      await page.goto('/ai/profile');
      await expect(page.locator('[data-learning-privacy-panel]')).toBeVisible({ timeout: 10_000 });
      const attemptsBeforeClear = await countAttempts(backend);
      expect(attemptsBeforeClear).toBeGreaterThan(0);
      await page.locator('[data-learning-clear]').click();
      await expect(page.locator('[data-learning-privacy-panel]')).toContainText(
        '清空学习行为分析记录（不会删除作答、判分与训练进度）',
      );
      const deleteResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'DELETE' &&
          new URL(response.url()).pathname === '/api/learning/events',
      );
      await page.locator('[data-learning-clear-confirm]').click();
      const clearedResponse = await deleteResponse;
      expect(clearedResponse.ok()).toBeTruthy();
      const cleared = (await clearedResponse.json()) as LearningStateLike;
      expect(cleared.events).toHaveLength(0);
      expect(cleared.recentFocus).toHaveLength(0);
      expect(cleared.recordingPaused).toBe(true);
      expect(cleared.generation).toBeGreaterThan(paused.generation);
      await expect(page.locator('[data-learning-timeline-empty]')).toBeVisible({ timeout: 8000 });

      expect(await countBehaviorEvents(backend)).toBe(0);
      expect(await countAttempts(backend)).toBe(attemptsBeforeClear);
      expect(await readLearningQueue(page)).toHaveLength(0);
      const afterClearState = (
        await backend.app.inject({ method: 'GET', url: '/api/learning/state' })
      ).json() as LearningStateLike;
      expect(afterClearState.events).toHaveLength(0);
      expect(afterClearState.recentFocus).toHaveLength(0);
      expect(afterClearState.recordingPaused).toBe(true);

      const resumeResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' &&
          new URL(response.url()).pathname === '/api/learning/state',
      );
      await page.locator('[data-learning-recording-toggle]').click();
      const resumed = (await (await resumeResponse).json()) as LearningStateLike;
      expect(resumed.recordingPaused).toBe(false);
      await expect(page.locator('[data-learning-paused-banner]')).toHaveCount(0);
    } finally {
      await backend.close();
    }
  });

  test('Dexie queue stays scoped by account and generation across reload and account switch', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 800, height: 1280 });
    const backend = await startInMemoryBackend(page);
    let activeAccount = 'user-a';
    const accountState: Record<string, { recordingPaused: boolean; generation: number }> = {
      'user-a': { recordingPaused: false, generation: 1 },
      'user-b': { recordingPaused: false, generation: 2 },
    };
    const batchLogs: Array<{
      account: string;
      generation: number;
      events: Array<{ eventId: string; eventType: string; domain: string }>;
    }> = [];
    const rejectedOwnerLogs: Array<{
      account: string;
      ownerUserId?: string;
      events: Array<{ eventId: string; eventType: string; domain: string }>;
    }> = [];
    let blockBatch = true;
    let authGate: Promise<void> | null = null;

    await page.route('**/api/auth/status', async (route) => {
      if (authGate) await authGate;
      await route.fulfill({
        json: {
          mode: 'paired',
          authenticated: true,
          pairingRequired: false,
          pairingConfigured: true,
          userId: activeAccount,
          deviceId: `device-${activeAccount}`,
        },
      });
    });
    await page.route('**/api/learning/state', async (route) => {
      const method = route.request().method();
      const state = accountState[activeAccount];
      if (method === 'PATCH') {
        const body = route.request().postDataJSON() as {
          recordingPaused?: boolean;
          clearHistory?: boolean;
        };
        if (body.clearHistory) state.generation += 1;
        if (typeof body.recordingPaused === 'boolean' && body.recordingPaused !== state.recordingPaused) {
          state.recordingPaused = body.recordingPaused;
          state.generation += 1;
        }
      }
      await route.fulfill({
        json: {
          recordingPaused: state.recordingPaused,
          recentFocus: [],
          events: [],
          generation: state.generation,
        },
      });
    });
    await page.route('**/api/learning/events/batch', async (route) => {
      const body = route.request().postDataJSON() as {
        generation?: number;
        ownerUserId?: string;
        events?: Array<{ eventId: string; eventType: string; domain: string }>;
      };
      const events = body.events ?? [];
      const ownerUserId = typeof body.ownerUserId === 'string' ? body.ownerUserId : undefined;
      if (!ownerUserId || ownerUserId !== activeAccount) {
        rejectedOwnerLogs.push({ account: activeAccount, ownerUserId, events });
        await route.fulfill({
          status: 403,
          json: { error: 'CLIENT_OWNER_FORBIDDEN', message: 'owner mismatch' },
        });
        return;
      }
      batchLogs.push({ account: activeAccount, generation: body.generation ?? 1, events });
      if (blockBatch) {
        await route.abort();
        return;
      }
      await route.fulfill({
        json: {
          acceptedIds: events.map((event) => event.eventId),
          recordingPaused: false,
          generation: body.generation ?? 1,
        },
      });
    });

    try {
      await openReadingQuestions(page);
      await waitForOwner(page, 'user-a');
      await page.context().setOffline(true);
      await clickOption(page, `${PAPER}-46`, 'A');
      await clickOption(page, `${PAPER}-46`, 'C');
      await clickOption(page, `${PAPER}-47`, 'B');
      await expect
        .poll(async () => (await readLearningQueue(page)).map((event) => event.eventType), {
          timeout: 8000,
        })
        .toContain('reading.choice_submitted');

      const queuedA = await readLearningQueue(page);
      expect(queuedA.length).toBeGreaterThan(0);
      expect(queuedA.every((event) => event.ownerUserId === 'user-a')).toBe(true);
      expect(queuedA.every((event) => event.generation === 1)).toBe(true);
      const idsA = queuedA.map((event) => event.eventId);

      // Reconnect but keep batch blocked: reload must preserve the same-account queue in Dexie.
      await page.context().setOffline(false);
      await page.reload();
      await openReadingQuestions(page);
      await waitForOwner(page, 'user-a');
      await expect
        .poll(async () => {
          const ids = (await readLearningQueue(page)).map((event) => event.eventId);
          return idsA.every((id) => ids.includes(id));
        }, { timeout: 8000 })
        .toBe(true);

      // Switch account: user B must never see or upload user A's queued events.
      const logIndexBeforeSwitch = batchLogs.length;
      const rejectedIndexBeforeSwitch = rejectedOwnerLogs.length;
      let releaseAuthGate: () => void = () => {};
      authGate = new Promise<void>((resolve) => {
        releaseAuthGate = resolve;
      });
      activeAccount = 'user-b';
      await page.reload();
      // Until /api/auth/status verifies user B, the new page must not upload any queued events.
      expect(
        await page.evaluate(() => window.localStorage.getItem('inkprep.learning.owner') ?? ''),
      ).not.toBe('user-b');
      expect(
        batchLogs
          .slice(logIndexBeforeSwitch)
          .filter((entry) => entry.account === 'user-b')
          .flatMap((entry) => entry.events.map((event) => event.eventId)),
      ).not.toEqual(expect.arrayContaining(idsA));
      // Any request claiming user A against the B session is rejected, never accepted as B.
      expect(
        rejectedOwnerLogs
          .slice(rejectedIndexBeforeSwitch)
          .every((entry) => entry.ownerUserId !== entry.account),
      ).toBe(true);
      const gateToRelease = authGate;
      authGate = null;
      releaseAuthGate();
      if (gateToRelease) await gateToRelease;
      await waitForOwner(page, 'user-b');
      await openReadingQuestions(page);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.waitForTimeout(300);
      const bLogsBeforeEvent = batchLogs.slice(logIndexBeforeSwitch);
      expect(
        bLogsBeforeEvent.flatMap((entry) => entry.events.map((event) => event.eventId)),
      ).not.toEqual(expect.arrayContaining(idsA));

      // New events under user B carry B's owner + generation and flush only to B.
      await page.context().setOffline(true);
      await clickOption(page, `${PAPER}-46`, 'B');
      await clickOption(page, `${PAPER}-47`, 'A');
      await expect
        .poll(
          async () =>
            (await readLearningQueue(page)).some(
              (event) =>
                event.ownerUserId === 'user-b' &&
                event.generation === 2 &&
                event.eventType === 'reading.choice_submitted',
            ),
          { timeout: 8000 },
        )
        .toBe(true);
      const eventsB = (await readLearningQueue(page)).filter(
        (event) => event.ownerUserId === 'user-b',
      );
      expect(eventsB.length).toBeGreaterThan(0);
      blockBatch = false;
      await page.context().setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect
        .poll(
          () => batchLogs.filter((entry) => entry.account === 'user-b').flatMap((entry) => entry.events).length,
          { timeout: 10_000 },
        )
        .toBeGreaterThan(0);
      const sentByB = batchLogs
        .filter((entry) => entry.account === 'user-b')
        .flatMap((entry) => entry.events.map((event) => event.eventId));
      expect(sentByB.some((id) => idsA.includes(id))).toBe(false);
      expect(sentByB.every((id) => eventsB.some((event) => event.eventId === id))).toBe(true);

      // User A's queue remains isolated in Dexie for user A, not deleted or leaked to B.
      const stillQueued = await readLearningQueue(page);
      expect(stillQueued.some((event) => event.ownerUserId === 'user-a' && idsA.includes(event.eventId))).toBe(true);

      // Switching back to A flushes A's old-generation-matching queue to A only.
      const logIndexBeforeReturnA = batchLogs.length;
      activeAccount = 'user-a';
      await page.reload();
      await waitForOwner(page, 'user-a');
      await expect
        .poll(
          () => {
            const sentIds = batchLogs
              .slice(logIndexBeforeReturnA)
              .filter((entry) => entry.account === 'user-a')
              .flatMap((entry) => entry.events.map((event) => event.eventId));
            return idsA.every((id) => sentIds.includes(id));
          },
          { timeout: 10_000 },
        )
        .toBe(true);
      const sentByA = batchLogs
        .slice(logIndexBeforeReturnA)
        .filter((entry) => entry.account === 'user-a')
        .flatMap((entry) => entry.events.map((event) => event.eventId));
      expect(idsA.every((id) => sentByA.includes(id))).toBe(true);
    } finally {
      await backend.close();
    }
  });
});
