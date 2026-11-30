import { DEPENDENCY_WHITELIST } from './capabilities';
import { appFiles, type FileMap } from './gitws';
import { previewStorageSource, type PreviewStorage } from './preview-storage';
import { SELECTION_RUNNER_SOURCE } from './selection-runner';
import { instrumentSelection } from './visual-edit';

/** DSL 步骤：测试 Agent 生成，runner 在 Sandpack iframe 内执行 */
export type DslStep =
  | { action: 'type'; target: string; value: string }
  | { action: 'click'; target: string }
  | { action: 'expectText'; target?: string; text: string }
  | { action: 'expectVisible'; target: string }
  | { action: 'expectCount'; target: string; count: number }
  | { action: 'reload' }
  | { action: 'wait'; ms: number };

export interface DslTest { criterionId: string; steps: DslStep[] }
export interface DslResult { criterionId: string; pass: boolean; observed: string; failedStep?: number }
export interface PreviewTag { runId: string; sha: string; sessionId: string }

/**
 * 注入到生成应用中的验收 runner。
 * - 捕获未捕获异常、Promise 拒绝和 console.error
 * - 挂载 5 秒后回传 runtime 结果
 * - 收到 run-tests 后逐条执行 DSL；reload 通过「卸载并重新挂载 App」模拟刷新（localStorage 保留）
 * 所有回传消息都带 runId + sha + sessionId，宿主据此丢弃过期事件。
 */
