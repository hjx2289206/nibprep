import { expect, test, type Page } from '@playwright/test';
import { startInMemoryBackend, type InMemoryBackend } from './helpers.js';

const OWNER_USER_ID = 'local-learner-1';

interface DocNode {
  id: string;
  component: string;
  props: Record<string, unknown>;
  events?: Record<string, unknown>;
  children?: DocNode[];
  visibleWhen?: Record<string, unknown>;
}

interface UiDocLike {
  schemaVersion: '1.0';
  docId: string;
  title: string;
  kind: 'workspace';
  permissionScope: { userId: string; referencedItemIds: string[]; requiresUnlockedAnswers: boolean };
  initialState: Record<string, unknown>;
  root: DocNode;
}

function makeDoc(title: string, children: DocNode[]): UiDocLike {
  return {
    schemaVersion: '1.0',
    docId: `doc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    title,
    kind: 'workspace',
    permissionScope: { userId: OWNER_USER_ID, referencedItemIds: [], requiresUnlockedAnswers: false },
    initialState: {},
    root: {
      id: 'root_stack',
      component: 'Stack',
      props: { gap: 'md', direction: 'column' },
      children,
    },
  };
}

async function createWorkspace(
  backend: InMemoryBackend,
  input: { title: string; kind: string; doc: UiDocLike; sourceSessionId?: string },
): Promise<{ workspaceId: string; workspace: Record<string, unknown> }> {
  const res = await backend.app.inject({
    method: 'POST',
    url: '/api/ai/workspaces',
    payload: input,
  });
  expect([200, 201], res.body.slice(0, 400)).toContain(res.statusCode);
  const body = res.json() as { workspace?: { workspaceId: string } };
  expect(body.workspace?.workspaceId, res.body.slice(0, 400)).toBeTruthy();
  return {
    workspaceId: body.workspace!.workspaceId,
    workspace: body.workspace as unknown as Record<string, unknown>,
  };
}

async function getWorkspace(backend: InMemoryBackend, workspaceId: string): Promise<Record<string, unknown>> {
  const res = await backend.app.inject({ method: 'GET', url: `/api/ai/workspaces/${workspaceId}` });
  expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
  return (res.json() as { workspace: Record<string, unknown> }).workspace;
}

async function waitForWorkspaceCache(page: Page): Promise<void> {
  // Wait until the app has created its own Dexie DB; never create/open it prematurely
  // (an early raw IDB open would block Dexie's version upgrade).
  await page.waitForFunction(
    () => indexedDB.databases().then((dbs) => dbs.some((db) => db.name === 'inkprep_workspace_v1')),
    undefined,
    { timeout: 5000 },
  );
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            new Promise<number>((resolve) => {
              const req = indexedDB.open('inkprep_workspace_v1');
              req.onerror = () => resolve(0);
              req.onsuccess = () => {
                const db = req.result;
                try {
                  const tx = db.transaction('cachedWorkspaces', 'readonly');
                  const count = tx.objectStore('cachedWorkspaces').count();
                  count.onsuccess = () => {
                    const value = count.result ?? 0;
                    db.close();
                    resolve(value);
                  };
                  count.onerror = () => {
                    db.close();
                    resolve(0);
                  };
                } catch {
                  db.close();
                  resolve(0);
                }
              };
            }),
        ),
      { timeout: 5000 },
    )
    .toBeGreaterThan(0);
}

const drillBlock = (
  id: string,
  answerKey: string,
  withAction: boolean,
  prompt = `题目 ${id}`,
): DocNode => ({
  id,
  component: 'ChoiceDrillBlock',
  props: {
    prompt,
    options: [
      { key: 'A', text: '第一个选项' },
      { key: 'B', text: '第二个选项' },
      { key: 'C', text: '第三个选项' },
    ],
    answerKey,
    explanationZh: `${answerKey} 项与原文一致。`,
  },
  ...(withAction
    ? {
        events: {
          onSubmit: {
            kind: 'server_deterministic',
            endpoint: 'grade_drill',
            payload: { itemId: id, statePath: `/state/${id}` },
          },
        },
      }
    : {}),
});

test('workspace dynamic UI interactions, revision restore keeps progress, and chat feedback/link', async ({
  page,
}) => {
  const backend = await startInMemoryBackend(page);
  const requestedUrls: string[] = [];
  page.on('request', (request) => requestedUrls.push(request.url()));

  try {
    const originalDoc = makeDoc('R11 交互工作区', [
      drillBlock('q1', 'B', true, '第一题：选择同义替换'),
      {
        id: 'q2',
        component: 'DragReorderBlock',
        props: {
          prompt: '把词组排成正确句子',
          tokens: [
            { id: 't0', text: 'The policy' },
            { id: 't1', text: 'fell short' },
            { id: 't2', text: 'of expectations' },
          ],
          correctOrder: ['t0', 't1', 't2'],
        },
        events: {
          onSubmit: {
            kind: 'server_deterministic',
            endpoint: 'check_reorder',
            payload: {},
          },
        },
      },
      {
        id: 'q3',
        component: 'ClozeInputBlock',
        props: {
          prompt: '听写并补全单词',
          mode: 'dictation',
          blanks: [
            { id: 'b1', hint: '建议', answer: 'suggest' },
            { id: 'b2', hint: '结果', answer: 'result' },
          ],
          wordBank: ['suggest', 'result'],
        },
        events: {
          onCheck: {
            kind: 'server_deterministic',
            endpoint: 'check_dictation',
            payload: {},
          },
        },
      },
      drillBlock('q5', 'B', true, '第四题：再练同义替换'),
      drillBlock('q6', 'A', true, '第五题：巩固干扰项排除'),
      {
        id: 'q4',
        component: 'VocabStudioBlock',
        props: {
          title: '易混词辨析',
          note: '点击卡片翻面查看释义',
          entries: [
            { term: 'comply', phonetic: '/kəmˈplaɪ/', pos: 'v.', meaningZh: '遵守；服从', contrastZh: '常与 with 搭配', example: 'We must comply with the rules.' },
          ],
        },
      },
      {
        id: 'unknown_1',
        component: 'SomeFutureComponent',
        props: { markdown: '未知组件降级摘要' },
      },
    ]);

    const created = await createWorkspace(backend, {
      title: 'R11 交互工作区',
      kind: 'drill_session',
      doc: originalDoc,
    });
    const workspaceId = created.workspaceId;

    // Simulate an AI layout update (doc v2) with a stored snapshot of v1 for restore.
    const updatedDoc: UiDocLike = {
      ...originalDoc,
      root: {
        ...originalDoc.root,
        children: [
          ...(originalDoc.root.children ?? []),
          { id: 'v2_note', component: 'MarkdownBlock', props: { markdown: 'v2 布局专属内容' } },
        ],
      },
    };
    // The initial create already stored revision v1 (the original layout); simulate AI updating doc to v2.
    await backend.db.execute(
      `UPDATE learning_workspaces SET doc_jsonb = $2::jsonb, doc_version = 2, updated_at = NOW()
       WHERE workspace_id = $1`,
      [workspaceId, JSON.stringify(updatedDoc)],
    );

    await page.goto(`/ai/workspaces/${workspaceId}`);
    await expect(page.locator('[data-ai-workspace-page]')).toBeVisible();
    await expect(page.locator('[data-workspace-title]')).toContainText('R11 交互工作区');
    await expect(page.locator('[data-ui-component="ChoiceDrillBlock"]').first()).toBeVisible();
    await expect(page.locator('[data-workspace-main]')).toContainText('v2 布局专属内容');
    // Unknown/non-whitelisted component degrades safely to readable Markdown without blanking the page.
    await expect(page.locator('[data-workspace-main]')).toContainText('未知组件降级摘要');
    await expect(page.locator('[data-workspace-main]')).toContainText('暂不支持');

    // 1) Choice drill: select, submit, deterministic grade (measure local select reaction, log only).
    const q1 = page.locator('[data-ui-node-id="q1"]');
    const selectStartedAt = Date.now();
    await q1.locator('[data-choice-key="B"]').click();
    await expect(q1.locator('[data-choice-key="B"]')).toHaveClass(/is-selected/);
    const selectReactionMs = Date.now() - selectStartedAt;
    await q1.locator('[data-drill-submit]').click();
    await expect(q1.locator('[data-drill-feedback]')).toContainText('回答正确');

    // 2) Drag reorder: click-to-order works on narrow/click mode, then check.
    const q2 = page.locator('[data-ui-node-id="q2"]');
    await q2.locator('[data-reorder-token][data-token-id="t0"]').click();
    await q2.locator('[data-reorder-token][data-token-id="t1"]').click();
    await q2.locator('[data-reorder-token][data-token-id="t2"]').click();
    await q2.locator('[data-reorder-submit]').click();
    await expect(q2.locator('[data-reorder-feedback]')).toContainText('语序正确');

    // 3) Cloze/dictation: fill blanks and check deterministically.
    const q3 = page.locator('[data-ui-node-id="q3"]');
    await q3.locator('[data-cloze-input][data-blank-index="0"]').fill('suggest');
    await q3.locator('[data-cloze-input][data-blank-index="1"]').fill('result');
    await q3.locator('[data-cloze-submit]').click();
    await expect(q3.locator('[data-cloze-feedback]')).toContainText('正确');

    // 4) Vocab flashcard flip is local (0 model calls; measure reaction, log only).
    const q4 = page.locator('[data-ui-node-id="q4"]');
    await expect(q4.locator('[data-vocab-meaning]')).toHaveCount(0);
    const flipStartedAt = Date.now();
    await q4.locator('[data-vocab-flip]').first().click();
    await expect(q4.locator('[data-vocab-meaning]')).toContainText('遵守');
    const flipReactionMs = Date.now() - flipStartedAt;
    await expect(q4.locator('[data-vocab-term]')).toContainText('comply');
    console.log(
      `[canvas-r11] local interaction latency: choice-select=${selectReactionMs}ms vocab-flip=${flipReactionMs}ms`,
    );

    // 5) Two more choice drills so five questions are completed before layout restore.
    const q5 = page.locator('[data-ui-node-id="q5"]');
    await q5.locator('[data-choice-key="B"]').click();
    await q5.locator('[data-drill-submit]').click();
    await expect(q5.locator('[data-drill-feedback]')).toContainText('回答正确');
    const q6 = page.locator('[data-ui-node-id="q6"]');
    await q6.locator('[data-choice-key="A"]').click();
    await q6.locator('[data-drill-submit]').click();
    await expect(q6.locator('[data-drill-feedback]')).toContainText('回答正确');

    // Zero model calls during all interactions.
    expect(requestedUrls.some((url) => url.includes('/api/ai/runs'))).toBe(false);

    // 5) Restore revision v1: doc returns to original layout while progress stays intact.
    await expect(page.locator('[data-workspace-revision]')).toHaveCount(1, { timeout: 5000 });
    await page.locator('[data-workspace-restore]').first().click();
    await expect(page.locator('[data-workspace-notice]')).toContainText('学习进度保持不变', { timeout: 5000 });
    await expect(page.locator('[data-workspace-main]')).not.toContainText('v2 布局专属内容');
    await expect(page.locator('[data-ui-node-id="q1"]')).toContainText('第一题：选择同义替换');

    const restored = await getWorkspace(backend, workspaceId);
    expect(Number(restored.docVersion)).toBeGreaterThanOrEqual(3);
    const progressAfterRestore = restored.progress as Record<string, { value?: Record<string, unknown> }>;
    expect(Object.keys(progressAfterRestore).length).toBeGreaterThanOrEqual(5);
    for (const nodeId of ['q1', 'q5', 'q6']) {
      expect(progressAfterRestore[nodeId]?.value?.submitted, `progress ${nodeId} kept after restore`).toBe(true);
    }
    expect(progressAfterRestore.q2?.value?.submitted, 'progress q2 kept after restore').toBe(true);
    expect(progressAfterRestore.q3?.value?.submitted, 'progress q3 kept after restore').toBe(true);
    await expect(page.locator('[data-workspace-progress]')).toContainText(/已作答\s*5\s*\/\s*6/);

    // 6) Workspace list: search/filter and open.
    await page.goto('/ai/workspaces');
    await expect(page.locator('[data-workspace-list-item]')).toHaveCount(1);
    await page.locator('[data-workspace-search]').fill('不存在的工作区关键字');
    await expect(page.locator('[data-workspace-list-item]')).toHaveCount(0);
    await page.locator('[data-workspace-search]').fill('R11 交互');
    await expect(page.locator('[data-workspace-list-item]')).toHaveCount(1);
    await page.locator('[data-workspace-list-item] [data-workspace-open]').click();
    await expect(page).toHaveURL(new RegExp(`/ai/workspaces/${workspaceId}$`));
    await expect(page.locator('[data-workspace-main]')).toBeVisible();

    // 7) Chat top link, safe UI and explanation feedback button.
    await page.goto('/ai');
    await expect(page.locator('[data-ai-workspace-link]')).toBeVisible();
    await expect(page.locator('[data-ai-workspace-link]')).toHaveAttribute('href', '/ai?view=workspace');
    await page.locator('[data-ai-input]').fill('请用一句话说说学习计划怎么安排。');
    await page.locator('[data-ai-send]').click();
    const assistant = page.locator('[data-ai-message="assistant"]').last();
    await expect(assistant).toBeVisible({ timeout: 7000 });
    await expect(assistant).toHaveAttribute('data-ai-status', 'fallback_unverified', {
      timeout: 12000,
    });
    await expect(assistant.locator('[data-ai-feedback]')).toBeVisible({ timeout: 5000 });
    await assistant.locator('[data-ai-feedback-value="understood"]').click();
    await expect(assistant.locator('[data-ai-feedback-done]')).toBeVisible({ timeout: 5000 });
  } finally {
    await backend.close();
  }
});

test('workspace offline mirror loads cached content and syncs per-node progress after reconnect', async ({ page }) => {
  const backend = await startInMemoryBackend(page);
  try {
    const doc = makeDoc('离线工作区', [
      drillBlock('q_off1', 'B', false, '离线题一'),
      drillBlock('q_off2', 'A', false, '离线题二'),
    ]);
    const created = await createWorkspace(backend, {
      title: '离线工作区',
      kind: 'interactive_tool',
      doc,
    });
    const workspaceId = created.workspaceId;
    await page.goto(`/ai/workspaces/${workspaceId}`);
    await expect(page.locator('[data-workspace-title]')).toContainText('离线工作区');
    await expect(page.locator('[data-ui-node-id="q_off1"]')).toBeVisible();
    await waitForWorkspaceCache(page);

    // Mirrored cache serves the workspace when the network request fails.
    await page.route('**/api/ai/workspaces/**', (route) => route.abort());
    await page.reload();
    await expect(page.locator('[data-workspace-title]')).toContainText('离线工作区');
    await expect(page.locator('[data-offline], [data-workspace-offline]').first()).toBeVisible();
    await expect(page.locator('[data-ui-node-id="q_off1"]')).toBeVisible();
    await page.unroute('**/api/ai/workspaces/**');

    // Back online: refresh reloads from server.
    await page.locator('[data-workspace-refresh]').click();
    await expect(page.locator('[data-workspace-offline]')).toHaveCount(0);

    // Go fully offline and answer two different nodes locally.
    await page.context().setOffline(true);
    const q1 = page.locator('[data-ui-node-id="q_off1"]');
    await q1.locator('[data-choice-key="B"]').click();
    await q1.locator('[data-drill-submit]').click();
    await expect(q1.locator('[data-drill-feedback]')).toContainText('回答正确');

    const q2 = page.locator('[data-ui-node-id="q_off2"]');
    await q2.locator('[data-choice-key="A"]').click();
    await q2.locator('[data-drill-submit]').click();
    await expect(q2.locator('[data-drill-feedback]')).toContainText('回答正确');

    await expect(page.locator('[data-workspace-pending]')).toContainText('待同步');
    const offlineServer = (await getWorkspace(backend, workspaceId)).progress as Record<string, unknown>;
    expect(Object.keys(offlineServer)).toHaveLength(0);

    // Reconnect flushes queued node patches; server keeps both nodes.
    await page.context().setOffline(false);
    await expect
      .poll(async () => {
        const progress = (await getWorkspace(backend, workspaceId)).progress as Record<string, unknown>;
        return Object.keys(progress).sort().join(',');
      }, { timeout: 8000 })
      .toBe('q_off1,q_off2');
    await expect(page.locator('[data-workspace-pending]')).toHaveCount(0, { timeout: 5000 });
    await expect(q1.locator('[data-drill-feedback]')).toContainText('回答正确');
    await expect(q2.locator('[data-drill-feedback]')).toContainText('回答正确');
  } finally {
    await page.context().setOffline(false);
    await backend.close();
  }
});

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth, `scrollWidth ${overflow.scrollWidth} > innerWidth ${overflow.innerWidth}`).toBeLessThanOrEqual(
    overflow.innerWidth + 1,
  );
}

test('390px phone workspace uses click reorder and stays free of horizontal overflow', async ({ page }) => {
  const backend = await startInMemoryBackend(page);
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    const doc = makeDoc('手机端工作区', [
      {
        id: 'q_mobile_reorder',
        component: 'DragReorderBlock',
        props: {
          prompt: '把词组按正确语序排列',
          tokens: [
            { id: 't0', text: 'Reading every day' },
            { id: 't1', text: 'helps improve' },
            { id: 't2', text: 'English skills' },
          ],
          correctOrder: ['t0', 't1', 't2'],
        },
      },
      {
        id: 'q_mobile_quote',
        component: 'PassageQuoteBlock',
        props: {
          title: '原文引用',
          quote: 'A very long original sentence that should wrap cleanly on a narrow phone viewport without causing horizontal scrolling.',
          sourceNote: 'CET4-2025-12-1',
        },
      },
    ]);
    const created = await createWorkspace(backend, {
      title: '手机端工作区',
      kind: 'drill_session',
      doc,
    });
    await page.goto(`/ai/workspaces/${created.workspaceId}`);
    const reorder = page.locator('[data-ui-node-id="q_mobile_reorder"]');
    await expect(reorder).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await reorder.locator('[data-reorder-token][data-token-id="t0"]').click();
    await reorder.locator('[data-reorder-token][data-token-id="t1"]').click();
    await reorder.locator('[data-reorder-token][data-token-id="t2"]').click();
    await reorder.locator('[data-reorder-submit]').click();
    await expect(reorder.locator('[data-reorder-feedback]')).toContainText('语序正确');
    await expectNoHorizontalOverflow(page);

    await page.goto('/ai/workspaces');
    await expect(page.locator('[data-workspace-list-item]')).toHaveCount(1);
    await expectNoHorizontalOverflow(page);

    await page.goto('/ai');
    await expect(page.locator('[data-ai-workspace-link]')).toBeVisible();
    await expectNoHorizontalOverflow(page);
  } finally {
    await backend.close();
  }
});

test('deleting a chat session keeps its saved workspace intact', async ({ page }) => {
  const backend = await startInMemoryBackend(page);
  try {
    const sessionRes = await backend.app.inject({
      method: 'POST',
      url: '/api/ai/sessions',
      payload: { title: '工作区来源会话' },
    });
    expect(sessionRes.statusCode).toBe(201);
    const sessionId = (sessionRes.json() as { session: { sessionId: string } }).session.sessionId;

    const created = await createWorkspace(backend, {
      title: '保留的工作区',
      kind: 'drill_session',
      doc: makeDoc('保留的工作区', [drillBlock('q_keep', 'B', false, '保留题')]),
      sourceSessionId: sessionId,
    });
    const workspaceId = created.workspaceId;

    await page.goto(`/ai/workspaces/${workspaceId}`);
    await expect(page.locator('[data-workspace-title]')).toContainText('保留的工作区');

    const deleteRes = await backend.app.inject({
      method: 'DELETE',
      url: `/api/ai/sessions/${sessionId}`,
    });
    expect(deleteRes.statusCode).toBe(200);

    const stillThere = await getWorkspace(backend, workspaceId);
    expect(stillThere.workspaceId).toBe(workspaceId);
    expect(stillThere.status).not.toBe('deleted');

    await page.reload();
    await expect(page.locator('[data-workspace-title]')).toContainText('保留的工作区');
    await expect(page.locator('[data-ui-node-id="q_keep"]')).toBeVisible();
  } finally {
    await backend.close();
  }
});
