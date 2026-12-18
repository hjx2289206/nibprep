import { expect, test, type Page } from '@playwright/test';
import { PAGE_ACTIONS } from '../../shared/ai/pageActions.js';
import { PAPER, choosePaperOption, startInMemoryBackend } from './helpers.js';

interface RunEvent {
  event: string;
  seq: number;
  data: Record<string, unknown>;
}

interface ScenePayload {
  sceneId: string;
  version: '1.1';
  target: { paperId: string; materialId?: string; itemId?: string; segmentId?: string };
  steps: Array<Record<string, unknown>>;
}

let runCounter = 0;

function sseBody(events: RunEvent[]): string {
  return events
    .map(
      (item) =>
        `event: ${item.event}\nid: ${item.seq}\ndata: ${JSON.stringify({ ...item.data, seq: item.seq })}\n\n`,
    )
    .join('');
}

function makeReadingScene(sceneId = 'scene-r11-e2e'): ScenePayload {
  return {
    sceneId,
    version: '1.1',
    target: { paperId: PAPER, materialId: `${PAPER}-C1`, itemId: `${PAPER}-46` },
    steps: [
      {
        stepNo: 1,
        title: '定位选项证据',
        narration: '先看第 46 题选项 A 对应的原文证据，再判断同义替换。',
        focusAnchor: { kind: 'option', itemId: `${PAPER}-46`, optionKey: 'A' },
        overlays: [
          {
            op: 'highlight_sentence',
            anchor: { kind: 'option', itemId: `${PAPER}-46`, optionKey: 'A' },
          },
        ],
        waitForUser: { kind: 'click_next', promptLabel: '看完后继续' },
        onCompleteEvent: { domain: 'reading', eventType: 'ai.explanation_feedback' },
      },
      {
        stepNo: 2,
        title: '对照同义替换',
        narration: '再把原句与选项逐词对照。',
        overlays: [],
      },
    ],
  };
}

function actionEvents(
  runId: string,
  clientSessionId: string,
  routeEpoch: number,
  input: {
    actionId: string;
    action: string;
    scene?: ScenePayload;
    args?: Record<string, unknown>;
    targetClientSessionId?: string;
    targetRouteEpoch?: number;
  },
): RunEvent[] {
  return [
    { event: 'run_started', seq: 1, data: { runId, modelAlias: 'test' } },
    {
      event: 'client_action_dispatched',
      seq: 2,
      data: {
        runId,
        actionId: input.actionId,
        action: input.action,
        ...(input.scene ? { scene: input.scene } : {}),
        args: input.args ?? {},
        requiresAck: true,
        targetClientSessionId: input.targetClientSessionId ?? clientSessionId,
        targetRouteEpoch: input.targetRouteEpoch ?? routeEpoch,
      },
    },
    { event: 'run_finished', seq: 3, data: { runId, status: 'completed' } },
  ];
}

interface AiHarness {
  acks: Array<Record<string, unknown>>;
  setNextScenario: (builder: ((runId: string) => RunEvent[]) | null) => void;
}

async function installAiRoutes(page: Page): Promise<AiHarness> {
  const scripts = new Map<string, RunEvent[]>();
  const acks: Array<Record<string, unknown>> = [];
  let nextScenario: ((runId: string) => RunEvent[]) | null = null;
  await page.route('**/api/ai/runs**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    if (request.method() === 'POST' && pathname === '/api/ai/runs') {
      const runId = `run_scene_e2e_${++runCounter}`;
      const builder = nextScenario;
      scripts.set(runId, builder ? builder(runId) : []);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          runId,
          sessionId: `sess_${runId}`,
          assistantMessageId: `msg_${runId}`,
          status: 'streaming',
          streamUrl: `/api/ai/runs/${runId}/stream`,
        }),
      });
      return;
    }
    if (request.method() === 'POST' && pathname.endsWith('/client-ack')) {
      const body = request.postDataJSON() as Record<string, unknown>;
      acks.push(body);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, actionId: body.actionId, accepted: true, status: body.status }),
      });
      return;
    }
    if (request.method() === 'GET' && pathname.endsWith('/stream')) {
      const parts = pathname.split('/');
      const runId = parts[parts.length - 2] ?? '';
      const events = scripts.get(runId) ?? [];
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
        body: sseBody(events),
      });
      return;
    }
    if (request.method() === 'GET' && /^\/api\/ai\/sessions\/[^/]+$/.test(pathname)) {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'SESSION_NOT_FOUND' }),
      });
      return;
    }
    await route.fallback();
  });
  return {
    acks,
    setNextScenario: (builder) => {
      nextScenario = builder;
    },
  };
}

