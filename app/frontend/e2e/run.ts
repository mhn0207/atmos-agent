/**
 * 无头自测台：真实的编排器 / Git(LightningFS) / Dexie / ChangeSet / runner / bridge 代码 +
 * 在 esbuild + jsdom 预览替身中执行；s1/s13 使用真实模型代理，v3 使用流式模型替身。
 * 用法：node --import fake-indexeddb/auto e2e/.out/run.mjs <p2|s2|s1|s13|dsl|v2|v3|all>
 */
import 'fake-indexeddb/auto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { strFromU8, unzipSync } from 'fflate';
import { JSDOM, VirtualConsole } from 'jsdom';
import * as esbuild from 'esbuild';

const ORIGIN = process.env.E2E_ORIGIN || 'http://127.0.0.1:8000';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NODE_MODULES = path.join(ROOT, 'node_modules');
const RESULTS = process.env.E2E_RESULTS_DIR || path.join(ROOT, 'e2e', 'results');

const quiet = new VirtualConsole();
const host = new JSDOM('<!doctype html><html><body></body></html>', { url: ORIGIN + '/', pretendToBeVisual: true, virtualConsole: quiet });
const g = globalThis as any;
const def = (k: string, v: unknown) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
def('window', host.window);
def('document', host.window.document);
def('localStorage', host.window.localStorage);
def('sessionStorage', host.window.sessionStorage);
def('HTMLElement', host.window.HTMLElement);
const nodeFetch = g.fetch.bind(globalThis);
def('fetch', (u: any, init?: any) => nodeFetch(typeof u === 'string' && u.startsWith('/') ? ORIGIN + u : u, init));

const log: string[] = [];
const say = (s: string) => { const line = `[${new Date().toISOString().slice(11, 19)}] ${s}`; log.push(line); console.log(line); };

const { bridge, selectionMessage } = await import('../src/lib/bridge');
const { useUI } = await import('../src/lib/store');
const { toSandpack } = await import('../src/lib/preview');
const { db, saveLlmSettings, DEFAULT_SETTINGS } = await import('../src/lib/db');
const { GitWorkspace, appFiles, diffMaps } = await import('../src/lib/gitws');
const orch = await import('../src/lib/orchestrator');
const { REPLAYS } = await import('../src/lib/examples');
const { parseChangeSet, validateChangeSet } = await import('../src/lib/changeset');
const { ATOMS_AI_FILE } = await import('../src/lib/capabilities');
const { exportAppZip } = await import('../src/lib/export-app');

/* ------------------------- 预览替身 ------------------------- */
interface Mounted { buildError?: string; runtime: Promise<any>; win?: any; appChat: any[] }
let current: JSDOM | null = null;

async function mountPreview(files: Record<string, string>, tag: { runId: string; sha: string; sessionId: string }, forward: boolean,
  options?: Parameters<typeof toSandpack>[3],
): Promise<Mounted> {
  const sp = toSandpack(files, tag, ORIGIN + '/api/v1/llm/app-chat', options);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atoms-pv-'));
  for (const [p, c] of Object.entries(sp.files)) {
    const f = path.join(dir, p);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, c);
  }
  const emit = (kind: string, data: any) => forward && bridge.emit({ kind: kind as any, ...tag, data });
  let code = '';
  try {
    const out = await esbuild.build({
      entryPoints: [path.join(dir, sp.entry)], bundle: true, write: false, outdir: path.join(dir, 'out'), format: 'iife',
      jsx: 'automatic', nodePaths: [NODE_MODULES], define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
    });
    code = out.outputFiles.find((o) => o.path.endsWith('.js'))!.text;
  } catch (e: any) {
    const msg = (e.errors || []).map((x: any) => `${x.text}${x.location ? ` (${x.location.file.replace(dir, '')}:${x.location.line})` : ''}`).join('\n') || String(e);
    emit('build_error', { message: msg });
    return { buildError: msg, runtime: Promise.resolve(null), appChat: [] };
  }
  emit('build_ok', {});
  current?.window.close();
  const appChat: any[] = [];
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: ORIGIN + '/', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: quiet });
  current = dom;
  const w = dom.window as any;
  // Sandpack sessions from the same origin can share the browser's backing storage.
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    Object.defineProperty(w, name, { configurable: true, value: host.window[name] });
  }
  w.fetch = (u: any, init?: any) => {
    // jsdom 的 AbortSignal 不是 Node 原生实例：转换为原生信号，保证 runner 的中止生效
    let nodeInit = init;
    if (init?.signal) {
      const nac = new AbortController();
      if (init.signal.aborted) nac.abort(); else init.signal.addEventListener('abort', () => nac.abort());
      nodeInit = { ...init, signal: nac.signal };
    }
    const p = nodeFetch(u, nodeInit);
    if (String(u).includes('/app-chat')) appChat.push({ url: String(u), at: Date.now() });
    return p;
  };
  w.TextDecoder = TextDecoder;
  w.HTMLElement.prototype.getBoundingClientRect = function () { return { width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10, x: 0, y: 0 }; };
  let resolveRt: (v: any) => void = () => {};
  const runtime = new Promise((r) => { resolveRt = r; });
  w.addEventListener('message', (e: any) => {
    const d = e.data;
    if (!d || d.source !== 'atoms-runner') return;
    if (d.kind === 'runtime') resolveRt(d.data);
    if (forward) bridge.emit({ kind: d.kind, runId: d.runId, sha: d.sha, sessionId: d.sessionId, data: d.data });
  });
  // 宿主 → 预览：bridge.runTests 会向 document 中的 iframe 发消息
  host.window.document.querySelectorAll('iframe').forEach((f) => f.remove());
  const frame = host.window.document.createElement('iframe');
  Object.defineProperty(frame, 'contentWindow', { value: { postMessage: (d: any) => w.postMessage(d, '*') } });
  host.window.document.body.appendChild(frame);
  const s = w.document.createElement('script');
  s.textContent = code;
  w.document.body.appendChild(s);
  return { runtime, win: w, appChat };
}

