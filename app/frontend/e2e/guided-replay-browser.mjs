// Run with Vite at http://127.0.0.1:4173 and Chrome installed.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { chromium, expect } from '@playwright/test';

const browser = await chromium.launch({ channel: process.env.E2E_CHROME_CHANNEL || 'chrome' });
const origin = new URL(process.env.E2E_ORIGIN || 'http://127.0.0.1:4173');
const wait = { timeout: 120_000 };
const seconds = (started) => Number(((performance.now() - started) / 1000).toFixed(1));

const snapshot = (page) => page.evaluate(async () => {
  const { db } = await import('/src/lib/db.ts');
  const { GitWorkspace } = await import('/src/lib/gitws.ts');
  const projectId = localStorage.getItem('atoms-demo-last-project');
  const ws = new GitWorkspace(projectId);
  const runs = await db.runs.where('projectId').equals(projectId).sortBy('startedAt');
  return {
    main: await ws.resolve('main'), tags: (await ws.listTags()).sort(),
    run: runs.at(-1), runCount: runs.length,
    calls: await db.calls.where('projectId').equals(projectId).count(),
    modelConfigured: !!(await db.settings.get('llm')),
  };
});

async function visitGuide(action) {
  const started = performance.now();
  const context = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  let networkModelRequests = 0;
  let networkAuthRequests = 0;
  context.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin === origin.origin && url.pathname.startsWith('/api/v1/auth/')) networkAuthRequests++;
  });
  await context.route(/\/api\/v1\/llm\/(?:chat|app-chat)/, (route) => {
    networkModelRequests++;
    return route.abort();
  });
  try {
    const page = await context.newPage();
    const input = page.getByTestId('chat-input');
    const preview = page.frameLocator('iframe[title="Sandpack Preview"]');
    const controls = page.getByTestId('guided-replay-controls');
    const status = (text) => page.getByTestId('supplement-status').filter({ hasText: text });
    await page.goto(origin.href);
    await page.getByTestId('open-guided-replay').click();
    await page.getByTestId('confirm-plan').click();
    await expect(page.getByText('当前 v1', { exact: true })).toBeVisible(wait);
    await expect(preview.getByTestId('todo-input')).toBeVisible(wait);
    const initial = await snapshot(page);
    assert.equal(initial.modelConfigured, false);
    assert.deepEqual(initial.tags, ['v1']);
    for (const text of ['已完成的待办', '尚未完成的待办']) {
      await preview.getByTestId('todo-input').fill(text);
      await preview.getByTestId('add-btn').click();
    }
    await preview.getByTestId('todo-item').filter({ hasText: '已完成的待办' }).getByTestId('todo-toggle').check();
    const initialSeconds = seconds(started);

    await page.getByRole('button', { name: /继续演示/ }).click();
    await page.getByTestId('confirm-plan').click();
    await expect(controls).toBeVisible(wait);
    await input.fill('保留草稿原文');
    await expect(controls.getByRole('button', { name: /填入/ })).toHaveCount(0);
    await input.clear();
    await controls.getByRole('button', { name: '填入「默认显示未完成」' }).click();
    await expect(input).toHaveValue('默认显示未完成');
    await expect(status('已收到')).toHaveCount(0);
    await page.getByRole('button', { name: '补充到本次', exact: true }).click();
    await expect(status('已收到')).toBeVisible(wait);
    await expect.poll(() => page.evaluate(async () => {
      const { db } = await import('/src/lib/db.ts');
      const projectId = localStorage.getItem('atoms-demo-last-project');
      const run = (await db.runs.where('projectId').equals(projectId).sortBy('startedAt')).at(-1);
      return db.calls.where('runId').equals(run.id).filter((call) => call.stage === 'engineer').count();
    }), wait).toBe(1);
    const queued = await snapshot(page);
    assert.equal(queued.main, initial.main);
    assert.equal(queued.run.replayPaused, true);

    if (action === 'deliver') {
      await controls.getByRole('button', { name: '继续回放', exact: true }).click();
      await expect(status('已交付 v2')).toBeVisible(wait);
      await page.getByText('查看对应验收', { exact: true }).click();
      await expect(page.getByTestId('supplement-criterion')).toContainText('默认显示未完成 · 通过');
      await page.getByRole('button', { name: '打开 v2', exact: true }).click();
      await expect(preview.getByTestId('filter-active')).toHaveAttribute('aria-pressed', 'true', wait);
      await expect(preview.getByText('尚未完成的待办', { exact: true })).toBeVisible(wait);
      await expect(preview.getByText('已完成的待办', { exact: true })).toHaveCount(0);
      await preview.getByTestId('filter-all').click();
      await expect(preview.getByTestId('todo-item').filter({ hasText: '已完成的待办' }).getByTestId('todo-toggle')).toBeChecked();
      const delivered = await snapshot(page);
      assert.deepEqual(delivered.tags, ['v1', 'v2']);
      assert.equal(delivered.main, delivered.run.deliveredSha);
      assert.equal(delivered.run.id, queued.run.id);
    } else {
      await input.fill('取消后也保留这句');
      await expect.poll(() => page.evaluate(async () => {
        const { db } = await import('/src/lib/db.ts');
        const projectId = localStorage.getItem('atoms-demo-last-project');
        return (await db.chatDrafts.get(projectId))?.text;
      })).toBe('取消后也保留这句');
      await page.reload();
      await expect(page.getByTestId('run-card')).toContainText('已中断', wait);
      await expect(status('已收到')).toBeVisible();
      const interrupted = await snapshot(page);
      assert.equal(interrupted.calls, queued.calls);
      assert.equal(interrupted.runCount, queued.runCount);
      await page.getByRole('button', { name: '从检查点继续', exact: true }).click();
      await expect(controls).toBeVisible(wait);
      await expect(status('已收到')).toBeVisible();
      await controls.getByRole('button', { name: '取消本次回放', exact: true }).click();
      await expect(page.getByTestId('run-card')).toContainText('已取消', wait);
      const cancelled = await snapshot(page);
      await page.reload();
      await expect(status('已退回草稿 · 当前可用 v1')).toBeVisible(wait);
      await expect(input).toHaveValue('默认显示未完成\n\n取消后也保留这句');
      await expect(preview.getByText('尚未完成的待办', { exact: true })).toBeVisible(wait);
      await expect(preview.getByTestId('todo-item').filter({ hasText: '已完成的待办' }).getByTestId('todo-toggle')).toBeChecked();
      const refreshed = await snapshot(page);
      assert.equal(refreshed.main, initial.main);
      assert.deepEqual(refreshed.tags, ['v1']);
      assert.equal(refreshed.calls, cancelled.calls);
      assert.equal(refreshed.runCount, cancelled.runCount);
      assert.equal(refreshed.run.id, queued.run.id);
    }
    assert.equal(networkModelRequests, 0);
    assert.equal(networkAuthRequests, 0);
    return { action, initialSeconds, totalSeconds: seconds(started), networkModelRequests, networkAuthRequests };
  } finally {
    await context.close();
  }
}

try {
  console.log('PASS Chrome guided delivery:', JSON.stringify(await visitGuide('deliver')));
  console.log('PASS Chrome guided reload, resume and cancel:', JSON.stringify(await visitGuide('cancel')));
  console.log('Chrome version:', browser.version());
} finally {
  await browser.close();
}