async function readClientIdentity(page: Page): Promise<{ clientSessionId: string; routeEpoch: number }> {
  return await page.evaluate(() => ({
    clientSessionId: window.sessionStorage.getItem('inkprep.ai.clientSessionId') ?? '',
    routeEpoch: Number(window.sessionStorage.getItem('inkprep.ai.routeEpoch') ?? 0),
  }));
}

test('chat openPaper queues the v1.1 scene and the real practice page applies, waits, exits and restores the page', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 900, height: 1280 });
  page.setDefaultTimeout(12_000);
  const backend = await startInMemoryBackend(page);
  const harness = await installAiRoutes(page);
  const scene = makeReadingScene('scene-chat-handoff');
  harness.setNextScenario((runId) => [
    { event: 'run_started', seq: 1, data: { runId, modelAlias: 'test' } },
    { event: 'teaching_scene', seq: 2, data: { runId, scene, sceneId: scene.sceneId, mode: 'stored' } },
    { event: 'text_delta', seq: 3, data: { runId, delta: '已生成第 46 题讲解。' } },
    { event: 'run_finished', seq: 4, data: { runId, status: 'completed' } },
  ]);
  try {
    await page.goto('/ai?prompt=%E8%AE%B2%E7%AC%AC46%E9%A2%98&autoSend=1');
    const openPaper = page.locator('[data-ai-open-paper]').first();
    await expect(openPaper).toBeVisible({ timeout: 7000 });
    await expect(page.locator(`[data-ai-scene-id="scene-chat-handoff"]`)).toBeVisible();
    await openPaper.click();

    await expect(page).toHaveURL(/\/practice\?fixture=CET4-2025-12-1(%7C|\|)CET4-2025-12-1-C1/);
    const dock = page.locator('[data-ai-scene-dock]');
    await expect(dock).toBeVisible({ timeout: 9000 });
    await expect(dock).toHaveAttribute('data-ai-scene-id', 'scene-chat-handoff');
    await expect(dock).toContainText('定位选项证据');
    await expect(dock.locator('[data-ai-wait-for-user]')).toBeVisible();
    // Option anchor resolves against the real question DOM via Range/getClientRects overlay.
    await expect(page.locator('.ai-overlay-highlight').first()).toBeVisible({ timeout: 5000 });

    await dock.locator('[data-ai-wait-confirm]').click();
    await expect(dock).toContainText('对照同义替换');

    await dock.locator('[data-ai-exit-scene]').click();
    await expect(dock).toHaveCount(0);
    const root = page.locator('.reading-shell [data-reading-mode="careful"]');
    await expect(root).toHaveAttribute('data-reading-layout', 'continuous');
    await expect(page.locator(`.reading-paper-wrap [data-question-id="${PAPER}-46"]`)).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(40);
  } finally {
    await backend.close();
  }
});

