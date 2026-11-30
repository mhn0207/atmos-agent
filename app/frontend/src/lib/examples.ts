import type { Criterion, PlanSpec } from './agents';

/**
 * 内置示例 = 固定多文件 React 项目 + 录制的 Agent 输出（回放）。
 * 回放只替换模型调用；ChangeSet 校验、Git 提交、Sandpack 预览、验收和修复循环全部真实执行。
 */
export interface ReplayScript { acceptance: string; architect: string; engineer: string; fixes: string[] }

const PKG = `{
  "name": "todo-app",
  "private": true,
  "dependencies": { "react": "^18.2.0", "react-dom": "^18.2.0" }
}`;
const MAIN = `import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

createRoot(document.getElementById('root')!).render(<App />);`;
const STORAGE = `export interface Todo { id: string; text: string; done: boolean }

const KEY = 'atoms-todos';

export function loadTodos(): Todo[] {
  try {
    const raw = localStorage.getItem(KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

export function saveTodos(todos: Todo[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(todos));
  } catch (e) {
    /* 存储不可用时忽略 */
  }
}`;
const INPUT = `import React, { useState } from 'react';

export default function TodoInput({ onAdd }: { onAdd: (text: string) => void }) {
  const [text, setText] = useState('');
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const v = text.trim();
    if (!v) return;
    onAdd(v);
    setText('');
  };
  return (
    <form className="input-row" onSubmit={submit}>
      <input data-testid="todo-input" value={text} onChange={(e) => setText(e.target.value)} placeholder="输入待办事项…" />
      <button data-testid="add-btn" type="submit">添加</button>
    </form>
  );
}`;
const ITEM = `import React from 'react';
import type { Todo } from '../lib/storage';

interface Props { todo: Todo; onToggle: (id: string) => void; onRemove: (id: string) => void }

export default function TodoItem({ todo, onToggle, onRemove }: Props) {
  return (
    <li className={'item' + (todo.done ? ' done' : '')} data-testid="todo-item">
      <label>
        <input type="checkbox" data-testid="todo-toggle" checked={todo.done} onChange={() => onToggle(todo.id)} />
        <span>{todo.text}</span>
      </label>
      <button className="del" data-testid="todo-delete" aria-label="删除" onClick={() => onRemove(todo.id)}>×</button>
    </li>
  );
}`;
const CSS = `* { box-sizing: border-box; }
body { margin: 0; font-family: -apple-system, 'PingFang SC', 'Noto Sans SC', sans-serif; background: #f4f1ea; color: #1d1d1b; }
.app { max-width: 520px; margin: 48px auto; padding: 28px; background: #fff; border-radius: 16px; box-shadow: 0 10px 30px rgba(0,0,0,.06); }
header h1 { margin: 0; font-size: 26px; }
header p { margin: 6px 0 20px; color: #77736a; font-size: 14px; }
.input-row { display: flex; gap: 8px; }
.input-row input { flex: 1; padding: 10px 12px; border: 1px solid #ddd8cc; border-radius: 10px; font-size: 15px; }
.input-row button, .filters button { padding: 10px 16px; border: 0; border-radius: 10px; background: #1d1d1b; color: #fff; font-size: 14px; cursor: pointer; }
.filters { display: flex; gap: 6px; margin-top: 14px; }
.filters button { background: #eeeae0; color: #1d1d1b; padding: 6px 12px; }
.filters button.on { background: #1d1d1b; color: #fff; }
.list { list-style: none; padding: 0; margin: 18px 0 0; }
.item { display: flex; align-items: center; justify-content: space-between; padding: 10px 4px; border-bottom: 1px solid #f0ece3; }
.item label { display: flex; gap: 10px; align-items: center; cursor: pointer; }
.item.done span { text-decoration: line-through; color: #a39e92; }
.del { border: 0; background: none; font-size: 20px; color: #b3ad9f; cursor: pointer; }
.empty { color: #a39e92; padding: 16px 0; text-align: center; }`;
const APP_V1 = `import React, { useEffect, useState } from 'react';
import TodoInput from './components/TodoInput';
import TodoItem from './components/TodoItem';
import { loadTodos, saveTodos } from './lib/storage';
import type { Todo } from './lib/storage';

export default function App() {
  const [todos, setTodos] = useState<Todo[]>(() => loadTodos());
  useEffect(() => { saveTodos(todos); }, [todos]);

  const add = (text: string) =>
    setTodos((t) => [...t, { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text, done: false }]);
  const toggle = (id: string) => setTodos((t) => t.map((x) => (x.id === id ? { ...x, done: !x.done } : x)));
  const remove = (id: string) => setTodos((t) => t.filter((x) => x.id !== id));
  const doneCount = todos.filter((t) => t.done).length;

  return (
    <div className="app">
      <header>
        <h1>待办清单</h1>
        <p data-testid="todo-stats">共 {todos.length} 项 · 已完成 {doneCount}</p>
      </header>
      <TodoInput onAdd={add} />
      <ul className="list" data-testid="todo-list">
        {todos.length === 0 && <li className="empty">还没有待办，先添加一条吧</li>}
        {todos.map((t) => <TodoItem key={t.id} todo={t} onToggle={toggle} onRemove={remove} />)}
      </ul>
    </div>
  );
}`;

