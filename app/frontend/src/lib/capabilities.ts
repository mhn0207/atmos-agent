/**
 * 平台能力清单（capabilities.json）。产品 Agent 与架构师 Agent 共享同一份内容，
 * 直接序列化注入两者的 system prompt。修改此处即修改平台承诺边界。
 */
export const DEPENDENCY_WHITELIST: Record<string, string> = {
  react: '^18.2.0',
  'react-dom': '^18.2.0',
  'lucide-react': '^0.462.0',
  clsx: '^2.1.1',
  'date-fns': '^3.6.0',
  zustand: '^4.5.2',
  uuid: '^9.0.1',
  recharts: '^2.12.7',
};

export const PLATFORM_FILES = ['/src/lib/atomsAi.ts'];

export const ALLOWED_PATH_RULES: { pattern: RegExp; desc: string }[] = [
  { pattern: /^\/package\.json$/, desc: '/package.json' },
  { pattern: /^\/index\.html$/, desc: '/index.html' },
  { pattern: /^\/src\/main\.tsx$/, desc: '/src/main.tsx' },
  { pattern: /^\/src\/App\.tsx$/, desc: '/src/App.tsx' },
  { pattern: /^\/src\/styles\.css$/, desc: '/src/styles.css' },
  { pattern: /^\/src\/components\/[A-Za-z0-9_\-/]+\.(tsx|ts|css)$/, desc: '/src/components/*' },
  { pattern: /^\/src\/lib\/[A-Za-z0-9_\-/]+\.(ts|tsx)$/, desc: '/src/lib/*' },
  { pattern: /^\/src\/data\/[A-Za-z0-9_\-/]+\.(ts|json)$/, desc: '/src/data/*（可选）' },
];

export function isEditableAppFile(path: string) {
  return path.startsWith('/src/') && path !== '/src/main.tsx'
    && !PLATFORM_FILES.includes(path) && ALLOWED_PATH_RULES.some((rule) => rule.pattern.test(path));
}

export const CAPABILITIES = {
  version: '2026-11-29',
  runtime: {
    where: '浏览器内 Sandpack 跨域 iframe（CodeSandbox 公共 bundler），无 Node 服务端',
    language: 'React 18 + TypeScript（TSX），普通 CSS，无 Tailwind',
  },
  template: {
    name: 'react-multi-file-v1',
    files: ALLOWED_PATH_RULES.map((r) => r.desc),
    forbidden: '禁止新增构建配置文件（vite.config、tsconfig、babel、postcss、tailwind 等），禁止修改平台文件 /src/lib/atomsAi.ts',
    entry: '/src/main.tsx 使用 createRoot(document.getElementById("root")!) 渲染 <App/>，并 import "./styles.css"',
  },
  storage: {
    supported: ['React 内存状态', 'localStorage（仅当前浏览器，刷新后保留）', '导出 / 导入 JSON 文件'],
    unsupported: ['云端数据库', '跨设备同步', '服务端文件存储'],
  },
  dependencies: { whitelist: DEPENDENCY_WHITELIST, rule: '白名单外依赖默认拒绝；若方案需要，标为待验证并在方案卡说明' },
  externalServices: {
    allowed: ['无需密钥且支持 CORS 的公开 API', '模拟数据', '平台生成应用模型代理（/src/lib/atomsAi.ts 的 chat()，小模型 deepseek-v4-flash，匿名每日额度，待验证）'],
    notAllowed: ['需要私密密钥的第三方服务（密钥会暴露在浏览器）', '支付', '真实登录 / OAuth', '独立后端 / 数据库'],
  },
  secrets: '生成应用内不得硬编码任何密钥；如需用户自己的 Key，只能让最终用户在应用界面输入并存 localStorage，并提示风险',
  deployment: '生成应用在 Atoms Demo 内预览（Sandpack），也可导出源码 ZIP 后在本地运行。Release V3 计划云端分享',
  laterVersions: { V3: ['圈选修改', 'GitHub 推送', '云端分享'], future: ['登录', '跨设备同步', '支付', '独立后端'] },
  testing: {
    automatic: ['构建成功（bundler 无编译错误）', '页面可运行（挂载 5 秒内无未捕获异常 / console.error 且 #root 非空）', 'DOM 断言 DSL：type / click / expectText / expectVisible / expectCount / reload / wait'],
    manual: '无法自动断言的项标为 manual，需用户在验收面板确认',
  },
} as const;

export const CAPABILITIES_JSON = JSON.stringify(CAPABILITIES, null, 2);

export const ATOMS_AI_FILE = `// 平台提供的生成应用模型代理客户端（只读，由 Atoms Demo 注入）。
// 调用受限路由 /api/v1/llm/app-chat：小模型白名单（中转站或平台网关，由服务端决定），匿名每日额度。
// model 为实际服务的模型名，provider 为实际提供方（relay / platform）。
export interface AiMessage { role: 'system' | 'user' | 'assistant'; content: string }
export interface AiResult { content: string; requestId: string; model: string; provider: string; usage: Record<string, number> | null }

export async function chat(messages: AiMessage[], onDelta?: (t: string) => void): Promise<AiResult> {
  const endpoint = (window as any).__ATOMS_LLM_ENDPOINT__;
  if (!endpoint) throw new Error('当前环境未配置平台模型代理');
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages, max_tokens: 800 }),
  });
  if (!res.ok) {
    let detail = 'HTTP ' + res.status;
    try { detail = (await res.json()).detail || detail; } catch (e) { /* ignore */ }
    throw new Error(res.status === 429 ? '模型额度或频率受限：' + detail : detail);
  }
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const out: AiResult = { content: '', requestId: '', model: '', provider: '', usage: null };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const ev = JSON.parse(line.slice(5));
      if (ev.type === 'meta') { out.requestId = ev.request_id; out.model = ev.model; }
      if (ev.type === 'delta') { out.content += ev.content; onDelta?.(ev.content); }
      if (ev.type === 'usage') out.usage = ev.usage;
      if (ev.type === 'done') { if (ev.model) out.model = ev.model; out.provider = ev.provider || ''; }
      if (ev.type === 'error') throw new Error(ev.message);
    }
  }
  return out;
}
`;