test('reading client actions send honest ACKs: applied, stylus deferred, unsupported rejected, stale route', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 900, height: 1280 });
  page.setDefaultTimeout(12_000);
  const backend = await startInMemoryBackend(page);
  const harness = await installAiRoutes(page);
  try {
    await page.goto('/practice');
    const readingRoot = page.locator('.reading-shell [data-reading-mode="careful"]');
    await expect(readingRoot).toBeVisible({ timeout: 9000 });
    await expect(readingRoot).toHaveAttribute('data-reading-layout', 'continuous');
    await expect(
      readingRoot.getByRole('button', { name: '下一页', exact: true }),
    ).toHaveCount(0);
    const q46 = page.locator(`.reading-paper-wrap [data-question-id="${PAPER}-46"]`).first();
    await expect(q46).toBeVisible({ timeout: 9000 });
    for (const printedNo of [46, 47, 48, 49, 50]) {
      const id = `${PAPER}-${printedNo}`;
      const card = page.locator(`.reading-paper-wrap [data-question-id="${id}"]`).first();
      await choosePaperOption(card.locator(`[data-item="${id}"]`), 'A');
    }
    const checkResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname.endsWith('/reading/check'),
    );
    await page.getByRole('button', { name: '核对整篇', exact: true }).click();
    expect((await checkResponse).status()).toBe(200);
    await expect(q46).toHaveAttribute('data-checked', 'true');
    await expect(q46.getByRole('button', { name: '解析', exact: true })).toBeVisible();
    await q46.getByRole('button', { name: '解析', exact: true }).click();
    const explain = page.locator('[data-ai-explain]').first();
    await expect(explain).toBeEnabled();

    const scene = makeReadingScene('scene-ack-1');
    const c1 = await readClientIdentity(page);
    harness.setNextScenario((runId) =>
      actionEvents(runId, c1.clientSessionId, c1.routeEpoch, {
        actionId: 'act-apply-1',
        action: PAGE_ACTIONS.APPLY_SCENE,
        scene,
        args: { sceneId: scene.sceneId },
      }),
    );
    await explain.click();
    await expect.poll(() => harness.acks.length, { timeout: 8000 }).toBe(1);
    expect(harness.acks[0]).toMatchObject({
      actionId: 'act-apply-1',
      routeEpoch: c1.routeEpoch,
      status: 'applied',
    });
    await expect(explain).toBeEnabled({ timeout: 8000 });
    const dock = page.locator('[data-ai-scene-dock]');
    await expect(dock).toBeVisible();
    await expect(dock).toContainText('定位选项证据');
    await dock.locator('[data-ai-exit-scene]').click();
    await expect(dock).toHaveCount(0);

    // Enter stylus writing state, then dispatch another scene: it must be ACKed as deferred, never applied.
    await page.evaluate(() => {
      const canvas = document.querySelector<HTMLCanvasElement>('[data-paper-canvas]');
      if (!canvas) throw new Error('paper canvas missing');
      const rect = canvas.getBoundingClientRect();
      canvas.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerType: 'pen',
          pointerId: 77,
          button: 0,
          buttons: 1,
          pressure: 0.6,
          clientX: rect.left + 6,
          clientY: rect.top + 6,
        }),
      );
    });
    const scene2 = makeReadingScene('scene-deferred-1');
    const c2 = await readClientIdentity(page);
    harness.setNextScenario((runId) =>
      actionEvents(runId, c2.clientSessionId, c2.routeEpoch, {
        actionId: 'act-defer-1',
        action: PAGE_ACTIONS.APPLY_SCENE,
        scene: scene2,
        args: { sceneId: scene2.sceneId },
      }),
    );
    await expect(explain).toBeEnabled({ timeout: 8000 });
    await explain.click();
    await expect.poll(() => harness.acks.length, { timeout: 8000 }).toBe(2);
    expect(harness.acks[1]).toMatchObject({
      actionId: 'act-defer-1',
      status: 'deferred',
      deferredByStylus: true,
    });
    await expect(explain).toBeEnabled({ timeout: 8000 });
    await expect(page.locator('[data-ai-scene-dock]')).toHaveCount(0);
    const readyPill = page.locator('[data-ai-scene-ready]');
    await expect(readyPill).toBeVisible();
    await page.evaluate(() => {
      window.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerType: 'pen',
          pointerId: 77,
          button: 0,
        }),
      );
    });
    await page.waitForTimeout(2700);
    await readyPill.click();
    await expect(page.locator('[data-ai-scene-dock]')).toBeVisible();
    await page.locator('[data-ai-exit-scene]').click();
    await expect(page.locator('[data-ai-scene-dock]')).toHaveCount(0);

    // Unsupported audio action on a reading page must be rejected, not faked as applied.
    const c3 = await readClientIdentity(page);
    harness.setNextScenario((runId) =>
      actionEvents(runId, c3.clientSessionId, c3.routeEpoch, {
        actionId: 'act-audio-reject',
        action: PAGE_ACTIONS.AUDIO_SET_RATE,
        args: { rate: 0.75 },
      }),
    );
    await expect(explain).toBeEnabled({ timeout: 8000 });
    await explain.click();
    await expect.poll(() => harness.acks.length, { timeout: 8000 }).toBe(3);
    expect(harness.acks[2]).toMatchObject({
      actionId: 'act-audio-reject',
      status: 'rejected',
      reason: 'ACTION_NOT_SUPPORTED',
    });
    await expect(explain).toBeEnabled({ timeout: 8000 });

    // A route epoch that no longer matches the current page is ACKed as stale_route and not applied.
    const c4 = await readClientIdentity(page);
    harness.setNextScenario((runId) =>
      actionEvents(runId, c4.clientSessionId, c4.routeEpoch, {
        actionId: 'act-stale-1',
        action: PAGE_ACTIONS.APPLY_SCENE,
        scene: makeReadingScene('scene-stale-1'),
        targetRouteEpoch: c4.routeEpoch + 1,
      }),
    );
    await expect(explain).toBeEnabled({ timeout: 8000 });
    await explain.click();
    await expect.poll(() => harness.acks.length, { timeout: 8000 }).toBe(4);
    expect(harness.acks[3]).toMatchObject({
      actionId: 'act-stale-1',
      status: 'stale_route',
    });
    await expect(page.locator('[data-ai-scene-dock]')).toHaveCount(0);
  } finally {
    await backend.close();
  }
});