const FILTERBAR = `import React from 'react';
import type { Filter } from '../lib/filter';

const OPTIONS: { key: Filter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '未完成' },
  { key: 'done', label: '已完成' },
];

export default function FilterBar({ value, onChange }: { value: Filter; onChange: (f: Filter) => void }) {
  return (
    <div className="filters">
      {OPTIONS.map((o) => (
        <button key={o.key} data-testid={'filter-' + o.key} aria-pressed={value === o.key} className={value === o.key ? 'on' : ''} onClick={() => onChange(o.key)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}`;
const filterLib = (body: string) => `import type { Todo } from './storage';

export type Filter = 'all' | 'active' | 'done';

export function filterTodos(todos: Todo[], f: Filter): Todo[] {
${body}
}`;
const appV2 = (broken: boolean) => `import React, { useEffect, useState } from 'react';
import TodoInput from './components/TodoInput';
import TodoItem from './components/TodoItem';
import FilterBar from './components/FilterBar';
import { loadTodos, saveTodos } from './lib/storage';
import type { Todo } from './lib/storage';
import { filterTodos } from './lib/filter';
import type { Filter } from './lib/filter';

export default function App() {
  const [todos, setTodos] = useState<Todo[]>(() => loadTodos());
  const [filter, setFilter] = useState<Filter>('all');
  useEffect(() => { saveTodos(todos); }, [todos]);

  const add = (text: string) =>
    setTodos((t) => [...t, { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text, done: false }]);
  const toggle = (id: string) => setTodos((t) => t.map((x) => (x.id === id ? { ...x, done: !x.done } : x)));
  const remove = (id: string) => setTodos((t) => t.filter((x) => x.id !== id));
  const doneCount = todos.filter((t) => t.done).length;
  const shown = filterTodos(todos, filter);

  return (
    <div className="app">
      <header>
        <h1>待办清单</h1>
        <p data-testid="todo-stats">共 {todos.length} 项 · 已完成 {doneCount}</p>
      </header>
      <TodoInput onAdd={add} />
      <FilterBar value={filter} onChange={setFilter}${broken ? '' : ' /'}>
      <ul className="list" data-testid="todo-list">
        {shown.length === 0 && <li className="empty">没有符合条件的待办</li>}
        {shown.map((t) => <TodoItem key={t.id} todo={t} onToggle={toggle} onRemove={remove} />)}
      </ul>
    </div>
  );
}`;

const file = (op: string, path: string, content: string) => `<file op="${op}" path="${path}">\n${content}\n</file>\n`;

const step = {
  add: (v: string) => [
    { action: 'type', target: 'testid:todo-input', value: v },
    { action: 'click', target: 'testid:add-btn' },
  ],
};

export const TODO_CRITERIA_V1: Criterion[] = [
  { id: 'AC-1', title: '输入文字并点击添加后，列表出现该待办', method: 'auto_dom', required: true, regression: false, testids: ['todo-input', 'add-btn', 'todo-list', 'todo-item'], steps: [...step.add('买牛奶'), { action: 'expectText', target: 'testid:todo-list', text: '买牛奶' }, { action: 'expectCount', target: 'testid:todo-item', count: 1 }] as any },
  { id: 'AC-2', title: '勾选待办后统计显示「已完成 1」', method: 'auto_dom', required: true, regression: false, testids: ['todo-toggle', 'todo-stats'], steps: [...step.add('写周报'), { action: 'click', target: 'testid:todo-toggle' }, { action: 'expectText', target: 'testid:todo-stats', text: '已完成 1' }] as any },
  { id: 'AC-3', title: '刷新页面后待办仍然保留（localStorage）', method: 'auto_dom', required: true, regression: false, testids: ['todo-list'], steps: [...step.add('交房租'), { action: 'reload' }, { action: 'expectText', target: 'testid:todo-list', text: '交房租' }] as any },
  { id: 'AC-4', title: '界面整洁、中文文案无错别字', method: 'manual', required: false, regression: false, testids: [], steps: [], manualHow: '在预览中目测确认' },
];