useUI.subscribe((s, prev) => {
  if (s.preview && s.preview !== prev.preview && s.preview.source === 'run') {
    void mountPreview(s.preview.files, s.preview.tag, true);
  }
});

/* ------------------------- 工具 ------------------------- */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitRun(projectId: string, done: (st: string) => boolean, ms: number, version?: number) {
  const end = Date.now() + ms;
  let last = '';
  for (;;) {
    const runs = (await db.runs.where('projectId').equals(projectId).sortBy('startedAt')).filter((r) => version == null || r.version === version);
    const r = runs.at(-1);
    const key = r ? `${r.status}/${r.stage}/fix${r.fixRound}` : 'none';
    if (key !== last) { say(`  run ${r?.id || '-'} v${r?.version ?? '?'} → ${key}${r?.error ? ` · ${r.error}` : ''}`); last = key; }
    if (r && done(r.status)) return r;
    if (Date.now() > end) throw new Error(`等待超时，最后状态 ${key}`);
    await sleep(1000);
  }
}
const terminal = (s: string) => ['delivered', 'failed', 'interrupted', 'cancelled', 'awaiting_confirmation', 'orphan'].includes(s);
async function recordsOf(runId: string) {
  return db.records.where('runId').equals(runId).sortBy('at');
}
function summarizeRecords(recs: any[]) {
  return recs.map((r) => `    [${r.round}] ${short(r.commitSha)} ${r.criterionId} ${r.method} → ${r.verdict}｜${r.observed.split('\n')[0].slice(0, 160)}`);
}
const short = (s?: string | null) => (s ? s.slice(0, 7) : '—');
const same = (a: Record<string, string>, b: Record<string, string>) => {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.join('|') === kb.join('|') && ka.every((k) => a[k] === b[k]);
};
const results: Record<string, any> = {};
const check = (name: string, ok: boolean, evidence: string) => { say(`  ${ok ? 'PASS' : 'FAIL'} · ${name} · ${evidence}`); return { name, ok, evidence }; };