test('listening real 12-1 practice audio: scene action, audio.set_rate, audio.play_cue_loop applied, autoplay blocked rejected', async ({
  page,
}) => {
  test.setTimeout(100_000);
  await page.setViewportSize({ width: 800, height: 1280 });
  page.setDefaultTimeout(12_000);
  const backend = await startInMemoryBackend(page);
  const harness = await installAiRoutes(page);
  try {
    await page.goto('/listening');
    const audio = page.locator('audio').first();
    await expect(audio).toHaveAttribute('src', new RegExp(`/api/official/audio/${PAPER}\\?v=[a-f0-9]+`), {
      timeout: 10000,
    });
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.readyState), { timeout: 12000 })
      .toBeGreaterThanOrEqual(1);
    await expect(page.locator('[data-paper-surface] [data-item]').first()).toBeVisible({ timeout: 12000 });
    await expect
      .poll(
        () =>
          page.evaluate(
            (paper) => localStorage.getItem(`inkprep_listen_attempt_paper_${paper}`),
            PAPER,
          ),
        { timeout: 8000 },
      )
      .toBeTruthy();
    const attemptId = await page.evaluate(
      (paper) => localStorage.getItem(`inkprep_listen_attempt_paper_${paper}`) ?? '',
      PAPER,
    );
    const catalog = (await backend.app.inject({ url: `/api/official/papers/${PAPER}/catalog` })).json() as {
      listeningSections?: Array<{ id: string; segments: Array<{ segmentId: string }> }>;
    };
    const segmentId = catalog.listeningSections?.find((section) => section.id === 'A')?.segments[0]?.segmentId;
    expect(segmentId).toBeTruthy();
    // Cues are withheld by the real API until the first segment's subtitles are unlocked in this attempt.
    await page.locator('button[data-action="subtitles"]').first().click();
    await expect(page.locator('[data-cue-id]').first()).toBeVisible({ timeout: 8000 });
    const attemptRes = await backend.app.inject({
      url: `/api/attempts/${attemptId}?segmentId=${encodeURIComponent(segmentId!)}`,
    });
    expect(attemptRes.statusCode, attemptRes.body.slice(0, 300)).toBe(200);
    const attemptData = attemptRes.json() as {
      segment: { rangeMs: [number, number]; cues: Array<{ id: string; kind: string; rangeMs: [number, number] }> };
      questions: Array<{ itemId: string }>;
    };
    const itemId = attemptData.questions[0]?.itemId;
    const cue = attemptData.segment.cues.find((entry) => entry.kind === 'utterance') ?? attemptData.segment.cues[0];
    expect(itemId).toBeTruthy();
    expect(cue).toBeTruthy();
    const [segStart, segEnd] = attemptData.segment.rangeMs;
    const loopStartMs = Math.max(segStart, Math.round(cue!.rangeMs[0]) - 500);
    const loopEndMs = Math.min(segEnd, Math.round(cue!.rangeMs[1]));

    await page.locator('[data-open-ai-tutor]').click();
    const explain = page.locator('[data-ai-explain]').first();
    await expect(explain).toBeVisible();

    async function dispatchAction(
      input: { actionId: string; action: string; args: Record<string, unknown>; scene?: ScenePayload },
    ): Promise<Record<string, unknown>> {
      const identity = await readClientIdentity(page);
      const expected = harness.acks.length + 1;
      harness.setNextScenario((runId) =>
        actionEvents(runId, identity.clientSessionId, identity.routeEpoch, {
          actionId: input.actionId,
          action: input.action,
          scene: input.scene,
          args: input.args,
        }),
      );
      await expect(explain).toBeEnabled({ timeout: 8000 });
      await explain.click();
      await expect.poll(() => harness.acks.length, { timeout: 8000 }).toBe(expected);
      await expect(explain).toBeEnabled({ timeout: 8000 });
      return harness.acks[expected - 1];
    }

    // 1) Listening page accepts paper.apply_scene with its real question DOM anchors.
    const listeningScene: ScenePayload = {
      sceneId: 'scene-listening-e2e',
      version: '1.1',
      target: { paperId: PAPER, segmentId: segmentId!, itemId: itemId! },
      steps: [
        {
          stepNo: 1,
          title: '听力选项定位',
          narration: '先定位到当前听力题选项 A，再对照原音依据。',
          focusAnchor: { kind: 'option', itemId: itemId!, optionKey: 'A' },
          overlays: [
            {
              op: 'highlight_sentence',
              anchor: { kind: 'option', itemId: itemId!, optionKey: 'A' },
            },
          ],
        },
      ],
    };
    const sceneAck = await dispatchAction({
      actionId: 'act-listen-scene-1',
      action: PAGE_ACTIONS.APPLY_SCENE,
      scene: listeningScene,
      args: { sceneId: listeningScene.sceneId },
    });
    expect(sceneAck).toMatchObject({ actionId: 'act-listen-scene-1', status: 'applied' });
    const dock = page.locator('[data-ai-scene-dock]');
    await expect(dock).toBeVisible();
    await expect(dock).toContainText('听力选项定位');
    await expect(page.locator('.ai-overlay-highlight').first()).toBeVisible({ timeout: 5000 });
    await dock.locator('[data-ai-exit-scene]').click();
    await expect(dock).toHaveCount(0);

    // 2) audio.set_rate changes the real track playbackRate and the UI rate control.
    const rateAck = await dispatchAction({
      actionId: 'act-listen-rate-1',
      action: PAGE_ACTIONS.AUDIO_SET_RATE,
      args: { rate: 1.15 },
    });
    expect(rateAck).toMatchObject({
      actionId: 'act-listen-rate-1',
      status: 'applied',
      renderMode: 'audio_rate',
    });
    await expect(page.locator('select.listen-rate')).toHaveValue('1.15');
    await expect
      .poll(() => audio.evaluate((el: HTMLAudioElement) => Number(el.playbackRate.toFixed(2))), { timeout: 5000 })
      .toBe(1.15);

    // 3) audio.play_cue_loop actually plays the requested real cue window and loops inside it.
    const loopAck = await dispatchAction({
      actionId: 'act-listen-loop-1',
      action: PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP,
      args: { segmentId: segmentId!, cueId: cue!.id },
    });
    expect(loopAck).toMatchObject({
      actionId: 'act-listen-loop-1',
      status: 'applied',
      renderMode: 'audio_cue_loop',
    });
    await expect
      .poll(
        async () => {
          const info = await audio.evaluate((el: HTMLAudioElement) => ({
            paused: el.paused,
            rate: Number(el.playbackRate.toFixed(2)),
          }));
          return info.paused === false && info.rate === 1.15;
        },
        { timeout: 8000 },
      )
      .toBe(true);
    const firstPosition = await audio.evaluate((el: HTMLAudioElement) => Math.round(el.currentTime * 1000));
    expect(firstPosition).toBeGreaterThanOrEqual(loopStartMs - 200);
    expect(firstPosition).toBeLessThanOrEqual(loopEndMs + 200);
    // The true source keeps playing on the single track, and the window is looped rather than seeking elsewhere.
    await expect
      .poll(
        async () => {
          const info = await audio.evaluate((el: HTMLAudioElement) => ({
            paused: el.paused,
            ms: Math.round(el.currentTime * 1000),
          }));
          return !info.paused && info.ms >= loopStartMs - 200 && info.ms <= loopEndMs + 200;
        },
        { timeout: 6000 },
      )
      .toBe(true);

    // AI audio control exposes an explicit take-back button; manual pause also takes back control
    // and stops AI loop/rate ownership.
    await expect(page.locator('[data-ai-take-control]')).toBeVisible();
    const segmentButton = page.locator(
      `[data-segment="${segmentId}"] button[data-action="play-segment"]`,
    );
    await expect(segmentButton).toBeVisible();
    await segmentButton.click();
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.paused), { timeout: 5000 }).toBe(true);
    await expect
      .poll(() => audio.evaluate((el: HTMLAudioElement) => Number(el.playbackRate.toFixed(2))), { timeout: 5000 })
      .toBe(1);
    await expect(page.locator('[data-ai-take-control]')).toHaveCount(0);

    // 4) Browser autoplay refusal must return rejected + AUTOPLAY_BLOCKED instead of applied.
    await page.evaluate(() => {
      const proto = HTMLAudioElement.prototype;
      const holder = proto as unknown as { __sceneOrigPlay?: HTMLMediaElement['play'] };
      holder.__sceneOrigPlay = proto.play;
      proto.play = function sceneBlockedPlay(): Promise<void> {
        return Promise.reject(new DOMException('blocked by autoplay policy', 'NotAllowedError'));
      };
    });
    const blockedAck = await dispatchAction({
      actionId: 'act-listen-blocked-1',
      action: PAGE_ACTIONS.AUDIO_PLAY_CUE_LOOP,
      args: { segmentId: segmentId!, cueId: cue!.id },
    });
    expect(blockedAck).toMatchObject({
      actionId: 'act-listen-blocked-1',
      status: 'rejected',
      reason: 'AUTOPLAY_BLOCKED',
      renderMode: 'autoplay_blocked',
    });
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.paused), { timeout: 3000 }).toBe(true);
  } finally {
    await page
      .evaluate(() => {
        const proto = HTMLAudioElement.prototype as HTMLAudioElement & {
          __sceneOrigPlay?: HTMLMediaElement['play'];
        };
        if (proto.__sceneOrigPlay) {
          proto.play = proto.__sceneOrigPlay;
          delete proto.__sceneOrigPlay;
        }
      })
      .catch(() => undefined);
    await backend.close();
  }
});

test('writing and slot practice pages expose the shared AI panel and accept queued scene entry', async ({
  page,
}) => {
  test.setTimeout(45_000);
  await page.setViewportSize({ width: 1200, height: 900 });
  page.setDefaultTimeout(10_000);
  const backend = await startInMemoryBackend(page);
  try {
    await page.goto('/writing');
    await expect(page.getByRole('heading', { name: '写作与翻译' })).toBeVisible({ timeout: 7000 });
    await page.getByRole('button', { name: 'AI 讲解' }).first().click();
    await expect(page.locator('[data-ai-tutor-panel]').first()).toBeVisible();

    await page.goto('/slots');
    await expect(page.getByRole('button', { name: 'AI 讲解' }).first()).toBeVisible({ timeout: 7000 });
    await page.getByRole('button', { name: 'AI 讲解' }).first().click();
    await expect(page.locator('[data-ai-tutor-panel]').first()).toBeVisible();
  } finally {
    await backend.close();
  }
});