export const TODO_CRITERIA_V2: Criterion[] = [
  ...TODO_CRITERIA_V1.map((c) => ({ ...c, regression: true })),
  { id: 'AC-5', title: '添加 3 条并完成第 1 条后，点击「未完成」只显示 2 条', method: 'auto_dom', required: true, regression: false, testids: ['filter-all', 'filter-active', 'filter-done'], steps: [...step.add('A'), ...step.add('B'), ...step.add('C'), { action: 'click', target: 'testid:todo-toggle' }, { action: 'click', target: 'testid:filter-active' }, { action: 'expectCount', target: 'testid:todo-item', count: 2 }] as any },
];

export const TODO_PLAN_V1: PlanSpec = {
  title: '待办清单',
  goal: '一个刷新后不丢数据的个人待办清单',
  users: '需要快速记录每日待办的个人用户',
  flows: ['输入待办并添加', '勾选完成 / 删除', '刷新后继续查看'],
  scope: ['添加待办', '勾选完成并显示完成统计', '删除待办', '数据保存在当前浏览器（localStorage）'],
  outOfScope: ['登录与跨设备同步', '提醒通知'],
  techSummary: 'React 18 单页应用，状态在 App 组件，localStorage 持久化，无外部服务',
  dependencies: ['react', 'react-dom', 'localStorage'],
  pendingVerification: [],
  roadmap: [{ version: 'v2', goal: '增加 全部 / 未完成 / 已完成 筛选' }, { version: 'v3', goal: '导出 / 导入 JSON 备份' }],
  acceptanceApproach: '构建 + 运行时自动检查；DOM 断言验证添加、完成统计、刷新保留；界面观感人工确认',
  decisions: [{ question: '数据是否需要跨设备同步？', choice: '否，仅当前浏览器', impact: '无需登录与云端存储，验收包含刷新后保留' }],
  autoDefaults: ['界面使用中文', '空列表显示引导文案'],
};

export const TODO_PLAN_V2: PlanSpec = {
  ...TODO_PLAN_V1,
  scope: [...TODO_PLAN_V1.scope, '按 全部 / 未完成 / 已完成 筛选列表'],
  roadmap: [{ version: 'v3', goal: '导出 / 导入 JSON 备份' }],
};

const ARCH_V1 = {
  feasible: true,
  changeRequest: null,
  files: [
    { path: '/package.json', purpose: '依赖声明' },
    { path: '/src/main.tsx', purpose: '入口' },
    { path: '/src/App.tsx', purpose: '状态与布局' },
    { path: '/src/components/TodoInput.tsx', purpose: '输入表单' },
    { path: '/src/components/TodoItem.tsx', purpose: '单条待办' },
    { path: '/src/lib/storage.ts', purpose: 'localStorage 读写' },
    { path: '/src/styles.css', purpose: '样式' },
  ],
  dependencies: ['react', 'react-dom'],
  dataModel: 'Todo { id: string; text: string; done: boolean }',
  storage: "localStorage key 'atoms-todos'，JSON 数组",
  interfaces: 'TodoInput(onAdd)、TodoItem(todo,onToggle,onRemove)、loadTodos()/saveTodos()',
  notes: '纯前端，无外部服务',
};

const FILTER_ARCH = {
  ...ARCH_V1,
  files: [{ path: '/src/lib/filter.ts', purpose: '筛选逻辑' }, { path: '/src/components/FilterBar.tsx', purpose: '筛选按钮' }, { path: '/src/App.tsx', purpose: '接入筛选' }],
  notes: '只新增筛选，不改动存储与已有组件，保证 AC-1~AC-3 回归通过',
};
const filterReplay = (body: string, broken: boolean) =>
  file('create', '/src/lib/filter.ts', filterLib(body)) + file('create', '/src/components/FilterBar.tsx', FILTERBAR)
  + file('update', '/src/App.tsx', appV2(broken)) + '<summary>新增筛选栏与筛选逻辑</summary>';