/* ------------------------- P2 ------------------------- */
async function p2() {
  say('== P2：固定多文件 React 项目 · 写文件→commit→预览→注入真实错误并采集→恢复 ==');
  const out: any[] = [];
  const ws = new GitWorkspace('p2-fixed');
  await ws.init();
  const v1 = parseChangeSet(REPLAYS['todo-v1'].engineer);
  const base = { '/src/lib/atomsAi.ts': ATOMS_AI_FILE };
  const v1files = { ...base };
  for (const o of v1.ops) v1files[o.path] = o.content!;
  out.push(check('ChangeSet 校验', validateChangeSet(base, v1.ops, v1files).length === 0, `${v1.ops.length} 个 <file> 块全部合法`));
  const sha1 = await ws.commitSnapshot('candidate/v1/p2', null, v1files, 'feat(v1): 待办清单 [run:p2]');
  await ws.fastForwardMain(sha1);
  await ws.tag('v1', sha1);
  const back = await ws.readTree('v1');
  out.push(check('commit 后回读一致', same(appFiles(back), appFiles(v1files)), `main=${short(sha1)} tag v1，回读 ${Object.keys(back).length} 个文件`));
  const m1 = await mountPreview(back, { runId: 'p2', sha: sha1, sessionId: 's-p2-1' }, false);
  const rt1 = await m1.runtime;
  out.push(check('v1 预览可运行', !m1.buildError && rt1?.errors.length === 0 && rt1.rootNonEmpty, `errors=${rt1?.errors.length}，#root：「${rt1?.textSample.slice(0, 40)}」`));

  const broken = { ...back, '/src/lib/filter.ts': "export function filterTodos(t: any[]) { return (t as any).filtr((x: any) => x); }\n", '/src/App.tsx': back['/src/App.tsx'].replace("import { loadTodos", "import { filterTodos } from './lib/filter';\nimport { loadTodos").replace('{todos.map(', '{filterTodos(todos).map(') };
  const sha2 = await ws.commitSnapshot('candidate/v2/p2', 'main', broken, 'feat(v2): 注入运行时错误 [run:p2]');
  const m2 = await mountPreview(broken, { runId: 'p2', sha: sha2, sessionId: 's-p2-2' }, false);
  const rt2 = await m2.runtime;
  out.push(check('注入运行时错误并采集', (rt2?.errors || []).some((e: string) => e.includes('filtr')), (rt2?.errors || [])[0]?.slice(0, 140) || '未采集到'));
  const compileBroken = { ...back, '/src/App.tsx': back['/src/App.tsx'].replace('<TodoInput onAdd={add} />', '<TodoInput onAdd={add}>') };
  const m3 = await mountPreview(compileBroken, { runId: 'p2', sha: 'compile', sessionId: 's-p2-3' }, false);
  out.push(check('注入编译错误并采集', !!m3.buildError, (m3.buildError || '').split('\n')[0].slice(0, 140)));

  await ws.setBranch('failed/v2/p2', sha2);
  await ws.deleteBranch('candidate/v2/p2');
  const mainNow = await ws.resolve('main');
  out.push(check('失败不动 main', mainNow === sha1, `main=${short(mainNow)}，failed/v2/p2=${short(sha2)}`));
  const revert = await ws.restoreMainTo(sha1, 'revert(main): 恢复到 v1 [manual]');
  const restored = await ws.readTree('main');
  const m4 = await mountPreview(restored, { runId: 'p2', sha: revert, sessionId: 's-p2-4' }, false);
  const rt4 = await m4.runtime;
  out.push(check('恢复到上一个可用版本', same(appFiles(restored), appFiles(v1files)) && rt4?.errors.length === 0, `恢复提交 ${short(revert)}，内容与 v1 相同，预览 errors=${rt4?.errors.length}；tag：${(await ws.listTags()).join(',')}`));

  // 过期事件过滤
  const before = bridge.staleCount;
  bridge.expect({ runId: 'rX', sha: 'aaa', sessionId: 'new' });
  bridge.emit({ kind: 'runtime', runId: 'rX', sha: 'aaa', sessionId: 'old', data: { errors: ['迟到事件'] } });
  const got = await bridge.wait((e) => e.kind === 'runtime', 300);
  bridge.expect(null);
  out.push(check('过期预览事件被丢弃', got === null && bridge.staleCount === before + 1, `staleCount ${before}→${bridge.staleCount}`));
  results.p2 = out;
}

