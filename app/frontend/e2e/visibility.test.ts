// runner 可见性与断言语义测试：在真实 jsdom 里执行注入的 runner 源码
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/', pretendToBeVisual: true });
const g: any = globalThis;
g.window = dom.window;
g.document = dom.window.document;
g.localStorage = dom.window.localStorage;
g.sessionStorage = dom.window.sessionStorage;
g.HTMLElement = dom.window.HTMLElement;
g.Element = dom.window.Element;
g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);

const { elementVisible: visible } = await import('../src/lib/preview');

let failed = 0;
const check = (ok: boolean, name: string, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ' · ' + detail : ''}`);
  if (!ok) failed++;
};

const root = document.getElementById('root')!;
const mk = (style: string, attrs: Record<string, string> = {}) => {
  const el = document.createElement('div');
  el.setAttribute('style', style);
  el.textContent = 'x';
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  root.appendChild(el);
  // jsdom 不做布局：给所有元素一个非零尺寸，单独测试样式语义
  el.getBoundingClientRect = () => ({ width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10, x: 0, y: 0, toJSON: () => ({}) }) as any;
  return el;
};

check(visible(mk('')), '普通元素可见');
check(!visible(mk('display: none')), 'display:none 不可见');
check(!visible(mk('visibility: hidden')), 'visibility:hidden 不可见（旧实现会误判为可见）');
check(!visible(mk('opacity: 0')), 'opacity:0 不可见（旧实现会误判为可见）');
check(!visible(mk('', { hidden: '' })), 'hidden 属性不可见');
check(!visible(mk('', { 'aria-hidden': 'true' })), 'aria-hidden=true 不可见');
check(visible(mk('', { 'aria-hidden': 'false' })), 'aria-hidden=false 可见');
check(visible(mk('opacity: 0.5')), 'opacity:0.5 可见');
check(visible(mk('visibility: visible')), 'visibility:visible 可见');

const zero = mk('');
zero.getBoundingClientRect = () => ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) }) as any;
check(!visible(zero), '零尺寸不可见');

console.log(JSON.stringify({ failed, total: 10 }));
process.exit(failed ? 1 : 0);