const RUNNER_SOURCE = (tag: PreviewTag, llmEndpoint: string, storage: PreviewStorage) => `
import React from 'react';
import { createRoot } from 'react-dom/client';

const TAG = ${JSON.stringify(tag)};
${previewStorageSource(storage)}
(window as any).__ATOMS_LLM_ENDPOINT__ = ${JSON.stringify(llmEndpoint)};
const errors: string[] = [];
const post = (kind: string, data: any) => {
  try { window.parent.postMessage({ source: 'atoms-runner', kind, runId: TAG.runId, sha: TAG.sha, sessionId: TAG.sessionId, data }, '*'); } catch (e) { /* ignore */ }
};
window.addEventListener('error', (e: any) => { errors.push('未捕获异常: ' + (e.message || String(e.error))); });
window.addEventListener('unhandledrejection', (e: any) => {
  const r = e.reason; errors.push('未处理的 Promise 拒绝: ' + String((r && (r.message || r.stack)) || r));
});
const origErr = console.error;
console.error = (...args: any[]) => {
  errors.push('console.error: ' + args.map((a) => (a && a.message) || String(a)).join(' ').slice(0, 600));
  origErr.apply(console, args as any);
};

// 跟踪生成应用发出的请求：模拟刷新/切换测试时全部中止，避免上一条测试的进行中请求
// 让模块级状态（如 sending 标志、全局 store）停留在“请求中”，导致下一条测试的按钮被禁用。
const inflight = new Set<AbortController>();
const origFetch = window.fetch.bind(window);
(window as any).fetch = (input: any, init: any = {}) => {
  const ac = new AbortController();
  if (init && init.signal) init.signal.addEventListener('abort', () => ac.abort());
  inflight.add(ac);
  return origFetch(input, { ...(init || {}), signal: ac.signal }).finally(() => inflight.delete(ac));
};
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function abortInflight() {
  if (!inflight.size) return;
  inflight.forEach((a) => a.abort());
  inflight.clear();
  await settle(150);
}

let root: any = null;
let App: any = null;
function mount() {
  const el = document.getElementById('root');
  if (!el) { errors.push('找不到 #root 节点'); return; }
  if (root) { try { root.unmount(); } catch (e) { /* ignore */ } }
  el.innerHTML = '';
  root = createRoot(el);
  root.render(React.createElement(App));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const visible = ${elementVisible.toString()};
function find(target: string): Element[] {
  if (target.startsWith('testid:')) return Array.from(document.querySelectorAll('[data-testid="' + target.slice(7) + '"]'));
  if (target.startsWith('text:')) {
    const t = target.slice(5).trim();
    const all = Array.from(document.querySelectorAll('#root *')).filter((el) => (el.textContent || '').includes(t) || ((el as HTMLInputElement).placeholder || '').includes(t));
    return all.filter((el) => !Array.from(el.children).some((c) => (c.textContent || '').includes(t)));
  }
  try { return Array.from(document.querySelectorAll(target)); } catch (e) { return []; }
}
async function waitFor<T>(fn: () => T | null | undefined | false, ms = 3000): Promise<T | null> {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v as T; if (Date.now() > end) return null; await sleep(100); }
}
function setValue(el: any, value: string) {
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}
async function runStep(s: any): Promise<string | null> {
  switch (s.action) {
    case 'wait': {
      // 超过上限时只等待上限时长并继续：是否可接受由编排器的 preflightCriteria 判定，
      // runner 不额外制造失败（否则「6 秒等待」这类边界标准会从勉强通过变成必然失败）。
      await sleep(Math.min(s.ms || 300, 5000));
      return null;
    }
    case 'reload': await abortInflight(); mount(); await sleep(500); return null;
    case 'type': {
      const el: any = await waitFor(() => find(s.target).find((e) => /INPUT|TEXTAREA|SELECT/.test(e.tagName) || e.querySelector('input,textarea')));
      if (!el) return '找不到输入框 ' + s.target;
      const input = /INPUT|TEXTAREA|SELECT/.test(el.tagName) ? el : el.querySelector('input,textarea');
      input.focus(); setValue(input, s.value); await sleep(50); return null;
    }
    case 'click': {
      const el: any = await waitFor(() => { const c = find(s.target).filter(visible); return c[0]; });
      if (!el) {
        const all = find(s.target);
        return all.length
          ? '找不到可点击元素 ' + s.target + '（存在 ' + all.length + ' 个但都不可见）'
          : '找不到可点击元素 ' + s.target;
      }
      // 输入后的状态更新可能是异步的：等待最多 3 秒让按钮变为可用
      const enabled: any = await waitFor(() => { const c = find(s.target).filter(visible).find((x: any) => !x.disabled); return c; });
      if (!enabled) return '元素处于禁用状态 ' + s.target + '（等待 3 秒仍未启用；请检查 disabled 条件是否只取决于输入内容与当前请求状态）';
      const target: any = enabled;
      if (window.getComputedStyle(target).pointerEvents === 'none') {
        return '元素设置了 pointer-events:none，无法点击 ' + s.target + '（请检查遮罩层或样式）';
      }
      if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center', inline: 'center' });
      target.click();
      await sleep(200);
      return null;
    }
    case 'expectText': {
      // 只匹配可见文本：常驻 DOM 但隐藏的内容不应算通过。
      // 拼接语义保持不变（子元素文字连起来算），只剔除隐藏子树里的文字。
      const visibleText = (e: Element): string => {
        if (!visible(e)) return '';
        let out = '';
        for (const n of Array.from(e.childNodes)) {
          if (n.nodeType === 3) out += n.textContent || '';
          else if (n.nodeType === 1) out += visibleText(n as Element);
        }
        return out;
      };
      const scopes = s.target ? find(s.target) : [document.getElementById('root')!];
      const has = (e: Element) => visibleText(e).includes(s.text) || String((e as any).value || '').includes(s.text);
      const ok = await waitFor(() => scopes.some((e) => e && has(e)), 5000);
      if (ok) return null;
      const els = s.target ? find(s.target) : [];
      const hint = s.target && els.length === 0
        ? '（目标元素不存在，可能使用了条件渲染；被断言的元素应常驻 DOM）'
        : els.length ? '（目标元素存在但不可见，或其中没有该文本）' : '';
      return '未在 ' + (s.target || '页面') + ' 中找到可见文本「' + s.text + '」' + hint;
    }
    case 'expectVisible': {
      const ok = await waitFor(() => find(s.target).some(visible), 5000);
      if (ok) return null;
      const els = find(s.target);
      return els.length
        ? '元素存在但不可见 ' + s.target + '（存在 ' + els.length + ' 个）'
        : '元素不存在 ' + s.target + '（可能使用了条件渲染；被断言的元素应常驻 DOM 并只切换可见性）';
    }
    case 'expectCount': {
      // 只统计可见元素：用 display:none / visibility:hidden 过滤列表项时，断言应看到过滤后的数量。
      const count = () => find(s.target).filter(visible).length;
      const ok = await waitFor(() => count() === s.count, 3000);
      if (ok) return null;
      const total = find(s.target).length;
      const shown = count();
      const extra = total !== shown ? '（共 ' + total + ' 个元素，其中 ' + shown + ' 个可见）' : '';
      return s.target + ' 的可见数量为 ' + shown + '，期望 ' + s.count + extra;
    }
    default: return '未知动作 ' + s.action;
  }
}
/** 单条标准的总时长上限；超出后放弃该条并继续下一条，避免一条卡死拖垮整轮 */
const TEST_BUDGET_MS = 30000;

async function runTests(tests: any[]) {
  const results: any[] = [];
  for (const t of tests) {
    await abortInflight();
    try { localStorage.clear(); sessionStorage.clear(); } catch (e) { /* ignore */ }
    errors.length = 0;
    mount();
    await sleep(500);
    let failed: string | null = null;
    let failedStep: number | undefined;
    const started = Date.now();
    for (let i = 0; i < t.steps.length; i++) {
      if (Date.now() - started > TEST_BUDGET_MS) {
        failed = '超过单条标准 ' + TEST_BUDGET_MS / 1000 + ' 秒上限，剩余 ' + (t.steps.length - i) + ' 步未执行';
        failedStep = i + 1;
        break;
      }
      const before = errors.length;
      try { failed = await runStep(t.steps[i]); } catch (e: any) { failed = '执行异常 ' + (e && e.message); }
      if (!failed && errors.length > before) failed = '步骤后出现运行时错误：' + errors[errors.length - 1];
      if (failed) { failedStep = i + 1; break; }
    }
    results.push({ criterionId: t.criterionId, pass: !failed, observed: failed ? '第 ' + failedStep + ' 步失败：' + failed : '全部 ' + t.steps.length + ' 步通过', failedStep });
  }
  post('assertions', results);
}
window.addEventListener('message', (e: MessageEvent) => {
  const d: any = e.data;
  if (!d || d.source !== 'atoms-host' || d.sessionId !== TAG.sessionId) return;
  if (d.kind === 'run-tests') runTests(d.tests);
});

export function installRunner(Comp: any) {
  App = Comp;
  if (typeof App !== 'function' && typeof App !== 'object') {
    errors.push('/src/App.tsx 没有默认导出 React 组件');
  } else {
    try { mount(); } catch (e: any) { errors.push('挂载失败: ' + (e && e.message)); }
  }
  post('mounted', {});
  setTimeout(() => {
    const el = document.getElementById('root');
    post('runtime', { errors: errors.slice(0, 10), rootNonEmpty: !!el && el.innerHTML.trim().length > 0, textSample: ((el && (el.innerText || el.textContent)) || '').trim().slice(0, 200) });
  }, 5000);
}
`;