/* ------------------------- S2 ------------------------- */
async function s2() {
  say('== S2：内置示例 v1 → 故障复现 v2（录制回放驱动真实编排器）==');
  const out: any[] = [];
  const pid = await orch.createExampleProject('todo');
  useUI.getState().setProject(pid);
  await orch.confirmDraft(pid);
  const r1 = await waitRun(pid, terminal, 120000, 1);
  const rec1 = await recordsOf(r1.id);
  summarizeRecords(rec1).forEach(say);
  out.push(check('v1 交付并打 tag', r1.status === 'delivered', `run ${r1.id} ${r1.status}，main=${short(r1.deliveredSha)}`));
  out.push(check('跨窗口 DOM 断言回传', rec1.filter((r) => r.method === 'auto_dom' && r.verdict === 'pass').length === 3, `AC-1..AC-3 均通过（经 postMessage 回传）`));
  const ws = new GitWorkspace(pid);
  const storage = { projectId: pid };
  const v1Tag = useUI.getState().preview!.tag;
  const currentV1 = await mountPreview(await ws.readTree('v1'), v1Tag, false, { storage });
  await currentV1.runtime;
  currentV1.win.localStorage.setItem('atoms-todos', JSON.stringify([{ id: 'demo-note', text: '保留我的待办', done: false }]));
  await orch.startExampleFollowUp(pid, 'todo-v2-fault');
  await orch.confirmDraft(pid);
  const r2 = await waitRun(pid, terminal, 240000, 2);
  const rec2 = await recordsOf(r2.id);
  summarizeRecords(rec2).forEach(say);
  const branches = await ws.listBranches();
  const mainSha = await ws.resolve('main');
  const v1Sha = await ws.resolve('v1');
  const rounds = [...new Set(rec2.map((r) => r.round))];
  const firstFail = (round: number) => rec2.find((r) => r.round === round && r.verdict === 'fail');
  out.push(check('修复轮次计数', r2.status === 'failed' && r2.fixRound === 3 && rounds.join(',') === '0,1,2,3', `status=${r2.status}，fixRound=${r2.fixRound}，验收轮次 ${rounds.join(',')}`));
  out.push(check('三类失败依次出现', firstFail(0)?.criterionId === 'BUILD' && firstFail(1)?.criterionId === 'RUNTIME' && firstFail(2)?.criterionId === 'AC-5' && firstFail(3)?.criterionId === 'AC-5', `初次=${firstFail(0)?.criterionId}，修复1=${firstFail(1)?.criterionId}，修复2=${firstFail(2)?.criterionId}，修复3=${firstFail(3)?.criterionId}`));
  out.push(check('failed 分支保留且 main=v1', !!r2.failedBranch && branches.includes(r2.failedBranch) && mainSha === v1Sha, `${r2.failedBranch}=${short(r2.headSha)}，main=${short(mainSha)}=v1`));
  const pf = await mountPreview(await ws.readTree(r2.failedBranch!), { runId: 'view', sha: r2.headSha!, sessionId: 'view-f' }, false);
  const rtf = await pf.runtime;
  const pv = await mountPreview(await ws.readTree('v1'), { runId: 'view', sha: v1Sha, sessionId: 'view-1' }, false);
  const rtv = await pv.runtime;
  out.push(check('failed 分支与 v1 分别预览', !pf.buildError && !pv.buildError && rtv?.errors.length === 0 && rtv.rootNonEmpty && !!rtf, `failed：构建通过、errors=${rtf?.errors.length}（预期可预览，功能有缺陷）；v1：errors=${rtv?.errors.length}，#root「${rtv?.textSample.slice(0, 20)}」`));
  const commits = await ws.log(r2.failedBranch!, 10);
  say(`  failed 分支提交：${commits.map((c) => `${short(c.oid)} ${c.commit.message.trim()}`).join(' | ')}`);

  await orch.startExampleFollowUp(pid, 'todo-v2');
  const retryId = await orch.confirmDraft(pid);
  const retried = await waitRun(pid, terminal, 120000, 2);
  const retryRecords = await recordsOf(retried.id);
  const replayCalls = await db.calls.where('runId').equals(retried.id).toArray();
  out.push(check('失败后可走无 Key 的成功增量', retryId === retried.id && retried.id !== r2.id && retried.status === 'delivered'
    && retryRecords.filter((r) => r.regression && r.verdict === 'pass').length === 3
    && retryRecords.some((r) => r.criterionId === 'AC-5' && r.verdict === 'pass')
    && replayCalls.length === 3 && replayCalls.every((call) => call.provider === 'replay'),
  `成功验收 ${retryRecords.filter((r) => r.verdict === 'pass').map((r) => r.criterionId).join(',')}`));
  out.push(check('成功增量保留 v1 和失败分支，v2 成为 main', await ws.resolve('v1') === v1Sha
    && await ws.resolve('main') === await ws.resolve('v2') && (await ws.listBranches()).includes(r2.failedBranch!),
  `v1=${short(v1Sha)}，v2=${short(retried.deliveredSha)}，失败分支=${r2.failedBranch}`));
  const currentV2 = await mountPreview(await ws.readTree('v2'), useUI.getState().preview!.tag, false, { storage });
  const currentRuntime = await currentV2.runtime;
  out.push(check('共享来源的候选验收与历史预览不覆盖已交付数据', currentRuntime?.textSample.includes('保留我的待办')
    && !currentRuntime.textSample.includes('交房租') && !rtv?.textSample.includes('保留我的待办'),
  currentRuntime?.textSample || '未收到运行时回传'));
  results.s2 = out;
  return pid;
}

/* ------------------------- S1 / S3 ------------------------- */
const S1_PROMPT = '做一个 AI 聊天应用：回复来自平台的真实模型（使用 /src/lib/atomsAi.ts 的 chat），每条 AI 回复下方显示 request_id 和模型名，接口失败时显示错误并可重试，聊天历史保存在 localStorage，刷新后保留。';
const S3_GOAL = '增加一个「清空记录」按钮，点击后清空全部聊天历史并显示空状态提示。';

async function s1() {
  say('== S1：真实内置模型生成（快速模式，claude-opus-4.6）==');
  await saveLlmSettings(DEFAULT_SETTINGS);
  const out: any[] = [];
  const pid = 'p_s1_' + Date.now().toString(36);
  await db.projects.add({ id: pid, name: '新项目', createdAt: Date.now(), updatedAt: Date.now(), currentVersion: 0, mode: 'fast' });
  await orch.sendIdeation(pid, S1_PROMPT, true);
  const msgs = await db.messages.where('projectId').equals(pid).sortBy('createdAt');
  msgs.forEach((m) => say(`  msg ${m.role}/${m.agent || ''}/${m.kind || ''}: ${m.content.slice(0, 160).replace(/\n/g, ' ')}`));
  const r = await waitRun(pid, terminal, 1500000, 1);
  return finishGen('s1', pid, r, out);
}

async function finishGen(key: string, pid: string, r: any, out: any[]) {
  const recs = await recordsOf(r.id);
  summarizeRecords(recs).forEach(say);
  const calls = await db.calls.where('runId').equals(r.id).toArray();
  const ideation = await db.calls.where('runId').equals(`ideation-${pid}`).toArray();
  [...ideation, ...calls].forEach((c) => say(`  call ${c.stage}/${c.agent} ok=${c.ok} req=${c.requestId} model=${c.model} upstream=${c.upstreamModel} usage=${JSON.stringify(c.usage)} ttft=${c.ttftMs} dur=${c.durationMs}${c.error ? ` err=${c.error}` : ''}`));
  const tokens = calls.reduce((s, c) => s + (c.usage?.total_tokens || 0), 0);
  out.push(check('交付并打 tag', r.status === 'delivered', `run ${r.id} ${r.status}，fixRound=${r.fixRound}，main=${short(r.deliveredSha)}`));
  out.push(check('真实模型调用且 usage 来自接口', calls.length > 0 && calls.every((c) => c.provider === 'builtin') && calls.filter((c) => c.ok).every((c) => c.usageSource === 'api'), `${calls.length} 次调用，合计 ${tokens} tokens（usage 来源 api）`));
  results[key] = { pid, runId: r.id, status: r.status, fixRound: r.fixRound, checks: out, tokens, calls: calls.length };
  return { pid, r };
}

