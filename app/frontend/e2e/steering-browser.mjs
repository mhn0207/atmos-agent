// Run with Vite at http://127.0.0.1:4173 and Chrome installed.
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';

const browser = await chromium.launch({ channel: process.env.E2E_CHROME_CHANNEL || 'chrome' });
const context = await browser.newContext({ viewport: { width: 1500, height: 900 } });
let networkModelRequests = 0;
await context.route(/\/api\/v1\/llm\/(?:chat|app-chat)|model\.invalid/, (route) => {
  networkModelRequests++;
  return route.abort();
});
const page = await context.newPage();
page.on('pageerror', (error) => console.error('Page error:', error.message));
const wait = { timeout: 120_000 };
const input = page.getByTestId('chat-input');
const send = page.getByTestId('chat-send');
const status = (text) => page.getByTestId('supplement-status').filter({ hasText: text });
const outcome = (text) => page.getByTestId('supplement-outcome').filter({ has: status(text) });
const iframe = page.frameLocator('iframe[title="Sandpack Preview"]');
const snapshot = () => page.evaluate(async () => {
  const { db } = await import('/src/lib/db.ts');
  const { GitWorkspace } = await import('/src/lib/gitws.ts');
  const projectId = localStorage.getItem('atoms-demo-last-project');
  const ws = new GitWorkspace(projectId);
  const runs = await db.runs.where('projectId').equals(projectId).sortBy('startedAt');
  return {
    runs, calls: await db.calls.where('projectId').equals(projectId).count(),
    main: await ws.resolve('main'), tags: await ws.listTags(),
    records: await db.records.where('runId').equals(runs.at(-1).id).toArray(),
  };
});

async function chooseFollowUp() {
  await page.getByRole('button', { name: /继续演示/ }).click();
  await expect(page.getByTestId('confirm-plan')).toBeEnabled(wait);
}