export const REPLAYS: Record<string, ReplayScript> = {
  'todo-v1': {
    acceptance: JSON.stringify({ criteria: TODO_CRITERIA_V1 }),
    architect: JSON.stringify(ARCH_V1),
    engineer:
      file('create', '/package.json', PKG) + file('create', '/src/main.tsx', MAIN) + file('create', '/src/lib/storage.ts', STORAGE) +
      file('create', '/src/components/TodoInput.tsx', INPUT) + file('create', '/src/components/TodoItem.tsx', ITEM) +
      file('create', '/src/App.tsx', APP_V1) + file('create', '/src/styles.css', CSS) +
      '<summary>创建待办清单：添加、完成统计、删除与 localStorage 持久化</summary>',
    fixes: [],
  },
  'todo-v2': {
    acceptance: JSON.stringify({ criteria: TODO_CRITERIA_V2 }),
    architect: JSON.stringify(FILTER_ARCH),
    engineer: filterReplay("  return todos.filter((todo) => f === 'all' || (f === 'active' ? !todo.done : todo.done));", false),
    fixes: [],
  },
  'todo-v2-fault': {
    acceptance: JSON.stringify({ criteria: TODO_CRITERIA_V2 }),
    architect: JSON.stringify(FILTER_ARCH),
    engineer: filterReplay("  return (todos as any).filtr((t: Todo) => (f === 'all' ? true : f === 'active' ? !t.done : t.done));", true),
    fixes: [
      file('update', '/src/App.tsx', appV2(false)) + '<summary>修复 FilterBar 标签未闭合导致的编译错误</summary>',
      file('update', '/src/lib/filter.ts', filterLib("  return todos.filter((t) => (f === 'all' ? true : f === 'active' ? t.done : !t.done));")) + '<summary>修复 filtr 拼写错误导致的运行时异常</summary>',
      file('update', '/src/lib/filter.ts', filterLib("  return f === 'done' ? todos.filter((t) => t.done) : todos;")) + '<summary>调整未完成筛选逻辑</summary>',
    ],
  },
};

export const TODO_DEFAULT_ACTIVE = {
  text: '默认显示未完成',
  criterion: {
    id: 'AC-6', title: '打开待办清单时默认显示未完成', method: 'auto_dom', required: true, regression: false,
    testids: ['todo-input', 'add-btn', 'todo-toggle', 'todo-item'],
    steps: [...step.add('完成后隐藏'), ...step.add('继续显示'), { action: 'click', target: 'testid:todo-toggle' },
      { action: 'expectCount', target: 'testid:todo-item', count: 1 },
      { action: 'expectText', target: 'testid:todo-item', text: '继续显示' }],
  } as Criterion,
  matches: (text: string) => /^默认(?:显示|选中)[「“"]?未完成[」”"]?[。！!]?$/.test(text.trim()),
  engineer(replay: string, hasFilter: boolean) {
    const op = (script: string) => script.replace("useState<Filter>('all')", "useState<Filter>('active')");
    return hasFilter ? file('update', '/src/App.tsx', op(appV2(replay === 'todo-v2-fault'))) + '<summary>默认显示未完成待办</summary>'
      : op(REPLAYS[replay].engineer);
  },
  fix: (script: string | undefined) => script?.replace("useState<Filter>('all')", "useState<Filter>('active')"),
};

export interface ExampleDef {
  id: string;
  title: string;
  desc: string;
  prompt: string;
  reply: string;
  plan: PlanSpec;
  replay: string;
  followUps?: { label: string; goal: string; plan: PlanSpec; replay: string; desc: string }[];
}

export const EXAMPLES: ExampleDef[] = [
  {
    id: 'todo',
    title: '待办清单（内置回放）',
    desc: '无需模型 Key。确认方案后交付 v1，再体验一次故障复现和成功增量。',
    prompt: '做一个待办清单，可以添加、勾选完成、删除，刷新后数据还在。',
    reply: '需求很清晰。数据只保存在当前浏览器（localStorage），不做登录和跨设备同步；首版包含添加、完成统计、删除和刷新保留。方案卡如下，确认后开始生成。',
    plan: TODO_PLAN_V1,
    replay: 'todo-v1',
    followUps: [
      {
        label: '故障复现：在 v1 上增加筛选（v2）',
        desc: '三轮修复后查看失败分支，当前待办清单仍可用。',
        goal: '增加 全部 / 未完成 / 已完成 筛选',
        plan: TODO_PLAN_V2,
        replay: 'todo-v2-fault',
      },
      {
        label: '继续演示：交付筛选功能（v2）',
        desc: '运行旧版回归和新增筛选断言，验收通过后对比 v1 与 v2。',
        goal: '增加 全部 / 未完成 / 已完成 筛选',
        plan: TODO_PLAN_V2,
        replay: 'todo-v2',
      },
    ],
  },
];

export const SAMPLE_PROMPTS = [
  { title: '番茄钟', text: '做一个番茄钟：25 分钟专注 / 5 分钟休息，支持开始、暂停、重置，并统计今天完成了几个番茄，刷新后统计不丢。' },
  { title: 'AI 聊天应用', text: '做一个 AI 聊天应用。' },
  { title: '记账本', text: '做一个简易记账本：记录收入和支出（金额、类别、备注），显示本月结余和按类别汇总，刷新后数据保留。' },
  { title: '单词卡片', text: '做一个背单词卡片：内置 10 个英语单词，点击翻面看释义，标记“认识/不认识”，显示进度。' },
];