async function appChatProbe(pid: string, sha: string) {
  const ws = new GitWorkspace(pid);
  const files = await ws.readTree(sha);
  const m = await mountPreview(files, { runId: 'view', sha, sessionId: 'probe' }, false);
  await m.runtime;
  const w = m.win;
  if (!w) return check('生成应用调用 /app-chat', false, '构建失败');
  const input = w.document.querySelector('textarea, input[type="text"], input:not([type])');
  const btn = [...w.document.querySelectorAll('button')].find((b: any) => /发送|send/i.test(b.textContent || '') || b.type === 'submit');
  if (!input || !btn) return check('生成应用调用 /app-chat', false, '找不到输入框或发送按钮');
  const proto = input.tagName === 'TEXTAREA' ? w.HTMLTextAreaElement.prototype : w.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, '用一句话介绍你自己');
  input.dispatchEvent(new w.Event('input', { bubbles: true }));
  (btn as any).click();
  const end = Date.now() + 60000;
  let text = '';
  while (Date.now() < end) {
    await sleep(1000);
    text = w.document.getElementById('root')?.textContent || '';
    if (/llm_[0-9a-f]{8,}/.test(text)) break;
  }
  const rid = text.match(/llm_[0-9a-f]{8,}/)?.[0];
  return check('生成应用调用 /app-chat', m.appChat.length > 0 && !!rid, `发起 ${m.appChat.length} 次 /app-chat 请求，页面显示 request_id=${rid || '无'}${rid ? '' : `；页面文本：${text.slice(0, 160)}`}`);
}

async function s3(pid: string) {
  say('== S3：在已交付 v1 上增量生成 v2（真实模型）==');
  const out: any[] = [];
  await orch.sendIdeation(pid, S3_GOAL, true);
  const r = await waitRun(pid, terminal, 1500000, 2);
  await finishGen('s3', pid, r, out);
  const ws = new GitWorkspace(pid);
  if (r.status === 'delivered') {
    const a = appFiles(await ws.readTree('v1'));
    const b = appFiles(await ws.readTree('v2'));
    const d = diffMaps(a, b);
    out.push(check('v1→v2 实际 diff', d.length > 0, d.map((x) => `${x.status} ${x.path}`).join('；')));
    const recs = await recordsOf(r.id);
    const final = orch.latestRecords(recs.filter((x) => x.commitSha === r.headSha));
    const reg = final.filter((x) => x.regression);
    out.push(check('回归标准全部通过', reg.length > 0 && reg.every((x) => x.verdict === 'pass' || (!x.required && x.verdict === 'unverified')), reg.map((x) => `${x.criterionId}:${x.verdict}`).join(' ')));
    const p1 = await mountPreview(await ws.readTree('v1'), { runId: 'view', sha: 'v1', sessionId: 'v1' }, false);
    const t1 = await p1.runtime;
    const p2_ = await mountPreview(await ws.readTree('v2'), { runId: 'view', sha: 'v2', sessionId: 'v2' }, false);
    const t2 = await p2_.runtime;
    out.push(check('新旧版本分别预览', !p1.buildError && !p2_.buildError && t1?.errors.length === 0 && t2?.errors.length === 0, `v1 #root「${t1?.textSample.slice(0, 30)}」；v2 #root「${t2?.textSample.slice(0, 30)}」`));
  }
  results.s3.checks = out;
}

/* ------------------------- DSL 回归（不调用模型）------------------------- */
const HANG_APP = `import React, { useState } from 'react';
type Msg = { id: string; text: string };
// 故意使用模块级状态（S1 生成应用的写法）：请求挂起时 sending 一直为 true
const store = { sending: false };
const load = (): Msg[] => { try { return JSON.parse(localStorage.getItem('chat') || '[]'); } catch { return []; } };
export default function App() {
  const [msgs, setMsgs] = useState<Msg[]>(load);
  const [text, setText] = useState('');
  const [, force] = useState(0);
  const send = async () => {
    const next = [...msgs, { id: Date.now().toString(36) + Math.random().toString(36).slice(2), text }];
    setMsgs(next); setText('');
    localStorage.setItem('chat', JSON.stringify(next));
    store.sending = true; force((n) => n + 1);
    try { await fetch((window as any).__HANG_URL__); } catch { /* aborted */ } finally { store.sending = false; force((n) => n + 1); }
  };
  return (<div>
    <ul>{msgs.map((m) => <li key={m.id} data-testid="msg">{m.text}</li>)}</ul>
    <textarea data-testid="chat-input" value={text} onChange={(e) => setText(e.target.value)} />
    <button data-testid="send-button" disabled={!text.trim() || store.sending} onClick={send}>发送</button>
  </div>);
}
`;