/** 源码中 import 的第三方包名（不含相对路径） */
export function importedPackages(files: FileMap): string[] {
  const out = new Set<string>();
  for (const [path, content] of Object.entries(files)) {
    if (!/\.(tsx?|jsx?)$/.test(path)) continue;
    for (const m of content.matchAll(/(?:import|export)[^'"]*?from\s+['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"]/g)) {
      const imp = m[1] || m[2];
      if (!imp || imp.startsWith('.') || imp.startsWith('/')) continue;
      out.add(imp.startsWith('@') ? imp.split('/').slice(0, 2).join('/') : imp.split('/')[0]);
    }
  }
  return [...out];
}

/** 使用与 Sandpack 一致的白名单依赖版本。 */
export function appDependencies(app: FileMap) {
  let deps: Record<string, string> = {};
  try { deps = JSON.parse(app['/package.json'] || '{}').dependencies || {}; } catch { /* validated before commit */ }
  const dependencies: Record<string, string> = { react: DEPENDENCY_WHITELIST.react, 'react-dom': DEPENDENCY_WHITELIST['react-dom'] };
  // 白名单包只要被 import 就一并安装，即使 package.json 漏写
  for (const k of [...Object.keys(deps), ...importedPackages(app)]) if (k in DEPENDENCY_WHITELIST) dependencies[k] = DEPENDENCY_WHITELIST[k];
  return dependencies;
}

/** runner 内的元素可见性判定；与注入源码使用同一份实现，单测见 e2e/visibility.test.ts */
export function elementVisible(el: Element) {
  const r = (el as HTMLElement).getBoundingClientRect();
  if (!(r.width > 0 || r.height > 0)) return false;
  // display:none / visibility:hidden / opacity:0 的元素仍有非零尺寸，必须单独排除；
  // 否则「常驻 DOM 只切换可见性」的实现会让 expectVisible 错误通过。
  const cs = window.getComputedStyle(el as HTMLElement);
  if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
  if (Number(cs.opacity) === 0) return false;
  const hidden = el.getAttribute('hidden');
  if (hidden !== null && hidden !== 'false') return false;
  return el.getAttribute('aria-hidden') !== 'true';
}

/** 把仓库快照转换为 Sandpack 文件；用平台入口挂载 App，不改动生成代码 */
export function toSandpack(files: FileMap, tag: PreviewTag, llmEndpoint: string,
  { selectable = false, storage = 'memory' }: { selectable?: boolean; storage?: PreviewStorage } = {},
) {
  const app = appFiles(files);
  const sp: Record<string, string> = {};
  for (const [p, c] of Object.entries(app)) if (p !== '/package.json' && p !== '/index.html') sp[p] = c;
  const dependencies = appDependencies(app);
  const selectionSites = selectable ? instrumentSelection(app, sp) : null;
  sp['/__atoms__/runner.tsx'] = RUNNER_SOURCE(tag, llmEndpoint, storage) + (selectionSites?.size ? SELECTION_RUNNER_SOURCE : '');
  const css = app['/src/styles.css'] ? `import '../src/styles.css';\n` : '';
  sp['/__atoms__/entry.tsx'] = `import { installRunner } from './runner';\n${css}import App from '../src/App';\ninstallRunner(App);\n`;
  sp['/public/index.html'] = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>Atoms App</title></head><body><div id="root"></div></body></html>';
  return { files: sp, dependencies, entry: '/__atoms__/entry.tsx', selectionSites };
}
