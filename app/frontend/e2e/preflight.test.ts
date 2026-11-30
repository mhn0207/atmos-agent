// 预检逻辑单元测试：真实复现线上倒计时器失败的标准
import { JSDOM } from 'jsdom';

// orchestrator 间接依赖浏览器 SDK，补最小 window/document
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' });
const g: any = globalThis;
g.window = dom.window;
g.document = dom.window.document;
g.localStorage = dom.window.localStorage;

const { preflightCriteria } = await import('../src/lib/orchestrator');
import type { Criterion } from '../src/lib/agents';

let failed = 0;
const check = (ok: boolean, name: string, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ' · ' + detail : ''}`);
  if (!ok) failed++;
};

// 线上真实失败的那条：输入 1 分钟后等待完成提示
const countdown: Criterion = {
  id: 'AC-5', title: '结束提示显示完成文案', method: 'auto_dom', required: true, regression: false,
  testids: ['minute-input', 'start-button', 'completion-message'],
  steps: [
    { action: 'type', target: 'testid:minute-input', value: '1' },
    { action: 'click', target: 'testid:start-button' },
    { action: 'wait', ms: 60000 },
    { action: 'expectVisible', target: 'testid:completion-message' },
  ],
};

// 正常可执行的标准
const normal: Criterion = {
  id: 'AC-1', title: '添加待办', method: 'auto_dom', required: true, regression: false,
  testids: ['todo-input', 'add-btn', 'todo-item'],
  steps: [
    { action: 'type', target: 'testid:todo-input', value: '买牛奶' },
    { action: 'click', target: 'testid:add-btn' },
    { action: 'wait', ms: 300 },
    { action: 'expectCount', target: 'testid:todo-item', count: 1 },
  ],
};

// 累计等待过长（每步 5 秒 x 5 步）
const longTotal: Criterion = {
  id: 'AC-9', title: '累计等待过长', method: 'auto_dom', required: true, regression: false,
  testids: ['a'],
  steps: [...Array.from({ length: 5 }, () => ({ action: 'wait' as const, ms: 5000 })), { action: 'expectVisible' as const, target: 'testid:a' }],
};

// 线上真实的 v2 AC-5：9 个步骤但都是点击，不应降级
const manyClicks: Criterion = {
  id: 'AC-6', title: '筛选只显示 2 条', method: 'auto_dom', required: true, regression: false,
  testids: ['todo-input', 'add-btn', 'todo-toggle', 'filter-active', 'todo-item'],
  steps: [
    { action: 'type', target: 'testid:todo-input', value: 'A' }, { action: 'click', target: 'testid:add-btn' },
    { action: 'type', target: 'testid:todo-input', value: 'B' }, { action: 'click', target: 'testid:add-btn' },
    { action: 'type', target: 'testid:todo-input', value: 'C' }, { action: 'click', target: 'testid:add-btn' },
    { action: 'click', target: 'testid:todo-toggle' }, { action: 'click', target: 'testid:filter-active' },
    { action: 'expectCount', target: 'testid:todo-item', count: 2 },
  ],
};

const { criteria, notes } = preflightCriteria([countdown, normal, longTotal, manyClicks]);
const byId = Object.fromEntries(criteria.map((c) => [c.id, c]));

check(byId['AC-5'].method === 'manual', '需要等 60 秒的标准降级为人工项');
check(byId['AC-5'].required === false, '降级后改为非必需', String(byId['AC-5'].required));
check(byId['AC-5'].steps.length === 0, '降级后清空 DSL 步骤');
check(!!byId['AC-5'].manualHow && /自动断言不可执行/.test(byId['AC-5'].manualHow!), '降级项写明人工确认方法');
check(byId['AC-1'].method === 'auto_dom' && byId['AC-1'].steps.length === 4, '正常标准保持不变');
check(byId['AC-9'].method === 'manual', '累计等待超限的标准降级为人工项');
check(byId['AC-6'].method === 'auto_dom', '9 步但无长等待的标准不降级（真实 v2 AC-5）');
check(notes.length === 2, '产生 2 条调整说明', JSON.stringify(notes));
check(notes.some((n) => n.includes('AC-9') && n.includes('秒')), '说明里写明超时原因');

// 边界：正好 5 秒的 wait 不降级
const edge = preflightCriteria([{
  id: 'AC-2', title: '边界', method: 'auto_dom', required: true, regression: false, testids: ['x'],
  steps: [{ action: 'wait', ms: 5000 }, { action: 'expectVisible', target: 'testid:x' }],
}]);
check(edge.notes.length === 0, '5 秒等待的边界标准不降级');

console.log(JSON.stringify({ failed, total: 10 }));
process.exit(failed ? 1 : 0);