async function dsl() {
  say('== DSL 回归：受控输入 + 模块级 sending 状态 + 挂起请求（不调用模型）==');
  const http = await import('node:http');
  const server = http.createServer(() => { /* 永不响应，模拟模型请求挂起 */ });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port;
  const files = {
    '/package.json': '{"dependencies":{"react":"^18.2.0","react-dom":"^18.2.0"}}',
    '/src/main.tsx': "import React from 'react'; import { createRoot } from 'react-dom/client'; import App from './App'; createRoot(document.getElementById('root')!).render(<App />);",
    '/src/App.tsx': HANG_APP,
  };
  const tag = { runId: 'dsl', sha: 'dsl', sessionId: 'dsl-1' };
  const m = await mountPreview(files, tag, true);
  m.win.__HANG_URL__ = `http://127.0.0.1:${port}/hang`;
  await m.runtime;
  bridge.expect(tag);
  const tests = [
    { criterionId: 'T-1 发送', steps: [{ action: 'type', target: 'testid:chat-input', value: '你好' }, { action: 'click', target: 'testid:send-button' }, { action: 'expectCount', target: 'testid:msg', count: 1 }] },
    { criterionId: 'T-2 上一条请求挂起后的新测试', steps: [{ action: 'type', target: 'testid:chat-input', value: '第二条' }, { action: 'click', target: 'testid:send-button' }, { action: 'expectCount', target: 'testid:msg', count: 1 }] },
    { criterionId: 'T-3 刷新后保留并可继续发送', steps: [{ action: 'type', target: 'testid:chat-input', value: 'a' }, { action: 'click', target: 'testid:send-button' }, { action: 'reload' }, { action: 'expectCount', target: 'testid:msg', count: 1 }, { action: 'type', target: 'testid:chat-input', value: 'b' }, { action: 'click', target: 'testid:send-button' }, { action: 'expectCount', target: 'testid:msg', count: 2 }] },
  ];
  const res = await bridge.runTests(tag, tests as any, 60000);
  bridge.expect(null);
  server.closeAllConnections?.(); server.close();
  const out = (res || []).map((r) => check(r.criterionId, r.pass, r.observed));
  if (!res) out.push(check('断言回传', false, '60 秒内没有收到 assertions'));
  const { validateChangeSet: v } = await import('../src/lib/changeset');
  const errs = v({}, [{ op: 'create', path: '/package.json', content: files['/package.json'] }, { op: 'create', path: '/src/main.tsx', content: files['/src/main.tsx'] }, { op: 'create', path: '/src/App.tsx', content: "import { v4 } from 'uuid';\nexport default function App(){return null}" }] as any, { ...files, '/src/App.tsx': "import { v4 } from 'uuid';\nexport default function App(){return null}" });
  out.push(check('未声明依赖在提交前被拦截', errs.some((e) => e.includes('uuid') && e.includes('没有声明')), errs.join('；')));
  results.dsl = out;
}