async function holdModelEngineer(resume = false) {
  await page.evaluate(async (resume) => {
    const { db, DEFAULT_SETTINGS, saveLlmSettings } = await import('/src/lib/db.ts');
    const { REPLAYS, TODO_CRITERIA_V2 } = await import('/src/lib/examples.ts');
    const projectId = localStorage.getItem('atoms-demo-last-project');
    if (!resume) await db.drafts.update(projectId, { replay: undefined });
    const replay = REPLAYS['todo-v2'];
    const original = window.fetch.bind(window);
    const replies = resume ? [replay.engineer]
      : [JSON.stringify({ criteria: TODO_CRITERIA_V2.slice(-1) }), replay.architect, replay.engineer];
    await saveLlmSettings({ ...DEFAULT_SETTINGS, provider: 'custom', custom: { baseUrl: 'https://model.invalid/v1', model: 'fixture', apiKey: 'fixture' } });
    window.fixtureRequests = 0;
    window.fetch = async (url, options) => {
      if (url !== 'https://model.invalid/v1/chat/completions') return original(url, options);
      const index = window.fixtureRequests++;
      if (index >= replies.length) throw new Error('Unexpected follow-up model request');
      if (index === replies.length - 1) {
        await new Promise((resolve) => { window.releaseEngineer = resolve; });
        window.lateEngineerReturned = true;
        window.engineerSignalAborted = options.signal.aborted;
      }
      const body = JSON.stringify({ choices: [{ delta: { content: replies[index] } }] });
      return new Response('data: ' + body + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    };
  }, resume);
  if (resume) await page.getByRole('button', { name: '从检查点继续', exact: true }).click();
  else await page.getByTestId('confirm-plan').click();
  await page.waitForFunction(() => typeof window.releaseEngineer === 'function', null, wait);
}

try {
  await page.goto(process.env.E2E_ORIGIN || 'http://127.0.0.1:4173');
  await page.getByTestId('open-example').first().click();
  await page.getByTestId('confirm-plan').click();
  await expect(page.getByText('当前 v1', { exact: true })).toBeVisible(wait);
  await expect(iframe.getByTestId('todo-input')).toBeVisible(wait);
  const v1 = await snapshot();
  await iframe.getByTestId('todo-input').fill('用户原有待办');
  await iframe.getByTestId('add-btn').click();
  await expect(iframe.getByText('用户原有待办', { exact: true })).toBeVisible();

  await chooseFollowUp();
  await holdModelEngineer();
  await expect(input).toBeEditable();
  await input.fill('默认显示未完成');
  await input.dispatchEvent('compositionstart');
  await input.press('Enter');
  await expect(status('已收到')).toHaveCount(0);
  await input.dispatchEvent('compositionend');
  await send.dblclick();
  await expect(status('已收到')).toHaveCount(1);
  await input.fill('后来输入的文字');
  const beforeCancel = await snapshot();
  await page.evaluate(async () => {
    const { GitWorkspace } = await import('/src/lib/gitws.ts');
    const original = GitWorkspace.prototype.flush;
    GitWorkspace.prototype.flush = async function () {
      GitWorkspace.prototype.flush = original;
      await new Promise((resolve) => { window.releaseStop = resolve; });
      return original.call(this);
    };
  });
  await page.getByTestId('cancel-run').click();
  await expect(page.getByTestId('run-card')).toContainText('正在停止', wait);
  await page.waitForFunction(() => typeof window.releaseStop === 'function');
  await page.evaluate(() => window.releaseStop());
  await expect(page.getByTestId('run-card')).toContainText('已取消', wait);
  await expect(input).toHaveValue('默认显示未完成\n\n后来输入的文字');
  await expect(status('已退回草稿 · 当前可用 v1')).toBeVisible();
  await expect(outcome('已退回草稿').getByTestId('supplement-evidence')).toHaveCount(0);
  await page.evaluate(() => window.releaseEngineer());
  await page.waitForFunction(() => window.lateEngineerReturned && window.engineerSignalAborted);
  assert.equal(await page.evaluate(() => window.fixtureRequests), 3);
  await page.reload();
  await expect(input).toBeEditable(wait);
  await expect(input).toHaveValue('默认显示未完成\n\n后来输入的文字');
  await expect(page.getByTestId('run-card')).toContainText('已取消');
  await expect(iframe.getByText('用户原有待办', { exact: true })).toBeVisible(wait);
  const cancelled = await snapshot();
  assert.equal(cancelled.main, v1.main);
  assert.deepEqual(cancelled.tags, ['v1']);
  assert.equal(cancelled.calls, beforeCancel.calls);
  assert.equal(cancelled.runs.length, beforeCancel.runs.length);
  assert.equal(cancelled.runs.at(-1).headSha, undefined);
  console.log('PASS Chrome: IME、双击、取消、迟到流、刷新、v1 与待办数据');

  await chooseFollowUp();
  await holdModelEngineer();
  await input.fill('等待恢复的补充');
  await send.click();
  await expect(status('已收到')).toHaveCount(1);
  await input.fill('等待回到项目的草稿');
  const beforeReload = await snapshot();
  await page.reload();
  await expect(page.getByTestId('run-card')).toContainText('已中断', wait);
  await expect(input).toBeEditable(wait);
  await expect(input).toHaveValue('等待回到项目的草稿');
  await expect(status('已收到')).toBeVisible();
  const afterReload = await snapshot();
  assert.equal(afterReload.calls, beforeReload.calls);
  assert.equal(afterReload.runs.length, beforeReload.runs.length);
  const project = await page.getByLabel('切换项目').inputValue();
  await page.getByRole('button', { name: '返回首页' }).click();
  await page.getByLabel('切换项目').selectOption(project);
  await expect(input).toHaveValue('等待回到项目的草稿', wait);
  await page.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(status('已撤回')).toBeVisible();
  await holdModelEngineer(true);
  assert.equal(await page.evaluate(() => window.fixtureRequests), 1);
  assert.equal((await snapshot()).runs.length, beforeReload.runs.length);
  await page.getByTestId('cancel-run').click();
  await expect(page.getByTestId('run-card')).toContainText('已取消', wait);
  await expect(input).toHaveValue('等待回到项目的草稿');
  console.log('PASS Chrome: 刷新与切回恢复草稿、待处理状态，只有显式继续才恢复原任务');

  await page.getByRole('button', { name: /故障复现/ }).click();
  await expect(page.getByTestId('confirm-plan')).toBeEnabled(wait);
  await page.evaluate(async () => {
    const { GitWorkspace } = await import('/src/lib/gitws.ts');
    const original = GitWorkspace.prototype.commitSnapshot;
    GitWorkspace.prototype.commitSnapshot = async function (...args) {
      if (args[3].includes('新增筛选栏与筛选逻辑')) {
        GitWorkspace.prototype.commitSnapshot = original;
        await new Promise((resolve) => { window.releaseFaultCandidate = resolve; });
      }
      return original.apply(this, args);
    };
  });
  await page.getByTestId('confirm-plan').click();
  await page.waitForFunction(() => typeof window.releaseFaultCandidate === 'function', null, wait);
  await input.fill('默认显示未完成');
  await send.click();
  await expect(status('已收到')).toHaveCount(1);
  await page.evaluate(() => window.releaseFaultCandidate());
  const failure = outcome('验收未通过 · 当前可用 v1');
  await expect(failure).toBeVisible(wait);
  await failure.getByText('查看失败原因', { exact: true }).click();
  await expect(failure.getByTestId('supplement-criterion')).toContainText('打开待办清单时默认显示未完成');
  await expect(failure.getByTestId('supplement-evidence')).toContainText('验收仍未通过');
  await expect(failure.getByRole('button', { name: '打开 v2' })).toHaveCount(0);
  assert.equal((await snapshot()).main, v1.main);
  console.log('PASS Chrome: 补充关联对应验收，修复失败后从原消息查看原因，v1 仍可用');

  await chooseFollowUp();
  await page.evaluate(async () => {
    const { GitWorkspace } = await import('/src/lib/gitws.ts');
    const original = GitWorkspace.prototype.commitSnapshot;
    const tag = GitWorkspace.prototype.tag;
    GitWorkspace.prototype.commitSnapshot = async function (...args) {
      if (args[3].includes('新增筛选栏与筛选逻辑')) {
        await new Promise((resolve) => { window.releaseCandidate = resolve; });
      }
      return original.apply(this, args);
    };
    GitWorkspace.prototype.tag = async function (name, sha) {
      if (name === 'v2') {
        window.pausedBeforeV2Tag = true;
        await new Promise(() => {});
      }
      return tag.call(this, name, sha);
    };
  });
  await page.getByTestId('confirm-plan').click();
  await page.waitForFunction(() => typeof window.releaseCandidate === 'function', null, wait);
  await input.fill('默认显示未完成');
  await send.click();
  await expect(status('已收到')).toHaveCount(1);
  await page.evaluate(() => {
    window.supplementTimeline = new Set();
    const observer = new MutationObserver(() => {
      document.querySelectorAll('[data-testid="supplement-status"]').forEach((node) => window.supplementTimeline.add(node.textContent));
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    window.releaseCandidate();
  });
  await expect(status('已应用')).toBeVisible(wait);
  assert((await page.evaluate(() => [...window.supplementTimeline])).includes('正在应用'));
  await page.waitForFunction(() => window.pausedBeforeV2Tag, null, wait);
  await expect(page.getByTestId('run-card')).toContainText('正在交付');
  await expect(status('已应用 · 正在交付')).toBeVisible();
  await expect(status('已交付 v2')).toHaveCount(0);
  await input.fill('交付时保留的草稿');
  await expect(send).toBeDisabled();
  const beforeTag = await snapshot();
  assert.notEqual(beforeTag.main, v1.main);
  assert.deepEqual(beforeTag.tags, ['v1']);
  await page.reload();
  await expect(page.getByText('当前 v2', { exact: true })).toBeVisible(wait);
  await expect(input).toHaveValue('交付时保留的草稿');
  await expect(iframe.getByTestId('filter-active')).toHaveAttribute('aria-pressed', 'true', wait);
  await expect(iframe.getByText('用户原有待办', { exact: true })).toBeVisible(wait);
  const success = outcome('已交付 v2');
  await expect(success).toBeVisible();
  await success.getByText('查看对应验收', { exact: true }).click();
  await expect(success.getByTestId('supplement-criterion')).toHaveCount(1);
  await expect(success.getByTestId('supplement-criterion')).toContainText('AC-6 打开待办清单时默认显示未完成 · 通过');
  await page.getByTestId('tab-code').click();
  await success.getByRole('button', { name: '打开 v2' }).click();
  await expect(iframe.getByTestId('filter-active')).toHaveAttribute('aria-pressed', 'true', wait);
  await expect(iframe.getByText('用户原有待办', { exact: true })).toBeVisible(wait);
  const delivered = await snapshot();
  assert.deepEqual([...delivered.tags].sort(), ['v1', 'v2']);
  assert.equal(delivered.main, delivered.runs.at(-1).deliveredSha);
  assert.equal(delivered.main, beforeTag.main);
  assert.equal(delivered.calls, beforeTag.calls);
  assert.equal(delivered.runs.length, beforeTag.runs.length);
  for (const id of ['AC-1', 'AC-2', 'AC-3', 'AC-6']) {
    assert(delivered.records.some((r) => r.criterionId === id && r.verdict === 'pass'));
  }
  assert.equal(networkModelRequests, 0);
  console.log('PASS Chrome: 观察到正在应用，main 更新后刷新恢复 v2 tag，默认未完成，原有待办与验收均保留');
  console.log('Chrome version:', browser.version());
} finally {
  await browser.close();
}