async function v2() {
  say('== Release V2：编辑代码、回归验收与 ZIP 导出 ==');
  const out: ReturnType<typeof check>[] = [];
  const pid = await orch.createExampleProject('todo');
  useUI.getState().setProject(pid);
  await orch.confirmDraft(pid);
  const v1 = await waitRun(pid, terminal, 120000, 1);
  if (v1.status !== 'delivered') throw new Error('待办示例未交付');
  await orch.restorePreviewToMain(pid);
  const ws = new GitWorkspace(pid);
  const baseSha = await ws.resolve('v1');
  const base = await ws.readTree(baseSha);
  const appPath = '/src/App.tsx';

  const invalid = await orch.submitCodeEdit(pid, baseSha, {
    [appPath]: `import './missing-module';\n${base[appPath]}`,
  }).then(() => '', (e: Error) => e.message);
  out.push(check('无效 import 在提交前被拦截', invalid.includes('missing-module') && (await ws.listBranches()).join(',') === 'main', invalid));

  const brokenId = await orch.submitCodeEdit(pid, baseSha, {
    [appPath]: base[appPath].replace('data-testid="todo-list"', 'data-testid="changed-list"'),
  });
  const broken = await waitRun(pid, terminal, 120000, 2);
  const failure = await recordsOf(brokenId);
  const noCalls = await db.calls.where('runId').equals(brokenId).count() === 0;
  out.push(check('回归失败保留候选，main 仍是 v1', broken.id === brokenId && broken.status === 'failed'
    && !!broken.failedBranch && (await ws.listBranches()).includes(broken.failedBranch) && await ws.resolve('main') === baseSha
    && failure.some((record) => record.regression && record.verdict === 'fail') && noCalls,
  `status=${broken.status}，失败分支 ${broken.failedBranch}，模型调用 ${noCalls ? 0 : '有'}`));

  await orch.restorePreviewToMain(pid);
  const edits = {
    [appPath]: base[appPath].replace('<h1>待办清单</h1>', '<h1>我的待办</h1>'),
    '/src/styles.css': base['/src/styles.css'] + '\nheader h1 { letter-spacing: 1px; }\n',
  };
  const editId = await orch.submitCodeEdit(pid, baseSha, edits);
  const retry = await orch.submitCodeEdit(pid, baseSha, edits).then(() => '', (e: Error) => e.message);
  out.push(check('验收进行中拒绝重复提交', retry.includes('正在处理'), retry));
  const delivered = await waitRun(pid, (status) => terminal(status), 120000, 2);
  if (delivered.id !== editId || delivered.status !== 'delivered') throw new Error('修正后的手动版本未交付');
  const files = await ws.readTree('v2');
  const records = await recordsOf(editId);
  out.push(check('两份源码通过旧版回归后交付', files[appPath] === edits[appPath] && files['/src/styles.css'] === edits['/src/styles.css']
    && (await ws.resolve('main')) === (await ws.resolve('v2')) && (await ws.resolve('v1')) === baseSha
    && records.filter((record) => record.regression && record.method === 'auto_dom' && record.verdict === 'pass').length === 3,
  `main=${short(delivered.deliveredSha)}，v1=${short(baseSha)}`));

  await orch.previewCommit(pid, baseSha, 'v1（历史）');
  const historical = await orch.submitCodeEdit(pid, baseSha, edits).then(() => '', (e: Error) => e.message);
  out.push(check('历史版本只读', historical.includes('打开当前版本'), historical));

  const archive = await exportAppZip(files, delivered.deliveredSha!);
  const entries = unzipSync(new Uint8Array(await archive.arrayBuffer()));
  const pkg = JSON.parse(strFromU8(entries['package.json']));
  out.push(check('ZIP 保留选定快照源码并补齐启动配置', strFromU8(entries['src/App.tsx']) === edits[appPath]
    && strFromU8(entries['src/styles.css']) === edits['/src/styles.css'] && !!entries['index.html']
    && pkg.scripts.build === 'vite build' && !Object.keys(entries).some((name) => name.startsWith('.atoms/')),
  `${Object.keys(entries).length} 个文件，${archive.size} 字节`));
  results.v2 = out;
}

async function v3() {
  say('== Release V3：圈选源码定位、范围约束、候选预览与回归保护 ==');
  const out: ReturnType<typeof check>[] = [];
  const pid = await orch.createExampleProject('todo');
  useUI.getState().setProject(pid);
  await orch.confirmDraft(pid);
  const v1 = await waitRun(pid, terminal, 120000, 1);
  if (v1.status !== 'delivered') throw new Error('待办示例未交付');
  const ws = new GitWorkspace(pid);
  const appPath = '/src/App.tsx';
  const base = await ws.readTree('v1');
  const { tag } = useUI.getState().preview!;
  const { win } = await mountPreview(base, tag, false, { selectable: true });
  await sleep(250);
  const heading = win.document.querySelector('h1');
  const add = win.document.querySelector('[data-testid="add-btn"]');
  let pick: MessageEvent | undefined;
  let appClick = false;
  add.addEventListener('click', () => { appClick = true; });
  win.addEventListener('message', (event: MessageEvent) => {
    if (event.data?.source === 'atoms-selection' && event.data.kind === 'picked') {
      pick = new win.MessageEvent('message', { source: win, data: event.data });
    }
  });
  win.dispatchEvent(new win.MessageEvent('message', {
    source: win, data: { source: 'atoms-host', kind: 'selection-mode', ...tag, request: 'test-pick' },
  }));
  const clickAdd = () => add.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
  clickAdd();
  await sleep(30);
  const buttonPick = pick && selectionMessage(pick, win, tag);
  out.push(check('选中组件文件内的按钮时拦截应用点击', buttonPick?.kind === 'picked'
    && buttonPick.id?.startsWith('/src/components/TodoInput.tsx:') === true && !appClick
    && selectionMessage(pick!, host.window as unknown as Window, tag) === null
    && selectionMessage(pick!, win, { ...tag, sessionId: 'expired' }) === null,
  JSON.stringify(buttonPick)));
  clickAdd();
  out.push(check('退出圈选后恢复应用点击', appClick, '点击监听器已触发'));

  const selectionId = heading.getAttribute('data-atoms-source');
  if (!selectionId) throw new Error('标题缺少源码标记');
  await orch.restorePreviewToMain(pid);
  const stale = await orch.submitVisualEdit(pid, tag, selectionId, '旧预览不能提交').catch((e: Error) => e.message);
  out.push(check('拒绝旧会话的选区', stale.includes('重新圈选'), stale));

  const promptHistory: string[][] = [];
  const changed = base[appPath].replace('<h1>待办清单</h1>', '<h1>我的今日待办</h1>');
  const broken = changed.replace('data-testid="todo-list"', 'data-testid="changed-list"').replace('我的今日待办', '候选标题');
  const changeSet = (path: string, content: string) => `<file op="update" path="${path}">\n${content}\n</file>\n<summary>更新圈选处</summary>`;
  const previousFetch = g.fetch;
  def('fetch', async (url: string, init: RequestInit) => {
    if (url !== 'https://model.example/v1/chat/completions') return previousFetch(url, init);
    const messages = JSON.parse(String(init.body)).messages as { content: string }[];
    promptHistory.push(messages.map((message) => message.content));
    // First reply targets a valid file outside the selection scope. The retry updates the selected file.
    const responses = [changeSet('/src/lib/storage.ts', base['/src/lib/storage.ts'] + '\nexport const unrelated = true;'),
      changeSet(appPath, changed), changeSet(appPath, broken)];
    const body = JSON.stringify({ model: 'visual-edit-mock', choices: [{ delta: { content: responses[promptHistory.length - 1] } }] });
    return new Response(`data: ${body}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  try {
    await saveLlmSettings({ ...DEFAULT_SETTINGS, provider: 'custom', custom: { baseUrl: 'https://model.example/v1', model: 'visual-edit-mock', apiKey: 'stub' } });
    const id = await orch.submitVisualEdit(pid, useUI.getState().preview!.tag, selectionId, '把标题改成「我的今日待办」');
    const v2 = await waitRun(pid, terminal, 120000, 2);
    if (v2.id !== id || v2.status !== 'delivered') throw new Error('圈选修改未交付');
    const main = await ws.readTree('v2');
    const prompt = promptHistory[0]?.join('\n') ?? '';
    out.push(check('模型收到源码位置与关联样式，越界更新重试后才提交', prompt.includes(`${appPath} 第`)
      && prompt.includes('<existing path="/src/styles.css">') && !prompt.includes('<existing path="/src/lib/storage.ts">')
      && promptHistory[1]?.at(-1)?.includes('圈选修改不能进行 update /src/lib/storage.ts') === true
      && main['/src/lib/storage.ts'] === base['/src/lib/storage.ts'] && !main[appPath].includes('data-atoms-source'),
    `模型请求 ${promptHistory.length} 次，预览标记未写入 Git`));
    const v2Preview = await mountPreview(main, useUI.getState().preview!.tag, false);
    await sleep(250);
    out.push(check('选区改动可预览，3 条旧版回归通过后更新 main', v2Preview.win.document.querySelector('h1')?.textContent === '我的今日待办'
      && await ws.resolve('main') === v2.deliveredSha && (await recordsOf(id)).filter((r) => r.regression && r.verdict === 'pass').length === 3,
    `main=${short(v2.deliveredSha)}`));

    const nextTag = useUI.getState().preview!.tag;
    const sites = toSandpack(main, nextTag, ORIGIN + '/api/v1/llm/app-chat', { selectable: true }).selectionSites;
    const nextId = [...sites!.values()].find((site) => site.tag === 'h1')!.id;
    const failId = await orch.submitVisualEdit(pid, nextTag, nextId, '改成「候选标题」');
    const failed = await waitRun(pid, terminal, 120000, 3);
    if (!failed.failedBranch || failed.id !== failId || failed.status !== 'failed') throw new Error('缺少预期的失败分支');
    const failedFiles = await ws.readTree(failed.failedBranch);
    const failedPreview = await mountPreview(failedFiles, { runId: 'view', sha: failed.headSha!, sessionId: 'failed-visual-edit' }, false);
    await sleep(250);
    out.push(check('回归失败保留可渲染候选，预览自动回到已交付 main', failedPreview.win.document.querySelector('h1')?.textContent === '候选标题'
      && (await recordsOf(failId)).some((r) => r.regression && r.verdict === 'fail')
      && await ws.resolve('main') === v2.deliveredSha && useUI.getState().preview?.tag.sha === v2.deliveredSha
      && !((await ws.listTags()).includes('v3')),
    `${failed.failedBranch}；main=${short(v2.deliveredSha)}`));
  } finally {
    def('fetch', previousFetch);
  }
  results.v3 = out;
}

const mode = process.argv[2] || 'all';
let crashed = false;
try {
  if (mode === 'dsl') await dsl();
  if (mode === 'v2') await v2();
  if (mode === 'v3') await v3();
  if (mode === 'p2' || mode === 'all') await p2();
  if (mode === 's2' || mode === 'all') await s2();
  if (mode === 's1' || mode === 's13' || mode === 'all') {
    const { pid, r } = await s1();
    if (r.status === 'delivered') {
      results.s1.checks.push(await appChatProbe(pid, r.deliveredSha));
      if (mode !== 's1') await s3(pid);
    }
  }
} catch (e: any) {
  crashed = true;
  say(`ERROR ${e?.stack || e}`);
} finally {
  fs.mkdirSync(RESULTS, { recursive: true });
  fs.writeFileSync(path.join(RESULTS, `${mode}-report.json`), JSON.stringify(results, null, 2));
  fs.writeFileSync(path.join(RESULTS, `${mode}-log.txt`), log.join('\n'));
  say('done');
  const checks = Object.values(results).flatMap((result) => Array.isArray(result) ? result : result.checks);
  process.exit(crashed || !checks.length || checks.some((result) => !result.ok) ? 1 : 0);
}
